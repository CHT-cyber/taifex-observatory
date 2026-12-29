import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchContractsSnapshot,
  fetchQuoteDetail,
  fetchChartData1M,
  fetchHistoricalDailyChunk
} from '../server/taifexApi.mjs';
import {
  fetchYahooFuturesSnapshot,
  fetchYahooIntraday1M,
  fetchOpenApiDailyFut
} from '../server/yahooApi.mjs';
import {
  parseMis1MTicks,
  merge1MBars,
  aggregateIntraday,
  buildDailyCandles,
  aggregateWeeklyCandles
} from '../server/candleEngine.mjs';
import { TaifexDataStore, detectLiveSession } from '../server/dataStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DIST_DIR = path.join(ROOT_DIR, 'dist-pages');

function formatTaipeiNow() {
  const dt = new Date(Date.now() + 8 * 3600 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  const ss = String(dt.getUTCSeconds()).padStart(2, '0');
  return {
    ymd: `${y}-${m}-${d}`,
    full: `${y}-${m}-${d} ${hh}:${mm}:${ss}`
  };
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

async function buildProductSnapshot(productKey, baseDailyDays, nowInfo) {
  const store = new TaifexDataStore();
  store.activeProduct = productKey;

  // Ensure product has full 1.5-year daily index history (MTX/TMF track exact same index points as TX)
  store.dailyCache[productKey] = {
    days: { ...baseDailyDays, ...(store.dailyCache[productKey]?.days || {}) },
    fetchedRanges: []
  };

  // Overlay latest official TAIFEX OpenAPI record for this specific product
  try {
    const latestOpenApi = await fetchOpenApiDailyFut(productKey);
    if (Object.keys(latestOpenApi).length > 0) {
      Object.assign(store.dailyCache[productKey].days, latestOpenApi);
    }
  } catch {}

  // Fetch Yahoo Taiwan live/after-hours quote + 5-level orderbook + 1m intraday candles
  try {
    const ySnap = await fetchYahooFuturesSnapshot(productKey);
    if (ySnap.spot) store.spotQuote = ySnap.spot;
    if (ySnap.quote) {
      if (ySnap.session === 'regular') {
        store.liveDetail.regular = ySnap.quote;
        store.liveDetail.afterhours = store._buildLatestDailySyntheticQuote(productKey, 'afterhours');
      } else {
        store.liveDetail.afterhours = ySnap.quote;
        store.liveDetail.regular = store._buildLatestDailySyntheticQuote(productKey, 'regular');
      }
      console.log(`[static-build] ${productKey} Yahoo OK (${ySnap.session}): last=${ySnap.quote.CLastPrice}, spot=${store.spotQuote?.CLastPrice}`);
    }
    const y1m = await fetchYahooIntraday1M(productKey);
    if (y1m.regular.length > 0) store.live1M.regular = y1m.regular;
    if (y1m.afterhours.length > 0) store.live1M.afterhours = y1m.afterhours;
  } catch (err) {
    console.warn(`[static-build] ${productKey} Yahoo failed, trying MIS:`, err.message);
    try {
      const snap = await fetchContractsSnapshot(productKey);
      if (snap.spot) store.spotQuote = snap.spot;
      store.contracts[productKey] = { reg: snap.regContracts, ah: snap.ahContracts };
      const { regSym, ahSym } = store.getActiveSymbols();
      const syms = [regSym, ahSym].filter(Boolean);
      if (syms.length > 0) {
        const details = await fetchQuoteDetail(syms);
        store.liveDetail.regular = details.find(q => q.SymbolID === regSym) || null;
        store.liveDetail.afterhours = details.find(q => q.SymbolID === ahSym) || null;
      }
      if (regSym) {
        const rt = await fetchChartData1M(regSym).catch(() => null);
        if (rt) store.live1M.regular = parseMis1MTicks(rt, 'regular');
      }
      if (ahSym) {
        const rt = await fetchChartData1M(ahSym).catch(() => null);
        if (rt) store.live1M.afterhours = parseMis1MTicks(rt, 'afterhours');
      }
    } catch {}
  }

  if (!store.liveDetail.regular) {
    store.liveDetail.regular = store._buildLatestDailySyntheticQuote(productKey, 'regular');
  }

  const sessionInfo = detectLiveSession();
  const bootstrap = store.getBootstrapPayload();
  bootstrap.backfillStatus = {
    daily: { state: 'done', done: 1, total: 1, message: '雲端快照已就緒' },
    intraday: { state: 'done', done: 1, total: 1, message: `更新時間 ${nowInfo.full}` }
  };

  const merged1m = merge1MBars(
    [],
    store.live1M.regular,
    store.live1M.afterhours,
    store.liveDetail.regular,
    store.liveDetail.afterhours
  );

  const sessions = ['all', 'regular', 'afterhours'];
  const candles = { '1d': {}, '1w': {}, '1h': {}, '5m': {} };
  for (const s of sessions) {
    const dBars = buildDailyCandles(store.dailyCache[productKey].days, s, store.liveDetail.regular, store.liveDetail.afterhours);
    candles['1d'][s] = dBars;
    candles['1w'][s] = aggregateWeeklyCandles(dBars);
    candles['1h'][s] = aggregateIntraday(merged1m, '1h', s);
    candles['5m'][s] = aggregateIntraday(merged1m, '5m', s);
  }

  return {
    mode: 'static',
    product: productKey,
    generatedAt: nowInfo.full,
    generatedTs: Date.now(),
    sessionInfo,
    bootstrap,
    regime: {
      all: store.getRegimeSummary(productKey, 'all'),
      regular: store.getRegimeSummary(productKey, 'regular'),
      afterhours: store.getRegimeSummary(productKey, 'all')
    },
    candles,
    _updatedDailyDays: productKey === 'TX' ? store.dailyCache.TX.days : null
  };
}

async function main() {
  const nowInfo = formatTaipeiNow();
  console.log(`[static-build] Starting multi-product snapshot build at Taipei ${nowInfo.full}`);

  const baseStore = new TaifexDataStore();
  let txDailyUpdated = false;

  // 1. Update canonical TX daily cache via Official TAIFEX OpenAPI + optional futDataDown
  try {
    const latestOpenApi = await fetchOpenApiDailyFut('TX');
    if (Object.keys(latestOpenApi).length > 0) {
      Object.assign(baseStore.dailyCache.TX.days, latestOpenApi);
      txDailyUpdated = true;
      console.log(`[static-build] Updated TX daily cache via TAIFEX OpenAPI`);
    }
  } catch (err) {
    console.warn('[static-build] TAIFEX OpenAPI failed:', err.message);
  }

  try {
    const nowTaipei = new Date(Date.now() + 8 * 3600 * 1000);
    const startDt = new Date(nowTaipei.getTime() - 28 * 86400000);
    const startStr = `${startDt.getUTCFullYear()}-${String(startDt.getUTCMonth() + 1).padStart(2, '0')}-${String(startDt.getUTCDate()).padStart(2, '0')}`;
    const recentChunk = await fetchHistoricalDailyChunk(startStr, nowInfo.ymd, 'TX');
    if (Object.keys(recentChunk).length > 0) {
      Object.assign(baseStore.dailyCache.TX.days, recentChunk);
      txDailyUpdated = true;
    }
  } catch {}

  if (txDailyUpdated) {
    fs.writeFileSync(path.join(DATA_DIR, 'daily_cache_TX.json'), JSON.stringify(baseStore.dailyCache.TX));
  }

  // 2. Build snapshots for TX, MTX, TMF in parallel
  const [snapTX, snapMTX, snapTMF] = await Promise.all([
    buildProductSnapshot('TX', baseStore.dailyCache.TX.days, nowInfo),
    buildProductSnapshot('MTX', baseStore.dailyCache.TX.days, nowInfo),
    buildProductSnapshot('TMF', baseStore.dailyCache.TX.days, nowInfo)
  ]);

  // Strip internal field before serializing
  for (const s of [snapTX, snapMTX, snapTMF]) delete s._updatedDailyDays;

  // 3. Emit dist-pages/ & public/data/
  if (fs.existsSync(DIST_DIR)) {
    fs.rmSync(DIST_DIR, { recursive: true, force: true });
  }
  copyDirRecursive(PUBLIC_DIR, DIST_DIR);

  for (const outDir of [path.join(DIST_DIR, 'data'), path.join(PUBLIC_DIR, 'data')]) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'snapshot.json'), JSON.stringify(snapTX));
    fs.writeFileSync(path.join(outDir, 'snapshot_TX.json'), JSON.stringify(snapTX));
    fs.writeFileSync(path.join(outDir, 'snapshot_MTX.json'), JSON.stringify(snapMTX));
    fs.writeFileSync(path.join(outDir, 'snapshot_TMF.json'), JSON.stringify(snapTMF));
  }
  fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '');

  console.log(`[static-build] Built TX/MTX/TMF snapshots OK! TX latest=${snapTX.candles['1d'].all.slice(-1)[0]?.close}, MTX=${snapMTX.candles['1d'].all.slice(-1)[0]?.close}, TMF=${snapTMF.candles['1d'].all.slice(-1)[0]?.close}`);
}

main().catch(err => {
  console.error('[static-build] FAILED:', err);
  process.exit(1);
});

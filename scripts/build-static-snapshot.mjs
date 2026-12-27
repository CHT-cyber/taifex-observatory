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

async function main() {
  const nowInfo = formatTaipeiNow();
  console.log(`[static-build] Starting snapshot build at Taipei ${nowInfo.full}`);

  const store = new TaifexDataStore();

  // 1. Update daily TX cache via Official TAIFEX OpenAPI (zero Cloudflare) + optional futDataDown
  let dailyUpdated = false;
  try {
    const latestOpenApi = await fetchOpenApiDailyFut('TX');
    const count = Object.keys(latestOpenApi).length;
    if (count > 0) {
      Object.assign(store.dailyCache.TX.days, latestOpenApi);
      dailyUpdated = true;
      console.log(`[static-build] Updated ${count} daily TX records via TAIFEX OpenAPI`);
    }
  } catch (err) {
    console.warn('[static-build] TAIFEX OpenAPI failed:', err.message);
  }

  try {
    const nowTaipei = new Date(Date.now() + 8 * 3600 * 1000);
    const startDt = new Date(nowTaipei.getTime() - 28 * 86400000);
    const startStr = `${startDt.getUTCFullYear()}-${String(startDt.getUTCMonth() + 1).padStart(2, '0')}-${String(startDt.getUTCDate()).padStart(2, '0')}`;
    const recentChunk = await fetchHistoricalDailyChunk(startStr, nowInfo.ymd, 'TX');
    const count = Object.keys(recentChunk).length;
    if (count > 0) {
      Object.assign(store.dailyCache.TX.days, recentChunk);
      dailyUpdated = true;
      console.log(`[static-build] Merged ${count} daily TX records via futDataDown`);
    }
  } catch (err) {
    console.warn('[static-build] futDataDown skipped (expected if Cloudflare active):', err.message);
  }

  if (dailyUpdated) {
    fs.writeFileSync(path.join(DATA_DIR, 'daily_cache_TX.json'), JSON.stringify(store.dailyCache.TX));
  }

  // 2. Fetch live/after-hours quotes + 1m intraday candles:
  //    Try Yahoo Taiwan WTX& + ^TWII first (reliable, zero Cloudflare, includes latest night & day session!),
  //    and supplement with TAIFEX MIS if available.
  try {
    const ySnap = await fetchYahooFuturesSnapshot('TX');
    if (ySnap.spot) store.spotQuote = ySnap.spot;
    if (ySnap.quote) {
      if (ySnap.session === 'regular') {
        store.liveDetail.regular = ySnap.quote;
        store.liveDetail.afterhours = store._buildLatestDailySyntheticQuote('TX', 'afterhours');
      } else {
        store.liveDetail.afterhours = ySnap.quote;
        store.liveDetail.regular = store._buildLatestDailySyntheticQuote('TX', 'regular');
      }
      console.log(`[static-build] Yahoo WTX& OK (${ySnap.session}): last=${ySnap.quote.CLastPrice}, spot=${store.spotQuote?.CLastPrice}`);
    }
    const y1m = await fetchYahooIntraday1M('TX');
    if (y1m.regular.length > 0) store.live1M.regular = y1m.regular;
    if (y1m.afterhours.length > 0) store.live1M.afterhours = y1m.afterhours;
    console.log(`[static-build] Yahoo 1M bars OK: reg=${y1m.regular.length}, ah=${y1m.afterhours.length}`);
  } catch (err) {
    console.warn('[static-build] Yahoo WTX& failed, trying TAIFEX MIS:', err.message);
    try {
      const snap = await fetchContractsSnapshot('TX');
      if (snap.spot) store.spotQuote = snap.spot;
      store.contracts.TX = { reg: snap.regContracts, ah: snap.ahContracts };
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
    } catch (misErr) {
      console.warn('[static-build] MIS fallback also skipped:', misErr.message);
    }
  }

  // Ensure regular quote exists from daily cache if still missing
  if (!store.liveDetail.regular) {
    store.liveDetail.regular = store._buildLatestDailySyntheticQuote('TX', 'regular');
  }

  // 3. Assemble static snapshot payload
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
    const dBars = buildDailyCandles(store.dailyCache.TX.days, s, store.liveDetail.regular, store.liveDetail.afterhours);
    candles['1d'][s] = dBars;
    candles['1w'][s] = aggregateWeeklyCandles(dBars);
    candles['1h'][s] = aggregateIntraday(merged1m, '1h', s);
    candles['5m'][s] = aggregateIntraday(merged1m, '5m', s);
  }

  const snapshot = {
    mode: 'static',
    generatedAt: nowInfo.full,
    generatedTs: Date.now(),
    sessionInfo,
    bootstrap,
    regime: {
      all: store.getRegimeSummary('TX', 'all'),
      regular: store.getRegimeSummary('TX', 'regular'),
      afterhours: store.getRegimeSummary('TX', 'all')
    },
    candles
  };

  // 4. Emit dist-pages/ static site bundle
  if (fs.existsSync(DIST_DIR)) {
    fs.rmSync(DIST_DIR, { recursive: true, force: true });
  }
  copyDirRecursive(PUBLIC_DIR, DIST_DIR);

  const distDataDir = path.join(DIST_DIR, 'data');
  fs.mkdirSync(distDataDir, { recursive: true });
  fs.writeFileSync(path.join(distDataDir, 'snapshot.json'), JSON.stringify(snapshot));

  const pubDataDir = path.join(PUBLIC_DIR, 'data');
  fs.mkdirSync(pubDataDir, { recursive: true });
  fs.writeFileSync(path.join(pubDataDir, 'snapshot.json'), JSON.stringify(snapshot));

  fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '');

  const snapBytes = fs.statSync(path.join(distDataDir, 'snapshot.json')).size;
  console.log(`[static-build] Built dist-pages/ OK! snapshot.json=${(snapBytes / 1024).toFixed(1)} KB, latest1d=${candles['1d'].all.slice(-1)[0]?.time} (${candles['1d'].all.slice(-1)[0]?.close}), 5m=${candles['5m'].all.length} bars`);
}

main().catch(err => {
  console.error('[static-build] FAILED:', err);
  process.exit(1);
});

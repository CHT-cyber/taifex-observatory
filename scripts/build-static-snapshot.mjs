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

function toNum(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Fallback official TAIFEX OpenAPI (single latest day JSON) in case futDataDown CSV is blocked from cloud IP.
 */
async function fetchOpenApiLatestTX() {
  const res = await fetch('https://openapi.taifex.com.tw/v1/DailyMarketReportFut', {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  if (!res.ok) throw new Error(`OpenAPI HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return {};

  const grouped = new Map();
  for (const r of rows) {
    if (String(r.Contract || '').trim() !== 'TX') continue;
    const expiry = String(r['ContractMonth(Week)'] || '').trim();
    if (!expiry || expiry.includes('/')) continue;
    const rawDate = String(r.Date || '').trim();
    if (rawDate.length !== 8) continue;
    const dateStr = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
    const sessionRaw = String(r.TradingSession || '').trim();
    const session = sessionRaw === 'Regular' || sessionRaw === '一般'
      ? 'regular'
      : (sessionRaw === 'After-Hours' || sessionRaw === '盤後' ? 'afterhours' : null);
    if (!session) continue;

    const open = toNum(r.Open);
    const high = toNum(r.High);
    const low = toNum(r.Low);
    const close = toNum(r.Last);
    const volume = toNum(r.Volume) || 0;
    if (open === null || high === null || low === null || close === null) continue;

    const key = `${dateStr}|${session}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({
      date: dateStr,
      expiry,
      open,
      high,
      low,
      close,
      volume,
      settlement: toNum(r.SettlementPrice),
      oi: toNum(r.OpenInterest) || 0
    });
  }

  const out = {};
  for (const [key, list] of grouped.entries()) {
    const [dateStr, session] = key.split('|');
    list.sort((a, b) => (b.volume - a.volume) || a.expiry.localeCompare(b.expiry));
    if (!out[dateStr]) out[dateStr] = { regular: null, afterhours: null };
    out[dateStr][session] = list[0];
  }
  return out;
}

async function main() {
  const nowInfo = formatTaipeiNow();
  console.log(`[static-build] Starting TAIFEX snapshot build at Taipei ${nowInfo.full}`);

  const store = new TaifexDataStore();

  // 1. Update recent 28-day official TX daily data into data/daily_cache_TX.json
  const nowTaipei = new Date(Date.now() + 8 * 3600 * 1000);
  const startDt = new Date(nowTaipei.getTime() - 28 * 86400000);
  const startStr = `${startDt.getUTCFullYear()}-${String(startDt.getUTCMonth() + 1).padStart(2, '0')}-${String(startDt.getUTCDate()).padStart(2, '0')}`;
  const endStr = nowInfo.ymd;

  let dailyUpdated = false;
  try {
    const recentChunk = await fetchHistoricalDailyChunk(startStr, endStr, 'TX');
    const count = Object.keys(recentChunk).length;
    if (count > 0) {
      Object.assign(store.dailyCache.TX.days, recentChunk);
      dailyUpdated = true;
      console.log(`[static-build] Updated ${count} daily TX records via futDataDown (${startStr} ~ ${endStr})`);
    }
  } catch (err) {
    console.warn('[static-build] futDataDown failed, trying OpenAPI fallback:', err.message);
  }

  if (!dailyUpdated) {
    try {
      const latestOpenApi = await fetchOpenApiLatestTX();
      const count = Object.keys(latestOpenApi).length;
      if (count > 0) {
        Object.assign(store.dailyCache.TX.days, latestOpenApi);
        dailyUpdated = true;
        console.log(`[static-build] Updated ${count} daily TX records via OpenAPI fallback`);
      }
    } catch (err) {
      console.warn('[static-build] OpenAPI fallback failed:', err.message);
    }
  }

  if (dailyUpdated) {
    const dailyFile = path.join(DATA_DIR, 'daily_cache_TX.json');
    fs.writeFileSync(dailyFile, JSON.stringify(store.dailyCache.TX));
  }

  // 2. Fetch live MIS quotes & today's 1m bars (best-effort; never fail build if MIS unreachable)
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
      console.log(`[static-build] MIS live quotes OK: reg=${store.liveDetail.regular?.CLastPrice || '-'}, ah=${store.liveDetail.afterhours?.CLastPrice || '-'}`);
    }
    if (regSym) {
      const rt = await fetchChartData1M(regSym).catch(() => null);
      if (rt) store.live1M.regular = parseMis1MTicks(rt, 'regular');
    }
    if (ahSym) {
      const rt = await fetchChartData1M(ahSym).catch(() => null);
      if (rt) store.live1M.afterhours = parseMis1MTicks(rt, 'afterhours');
    }
  } catch (err) {
    console.warn('[static-build] MIS live fetch skipped:', err.message);
  }

  // Fallback TAIEX Spot (^TWII) if MIS spot was empty so 正/逆價差 always displays cleanly
  if (!store.spotQuote || !(Number(store.spotQuote.CLastPrice || store.spotQuote.CRefPrice) > 0)) {
    try {
      const yRes = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=5d&interval=1d', {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (yRes.ok) {
        const yj = await yRes.json();
        const meta = yj?.chart?.result?.[0]?.meta;
        const price = Number(meta?.regularMarketPrice);
        const prev = Number(meta?.chartPreviousClose || meta?.previousClose);
        if (Number.isFinite(price) && price > 0) {
          const diff = Number.isFinite(prev) && prev > 0 ? price - prev : 0;
          const rate = Number.isFinite(prev) && prev > 0 ? (diff / prev) * 100 : 0;
          store.spotQuote = {
            SymbolID: 'TXF-S',
            DispCName: '臺指現貨',
            CLastPrice: price.toFixed(2),
            CRefPrice: (prev || price).toFixed(2),
            CDiff: diff.toFixed(2),
            CDiffRate: rate.toFixed(2)
          };
          console.log(`[static-build] Fallback spot via ^TWII: ${price.toFixed(2)}`);
        }
      }
    } catch {}
  }

  // 3. Assemble static snapshot payload
  const sessionInfo = detectLiveSession();
  const bootstrap = store.getBootstrapPayload();
  bootstrap.backfillStatus = {
    daily: { state: 'done', done: 1, total: 1, message: '雲端快照已就緒' },
    intraday: { state: 'done', done: 1, total: 1, message: `更新時間 ${nowInfo.full}` }
  };

  // Fallback synthetic quote from latest daily bar if MIS was unreachable (so hero strip still renders cleanly!)
  const dailyAll = buildDailyCandles(
    store.dailyCache.TX.days,
    'all',
    store.liveDetail.regular,
    store.liveDetail.afterhours
  );
  if (!bootstrap.regular && dailyAll.length >= 2) {
    const lastD = dailyAll[dailyAll.length - 1];
    const prevD = dailyAll[dailyAll.length - 2];
    bootstrap.regular = {
      SymbolID: 'TX-DAILY',
      DispCName: '臺指期近月',
      DispEName: 'TX',
      COpenPrice: String(lastD.open),
      CHighPrice: String(lastD.high),
      CLowPrice: String(lastD.low),
      CLastPrice: String(lastD.close),
      CRefPrice: String(prevD.close),
      CTotalVolume: String(lastD.volume || 0),
      CDate: lastD.time.replace(/-/g, ''),
      CTime: '134500'
    };
  }

  // Build intraday bars (today's MIS 1m bars if present)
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

  // Also write public/data/snapshot.json for local static preview testing
  const pubDataDir = path.join(PUBLIC_DIR, 'data');
  fs.mkdirSync(pubDataDir, { recursive: true });
  fs.writeFileSync(path.join(pubDataDir, 'snapshot.json'), JSON.stringify(snapshot));

  // Add .nojekyll so GitHub Pages serves everything cleanly
  fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '');

  const snapBytes = fs.statSync(path.join(distDataDir, 'snapshot.json')).size;
  console.log(`[static-build] Built dist-pages/ successfully! snapshot.json = ${(snapBytes / 1024).toFixed(1)} KB, 1d=${candles['1d'].all.length} bars, 1w=${candles['1w'].all.length} bars, 5m=${candles['5m'].all.length} bars`);
}

main().catch(err => {
  console.error('[static-build] FAILED:', err);
  process.exit(1);
});

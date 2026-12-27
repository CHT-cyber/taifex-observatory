const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const YAHOO_SYMBOL_MAP = {
  TX: { symbol: 'WTX&', name: '台指期近一', enName: 'WTX&' },
  MTX: { symbol: 'WMT&', name: '小型台指近一', enName: 'WMT&' },
  TMF: { symbol: 'WTM&', name: '微型台指近一', enName: 'WTM&' }
};

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function toNum(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,|%/g, '').trim();
  if (!s || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toTaipeiPartsFromIso(isoStr) {
  const ms = Date.parse(isoStr);
  const dt = new Date((Number.isFinite(ms) ? ms : Date.now()) + 8 * 3600 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  const ss = String(dt.getUTCSeconds()).padStart(2, '0');
  const mins = dt.getUTCHours() * 60 + dt.getUTCMinutes();
  return {
    yyyymmdd: `${y}${m}${d}`,
    hhmmss: `${hh}${mm}${ss}`,
    mins,
    session: (mins >= 525 && mins <= 830) ? 'regular' : 'afterhours'
  };
}

/**
 * Convert Yahoo TW StockServices.stockList item into our unified quote schema
 * (compatible with the entire frontend Hero Strip, 5-level Order Book, and Candle Engine).
 */
function normalizeYahooFuturesQuote(item) {
  if (!item) return null;
  const tp = toTaipeiPartsFromIso(item.regularMarketTime);
  const price = toNum(item.price?.raw);
  const ref = toNum(item.regularMarketPreviousClose?.raw);
  const open = toNum(item.regularMarketOpen?.raw);
  const high = toNum(item.regularMarketDayHigh?.raw);
  const low = toNum(item.regularMarketDayLow?.raw);
  const diff = toNum(item.change?.raw);
  const diffRate = toNum(item.changePercent);
  const totalVol = toNum(item.volume) ?? (toNum(item.volumeK) !== null ? Math.round(toNum(item.volumeK) * 1000) : 0);
  const singleVol = toNum(item.singleVolume) ?? 0;

  const q = {
    SymbolID: item.symbol,
    DispCName: item.symbolName || item.symbol,
    DispEName: item.symbol,
    Status: item.marketStatus === 'open' ? 'O' : 'TC',
    CLastPrice: price !== null ? price.toFixed(2) : '',
    COpenPrice: open !== null ? open.toFixed(2) : '',
    CHighPrice: high !== null ? high.toFixed(2) : '',
    CLowPrice: low !== null ? low.toFixed(2) : '',
    CRefPrice: ref !== null ? ref.toFixed(2) : '',
    CCeilPrice: toNum(item.limitUpPrice?.raw)?.toFixed(2) || '',
    CFloorPrice: toNum(item.limitDownPrice?.raw)?.toFixed(2) || '',
    CDiff: diff !== null ? diff.toFixed(2) : '',
    CDiffRate: diffRate !== null ? diffRate.toFixed(2) : '',
    CTotalVolume: String(totalVol),
    CSingleVolume: String(singleVol),
    OpenInterest: item.openInterest ? String(item.openInterest) : '',
    CBidCount: item.indexMeta?.bidCount?.raw || '',
    CAskCount: item.indexMeta?.askCount?.raw || '',
    CBidUnit: item.indexMeta?.bidVolumeK?.raw ? String(Math.round(Number(item.indexMeta.bidVolumeK.raw) * 1000)) : '',
    CAskUnit: item.indexMeta?.askVolumeK?.raw ? String(Math.round(Number(item.indexMeta.askVolumeK.raw) * 1000)) : '',
    CDate: tp.yyyymmdd,
    CTime: tp.hhmmss,
    _session: tp.session,
    _inMarket: toNum(item.inMarket),
    _outMarket: toNum(item.outMarket),
    _inPct: item.inMarketPercentage || '',
    _outPct: item.outMarketPercentage || '',
    _source: 'yahoo'
  };

  // Map 5-level Order Book
  const ob = Array.isArray(item.orderbook) ? item.orderbook : [];
  for (let i = 0; i < 5; i++) {
    const lv = ob[i] || {};
    q[`CBidPrice${i + 1}`] = lv.bid ? String(lv.bid) : '';
    q[`CBidSize${i + 1}`] = lv.bidVol !== undefined && lv.bidVol !== null ? String(lv.bidVol) : '';
    q[`CAskPrice${i + 1}`] = lv.ask ? String(lv.ask) : '';
    q[`CAskSize${i + 1}`] = lv.askVol !== undefined && lv.askVol !== null ? String(lv.askVol) : '';
  }

  return q;
}

function normalizeYahooSpotQuote(item) {
  if (!item) return null;
  const price = toNum(item.price?.raw);
  const ref = toNum(item.regularMarketPreviousClose?.raw);
  const diff = toNum(item.change?.raw);
  const diffRate = toNum(item.changePercent);
  return {
    SymbolID: '^TWII',
    DispCName: '臺指現貨',
    DispEName: 'TWII',
    CLastPrice: price !== null ? price.toFixed(2) : '',
    CRefPrice: ref !== null ? ref.toFixed(2) : '',
    CDiff: diff !== null ? diff.toFixed(2) : '',
    CDiffRate: diffRate !== null ? diffRate.toFixed(2) : '',
    _source: 'yahoo'
  };
}

/**
 * Fetch live / after-hours futures quote + 5-level orderbook + TAIEX spot from Yahoo TW Stock.
 */
export async function fetchYahooFuturesSnapshot(productKey = 'TX') {
  const cfg = YAHOO_SYMBOL_MAP[productKey] || YAHOO_SYMBOL_MAP.TX;
  const symbolsParam = encodeURIComponent(`${cfg.symbol},^TWII`);
  const url = `https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.stockList;fields=avgPrice%2Corderbook;symbols=${symbolsParam}`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } }, 10000);
  if (!res.ok) throw new Error(`Yahoo stockList HTTP ${res.status}`);
  const arr = await res.json();
  if (!Array.isArray(arr)) throw new Error('Yahoo stockList invalid JSON');

  const futRaw = arr.find(x => x.symbol === cfg.symbol);
  const spotRaw = arr.find(x => x.symbol === '^TWII');
  const futQuote = normalizeYahooFuturesQuote(futRaw);
  const spotQuote = normalizeYahooSpotQuote(spotRaw);

  return {
    quote: futQuote,
    session: futQuote?._session || 'regular',
    spot: spotQuote
  };
}

/**
 * Fetch 1-minute intraday OHLCV bars from Yahoo TW ApacLibraCharts (type=tick).
 * Covers the active night session (15:00-05:00) and/or day session (08:45-13:45).
 */
export async function fetchYahooIntraday1M(productKey = 'TX') {
  const cfg = YAHOO_SYMBOL_MAP[productKey] || YAHOO_SYMBOL_MAP.TX;
  const symJson = encodeURIComponent(JSON.stringify([cfg.symbol]));
  const url = `https://tw.stock.yahoo.com/_td-stock/api/resource/FinanceChartService.ApacLibraCharts;symbols=${symJson};type=tick`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } }, 12000);
  if (!res.ok) throw new Error(`Yahoo chart HTTP ${res.status}`);
  const arr = await res.json();
  const ch = arr?.[0]?.chart;
  const ts = ch?.timestamp || [];
  const q0 = ch?.indicators?.quote?.[0] || {};

  const regular = [];
  const afterhours = [];

  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    const o = q0.open?.[i];
    const h = q0.high?.[i];
    const l = q0.low?.[i];
    const c = q0.close?.[i];
    const v = q0.volume?.[i] ?? 0;
    if (o == null || h == null || l == null || c == null || c <= 0) continue;

    // Yahoo 1m timestamp represents bar end minute (e.g. 15:01 -> 15:00 bar, 08:46 -> 08:45 bar)
    const startEpoch = t - 60;
    const dt = new Date((startEpoch + 8 * 3600) * 1000);
    const y = dt.getUTCFullYear();
    const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    const hh = dt.getUTCHours();
    const mm = dt.getUTCMinutes();
    const mins = hh * 60 + mm;

    let session = null;
    if (mins >= 525 && mins <= 824) session = 'regular';
    else if (mins >= 900 || mins <= 299) session = 'afterhours';
    else continue;

    const bar = {
      time: startEpoch,
      date: `${y}${mo}${d}`,
      hhmm: `${String(hh).padStart(2, '0')}${String(mm).padStart(2, '0')}`,
      session,
      open: Number(o),
      high: Number(h),
      low: Number(l),
      close: Number(c),
      volume: Math.round(Number(v) || 0)
    };

    if (session === 'regular') regular.push(bar);
    else afterhours.push(bar);
  }

  regular.sort((a, b) => a.time - b.time);
  afterhours.sort((a, b) => a.time - b.time);
  return { regular, afterhours };
}

/**
 * Fetch official TAIFEX OpenAPI Daily Market Report (sanctioned public JSON API, no Cloudflare).
 * Returns { [YYYY-MM-DD]: { regular: bar|null, afterhours: bar|null } } for TX/MTX/TMF.
 */
export async function fetchOpenApiDailyFut(productKey = 'TX') {
  const csvCode = productKey === 'MTX' ? 'MTX' : productKey === 'TMF' ? 'TMF' : 'TX';
  const res = await fetchWithTimeout('https://openapi.taifex.com.tw/v1/DailyMarketReportFut', {
    headers: { 'User-Agent': UA }
  }, 15000);
  if (!res.ok) throw new Error(`TAIFEX OpenAPI HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return {};

  const grouped = new Map();
  for (const r of rows) {
    if (String(r.Contract || '').trim() !== csvCode) continue;
    const expiry = String(r['ContractMonth(Week)'] || '').trim();
    if (!expiry || expiry.includes('/')) continue;
    const rawDate = String(r.Date || '').trim();
    if (rawDate.length !== 8) continue;
    const dateStr = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
    const sessionRaw = String(r.TradingSession || '').trim();
    const session = (sessionRaw === 'Regular' || sessionRaw === '一般')
      ? 'regular'
      : ((sessionRaw === 'After-Hours' || sessionRaw === '盤後') ? 'afterhours' : null);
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

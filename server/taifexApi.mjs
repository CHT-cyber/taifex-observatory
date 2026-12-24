import AdmZip from 'adm-zip';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MIS_HEADERS = {
  'Content-Type': 'application/json;charset=UTF-8',
  'User-Agent': UA,
  'Origin': 'https://mis.taifex.com.tw',
  'Referer': 'https://mis.taifex.com.tw/futures/RegularSession/EquityIndices/FuturesDomestic/'
};

export const PRODUCT_MAP = {
  TX: { cid: 'TXF', csvCode: 'TX', name: '大台指 (TX)', unit: 200 },
  MTX: { cid: 'MXF', csvCode: 'MTX', name: '小台指 (MTX)', unit: 50 },
  TMF: { cid: 'TMF', csvCode: 'TMF', name: '微台指 (TMF)', unit: 10 }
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

export async function fetchQuoteList(marketType = '0', cid = 'TXF') {
  const res = await fetchWithTimeout('https://mis.taifex.com.tw/futures/api/getQuoteList', {
    method: 'POST',
    headers: MIS_HEADERS,
    body: JSON.stringify({
      MarketType: String(marketType),
      SymbolType: 'F',
      KindID: '1',
      CID: cid,
      ExpireMonth: '',
      RowSize: '全部',
      PageNo: '',
      SortColumn: '',
      AscDesc: 'A'
    })
  });
  if (!res.ok) throw new Error(`getQuoteList HTTP ${res.status}`);
  const json = await res.json();
  return json?.RtData?.QuoteList || [];
}

export async function fetchQuoteDetail(symbolIds) {
  if (!symbolIds || symbolIds.length === 0) return [];
  const res = await fetchWithTimeout('https://mis.taifex.com.tw/futures/api/getQuoteDetail', {
    method: 'POST',
    headers: MIS_HEADERS,
    body: JSON.stringify({ SymbolID: symbolIds })
  });
  if (!res.ok) throw new Error(`getQuoteDetail HTTP ${res.status}`);
  const json = await res.json();
  return json?.RtData?.QuoteList || [];
}

export async function fetchChartData1M(symbolId) {
  const res = await fetchWithTimeout('https://mis.taifex.com.tw/futures/api/getChartData1M', {
    method: 'POST',
    headers: MIS_HEADERS,
    body: JSON.stringify({ SymbolID: symbolId })
  });
  if (!res.ok) throw new Error(`getChartData1M HTTP ${res.status}`);
  const json = await res.json();
  return json?.RtData || null;
}

/**
 * Resolve TAIEX spot & active futures contracts for both Regular (日盤) and After-Hours (夜盤)
 */
export async function fetchContractsSnapshot(productKey = 'TX') {
  const prod = PRODUCT_MAP[productKey] || PRODUCT_MAP.TX;
  const [regList, ahList] = await Promise.all([
    fetchQuoteList('0', prod.cid),
    fetchQuoteList('1', prod.cid)
  ]);

  const spot = regList.find(q => q.SymbolID?.endsWith('-S')) || ahList.find(q => q.SymbolID?.endsWith('-P')) || null;

  // Filter outright futures contracts (exclude spreads containing '/' and spot '-S'/'-P')
  const isOutright = (q, suffix) =>
    q.SymbolID &&
    q.SymbolID.endsWith(suffix) &&
    !q.SymbolID.includes('/') &&
    q.SymbolID.startsWith(prod.cid);

  const regContracts = regList.filter(q => isOutright(q, '-F'));
  const ahContracts = ahList.filter(q => isOutright(q, '-M'));

  return { spot, regContracts, ahContracts };
}

/**
 * Parse YYYY/MM/DD string into YYYY-MM-DD
 */
function normDateSlash(s) {
  const parts = String(s || '').trim().split('/');
  if (parts.length !== 3) return null;
  return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
}

function toNum(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '-' || s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Fetch official TAIFEX daily futures CSV for a date window (max 30 calendar days per call).
 * Returns map: { [YYYY-MM-DD]: { regular: bar|null, afterhours: bar|null } }
 */
export async function fetchHistoricalDailyChunk(startYmd, endYmd, productKey = 'TX') {
  const prod = PRODUCT_MAP[productKey] || PRODUCT_MAP.TX;
  const form = new URLSearchParams({
    down_type: '1',
    commodity_id: prod.csvCode,
    queryStartDate: startYmd.replace(/-/g, '/'),
    queryEndDate: endYmd.replace(/-/g, '/')
  });

  const res = await fetchWithTimeout('https://www.taifex.com.tw/cht/3/futDataDown', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA
    },
    body: form.toString()
  }, 15000);

  if (!res.ok) throw new Error(`futDataDown HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder('big5').decode(buf);
  if (text.includes('<!DOCTYPE') || text.includes('alert(')) {
    return {};
  }

  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) return {};

  // Group by date & session, then pick front-month (highest volume outright contract, fallback earliest month)
  const grouped = new Map();

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length < 18) continue;
    const dateStr = normDateSlash(cols[0]);
    const contract = (cols[1] || '').trim();
    const expiry = (cols[2] || '').trim();
    const sessionRaw = (cols[17] || '').trim();

    if (!dateStr || contract !== prod.csvCode) continue;
    if (!expiry || expiry.includes('/')) continue; // exclude calendar spreads

    const open = toNum(cols[3]);
    const high = toNum(cols[4]);
    const low = toNum(cols[5]);
    const close = toNum(cols[6]);
    const volume = toNum(cols[9]) || 0;
    const settlement = toNum(cols[10]);
    const oi = toNum(cols[11]) || 0;

    if (open === null || high === null || low === null || close === null) continue;

    const session = sessionRaw === '盤後' ? 'afterhours' : sessionRaw === '一般' ? 'regular' : null;
    if (!session) continue;

    const key = `${dateStr}|${session}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ date: dateStr, expiry, open, high, low, close, volume, settlement, oi, session });
  }

  const result = {};
  for (const [key, rows] of grouped.entries()) {
    const [dateStr, session] = key.split('|');
    // Pick front-month: sort by volume descending (handles rollover day accurately), tiebreak earliest expiry
    rows.sort((a, b) => (b.volume - a.volume) || a.expiry.localeCompare(b.expiry));
    const best = rows[0];
    if (!result[dateStr]) result[dateStr] = { regular: null, afterhours: null };
    result[dateStr][session] = {
      date: dateStr,
      expiry: best.expiry,
      open: best.open,
      high: best.high,
      low: best.low,
      close: best.close,
      volume: best.volume,
      settlement: best.settlement,
      oi: best.oi
    };
  }
  return result;
}

/**
 * Scrape list of available Daily_YYYY_MM_DD.zip filenames from TAIFEX previous 30 trading days page.
 */
export async function fetchAvailableTickZips() {
  const res = await fetchWithTimeout('https://www.taifex.com.tw/cht/3/dlFutPrevious30DaysSalesData', {
    headers: { 'User-Agent': UA }
  }, 15000);
  if (!res.ok) throw new Error(`dlFutPrevious30DaysSalesData HTTP ${res.status}`);
  const html = await res.text();
  const matches = [...html.matchAll(/Daily_(\d{4})_(\d{2})_(\d{2})\.zip/g)];
  const seen = new Set();
  const files = [];
  for (const m of matches) {
    const filename = m[0];
    if (!seen.has(filename)) {
      seen.add(filename);
      files.push({
        filename,
        tradeDate: `${m[1]}-${m[2]}-${m[3]}`
      });
    }
  }
  // Most recent first
  files.sort((a, b) => b.tradeDate.localeCompare(a.tradeDate));
  return files;
}

/**
 * Parse YYYYMMDD + HHMMSS (Asia/Taipei UTC+8) into Unix epoch seconds
 */
export function taipeiToEpoch(yyyymmdd, hhmmss) {
  const y = Number(yyyymmdd.slice(0, 4));
  const mo = Number(yyyymmdd.slice(4, 6)) - 1;
  const d = Number(yyyymmdd.slice(6, 8));
  const hh = Number(hhmmss.slice(0, 2));
  const mm = Number(hhmmss.slice(2, 4));
  const ss = Number(hhmmss.slice(4, 6) || '0');
  // Asia/Taipei is fixed UTC+8 (no DST)
  return Math.floor((Date.UTC(y, mo, d, hh, mm, ss) - 8 * 3600 * 1000) / 1000);
}

/**
 * Download a Daily_YYYY_MM_DD.zip from TAIFEX and aggregate ticks into 1-minute OHLCV candles
 * for TX, MTX, TMF (all three in one single pass so switching products is instant!).
 */
export async function downloadAndAggregateTickZip(filename) {
  const url = `https://www.taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/${filename}`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } }, 30000);
  if (!res.ok) throw new Error(`Zip ${filename} HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = new AdmZip(buf);
  const entry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.csv'));
  if (!entry) return null;

  // ASCII/Latin1 fast decode is safe for numeric tick rows (we only need cols 0..5!)
  const raw = entry.getData().toString('latin1');
  const lines = raw.split(/\r?\n/);

  // Pass 1: count volume per (product, expiry) to identify front-month cleanly
  const targetProducts = new Set(['TX', 'MTX', 'TMF']);
  const expiryVol = { TX: new Map(), MTX: new Map(), TMF: new Map() };
  const parsedRows = { TX: [], MTX: [], TMF: [] };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const c1 = line.indexOf(',');
    if (c1 < 0) continue;
    const c2 = line.indexOf(',', c1 + 1);
    if (c2 < 0) continue;

    const prod = line.slice(c1 + 1, c2).trim();
    if (!targetProducts.has(prod)) continue;

    const c3 = line.indexOf(',', c2 + 1);
    const c4 = line.indexOf(',', c3 + 1);
    const c5 = line.indexOf(',', c4 + 1);
    const c6 = line.indexOf(',', c5 + 1);
    if (c3 < 0 || c4 < 0 || c5 < 0 || c6 < 0) continue;

    const expiry = line.slice(c2 + 1, c3).trim();
    if (!expiry || expiry.includes('/')) continue;

    const dateStr = line.slice(0, c1).trim();
    const timeStr = line.slice(c3 + 1, c4).trim().padStart(6, '0');
    const price = Number(line.slice(c4 + 1, c5).trim());
    const volBS = Number(line.slice(c5 + 1, c6).trim());

    if (!Number.isFinite(price) || price <= 0) continue;
    const vol = Number.isFinite(volBS) ? volBS / 2 : 0;

    const vm = expiryVol[prod];
    vm.set(expiry, (vm.get(expiry) || 0) + vol);
    parsedRows[prod].push({ dateStr, expiry, timeStr, price, vol });
  }

  const out = {};
  for (const prod of ['TX', 'MTX', 'TMF']) {
    const vm = expiryVol[prod];
    if (vm.size === 0) {
      out[prod] = [];
      continue;
    }
    let frontExpiry = null;
    let maxVol = -1;
    for (const [exp, v] of vm.entries()) {
      if (v > maxVol) {
        maxVol = v;
        frontExpiry = exp;
      }
    }

    // Aggregate front-month ticks into 1-minute buckets
    const buckets = new Map();
    for (const row of parsedRows[prod]) {
      if (row.expiry !== frontExpiry) continue;
      const hh = Number(row.timeStr.slice(0, 2));
      const mm = Number(row.timeStr.slice(2, 4));
      const mins = hh * 60 + mm;

      // Regular session: 08:45 (525) to 13:45 (825)
      // After-hours session: 15:00 (900) to 23:59 or 00:00 to 05:00 (300)
      let session = null;
      let normHh = hh;
      let normMm = mm;
      if (mins >= 525 && mins <= 825) {
        session = 'regular';
        // Clamp 13:45:00 closing tick into 13:44 bucket
        if (mins === 825) { normHh = 13; normMm = 44; }
      } else if (mins >= 900 || mins <= 300) {
        session = 'afterhours';
        // Clamp 05:00:00 closing tick into 04:59 bucket
        if (mins === 300) { normHh = 4; normMm = 59; }
      } else {
        continue;
      }

      const minuteKey = `${row.dateStr}${String(normHh).padStart(2, '0')}${String(normMm).padStart(2, '0')}`;
      const epoch = taipeiToEpoch(row.dateStr, `${String(normHh).padStart(2, '0')}${String(normMm).padStart(2, '0')}00`);

      let b = buckets.get(minuteKey);
      if (!b) {
        b = {
          time: epoch,
          date: row.dateStr,
          hhmm: `${String(normHh).padStart(2, '0')}${String(normMm).padStart(2, '0')}`,
          session,
          open: row.price,
          high: row.price,
          low: row.price,
          close: row.price,
          volume: Math.round(row.vol)
        };
        buckets.set(minuteKey, b);
      } else {
        if (row.price > b.high) b.high = row.price;
        if (row.price < b.low) b.low = row.price;
        b.close = row.price;
        b.volume += Math.round(row.vol);
      }
    }

    const bars = [...buckets.values()].sort((a, b) => a.time - b.time);
    out[prod] = bars;
  }

  return out;
}

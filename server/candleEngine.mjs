import { taipeiToEpoch } from './taifexApi.mjs';

export function shiftCalendarDate(yyyymmdd, deltaDays) {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6)) - 1;
  const d = Number(yyyymmdd.slice(6, 8));
  const dt = new Date(Date.UTC(y, m, d + deltaDays));
  const yy = String(dt.getUTCFullYear());
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

export function formatYmdDash(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return null;
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

export function nextWeekdayYmd(yyyymmdd) {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6)) - 1;
  const d = Number(yyyymmdd.slice(6, 8));
  const dt = new Date(Date.UTC(y, m, d + 1));
  // Skip Saturday (6) and Sunday (0)
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  const yy = String(dt.getUTCFullYear());
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getTaipeiNowYmd() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  return { yyyymmdd: `${y}${m}${d}`, hhmm: `${hh}${mm}`, hh: now.getUTCHours() };
}

/**
 * Parse TAIFEX MIS getChartData1M response into canonical 1-minute candles.
 * Note: MIS getChartData1M bar timestamps represent the bar END minute:
 *   e.g. '084600' = 08:45 bar, '134500' = 13:44 bar,
 *        '150100' = 15:00 bar, '000000' = 23:59 bar, '050000' = 04:59 bar.
 */
export function parseMis1MTicks(rtData, session) {
  const ticks = rtData?.Ticks;
  if (!Array.isArray(ticks) || ticks.length === 0) return [];

  const quote = rtData?.Quote || {};
  const nowInfo = getTaipeiNowYmd();
  const qDate = (quote.CDate && quote.CDate.length === 8) ? quote.CDate : nowInfo.yyyymmdd;
  const qTime = (quote.CTime && quote.CTime.length >= 4) ? quote.CTime : `${nowInfo.hhmm}00`;
  const qHour = Number(qTime.slice(0, 2));

  // For afterhours session (15:00 ~ 05:00 next day):
  // Determine the evening start calendar date (startDate) and morning calendar date (nextDate).
  let eveningDate = qDate;
  let morningDate = shiftCalendarDate(qDate, 1);
  if (session === 'afterhours' && qHour < 12) {
    eveningDate = shiftCalendarDate(qDate, -1);
    morningDate = qDate;
  }

  const bars = [];
  for (const row of ticks) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const rawT = String(row[0]).padStart(6, '0');
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    const v = Number(row[5]) || 0;
    if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) continue;

    const rawHh = Number(rawT.slice(0, 2));
    const rawMm = Number(rawT.slice(2, 4));

    // Convert end-minute to start-minute (-1 minute)
    let startTotalMins = rawHh * 60 + rawMm - 1;
    let barDate = qDate;

    if (session === 'afterhours') {
      if (startTotalMins < 0) {
        // rawT was 00:00:00 -> bar start is 23:59 of eveningDate
        startTotalMins = 23 * 60 + 59;
        barDate = eveningDate;
      } else if (startTotalMins >= 14 * 60) {
        barDate = eveningDate;
      } else {
        barDate = morningDate;
      }
    } else {
      if (startTotalMins < 0) startTotalMins = 0;
      barDate = qDate;
    }

    const hh = Math.floor(startTotalMins / 60);
    const mm = startTotalMins % 60;
    const hhStr = String(hh).padStart(2, '0');
    const mmStr = String(mm).padStart(2, '0');
    const epoch = taipeiToEpoch(barDate, `${hhStr}${mmStr}00`);

    bars.push({
      time: epoch,
      date: barDate,
      hhmm: `${hhStr}${mmStr}`,
      session,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: Math.round(v)
    });
  }

  bars.sort((a, b) => a.time - b.time);
  return bars;
}

/**
 * Merge historical 1m bars with live MIS 1m bars and latest live tick quote.
 */
export function merge1MBars(historicalBars, liveRegBars, liveAhBars, liveQuoteReg, liveQuoteAh) {
  const byTime = new Map();

  for (const b of historicalBars || []) {
    byTime.set(b.time, b);
  }
  for (const b of liveRegBars || []) {
    byTime.set(b.time, b);
  }
  for (const b of liveAhBars || []) {
    byTime.set(b.time, b);
  }

  // Apply latest live tick price to current forming 1-min bar so the chart ticks in real time
  // (skip synthetic daily OpenAPI quotes which represent full-session totals, not live 1m ticks)
  const applyLiveTick = (q, session) => {
    if (!q || q._source === 'openapi' || !q.CLastPrice || !q.CDate || !q.CTime) return;
    const price = Number(q.CLastPrice);
    if (!Number.isFinite(price) || price <= 0) return;

    const hh = Number(q.CTime.slice(0, 2));
    const mm = Number(q.CTime.slice(2, 4));
    const mins = hh * 60 + mm;

    let normHh = hh;
    let normMm = mm;
    if (session === 'regular') {
      if (mins < 525 || mins > 825) return;
      if (mins === 825) { normHh = 13; normMm = 44; }
    } else {
      if (mins > 300 && mins < 900) return;
      if (mins === 300) { normHh = 4; normMm = 59; }
    }

    const hhStr = String(normHh).padStart(2, '0');
    const mmStr = String(normMm).padStart(2, '0');
    const epoch = taipeiToEpoch(q.CDate, `${hhStr}${mmStr}00`);
    const existing = byTime.get(epoch);
    if (existing) {
      byTime.set(epoch, {
        ...existing,
        high: Math.max(existing.high, price),
        low: Math.min(existing.low, price),
        close: price
      });
    } else {
      byTime.set(epoch, {
        time: epoch,
        date: q.CDate,
        hhmm: `${hhStr}${mmStr}`,
        session,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: Number(q.CSingleVolume) || 0
      });
    }
  };

  applyLiveTick(liveQuoteReg, 'regular');
  applyLiveTick(liveQuoteAh, 'afterhours');

  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Aggregate 1-minute bars into 5m or 1h candles.
 * - 5m: standard 5-minute boundaries (08:45, 08:50, ..., 15:00, 15:05, ...)
 * - 1h: Taiwan futures session-aligned 60-minute bars:
 *       Regular: 08:45, 09:45, 10:45, 11:45, 12:45
 *       After-hours: 15:00, 16:00, ..., 04:00
 */
export function aggregateIntraday(bars1m, tf, sessionFilter = 'all') {
  const filtered = sessionFilter === 'all'
    ? bars1m
    : bars1m.filter(b => b.session === sessionFilter);

  const buckets = new Map();

  for (const b of filtered) {
    const hh = Number(b.hhmm.slice(0, 2));
    const mm = Number(b.hhmm.slice(2, 4));
    let bucketEpoch;

    if (tf === '1m') {
      bucketEpoch = b.time;
    } else if (tf === '5m') {
      bucketEpoch = b.time - (mm % 5) * 60;
    } else if (tf === '1h') {
      if (b.session === 'regular') {
        const mins = hh * 60 + mm;
        const offset = Math.max(0, mins - (8 * 60 + 45));
        const bucketMins = (8 * 60 + 45) + Math.floor(offset / 60) * 60;
        const bHh = String(Math.floor(bucketMins / 60)).padStart(2, '0');
        const bMm = String(bucketMins % 60).padStart(2, '0');
        bucketEpoch = taipeiToEpoch(b.date, `${bHh}${bMm}00`);
      } else {
        const bHh = String(hh).padStart(2, '0');
        bucketEpoch = taipeiToEpoch(b.date, `${bHh}0000`);
      }
    } else {
      bucketEpoch = b.time;
    }

    let cur = buckets.get(bucketEpoch);
    if (!cur) {
      cur = {
        time: bucketEpoch,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        session: b.session
      };
      buckets.set(bucketEpoch, cur);
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }

  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

/**
 * Build Daily K candles from cached TAIFEX historical daily data + today's live quotes.
 */
export function buildDailyCandles(dailyMap, sessionFilter = 'all', liveRegQuote = null, liveAhQuote = null) {
  const merged = new Map();

  for (const [dateStr, sessions] of Object.entries(dailyMap || {})) {
    merged.set(dateStr, {
      regular: sessions.regular ? { ...sessions.regular } : null,
      afterhours: sessions.afterhours ? { ...sessions.afterhours } : null
    });
  }

  const quoteToBar = (q) => {
    if (!q) return null;
    const o = Number(q.COpenPrice);
    const h = Number(q.CHighPrice);
    const l = Number(q.CLowPrice);
    const c = Number(q.CLastPrice);
    const v = Number(q.CTotalVolume) || 0;
    if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) return null;
    return {
      open: o,
      high: Number.isFinite(h) && h > 0 ? Math.max(h, o, c) : Math.max(o, c),
      low: Number.isFinite(l) && l > 0 ? Math.min(l, o, c) : Math.min(o, c),
      close: c,
      volume: v
    };
  };

  // Merge live Regular session quote
  const regBar = quoteToBar(liveRegQuote);
  if (regBar && liveRegQuote?.CDate?.length === 8) {
    const regDate = formatYmdDash(liveRegQuote.CDate);
    const entry = merged.get(regDate) || { regular: null, afterhours: null };
    entry.regular = regBar;
    merged.set(regDate, entry);
  }

  // Merge live After-Hours session quote onto its true TAIFEX trade date:
  // - TAIFEX trade date D = [previous evening 15:00 ~ D 05:00 after-hours] + [D 08:45 ~ 13:45 regular].
  // - Synthetic '_source === openapi' quotes already carry their official TAIFEX trade date D (never shift).
  // - Live evening quotes (hh >= 14, i.e. 15:00-23:59) belong to the NEXT weekday's trade date.
  // - Live post-midnight quotes (00:00-05:00):
  //   * Yahoo ('yahoo') already uses the real Taipei calendar date (equals upcoming trade date D).
  //   * TAIFEX MIS may keep yesterday's CDate after midnight while reg is also yesterday's CDate;
  //     only shift to nextWeekdayYmd when MIS CDate === reg CDate AND we are NOT in today's regular session.
  const ahBar = quoteToBar(liveAhQuote);
  if (ahBar && liveAhQuote?.CDate?.length === 8) {
    let ahTradeDate;
    if (liveAhQuote._source === 'openapi') {
      ahTradeDate = formatYmdDash(liveAhQuote.CDate);
    } else {
      const hh = Number((liveAhQuote.CTime || '150000').slice(0, 2));
      const nowTp = new Date(Date.now() + 8 * 3600 * 1000);
      const todayYmd = `${nowTp.getUTCFullYear()}${String(nowTp.getUTCMonth() + 1).padStart(2, '0')}${String(nowTp.getUTCDate()).padStart(2, '0')}`;
      const nowHh = nowTp.getUTCHours();
      const isMisPostMidnightSameDate = (
        liveAhQuote._source !== 'yahoo'
        && liveRegQuote?.CDate
        && liveAhQuote.CDate === liveRegQuote.CDate
        && (liveAhQuote.CDate < todayYmd || nowHh < 8)
      );
      ahTradeDate = (hh >= 14 || isMisPostMidnightSameDate)
        ? nextWeekdayYmd(liveAhQuote.CDate)
        : formatYmdDash(liveAhQuote.CDate);
    }
    const entry = merged.get(ahTradeDate) || { regular: null, afterhours: null };
    entry.afterhours = ahBar;
    merged.set(ahTradeDate, entry);
  }

  const dates = [...merged.keys()].sort();
  const candles = [];

  for (const dateStr of dates) {
    const { regular, afterhours } = merged.get(dateStr);
    if (sessionFilter === 'regular') {
      if (!regular) continue;
      candles.push({
        time: dateStr,
        open: regular.open,
        high: regular.high,
        low: regular.low,
        close: regular.close,
        volume: regular.volume || 0,
        session: 'regular'
      });
    } else if (sessionFilter === 'afterhours') {
      if (!afterhours) continue;
      candles.push({
        time: dateStr,
        open: afterhours.open,
        high: afterhours.high,
        low: afterhours.low,
        close: afterhours.close,
        volume: afterhours.volume || 0,
        session: 'afterhours'
      });
    } else {
      // Combined 全盤: Night session leads into Regular session of same trade date
      if (!regular && !afterhours) continue;
      const open = afterhours ? afterhours.open : regular.open;
      const close = regular ? regular.close : afterhours.close;
      const high = Math.max(
        afterhours ? afterhours.high : -Infinity,
        regular ? regular.high : -Infinity
      );
      const low = Math.min(
        afterhours ? afterhours.low : Infinity,
        regular ? regular.low : Infinity
      );
      const volume = (afterhours?.volume || 0) + (regular?.volume || 0);
      candles.push({
        time: dateStr,
        open,
        high,
        low,
        close,
        volume,
        session: regular && afterhours ? 'all' : (regular ? 'regular' : 'afterhours')
      });
    }
  }

  return candles;
}

/**
 * Aggregate Daily K candles into Weekly K candles (keyed by Monday YYYY-MM-DD).
 */
export function aggregateWeeklyCandles(dailyCandles) {
  const weeks = new Map();

  for (const d of dailyCandles) {
    const [y, m, day] = d.time.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, day));
    const dow = dt.getUTCDay(); // 0=Sun, 1=Mon, ...
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    dt.setUTCDate(dt.getUTCDate() + diffToMon);
    const monStr = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;

    let w = weeks.get(monStr);
    if (!w) {
      w = {
        time: monStr,
        open: d.open,
        high: d.high,
        low: d.low,
        close: d.close,
        volume: d.volume || 0,
        session: d.session
      };
      weeks.set(monStr, w);
    } else {
      if (d.high > w.high) w.high = d.high;
      if (d.low < w.low) w.low = d.low;
      w.close = d.close;
      w.volume += d.volume || 0;
    }
  }

  return [...weeks.values()].sort((a, b) => a.time.localeCompare(b.time));
}

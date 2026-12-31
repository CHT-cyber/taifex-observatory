import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PRODUCT_MAP,
  fetchContractsSnapshot,
  fetchQuoteDetail,
  fetchChartData1M,
  fetchHistoricalDailyChunk,
  fetchAvailableTickZips,
  downloadAndAggregateTickZip
} from './taifexApi.mjs';
import {
  parseMis1MTicks,
  merge1MBars,
  aggregateIntraday,
  buildDailyCandles,
  aggregateWeeklyCandles
} from './candleEngine.mjs';
import {
  YAHOO_SYMBOL_MAP,
  fetchYahooFuturesSnapshot,
  fetchYahooIntraday1M,
  fetchOpenApiDailyFut
} from './yahooApi.mjs';

const DATA_DIR = path.resolve(process.cwd(), 'data');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) {
    console.warn(`[cache] Failed reading ${filePath}:`, e.message);
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  try {
    ensureDataDir();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, filePath);
  } catch (e) {
    console.warn(`[cache] Failed writing ${filePath}:`, e.message);
  }
}

function formatYmd(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function detectLiveSession() {
  const nowTaipei = new Date(Date.now() + 8 * 3600 * 1000);
  const dow = nowTaipei.getUTCDay(); // 0=Sun, 6=Sat
  const mins = nowTaipei.getUTCHours() * 60 + nowTaipei.getUTCMinutes();

  // Regular session: Mon-Fri 08:45 ~ 13:45
  if (dow >= 1 && dow <= 5 && mins >= 525 && mins <= 825) {
    return { active: 'regular', label: '日盤交易中', isLive: true };
  }
  // After-hours session: Mon-Fri 15:00 ~ 23:59, or Tue-Sat 00:00 ~ 05:00
  if ((dow >= 1 && dow <= 5 && mins >= 900) || (dow >= 2 && dow <= 6 && mins <= 300)) {
    return { active: 'afterhours', label: '夜盤交易中', isLive: true };
  }
  // Outside trading hours: show most recent session
  if (dow >= 1 && dow <= 5 && mins > 825 && mins < 900) {
    return { active: 'regular', label: '日盤已收盤（待夜盤開盤）', isLive: false };
  }
  return { active: 'afterhours', label: '盤休中', isLive: false };
}

export class TaifexDataStore extends EventEmitter {
  constructor() {
    super();
    ensureDataDir();

    this.activeProduct = 'TX';
    this.activeContractIdx = 0; // 0 = front-month, 1 = next-month
    this.spotQuote = null;
    this.contracts = {
      TX: { reg: [], ah: [] },
      MTX: { reg: [], ah: [] },
      TMF: { reg: [], ah: [] }
    };
    this.liveDetail = {
      regular: null,
      afterhours: null
    };
    this.live1M = {
      regular: [],
      afterhours: []
    };

    // Real-time tick tape (most recent first, up to 200 items)
    this.tickTape = [];
    this.lastTickKey = { regular: null, afterhours: null };
    this.lastTickPrice = { regular: null, afterhours: null };

    // Disk-cached historical datasets
    this.dailyCache = {
      TX: readJsonSafe(path.join(DATA_DIR, 'daily_cache_TX.json'), { days: {}, fetchedRanges: [] }),
      MTX: readJsonSafe(path.join(DATA_DIR, 'daily_cache_MTX.json'), { days: {}, fetchedRanges: [] }),
      TMF: readJsonSafe(path.join(DATA_DIR, 'daily_cache_TMF.json'), { days: {}, fetchedRanges: [] })
    };
    this.intradayCache = readJsonSafe(path.join(DATA_DIR, 'intraday_cache.json'), {
      loadedDates: [],
      bars: { TX: [], MTX: [], TMF: [] }
    });
    this.benchmarks20y = readJsonSafe(
      path.join(DATA_DIR, 'benchmarks_20y.json'),
      readJsonSafe(path.join(DATA_DIR, 'benchmarks_15y.json'), null)
    );

    this.backfillStatus = {
      daily: { state: 'idle', done: 0, total: 0, message: '' },
      intraday: { state: 'idle', done: 0, total: 0, message: '' }
    };

    this.lastPollError = null;
    this.lastUpdateTs = null;
    this.liveSource = 'yahoo'; // 'mis' | 'yahoo'
    this._misBlockedUntil = 0;
    this._pollTimer = null;
    this._chart1MTimer = null;
    this._contractsTimer = null;
    this._backfillRunning = { daily: new Set(), intraday: false };
  }

  _buildLatestDailySyntheticQuote(productKey, sess) {
    const days = this.dailyCache[productKey]?.days || {};
    const dates = Object.keys(days).sort();
    for (let i = dates.length - 1; i >= 0; i--) {
      const d = dates[i];
      const bar = days[d]?.[sess];
      if (bar && bar.close > 0) {
        // Find previous trading day's close for reference price
        let refClose = bar.open;
        for (let j = i - 1; j >= 0; j--) {
          const prev = days[dates[j]]?.regular || days[dates[j]]?.afterhours;
          if (prev && prev.close > 0) { refClose = prev.close; break; }
        }
        const diff = bar.close - refClose;
        const diffRate = refClose > 0 ? (diff / refClose) * 100 : 0;
        const cfg = YAHOO_SYMBOL_MAP[productKey] || YAHOO_SYMBOL_MAP.TX;
        return {
          SymbolID: `${cfg.symbol}`,
          DispCName: cfg.name,
          DispEName: cfg.enName,
          Status: 'TC',
          COpenPrice: String(bar.open),
          CHighPrice: String(bar.high),
          CLowPrice: String(bar.low),
          CLastPrice: String(bar.close),
          CRefPrice: String(refClose),
          CDiff: diff.toFixed(2),
          CDiffRate: diffRate.toFixed(2),
          CTotalVolume: String(bar.volume || 0),
          OpenInterest: bar.oi ? String(bar.oi) : '',
          CDate: d.replace(/-/g, ''),
          CTime: sess === 'regular' ? '134500' : '050000',
          _source: 'openapi'
        };
      }
    }
    return null;
  }

  getActiveSymbols() {
    const c = this.contracts[this.activeProduct] || { reg: [], ah: [] };
    const idx = Math.min(this.activeContractIdx, Math.max(0, c.reg.length - 1));
    const regSym = c.reg[idx]?.SymbolID || c.reg[0]?.SymbolID || null;
    const ahSym = c.ah[idx]?.SymbolID || c.ah[0]?.SymbolID || null;
    return {
      regSym,
      ahSym,
      regMeta: c.reg[idx] || c.reg[0] || null,
      ahMeta: c.ah[idx] || c.ah[0] || null
    };
  }

  async start() {
    await this.refreshContracts(this.activeProduct);
    await Promise.allSettled([
      this.pollLiveDetail(),
      this.refreshLive1M()
    ]);

    // Periodic live quote detail polling (every 1.5s)
    this._pollTimer = setInterval(() => {
      this.pollLiveDetail().catch(err => {
        this.lastPollError = err.message;
      });
    }, 1500);

    // Periodic 1M chart refresh (every 15s)
    this._chart1MTimer = setInterval(() => {
      this.refreshLive1M().catch(() => {});
    }, 15000);

    // Periodic contract list & spot refresh (every 6s)
    this._contractsTimer = setInterval(() => {
      this.refreshContracts(this.activeProduct).catch(() => {});
    }, 6000);

    // Non-blocking historical backfill
    this.startDailyBackfill(this.activeProduct);
    this.startIntradayBackfill();
  }

  stop() {
    clearInterval(this._pollTimer);
    clearInterval(this._chart1MTimer);
    clearInterval(this._contractsTimer);
  }

  async setSelection(productKey, contractIdx = 0) {
    if (!PRODUCT_MAP[productKey]) productKey = 'TX';
    const changed = (this.activeProduct !== productKey) || (this.activeContractIdx !== contractIdx);
    this.activeProduct = productKey;
    this.activeContractIdx = Number(contractIdx) || 0;

    if (changed) {
      this.tickTape = [];
      this.lastTickKey = { regular: null, afterhours: null };
      this.lastTickPrice = { regular: null, afterhours: null };
      this.liveDetail = { regular: null, afterhours: null };
      this.live1M = { regular: [], afterhours: [] };
    }

    await this.refreshContracts(this.activeProduct);
    await Promise.allSettled([
      this.pollLiveDetail(),
      this.refreshLive1M()
    ]);

    this.startDailyBackfill(this.activeProduct);
    this.emit('selection', this.getBootstrapPayload());
  }

  async refreshContracts(productKey = this.activeProduct) {
    if (Date.now() >= this._misBlockedUntil) {
      try {
        const snap = await fetchContractsSnapshot(productKey);
        if (snap.spot) this.spotQuote = snap.spot;
        if (snap.regContracts.length > 0 || snap.ahContracts.length > 0) {
          this.contracts[productKey] = {
            reg: snap.regContracts,
            ah: snap.ahContracts
          };
          this.liveSource = 'mis';
          this.lastPollError = null;
          return;
        }
      } catch (err) {
        if (String(err.message).includes('403')) {
          this._misBlockedUntil = Date.now() + 10 * 60 * 1000;
          console.warn('[contracts] TAIFEX MIS returned 403 (Cloudflare); switching seamlessly to Yahoo Taiwan WTX& + TAIFEX OpenAPI.');
        } else {
          console.warn('[contracts] MIS refresh failed, falling back to Yahoo:', err.message);
        }
      }
    }

    // Fallback to Yahoo Taiwan front-month contract definition
    const yCfg = YAHOO_SYMBOL_MAP[productKey] || YAHOO_SYMBOL_MAP.TX;
    this.contracts[productKey] = {
      reg: [{ SymbolID: yCfg.symbol, DispCName: yCfg.name, DispEName: yCfg.enName }],
      ah: [{ SymbolID: yCfg.symbol, DispCName: yCfg.name, DispEName: yCfg.enName }]
    };
    this.liveSource = 'yahoo';
  }

  async pollLiveDetail() {
    let regQ = null;
    let ahQ = null;

    const tryMis = (this.liveSource === 'mis' && Date.now() >= this._misBlockedUntil);
    if (tryMis) {
      try {
        const { regSym, ahSym } = this.getActiveSymbols();
        const syms = [regSym, ahSym].filter(s => s && !s.endsWith('&'));
        if (syms.length > 0) {
          const list = await fetchQuoteDetail(syms);
          regQ = list.find(q => q.SymbolID === regSym) || null;
          ahQ = list.find(q => q.SymbolID === ahSym) || null;
        }
      } catch (err) {
        if (String(err.message).includes('403')) {
          this._misBlockedUntil = Date.now() + 10 * 60 * 1000;
        }
        this.liveSource = 'yahoo';
      }
    }

    // Use Yahoo Taiwan WTX& / WMT& / WTM& + ^TWII whenever MIS is unavailable or blocked
    if (!regQ && !ahQ) {
      const ySnap = await fetchYahooFuturesSnapshot(this.activeProduct);
      if (ySnap.spot) this.spotQuote = ySnap.spot;
      if (ySnap.quote) {
        if (ySnap.session === 'regular') {
          regQ = ySnap.quote;
          if (!this.liveDetail.afterhours) {
            ahQ = this._buildLatestDailySyntheticQuote(this.activeProduct, 'afterhours');
          }
        } else {
          ahQ = ySnap.quote;
          if (!this.liveDetail.regular) {
            regQ = this._buildLatestDailySyntheticQuote(this.activeProduct, 'regular');
          }
        }
      }
      this.liveSource = 'yahoo';
    }

    if (regQ) this.liveDetail.regular = regQ;
    if (ahQ) this.liveDetail.afterhours = ahQ;
    this.lastUpdateTs = Date.now();
    this.lastPollError = null;

    // Detect live tick on active session (or whichever updated)
    const sessionInfo = detectLiveSession();
    const newTicks = [];
    for (const [sessKey, q] of [['regular', regQ], ['afterhours', ahQ]]) {
      if (!q || !q.CLastPrice || !q.CTime) continue;
      const price = Number(q.CLastPrice);
      const totalVol = Number(q.CTotalVolume) || 0;
      const singleVol = Number(q.CSingleVolume) || 0;
      if (!Number.isFinite(price) || price <= 0) continue;

      const key = `${q.CDate}_${q.CTime}_${price}_${totalVol}`;
      if (this.lastTickKey[sessKey] !== key) {
        const prevPrice = this.lastTickPrice[sessKey];
        const delta = prevPrice !== null ? Number((price - prevPrice).toFixed(2)) : 0;
        const bid1 = Number(q.CBidPrice1) || 0;
        const ask1 = Number(q.CAskPrice1) || 0;
        let side = 'neutral';
        if (ask1 > 0 && price >= ask1) side = 'buy';
        else if (bid1 > 0 && price <= bid1) side = 'sell';
        else if (delta > 0) side = 'buy';
        else if (delta < 0) side = 'sell';

        const tickItem = {
          id: `${Date.now()}_${sessKey}_${Math.random().toString(36).slice(2, 6)}`,
          session: sessKey,
          time: `${q.CTime.slice(0, 2)}:${q.CTime.slice(2, 4)}:${q.CTime.slice(4, 6)}`,
          rawTime: q.CTime,
          price,
          delta,
          singleVol,
          totalVol,
          side
        };

        // Only push into tape if this is the active session OR tape is empty
        if (sessKey === sessionInfo.active || this.tickTape.length === 0) {
          this.tickTape.unshift(tickItem);
          if (this.tickTape.length > 200) this.tickTape.length = 200;
          newTicks.push(tickItem);
        }

        this.lastTickKey[sessKey] = key;
        this.lastTickPrice[sessKey] = price;
      }
    }

    this.emit('tick', {
      ts: this.lastUpdateTs,
      sessionInfo,
      product: this.activeProduct,
      contractIdx: this.activeContractIdx,
      spot: this.spotQuote,
      regular: this.liveDetail.regular,
      afterhours: this.liveDetail.afterhours,
      newTicks
    });
  }

  async refreshLive1M() {
    if (this.liveSource === 'mis' && Date.now() >= this._misBlockedUntil) {
      const { regSym, ahSym } = this.getActiveSymbols();
      let gotAny = false;
      const tasks = [];
      if (regSym && !regSym.endsWith('&')) {
        tasks.push(
          fetchChartData1M(regSym)
            .then(rt => {
              const parsed = parseMis1MTicks(rt, 'regular');
              if (parsed.length > 0) { this.live1M.regular = parsed; gotAny = true; }
            })
            .catch(() => {})
        );
      }
      if (ahSym && !ahSym.endsWith('&')) {
        tasks.push(
          fetchChartData1M(ahSym)
            .then(rt => {
              const parsed = parseMis1MTicks(rt, 'afterhours');
              if (parsed.length > 0) { this.live1M.afterhours = parsed; gotAny = true; }
            })
            .catch(() => {})
        );
      }
      await Promise.all(tasks);
      if (gotAny) return;
    }

    // Fallback to Yahoo Taiwan 1-minute bars (covers active night & day sessions cleanly)
    try {
      const y1m = await fetchYahooIntraday1M(this.activeProduct);
      if (y1m.regular.length > 0) this.live1M.regular = y1m.regular;
      if (y1m.afterhours.length > 0) this.live1M.afterhours = y1m.afterhours;
    } catch (err) {
      console.warn('[1M chart] Yahoo fallback failed:', err.message);
    }
  }

  /**
   * Backfill ~18 months (~540 calendar days -> ~360 trading days, ~75+ weeks) of official TAIFEX daily TX data.
   */
  async startDailyBackfill(productKey = 'TX') {
    if (this._backfillRunning.daily.has(productKey)) return;
    this._backfillRunning.daily.add(productKey);

    try {
      const cache = this.dailyCache[productKey] || { days: {}, fetchedRanges: [] };
      this.dailyCache[productKey] = cache;

      // Always sync latest trading day via official TAIFEX OpenAPI (sanctioned JSON, zero Cloudflare!)
      try {
        const latestOpenApi = await fetchOpenApiDailyFut(productKey);
        if (Object.keys(latestOpenApi).length > 0) {
          Object.assign(cache.days, latestOpenApi);
          writeJsonSafe(path.join(DATA_DIR, `daily_cache_${productKey}.json`), cache);
        }
      } catch (err) {
        console.warn(`[daily backfill ${productKey}] OpenAPI sync failed:`, err.message);
      }

      const nowTaipei = new Date(Date.now() + 8 * 3600 * 1000);
      const chunks = [];
      const totalDays = 540; // ~18 months for full Weekly MA60 + 扣抵值
      const step = 28;

      for (let offset = 0; offset < totalDays; offset += step) {
        const endDt = new Date(nowTaipei.getTime() - offset * 86400000);
        const startDt = new Date(nowTaipei.getTime() - Math.min(totalDays, offset + step - 1) * 86400000);
        const startStr = formatYmd(startDt);
        const endStr = formatYmd(endDt);
        const rangeKey = `${startStr}_${endStr}`;
        // Always re-fetch the newest chunk (offset === 0) so recent days stay up to date
        if (offset === 0 || !cache.fetchedRanges.includes(rangeKey)) {
          chunks.push({ startStr, endStr, rangeKey, isRecent: offset === 0 });
        }
      }

      if (chunks.length === 0) {
        this.backfillStatus.daily = { state: 'done', done: 1, total: 1, message: '日/周K 歷史資料已快取就緒' };
        this.emit('backfill', this.backfillStatus);
        return;
      }

      this.backfillStatus.daily = {
        state: 'loading',
        done: 0,
        total: chunks.length,
        message: `同步期交所日K歷史 (0/${chunks.length})`
      };
      this.emit('backfill', this.backfillStatus);

      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        try {
          const data = await fetchHistoricalDailyChunk(ch.startStr, ch.endStr, productKey);
          Object.assign(cache.days, data);
          if (!ch.isRecent && !cache.fetchedRanges.includes(ch.rangeKey)) {
            cache.fetchedRanges.push(ch.rangeKey);
          }
          writeJsonSafe(path.join(DATA_DIR, `daily_cache_${productKey}.json`), cache);
        } catch (err) {
          console.warn(`[daily backfill ${productKey}] chunk ${ch.rangeKey} failed:`, err.message);
          if (String(err.message).includes('403')) {
            this.backfillStatus.daily = {
              state: 'done',
              done: chunks.length,
              total: chunks.length,
              message: `日/周K 歷史就緒 (${Object.keys(cache.days).length} 交易日 · OpenAPI)`
            };
            this.emit('backfill', this.backfillStatus);
            break;
          }
        }

        this.backfillStatus.daily = {
          state: i + 1 === chunks.length ? 'done' : 'loading',
          done: i + 1,
          total: chunks.length,
          message: i + 1 === chunks.length
            ? `日/周K 歷史已同步 (${Object.keys(cache.days).length} 交易日)`
            : `同步期交所日K歷史 (${i + 1}/${chunks.length})`
        };
        this.emit('backfill', this.backfillStatus);

        if (i + 1 < chunks.length) {
          await new Promise(r => setTimeout(r, 220));
        }
      }
    } finally {
      this._backfillRunning.daily.delete(productKey);
    }
  }

  /**
   * Backfill last 16 trading days of official TAIFEX tick zips -> 1m candles
   * so 5m & 1h K-lines cover 3-4 full Fridays + full MA5/10/20/60 & 扣抵值.
   */
  async startIntradayBackfill() {
    if (this._backfillRunning.intraday) return;
    this._backfillRunning.intraday = true;

    try {
      const files = await fetchAvailableTickZips();
      const targetFiles = files.slice(0, 16); // Latest 16 trading days (~3-4 Fridays!)
      const toFetch = targetFiles.filter(f => !this.intradayCache.loadedDates.includes(f.tradeDate));

      if (toFetch.length === 0) {
        this.backfillStatus.intraday = {
          state: 'done',
          done: targetFiles.length,
          total: targetFiles.length,
          message: `分K 歷史已就緒 (${this.intradayCache.loadedDates.length} 交易日)`
        };
        this.emit('backfill', this.backfillStatus);
        return;
      }

      this.backfillStatus.intraday = {
        state: 'loading',
        done: 0,
        total: toFetch.length,
        message: `回補近 ${toFetch.length} 日分K資料 (0/${toFetch.length})`
      };
      this.emit('backfill', this.backfillStatus);

      for (let i = 0; i < toFetch.length; i++) {
        const f = toFetch[i];
        try {
          const parsed = await downloadAndAggregateTickZip(f.filename);
          if (parsed) {
            for (const prod of ['TX', 'MTX', 'TMF']) {
              const existing = this.intradayCache.bars[prod] || [];
              const map = new Map(existing.map(b => [b.time, b]));
              for (const b of parsed[prod] || []) {
                map.set(b.time, b);
              }
              // Keep at most last 20 trading days (~24,000 1m bars) to cover 4 full Fridays cleanly
              const sorted = [...map.values()].sort((a, b) => a.time - b.time);
              this.intradayCache.bars[prod] = sorted.slice(-24000);
            }
            if (!this.intradayCache.loadedDates.includes(f.tradeDate)) {
              this.intradayCache.loadedDates.push(f.tradeDate);
              this.intradayCache.loadedDates.sort();
              if (this.intradayCache.loadedDates.length > 20) {
                this.intradayCache.loadedDates = this.intradayCache.loadedDates.slice(-20);
              }
            }
            writeJsonSafe(path.join(DATA_DIR, 'intraday_cache.json'), this.intradayCache);
          }
        } catch (err) {
          console.warn(`[intraday backfill] ${f.filename} failed:`, err.message);
        }

        this.backfillStatus.intraday = {
          state: i + 1 === toFetch.length ? 'done' : 'loading',
          done: i + 1,
          total: toFetch.length,
          message: i + 1 === toFetch.length
            ? `分K 歷史已就緒 (${this.intradayCache.loadedDates.length} 交易日)`
            : `回補近 ${toFetch.length} 日分K資料 (${i + 1}/${toFetch.length})`
        };
        this.emit('backfill', this.backfillStatus);

        if (i + 1 < toFetch.length) {
          await new Promise(r => setTimeout(r, 250));
        }
      }
    } catch (err) {
      console.warn('[intraday backfill] failed:', err.message);
      this.backfillStatus.intraday = { state: 'error', done: 0, total: 0, message: '分K歷史同步略過（僅顯示當日即時）' };
      this.emit('backfill', this.backfillStatus);
    } finally {
      this._backfillRunning.intraday = false;
    }
  }

  getCandles({ product = this.activeProduct, session = 'all', tf = '5m' } = {}) {
    const prod = PRODUCT_MAP[product] ? product : 'TX';
    const isSameAsActive = (prod === this.activeProduct && this.activeContractIdx === 0);

    if (tf === '5m' || tf === '1h' || tf === '1m') {
      const hist1m = this.intradayCache.bars[prod] || [];
      const merged1m = merge1MBars(
        hist1m,
        prod === this.activeProduct ? this.live1M.regular : [],
        prod === this.activeProduct ? this.live1M.afterhours : [],
        prod === this.activeProduct ? this.liveDetail.regular : null,
        prod === this.activeProduct ? this.liveDetail.afterhours : null
      );
      return aggregateIntraday(merged1m, tf, session);
    }

    const dailyMap = this.dailyCache[prod]?.days || {};
    const daily = buildDailyCandles(
      dailyMap,
      session,
      isSameAsActive ? this.liveDetail.regular : null,
      isSameAsActive ? this.liveDetail.afterhours : null
    );

    if (tf === '1w') {
      return aggregateWeeklyCandles(daily);
    }
    return daily;
  }

  /**
   * Compute pure-price Medium/Long-Term Long-Only Regime & Position-Tiering Summary:
   * - Hard Personal Discipline: No Long Below Daily MA60 (季線以下不做多)
   * - Weekly 20W Buffer Regime (100% / 20% low-turnover drawdown filter)
   * - 15-Year Historical Percentile of MA60 Bias & 120-Day High Drawdown
   * - 4-Step Right-Side Entry Checklist
   */
  getRegimeSummary(productKey = this.activeProduct, sessionFilter = 'all') {
    const prod = PRODUCT_MAP[productKey] ? productKey : 'TX';
    const isSameAsActive = (prod === this.activeProduct && this.activeContractIdx === 0);
    const dailyMap = this.dailyCache[prod]?.days || {};
    const daily = buildDailyCandles(
      dailyMap,
      sessionFilter === 'afterhours' ? 'all' : sessionFilter,
      isSameAsActive ? this.liveDetail.regular : null,
      isSameAsActive ? this.liveDetail.afterhours : null
    );
    const weekly = aggregateWeeklyCandles(daily);

    const calcSmaAt = (bars, endIdx, n) => {
      if (endIdx < n - 1) return null;
      let s = 0;
      for (let i = endIdx - n + 1; i <= endIdx; i++) s += bars[i].close;
      return Number((s / n).toFixed(2));
    };

    const lookupPercentile = (quantiles, value) => {
      if (!Array.isArray(quantiles) || quantiles.length < 2 || value === null) return null;
      if (value <= quantiles[0]) return 0;
      if (value >= quantiles[quantiles.length - 1]) return 100;
      for (let p = 1; p < quantiles.length; p++) {
        if (value <= quantiles[p]) {
          const prev = quantiles[p - 1];
          const curr = quantiles[p];
          const frac = curr > prev ? (value - prev) / (curr - prev) : 0;
          return Number(((p - 1) + frac).toFixed(1));
        }
      }
      return 100;
    };

    const L = daily.length;
    const WL = weekly.length;
    if (L === 0) {
      return { ready: false, product: prod };
    }

    const livePrice = daily[L - 1].close;
    const ma20 = calcSmaAt(daily, L - 1, 20);
    const ma20Prev = calcSmaAt(daily, L - 2, 20);
    const ma20NextDeduct = L >= 20 ? daily[L - 20].close : null;

    const ma60 = calcSmaAt(daily, L - 1, 60);
    const ma60Prev = calcSmaAt(daily, L - 2, 60);
    const ma60NextDeduct = L >= 60 ? daily[L - 60].close : null;

    const ma120 = calcSmaAt(daily, L - 1, 120);
    const ma240 = calcSmaAt(daily, L - 1, 240);

    const w10 = calcSmaAt(weekly, WL - 1, 10);
    const w20 = calcSmaAt(weekly, WL - 1, 20);
    const w20Prev = calcSmaAt(weekly, WL - 2, 20);
    const w20NextDeduct = WL >= 20 ? weekly[WL - 20].close : null;

    // 120-day high drawdown & 240-day (52W) range position
    const slice120 = daily.slice(Math.max(0, L - 120));
    const high120 = Math.max(...slice120.map(b => b.high));
    const dd120Pct = high120 > 0 ? Number(((livePrice / high120 - 1) * 100).toFixed(2)) : null;

    const slice240 = daily.slice(Math.max(0, L - 240));
    const high240 = Math.max(...slice240.map(b => b.high));
    const low240 = Math.min(...slice240.map(b => b.low));
    const range240Pos = high240 > low240
      ? Number((((livePrice - low240) / (high240 - low240)) * 100).toFixed(1))
      : null;

    // MA60 Hard Rule: 季線以下不做多 (+1% / -2% buffer levels for reference)
    const ma60Allowed = ma60 !== null ? livePrice >= ma60 : false;
    const ma60Upper = ma60 !== null ? Number((ma60 * 1.01).toFixed(1)) : null;
    const ma60Lower = ma60 !== null ? Number((ma60 * 0.98).toFixed(1)) : null;
    const ma60DiffPts = ma60 !== null ? Number((livePrice - ma60).toFixed(1)) : null;
    const bias60Pct = ma60 !== null ? Number(((livePrice / ma60 - 1) * 100).toFixed(2)) : null;
    const ma60Slope = (ma60 !== null && ma60Prev !== null)
      ? (ma60 > ma60Prev + 0.2 ? 'up' : ma60 < ma60Prev - 0.2 ? 'down' : 'flat')
      : 'flat';

    // Weekly 10W / 20W Buffer Regime (+1% bull, -2% defense)
    const w10Prev = calcSmaAt(weekly, WL - 2, 10);
    const w10Slope = (w10 !== null && w10Prev !== null)
      ? (w10 > w10Prev + 0.2 ? 'up' : w10 < w10Prev - 0.2 ? 'down' : 'flat')
      : 'flat';
    const aboveW10 = w10 !== null && livePrice >= w10;
    const aboveW20 = w20 !== null && livePrice >= w20;

    const w20Upper = w20 !== null ? Number((w20 * 1.01).toFixed(1)) : null;
    const w20Lower = w20 !== null ? Number((w20 * 0.98).toFixed(1)) : null;
    const w20Slope = (w20 !== null && w20Prev !== null)
      ? (w20 > w20Prev + 0.2 ? 'up' : w20 < w20Prev - 0.2 ? 'down' : 'flat')
      : 'flat';

    // 3-zone trend light: attack (多頭順勢區) | caution (整理觀察區) | defense (空頭防禦區)
    let weeklyState = 'caution';
    let weeklyStateLabel = '整理觀察區（20W 緩衝帶）';
    if (w20Upper !== null && livePrice > w20Upper && aboveW10) {
      weeklyState = 'attack';
      weeklyStateLabel = '多頭順勢區（站穩 10W & 20W+1%）';
    } else if (w20Lower !== null && livePrice < w20Lower) {
      weeklyState = 'defense';
      weeklyStateLabel = '空頭防禦區（跌破 20W-2%）';
    }

    // 20-Year historical percentile lookup (incl. 2008 GFC) + 5-tier labels (極低 / 相對低 / 中性 / 偏高 / 過熱)
    const bias60Rank = lookupPercentile(this.benchmarks20y?.bias60Quantiles, bias60Pct);
    const dd120Rank = lookupPercentile(this.benchmarks20y?.dd120Quantiles, dd120Pct);

    const rankTo5Tier = (rank) => {
      if (rank === null) return { tag: '中性', level: 'neutral' };
      if (rank < 10) return { tag: '極低', level: 'extreme-low' };
      if (rank < 30) return { tag: '相對低', level: 'low' };
      if (rank <= 70) return { tag: '中性', level: 'neutral' };
      if (rank <= 90) return { tag: '偏高', level: 'high' };
      return { tag: '過熱', level: 'overheat' };
    };

    const biasTier = rankTo5Tier(bias60Rank);
    const ddTier = rankTo5Tier(dd120Rank);
    const biasZone = biasTier.tag;
    const biasZoneLevel = biasTier.level;

    // Right-side MA20 check
    const aboveMa20 = ma20 !== null && livePrice >= ma20;
    const ma20DeductBull = ma20NextDeduct !== null && livePrice > ma20NextDeduct;
    const ma20Slope = (ma20 !== null && ma20Prev !== null)
      ? (ma20 > ma20Prev + 0.2 ? 'up' : ma20 < ma20Prev - 0.2 ? 'down' : 'flat')
      : 'flat';

    // Overall Long-Term Value / Passive-Core Discipline Status (NO sell/0% suggestion — purely for new/add-on long timing)
    let exposure;
    if (!ma60Allowed && aboveMa20) {
      exposure = {
        tier: 'REBOUND_WATCH',
        badge: '👀 季線下・反彈預備期（只看不加碼）',
        tone: 'rebound',
        summary: `已站回月線 (MA20)，反彈預備結構啟動（20年歷史 42% 續攻季線）；距季線仍差 ${Math.abs(ma60DiffPts)} 點，季線以下暫停加碼做多，靜待站回季線再評估。`
      };
    } else if (!ma60Allowed) {
      exposure = {
        tier: 'LOCKED_NO_LONG',
        badge: '⛔ 季線以下・暫停加碼做多',
        tone: 'danger',
        summary: (bias60Rank !== null && bias60Rank < 30)
          ? `大趨勢處於「${weeklyState === 'defense' ? '空頭防禦區' : '整理觀察區'}」，純價格落入 20 年「${biasTier.tag}」位階（PR${bias60Rank}）；核心部位續抱，但未站回季線 (MA60) 前嚴守紀律暫停加碼做多。`
          : '目前價格位於日K季線 (MA60) 之下，核心部位續抱不理雜訊，嚴守季線以下暫停加碼做多原則。'
      };
    } else if (weeklyState === 'attack' && aboveMa20) {
      exposure = {
        tier: 'FULL_LONG',
        badge: '🟢 季線之上・多頭順勢區',
        tone: 'bull',
        summary: biasTier.level === 'overheat'
          ? '站穩季線與周 10W/20W，但位階已入「過熱」區，核心續抱、不追價加碼。'
          : '站穩季線、周 10W 與 20W+1% 強勢帶，符合中長週期右側分批佈局區間。'
      };
    } else if (weeklyState === 'defense' || ma60Slope === 'down') {
      exposure = {
        tier: 'CAUTIOUS',
        badge: '🟡 季線之上・長線待確認',
        tone: 'warn',
        summary: '已站上季線符合做多門檻，但周 20W 尚未翻強，可分批溫和評估、不急著追價。'
      };
    } else {
      exposure = {
        tier: 'MODERATE',
        badge: '🟡 季線之上・整理觀察區',
        tone: 'warn',
        summary: '位於季線之上但處於周 20W 緩衝帶或跌破 10W，核心續抱並留意扣抵方向，拉回相對低再評估加碼。'
      };
    }

    // 3 Green Lights for Right-Side Re-Entry + Top Hard Rule (季線以下不做多)
    const light1Pass = (bias60Rank !== null && bias60Rank < 30) || (bias60Pct !== null && bias60Pct <= -3);
    const light2Pass = aboveMa20 && ma20DeductBull;
    const light3Pass = aboveW20;
    const greenLightCount = [light1Pass, light2Pass, light3Pass].filter(Boolean).length;

    const checklist = [
      {
        id: 'ma60_rule',
        isRule: true,
        label: '【個人鐵律】日K 站上季線 (MA60) 才加碼做多',
        status: ma60Allowed ? 'pass' : 'block',
        detail: ma60 !== null
          ? (ma60Allowed
            ? `已站上季線 +${Math.abs(ma60DiffPts)} 點 (+${bias60Pct}%)，放行評估`
            : (aboveMa20
              ? `反彈預備期（已站月線，仍低於季線 ${ma60DiffPts} 點），只看不加碼`
              : `低於季線 ${ma60DiffPts} 點 (${bias60Pct}%)，暫停加碼做多`))
          : '資料不足'
      },
      {
        id: 'light1_rel_low',
        label: '綠燈 1｜是否進入相對低位階 (20年基準)',
        status: light1Pass ? 'pass' : (biasTier.level === 'overheat' ? 'warn' : 'wait'),
        detail: bias60Pct !== null
          ? `季線乖離 ${bias60Pct > 0 ? '+' : ''}${bias60Pct}%（${biasTier.tag} · PR${bias60Rank}）｜半年回撤 ${dd120Pct}%（${ddTier.tag} · PR${dd120Rank}）`
          : '資料不足'
      },
      {
        id: 'light2_ma20_right',
        label: '綠燈 2｜日K 站回 MA20 且扣低轉強',
        status: light2Pass ? 'pass' : (aboveMa20 ? 'warn' : 'wait'),
        detail: ma20 !== null
          ? `月線 ${Math.round(ma20)} · ${aboveMa20 ? '已站回（反彈預備）' : '未站回'} · ${ma20DeductBull ? '扣低助漲' : '扣高承壓'}`
          : '資料不足'
      },
      {
        id: 'light3_w20',
        label: '綠燈 3｜周K 站回 20W 防回吐線',
        status: light3Pass ? 'pass' : 'wait',
        detail: w20 !== null
          ? `周20W ${Math.round(w20)} (${w20Slope === 'up' ? '上揚' : w20Slope === 'down' ? '下彎' : '持平'}) · ${aboveW20 ? '已站回' : '尚未站回'}`
          : '資料不足'
      }
    ];

    // Compute live Futures-Spot Basis (正價差 / 逆價差)
    const spotNum = Number(this.spotQuote?.CLastPrice || this.spotQuote?.CRefPrice);
    const liveSess = detectLiveSession();
    const futPref = liveSess.active === 'regular'
      ? Number(this.liveDetail.regular?.CLastPrice || this.liveDetail.afterhours?.CLastPrice || livePrice)
      : Number(this.liveDetail.afterhours?.CLastPrice || this.liveDetail.regular?.CLastPrice || livePrice);
    let basis = null;
    if (Number.isFinite(spotNum) && spotNum > 0 && Number.isFinite(futPref) && futPref > 0) {
      const bPts = Number((futPref - spotNum).toFixed(1));
      const bPct = Number(((bPts / spotNum) * 100).toFixed(2));
      basis = {
        spotPrice: Number(spotNum.toFixed(2)),
        futuresPrice: futPref,
        diffPts: bPts,
        diffPct: bPct,
        label: bPts > 0.05 ? '正價差' : bPts < -0.05 ? '逆價差' : '平價差',
        isPositive: bPts >= 0
      };
    }

    return {
      ready: true,
      product: prod,
      session: sessionFilter,
      asOfDate: daily[L - 1].time,
      livePrice,
      basis,
      ma60Rule: {
        allowed: ma60Allowed,
        reboundWatch: !ma60Allowed && aboveMa20,
        ma60,
        ma60Upper,
        ma60Lower,
        diffPts: ma60DiffPts,
        biasPct: bias60Pct,
        slope: ma60Slope,
        nextDeduct: ma60NextDeduct
      },
      ma20: { value: ma20, slope: ma20Slope, nextDeduct: ma20NextDeduct, above: aboveMa20 },
      ma120,
      ma240,
      weekly: {
        w10,
        w10Slope,
        aboveW10,
        w20,
        aboveW20,
        w20Upper,
        w20Lower,
        w20Slope,
        w20NextDeduct,
        state: weeklyState,
        stateLabel: weeklyStateLabel
      },
      position: {
        bias60Pct,
        bias60Rank,
        biasZone,
        biasZoneLevel,
        high120,
        dd120Pct,
        dd120Rank,
        ddZone: ddTier.tag,
        ddZoneLevel: ddTier.level,
        high240,
        low240,
        range240Pos,
        benchmarkPeriod: this.benchmarks20y?.period || '2006–2026 (20年基準)'
      },
      exposure,
      greenLightCount,
      checklist
    };
  }

  getBootstrapPayload() {
    const c = this.contracts[this.activeProduct] || { reg: [], ah: [] };
    return {
      product: this.activeProduct,
      products: Object.entries(PRODUCT_MAP).map(([key, val]) => ({
        key,
        name: val.name,
        cid: val.cid,
        unit: val.unit
      })),
      contractIdx: this.activeContractIdx,
      contracts: c.reg.slice(0, 3).map((item, idx) => ({
        idx,
        name: item.DispCName,
        enName: item.DispEName,
        regSymbol: item.SymbolID,
        ahSymbol: c.ah[idx]?.SymbolID || null
      })),
      sessionInfo: detectLiveSession(),
      spot: this.spotQuote,
      regular: this.liveDetail.regular,
      afterhours: this.liveDetail.afterhours,
      tickTape: this.tickTape.slice(0, 80),
      backfillStatus: this.backfillStatus,
      liveSource: this.liveSource === 'mis' ? 'taifex-mis' : 'yahoo-fallback',
      lastUpdateTs: this.lastUpdateTs,
      lastPollError: this.lastPollError
    };
  }
}

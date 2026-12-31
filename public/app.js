(() => {
  'use strict';

  const DEFAULT_MAS = [
    { id: 'ma1', period: 5, color: '#f59e0b', enabled: true },
    { id: 'ma2', period: 10, color: '#38bdf8', enabled: true },
    { id: 'ma3', period: 20, color: '#c084fc', enabled: true },
    { id: 'ma4', period: 60, color: '#fb7185', enabled: true },
    { id: 'ma5', period: 120, color: '#2dd4bf', enabled: false }
  ];

  const TF_LABELS = { '5m': '5分K', '1h': '小時K', '1d': '日K', '1w': '周K' };
  const SESSION_LABELS = { all: '全盤 (日+夜)', regular: '僅日盤', afterhours: '僅夜盤' };

  const state = {
    product: 'TX',
    contractIdx: 0,
    contracts: [],
    tf: localStorage.getItem('taifex_tf') || '1d',
    session: 'all',
    quoteView: 'auto', // 'auto' | 'regular' | 'afterhours'
    colorScheme: localStorage.getItem('taifex_scheme') || 'tw', // 'tw' | 'intl'
    soundEnabled: false,
    showDeductMarkers: true,
    showAllDeductLines: false,
    showMa60Zone: localStorage.getItem('taifex_ma60_zone') !== '0',
    showMomPane: localStorage.getItem('taifex_mom_pane') !== '0',
    regime: null,
    staticMode: false,
    staticSnapshot: null,
    pinnedMaIds: new Set(['ma1', 'ma3']), // Default highlight MA5 & MA20 on click/pin? Start empty unless clicked
    mas: loadMaConfig(),
    sessionInfo: { active: 'regular', label: '連線中...', isLive: false },
    spot: null,
    regular: null,
    afterhours: null,
    tickTape: [],
    candles: [],
    lastRenderedPrice: null,
    audioCtx: null
  };
  state.pinnedMaIds = new Set();

  // Chart references
  let chart = null;
  let momChart = null;
  let momSeries = null;
  let isSyncingRange = false;
  let momDataLookup = new Map();
  let regimeBandSeries = null;
  let candleSeries = null;
  let volumeSeries = null;
  const maSeriesMap = new Map(); // id -> LineSeries
  const maDataMap = new Map();   // id -> Map(timeKey -> value)
  let activePriceLines = [];
  let candlesFetchTimer = null;
  let lastCandleReloadTs = 0;
  let lastRegimeTs = 0;

  // Formatters (Asia/Taipei UTC+8)
  const fmtTaipeiDateTime = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const fmtTaipeiTime = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const fmtTaipeiClock = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  function loadMaConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem('taifex_mas') || 'null');
      if (Array.isArray(saved) && saved.length === DEFAULT_MAS.length) {
        return saved.map((m, i) => ({
          id: DEFAULT_MAS[i].id,
          period: Math.max(2, Math.min(500, Number(m.period) || DEFAULT_MAS[i].period)),
          color: m.color || DEFAULT_MAS[i].color,
          enabled: Boolean(m.enabled)
        }));
      }
    } catch {}
    return DEFAULT_MAS.map(m => ({ ...m }));
  }

  function saveMaConfig() {
    localStorage.setItem('taifex_mas', JSON.stringify(state.mas));
  }

  function getSchemeColors() {
    if (state.colorScheme === 'intl') {
      return {
        up: '#22c55e',
        down: '#ff4d5a',
        upVol: 'rgba(34, 197, 94, 0.35)',
        downVol: 'rgba(255, 77, 90, 0.35)'
      };
    }
    return {
      up: '#ff4d5a',
      down: '#22c55e',
      upVol: 'rgba(255, 77, 90, 0.35)',
      downVol: 'rgba(34, 197, 94, 0.35)'
    };
  }

  function applyColorScheme() {
    document.body.classList.toggle('scheme-intl', state.colorScheme === 'intl');
    document.body.classList.toggle('scheme-tw', state.colorScheme !== 'intl');
    const btn = document.getElementById('colorSchemeBtn');
    btn.textContent = state.colorScheme === 'intl' ? '綠漲紅跌' : '紅漲綠跌';
    localStorage.setItem('taifex_scheme', state.colorScheme);

    if (candleSeries) {
      const c = getSchemeColors();
      candleSeries.applyOptions({
        upColor: c.up,
        downColor: c.down,
        wickUpColor: c.up,
        wickDownColor: c.down
      });
      renderChartData(false);
    }
    renderHero();
    renderOrderBook();
    renderTickTape();
    renderDeductionTable();
  }

  function formatNum(v, decimals = 0) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return n.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });
  }

  function formatSigned(v, decimals = 0) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    const prefix = n > 0 ? '+' : '';
    return `${prefix}${formatNum(n, decimals)}`;
  }

  function colorClass(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n === 0) return 'flat-text';
    return n > 0 ? 'up-text' : 'down-text';
  }

  function formatChartTime(timeVal) {
    if (typeof timeVal === 'number') {
      return fmtTaipeiDateTime.format(new Date(timeVal * 1000)).replace(/\//g, '/');
    }
    if (typeof timeVal === 'string') return timeVal;
    if (timeVal && typeof timeVal === 'object' && timeVal.year) {
      return `${timeVal.year}-${String(timeVal.month).padStart(2, '0')}-${String(timeVal.day).padStart(2, '0')}`;
    }
    return '--';
  }

  function playTickBeep(delta) {
    if (!state.soundEnabled || !delta) return;
    try {
      if (!state.audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        state.audioCtx = new Ctx();
      }
      const ctx = state.audioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = delta > 0 ? 880 : 520;
      gain.gain.setValueAtTime(0.045, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.08);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.085);
    } catch {}
  }

  function getDisplayedQuote() {
    if (state.quoteView === 'regular') {
      return { q: state.regular, sess: 'regular' };
    }
    if (state.quoteView === 'afterhours') {
      return { q: state.afterhours, sess: 'afterhours' };
    }
    // Auto: prefer active session if it has price, else whichever has price
    const pref = state.sessionInfo.active === 'regular' ? 'regular' : 'afterhours';
    const alt = pref === 'regular' ? 'afterhours' : 'regular';
    const qPref = state[pref];
    if (qPref && Number(qPref.CLastPrice) > 0) return { q: qPref, sess: pref };
    return { q: state[alt] || qPref, sess: alt };
  }

  // ==================== Chart Setup ====================
  function initChart() {
    const container = document.getElementById('chartContainer');
    const c = getSchemeColors();

    chart = LightweightCharts.createChart(container, {
      layout: {
        background: { type: 'solid', color: '#111622' },
        textColor: '#94a3b8',
        fontFamily: '"JetBrains Mono", "Consolas", monospace',
        fontSize: 11
      },
      grid: {
        vertLines: { color: 'rgba(37, 48, 71, 0.45)' },
        horzLines: { color: 'rgba(37, 48, 71, 0.45)' }
      },
      crosshair: {
        mode: LightweightCharts.CrosshairMode.Normal,
        vertLine: { color: 'rgba(56, 189, 248, 0.5)', width: 1, style: LightweightCharts.LineStyle.Dashed },
        horzLine: { color: 'rgba(56, 189, 248, 0.5)', width: 1, style: LightweightCharts.LineStyle.Dashed }
      },
      rightPriceScale: {
        borderColor: '#253047',
        scaleMargins: { top: 0.1, bottom: 0.2 }
      },
      timeScale: {
        borderColor: '#253047',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 16,
        barSpacing: 9,
        minBarSpacing: 1.5,
        tickMarkFormatter: (time, tickMarkType) => {
          if (typeof time === 'number') {
            const dt = new Date(time * 1000);
            if (tickMarkType <= 2) {
              return fmtTaipeiDateTime.format(dt);
            }
            return fmtTaipeiTime.format(dt);
          }
          if (typeof time === 'object' && time.year) {
            return `${String(time.month).padStart(2, '0')}/${String(time.day).padStart(2, '0')}`;
          }
          return String(time);
        }
      },
      localization: {
        timeFormatter: (time) => formatChartTime(time)
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false
      },
      handleScale: {
        pinch: true,
        mouseWheel: true,
        axisPressedMouseMove: {
          time: true,
          price: true
        },
        axisDoubleClickReset: {
          time: true,
          price: true
        }
      }
    });

    regimeBandSeries = chart.addHistogramSeries({
      priceScaleId: 'regimeBand',
      lastValueVisible: false,
      priceLineVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => ({
        priceRange: { minValue: 0, maxValue: 1 }
      })
    });
    chart.priceScale('regimeBand').applyOptions({
      scaleMargins: { top: 0, bottom: 0 },
      visible: false
    });

    candleSeries = chart.addCandlestickSeries({
      upColor: c.up,
      downColor: c.down,
      borderVisible: false,
      wickUpColor: c.up,
      wickDownColor: c.down,
      priceFormat: { type: 'price', precision: 0, minMove: 1 }
    });

    volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume'
    });
    chart.priceScale('volume').applyOptions({
      scaleMargins: { top: 0.83, bottom: 0 }
    });

    for (const ma of state.mas) {
      const series = chart.addLineSeries({
        color: ma.color,
        lineWidth: 1.75,
        priceLineVisible: false,
        lastValueVisible: true,
        crosshairMarkerVisible: true,
        title: `MA${ma.period}`
      });
      maSeriesMap.set(ma.id, series);
    }

    chart.subscribeCrosshairMove(param => {
      if (!param || !param.time) {
        updateLegendForIndex(state.candles.length - 1);
        return;
      }
      const candle = param.seriesData.get(candleSeries);
      if (!candle) return;
      const vol = param.seriesData.get(volumeSeries);
      const timeKey = typeof param.time === 'object'
        ? `${param.time.year}-${String(param.time.month).padStart(2, '0')}-${String(param.time.day).padStart(2, '0')}`
        : param.time;
      renderLegend(timeKey, candle, vol?.value);
    });

    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width, height });
        }
      }
    });
    ro.observe(container);

    // Initialize synchronized Auxiliary Momentum Sub-Chart (Price-Volume Buy/Sell Proxy MA5 - MA20)
    const momContainer = document.getElementById('momentumContainer');
    if (momContainer) {
      momChart = LightweightCharts.createChart(momContainer, {
        layout: {
          background: { type: 'solid', color: '#111622' },
          textColor: '#8a9bb8',
          fontFamily: '"JetBrains Mono", "Consolas", monospace',
          fontSize: 10
        },
        grid: {
          vertLines: { color: 'rgba(37, 48, 71, 0.35)' },
          horzLines: { color: 'rgba(37, 48, 71, 0.35)' }
        },
        crosshair: {
          mode: LightweightCharts.CrosshairMode.Normal,
          vertLine: { color: 'rgba(192, 132, 252, 0.45)', width: 1, style: LightweightCharts.LineStyle.Dashed },
          horzLine: { color: 'rgba(192, 132, 252, 0.35)', width: 1, style: LightweightCharts.LineStyle.Dashed }
        },
        rightPriceScale: {
          borderColor: '#253047',
          scaleMargins: { top: 0.14, bottom: 0.14 }
        },
        timeScale: {
          visible: false,
          borderColor: '#253047',
          rightOffset: 16,
          barSpacing: 9,
          minBarSpacing: 1.5
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false
        },
        handleScale: {
          pinch: true,
          mouseWheel: true,
          axisPressedMouseMove: { time: true, price: true },
          axisDoubleClickReset: { time: true, price: true }
        }
      });

      momSeries = momChart.addHistogramSeries({
        priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
        base: 0,
        lastValueVisible: true,
        priceLineVisible: false
      });

      momSeries.createPriceLine({
        price: 0,
        color: 'rgba(148, 163, 184, 0.65)',
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: false,
        title: '0'
      });

      // Bidirectional time-scale sync between main K-line chart and momentum sub-chart
      chart.timeScale().subscribeVisibleLogicalRangeChange(range => {
        if (isSyncingRange || !range || !momChart) return;
        isSyncingRange = true;
        try { momChart.timeScale().setVisibleLogicalRange(range); } catch {}
        isSyncingRange = false;
      });

      momChart.timeScale().subscribeVisibleLogicalRangeChange(range => {
        if (isSyncingRange || !range || !chart) return;
        isSyncingRange = true;
        try { chart.timeScale().setVisibleLogicalRange(range); } catch {}
        isSyncingRange = false;
      });

      const momRo = new ResizeObserver(entries => {
        for (const entry of entries) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0) {
            momChart.applyOptions({ width, height });
          }
        }
      });
      momRo.observe(momContainer);
    }
  }

  /**
   * Price-Volume Buy/Sell Momentum Proxy (inspired by XQ MA5(外/內) - MA20(外/內))
   * Estimates active buy/sell share from bar close location within High-Low range (CLV),
   * bounded cleanly to avoid division-by-zero spikes, then takes SMA(5) - SMA(20).
   */
  function computePvMomentum(candles, shortN = 5, longN = 20) {
    const ratios = candles.map(b => {
      const span = b.high - b.low;
      let buyFrac = span > 0 ? (b.close - b.low) / span : (b.close >= b.open ? 0.65 : 0.35);
      buyFrac = Math.max(0.15, Math.min(0.85, buyFrac));
      return buyFrac / (1 - buyFrac); // neutral = 1.0, bounded [0.176, 5.667]
    });

    const out = [];
    let sumS = 0, sumL = 0;
    for (let i = 0; i < candles.length; i++) {
      sumS += ratios[i];
      sumL += ratios[i];
      if (i >= shortN) sumS -= ratios[i - shortN];
      if (i >= longN) sumL -= ratios[i - longN];
      if (i >= longN - 1) {
        const diff = Number(((sumS / shortN) - (sumL / longN)).toFixed(3));
        out.push({ time: candles[i].time, value: diff });
      } else {
        // Keep 1-to-1 logical index alignment with main candle series
        out.push({ time: candles[i].time });
      }
    }
    return out;
  }

  function updateMomentumHeader(timeKey) {
    const el = document.getElementById('momLiveVal');
    if (!el) return;
    const val = momDataLookup.get(timeKey);
    if (val === undefined) {
      el.textContent = '資料不足 (需至少20根K棒)';
      el.className = 'mom-value mono flat-text';
      return;
    }
    const status = val > 0.05 ? '買氣升溫 (>0)' : val < -0.05 ? '買氣退潮 (<0)' : '多空均衡 (≈0)';
    el.textContent = `${formatSigned(val, 2)} ｜ ${status}`;
    el.className = `mom-value mono ${val > 0.05 ? 'up-text' : val < -0.05 ? 'down-text' : 'flat-text'}`;
  }

  function updateLegendForIndex(idx) {
    if (idx < 0 || idx >= state.candles.length) return;
    const c = state.candles[idx];
    renderLegend(c.time, c, c.volume);
  }

  function renderLegend(timeKey, candle, vol) {
    document.getElementById('legTime').textContent = formatChartTime(timeKey);
    const ruleBadge = document.getElementById('legRuleBadge');
    if (ruleBadge) {
      const r = state.regime;
      if (r && r.ready && r.ma60Rule?.ma60) {
        ruleBadge.classList.remove('hidden', 'blocked', 'allowed', 'rebound');
        if (r.ma60Rule.allowed) {
          ruleBadge.classList.add('allowed');
          ruleBadge.textContent = `✅ 季線之上 (+${formatNum(r.ma60Rule.diffPts, 0)}點)`;
        } else if (r.ma60Rule.reboundWatch) {
          ruleBadge.classList.add('rebound');
          ruleBadge.textContent = `👀 季線下反彈預備・仍禁多 (MA60 ${formatNum(r.ma60Rule.ma60, 0)} / ${formatSigned(r.ma60Rule.diffPts, 0)}點)`;
        } else {
          ruleBadge.classList.add('blocked');
          ruleBadge.textContent = `⛔ 季線以下禁多 (MA60 ${formatNum(r.ma60Rule.ma60, 0)} / ${formatSigned(r.ma60Rule.diffPts, 0)}點)`;
        }
      } else {
        ruleBadge.classList.add('hidden');
      }
    }
    const oEl = document.getElementById('legO');
    const hEl = document.getElementById('legH');
    const lEl = document.getElementById('legL');
    const cEl = document.getElementById('legC');
    const vEl = document.getElementById('legV');

    oEl.textContent = formatNum(candle.open, 0);
    hEl.textContent = formatNum(candle.high, 0);
    lEl.textContent = formatNum(candle.low, 0);
    cEl.textContent = formatNum(candle.close, 0);
    cEl.className = candle.close >= candle.open ? 'up-text' : 'down-text';
    vEl.textContent = formatNum(vol ?? 0, 0);

    const maContainer = document.getElementById('legMAs');
    maContainer.innerHTML = '';
    for (const ma of state.mas) {
      if (!ma.enabled) continue;
      const val = maDataMap.get(ma.id)?.get(timeKey);
      const span = document.createElement('span');
      span.style.color = ma.color;
      span.textContent = `MA${ma.period} ${val !== undefined ? formatNum(val, 1) : '--'}`;
      maContainer.appendChild(span);
    }
    updateMomentumHeader(timeKey);
  }

  function computeSMA(candles, period) {
    const out = [];
    let sum = 0;
    for (let i = 0; i < candles.length; i++) {
      sum += candles[i].close;
      if (i >= period) sum -= candles[i - period].close;
      if (i >= period - 1) {
        out.push({
          time: candles[i].time,
          value: Number((sum / period).toFixed(2))
        });
      }
    }
    return out;
  }

  function clearDeductionPriceLines() {
    for (const pl of activePriceLines) {
      try { candleSeries.removePriceLine(pl); } catch {}
    }
    activePriceLines = [];
  }

  function renderDeductionOverlays() {
    if (!candleSeries) return;
    clearDeductionPriceLines();

    const candles = state.candles;
    const L = candles.length;
    if (L === 0) {
      candleSeries.setMarkers([]);
      return;
    }

    // 1. Chart Markers: Deduction markers (belowBar)
    if (state.showDeductMarkers) {
      const markerByIdx = new Map();
      for (const ma of state.mas) {
        if (!ma.enabled) continue;
        const idx = L - ma.period;
        if (idx < 0 || idx >= L) continue;
        const existing = markerByIdx.get(idx);
        if (existing) {
          existing.labels.push(`扣${ma.period}`);
        } else {
          markerByIdx.set(idx, {
            idx,
            time: candles[idx].time,
            color: ma.color,
            labels: [`扣${ma.period}`]
          });
        }
      }
      const markers = [...markerByIdx.values()]
        .sort((a, b) => a.idx - b.idx)
        .map(m => ({
          time: m.time,
          position: 'belowBar',
          color: m.color,
          shape: 'arrowUp',
          text: m.labels.join('/')
        }));
      candleSeries.setMarkers(markers);
    } else {
      candleSeries.setMarkers([]);
    }

    // 1b. MA60 / Weekly-20W Defensive No-Long Zone shading & reference boundary line
    if (regimeBandSeries) {
      if (state.showMa60Zone && (state.tf === '1d' || state.tf === '1w')) {
        const refPeriod = state.tf === '1d' ? 60 : 20;
        const smaRef = computeSMA(candles, refPeriod);
        const refLookup = new Map(smaRef.map(pt => [pt.time, pt.value]));
        regimeBandSeries.setData(candles.map(b => {
          const refVal = refLookup.get(b.time);
          const below = refVal !== undefined && b.close < refVal;
          return {
            time: b.time,
            value: below ? 1 : 0,
            color: below ? 'rgba(244, 63, 94, 0.11)' : 'rgba(0, 0, 0, 0)'
          };
        }));

        const lastRef = refLookup.get(candles[L - 1].time);
        if (lastRef !== undefined) {
          const pl = candleSeries.createPriceLine({
            price: lastRef,
            color: '#fb7185',
            lineWidth: 2,
            lineStyle: LightweightCharts.LineStyle.Solid,
            axisLabelVisible: true,
            title: state.tf === '1d' ? '季線MA60(禁多界線)' : '周20W(防回吐線)'
          });
          activePriceLines.push(pl);
        }
      } else {
        regimeBandSeries.setData([]);
        // On intraday charts, only show Daily MA60 line if within ±5% so candles don't squash
        const ma60Val = state.regime?.ma60Rule?.ma60;
        const curPrice = candles[L - 1]?.close;
        if (state.showMa60Zone && ma60Val && curPrice && Math.abs(ma60Val - curPrice) / curPrice <= 0.05) {
          const pl = candleSeries.createPriceLine({
            price: ma60Val,
            color: '#fb7185',
            lineWidth: 1.5,
            lineStyle: LightweightCharts.LineStyle.Dashed,
            axisLabelVisible: true,
            title: '日K季線MA60(禁多)'
          });
          activePriceLines.push(pl);
        }
      }
    }

    // 2. Horizontal Deduction Price Lines (for pinned MA rows or all when toggled on)
    for (const ma of state.mas) {
      if (!ma.enabled) continue;
      const isPinned = state.pinnedMaIds.has(ma.id);
      if (!isPinned && !state.showAllDeductLines) continue;

      const idxNext = L - ma.period;
      if (idxNext >= 0 && idxNext < L) {
        const pl = candleSeries.createPriceLine({
          price: candles[idxNext].close,
          color: ma.color,
          lineWidth: isPinned ? 2 : 1,
          lineStyle: LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true,
          title: `MA${ma.period}下扣`
        });
        activePriceLines.push(pl);
      }

      if (isPinned) {
        const idxCurr = L - 1 - ma.period;
        if (idxCurr >= 0 && idxCurr < L) {
          const plCurr = candleSeries.createPriceLine({
            price: candles[idxCurr].close,
            color: ma.color,
            lineWidth: 1,
            lineStyle: LightweightCharts.LineStyle.Dotted,
            axisLabelVisible: true,
            title: `MA${ma.period}當扣`
          });
          activePriceLines.push(plCurr);
        }
      }
    }
  }

  function renderChartData(fitView = false) {
    if (!candleSeries || !volumeSeries) return;
    const candles = state.candles;
    const c = getSchemeColors();

    candleSeries.setData(candles.map(b => ({
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close
    })));

    volumeSeries.setData(candles.map(b => ({
      time: b.time,
      value: b.volume || 0,
      color: b.close >= b.open ? c.upVol : c.downVol
    })));

    // Moving Averages
    maDataMap.clear();
    for (const ma of state.mas) {
      const series = maSeriesMap.get(ma.id);
      if (!series) continue;
      series.applyOptions({
        color: ma.color,
        title: `MA${ma.period}`,
        visible: ma.enabled
      });
      if (ma.enabled && candles.length >= ma.period) {
        const sma = computeSMA(candles, ma.period);
        series.setData(sma);
        const lookup = new Map();
        for (const pt of sma) lookup.set(pt.time, pt.value);
        maDataMap.set(ma.id, lookup);
      } else {
        series.setData([]);
        maDataMap.set(ma.id, new Map());
      }
    }

    renderDeductionOverlays();
    renderDeductionTable();

    // Update synchronized Price-Volume Momentum sub-chart
    momDataLookup.clear();
    if (momSeries) {
      const momPts = computePvMomentum(candles, 5, 20);
      const coloredPts = momPts.map(pt => {
        if (pt.value === undefined) return pt;
        momDataLookup.set(pt.time, pt.value);
        return {
          time: pt.time,
          value: pt.value,
          color: pt.value >= 0 ? c.up : c.down
        };
      });
      momSeries.setData(coloredPts);
    }

    updateLegendForIndex(candles.length - 1);

    if (fitView && candles.length > 0) {
      const total = candles.length;
      const visibleBars = Math.min(total, state.tf === '5m' ? 110 : state.tf === '1h' ? 85 : 95);
      const applyRange = () => {
        if (!chart || state.candles.length !== total) return;
        const range = {
          from: Math.max(0, total - visibleBars),
          to: total + 14
        };
        chart.timeScale().setVisibleLogicalRange(range);
        if (momChart && state.showMomPane) {
          try { momChart.timeScale().setVisibleLogicalRange(range); } catch {}
        }
      };
      applyRange();
      requestAnimationFrame(applyRange);
    }
  }

  // ==================== Deduction Table ====================
  function renderDeductionTable() {
    const scopeEl = document.getElementById('deductionScopeLabel');
    scopeEl.textContent = `${TF_LABELS[state.tf]} · ${SESSION_LABELS[state.session]} · 共 ${state.candles.length} 根K棒（點擊任一列可高亮圖表扣抵水平線）`;

    const tbody = document.getElementById('deductionTbody');
    const candles = state.candles;
    const L = candles.length;

    if (L === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">尚無此區間 K 線資料</td></tr>`;
      return;
    }

    const liveClose = candles[L - 1].close;
    const enabledMas = state.mas.filter(m => m.enabled);
    if (enabledMas.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">請於上方工具列至少啟用一條均線</td></tr>`;
      return;
    }

    const rowsHtml = enabledMas.map(ma => {
      const N = ma.period;
      const isPinned = state.pinnedMaIds.has(ma.id);
      const smaArr = maDataMap.get(ma.id);
      const currVal = smaArr?.get(candles[L - 1].time);
      const prevVal = L >= 2 ? smaArr?.get(candles[L - 2].time) : undefined;

      if (currVal === undefined) {
        return `
          <tr data-ma-id="${ma.id}">
            <td><span class="ma-name-cell"><span class="swatch" style="background:${ma.color}"></span>MA${N}</span></td>
            <td colspan="8" class="flat-text">K 棒數不足（目前 ${L} 根，需至少 ${N} 根）</td>
          </tr>
        `;
      }

      const slopeDiff = prevVal !== undefined ? currVal - prevVal : 0;
      const slopeLabel = slopeDiff > 0.05 ? '↗ 上揚' : slopeDiff < -0.05 ? '↘ 下彎' : '→ 持平';
      const slopeCls = slopeDiff > 0.05 ? 'up-text' : slopeDiff < -0.05 ? 'down-text' : 'flat-text';
      const biasPct = ((liveClose - currVal) / currVal) * 100;

      const idxCurr = L - 1 - N;
      const currDeduct = idxCurr >= 0 ? candles[idxCurr] : null;
      const diffCurr = currDeduct ? liveClose - currDeduct.close : null;

      const idxNext = L - N;
      const nextDeduct = idxNext >= 0 ? candles[idxNext] : null;
      const diffNext = nextDeduct ? liveClose - nextDeduct.close : null;

      let verdictText = '觀望';
      let verdictCls = 'verdict-turn-down';
      if (diffCurr !== null && diffNext !== null) {
        if (diffCurr > 0 && diffNext > 0) {
          verdictText = '持續扣低助漲';
          verdictCls = 'verdict-bull';
        } else if (diffCurr <= 0 && diffNext > 0) {
          verdictText = '即將扣低轉強';
          verdictCls = 'verdict-turn-up';
        } else if (diffCurr > 0 && diffNext <= 0) {
          verdictText = '即將扣高承壓';
          verdictCls = 'verdict-turn-down';
        } else {
          verdictText = '持續扣高助跌';
          verdictCls = 'verdict-bear';
        }
      } else if (diffNext !== null) {
        verdictText = diffNext > 0 ? '下根扣低助漲' : '下根扣高承壓';
        verdictCls = diffNext > 0 ? 'verdict-bull' : 'verdict-bear';
      }

      return `
        <tr data-ma-id="${ma.id}" class="${isPinned ? 'pinned' : ''}">
          <td>
            <span class="ma-name-cell">
              <span class="swatch" style="background:${ma.color}"></span>
              <span>MA${N}</span>
              <span class="pin-icon">${isPinned ? '📌' : '○'}</span>
            </span>
          </td>
          <td class="mono"><b>${formatNum(currVal, 1)}</b></td>
          <td class="mono ${slopeCls}"><b>${slopeLabel}</b></td>
          <td class="mono ${colorClass(biasPct)}">${formatSigned(biasPct, 2)}%</td>
          <td class="mono">
            ${currDeduct ? `<b>${formatNum(currDeduct.close, 0)}</b><span class="deduct-date">${formatChartTime(currDeduct.time)}</span>` : '--'}
          </td>
          <td class="mono ${diffCurr !== null ? colorClass(diffCurr) : 'flat-text'}">
            ${diffCurr !== null ? `<b>${formatSigned(diffCurr, 0)}</b> 點` : '--'}
          </td>
          <td class="mono">
            ${nextDeduct ? `<b>${formatNum(nextDeduct.close, 0)}</b><span class="deduct-date">${formatChartTime(nextDeduct.time)}</span>` : '--'}
          </td>
          <td class="mono ${diffNext !== null ? colorClass(diffNext) : 'flat-text'}">
            ${diffNext !== null ? `<b>${formatSigned(diffNext, 0)}</b> 點` : '--'}
          </td>
          <td><span class="verdict-badge ${verdictCls}">${verdictText}</span></td>
        </tr>
      `;
    }).join('');

    tbody.innerHTML = rowsHtml;

    tbody.querySelectorAll('tr[data-ma-id]').forEach(tr => {
      tr.addEventListener('click', () => {
        const id = tr.dataset.maId;
        if (state.pinnedMaIds.has(id)) {
          state.pinnedMaIds.delete(id);
        } else {
          state.pinnedMaIds.add(id);
        }
        renderDeductionOverlays();
        renderDeductionTable();
      });
    });
  }

  // ==================== Hero / Order Book / Tick Tape ====================
  function renderHero(newTickDelta = null) {
    // Session status pill
    const badge = document.getElementById('sessionStatusBadge');
    const dot = document.getElementById('liveDot');
    badge.textContent = state.sessionInfo.label || '連線中';
    badge.className = 'session-badge ' + (
      state.sessionInfo.isLive
        ? (state.sessionInfo.active === 'afterhours' ? 'live-night' : 'live-day')
        : ''
    );
    dot.classList.toggle('live', Boolean(state.sessionInfo.isLive));

    const { q, sess } = getDisplayedQuote();
    const symTag = document.getElementById('activeSymbolTag');
    symTag.textContent = q ? `${q.DispCName || ''} (${q.SymbolID}) · ${sess === 'afterhours' ? '夜盤' : '日盤'}` : '--';

    const lastPrice = q ? Number(q.CLastPrice) : NaN;
    const refPrice = q ? Number(q.CRefPrice) : NaN;
    const diff = Number.isFinite(lastPrice) && Number.isFinite(refPrice) && refPrice > 0
      ? lastPrice - refPrice
      : NaN;
    const diffRate = Number.isFinite(diff) && refPrice > 0 ? (diff / refPrice) * 100 : NaN;
    const cls = colorClass(diff);

    const priceEl = document.getElementById('livePrice');
    priceEl.textContent = Number.isFinite(lastPrice) && lastPrice > 0 ? formatNum(lastPrice, 0) : '--';
    priceEl.className = `live-price mono ${cls}`;

    const diffEl = document.getElementById('liveDiff');
    const rateEl = document.getElementById('liveDiffRate');
    diffEl.textContent = Number.isFinite(diff) ? `${diff > 0 ? '▲' : diff < 0 ? '▼' : '▬'} ${formatSigned(diff, 0)}` : '--';
    diffEl.className = cls;
    rateEl.textContent = Number.isFinite(diffRate) ? `(${formatSigned(diffRate, 2)}%)` : '(--%)';
    rateEl.className = cls;

    // Flash on price jump
    if (newTickDelta !== null && newTickDelta !== 0) {
      const heroMain = document.querySelector('.hero-main');
      heroMain.classList.remove('flash-up', 'flash-down');
      void heroMain.offsetWidth;
      heroMain.classList.add(newTickDelta > 0 ? 'flash-up' : 'flash-down');

      const jumpBadge = document.getElementById('tickJumpBadge');
      jumpBadge.textContent = `${newTickDelta > 0 ? '▲ 跳升' : '▼ 跳跌'} ${formatSigned(newTickDelta, 0)} 點`;
      jumpBadge.className = `tick-jump-badge mono ${newTickDelta > 0 ? 'up' : 'down'}`;
      playTickBeep(newTickDelta);
    }

    // Stats grid
    const open = Number(q?.COpenPrice);
    const high = Number(q?.CHighPrice);
    const low = Number(q?.CLowPrice);
    const amp = Number.isFinite(high) && Number.isFinite(low) && Number.isFinite(refPrice) && refPrice > 0
      ? ((high - low) / refPrice) * 100
      : NaN;

    document.getElementById('statOpen').textContent = open > 0 ? formatNum(open, 0) : '--';
    document.getElementById('statHigh').textContent = high > 0 ? formatNum(high, 0) : '--';
    document.getElementById('statLow').textContent = low > 0 ? formatNum(low, 0) : '--';
    document.getElementById('statRef').textContent = refPrice > 0 ? formatNum(refPrice, 0) : '--';
    document.getElementById('statVol').textContent = q?.CTotalVolume ? formatNum(q.CTotalVolume, 0) : '--';
    document.getElementById('statAmp').textContent = Number.isFinite(amp) ? `${amp.toFixed(2)}%` : '--';
    const oiVal = q?.OpenInterest || state.regular?.OpenInterest;
    document.getElementById('statOI').textContent = oiVal ? formatNum(oiVal, 0) : '--';
    const ceil = Number(q?.CCeilPrice);
    const floor = Number(q?.CFloorPrice);
    document.getElementById('statLimit').textContent = ceil > 0 && floor > 0
      ? `${formatNum(ceil, 0)} / ${formatNum(floor, 0)}`
      : '-- / --';

    // Spot & Basis
    const spotLast = Number(state.spot?.CLastPrice || state.spot?.CRefPrice);
    const spotDiff = Number(state.spot?.CDiff);
    const spotPriceEl = document.getElementById('spotPrice');
    const spotDiffEl = document.getElementById('spotDiff');
    spotPriceEl.textContent = spotLast > 0 ? formatNum(spotLast, 2) : '--';
    spotPriceEl.className = colorClass(spotDiff);
    spotDiffEl.textContent = Number.isFinite(spotDiff) ? `${formatSigned(spotDiff, 2)} (${formatSigned(state.spot?.CDiffRate, 2)}%)` : '--';
    spotDiffEl.className = colorClass(spotDiff);

    const basisBadge = document.getElementById('basisBadge');
    if (Number.isFinite(lastPrice) && lastPrice > 0 && Number.isFinite(spotLast) && spotLast > 0) {
      const basis = lastPrice - spotLast;
      const basisPct = (basis / spotLast) * 100;
      const bLabel = basis > 0.05 ? '正價差' : basis < -0.05 ? '逆價差' : '平價差';
      basisBadge.textContent = `${bLabel} ${formatSigned(basis, 1)}點 (${formatSigned(basisPct, 2)}%)`;
      basisBadge.className = `basis-pill mono ${basis >= 0 ? 'pos' : 'neg'}`;

      // Keep top regime panel's basis readout live in sync on every tick
      const liveBasisEl = document.getElementById('regimeBasisVal');
      if (liveBasisEl) {
        liveBasisEl.textContent = `${bLabel} ${formatSigned(basis, 1)}點 (${formatSigned(basisPct, 2)}%)`;
        liveBasisEl.className = `kv-val ${basis >= 0 ? 'up-text' : 'down-text'}`;
      }
    } else {
      basisBadge.textContent = '價差 --';
      basisBadge.className = 'basis-pill mono';
    }

    // Dual session mini-summary (日盤 vs 夜盤)
    const renderMini = (qObj, priceId, diffId) => {
      const pEl = document.getElementById(priceId);
      const dEl = document.getElementById(diffId);
      const p = Number(qObj?.CLastPrice);
      const r = Number(qObj?.CRefPrice);
      if (p > 0) {
        const d = r > 0 ? p - r : 0;
        const pct = r > 0 ? (d / r) * 100 : 0;
        pEl.textContent = formatNum(p, 0);
        pEl.className = `mono ${colorClass(d)}`;
        dEl.textContent = `${formatSigned(d, 0)} (${formatSigned(pct, 2)}%)`;
        dEl.className = `mono ${colorClass(d)}`;
      } else {
        pEl.textContent = '--';
        pEl.className = 'mono flat-text';
        dEl.textContent = '--';
        dEl.className = 'mono flat-text';
      }
    };
    renderMini(state.regular, 'dayMiniPrice', 'dayMiniDiff');
    renderMini(state.afterhours, 'nightMiniPrice', 'nightMiniDiff');
  }

  function renderOrderBook() {
    const { q } = getDisplayedQuote();
    const container = document.getElementById('orderBookRows');
    const spreadEl = document.getElementById('spreadBadge');

    if (!q) {
      container.innerHTML = `<div class="empty-cell">等待五檔報價...</div>`;
      return;
    }

    const levels = [];
    let maxSize = 1;
    for (let i = 1; i <= 5; i++) {
      const bp = Number(q[`CBidPrice${i}`]) || 0;
      const bs = Number(q[`CBidSize${i}`]) || 0;
      const ap = Number(q[`CAskPrice${i}`]) || 0;
      const as = Number(q[`CAskSize${i}`]) || 0;
      if (bs > maxSize) maxSize = bs;
      if (as > maxSize) maxSize = as;
      levels.push({ bp, bs, ap, as });
    }

    const spread = levels[0].ap > 0 && levels[0].bp > 0 ? levels[0].ap - levels[0].bp : null;
    spreadEl.textContent = spread !== null ? `價差 ${formatNum(spread, 0)} 點` : '價差 --';

    container.innerHTML = levels.map(lv => {
      const bidPct = Math.min(100, Math.round((lv.bs / maxSize) * 100));
      const askPct = Math.min(100, Math.round((lv.as / maxSize) * 100));
      return `
        <div class="book-row">
          <div class="book-cell">
            <div class="book-depth-bid" style="width:${bidPct}%"></div>
            <span style="position:relative;z-index:1">${lv.bs || '--'}</span>
          </div>
          <div class="book-cell up-text"><b>${lv.bp > 0 ? formatNum(lv.bp, 0) : '--'}</b></div>
          <div class="book-cell down-text"><b>${lv.ap > 0 ? formatNum(lv.ap, 0) : '--'}</b></div>
          <div class="book-cell">
            <div class="book-depth-ask" style="width:${askPct}%"></div>
            <span style="position:relative;z-index:1">${lv.as || '--'}</span>
          </div>
        </div>
      `;
    }).join('');

    const bidUnits = Number(q.CBidUnit) || 0;
    const askUnits = Number(q.CAskUnit) || 0;
    const totalUnits = bidUnits + askUnits;
    const bidRatio = totalUnits > 0 ? (bidUnits / totalUnits) * 100 : 50;

    document.getElementById('bidUnitTotal').textContent = formatNum(bidUnits, 0);
    document.getElementById('askUnitTotal').textContent = formatNum(askUnits, 0);
    document.getElementById('bidCountTotal').textContent = formatNum(q.CBidCount || 0, 0);
    document.getElementById('askCountTotal').textContent = formatNum(q.CAskCount || 0, 0);
    document.getElementById('imbalanceBidBar').style.width = `${bidRatio.toFixed(1)}%`;
    document.getElementById('imbalanceAskBar').style.width = `${(100 - bidRatio).toFixed(1)}%`;
  }

  function renderTickTape(freshId = null) {
    const list = document.getElementById('tickTapeList');
    const items = state.tickTape.slice(0, 60);

    if (items.length === 0) {
      list.innerHTML = `<div class="empty-cell">等待即時點數跳動...</div>`;
      drawTickSparkline();
      return;
    }

    list.innerHTML = items.map(t => {
      const priceCls = t.side === 'buy' ? 'up-text' : t.side === 'sell' ? 'down-text' : '';
      const deltaCls = colorClass(t.delta);
      const deltaTxt = t.delta > 0 ? `▲+${t.delta}` : t.delta < 0 ? `▼${t.delta}` : '0';
      const freshCls = t.id === freshId
        ? (t.delta > 0 ? 'fresh-up' : t.delta < 0 ? 'fresh-down' : '')
        : '';
      return `
        <div class="tape-row ${freshCls}">
          <span class="tape-time">${t.time}</span>
          <span class="${priceCls}"><b>${formatNum(t.price, 0)}</b></span>
          <span class="${deltaCls}">${deltaTxt}</span>
          <span>${t.singleVol || '-'}</span>
        </div>
      `;
    }).join('');

    drawTickSparkline();
  }

  function drawTickSparkline() {
    const canvas = document.getElementById('tickSparkline');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const pts = state.tickTape.slice(0, 45).reverse().map(t => t.price).filter(p => p > 0);
    if (pts.length < 2) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px monospace';
      ctx.fillText('點數跳動走勢收集準備中...', 10, h / 2 + 4);
      return;
    }

    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = Math.max(1, max - min);
    const padX = 6;
    const padY = 8;
    const colors = getSchemeColors();
    const isUp = pts[pts.length - 1] >= pts[0];
    const stroke = isUp ? colors.up : colors.down;

    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = padX + (idx / (pts.length - 1)) * (w - padX * 2);
      const y = h - padY - ((p - min) / span) * (h - padY * 2);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Last point dot
    const lastX = w - padX;
    const lastY = h - padY - ((pts[pts.length - 1] - min) / span) * (h - padY * 2);
    ctx.beginPath();
    ctx.arc(lastX, lastY, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = stroke;
    ctx.fill();
  }

  function renderBackfillStatus(status) {
    if (!status) return;
    const pill = document.getElementById('syncStatusPill');
    const txt = document.getElementById('syncStatusText');
    const parts = [];
    let loading = false;

    if (status.intraday?.state === 'loading') {
      loading = true;
      parts.push(status.intraday.message);
    }
    if (status.daily?.state === 'loading') {
      loading = true;
      parts.push(status.daily.message);
    }

    if (loading) {
      pill.classList.remove('ready');
      txt.textContent = parts[0] || '同步歷史資料中...';
    } else {
      pill.classList.add('ready');
      txt.textContent = state.liveSource === 'taifex-mis'
        ? '期交所 MIS 即時就緒'
        : state.liveSource === 'yahoo-fallback'
          ? '期交所歷史 · 奇摩即時備援'
          : '期交所 OpenAPI 就緒';
    }
  }

  // ==================== MA Toolbar & Popover ====================
  function renderMaToggles() {
    const container = document.getElementById('maToggles');
    container.innerHTML = '';
    for (const ma of state.mas) {
      const btn = document.createElement('button');
      btn.className = `ma-chip mono ${ma.enabled ? 'active' : ''}`;
      btn.innerHTML = `<span class="swatch" style="background:${ma.color}"></span>MA${ma.period}`;
      btn.addEventListener('click', () => {
        ma.enabled = !ma.enabled;
        saveMaConfig();
        renderMaToggles();
        renderChartData(false);
      });
      container.appendChild(btn);
    }
  }

  function renderMaPopoverInputs() {
    const grid = document.getElementById('maConfigInputs');
    grid.innerHTML = state.mas.map((ma, i) => `
      <div class="ma-config-row">
        <input type="checkbox" id="cfg_en_${i}" ${ma.enabled ? 'checked' : ''}>
        <label for="cfg_en_${i}" style="color:${ma.color};font-weight:700">MA #${i + 1}</label>
        <input type="number" id="cfg_p_${i}" min="2" max="500" value="${ma.period}">
        <span style="font-size:11px;color:var(--text-2)">根 K 棒</span>
      </div>
    `).join('');
  }

  // ==================== Data Fetching & SSE ====================
  async function loadCandles(fitView = false) {
    if (state.staticMode && state.staticSnapshot) {
      const byTf = state.staticSnapshot.candles?.[state.tf] || {};
      state.candles = byTf[state.session] || byTf.all || [];
      lastCandleReloadTs = Date.now();
      renderChartData(fitView);
      return;
    }
    try {
      const qs = new URLSearchParams({
        product: state.product,
        session: state.session,
        tf: state.tf
      });
      const res = await fetch(`./api/candles?${qs.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      state.candles = data.candles || [];
      lastCandleReloadTs = Date.now();
      renderChartData(fitView);
    } catch (err) {
      console.warn('loadCandles failed:', err);
    }
  }

  function applyLiveTickToChart(tickPayload) {
    if (!state.candles || state.candles.length === 0) return;

    // Pick relevant quote for current session filter
    let q = null;
    if (state.session === 'regular') q = tickPayload.regular;
    else if (state.session === 'afterhours') q = tickPayload.afterhours;
    else {
      q = tickPayload.sessionInfo?.active === 'regular'
        ? (tickPayload.regular || tickPayload.afterhours)
        : (tickPayload.afterhours || tickPayload.regular);
    }

    const price = Number(q?.CLastPrice);
    if (!Number.isFinite(price) || price <= 0) return;

    const last = state.candles[state.candles.length - 1];
    if (price !== last.close || price > last.high || price < last.low) {
      last.close = price;
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;

      candleSeries.update({
        time: last.time,
        open: last.open,
        high: last.high,
        low: last.low,
        close: last.close
      });

      // Live update MAs & 扣抵值 gap
      const L = state.candles.length;
      for (const ma of state.mas) {
        if (!ma.enabled || L < ma.period) continue;
        let sum = 0;
        for (let i = L - ma.period; i < L; i++) sum += state.candles[i].close;
        const val = Number((sum / ma.period).toFixed(2));
        maDataMap.get(ma.id)?.set(last.time, val);
        maSeriesMap.get(ma.id)?.update({ time: last.time, value: val });
      }
      renderDeductionTable();
      updateLegendForIndex(L - 1);
    }

    // Periodically re-sync complete candles from backend every 15s (to roll over new 5m/1h bars accurately)
    if (Date.now() - lastCandleReloadTs > 15000) {
      loadCandles(false);
    }
    if (Date.now() - lastRegimeTs > 20000) {
      lastRegimeTs = Date.now();
      loadRegime();
    }
  }

  async function loadRegime() {
    if (state.staticMode && state.staticSnapshot) {
      const regMap = state.staticSnapshot.regime || {};
      state.regime = regMap[state.session] || regMap.all || null;
      renderRegimePanel();
      renderDeductionOverlays();
      updateLegendForIndex(state.candles.length - 1);
      return;
    }
    try {
      const qs = new URLSearchParams({ product: state.product, session: state.session });
      const res = await fetch(`./api/regime?${qs.toString()}`);
      if (!res.ok) return;
      state.regime = await res.json();
      renderRegimePanel();
      renderDeductionOverlays();
      updateLegendForIndex(state.candles.length - 1);
    } catch (err) {
      console.warn('loadRegime failed:', err);
    }
  }

  function renderRegimePanel() {
    const r = state.regime;
    if (!r || !r.ready) return;

    // Banner
    const banner = document.getElementById('regimeBanner');
    banner.className = `regime-banner tone-${r.exposure.tone || 'neutral'}`;
    document.getElementById('regimeBadge').textContent = r.exposure.badge;
    document.getElementById('regimeSummary').textContent = r.exposure.summary;

    // Card 1: Big-Trend Traffic Light (進攻滿倉區 / 警戒減碼區 / 防禦底倉區) + 10W / 20W / MA60
    const slopeText = s => s === 'up' ? '↗ 上揚' : s === 'down' ? '↘ 下彎' : '→ 持平';
    const slopeCls = s => s === 'up' ? 'up-text' : s === 'down' ? 'down-text' : 'flat-text';

    document.querySelectorAll('#trafficLights .light-pill').forEach(el => {
      el.classList.toggle('active', el.dataset.light === r.weekly?.state);
    });

    const trendEl = document.getElementById('regimeTrendMetrics');
    if (trendEl) {
      const m60 = r.ma60Rule;
      const wk = r.weekly;
      trendEl.innerHTML = `
        <div class="kv-row">
          <span class="kv-label">周K 10W (中期動能)</span>
          <span class="kv-val">
            ${formatNum(wk.w10, 1)} <span class="${slopeCls(wk.w10Slope)}">${slopeText(wk.w10Slope)}</span>
            <span class="${wk.aboveW10 ? 'up-text' : 'down-text'}">(${wk.aboveW10 ? '站上' : '跌破'})</span>
          </span>
        </div>
        <div class="kv-row">
          <span class="kv-label">周K 20W (防大回吐)</span>
          <span class="kv-val">
            ${formatNum(wk.w20, 1)} <span class="${slopeCls(wk.w20Slope)}">${slopeText(wk.w20Slope)}</span>
            · 扣 ${formatNum(wk.w20NextDeduct, 0)}
          </span>
        </div>
        <div class="kv-row">
          <span class="kv-label">20W 緩衝帶 (+1% / -2%)</span>
          <span class="kv-val">${formatNum(wk.w20Upper, 0)} / ${formatNum(wk.w20Lower, 0)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-label">日K 季線 MA60 (禁多線)</span>
          <span class="kv-val ${m60.allowed ? 'up-text' : 'down-text'}">
            ${formatNum(m60.ma60, 0)} (${formatSigned(m60.diffPts, 0)}點 · ${slopeText(m60.slope)})
          </span>
        </div>
        <div class="kv-row">
          <span class="kv-label">季線緩衝帶 (+1% / -2%)</span>
          <span class="kv-val">${formatNum(m60.ma60Upper, 0)} / ${formatNum(m60.ma60Lower, 0)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-label">期現貨價差 (期貨−現貨)</span>
          <span class="kv-val ${r.basis ? (r.basis.isPositive ? 'up-text' : 'down-text') : 'flat-text'}" id="regimeBasisVal">
            ${r.basis ? `${r.basis.label} ${formatSigned(r.basis.diffPts, 1)}點 (${formatSigned(r.basis.diffPct, 2)}%)` : '--'}
          </span>
        </div>
      `;
    }

    // Card 2: 15Y Pure-Price Position Gauges with 5-tier badges (極低 / 相對低 / 中性 / 偏高 / 過熱)
    const gaugeEl = document.getElementById('regimeGauges');
    const pos = r.position;
    if (gaugeEl && pos) {
      const clampPct = v => Math.max(1, Math.min(99, Number(v) || 0));
      const biasRank = pos.bias60Rank !== null ? pos.bias60Rank : 50;
      const ddRank = pos.dd120Rank !== null ? pos.dd120Rank : 50;
      const r52 = pos.range240Pos !== null ? pos.range240Pos : 50;

      gaugeEl.innerHTML = `
        <div class="gauge-item">
          <div class="gauge-head">
            <span class="gauge-title">季線 (MA60) 乖離率<span class="tier-tag tier-${pos.biasZoneLevel}">${pos.biasZone}</span></span>
            <span class="${colorClass(pos.bias60Pct)}"><b>${formatSigned(pos.bias60Pct, 2)}%</b> (PR${biasRank})</span>
          </div>
          <div class="gauge-track"><div class="gauge-pointer" style="left:${clampPct(biasRank)}%"></div></div>
          <div class="gauge-foot"><span>極低</span><span>相對低</span><span>中性</span><span>偏高</span><span>過熱</span></div>
        </div>

        <div class="gauge-item">
          <div class="gauge-head">
            <span class="gauge-title">距半年高點回撤<span class="tier-tag tier-${pos.ddZoneLevel}">${pos.ddZone}</span></span>
            <span class="${colorClass(pos.dd120Pct)}"><b>${formatSigned(pos.dd120Pct, 2)}%</b> (PR${ddRank})</span>
          </div>
          <div class="gauge-track"><div class="gauge-pointer" style="left:${clampPct(ddRank)}%"></div></div>
          <div class="gauge-foot"><span>極低 (深撤)</span><span>高點 ${formatNum(pos.high120, 0)}</span><span>創高附近</span></div>
        </div>

        <div class="gauge-item">
          <div class="gauge-head">
            <span class="gauge-title">近 52 週價格區間位階</span>
            <span><b>${r52.toFixed(1)}%</b> (${formatNum(pos.low240, 0)} ~ ${formatNum(pos.high240, 0)})</span>
          </div>
          <div class="gauge-track"><div class="gauge-pointer" style="left:${clampPct(r52)}%"></div></div>
          <div class="gauge-foot"><span>52週低點</span><span>相對高度</span><span>52週高點</span></div>
        </div>
      `;
    }

    // Card 3: 3-Green-Light Checklist + MA60 Hard Rule
    const counterEl = document.getElementById('greenLightCounter');
    if (counterEl && typeof r.greenLightCount === 'number') {
      counterEl.textContent = `${r.greenLightCount}/3 綠燈`;
      counterEl.classList.toggle('all-green', r.greenLightCount === 3 && r.ma60Rule?.allowed);
    }

    const chkEl = document.getElementById('regimeChecklist');
    if (chkEl && Array.isArray(r.checklist)) {
      const iconMap = { pass: '🟢', block: '⛔', warn: '🟡', wait: '⚪' };
      chkEl.innerHTML = r.checklist.map(item => `
        <div class="chk-row status-${item.status}">
          <span class="chk-icon">${iconMap[item.status] || '•'}</span>
          <div>
            <div class="chk-title">${item.label}</div>
            <div class="chk-detail mono">${item.detail}</div>
          </div>
        </div>
      `).join('');
    }
  }

  function applyBootstrap(data, preserveZoom = false) {
    state.product = data.product || 'TX';
    state.contractIdx = data.contractIdx || 0;
    state.contracts = data.contracts || [];
    state.sessionInfo = data.sessionInfo || state.sessionInfo;
    state.spot = data.spot;
    state.regular = data.regular;
    state.afterhours = data.afterhours;
    state.tickTape = data.tickTape || [];
    state.liveSource = data.liveSource || state.liveSource || 'taifex-mis';

    // Update product buttons
    document.querySelectorAll('#productSelector .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.product === state.product);
    });

    // Update contract dropdown
    const sel = document.getElementById('contractSelect');
    sel.innerHTML = state.contracts.map(c =>
      `<option value="${c.idx}" ${c.idx === state.contractIdx ? 'selected' : ''}>${c.name} (${c.enName})</option>`
    ).join('');

    renderHero();
    renderOrderBook();
    renderTickTape();
    renderBackfillStatus(data.backfillStatus);
    document.querySelectorAll('#tfSelector .seg-btn').forEach(b =>
      b.classList.toggle('active', b.dataset.tf === state.tf)
    );
    loadCandles(!preserveZoom);
    loadRegime();
  }

  let staticRefreshTimer = null;

  async function loadStaticSnapshot(isRefresh = false, productKey = state.product) {
    try {
      state.staticMode = true;
      document.body.classList.add('static-mode');
      const prod = productKey || 'TX';
      const fileUrl = prod === 'TX'
        ? `./data/snapshot.json?t=${Date.now()}`
        : `./data/snapshot_${prod}.json?t=${Date.now()}`;
      let res = await fetch(fileUrl, { cache: 'no-store' });
      if (!res.ok && prod !== 'TX') {
        res = await fetch(`./data/snapshot.json?t=${Date.now()}`, { cache: 'no-store' });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const snap = await res.json();
      state.staticSnapshot = snap;

      const boot = snap.bootstrap || {};
      boot.product = snap.product || prod;
      const srcTag = boot.liveSource === 'taifex-mis'
        ? '期交所MIS'
        : boot.liveSource === 'yahoo-fallback'
          ? '期交所日線·奇摩備援'
          : '期交所OpenAPI';
      boot.sessionInfo = {
        active: snap.sessionInfo?.active || 'regular',
        label: `☁️ ${srcTag} ${String(snap.generatedAt || '').slice(5, 16)}`,
        isLive: false
      };
      applyBootstrap(boot, isRefresh && productKey === state.product);

      const syncPill = document.getElementById('syncStatusPill');
      const syncTxt = document.getElementById('syncStatusText');
      if (syncPill && syncTxt) {
        syncPill.classList.add('ready');
        syncTxt.textContent = `${srcTag} ${String(snap.generatedAt || '').slice(11, 16)}`;
      }
      const mobRef = document.getElementById('mobileRefreshBtn');
      if (mobRef && !cloudRefreshBusy) {
        mobRef.textContent = '⚡ 重抓';
        mobRef.title = '一鍵觸發雲端抓取最新行情並自動刷新';
      }
      if (!staticRefreshTimer) {
        // Refresh static snapshot every 5 minutes in case GitHub Actions pushed newer data
        staticRefreshTimer = setInterval(() => loadStaticSnapshot(true, state.product), 5 * 60 * 1000);
      }
    } catch (err) {
      console.warn('loadStaticSnapshot failed:', err);
      document.getElementById('sessionStatusBadge').textContent = '快照載入失敗';
    }
  }

  async function detectAndConnect() {
    const forceStatic = new URLSearchParams(window.location.search).get('mode') === 'static'
      || window.location.hostname.endsWith('github.io')
      || window.location.protocol === 'file:';
    if (forceStatic) {
      await loadStaticSnapshot(false);
      return;
    }
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      const r = await fetch('./api/health', { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) {
        connectStream();
        return;
      }
    } catch {}
    await loadStaticSnapshot(false);
  }

  function connectStream() {
    const es = new EventSource('./api/stream');

    es.addEventListener('bootstrap', ev => {
      try {
        applyBootstrap(JSON.parse(ev.data));
      } catch {}
    });

    es.addEventListener('selection', ev => {
      try {
        applyBootstrap(JSON.parse(ev.data));
      } catch {}
    });

    es.addEventListener('tick', ev => {
      try {
        const d = JSON.parse(ev.data);
        state.sessionInfo = d.sessionInfo || state.sessionInfo;
        if (d.spot) state.spot = d.spot;
        if (d.regular) state.regular = d.regular;
        if (d.afterhours) state.afterhours = d.afterhours;

        let freshTick = null;
        if (Array.isArray(d.newTicks) && d.newTicks.length > 0) {
          for (const t of d.newTicks) {
            state.tickTape.unshift(t);
            freshTick = t;
          }
          if (state.tickTape.length > 200) state.tickTape.length = 200;
        }

        document.getElementById('lastUpdateBadge').textContent =
          `更新 ${fmtTaipeiClock.format(new Date(d.ts || Date.now()))}`;

        renderHero(freshTick ? freshTick.delta : null);
        renderOrderBook();
        renderTickTape(freshTick?.id || null);
        applyLiveTickToChart(d);
      } catch (err) {
        console.warn('tick parse err:', err);
      }
    });

    es.addEventListener('backfill', ev => {
      try {
        const status = JSON.parse(ev.data);
        renderBackfillStatus(status);
        // Refresh chart smoothly when backfill progresses
        clearTimeout(candlesFetchTimer);
        candlesFetchTimer = setTimeout(() => {
          loadCandles(false);
          loadRegime();
        }, 450);
      } catch {}
    });

    es.onerror = () => {
      document.getElementById('sessionStatusBadge').textContent = '重新連線中...';
      document.getElementById('liveDot').classList.remove('live');
    };
  }

  // ==================== One-Tap Cloud Refresh (GitHub Actions API) ====================
  const CLOUD_REPO = 'CHT-cyber/taifex-observatory';
  const CLOUD_WORKFLOW = 'deploy-pages.yml';
  const CLOUD_TOKEN_KEY = 'taifex_gh_pat';
  let cloudRefreshBusy = false;
  let cloudToastTimer = null;

  function showCloudToast(msg, kind = '', autoHideMs = 0) {
    const el = document.getElementById('cloudToast');
    if (!el) return;
    if (cloudToastTimer) {
      clearTimeout(cloudToastTimer);
      cloudToastTimer = null;
    }
    el.textContent = msg;
    el.classList.remove('hidden', 'ok', 'err');
    if (kind) el.classList.add(kind);
    if (autoHideMs > 0) {
      cloudToastTimer = setTimeout(() => el.classList.add('hidden'), autoHideMs);
    }
  }

  function setCloudButtonsState(busy, label = null) {
    cloudRefreshBusy = busy;
    const topBtn = document.getElementById('cloudTriggerBtn');
    const mobBtn = document.getElementById('mobileRefreshBtn');
    if (topBtn) {
      topBtn.classList.toggle('busy', busy);
      topBtn.disabled = busy;
      topBtn.textContent = label || '⚡ 雲端重抓';
    }
    if (mobBtn && state.staticMode) {
      mobBtn.classList.toggle('busy', busy);
      mobBtn.disabled = busy;
      mobBtn.textContent = busy ? (label || '⏳ 重抓') : '⚡ 重抓';
    }
  }

  function openCloudTokenModal(errMsg = '') {
    const modal = document.getElementById('cloudTokenModal');
    const input = document.getElementById('cloudTokenInput');
    const errEl = document.getElementById('cloudTokenError');
    const clearBtn = document.getElementById('clearCloudTokenBtn');
    if (!modal) return;
    const existing = localStorage.getItem(CLOUD_TOKEN_KEY) || '';
    if (input) input.value = existing;
    if (clearBtn) clearBtn.classList.toggle('hidden', !existing);
    if (errEl) {
      errEl.textContent = errMsg;
      errEl.classList.toggle('hidden', !errMsg);
    }
    modal.classList.remove('hidden');
    if (input) setTimeout(() => input.focus(), 60);
  }

  function closeCloudTokenModal() {
    const modal = document.getElementById('cloudTokenModal');
    if (modal) modal.classList.add('hidden');
  }

  async function triggerCloudRefresh() {
    if (cloudRefreshBusy) return;
    const token = (localStorage.getItem(CLOUD_TOKEN_KEY) || '').trim();
    if (!token) {
      openCloudTokenModal();
      return;
    }

    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    const runsUrl = `https://api.github.com/repos/${CLOUD_REPO}/actions/workflows/${CLOUD_WORKFLOW}/runs?per_page=3`;
    const dispatchUrl = `https://api.github.com/repos/${CLOUD_REPO}/actions/workflows/${CLOUD_WORKFLOW}/dispatches`;
    const prevGeneratedAt = state.staticSnapshot?.generatedAt || '';

    setCloudButtonsState(true, '⏳ 送出中');
    showCloudToast('⏳ 正在喚醒雲端抓取最新行情...');

    try {
      // 1. Record latest existing run ID before dispatch
      let prevRunId = null;
      try {
        const preRes = await fetch(`${runsUrl}&_=${Date.now()}`, { headers, cache: 'no-store' });
        if (preRes.ok) {
          const preData = await preRes.json();
          prevRunId = preData.workflow_runs?.[0]?.id || null;
        }
      } catch {}

      // 2. Dispatch workflow_dispatch
      const trigTime = Date.now();
      const res = await fetch(dispatchUrl, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main' })
      });

      if (res.status === 401 || res.status === 403) {
        setCloudButtonsState(false);
        showCloudToast('❌ 金鑰無效或缺少 Actions 權限', 'err', 3500);
        openCloudTokenModal('金鑰無效、已過期，或未勾選 Actions: Read and write 權限，請重新設定。');
        return;
      }
      if (!res.ok) {
        throw new Error(`GitHub API HTTP ${res.status}`);
      }

      // 3. Poll workflow run until completed (up to 150s)
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      let trackedRun = null;
      let doneSuccess = false;
      const deadline = Date.now() + 150 * 1000;

      while (Date.now() < deadline) {
        await sleep(3500);
        const sec = Math.max(1, Math.round((Date.now() - trigTime) / 1000));
        try {
          const pollRes = await fetch(`${runsUrl}&_=${Date.now()}`, { headers, cache: 'no-store' });
          if (pollRes.ok) {
            const pollData = await pollRes.json();
            const runs = pollData.workflow_runs || [];
            trackedRun = runs.find(r =>
              (prevRunId && r.id !== prevRunId && new Date(r.created_at).getTime() >= trigTime - 15000)
              || (!prevRunId && new Date(r.created_at).getTime() >= trigTime - 15000)
            ) || trackedRun;
          }
        } catch {}

        if (!trackedRun) {
          setCloudButtonsState(true, `⏳ ${sec}s`);
          showCloudToast(`⏳ 雲端排隊啟動中 (${sec}秒)...`);
          continue;
        }

        if (trackedRun.status === 'queued' || trackedRun.status === 'waiting') {
          setCloudButtonsState(true, `☁️ 排隊 ${sec}s`);
          showCloudToast(`☁️ 雲端排隊中 (${sec}秒)...`);
        } else if (trackedRun.status === 'in_progress') {
          setCloudButtonsState(true, `☁️ 抓取 ${sec}s`);
          showCloudToast(`☁️ 雲端抓取報價與部署中 (${sec}秒)...`);
        } else if (trackedRun.status === 'completed') {
          if (trackedRun.conclusion === 'success') {
            doneSuccess = true;
          } else {
            throw new Error(`雲端任務結束狀態: ${trackedRun.conclusion}`);
          }
          break;
        }
      }

      if (!doneSuccess) {
        throw new Error('等待雲端更新逾時，請稍後按「🔄 刷新」確認');
      }

      // 4. Wait briefly for GitHub Pages CDN to serve updated snapshot.json
      setCloudButtonsState(true, '🔄 載入中');
      showCloudToast('🚀 雲端已更新，正在同步最新行情...');
      let refreshed = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        await sleep(attempt === 0 ? 1500 : 2500);
        try {
          const checkRes = await fetch(`./data/snapshot.json?t=${Date.now()}`, { cache: 'no-store' });
          if (checkRes.ok) {
            const checkSnap = await checkRes.json();
            if (!prevGeneratedAt || checkSnap.generatedAt !== prevGeneratedAt) {
              refreshed = true;
              break;
            }
          }
        } catch {}
      }

      await loadStaticSnapshot(true, state.product);
      const ts = String(state.staticSnapshot?.generatedAt || '').slice(11, 16);
      setCloudButtonsState(false);
      showCloudToast(
        refreshed ? `✅ 已抓到最新雲端行情 (${ts || '剛更新'})` : `✅ 更新完成 (${ts || '請確認時間'})`,
        'ok',
        4500
      );
    } catch (err) {
      console.warn('triggerCloudRefresh failed:', err);
      setCloudButtonsState(false);
      showCloudToast(`❌ ${err.message || '雲端重抓失敗'}`, 'err', 5000);
    }
  }

  // ==================== Event Wiring ====================
  function bindEvents() {
    // Product switcher (works in BOTH Live Mode and GitHub Pages Static Mode!)
    document.querySelectorAll('#productSelector .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const product = btn.dataset.product;
        if (product === state.product) return;
        if (state.staticMode) {
          state.product = product;
          await loadStaticSnapshot(true, product);
          return;
        }
        await fetch('./api/selection', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ product, contractIdx: 0 })
        });
      });
    });

    // Manual refresh buttons (topbar + mobile quick-bar)
    const doManualRefresh = async (btnEl) => {
      const orig = btnEl ? btnEl.textContent : '';
      if (btnEl) btnEl.textContent = '⏳ 更新中';
      try {
        if (state.staticMode) {
          await loadStaticSnapshot(true, state.product);
        } else {
          await Promise.all([loadCandles(false), loadRegime()]);
        }
      } finally {
        if (btnEl) setTimeout(() => { btnEl.textContent = orig; }, 450);
      }
    };
    const topRefreshBtn = document.getElementById('refreshBtn');
    if (topRefreshBtn) topRefreshBtn.addEventListener('click', () => doManualRefresh(topRefreshBtn));

    const cloudTriggerBtn = document.getElementById('cloudTriggerBtn');
    if (cloudTriggerBtn) cloudTriggerBtn.addEventListener('click', () => triggerCloudRefresh());

    const cloudTokenBtn = document.getElementById('cloudTokenBtn');
    if (cloudTokenBtn) cloudTokenBtn.addEventListener('click', () => openCloudTokenModal());

    const closeCloudBtn = document.getElementById('closeCloudTokenBtn');
    if (closeCloudBtn) closeCloudBtn.addEventListener('click', () => closeCloudTokenModal());

    const cloudModal = document.getElementById('cloudTokenModal');
    if (cloudModal) {
      cloudModal.addEventListener('click', (e) => {
        if (e.target === cloudModal) closeCloudTokenModal();
      });
    }

    const saveCloudBtn = document.getElementById('saveCloudTokenBtn');
    if (saveCloudBtn) {
      saveCloudBtn.addEventListener('click', () => {
        const input = document.getElementById('cloudTokenInput');
        const val = (input?.value || '').trim();
        if (!val || val.length < 15) {
          openCloudTokenModal('請貼上完整的 GitHub Personal Access Token（通常是 github_pat_ 開頭）。');
          return;
        }
        localStorage.setItem(CLOUD_TOKEN_KEY, val);
        closeCloudTokenModal();
        triggerCloudRefresh();
      });
    }

    const clearCloudBtn = document.getElementById('clearCloudTokenBtn');
    if (clearCloudBtn) {
      clearCloudBtn.addEventListener('click', () => {
        localStorage.removeItem(CLOUD_TOKEN_KEY);
        closeCloudTokenModal();
        showCloudToast('已清除本機金鑰', '', 2500);
      });
    }

    const mobRefreshBtn = document.getElementById('mobileRefreshBtn');
    if (mobRefreshBtn) {
      mobRefreshBtn.addEventListener('click', () => {
        if (state.staticMode) {
          triggerCloudRefresh();
        } else {
          doManualRefresh(mobRefreshBtn);
        }
      });
    }

    // Mobile bottom quick-jump navigation
    document.querySelectorAll('.mnav-btn[data-scroll-to]').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset.scrollTo;
        if (targetId === 'momentumPane' && !state.showMomPane) {
          const momBtnEl = document.getElementById('toggleMomPane');
          if (momBtnEl) momBtnEl.click();
        }
        const target = document.getElementById(targetId);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    // Contract switcher
    document.getElementById('contractSelect').addEventListener('change', async (e) => {
      const contractIdx = Number(e.target.value) || 0;
      await fetch('./api/selection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product: state.product, contractIdx })
      });
    });

    // Quote view tabs (即時 / 夜盤 / 日盤)
    document.querySelectorAll('.mini-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        state.quoteView = btn.dataset.quoteView;
        document.querySelectorAll('.mini-tab').forEach(b => b.classList.toggle('active', b === btn));
        renderHero();
        renderOrderBook();
      });
    });

    // Timeframe selector
    const setTimeframe = (tf) => {
      state.tf = tf;
      localStorage.setItem('taifex_tf', tf);
      document.querySelectorAll('#tfSelector .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.tf === tf));
      loadCandles(true);
    };

    document.querySelectorAll('#tfSelector .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => setTimeframe(btn.dataset.tf));
    });

    document.querySelectorAll('[data-jump-tf]').forEach(btn => {
      btn.addEventListener('click', () => setTimeframe(btn.dataset.jumpTf));
    });

    // Session filter
    document.querySelectorAll('#sessionFilter .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.session = btn.dataset.session;
        document.querySelectorAll('#sessionFilter .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
        loadCandles(true);
        loadRegime();
      });
    });

    // MA60 No-Long Zone toggle
    const zoneBtn = document.getElementById('toggleMa60Zone');
    if (zoneBtn) {
      zoneBtn.classList.toggle('active', state.showMa60Zone);
      zoneBtn.addEventListener('click', () => {
        state.showMa60Zone = !state.showMa60Zone;
        localStorage.setItem('taifex_ma60_zone', state.showMa60Zone ? '1' : '0');
        zoneBtn.classList.toggle('active', state.showMa60Zone);
        renderDeductionOverlays();
      });
    }

    // Auxiliary Momentum Sub-Chart toggle
    const momBtn = document.getElementById('toggleMomPane');
    const momPane = document.getElementById('momentumPane');
    if (momBtn && momPane) {
      momBtn.classList.toggle('active', state.showMomPane);
      momPane.classList.toggle('hidden', !state.showMomPane);
      momBtn.addEventListener('click', () => {
        state.showMomPane = !state.showMomPane;
        localStorage.setItem('taifex_mom_pane', state.showMomPane ? '1' : '0');
        momBtn.classList.toggle('active', state.showMomPane);
        momPane.classList.toggle('hidden', !state.showMomPane);
        if (state.showMomPane && chart && momChart) {
          requestAnimationFrame(() => {
            const r = chart.timeScale().getVisibleLogicalRange();
            if (r) try { momChart.timeScale().setVisibleLogicalRange(r); } catch {}
          });
        }
      });
    }

    // Deduction markers & horizontal lines toggles
    const dmBtn = document.getElementById('toggleDeductMarkers');
    dmBtn.addEventListener('click', () => {
      state.showDeductMarkers = !state.showDeductMarkers;
      dmBtn.classList.toggle('active', state.showDeductMarkers);
      renderDeductionOverlays();
    });

    const dlBtn = document.getElementById('toggleDeductLines');
    dlBtn.addEventListener('click', () => {
      state.showAllDeductLines = !state.showAllDeductLines;
      dlBtn.classList.toggle('active', state.showAllDeductLines);
      renderDeductionOverlays();
    });

    // Zoom In / Zoom Out / Fit All / Reset / Expand Wide Chart
    const zoomChartBy = (factor) => {
      if (!chart) return;
      const ts = chart.timeScale();
      const range = ts.getVisibleLogicalRange();
      if (!range) return;
      const span = range.to - range.from;
      const newSpan = Math.max(12, Math.min(Math.max(state.candles.length + 30, 120), span * factor));
      // Keep right edge anchored so latest candles stay visible while zooming
      const nextRange = {
        from: range.to - newSpan,
        to: range.to
      };
      ts.setVisibleLogicalRange(nextRange);
      if (momChart && state.showMomPane) {
        try { momChart.timeScale().setVisibleLogicalRange(nextRange); } catch {}
      }
    };

    const zoomInBtn = document.getElementById('zoomInBtn');
    if (zoomInBtn) zoomInBtn.addEventListener('click', () => zoomChartBy(0.72));

    const zoomOutBtn = document.getElementById('zoomOutBtn');
    if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => zoomChartBy(1.38));

    const fitAllBtn = document.getElementById('fitAllBtn');
    if (fitAllBtn) {
      fitAllBtn.addEventListener('click', () => {
        if (!chart) return;
        chart.timeScale().fitContent();
        chart.priceScale('right').applyOptions({ autoScale: true });
        if (momChart && state.showMomPane) {
          requestAnimationFrame(() => {
            const r = chart.timeScale().getVisibleLogicalRange();
            if (r) try { momChart.timeScale().setVisibleLogicalRange(r); } catch {}
          });
        }
      });
    }

    document.getElementById('resetZoomBtn').addEventListener('click', () => {
      if (chart) chart.priceScale('right').applyOptions({ autoScale: true });
      renderChartData(true);
    });

    const expandBtn = document.getElementById('expandChartBtn');
    const workspaceEl = document.querySelector('.workspace');
    const toggleExpandChart = (forceState = null) => {
      if (!workspaceEl || !expandBtn) return;
      const next = forceState !== null ? forceState : !workspaceEl.classList.contains('chart-expanded');
      workspaceEl.classList.toggle('chart-expanded', next);
      expandBtn.classList.toggle('active', next);
      expandBtn.textContent = next ? '🗗 還原' : '⛶ 大圖';
    };
    if (expandBtn) expandBtn.addEventListener('click', () => toggleExpandChart());

    // Color scheme toggle
    document.getElementById('colorSchemeBtn').addEventListener('click', () => {
      state.colorScheme = state.colorScheme === 'tw' ? 'intl' : 'tw';
      applyColorScheme();
    });

    // Sound alert toggle
    const soundBtn = document.getElementById('soundToggleBtn');
    soundBtn.addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      soundBtn.classList.toggle('active', state.soundEnabled);
      soundBtn.textContent = state.soundEnabled ? '跳動音效開' : '靜音';
    });

    // MA Settings popover
    const popover = document.getElementById('maPopover');
    document.getElementById('maSettingsBtn').addEventListener('click', () => {
      renderMaPopoverInputs();
      popover.classList.toggle('hidden');
    });
    document.getElementById('closeMaPopover').addEventListener('click', () => {
      popover.classList.add('hidden');
    });
    document.getElementById('resetMaDefaults').addEventListener('click', () => {
      state.mas = DEFAULT_MAS.map(m => ({ ...m }));
      saveMaConfig();
      renderMaPopoverInputs();
      renderMaToggles();
      renderChartData(false);
    });
    document.getElementById('applyMaConfig').addEventListener('click', () => {
      state.mas.forEach((ma, i) => {
        const en = document.getElementById(`cfg_en_${i}`);
        const p = document.getElementById(`cfg_p_${i}`);
        ma.enabled = Boolean(en?.checked);
        ma.period = Math.max(2, Math.min(500, Number(p?.value) || DEFAULT_MAS[i].period));
      });
      saveMaConfig();
      popover.classList.add('hidden');
      renderMaToggles();
      renderChartData(false);
    });

    // Keyboard shortcuts: 1=5m, 2=1h, 3=1d, 4=1w, +/-=zoom, 0=fit all, f=expand chart, Esc=restore
    window.addEventListener('keydown', e => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      const map = { '1': '5m', '2': '1h', '3': '1d', '4': '1w' };
      if (map[e.key]) {
        state.tf = map[e.key];
        localStorage.setItem('taifex_tf', state.tf);
        document.querySelectorAll('#tfSelector .seg-btn').forEach(b =>
          b.classList.toggle('active', b.dataset.tf === state.tf)
        );
        loadCandles(true);
      } else if (e.key === '+' || e.key === '=') {
        zoomChartBy(0.72);
      } else if (e.key === '-' || e.key === '_') {
        zoomChartBy(1.38);
      } else if (e.key === '0') {
        if (fitAllBtn) fitAllBtn.click();
      } else if (e.key === 'f' || e.key === 'F') {
        toggleExpandChart();
      } else if (e.key === 'Escape') {
        toggleExpandChart(false);
        closeCloudTokenModal();
      }
    });
  }

  function startClock() {
    const tickClock = () => {
      document.getElementById('taipeiClock').textContent = `台北 ${fmtTaipeiClock.format(new Date())}`;
    };
    tickClock();
    setInterval(tickClock, 1000);
  }

  // Boot
  window.addEventListener('DOMContentLoaded', () => {
    applyColorScheme();
    initChart();
    renderMaToggles();
    bindEvents();
    startClock();
    detectAndConnect();
  });
})();

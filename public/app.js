/**
 * Frontend Application Controller for BIGDY Quantitative Dashboard
 * Includes Update Detection, Analysis Re-computation verification, and Greeks Modal
 */

/**
 * Robust HTML escaping utility to prevent XSS attacks across dynamic DOM injections
 */
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// DataHealthUI bridge (public/data_health_ui.js loads before this file).
// Every data loader reports the payload's dataHealth via dhUpdate and every
// catch via dhFail — a failure never renews the card's last-good clock.
let dhRetickQueued = false;
// After synchronous renderers rebuild DOM nodes, re-apply health locks before
// paint — the microtask runs once the current synchronous block (including
// render calls that followed dhUpdate) finishes.
function scheduleDhRetick() {
  if (dhRetickQueued) return;
  dhRetickQueued = true;
  Promise.resolve().then(() => {
    dhRetickQueued = false;
    try { window.DataHealthUI && window.DataHealthUI.refresh(); } catch (e) { /* ignore */ }
  });
}
function dhUpdate(moduleId, health) {
  try {
    if (window.DataHealthUI) {
      window.DataHealthUI.update(moduleId, health);
      scheduleDhRetick();
    }
  } catch (e) { /* UI gate must never break data flow */ }
}
function dhFail(moduleId, err) {
  try {
    if (window.DataHealthUI) {
      window.DataHealthUI.fail(moduleId, err);
      scheduleDhRetick();
    }
  } catch (e) { /* ignore */ }
}

// 服务器缓存过期时先回旧数据、在后台刷新，并在载荷上标 revalidating。
// 看到这个标记就过几秒再取一次 (3s / 6s / 9s / 12s)，拿到刷新后的数据即止；
// 四次还没等到就交还给各模块自己的定时轮询，不无限重试。
const REVALIDATE_MAX_FOLLOWUPS = 4;
const revalidateFollowups = {};
function followRevalidation(key, json, reload) {
  if (!json || !json.revalidating) {
    revalidateFollowups[key] = 0;
    return;
  }
  const n = (revalidateFollowups[key] || 0) + 1;
  if (n > REVALIDATE_MAX_FOLLOWUPS) return;
  revalidateFollowups[key] = n;
  setTimeout(reload, 3000 * n);
}

// ============================================================================
// Studio K95 Day/Night Dual-Theme Architecture & Controller
// ============================================================================

/**
 * Get current application theme ('light' or 'dark')
 */
function getAppTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

/**
 * Returns null for ECharts light mode, 'dark' for dark mode
 */
function getEchartsTheme() {
  return getAppTheme() === 'light' ? null : 'dark';
}

/**
 * Dynamic theme palette for Chart.js and ECharts
 */
function getChartThemeColors() {
  const isLight = getAppTheme() === 'light';
  return {
    isLight,
    gridLine: isLight ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.04)',
    gridLineStrong: isLight ? 'rgba(0, 0, 0, 0.28)' : 'rgba(255, 255, 255, 0.25)',
    axisLine: isLight ? 'rgba(0, 0, 0, 0.12)' : 'rgba(255, 255, 255, 0.08)',
    tickColor: isLight ? '#52525b' : '#71717a',
    textPrimary: isLight ? '#121214' : '#fafafa',
    textSecondary: isLight ? '#4b4b52' : '#a1a1aa',
    textMuted: isLight ? '#71717a' : '#71717a',
    tooltipBg: isLight ? 'rgba(255, 255, 255, 0.96)' : 'rgba(18, 18, 24, 0.94)',
    tooltipBorder: isLight ? 'rgba(0, 0, 0, 0.12)' : 'rgba(255, 255, 255, 0.12)',
    tooltipText: isLight ? '#121214' : '#e4e4e7',
    tooltipTitle: isLight ? '#121214' : '#fafafa',
    tooltipBody: isLight ? '#27272a' : '#e4e4e7',
    tooltipDivider: isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.08)',
    axisPointerBg: isLight ? '#e4e4e7' : '#27272a',
    crossColor: isLight ? '#94a3b8' : '#64748b'
  };
}

/**
 * Time-window slider under a long time-series chart (drag the handles to zoom, the band to pan).
 * Slider only: an 'inside' dataZoom swallows wheel events, so the page would stop scrolling while
 * the cursor is over the chart. `win` is { start, end } in percent of the x extent.
 */
function timeZoomSlider(colors, { xAxisIndex = 0, bottom = 6, win, labelFormatter } = {}) {
  const accent = '#38bdf8';
  return {
    type: 'slider',
    xAxisIndex,
    bottom,
    height: 18,
    start: win?.start ?? 0,
    end: win?.end ?? 100,
    brushSelect: false,
    borderColor: colors.axisLine,
    backgroundColor: 'transparent',
    fillerColor: colors.isLight ? 'rgba(56, 189, 248, 0.14)' : 'rgba(56, 189, 248, 0.10)',
    dataBackground: {
      lineStyle: { color: colors.tickColor, opacity: 0.5, width: 0.8 },
      areaStyle: { color: colors.tickColor, opacity: 0.08 }
    },
    selectedDataBackground: {
      lineStyle: { color: accent, opacity: 0.8, width: 0.8 },
      areaStyle: { color: accent, opacity: 0.12 }
    },
    handleStyle: { color: accent, borderColor: accent },
    moveHandleStyle: { color: colors.tickColor, opacity: 0.35 },
    emphasis: { handleStyle: { borderColor: accent }, moveHandleStyle: { color: accent, opacity: 0.7 } },
    textStyle: { color: colors.tickColor, fontFamily: 'JetBrains Mono', fontSize: 10 },
    ...(labelFormatter ? { labelFormatter } : {})
  };
}

/** The window a chart's slider shows now, so a notMerge re-render (unit toggle, refresh) keeps it */
function keptZoomWindow(chart) {
  const z = chart?.getOption?.()?.dataZoom?.[0];
  return z && z.start != null && z.end != null ? { start: z.start, end: z.end } : null;
}

/** Window showing the last `count` of `n` category points; 'all' / null shows everything */
function recentZoomWindow(n, count) {
  const c = Number(count);
  if (!c || n < 2 || c >= n) return { start: 0, end: 100 };
  return { start: ((n - c) / (n - 1)) * 100, end: 100 };
}

/** Window covering the last `days` calendar days of rows sorted by ISO `date` */
function recentDaysZoomWindow(rows, days, dateOf = r => r.date) {
  if (!rows?.length || !Number(days)) return { start: 0, end: 100 };
  const cutoff = new Date(Date.parse(dateOf(rows[rows.length - 1])) - Number(days) * 86400000).toISOString().slice(0, 10);
  const idx = rows.findIndex(r => dateOf(r) > cutoff);
  return recentZoomWindow(rows.length, rows.length - Math.max(idx, 0));
}

/**
 * Synchronize UI state across all theme switcher pills on page
 */
function syncThemeSwitchers(theme) {
  const pills = document.querySelectorAll('.theme-switch-pill');
  pills.forEach(pill => {
    pill.setAttribute('data-active', theme);
    const darkBtn = pill.querySelector('[data-theme-val="dark"]');
    const lightBtn = pill.querySelector('[data-theme-val="light"]');
    if (darkBtn) darkBtn.classList.toggle('active', theme === 'dark');
    if (lightBtn) lightBtn.classList.toggle('active', theme === 'light');
  });
}

/**
 * Dispose and re-render all visible charts for the active theme
 */
function reloadAllChartsForTheme() {
  // Dispose all existing ECharts instances so they re-initialize with the matching theme palette
  if (typeof termPremiumChartInstance !== 'undefined' && termPremiumChartInstance) {
    try { termPremiumChartInstance.dispose(); } catch (e) {}
    termPremiumChartInstance = null;
  }
  if (typeof disposeEtfLinkageCharts === 'function') disposeEtfLinkageCharts();
  if (typeof disposeLeverageNormCharts === 'function') disposeLeverageNormCharts();
  if (typeof disposePreferredsCharts === 'function') disposePreferredsCharts();
  if (typeof termCurveChartInstance !== 'undefined' && termCurveChartInstance) {
    try { termCurveChartInstance.dispose(); } catch (e) {}
    termCurveChartInstance = null;
  }
  if (typeof ssroChartInstance !== 'undefined' && ssroChartInstance) {
    try { ssroChartInstance.dispose(); } catch (e) {}
    ssroChartInstance = null;
  }
  if (typeof cbDepthChartInstance !== 'undefined' && cbDepthChartInstance) {
    try { cbDepthChartInstance.dispose(); } catch (e) {}
    cbDepthChartInstance = null;
  }
  if (typeof cbSlippageChartInstance !== 'undefined' && cbSlippageChartInstance) {
    try { cbSlippageChartInstance.dispose(); } catch (e) {}
    cbSlippageChartInstance = null;
  }
  if (typeof cbHistoryChartInstance !== 'undefined' && cbHistoryChartInstance) {
    try { cbHistoryChartInstance.dispose(); } catch (e) {}
    cbHistoryChartInstance = null;
  }
  if (typeof goldChartInstance !== 'undefined' && goldChartInstance) {
    try { goldChartInstance.dispose(); } catch (e) {}
    goldChartInstance = null;
  }
  if (typeof mcclellanChartInstance !== 'undefined' && mcclellanChartInstance) {
    try { mcclellanChartInstance.dispose(); } catch (e) {}
    mcclellanChartInstance = null;
  }
  if (window.McClellanStructure && typeof window.McClellanStructure.dispose === 'function') {
    try { window.McClellanStructure.dispose(); } catch (e) {}
  }
  if (typeof cdriChartInstance !== 'undefined' && cdriChartInstance) {
    try { cdriChartInstance.dispose(); } catch (e) {}
    cdriChartInstance = null;
  }
  if (typeof pnlChartInstance !== 'undefined' && pnlChartInstance) {
    try { pnlChartInstance.dispose(); } catch (e) {}
    pnlChartInstance = null;
  }
  if (typeof dealerSlideChartInstance !== 'undefined') {
    [dealerSlideChartInstance, dealerHistoryChartInstance].forEach(ch => { if (ch) { try { ch.dispose(); } catch (e) {} } });
    dealerSlideChartInstance = null;
    dealerHistoryChartInstance = null;
    if (lastDealerExposure) { renderDealerSlideChart(); renderDealerHistoryChart(); }
  }
  if (typeof insightHeatmapChart !== 'undefined') {
    [insightHeatmapChart, insightCumChart].forEach(ch => { if (ch) { try { ch.dispose(); } catch (e) {} } });
    insightHeatmapChart = null;
    insightCumChart = null;
    if (blockInsightData) renderInsightStrikes();
  }
  if (typeof pnlViewState !== 'undefined' && pnlViewState && document.getElementById('pnl-modal-backdrop')?.classList.contains('open')) {
    renderPnLView({ resetChart: true });
  }

  // Trigger all module chart re-renders
  if (typeof renderMacroChart === 'function' && typeof rawMacroData !== 'undefined' && rawMacroData) {
    renderMacroChart();
  }
  if (typeof renderPreferredsCharts === 'function' && typeof rawPrefData !== 'undefined' && rawPrefData) {
    renderPreferredsCharts();
  }
  if (typeof renderCdriChart === 'function' && typeof rawCdriData !== 'undefined' && rawCdriData) {
    renderCdriChart();
  }
  if (typeof renderTermPremiumChart === 'function' && typeof currentTermPremiumData !== 'undefined' && currentTermPremiumData) {
    renderTermPremiumChart();
  }
  if (typeof renderEtfLinkage === 'function' && typeof rawEtfLinkageData !== 'undefined' && rawEtfLinkageData) {
    renderEtfLinkage();
  }
  if (typeof renderLeverageNorm === 'function' && typeof rawLeverageNorm !== 'undefined' && rawLeverageNorm) {
    renderLeverageNorm();
  }
  if (typeof renderCycleState === 'function' && typeof rawCycleState !== 'undefined' && rawCycleState) {
    saveApZoomWindows();
    [ccChartInstance, apChartInstance].forEach(ch => { if (ch) { try { ch.dispose(); } catch (e) {} } });
    ccChartInstance = null;
    apChartInstance = null;
    renderCycleState();
  }
  if (typeof renderTermCurveChart === 'function' && typeof rawTermCurve !== 'undefined' && rawTermCurve) {
    renderTermCurveChart();
  }
  if (typeof renderSsroChart === 'function' && typeof rawSsroData !== 'undefined' && rawSsroData) {
    renderSsroChart();
  }
  if (typeof flowChart !== 'undefined' && flowChart) {
    disposeFlowChart();
    if (rawFlowData) renderFlowChart(true);
  }
  if (typeof renderCbDepthChart === 'function' && typeof rawCoinbaseData !== 'undefined' && rawCoinbaseData) {
    renderCbDepthChart(rawCoinbaseData);
    renderCbSlippageChart(rawCoinbaseData);
  }
  if (typeof rawCbHistory !== 'undefined' && rawCbHistory) {
    renderCbHistoryChart(rawCbHistory);
  }
  if (typeof renderGoldChart === 'function' && typeof rawGoldData !== 'undefined' && rawGoldData) {
    renderGoldChart();
  }
  if (typeof renderMcClellanCharts === 'function' && typeof rawMcClellanData !== 'undefined' && rawMcClellanData) {
    renderMcClellanCharts();
    renderMcClellanStructure();
  }
  if (window.WaveRadarModule && typeof window.WaveRadarModule.updateTheme === 'function') {
    window.WaveRadarModule.updateTheme();
  }
}

/**
 * Set application theme and persist preference
 */
function setTheme(theme, isUserAction = true) {
  if (theme !== 'light' && theme !== 'dark') theme = 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  if (isUserAction) {
    try {
      localStorage.setItem('bigdy_theme', theme);
    } catch (e) {}
  }
  syncThemeSwitchers(theme);
  reloadAllChartsForTheme();
}

/**
 * Toggle between light and dark themes
 */
function toggleTheme() {
  const nextTheme = getAppTheme() === 'light' ? 'dark' : 'light';
  setTheme(nextTheme, true);
  if (typeof showToast === 'function') {
    showToast(`已切换至 ${nextTheme === 'light' ? '日间 · 画廊光' : '夜间 · 暗室光'}`);
  }
}

/**
 * Initialize theme controller, event bindings, and hotkeys
 */
function initThemeController() {
  // Determine initial theme
  let initialTheme = 'dark';
  try {
    const saved = localStorage.getItem('bigdy_theme');
    if (saved === 'light' || saved === 'dark') {
      initialTheme = saved;
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      initialTheme = 'light';
    }
  } catch (e) {}

  document.documentElement.setAttribute('data-theme', initialTheme);
  syncThemeSwitchers(initialTheme);

  // Bind clicks on all .theme-btn inside .theme-switch-pill
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.theme-btn');
    if (btn && btn.dataset.themeVal) {
      e.preventDefault();
      setTheme(btn.dataset.themeVal, true);
    }
  });

  // Global hotkey: Alt+T toggles theme
  window.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 't' || e.key === 'T')) {
      e.preventDefault();
      toggleTheme();
    }
  });

  // Watch for system color scheme change if user hasn't explicitly set localStorage
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', (e) => {
      try {
        if (!localStorage.getItem('bigdy_theme')) {
          setTheme(e.matches ? 'light' : 'dark', false);
        }
      } catch (err) {}
    });
  }
}

let currentMarketData = null;
let currentGexMode = 'focused'; // 'focused' or 'all'
let currentBlockTab = 'icebergs'; // 'icebergs' or 'singles'
let lastDataVersion = null;

// Header & Sync Elements
const elIndexPrice = document.getElementById('index-price');
const elLastSync = document.getElementById('last-sync-time');
const elLastChange = document.getElementById('last-change-time');
const elSyncMsg = document.getElementById('sync-msg');
const elSyncPulseDot = document.getElementById('sync-pulse-dot');
const btnRefresh = document.getElementById('btn-refresh');
const elRefreshBtnText = document.getElementById('refresh-btn-text');
const elToast = document.getElementById('toast-notification');

// Module 1 Elements (ATM IV)
const elIv1m = document.getElementById('iv-1m');
const elIv1mSub = document.getElementById('iv-1m-sub');
const elIv3m = document.getElementById('iv-3m');
const elIv3mSub = document.getElementById('iv-3m-sub');
const elIv6m = document.getElementById('iv-6m');
const elIv6mSub = document.getElementById('iv-6m-sub');
const elIvCurveType = document.getElementById('iv-curve-type');
const elIvCurveSub = document.getElementById('iv-curve-sub');
const elIvRegimeBadge = document.getElementById('iv-regime-badge');
const elIvPercentileLabel = document.getElementById('iv-percentile-label');
const elIvGaugeFill = document.getElementById('iv-gauge-fill');
const elIvNarrativeText = document.getElementById('iv-narrative-text');

// Module 2 Elements (GEX)
const btnGexFocused = document.getElementById('btn-gex-focused');
const btnGexAll = document.getElementById('btn-gex-all');
const elGexRuleText = document.getElementById('gex-rule-text');
const elGexCardsContainer = document.getElementById('gex-cards-container');
const elGexNarrativeText = document.getElementById('gex-narrative-text');

// Module 4 Elements (IV Smile)
const elSmileShapeBadge = document.getElementById('smile-shape-badge');
const elSmileAtmIv = document.getElementById('smile-atm-iv');
const elSmileAtmStrike = document.getElementById('smile-atm-strike');
const elSmilePutWing = document.getElementById('smile-put-wing');
const elSmilePutSub = document.getElementById('smile-put-sub');
const elSmileCallWing = document.getElementById('smile-call-wing');
const elSmileCallSub = document.getElementById('smile-call-sub');
const elSmileSmirkDiff = document.getElementById('smile-smirk-diff');
const elSmileSmirkDesc = document.getElementById('smile-smirk-desc');
const elStrikesStripContainer = document.getElementById('strikes-strip-container');
const elSmileNarrativeText = document.getElementById('smile-narrative-text');

// Module 5 Elements (25D Skew)
const elSkew1d = document.getElementById('skew-1d');
const elSkew7d = document.getElementById('skew-7d');
const elSkew30d = document.getElementById('skew-30d');
const elSkew60d = document.getElementById('skew-60d');
const elSkew90d = document.getElementById('skew-90d');
const elSkew180d = document.getElementById('skew-180d');
const elSkew365d = document.getElementById('skew-365d');
const elSkewNarrativeText = document.getElementById('skew-narrative-text');

// Module 3 Elements (Block Trades)
const thresholdSelect = document.getElementById('threshold-select');
const timeRangeSelect = document.getElementById('time-range-select');
const elStoreText = document.getElementById('store-text');
const elStoreSpanBadge = document.getElementById('store-span-badge');
const elBlockNarrativeText = document.getElementById('block-narrative-text');
const elWhaleTotalVol = document.getElementById('whale-total-vol');
const elWhaleSingleCount = document.getElementById('whale-single-count');
const elIcebergClusterCount = document.getElementById('iceberg-cluster-count');
const elFlowBiasLabel = document.getElementById('flow-bias-label');
const btnTabIcebergs = document.getElementById('tab-icebergs');
const btnTabSingles = document.getElementById('tab-singles');
const contentIcebergs = document.getElementById('content-icebergs');
const contentSingles = document.getElementById('content-singles');
const badgeIcebergs = document.getElementById('badge-icebergs');
const badgeSingles = document.getElementById('badge-singles');
const elClusterCardsContainer = document.getElementById('cluster-cards-container');
const elWhaleTableBody = document.getElementById('whale-table-body');

// Module 3: Block Trades Pagination State & DOM Elements
const BLOCK_PAGE_SIZE = 20;
let icebergCurrentPage = 1;
let whaleCurrentPage = 1;
let icebergSortMode = 'latest'; // 'latest' | 'notional'

// Sorts in place: detail / PV buttons address clusters by index into this same array
function sortIcebergClusters(clusters) {
  const byNotional = (a, b) => (Number(b.clusterNotionalUSD) || 0) - (Number(a.clusterNotionalUSD) || 0);
  const lastTs = c => Number(c.endTimestamp) || Date.parse(String(c.endTime || '').replace(' ', 'T') + '+08:00') || 0;
  clusters.sort(icebergSortMode === 'notional'
    ? (a, b) => byNotional(a, b) || (lastTs(b) - lastTs(a))
    : (a, b) => (lastTs(b) - lastTs(a)) || byNotional(a, b));
  return clusters;
}

const btnIcebergsPrev = document.getElementById('btn-icebergs-prev');
const btnIcebergsNext = document.getElementById('btn-icebergs-next');
const elIcebergsPageIndicator = document.getElementById('icebergs-page-indicator');

const btnSinglesPrev = document.getElementById('btn-singles-prev');
const btnSinglesNext = document.getElementById('btn-singles-next');
const elSinglesPageIndicator = document.getElementById('singles-page-indicator');

// Modal Elements
const tradeModalBackdrop = document.getElementById('trade-modal-backdrop');
const btnCloseModal = document.getElementById('btn-close-modal');
const mBlockType = document.getElementById('m-block-type');
const mBlockTitle = document.getElementById('m-block-title');
const mIntentBanner = document.getElementById('m-intent-banner');
const mIntentBadge = document.getElementById('m-intent-badge');
const mIntentNarrative = document.getElementById('m-intent-narrative');
const mNetDelta = document.getElementById('m-net-delta');
const mNetDeltaUSD = document.getElementById('m-net-delta-usd');
const mNetGamma = document.getElementById('m-net-gamma');
const mNetVega = document.getElementById('m-net-vega');
const mNetTheta = document.getElementById('m-net-theta');
const mLegsBody = document.getElementById('m-legs-body');
const mBlockTime = document.getElementById('m-block-time');
const mStrategyName = document.getElementById('m-strategy-name');
const mMaxProfit = document.getElementById('m-max-profit');
const mMaxLoss = document.getElementById('m-max-loss');
const mBreakEven = document.getElementById('m-break-even');
const mInverseCurvature = document.getElementById('m-inverse-curvature');
const mInverseBadge = document.getElementById('m-inverse-badge');
const mPointersList = document.getElementById('m-pointers-list');

/**
 * Format timestamp or ISO string to UTC+8 "YYYY-MM-DD HH:mm:ss"
 */
function formatUTC8(timeInput, includeSeconds = true) {
  if (!timeInput) return '--';
  const ts = typeof timeInput === 'number'
    ? timeInput
    : (timeInput instanceof Date ? timeInput.getTime() : new Date(timeInput).getTime());
  if (isNaN(ts)) return String(timeInput);

  const d = new Date(ts + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');

  return includeSeconds ? `${y}-${m}-${day} ${h}:${min}:${s}` : `${y}-${m}-${day} ${h}:${min}`;
}

/**
 * Format timestamp to UTC+8 time only "HH:mm:ss"
 */
function formatUTC8TimeOnly(timeInput) {
  if (!timeInput) return '--:--:--';
  const ts = typeof timeInput === 'number'
    ? timeInput
    : (timeInput instanceof Date ? timeInput.getTime() : new Date(timeInput).getTime());
  if (isNaN(ts)) return String(timeInput);
  const d = new Date(ts + 8 * 3600 * 1000);
  const h = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  return `${h}:${min}:${s}`;
}

/**
 * Format a time interval to UTC+8 string
 */
function formatTimeWindowUTC8(startInput, endInput, durationMin) {
  const start = formatUTC8(startInput);
  const end = formatUTC8(endInput);
  if (start === '--' || end === '--') return '--';
  const startDay = start.slice(0, 10);
  const endDay = end.slice(0, 10);
  const startTime = start.slice(11, 19);
  const endTime = end.slice(11, 19);
  const windowStr = startDay === endDay ? `${startDay} ${startTime} ~ ${endTime}` : `${start} ~ ${end}`;
  return `${windowStr} (UTC+8) (${durationMin} 分钟内连续拆单)`;
}

/**
 * Show Toast
 */
function showToast(message, duration = 2200) {
  elToast.textContent = message;
  elToast.classList.add('show');
  setTimeout(() => {
    elToast.classList.remove('show');
  }, duration);
}

/**
 * Flash cards to visually confirm re-computation
 */
function triggerRecomputedAnimation() {
  const cards = document.querySelectorAll('.bento-card, .quant-card');
  cards.forEach(card => {
    card.classList.add('recomputed');
    setTimeout(() => card.classList.remove('recomputed'), 1200);
  });
}

/**
 * Fetch market data from server
 */
async function loadMarketData(triggerRefresh = false) {
  try {
    btnRefresh.classList.add('loading');
    btnRefresh.disabled = true;
    elRefreshBtnText.textContent = '校验同步中...';
    elSyncPulseDot.classList.add('pulse');

    let refreshReport = null;
    let refreshFailed = false;
    if (triggerRefresh) {
      const rResp = await fetch('/api/refresh', { method: 'POST' });
      refreshReport = await rResp.json().catch(() => null);
      // Non-OK HTTP, explicit failure status, or code!=0 all mean the sync did
      // NOT succeed — the UI must warn, not claim "已是最新".
      // 'partial' keeps ok=false by contract — it is NOT a hard failure; the
      // partial-warning branch below handles it. Only real failure shapes set
      // refreshFailed (non-OK HTTP, missing/error report, status 'failed').
      if (!rResp.ok || !refreshReport || refreshReport.code !== 0 ||
          refreshReport.status === 'failed') {
        refreshFailed = true;
      }
    }

    const threshold = thresholdSelect ? thresholdSelect.value : 30000000;
    const timeRange = timeRangeSelect ? timeRangeSelect.value : 'all';
    
    // Fetch options market data, macro chart data, CDRI, and SSRO data in parallel.
    // /api/refresh above already force-refreshed macro / preferreds / CDRI / SSRO, so these only
    // read the fresh caches — forcing again would hit every upstream twice per click.
    const [mResp] = await Promise.all([
      fetch(`/api/market-data?threshold=${threshold}&timeRange=${timeRange}`),
      loadMacroData().catch(e => console.error('[App] Macro fetch error:', e.message)),
      loadPreferredsData().catch(e => console.error('[App] Preferreds fetch error:', e.message)),
      loadCdriData().catch(e => console.error('[App] CDRI fetch error:', e.message)),
      fetchSsroData().catch(e => console.error('[App] SSRO fetch error:', e.message))
    ]);

    if (!mResp.ok) throw new Error(`Server returned ${mResp.status}`);
    const json = await mResp.json();

    if (json.code !== 0) throw new Error(json.error || 'Unknown API error');

    const previousVersion = lastDataVersion;
    currentMarketData = json;
    lastDataVersion = json.syncStatus?.dataVersion || 1;

    // Check if new data was detected
    const isNewData = (refreshReport && refreshReport.hasAnyUpdate) || 
                      (json.syncStatus?.hasAnyUpdate && previousVersion !== null && previousVersion !== lastDataVersion);

    renderAll();

    // Per-analysis health gates run AFTER the renderers so re-created DOM
    // nodes are locked immediately — never wait for the next 10s tick.
    const ah = json.analysisHealth || {};
    dhUpdate('options.atmIv', ah.atmIv || json.dataHealth);
    dhUpdate('options.ivSmile', ah.ivSmile || json.dataHealth);
    dhUpdate('options.delta25Skew', ah.delta25Skew || json.dataHealth);
    dhUpdate('options.gex', ah.gex || json.dataHealth);
    dhUpdate('options.blockTrades', ah.blockTrades || json.dataHealth);
    dhUpdate('term_premium', ah.termPremium || (json.termPremium && json.termPremium.dataHealth) || null);

    // Health problems take priority over "已是最新"/recompute success: any
    // non-OK or unverifiable dataHealth must warn first, even when rows changed.
    const dh = json.dataHealth;
    const healthBad = !dh || dh.state !== 'OK';
    const failedList = json.syncStatus?.failedSources || dh?.failedSources || [];
    if (refreshFailed) {
      const why = refreshReport?.failures?.length ? ` (${refreshReport.failures.map(f => f.source).join('、')})` : '';
      showToast(`⚠️ 数据同步失败，显示最近缓存${why}`);
    } else if (healthBad || refreshReport?.status === 'partial') {
      showToast(`⚠️ 部分数据源不可用/降级${failedList.length ? `：${failedList.join('、')}` : ''}，已沿用缓存`);
    } else if (isNewData) {
      triggerRecomputedAnimation();
      showToast('数据已更新 · 已重新计算');
    } else if (triggerRefresh) {
      showToast('已是最新');
    }
  } catch (err) {
    console.error('Failed to load market data:', err);
    ['options.atmIv', 'options.ivSmile', 'options.delta25Skew', 'options.gex', 'options.blockTrades', 'term_premium']
      .forEach(id => dhFail(id, err));
    showToast(`❌ 同步失败: ${err.message}`);
  } finally {
    btnRefresh.classList.remove('loading');
    btnRefresh.disabled = false;
    elRefreshBtnText.textContent = '实时同步';
    elSyncPulseDot.classList.remove('pulse');
  }
}

/**
 * Main Render Dispatcher
 */
function renderAll() {
  if (!currentMarketData) return;

  // Header — a missing real index prints '--', never a fabricated $0.
  const _idx = Number(currentMarketData.indexPrice);
  elIndexPrice.textContent = Number.isFinite(_idx) && _idx > 0 ? `$${Math.round(_idx).toLocaleString()}` : '--';
  
  const sync = currentMarketData.syncStatus;
  if (sync) {
    const dh = currentMarketData.dataHealth;
    const failedList = sync.failedSources || dh?.failedSources || [];
    elSyncMsg.textContent = (sync.summary || '尚无同步记录') +
      (failedList.length ? ` · 异常源: ${failedList.join('、')}` : '');
    if (dh && dh.state === 'UNAVAILABLE') elSyncMsg.className = 'sync-msg error';
    else if ((dh && (dh.state === 'DEGRADED' || dh.state === 'UNKNOWN')) || failedList.length || sync.partialFailure) {
      elSyncMsg.className = 'sync-msg warn';
    } else if (sync.hasAnyUpdate) elSyncMsg.className = 'sync-msg updated';
    else elSyncMsg.className = 'sync-msg';

    // 检查时间与上次真实成功/数据变动时间是两个概念：未知则显示 '—'，
    // 绝不用当前时间或检查时间冒充成功时间。
    elLastSync.textContent = sync.lastSyncCheckTime ? formatUTC8TimeOnly(sync.lastSyncCheckTime) : '—';
    const successTs = sync.lastDataChangeTime || sync.lastSuccessfulRefreshTime || null;
    elLastChange.textContent = successTs ? formatUTC8TimeOnly(successTs) : '—';
  }

  renderAtmIv(currentMarketData.atmIv);
  renderGex(currentMarketData.gex);
  renderIvSmile(currentMarketData.ivSmile);
  render25DeltaSkew(currentMarketData.delta25Skew);
  renderDealerExposure(currentMarketData.dealerExposure);
  renderBlockTrades(currentMarketData.blockTrades);
  if (currentMarketData.termPremium && !currentMarketData.termPremium.seriesOmitted) {
    const shouldForce = !termPremiumChartInstance || !!(currentMarketData.syncStatus && currentMarketData.syncStatus.hasAnyUpdate);
    renderTermPremium(currentMarketData.termPremium, shouldForce);
  } else {
    // market-data 不再携带 ~650KB 的基差日线；完整数据走 /api/term-premium，
    // 只在首次、模块可见时每分钟、否则每 10 分钟拉一次
    const age = Date.now() - lastTermPremiumLoadAt;
    const visible = currentActiveView === 'view-term-premium' || currentActiveView === 'view-all';
    if (!termPremiumChartInstance || age > (visible ? 60000 : 600000)) {
      lastTermPremiumLoadAt = Date.now();
      loadTermPremiumData();
    }
  }

  if (currentMarketData.goldCorrelation) {
    const shouldForce = !goldChartInstance || !!(currentMarketData.syncStatus && currentMarketData.syncStatus.hasAnyUpdate);
    renderGoldCorrelation(currentMarketData.goldCorrelation, shouldForce);
  } else {
    loadGoldCorrelationData();
  }

  if (rawMacroData) {
    renderMacroSummary(rawMacroData.summary);
    if (!macroChartInstance) {
      renderMacroChart();
    }
  }
}

/**
 * Render Module 1: ATM IV
 */
function fmtSignedNum(v, digits = 1, suffix = '') {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function fmtGexMillions(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(1)}M`;
}

function renderAtmIv(data) {
  if (!data) return;
  if (data.status === 'data_unavailable') {
    // Blocked payload: current conclusions go blank truthfully — '--', never a
    // fabricated 0% or a canned regime verdict.
    elIv1m.textContent = '--%'; elIv1mSub.textContent = '--';
    elIv3m.textContent = '--%'; elIv3mSub.textContent = '--';
    elIv6m.textContent = '--%'; elIv6mSub.textContent = '--';
    elIvCurveType.textContent = '--'; elIvCurveSub.textContent = '--';
    elIvRegimeBadge.textContent = '数据不可用';
    elIvRegimeBadge.className = 'card-badge badge-neutral';
    elIvPercentileLabel.textContent = '数据过期或不可用，无法评估分位';
    elIvGaugeFill.style.width = '0%';
    setTextIfPresent('iv-expected-move', '日 ±--% | 周 ±--%');
    setTextIfPresent('iv-straddle-sub', '--');
    elIvNarrativeText.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    return;
  }

  elIv1m.textContent = data.iv1m ? `${data.iv1m.toFixed(1)}%` : '--%';
  elIv1mSub.textContent = (typeof data.vrp30 === 'number' && typeof data.hv30 === 'number')
    ? `HV30 ${data.hv30.toFixed(1)}% · IV−HV ${fmtSignedNum(data.vrp30)} 点`
    : 'HV30 --';

  elIv3m.textContent = data.iv3m ? `${data.iv3m.toFixed(1)}%` : '--%';
  elIv3mSub.textContent = data.iv1m && data.iv3m ? `1M-3M Spread: ${(data.iv1m - data.iv3m).toFixed(1)}%` : '--';

  elIv6m.textContent = data.iv6m ? `${data.iv6m.toFixed(1)}%` : '--%';
  elIv6mSub.textContent = data.iv3m && data.iv6m ? `3M-6M Spread: ${(data.iv3m - data.iv6m).toFixed(1)}%` : '--';

  elIvCurveType.textContent = data.frontEvent ? `${data.curveType || '--'} · 近端事件` : (data.curveType || '--');
  elIvCurveSub.textContent = data.curveDesc || '--';

  elIvRegimeBadge.textContent = data.regimeTag;
  elIvRegimeBadge.className = data.extremeAlert ? 'card-badge badge-extreme' : 'card-badge badge-normal';

  if (data.percentile !== null && data.percentile !== undefined) {
    const dvolText = typeof data.dvolLatest === 'number' ? `DVOL ${data.dvolLatest.toFixed(1)} ` : '';
    elIvPercentileLabel.textContent = `${dvolText}处于近 2 年 ${data.percentile.toFixed(1)}% 分位`;
    elIvGaugeFill.style.width = `${Math.min(100, Math.max(0, data.percentile))}%`;
  } else {
    elIvPercentileLabel.textContent = '缺少 DVOL 历史，无法评估分位';
    elIvGaugeFill.style.width = '0%';
  }
  const fmtVol = v => (typeof v === 'number' ? `${v.toFixed(1)}%` : '--');
  setTextIfPresent('gauge-min', `Min: ${fmtVol(data.dvolMin)}`);
  setTextIfPresent('gauge-med', `中位数: ${fmtVol(data.dvolMedian)}`);
  setTextIfPresent('gauge-max', `Max: ${fmtVol(data.dvolMax)}`);

  const elIvExpectedMove = document.getElementById('iv-expected-move');
  const elIvStraddleSub = document.getElementById('iv-straddle-sub');
  if (elIvExpectedMove && data.dailyExpectedMovePct) {
    elIvExpectedMove.textContent = `日 ±${data.dailyExpectedMovePct}% | 周 ±${data.weeklyExpectedMovePct}%`;
  }
  if (elIvStraddleSub && data.atmStraddleEstPct) {
    elIvStraddleSub.textContent = `1M 跨式约 ${data.atmStraddleEstPct}% (365 日历日 √T 估值)`;
  }

  elIvNarrativeText.textContent = data.paragraph || '计算完成。';
}

/**
 * Render Module 2: GEX
 */
function renderGex(data) {
  if (!data) return;
  if (data.status === 'data_unavailable') {
    elGexNarrativeText.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    ['gex-total-all', 'gex-total-near', 'gex-total-focused', 'gex-flip'].forEach(id => setTextIfPresent(id, '--'));
    setTextIfPresent('gex-regime-sub', '--');
    setTextIfPresent('gex-flip-sub', '--');
    elGexCardsContainer.innerHTML = '<div class="loading-placeholder">当前 GEX 数据不可用，历史沉淀仍可浏览</div>';
    return;
  }

  elGexRuleText.textContent = data.dynamicRuleDescription || '';
  elGexNarrativeText.textContent = data.paragraph || '';

  const setGexValue = (id, v) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = fmtGexMillions(v);
    el.className = `m-value ${typeof v === 'number' ? (v >= 0 ? 'text-pos' : 'text-neg') : ''}`;
  };
  setGexValue('gex-total-all', data.totalAllGexM);
  setGexValue('gex-total-near', data.totalNearGexM);
  setGexValue('gex-total-focused', data.totalFocusedGexM);
  setTextIfPresent('gex-near-label', `近端 ${data.nearTermDays || 10} 天净 GEX`);
  setTextIfPresent('gex-regime-sub', data.marketMakerRegime ? data.marketMakerRegime.split('(')[0].trim() : '--');
  setTextIfPresent('gex-flip', data.gammaFlip ? `$${Number(data.gammaFlip.strike).toLocaleString()}` : '未变号');
  setTextIfPresent('gex-flip-sub', data.gammaFlip
    ? `局部净 GEX 由${data.gammaFlip.from > 0 ? '正' : '负'}转${data.gammaFlip.to > 0 ? '正' : '负'}${data.gammaFlip.farFromSpot ? ' · 距现货 >20%' : ''}`
    : '局部净 GEX 全区间同号');

  const list = currentGexMode === 'focused' ? data.focusedExpiries : data.allExpiries;
  if (!list || !list.length) {
    elGexCardsContainer.innerHTML = '<div class="loading-placeholder">暂无可展示的交割期数据</div>';
    return;
  }

  let html = '';
  for (const exp of list) {
    const isPos = exp.totalGex >= 0;
    const signStr = isPos ? '+' : '-';
    const gexColor = isPos ? 'text-pos' : 'text-neg';

    html += `
      <div class="gex-card">
        <div class="gex-card-header">
          <span class="gex-expiry">${escapeHtml(exp.expiry)}</span>
          <span class="gex-tag ${exp.isFocused ? 'tag-lead' : ''}">${escapeHtml(exp.categoryTag)}</span>
        </div>
        <div class="gex-details">
          <div class="gex-detail-row">
            <span class="gex-d-label">净 GEX 敞口:</span>
            <span class="gex-d-val ${gexColor}">${signStr}$${Math.abs(Number(exp.totalGexM) || 0).toFixed(2)}M</span>
          </div>
          <div class="gex-detail-row">
            <span class="gex-d-label" title="该到期日净 GEX 最大的行权价。仅在做市商确为正 Gamma 时才有钉盘/阻力含义">Call Wall (最大正 GEX):</span>
            <span class="gex-d-val text-pos">$${exp.callWall ? Number(exp.callWall).toLocaleString() : '--'}</span>
          </div>
          <div class="gex-detail-row">
            <span class="gex-d-label" title="该到期日净 GEX 最负的行权价。按本卡惯例这里是做市商负 Gamma：现货接近时对冲流放大波动，不是支撑">Put Wall (最大负 GEX):</span>
            <span class="gex-d-val text-neg">$${exp.putWall ? Number(exp.putWall).toLocaleString() : '--'}</span>
          </div>
          <div class="gex-detail-row">
            <span class="gex-d-label">覆盖行权价数:</span>
            <span class="gex-d-val">${Number(exp.strikeCount) || 0} 个 Strikes</span>
          </div>
        </div>
      </div>
    `;
  }
  elGexCardsContainer.innerHTML = html;
}

/**
 * Render Module 4: IV Smile (25Δ RR / BF)
 */
function renderIvSmile(data) {
  if (!data || data.status === 'insufficient_data') {
    elSmileNarrativeText.textContent = '暂无行权价 IV 微笑曲线数据。';
    return;
  }
  if (data.status === 'data_unavailable') {
    elSmileShapeBadge.textContent = '数据不可用';
    elSmileAtmIv.textContent = '--%';
    elSmileAtmStrike.textContent = 'ATM: $--';
    elSmilePutWing.textContent = '--'; elSmilePutSub.textContent = '--';
    elSmileCallWing.textContent = '--'; elSmileCallSub.textContent = '--';
    elSmileSmirkDiff.textContent = '--'; elSmileSmirkDesc.textContent = '--';
    setTextIfPresent('smile-kurtosis-curv', '--');
    setTextIfPresent('smile-tail-reach', '--');
    setTextIfPresent('smile-tail-sub', '--');
    elStrikesStripContainer.innerHTML = '<div class="loading-placeholder">实时行权价数据不可用</div>';
    elSmileNarrativeText.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    return;
  }

  elSmileShapeBadge.textContent = data.wingRegime?.label || (data.skewShape ? data.skewShape.split('/')[0].trim() : '标准微笑');
  elSmileAtmIv.textContent = `${Number(data.atmIv || 0).toFixed(1)}%`;
  elSmileAtmStrike.textContent = `ATM: $${data.atmStrike?.toLocaleString()} (F: $${Math.round(Number(data.underlyingPrice) || 0).toLocaleString()})`;

  elSmilePutWing.textContent = fmtSignedNum(data.putWingPremium, 1, '%');
  const lmPut = data.logMoneyness && Number.isFinite(data.logMoneyness.downsideSkew)
    ? ` · 0.75F(${fmtSignedNum(data.logMoneyness.downsideSkew, 1, '点')})`
    : '';
  elSmilePutSub.textContent = data.put25
    ? `$${Number(data.put25.strike).toLocaleString()} (IV ${Number(data.put25.iv).toFixed(1)}%)${lmPut}`
    : '--';

  elSmileCallWing.textContent = fmtSignedNum(data.callWingPremium, 1, '%');
  const lmCall = data.logMoneyness && Number.isFinite(data.logMoneyness.upsideConvexity)
    ? ` · 1.25F(${fmtSignedNum(data.logMoneyness.upsideConvexity, 1, '点')})`
    : '';
  elSmileCallSub.textContent = data.call25
    ? `$${Number(data.call25.strike).toLocaleString()} (IV ${Number(data.call25.iv).toFixed(1)}%)${lmCall}`
    : '--';

  const rr = Number(data.rr25) || 0;
  elSmileSmirkDiff.textContent = fmtSignedNum(rr, 1, '%');
  elSmileSmirkDesc.textContent = rr >= 0 ? '右翼上行凸度占优 (Call 贵于 Put)' : '左翼防崩盘偏度占优 (Put 贵于 Call)';

  setTextIfPresent('smile-kurtosis-curv', fmtSignedNum(data.bf25, 1, '% IV'));
  if (data.tailExtension) {
    const te = data.tailExtension;
    setTextIfPresent('smile-tail-reach', `${te.putMinPct}%F ~ ${te.callMaxPct}%F`);
    const tenNote = Number.isFinite(data.rr10) ? ` · 10Δ RR ${fmtSignedNum(data.rr10, 1)}` : '';
    setTextIfPresent('smile-tail-sub', `Put $${(te.putMinStrike / 1000).toFixed(0)}k (${te.putMinIv.toFixed(0)}%) / Call $${(te.callMaxStrike / 1000).toFixed(0)}k (${te.callMaxIv.toFixed(0)}%)${tenNote}`);
  } else {
    setTextIfPresent('smile-tail-reach', '--');
    setTextIfPresent('smile-tail-sub', '--');
  }
  setTextIfPresent('smile-dist-title', `${data.underlying || '近月'}（剩 ${data.dte ?? '--'} 天）行权价 IV 梯度分布`);

  const strikes = data.strikes || [];
  if (strikes.length) {
    let stripHtml = '';
    for (const s of strikes) {
      const isAtm = s.strike === data.atmStrike;
      const logMTitle = Number.isFinite(s.logM) ? `x=ln(K/F)=${s.logM >= 0 ? '+' : ''}${s.logM} (${s.moneynessPct}%F)` : '';
      stripHtml += `
        <div class="strike-pill ${isAtm ? 'is-atm' : ''}" title="${escapeHtml(logMTitle)}">
          <span class="sp-strike">$${((Number(s.strike) || 0) / 1000).toFixed(0)}k</span>
          <span class="sp-iv ${isAtm ? 'text-accent' : ''}">${(Number(s.iv) || 0).toFixed(1)}%</span>
          <span class="sp-delta">${isAtm ? 'ATM' : (s.delta !== null ? `Δ ${escapeHtml(s.delta)}` : `${escapeHtml(s.moneynessPct)}%F`)}</span>
        </div>
      `;
    }
    elStrikesStripContainer.innerHTML = stripHtml;
  }

  elSmileNarrativeText.textContent = data.paragraph || '';
}

/**
 * Render Module 5: 25Δ Skew 期限结构
 */
function render25DeltaSkew(data) {
  if (!data || data.status === 'insufficient_data') {
    elSkewNarrativeText.textContent = '暂无 25Δ Skew 期限结构数据。';
    return;
  }
  if (data.status === 'data_unavailable') {
    ['skew-1d', 'skew-7d', 'skew-30d', 'skew-60d', 'skew-90d', 'skew-180d', 'skew-365d']
      .forEach(id => setTextIfPresent(id, '--'));
    setTextIfPresent('skew-regime-name', '--');
    setTextIfPresent('skew-regime-sub', '--');
    setTextIfPresent('skew-regime-badge', '数据不可用');
    elSkewNarrativeText.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    return;
  }

  function formatSkewVal(el, val) {
    if (typeof val !== 'number') {
      el.textContent = '--';
      return;
    }
    const sign = val >= 0 ? '+' : '';
    el.textContent = `${sign}${val.toFixed(2)}%`;
    if (val > 0.2) el.className = 'term-val text-pos';
    else if (val < -0.2) el.className = 'term-val text-neg';
    else el.className = 'term-val';
  }

  formatSkewVal(elSkew1d, data.d1);
  formatSkewVal(elSkew7d, data.d7);
  formatSkewVal(elSkew30d, data.d30);
  formatSkewVal(elSkew60d, data.d60);
  formatSkewVal(elSkew90d, data.d90);
  formatSkewVal(elSkew180d, data.d180);
  formatSkewVal(elSkew365d, data.d365);

  const regimeBadge = {
    sticky_delta: '🎯 黏性 Delta',
    sticky_strike: '📌 黏性行权价',
    sticky_local_vol: '⚖️ 局部波动率',
    jumpy: '⚡ 跳跃波动率',
    inverse: '🔄 反向联动',
    insignificant: '… 联动不显著',
    undetermined: '… 待判定'
  };
  setTextIfPresent('skew-regime-name', data.skewRegime ? data.skewRegime.split('(')[0].trim() : '--');
  setTextIfPresent('skew-regime-sub', data.skewRegimeDesc || '--');
  setTextIfPresent('skew-regime-badge', regimeBadge[data.skewRegimeKey] || '25D RR');

  renderBrief(elSkewNarrativeText, data.brief, data.paragraph);
}

/**
 * 三层研判：结论行 (+ 标签) → 至多 3 条要点 → 折叠的"口径 · 推导 · 敏感性"。
 * 服务端没有 brief 时退回整段 paragraph。全部用 textContent 写入，不拼 HTML。
 */
function renderBrief(container, brief, fallbackParagraph) {
  if (!container) return;
  // 定时刷新会重建内容：保留读者已展开的折叠区
  const wasOpen = Boolean(container.querySelector('details.brief-details')?.open);
  container.replaceChildren();
  if (!brief || !brief.headline) {
    container.textContent = fallbackParagraph || '';
    return;
  }
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const head = el('div', 'brief-headline');
  head.append(el('span', 'brief-headline-text', brief.headline));
  if (brief.tag && brief.tag.label) {
    const tag = el('span', `brief-tag brief-tag-${brief.tag.level || 'info'}`, brief.tag.label);
    if (brief.tag.reason) tag.title = brief.tag.reason;
    head.append(tag);
  }
  container.append(head);

  if (Array.isArray(brief.points) && brief.points.length) {
    const ul = el('ul', 'brief-points');
    for (const p of brief.points.slice(0, 3)) ul.append(el('li', null, p));
    container.append(ul);
  }

  const details = (brief.details || []).filter(d => d && d.text);
  if (details.length) {
    const box = el('details', 'brief-details');
    box.open = wasOpen;
    box.append(el('summary', null, `口径 · 推导 · 敏感性（${details.length}）`));
    for (const d of details) {
      const block = el('div', 'brief-detail-block');
      block.append(el('div', 'brief-detail-label', d.label));
      const p = el('p', 'brief-detail-text', d.text);
      if (d.href && /^https:\/\//.test(d.href)) {
        const a = el('a', 'brief-detail-link', '查看报告 ↗');
        a.href = d.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        p.append(' ', a);
      }
      block.append(p);
      box.append(block);
    }
    container.append(box);
  }
}

/**
 * Render Module 2B: 做市商敞口 (Deribit 全链自算，惯例口径)
 */
function renderDealerExposure(data) {
  const narrative = document.getElementById('dealer-narrative-text');
  const badge = document.getElementById('dealer-regime-badge');
  if (!narrative) return;
  if (!data || data.status !== 'ok') {
    narrative.textContent = data?.summaryText || '暂无做市商敞口数据。';
    if (badge) { badge.textContent = '数据不可用'; badge.className = 'card-badge badge-normal'; }
    return;
  }

  const usdM = v => (typeof v === 'number' && Number.isFinite(v) ? `${v >= 0 ? '+' : '-'}$${Math.abs(v / 1e6).toFixed(1)}M` : '--');
  const flowCell = v => `<span class="${v >= 0 ? 'text-pos' : 'text-neg'}">${usdM(v)}</span>`;
  const setSigned = (id, v) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = usdM(v);
    el.className = `m-value ${v >= 0 ? 'text-pos' : 'text-neg'}`;
  };
  const ex = data.exposures || {};

  const basisLabel = data.primaryBasis === 'flow_adjusted' ? '全成交校正' : '惯例口径';
  const primaryGex = data.primaryExposures?.gexUsd ?? ex.gexUsd;
  if (badge) {
    const robustTag = data.primaryRobust === false ? ' · 不稳健' : '';
    badge.textContent = `${primaryGex > 0 ? '正 Gamma' : '负 Gamma'} · ${basisLabel}${robustTag}${data.stale ? ' · 快照过期' : ''}`;
    badge.className = `card-badge ${data.primaryRobust === false || primaryGex <= 0 ? 'badge-extreme' : 'badge-normal'}`;
  }

  // 结构化预警
  const alertBox = document.getElementById('dealer-alert-box');
  const alertList = document.getElementById('dealer-alert-list');
  const alerts = data.alerts || [];
  if (alertBox) alertBox.style.display = alerts.length ? '' : 'none';
  if (alertList) {
    const levelText = { high: '高优先级', medium: '预警', low: '提示' };
    const levelClass = { high: 'text-neg', medium: 'text-neg', low: 'text-accent' };
    alertList.innerHTML = alerts.map(a => `
      <p><strong class="${levelClass[a.level] || ''}">【${escapeHtml(levelText[a.level] || a.level)} · ${escapeHtml(a.title)}】</strong>${escapeHtml(a.detail)}</p>`).join('');
  }

  // 对冲状态、过去 24h 已触发对冲流、对冲流 vs 盘口深度
  setTextIfPresent('dealer-state-label', `对冲状态 · ${basisLabel}`);
  setTextIfPresent('dealer-state', data.state?.label || '--');
  setTextIfPresent('dealer-state-sub', data.state?.desc || '--');
  const rp = data.realized24h?.primary || data.realized24h?.convention;
  if (rp) {
    setSigned('dealer-realized', rp.flowUsd);
    setTextIfPresent('dealer-realized-sub', `现货 ${rp.spotPct >= 0 ? '+' : ''}${rp.spotPct}% · DVOL ${rp.dvolChange >= 0 ? '+' : ''}${rp.dvolChange} 点 · 正为买入`);
  } else {
    setTextIfPresent('dealer-realized', '--');
    setTextIfPresent('dealer-realized-sub', '缺少 24 小时现货/DVOL 数据');
  }
  const depth = data.depth;
  if (depth && !(depth.downsideSellUsd > 0)) {
    setTextIfPresent('dealer-depth', '--');
    setTextIfPresent('dealer-depth-sub', `下行情景做市商为买方，不消耗 ${depth.venue} 买盘`);
  } else if (depth) {
    // 主值给对冲卖出量本身；与盘口的比值分母是单一现货场所的瞬时挂单，波动大，只放副行作量级参考
    setTextIfPresent('dealer-depth', usdM(-depth.downsideSellUsd));
    setTextIfPresent('dealer-depth-sub', `${depth.venue} 现货 ${depth.band} 买盘 ${usdM(depth.bidUsd)}（约 ${Math.round(depth.downsideRatioPct / 100)}× · 单一场所瞬时挂单，做市商多在永续对冲，仅量级参考）`);
  } else {
    setTextIfPresent('dealer-depth', '--');
    setTextIfPresent('dealer-depth-sub', '盘口深度不可用');
  }

  const sens = data.sensitivity;
  const sensBody = document.getElementById('dealer-sensitivity-body');
  if (sensBody && sens) {
    sensBody.innerHTML = (sens.scenarios || []).map(s => `
      <tr>
        <td>${escapeHtml(s.label)}</td>
        <td><span class="${s.gexUsd >= 0 ? 'text-pos' : 'text-neg'}">${usdM(s.gexUsd)}</span></td>
        <td>${s.regime === 'long_gamma' ? '正 Gamma' : '负 Gamma'}</td>
        <td>${s.gammaFlip ? `$${Number(s.gammaFlip.price).toLocaleString()} (${s.gammaFlip.distancePct >= 0 ? '+' : ''}${escapeHtml(s.gammaFlip.distancePct)}%)` : '±20% 内无'}</td>
      </tr>`).join('');
  }
  if (sens) {
    const th = sens.threshold || {};
    const thText = th.sharePct == null
      ? ''
      : `翻号阈值：把 ${th.side === 'call' ? 'Call' : 'Put'} 侧 ${th.sharePct}% 的 Gamma 改划为${th.side === 'call' ? '客户买入' : '客户卖出'}，净 GEX 即归零（净值仅占总 Gamma 的 ${th.netShareOfGrossPct}%）。`;
    const cov = sens.coverage;
    let covText;
    if (cov && cov.source === 'ledger') {
      covText = `全成交校正覆盖 OI ${cov.oiShare}% / Gamma ${cov.gammaShare}%，覆盖部分与惯例一致 ${cov.agreeShare ?? '--'}%（台账截至 ${cov.syncedThrough ? cov.syncedThrough.slice(0, 10) : '--'}${cov.stale ? '，已过期' : ''}）。`;
    } else if (cov) {
      covText = `台账不可用，退回 60 天大宗校正：覆盖 OI ${cov.oiShare}% / Gamma ${cov.gammaShare}%，覆盖部分与惯例一致 ${cov.agreeShare ?? '--'}%。`;
    } else {
      covText = '缺少成交数据，未做订单流校正。';
    }
    let robustText;
    if (sens.robust) {
      // 同号 ≠ 稳健：未覆盖的 OI 三个口径共用惯例符号；净值占比小时置信度低 (服务端 confidence)
      robustText = `${sens.confidence?.key === 'fragile' ? '⚠️' : '✅'} ${sens.confidence?.label || '各口径同号，Gamma 方向一致'}。未被成交净额覆盖的 OI 三个口径共用惯例符号，同号不是独立证据。`;
    } else if (cov?.source === 'ledger' && sens.flowRobust) {
      const convGex = (sens.scenarios || []).find(s => s.key === 'convention')?.gexUsd;
      const flowGex = (sens.scenarios || []).find(s => s.key === 'flow_adjusted')?.gexUsd;
      const sameSign = Math.sign(convGex) === Math.sign(flowGex);
      robustText = sameSign
        ? `⚠️ 惯例与全成交校正同号，只有"虚值 Call 客户买入"假设情景变号${cov.netCallBtc < 0 ? `（订单流显示客户净卖出 Call ${Math.abs(cov.netCallBtc).toFixed(0)} BTC，与该假设相反）` : ''}。`
        : '⚠️ 惯例与全成交校正不同号，以订单流校正为准。';
    } else {
      robustText = '⚠️ 各口径不同号，Gamma 方向结论不稳健。';
    }
    setTextIfPresent('dealer-sensitivity-note', `${robustText}${thText}${covText}`);

    const screenWrap = document.getElementById('dealer-screen-wrap');
    const screenBody = document.getElementById('dealer-screen-body');
    const flowNote = document.getElementById('dealer-flow-note');
    const ws = sens.screenWeights || [];
    if (screenWrap) screenWrap.style.display = ws.length ? '' : 'none';
    if (flowNote) flowNote.style.display = ws.length ? '' : 'none';
    if (screenBody && ws.length) {
      screenBody.innerHTML = ws.map(w => `
        <tr>
          <td>${escapeHtml(w.screenWeight)}</td>
          <td><span class="${w.gexUsd >= 0 ? 'text-pos' : 'text-neg'}">${usdM(w.gexUsd)}</span></td>
          <td>${w.regime === 'long_gamma' ? '正 Gamma' : '负 Gamma'}</td>
          <td>${w.gammaFlip ? `$${Number(w.gammaFlip.price).toLocaleString()} (${w.gammaFlip.distancePct >= 0 ? '+' : ''}${escapeHtml(w.gammaFlip.distancePct)}%)` : '±20% 内无'}</td>
          <td>${escapeHtml(w.coverageGammaShare)}%</td>
        </tr>`).join('');
    }
    if (flowNote && cov && cov.source === 'ledger') {
      const cap = cov.capCheck || {};
      const mix = cov.volumeMix || {};
      flowNote.textContent = `${sens.flowRobust ? '✅ 订单流口径内部同号' : '⚠️ 订单流口径内部随折扣系数变号'}。OI 封顶自检：${cap.flowInstruments} 个有成交的合约中 ${cap.overCapInstruments} 个累计净额超过 OI（占其 Gamma ${cap.overCapGammaShare}%，超出量占净额 ${cap.overshootPct}%）。成交构成：屏幕 ${mix.screen}% / 大宗 ${mix.block}% / 强平 ${mix.liq}%。`;
    }
  }
  // 磁贴、翻转位与压力情景统一用主口径 (台账可用时为全成交校正)，惯例口径只在敏感性表中对照
  const isFlowPrimary = data.primaryBasis === 'flow_adjusted';
  const px = isFlowPrimary && data.primaryExposures ? data.primaryExposures : ex;
  setSigned('dealer-dex', px.dexUsd);
  const syntheticShare = ex.dexBtc ? Math.round(ex.syntheticForwardBtc / Math.abs(ex.dexBtc) * 100) : 0;
  setTextIfPresent('dealer-dex-sub', isFlowPrimary
    ? `${basisLabel} · 惯例口径 ${usdM(ex.dexUsd)}（含 ${syntheticShare}% 合成多头假设）`
    : `含 ${syntheticShare}% 合成多头假设 · 币本位会计 Δ*(Δ−V/F) ${usdM(ex.dexPremAdjUsd)}`);
  setSigned('dealer-gex', px.gexUsd);
  setSigned('dealer-vex', px.vexUsd);
  setSigned('dealer-cex', px.cexUsd);
  ['dealer-gex-sub', 'dealer-vex-sub', 'dealer-cex-sub'].forEach(id => setTextIfPresent(id, `做市商 Delta 变化 · ${basisLabel}`));

  const primaryScenario = (sens?.scenarios || []).find(sc => sc.key === (isFlowPrimary ? 'flow_adjusted' : 'convention'));
  const flip = primaryScenario ? primaryScenario.gammaFlip : data.gammaFlip;
  setTextIfPresent('dealer-flip', flip ? `${Number(flip.price).toLocaleString()}` : '区间内无');
  setTextIfPresent('dealer-flip-sub', flip
    ? `${basisLabel} · 距现货 ${flip.distancePct >= 0 ? '+' : ''}${flip.distancePct}%${flip.from !== undefined ? ` · 下方 ${flip.from > 0 ? '正' : '负'} / 上方 ${flip.to > 0 ? '正' : '负'} Gamma` : ''}`
    : `${basisLabel} · 现货 ±20% 内 GEX 不变号`);

  setTextIfPresent('dealer-assumption-text', isFlowPrimary
    ? `主口径为全成交校正：持仓符号按 Deribit 各合约上市以来的累计主动成交净额推断（主动方视为客户），覆盖 OI ${sens?.coverage?.oiShare ?? '--'}%；未覆盖部分仍按惯例（做市商多 Call、空 Put）。Greeks 按 Black-76 与 Deribit 标记 IV 逐合约计算。`
    : '惯例口径：持仓符号假设做市商多 Call、空 Put，未用成交方向校正；Greeks 按 Black-76 与 Deribit 标记 IV 逐合约计算。');
  setTextIfPresent('dealer-near-label', `近 ${data.nearTermDays || 10} 天到期`);
  setTextIfPresent('dealer-near', `${data.nearTermOiShare}% OI`);
  setTextIfPresent('dealer-near-sub', `净 GEX ${usdM(data.nearTermGexUsd)} / 1%`);
  const major = data.nextMajorExpiry;
  setTextIfPresent('dealer-major', major ? `${major.expiry} · ${major.kind}` : '--');
  setTextIfPresent('dealer-major-sub', major ? `剩 ${major.dte} 天 · OI ${major.oiShare}% · Gamma ${major.gexShare}%` : '--');

  const cm = data.postExpiryCliff?.afterNextMajor;
  if (cm) {
    setSigned('dealer-cliff', cm.residualGexUsd);
    setTextIfPresent('dealer-cliff-sub', `剔除 ${cm.expiry} 后${cm.regimeFlips ? '⚠️ 体制变号' : `缓冲变化 ${cm.bufferDropPct >= 0 ? '-' : '+'}${Math.abs(cm.bufferDropPct)}%`}`);
  } else {
    setTextIfPresent('dealer-cliff', '--');
    setTextIfPresent('dealer-cliff-sub', '--');
  }

  const w = data.walls;
  if (w && (w.callWall || w.putWall)) {
    const cStr = w.callWall ? `C $${(w.callWall.strike / 1000).toFixed(0)}k` : '--';
    const pStr = w.putWall ? `P $${(w.putWall.strike / 1000).toFixed(0)}k` : '--';
    setTextIfPresent('dealer-walls', `${cStr} / ${pStr}`);
    setTextIfPresent('dealer-walls-sub', `Call 墙 ${w.callWall?.oiBtc ?? '--'} BTC · Put 墙 ${w.putWall?.oiBtc ?? '--'} BTC`);
  } else {
    setTextIfPresent('dealer-walls', '--');
    setTextIfPresent('dealer-walls-sub', '--');
  }

  const mat = data.maturity;
  if (mat) {
    setTextIfPresent('dealer-cp-ratio', mat.chainCallPutRatio !== null ? `${mat.chainCallPutRatio} : 1` : '--');
    setTextIfPresent('dealer-cp-sub', `>16周长端占 ${mat.longDatedOiSharePct}% · <2周短端占 ${mat.shortDatedOiSharePct}%`);
    const tw = mat.tailWings || {};
    setTextIfPresent('dealer-tail-oi', `Put ${tw.deepPutSharePct ?? 0}% / Call ${tw.deepCallSharePct ?? 0}%`);
    setTextIfPresent('dealer-tail-sub', `≤0.75F Put ${tw.deepPutOiBtc ?? 0} BTC · ≥1.50F Call ${tw.deepCallOiBtc ?? 0} BTC`);

    const matBody = document.getElementById('dealer-maturity-body');
    if (matBody && Array.isArray(mat.buckets)) {
      matBody.innerHTML = mat.buckets.map(b => `
        <tr>
          <td><strong>${escapeHtml(b.label)}</strong></td>
          <td>${Number(b.callOiBtc || 0).toLocaleString()}</td>
          <td>${Number(b.putOiBtc || 0).toLocaleString()}</td>
          <td>${escapeHtml(b.oiSharePct)}%</td>
          <td><span class="${(b.callPutRatio || 0) >= 2 ? 'text-pos' : 'text-accent'}">${b.callPutRatio !== null ? `${escapeHtml(b.callPutRatio)}:1` : '--'}</span></td>
          <td>${flowCell(b.gexUsd)}</td>
        </tr>`).join('');
    }
    setTextIfPresent('dealer-maturity-note', `【期限与尾部画像】${mat.maturityRegime?.label || '--'}：全链 Call ${mat.chainCallOiBtc.toLocaleString()} BTC vs Put ${mat.chainPutOiBtc.toLocaleString()} BTC（比值 ${mat.chainCallPutRatio ?? '--'}:1，对照 MerQube/Kaiko 报告 IBIT 成熟期均衡值 ~1.8:1）；全链挂牌最低 Put $${(tw.minPutStrike || 0).toLocaleString()}（${tw.minPutMoneynessPct ?? '--'}%F），最高 Call $${(tw.maxCallStrike || 0).toLocaleString()}（${tw.maxCallMoneynessPct ?? '--'}%F）。`);
  }

  const signedNum = (v, unit) => `${v > 0 ? '+' : ''}${v}${unit}`;
  const stressBody = document.getElementById('dealer-stress-body');
  if (stressBody) {
    stressBody.innerHTML = ((data.primaryBasis === 'flow_adjusted' && data.primaryStress) || data.stress || []).map(s => `
      <tr>
        <td>${escapeHtml(s.label)}</td>
        <td>${escapeHtml(signedNum(s.spotPct, '%'))}</td>
        <td>${escapeHtml(signedNum(s.volPts, ' 点'))}</td>
        <td>${s.days ? `${escapeHtml(s.days)} 天` : '--'}</td>
        <td>${flowCell(s.flowUsd)}</td>
        <td>${usdM(s.approx?.gammaUsd)} / ${usdM(s.approx?.vannaUsd)} / ${usdM(s.approx?.charmUsd)}</td>
      </tr>`).join('');
  }

  const expiryBody = document.getElementById('dealer-expiry-body');
  if (expiryBody) {
    expiryBody.innerHTML = (data.expiries || []).map(e => `
      <tr>
        <td>${escapeHtml(e.expiry)}</td>
        <td>${escapeHtml(e.kind)}</td>
        <td>${e.dte < 1 ? `${Math.round(e.dte * 24)} 小时` : `${escapeHtml(e.dte)} 天`}</td>
        <td>${escapeHtml(e.oiShare)}%</td>
        <td>${escapeHtml(e.gexShare)}%</td>
        <td>${flowCell(e.gexUsd)}</td>
        <td>${flowCell(e.rollOffFlowUsd)}</td>
      </tr>`).join('');
  }

  renderBrief(narrative, data.brief, data.paragraph);
  lastDealerExposure = data;
  renderDealerSlideChart();
  renderDealerHistoryChart();
}

let lastDealerExposure = null;
let dealerSlideMode = 'gex';
let dealerSlideChartInstance = null;
let dealerHistoryChartInstance = null;

/** 现货滑动重估曲线：惯例与全成交校正两条，标出现货与翻转位 */
function renderDealerSlideChart() {
  const data = lastDealerExposure;
  const dom = document.getElementById('dealer-slide-chart');
  if (!data || !dom || typeof echarts === 'undefined') return;
  const curves = (data.sensitivity?.scenarios || []).filter(s => Array.isArray(s.curve));
  if (!curves.length) return;
  if (!dealerSlideChartInstance) dealerSlideChartInstance = echarts.init(dom, getEchartsTheme());
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const field = dealerSlideMode === 'dex' ? 'dexUsd' : 'gexUsd';
  const palette = { convention: '#38bdf8', flow_adjusted: '#f59e0b' };
  const series = curves.map(s => ({
    name: s.label,
    type: 'line',
    showSymbol: false,
    data: s.curve.map(p => [p.price, p[field]]),
    lineStyle: { width: 2, color: palette[s.key] || '#a855f7' },
    itemStyle: { color: palette[s.key] || '#a855f7' },
    markLine: s.key === 'convention' ? {
      symbol: 'none',
      label: { color: colors.textSecondary, fontSize: 10 },
      lineStyle: { color: colors.crossColor, type: 'dashed' },
      data: [{ xAxis: Math.round(data.spot), label: { formatter: '现货' } }]
    } : undefined,
    markPoint: s.gammaFlip && field === 'gexUsd' ? {
      symbol: 'circle', symbolSize: 8,
      label: { show: true, position: 'top', color: colors.textSecondary, fontSize: 10, formatter: `翻转 $${Number(s.gammaFlip.price).toLocaleString()}` },
      data: [{ coord: [s.gammaFlip.price, 0] }]
    } : undefined
  }));
  dealerSlideChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 64, right: 16, top: 34, bottom: 28 },
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: { ...elTooltipBase(colors), valueFormatter: v => `${v >= 0 ? '+' : '-'}$${Math.abs(v / 1e6).toFixed(1)}M` },
    xAxis: { type: 'value', scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, formatter: v => `$${(v / 1000).toFixed(0)}k` } },
    yAxis: { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: v => `$${(v / 1e6).toFixed(0)}M` } },
    series
  }, true);
}

/** 日度档案：GEX (惯例 / 全成交校正) 柱，翻转位与现货为右轴折线 */
function renderDealerHistoryChart() {
  const data = lastDealerExposure;
  const dom = document.getElementById('dealer-history-chart');
  const note = document.getElementById('dealer-history-note');
  const rows = data?.history || [];
  if (!dom || typeof echarts === 'undefined') return;
  if (note) {
    // 当日档案会被实时点覆盖，计数时补回
    const archived = rows.filter(r => !r.live).length + rows.filter(r => r.live && r.replacesArchived).length;
    note.textContent = archived
      ? `日度档案 ${archived} 天（每日由 GitHub Actions 写入），最后一点为当前实时值${rows.some(r => r.live && r.replacesArchived) ? '（覆盖当日档案）' : ''}。翻转位为空表示该日现货 ±20% 内无翻转位。`
      : '日度档案尚无记录（每日由 GitHub Actions 写入），当前只显示实时值。';
  }
  if (!rows.length) return;
  if (!dealerHistoryChartInstance) dealerHistoryChartInstance = echarts.init(dom, getEchartsTheme());
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const days = rows.map(r => (r.live ? `${r.day} 实时` : r.day));
  const usdFmt = v => (v === null || v === undefined ? '--' : `${v >= 0 ? '+' : '-'}$${Math.abs(v / 1e6).toFixed(1)}M`);
  // Opens on the last ~4 months once the archive outgrows that; the slider reaches back to the start
  const win = keptZoomWindow(dealerHistoryChartInstance) || recentZoomWindow(rows.length, 120);
  dealerHistoryChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 64, right: 64, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: { ...elTooltipBase(colors) },
    xAxis: { type: 'category', data: days, ...common, splitLine: { show: false } },
    yAxis: [
      { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: v => `$${(v / 1e6).toFixed(0)}M` } },
      { type: 'value', scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, formatter: v => `$${(v / 1000).toFixed(0)}k` } }
    ],
    series: [
      { name: '净 GEX · 惯例', type: 'bar', data: rows.map(r => r.conv?.gexUsd ?? null), itemStyle: { color: '#38bdf8' }, tooltip: { valueFormatter: usdFmt } },
      { name: '净 GEX · 全成交校正', type: 'bar', data: rows.map(r => r.flow?.gexUsd ?? null), itemStyle: { color: '#f59e0b' }, tooltip: { valueFormatter: usdFmt } },
      { name: '现货', type: 'line', yAxisIndex: 1, showSymbol: rows.length < 3, data: rows.map(r => r.spot), lineStyle: { width: 1.6, color: colors.textSecondary }, itemStyle: { color: colors.textSecondary } },
      { name: '翻转位 · 主口径', type: 'line', yAxisIndex: 1, showSymbol: true, connectNulls: false, data: rows.map(r => (r.flow ? r.flow.flip : r.conv?.flip) ?? null), lineStyle: { width: 1.6, type: 'dashed', color: '#a855f7' }, itemStyle: { color: '#a855f7' } }
    ]
  }, true);
}

document.getElementById('btn-dealer-slide-gex')?.addEventListener('click', () => {
  dealerSlideMode = 'gex';
  document.getElementById('btn-dealer-slide-gex')?.classList.add('active');
  document.getElementById('btn-dealer-slide-dex')?.classList.remove('active');
  renderDealerSlideChart();
});
document.getElementById('btn-dealer-slide-dex')?.addEventListener('click', () => {
  dealerSlideMode = 'dex';
  document.getElementById('btn-dealer-slide-dex')?.classList.add('active');
  document.getElementById('btn-dealer-slide-gex')?.classList.remove('active');
  renderDealerSlideChart();
});
window.addEventListener('resize', () => {
  dealerSlideChartInstance?.resize();
  dealerHistoryChartInstance?.resize();
});

/**
 * Render Module 3: Block Trades & Icebergs
 */
function renderBlockTrades(data) {
  if (!data) return;
  if (data.status === 'data_unavailable') {
    // Pause current conclusions only — the 60-day persistent store and the
    // last-rendered trade tables stay browsable (do NOT wipe them).
    elBlockNarrativeText.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    elWhaleTotalVol.textContent = '--';
    setTextIfPresent('whale-total-sub', '--');
    elWhaleSingleCount.textContent = '--';
    elIcebergClusterCount.textContent = '--';
    elFlowBiasLabel.textContent = '--';
    setTextIfPresent('session-split-val', '--');
    setTextIfPresent('session-split-sub', '--');
    return;
  }

  elBlockNarrativeText.textContent = data.paragraph || '';
  const dedupedM = Number(data.dedupedTotalM ?? data.totalWhaleVolumeM) || 0;
  elWhaleTotalVol.textContent = `$${dedupedM.toFixed(1)}M`;
  const elWhaleTotalSub = document.getElementById('whale-total-sub');
  if (elWhaleTotalSub) {
    const overlap = Number(data.whaleInClusterCount) || 0;
    elWhaleTotalSub.textContent = `巨鲸 $${(Number(data.totalWhaleVolumeM) || 0).toFixed(1)}M`
      + (overlap ? `（${overlap} 笔/$${(Number(data.whaleInClusterM) || 0).toFixed(1)}M 同属冰山组）` : '')
      + ` + 冰山另计 $${(Number(data.icebergOnlyM) || 0).toFixed(1)}M`;
  }
  elWhaleSingleCount.textContent = `${data.whaleBlocks?.length || 0} 笔`;
  elIcebergClusterCount.textContent = `${data.icebergClusters?.length || 0} 组`;
  elFlowBiasLabel.textContent = `${data.flowBias || '--'} (${data.bullRatio || 50}% 多)`;

  if (data.sessionSplit) {
    const sp = data.sessionSplit;
    setTextIfPresent('session-split-val', `美股 ${sp.usHoursPct}% / 离岸 ${sp.offHoursPct}%`);
    setTextIfPresent('session-split-sub', `周末窗口 ${sp.weekendPct}% ($${((Number(sp.weekendUSD) || 0) / 1e6).toFixed(1)}M)`);
  } else {
    setTextIfPresent('session-split-val', '--');
    setTextIfPresent('session-split-sub', '--');
  }

  badgeIcebergs.textContent = data.icebergClusters?.length || 0;
  badgeSingles.textContent = data.whaleBlocks?.length || 0;

  // Render 30-Day Persistent Store Stats
  if (data.tradeStoreStats) {
    const s = data.tradeStoreStats;
    if (elStoreText) {
      const arc = s.archive && s.archive.totalTrades ? s.archive : null;
      const arcText = arc
        ? `；永久归档 <strong>${Number(arc.totalTrades).toLocaleString()}</strong> 笔（自 <strong>${escapeHtml(formatUTC8(arc.earliestTs).slice(0, 10))}</strong> 起，按月存档，不受 ${Number(s.retentionDays || 60)} 天限制）`
        : '';
      elStoreText.innerHTML = `本地历史沉淀数据库：已累计安全归档 <strong>${Number(s.totalStored || 0).toLocaleString()}</strong> 笔大宗成交流水（沉淀区间: <strong>${escapeHtml(s.earliestTimeUTC8)}</strong> ~ <strong>${escapeHtml(s.latestTimeUTC8)}</strong> UTC+8，页面滚动展示 <strong>${Number(s.retentionDays || 60)} 天</strong>，已突破官方 72h 上限）${arcText}`;
    }
    if (elStoreSpanBadge) {
      elStoreSpanBadge.textContent = `已沉淀: ${s.historySpanDays} 天 / ${Number(s.retentionDays || 60)}天`;
    }
  }

  // 1. Render Iceberg Clusters with pagination (20 per page)
  renderIcebergsList(sortIcebergClusters(data.icebergClusters || []));

  // 2. Render Single Whale Blocks with pagination (20 per page)
  renderWhaleSinglesList(data.whaleBlocks || []);
}

function formatSignedUsdM(v) {
  const abs = Math.abs(v) / 1e6;
  return `${v >= 0 ? '+' : '−'}$${abs.toFixed(abs >= 100 ? 0 : 1)}M`;
}

function setTextIfPresent(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/**
 * Module 4 卡片配色：一种颜色只表达一个维度。
 *  方向 (Delta) 绿 / 红 · 波动率 (Vega) 紫 = 买波 / 蓝 = 卖波 · 0DTE 橙 · 聪明钱 金 · 规则与 OI 矛盾 品红；
 *  开平仓不用色相，用符号 (＋ − ⟳ ⇄ ±) + 填充表示可信度：实底 = OI 确证，细框 = OI 倾向，虚框 = 规则推断。
 *  卡片左侧色条 = 主信号 (矛盾优先，其次方向 / 波动率)，OI 确证为实线、否则虚线。
 */
const SIGNAL_OF_INTENT = {
  'badge-bull': 'bull',
  'badge-bear': 'bear',
  'badge-vol-buy': 'volbuy',
  'badge-vol-sell': 'volsell'
};
/**
 * 卡片方向徽章表达「敞口」而非「下单方向」：买入 Put 是看空，卖出 Put 是看多。
 * 不用 LONG / SHORT 表达 Delta —— 期权语境里 short put 指卖出 Put，会与买入 Put 混淆；LONG / SHORT 只用于波动率。
 * 与意图徽章同一口径；意图中性 (日历、鹰式等) 时按主轴 (Delta / Vega) 的净敞口符号判断。
 */
const EXPOSURE_BADGE = {
  bull: ['dir-buy', 'BULL 看多'],
  bear: ['dir-sell', 'BEAR 看空'],
  volbuy: ['dir-volbuy', 'LONG VOL 买波动率'],
  volsell: ['dir-volsell', 'SHORT VOL 卖波动率']
};
function exposureSignalOf(item) {
  const sig = SIGNAL_OF_INTENT[item.intentBadgeClass];
  if (sig) return sig;
  if (item.primaryAxis === 'vega') return (Number(item.netVegaUSD) || 0) >= 0 ? 'volbuy' : 'volsell';
  return (Number(item.netDeltaBTC) || 0) >= 0 ? 'bull' : 'bear';
}
/** 分腿的买 / 卖是下单方向，不是多空：用中性样式，避免「买入 Put」显示成绿色 */
function legSideHtml(direction) {
  const buy = String(direction).toLowerCase() === 'buy';
  return `<span class="pnl-dir-badge ${buy ? 'leg-buy' : 'leg-sell'}">${buy ? 'BUY' : 'SELL'}</span>`;
}

const LIFECYCLE_TIER = { 'oi-confirmed': 'lc-confirmed', 'oi-leaning': 'lc-leaning', 'oi-weak': 'lc-rule', rule: 'lc-rule', none: 'lc-none' };

function cardSignalClass(item) {
  const lc = item.lifecycle;
  const sig = lc?.conflict ? 'conflict' : (SIGNAL_OF_INTENT[item.intentBadgeClass] || 'neutral');
  return `sig-${sig} ${lc?.basis === 'oi-confirmed' ? 'sig-solid' : 'sig-dashed'}`;
}

function lifecycleChipHtml(item) {
  const lc = item.lifecycle;
  if (!lc) {
    // 旧版接口 (无 lifecycle 字段) 仍按规则标签显示
    return item.actionTag ? `<span class="intent-badge-pill lc-chip lc-rule">${escapeHtml(item.actionTag)}</span>` : '';
  }
  let html = `<span class="intent-badge-pill lc-chip ${LIFECYCLE_TIER[lc.basis] || 'lc-none'}" title="${escapeHtml(lc.title || '')}">${escapeHtml(lc.label)}</span>`;
  if (lc.conflict && lc.conflictText) {
    html += `<span class="intent-badge-pill badge-conflict" title="${escapeHtml(lc.title || '')}">${escapeHtml(lc.conflictText)}</span>`;
  }
  return html;
}

/** 同一笔 block 里的期货 / 永续对冲腿：结构信息，用中性样式；方向已按含对冲的净 Delta 判定 */
function hedgeChipHtml(item) {
  const h = item.hedge;
  if (!h) return '';
  const fmt = v => `${v >= 0 ? '+' : ''}${(Number(v) || 0).toFixed(1)}`;
  const legs = (h.legs || []).map(l => `${l.direction === 'buy' ? '买' : '卖'} ${escapeHtml(l.instrument)} ${Number(l.amount).toLocaleString()} @ ${Number(l.price).toLocaleString()}（Δ ${fmt(l.deltaBTC)} BTC）`).join('；');
  const title = `同一笔 block 含期货 / 永续腿：${legs}。期权 Delta ${fmt(h.optionDeltaBTC)} BTC，对冲 ${fmt(h.deltaBTC)} BTC，抵消 ${Math.round(Math.max(0, h.offset) * 100)}%${h.complete === false ? '（部分腿未找到）' : ''}`;
  const label = h.deltaHedged ? `Δ 对冲 ${fmt(h.deltaBTC)} BTC` : `Δ 期货腿 ${fmt(h.deltaBTC)} BTC`;
  return `<span class="intent-badge-pill lc-chip lc-leaning" title="${escapeHtml(title)}">${label}</span>`;
}

function smartStarHtml(item) {
  const sm = item.smart;
  if (!sm || !sm.star) return '';
  const p = sm.markout7d || {};
  const unit = sm.primaryMetric === 'totalBps' ? 'bp' : 'vp';
  const mean = p.mean == null ? '--' : `${p.mean > 0 ? '+' : ''}${p.mean.toFixed(unit === 'bp' ? 0 : 2)} ${unit}`;
  return `<span class="intent-badge-pill badge-smart" title="4B 聪明钱：「${escapeHtml(sm.label)}」家族成交后 7 天的 markout 按日聚类显著为正（均值 ${mean}，t=${p.t ?? '--'}，${p.days ?? 0} 个成交日），且本单经 OI 确证为新开仓">★ 聪明钱 · ${escapeHtml(sm.label)} ${mean}</span>`;
}

function zeroDteChipHtml(item, withTag = true) {
  if (!item.is0DTE) return '';
  return `<span class="intent-badge-pill ${escapeHtml(item.timingBadgeClass || 'badge-0dte-generic')}">⚡ 0DTE${withTag && item.timingTag ? ` ${escapeHtml(item.timingTag)}` : ''}</span>`;
}

/** 时段、微笑这类背景信息降级为一行灰色小字，不再占用彩色标签 */
const META_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}]️?\s*/gu;

function cardMetaHtml(item) {
  // 灰字行去掉 emoji：⭐ 之类会和金色 ★ 聪明钱标记混淆
  const plain = t => String(t || '').replace(META_EMOJI_RE, '').trim();
  const parts = [];
  if (item.sessionProfile?.tag) parts.push(`<span title="${escapeHtml(item.sessionProfile.desc || '')}">${escapeHtml(plain(item.sessionProfile.tag))}</span>`);
  const smile = item.smileAlphaRating?.rating || (typeof item.smileAlphaRating === 'string' ? item.smileAlphaRating : '');
  if (smile) parts.push(`<span title="${escapeHtml(item.smileAlphaRating?.comment || '')}">${escapeHtml(plain(smile))}</span>`);
  return parts.length ? `<div class="card-meta-line">${parts.join('<span class="card-meta-sep">·</span>')}</div>` : '';
}

/** 多腿结构的逐腿 OI 判读 (详情抽屉) */
function oiLegsHtml(p) {
  if (!p || !Array.isArray(p.legs) || p.legs.length < 2) return '';
  const pct = v => `${Math.round(v * 100)}%`;
  const word = { opening: '开仓', closing: '平仓', mixed: '换手 / 相抵' };
  const rows = p.legs.map(l => {
    const range = l.openLo != null ? `区间 ${pct(l.openLo)}–${pct(l.openHi)}，本单占 ${pct(l.dominance)}` : '仅点估计';
    return `<li><span class="mono">${escapeHtml(l.instrument)}</span>：${word[l.status] || escapeHtml(l.status)}（当日开仓占比 ${pct(l.openShare)}，${range}）${l.confidence === 'confirmed' ? ' ✓' : ''}</li>`;
  }).join('');
  return `<ul class="oi-legs-list">${rows}</ul>`;
}

/**
 * Paginated Render for Iceberg Clusters (20 items / page)
 */
function renderIcebergsList(clusters) {
  if (!elClusterCardsContainer) return;
  const totalCount = clusters.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / BLOCK_PAGE_SIZE));
  if (icebergCurrentPage > totalPages) icebergCurrentPage = totalPages;
  if (icebergCurrentPage < 1) icebergCurrentPage = 1;

  if (!totalCount) {
    elClusterCardsContainer.innerHTML = '<div class="loading-placeholder">在当前门槛下未发现明显拆单聚合模式</div>';
    if (elIcebergsPageIndicator) {
      elIcebergsPageIndicator.innerHTML = '第 <span class="page-num-highlight">1</span> / 1 页 <span class="page-total-badge">共 0 组拆单</span>';
    }
    if (btnIcebergsPrev) btnIcebergsPrev.disabled = true;
    if (btnIcebergsNext) btnIcebergsNext.disabled = true;
    return;
  }

  const startIdx = (icebergCurrentPage - 1) * BLOCK_PAGE_SIZE;
  const endIdx = Math.min(startIdx + BLOCK_PAGE_SIZE, totalCount);
  const pageClusters = clusters.slice(startIdx, endIdx);

  let clusterHtml = '';
  pageClusters.forEach((c, idx) => {
    const globalIdx = startIdx + idx;
    const [dirClass, dirLabel] = EXPOSURE_BADGE[exposureSignalOf(c)];
    const dirText = `${dirLabel}${c.isMultiLeg ? '策略' : ''}拆单`;

    clusterHtml += `
      <div class="cluster-card ${cardSignalClass(c)}" onclick="openIcebergDetail(${Number(globalIdx)})">
        <div class="cluster-info">
          <span class="cluster-dir-badge ${dirClass}">${dirText}</span>
          <div>
            <div class="cluster-inst">${escapeHtml(c.instrument)}</div>
            <div class="cluster-meta">时间窗: ${escapeHtml(formatTimeWindowUTC8(c.startTimeUTC8 || c.startTime, c.endTimeUTC8 || c.endTime, c.durationMin))}</div>
          </div>
        </div>
        <div>
          <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
            <div style="display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end;">
              ${smartStarHtml(c)}
              <span class="intent-badge-pill ${escapeHtml(c.intentBadgeClass || 'badge-neutral')}">${escapeHtml(c.intentBadge || '意图解析')}</span>
              ${lifecycleChipHtml(c)}
              ${hedgeChipHtml(c)}
              ${zeroDteChipHtml(c)}
            </div>
            ${c.strategyNameZh ? `<div style="font-size:0.7rem;color:var(--text-muted);text-align:right;">${escapeHtml(c.strategyNameZh)}</div>` : ''}
            ${cardMetaHtml(c)}
          </div>
        </div>
        <div class="cluster-stats">
          <div class="cluster-stat-item">
            <span class="stat-label">拆单笔数 / 块数</span>
            <span class="c-val">${Number(c.splitCount) || 0} 笔 (${Number(c.blockCount) || 0} 个 Block)</span>
          </div>
          <div class="cluster-stat-item">
            <span class="stat-label">累计张数</span>
            <span class="c-val text-accent">${Number(c.totalContracts || 0).toLocaleString()} BTC</span>
          </div>
          <div class="cluster-stat-item">
            <span class="stat-label">累计名义价值</span>
            <span class="c-val text-highlight">$${(Number(c.clusterNotionalM) || 0).toFixed(2)}M</span>
          </div>
        </div>
        <div class="cluster-card-actions">
          <span class="cluster-tap-hint">点击卡片穿透分腿明细 →</span>
          <button class="btn-pv-action-pill" onclick="event.stopPropagation(); openPnLViewModal('iceberg', ${Number(globalIdx)})" title="模拟该组拆单合成头寸在到期日的 BTC 币本位盈亏曲线 (PnL View)">
            📊 PV 收益曲线
          </button>
        </div>
      </div>
    `;
  });
  elClusterCardsContainer.innerHTML = clusterHtml;

  if (elIcebergsPageIndicator) {
    elIcebergsPageIndicator.innerHTML = `第 <span class="page-num-highlight">${icebergCurrentPage}</span> / ${totalPages} 页 <span class="page-total-badge">共 ${totalCount} 组拆单</span>`;
  }
  if (btnIcebergsPrev) btnIcebergsPrev.disabled = icebergCurrentPage <= 1;
  if (btnIcebergsNext) btnIcebergsNext.disabled = icebergCurrentPage >= totalPages;
}

/**
 * Paginated Render for Single Whale Blocks (20 items / page)
 */
function renderWhaleSinglesList(blocks) {
  if (!elWhaleTableBody) return;
  const elWhaleMobileCards = document.getElementById('whale-mobile-cards');
  const totalCount = blocks.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / BLOCK_PAGE_SIZE));
  if (whaleCurrentPage > totalPages) whaleCurrentPage = totalPages;
  if (whaleCurrentPage < 1) whaleCurrentPage = 1;

  if (!totalCount) {
    elWhaleTableBody.innerHTML = '<tr><td colspan="8" class="text-center">在当前门槛下未检测到单笔巨鲸大单</td></tr>';
    if (elWhaleMobileCards) {
      elWhaleMobileCards.innerHTML = '<div style="text-align:center;padding:24px;color:#71717a;font-size:0.75rem;">在当前门槛下未检测到单笔巨鲸大单</div>';
    }
    if (elSinglesPageIndicator) {
      elSinglesPageIndicator.innerHTML = '第 <span class="page-num-highlight">1</span> / 1 页 <span class="page-total-badge">共 0 笔大单</span>';
    }
    if (btnSinglesPrev) btnSinglesPrev.disabled = true;
    if (btnSinglesNext) btnSinglesNext.disabled = true;
    return;
  }

  const startIdx = (whaleCurrentPage - 1) * BLOCK_PAGE_SIZE;
  const endIdx = Math.min(startIdx + BLOCK_PAGE_SIZE, totalCount);
  const pageBlocks = blocks.slice(startIdx, endIdx);

  let tableHtml = '';
  let cardsHtml = '';
  pageBlocks.forEach((b, idx) => {
    const globalIdx = startIdx + idx;
    tableHtml += `
      <tr class="${cardSignalClass(b)}" onclick="openWhaleDetail(${Number(globalIdx)})">
        <td>${escapeHtml(b.dateTimeUTC8 || b.dateTime || formatUTC8(b.timestamp))}</td>
        <td><span class="text-accent">${escapeHtml(b.blockId)}</span></td>
        <td>
          <div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:4px;">
            ${smartStarHtml(b)}
            <span class="intent-badge-pill ${escapeHtml(b.intentBadgeClass || 'badge-neutral')}">${escapeHtml(b.intentBadge || '--')}</span>
            ${lifecycleChipHtml(b)}
            ${hedgeChipHtml(b)}
            ${zeroDteChipHtml(b)}
          </div>
          ${b.strategyNameZh ? `<div style="font-size:0.68rem;color:var(--text-muted);margin-top:3px;">${escapeHtml(b.strategyNameZh)}</div>` : ''}
          ${cardMetaHtml(b)}
        </td>
        <td><strong>$${(Number(b.notionalUSDM) || 0).toFixed(2)}M</strong></td>
        <td>${(Number(b.netDeltaBTC) || 0) >= 0 ? '+' : ''}${(Number(b.netDeltaBTC) || 0).toFixed(1)} BTC</td>
        <td>${(Number(b.netVegaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(b.netVegaUSD) || 0).toLocaleString()}</td>
        <td>${Number(b.legCount) || 0} 腿</td>
        <td>
          <button class="btn-pv-action" onclick="event.stopPropagation(); openPnLViewModal('whale', ${Number(globalIdx)})" title="模拟该大单在到期日的 BTC 币本位盈亏曲线 (PnL View)">
            📊 PV 曲线
          </button>
        </td>
      </tr>
    `;

    cardsHtml += `
      <div class="whale-mobile-card ${cardSignalClass(b)}" onclick="openWhaleDetail(${Number(globalIdx)})">
        <div class="wmc-header">
          <div class="wmc-id-group">
            <span class="wmc-id">${escapeHtml(b.blockId)}</span>
            <span class="wmc-time">${escapeHtml((b.dateTimeUTC8 || b.dateTime || '').slice(5, 16))}</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:4px; justify-content:flex-end;">
            ${smartStarHtml(b)}
            <span class="intent-badge-pill ${escapeHtml(b.intentBadgeClass || 'badge-neutral')}">${escapeHtml(b.intentBadge || '--')}</span>
            ${lifecycleChipHtml(b)}
            ${hedgeChipHtml(b)}
            ${zeroDteChipHtml(b, false)}
          </div>
        </div>
        <div class="wmc-strategy">${escapeHtml(b.strategyNameZh || '机构定制结构')}</div>
        <div class="wmc-grid">
          <div class="wmc-stat">
            <span class="wmc-lbl">名义价值</span>
            <span class="wmc-val text-highlight">$${(Number(b.notionalUSDM) || 0).toFixed(1)}M</span>
          </div>
          <div class="wmc-stat">
            <span class="wmc-lbl">最大理论盈利</span>
            <span class="wmc-val text-accent">${escapeHtml(b.riskProfile?.maxProfit || '--')}</span>
          </div>
          <div class="wmc-stat">
            <span class="wmc-lbl">净 Delta</span>
            <span class="wmc-val">${(Number(b.netDeltaBTC) || 0) >= 0 ? '+' : ''}${(Number(b.netDeltaBTC) || 0).toFixed(1)} BTC</span>
          </div>
          <div class="wmc-stat">
            <span class="wmc-lbl">结构腿数</span>
            <span class="wmc-val">${Number(b.legCount) || 0} 腿</span>
          </div>
        </div>
        <div class="wmc-footer">
          <span class="wmc-tap-hint">点击穿透意图 →</span>
          <button class="btn-pv-action-pill" onclick="event.stopPropagation(); openPnLViewModal('whale', ${Number(globalIdx)})" title="模拟到期 BTC 盈亏曲线">
            📊 PV 曲线
          </button>
        </div>
      </div>
    `;
  });
  elWhaleTableBody.innerHTML = tableHtml;
  if (elWhaleMobileCards) {
    elWhaleMobileCards.innerHTML = cardsHtml;
  }

  if (elSinglesPageIndicator) {
    elSinglesPageIndicator.innerHTML = `第 <span class="page-num-highlight">${whaleCurrentPage}</span> / ${totalPages} 页 <span class="page-total-badge">共 ${totalCount} 笔大单</span>`;
  }
  if (btnSinglesPrev) btnSinglesPrev.disabled = whaleCurrentPage <= 1;
  if (btnSinglesNext) btnSinglesNext.disabled = whaleCurrentPage >= totalPages;
}

/**
 * Helper to populate Action Intent and 0DTE Behavior Profiling in Modal Drawer
 */
function populateActionTimingDrawer(item) {
  const elActionBadge = document.getElementById('m-action-badge');
  const elTimingBadge = document.getElementById('m-timing-badge');
  const elActionName = document.getElementById('m-action-name');
  const elActionRationale = document.getElementById('m-action-rationale');
  const elTimingName = document.getElementById('m-timing-name');
  const elTimingRationale = document.getElementById('m-timing-rationale');

  const action = item.actionProfile || {};
  const timing = item.timingProfile || {};
  const elSmileAlphaBadge = document.getElementById('m-smile-alpha-badge');
  const elSessionBadge = document.getElementById('m-session-badge');
  if (elSmileAlphaBadge) {
    const ratingText = item.smileAlphaRating?.rating || (typeof item.smileAlphaRating === 'string' ? item.smileAlphaRating : '');
    if (ratingText) {
      elSmileAlphaBadge.textContent = ratingText;
      elSmileAlphaBadge.title = item.smileAlphaRating?.comment || '';
      elSmileAlphaBadge.style.display = '';
    } else {
      elSmileAlphaBadge.style.display = 'none';
    }
  }
  if (elSessionBadge) {
    if (item.sessionProfile?.tag) {
      elSessionBadge.textContent = item.sessionProfile.tag;
      elSessionBadge.title = item.sessionProfile.desc || '';
      elSessionBadge.className = `intent-badge-pill ${item.sessionProfile.badgeClass || 'badge-neutral'}`;
      elSessionBadge.style.display = '';
    } else {
      elSessionBadge.style.display = 'none';
    }
  }

  const lc = item.lifecycle;
  if (elActionBadge) {
    if (lc) {
      elActionBadge.textContent = lc.label;
      elActionBadge.className = `intent-badge-pill lc-chip ${LIFECYCLE_TIER[lc.basis] || 'lc-none'}`;
    } else {
      elActionBadge.textContent = action.tag || item.actionTag || '常规撮合';
      elActionBadge.className = `intent-badge-pill ${action.badgeClass || item.actionBadgeClass || 'badge-neutral'}`;
    }
  }
  if (elTimingBadge) {
    const is0D = timing.is0DTE ?? item.is0DTE;
    elTimingBadge.textContent = is0D ? `⚡ 0DTE: ${timing.tag || item.timingTag || '末日期权'}` : (timing.tag || item.timingTag || '常规期权');
    elTimingBadge.className = `intent-badge-pill ${timing.badgeClass || item.timingBadgeClass || 'badge-timing-normal'}`;
  }
  if (elActionName) {
    elActionName.textContent = lc
      ? `${lc.label}${lc.conflict ? `　${lc.conflictText}` : ''}`
      : (action.tag ? `${action.tag} [置信度: ${action.confidence || 'MEDIUM'}]` : (item.actionTag || '常规撮合 (需OI确认)'));
  }
  if (elActionRationale) {
    const ruleText = `规则推断：${action.tag || item.actionTag || '常规撮合'} [置信度 ${action.confidence || 'MEDIUM'}] —— ${action.rationale || '成交价贴近理论公允价值，无极端微观定价偏离。'}`;
    elActionRationale.innerHTML = lc
      ? `${escapeHtml(lc.oiText || '')}<br>${escapeHtml(ruleText)}${oiLegsHtml(item.oiProfile)}`
      : escapeHtml(ruleText);
  }
  if (elTimingName) {
    const is0D = timing.is0DTE ?? item.is0DTE;
    const hours = timing.hoursToExpiry ?? item.hoursToExpiry ?? '--';
    const dteTitle = is0D ? `【⚡ 0DTE 末日期权】(距交割剩 ${hours}h)` : `【常规远期期权】(距交割剩 ${hours}h)`;
    elTimingName.textContent = `${dteTitle} · ${timing.tag || item.timingTag || '标准交割'}`;
  }
  if (elTimingRationale) {
    elTimingRationale.textContent = timing.rationale || '属于标准期权流动性配置。';
  }
}

/**
 * Modal Drawer Functions
 */
window.openWhaleDetail = function(idx) {
  const blocks = currentMarketData?.blockTrades?.whaleBlocks || [];
  const b = blocks[idx];
  if (!b) return;

  mBlockType.textContent = 'SINGLE WHALE BLOCK';
  mBlockTitle.textContent = `${b.blockId} 希腊字母与战略意图穿透`;
  if (mBlockTime) {
    mBlockTime.textContent = `成交时间: ${b.dateTimeUTC8 || b.dateTime || formatUTC8(b.timestamp)} (UTC+8) • 名义价值: $${b.notionalUSDM.toFixed(2)}M`;
  }

  mIntentBadge.textContent = b.intentBadge || '交易意图';
  mIntentBadge.className = `intent-badge-large ${b.intentBadgeClass || ''}`;
  mIntentNarrative.textContent = b.intentNarrative || '交易意图解析生成中...';

  populateActionTimingDrawer(b);

  if (mStrategyName) {
    mStrategyName.textContent = b.strategyNameZh || '机构定制结构';
  }
  if (mMaxProfit) mMaxProfit.textContent = b.riskProfile?.maxProfit || '--';
  if (mMaxLoss) mMaxLoss.textContent = b.riskProfile?.maxLoss || '--';
  if (mBreakEven) mBreakEven.textContent = b.riskProfile?.breakEven || '--';
  if (mInverseCurvature) mInverseCurvature.textContent = b.riskProfile?.inverseCurvature || '以结算币种波动率曲面损益模型计量';
  if (mInverseBadge) {
    const invText = b.riskProfile?.inverseCurvature || '以结算币种波动率曲面损益模型计量';
    mInverseBadge.title = `⚡ Deribit 币本位结算特性:\n${invText}`;
  }

  if (mPointersList) {
    const pointers = b.theoreticalPointers || [];
    if (pointers.length) {
      mPointersList.innerHTML = pointers.map(p => `<li>${escapeHtml(p)}</li>`).join('');
    } else {
      mPointersList.innerHTML = '<li>暂无研判要点</li>';
    }
  }

  const deltaSign = b.netDeltaBTC >= 0 ? '+' : '';
  mNetDelta.textContent = `${deltaSign}${b.netDeltaBTC.toFixed(1)} BTC`;
  mNetDeltaUSD.textContent = `${b.netDeltaUSD >= 0 ? '+' : '-'}$${Math.abs(b.netDeltaUSDM).toFixed(2)}M`;

  mNetGamma.textContent = `${b.netGamma.toFixed(4)}`;

  const vegaSign = b.netVegaUSD >= 0 ? '+' : '';
  mNetVega.textContent = `${vegaSign}$${Math.round(b.netVegaUSD).toLocaleString()}`;
  mNetVega.className = b.netVegaUSD >= 0 ? 'gkpi-val text-pos' : 'gkpi-val text-neg';

  const thetaSign = b.netThetaUSD >= 0 ? '+' : '';
  mNetTheta.textContent = `${thetaSign}$${Math.round(b.netThetaUSD).toLocaleString()}/d`;
  mNetTheta.className = b.netThetaUSD >= 0 ? 'gkpi-val text-pos' : 'gkpi-val text-neg';

  let legsHtml = '';
  for (const leg of b.legs) {
    legsHtml += `
      <tr>
        <td>${legSideHtml(leg.direction)}</td>
        <td><strong>${escapeHtml(leg.instrument)}</strong></td>
        <td>${Number(leg.amount) || 0} BTC</td>
        <td>${escapeHtml(leg.price)}</td>
        <td>${leg.iv ? (Number(leg.iv) || 0).toFixed(1) + '%' : '--'}</td>
        <td>${(Number(leg.delta) || 0) >= 0 ? '+' : ''}${(Number(leg.delta) || 0).toFixed(2)}</td>
        <td>${(Number(leg.vegaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(leg.vegaUSD) || 0).toLocaleString()}</td>
        <td>${(Number(leg.thetaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(leg.thetaUSD) || 0).toLocaleString()}</td>
        <td>$${(Number(leg.notionalM) || 0).toFixed(2)}M</td>
      </tr>
    `;
  }
  mLegsBody.innerHTML = legsHtml;

  tradeModalBackdrop.classList.add('open');
};

window.openIcebergDetail = function(idx) {
  const clusters = currentMarketData?.blockTrades?.icebergClusters || [];
  const c = clusters[idx];
  if (!c) return;

  mBlockType.textContent = 'ICEBERG SPLIT CLUSTER';
  mBlockTitle.textContent = `${c.instrument} 机构拆单组合穿透`;
  if (mBlockTime) {
    mBlockTime.textContent = `时间窗: ${formatTimeWindowUTC8(c.startTimeUTC8 || c.startTime, c.endTimeUTC8 || c.endTime, c.durationMin)} • 累计名义: $${c.clusterNotionalM.toFixed(2)}M`;
  }

  mIntentBadge.textContent = c.intentBadge || '拆单意图';
  mIntentBadge.className = `intent-badge-large ${c.intentBadgeClass || ''}`;
  mIntentNarrative.textContent = c.intentNarrative || '拆单意图分析生成中...';

  populateActionTimingDrawer(c);

  if (mStrategyName) {
    mStrategyName.textContent = c.strategyNameZh || '机构时间切片拆单 (Iceberg Synthetic)';
  }
  if (mMaxProfit) mMaxProfit.textContent = c.riskProfile?.maxProfit || '--';
  if (mMaxLoss) mMaxLoss.textContent = c.riskProfile?.maxLoss || '--';
  if (mBreakEven) mBreakEven.textContent = c.riskProfile?.breakEven || '--';
  if (mInverseCurvature) mInverseCurvature.textContent = c.riskProfile?.inverseCurvature || '以结算币种波动率曲面损益模型计量';
  if (mInverseBadge) {
    const invText = c.riskProfile?.inverseCurvature || '以结算币种波动率曲面损益模型计量';
    mInverseBadge.title = `⚡ Deribit 币本位结算特性:\n${invText}`;
  }

  if (mPointersList) {
    const pointers = c.theoreticalPointers || [];
    if (pointers.length) {
      mPointersList.innerHTML = pointers.map(p => `<li>${escapeHtml(p)}</li>`).join('');
    } else {
      mPointersList.innerHTML = '<li>暂无拆单研判要点</li>';
    }
  }

  const deltaSign = c.netDeltaBTC >= 0 ? '+' : '';
  mNetDelta.textContent = `${deltaSign}${c.netDeltaBTC.toFixed(1)} BTC`;
  mNetDeltaUSD.textContent = `${c.netDeltaUSD >= 0 ? '+' : '-'}$${Math.abs(c.netDeltaUSDM).toFixed(2)}M`;

  mNetGamma.textContent = c.netGamma != null ? (c.netGamma >= 0 ? '+' : '') + c.netGamma.toFixed(4) : '--';

  const vegaSign = c.netVegaUSD >= 0 ? '+' : '';
  mNetVega.textContent = `${vegaSign}$${Math.round(c.netVegaUSD).toLocaleString()}`;
  mNetVega.className = c.netVegaUSD >= 0 ? 'gkpi-val text-pos' : 'gkpi-val text-neg';

  const thetaSign = c.netThetaUSD >= 0 ? '+' : '';
  mNetTheta.textContent = `${thetaSign}$${Math.round(c.netThetaUSD).toLocaleString()}/d`;
  mNetTheta.className = c.netThetaUSD >= 0 ? 'gkpi-val text-pos' : 'gkpi-val text-neg';

  if (c.legs && c.legs.length > 0) {
    mLegsBody.innerHTML = c.legs.map(l => {
      return `
        <tr>
          <td>${legSideHtml(l.direction)}</td>
          <td><strong>${escapeHtml(l.instrument)}</strong></td>
          <td>${Number(l.amount) || 0} BTC</td>
          <td>均价: ${(Number(l.price) || 0).toFixed(4)}</td>
          <td>${l.iv ? (Number(l.iv) || 0).toFixed(1) + '%' : '--'}</td>
          <td>${(Number(l.delta) || 0) >= 0 ? '+' : ''}${(Number(l.delta) || 0).toFixed(2)}</td>
          <td>${(Number(l.vegaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(l.vegaUSD) || 0).toLocaleString()}</td>
          <td>${(Number(l.thetaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(l.thetaUSD) || 0).toLocaleString()}</td>
          <td>$${(Number(l.notionalM) || 0).toFixed(2)}M</td>
        </tr>
      `;
    }).join('');
  } else {
    mLegsBody.innerHTML = `
      <tr>
        <td>${legSideHtml(c.direction)}</td>
        <td><strong>${escapeHtml(c.instrument)}</strong> (合成累计)</td>
        <td>${Number(c.totalContracts) || 0} BTC</td>
        <td>均价: ${(Number(c.avgPrice) || 0).toFixed(4)}</td>
        <td>--</td>
        <td>${(Number(c.netDeltaBTC) || 0) >= 0 ? '+' : ''}${(Number(c.netDeltaBTC) || 0).toFixed(2)}</td>
        <td>${(Number(c.netVegaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(c.netVegaUSD) || 0).toLocaleString()}</td>
        <td>${(Number(c.netThetaUSD) || 0) >= 0 ? '+' : ''}$${Math.round(Number(c.netThetaUSD) || 0).toLocaleString()}</td>
        <td>$${(Number(c.clusterNotionalM) || 0).toFixed(2)}M</td>
      </tr>
    `;
  }

  tradeModalBackdrop.classList.add('open');
};


function closeModal() {
  tradeModalBackdrop.classList.remove('open');
}

btnCloseModal.addEventListener('click', closeModal);
tradeModalBackdrop.addEventListener('click', (e) => {
  if (e.target === tradeModalBackdrop) closeModal();
});

// ==========================================
// Dedicated Module 4 PnL Payoff View Controller (BTC Standard)
// ==========================================
let pnlChartInstance = null;

function closePnLModal() {
  const elModal = document.getElementById('pnl-modal-backdrop');
  if (elModal) elModal.classList.remove('open');
}

window.closePnLModal = closePnLModal;

const btnClosePnlModal = document.getElementById('btn-close-pnl-modal');
const pnlModalBackdrop = document.getElementById('pnl-modal-backdrop');
if (btnClosePnlModal) btnClosePnlModal.addEventListener('click', closePnLModal);
if (pnlModalBackdrop) {
  pnlModalBackdrop.addEventListener('click', (e) => {
    if (e.target === pnlModalBackdrop) closePnLModal();
  });
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    closePnLModal();
  }
});

// PV view state: legs are fixed per opened block; days / IV shift / unit come from the controls.
let pnlViewState = null;
let pnlRenderPending = false;

function normalizePnLLeg(l, fallbackIv) {
  const parsed = window.PnLEngine.parseInstrument(l.instrument);
  return {
    instrument: l.instrument,
    direction: l.direction,
    amount: Number(l.amount || 0),
    price: Number(l.price || 0),
    strike: Number(l.strike) || parsed?.strike || 0,
    isCall: l.isCall ?? parsed?.isCall ?? String(l.instrument).endsWith('-C'),
    expiryMs: parsed?.expiryMs || null,
    iv: Number(l.iv) || fallbackIv,
    tradeIv: Number(l.iv) || null,
    markPrice: null,
    carry: 0
  };
}

/**
 * Swap in live Deribit marks: mark IV drives the curves / Greeks and each expiry's forward basis
 * (carry) makes T+0 theoretical prices line up with Deribit's mark price.
 * Falls back to trade-time IV when the request fails or a leg has no mark (e.g. expired).
 */
async function loadPnLLiveMarks(state) {
  const names = [...new Set(state.legs.map(l => l.instrument))];
  state.ivSource = { kind: 'loading' };
  try {
    const resp = await fetch(`/api/option-marks?currency=BTC&instruments=${encodeURIComponent(names.join(','))}`);
    const json = await resp.json();
    if (!resp.ok || json.code !== 0) throw new Error(json.error || `HTTP ${resp.status}`);
    dhUpdate('option_marks', json.dataHealth);
    if (pnlViewState !== state) return; // modal re-opened on another block meanwhile

    const indexNow = Number(json.indexPrice) || state.spotNow;
    let matched = 0;
    state.legs.forEach(leg => {
      const m = json.marks?.[leg.instrument];
      if (!m) return;
      matched++;
      leg.iv = m.markIv;
      leg.markPrice = m.markPrice;
      leg.carry = leg.expiryMs ? window.PnLEngine.impliedCarry(m.underlyingPrice, indexNow, leg.expiryMs, state.nowMs) : 0;
    });
    if (Number(json.indexPrice) > 0) state.spotNow = Number(json.indexPrice);
    state.ivSource = { kind: matched ? 'live' : 'trade', matched, total: state.legs.length, timestamp: json.timestamp, stale: !!json.stale };
  } catch (err) {
    dhFail('option_marks', err);
    if (pnlViewState !== state) return;
    console.warn('[PV] live option marks unavailable, using trade IV:', err.message);
    state.ivSource = { kind: 'error' };
  }
  renderPnLView();
}

function describePnLIvSource(src) {
  if (!src || src.kind === 'loading') return 'IV: 成交时 (正在获取 Deribit 实时 mark IV…)';
  if (src.kind === 'error') return 'IV: 成交时 (实时 mark IV 获取失败)';
  if (src.kind === 'trade') return 'IV: 成交时 (合约无实时报价)';
  const partial = src.matched < src.total ? `，${src.total - src.matched} 腿无报价用成交 IV` : '';
  return `IV: Deribit 实时 mark ${formatUTC8TimeOnly(src.timestamp)}${src.stale ? ' (缓存)' : ''}${partial}`;
}

function formatPnLValue(v, unit, digits = 4) {
  const sign = v >= 0 ? '+' : '-';
  if (unit === 'USD') return `${sign}$${Math.round(Math.abs(v)).toLocaleString()}`;
  return `${sign}${Math.abs(v).toFixed(digits)} ₿`;
}

function formatPnLAxis(v, unit) {
  const abs = Math.abs(v);
  const sign = v > 0 ? '+' : (v < 0 ? '-' : '');
  if (unit === 'USD') {
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
    return `${sign}$${abs.toFixed(0)}`;
  }
  return `${sign}${abs.toFixed(abs >= 100 ? 0 : 2)} ₿`;
}

function setPnLText(id, text, className) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  if (className !== undefined) el.className = className;
}

function schedulePnLRender() {
  if (pnlRenderPending) return;
  pnlRenderPending = true;
  requestAnimationFrame(() => {
    pnlRenderPending = false;
    renderPnLView();
  });
}

function syncPnLControls() {
  const s = pnlViewState;
  if (!s) return;
  const elDays = document.getElementById('pnl-days-slider');
  const elIv = document.getElementById('pnl-iv-slider');
  if (elDays) elDays.value = String(s.days);
  if (elIv) elIv.value = String(s.ivShift);
  document.querySelectorAll('#pnl-unit-toggle button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.unit === s.unit);
  });
}

(function wirePnLControls() {
  const elDays = document.getElementById('pnl-days-slider');
  const elIv = document.getElementById('pnl-iv-slider');
  const elReset = document.getElementById('pnl-reset-btn');
  if (elDays) elDays.addEventListener('input', () => {
    if (!pnlViewState) return;
    pnlViewState.days = Number(elDays.value) || 0;
    schedulePnLRender();
  });
  if (elIv) elIv.addEventListener('input', () => {
    if (!pnlViewState) return;
    pnlViewState.ivShift = Number(elIv.value) || 0;
    schedulePnLRender();
  });
  if (elReset) elReset.addEventListener('click', () => {
    if (!pnlViewState) return;
    pnlViewState.days = 0;
    pnlViewState.ivShift = 0;
    syncPnLControls();
    renderPnLView();
  });
  document.querySelectorAll('#pnl-unit-toggle button').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!pnlViewState) return;
      pnlViewState.unit = btn.dataset.unit === 'USD' ? 'USD' : 'BTC';
      syncPnLControls();
      renderPnLView();
    });
  });
})();

window.openPnLViewModal = function(type, idx) {
  const isIceberg = (type === 'iceberg');
  const item = isIceberg
    ? (currentMarketData?.blockTrades?.icebergClusters || [])[idx]
    : (currentMarketData?.blockTrades?.whaleBlocks || [])[idx];
  const elModal = document.getElementById('pnl-modal-backdrop');
  if (!item || !elModal) return;
  if (!window.PnLEngine) {
    console.error('PnLEngine not loaded');
    return;
  }

  // 1. Normalized legs (expiry parsed from the instrument name, IV from the trade)
  const fallbackIv = Number(currentMarketData?.atmIv?.iv1m) || 50;
  const rawLegs = (item.legs && item.legs.length > 0)
    ? item.legs
    : [{
        instrument: item.instrumentRaw || item.instrument,
        direction: item.direction,
        amount: item.totalContracts,
        price: item.avgPrice,
        strike: item.strike,
        iv: item.iv
      }];
  const legs = rawLegs.map(l => normalizePnLLeg(l, fallbackIv)).filter(l => l.strike > 0 && l.amount > 0);
  if (!legs.length) return;

  // 2. Spot: cost basis stays at the trade, the view is anchored at the current
  // index. No real index + no real trade-time price => no anchor — pause the
  // simulation instead of inventing a spot.
  const entrySpot = Number(item.legs?.[0]?.indexPrice) || Number(item.indexPrice) || 0;
  const spotNow = Number(currentMarketData?.indexPrice) || entrySpot || null;
  if (!Number.isFinite(spotNow) || spotNow <= 0) {
    setPnLText('pnl-modal-meta', '缺少真实指数价格，暂停收益结构模拟');
    return;
  }

  pnlViewState = {
    legs,
    spotNow,
    nowMs: Date.now(),
    days: 0,
    ivShift: 0,
    unit: pnlViewState?.unit || 'BTC',
    ivSource: { kind: 'loading' }
  };

  // 3. Header title and time metadata
  const idText = isIceberg ? `${item.instrument} 机构拆单` : item.blockId;
  const stratText = item.strategyNameZh || '期权组合结构';
  setPnLText('pnl-modal-title', `${idText} • ${stratText} 收益结构模拟`);

  const timeText = isIceberg
    ? `时间窗: ${formatTimeWindowUTC8(item.startTimeUTC8 || item.startTime, item.endTimeUTC8 || item.endTime, item.durationMin)}`
    : `成交时间: ${item.dateTimeUTC8 || item.dateTime || formatUTC8(item.timestamp)} (UTC+8)`;
  const notionalVal = Number(item.notionalUSDM || item.clusterNotionalM) || 0;
  const entryText = entrySpot ? ` • 成交时指数: $${Math.round(entrySpot).toLocaleString()}` : '';
  setPnLText('pnl-modal-meta', `${timeText} • 名义价值: $${notionalVal.toFixed(2)}M${entryText} • 当前指数: $${Math.round(spotNow).toLocaleString()} • 共 ${legs.length} 腿`);

  // 4. Date slider spans today -> nearest unexpired expiry
  const probe = window.PnLEngine.generatePnLView(legs, { spotPrice: spotNow, nowMs: pnlViewState.nowMs, numPoints: 10 });
  pnlViewState.maxDays = probe.maxDays;
  const elDays = document.getElementById('pnl-days-slider');
  if (elDays) {
    elDays.max = String(Math.max(probe.maxDays, 0.01));
    elDays.step = 'any';
    elDays.disabled = !(probe.maxDays > 0);
  }
  setPnLText('pnl-days-expiry-lbl', probe.nearestExpiryMs ? `到期 ${formatUTC8(probe.nearestExpiryMs, false).slice(5)}` : '已全部到期');
  syncPnLControls();

  elModal.classList.add('open');
  renderPnLView({ resetChart: true });
  loadPnLLiveMarks(pnlViewState);
};

function renderPnLView({ resetChart = false } = {}) {
  const s = pnlViewState;
  const E = window.PnLEngine;
  if (!s || !E) return;

  const evalMs = s.nowMs + s.days * E.MS_PER_DAY;
  const view = E.generatePnLView(s.legs, { spotPrice: s.spotNow, nowMs: s.nowMs, evalMs, ivShiftPct: s.ivShift });
  if (!view) return;
  const spotPrice = s.spotNow;

  // 1. Control labels
  const atExpiry = view.nearestExpiryMs && view.evalMs >= view.nearestExpiryMs;
  const evalDate = formatUTC8(view.evalMs, false);
  let daysLabel = '今天 (T+0)';
  if (atExpiry) daysLabel = `到期 · ${evalDate}`;
  else if (s.days > 0) daysLabel = `T+${s.days.toFixed(s.days < 10 ? 1 : 0)} 天 · ${evalDate}`;
  setPnLText('pnl-days-label', daysLabel);
  setPnLText('pnl-iv-label', `${s.ivShift >= 0 ? '+' : ''}${s.ivShift}%`);

  // 2. KPI cards (expiry curve). Extrema are taken in the frame of the active unit: a BTC extremum
  // at terminal price S* is worth btc·S* USD (not btc·spot), and USD extrema / divergence differ
  // from BTC ones (e.g. a long call is BTC-capped at 1 - P but USD-unbounded as S -> ∞).
  const fmtAt = S => (S === Infinity ? 'S→∞' : S === 0 ? 'S→0' : `@ $${Math.round(S).toLocaleString()}`);
  const fmtUsd = v => `${v >= 0 ? '+' : '-'}$${Math.abs(Math.round(v)).toLocaleString()}`;
  const fmtBtc = v => `${v >= 0 ? '+' : ''}${v.toFixed(3)} BTC`;
  const usdOfBtcAt = (btc, S) => (S === Infinity ? (btc === 0 ? null : btc * Infinity) : btc * S);
  const btcOfUsdAt = (usd, S) => (S > 0 && Number.isFinite(S) ? usd / S : null);
  const kpiSub = (otherVal, otherFmt, S) => {
    if (otherVal === null) return `${fmtAt(S)} 渐近值`;
    if (!Number.isFinite(otherVal)) return `${fmtAt(S)} 渐近值 · 美元计${otherVal > 0 ? '无上限' : '无下限'}`;
    return `≈ ${otherFmt(otherVal)} · ${fmtAt(S)}`;
  };

  if (s.unit === 'USD') {
    const u = view.usd;
    if (u.isProfitCapped) {
      setPnLText('pnl-kpi-max-profit', fmtUsd(u.maxPnl));
      setPnLText('pnl-kpi-max-profit-usd', u.maxPnlAt === 0 ? `S→0 极限 (Σ净Put名义 $${Math.round(u.pnlAtZero).toLocaleString()})` : kpiSub(btcOfUsdAt(u.maxPnl, u.maxPnlAt), fmtBtc, u.maxPnlAt));
    } else {
      setPnLText('pnl-kpi-max-profit', '理论无上限');
      setPnLText('pnl-kpi-max-profit-usd', '净多 BTC 敞口：币价→∞ 时美元收益发散');
    }
    if (u.isLossCapped) {
      setPnLText('pnl-kpi-max-loss', fmtUsd(u.minPnl));
      setPnLText('pnl-kpi-max-loss-usd', u.minPnlAt === 0 ? `S→0 极限 (Σ净Put名义 $${Math.round(u.pnlAtZero).toLocaleString()})` : kpiSub(btcOfUsdAt(u.minPnl, u.minPnlAt), fmtBtc, u.minPnlAt));
    } else {
      setPnLText('pnl-kpi-max-loss', '理论深度亏损');
      setPnLText('pnl-kpi-max-loss-usd', '净空 BTC 敞口：币价→∞ 时美元亏损发散');
    }
  } else {
    if (view.isProfitCapped) {
      setPnLText('pnl-kpi-max-profit', fmtBtc(view.maxPnl));
      setPnLText('pnl-kpi-max-profit-usd', kpiSub(usdOfBtcAt(view.maxPnl, view.maxPnlAt), fmtUsd, view.maxPnlAt));
    } else {
      setPnLText('pnl-kpi-max-profit', '理论无上限');
      setPnLText('pnl-kpi-max-profit-usd', '净 Put 名义 ΣqK > 0：币价趋零时 BTC 收益发散');
    }
    if (view.isLossCapped) {
      setPnLText('pnl-kpi-max-loss', fmtBtc(view.minPnl));
      setPnLText('pnl-kpi-max-loss-usd', kpiSub(usdOfBtcAt(view.minPnl, view.minPnlAt), fmtUsd, view.minPnlAt));
    } else {
      setPnLText('pnl-kpi-max-loss', '理论深度亏损');
      setPnLText('pnl-kpi-max-loss-usd', '净 Put 名义 ΣqK < 0：币价趋零时 BTC 亏损发散');
    }
  }

  if (view.breakevens.length > 0) {
    setPnLText('pnl-kpi-bep', view.breakevens.map(b => `$${b.toLocaleString()}`).join(' / '));
    const distStrs = view.breakevens.map(b => {
      const diff = ((b - spotPrice) / spotPrice) * 100;
      return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`;
    });
    setPnLText('pnl-kpi-bep-distance', `较现价 ($${Math.round(spotPrice).toLocaleString()}): ${distStrs.join(' / ')}`);
  } else {
    setPnLText('pnl-kpi-bep', view.minPnl >= 0 ? '全域盈利' : '全域亏损');
    setPnLText('pnl-kpi-bep-distance', '区间内无零轴交叉点');
  }

  const cfBtc = view.initialCashFlowBTC;
  const cfUsd = Math.round(cfBtc * spotPrice);
  setPnLText('pnl-kpi-cashflow', `${cfBtc >= 0 ? '+' : ''}${cfBtc.toFixed(4)} BTC`, cfBtc >= 0 ? 'pnl-kpi-val text-pos' : 'pnl-kpi-val text-neg');
  setPnLText('pnl-kpi-cashflow-desc', `${cfBtc >= 0 ? '净收入权利金 (Net Credit)' : '净支付权利金 (Net Debit)'} ≈ ${cfUsd >= 0 ? '+' : '-'}$${Math.abs(cfUsd).toLocaleString()}`);

  // 3. Virtual positions & Greeks at the current index, simulated date and IV shift
  renderPnLPositions(s, view);

  // 4. Chart
  renderPnLChart(s, view, resetChart);
}

function renderPnLPositions(s, view) {
  const elBody = document.getElementById('pnl-positions-body');
  const elFoot = document.getElementById('pnl-positions-foot');
  if (!elBody || !elFoot) return;
  const pf = window.PnLEngine.evaluatePortfolio(s.legs, s.spotNow, view.evalMs, s.ivShift);
  const pnlCls = v => (v >= 0 ? 'text-pos' : 'text-neg');
  const signed = (v, d) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;

  elBody.innerHTML = s.legs.map((leg, i) => {
    const r = pf.legs[i];
    const isBuy = String(leg.direction).toLowerCase() === 'buy';
    const expiredTag = r.expired ? '<span class="pnl-expired-tag">已到期</span>' : '';
    const ivText = r.expired ? '--' : `${(r.sigma * 100).toFixed(1)}%`;
    const ivTitle = leg.tradeIv ? `成交时 IV ${leg.tradeIv.toFixed(1)}%` : '';
    const markText = leg.markPrice != null ? leg.markPrice.toFixed(4) : '--';
    return `
      <tr>
        <td>${escapeHtml(leg.instrument)}${expiredTag}</td>
        <td><span class="pnl-dir-badge ${isBuy ? 'leg-buy' : 'leg-sell'}">${isBuy ? 'BUY' : 'SELL'}</span></td>
        <td>${leg.amount.toLocaleString()}</td>
        <td>${leg.price.toFixed(4)}</td>
        <td>${markText}</td>
        <td title="${ivTitle}">${ivText}</td>
        <td>${r.valueBtc.toFixed(4)}</td>
        <td class="${pnlCls(r.pnlBtc)}">${signed(r.pnlBtc, 4)}</td>
        <td>${signed(r.posDelta, 2)}</td>
        <td>${signed(r.posNetDelta, 2)}</td>
        <td>${signed(r.posGamma, 5)}</td>
        <td>${signed(r.posVegaUsd, 0)}</td>
        <td>${signed(r.posThetaUsd, 0)}</td>
      </tr>
    `;
  }).join('');

  const t = pf.totals;
  elFoot.innerHTML = `
    <tr>
      <td colspan="7">组合合计 (≈ ${formatPnLValue(t.pnlBtc * s.spotNow, 'USD')})</td>
      <td class="${pnlCls(t.pnlBtc)}">${signed(t.pnlBtc, 4)}</td>
      <td>${signed(t.delta, 2)}</td>
      <td>${signed(t.netDelta, 2)}</td>
      <td>${signed(t.gamma, 5)}</td>
      <td>${signed(t.vegaUsd, 0)}</td>
      <td>${signed(t.thetaUsd, 0)}</td>
    </tr>
  `;

  const ivText = s.ivShift ? ` · IV ${s.ivShift > 0 ? '+' : ''}${s.ivShift}%` : '';
  setPnLText('pnl-greeks-meta', `按现价 $${Math.round(s.spotNow).toLocaleString()} · ${formatUTC8(view.evalMs, false)} (UTC+8)${ivText} · ${describePnLIvSource(s.ivSource)}`);
}

function renderPnLChart(s, view, resetChart) {
  const elChartDom = document.getElementById('pnl-chart-container');
  if (!elChartDom || !window.echarts) return;
  // The health gate can keep the chart wrapper hidden until live marks arrive —
  // never init or measure a chart against a zero-size container.
  if (elChartDom.clientWidth <= 0 || elChartDom.clientHeight <= 0) return;

  if (!pnlChartInstance) {
    pnlChartInstance = echarts.init(elChartDom, getEchartsTheme());
    resetChart = true;
    window.addEventListener('resize', () => {
      if (pnlChartInstance) pnlChartInstance.resize();
    });
  } else {
    // The container may have been unhidden or resized since the last render —
    // re-measure synchronously before applying options.
    pnlChartInstance.resize();
  }

  const unit = s.unit;
  const themeColors = getChartThemeColors();
  const simColor = themeColors.isLight ? '#7c3aed' : '#a78bfa';
  const toUnit = (btc, S) => (unit === 'USD' ? Number((btc * S).toFixed(2)) : Number(btc.toFixed(6)));
  // Value x-axis with [S, pnl] pairs: markLine xAxis values (spot / BEP) are prices that are not
  // necessarily sampled points, which a category axis can't resolve (ECharts throws on 'coord').
  const expData = view.series.map(p => [p.S, toUnit(p.expBtc, p.S)]);
  const simData = view.series.map(p => [p.S, toUnit(p.simBtc, p.S)]);
  const expVals = expData.map(d => d[1]);
  const spotPrice = s.spotNow;

  const markLineData = [
    {
      yAxis: 0,
      lineStyle: { color: themeColors.gridLineStrong, type: 'dashed', width: 1.5 },
      label: { show: true, formatter: `0 ${unit === 'USD' ? 'USD' : 'BTC'} 损益平衡基准`, position: 'insideEndTop', color: themeColors.textSecondary, fontSize: 11 }
    },
    {
      xAxis: Math.round(spotPrice),
      lineStyle: { color: '#38bdf8', type: 'dotted', width: 2 },
      label: { show: true, formatter: `现价 $${Math.round(spotPrice).toLocaleString()}`, position: 'start', color: '#38bdf8', fontSize: 11 }
    }
  ];
  view.breakevens.forEach((bep, i) => {
    markLineData.push({
      xAxis: bep,
      lineStyle: { color: '#eab308', type: 'dashed', width: 1.5 },
      label: { show: true, formatter: `BEP${view.breakevens.length > 1 ? (i + 1) : ''}: $${bep.toLocaleString()}`, position: 'end', color: '#eab308', fontSize: 11 }
    });
  });

  const simName = view.evalMs > view.nowMs ? `模拟 (${formatUTC8(view.evalMs, false).slice(5)})` : '模拟 (T+0)';

  const option = {
    backgroundColor: 'transparent',
    animation: false,
    grid: { top: 30, left: 76, right: 40, bottom: 72, containLabel: false },
    tooltip: {
      trigger: 'axis',
      backgroundColor: themeColors.tooltipBg,
      borderColor: themeColors.tooltipBorder,
      textStyle: { color: themeColors.tooltipText, fontSize: 12 },
      formatter: function(params) {
        if (!params || !params.length) return '';
        const S = Number(params[0].data[0]);
        const rows = params.map(pt => {
          const v = Number(pt.data[1]);
          const col = v >= 0 ? '#4ade80' : '#f87171';
          const other = unit === 'USD' ? formatPnLValue(v / S, 'BTC') : formatPnLValue(v * S, 'USD');
          return `
            <div style="display: flex; justify-content: space-between; gap: 14px; margin-bottom: 3px;">
              <span style="color: ${themeColors.textSecondary};">${pt.marker}${pt.seriesName}:</span>
              <span><strong style="color: ${col};">${formatPnLValue(v, unit)}</strong>
                <span style="color: ${themeColors.textMuted}; margin-left: 6px;">${other}</span></span>
            </div>
          `;
        }).join('');
        return `
          <div style="font-family: var(--font-mono); padding: 4px 6px;">
            <div style="font-size: 0.8rem; font-weight: 600; color: ${themeColors.tooltipTitle}; margin-bottom: 6px;">
              标的价格: <span style="color: #38bdf8;">$${S.toLocaleString()}</span>
              <span style="color: ${themeColors.textMuted}; font-weight: 400;">(${S >= spotPrice ? '+' : ''}${(((S - spotPrice) / spotPrice) * 100).toFixed(1)}%)</span>
            </div>
            ${rows}
          </div>
        `;
      }
    },
    legend: { show: false },
    xAxis: {
      type: 'value',
      min: view.minS,
      max: view.maxS,
      axisLine: { lineStyle: { color: themeColors.axisLine } },
      axisLabel: {
        color: themeColors.textSecondary,
        fontFamily: 'var(--font-mono)',
        fontSize: 10,
        formatter: val => `$${Number(val).toLocaleString()}`
      },
      splitLine: { show: false }
    },
    yAxis: {
      type: 'value',
      axisLine: { lineStyle: { color: themeColors.axisLine } },
      axisLabel: {
        color: themeColors.textSecondary,
        fontFamily: 'var(--font-mono)',
        fontSize: 10,
        formatter: val => formatPnLAxis(val, unit)
      },
      splitLine: { show: true, lineStyle: { color: themeColors.gridLine, type: 'dashed' } }
    },
    dataZoom: [
      // Slider only: an 'inside' dataZoom swallows wheel events (even with zoomOnMouseWheel: 'ctrl'),
      // which would stop the modal body from scrolling while the cursor is over the chart
      timeZoomSlider(themeColors, { bottom: 12, labelFormatter: val => `$${Math.round(val).toLocaleString()}` })
    ],
    visualMap: {
      show: false,
      seriesIndex: 0,
      dimension: 1,
      // Pieces must have finite bounds: ECharts 5.5 throws ('coord' of undefined) when building the
      // line gradient from open-ended (-Infinity/Infinity) pieces, which leaves the chart blank.
      pieces: [
        { gte: Math.min(...expVals, 0) - 1, lte: 0, color: '#ef4444' },
        { gt: 0, lte: Math.max(...expVals, 0) + 1, color: '#22c55e' }
      ]
    },
    series: [
      {
        name: '到期',
        type: 'line',
        smooth: false,
        showSymbol: false,
        data: expData,
        lineStyle: { width: 2 },
        areaStyle: { opacity: 0.12 },
        markLine: { symbol: ['none', 'none'], silent: true, data: markLineData },
        z: 2
      },
      {
        name: simName,
        type: 'line',
        smooth: false,
        showSymbol: false,
        data: simData,
        lineStyle: { width: 2.5, color: simColor },
        itemStyle: { color: simColor },
        z: 3
      }
    ]
  };

  if (resetChart) {
    pnlChartInstance.setOption(option, true);
  } else {
    // Keep the user's zoom window while sliders move
    pnlChartInstance.setOption(option, { replaceMerge: ['series'] });
  }
}

// ==========================================
// Module 4B: 大宗资金深度研判 (从 Module 4 进入)
// ==========================================
let blockInsightData = null;
let blockInsightLoadedAt = 0;
let blockInsightRequest = null;
let insightWeeks = 4;
let insightType = 'C';
let insightHeatmapChart = null;
let insightCumChart = null;
const BLOCK_INSIGHT_TTL_MS = 5 * 60 * 1000;

const fmtK = v => {
  const a = Math.abs(v);
  return a >= 1000 ? `${(v / 1000).toFixed(a >= 10000 ? 0 : 1)}k` : `${Math.round(v)}`;
};
const fmtStrike = k => (k >= 1000 ? `${k / 1000}k` : `${k}`);
const fmtUsdCompact = v => {
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(a >= 1e8 ? 0 : 1)}M`;
  return `$${Math.round(v).toLocaleString()}`;
};

async function loadBlockInsight(expiry = null) {
  const url = expiry ? `/api/block-insight?expiry=${encodeURIComponent(expiry)}` : '/api/block-insight';
  const req = fetch(url).then(r => r.json());
  blockInsightRequest = req;
  try {
    const json = await req;
    if (blockInsightRequest !== req) return; // 更新的请求已发出
    if (json.code !== 0) throw new Error(json.error || '加载失败');
    dhUpdate('block_insight', json.dataHealth);
    blockInsightData = json;
    blockInsightLoadedAt = Date.now();
    renderBlockInsight();
  } catch (err) {
    dhFail('block_insight', err);
    if (blockInsightRequest === req) setTextIfPresent('insight-coverage', `4B 数据加载失败：${err.message}`);
  }
}

function ensureBlockInsightLoaded() {
  if (!blockInsightData || Date.now() - blockInsightLoadedAt > BLOCK_INSIGHT_TTL_MS) {
    loadBlockInsight(blockInsightData?.strikeMap?.expiry || null);
  } else {
    if (insightHeatmapChart) insightHeatmapChart.resize();
    if (insightCumChart) insightCumChart.resize();
  }
}

function renderBlockInsight() {
  const d = blockInsightData;
  if (!d) return;
  const c = d.coverage || {};
  const parts = [];
  parts.push(c.dailyDays ? `日聚合 ${c.dailyFrom} ~ ${c.dailyTo}（${c.dailyDays} 个 OI 日）` : '日聚合积累中');
  parts.push(c.oiDays ? `OI 快照 ${c.oiDays} 天` : 'OI 快照积累中');
  parts.push(`大额结构 ${d.smartMoney?.tracked || 0} 个`);
  if (d.spot) parts.push(`现价 $${Math.round(d.spot).toLocaleString()}`);
  setTextIfPresent('insight-coverage', parts.join(' · '));
  renderInsightFlows();
  renderInsightStrikes();
  renderInsightSmart();
}

// ---- A. 期限资金流向 ----
function renderInsightFlows() {
  const elBody = document.getElementById('insight-flow-body');
  const fh = blockInsightData?.flows?.[insightWeeks];
  if (!elBody || !fh) return;
  const WEEK_MS = 7 * 86400000;
  const shortDate = ts => formatUTC8(ts, false).slice(5, 10);
  const firstStart = fh.weekEnds[0] - WEEK_MS;
  setTextIfPresent('insight-spark-range', `(${shortDate(firstStart)} ~ ${shortDate(fh.weekEnds[fh.weekEnds.length - 1])})`);

  const notes = ['按剩余期限分桶，只含未交割合约，主动成交方向计正负。'];
  if (fh.coverageStartMs && fh.coverageStartMs > firstStart) {
    notes.push(`日聚合从 ${formatUTC8(fh.coverageStartMs, false).slice(0, 10)} 开始，更早的周显示为虚线空格（无数据，不是零流量）。`);
  }
  const oiDays = Number(blockInsightData.coverage?.oiDays) || 0;
  notes.push(oiDays >= 2 ? `OI 开仓占比基于 ${oiDays} 天的 Deribit 未平仓量快照。` : `OI 快照已 ${oiDays} 天，满 2 天后开始给出开仓占比。`);
  setTextIfPresent('insight-flow-note', notes.join(' '));

  const maxAbs = Math.max(1, ...fh.horizons.flatMap(h => h.weeks.map(w => Math.abs(w.netDeltaUSD))));
  const toneText = v => (v > 0 ? 'text-pos' : v < 0 ? 'text-neg' : '');

  elBody.innerHTML = fh.horizons.map(h => {
    const head = `<td><strong>${escapeHtml(h.label)}</strong><span class="horizon-range">${escapeHtml(h.range)}</span></td>`;
    const bars = h.weeks.map((w, i) => {
      const end = fh.weekEnds[i];
      const range = `${shortDate(end - WEEK_MS)}~${shortDate(end)}`;
      if (fh.coverageStartMs && end <= fh.coverageStartMs) {
        return `<span class="flow-spark-bar nodata" title="${range}：无日聚合数据"></span>`;
      }
      const pct = Math.round(Math.min(1, Math.abs(w.netDeltaUSD) / maxAbs) * 100);
      const cls = w.netDeltaUSD > 0 ? 'pos' : (w.netDeltaUSD < 0 ? 'neg' : '');
      const tip = `${range} · 净 Delta ${formatSignedUsdM(w.netDeltaUSD)} · ${Number(w.count) || 0} 笔 · 总名义 ${fmtUsdCompact(w.grossNotionalUSD)} · 净权利金 ${formatSignedUsdM(w.netPremiumUSD)}`;
      return `<span class="flow-spark-bar ${cls}" style="--h:${pct}%" title="${tip}"></span>`;
    }).join('');
    if (!h.count) {
      return `<tr class="horizon-empty">${head}<td>--</td><td>--</td><td><div class="flow-spark" style="--n:${h.weeks.length}">${bars}</div></td><td colspan="4">窗口内无大宗成交</td></tr>`;
    }
    const expiries = (h.topExpiries || []).map(e => `${escapeHtml(e.expiry)} <span class="horizon-share">${Number(e.sharePct) || 0}%</span>`).join('<br>');
    const vegaK = h.netVegaUSD / 1e3;
    const coverage = `OI 判定覆盖 ${Math.round((h.oiCoverage || 0) * 100)}% 名义额`;
    const oiCell = h.oiOpenShare == null
      ? `<td class="horizon-muted" title="${coverage}">--</td>`
      : `<td title="${coverage}">${Math.round(h.oiOpenShare * 100)}%</td>`;
    return `
      <tr>
        ${head}
        <td>${expiries || '--'}</td>
        <td>${fmtUsdCompact(h.grossNotionalUSD)}<span class="horizon-range">${Number(h.count) || 0} 笔</span></td>
        <td><div class="flow-spark" style="--n:${h.weeks.length}">${bars}</div></td>
        <td class="${toneText(h.netDeltaUSD)}"><strong>${formatSignedUsdM(h.netDeltaUSD)}</strong></td>
        <td class="${toneText(h.netVegaUSD)}">${vegaK >= 0 ? '+' : '−'}$${Math.abs(vegaK).toFixed(Math.abs(vegaK) < 10 ? 1 : 0)}K</td>
        <td>${formatSignedUsdM(h.netPremiumUSD)}</td>
        ${oiCell}
      </tr>
    `;
  }).join('');
}

// ---- B. 行权价热力图 ----
function renderInsightStrikes() {
  const d = blockInsightData;
  const sm = d?.strikeMap;
  const elChips = document.getElementById('insight-expiry-chips');
  if (elChips) {
    elChips.innerHTML = (d?.expiries || []).map(e => `
      <button type="button" class="insight-chip ${sm && e.expiry === sm.expiry ? 'active' : ''}" data-expiry="${escapeHtml(e.expiry)}">
        ${escapeHtml(e.expiry)}<span>${fmtUsdCompact(e.grossUSD)}</span>
      </button>`).join('') || '<span class="insight-note">暂无未交割到期日的大宗成交</span>';
  }
  if (!sm) return;
  renderInsightHeatmap(sm, d.spot);
  renderInsightCumulative(sm, d.spot);
  renderInsightZones(sm, d.spot);
  renderInsightWalls(sm, d.spot);
}

function renderInsightHeatmap(sm, spot) {
  const el = document.getElementById('insight-heatmap');
  if (!el || !window.echarts) return;
  const themeColors = getChartThemeColors();
  const cells = sm.cells.filter(c => c.type === insightType);
  const xIdx = new Map(sm.strikes.map((k, i) => [k, i]));
  const yIdx = new Map(sm.days.map((k, i) => [k, i]));
  const data = cells.map(c => [xIdx.get(c.strike), yIdx.get(c.day), c.net, c.gross]);
  // 色阶上限取 |净成交| 的 95 分位：少数巨量格子饱和显示，避免把其余格子都压成中性色
  const absSorted = cells.map(c => Math.abs(c.net)).sort((a, b) => a - b);
  const cap = Math.max(1, absSorted[Math.floor((absSorted.length - 1) * 0.95)] || 0);
  el.style.height = `${Math.max(240, sm.days.length * 16 + 90)}px`;
  if (!insightHeatmapChart) insightHeatmapChart = echarts.init(el, getEchartsTheme());
  insightHeatmapChart.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { top: 10, left: 56, right: 18, bottom: 64 },
    tooltip: {
      backgroundColor: themeColors.tooltipBg,
      borderColor: themeColors.tooltipBorder,
      textStyle: { color: themeColors.tooltipText, fontSize: 12 },
      formatter: p => {
        const [x, y, net, gross] = p.data;
        return `${sm.days[y]} · ${fmtStrike(sm.strikes[x])} ${insightType === 'C' ? 'Call' : 'Put'}<br>主动净成交 <strong>${net > 0 ? '+' : ''}${Number(net).toLocaleString()}</strong> 张 · 总成交 ${Number(gross).toLocaleString()} 张`;
      }
    },
    xAxis: {
      type: 'category',
      data: sm.strikes.map(fmtStrike),
      axisLabel: { color: themeColors.textSecondary, fontSize: 10, rotate: sm.strikes.length > 24 ? 45 : 0 },
      axisLine: { lineStyle: { color: themeColors.axisLine } },
      splitArea: { show: false }
    },
    yAxis: {
      type: 'category',
      data: sm.days.map(k => k.slice(5)),
      axisLabel: { color: themeColors.textSecondary, fontSize: 10 },
      axisLine: { lineStyle: { color: themeColors.axisLine } }
    },
    visualMap: {
      min: -cap,
      max: cap,
      dimension: 2, // 默认映射最后一维 (总成交，恒为正)，这里要按净成交着色
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 4,
      itemHeight: 140,
      itemWidth: 10,
      text: ['净买入', '净卖出'],
      textStyle: { color: themeColors.textSecondary, fontSize: 10 },
      inRange: { color: ['#ef4444', themeColors.isLight ? '#f4f4f5' : '#27272a', '#22c55e'] }
    },
    series: [{ type: 'heatmap', data, itemStyle: { borderColor: themeColors.isLight ? '#ffffff' : '#18181b', borderWidth: 1 } }]
  }, true);
}

function renderInsightCumulative(sm, spot) {
  const el = document.getElementById('insight-cumulative');
  if (!el || !window.echarts) return;
  const themeColors = getChartThemeColors();
  const isCall = insightType === 'C';
  const nets = sm.cumulative.map(c => (isCall ? c.callNet : c.putNet));
  const ois = sm.cumulative.map(c => (isCall ? c.callOI : c.putOI));
  const labels = sm.strikes.map(fmtStrike);
  let spotLabel = null;
  if (spot && sm.strikes.length) {
    const nearest = sm.strikes.reduce((a, k) => (Math.abs(k - spot) < Math.abs(a - spot) ? k : a), sm.strikes[0]);
    spotLabel = fmtStrike(nearest);
  }
  if (!insightCumChart) insightCumChart = echarts.init(el, getEchartsTheme());
  insightCumChart.setOption({
    backgroundColor: 'transparent',
    animation: false,
    legend: { top: 0, left: 'center', textStyle: { color: themeColors.textSecondary, fontSize: 11 } },
    grid: { top: 44, left: 56, right: 56, bottom: 40 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: themeColors.tooltipBg,
      borderColor: themeColors.tooltipBorder,
      textStyle: { color: themeColors.tooltipText, fontSize: 12 }
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisLabel: { color: themeColors.textSecondary, fontSize: 10, rotate: labels.length > 24 ? 45 : 0 },
      axisLine: { lineStyle: { color: themeColors.axisLine } }
    },
    yAxis: [
      { type: 'value', name: '累计净成交', nameTextStyle: { color: themeColors.textSecondary, fontSize: 10 }, axisLabel: { color: themeColors.textSecondary, fontSize: 10, formatter: fmtK }, splitLine: { lineStyle: { color: themeColors.gridLine, type: 'dashed' } } },
      { type: 'value', name: '未平仓量', nameTextStyle: { color: themeColors.textSecondary, fontSize: 10 }, axisLabel: { color: themeColors.textSecondary, fontSize: 10, formatter: fmtK }, splitLine: { show: false } }
    ],
    series: [
      {
        name: `累计主动净成交 (${isCall ? 'Call' : 'Put'})`,
        type: 'bar',
        color: '#22c55e',
        data: nets.map(v => ({ value: v, itemStyle: { color: v >= 0 ? '#22c55e' : '#ef4444' } })),
        barMaxWidth: 18,
        markLine: spotLabel ? {
          symbol: ['none', 'none'],
          silent: true,
          data: [{ xAxis: spotLabel, lineStyle: { color: '#38bdf8', type: 'dotted', width: 2 }, label: { formatter: `现价 ≈ $${Math.round(spot).toLocaleString()}`, color: '#38bdf8', fontSize: 10 } }]
        } : undefined
      },
      {
        name: 'Deribit 当前未平仓量',
        type: 'line',
        yAxisIndex: 1,
        data: ois,
        symbol: 'circle',
        symbolSize: 4,
        lineStyle: { width: 1.5, color: '#a78bfa' },
        itemStyle: { color: '#a78bfa' }
      }
    ]
  }, true);
}

function describeZonePeak(z) {
  if (z.peakPrice == null) {
    return z.peakOpenEnded === 'up' ? '币价越高越好' : (z.peakOpenEnded === 'down' ? '币价越低越好' : '--');
  }
  const p = `$${Number(z.peakPrice).toLocaleString()}`;
  return z.peakOpenEnded === 'up' ? `≥ ${p}` : (z.peakOpenEnded === 'down' ? `≤ ${p}` : p);
}

function renderInsightZones(sm, spot) {
  const el = document.getElementById('insight-zones');
  if (!el) return;
  if (!sm.targetZones.length) {
    el.innerHTML = '<div class="insight-note">该到期日暂无 ≥ $30M 的同到期日大额结构。</div>';
    return;
  }
  el.innerHTML = sm.targetZones.map(z => {
    const ranges = (z.profitRanges || []).map(r => {
      if (r.lo == null && r.hi == null) return '全区间';
      if (r.lo == null) return `≤ $${Number(r.hi).toLocaleString()}`;
      if (r.hi == null) return `≥ $${Number(r.lo).toLocaleString()}`;
      return `$${Number(r.lo).toLocaleString()} ~ $${Number(r.hi).toLocaleString()}`;
    }).join('，') || '无盈利区间';
    const dist = z.peakPrice && spot ? ` <span class="horizon-share">(较现价 ${z.peakPrice >= spot ? '+' : ''}${(((z.peakPrice - spot) / spot) * 100).toFixed(1)}%)</span>` : '';
    const legs = z.legs.map(l => {
      const parts = l.instrument.split('-');
      return `<span class="${l.direction === 'buy' ? 'leg-side-buy' : 'leg-side-sell'}">${l.direction === 'buy' ? '+' : '−'}${fmtK(l.amount)} ${fmtStrike(Number(parts[2]))}${parts[3]}</span>`;
    }).join(' ');
    const when = z.firstTs === z.lastTs ? formatUTC8(z.firstTs, false).slice(5) : `${formatUTC8(z.firstTs, false).slice(5, 10)} ~ ${formatUTC8(z.lastTs, false).slice(5, 10)}`;
    return `
      <div class="insight-zone">
        <div class="insight-zone-head">
          <strong>${escapeHtml(z.strategyNameZh)}</strong>
          <span class="insight-zone-usd">${fmtUsdCompact(z.notionalUSD)} · ${z.count} 组</span>
        </div>
        <div class="insight-zone-row">最佳价位 <strong>${describeZonePeak(z)}</strong>${dist}</div>
        <div class="insight-zone-row">到期盈利区间 ${ranges}</div>
        <div class="insight-zone-row insight-zone-legs">${legs} <span class="horizon-share">· ${escapeHtml(z.familyLabel || '')} · ${when}</span></div>
      </div>
    `;
  }).join('');
}

function renderInsightWalls(sm, spot) {
  const el = document.getElementById('insight-walls');
  if (!el) return;
  const rows = [];
  for (const w of sm.flowWalls) {
    const side = w.net >= 0 ? '主动净买入' : '主动净卖出';
    rows.push(`<div class="insight-wall"><span class="insight-wall-k">${fmtStrike(w.strike)} ${w.type === 'C' ? 'Call' : 'Put'}</span><span class="${w.net >= 0 ? 'text-pos' : 'text-neg'}">${side} ${Math.abs(w.net).toLocaleString()} 张</span><span class="horizon-share">OI ${Number(w.oi || 0).toLocaleString()}</span></div>`);
  }
  for (const w of sm.oiWalls) {
    const where = w.type === 'C' ? '现价上方 Call 未平仓' : '现价下方 Put 未平仓';
    rows.push(`<div class="insight-wall"><span class="insight-wall-k">${fmtStrike(w.strike)} ${w.type === 'C' ? 'Call' : 'Put'}</span><span>${where}</span><span class="horizon-share">${Number(w.oi).toLocaleString()} 张</span></div>`);
  }
  el.innerHTML = rows.join('') || '<div class="insight-note">暂无</div>';
}

// ---- C. 聪明钱命中率 ----
function renderInsightSmart() {
  const sm = blockInsightData?.smartMoney;
  if (!sm) return;
  const pct = v => (v == null ? '--' : `${Math.round(v * 100)}%`);
  const num = (v, unit) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v.toFixed(unit === 'bp' ? 0 : 2)}${unit === 'bp' ? ' bp' : ' vp'}`);
  const unitOf = metric => (metric === 'totalBps' ? 'bp' : 'vp');
  const SIGNAL = {
    positive: ['显著为正', 'text-pos'],
    negative: ['显著为负', 'text-neg'],
    not_significant: ['不显著', ''],
    insufficient: ['样本不足', 'horizon-muted']
  };
  const cell = (st, unit) => {
    if (!st || st.mean == null) return '<span class="horizon-muted">--</span>';
    const cls = st.t >= 2 ? 'text-pos' : (st.t <= -2 ? 'text-neg' : '');
    return `<span class="${cls}">${num(st.mean, unit)}</span><span class="horizon-range">t=${st.t == null ? '--' : st.t.toFixed(2)} · ${st.days} 天 / ${st.n} 笔</span>`;
  };
  const families = sm.families || [];
  const significant = families.filter(f => f.signal === 'positive' || f.signal === 'negative').length;
  const elKpis = document.getElementById('insight-smart-kpis');
  if (elKpis) {
    const cov = sm.markoutCoverage || {};
    elKpis.innerHTML = `
      <div class="insight-kpi"><span class="stat-label">已登记结构</span><span class="stat-val">${sm.tracked}</span><span class="stat-sub">已结算 ${sm.settled} · 未结算 ${sm.open}</span></div>
      <div class="insight-kpi"><span class="stat-label">markout 覆盖</span><span class="stat-val">${cov.d7 ?? '--'}</span><span class="stat-sub">+7 天已估值 · +1 天 ${cov.d1 ?? '--'}</span></div>
      <div class="insight-kpi"><span class="stat-label">显著家族</span><span class="stat-val">${significant} / ${families.length}</span><span class="stat-sub" title="${escapeHtml(sm.signalRule || '')}">7 天 markout 按日聚类 |t| ≥ 2</span></div>
      <div class="insight-kpi"><span class="stat-label">到期总命中率</span><span class="stat-val">${pct(sm.overallHitRate)}</span><span class="stat-sub">仅供参考：胜率不代表预期收益</span></div>
    `;
  }
  const elFam = document.getElementById('insight-family-body');
  if (elFam) {
    elFam.innerHTML = families.map(f => {
      const m = f.markout || {};
      const unit = unitOf(m.primaryMetric);
      const d7 = (m.horizons && m.horizons.d7) || {};
      const sig = SIGNAL[f.signal] || SIGNAL.insufficient;
      const split = d7.totalBps && d7.totalBps.mean != null
        ? `总 ${num(d7.totalBps.mean, 'bp')}<span class="horizon-range">波动部分 ${num(d7.volPoints && d7.volPoints.mean, 'vp')}</span>`
        : '<span class="horizon-muted">--</span>';
      return `
        <tr>
          <td><strong>${escapeHtml(f.label)}</strong></td>
          <td>${unit === 'bp' ? '总盈亏 (bp)' : '波动率点 (vp)'}</td>
          <td>${cell(m.horizons && m.horizons.d1 && m.horizons.d1.primary, unit)}</td>
          <td>${cell(d7.primary, unit)}</td>
          <td>${split}</td>
          <td>${pct(f.hitRate)}<span class="horizon-range">已结算 ${f.finals}</span></td>
          <td><strong class="${sig[1]}">${sig[0]}</strong></td>
        </tr>
      `;
    }).join('');
  }
  const elRecent = document.getElementById('insight-recent-body');
  if (elRecent) {
    elRecent.innerHTML = sm.recent.map(r => {
      const legs = (r.legs || []).map(l => {
        const parts = l.instrument.split('-');
        return `${l.direction === 'buy' ? '+' : '−'}${fmtStrike(Number(parts[2]))}${parts[3]}`;
      }).join(' ');
      const pnl = r.pnlBtc == null ? '<span class="horizon-muted">--</span>' : `<span class="${r.pnlBtc >= 0 ? 'text-pos' : 'text-neg'}">${r.pnlBtc >= 0 ? '+' : ''}${r.pnlBtc.toFixed(2)}</span>`;
      const status = r.settled ? '已结算' : (r.markedAt ? `盯市 ${formatUTC8(r.markedAt, false).slice(5, 10)}` : '待盯市');
      const m7 = r.markout7d;
      const mk = m7
        ? `<span class="${m7.totalBps >= 0 ? 'text-pos' : 'text-neg'}">${num(m7.totalBps, 'bp')}</span><span class="horizon-range">波动 ${num(m7.volPoints, 'vp')}</span>`
        : '<span class="horizon-muted">未到期限</span>';
      return `
        <tr>
          <td>${formatUTC8(r.ts, false)}</td>
          <td>${escapeHtml(r.strategyNameZh)}${r.hedged ? ' <span class="horizon-range">含期货对冲</span>' : ''}<span class="horizon-range">${escapeHtml(legs)}</span></td>
          <td>${escapeHtml(r.expiry || '--')}</td>
          <td>${fmtUsdCompact(r.notionalUSD)}</td>
          <td>${escapeHtml(r.familyLabel || '')}</td>
          <td>${pnl}</td>
          <td>${status}</td>
          <td>${mk}</td>
        </tr>
      `;
    }).join('') || '<tr><td colspan="8" class="text-center">暂无登记</td></tr>';
  }
}

(function wireBlockInsight() {
  const btnEnter = document.getElementById('btn-enter-block-insight');
  const btnBack = document.getElementById('btn-back-block-trades');
  if (btnEnter) btnEnter.addEventListener('click', () => switchView('view-block-insight'));
  if (btnBack) btnBack.addEventListener('click', () => switchView('view-block-trades'));
  document.querySelectorAll('#insight-weeks-switch .switch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      insightWeeks = Number(btn.dataset.weeks) || 4;
      document.querySelectorAll('#insight-weeks-switch .switch-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderInsightFlows();
    });
  });
  document.querySelectorAll('#insight-type-switch .switch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      insightType = btn.dataset.type === 'P' ? 'P' : 'C';
      document.querySelectorAll('#insight-type-switch .switch-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderInsightStrikes();
    });
  });
  const elChips = document.getElementById('insight-expiry-chips');
  if (elChips) {
    elChips.addEventListener('click', e => {
      const chip = e.target.closest('.insight-chip');
      if (!chip || chip.classList.contains('active')) return;
      elChips.querySelectorAll('.insight-chip').forEach(c => c.classList.toggle('active', c === chip));
      loadBlockInsight(chip.dataset.expiry);
    });
  }
})();

// Event Listeners
btnRefresh.addEventListener('click', () => {
  loadMarketData(true);
});

thresholdSelect.addEventListener('change', () => {
  icebergCurrentPage = 1;
  whaleCurrentPage = 1;
  loadMarketData(false);
});

if (timeRangeSelect) {
  timeRangeSelect.addEventListener('change', () => {
    icebergCurrentPage = 1;
    whaleCurrentPage = 1;
    loadMarketData(false);
  });
}

// Module 3: Iceberg sort switch (latest execution / cumulative notional)
document.querySelectorAll('#iceberg-sort-switch .switch-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.sort === 'notional' ? 'notional' : 'latest';
    if (mode === icebergSortMode) return;
    icebergSortMode = mode;
    document.querySelectorAll('#iceberg-sort-switch .switch-btn').forEach(b => b.classList.toggle('active', b === btn));
    icebergCurrentPage = 1;
    renderIcebergsList(sortIcebergClusters(currentMarketData?.blockTrades?.icebergClusters || []));
  });
});

// Module 3: Block Trades Pagination Button Listeners
if (btnIcebergsPrev) {
  btnIcebergsPrev.addEventListener('click', () => {
    if (icebergCurrentPage > 1) {
      icebergCurrentPage--;
      renderIcebergsList(currentMarketData?.blockTrades?.icebergClusters || []);
    }
  });
}

if (btnIcebergsNext) {
  btnIcebergsNext.addEventListener('click', () => {
    const clusters = currentMarketData?.blockTrades?.icebergClusters || [];
    const totalPages = Math.max(1, Math.ceil(clusters.length / BLOCK_PAGE_SIZE));
    if (icebergCurrentPage < totalPages) {
      icebergCurrentPage++;
      renderIcebergsList(clusters);
    }
  });
}

if (btnSinglesPrev) {
  btnSinglesPrev.addEventListener('click', () => {
    if (whaleCurrentPage > 1) {
      whaleCurrentPage--;
      renderWhaleSinglesList(currentMarketData?.blockTrades?.whaleBlocks || []);
    }
  });
}

if (btnSinglesNext) {
  btnSinglesNext.addEventListener('click', () => {
    const blocks = currentMarketData?.blockTrades?.whaleBlocks || [];
    const totalPages = Math.max(1, Math.ceil(blocks.length / BLOCK_PAGE_SIZE));
    if (whaleCurrentPage < totalPages) {
      whaleCurrentPage++;
      renderWhaleSinglesList(blocks);
    }
  });
}

btnGexFocused.addEventListener('click', () => {
  currentGexMode = 'focused';
  btnGexFocused.classList.add('active');
  btnGexAll.classList.remove('active');
  if (currentMarketData) renderGex(currentMarketData.gex);
});

btnGexAll.addEventListener('click', () => {
  currentGexMode = 'all';
  btnGexAll.classList.add('active');
  btnGexFocused.classList.remove('active');
  if (currentMarketData) renderGex(currentMarketData.gex);
});

btnTabIcebergs.addEventListener('click', () => {
  currentBlockTab = 'icebergs';
  btnTabIcebergs.classList.add('active');
  btnTabSingles.classList.remove('active');
  contentIcebergs.classList.remove('hidden');
  contentSingles.classList.add('hidden');
});

btnTabSingles.addEventListener('click', () => {
  currentBlockTab = 'singles';
  btnTabSingles.classList.add('active');
  btnTabIcebergs.classList.remove('active');
  contentSingles.classList.remove('hidden');
  contentIcebergs.classList.add('hidden');
});

// Auto-refresh while the page is visible: every 30 s on views that render market-data,
// every 2 min elsewhere (header price / sync status only); catch up as soon as it is shown again.
const MARKET_DATA_VIEWS = ['view-options', 'view-block-trades', 'view-term-premium', 'view-all'];
let lastMarketDataPollAt = Date.now();
setInterval(() => {
  if (document.hidden) return;
  const interval = MARKET_DATA_VIEWS.includes(currentActiveView) ? 30000 : 120000;
  if (Date.now() - lastMarketDataPollAt < interval - 1000) return;
  lastMarketDataPollAt = Date.now();
  loadMarketData(false);
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) loadMarketData(false);
});

// ============================================================================
// Macro & On-Chain Cost Chart Controller
// ============================================================================

let rawMacroData = null;
let macroChartInstance = null; // 利率图实例，保留给既有的"是否已渲染"判断
// 宏观数据集拆成三张图，每张只回答一个问题、最多两根常显纵轴。
// series 是 renderMacroChart 里 datasets 数组的下标；axes 第一项在左，其余在右。
const macroCharts = {};
const MACRO_CHART_DEFS = [
  { key: 'rates', canvas: 'macro-chart-canvas', series: [2, 3, 4], axes: ['yYield', 'ySpread'], hidden: [], autoAxes: [] },
  { key: 'liq', canvas: 'macro-liq-canvas', series: [0, 7, 8], axes: ['yUSD', 'yLiquidity'], hidden: [], autoAxes: [] },
  { key: 'mstr', canvas: 'mstr-chart-canvas', series: [0, 1, 6, 5], axes: ['yUSD', 'yMNAV', 'yVelocity'], hidden: [5], autoAxes: ['yVelocity'] }
];
let currentMacroTimeframe = '1y';

// DOM Elements
const elMacroBtcVal = document.getElementById('macro-btc-val');
const elMacroMstrVal = document.getElementById('macro-mstr-val');
const elMacroMstrMult = document.getElementById('macro-mstr-mult');
const elMacroMstrSub = document.getElementById('macro-mstr-sub');
const elMacro1yVal = document.getElementById('macro-1y-val');
const elMacro1yChip = document.getElementById('macro-1y-chip');
const elMacro1ySub = document.getElementById('macro-1y-sub');
const elMacro10yVal = document.getElementById('macro-10y-val');
const elMacro10yChip = document.getElementById('macro-10y-chip');
const elMacro10ySub = document.getElementById('macro-10y-sub');
const elMacroSpreadVal = document.getElementById('macro-spread-val');
const elMacroSpreadBadge = document.getElementById('macro-spread-badge');
const elMacroSpreadSub = document.getElementById('macro-spread-sub');
const elMacroVelocityVal = document.getElementById('macro-velocity-val');
const elMacroVelocityChip = document.getElementById('macro-velocity-chip');
const elMacroVelocitySub = document.getElementById('macro-velocity-sub');
const elMacroMnavVal = document.getElementById('macro-mnav-val');
const elMacroMnavChip = document.getElementById('macro-mnav-chip');
const elMacroMnavSub = document.getElementById('macro-mnav-sub');
const elMacroNetliqVal = document.getElementById('macro-netliq-val');
const elMacroNetliqChip = document.getElementById('macro-netliq-chip');
const elMacroNetliqSub = document.getElementById('macro-netliq-sub');

/**
 * Load Macro Chart Data from API
 */
async function loadMacroData() {
  try {
    const url = '/api/macro-chart';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || 'Failed to load macro data');
    dhUpdate('macro', json.dataHealth);

    rawMacroData = json;
    renderMacroSummary(json.summary);
    renderMacroChart();
  } catch (err) {
    dhFail('macro', err);
    console.error('[MacroChart] Error loading macro data:', err);
    const el = document.getElementById('macro-freshness');
    if (el) {
      el.textContent = `接口请求失败 (${err.message})，显示的是上一次加载的数据`;
      el.classList.add('is-stale');
    }
  }
}

// 超过 30 分钟未重建，或有数据源失败/沿用缓存时标黄提示
const DATA_STALE_MS = 30 * 60 * 1000;

function describeFreshness(summary) {
  const updated = Date.parse(summary?.updatedAt);
  if (!updated) return { text: '更新时间未知', stale: true };
  const ageMin = Math.max(0, Math.round((Date.now() - updated) / 60000));
  const ageText = ageMin < 1 ? '刚刚' : ageMin < 60 ? `${ageMin} 分钟前` : `${(ageMin / 60).toFixed(1)} 小时前`;
  const time = new Date(updated).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const sources = summary.sources || {};
  const failed = Object.keys(sources).filter(k => sources[k] === 'failed');
  const fallback = Object.keys(sources).filter(k => sources[k] === 'fallback');
  const backup = Object.keys(sources).filter(k => sources[k] === 'backup');
  let health = '数据源正常';
  if (failed.length) health = `${failed.join(' / ')} 不可用`;
  else if (fallback.length) health = `${fallback.join(' / ')} 沿用上一版`;
  else if (backup.length) health = `${backup.join(' / ')} 改用官方备用源`;
  return {
    text: `更新于 ${time} (${ageText}) · ${health}`,
    stale: Date.now() - updated > DATA_STALE_MS || failed.length > 0 || fallback.length > 0 || backup.length > 0
  };
}

const MACRO_LEG_SOURCE_LABEL = {
  treasury: '财政部', nyfed: '纽约联储', h41: '美联储 H.4.1', snapshot: '上一版快照'
};

/** 某条宏观腿真实的最新观测日（图上之后的点是前值顶替）+ 非 FRED 来源说明，如「截至 11-17 · 财政部补」 */
function macroLegAsOf(summary, field) {
  const asOf = summary?.seriesAsOf?.[field];
  if (!asOf) return '';
  let text = `截至 ${asOf.slice(5)}`;
  const src = summary?.seriesSource?.[field] || '';
  const parts = src.split('+');
  if (parts[0] === 'fred' && parts[1]) text += ` · ${MACRO_LEG_SOURCE_LABEL[parts[1]] || parts[1]}补`;
  else if (parts[0] && parts[0] !== 'fred') text += ` · ${parts.map(p => MACRO_LEG_SOURCE_LABEL[p] || p).join('+')}`;
  return text;
}

function renderFreshness(elId, summary) {
  const el = document.getElementById(elId);
  if (!el) return;
  const f = describeFreshness(summary);
  el.textContent = f.text;
  el.classList.toggle('is-stale', f.stale);
}

function classifyMacroCurveRegime(chg1yBp, chg10yBp) {
  if (!Number.isFinite(chg1yBp) || !Number.isFinite(chg10yBp)) return null;
  const c1 = Number(chg1yBp.toFixed(1));
  const c10 = Number(chg10yBp.toFixed(1));
  const chgSpreadBp = Number((c10 - c1).toFixed(1));
  if ((Math.abs(c1) < 3 && Math.abs(c10) < 3) ||
      (Math.abs(chgSpreadBp) < 2 && Math.abs(c1) < 4 && Math.abs(c10) < 4)) {
    return {
      code: 'flat', label: '窄幅钝化', shortLabel: '钝化', tone: 'neutral',
      driver: '短长端变动不足3bp · 曲线横盘', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
    };
  }
  const steepening = chgSpreadBp > 0;
  if (Math.abs(c1) >= 3 && Math.abs(c10) >= 3 && Math.sign(c1) !== Math.sign(c10)) {
    return steepening
      ? {
          code: 'twist_steepener', label: '扭曲走陡', shortLabel: '扭陡', tone: 'warn',
          driver: '短跌长涨 · 降息预期叠加长端期限溢价上行', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
        }
      : {
          code: 'twist_flattener', label: '扭曲走平', shortLabel: '扭平', tone: 'negative',
          driver: '短涨长跌 · 短端偏鹰收紧叠加长端避险买盘', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
        };
  }
  const avg = (c1 + c10) / 2;
  if (avg < 0 && steepening) {
    return {
      code: 'bull_steepener', label: '牛陡', shortLabel: '牛陡', tone: 'positive',
      driver: '短端领跌 · 降息宽松定价驱动修复', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
    };
  }
  if (avg >= 0 && steepening) {
    return {
      code: 'bear_steepener', label: '熊陡', shortLabel: '熊陡', tone: 'negative',
      driver: '长端领涨 · 期限溢价/财政供给施压久期', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
    };
  }
  if (avg < 0 && !steepening) {
    return {
      code: 'bull_flattener', label: '牛平', shortLabel: '牛平', tone: 'warn',
      driver: '长端领跌 · 增长放缓担忧或久期避险', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
    };
  }
  return {
    code: 'bear_flattener', label: '熊平', shortLabel: '熊平', tone: 'negative',
    driver: '短端领涨 · 联储鹰派定价收紧流动性', chg1yBp: c1, chg10yBp: c10, chgSpreadBp
  };
}

function resolveMacroCurveRegimes(summary) {
  if (summary && summary.curveRegimes && Object.keys(summary.curveRegimes).length) {
    return summary.curveRegimes;
  }
  const valid = (rawMacroData?.points || []).filter(p =>
    p && Number.isFinite(p.us1y) && Number.isFinite(p.us10y)
  );
  if (valid.length < 2) return {};
  const cur = valid[valid.length - 1];
  const windows = [
    ['7d', 7, '1W'],
    ['20d', 20, '20D'],
    ['3m', 90, '3M'],
    ['6m', 180, '6M'],
    ['1y', 365, '1Y'],
    ['3y', 1095, '3Y'],
    ['all', null, 'ALL']
  ];
  const out = {};
  for (const [key, days, windowLabel] of windows) {
    const idx = days == null ? 0 : Math.max(0, valid.length - 1 - days);
    const base = valid[idx];
    if (!base || base.date === cur.date) continue;
    const reg = classifyMacroCurveRegime((cur.us1y - base.us1y) * 100, (cur.us10y - base.us10y) * 100);
    if (reg) out[key] = { ...reg, windowKey: key, windowLabel, fromDate: base.date, toDate: cur.date };
  }
  return out;
}

/**
 * Render Macro Summary Top Cards
 */
function renderMacroSummary(summary) {
  if (!summary) return;
  renderFreshness('macro-freshness', summary);

  if (elMacroBtcVal && summary.currentBtc) {
    elMacroBtcVal.textContent = `$${Math.round(summary.currentBtc).toLocaleString()}`;
  }

  if (elMacroMstrVal && summary.currentMstrCost) {
    elMacroMstrVal.textContent = `$${Math.round(summary.currentMstrCost).toLocaleString()}`;
  }

  if (elMacroMstrMult && summary.mstrProfitMultiplier) {
    const pnlPct = ((summary.mstrProfitMultiplier - 1) * 100).toFixed(1);
    const isGain = summary.mstrProfitMultiplier >= 1;
    elMacroMstrMult.textContent = `${summary.mstrProfitMultiplier}x (${isGain ? '+' : ''}${pnlPct}%)`;
    elMacroMstrMult.className = `mm-chip ${isGain ? 'chip-positive' : 'chip-negative'}`;
  }

  if (elMacroMstrSub && summary.mstrCostSource) {
    const sourceName = {
      sec: '第三方历史整理（附 SEC 链接）',
      bitcointreasuries: 'BitcoinTreasuries 汇总',
      coinglass: 'Coinglass 汇总（未与官方公告对账）'
    }[summary.mstrCostSource] || summary.mstrCostSource;
    elMacroMstrSub.textContent = `${sourceName} · 截至 ${summary.mstrCostAsOf}`;
  }

  const curveRegimes = resolveMacroCurveRegimes(summary);
  const r20 = curveRegimes['20d'] || summary.curveRegime20d || null;
  const r7 = curveRegimes['7d'] || summary.curveRegime7d || null;
  const tfKey = currentMacroTimeframe || '1y';
  const tfLabel = { '3m': '3M', '6m': '6M', '1y': '1Y', '3y': '3Y', 'all': '全周期' }[tfKey] || tfKey.toUpperCase();
  const rTf = curveRegimes[tfKey] || null;
  const fmtBp = v => (v == null || !Number.isFinite(v) ? '--' : `${v >= 0 ? '+' : ''}${Math.round(v)}bp`);

  if (elMacro1yVal && summary.current1y !== null) {
    elMacro1yVal.textContent = `${summary.current1y.toFixed(2)}%`;
  }
  if (elMacro1yChip) {
    if (r20 && Number.isFinite(r20.chg1yBp)) {
      elMacro1yChip.textContent = `20D ${fmtBp(r20.chg1yBp)}`;
      elMacro1yChip.className = `mm-chip ${r20.chg1yBp <= -3 ? 'chip-positive' : r20.chg1yBp >= 3 ? 'chip-negative' : ''}`;
    } else {
      elMacro1yChip.textContent = '--';
      elMacro1yChip.className = 'mm-chip';
    }
  }
  if (elMacro1ySub) {
    // 截至日放在前面：副标题单行省略，排在末尾会被截掉
    const parts = [macroLegAsOf(summary, 'us1y') || '短端政策利率锚'];
    if (r7) parts.push(`1W ${fmtBp(r7.chg1yBp)}`);
    if (rTf) parts.push(`${tfLabel} ${fmtBp(rTf.chg1yBp)}`);
    elMacro1ySub.textContent = parts.join(' · ');
    elMacro1ySub.title = elMacro1ySub.textContent;
  }

  if (elMacro10yVal && summary.current10y !== null) {
    elMacro10yVal.textContent = `${summary.current10y.toFixed(2)}%`;
  }
  if (elMacro10yChip) {
    if (r20 && Number.isFinite(r20.chg10yBp)) {
      elMacro10yChip.textContent = `20D ${fmtBp(r20.chg10yBp)}`;
      elMacro10yChip.className = `mm-chip ${r20.chg10yBp <= -3 ? 'chip-positive' : r20.chg10yBp >= 3 ? 'chip-negative' : ''}`;
    } else {
      elMacro10yChip.textContent = '--';
      elMacro10yChip.className = 'mm-chip';
    }
  }
  if (elMacro10ySub) {
    const parts = [macroLegAsOf(summary, 'us10y') || '全球久期定价锚'];
    if (r7) parts.push(`1W ${fmtBp(r7.chg10yBp)}`);
    if (rTf) parts.push(`${tfLabel} ${fmtBp(rTf.chg10yBp)}`);
    elMacro10ySub.textContent = parts.join(' · ');
    elMacro10ySub.title = elMacro10ySub.textContent;
  }

  if (elMacroSpreadVal && summary.currentSpread !== null) {
    const sign = summary.currentSpread >= 0 ? '+' : '';
    elMacroSpreadVal.textContent = `${sign}${summary.currentSpread.toFixed(2)}%`;
    elMacroSpreadVal.className = `mm-val ${summary.currentSpread >= 0 ? 'text-green' : 'text-rose'}`;
  }

  const levelTag = summary.isCurveInverted ? '倒挂' : '正利差';
  if (elMacroSpreadBadge) {
    if (r20) {
      elMacroSpreadBadge.textContent = `${levelTag} · 20D ${r20.label} (${fmtBp(r20.chgSpreadBp)})`;
      const toneClass = r20.tone === 'positive'
        ? 'chip-positive'
        : (r20.tone === 'negative' || summary.isCurveInverted ? 'chip-negative' : '');
      elMacroSpreadBadge.className = `mm-chip ${toneClass}`;
    } else if (summary.isCurveInverted) {
      elMacroSpreadBadge.textContent = '曲线倒挂 (衰退警报)';
      elMacroSpreadBadge.className = 'mm-chip chip-negative';
    } else {
      elMacroSpreadBadge.textContent = '正利差';
      elMacroSpreadBadge.className = 'mm-chip chip-positive';
    }
  }

  if (elMacroSpreadSub && summary.currentSpread !== null) {
    if (r20) {
      const segs = [`20D ${r20.driver} (1Y ${fmtBp(r20.chg1yBp)} / 10Y ${fmtBp(r20.chg10yBp)})`];
      if (r7) segs.push(`1W ${r7.shortLabel} ${fmtBp(r7.chgSpreadBp)}`);
      if (rTf) segs.push(`${tfLabel}窗口: ${rTf.label} ${fmtBp(rTf.chgSpreadBp)}`);
      elMacroSpreadSub.textContent = segs.join(' · ');
    } else if (summary.isCurveInverted) {
      elMacroSpreadSub.textContent = `10Y-1Y 倒挂 ${Math.abs(summary.currentSpread).toFixed(2)}%（短期流动性偏紧）`;
    } else {
      elMacroSpreadSub.textContent = `10Y-1Y 正利差 +${summary.currentSpread.toFixed(2)}%`;
    }
  }

  const vel = summary.currentMstrVelocity30d || 0;
  const issuance = summary.dailyIssuanceBtc || 450;
  const issuanceRatio = summary.velocityToIssuance ?? vel / issuance;

  if (elMacroVelocityVal) {
    const sign = vel > 0 ? '+' : '';
    elMacroVelocityVal.textContent = `${sign}${vel.toLocaleString()} BTC/d`;
    elMacroVelocityVal.className = `mm-val ${vel < 0 ? 'text-rose' : 'text-fuchsia'}`;
  }

  // 以矿工日产量为参照：>1× 即吸收量超过全网新增供给
  if (elMacroVelocityChip) {
    elMacroVelocityChip.textContent = `${issuanceRatio.toFixed(2)}× 日产量`;
    elMacroVelocityChip.className = `mm-chip ${vel < 0 ? 'chip-negative' : issuanceRatio >= 1 ? 'chip-positive' : ''}`;
  }

  if (elMacroVelocitySub) {
    const range = `峰值 +${Math.round(summary.peakVelocity30d || 0).toLocaleString()} / 谷值 ${Math.round(summary.troughVelocity30d || 0).toLocaleString()} BTC/d`;
    let state;
    if (vel < 0) {
      state = `净减持 (近30天日均 ${vel.toLocaleString()} BTC)`;
    } else if (issuanceRatio >= 1) {
      state = `吸收量超过矿工日产量 ${issuance} BTC (供给冲击)`;
    } else if (vel > 0) {
      state = `净增持，约占日产量 ${(issuanceRatio * 100).toFixed(0)}%`;
    } else {
      state = `近30天持仓无变化`;
    }
    elMacroVelocitySub.textContent = `${state} · ${range}`;
  }

  // Render MSTR mNAV
  if (elMacroMnavVal && summary.currentMnav !== null && summary.currentMnav !== undefined) {
    elMacroMnavVal.textContent = `${summary.currentMnav.toFixed(2)}×${summary.mnavEstimated ? ' 估' : ''}`;
  }

  if (elMacroMnavChip && summary.currentMnav !== null && summary.currentMnav !== undefined) {
    const diff = summary.currentMnav - 1;
    const diffPct = (Math.abs(diff) * 100).toFixed(1);
    if (diff > 0.005) {
      elMacroMnavChip.textContent = `溢价 +${diffPct}%`;
      elMacroMnavChip.className = 'mm-chip chip-positive';
    } else if (diff < -0.005) {
      elMacroMnavChip.textContent = `折价 -${diffPct}%`;
      elMacroMnavChip.className = 'mm-chip chip-negative';
    } else {
      elMacroMnavChip.textContent = `平价 1.00×`;
      elMacroMnavChip.className = 'mm-chip';
    }
  }

  if (elMacroMnavSub && summary.minMnav !== null && summary.maxMnav !== null) {
    let sub = `旧口径历史/模型估算；不可与当前官方 mNAV 直接比较 · 历史全域: ${summary.minMnav.toFixed(2)}× ~ ${summary.maxMnav.toFixed(2)}×`;
    if (summary.mnavEstimated && summary.mnavAnchorDate) {
      const basis = summary.mnavBasis === 'ev' ? '含固定债权' : '纯股权口径';
      sub = `${summary.mnavAnchorDate} 后为股价外推估算 (${basis}，含增发稀释) · ${sub}`;
    }
    elMacroMnavSub.textContent = sub;
  }

  // 8. FED Net Liquidity (WALCL - TGA - RRP)
  if (elMacroNetliqVal && summary.currentFedNetLiquidity !== null && summary.currentFedNetLiquidity !== undefined) {
    elMacroNetliqVal.textContent = `$${summary.currentFedNetLiquidity.toFixed(2)}T`;
  }
  if (elMacroNetliqChip && summary.currentFedNetLiquidity !== null && summary.currentFedNetLiquidity !== undefined) {
    const diff20d = summary.fedNetLiqChange20d;
    const isExp = diff20d !== null ? diff20d >= 0 : (summary.currentFedNetLiquidity >= (summary.currentFedNetLiqSma20 || summary.currentFedNetLiquidity));
    const diffB = diff20d !== null ? Math.round(Math.abs(diff20d) * 1000) : 0;
    // 20 日变化不足存量的 0.5% 视为持平：周频数据的常规波动，不贴"扩张/紧缩"标签
    const level = summary.currentFedNetLiquidity;
    if (diff20d !== null && level > 0 && Math.abs(diff20d) / level < 0.005) {
      elMacroNetliqChip.textContent = `20D 持平 ${diff20d >= 0 ? '+' : '-'}$${diffB}B`;
      elMacroNetliqChip.className = 'mm-chip';
    } else if (isExp) {
      elMacroNetliqChip.textContent = `20D 扩张 +$${diffB}B`;
      elMacroNetliqChip.className = 'mm-chip chip-positive';
    } else {
      elMacroNetliqChip.textContent = `20D 紧缩 -$${diffB}B`;
      elMacroNetliqChip.className = 'mm-chip chip-negative';
    }
  }
  if (elMacroNetliqSub && summary.currentFedWalcl !== null && summary.currentFedTga !== null && summary.currentFedRrp !== null) {
    const rrpStr = summary.currentFedRrp < 0.01 ? `$${(summary.currentFedRrp * 1000).toFixed(1)}B` : `$${summary.currentFedRrp.toFixed(2)}T`;
    const rrpGone = summary.currentFedRrp < 0.01; // < $10B：RRP 项已不起作用
    // 周频腿（WALCL/TGA）取较早的截至日；RRP 日频单列
    const asOfMap = summary.seriesAsOf || {};
    const weeklyField = (asOfMap.fedTga && (!asOfMap.fedWalcl || asOfMap.fedTga < asOfMap.fedWalcl)) ? 'fedTga' : 'fedWalcl';
    const weekly = macroLegAsOf(summary, weeklyField);
    const rrpAsOf = macroLegAsOf(summary, 'fedRrp');
    const asOfText = weekly ? `WALCL/TGA ${weekly}${rrpAsOf ? ` · RRP ${rrpAsOf}` : ''} · ` : '';
    elMacroNetliqSub.textContent = `${asOfText}WALCL $${summary.currentFedWalcl.toFixed(2)}T - TGA $${summary.currentFedTga.toFixed(2)}T - RRP ${rrpStr}${rrpGone ? ' · RRP 已近零，现实际为 WALCL − TGA' : ''}`;
    elMacroNetliqSub.title = elMacroNetliqSub.textContent;
  }
  renderMacroClaims(summary);
  lastMacroSummaryForMstr = summary;
  applyOfficialMstr();
}

/** 每张图上方的一句结论：只陈述读数与方向，不给操作建议。 */
function renderMacroClaims(summary) {
  const set = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };
  const bp = v => `${v >= 0 ? '+' : ''}${Math.round(v)}bp`;
  const r20 = summary.curveRegime20d || (summary.curveRegimes && summary.curveRegimes['20d']) || null;
  if (summary.currentSpread != null) {
    const level = `10Y − 1Y 利差 ${summary.currentSpread >= 0 ? '+' : ''}${summary.currentSpread.toFixed(2)}%（${summary.currentSpread < 0 ? '倒挂' : '正利差'}）`;
    set('macro-rates-claim', r20
      ? `${level}；近 20 天${r20.label}，利差 ${bp(r20.chgSpreadBp)}（1Y ${bp(r20.chg1yBp)} / 10Y ${bp(r20.chg10yBp)}）。`
      : `${level}。`);
  }
  if (summary.currentFedNetLiquidity != null) {
    const d = summary.fedNetLiqChange20d;
    let move = '';
    if (d != null) {
      const flat = Math.abs(d) / summary.currentFedNetLiquidity < 0.005;
      move = `，近 20 天${flat ? '基本持平' : (d >= 0 ? '扩张' : '收缩')}（${d >= 0 ? '+' : '-'}$${Math.round(Math.abs(d) * 1000)}B）`;
    }
    set('macro-liq-claim', `净流动性 $${summary.currentFedNetLiquidity.toFixed(2)}T${move}。两条线同图只为对照走势，不代表因果。`);
  }
}
window.addEventListener('mstr-official-updated', applyOfficialMstr);

/** MSTR 页的结论句：BTC 相对持仓均价的位置 + mNAV + 净增持速度。 */
function renderMstrClaim(cost, costSource, mnavText) {
  const summary = lastMacroSummaryForMstr;
  if (!summary || !summary.currentBtc || !cost) return;
  const gap = (summary.currentBtc / cost - 1) * 100;
  const vel = summary.currentMstrVelocity30d;
  const velText = vel == null ? '' : `；近 30 天日均${vel >= 0 ? '净增持' : '净减持'} ${Math.abs(vel).toLocaleString()} BTC`;
  const head = `BTC $${Math.round(summary.currentBtc).toLocaleString()} ${gap >= 0 ? '高于' : '低于'} Strategy 持仓均价 $${Math.round(cost).toLocaleString()}（${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%，${costSource}）`;
  const set = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };
  set('mstr-page-claim', `${head}${mnavText ? '；' + mnavText : ''}${velText}。持仓均价是成本参照，不是强平线。`);
  set('mstr-chart-claim', `${gap >= 0 ? 'BTC 在持仓均价之上' : 'BTC 已跌到持仓均价之下'}（${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%）。图中倍数线为旧 EV/BTC 口径，仅看历史走势。`);
}

/**
 * 官方披露可用时，成本与 mNAV 两张卡以官方口径为准 (账本就在本页下方，避免同页两个来源、两个数)。
 * 披露不可用时保持宏观数据集的第三方汇总值与旧口径估算，标签如实说明。
 */
let lastMacroSummaryForMstr = null;
function applyOfficialMstr() {
  const off = window.__mstrOfficial;
  const summary = lastMacroSummaryForMstr;
  const mnavLabel = document.querySelector('#card-metric-mnav .mm-label');
  if (!summary) return;
  const officialCost = off && Number.isFinite(off.averageCostUsd) && off.averageCostUsd > 0 ? off.averageCostUsd : null;
  const officialMnav = off && Number.isFinite(off.mnav) && off.mnav > 0 ? off.mnav : null;
  renderMstrClaim(
    officialCost || summary.currentMstrCost,
    officialCost ? '官方披露' : '第三方汇总',
    officialMnav ? `官方口径 mNAV ${officialMnav.toFixed(2)}×` : (summary.currentMnav != null ? `EV/BTC 旧口径 ${summary.currentMnav.toFixed(2)}×（估算）` : '')
  );
  if (!off) return;
  if (Number.isFinite(off.averageCostUsd) && off.averageCostUsd > 0) {
    if (elMacroMstrVal) elMacroMstrVal.textContent = `$${Math.round(off.averageCostUsd).toLocaleString()}`;
    if (elMacroMstrSub) elMacroMstrSub.textContent = `官方披露（${off.viaSec ? 'SEC 8-K' : 'strategy.com'}）· 持仓截至 ${off.holdingsAsOf || off.reportedOn || '--'}`;
    if (elMacroMstrMult && summary.currentBtc) {
      const mult = summary.currentBtc / off.averageCostUsd;
      elMacroMstrMult.textContent = `${mult.toFixed(2)}x (${mult >= 1 ? '+' : ''}${((mult - 1) * 100).toFixed(1)}%)`;
      elMacroMstrMult.className = `mm-chip ${mult >= 1 ? 'chip-positive' : 'chip-negative'}`;
    }
  }
  if (Number.isFinite(off.mnav) && off.mnav > 0 && elMacroMnavVal) {
    if (mnavLabel) mnavLabel.textContent = `mNAV（官方口径${off.mnavMethod ? ' ' + off.mnavMethod : ''}）`;
    elMacroMnavVal.textContent = `${off.mnav.toFixed(2)}× 估`;
    if (elMacroMnavChip) {
      const d = off.mnav - 1;
      elMacroMnavChip.textContent = Math.abs(d) <= 0.005 ? '平价 1.00×' : `${d > 0 ? '溢价 +' : '折价 -'}${(Math.abs(d) * 100).toFixed(1)}%`;
      elMacroMnavChip.className = `mm-chip ${d > 0.005 ? 'chip-positive' : (d < -0.005 ? 'chip-negative' : '')}`;
    }
    if (elMacroMnavSub) {
      const old = summary.currentMnav != null ? `现值 ${summary.currentMnav.toFixed(2)}×` : '现值不可用';
      elMacroMnavSub.textContent = `MSTR 价 ÷ Net BPS，按披露输入推算 · 图中曲线为旧 EV/BTC 口径（${old}），两口径不可比、不拼接`;
    }
  }
}
window.addEventListener('mstr-official-updated', applyOfficialMstr);

/**
 * Filter points by selected timeframe
 */
function getFilteredMacroPoints() {
  if (!rawMacroData || !rawMacroData.points) return [];
  const points = rawMacroData.points;
  switch (currentMacroTimeframe) {
    case '3m':
      return points.slice(-90);
    case '6m':
      return points.slice(-180);
    case '1y':
      return points.slice(-365);
    case '3y':
      return points.slice(-1095);
    case 'all':
    default:
      return points;
  }
}

/**
 * Render Macro Chart with Chart.js
 */
// 手机窄屏：5 根 Y 轴会把绘图区挤到不足三分之一。只保留左侧 USD 与右侧利率轴，
// 隐藏轴标题；被隐藏的轴仍参与缩放，数值可在点按提示里查看。
const MACRO_COMPACT_QUERY = window.matchMedia('(max-width: 768px)');

function applyMacroChartCompactLayout() {
  const compact = MACRO_COMPACT_QUERY.matches;
  MACRO_CHART_DEFS.forEach(def => {
    const chart = macroCharts[def.key];
    if (!chart) return;
    const scales = chart.options.scales;
    def.axes.forEach((id, k) => {
      if (!scales[id]) return;
      scales[id].title.display = !compact;
      // 手机窄屏只留前两根轴；第三根 (MSTR 净增持) 仍参与缩放，数值看点按提示
      if (k >= 2) scales[id].display = compact ? false : (def.autoAxes.includes(id) ? 'auto' : true);
    });
    scales.x.ticks.maxTicksLimit = compact ? 4 : 10;
    chart.update('none');
  });
}

function syncMacroLegends() {
  document.querySelectorAll('.macro-legend[data-chart]').forEach(group => {
    const chart = macroCharts[group.dataset.chart];
    if (!chart) return;
    group.querySelectorAll('.legend-pill').forEach(btn => {
      const visible = chart.isDatasetVisible(parseInt(btn.dataset.dataset, 10));
      btn.classList.toggle('active', visible);
      btn.classList.toggle('inactive', !visible);
    });
  });
}

MACRO_COMPACT_QUERY.addEventListener('change', applyMacroChartCompactLayout);

function renderMacroChart() {
  if (typeof Chart === 'undefined') return;

  const points = getFilteredMacroPoints();
  if (points.length === 0) return;

  const labels = points.map(p => p.date);
  const btcPrices = points.map(p => p.btcPrice);
  const mstrCosts = points.map(p => p.mstrCost);
  const us1yYields = points.map(p => p.us1y);
  const us10yYields = points.map(p => p.us10y);
  const spreads = points.map(p => p.yieldSpread);
  const velocities = points.map(p => p.mstrBuyVelocity30d ?? 0);
  const mnavs = points.map(p => (p.mnav !== null && p.mnav !== undefined) ? p.mnav : null);
  const netLiqs = points.map(p => (p.fedNetLiquidity !== null && p.fedNetLiquidity !== undefined) ? p.fedNetLiquidity : null);
  const netLiqSmas = points.map(p => (p.fedNetLiqSma20 !== null && p.fedNetLiqSma20 !== undefined) ? p.fedNetLiqSma20 : null);

  const colors = getChartThemeColors();
  // 面积填充用纯色：渐变对象绑定在单个 canvas 的绘图上下文上，三张图不能共用
  const btcGradient = 'rgba(245, 158, 11, 0.07)';
  const spreadGradient = 'rgba(244, 63, 94, 0.05)';
  const velGradient = 'rgba(236, 72, 153, 0.06)';
  const netLiqGradient = 'rgba(59, 130, 246, 0.08)';

  const datasets = [
    {
      label: 'BTC 价格 (USD)',
      data: btcPrices,
      borderColor: '#f59e0b',
      backgroundColor: btcGradient,
      fill: true,
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 5,
      pointHoverBackgroundColor: '#f59e0b',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yUSD',
      tension: 0.12
    },
    {
      label: 'MSTR Average Cost (USD)',
      data: mstrCosts,
      borderColor: '#8b5cf6',
      backgroundColor: 'transparent',
      borderWidth: 2,
      stepped: 'before',
      pointRadius: 0,
      pointHoverRadius: 5,
      pointHoverBackgroundColor: '#8b5cf6',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yUSD'
    },
    {
      label: 'US 1Y T-Bill (%)',
      data: us1yYields,
      borderColor: '#06b6d4',
      backgroundColor: 'transparent',
      borderWidth: 1.8,
      borderDash: [4, 3],
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#06b6d4',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yYield',
      tension: 0.1
    },
    {
      label: 'US 10Y T-Note (%)',
      data: us10yYields,
      borderColor: '#10b981',
      backgroundColor: 'transparent',
      borderWidth: 1.8,
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#10b981',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yYield',
      tension: 0.1
    },
    {
      label: '(US 10Y - US 1Y) 利差 (%)',
      data: spreads,
      borderColor: '#f43f5e',
      backgroundColor: spreadGradient,
      fill: false,
      borderWidth: 1.8,
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#f43f5e',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'ySpread', // 利差量级 (±1%) 远小于收益率 (4–5%)，同轴会把两者都压扁
      tension: 0.12
    },
    {
      label: 'MSTR 30D 平均净增持 (BTC/天)',
      data: velocities,
      borderColor: '#ec4899',
      backgroundColor: velGradient,
      fill: false,
      borderWidth: 1.8,
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#ec4899',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yVelocity',
      tension: 0.15
    },
    {
      label: 'EV / BTC 市值（旧口径参考）',
      data: mnavs,
      borderColor: '#6366f1',
      backgroundColor: 'transparent',
      borderWidth: 1.8,
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#6366f1',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yMNAV',
      tension: 0.12
    },
    {
      label: 'FED 净流动性 ($T)',
      data: netLiqs,
      borderColor: '#3b82f6',
      backgroundColor: netLiqGradient,
      fill: true,
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#3b82f6',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yLiquidity',
      tension: 0.15
    },
    {
      label: '净流动性 20D SMA ($T)',
      data: netLiqSmas,
      borderColor: '#60a5fa',
      backgroundColor: 'transparent',
      borderWidth: 1.6,
      borderDash: [4, 4],
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHoverBackgroundColor: '#60a5fa',
      pointHoverBorderColor: '#ffffff',
      pointHoverBorderWidth: 2,
      yAxisID: 'yLiquidity',
      tension: 0.15
    }
  ];

  const makeConfig = (dsList) => ({
      type: 'line',
      data: {
        labels: labels,
        datasets: dsList
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 300 },
        interaction: {
          mode: 'index',
          intersect: false
        },
        plugins: {
          legend: {
            display: false // Custom external interactive legend
          },
          tooltip: {
            enabled: true,
            backgroundColor: colors.tooltipBg,
            borderColor: colors.tooltipBorder,
            borderWidth: 1,
            titleColor: colors.tooltipTitle,
            titleFont: { family: 'JetBrains Mono', size: 12, weight: '600' },
            bodyColor: colors.tooltipBody,
            bodyFont: { family: 'JetBrains Mono', size: 11 },
            padding: 12,
            boxPadding: 6,
            usePointStyle: true,
            callbacks: {
              title: function(items) {
                if (!items.length) return '';
                return `${items[0].label} (UTC+8)`;
              },
              label: function(context) {
                const label = context.dataset.label || '';
                const val = context.parsed.y;
                if (val === null || val === undefined || isNaN(val)) return ` ${label}: --`;
                if (context.dataset.yAxisID === 'yUSD') {
                  return ` ${label}: $${Number(val).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
                } else if (context.dataset.yAxisID === 'yVelocity') {
                  const issuance = context.label >= '2024-04-20' ? 450 : 900;
                  const sign = val > 0 ? '+' : '';
                  return ` ${label}: ${sign}${Number(val).toLocaleString()} BTC/d (${(val / issuance).toFixed(2)}× 日产量)`;
                } else if (context.dataset.yAxisID === 'yMNAV') {
                  const premiumPct = ((val - 1) * 100).toFixed(1);
                  const status = val >= 1 ? `溢价 +${premiumPct}%` : `折价 ${premiumPct}%`;
                  const est = points[context.dataIndex]?.mnavEstimated ? ' · 估算' : '';
                  return ` ${label}: ${val.toFixed(2)}× (${status}${est})`;
                } else if (context.dataset.yAxisID === 'yLiquidity') {
                  return ` ${label}: $${val.toFixed(3)}T ($${Math.round(val * 1000).toLocaleString()}B)`;
                } else {
                  const sign = (label.includes('利差') && val >= 0) ? '+' : '';
                  return ` ${label}: ${sign}${val.toFixed(2)}%`;
                }
              }
            }
          }
        },
        scales: {
          x: {
            grid: {
              color: colors.gridLine,
              borderColor: colors.axisLine
            },
            ticks: {
              color: colors.tickColor,
              font: { family: 'JetBrains Mono', size: 10 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 10
            }
          },
          yUSD: {
            type: 'linear',
            position: 'left',
            grid: {
              color: colors.gridLine,
              borderColor: colors.axisLine
            },
            ticks: {
              color: colors.isLight ? '#b45309' : '#fbbf24',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) {
                if (v >= 1000) return '$' + Math.round(v / 1000) + 'k';
                return '$' + v;
              }
            },
            title: {
              display: true,
              text: 'BTC & MSTR Cost (USD)',
              color: colors.isLight ? '#b45309' : '#fbbf24',
              font: { family: 'Inter', size: 10, weight: '500' }
            }
          },
          yYield: {
            type: 'linear',
            position: 'right',
            grid: {
              drawOnChartArea: false,
              borderColor: colors.axisLine
            },
            ticks: {
              color: colors.isLight ? '#0284c7' : '#38bdf8',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) {
                return v.toFixed(1) + '%';
              }
            },
            title: {
              display: true,
              text: '美债收益率 (%)',
              color: colors.isLight ? '#0284c7' : '#38bdf8',
              font: { family: 'Inter', size: 10, weight: '500' }
            }
          },
          ySpread: {
            type: 'linear',
            position: 'right',
            grid: { drawOnChartArea: false, borderColor: colors.axisLine },
            ticks: {
              color: colors.isLight ? '#e11d48' : '#fb7185',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) { return (v >= 0 ? '+' : '') + v.toFixed(2) + '%'; }
            },
            title: {
              display: true,
              text: '10Y − 1Y 利差 (%)',
              color: colors.isLight ? '#e11d48' : '#fb7185',
              font: { family: 'Inter', size: 10, weight: '500' }
            }
          },
          yVelocity: {
            type: 'linear',
            position: 'right',
            grid: {
              drawOnChartArea: false,
              borderColor: colors.isLight ? 'rgba(219, 39, 119, 0.25)' : 'rgba(236, 72, 153, 0.15)'
            },
            ticks: {
              color: colors.isLight ? '#db2777' : '#f472b6',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) {
                if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
                return v;
              }
            },
            title: {
              display: true,
              text: 'MSTR 净增持 (BTC/天)',
              color: colors.isLight ? '#db2777' : '#f472b6',
              font: { family: 'Inter', size: 10, weight: '500' }
            }
          },
          yMNAV: {
            type: 'linear',
            position: 'right',
            grid: {
              drawOnChartArea: false,
              borderColor: colors.isLight ? 'rgba(79, 70, 229, 0.25)' : 'rgba(99, 102, 241, 0.18)'
            },
            ticks: {
              color: colors.isLight ? '#4f46e5' : '#818cf8',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) {
                return v.toFixed(1) + '×';
              }
            },
            title: {
              display: true,
              text: 'EV / BTC 市值（倍数）',
              color: colors.isLight ? '#4f46e5' : '#818cf8',
              font: { family: 'Inter', size: 10, weight: '500' }
            },
            suggestedMin: 0.5,
            suggestedMax: 3.5
          },
          yLiquidity: {
            type: 'linear',
            position: 'right',
            grid: {
              drawOnChartArea: false,
              borderColor: colors.isLight ? 'rgba(37, 99, 235, 0.25)' : 'rgba(59, 130, 246, 0.18)'
            },
            ticks: {
              color: colors.isLight ? '#2563eb' : '#60a5fa',
              font: { family: 'JetBrains Mono', size: 10 },
              callback: function(v) {
                return '$' + v.toFixed(1) + 'T';
              }
            },
            title: {
              display: true,
              text: 'Fed 净流动性 ($T)',
              color: colors.isLight ? '#2563eb' : '#60a5fa',
              font: { family: 'Inter', size: 10, weight: '500' }
            },
            suggestedMin: 4.8,
            suggestedMax: 7.5
          }
        }
      }
    });

  MACRO_CHART_DEFS.forEach(def => {
    const canvas = document.getElementById(def.canvas);
    if (!canvas) return;
    const prev = macroCharts[def.key];
    // 重绘时保留读者在图例上的开关；首次渲染按 def.hidden
    const dsList = def.series.map((si, k) => ({
      ...datasets[si],
      hidden: prev ? !prev.isDatasetVisible(k) : def.hidden.includes(si)
    }));
    if (prev) prev.destroy();
    try {
      const cfg = makeConfig(dsList);
      const scales = cfg.options.scales;
      Object.keys(scales).forEach(id => { if (id !== 'x' && !def.axes.includes(id)) delete scales[id]; });
      def.axes.forEach((id, k) => {
        scales[id].position = k === 0 ? 'left' : 'right';
        scales[id].grid.drawOnChartArea = k === 0;
        if (def.autoAxes.includes(id)) scales[id].display = 'auto';
      });
      macroCharts[def.key] = new Chart(canvas.getContext('2d'), cfg);
    } catch (err) {
      delete macroCharts[def.key];
      console.error(`[MacroChart] ${def.key} chart creation error:`, err);
    }
  });
  macroChartInstance = macroCharts.rates || null;
  window.macroChartInstance = macroChartInstance;
  applyMacroChartCompactLayout();
  syncMacroLegends();
}

// ============================================================================
// MSTR 融资压力：STRC 平价锚定 + STRD−STRF 分层利差
// ============================================================================

let rawPrefData = null;
let prefStrcChart = null;
let prefSpreadChart = null;

async function loadPreferredsData() {
  try {
    const resp = await fetch('/api/mstr-preferreds');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || 'Failed to load preferreds data');
    dhUpdate('preferreds', json.dataHealth);
    rawPrefData = json;
    renderPreferredsSummary(json.summary, json.monthly);
    renderPreferredsCharts();
  } catch (err) {
    dhFail('preferreds', err);
    console.error('[Preferreds] Error loading data:', err);
    const asof = document.getElementById('pref-asof');
    if (asof) asof.textContent = '数据源暂不可用';
  }
}

function renderPreferredsSummary(s, monthly) {
  if (!s) return;
  const setText = (id, text, cls) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (cls !== undefined) el.className = cls;
  };
  const signed = (v, digits = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

  renderFreshness('pref-asof', s);
  setText('pref-asof', `行情截至 ${s.asOf} · ${document.getElementById('pref-asof').textContent}`);

  setText('pref-strc-val', `$${s.strcClose.toFixed(2)}`, `mm-val ${s.strcClose < 99 ? 'text-rose' : ''}`);
  setText('pref-strc-chip', `${signed(s.strcDeviationPct)}%`,
    `mm-chip ${s.strcClose < 99 ? 'chip-negative' : s.strcClose < 99.5 ? 'chip-warning' : 'chip-positive'}`);

  setText('pref-vwap-val', `$${s.strcVwap20.toFixed(2)}`);
  setText('pref-vwap-sub', s.strcClose >= s.strcVwap20 ? '收盘高于 VWAP，向平价修复' : '收盘低于 VWAP，抛压未退');

  setText('pref-streak-val', `${s.belowParStreak} 天`, `mm-val ${s.belowParStreak >= 5 ? 'text-rose' : ''}`);
  setText('pref-streak-sub', `历史最长 ${s.maxBelowParStreak} 天 (止于 ${s.maxBelowParStreakEnd})`);

  const pct60 = Math.round(s.belowParDays60 / s.window60 * 100);
  setText('pref-below60-val', `${pct60}%`, `mm-val ${pct60 >= 50 ? 'text-rose' : ''}`);
  setText('pref-below60-sub', `${s.belowParDays60} / ${s.window60} 个交易日`);

  if (s.juniorSpreadPct !== null) {
    const zone = { normal: ['正常', 'chip-positive'], watch: ['留意', 'chip-warning'], stress: ['压力', 'chip-negative'] }[s.juniorSpreadZone];
    setText('pref-spread-val', `${s.juniorSpreadPct.toFixed(2)}%`);
    setText('pref-spread-chip', zone[0], `mm-chip ${zone[1]}`);
  }
  if (s.juniorSpreadChange20dBp !== null) {
    setText('pref-spread-chg-val', `${s.juniorSpreadChange20dBp >= 0 ? '+' : ''}${s.juniorSpreadChange20dBp} bp`,
      `mm-val ${s.juniorSpreadChange20dBp > 0 ? 'text-rose' : 'text-green'}`);
    setText('pref-spread-pct-sub', `高于过去 1 年 ${s.juniorSpreadPercentile1y}% 的交易日`);
  }

  // 指标二：STRC 月度股息率由官网 /debt 自动按月记录，手动配置补历史月份
  const m = s.strcLatestRatedMonth;
  const cov = s.strcRateCoverage || {};
  if (!s.strcRateConfigured || !m) {
    const why = cov.officialStatus === 'unavailable'
      ? '官网与 SEC 股息率暂未采集到'
      : '尚无股息率记录';
    setText('pref-tbill-val', '暂无数据');
    setText('pref-tbill-sub', `${why}；可在 data/mstr_preferreds.json 手动补录`);
    setText('pref-gap-val', '暂无数据');
    setText('pref-gap-chip', '--', 'mm-chip');
    setText('pref-gap-sub', '需 STRC 月度股息率');
    return;
  }
  const rateSource = { official: '官网', sec: 'SEC 8-K', manual: '手动' }[m.rateSource] || m.rateSource;
  setText('pref-tbill-val', m.spreadOverTbillPct !== null ? `${m.spreadOverTbillPct.toFixed(2)}%` : '--');
  setText('pref-tbill-sub', `${m.month} 股息率 ${m.ratePct.toFixed(2)}% (${rateSource})，T-bill ${m.tbill1mPct?.toFixed(2) ?? '--'}%`);
  setText('pref-gap-val', `${s.hikeFailedMonths} / ${s.hikeMonths}`);
  setText('pref-gap-chip', m.hikeFailed ? '本月触发' : '本月未触发', `mm-chip ${m.hikeFailed ? 'chip-negative' : 'chip-positive'}`);
  const months = (cov.officialMonths || 0) + (cov.secMonths || 0) + (cov.manualMonths || 0);
  const coverage = months < 2 ? ' · 仅 1 个月数据，需至少 2 个月才能判断上调' : ` · 共 ${months} 个月`;
  setText('pref-gap-sub', `隐含利率缺口 ${m.impliedGapBp} bp${coverage}`);
}

function renderPreferredsCharts() {
  if (!rawPrefData || typeof echarts === 'undefined') return;
  const strcDom = document.getElementById('pref-strc-echarts');
  const spreadDom = document.getElementById('pref-spread-echarts');
  if (!strcDom || !spreadDom) return;
  // Canvas charts don't follow their box on their own; the two-column grid collapses at 1180px
  const initPref = dom => {
    const chart = echarts.init(dom, getEchartsTheme());
    if (window.ResizeObserver) new ResizeObserver(() => { if (!chart.isDisposed()) chart.resize(); }).observe(dom);
    return chart;
  };
  if (!prefStrcChart) prefStrcChart = initPref(strcDom);
  if (!prefSpreadChart) prefSpreadChart = initPref(spreadDom);
  // Shared group: dragging one slider (or hovering one chart) moves the other
  prefStrcChart.group = prefSpreadChart.group = 'mstr-preferreds';
  echarts.connect('mstr-preferreds');

  const points = rawPrefData.points;
  const t = rawPrefData.summary.spreadThresholdsPct;
  const labels = points.map(p => p.date);
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const refLine = (label, v, color) => ({
    yAxis: v,
    lineStyle: { color, width: 1, type: 'dashed' },
    label: { show: true, position: 'insideEndTop', formatter: label, color, fontSize: 10 }
  });
  const baseOption = (chart, title, yFmt, tooltipBody, legend) => ({
    backgroundColor: 'transparent',
    animation: false,
    title: { text: title, left: 'center', top: 0, textStyle: { color: colors.textPrimary, fontFamily: 'Inter', fontSize: 11, fontWeight: 600 } },
    legend: { top: 18, data: legend, itemWidth: 12, itemHeight: 8, textStyle: { color: colors.textSecondary, fontSize: 10 } },
    grid: { left: 52, right: 16, top: 48, bottom: 54 },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const p = points[params[0]?.dataIndex];
        return p ? `<div style="font-weight:600;margin-bottom:4px;">${p.date}</div>${tooltipBody(p)}` : '';
      }
    },
    xAxis: { type: 'category', data: labels, boundaryGap: false, ...common, splitLine: { show: false } },
    yAxis: { type: 'value', scale: true, ...common, axisLabel: { ...common.axisLabel, formatter: yFmt } },
    dataZoom: [timeZoomSlider(colors, { win: keptZoomWindow(chart) })]
  });

  prefStrcChart.setOption({
    ...baseOption(prefStrcChart, 'STRC 平价偏离', v => `$${v}`, p => {
      const streak = p.belowParStreak > 0 ? ` · 连续 ${p.belowParStreak} 天 &lt;$99` : '';
      return `<div>STRC 收盘: <b>$${p.strcClose.toFixed(2)}</b>${streak}</div>
        <div>20D VWAP: ${p.strcVwap20 != null ? `$${p.strcVwap20.toFixed(2)}` : '--'}</div>`;
    }, ['STRC 收盘', '20D VWAP']),
    series: [
      {
        name: 'STRC 收盘', type: 'line', showSymbol: false, smooth: 0.1, data: points.map(p => p.strcClose),
        lineStyle: { width: 2, color: '#3b82f6' }, itemStyle: { color: '#3b82f6' },
        markLine: { silent: true, symbol: 'none', data: [refLine('$99 警戒', 99, '#f43f5e')] }
      },
      {
        name: '20D VWAP', type: 'line', showSymbol: false, data: points.map(p => p.strcVwap20),
        lineStyle: { width: 1.5, color: '#a1a1aa', type: [5, 4] }, itemStyle: { color: '#a1a1aa' }
      }
    ]
  }, true);

  prefSpreadChart.setOption({
    ...baseOption(prefSpreadChart, '优先股分层利差 (领先 STRC 约 1–2 周)', v => `${v}%`, p => (p.juniorSpread == null ? '<div>利差 --</div>'
      : `<div>利差 <b>${p.juniorSpread.toFixed(2)}%</b></div>
        <div>STRD $${p.strdClose ?? '--'} / STRF $${p.strfClose ?? '--'} · STRC $${p.strcClose}</div>`), ['STRD − STRF 利差']),
    series: [
      {
        name: 'STRD − STRF 利差', type: 'line', showSymbol: false, smooth: 0.1, connectNulls: true, data: points.map(p => p.juniorSpread),
        lineStyle: { width: 2, color: '#8b5cf6' }, itemStyle: { color: '#8b5cf6' },
        markLine: { silent: true, symbol: 'none', data: [refLine(`留意 ${t.watch}%`, t.watch, '#f59e0b'), refLine(`压力 ${t.stress}%`, t.stress, '#f43f5e')] }
      }
    ]
  }, true);
}

function disposePreferredsCharts() {
  [prefStrcChart, prefSpreadChart].forEach(ch => {
    if (ch) { try { ch.dispose(); } catch (e) {} }
  });
  prefStrcChart = prefSpreadChart = null;
}

/**
 * Initialize Event Listeners for Macro Chart (Interactive Legend & Timeframe Switcher)
 */
function initMacroChartEvents() {
  // 图例开关：每组图例通过 data-chart 指向自己的图
  document.querySelectorAll('.macro-legend[data-chart]').forEach(group => {
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('.legend-pill');
      const chart = macroCharts[group.dataset.chart];
      if (!btn || !chart) return;
      const idx = parseInt(btn.dataset.dataset, 10);
      chart.setDatasetVisibility(idx, !chart.isDatasetVisible(idx));
      chart.update();
      syncMacroLegends();
    });
  });

  // 时间窗切换 (3M, 6M, 1Y, 3Y, ALL)：宏观页与 MSTR 页各有一组按钮，共用同一个时间窗
  const tfSwitches = document.querySelectorAll('.macro-tf-switch');
  tfSwitches.forEach(sw => {
    sw.addEventListener('click', (e) => {
      const btn = e.target.closest('.switch-btn');
      if (!btn) return;
      const range = btn.dataset.range;
      if (!range || range === currentMacroTimeframe) return;

      currentMacroTimeframe = range;
      tfSwitches.forEach(other => other.querySelectorAll('.switch-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.range === range);
      }));

      if (rawMacroData && rawMacroData.summary) {
        renderMacroSummary(rawMacroData.summary);
      }
      renderMacroChart();
    });
  });
}

// ============================================================================
// CoinGlass CDRI (Crypto Derivatives Risk Index) Controller
// ============================================================================

let rawCdriData = null;
let cdriChartInstance = null;
let currentCdriTimeframe = 'all'; // '30', '90', '180', '365', 'all'
let cdriZoomReset = false; // set while a timeframe preset re-renders, so the slider jumps to it
let isCdriBtcVisible = true;

// DOM Elements
const elCdriHeaderScorePill = document.getElementById('cdri-header-score-pill');
const elCdriUpdateTime = document.getElementById('cdri-update-time');
const elCdriGaugeScore = document.getElementById('cdri-gauge-score');
const elCdriGaugeBadge = document.getElementById('cdri-gauge-badge');
const elGaugeNeedleGroup = document.getElementById('gauge-needle-group');
const elGaugeArc1 = document.getElementById('gauge-arc-1');
const elGaugeArc2 = document.getElementById('gauge-arc-2');
const elGaugeArc3 = document.getElementById('gauge-arc-3');
const elGaugeArc4 = document.getElementById('gauge-arc-4');
const elCdriHistYesterday = document.getElementById('cdri-hist-yesterday');
const elCdriHistWeek = document.getElementById('cdri-hist-week');
const elCdriHistMonth = document.getElementById('cdri-hist-month');
const elCdriYearHigh = document.getElementById('cdri-year-high');
const elCdriYearHighDate = document.getElementById('cdri-year-high-date');
const elCdriYearLow = document.getElementById('cdri-year-low');
const elCdriYearLowDate = document.getElementById('cdri-year-low-date');
const elCdriEcharts = document.getElementById('cdri-echarts');
const cdriTimeframeSelector = document.getElementById('cdri-timeframe-selector');
const btnToggleCdriBtc = document.getElementById('btn-toggle-cdri-btc');
const btnToggleCdriDrawer = document.getElementById('btn-toggle-cdri-drawer');
const cdriDrawerContent = document.getElementById('cdri-drawer-content');
const cdriDrawerArrow = document.getElementById('cdri-drawer-arrow');

/**
 * Describe SVG circular arc path
 */
function describeSvgArc(cx, cy, r, startAngleDeg, endAngleDeg) {
  // startAngleDeg = 0 is left (180 deg), 180 is right (0 deg)
  const startRad = (180 - startAngleDeg) * Math.PI / 180;
  const endRad = (180 - endAngleDeg) * Math.PI / 180;
  const x1 = cx + r * Math.cos(startRad);
  const y1 = cy - r * Math.sin(startRad);
  const x2 = cx + r * Math.cos(endRad);
  const y2 = cy - r * Math.sin(endRad);
  const largeArcFlag = (endAngleDeg - startAngleDeg) <= 180 ? 0 : 1;
  return `M ${x1} ${y1} A ${r} ${r} 0 ${largeArcFlag} 1 ${x2} ${y2}`;
}

/**
 * Draw semicircle gauge tracks
 */
function setupGaugeArcs() {
  if (!elGaugeArc1) return;
  // 0-30 -> 0 to 54 deg
  elGaugeArc1.setAttribute('d', describeSvgArc(140, 135, 115, 0, 54));
  // 30-60 -> 54 to 108 deg
  elGaugeArc2.setAttribute('d', describeSvgArc(140, 135, 115, 54, 108));
  // 60-80 -> 108 to 144 deg
  elGaugeArc3.setAttribute('d', describeSvgArc(140, 135, 115, 108, 144));
  // 80-100 -> 144 to 180 deg
  elGaugeArc4.setAttribute('d', describeSvgArc(140, 135, 115, 144, 180));
}

/**
 * Load CDRI data from API
 */
async function loadCdriData() {
  try {
    const url = '/api/cdri';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || 'Failed to load CDRI data');
    dhUpdate('cdri', json.dataHealth);

    rawCdriData = json;
    renderCdriMetrics(json);
    renderCdriChart();
    followRevalidation('cdri', json, () => loadCdriData());
  } catch (err) {
    dhFail('cdri', err);
    console.error('[CDRI] Error loading CDRI data:', err);
  }
}

/**
 * Helper to render pill HTML
 */
function createRiskPillHtml(score, riskInfo) {
  if (score === null || score === undefined) return '<span class="cdri-num-pill">--</span>';
  const info = riskInfo || { color: '#93ea2a', bg: 'rgba(147,234,42,0.15)', border: '#93ea2a', level: '中性波动' };
  return `<span class="cdri-num-pill" style="color:${escapeHtml(info.color)}; background:${escapeHtml(info.bg)}; border:1px solid ${escapeHtml(info.border)};">${Number(score) || 0} ${escapeHtml(info.level)}</span>`;
}

/**
 * Render CDRI Gauge & Metrics
 */
function renderCdriMetrics(data) {
  if (!data || !data.performance) return;
  const p = data.performance;

  // Header pill & update time
  if (elCdriHeaderScorePill && p.price !== null) {
    elCdriHeaderScorePill.textContent = `${p.price} ${p.level}`;
    elCdriHeaderScorePill.style.color = p.color;
    elCdriHeaderScorePill.style.borderColor = p.color;
    elCdriHeaderScorePill.style.background = `${p.color}22`;
  }
  if (elCdriUpdateTime && data.updatedAt) {
    elCdriUpdateTime.textContent = `${data.updatedAt} (UTC+8)`;
  }

  // Semicircle gauge
  setupGaugeArcs();
  if (elCdriGaugeScore && p.price !== null) {
    elCdriGaugeScore.textContent = p.price;
  }
  if (elCdriGaugeBadge && p.level) {
    elCdriGaugeBadge.textContent = `${p.level} (${p.levelEn})`;
    elCdriGaugeBadge.style.color = p.color;
    elCdriGaugeBadge.style.borderColor = p.color;
    elCdriGaugeBadge.style.background = `${p.color}20`;
    elCdriGaugeBadge.style.border = `1px solid ${p.color}`;
  }
  if (elGaugeNeedleGroup && p.price !== null) {
    // Needle rotation: 0 -> -90deg, 50 -> 0deg, 100 -> +90deg
    const angle = -90 + (Math.min(100, Math.max(0, p.price)) / 100) * 180;
    elGaugeNeedleGroup.setAttribute('transform', `rotate(${angle}, 140, 135)`);
  }

  // History comparisons
  if (elCdriHistYesterday) elCdriHistYesterday.innerHTML = createRiskPillHtml(p.yesterday, p.yesterdayRisk);
  if (elCdriHistWeek) elCdriHistWeek.innerHTML = createRiskPillHtml(p.week, p.weekRisk);
  if (elCdriHistMonth) elCdriHistMonth.innerHTML = createRiskPillHtml(p.month, p.monthRisk);

  // Yearly Extrema
  if (elCdriYearHigh) elCdriYearHigh.innerHTML = createRiskPillHtml(p.yearHigh, p.yearHighRisk);
  if (elCdriYearHighDate) elCdriYearHighDate.textContent = p.yearHighDateStr ? `(${p.yearHighDateStr})` : '';
  if (elCdriYearLow) elCdriYearLow.innerHTML = createRiskPillHtml(p.yearLow, p.yearLowRisk);
  if (elCdriYearLowDate) elCdriYearLowDate.textContent = p.yearLowDateStr ? `(${p.yearLowDateStr})` : '';
}

/**
 * Full CDRI history; the selected timeframe only moves the slider window
 */
function getCdriPoints() {
  if (!rawCdriData || !rawCdriData.history) return { dates: [], values: [], prices: [] };
  const h = rawCdriData.history;
  return { dates: h.dates || [], values: h.valueList || [], prices: h.priceList || [] };
}

/**
 * Render ECharts CDRI Chart
 */
function renderCdriChart() {
  if (!elCdriEcharts || typeof echarts === 'undefined') return;

  if (!cdriChartInstance) {
    cdriChartInstance = echarts.init(elCdriEcharts, getEchartsTheme(), { renderer: 'canvas' });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (cdriChartInstance) cdriChartInstance.resize();
      });
      ro.observe(elCdriEcharts);
    }
  }

  const { dates, values, prices } = getCdriPoints();
  if (!dates.length) return;

  const colors = getChartThemeColors();
  const win = (!cdriZoomReset && keptZoomWindow(cdriChartInstance)) || recentZoomWindow(dates.length, currentCdriTimeframe);

  const option = {
    backgroundColor: 'transparent',
    animation: true,
    grid: {
      left: '3%',
      right: '4%',
      top: '10%',
      bottom: '14%',
      containLabel: true
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      borderWidth: 1,
      padding: [10, 14],
      textStyle: {
        color: colors.tooltipText,
        fontFamily: 'JetBrains Mono',
        fontSize: 12
      },
      formatter: function(params) {
        if (!params || !params.length) return '';
        const date = params[0].name;
        let html = `<div style="font-weight:600;margin-bottom:6px;color:${colors.tooltipTitle};">${date} (UTC+8)</div>`;
        params.forEach(p => {
          if (p.seriesName === 'CDRI') {
            const val = p.value;
            let tier = '低风险';
            let col = '#22ab94';
            if (val > 80) { tier = '极端风险'; col = '#f23645'; }
            else if (val > 60) { tier = '高风险'; col = '#ffc800'; }
            else if (val > 30) { tier = '中性波动'; col = '#93ea2a'; }
            html += `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin:3px 0;">
              <span style="color:${colors.textSecondary};"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${col};margin-right:6px;"></span>CDRI 风险指数:</span>
              <span style="font-weight:700;color:${col};">${val} (${tier})</span>
            </div>`;
          } else if (p.seriesName === 'BTC 现货') {
            html += `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin:3px 0;">
              <span style="color:${colors.textSecondary};"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#38bdf8;margin-right:6px;"></span>BTC 现货价格:</span>
              <span style="font-weight:700;color:#38bdf8;">$${Number(p.value).toLocaleString()}</span>
            </div>`;
          }
        });
        return html;
      }
    },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisTick: { show: false },
      axisLabel: {
        color: colors.tickColor,
        fontFamily: 'JetBrains Mono',
        fontSize: 11
      }
    },
    yAxis: [
      {
        type: 'value',
        name: 'CDRI 指数',
        nameTextStyle: { color: colors.tickColor, fontSize: 11 },
        min: 0,
        max: 100,
        interval: 20,
        axisLabel: {
          color: colors.tickColor,
          fontFamily: 'JetBrains Mono',
          formatter: '{value}'
        },
        splitLine: {
          lineStyle: {
            color: colors.splitLine
          }
        }
      },
      {
        type: 'value',
        name: 'BTC 现货 (USD)',
        nameTextStyle: { color: '#38bdf8', fontSize: 11 },
        show: isCdriBtcVisible,
        min: (value) => {
          if (!isFinite(value.min) || isNaN(value.min)) return 0;
          return Math.floor(value.min * 0.9 / 1000) * 1000;
        },
        max: (value) => {
          if (!isFinite(value.max) || isNaN(value.max)) return 100000;
          return Math.ceil(value.max * 1.05 / 1000) * 1000;
        },
        axisLabel: {
          color: '#38bdf8',
          fontFamily: 'JetBrains Mono',
          formatter: (v) => `$${Math.round(v / 1000)}k`
        },
        splitLine: { show: false }
      }
    ],
    visualMap: {
      show: false,
      seriesIndex: 0,
      dimension: 1,
      pieces: [
        { gt: 0, lte: 30, color: '#22ab94' },
        { gt: 30, lte: 60, color: '#93ea2a' },
        { gt: 60, lte: 80, color: '#ffc800' },
        { gt: 80, lte: 100, color: '#f23645' }
      ],
      outOfRange: { color: '#999' }
    },
    dataZoom: [timeZoomSlider(colors, { bottom: '2%', win })],
    series: [
      {
        name: 'CDRI',
        type: 'line',
        yAxisIndex: 0,
        showSymbol: false,
        data: values,
        lineStyle: { width: 2 },
        markArea: {
          silent: true,
          data: [
            [
              { name: '低风险 (0-30)', yAxis: 0, itemStyle: { color: 'rgba(34, 171, 148, 0.07)' } },
              { yAxis: 30 }
            ],
            [
              { name: '中性波动 (30-60)', yAxis: 30, itemStyle: { color: 'rgba(147, 234, 42, 0.07)' } },
              { yAxis: 60 }
            ],
            [
              { name: '高风险 (60-80)', yAxis: 60, itemStyle: { color: 'rgba(255, 200, 0, 0.07)' } },
              { yAxis: 80 }
            ],
            [
              { name: '极端风险 (80-100)', yAxis: 80, itemStyle: { color: 'rgba(242, 54, 69, 0.07)' } },
              { yAxis: 100 }
            ]
          ],
          label: {
            position: 'insideLeft',
            color: 'rgba(255, 255, 255, 0.22)',
            fontSize: 11,
            fontFamily: 'Inter',
            padding: [0, 0, 0, 8]
          }
        }
      },
      {
        name: 'BTC 现货',
        type: 'line',
        yAxisIndex: 1,
        showSymbol: false,
        data: isCdriBtcVisible ? prices : [],
        lineStyle: {
          width: 1.5,
          color: '#38bdf8',
          opacity: 0.92
        },
        itemStyle: { color: '#38bdf8' }
      }
    ]
  };

  cdriChartInstance.setOption(option, true);
  setTimeout(() => {
    if (cdriChartInstance) cdriChartInstance.resize();
  }, 50);
}

/**
 * Initialize CDRI UI event listeners
 */
function initCdriEvents() {
  // Timeframe switch buttons (1M, 3M, 6M, 1Y, ALL)
  if (cdriTimeframeSelector) {
    cdriTimeframeSelector.addEventListener('click', (e) => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn) return;
      const days = btn.dataset.days;
      if (!days || days === currentCdriTimeframe) return;

      currentCdriTimeframe = days;
      cdriTimeframeSelector.querySelectorAll('.timeframe-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      cdriZoomReset = true;
      try { renderCdriChart(); } finally { cdriZoomReset = false; }
    });
  }

  // BTC line toggle button
  if (btnToggleCdriBtc) {
    btnToggleCdriBtc.addEventListener('click', () => {
      isCdriBtcVisible = !isCdriBtcVisible;
      if (isCdriBtcVisible) {
        btnToggleCdriBtc.classList.add('active');
        btnToggleCdriBtc.classList.remove('inactive');
      } else {
        btnToggleCdriBtc.classList.remove('active');
        btnToggleCdriBtc.classList.add('inactive');
      }
      renderCdriChart();
    });
  }

  // Collapsible accordion drawer toggle
  if (btnToggleCdriDrawer && cdriDrawerContent && cdriDrawerArrow) {
    btnToggleCdriDrawer.addEventListener('click', () => {
      const isHidden = cdriDrawerContent.style.display === 'none';
      cdriDrawerContent.style.display = isHidden ? 'flex' : 'none';
      cdriDrawerArrow.textContent = isHidden ? '收起规则与核心指标 ▲' : '展开规则与核心指标 ▼';
    });
  }

  // Window resize handler for ECharts
  window.addEventListener('resize', () => {
    if (cdriChartInstance) cdriChartInstance.resize();
  });
}

// ============================================================================
// Futures Basis Term Structure (real tenors) & Carry Score Controller
// ============================================================================

let currentTermPremiumData = null;
let termPremiumChartInstance = null;
let currentTpTimeframe = 'all'; // '30', '90', '180', '365', 'all'
let tpZoomReset = false; // set while a timeframe preset re-renders, so the slider jumps to it
let tpVisibleSeries = {
  spreadTerm: true,
  spreadShort: true,
  spreadCalendar: true,
  apr90d: true,
  hurdle: true,
  tbill: true,
  carryScore: true,
  btcPrice: true,
  allCurves: false
};

// Carry score tiers (0-100), mirrored from server/basis_fetcher.js scoreTier()
function tpScoreColor(score) {
  if (score == null) return '#71717a';
  if (score >= 65) return '#10b981';
  if (score >= 45) return '#38bdf8';
  if (score >= 30) return '#f59e0b';
  return '#f43f5e';
}
function tpScoreTierLabel(score) {
  if (score == null) return '--';
  if (score >= 65) return '优质';
  if (score >= 45) return '合格';
  if (score >= 30) return '边际';
  return '回避';
}
function tpPct(v, digits = 2) {
  if (v == null || !isFinite(v)) return '--';
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(digits)}%`;
}

// DOM Elements
const elTpHeaderRegimePill = document.getElementById('tp-header-regime-pill');
const elTpHeaderScorePill = document.getElementById('tp-header-score-pill');
const elTpHeaderExcessPill = document.getElementById('tp-header-excess-pill');
const elTpUpdateTime = document.getElementById('tp-update-time');
const elTpDataSourceBadge = document.getElementById('tp-data-source-badge');
const elTpHistoryPointsBadge = document.getElementById('tp-history-points-badge');

const elTpValFunding = document.getElementById('tp-val-funding');
const elTpValCq = document.getElementById('tp-val-cq');
const elTpLblCq = document.getElementById('tp-lbl-cq');
const elTpValNq = document.getElementById('tp-val-nq');
const elTpLblNq = document.getElementById('tp-lbl-nq');
const elTpVal90d = document.getElementById('tp-val-90d');
const elTpValTbill = document.getElementById('tp-val-tbill');
const elTpEtfNet = document.getElementById('tp-etf-net');
const elTpEtfStatusBadge = document.getElementById('tp-etf-status-badge');

const elTpSpreadTerm = document.getElementById('tp-spread-term');
const elTpSpreadShort = document.getElementById('tp-spread-short');
const elTpSpreadCalendar = document.getElementById('tp-spread-calendar');

const elTpRegimeTag = document.getElementById('tp-regime-tag');
const elTpScoreValue = document.getElementById('tp-score-value');
const elTpScoreTier = document.getElementById('tp-score-tier');
const elTpExcessVal = document.getElementById('tp-excess-val');
const elTpSharpeVal = document.getElementById('tp-sharpe-val');
const elTpScoreBarFill = document.getElementById('tp-score-bar-fill');
const elTpScoreComponents = document.getElementById('tp-score-components');

const elTpInsightsSummary = document.getElementById('tp-insights-summary');
const elTpInsightsList = document.getElementById('tp-insights-list');

const elTpEcharts = document.getElementById('term-premium-echarts');
const tpTimeframeSelector = document.getElementById('tp-timeframe-selector');

let lastTermPremiumLoadAt = 0;

/**
 * Independent fetcher for Term Premium (market-data omits the daily history)
 */
async function loadTermPremiumData() {
  try {
    const resp = await fetch('/api/term-premium');
    if (!resp.ok) {
      dhFail('term_premium', new Error(`HTTP ${resp.status}`));
      return;
    }
    const json = await resp.json();
    if (json.code === 0) {
      // data_unavailable payloads still carry dataHealth — the UI gate blocks
      // the conclusion containers while the historical curve stays visible.
      dhUpdate('term_premium', json.dataHealth || (json.status === 'data_unavailable' ? { state: 'UNAVAILABLE' } : null));
      renderTermPremium(json);
    }
  } catch (err) {
    dhFail('term_premium', err);
    console.error('[Term Premium] Error loading data:', err);
  }
}

function tpSetSigned(el, v, { neutralColor = null, nullText = '--%' } = {}) {
  if (!el) return;
  if (v == null || !isFinite(v)) {
    el.textContent = nullText;
    el.style.color = '';
    return;
  }
  el.textContent = tpPct(v);
  el.style.color = neutralColor || (v >= 0 ? '#10b981' : '#f43f5e');
}

/**
 * Render all Term Premium metrics and chart
 */
function renderTermPremium(data, forceRedraw = false) {
  if (!data) return;
  const prevLatestTime = currentTermPremiumData?.current?.timestamp;
  const prevSeriesLen = currentTermPremiumData?.series?.length;
  currentTermPremiumData = data;

  const c = data.current;
  const reg = data.regime || {};

  // Blocked/historical-only payload: render the real series chart + the pause
  // summary, and never touch the missing current.* conclusions.
  if (data.status === 'data_unavailable') {
    if (elTpInsightsSummary) {
      elTpInsightsSummary.textContent = data.summaryText || '数据过期或不可用，暂停当前研判';
    }
    if (elTpInsightsList) elTpInsightsList.innerHTML = '';
    if (elTpUpdateTime) {
      const lastDate = data.series && data.series.length ? data.series[data.series.length - 1].date : null;
      elTpUpdateTime.textContent = lastDate ? `历史数据截至 ${lastDate} · 实时研判已暂停` : '数据不可用';
    }
    if (elTpHeaderRegimePill) {
      elTpHeaderRegimePill.textContent = '数据不可用';
      elTpHeaderRegimePill.className = 'tp-regime-pill';
    }
    renderTermPremiumChart();
    return;
  }

  // Header pills & provenance badges
  if (elTpDataSourceBadge && data.metadata?.dataSource) {
    elTpDataSourceBadge.title = `数据源：${data.metadata.dataSource} | 区间: ${data.metadata.timeRange || ''} | 期限: ${data.metadata.tenorMethod || ''} | 评分: ${data.metadata.scoreMethod || ''}`;
  }
  if (elTpHistoryPointsBadge && data.series?.length) {
    // Daily snapshots are stamped 08:00 UTC (16:00 UTC+8); flag the badge when the feed has stalled
    const feed = data.metadata?.feed || {};
    const stale = feed.upToDate === false || feed.liveOk === false;
    const dailyText = feed.latestDate ? `日线截至 ${feed.latestDate}` : `${data.series.length} 条日线`;
    const liveText = feed.liveOk === false ? ' · 实时盘口失败' : ' · 实时 ✓';
    elTpHistoryPointsBadge.textContent = `${dailyText}${liveText}`;
    elTpHistoryPointsBadge.style.color = stale ? '#f43f5e' : '';
    elTpHistoryPointsBadge.style.borderColor = stale ? 'rgba(244, 63, 94, 0.35)' : '';
    elTpHistoryPointsBadge.style.background = stale ? 'rgba(244, 63, 94, 0.1)' : '';
    elTpHistoryPointsBadge.title = [
      `${data.series.length} 条真实日线（${data.series[0].date} 起），每日快照为 08:00 UTC（北京时间 16:00）`,
      feed.expectedDate ? `应有最新日线：${feed.expectedDate}` : '',
      feed.lastSuccessAt ? `上次成功拉取：${formatUTC8(feed.lastSuccessAt)} (UTC+8)` : '',
      feed.lastError ? `日线拉取失败：${feed.lastError}` : '',
      feed.liveError ? `实时盘口失败：${feed.liveError}` : ''
    ].filter(Boolean).join('\n');
  }

  if (elTpHeaderRegimePill && reg.regimeName) {
    elTpHeaderRegimePill.textContent = reg.regimeName.split(' ')[0] || '升水结构';
    if (reg.regimeBadgeClass) {
      elTpHeaderRegimePill.className = `tp-regime-pill ${reg.regimeBadgeClass}`;
    }
  }
  if (elTpHeaderScorePill && c && c.carryScore != null) {
    elTpHeaderScorePill.textContent = `Carry: ${c.carryScore.toFixed(1)} ${tpScoreTierLabel(c.carryScore)}`;
    elTpHeaderScorePill.style.color = tpScoreColor(c.carryScore);
  }
  if (elTpHeaderExcessPill && c && c.excessOverTBill != null) {
    elTpHeaderExcessPill.textContent = `超额美债: ${tpPct(c.excessOverTBill)}`;
  }
  if (elTpUpdateTime && c) {
    elTpUpdateTime.textContent = `${formatUTC8(c.timestamp || Date.now())} (UTC+8)`;
  }

  if (c) {
    // 1. Real tenor points
    tpSetSigned(elTpValFunding, c.fundingApr);
    if (elTpValFunding) {
      const fallback = c.fundingSource === 'deribit';
      elTpValFunding.title = [
        fallback ? '来源：Deribit 永续（CoinGlass 暂不可用，已退回）' : '来源：CoinGlass 全市场 OI 加权，7 日已实现均值',
        c.fundingApr24h != null ? `过去 24h 年化: ${tpPct(c.fundingApr24h)}` : '',
        c.predictedFundingApr != null ? `当前 8h 周期累计中: ${tpPct(c.predictedFundingApr)}` : '',
        !fallback && c.deribitFundingApr != null ? `对照 Deribit 永续 7 日: ${tpPct(c.deribitFundingApr)}` : ''
      ].filter(Boolean).join('\n');
      // Mark the value when the fallback source is in use
      elTpValFunding.style.textDecoration = fallback ? 'underline dotted' : '';
    }
    if (elTpLblCq) elTpLblCq.textContent = c.cqDays != null ? `当季 (${Math.round(c.cqDays)}D)` : '当季';
    tpSetSigned(elTpValCq, c.cqApr, { nullText: '末周剔除' });
    if (elTpLblNq) elTpLblNq.textContent = c.nqDays != null ? `次季 (${Math.round(c.nqDays)}D)` : '次季';
    tpSetSigned(elTpValNq, c.nqApr);
    tpSetSigned(elTpVal90d, c.apr90d, { neutralColor: '#f59e0b' });
    if (elTpValTbill) elTpValTbill.textContent = c.tbill != null ? `${c.tbill.toFixed(2)}%` : '--%';

    // ETF cash-and-carry net yield
    if (elTpEtfNet) {
      tpSetSigned(elTpEtfNet, c.etfNetCarry);
    }
    if (elTpEtfStatusBadge) {
      const st = c.etfArbitrageStatus;
      const band = c.etfVenueBand != null ? c.etfVenueBand : 0.5;
      elTpEtfStatusBadge.textContent = st === 'COVERED' ? '成本覆盖' : (st === 'UNWIND_RISK' ? '成本未覆盖' : (st === 'MARGINAL' ? '临界 · 无法定号' : '--'));
      elTpEtfStatusBadge.className = `tp-ef-badge ${st === 'COVERED' ? 'profitable' : (st === 'UNWIND_RISK' ? 'unprofitable' : '')}`;
      elTpEtfStatusBadge.title = c.etfCostAnnualized != null
        ? `90D 基差 − 3M 美债 − 年化成本 ${c.etfCostAnnualized}%（管理费 0.25%/年 + 申赎与滑点 0.25% 按 90 天摊销）。基差取自 Deribit，实际对冲在 CME，两地基差有差异：净值在 ±${band}pp 以内不判断正负。`
        : '';
    }

    // 2. Spreads
    tpSetSigned(elTpSpreadTerm, c.spreadTerm);
    tpSetSigned(elTpSpreadShort, c.spreadShort, { nullText: '当季末周' });
    tpSetSigned(elTpSpreadCalendar, c.spreadCalendar, { nullText: '当季末周' });

    // 3. Carry score
    if (elTpRegimeTag && reg.regimeCode) {
      elTpRegimeTag.textContent = reg.regimeCode.replace(/_/g, ' ');
    }
    const score = c.carryScore;
    const scoreColor = tpScoreColor(score);
    if (elTpScoreValue) {
      elTpScoreValue.textContent = score != null ? score.toFixed(1) : '--';
      elTpScoreValue.style.color = scoreColor;
    }
    if (elTpScoreTier) {
      elTpScoreTier.textContent = tpScoreTierLabel(score);
      elTpScoreTier.style.color = scoreColor;
    }
    tpSetSigned(elTpExcessVal, c.excessOverTBill);
    if (elTpSharpeVal) {
      elTpSharpeVal.textContent = c.carrySharpe != null
        ? `${c.carrySharpe.toFixed(2)} / ${c.basisVolAnn != null ? c.basisVolAnn.toFixed(2) + '%' : '--'}`
        : '--';
    }
    if (elTpScoreBarFill && score != null) {
      elTpScoreBarFill.style.width = `${Math.max(3, Math.min(100, score))}%`;
    }
    if (elTpScoreComponents && c.scoreComponents) {
      ['sharpe', 'structure', 'momentum'].forEach(key => {
        const v = c.scoreComponents[key];
        const fill = elTpScoreComponents.querySelector(`[data-comp="${key}"]`);
        const val = elTpScoreComponents.querySelector(`[data-comp-val="${key}"]`);
        if (fill) {
          fill.style.width = `${v != null ? v : 0}%`;
          fill.style.background = tpScoreColor(v);
        }
        if (val) val.textContent = v != null ? v.toFixed(0) : '--';
      });
    }
  }

  // 4. Institutional Insights
  if (elTpInsightsSummary && reg.statusSummary) {
    elTpInsightsSummary.textContent = reg.statusSummary;
  }
  if (elTpInsightsList && reg.keyPointers) {
    elTpInsightsList.innerHTML = reg.keyPointers.map(p => `<li>${escapeHtml(p)}</li>`).join('');
  }

  const shouldRedraw = forceRedraw ||
                       !termPremiumChartInstance ||
                       prevLatestTime !== data.current?.timestamp ||
                       prevSeriesLen !== data.series?.length;
  if (shouldRedraw) {
    renderTermPremiumChart();
  }
}

/**
 * Render Dual-Grid ECharts: 90D basis / benchmarks / score / price on top, real-tenor spreads below
 */
function renderTermPremiumChart() {
  if (!elTpEcharts || !currentTermPremiumData || !currentTermPremiumData.series) return;

  if (!termPremiumChartInstance) {
    termPremiumChartInstance = echarts.init(elTpEcharts, getEchartsTheme());
  }

  const rawSeries = currentTermPremiumData.series;
  if (!rawSeries || !rawSeries.length) return;

  const colors = getChartThemeColors();

  // The full history stays loaded; the timeframe preset only moves the slider window
  const sliced = rawSeries;
  const win = (!tpZoomReset && keptZoomWindow(termPremiumChartInstance)) || recentZoomWindow(sliced.length, currentTpTimeframe);

  const dates = sliced.map(s => (s.isLive ? `${s.date} 实时` : s.date));
  const pick = key => sliced.map(s => (s[key] != null ? s[key] : null));
  const seriesList = [];
  const line = (id, name, key, color, extra = {}) => ({
    id,
    name,
    type: 'line',
    xAxisIndex: id.startsWith('bot-') ? 1 : 0,
    yAxisIndex: id.startsWith('bot-') ? 1 : 0,
    showSymbol: false,
    connectNulls: false,
    data: pick(key),
    lineStyle: { width: 1.6, color },
    itemStyle: { color },
    ...extra
  });

  if (tpVisibleSeries.apr90d) {
    seriesList.push(line('top-apr90d', '90D 基差 APR', 'apr90d', '#f59e0b', { smooth: 0.2, lineStyle: { width: 2.2, color: '#f59e0b' } }));
  }
  if (tpVisibleSeries.hurdle) {
    seriesList.push(line('top-hurdle', '机构门槛 (美债+3.5%)', 'hurdle', '#ec4899', { lineStyle: { width: 1.6, color: '#ec4899', type: 'dashed' } }));
  }
  if (tpVisibleSeries.tbill) {
    seriesList.push(line('top-tbill', '3M 美债', 'tbill', '#f43f5e', { lineStyle: { width: 1.4, color: '#f43f5e', type: 'dotted' } }));
  }
  if (tpVisibleSeries.allCurves) {
    seriesList.push(line('top-funding', '0D 资金费率 (OI加权 7D均) APR', 'fundingApr', '#a1a1aa', { lineStyle: { width: 1, color: '#a1a1aa', opacity: 0.7 } }));
    seriesList.push(line('top-cq', '当季 APR', 'cqApr', '#38bdf8', { lineStyle: { width: 1.3, color: '#38bdf8' } }));
    seriesList.push(line('top-nq', '次季 APR', 'nqApr', '#10b981', { lineStyle: { width: 1.3, color: '#10b981' } }));
  }
  if (tpVisibleSeries.carryScore) {
    seriesList.push({
      ...line('top-carryScore', '套利评分 (0-100)', 'carryScore', '#818cf8', { smooth: 0.25, lineStyle: { width: 2, color: '#818cf8' } }),
      yAxisIndex: 2,
      markLine: {
        silent: true,
        symbol: 'none',
        data: [
          { yAxis: 65, lineStyle: { color: 'rgba(16, 185, 129, 0.45)', type: 'dashed', width: 1 }, label: { show: true, position: 'insideEndTop', formatter: '优质 65', color: '#10b981', fontSize: 10 } },
          { yAxis: 45, lineStyle: { color: 'rgba(56, 189, 248, 0.4)', type: 'dashed', width: 1 }, label: { show: true, position: 'insideEndTop', formatter: '合格 45', color: '#38bdf8', fontSize: 10 } },
          { yAxis: 30, lineStyle: { color: 'rgba(245, 158, 11, 0.4)', type: 'dashed', width: 1 }, label: { show: true, position: 'insideEndTop', formatter: '边际 30', color: '#f59e0b', fontSize: 10 } }
        ]
      }
    });
  }
  if (tpVisibleSeries.btcPrice) {
    seriesList.push({
      ...line('top-btcPrice', 'BTC 价格 (USD)', 'btcPrice', '#94a3b8', { z: 1, lineStyle: { width: 1.4, color: '#94a3b8', opacity: 0.85 } }),
      yAxisIndex: 3
    });
  }

  if (tpVisibleSeries.spreadTerm) {
    seriesList.push(line('bot-spreadTerm', '90D − 资金费率 期限斜率', 'spreadTerm', '#38bdf8', {
      lineStyle: { width: 1.8, color: '#38bdf8' },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: 'rgba(56, 189, 248, 0.18)' },
          { offset: 1, color: 'rgba(56, 189, 248, 0.0)' }
        ])
      },
      markLine: {
        silent: true,
        symbol: 'none',
        data: [{ yAxis: 0, lineStyle: { color: colors.gridLineStrong, type: 'dashed', width: 1 }, label: { show: true, position: 'end', formatter: '0%', color: '#71717a', fontSize: 10 } }]
      }
    }));
  }
  if (tpVisibleSeries.spreadShort) {
    seriesList.push(line('bot-spreadShort', '当季 − 资金费率 短端利差', 'spreadShort', '#a855f7'));
  }
  if (tpVisibleSeries.spreadCalendar) {
    seriesList.push(line('bot-spreadCalendar', '次季 − 当季 跨期斜率', 'spreadCalendar', '#10b981'));
  }

  const tooltipRow = (p, valueHtml) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin:2px 0;">
    <span style="color:${colors.textSecondary};"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color};margin-right:6px;"></span>${p.seriesName}:</span>
    ${valueHtml}
  </div>`;

  // Fixed pixel margins (no containLabel) so both grids share the same plot width
  const tpGridRight = 24 + (tpVisibleSeries.carryScore ? 44 : 0) + (tpVisibleSeries.btcPrice ? 52 : 0);
  const option = {
    backgroundColor: 'transparent',
    animation: false,
    grid: [
      { left: 64, right: tpGridRight, top: '6%', height: '42%' },
      { left: 64, right: tpGridRight, top: '55%', height: '35%' }
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1], win })],
    axisPointer: {
      link: [{ xAxisIndex: 'all' }],
      label: { backgroundColor: colors.axisPointerBg, fontFamily: 'JetBrains Mono', fontSize: 11 }
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      borderWidth: 1,
      padding: [10, 14],
      textStyle: { color: colors.tooltipText, fontFamily: 'JetBrains Mono', fontSize: 12 },
      formatter: function (params) {
        if (!params || !params.length) return '';
        const row = sliced[params[0].dataIndex] || {};
        let html = `<div style="font-weight:600;margin-bottom:6px;color:${colors.tooltipTitle};">${params[0].name}</div>`;

        const topItems = params.filter(p => p.seriesId && p.seriesId.startsWith('top-') && p.value != null);
        if (topItems.length) {
          html += `<div style="font-size:11px;color:${colors.textSecondary};border-bottom:1px solid ${colors.tooltipDivider};padding-bottom:2px;">基差与套利评分:</div>`;
          topItems.forEach(p => {
            const v = Number(p.value);
            if (p.seriesId === 'top-btcPrice') {
              html += tooltipRow(p, `<span style="font-weight:700;color:${p.color};">$${Math.round(v).toLocaleString('en-US')}</span>`);
            } else if (p.seriesId === 'top-carryScore') {
              const col = tpScoreColor(v);
              html += tooltipRow(p, `<span style="font-weight:700;color:${col};">${v.toFixed(1)} <span style="font-size:10px;padding:1px 5px;border-radius:3px;background:${col}22;">${tpScoreTierLabel(v)}</span></span>`);
            } else {
              html += tooltipRow(p, `<span style="font-weight:700;color:${p.color};">${v.toFixed(2)}%</span>`);
            }
          });
          if (row.cqValid === false) {
            html += `<div style="font-size:10px;color:${colors.textMuted};margin-top:2px;">当季距交割 ${row.cqDays}D (&lt;7D)，已从曲线剔除</div>`;
          }
        }

        const botItems = params.filter(p => p.seriesId && p.seriesId.startsWith('bot-') && p.value != null);
        if (botItems.length) {
          html += `<div style="font-size:11px;color:${colors.textSecondary};margin-top:6px;border-bottom:1px solid ${colors.tooltipDivider};padding-bottom:2px;">真实期限利差:</div>`;
          botItems.forEach(p => {
            const v = Number(p.value);
            html += tooltipRow(p, `<span style="font-weight:700;color:${v >= 0 ? '#38bdf8' : '#f43f5e'};">${tpPct(v)}</span>`);
          });
        }
        return html;
      }
    },
    xAxis: [
      {
        type: 'category', gridIndex: 0, data: dates, boundaryGap: false,
        axisLine: { lineStyle: { color: colors.axisLine } }, axisTick: { show: false }, axisLabel: { show: false }
      },
      {
        type: 'category', gridIndex: 1, data: dates, boundaryGap: false,
        axisLine: { lineStyle: { color: colors.axisLine } }, axisTick: { show: false },
        axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', fontSize: 11, showMinLabel: true, showMaxLabel: true }
      }
    ],
    yAxis: [
      {
        type: 'value', gridIndex: 0, name: '基差 APR (%)',
        nameTextStyle: { color: colors.tickColor, fontSize: 11 },
        axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', formatter: '{value}%' },
        splitLine: { lineStyle: { color: colors.gridLine } }
      },
      {
        type: 'value', gridIndex: 1, name: '期限利差 (%)',
        nameTextStyle: { color: colors.tickColor, fontSize: 11 },
        axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', formatter: '{value}%' },
        splitLine: { lineStyle: { color: colors.gridLine } }
      },
      {
        type: 'value', gridIndex: 0, position: 'right', min: 0, max: 100, name: '评分',
        nameTextStyle: { color: '#818cf8', fontSize: 10, fontFamily: 'JetBrains Mono' },
        axisLabel: { color: '#818cf8', fontFamily: 'JetBrains Mono', fontSize: 10 },
        splitLine: { show: false },
        show: tpVisibleSeries.carryScore
      },
      {
        type: 'value', gridIndex: 0, position: 'right', offset: tpVisibleSeries.carryScore ? 48 : 0, scale: true, name: 'BTC (USD)',
        nameTextStyle: { color: '#94a3b8', fontSize: 10, fontFamily: 'JetBrains Mono' },
        axisLabel: { color: '#94a3b8', fontFamily: 'JetBrains Mono', fontSize: 10, formatter: v => `$${Math.round(v / 1000)}k` },
        splitLine: { show: false },
        show: tpVisibleSeries.btcPrice
      }
    ],
    series: seriesList
  };

  termPremiumChartInstance.setOption(option, true);
  setTimeout(() => {
    if (termPremiumChartInstance) termPremiumChartInstance.resize();
  }, 50);
}

/**
 * Initialize Term Premium UI event listeners
 */
function initTermPremiumEvents() {
  if (tpTimeframeSelector) {
    tpTimeframeSelector.addEventListener('click', (e) => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn) return;
      const days = btn.dataset.days;
      if (!days || days === currentTpTimeframe) return;

      currentTpTimeframe = days;
      tpTimeframeSelector.querySelectorAll('.timeframe-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      tpZoomReset = true;
      try { renderTermPremiumChart(); } finally { tpZoomReset = false; }
    });
  }

  function setupToggle(id, key) {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('click', () => {
      tpVisibleSeries[key] = !tpVisibleSeries[key];
      btn.classList.toggle('active', tpVisibleSeries[key]);
      btn.classList.toggle('inactive', !tpVisibleSeries[key] && key !== 'allCurves');
      if (key === 'allCurves') {
        btn.querySelector('span:last-child').textContent = tpVisibleSeries.allCurves ? '收起真实期限点' : '展开真实期限点';
      }
      renderTermPremiumChart();
    });
  }

  setupToggle('btn-toggle-spread-term', 'spreadTerm');
  setupToggle('btn-toggle-spread-short', 'spreadShort');
  setupToggle('btn-toggle-spread-calendar', 'spreadCalendar');
  setupToggle('btn-toggle-apr90d', 'apr90d');
  setupToggle('btn-toggle-hurdle', 'hurdle');
  setupToggle('btn-toggle-tbill', 'tbill');
  setupToggle('btn-toggle-carry-score', 'carryScore');
  setupToggle('btn-toggle-btc-price', 'btcPrice');
  setupToggle('btn-toggle-all-curves', 'allCurves');

  window.addEventListener('resize', () => {
    if (termPremiumChartInstance) termPremiumChartInstance.resize();
  });
}

// ============================================================================
// Module 2-B: ETF flows × basis-arbitrage capital linkage Controller
// ============================================================================

let rawEtfLinkageData = null;
let elWeeklyChartInstance = null;
let elDecompChartInstance = null;
let elLeadLagChartInstance = null;
let elOiChartInstance = null;
let elScatterChartInstance = null;
let elFlowUnit = 'btc';
let elOiUnit = 'usd';
let elShowCmeOi = false;

function elFmtBtc(v, signed = true) {
  if (v == null || !isFinite(v)) return '--';
  const sign = signed && v > 0 ? '+' : '';
  const abs = Math.abs(v);
  const body = abs >= 1000 ? `${(v / 1000).toFixed(1)}k` : v.toFixed(0);
  return `${sign}${body} BTC`;
}
function elFmtUsd(v, signed = true) {
  if (v == null || !isFinite(v)) return '--';
  const sign = signed && v > 0 ? '+' : (v < 0 ? '-' : '');
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(0)}M`;
  return `${sign}$${abs.toFixed(0)}`;
}
function elFmtNum(v, d = 2) {
  return v == null || !isFinite(v) ? '--' : Number(v).toFixed(d);
}
function elFmtShare(v) {
  return v == null || !isFinite(v) ? '--' : `${(v * 100).toFixed(0)}%`;
}

function elInitChart(instance, id) {
  if (instance) return instance;
  const dom = document.getElementById(id);
  return dom ? echarts.init(dom, getEchartsTheme()) : null;
}

async function loadEtfLinkageData(force = false) {
  const status = document.getElementById('el-status');
  try {
    const resp = await fetch(`/api/etf-linkage${force ? '?force=1' : ''}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || `HTTP ${resp.status}`);
    dhUpdate('etf', json.dataHealth);
    rawEtfLinkageData = json;
    if (status) {
      status.textContent = json.stale ? '⚠ 上游数据暂不可用，显示最近一次缓存结果' : '';
      status.classList.toggle('error', !!json.stale);
    }
    renderEtfLinkage();
    followRevalidation('etf', json, () => loadEtfLinkageData(false));
  } catch (err) {
    dhFail('etf', err);
    console.error('[ETF Linkage] Failed to load:', err);
    if (status) {
      status.textContent = `ETF 联动数据加载失败：${err.message}`;
      status.classList.add('error');
    }
  }
}

function renderEtfLinkage() {
  const d = rawEtfLinkageData;
  if (!d) return;
  const setText = (id, text, color) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (color !== undefined) el.style.color = color || '';
  };

  // Header
  const pill = document.getElementById('el-verdict-pill');
  if (pill && d.verdict) {
    pill.textContent = `${d.verdict.levelLabel} ${d.verdict.passed}/${d.verdict.total}`;
    pill.className = `el-verdict-pill ${d.verdict.level.toLowerCase()}`;
  }
  const lastWeek = d.weeks?.[d.weeks.length - 1];
  const fr = d.freshness || {};
  const short = s => (s ? s.slice(5) : '--');
  setText('el-update-time', `ETF 日流量截至 ${short(fr.etfFlowLatest)} · CME 持仓截至 ${short(fr.cotLatest || lastWeek?.weekEnd)} · OI 截至 ${short(fr.oiLatest)} · 生成 ${formatUTC8(d.generatedAt, false)}${d.mirroredFrom === 'upstream' ? ' · 经线上转发' : ''}`);

  // KPIs
  const full = d.hedgeRatio?.full || {};
  const rec = d.hedgeRatio?.recent || {};
  const betaColor = b => (b == null ? '' : b >= 0.3 ? '#10b981' : b >= 0.15 ? '#f59e0b' : '#f43f5e');
  setText('el-kpi-beta', elFmtNum(full.beta), betaColor(full.beta));
  setText('el-kpi-beta-sub', `t=${elFmtNum(full.tBeta, 1)} · R²=${elFmtNum(full.r2)} · n=${full.n ?? '--'}`);
  setText('el-kpi-beta12', elFmtNum(rec.beta), betaColor(rec.beta));
  setText('el-kpi-beta12-sub', `R²=${elFmtNum(rec.r2)} · 相关=${elFmtNum(rec.corr)}`);
  setText('el-kpi-arbshare', elFmtShare(d.arbShare12w));
  setText('el-kpi-arbshare-sub', `全样本 ${elFmtShare(d.arbShareAll)}`);
  const cd = d.carryDependence || {};
  setText('el-kpi-split', `${elFmtNum(cd.high?.beta)} / ${elFmtNum(cd.low?.beta)}`);
  setText('el-kpi-split-sub', `${cd.high?.weeks ?? '--'} 周 / ${cd.low?.weeks ?? '--'} 周 · 交互 t=${elFmtNum(cd.interaction?.tInteraction, 1)}`);
  const us = d.unwindSync || {};
  setText('el-kpi-sync', elFmtShare(us.syncShareSubTbill));
  setText('el-kpi-sync-sub', `低于美债周 vs 其他周 ${elFmtShare(us.syncShareOther)}`);
  const lead1 = (d.leadLag || []).find(l => l.lag === 1);
  const lag1 = (d.leadLag || []).find(l => l.lag === -1);
  setText('el-kpi-lead', elFmtNum(lead1?.corrFlow));
  setText('el-kpi-lead-sub', `反向（流入 → 基差变化）${elFmtNum(lag1?.corrFlow)}`);
  if (lastWeek) {
    setText('el-kpi-lf', elFmtBtc(lastWeek.lfNetShortBtc, false));
    const pend = d.pendingWeeks || [];
    const pendText = pend.length
      ? ` · 周报后 ETF ${pend.reduce((a, w) => a + w.etfDays, 0)} 日 ${elFmtBtc(pend.reduce((a, w) => a + w.etfFlowBtc, 0))}`
      : ` · ETF ${elFmtBtc(lastWeek.etfFlowBtc)}`;
    setText('el-kpi-lf-sub', `周变化 ${elFmtBtc(lastWeek.dLfNetShortBtc)}${pendText}`);
  }

  // Verdict checks
  setText('el-verdict-count', d.verdict ? `${d.verdict.passed}/${d.verdict.total} 通过` : '--');
  setText('el-verdict-summary', d.verdict?.summary || '--');
  const list = document.getElementById('el-check-list');
  if (list && d.verdict?.checks) {
    const marks = ['①', '②', '③', '④', '⑤'];
    list.innerHTML = d.verdict.checks.map((c, i) => `<li class="${c.pass ? 'pass' : 'fail'}">
      <span class="el-check-mark">${marks[i] || ''} ${c.pass ? '✓' : '✗'}</span>
      <span class="el-check-label">${escapeHtml(c.label)}</span>
      <span class="el-check-detail">${escapeHtml(c.detail)}</span>
    </li>`).join('');
  }

  // Episodes
  const body = document.getElementById('el-episode-body');
  if (body) {
    const eps = d.unwindEpisodes || [];
    setText('el-episode-count', `${eps.length} 段`);
    body.innerHTML = eps.length
      ? eps.map(ep => {
        const tag = ep.jointUnwind
          ? '<span class="el-tag pos">ETF 流出 + 空头回补</span>'
          : '<span class="el-tag neutral">未同步</span>';
        return `<tr>
          <td>${escapeHtml(ep.start)} → ${escapeHtml(ep.end)}${ep.ongoing ? ' (进行中)' : ''}</td>
          <td>${ep.weeks}</td>
          <td style="color:#f43f5e;">${tpPct(ep.minCarry)}</td>
          <td style="color:${ep.cumFlowBtc >= 0 ? '#10b981' : '#f43f5e'};">${elFmtBtc(ep.cumFlowBtc)} (${elFmtUsd(ep.cumFlowUsd)})</td>
          <td style="color:${ep.cumDLfNetShortBtc >= 0 ? '#10b981' : '#f43f5e'};">${elFmtBtc(ep.cumDLfNetShortBtc)}</td>
          <td>${tag}</td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="6">样本期内基差未低于美债</td></tr>';
  }

  // Caveats
  const cav = document.getElementById('el-caveats');
  if (cav && d.metadata) {
    const src = d.metadata.sources || {};
    cav.innerHTML = [
      `<span><strong class="text-cyan">数据:</strong> ${escapeHtml(src.etfFlows || '')} · ${escapeHtml(src.cme || '')}</span>`,
      `<span><strong class="text-cyan">对齐:</strong> ${escapeHtml(d.metadata.weekDefinition || '')}</span>`,
      ...(d.metadata.caveats || []).map(t => `<span>· ${escapeHtml(t)}</span>`)
    ].join('');
  }

  renderElWeeklyChart();
  renderElScatterChart();
  renderElLeadLagChart();
  renderElDecompChart();
  renderElOiChart();
}

function elTooltipBase(colors) {
  return {
    trigger: 'axis',
    confine: true,
    backgroundColor: colors.tooltipBg,
    borderColor: colors.tooltipBorder,
    borderWidth: 1,
    padding: [8, 12],
    textStyle: { color: colors.tooltipText, fontFamily: 'JetBrains Mono', fontSize: 12 }
  };
}

function elAxisCommon(colors) {
  return {
    axisLine: { lineStyle: { color: colors.axisLine } },
    axisTick: { show: false },
    axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', fontSize: 10 },
    splitLine: { lineStyle: { color: colors.gridLine } }
  };
}

function renderElWeeklyChart() {
  const d = rawEtfLinkageData;
  if (!d?.weeks?.length) return;
  elWeeklyChartInstance = elInitChart(elWeeklyChartInstance, 'el-weekly-echarts');
  if (!elWeeklyChartInstance) return;
  const colors = getChartThemeColors();
  // Confirmed COT weeks, then provisional weeks whose ETF flows are in but CME positioning is not
  const pending = d.pendingWeeks || [];
  const weeks = d.weeks.concat(pending);
  const labels = weeks.map(w => (w.provisional ? `${w.weekEnd} 进行中` : w.weekEnd));
  const usd = elFlowUnit === 'usd';
  const flow = weeks.map(w => (usd ? w.etfFlowUsd : w.etfFlowBtc));
  const dLf = weeks.map(w => (w.dLfNetShortBtc == null ? null : (usd ? (w.btcPrice ? w.dLfNetShortBtc * w.btcPrice : null) : w.dLfNetShortBtc)));
  const fmtAxis = v => (usd ? elFmtUsd(v, false) : `${Math.round(v / 1000)}k`);
  const rolling = d.hedgeRatio?.rolling || [];
  const common = elAxisCommon(colors);
  const pendingTooltip = w => {
    const daily = (w.dailyFlows || []).map(f => `<div style="padding-left:8px;">${f.date.slice(5)}: ${elFmtBtc(f.flowBtc)} (${elFmtUsd(f.flowUsd)})</div>`).join('');
    return `<div style="font-weight:600;margin-bottom:4px;">周截至 ${w.weekEnd} · 进行中</div>
      <div>ETF 已公布 ${w.etfDays} 个交易日（${w.etfFrom.slice(5)} → ${w.etfTo.slice(5)}）</div>
      <div>ETF 累计净流入: <b>${elFmtBtc(w.etfFlowBtc)}</b> (${elFmtUsd(w.etfFlowUsd)})</div>
      ${daily}
      <div>90D 超额美债（期内均值）: ${tpPct(w.excessOverTBill)} · BTC $${w.btcPrice ? w.btcPrice.toLocaleString('en-US') : '--'}</div>
      <div style="margin-top:4px;color:#f59e0b;">CME 杠杆基金持仓：预计 CFTC 于 ${w.cotExpectedRelease}（美国日期，节假日顺延）发布</div>
      <div style="color:${colors.textSecondary};">本周暂不计入 β、R² 与各项检验</div>`;
  };

  const win = keptZoomWindow(elWeeklyChartInstance);
  elWeeklyChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: [
      { left: 64, right: 108, top: 30, height: '50%' },
      { left: 64, right: 108, top: '69%', height: '18%' }
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1], win })],
    legend: {
      top: 0,
      textStyle: { color: colors.textSecondary, fontSize: 11 },
      data: ['ETF 周净流入', 'CME 杠杆基金净空头 Δ', '90D 超额美债', 'BTC 价格', '12 周滚动 β', '12 周 R²']
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const w = weeks[params[0].dataIndex];
        const r = rolling[params[0].dataIndex] || {};
        if (!w) return '';
        if (w.provisional) return pendingTooltip(w);
        return `<div style="font-weight:600;margin-bottom:4px;">周截至 ${w.weekEnd}（${w.etfDays} 个交易日）</div>
          <div>ETF 净流入: <b>${elFmtBtc(w.etfFlowBtc)}</b> (${elFmtUsd(w.etfFlowUsd)})</div>
          <div>杠杆基金净空头 Δ: <b>${elFmtBtc(w.dLfNetShortBtc)}</b>（存量 ${elFmtBtc(w.lfNetShortBtc, false)}）</div>
          <div>资管净多头 Δ: ${elFmtBtc(w.dAmNetLongBtc)} · CME OI Δ: ${elFmtBtc(w.dCmeOiBtc)}</div>
          <div>套利匹配: ${elFmtBtc(w.arbMatchedBtc)} · 方向性: ${elFmtBtc(w.directionalBtc)}</div>
          <div>90D 超额美债: ${tpPct(w.excessOverTBill)} · BTC $${w.btcPrice ? w.btcPrice.toLocaleString('en-US') : '--'}</div>
          <div style="margin-top:4px;color:${colors.textSecondary};">12 周 β ${elFmtNum(r.beta)} · R² ${elFmtNum(r.r2)}</div>`;
      }
    },
    xAxis: [
      { type: 'category', gridIndex: 0, data: labels, ...common, axisLabel: { show: false }, splitLine: { show: false } },
      { type: 'category', gridIndex: 1, data: labels, ...common, splitLine: { show: false } }
    ],
    yAxis: [
      { type: 'value', gridIndex: 0, ...common, axisLabel: { ...common.axisLabel, formatter: fmtAxis }, name: usd ? 'USD' : 'BTC', nameTextStyle: { color: colors.tickColor, fontSize: 10 } },
      { type: 'value', gridIndex: 0, position: 'right', ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, color: '#f59e0b', formatter: '{value}%' }, name: '超额', nameTextStyle: { color: '#f59e0b', fontSize: 10 } },
      { type: 'value', gridIndex: 0, position: 'right', offset: 48, scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, color: '#94a3b8', formatter: v => `$${Math.round(v / 1000)}k` } },
      { type: 'value', gridIndex: 1, ...common, name: 'β / R²', nameTextStyle: { color: colors.tickColor, fontSize: 10 } }
    ],
    series: [
      {
        name: 'ETF 周净流入', type: 'bar', xAxisIndex: 0, yAxisIndex: 0, barMaxWidth: 8,
        data: flow.map((v, i) => {
          const fill = v >= 0 ? 'rgba(16,185,129,' : 'rgba(244,63,94,';
          // Provisional weeks: faint fill with a dashed outline
          return weeks[i].provisional
            ? { value: v, itemStyle: { color: `${fill}0.25)`, borderColor: `${fill}0.9)`, borderWidth: 1, borderType: 'dashed' } }
            : { value: v, itemStyle: { color: `${fill}0.75)` } };
        }),
        itemStyle: { color: '#10b981' },
        markArea: pending.length ? {
          silent: true,
          itemStyle: { color: 'rgba(245,158,11,0.07)' },
          label: { show: true, position: 'insideTop', color: '#f59e0b', fontSize: 10, formatter: '待 CFTC 周报' },
          data: [[{ xAxis: labels[d.weeks.length] }, { xAxis: labels[labels.length - 1] }]]
        } : undefined
      },
      {
        name: 'CME 杠杆基金净空头 Δ', type: 'line', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false,
        data: dLf, lineStyle: { width: 1.8, color: '#a855f7' }, itemStyle: { color: '#a855f7' }
      },
      {
        name: '90D 超额美债', type: 'line', xAxisIndex: 0, yAxisIndex: 1, showSymbol: false, connectNulls: false,
        data: weeks.map(w => w.excessOverTBill), lineStyle: { width: 1.6, color: '#f59e0b' }, itemStyle: { color: '#f59e0b' },
        markLine: { silent: true, symbol: 'none', data: [{ yAxis: 0, lineStyle: { color: 'rgba(245,158,11,0.35)', type: 'dashed' }, label: { show: false } }] }
      },
      {
        name: 'BTC 价格', type: 'line', xAxisIndex: 0, yAxisIndex: 2, showSymbol: false, z: 1,
        data: weeks.map(w => w.btcPrice), lineStyle: { width: 1.2, color: '#94a3b8', opacity: 0.8 }, itemStyle: { color: '#94a3b8' }
      },
      {
        name: '12 周滚动 β', type: 'line', xAxisIndex: 1, yAxisIndex: 3, showSymbol: false, connectNulls: false,
        data: rolling.map(r => r.beta), lineStyle: { width: 1.8, color: '#818cf8' }, itemStyle: { color: '#818cf8' },
        markLine: { silent: true, symbol: 'none', data: [{ yAxis: 0, lineStyle: { color: colors.gridLineStrong, type: 'dashed' }, label: { show: false } }] }
      },
      {
        name: '12 周 R²', type: 'line', xAxisIndex: 1, yAxisIndex: 3, showSymbol: false, connectNulls: false,
        data: rolling.map(r => r.r2), lineStyle: { width: 1.2, color: '#38bdf8', type: 'dotted' }, itemStyle: { color: '#38bdf8' }
      }
    ]
  }, true);
}

/**
 * ② Weekly ETF flow (x) vs ΔCME leveraged-fund net short (y), split by carry above / below T-Bill.
 * Each fitted line's slope is that group's β, so a steeper high-carry line would mean hedging
 * intensifies when the basis trade pays.
 */
function renderElScatterChart() {
  const d = rawEtfLinkageData;
  if (!d?.weeks?.length) return;
  elScatterChartInstance = elInitChart(elScatterChartInstance, 'el-scatter-echarts');
  if (!elScatterChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const weeks = d.weeks.filter(w => w.excessOverTBill != null);
  const point = w => ({ value: [w.etfFlowBtc, w.dLfNetShortBtc], week: w });
  const high = weeks.filter(w => w.excessOverTBill > 0).map(point);
  const low = weeks.filter(w => w.excessOverTBill <= 0).map(point);
  const xs = weeks.map(w => w.etfFlowBtc);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const fitLine = fit => (fit?.beta != null && fit?.alpha != null
    ? [[xMin, fit.alpha + fit.beta * xMin], [xMax, fit.alpha + fit.beta * xMax]]
    : []);
  const cd = d.carryDependence || {};
  const full = d.hedgeRatio?.full || {};
  const kFmt = v => `${Math.round(v / 1000)}k`;

  elScatterChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 56, right: 16, top: 58, bottom: 42 },
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: {
      ...elTooltipBase(colors),
      trigger: 'item',
      formatter: p => {
        if (!p.data?.week) return `${p.seriesName}`;
        const w = p.data.week;
        return `<div style="font-weight:600;">周截至 ${w.weekEnd}</div>
          <div>ETF 净流入: ${elFmtBtc(w.etfFlowBtc)}</div>
          <div>杠杆基金净空头 Δ: ${elFmtBtc(w.dLfNetShortBtc)}</div>
          <div>超额基差: ${tpPct(w.excessOverTBill)}</div>`;
      }
    },
    xAxis: {
      type: 'value', name: 'ETF 周净流入 (BTC)', nameLocation: 'middle', nameGap: 26,
      nameTextStyle: { color: colors.tickColor, fontSize: 10 },
      ...common, axisLabel: { ...common.axisLabel, formatter: kFmt }
    },
    yAxis: {
      type: 'value', name: 'Δ 净空头 (BTC)', nameTextStyle: { color: colors.tickColor, fontSize: 10 },
      ...common, axisLabel: { ...common.axisLabel, formatter: kFmt }
    },
    series: [
      { name: `超额基差 > 0（${high.length} 周）`, type: 'scatter', symbolSize: 6, data: high, itemStyle: { color: 'rgba(16,185,129,0.65)' } },
      { name: `超额基差 ≤ 0（${low.length} 周）`, type: 'scatter', symbolSize: 6, data: low, itemStyle: { color: 'rgba(244,63,94,0.7)' } },
      { name: `高基差 β=${elFmtNum(cd.high?.beta)}`, type: 'line', showSymbol: false, data: fitLine(cd.high), lineStyle: { width: 2, color: '#10b981' }, itemStyle: { color: '#10b981' }, tooltip: { show: false } },
      { name: `低基差 β=${elFmtNum(cd.low?.beta)}`, type: 'line', showSymbol: false, data: fitLine(cd.low), lineStyle: { width: 2, color: '#f43f5e' }, itemStyle: { color: '#f43f5e' }, tooltip: { show: false } },
      { name: `全样本 β=${elFmtNum(full.beta)}`, type: 'line', showSymbol: false, data: fitLine(full), lineStyle: { width: 1.4, color: colors.crossColor, type: 'dashed' }, itemStyle: { color: colors.crossColor }, tooltip: { show: false } }
    ]
  }, true);
}

function renderElDecompChart() {
  const d = rawEtfLinkageData;
  if (!d?.decomposition?.length) return;
  elDecompChartInstance = elInitChart(elDecompChartInstance, 'el-decomp-echarts');
  if (!elDecompChartInstance) return;
  const colors = getChartThemeColors();
  const rows = d.decomposition;
  const common = elAxisCommon(colors);
  const win = keptZoomWindow(elDecompChartInstance);
  elDecompChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 60, right: 16, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: {
      ...elTooltipBase(colors),
      valueFormatter: v => elFmtBtc(v)
    },
    xAxis: { type: 'category', data: rows.map(r => r.weekEnd), ...common, splitLine: { show: false } },
    yAxis: { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: v => `${Math.round(v / 1000)}k` }, name: 'BTC', nameTextStyle: { color: colors.tickColor, fontSize: 10 } },
    series: [
      { name: 'ETF 累计净流入', type: 'line', showSymbol: false, data: rows.map(r => r.cumFlowBtc), lineStyle: { width: 2.2, color: '#f59e0b' }, itemStyle: { color: '#f59e0b' } },
      { name: '套利匹配 (CME 新增空头)', type: 'line', showSymbol: false, data: rows.map(r => r.cumArbBtc), lineStyle: { width: 1.8, color: '#a855f7' }, itemStyle: { color: '#a855f7' } },
      { name: '方向性剩余', type: 'line', showSymbol: false, data: rows.map(r => r.cumDirectionalBtc), lineStyle: { width: 1.8, color: '#10b981' }, itemStyle: { color: '#10b981' } }
    ]
  }, true);
}

function renderElLeadLagChart() {
  const d = rawEtfLinkageData;
  if (!d?.leadLag?.length) return;
  elLeadLagChartInstance = elInitChart(elLeadLagChartInstance, 'el-leadlag-echarts');
  if (!elLeadLagChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const rows = d.leadLag;
  elLeadLagChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 48, right: 16, top: 34, bottom: 42 },
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: { ...elTooltipBase(colors), valueFormatter: v => elFmtNum(v, 3) },
    xAxis: {
      type: 'category',
      data: rows.map(r => (r.lag > 0 ? `+${r.lag}` : `${r.lag}`)),
      name: 'k (周)，正 = 基差变化领先',
      nameLocation: 'middle',
      nameGap: 26,
      nameTextStyle: { color: colors.tickColor, fontSize: 10 },
      ...common,
      splitLine: { show: false }
    },
    yAxis: { type: 'value', min: -1, max: 1, ...common },
    series: [
      { name: '与 ETF 流入相关', type: 'bar', barMaxWidth: 14, data: rows.map(r => r.corrFlow), itemStyle: { color: '#f59e0b' } },
      { name: '与 CME 空头增量相关', type: 'bar', barMaxWidth: 14, data: rows.map(r => r.corrShort), itemStyle: { color: '#a855f7' } }
    ]
  }, true);
}

function renderElOiChart() {
  const d = rawEtfLinkageData;
  if (!d?.oiPanel?.length) return;
  elOiChartInstance = elInitChart(elOiChartInstance, 'el-oi-echarts');
  if (!elOiChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const usd = elOiUnit === 'usd';
  const rows = d.oiPanel;
  const field = base => rows.map(r => r[`${base}${usd ? 'Usd' : 'Btc'}`] ?? null);
  const fmtAxis = v => (usd ? `$${(v / 1e9).toFixed(0)}B` : `${Math.round(v / 1000)}k`);
  const fmtVal = v => (usd ? elFmtUsd(v, false) : elFmtBtc(v, false));
  const series = [
    { name: 'Binance 期货 OI', type: 'line', showSymbol: false, data: field('binanceFutOi'), lineStyle: { width: 1.6, color: '#f59e0b' }, itemStyle: { color: '#f59e0b' } },
    { name: 'Deribit 期权 OI', type: 'line', showSymbol: false, data: field('deribitOptOi'), lineStyle: { width: 1.6, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' } },
    { name: '离岸对冲合计', type: 'line', showSymbol: false, data: field('offshoreHedgeOi'), lineStyle: { width: 2.4, color: '#a855f7' }, itemStyle: { color: '#a855f7' } }
  ];
  if (elShowCmeOi) {
    series.push({ name: 'CME 期货 OI', type: 'line', showSymbol: false, data: field('cmeFutOi'), lineStyle: { width: 1.4, color: '#f97316', type: 'dashed' }, itemStyle: { color: '#f97316' } });
  }
  const win = keptZoomWindow(elOiChartInstance);
  elOiChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 64, right: 16, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: { ...elTooltipBase(colors), valueFormatter: fmtVal },
    xAxis: { type: 'category', data: rows.map(r => r.date), ...common, splitLine: { show: false } },
    yAxis: { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: fmtAxis } },
    series
  }, true);
}

function disposeEtfLinkageCharts() {
  [elWeeklyChartInstance, elScatterChartInstance, elDecompChartInstance, elLeadLagChartInstance, elOiChartInstance].forEach(ch => {
    if (ch) { try { ch.dispose(); } catch (e) {} }
  });
  elWeeklyChartInstance = elScatterChartInstance = elDecompChartInstance = elLeadLagChartInstance = elOiChartInstance = null;
}

function resizeEtfLinkageCharts() {
  [elWeeklyChartInstance, elScatterChartInstance, elDecompChartInstance, elLeadLagChartInstance, elOiChartInstance].forEach(ch => {
    if (ch) ch.resize();
  });
}

function initEtfLinkageEvents() {
  const bindSegment = (id, onPick) => {
    const seg = document.getElementById(id);
    if (!seg) return;
    seg.addEventListener('click', e => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn) return;
      seg.querySelectorAll('.timeframe-btn').forEach(b => b.classList.toggle('active', b === btn));
      onPick(btn.dataset.unit);
    });
  };
  bindSegment('el-unit-selector', unit => { elFlowUnit = unit; renderElWeeklyChart(); });
  bindSegment('el-oi-unit-selector', unit => { elOiUnit = unit; renderElOiChart(); });
  const cmeBtn = document.getElementById('el-toggle-cme-oi');
  if (cmeBtn) {
    cmeBtn.addEventListener('click', () => {
      elShowCmeOi = !elShowCmeOi;
      cmeBtn.classList.toggle('active', elShowCmeOi);
      renderElOiChart();
    });
  }
  window.addEventListener('resize', resizeEtfLinkageCharts);
}

// ============================================================================
// Module 2-D: Leverage & capital-flow normalization Controller
// ============================================================================

let rawLeverageNorm = null;
let lnFundingChartInstance = null;
let lnOiChartInstance = null;
let lnEtfChartInstance = null;
let lnRatioChartInstance = null;
let lnRange = '730';
let lnZoomReset = false;

function lnFmtPct(v, d = 1) {
  return v == null || !isFinite(v) ? '--' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;
}

/** The user's current slider window, else the selected range counted back from the series' own last date */
function lnZoomWindow(chart, rows) {
  return (!lnZoomReset && keptZoomWindow(chart)) || recentDaysZoomWindow(rows, lnRange);
}

async function loadLeverageNorm(force = false) {
  const status = document.getElementById('ln-status');
  try {
    const resp = await fetch(`/api/leverage-norm${force ? '?force=1' : ''}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || `HTTP ${resp.status}`);
    dhUpdate('leverage', json.dataHealth);
    rawLeverageNorm = json;
    if (status) {
      const notes = [];
      if (json.stale) notes.push('⚠ 上游数据暂不可用，显示最近一次缓存结果');
      if (json.etfError) notes.push(`ETF 面板${json.etf?.stale ? '沿用上一次结果' : '暂不可用'}：${json.etfError}`);
      status.textContent = notes.join(' · ');
      status.classList.toggle('error', notes.length > 0);
    }
    renderLeverageNorm();
    followRevalidation('leverage', json, () => loadLeverageNorm(false));
  } catch (err) {
    dhFail('leverage', err);
    console.error('[Leverage Norm] Failed to load:', err);
    if (status) {
      status.textContent = `归一化数据加载失败：${err.message}`;
      status.classList.add('error');
    }
  }
}

function renderLeverageNorm() {
  const d = rawLeverageNorm;
  if (!d) return;
  const setText = (id, text, color) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (color !== undefined) el.style.color = color || '';
  };
  const s = d.summary || {};
  const fr = d.freshness || {};
  const short = v => (v ? v.slice(5) : '--');
  setText('ln-update-time', `OI 截至 ${short(fr.oiLatest)} · 资金费截至 ${short(fr.fundingLatest)} · ETF 截至 ${short(fr.etfLatest)} · 生成 ${formatUTC8(d.generatedAt, false)}`);

  // KPIs
  const f = s.funding;
  setText('ln-kpi-premium', f ? elFmtUsd(f.premium30dUsd) : '--', f ? (f.premium30dUsd >= 0 ? '#10b981' : '#f43f5e') : '');
  setText('ln-kpi-premium-sub', f ? `${f.longsPay ? '多头付费' : '空头付费'}连续 ${f.streakDays} 天 · 分位 ${elFmtShare(f.percentile)} · 年化 ${elFmtNum(f.fundingApr30d)}%` : '--');
  const o = s.oi;
  setText('ln-kpi-oibtc', o ? elFmtBtc(o.futOiBtc, false) : '--');
  setText('ln-kpi-oibtc-sub', o ? `30 日 ${lnFmtPct(o.btc30)} · 美元 ${lnFmtPct(o.usd30)} · 币价 ${lnFmtPct(o.priceEffect30)}` : '--');
  setText('ln-kpi-dd', o ? `${lnFmtPct(o.drawdownUsd, 0)} / ${lnFmtPct(o.drawdownBtc, 0)}` : '--');
  setText('ln-kpi-dd-sub', o ? `美元高点 ${elFmtUsd(o.peakUsd?.value, false)} @ ${o.peakUsd?.date || '--'}` : '--');
  setText('ln-kpi-share', o ? `${elFmtShare(o.cmeShare)} / ${elFmtShare(o.hyperliquidShare)}` : '--');
  setText('ln-kpi-share-sub', o ? `一年前 ${elFmtShare(o.cmeShare1y)} / ${elFmtShare(o.hyperliquidShare1y)} · ${o.futVenues} 个场所` : '--');
  const e = s.etf;
  const etfColor = { INFLOW: '#10b981', OUTFLOW: '#f43f5e', TURNOVER: '' };
  setText('ln-kpi-etf', e ? lnFmtPct(e.ratio20) : '--', e ? etfColor[e.regime] : '');
  setText('ln-kpi-etf-sub', e ? `${e.regimeLabel} · 均值 ${lnFmtPct(e.mean)} · 分位 ${elFmtShare(e.percentile)}` : (d.etfError ? 'ETF 数据暂不可用' : '--'));
  const op = s.options;
  setText('ln-kpi-ratio', op ? elFmtNum(op.ratio90d) : '--');
  setText('ln-kpi-ratio-sub', op ? `一年前 ${elFmtNum(op.ratio90d1y)} · 当日 ${elFmtNum(op.ratio)}` : '--');

  // Each chart opens with its conclusion
  setText('ln-headline-funding', f?.headline || '--');
  setText('ln-headline-oi', o?.headline || '--');
  setText('ln-headline-etf', e?.headline || (d.etfError ? `ETF 数据暂不可用：${d.etfError}` : '--'));
  setText('ln-headline-options', op?.headline || '--');

  const cav = document.getElementById('ln-caveats');
  if (cav && d.metadata) {
    const src = d.metadata.sources || {};
    const missing = d.etf?.tickers?.missing || [];
    cav.innerHTML = [
      `<span><strong class="text-cyan">数据:</strong> ${escapeHtml(src.oi || '')} · ${escapeHtml(src.funding || '')} · ${escapeHtml(src.etf || '')}</span>`,
      ...(d.metadata.method || []).map(t => `<span>· ${escapeHtml(t)}</span>`),
      ...(d.metadata.caveats || []).map(t => `<span>· ${escapeHtml(t)}</span>`),
      ...(missing.length ? [`<span>· 本次缺成交额、已剔除的 ETF：${escapeHtml(missing.join(', '))}</span>`] : [])
    ].join('');
  }

  renderLnFundingChart();
  renderLnOiChart();
  renderLnEtfChart();
  renderLnRatioChart();
}

function renderLnFundingChart() {
  const d = rawLeverageNorm;
  if (!d?.funding?.length) return;
  lnFundingChartInstance = elInitChart(lnFundingChartInstance, 'ln-funding-echarts');
  if (!lnFundingChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const rows = d.funding.filter(r => r.premium30dUsd != null);
  const priceBy = new Map((d.oi || []).map(r => [r.date, r.price]));
  const win = lnZoomWindow(lnFundingChartInstance, rows);
  lnFundingChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 64, right: 64, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 }, data: ['30 日资金溢价', 'BTC 价格'] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const r = rows[params[0].dataIndex];
        if (!r) return '';
        const who = r.premium30dUsd >= 0 ? '多头 → 空头' : '空头 → 多头';
        return `<div style="font-weight:600;margin-bottom:4px;">${r.date}</div>
          <div>30 日资金溢价（${who}）: <b>${elFmtUsd(r.premium30dUsd)}</b></div>
          <div>30 日年化资金费: ${elFmtNum(r.fundingApr30d)}%</div>
          <div>当日支付: ${elFmtUsd(r.fundingUsd)}</div>
          <div>BTC $${priceBy.get(r.date) ? priceBy.get(r.date).toLocaleString('en-US') : '--'}</div>`;
      }
    },
    xAxis: { type: 'category', data: rows.map(r => r.date), ...common, splitLine: { show: false } },
    yAxis: [
      { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: v => elFmtUsd(v, false) } },
      { type: 'value', position: 'right', scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, color: '#94a3b8', formatter: v => `$${Math.round(v / 1000)}k` } }
    ],
    series: [
      {
        name: '30 日资金溢价', type: 'bar', barCategoryGap: '10%',
        data: rows.map(r => ({ value: r.premium30dUsd, itemStyle: { color: r.premium30dUsd >= 0 ? 'rgba(16,185,129,0.7)' : 'rgba(244,63,94,0.8)' } })),
        itemStyle: { color: '#10b981' },
        markLine: { silent: true, symbol: 'none', data: [{ yAxis: 0, lineStyle: { color: colors.gridLineStrong, type: 'dashed' }, label: { show: false } }] }
      },
      {
        name: 'BTC 价格', type: 'line', yAxisIndex: 1, showSymbol: false, z: 1,
        data: rows.map(r => priceBy.get(r.date) ?? null), lineStyle: { width: 1.2, color: '#94a3b8', opacity: 0.8 }, itemStyle: { color: '#94a3b8' }
      }
    ]
  }, true);
}

function renderLnOiChart() {
  const d = rawLeverageNorm;
  if (!d?.oi?.length) return;
  lnOiChartInstance = elInitChart(lnOiChartInstance, 'ln-oi-echarts');
  if (!lnOiChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const rows = d.oi;
  const dates = rows.map(r => r.date);
  const win = lnZoomWindow(lnOiChartInstance, rows);
  const shareLine = (name, field, color) => ({
    name, type: 'line', xAxisIndex: 1, yAxisIndex: 2, showSymbol: false, connectNulls: false,
    data: rows.map(r => (r[field] == null ? null : r[field] * 100)), lineStyle: { width: 1.4, color }, itemStyle: { color }
  });
  lnOiChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: [
      { left: 64, right: 72, top: 30, height: '54%' },
      { left: 64, right: 72, top: '71%', height: '16%' }
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1], win })],
    legend: {
      top: 0,
      textStyle: { color: colors.textSecondary, fontSize: 11 },
      data: ['期货 OI (USD)', '期货 OI (BTC)', 'CME 份额', 'Binance 份额', 'Hyperliquid 份额']
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const r = rows[params[0].dataIndex];
        if (!r) return '';
        return `<div style="font-weight:600;margin-bottom:4px;">${r.date}</div>
          <div>期货 OI: <b>${elFmtUsd(r.futOiUsd, false)}</b> · <b>${elFmtBtc(r.futOiBtc, false)}</b></div>
          <div style="color:${colors.textSecondary};">当日原始合计 ${elFmtUsd(r.futOiUsdRaw, false)}（${r.futVenues} 个场所）</div>
          <div>永续 OI（剔除 CME）: ${elFmtUsd(r.perpOiUsd, false)}</div>
          <div>份额 CME ${elFmtShare(r.cmeShare)} · Binance ${elFmtShare(r.binanceShare)} · Hyperliquid ${elFmtShare(r.hyperliquidShare)}</div>
          <div>BTC $${r.price ? r.price.toLocaleString('en-US') : '--'}</div>`;
      }
    },
    xAxis: [
      { type: 'category', gridIndex: 0, data: dates, ...common, axisLabel: { show: false }, splitLine: { show: false } },
      { type: 'category', gridIndex: 1, data: dates, ...common, splitLine: { show: false } }
    ],
    yAxis: [
      { type: 'value', gridIndex: 0, scale: true, ...common, axisLabel: { ...common.axisLabel, color: '#f59e0b', formatter: v => `$${(v / 1e9).toFixed(0)}B` } },
      { type: 'value', gridIndex: 0, position: 'right', scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, color: '#38bdf8', formatter: v => `${Math.round(v / 1000)}k` } },
      { type: 'value', gridIndex: 1, min: 0, ...common, axisLabel: { ...common.axisLabel, formatter: '{value}%' } }
    ],
    series: [
      { name: '期货 OI (USD)', type: 'line', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false, data: rows.map(r => r.futOiUsd), lineStyle: { width: 1.8, color: '#f59e0b' }, itemStyle: { color: '#f59e0b' } },
      { name: '期货 OI (BTC)', type: 'line', xAxisIndex: 0, yAxisIndex: 1, showSymbol: false, data: rows.map(r => r.futOiBtc), lineStyle: { width: 2.2, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' } },
      shareLine('CME 份额', 'cmeShare', '#f97316'),
      shareLine('Binance 份额', 'binanceShare', '#eab308'),
      shareLine('Hyperliquid 份额', 'hyperliquidShare', '#10b981')
    ]
  }, true);
}

function renderLnEtfChart() {
  const d = rawLeverageNorm;
  const el = document.getElementById('ln-etf-echarts');
  if (!d?.etf?.rows?.length) {
    if (lnEtfChartInstance) { lnEtfChartInstance.dispose(); lnEtfChartInstance = null; }
    return;
  }
  lnEtfChartInstance = elInitChart(lnEtfChartInstance, 'ln-etf-echarts');
  if (!lnEtfChartInstance || !el) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const rows = d.etf.rows.filter(r => r.ratio20 != null);
  const priceBy = new Map((d.oi || []).map(r => [r.date, r.price]));
  const band = { lineStyle: { color: 'rgba(148,163,184,0.5)', type: 'dashed' }, label: { show: false } };
  const win = lnZoomWindow(lnEtfChartInstance, rows);
  lnEtfChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 52, right: 56, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 }, data: ['净流入 ÷ 成交额', 'BTC 价格'] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const r = rows[params[0].dataIndex];
        if (!r) return '';
        return `<div style="font-weight:600;margin-bottom:4px;">截至 ${r.date}（20 个交易日）</div>
          <div>净流入 ÷ 成交额: <b>${lnFmtPct(r.ratio20)}</b></div>
          <div>净流入 ${elFmtUsd(r.flow20Usd)} · 成交额 ${elFmtUsd(r.volume20Usd, false)}</div>
          <div>当日净流入 ${elFmtUsd(r.flowUsd)} · 当日成交额 ${elFmtUsd(r.volumeUsd, false)}</div>
          <div>BTC $${priceBy.get(r.date) ? priceBy.get(r.date).toLocaleString('en-US') : '--'}</div>`;
      }
    },
    xAxis: { type: 'category', data: rows.map(r => r.date), ...common, splitLine: { show: false } },
    yAxis: [
      { type: 'value', ...common, axisLabel: { ...common.axisLabel, formatter: v => `${Math.round(v * 100)}%` } },
      { type: 'value', position: 'right', scale: true, ...common, splitLine: { show: false }, axisLabel: { ...common.axisLabel, color: '#94a3b8', formatter: v => `$${Math.round(v / 1000)}k` } }
    ],
    series: [
      {
        name: '净流入 ÷ 成交额', type: 'line', showSymbol: false, data: rows.map(r => r.ratio20),
        lineStyle: { width: 1.8, color: '#a855f7' }, itemStyle: { color: '#a855f7' },
        areaStyle: { color: 'rgba(168,85,247,0.08)' },
        markLine: {
          silent: true, symbol: 'none',
          data: [
            { yAxis: 0, lineStyle: { color: colors.gridLineStrong, type: 'solid' }, label: { show: false } },
            { yAxis: 0.05, ...band },
            { yAxis: -0.05, ...band }
          ]
        }
      },
      {
        name: 'BTC 价格', type: 'line', yAxisIndex: 1, showSymbol: false, z: 1,
        data: rows.map(r => priceBy.get(r.date) ?? null), lineStyle: { width: 1.2, color: '#94a3b8', opacity: 0.8 }, itemStyle: { color: '#94a3b8' }
      }
    ]
  }, true);
}

function renderLnRatioChart() {
  const d = rawLeverageNorm;
  if (!d?.oi?.length) return;
  lnRatioChartInstance = elInitChart(lnRatioChartInstance, 'ln-ratio-echarts');
  if (!lnRatioChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const rows = d.oi.filter(r => r.optFutRatio != null);
  const win = lnZoomWindow(lnRatioChartInstance, rows);
  lnRatioChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 48, right: 16, top: 34, bottom: 54 },
    dataZoom: [timeZoomSlider(colors, { win })],
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 }, data: ['90 日均值', '当日'] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const r = rows[params[0].dataIndex];
        if (!r) return '';
        return `<div style="font-weight:600;margin-bottom:4px;">${r.date}</div>
          <div>期权 ÷ 期货 90 日均值: <b>${elFmtNum(r.optFutRatio90d)}</b></div>
          <div>当日: ${elFmtNum(r.optFutRatio)}</div>
          <div>期权 OI ${elFmtBtc(r.optOiBtc, false)} · 期货 OI ${elFmtBtc(r.futOiBtc, false)}</div>`;
      }
    },
    xAxis: { type: 'category', data: rows.map(r => r.date), ...common, splitLine: { show: false } },
    yAxis: { type: 'value', scale: true, ...common },
    series: [
      {
        name: '90 日均值', type: 'line', showSymbol: false, data: rows.map(r => r.optFutRatio90d),
        lineStyle: { width: 2.2, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' },
        markLine: { silent: true, symbol: 'none', data: [{ yAxis: 1, lineStyle: { color: 'rgba(245,158,11,0.6)', type: 'dashed' }, label: { show: true, position: 'insideEndTop', color: '#f59e0b', fontSize: 10, formatter: '期权 = 期货' } }] }
      },
      { name: '当日', type: 'line', showSymbol: false, data: rows.map(r => r.optFutRatio), lineStyle: { width: 1, color: '#64748b', opacity: 0.7 }, itemStyle: { color: '#64748b' } }
    ]
  }, true);
}

function disposeLeverageNormCharts() {
  [lnFundingChartInstance, lnOiChartInstance, lnEtfChartInstance, lnRatioChartInstance].forEach(ch => {
    if (ch) { try { ch.dispose(); } catch (e) {} }
  });
  lnFundingChartInstance = lnOiChartInstance = lnEtfChartInstance = lnRatioChartInstance = null;
}

function resizeLeverageNormCharts() {
  [lnFundingChartInstance, lnOiChartInstance, lnEtfChartInstance, lnRatioChartInstance].forEach(ch => {
    if (ch) ch.resize();
  });
}

function initLeverageNormEvents() {
  const seg = document.getElementById('ln-range-selector');
  if (seg) {
    seg.addEventListener('click', e => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn || btn.dataset.range === lnRange) return;
      lnRange = btn.dataset.range;
      seg.querySelectorAll('.timeframe-btn').forEach(b => b.classList.toggle('active', b === btn));
      // Presets move each slider to the range; the full series stays loaded for dragging back
      lnZoomReset = true;
      try {
        renderLnFundingChart();
        renderLnOiChart();
        renderLnEtfChart();
        renderLnRatioChart();
      } finally {
        lnZoomReset = false;
      }
    });
  }
  window.addEventListener('resize', resizeLeverageNormCharts);
}

// ============================================================================
// Module 1-E / 1-F: Cycle clock & volume / volatility / OI percentiles
// ============================================================================

let rawCycleState = null;
let ccChartInstance = null;
let apChartInstance = null;
let apRange = '1825';
let apZoomReset = false;
let apTimeWindow = null; // kept across notMerge re-renders and the dispose on theme switch
let apYMax = 100; // 100 = full range; 40 = focus on the low band (threshold 20)

const AP_PERCENTILE_TRACKS = [
  { name: '成交量分位', field: 'pVolume', dark: '#38bdf8', light: '#0369a1', titleTop: '31%', top: '35%' },
  { name: 'ATR% 分位', field: 'pAtr', dark: '#a78bfa', light: '#6d28d9', titleTop: '51%', top: '55%' },
  { name: '期货 OI 分位', field: 'pOi', dark: '#f59e0b', light: '#92400e', titleTop: '71%', top: '75%' }
];

function saveApZoomWindows() {
  const kept = keptZoomWindow(apChartInstance);
  if (kept) apTimeWindow = kept;
}

const CC_KIND_LABEL = { cycle_bear: '周期熊市', correction: '牛市中段回撤', undetermined: '未满一年' };
const AP_REGIME_LABEL = { bear_aged: '熊市 · 距高点满一年', bear_young: '熊市 · 距高点不满一年', not_bear: '非熊市' };
const CC_BEAR_COLORS = ['#a78bfa', '#38bdf8', '#10b981', '#f472b6'];

function ccPct(v, d = 0) {
  return v == null || !isFinite(v) ? '--' : `${(v * 100).toFixed(d)}%`;
}
function ccSigned(v, d = 0) {
  return v == null || !isFinite(v) ? '--' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;
}
function ccUsd(v) {
  return v == null || !isFinite(v) ? '--' : `$${Math.round(v).toLocaleString('en-US')}`;
}
function ccSeriesName(e) {
  return `${e.peakDate} 起${e.ongoing ? '（本轮）' : ''}`;
}

async function loadCycleState(force = false) {
  const ccStatus = document.getElementById('cc-status');
  const apStatus = document.getElementById('ap-status');
  try {
    const resp = await fetch(`/api/cycle-state${force ? '?force=1' : ''}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || `HTTP ${resp.status}`);
    // The clock reads only the daily closes; the OI leg (ancillary) must not mark it as fallback
    const dh = json.dataHealth;
    const clockOk = dh && dh.analysisAllowed && Object.values(dh.sources || {}).every(src => src.state === 'OK');
    dhUpdate('cycle_clock', clockOk ? { ...dh, state: 'OK' } : dh);
    dhUpdate('cycle_activity', json.dataHealth);
    rawCycleState = json;
    const stale = json.stale ? ['⚠ Coinbase 日线暂不可用，显示最近一次结果'] : [];
    if (ccStatus) {
      ccStatus.textContent = stale.join(' · ');
      ccStatus.classList.toggle('error', stale.length > 0);
    }
    if (apStatus) {
      const notes = [...stale];
      const oiLeg = (json.activity?.legs || []).find(l => l.key === 'oi');
      if (json.oiError) notes.push(`期货 OI 暂不可用（${json.oiError}）${oiLeg && oiLeg.percentile != null ? '，沿用上一次的 OI 序列' : ''}`);
      apStatus.textContent = notes.join(' · ');
      apStatus.classList.toggle('error', notes.length > 0);
    }
    renderCycleState();
    followRevalidation('cycle', json, () => loadCycleState(false));
  } catch (err) {
    dhFail('cycle_clock', err);
    dhFail('cycle_activity', err);
    console.error('[Cycle State] Failed to load:', err);
    [ccStatus, apStatus].forEach(el => {
      if (!el) return;
      el.textContent = `周期数据加载失败：${err.message}`;
      el.classList.add('error');
    });
  }
}

function renderCycleState() {
  const d = rawCycleState;
  if (!d) return;
  const setText = (id, text, color) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (color !== undefined) el.style.color = color || '';
  };
  const fr = d.freshness || {};
  const c = d.clock || {};
  setText('cc-update-time', `日线截至 ${fr.spotLatest || '--'} · 生成 ${formatUTC8(d.generatedAt, false)}`);
  setText('ap-update-time', `日线截至 ${fr.spotLatest || '--'} · OI 截至 ${fr.oiLatest || '--'}`);

  // Card 1: cycle clock
  setText('cc-kpi-days', c.sinceAth != null ? `${c.sinceAth} 天` : '--');
  setText('cc-kpi-days-sub', c.ath ? `高点 ${c.ath.date} · ${ccUsd(c.ath.close)}` : '--');
  setText('cc-kpi-dd', ccPct(c.drawdown), c.drawdown <= -0.4 ? '#f43f5e' : '');
  setText('cc-kpi-dd-sub', c.lowSinceAth ? `高点后最低 ${c.lowSinceAth.date} · ${ccPct(c.lowSinceAth.drawdown)} · 第 ${c.lowSinceAth.daysFromAth} 天` : '--');
  const ps = c.priorStats;
  const span = (a, b, f) => (a === b ? f(a) : `${f(a)}–${f(b)}`);
  const pctAbs = v => `${Math.round(Math.abs(v) * 100)}%`;
  setText('cc-kpi-trough', ps ? `${span(ps.daysToTroughMin, ps.daysToTroughMax, v => v)} 天` : '--');
  setText('cc-kpi-trough-sub', ps ? `最大回撤 ${span(ps.maxDrawdownShallowest, ps.maxDrawdownDeepest, pctAbs)} · ${ps.n} 轮` : '--');
  setText('cc-kpi-recover', ps ? `${span(ps.daysToRecoverMin, ps.daysToRecoverMax, v => v)} 天` : '--');
  setText('cc-kpi-recover-sub', c.currentKind ? `本轮已 ${c.sinceAth} 天未收复（${CC_KIND_LABEL[c.currentKind] || '--'}）` : '当前不在 ≥ 40% 的回撤阶段');
  setText('cc-headline', c.headline || '--');

  const body = document.getElementById('cc-table-body');
  if (body) {
    body.innerHTML = [...(d.cycles || [])].reverse().map(e => `
      <tr>
        <td>${escapeHtml(e.peakDate)}</td>
        <td>${ccUsd(e.peakClose)}</td>
        <td>${escapeHtml(e.troughDate)} · ${ccUsd(e.troughClose)}</td>
        <td>${e.daysToTrough} 天</td>
        <td style="color:#f43f5e;">${ccPct(e.maxDrawdown)}</td>
        <td>${e.recoveryDate ? escapeHtml(e.recoveryDate) : '未收复'}</td>
        <td>${e.daysToRecover != null ? `${e.daysToRecover} 天` : `已 ${e.daysSincePeak} 天`}</td>
        <td><span class="el-tag ${e.kind === 'cycle_bear' ? 'neg' : 'neutral'}">${escapeHtml(CC_KIND_LABEL[e.kind] || e.kind)}</span></td>
      </tr>`).join('');
  }

  // Card 2: activity percentiles
  const a = d.activity || {};
  const legBy = Object.fromEntries((a.legs || []).map(l => [l.key, l]));
  const stateColor = { low: '#22d3ee', high: '#f59e0b', mid: '' };
  const stateWord = { low: '低位', high: '高位', mid: '中间' };
  const legKpi = (key, rawFmt) => {
    const l = legBy[key];
    const ok = l && l.percentile != null;
    setText(`ap-kpi-${key}`, ok ? `第 ${Math.round(l.percentile)} 分位` : '--', ok ? stateColor[l.state] : '');
    setText(`ap-kpi-${key}-sub`, ok && l.value != null ? `${rawFmt(l.value)} · ${stateWord[l.state] || '--'} · ${l.date}` : '样本不足');
  };
  legKpi('volume', v => `${Math.round(v).toLocaleString('en-US')} BTC/日`);
  legKpi('atr', v => `${Number(v).toFixed(2)}%`);
  legKpi('oi', v => elFmtBtc(v, false));
  setText('ap-kpi-regime', AP_REGIME_LABEL[a.regimeNow] || '--');
  setText('ap-kpi-regime-sub', c.sinceAth != null ? `距高点 ${c.sinceAth} 天 · 回撤 ${ccPct(c.drawdown)}` : '--');
  setText('ap-headline', a.headline || '--');

  const eps = a.episodes || [];
  const done = eps.filter(e => e.ret180 != null);
  const aged = eps.filter(e => e.regime === 'bear_aged');
  const agedYears = [...new Set(aged.map(e => e.start.slice(0, 4)))];
  const others = done.filter(e => e.regime !== 'bear_aged');
  setText('ap-episode-note', eps.length
    ? `共 ${eps.length} 段，180 天结果已出的 ${done.length} 段中之后上涨 ${done.filter(e => e.ret180 > 0).length} 段。“熊市且距高点满一年”的 ${aged.length} 段落在 ${agedYears.join('、') || '--'} 年，按年份算只有 ${agedYears.length} 个独立样本；其他阶段出现的 ${others.length} 段里，180 天后下跌 ${others.filter(e => e.ret180 <= 0).length} 段。这张表只说明市场是否安静，不是入场信号。`
    : '--');
  const apBody = document.getElementById('ap-table-body');
  if (apBody) {
    const retCell = v => (v == null ? '<td>--</td>' : `<td style="color:${v > 0 ? '#10b981' : '#f43f5e'};">${ccSigned(v)}</td>`);
    apBody.innerHTML = [...eps].reverse().map(e => {
      const range = e.end !== e.start ? `${escapeHtml(e.start)} → ${escapeHtml(e.end)}` : escapeHtml(e.start);
      return `
      <tr>
        <td>${range}</td>
        <td>${e.days}</td>
        <td>${ccUsd(e.close)}</td>
        <td>${ccPct(e.drawdown)}</td>
        <td>${e.sinceAth} 天</td>
        <td><span class="el-tag neutral">${escapeHtml(AP_REGIME_LABEL[e.regime] || e.regime)}</span></td>
        <td>${e.pOi != null ? Math.round(e.pOi) : '--'}</td>
        ${retCell(e.ret90)}
        ${retCell(e.ret180)}
      </tr>`;
    }).join('');
  }

  const md = d.metadata || {};
  const strip = (id, sources, notes) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = [
      `<span><strong class="text-cyan">数据:</strong> ${sources.map(escapeHtml).join(' · ')}</span>`,
      ...(notes?.method || []).map(t => `<span>· ${escapeHtml(t)}</span>`),
      ...(notes?.caveats || []).map(t => `<span>· ${escapeHtml(t)}</span>`)
    ].join('');
  };
  strip('cc-caveats', [md.sources?.spot || ''], md.clock);
  strip('ap-caveats', [md.sources?.spot || '', md.sources?.oi || ''], md.activity);

  renderCcChart();
  renderApChart();
}

function renderCcChart() {
  const d = rawCycleState;
  if (!d?.cycles?.length) return;
  ccChartInstance = elInitChart(ccChartInstance, 'cc-echarts');
  if (!ccChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  let bearIdx = 0;
  const legendSelected = {};
  const byName = new Map();
  const series = d.cycles.map(e => {
    const name = ccSeriesName(e);
    byName.set(name, e);
    const isBear = e.kind === 'cycle_bear' && !e.ongoing;
    const color = e.ongoing ? '#f59e0b' : (isBear ? CC_BEAR_COLORS[bearIdx++ % CC_BEAR_COLORS.length] : '#64748b');
    if (!e.ongoing && !isBear) legendSelected[name] = false;
    return {
      name, type: 'line', showSymbol: false, z: e.ongoing ? 5 : 2,
      data: e.path.map(([x, y]) => [x, Number((y * 100).toFixed(2))]),
      lineStyle: { width: e.ongoing ? 2.6 : (isBear ? 1.6 : 1.1), color, type: isBear || e.ongoing ? 'solid' : 'dashed' },
      itemStyle: { color },
      markPoint: {
        symbol: 'circle', symbolSize: 7,
        // Completed troughs sit within a few weeks of each other; label them on hover only
        label: { show: e.ongoing, position: 'bottom', color, fontSize: 10, fontFamily: 'JetBrains Mono', formatter: () => `${e.daysToTrough}d ${Math.round(e.maxDrawdown * 100)}%` },
        emphasis: { label: { show: true } },
        data: [{ coord: [e.daysToTrough, Number((e.maxDrawdown * 100).toFixed(2))] }]
      },
      ...(e.ongoing ? {
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: '#f59e0b', type: 'dotted', width: 1 },
          label: { color: '#f59e0b', fontSize: 10, formatter: `今天 · 第 ${e.daysSincePeak} 天` },
          data: [{ xAxis: e.daysSincePeak }]
        }
      } : {})
    };
  });
  ccChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 56, right: 28, top: 48, bottom: 44 },
    legend: { top: 0, selected: legendSelected, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        if (!params.length) return '';
        const day = params[0].value[0];
        const lines = params.map(p => {
          const e = byName.get(p.seriesName);
          return `<div><span style="color:${p.color};">●</span> ${escapeHtml(p.seriesName)}: <b>${p.value[1].toFixed(1)}%</b>${e ? ` <span style="color:${colors.textMuted};">高点 ${ccUsd(e.peakClose)}</span>` : ''}</div>`;
        });
        return `<div style="font-weight:600;margin-bottom:4px;">距高点第 ${day} 天</div>${lines.join('')}`;
      }
    },
    xAxis: {
      type: 'value', min: 0, max: 1200,
      name: '距高点天数', nameLocation: 'middle', nameGap: 26, nameTextStyle: { color: colors.textMuted, fontSize: 10 },
      ...common
    },
    yAxis: { type: 'value', max: 0, min: -90, ...common, axisLabel: { ...common.axisLabel, formatter: '{value}%' } },
    series
  }, true);
}

function renderApChart() {
  const d = rawCycleState;
  const rows = d?.activity?.series;
  if (!rows?.length) return;
  apChartInstance = elInitChart(apChartInstance, 'ap-echarts');
  if (!apChartInstance) return;
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const dates = rows.map(r => r.date);
  saveApZoomWindows();
  const win = (!apZoomReset && apTimeWindow) || recentDaysZoomWindow(rows, apRange);
  const low = d.activity.lowThreshold ?? 20;
  const eps = d.activity.episodes || [];
  const episodeBands = eps.map(e => [{ xAxis: e.start }, { xAxis: e.end }]);
  // A track whose data starts well after the others (OI) says where it begins
  const firstDates = AP_PERCENTILE_TRACKS.map(t => rows.find(r => r[t.field] != null)?.date);
  const earliest = firstDates.filter(Boolean).sort()[0];
  const tracks = AP_PERCENTILE_TRACKS.map((track, index) => {
    const first = firstDates[index];
    const late = first && earliest && Date.parse(first) - Date.parse(earliest) > 180 * 86400000;
    return { ...track, axis: index + 1, color: colors.isLight ? track.light : track.dark, label: late ? `${track.name} · 始于 ${first.slice(0, 7)}` : track.name };
  });
  const gridSide = { left: 49, right: 24 };
  const trackHeight = '15%';
  const trackTitle = (text, top, color) => ({
    text, left: gridSide.left, top, padding: 0, textStyle: { color, fontSize: 12, fontWeight: 600 }
  });
  apChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    title: [trackTitle('BTC 收盘 · USD（对数）', '1%', colors.textSecondary),
      ...tracks.map(track => trackTitle(track.label, track.titleTop, track.color))],
    grid: [
      { ...gridSide, top: '6%', height: '24%' },
      ...tracks.map(track => ({ ...gridSide, top: track.top, height: trackHeight }))
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, ...tracks.map(track => track.axis)], win })],
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      ...elTooltipBase(colors),
      formatter: params => {
        const r = rows[params[0]?.dataIndex];
        if (!r) return '';
        const p = v => (v == null ? '--' : Math.round(v));
        return `<div style="font-weight:600;margin-bottom:4px;">${r.date}</div>
          <div>BTC 收盘 <b>${ccUsd(r.close)}</b></div>
          <div>成交量 30 日均 ${r.vol30 != null ? `${Math.round(r.vol30).toLocaleString('en-US')} BTC` : '--'} · 分位 <b>${p(r.pVolume)}</b></div>
          <div>ATR% ${r.atrPct != null ? `${r.atrPct.toFixed(2)}%` : '--'} · 分位 <b>${p(r.pAtr)}</b></div>
          <div>期货 OI ${elFmtBtc(r.oiBtc, false)} · 分位 <b>${p(r.pOi)}</b></div>`;
      }
    },
    xAxis: [0, ...tracks.map(track => track.axis)].map(gridIndex => ({
      type: 'category', gridIndex, data: dates, ...common, splitLine: { show: false },
      axisLabel: { ...common.axisLabel, show: gridIndex === tracks.length, hideOverlap: true }
    })),
    yAxis: [
      { type: 'log', gridIndex: 0, min: 'dataMin', max: 'dataMax', ...common, axisLabel: { ...common.axisLabel, formatter: v => (v >= 1000 ? `$${Math.round(v / 1000)}k` : `$${Math.round(v)}`) } },
      ...tracks.map(track => ({ type: 'value', gridIndex: track.axis, min: 0, max: apYMax, interval: apYMax / 5, ...common }))
    ],
    series: [
      {
        name: 'BTC 收盘', type: 'line', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false,
        data: rows.map(r => r.close), lineStyle: { width: 1.4, color: colors.textSecondary }, itemStyle: { color: colors.textSecondary },
        markArea: { silent: true, itemStyle: { color: 'rgba(34, 211, 238, 0.16)' }, data: episodeBands }
      },
      ...tracks.map(({ name, field, axis, color }) => ({
        name, type: 'line', xAxisIndex: axis, yAxisIndex: axis, showSymbol: false, connectNulls: false,
        data: rows.map(row => row[field]), lineStyle: { width: 1.4, color }, itemStyle: { color },
        // Same episode columns as the price panel, fainter, so each track lines up with them;
        // the 0–low band only on volume and ATR, the two inputs of the episode rule
        markArea: {
          silent: true,
          itemStyle: { color: 'rgba(34, 211, 238, 0.08)' },
          data: [...episodeBands, ...(field === 'pOi' ? [] : [[{ yAxis: 0 }, { yAxis: low }]])]
        }
      }))
    ]
  }, true);
}

function resizeCycleStateCharts() {
  [ccChartInstance, apChartInstance].forEach(ch => { if (ch) ch.resize(); });
}

function initCycleStateEvents() {
  const yMode = document.getElementById('ap-y-mode');
  if (yMode) {
    yMode.addEventListener('click', e => {
      const btn = e.target.closest('.timeframe-btn');
      const yMax = Number(btn?.dataset.ymax);
      if (!yMax || yMax === apYMax) return;
      apYMax = yMax;
      yMode.querySelectorAll('.timeframe-btn').forEach(b => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
      });
      renderApChart();
    });
  }
  const seg = document.getElementById('ap-range-selector');
  if (seg) {
    seg.addEventListener('click', e => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn || btn.dataset.range === apRange) return;
      apRange = btn.dataset.range;
      seg.querySelectorAll('.timeframe-btn').forEach(b => b.classList.toggle('active', b === btn));
      apZoomReset = true;
      try { renderApChart(); } finally { apZoomReset = false; }
    });
  }
  window.addEventListener('resize', resizeCycleStateCharts);
}

// ============================================================================
// Module 2-C: Cross-sectional term structure (Deribit basis vs Treasury curve)
// ============================================================================

let rawTermCurve = null;
let termCurveChartInstance = null;
let termCurveLastFetch = 0;
const TERM_CURVE_REFRESH_MS = 60 * 1000;
const tcVisible = { cmp7: true, cmp30: true, cmp90: false, forward: false };
const TC_COMPARE_STYLE = {
  7: { key: 'cmp7', color: '#94a3b8', type: 'dashed' },
  30: { key: 'cmp30', color: '#64748b', type: 'dashed' },
  90: { key: 'cmp90', color: '#475569', type: 'dotted' }
};

async function loadTermCurve(force = false) {
  if (!force && rawTermCurve && Date.now() - termCurveLastFetch < TERM_CURVE_REFRESH_MS) return;
  try {
    const resp = await fetch('/api/term-curve');
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.error || `HTTP ${resp.status}`);
    rawTermCurve = json;
    termCurveLastFetch = Date.now();
    renderTermCurve();
    followRevalidation('termCurve', json, () => loadTermCurve(true));
  } catch (err) {
    console.error('[Term Curve] Failed to load:', err);
    const asof = document.getElementById('tc-asof');
    if (asof) asof.textContent = `加载失败：${err.message}`;
  }
}

function renderTermCurve() {
  const d = rawTermCurve;
  if (!d?.live) return;
  const live = d.live;
  const asof = document.getElementById('tc-asof');
  if (asof) asof.textContent = `${formatUTC8(live.asOf)} (UTC+8) · 指数 $${Math.round(live.index).toLocaleString('en-US')}`;

  const box = document.getElementById('tc-kpis');
  if (box) {
    const m = live.metrics || {};
    const hurdleSpread = Number.isFinite(d.hurdleSpread) ? d.hurdleSpread : 3.5;
    const month = (d.comparisons || []).find(c => c.backDays === 30);
    // Compare at fixed tenors (90D / 180D primary, with 5D boundary snap and 60D/30D fallback)
    // so historical quarterly-only reconstructions never drop the front anchor to null
    const aprAt = (points, days, tol = 5) => {
      const pts = (points || []).filter(p => p && Number.isFinite(p.days) && Number.isFinite(p.apr));
      if (!pts.length) return null;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (days >= a.days && days <= b.days) {
          return b.days === a.days ? a.apr : a.apr + (b.apr - a.apr) * (days - a.days) / (b.days - a.days);
        }
      }
      if (days < pts[0].days && pts[0].days - days <= tol) return pts[0].apr;
      const last = pts[pts.length - 1];
      if (days > last.days && days - last.days <= tol) return last.apr;
      return null;
    };
    const chg = days => {
      if (!month) return null;
      const now = aprAt(live.points, days), then = aprAt(month.points, days);
      return now != null && then != null ? now - then : null;
    };
    const frontTenor = chg(90) != null ? 90 : (chg(60) != null ? 60 : 30);
    const backTenor = chg(180) != null ? 180 : 240;
    const cFront = chg(frontTenor);
    const cBack = chg(backTenor);
    const c30 = chg(30);
    const pp = v => (v == null || !Number.isFinite(v) ? '--' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}`);
    const tile = (label, value, sub, color) => `<div class="el-kpi"><span class="el-kpi-lbl">${label}</span><span class="el-kpi-val" style="color:${color || ''}">${value}</span><span class="el-kpi-sub">${sub}</span></div>`;
    const perpInverted = d.funding0d != null && m.frontApr != null && d.funding0d - m.frontApr > 3;
    const shape = m.slope == null
      ? '--'
      : perpInverted
        ? '永续高于交割（短端多头拥挤）'
        : m.slope > 0.3
          ? '正向远期升水（杠杆/套利需求稳健）'
          : m.slope < -0.3
            ? '前高后平 / 倒挂（溢价集中近端）'
            : '基本平坦';
    const spreadNote = m.avgSpread == null
      ? '各合约基差 − 同期限美债的均值'
      : m.avgSpread >= hurdleSpread
        ? `高于机构门槛 (+${hurdleSpread}pp) · 套利空间充足`
        : m.avgSpread >= 0
          ? `高于美债但低于机构门槛 (+${hurdleSpread}pp) · 微利观望`
          : '跌破无风险美债 · 套利拆仓与资金外流压力';
    let shiftSub = month ? '期限超出某条曲线的覆盖范围' : '对比曲线加载中';
    if (cFront != null && cBack != null) {
      if (Math.abs(cFront) < 0.3 && Math.abs(cBack) < 0.3) {
        shiftSub = '近远端变动均 <0.3pp · 期限曲线整体横盘';
      } else if (Math.sign(cFront) !== Math.sign(cBack) && Math.abs(cFront) >= 0.4 && Math.abs(cBack) >= 0.4) {
        shiftSub = cFront > 0 ? '近端上行、远端回落（短期做多升温）' : '近端回落、远端上行（短期去杠杆后斜率修复）';
      } else if (Math.abs(cFront) > 1.8 * Math.abs(cBack)) {
        shiftSub = cFront > 0 ? '主要是近中期在涨（近期杠杆需求升温）' : '主要是近中期回落（短期多头溢价消退）';
      } else if (Math.abs(cBack) > 1.8 * Math.abs(cFront)) {
        shiftSub = cBack > 0 ? '主要是远端在涨（结构性套利锁仓定价抬升）' : '主要是远端回落（远期套利溢价压缩）';
      } else {
        shiftSub = (cFront + cBack) / 2 > 0 ? '曲线整体上移（全期限做多与套利溢价扩张）' : '曲线整体下移（全期限隐含美元利率回落）';
      }
      if (c30 != null && frontTenor !== 30) shiftSub += ` · 30D ${pp(c30)}pp`;
    }
    box.innerHTML = [
      tile('曲线斜率（远端 − 近端）', `${pp(m.slope)} pp`, `${shape} · 近端 ${pp(m.frontApr)}% → 远端 ${pp(m.backApr)}%`, (m.slope < -0.3 || perpInverted) ? '#f59e0b' : null),
      tile('对美债平均溢价', `${pp(m.avgSpread)} pp`, spreadNote, m.avgSpread == null ? null : m.avgSpread < 0 ? '#f43f5e' : m.avgSpread < hurdleSpread ? '#f59e0b' : '#10b981'),
      tile('溢价最厚的期限', m.widestSpread ? `${m.widestSpread.name.replace('BTC-', '')}` : '--', m.widestSpread ? `${Math.round(m.widestSpread.days)} 天 · 高于美债 ${pp(m.widestSpread.spread)} pp` : '--'),
      tile('0D 资金费率（OI 加权）', d.funding0d != null ? `${pp(d.funding0d)}%` : '--', '全市场永续 7 日均值，单独标注不与期货相连'),
      tile('较 1 个月前（固定期限）', cFront != null || cBack != null ? `${frontTenor}D ${pp(cFront)} / ${backTenor}D ${pp(cBack)}` : '--', shiftSub)
    ].join('');
  }
  renderTermCurveChart();
}

function renderTermCurveChart() {
  const d = rawTermCurve;
  const dom = document.getElementById('term-curve-echarts');
  if (!d?.live || !dom || dom.offsetWidth === 0) return; // hidden view: drawn when switched to
  if (!termCurveChartInstance) termCurveChartInstance = echarts.init(dom, getEchartsTheme());
  const colors = getChartThemeColors();
  const common = elAxisCommon(colors);
  const live = d.live;
  const hurdleSpread = Number.isFinite(d.hurdleSpread) ? d.hurdleSpread : 3.5;
  const pt = p => ({ value: [p.days, p.apr], meta: p });
  const maxDays = Math.max(370, ...live.points.map(p => p.days + 10));

  const series = [];
  for (const c of d.comparisons || []) {
    const st = TC_COMPARE_STYLE[c.backDays];
    if (!st || !tcVisible[st.key]) continue;
    series.push({
      name: `${c.label} (${c.date.slice(5)})`, type: 'line', xAxisIndex: 0, yAxisIndex: 0, symbol: 'circle', symbolSize: 6,
      emphasis: { scale: 1.5 },
      data: c.points.map(p => ({ value: [p.days, p.apr], meta: { ...p, curveLabel: `${c.label} ${c.date}` } })),
      lineStyle: { width: 1.5, color: st.color, type: st.type }, itemStyle: { color: st.color }, z: 2
    });
  }
  const ust = live.ust || {};
  const ustPts = [['DGS1MO', 30], ['DGS3MO', 91], ['DGS6MO', 182], ['DGS1', 365]]
    .filter(([id]) => Number.isFinite(ust[id])).map(([id, days]) => ({ value: [days, ust[id]], meta: { ustLabel: id.replace('DGS', '').replace('MO', 'M') } }));
  series.push({
    name: '美债收益率', type: 'line', xAxisIndex: 0, yAxisIndex: 0, symbol: 'rect', symbolSize: 6, data: ustPts,
    lineStyle: { width: 1.6, color: '#f43f5e', type: 'dashed' }, itemStyle: { color: '#f43f5e' }, z: 3
  });
  if (tcVisible.forward && live.forwards?.length) {
    const fwd = [];
    live.forwards.forEach(f => {
      fwd.push({ value: [f.fromDays, f.apr], meta: { forward: f } }, { value: [f.toDays, f.apr], meta: { forward: f } }, { value: [f.toDays, null] });
    });
    series.push({
      name: '隐含远期', type: 'line', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false, connectNulls: false, data: fwd,
      lineStyle: { width: 1.8, color: '#a855f7', type: 'dotted', opacity: 0.75 }, itemStyle: { color: '#a855f7' }, z: 4
    });
  }
  series.push({
    name: 'Deribit 当前曲线', type: 'line', xAxisIndex: 0, yAxisIndex: 0, symbol: 'circle', symbolSize: 9, data: live.points.map(pt),
    lineStyle: { width: 2.6, color: '#f59e0b' }, itemStyle: { color: '#f59e0b', borderColor: '#fff', borderWidth: 1 },
    label: { show: true, position: 'top', distance: 6, fontSize: 10, color: colors.textSecondary, formatter: p => p.data.meta.name.replace('BTC-', '') },
    labelLayout: { hideOverlap: true },
    z: 5
  });
  if (d.funding0d != null) {
    series.push({
      name: '0D 资金费率', type: 'scatter', xAxisIndex: 0, yAxisIndex: 0, symbol: 'diamond', symbolSize: 12,
      data: [{ value: [0, d.funding0d], meta: { funding: d.funding0d } }], itemStyle: { color: '#a1a1aa' }, z: 5
    });
  }
  series.push({
    name: '期限利差（基差 − 美债）', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, barWidth: 14,
    data: live.points.map(p => ({
      value: [p.days, p.spread],
      meta: p,
      itemStyle: {
        color: p.spread < 0
          ? 'rgba(244,63,94,0.78)'
          : p.spread < hurdleSpread
            ? 'rgba(245,158,11,0.78)'
            : 'rgba(16,185,129,0.82)'
      }
    })),
    markLine: {
      silent: true,
      symbol: ['none', 'none'],
      data: [
        {
          yAxis: 0,
          lineStyle: { color: colors.textSecondary, type: 'solid', width: 1, opacity: 0.45 },
          label: { show: true, position: 'insideEndTop', formatter: '平美债 0pp', fontSize: 10, color: colors.textSecondary }
        },
        {
          yAxis: hurdleSpread,
          lineStyle: { color: '#ec4899', type: 'dashed', width: 1.3, opacity: 0.85 },
          label: { show: true, position: 'insideEndTop', formatter: `机构门槛 +${hurdleSpread}pp`, fontSize: 10, color: '#ec4899' }
        }
      ]
    }
  });

  const tooltipHtml = params => {
    const item = Array.isArray(params) ? params[0] : params;
    const m = item?.data?.meta;
    if (!m) return '';
    if (m.funding != null) return `<b>0D 资金费率（全市场 OI 加权）</b><br>7 日已实现年化 ${tpPct(m.funding)}<br><span style="color:${colors.textSecondary};">永续无到期日，单独标注</span>`;
    if (m.ustLabel) return `<b>美债 ${m.ustLabel}</b><br>${Number(item.value[1]).toFixed(2)}%`;
    if (m.forward) return `<b>隐含远期 ${m.forward.from.replace('BTC-', '')} → ${m.forward.to.replace('BTC-', '')}</b><br>${Math.round(m.forward.fromDays)} 天后再持有 ${Math.round(m.forward.toDays - m.forward.fromDays)} 天的年化: ${tpPct(m.forward.apr)}`;
    const spreadTier = m.spread == null
      ? ''
      : m.spread >= hurdleSpread
        ? '（达机构门槛）'
        : m.spread >= 0
          ? '（高于美债，低于机构门槛）'
          : '（低于美债）';
    return `<b>${m.name}</b>${m.curveLabel ? ` · ${m.curveLabel}` : ' · 当前'}<br>
      到期 ${m.expiry} · 剩余 ${Math.round(m.days)} 天<br>
      年化基差: <b>${tpPct(m.apr)}</b><br>
      同期限美债: ${m.ust != null ? m.ust.toFixed(2) + '%' : '--'} · 期限利差: <b>${tpPct(m.spread)}</b>${spreadTier}
      ${m.oiUsd != null ? `<br>持仓 ${elFmtUsd(m.oiUsd, false)} · 24h 成交 ${elFmtUsd(m.volumeUsd, false)}` : ''}`;
  };

  const axisPointerStyle = {
    show: true,
    type: 'line',
    lineStyle: { color: colors.textSecondary, type: 'dashed', width: 1, opacity: 0.45 }
  };

  termCurveChartInstance.setOption({
    backgroundColor: 'transparent',
    animation: false,
    legend: { top: 0, textStyle: { color: colors.textSecondary, fontSize: 11 } },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: { ...elTooltipBase(colors), trigger: 'item', formatter: tooltipHtml },
    grid: [
      { left: 56, right: 24, top: 40, height: '55%' },
      { left: 56, right: 24, top: '73%', bottom: 34 }
    ],
    xAxis: [
      { type: 'value', gridIndex: 0, min: 0, max: Math.ceil(maxDays / 30) * 30, interval: 30, ...common, axisLabel: { show: false }, axisPointer: axisPointerStyle, splitLine: { lineStyle: { color: colors.gridLine } } },
      {
        type: 'value', gridIndex: 1, min: 0, max: Math.ceil(maxDays / 30) * 30, interval: 30, ...common,
        name: '剩余天数', nameLocation: 'middle', nameGap: 22, nameTextStyle: { color: colors.tickColor, fontSize: 10 },
        axisPointer: axisPointerStyle,
        splitLine: { show: false }
      }
    ],
    yAxis: [
      { type: 'value', gridIndex: 0, scale: true, ...common, axisLabel: { ...common.axisLabel, formatter: '{value}%' }, name: '年化 (%)', nameTextStyle: { color: colors.tickColor, fontSize: 10 } },
      {
        type: 'value',
        gridIndex: 1,
        min: v => Math.min(0, Math.floor((Number.isFinite(v.min) ? v.min : 0) - 0.5)),
        max: v => Math.max(Math.ceil(hurdleSpread + 0.5), Math.ceil((Number.isFinite(v.max) ? v.max : 0) + 0.5)),
        ...common,
        axisLabel: { ...common.axisLabel, formatter: '{value}' },
        name: '利差 (pp)',
        nameTextStyle: { color: colors.tickColor, fontSize: 10 }
      }
    ],
    series
  }, true);
}

function initTermCurveEvents() {
  const legend = document.getElementById('tc-legend');
  if (legend) {
    legend.addEventListener('click', e => {
      const btn = e.target.closest('[data-tc]');
      if (!btn) return;
      const key = btn.dataset.tc;
      tcVisible[key] = !tcVisible[key];
      btn.classList.toggle('active', tcVisible[key]);
      renderTermCurveChart();
    });
  }
  window.addEventListener('resize', () => {
    if (termCurveChartInstance) termCurveChartInstance.resize();
  });
  // Refresh while Module 2 is on screen (the server caches the live curve for 60 s)
  setInterval(() => {
    if (!document.hidden && (currentActiveView === 'view-term-premium' || currentActiveView === 'view-all')) loadTermCurve(false);
  }, TERM_CURVE_REFRESH_MS);
}

// ============================================================================
// Module: Stablecoin Supply Ratio Oscillator (SSRO) Controller
// ============================================================================

let rawSsroData = null;
let ssroChartInstance = null;
let ssroTimeframe = 'all'; // '3m' | '6m' | '1y' | '3y' | 'all'
let ssroZoomReset = false; // set while a timeframe preset re-renders, so the slider jumps to it
let ssroLen = 200; // 200 (macro) or 50 (tactical)

/**
 * Fetch SSRO dataset from backend /api/ssro
 */
async function fetchSsroData() {
  try {
    const url = '/api/ssro';
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.code !== 0) throw new Error(data.error || 'Failed to load SSRO');
    dhUpdate('ssro', data.dataHealth);

    rawSsroData = data;
    updateSsroKpiCards(data);
    renderSsroChart();
    followRevalidation('ssro', data, () => fetchSsroData());
  } catch (err) {
    dhFail('ssro', err);
    console.error('[SSRO] Failed to load data:', err);
  }
}

/**
 * Update top KPI Metric cards
 */
function updateSsroKpiCards(data) {
  if (!data || !data.latest) return;
  const latest = data.latest;

  const elBtc = document.getElementById('ssro-btc-val');
  const elStable = document.getElementById('ssro-stable-val');
  const elStableChange = document.getElementById('ssro-stable-change');
  const elSsr = document.getElementById('ssro-ssr-val');
  const elSsrMa = document.getElementById('ssro-ssr-ma');
  const elZscore = document.getElementById('ssro-zscore-val');
  const elZscoreBadge = document.getElementById('ssro-zscore-badge');
  const elZoneLabel = document.getElementById('ssro-zone-label');
  const elStatusBadge = document.getElementById('ssro-current-status-badge');

  if (elBtc) elBtc.textContent = `$${Math.round(latest.btcPrice).toLocaleString()}`;
  if (elStable) elStable.textContent = `$${latest.stableCapBillions}B`;

  if (elStableChange && latest.tvQuote) {
    const ch = latest.tvQuote.change24h;
    if (ch !== null && !isNaN(ch)) {
      const isPos = ch >= 0;
      elStableChange.textContent = `${isPos ? '+' : ''}${ch.toFixed(2)}%`;
      elStableChange.className = `mm-chip ${isPos ? 'chip-green' : 'chip-red'}`;
    }
  }

  if (elSsr) elSsr.textContent = latest.ssr?.toFixed(3) || '--';

  const lastPt = data.points && data.points.length > 0 ? data.points[data.points.length - 1] : null;
  const currentSma = ssroLen === 200 ? lastPt?.sma200 : lastPt?.sma50;
  if (elSsrMa) elSsrMa.textContent = currentSma ? `MA: ${currentSma.toFixed(3)}` : 'MA: --';

  const z = ssroLen === 200 ? latest.ssro200 : latest.ssro50;
  if (elZscore) {
    const zFormatted = z !== null ? (z > 0 ? '+' : '') + z.toFixed(2) : '--';
    elZscore.textContent = zFormatted;
    if (z <= -2.0) elZscore.className = 'mm-val text-green';
    else if (z >= 2.0) elZscore.className = 'mm-val text-red';
    else elZscore.className = 'mm-val text-cyan';
  }

  if (elZscoreBadge) {
    if (z <= -2.0) {
      elZscoreBadge.textContent = '超卖底背离';
      elZscoreBadge.className = 'mm-chip chip-green';
    } else if (z >= 2.0) {
      elZscoreBadge.textContent = '购买力透支';
      elZscoreBadge.className = 'mm-chip chip-red';
    } else {
      elZscoreBadge.textContent = '常态均衡';
      elZscoreBadge.className = 'mm-chip';
    }
  }

  if (elZoneLabel && latest.quantEvaluation) {
    elZoneLabel.textContent = latest.quantEvaluation.label;
    elZoneLabel.className = `mm-val ${latest.quantEvaluation.colorClass || ''}`;
  }

  if (elStatusBadge && latest.quantEvaluation) {
    elStatusBadge.textContent = latest.quantEvaluation.label;
    if (z <= -2.0) {
      elStatusBadge.style.color = '#34d399';
      elStatusBadge.style.background = 'rgba(16, 185, 129, 0.15)';
      elStatusBadge.style.borderColor = 'rgba(16, 185, 129, 0.3)';
    } else if (z >= 2.0) {
      elStatusBadge.style.color = '#f87171';
      elStatusBadge.style.background = 'rgba(239, 68, 68, 0.15)';
      elStatusBadge.style.borderColor = 'rgba(239, 68, 68, 0.3)';
    } else {
      elStatusBadge.style.color = '#38bdf8';
      elStatusBadge.style.background = 'rgba(56, 189, 248, 0.15)';
      elStatusBadge.style.borderColor = 'rgba(56, 189, 248, 0.3)';
    }
  }
}

/**
 * Render Dual-Pane ECharts: Upper BTC Price, Lower SSRO Oscillator
 */
function renderSsroChart() {
  const dom = document.getElementById('ssro-echart-dom');
  if (!dom || !rawSsroData || !Array.isArray(rawSsroData.points)) return;

  if (!ssroChartInstance) {
    ssroChartInstance = echarts.init(dom, getEchartsTheme());
  }

  // The full history stays loaded; the timeframe preset only moves the slider window
  const filtered = rawSsroData.points;
  const presetDays = { '3m': 90, '6m': 180, '1y': 365, '3y': 1095 }[ssroTimeframe];
  const win = (!ssroZoomReset && keptZoomWindow(ssroChartInstance)) || recentZoomWindow(filtered.length, presetDays);

  const dates = filtered.map(p => p.date);
  const ssroVals = filtered.map(p => ssroLen === 200 ? p.ssro200 : p.ssro50);

  const validZ = ssroVals.filter(v => v !== null && !isNaN(v));
  const minZ = validZ.length > 0 ? Math.min(-2.5, Math.floor(Math.min(...validZ) - 0.5)) : -3;
  const maxZ = validZ.length > 0 ? Math.max(2.5, Math.ceil(Math.max(...validZ) + 0.5)) : 3;

  const colors = getChartThemeColors();

  const option = {
    backgroundColor: 'transparent',
    animation: true,
    animationDuration: 400,
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'cross',
        crossStyle: { color: colors.crossColor },
        lineStyle: { color: colors.crossColor, type: 'dashed' }
      },
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      borderWidth: 1,
      textStyle: { color: colors.tooltipText, fontSize: 12 },
      formatter: function(params) {
        if (!params || params.length === 0) return '';
        const idx = params[0].dataIndex;
        const pt = filtered[idx];
        if (!pt) return '';
        const zVal = ssroLen === 200 ? pt.ssro200 : pt.ssro50;
        let zoneText = '均衡区间';
        let zoneColor = '#38bdf8';
        if (zVal !== null) {
          if (zVal <= -2.0) { zoneText = '稳定币相对充裕'; zoneColor = '#34d399'; }
          else if (zVal >= 2.0) { zoneText = '稳定币相对紧缺'; zoneColor = '#f87171'; }
          else if (zVal > 1.0) { zoneText = '稳定币偏紧'; zoneColor = '#fbbf24'; }
          else if (zVal < -1.0) { zoneText = '稳定币偏充裕'; zoneColor = '#6ee7b7'; }
        }

        return `
          <div style="font-weight:700; border-bottom: 1px solid ${colors.tooltipDivider}; padding-bottom:4px; margin-bottom:6px; color:${colors.tooltipTitle};">
            📅 ${pt.date}
          </div>
          <div style="display:flex; justify-content:space-between; gap:16px; margin-bottom:4px;">
            <span style="color:#f59e0b;">🪙 BTC 现货价格:</span>
            <strong style="color:${colors.tooltipTitle};">$${Math.round(pt.btcPrice).toLocaleString()}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; gap:16px; margin-bottom:4px;">
            <span style="color:#38bdf8;">💵 稳定币市值 (STABLE.C):</span>
            <strong style="color:${colors.tooltipTitle};">$${(pt.stableCap / 1e9).toFixed(2)}B</strong>
          </div>
          <div style="display:flex; justify-content:space-between; gap:16px; margin-bottom:4px;">
            <span style="color:#a855f7;">📊 原始 SSR (BTC/STABLE):</span>
            <strong style="color:${colors.textSecondary};">${pt.ssr?.toFixed(3) || '--'}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; gap:16px; margin-bottom:4px;">
            <span style="color:${zoneColor};">⚡ SSRO Z-Score (len=${ssroLen}):</span>
            <strong style="color:${zoneColor};">${zVal !== null ? (zVal > 0 ? '+' : '') + zVal.toFixed(2) + 'σ' : '--'}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; gap:16px; padding-top:4px; border-top:1px dashed ${colors.tooltipDivider};">
            <span style="color:${colors.textMuted};">🎯 流动性研判:</span>
            <strong style="color:${zoneColor};">${zoneText}</strong>
          </div>
        `;
      }
    },
    axisPointer: {
      link: [{ xAxisIndex: 'all' }]
    },
    // BTC 价格已由上方 TradingView 图表承担，这里只画 SSRO 震荡指标 (日线)
    grid: { left: 65, right: 35, top: 16, bottom: 56 },
    dataZoom: [timeZoomSlider(colors, { win })],
    xAxis: {
      type: 'category',
      data: dates,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisLabel: { color: colors.tickColor, fontSize: 11 },
      axisTick: { alignWithLabel: true }
    },
    yAxis: {
      type: 'value',
      min: minZ,
      max: maxZ,
      splitLine: { lineStyle: { color: colors.splitLine } },
      axisLabel: {
        color: '#38bdf8',
        fontSize: 11,
        formatter: '{value}σ'
      }
    },
    series: [
      {
        name: 'SSRO 震荡指标',
        type: 'line',
        data: ssroVals,
        smooth: 0.15,
        symbol: 'none',
        lineStyle: {
          color: '#38bdf8',
          width: 2.2,
          shadowColor: 'rgba(56, 189, 248, 0.4)',
          shadowBlur: 6
        },
        markLine: {
          silent: true,
          symbol: 'none',
          data: [
            {
              yAxis: 0,
              lineStyle: { color: 'rgba(255, 255, 255, 0.25)', width: 1, type: 'solid' },
              label: { position: 'end', formatter: '0 轴基线', color: '#94a3b8', fontSize: 10 }
            },
            {
              yAxis: 2.0,
              lineStyle: { color: '#ef4444', width: 1.5, type: 'dashed' },
              label: { position: 'end', formatter: '+2.0σ 衰竭区', color: '#f87171', fontSize: 10 }
            },
            {
              yAxis: -2.0,
              lineStyle: { color: '#10b981', width: 1.5, type: 'dashed' },
              label: { position: 'end', formatter: '-2.0σ 充沛区', color: '#34d399', fontSize: 10 }
            }
          ]
        },
        markArea: {
          silent: true,
          data: [
            [
              { yAxis: 2.0, itemStyle: { color: 'rgba(239, 68, 68, 0.08)' } },
              { yAxis: maxZ }
            ],
            [
              { yAxis: minZ, itemStyle: { color: 'rgba(16, 185, 129, 0.08)' } },
              { yAxis: -2.0 }
            ]
          ]
        }
      }
    ]
  };

  ssroChartInstance.setOption(option);
}

/**
 * Initialize SSRO UI Event Listeners
 */
function initSsroEvents() {
  const tfSwitch = document.getElementById('ssro-timeframe-switch');
  if (tfSwitch) {
    tfSwitch.querySelectorAll('.switch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        tfSwitch.querySelectorAll('.switch-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        ssroTimeframe = btn.dataset.range || 'all';
        ssroZoomReset = true;
        try { renderSsroChart(); } finally { ssroZoomReset = false; }
      });
    });
  }

  const lenSwitch = document.getElementById('ssro-len-switch');
  if (lenSwitch) {
    lenSwitch.querySelectorAll('.switch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        lenSwitch.querySelectorAll('.switch-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        ssroLen = parseInt(btn.dataset.len, 10) || 200;
        if (rawSsroData) updateSsroKpiCards(rawSsroData);
        renderSsroChart();
      });
    });
  }

  window.addEventListener('resize', () => {
    if (ssroChartInstance) ssroChartInstance.resize();
  });
}

// ============================================================================
// Module 5A: BTC 主导力量 (期货/现货 × 亚太/欧美)
// 一张 lightweight-charts 图: 主图 Coinbase K线 + 副图 柱/点/溢价，同一时间轴与十字光标，
// 和 TradingView 里主图下挂指标的读法一致 (Pine 版见 tradingview/btc_flow_force.pine)
// ============================================================================

const FLOW_RED = '#f43f5e';
const FLOW_GREEN = '#10b981';
const FLOW_TF_LABEL = { '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D', '1w': '1W' };
const FLOW_VENUE_SHORT = { bnPerp: '币安永续', okxPerp: 'OKX永续', hlPerp: 'Hyperliquid', bnSpot: '币安现货', okxSpot: 'OKX现货', usSpot: 'Coinbase' };
let flowTf = '1h';
let flowSmooth = 3;
let rawFlowData = null;
let flowChart = null;
let flowSeries = null;
let flowRowsByTime = new Map();
let flowCandlesByTime = new Map();
let flowModulePromise = null;
let flowPollTimer = null;
let flowFetchSeq = 0;

function ensureFlowLibs() {
  if (window.LightweightCharts) return Promise.resolve();
  if (!flowModulePromise) {
    flowModulePromise = loadScriptOnce('/lightweight-charts.min.js').catch(e => {
      flowModulePromise = null;
      throw e;
    });
  }
  return flowModulePromise;
}

function isFlowViewVisible() {
  const panel = document.getElementById('view-ssro');
  return !!panel && panel.classList.contains('active');
}

/** 进入 Module 5 时调用：按需加载脚本、建图、开始轮询 */
function activateFlowModule() {
  ensureFlowLibs()
    .then(() => {
      if (rawFlowData) renderFlowChart();
      fetchFlowForce(false);
      if (!flowPollTimer) {
        flowPollTimer = setInterval(() => {
          if (!document.hidden && isFlowViewVisible()) fetchFlowForce(false);
        }, 60000);
      }
    })
    .catch(e => {
      const st = document.getElementById('flow-status');
      if (st) st.textContent = `图表脚本加载失败: ${e.message}`;
    });
}

async function fetchFlowForce(force = false) {
  const seq = ++flowFetchSeq;
  const tf = flowTf;
  const st = document.getElementById('flow-status');
  try {
    const res = await fetch(`/api/flow-force?tf=${tf}${force ? '&force=1' : ''}`);
    const data = await res.json();
    if (!res.ok || data.code !== 0) throw new Error(data.error || `HTTP ${res.status}`);
    if (seq !== flowFetchSeq) return; // 周期已切换，丢弃旧响应（含其健康状态）
    dhUpdate('flow', data.dataHealth);
    const tfChanged = !rawFlowData || rawFlowData.tf !== data.tf;
    rawFlowData = data;
    updateFlowKpis(data);
    renderFlowAudit(data);
    if (window.LightweightCharts) renderFlowChart(tfChanged);
  } catch (err) {
    // A superseded request failing must not poison the current tf's health.
    if (seq === flowFetchSeq) dhFail('flow', err);
    console.error('[Flow] 加载失败:', err);
    if (st && seq === flowFetchSeq) st.textContent = `加载失败: ${err.message}`;
  }
}

function flowEma(values, len) {
  if (len <= 1) return values.slice();
  const k = 2 / (len + 1);
  let prev = null;
  return values.map(v => {
    if (v === null || !Number.isFinite(v)) { prev = null; return null; }
    prev = prev === null ? v : prev + k * (v - prev);
    return prev;
  });
}

/** Coinbase 溢价：优先用换成美元后的真实值，拿不到 USDT/USD 时用原始价差去均值 */
function flowPremium(p) {
  if (!p) return null;
  return rawFlowData && rawFlowData.premiumMode === 'dev' ? p.usPremiumDevBps : p.usPremiumBps;
}

function fmtFlowSigned(v, digits = 2, unit = '') {
  if (v === null || v === undefined || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${unit}`;
}

function fmtFlowUsd(v) {
  if (!Number.isFinite(v)) return '--';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  return `$${Math.round(v / 1e3)}K`;
}

function setFlowChip(el, text, tone) {
  if (!el) return;
  el.textContent = text;
  el.className = `mm-chip ${tone === 'red' ? 'chip-negative' : tone === 'green' ? 'chip-positive' : ''}`;
}

function updateFlowKpis(data) {
  const s = data.summary || {};
  const last = data.latest || {};
  const leaderVal = document.getElementById('flow-leader-val');
  const regionVal = document.getElementById('flow-region-val');
  if (s && leaderVal) {
    leaderVal.textContent = s.leaderLabel || '数据不足';
    leaderVal.style.color = !s.leader ? '' : s.leader === 'futures' ? FLOW_RED : FLOW_GREEN;
    // 与图上方向一致: 正 = 现货 (绿柱向上)，负 = 期货 (红柱向下)
    setFlowChip(document.getElementById('flow-leader-chip'), fmtFlowSigned(s.hist === null ? null : -s.hist), !s.leader ? '' : s.leader === 'futures' ? 'red' : 'green');
    const sub = document.getElementById('flow-leader-sub');
    if (sub) sub.textContent = s.leader ? `期货${s.futDir} · 现货${s.spotDir}` : '场所数据缺失，等待补齐';
  }
  if (s && regionVal) {
    regionVal.textContent = s.regionLabel || '数据不足';
    regionVal.style.color = !s.regionLeader ? '' : s.regionLeader === 'asia' ? FLOW_RED : FLOW_GREEN;
    // 正 = 欧美 (绿点上沿)，负 = 亚太 (红点下沿)
    setFlowChip(document.getElementById('flow-region-chip'), fmtFlowSigned(s.region === null ? null : -s.region), !s.regionLeader ? '' : s.regionLeader === 'asia' ? 'red' : 'green');
  }
  ['futAsia', 'futWest', 'spotAsia', 'spotWest'].forEach(k => {
    const el = document.getElementById(`fq-${k}`);
    if (!el) return;
    const v = last[k];
    el.textContent = fmtFlowSigned(v);
    el.classList.toggle('fq-buy', v > 0.05);
    el.classList.toggle('fq-sell', v < -0.05);
  });
  const prem = document.getElementById('flow-prem-val');
  const premNow = flowPremium(last);
  if (prem) {
    prem.textContent = fmtFlowSigned(premNow, 1, ' bps');
    prem.style.color = premNow > 0 ? FLOW_GREEN : premNow < 0 ? FLOW_RED : '';
  }
  const premSub = document.getElementById('flow-prem-sub');
  if (premSub) {
    premSub.textContent = data.premiumMode === 'dev'
      ? `USDT/USD 不可用：原始价差 ${fmtFlowSigned(last.usPremiumRawBps, 1)} bps 减去 50 根均值`
      : `CB ÷ (币安 × USDT/USD) − 1；未换汇原始价差 ${fmtFlowSigned(last.usPremiumRawBps, 1)} bps`;
  }
  const basis = document.getElementById('flow-basis-val');
  if (basis) basis.textContent = fmtFlowSigned(last.basisBps, 1, ' bps');

  const st = document.getElementById('flow-status');
  if (st && data.sources) {
    // ✕ 只表示"当前这根拿不到实时数据"；已收盘的历史来自存档 / 官方档案，不受影响
    const parts = Object.values(data.sources).map(v => {
      const tip = [`来源: ${v.source || '无'}`, `存档 ${v.stored ?? 0} 根`].concat(v.errors || []).join(' | ');
      const viaTv = v.source && /TradingView/.test(v.source);
      // 线上转发 = 线上部署直连该交易所的同一份数据，本机只是拿不到，不算降级
      const viaUp = v.source && /线上转发/.test(v.source);
      const via = viaUp ? ' · 经线上' : viaTv ? ' · 经 TV' : '';
      return `<span class="${v.ok ? (viaTv ? 'flow-src-warn' : '') : 'flow-src-bad'}" title="${escapeHtml(tip)}">${escapeHtml(v.name)}${v.ok ? via : ' ✕实时'}</span>`;
    });
    const a = data.archive || {};
    const t = new Date(data.updatedAt);
    st.innerHTML = `${parts.join(' · ')} · 定死 ${a.frozenRows ?? 0} 根${a.provisionalRows ? ` · <span class="flow-src-warn">暂定 ${a.provisionalRows} 根</span>` : ''} · ${t.toLocaleTimeString('zh-CN', { hour12: false })}${data.stale ? ' · 缓存' : ''}`;
  }
  const leaderSub = document.getElementById('flow-leader-sub');
  if (s && leaderSub && s.provisional) leaderSub.textContent += ' · 备用数据暂估，待官方核验';
  else if (s && leaderSub && s.complete === false) leaderSub.textContent += ' · 含暂定K线';
}

function renderFlowAudit(data) {
  const body = document.getElementById('flow-audit-body');
  if (!body || !data.audit || !data.cells) return;
  const cellLabel = { futAsia: '期货 / 亚太', futWest: '期货 / 欧美', spotAsia: '现货 / 亚太', spotWest: '现货 / 欧美' };
  const rows = [];
  for (const [cell, members] of Object.entries(data.cells)) {
    members.forEach((k, i) => {
      const r = data.audit.rows[k] || {};
      const cellTd = i === 0 ? `<td rowspan="${members.length}">${cellLabel[cell] || cell}</td>` : '';
      const pct = v => (v !== undefined && v !== null ? `${(v * 100).toFixed(0)}%` : '--');
      const weightTd = `<td>${pct(r.fixedWeight)}${r.liveDepthShare !== undefined ? ` <span class="flow-audit-live">实时 ${pct(r.liveDepthShare)}</span>` : ''}</td>`;
      if (r.error) {
        rows.push(`<tr>${cellTd}<td>${escapeHtml(r.name || k)}</td><td colspan="3" class="flow-src-bad">盘口不可用: ${escapeHtml(r.error)}</td>${weightTd}</tr>`);
        return;
      }
      rows.push(`<tr>${cellTd}<td>${escapeHtml(r.name)}${r.via ? ` <span class="flow-audit-live">(${escapeHtml(r.via)})</span>` : ''}</td><td>${fmtFlowUsd(r.vol24hUsd)}</td><td>${fmtFlowUsd(r.depthUsd)}</td><td>${r.turnoverToDepth ?? '--'}×</td>${weightTd}</tr>`);
    });
  }
  body.innerHTML = rows.join('');
}

function flowLocalDate(sec) {
  return new Date(sec * 1000);
}

function flowTimeLabel(sec) {
  const d = flowLocalDate(sec);
  const pad = n => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return flowTf === '1d' || flowTf === '1w' ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function disposeFlowChart() {
  if (flowChart) {
    try { flowChart.remove(); } catch (e) {}
  }
  flowChart = null;
  flowSeries = null;
}

function buildFlowChart() {
  const host = document.getElementById('flow-force-chart');
  if (!host || !window.LightweightCharts) return false;
  const LW = window.LightweightCharts;
  const c = getChartThemeColors();
  flowChart = LW.createChart(host, {
    autoSize: true,
    layout: {
      background: { type: 'solid', color: 'transparent' },
      textColor: c.tickColor,
      fontSize: 11,
      attributionLogo: false,
      panes: { separatorColor: c.axisLine, separatorHoverColor: c.gridLineStrong, enableResize: true }
    },
    grid: { vertLines: { color: c.gridLine }, horzLines: { color: c.gridLine } },
    rightPriceScale: { borderColor: c.axisLine },
    timeScale: { borderColor: c.axisLine, timeVisible: true, secondsVisible: false, rightOffset: 3,
      tickMarkFormatter: (time, type) => {
        const d = flowLocalDate(time);
        const pad = n => String(n).padStart(2, '0');
        if (type === 0) return `${d.getFullYear()}`;
        if (type === 1) return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
        if (type === 2) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }
    },
    localization: { timeFormatter: time => flowTimeLabel(time) },
    crosshair: {
      mode: LW.CrosshairMode.Normal,
      vertLine: { color: c.crossColor, style: LW.LineStyle.Dashed, labelBackgroundColor: c.axisPointerBg },
      horzLine: { color: c.crossColor, style: LW.LineStyle.Dashed, labelBackgroundColor: c.axisPointerBg }
    }
  });

  // 窗格 0: 主图 K 线 + 成交额 (TradingView 默认配色)
  const candles = flowChart.addSeries(LW.CandlestickSeries, {
    upColor: '#089981', downColor: '#f23645', borderVisible: false,
    wickUpColor: '#089981', wickDownColor: '#f23645',
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 }
  }, 0);
  const volume = flowChart.addSeries(LW.HistogramSeries, {
    priceScaleId: 'flow-vol', priceLineVisible: false, lastValueVisible: false,
    priceFormat: { type: 'volume' }
  }, 0);
  volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

  // 窗格 1: 主导力量柱
  const hist = flowChart.addSeries(LW.HistogramSeries, {
    base: 0, priceLineVisible: false, lastValueVisible: false,
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 }
  }, 1);
  hist.createPriceLine({ price: 0, color: c.gridLineStrong, lineWidth: 1, lineStyle: LW.LineStyle.Solid, axisLabelVisible: false });
  // 柱上下各留出一条边，给区域点用
  hist.priceScale().applyOptions({ scaleMargins: { top: 0.22, bottom: 0.12 } });
  // 区域点与柱同一窗格，用独立的隐藏刻度固定在窗格上下边缘 (同 Pine 的 location.top / bottom)：
  // 绿点 (欧美主导) 贴顶，红点 (亚太主导) 贴底，不随柱高移动，也不会被柱子盖住
  const dots = flowChart.addSeries(LW.LineSeries, {
    priceScaleId: 'flow-dots',
    lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 3,
    priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    autoscaleInfoProvider: () => ({ priceRange: { minValue: -1, maxValue: 1 } })
  }, 1);
  // 上沿留出指标图例那一行的高度，绿点画在图例下方
  dots.priceScale().applyOptions({ scaleMargins: { top: 0.13, bottom: 0.04 } });
  // 窗格 2: Coinbase 溢价 (换汇后)
  const prem = flowChart.addSeries(LW.LineSeries, {
    color: '#38bdf8', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true,
    priceFormat: { type: 'price', precision: 1, minMove: 0.1 }
  }, 2);
  prem.createPriceLine({ price: 0, color: c.gridLineStrong, lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false });

  const panes = flowChart.panes();
  [5, 2.4, 0.9].forEach((f, i) => { if (panes[i] && panes[i].setStretchFactor) panes[i].setStretchFactor(f); });
  flowSeries = { candles, volume, hist, dots, prem };
  flowChart.subscribeCrosshairMove(param => updateFlowCrosshair(param && param.time));
  if (window.ResizeObserver) new ResizeObserver(() => positionFlowIndicatorLegend()).observe(host);
  return true;
}

/** 指标图例贴在柱状窗格顶端 (窗格高度会随拖动分隔条 / 窗口尺寸变化) */
function positionFlowIndicatorLegend() {
  const host = document.getElementById('flow-force-chart');
  const box = document.getElementById('flow-crosshair');
  const pane = flowChart && flowChart.panes()[1];
  const el = pane && pane.getHTMLElement && pane.getHTMLElement();
  if (!host || !box || !el) return;
  box.style.top = `${el.getBoundingClientRect().top - host.getBoundingClientRect().top + 2}px`;
}

function flowCandleVenueLabel() {
  const src = (rawFlowData && rawFlowData.candleSource) || '';
  if (/币安/.test(src)) return 'BINANCE:BTCUSDT (Coinbase 不可用时的替补)';
  return 'COINBASE:BTCUSD';
}

function updateFlowCrosshair(time) {
  const box = document.getElementById('flow-crosshair');
  const ohlc = document.getElementById('flow-ohlc');
  if (!box) return;
  positionFlowIndicatorLegend();
  const series = rawFlowData && rawFlowData.series;
  const lastTime = series && series.length ? series[series.length - 1].time : undefined;
  const t = time !== undefined ? time : lastTime;

  if (ohlc) {
    const k = flowCandlesByTime.get(t);
    const head = `<span class="fc-sym">${flowCandleVenueLabel()} · ${FLOW_TF_LABEL[flowTf] || flowTf}</span>`;
    if (k) {
      const col = k.close >= k.open ? '#089981' : '#f23645';
      const chg = k.open ? (k.close / k.open - 1) * 100 : 0;
      const f = v => v.toLocaleString('en-US', { maximumFractionDigits: 2 });
      ohlc.innerHTML = head
        + `<span>O <b style="color:${col}">${f(k.open)}</b></span>`
        + `<span>H <b style="color:${col}">${f(k.high)}</b></span>`
        + `<span>L <b style="color:${col}">${f(k.low)}</b></span>`
        + `<span>C <b style="color:${col}">${f(k.close)}</b></span>`
        + `<span style="color:${col}">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</span>`
        + `<span>额 ${fmtFlowUsd(k.volumeUsd)}</span>`;
    } else {
      ohlc.innerHTML = head;
    }
  }

  const row = flowRowsByTime.get(t);
  if (!row) { box.innerHTML = ''; return; }
  const tone = v => (v > 0 ? 'fq-buy' : v < 0 ? 'fq-sell' : '');
  const h = row._hist, r = row._region;
  const missing = (row.missing || []).map(k => FLOW_VENUE_SHORT[k] || k).join('、');
  const state = row.frozen
    ? '<span class="fc-state fc-frozen">已定死</span>'
    : row.live
      ? `<span class="fc-state fc-live">进行中 ${Math.round((row.liveFrac || 0) * 100)}%·成交额已折算${missing ? ` · 缺 ${missing}` : row.provisional ? ' · 备用数据待核验' : ''}</span>`
      : `<span class="fc-state fc-prov">暂定${missing ? ` · 缺 ${missing}` : row.provisional ? ' · 备用数据待核验' : ''}</span>`;
  box.innerHTML = `
    <span class="fc-time">主导力量 ${flowSmooth > 1 ? `EMA${flowSmooth}` : '原始'}</span>
    ${state}
    <span style="color:${h === null ? 'inherit' : h > 0 ? FLOW_RED : FLOW_GREEN}">柱 ${fmtFlowSigned(h === null ? null : -h)} ${h === null ? '数据不足' : h > 0 ? '期货主导 ↓' : '现货主导 ↑'}</span>
    <span style="color:${r === null ? 'inherit' : r > 0 ? FLOW_RED : FLOW_GREEN}">点 ${r === null ? '数据不足' : r > 0 ? '亚太主导 (下沿)' : '欧美主导 (上沿)'}</span>
    <span>期·亚 <b class="${tone(row.futAsia)}">${fmtFlowSigned(row.futAsia)}</b></span>
    <span>期·欧美 <b class="${tone(row.futWest)}">${fmtFlowSigned(row.futWest)}</b></span>
    <span>现·亚 <b class="${tone(row.spotAsia)}">${fmtFlowSigned(row.spotAsia)}</b></span>
    <span>现·欧美 <b class="${tone(row.spotWest)}">${fmtFlowSigned(row.spotWest)}</b></span>
    <span>CB 溢价 ${fmtFlowSigned(flowPremium(row), 1)}bps</span>
    <span>基差 ${fmtFlowSigned(row.basisBps, 1)}bps</span>`;
}

function renderFlowChart(resetRange = false) {
  if (!rawFlowData || !Array.isArray(rawFlowData.series) || !rawFlowData.series.length) return;
  if (!flowChart && !buildFlowChart()) return;
  const series = rawFlowData.series;
  const valid = p => p.signalReady !== false && !(p.missing || []).length;
  const hs = flowEma(series.map(p => valid(p) ? p.hist : null), flowSmooth);
  const rs = flowEma(series.map(p => valid(p) ? p.region : null), flowSmooth);
  flowRowsByTime = new Map();
  const histData = [], dotData = [], premData = [];
  // 已定死 / 完整的K线实色；进行中半透明；缺场所的暂定K线更淡
  const shade = (hex, p) => (p.frozen || (p.complete && !p.live) ? hex : `${hex}${p.live ? '99' : '55'}`);
  series.forEach((p, i) => {
    const row = { ...p, _hist: hs[i], _region: rs[i] };
    flowRowsByTime.set(p.time, row);
    // 显示方向: 绿柱 (现货主导) 向上、红柱 (期货主导) 向下；绿点 (欧美主导) 贴窗格上沿、红点 (亚太主导) 贴下沿。
    // 服务端 hist / region 仍是 |期货|−|现货|、|亚太|−|欧美| (>0 = 期货 / 亚太)，这里只翻转显示
    if (hs[i] !== null) histData.push({ time: p.time, value: -hs[i], color: shade(hs[i] > 0 ? FLOW_RED : FLOW_GREEN, p) });
    else histData.push({ time: p.time });
    if (rs[i] !== null) dotData.push({ time: p.time, value: rs[i] > 0 ? -1 : 1, color: shade(rs[i] > 0 ? FLOW_RED : FLOW_GREEN, p) });
    else dotData.push({ time: p.time });
    const pv = flowPremium(p);
    if (pv !== null && pv !== undefined) premData.push({ time: p.time, value: pv });
    else premData.push({ time: p.time });
  });
  const candles = Array.isArray(rawFlowData.candles) ? rawFlowData.candles : [];
  flowCandlesByTime = new Map(candles.map(k => [k.time, k]));
  flowSeries.candles.setData(candles.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close })));
  flowSeries.volume.setData(candles.map(k => ({
    time: k.time,
    value: k.volumeUsd,
    color: k.close >= k.open ? 'rgba(8, 153, 129, 0.35)' : 'rgba(242, 54, 69, 0.35)'
  })));
  flowSeries.hist.setData(histData);
  flowSeries.dots.setData(dotData);
  flowSeries.prem.setData(premData);
  if (resetRange) {
    const n = series.length;
    flowChart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 160), to: n + 2 });
  }
  updateFlowCrosshair(undefined);
}

function initFlowForceEvents() {
  const tfSwitch = document.getElementById('flow-tf-switch');
  if (tfSwitch) {
    tfSwitch.querySelectorAll('.switch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tf === flowTf) return;
        tfSwitch.querySelectorAll('.switch-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        flowTf = btn.dataset.tf || '1h';
        const st = document.getElementById('flow-status');
        if (st) st.textContent = `切换到 ${btn.textContent} …`;
        fetchFlowForce(false);
      });
    });
  }
  const smSwitch = document.getElementById('flow-smooth-switch');
  if (smSwitch) {
    smSwitch.querySelectorAll('.switch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        smSwitch.querySelectorAll('.switch-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        flowSmooth = parseInt(btn.dataset.smooth, 10) || 1;
        renderFlowChart();
      });
    });
  }
}

// ============================================================================
// Module 6: Coinbase BTC Micro-Liquidity & Depth Engine
// ============================================================================

let rawCoinbaseData = null;
let cbDepthChartInstance = null;
let cbSlippageChartInstance = null;

// DOM references
const elCbHeaderRegimePill = document.getElementById('cb-header-regime-pill');
const elCbHeaderBidPill = document.getElementById('cb-header-bid-pill');
const elCbHeaderSpreadPill = document.getElementById('cb-header-spread-pill');
const elCbUpdateTime = document.getElementById('cb-update-time');

const elCbPctlPrice = document.getElementById('cb-pctl-price');
const elCbBadgePrice = document.getElementById('cb-badge-price');
const elCbBarPrice = document.getElementById('cb-bar-price');

const elCbPctlVol24h = document.getElementById('cb-pctl-vol24h');
const elCbBadgeVol24h = document.getElementById('cb-badge-vol24h');
const elCbBarVol24h = document.getElementById('cb-bar-vol24h');

const elCbPctlVol7d = document.getElementById('cb-pctl-vol7d');
const elCbBadgeVol7d = document.getElementById('cb-badge-vol7d');
const elCbBarVol7d = document.getElementById('cb-bar-vol7d');

const elCbPctlBid10 = document.getElementById('cb-pctl-bid10');
const elCbBadgeBid10 = document.getElementById('cb-badge-bid10');
const elCbBarBid10 = document.getElementById('cb-bar-bid10');

const elCbPyr100_10 = document.getElementById('cb-pyr-100-10');
const elCbPyr50_10 = document.getElementById('cb-pyr-50-10');
const elCbValMid = document.getElementById('cb-val-mid');
const elCbPyrEvalText = document.getElementById('cb-pyr-eval-text');

const elCbDepthTableBody = document.getElementById('cb-depth-table-body');
const elCbInsightsList = document.getElementById('cb-insights-list');

const elCbDepthEcharts = document.getElementById('cb-depth-echarts');
const elCbSlippageEcharts = document.getElementById('cb-slippage-echarts');

/**
 * Fetch Coinbase Liquidity dataset from backend
 */
async function fetchCoinbaseLiquidityData(forceRefresh = false) {
  try {
    const url = forceRefresh ? '/api/coinbase-liquidity?force=1' : '/api/coinbase-liquidity';
    const resp = await fetch(url);
    if (!resp.ok) {
      dhFail('coinbase', new Error(`HTTP ${resp.status}`));
      return;
    }
    const json = await resp.json();
    if (json.code === 0) {
      dhUpdate('coinbase', json.dataHealth);
      rawCoinbaseData = json;
      renderCoinbaseLiquidity(json);
    }
  } catch (err) {
    dhFail('coinbase', err);
    console.error('[Coinbase Liquidity] Fetch error:', err);
  }
}

/**
 * Render all metrics and charts for Coinbase Liquidity
 */
function renderCoinbaseLiquidity(data) {
  if (!data) return;

  // Header badges
  if (elCbHeaderRegimePill && data.regime) {
    elCbHeaderRegimePill.textContent = data.regime.label || '诊断完成';
    if (data.regime.color) {
      elCbHeaderRegimePill.style.color = data.regime.color;
      elCbHeaderRegimePill.style.borderColor = `${data.regime.color}44`;
      elCbHeaderRegimePill.style.background = `${data.regime.color}15`;
    }
  }

  const d10 = data.depthProfile ? data.depthProfile['10'] : null;
  if (elCbHeaderBidPill && d10) {
    elCbHeaderBidPill.textContent = `10bp买盘: ${d10.bidPct}%`;
    elCbHeaderBidPill.style.color = d10.bidPct >= 50 ? '#10b981' : '#f43f5e';
  }

  if (elCbHeaderSpreadPill && data.spreadBps !== undefined) {
    elCbHeaderSpreadPill.textContent = `价差: ${data.spreadBps} bps ($${data.spreadUsd})`;
  }

  if (elCbUpdateTime && data.updatedAt) {
    const timeStr = new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour12: false });
    // 本机连不上 Coinbase 时数据由线上部署转发，时间仍是线上采样时间
    elCbUpdateTime.textContent = `${timeStr} (UTC+8)${data.mirroredFrom === 'upstream' ? ' · 经线上转发' : ''}`;
  }

  // 1. Percentile Heatmap
  const p = data.percentiles || {};
  if (elCbPctlPrice && p.pricePctl !== undefined) {
    elCbPctlPrice.textContent = `${p.pricePctl}%`;
    if (elCbBarPrice) elCbBarPrice.style.width = `${p.pricePctl}%`;
    if (elCbBadgePrice) {
      if (p.pricePctl >= 75) {
        elCbBadgePrice.textContent = '高位偏热';
        elCbBadgePrice.style.color = '#f43f5e';
      } else if (p.pricePctl <= 25) {
        elCbBadgePrice.textContent = '低位低估';
        elCbBadgePrice.style.color = '#10b981';
      } else {
        elCbBadgePrice.textContent = '常态中枢';
        elCbBadgePrice.style.color = '#f59e0b';
      }
    }
  }

  if (elCbPctlVol24h && p.volume24hPctl !== undefined) {
    elCbPctlVol24h.textContent = `${p.volume24hPctl}%`;
    if (elCbBarVol24h) elCbBarVol24h.style.width = `${Math.max(5, p.volume24hPctl)}%`;
    if (elCbBadgeVol24h) {
      if (p.volume24hPctl <= 15) {
        elCbBadgeVol24h.textContent = '❄️ 极度冰封';
        elCbBadgeVol24h.style.color = '#38bdf8';
      } else if (p.volume24hPctl >= 75) {
        elCbBadgeVol24h.textContent = '放量活跃';
        elCbBadgeVol24h.style.color = '#10b981';
      } else {
        elCbBadgeVol24h.textContent = '中性温和';
        elCbBadgeVol24h.style.color = '#a1a1aa';
      }
    }
  }

  if (elCbPctlVol7d && p.volume7dPctl !== undefined) {
    elCbPctlVol7d.textContent = `${p.volume7dPctl}%`;
    if (elCbBarVol7d) elCbBarVol7d.style.width = `${Math.max(5, p.volume7dPctl)}%`;
    if (elCbBadgeVol7d) {
      if (p.volume7dPctl <= 30) {
        elCbBadgeVol7d.textContent = '周度低迷';
        elCbBadgeVol7d.style.color = '#f59e0b';
      } else {
        elCbBadgeVol7d.textContent = '稳健';
        elCbBadgeVol7d.style.color = '#10b981';
      }
    }
  }

  if (elCbPctlBid10 && d10) {
    elCbPctlBid10.textContent = `${d10.bidPct}%`;
    if (elCbBarBid10) elCbBarBid10.style.width = `${d10.bidPct}%`;
    if (elCbBadgeBid10) {
      if (d10.bidPct < 48) {
        elCbBadgeBid10.textContent = '卖方压制';
        elCbBadgeBid10.style.color = '#f43f5e';
      } else if (d10.bidPct > 52) {
        elCbBadgeBid10.textContent = '买方承接';
        elCbBadgeBid10.style.color = '#10b981';
      } else {
        elCbBadgeBid10.textContent = '买卖均衡';
        elCbBadgeBid10.style.color = '#a1a1aa';
      }
    }
  }

  // 2. Pyramid Ratios
  const pyr = data.pyramidRatios || {};
  // 基准来自 Coinbase 自身逐时档案分位 (服务端 baselineSource='archive')；样本不足时为经验值
  const pyrMedian = Number(pyr.baseline100_10) || 3.1;
  const pyrHigh = Number(pyr.baselineHigh100_10) || 6.0;
  const pyrBasisText = pyr.baselineSource === 'archive'
    ? `近 90 天中位 ${pyrMedian}x · 90% 分位 ${pyrHigh}x`
    : '经验基准 3.1x（档案样本不足）';
  const elCbPyrTag = document.getElementById('cb-pyramid-tag');
  if (elCbPyrTag) elCbPyrTag.textContent = pyr.baselineSource === 'archive' ? `基准: ${pyrMedian}x (档案中位)` : '基准: 3.1x (经验值)';
  if (elCbPyr100_10 && pyr.ratio100_10) {
    elCbPyr100_10.textContent = `${pyr.ratio100_10}x`;
    elCbPyr100_10.style.color = pyr.ratio100_10 > pyrHigh ? '#f59e0b' : '#10b981';
  }
  if (elCbPyr50_10 && pyr.ratio50_10) {
    elCbPyr50_10.textContent = `${pyr.ratio50_10}x`;
  }
  if (elCbValMid && data.midPrice) {
    elCbValMid.textContent = `$${Math.round(data.midPrice).toLocaleString()}`;
  }
  if (elCbPyrEvalText && pyr.ratio100_10) {
    const ratioVal = Number(pyr.ratio100_10) || 0;
    if (ratioVal > pyrHigh) {
      elCbPyrEvalText.innerHTML = `⚠️ <strong>近端薄弱，防线下移</strong>：100bp/10bp 比率达 <strong>${ratioVal}x</strong>，高于常态区间（${pyrBasisText}），做市商挂单后撤至远端，即时缓冲层相对中空。`;
    } else {
      elCbPyrEvalText.innerHTML = `🟢 <strong>金字塔结构常态</strong>：阶梯倍数 <strong>${ratioVal}x</strong>，处于常态区间内（${pyrBasisText}）。`;
    }
  }

  // 3. Multi-tier Depth Table
  if (elCbDepthTableBody && data.depthProfile) {
    const tiers = [5, 10, 20, 50, 100, 200];
    let html = '';
    tiers.forEach(t => {
      const item = data.depthProfile[t];
      if (!item) return;
      const bidClass = (Number(item.bidPct) || 0) >= 50 ? 'text-pos' : 'text-neg';
      html += `<tr>
        <td style="font-weight:600; color:#fafafa;">${escapeHtml(item.label)}</td>
        <td style="color:#10b981;">$${Number(item.bidUsdM) || 0}M <span style="color:#71717a; font-size:10px;">(${Number(item.bidBtc) || 0} ₿)</span></td>
        <td style="color:#f43f5e;">$${Number(item.askUsdM) || 0}M <span style="color:#71717a; font-size:10px;">(${Number(item.askBtc) || 0} ₿)</span></td>
        <td class="${bidClass}" style="font-weight:700;">${Number(item.bidPct) || 0}%</td>
      </tr>`;
    });
    elCbDepthTableBody.innerHTML = html;
  }

  // 4. Institutional Insights List
  if (elCbInsightsList && Array.isArray(data.insights)) {
    elCbInsightsList.innerHTML = data.insights.map(str => `<li>${escapeHtml(str)}</li>`).join('');
  }

  // Render Charts
  renderCbDepthChart(data);
  renderCbSlippageChart(data);
}

/**
 * Render Butterfly Depth Chart with dual horizontal bars
 */
function renderCbDepthChart(data) {
  if (!elCbDepthEcharts || !data || !data.depthProfile) return;

  if (!cbDepthChartInstance) {
    cbDepthChartInstance = echarts.init(elCbDepthEcharts, getEchartsTheme());
  }

  const tiers = [5, 10, 20, 50, 100, 200];
  const categories = tiers.map(t => `±${t} bps`);
  const bidUsdVals = tiers.map(t => -(data.depthProfile[t].bidUsdM || 0)); // negative for left bar
  const askUsdVals = tiers.map(t => (data.depthProfile[t].askUsdM || 0));   // positive for right bar

  const colors = getChartThemeColors();

  const option = {
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      textStyle: { color: colors.tooltipText, fontFamily: 'JetBrains Mono', fontSize: 12 },
      formatter: function(params) {
        if (!params || !params.length) return '';
        const tierName = params[0].name;
        const tierNum = parseInt(tierName.replace(/[^0-9]/g, ''), 10) || 5;
        const item = data.depthProfile[tierNum] || {};
        return `<div style="font-weight:700;margin-bottom:6px;color:${colors.tooltipTitle};">Coinbase 深度切片: ${tierName}</div>
          <div style="display:flex;justify-content:space-between;gap:16px;margin:2px 0;">
            <span style="color:#10b981;">🟢 买单深度 (Bid):</span>
            <span style="font-weight:700;color:#10b981;">$${item.bidUsdM}M (${item.bidBtc} ₿)</span>
          </div>
          <div style="display:flex;justify-content:space-between;gap:16px;margin:2px 0;">
            <span style="color:#f43f5e;">🔴 卖单深度 (Ask):</span>
            <span style="font-weight:700;color:#f43f5e;">$${item.askUsdM}M (${item.askBtc} ₿)</span>
          </div>
          <div style="display:flex;justify-content:space-between;gap:16px;margin:4px 0 0 0;padding-top:4px;border-top:1px solid ${colors.tooltipDivider};">
            <span style="color:#a855f7;">🟣 买单占比 (Bid %):</span>
            <span style="font-weight:700;color:${item.bidPct >= 50 ? '#10b981' : '#f43f5e'};">${item.bidPct}%</span>
          </div>`;
      }
    },
    grid: {
      left: '3%',
      right: '4%',
      top: '12%',
      bottom: '6%',
      containLabel: true
    },
    xAxis: [
      {
        type: 'value',
        name: '买盘 ← 挂单金额 ($M) → 卖盘',
        nameLocation: 'middle',
        nameGap: 24,
        nameTextStyle: { color: colors.tickColor, fontSize: 11 },
        axisLabel: {
          color: colors.tickColor,
          fontFamily: 'JetBrains Mono',
          fontSize: 10,
          formatter: function(val) {
            return Math.abs(val) + 'M';
          }
        },
        splitLine: { lineStyle: { color: colors.splitLine } }
      }
    ],
    yAxis: {
      type: 'category',
      data: categories,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', fontSize: 11 }
    },
    series: [
      {
        name: '买盘挂单 ($M)',
        type: 'bar',
        stack: 'total',
        data: bidUsdVals,
        itemStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
            { offset: 0, color: 'rgba(16, 185, 129, 0.85)' },
            { offset: 1, color: 'rgba(16, 185, 129, 0.35)' }
          ]),
          borderRadius: [4, 0, 0, 4]
        }
      },
      {
        name: '卖盘挂单 ($M)',
        type: 'bar',
        stack: 'total',
        data: askUsdVals,
        itemStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
            { offset: 0, color: 'rgba(244, 63, 94, 0.35)' },
            { offset: 1, color: 'rgba(244, 63, 94, 0.85)' }
          ]),
          borderRadius: [0, 4, 4, 0]
        }
      }
    ]
  };

  cbDepthChartInstance.setOption(option);
}

/**
 * Render Simulated Institutional Slippage Curve
 */
function renderCbSlippageChart(data) {
  if (!elCbSlippageEcharts || !data || !Array.isArray(data.slippageSimulation)) return;

  if (!cbSlippageChartInstance) {
    cbSlippageChartInstance = echarts.init(elCbSlippageEcharts, getEchartsTheme());
  }

  const colors = getChartThemeColors();
  const sim = data.slippageSimulation;
  const labels = sim.map(s => s.sizeLabel);
  const buySlippage = sim.map(s => s.buy.slippageBps);
  const sellSlippage = sim.map(s => s.sell.slippageBps);

  const option = {
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      textStyle: { color: colors.tooltipText, fontFamily: 'JetBrains Mono', fontSize: 12 },
      formatter: function(params) {
        if (!params || !params.length) return '';
        const idx = params[0].dataIndex;
        const item = sim[idx];
        if (!item) return '';

        return `<div style="font-weight:700;margin-bottom:6px;color:${colors.tooltipTitle};">市价冲击模拟规模: ${item.sizeLabel}</div>
          <div style="display:flex;justify-content:space-between;gap:16px;margin:2px 0;">
            <span style="color:#10b981;">🟢 买入滑点:</span>
            <span style="font-weight:700;color:#10b981;">+${item.buy.slippageBps} bps (均价 $${item.buy.avgPrice.toLocaleString()})</span>
          </div>
          <div style="display:flex;justify-content:space-between;gap:16px;margin:2px 0;">
            <span style="color:#f43f5e;">🔴 卖出滑点:</span>
            <span style="font-weight:700;color:#f43f5e;">+${item.sell.slippageBps} bps (均价 $${item.sell.avgPrice.toLocaleString()})</span>
          </div>
          <div style="margin-top:4px;padding-top:4px;border-top:1px solid ${colors.tooltipDivider};font-size:11px;color:${colors.isLight ? '#b45309' : '#f59e0b'};">
            ⚠️ 下行惩罚比率: <strong>${item.asymmetryRatio}x</strong> (卖出比买入多承受 ${item.penaltyBps} bps 滑点)
          </div>`;
      }
    },
    grid: {
      left: '3%',
      right: '4%',
      top: '12%',
      bottom: '8%',
      containLabel: true
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: colors.tickColor, fontFamily: 'JetBrains Mono', fontSize: 11 }
    },
    yAxis: {
      type: 'value',
      name: '执行滑点 (bps)',
      nameTextStyle: { color: colors.tickColor, fontSize: 11 },
      axisLabel: {
        color: colors.tickColor,
        fontFamily: 'JetBrains Mono',
        formatter: '{value} bps'
      },
      splitLine: { lineStyle: { color: colors.gridLine } }
    },
    series: [
      {
        name: '市价买入滑点 (Lifting Asks)',
        type: 'line',
        smooth: 0.2,
        data: buySlippage,
        lineStyle: { width: 2.2, color: '#10b981' },
        itemStyle: { color: '#10b981' },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(16, 185, 129, 0.18)' },
            { offset: 1, color: 'rgba(16, 185, 129, 0.0)' }
          ])
        }
      },
      {
        name: '市价卖出滑点 (Hitting Bids)',
        type: 'line',
        smooth: 0.2,
        data: sellSlippage,
        lineStyle: { width: 2.2, color: '#f43f5e' },
        itemStyle: { color: '#f43f5e' },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(244, 63, 94, 0.25)' },
            { offset: 1, color: 'rgba(244, 63, 94, 0.0)' }
          ])
        }
      }
    ]
  };

  cbSlippageChartInstance.setOption(option);
}

// ----------------------------------------------------------------------------
// Module 6 · 流动性历史档案 (逐小时深度 & 韧性评分)
// ----------------------------------------------------------------------------

let rawCbHistory = null;
let cbHistoryChartInstance = null;
let cbHistoryRange = '30d';
let cbHistoryZoomRange = null; // range the chart's current slider window belongs to
let cbHistoryLastFetch = 0;
const CB_HISTORY_REFRESH_MS = 5 * 60 * 1000;

const elCbHistoryEcharts = document.getElementById('cb-history-echarts');
const elCbHistoryKpis = document.getElementById('cb-history-kpis');
const elCbHistoryNotice = document.getElementById('cb-history-notice');

// 经 dataviz 校验器逐模式取色；天蓝/紫的色盲分离处于 6–8 区间，靠线尾直接标注兜底
const cbTierColors = isLight => (isLight
  ? { d10: '#b45309', d50: '#0284c7', d100: '#9333ea' }
  : { d10: '#d97706', d50: '#0c98da', d100: '#a855f7' });
const cbScoreColor = isLight => (isLight ? '#0f766e' : '#14b8a6');

async function fetchCbLiquidityHistory(force = false) {
  if (!force && rawCbHistory && Date.now() - cbHistoryLastFetch < CB_HISTORY_REFRESH_MS) return;
  try {
    const resp = await fetch(`/api/coinbase-liquidity-history?range=${encodeURIComponent(cbHistoryRange)}`);
    if (!resp.ok) {
      dhFail('liquidity_history', new Error(`HTTP ${resp.status}`));
      return;
    }
    const json = await resp.json();
    if (json.code !== 0) {
      dhFail('liquidity_history', new Error(json.error || 'bad code'));
      return;
    }
    dhUpdate('liquidity_history', json.dataHealth);
    rawCbHistory = json;
    cbHistoryLastFetch = Date.now();
    renderCbHistory(json);
  } catch (err) {
    dhFail('liquidity_history', err);
    console.error('[Coinbase History] Fetch error:', err);
  }
}

function fmtSignedPct(v) {
  if (!Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function cbSeverityColor(sev) {
  return { critical: '#f43f5e', warning: '#f59e0b', success: '#10b981' }[sev] || 'var(--text-secondary)';
}

function renderCbHistory(data) {
  if (!data) return;
  const cov = data.coverage || {};
  const ind = data.indicators;

  if (elCbHistoryNotice) {
    const days = cov.spanDays || 0;
    const th = data.thresholds;
    if (!cov.samples) {
      elCbHistoryNotice.hidden = false;
      elCbHistoryNotice.textContent = '档案刚开始记录，第一个小时样本写入后这里会出现曲线。';
    } else if (!th) {
      elCbHistoryNotice.hidden = false;
      elCbHistoryNotice.textContent = `已累积 ${cov.samples} 个小时样本${days >= 1 ? `（约 ${days} 天）` : ''}。7 日基线、峰值回撤与止损预警需满 7 天生效；韧性阈值只统计 7 日窗口完整的日子，需约 14 天。`;
    } else if (th.provisional) {
      elCbHistoryNotice.hidden = false;
      elCbHistoryNotice.textContent = `韧性阈值由 ${th.days} 个有效日算出，满 30 个有效日前为暂定值，会随样本增加而移动。`;
    } else {
      elCbHistoryNotice.hidden = true;
    }
  }

  if (elCbHistoryKpis) {
    elCbHistoryKpis.innerHTML = ind ? buildCbHistoryKpis(ind, data.thresholds, cbTierColors(getChartThemeColors().isLight)) : '';
  }

  renderCbHistoryChart(data);

  // 美股时段 vs 其余时段对比 (紧跟在图表下方)
  if (elCbHistoryEcharts) {
    let box = document.getElementById('cb-history-sessions');
    if (!box) {
      box = document.createElement('div');
      box.id = 'cb-history-sessions';
      box.className = 'cb-history-sessions';
      elCbHistoryEcharts.insertAdjacentElement('afterend', box);
    }
    box.innerHTML = buildCbSessionCompare(data.series || []);
  }
}

/** 当前评分在枯竭 / 常态 / 充裕三段上的位置 */
function buildCbZoneGauge(value, th) {
  if (!th || !Number.isFinite(value)) return '';
  const lo = Math.min(value, th.low);
  const hi = Math.max(value, th.high);
  const pad = (hi - lo) * 0.2;
  const at = v => (((v - (lo - pad)) / (hi - lo + 2 * pad)) * 100).toFixed(1);
  return `
    <div class="cb-gauge" role="img" aria-label="当前 ${value.toFixed(2)}，枯竭线 ${th.low}，充裕线 ${th.high}">
      <span class="cb-gauge-low" style="width:${at(th.low)}%"></span>
      <span class="cb-gauge-high" style="left:${at(th.high)}%"></span>
      <i style="left:${at(value)}%"></i>
    </div>
    <div class="cb-gauge-scale">
      <span style="left:${at(th.low)}%">枯竭 ${th.low}</span>
      <span style="left:${at(th.high)}%">充裕 ${th.high}</span>
    </div>`;
}

function buildCbHistoryKpis(ind, th, tierColors) {
  const r = ind.resilience || {};
  const zone = r.zone || {};
  const w = ind.withdrawal || {};
  const vs = ind.vsBaseline7d || {};
  const slip = ind.slippage10m || {};
  const peak = ind.peak;
  const d100Ma7 = ind.depthMa7?.d100;
  const thText = th
    ? `${th.days} 日四分位${th.provisional ? ' · 暂定' : ''}`
    : '阈值累积中（约需 14 天）';

  const tile = (label, value, sub, color, extra = '') => `
    <div class="cb-hk${extra ? ' cb-hk-hero' : ''}">
      <span class="cb-hk-lbl">${label}</span>
      <span class="cb-hk-val" style="color:${color || 'var(--text-primary)'}">${value}</span>
      ${extra}
      <span class="cb-hk-sub">${sub}</span>
    </div>`;

  const tierRow = (key, label, chg) => `
    <span class="cb-hk-tier"><i style="background:${tierColors[key]}"></i>${label}<b>${fmtSignedPct(chg)}</b></span>`;

  const scoreValue = Number.isFinite(r.ma7) ? r.ma7.toFixed(2) : '--';
  const tiles = [
    tile('韧性评分 · 7D',
      zone.label ? `${scoreValue}<em class="cb-hk-pill">${escapeHtml(zone.label)}</em>` : scoreValue,
      `7 日均深度 ${Number.isFinite(d100Ma7) ? `$${d100Ma7.toFixed(1)}M` : '--'} ÷ 7 日均成交额 ${Number.isFinite(r.volMa7) ? `$${Math.round(r.volMa7)}M` : '--'} · ${thText}`,
      cbSeverityColor(zone.severity),
      buildCbZoneGauge(r.ma7, th) || '<div class="cb-gauge-empty"></div>'),
    tile('阶梯形态 · 对比 7 日基线',
      escapeHtml(w.label || '--'),
      tierRow('d10', '10 bps', vs.d10) + tierRow('d50', '50 bps', vs.d50) + tierRow('d100', '100 bps', vs.d100),
      cbSeverityColor(w.severity)),
    tile('10 bps 深度',
      Number.isFinite(ind.depthNow?.d10) ? `$${ind.depthNow.d10.toFixed(2)}M` : '--',
      `48h ${fmtSignedPct(ind.change48h)}${peak ? `<br>较 ${peak.date.slice(5)} 峰值 $${peak.d10.toFixed(2)}M ${fmtSignedPct(peak.drawdownPct)}` : ''}`,
      Number.isFinite(ind.change48h) && ind.change48h <= -30 ? '#f43f5e' : null),
    tile('$10M 市价卖出滑点',
      Number.isFinite(slip.nowBps) ? `${slip.nowBps.toFixed(1)} bps` : '--',
      Number.isFinite(slip.excessPct) ? `30 日中位 ${slip.median30dBps} bps<br>当前 ${fmtSignedPct(slip.excessPct)}` : '30 日中位数累积中',
      Number.isFinite(slip.excessPct) && slip.excessPct >= 20 ? '#f59e0b' : null)
  ];

  const flags = [];
  if (r.inflated) {
    flags.push(`评分虚高：7 日内评分 ${fmtSignedPct(r.chg7dPct)}，但 100 bps 深度 ${fmtSignedPct(r.depthChg7dPct)}——是 7 日均成交额萎缩抬高了评分，不是深度修复。`);
  }
  if (ind.stopLoss?.caution) {
    flags.push(`止损失灵预警：10 bps 深度处于历史第 ${ind.stopLoss.d10Pctl}% 分位，成交额处于第 ${ind.stopLoss.volPctl}% 分位。市价止损易劣后成交，宜用期权做确定性保护。`);
  }
  if (w.code === 'WHOLESALE_WITHDRAWAL') {
    flags.push('三档深度同步坍塌：做市商在整条报价阶梯上撤单，而不只是拉宽价差。');
  }

  return `<div class="cb-hk-grid">${tiles.join('')}</div>` +
    (flags.length ? `<ul class="cb-hk-flags">${flags.map(f => `<li>${escapeHtml(f)}</li>`).join('')}</ul>` : '');
}

// ----------------------------------------------------------------------------
// 美股常规交易时段 (NYSE 09:30–16:00 America/New_York)
// 用浏览器内置的纽约时区规则换算，夏令时 (EDT, UTC-4) 对应 UTC+8 21:30–04:00，
// 冬令时 (EST, UTC-5) 对应 22:30–05:00，切换日按美国规则自动处理。
// ----------------------------------------------------------------------------

// NYSE 全日休市 (纽约日期)
const NYSE_HOLIDAYS = new Set([
  '2025-01-01', '2025-01-09', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19',
  '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03',
  '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05',
  '2027-09-06', '2027-11-25', '2027-12-24'
]);
// NYSE 13:00 提前收盘 (纽约日期)
const NYSE_EARLY_CLOSES = new Set(['2025-07-03', '2025-11-28', '2025-12-24', '2026-11-27', '2026-12-24', '2027-11-26']);

const nyPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short'
});

function nyParts(ts) {
  const p = Object.fromEntries(nyPartsFmt.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute,
    weekday: p.weekday
  };
}

/** 纽约时区相对 UTC 的偏移 (分钟)：夏令时 -240，冬令时 -300 */
function nyOffsetMinutes(ts) {
  const p = nyParts(ts);
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(ts / 60000) * 60000) / 60000);
}

/** 纽约本地时刻 → UTC 时间戳 */
function nyLocalToUtc(y, m, d, h, min) {
  const naive = Date.UTC(y, m - 1, d, h, min);
  let ts = naive - nyOffsetMinutes(naive) * 60000;
  ts = naive - nyOffsetMinutes(ts) * 60000; // 切换日附近再校正一次
  return ts;
}

/** [fromTs, toTs] 范围内的美股常规交易时段 */
function usSessionsBetween(fromTs, toTs) {
  const sessions = [];
  // 按纽约日历日遍历 (不按 24h 步进，避免夏/冬令时切换日被跳过或重复)
  const first = nyParts(fromTs - 86400000);
  const last = nyParts(toTs + 86400000);
  const lastDay = Date.UTC(last.y, last.m - 1, last.d);
  for (let day = Date.UTC(first.y, first.m - 1, first.d); day <= lastDay; day += 86400000) {
    const dt = new Date(day);
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    const dow = dt.getUTCDay();
    const date = dt.toISOString().slice(0, 10);
    if (dow === 0 || dow === 6 || NYSE_HOLIDAYS.has(date)) continue;
    const open = nyLocalToUtc(y, m, d, 9, 30);
    const close = nyLocalToUtc(y, m, d, NYSE_EARLY_CLOSES.has(date) ? 13 : 16, 0);
    sessions.push({ date, open, close, dst: nyOffsetMinutes(open) === -240, earlyClose: NYSE_EARLY_CLOSES.has(date) });
  }
  return sessions.filter(s => s.close >= fromTs && s.open <= toTs);
}

const fmtUtc8Hm = ts => new Date(ts + 8 * 3600000).toISOString().slice(11, 16);

/**
 * 小时桶归类 (按桶中点判断)：美股交易时段 / 工作日盘外 / 周末与休市
 */
function cbSessionOf(ts, sessions) {
  const mid = ts + 1800000;
  const s = sessions.find(x => mid >= x.open && mid < x.close);
  if (s) return { code: 'us', label: `美股交易中（${s.dst ? '夏令时' : '冬令时'}${s.earlyClose ? '·提前收盘' : ''}）`, session: s };
  const p = nyParts(mid);
  if (p.weekday === 'Sat' || p.weekday === 'Sun' || NYSE_HOLIDAYS.has(p.date)) {
    return { code: 'closed', label: NYSE_HOLIDAYS.has(p.date) ? '美股休市（节假日）' : '美股休市（周末）' };
  }
  return { code: 'off', label: '美股盘外（工作日）' };
}

const cbMedian = arr => {
  const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

/**
 * 美股时段 vs 其余时段的深度与评分中位数对比
 */
function buildCbSessionCompare(series) {
  if (!series.length) return '';
  const sessions = usSessionsBetween(series[0].ts, series[series.length - 1].ts + 3600000);
  const groups = { us: [], off: [], closed: [] };
  for (const s of series) groups[cbSessionOf(s.ts, sessions).code].push(s);
  const stat = rows => ({
    n: rows.length,
    d10: cbMedian(rows.map(r => r.d10)),
    d50: cbMedian(rows.map(r => r.d50)),
    d100: cbMedian(rows.map(r => r.d100)),
    s10: cbMedian(rows.map(r => r.s10)),
    score: cbMedian(rows.map(r => r.score))
  });
  const st = { us: stat(groups.us), off: stat(groups.off), closed: stat(groups.closed) };
  const money = v => `$${v.toFixed(2)}M`;
  // higherIsBetter=false for slippage: a larger value is worse liquidity
  const diff = (v, base, higherIsBetter) => (Number.isFinite(v) && Number.isFinite(base) && base > 0
    ? `<span class="cb-sess-delta" style="color:${(v >= base) === higherIsBetter ? '#10b981' : '#f43f5e'};">${fmtSignedPct((v / base - 1) * 100)}</span>` : '');
  const metrics = [
    ['10 bps 深度', 'd10', money, true],
    ['50 bps 深度', 'd50', money, true],
    ['100 bps 深度', 'd100', money, true],
    ['$10M 卖出滑点', 's10', v => `${v.toFixed(1)} bps`, false],
    ['韧性评分（小时）', 'score', v => v.toFixed(2), true]
  ];
  const rows = metrics.map(([label, key, fmt, better]) => `<tr>
      <th scope="row">${label}</th>
      ${['us', 'off', 'closed'].map(c => {
        const v = st[c][key];
        return `<td class="cb-sess-${c}">${Number.isFinite(v) ? fmt(v) : '--'}${c === 'us' ? '' : diff(v, st.us[key], better)}</td>`;
      }).join('')}
    </tr>`).join('');
  // 当前所处的夏/冬令时，以及换算成 UTC+8 的开收盘时刻
  const now = Date.now();
  const nowP = nyParts(now);
  const todayOpen = nyLocalToUtc(nowP.y, nowP.m, nowP.d, 9, 30);
  const todayClose = nyLocalToUtc(nowP.y, nowP.m, nowP.d, 16, 0);
  const dstNow = nyOffsetMinutes(now) === -240;
  const switches = sessions.filter((s, i) => i > 0 && s.dst !== sessions[i - 1].dst);
  const switchNote = switches.length
    ? ` · 区间内 ${switches.map(s => `${s.date} 起${s.dst ? '夏令时' : '冬令时'}`).join('，')}，高亮按每日实际时刻绘制`
    : '';
  const colHead = (key, title, sub) => `<th scope="col" class="cb-sess-${key}">${title}<span>${sub} · ${st[key].n} 小时</span></th>`;
  return `<div class="cb-sess-head"><b>分时段对比</b><span>美股当前${dstNow ? '夏令时' : '冬令时'}，常规时段对应 UTC+8 ${fmtUtc8Hm(todayOpen)}–${fmtUtc8Hm(todayClose)}（次日）${switchNote}</span></div>
    <div class="cb-sess-wrap"><table class="cb-sess-table">
      <thead><tr><th scope="col">中位数</th>${colHead('us', '美股交易时段', '图中浅色背景')}${colHead('off', '工作日盘外', '亚 / 欧时段')}${colHead('closed', '周末与休市', '美股不开盘')}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="cb-sess-note">百分比为相对美股时段的差异，绿色更好、红色更差。</div>`;
}

/**
 * 相邻样本间隔超过 2 小时处插入空点，让缺失时段在图上断开
 */
function cbWithGaps(series, pick) {
  const out = [];
  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    if (i > 0 && s.ts - series[i - 1].ts > 2 * 3600 * 1000) out.push([series[i - 1].ts + 3600 * 1000, null]);
    out.push([s.ts, pick(s)]);
  }
  return out;
}

/** 尾随 24 小时均值 (按时间窗)，返回 ts → 均值 */
function cbTrailing24h(series, field) {
  const out = new Map();
  let start = 0;
  let sum = 0;
  let cnt = 0;
  for (const s of series) {
    if (Number.isFinite(s[field])) { sum += s[field]; cnt++; }
    while (series[start].ts <= s.ts - 86400000) {
      if (Number.isFinite(series[start][field])) { sum -= series[start][field]; cnt--; }
      start++;
    }
    out.set(s.ts, cnt > 0 ? sum / cnt : null);
  }
  return out;
}

function renderCbHistoryChart(data) {
  if (!elCbHistoryEcharts || !data) return;
  if (elCbHistoryEcharts.offsetWidth === 0) return; // 视图隐藏时跳过，切回时再画

  if (!cbHistoryChartInstance) {
    cbHistoryChartInstance = echarts.init(elCbHistoryEcharts, getEchartsTheme());
  }

  const colors = getChartThemeColors();
  const tierColors = cbTierColors(colors.isLight);
  const scoreColor = cbScoreColor(colors.isLight);
  const series = data.series || [];
  const th = data.thresholds;
  const mono = { fontFamily: 'JetBrains Mono', fontSize: 10 };
  const narrow = elCbHistoryEcharts.offsetWidth < 560;

  // 三个面板共用时间轴：评分 / 深度 / 价格各用自己的纵轴，不在同一面板叠双轴
  const left = narrow ? 44 : 56;
  const right = narrow ? 50 : 96;
  const legendH = narrow ? 44 : 26;
  const titleH = 18;
  const gap = 6;
  const footH = 52; // 时间轴标签 + 缩放条
  const plotH = elCbHistoryEcharts.offsetHeight - legendH - footH - 3 * titleH - 2 * gap;
  const heights = [plotH * 0.3, plotH * 0.5, plotH * 0.2];
  const tops = [
    legendH + titleH,
    legendH + 2 * titleH + gap + heights[0],
    legendH + 3 * titleH + 2 * gap + heights[0] + heights[1]
  ];
  const panelTitle = (i, text) => ({
    text, left, top: tops[i] - titleH + 1,
    textStyle: { color: colors.tickColor, fontSize: 11, fontWeight: 500 }
  });

  // 美股常规交易时段背景 (只画在深度面板：它只影响深度，不影响 7D 评分)
  const usSessions = series.length ? usSessionsBetween(series[0].ts, series[series.length - 1].ts + 3600000) : [];
  const sessionShade = {
    name: '美股交易时段',
    type: 'line',
    xAxisIndex: 1,
    yAxisIndex: 1,
    data: [],
    silent: true,
    itemStyle: { color: 'rgba(56, 189, 248, 0.5)' },
    markArea: {
      silent: true,
      itemStyle: { color: colors.isLight ? 'rgba(56, 189, 248, 0.12)' : 'rgba(56, 189, 248, 0.09)' },
      data: usSessions.map(s => [{ xAxis: s.open }, { xAxis: s.close }])
    }
  };

  // 每档两条同名线：淡的小时值 + 实的 24h 均值，图例一起开关
  const fmtDepth = v => `$${v.toFixed(v < 10 ? 1 : 0)}M`;
  const tierLines = (name, field, width = 2) => {
    const color = tierColors[field];
    const ma24 = cbTrailing24h(series, field);
    return [
      {
        name, type: 'line', xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, silent: true,
        data: cbWithGaps(series, s => s[field]),
        lineStyle: { width: 1, color, opacity: 0.22 },
        itemStyle: { color }
      },
      {
        name, type: 'line', xAxisIndex: 1, yAxisIndex: 1,
        showSymbol: series.length < 3, symbolSize: 5,
        data: cbWithGaps(series, s => ma24.get(s.ts)),
        lineStyle: { width, color },
        itemStyle: { color },
        labelLayout: { moveOverlap: 'shiftY' },
        endLabel: {
          show: true,
          color: colors.tickColor,
          ...mono,
          formatter: p => (Number.isFinite(p.value[1]) ? (narrow ? fmtDepth(p.value[1]) : `${name} ${fmtDepth(p.value[1])}`) : '')
        }
      }
    ];
  };

  // 窗口未覆盖完整一周的小时不画：缺了周末的分母不可比
  const scoreOf = s => (s.scoreFullWeek ? s.scoreMa7 : null);
  const rawOf = s => (s.scoreFullWeek ? s.scoreRawMa7 : null);
  // 纵轴跟随可见曲线并始终露出两条阈值；色带上下界故意取大，由坐标系裁到面板边缘
  const scoreAxisMin = ({ min }) => Math.max(0, Math.floor(Math.min(min, th ? th.low : min) - 0.5));
  const scoreAxisMax = ({ max }) => Math.ceil(Math.max(max, th ? th.high : max) + 0.5);
  const zoneBand = (from, to, color, label, position) => [
    {
      yAxis: from,
      itemStyle: { color },
      label: { show: true, position, color: colors.tickColor, fontSize: 10, formatter: label }
    },
    { yAxis: to }
  ];

  const spanDays = series.length ? (series[series.length - 1].ts - series[0].ts) / 86400000 : 0;
  const sameRange = cbHistoryZoomRange === cbHistoryRange;
  const legendSelected = {
    '原口径 7D': false,
    '美股交易时段': spanDays <= 45, // 更长的区间里日内色带只剩一片梳齿
    ...(sameRange ? cbHistoryChartInstance.getOption()?.legend?.[0]?.selected : null)
  };

  const option = {
    backgroundColor: 'transparent',
    animation: false,
    title: [
      panelTitle(0, '韧性评分 · 7 日均深度 ÷ 7 日均成交额'),
      panelTitle(1, narrow ? '三档双边深度 · 对数轴' : '三档双边深度 · 对数轴（实线 24h 均值，淡线小时值）'),
      panelTitle(2, 'BTC 中间价')
    ],
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'cross', label: { backgroundColor: colors.axisPointerBg, precision: 2 } },
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      textStyle: { color: colors.tooltipText, fontFamily: 'JetBrains Mono', fontSize: 11 },
      formatter: params => {
        if (!params || !params.length) return '';
        const ts = params[0].value[0];
        const row = series.find(s => s.ts === ts);
        if (!row) return '';
        const t = new Date(ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        const rowHtml = (label, val, swatch) =>
          `<div style="display:flex;justify-content:space-between;gap:18px;"><span>${swatch ? `<i style="display:inline-block;width:8px;height:2px;margin-right:5px;vertical-align:middle;background:${swatch};"></i>` : ''}${label}</span><span style="font-weight:600;">${val}</span></div>`;
        const fmtTip = v => (Number.isFinite(v) ? `$${v.toFixed(2)}M` : '--');
        const sess = cbSessionOf(ts, usSessions);
        const sessColor = sess.code === 'us' ? '#38bdf8' : colors.tickColor;
        return `<div style="font-weight:700;margin-bottom:4px;color:${colors.tooltipTitle};">${t} (UTC+8) · ${row.n} 次快照</div>` +
          `<div style="margin-bottom:4px;color:${sessColor};">${sess.label}${sess.session ? ` · ${fmtUtc8Hm(sess.session.open)}–${fmtUtc8Hm(sess.session.close)}` : ''}</div>` +
          rowHtml('韧性评分 7D / 小时', `${row.scoreMa7 ?? '--'} / ${row.score ?? '--'}`, scoreColor) +
          rowHtml('原口径 7D / 小时', `${row.scoreRawMa7 ?? '--'} / ${row.scoreRaw ?? '--'}`, colors.tickColor) +
          rowHtml('10 bps', `${fmtTip(row.d10)}（时内低点 ${fmtTip(row.d10min)}）`, tierColors.d10) +
          rowHtml('50 bps', fmtTip(row.d50), tierColors.d50) +
          rowHtml('100 bps', fmtTip(row.d100), tierColors.d100) +
          rowHtml('金字塔 100/10', row.d10 ? `${(row.d100 / row.d10).toFixed(2)}x` : '--') +
          rowHtml('成交额 24h / 7 日均', `$${row.vol24 != null ? Math.round(row.vol24) : '--'}M / $${row.volMa7 != null ? Math.round(row.volMa7) : '--'}M`) +
          rowHtml('中间价', `$${Math.round(row.mid).toLocaleString()}`);
      }
    },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 2,
      textStyle: { color: colors.tickColor, fontSize: 11 },
      inactiveColor: colors.isLight ? '#c4c4bd' : '#52525b', // 默认 #ccc 在夜间比启用项还亮
      selected: legendSelected,
      data: ['韧性评分 7D', '原口径 7D', '10 bps', '50 bps', '100 bps', '美股交易时段']
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: heights.map((height, i) => ({ left, right, top: tops[i], height })),
    xAxis: [0, 1, 2].map(i => ({
      type: 'time',
      gridIndex: i,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisTick: { show: false },
      axisLabel: { show: i === 2, color: colors.tickColor, hideOverlap: true, ...mono },
      splitLine: { show: false }
    })),
    yAxis: [
      {
        gridIndex: 0, type: 'value', min: scoreAxisMin, max: scoreAxisMax, splitNumber: 3,
        axisLabel: { color: colors.tickColor, showMinLabel: false, showMaxLabel: false, ...mono },
        splitLine: { lineStyle: { color: colors.gridLine } }
      },
      {
        gridIndex: 1, type: 'log', logBase: 2,
        axisLabel: { color: colors.tickColor, ...mono, formatter: v => `$${v}M` },
        splitLine: { lineStyle: { color: colors.gridLine } }
      },
      {
        gridIndex: 2, type: 'value', scale: true, splitNumber: 2,
        axisLabel: { color: colors.tickColor, ...mono, formatter: v => `${Math.round(v / 1000)}k` },
        splitLine: { lineStyle: { color: colors.gridLine } }
      }
    ],
    // A new range is a new fetch, so the window only carries over hourly refreshes of the same range
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1, 2], win: sameRange ? keptZoomWindow(cbHistoryChartInstance) : null })],
    series: [
      {
        name: '原口径 7D', type: 'line', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false,
        data: cbWithGaps(series, rawOf),
        lineStyle: { width: 1.5, color: colors.tickColor, opacity: 0.8 },
        itemStyle: { color: colors.tickColor }
      },
      {
        name: '韧性评分 7D', type: 'line', xAxisIndex: 0, yAxisIndex: 0,
        showSymbol: series.length < 3, symbolSize: 5,
        data: cbWithGaps(series, scoreOf),
        lineStyle: { width: 2, color: scoreColor },
        itemStyle: { color: scoreColor },
        endLabel: {
          show: true,
          color: colors.tickColor,
          ...mono,
          formatter: p => (Number.isFinite(p.value[1]) ? p.value[1].toFixed(2) : '')
        },
        markArea: th ? {
          silent: true,
          data: [
            zoneBand(th.high, 1000, colors.isLight ? 'rgba(16, 185, 129, 0.12)' : 'rgba(16, 185, 129, 0.10)', `充裕 > ${th.high}`, 'insideTopLeft'),
            zoneBand(0, th.low, colors.isLight ? 'rgba(244, 63, 94, 0.12)' : 'rgba(244, 63, 94, 0.10)', `枯竭 < ${th.low}`, 'insideBottomLeft')
          ]
        } : undefined
      },
      sessionShade,
      ...tierLines('10 bps', 'd10', 2.2),
      ...tierLines('50 bps', 'd50'),
      ...tierLines('100 bps', 'd100'),
      {
        name: 'BTC 中间价', type: 'line', xAxisIndex: 2, yAxisIndex: 2,
        showSymbol: series.length < 3, symbolSize: 4,
        data: cbWithGaps(series, s => s.mid),
        lineStyle: { width: 1.5, color: colors.tickColor },
        itemStyle: { color: colors.tickColor },
        endLabel: {
          show: true,
          color: colors.tickColor,
          ...mono,
          formatter: p => (Number.isFinite(p.value[1]) ? `$${(p.value[1] / 1000).toFixed(1)}k` : '')
        }
      }
    ]
  };

  cbHistoryChartInstance.setOption(option, true);
  cbHistoryZoomRange = cbHistoryRange;
}

function initCbHistoryEvents() {
  const rangeSwitch = document.getElementById('cb-history-range');
  if (rangeSwitch) {
    rangeSwitch.addEventListener('click', e => {
      const btn = e.target.closest('.switch-btn');
      if (!btn || btn.dataset.range === cbHistoryRange) return;
      rangeSwitch.querySelectorAll('.switch-btn').forEach(b => b.classList.toggle('active', b === btn));
      cbHistoryRange = btn.dataset.range;
      fetchCbLiquidityHistory(true);
    });
  }
  window.addEventListener('resize', () => {
    if (!cbHistoryChartInstance) return;
    cbHistoryChartInstance.resize();
    renderCbHistoryChart(rawCbHistory); // 面板高度按像素算，跟随容器重排
  });
}

/**
 * Initialize Coinbase Liquidity UI Event Listeners
 */
function initCoinbaseLiquidityEvents() {
  window.addEventListener('resize', () => {
    if (cbDepthChartInstance) cbDepthChartInstance.resize();
    if (cbSlippageChartInstance) cbSlippageChartInstance.resize();
  });

  // Auto-refresh Coinbase order book liquidity every 15 seconds when viewing
  // (the history archive throttles itself to once per 5 minutes)
  setInterval(() => {
    if (!document.hidden && (currentActiveView === 'view-coinbase-liquidity' || currentActiveView === 'view-all')) {
      fetchCoinbaseLiquidityData(false);
      fetchCbLiquidityHistory(false);
    }
  }, 15000);

  initCbHistoryEvents();
}

// ============================================================================
// Multi-View & Responsive Navigation Controller
// ============================================================================

const VIEW_TITLES = {
  'view-overview': '宏观与风控总览',
  'view-term-premium': '期现基差与期限溢价',
  'view-options': '期权微观结构套件',
  'view-block-trades': '期权大宗雷达',
  'view-block-insight': '期权大宗 · 4B 资金深度研判',
  'view-ssro': 'BTC 主导力量 · 稳定币比率 (SSRO)',
  'view-coinbase-liquidity': 'Coinbase 深度雷达',
  'view-gold-correlation': '金/BTC 比率与相关性',
  'view-wave-radar': '波浪引擎',
  'view-all': '平铺界面'
};

let currentActiveView = 'view-overview';
let currentFocusModule = null;

// 侧栏二级目录：每个 module 下的单独指标（顺序即侧栏顺序）
const NAV_TREE = {
  'view-overview': [
    { id: 'module-mstr-financing', label: 'MSTR 融资压力与披露' },
    { id: 'module-macro-chart', label: '美债曲线 × Fed 净流动性' },
    { id: 'module-crypto-mcclellan', label: '加密麦克莱伦宽度' },
    { id: 'module-cdri', label: '衍生品风险指数 CDRI' },
    { id: 'module-cycle-clock', label: '周期时钟' },
    { id: 'module-activity-pct', label: '成交量、波动与持仓分位' }
  ],
  'view-term-premium': [
    { id: 'module-term-premium', label: '基差期限结构与溢价' },
    { id: 'module-etf-linkage', label: 'ETF × 套利资金联动' },
    { id: 'module-leverage-norm', label: '杠杆与资金归一化' }
  ],
  'view-options': [
    { id: 'module-atm-iv', label: 'ATM IV 期限结构' },
    { id: 'module-iv-smile', label: 'IV 微笑偏度' },
    { id: 'module-25d-skew', label: '25Δ Skew 偏度情绪' },
    { id: 'module-gex', label: 'GEX 交割期分布' },
    { id: 'module-dealer-exposure', label: '做市商敞口' }
  ],
  'view-block-trades': [
    { id: 'module-block-trades', label: '巨鲸大单与冰山拆单' },
    { id: 'module-insight-flow', label: '4B · 期限资金流向', view: 'view-block-insight' },
    { id: 'module-insight-strikes', label: '4B · 行权价热力图', view: 'view-block-insight' },
    { id: 'module-insight-smart', label: '4B · 聪明钱命中率', view: 'view-block-insight' }
  ],
  'view-ssro': [
    { id: 'module-flow-force', label: 'BTC 主导力量雷达' },
    { id: 'module-ssro-chart', label: '稳定币供应比率 SSRO' }
  ]
};

function findNavLeaf(moduleId) {
  for (const parent of Object.keys(NAV_TREE)) {
    const leaf = NAV_TREE[parent].find(l => l.id === moduleId);
    if (leaf) return { parent, view: leaf.view || parent, label: leaf.label };
  }
  return null;
}

/** 只显示 viewId 面板内的 moduleId 卡片；moduleId 为空时显示整个面板 */
function applyModuleFocus(viewId, moduleId) {
  document.querySelectorAll('.view-panel .bento-card').forEach(card => {
    if (card.parentElement && card.parentElement.closest('.bento-card')) return; // 只处理顶层卡片
    const panel = card.closest('.view-panel');
    const hide = viewId !== 'view-all' && !!moduleId && !!panel && panel.id === viewId && card.id !== moduleId;
    card.classList.toggle('module-focus-hidden', hide);
  });
}

/**
 * Switch active view panel and synchronize desktop sidebar and mobile navigation
 */
function switchView(viewId, updateHash = true, moduleId = null) {
  if (!VIEW_TITLES[viewId]) {
    viewId = 'view-overview';
  }
  const leaf = moduleId ? findNavLeaf(moduleId) : null;
  if (!leaf || leaf.view !== viewId) moduleId = null;
  currentActiveView = viewId;
  currentFocusModule = moduleId;

  const mainViewport = document.getElementById('main-viewport');
  const viewPanels = document.querySelectorAll('.view-panel');
  const sidebarNavItems = document.querySelectorAll('.sidebar-nav-item');
  const mobNavItems = document.querySelectorAll('.mob-nav-item');
  const activeViewName = document.getElementById('active-view-name');
  const appSidebar = document.getElementById('app-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');

  // 1. Toggle view panels display
  if (viewId === 'view-all') {
    if (mainViewport) mainViewport.classList.add('view-mode-all');
    viewPanels.forEach(p => p.classList.add('active'));
  } else {
    if (mainViewport) mainViewport.classList.remove('view-mode-all');
    viewPanels.forEach(p => {
      p.classList.toggle('active', p.id === viewId);
    });
  }
  applyModuleFocus(viewId, moduleId);

  // 2. Update sidebar navigation items (4B 从属于 Module 4，侧栏仍高亮 04)
  const navViewId = viewId === 'view-block-insight' ? 'view-block-trades' : viewId;
  sidebarNavItems.forEach(item => {
    item.classList.toggle('active', item.dataset.view === navViewId);
  });

  // 3. Update mobile bottom navigation items
  mobNavItems.forEach(item => {
    item.classList.toggle('active', item.dataset.view === navViewId);
  });

  // 3b. 侧栏二级指标高亮；只展开所属分组，其余收起
  document.querySelectorAll('.sidebar-sub-item').forEach(item => {
    item.classList.toggle('active', item.dataset.module === moduleId);
  });
  Object.keys(NAV_TREE).forEach(view => setNavGroupExpanded(view, view === navViewId));

  // 4. Update header view title
  if (activeViewName) {
    const baseTitle = VIEW_TITLES[viewId] || '宏观与风控总览';
    activeViewName.textContent = moduleId ? `${baseTitle} · ${leaf.label}` : baseTitle;
  }

  // 5. Close mobile drawer and backdrop if open
  if (appSidebar) appSidebar.classList.remove('open');
  if (sidebarBackdrop) sidebarBackdrop.classList.remove('active');

  // 6. Update URL hash
  if (updateHash) {
    const viewTag = viewId.replace('view-', '');
    const hashTag = moduleId ? `${viewTag}/${moduleId.replace('module-', '')}` : viewTag;
    if (window.location.hash !== `#${hashTag}`) {
      window.history.replaceState(null, '', `#${hashTag}`);
    }
  }

  // 7. Scroll to top smoothly
  window.scrollTo({ top: 0, behavior: 'instant' });

  // 7b. 通知 Atelier 设计层（头图、侧栏高亮、入场编排）
  document.dispatchEvent(new CustomEvent('bigdy:viewchange', { detail: { viewId, moduleId } }));

  // 8. Trigger chart resizes for freshly displayed views
  setTimeout(() => {
    if (macroChartInstance) {
      Object.values(macroCharts).forEach(c => c.resize());
    } else if (rawMacroData && (viewId === 'view-overview' || viewId === 'view-all')) {
      renderMacroChart();
    }

    if (mcclellanChartInstance) {
      mcclellanChartInstance.resize();
    } else if (rawMcClellanData && (viewId === 'view-overview' || viewId === 'view-all')) {
      renderMcClellanCharts();
    }
    if (window.McClellanStructure && typeof window.McClellanStructure.resize === 'function') {
      window.McClellanStructure.resize();
    }

    if (cdriChartInstance) cdriChartInstance.resize();
    if (termPremiumChartInstance) termPremiumChartInstance.resize();
    if (viewId === 'view-options' || viewId === 'view-all') {
      dealerSlideChartInstance?.resize();
      dealerHistoryChartInstance?.resize();
    }
    resizeEtfLinkageCharts();
    resizeLeverageNormCharts();
    if (termCurveChartInstance) {
      termCurveChartInstance.resize();
    } else if (typeof rawTermCurve !== 'undefined' && rawTermCurve && (viewId === 'view-term-premium' || viewId === 'view-all')) {
      renderTermCurveChart();
    }

    if (ssroChartInstance) {
      ssroChartInstance.resize();
    } else if (rawSsroData && (viewId === 'view-ssro' || viewId === 'view-all')) {
      renderSsroChart();
    }
    if (viewId === 'view-ssro' || viewId === 'view-all') activateFlowModule();

    if (cbDepthChartInstance) {
      cbDepthChartInstance.resize();
    } else if (rawCoinbaseData && (viewId === 'view-coinbase-liquidity' || viewId === 'view-all')) {
      renderCbDepthChart(rawCoinbaseData);
    }

    if (cbSlippageChartInstance) {
      cbSlippageChartInstance.resize();
    } else if (rawCoinbaseData && (viewId === 'view-coinbase-liquidity' || viewId === 'view-all')) {
      renderCbSlippageChart(rawCoinbaseData);
    }

    if (viewId === 'view-coinbase-liquidity' || viewId === 'view-all') {
      if (cbHistoryChartInstance) cbHistoryChartInstance.resize();
      else if (rawCbHistory) renderCbHistoryChart(rawCbHistory);
      fetchCbLiquidityHistory(false);
    }

    if (goldChartInstance) {
      goldChartInstance.resize();
    } else if (rawGoldData && (viewId === 'view-gold-correlation' || viewId === 'view-all')) {
      renderGoldChart();
    }

    if (viewId === 'view-block-insight' || viewId === 'view-all') {
      ensureBlockInsightLoaded();
    }

    if (viewId === 'view-wave-radar' || viewId === 'view-all') {
      ensureWaveModule()
        .then(m => m.onViewActivated())
        .catch(e => console.warn('[WaveRadar] 模块加载失败:', e.message));
    }

    window.dispatchEvent(new Event('resize'));
  }, 60);
}

/**
 * Initialize Navigation Listeners (Sidebar, Mobile Drawer, Bottom Bar, Hash Routing)
 */
function initNavigation() {
  const appSidebar = document.getElementById('app-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const btnMobileMenu = document.getElementById('btn-mobile-menu');
  const btnCloseSidebar = document.getElementById('btn-close-sidebar');

  buildNavTree();

  // Sidebar item click handlers：有二级目录的分组标题 → 从别处进入时跳到第一个指标，已在本组内则折叠/展开
  document.querySelectorAll('.sidebar-nav-item').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const view = btn.dataset.view;
      if (!view) return;
      const leaves = NAV_TREE[view];
      if (!leaves) { switchView(view); return; }
      if (e.target.closest('.nav-fold')) { toggleNavGroup(view); return; }
      const navActive = currentActiveView === 'view-block-insight' ? 'view-block-trades' : currentActiveView;
      if (navActive === view) { toggleNavGroup(view); return; }
      switchView(leaves[0].view || view, true, leaves[0].id);
    });
  });

  // Mobile bottom nav click handlers
  document.querySelectorAll('.mob-nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      if (view) switchView(view);
    });
  });

  // Mobile hamburger menu toggle
  if (btnMobileMenu) {
    btnMobileMenu.addEventListener('click', () => {
      if (appSidebar) appSidebar.classList.toggle('open');
      if (sidebarBackdrop) sidebarBackdrop.classList.toggle('active');
    });
  }

  // Mobile drawer close button
  if (btnCloseSidebar) {
    btnCloseSidebar.addEventListener('click', () => {
      if (appSidebar) appSidebar.classList.remove('open');
      if (sidebarBackdrop) sidebarBackdrop.classList.remove('active');
    });
  }

  // Backdrop click closes drawer
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', () => {
      if (appSidebar) appSidebar.classList.remove('open');
      if (sidebarBackdrop) sidebarBackdrop.classList.remove('active');
    });
  }

  // Hash change routing
  // 哈希格式：#view 或 #view/module（如 #options/gex）
  const parseHash = () => {
    const [viewTag, moduleTag] = window.location.hash.replace('#', '').split('/');
    const viewId = `view-${viewTag}`;
    if (!viewTag || !VIEW_TITLES[viewId]) return null;
    return { viewId, moduleId: moduleTag ? `module-${moduleTag}` : null };
  };

  window.addEventListener('hashchange', () => {
    const target = parseHash();
    if (target && (currentActiveView !== target.viewId || currentFocusModule !== target.moduleId)) {
      switchView(target.viewId, false, target.moduleId);
    }
  });

  // Initial load from URL hash
  const initial = parseHash();
  if (initial) {
    switchView(initial.viewId, false, initial.moduleId);
  } else {
    switchView('view-overview', false, NAV_TREE['view-overview'][0].id);
  }
}

/** 在每个有二级目录的侧栏分组标题后插入可折叠的指标列表 */
function buildNavTree() {
  Object.keys(NAV_TREE).forEach(view => {
    const header = document.querySelector(`#sidebar-nav .sidebar-nav-item[data-view="${view}"]`);
    if (!header || header.dataset.navTree) return;
    header.dataset.navTree = '1';
    header.classList.add('has-subnav');
    header.setAttribute('aria-expanded', 'false');

    const fold = document.createElement('span');
    fold.className = 'nav-fold';
    fold.setAttribute('aria-hidden', 'true');
    header.appendChild(fold);

    const sub = document.createElement('div');
    sub.className = 'nav-sublist';
    sub.dataset.parent = view;
    const inner = document.createElement('div');
    inner.className = 'nav-sublist-inner';
    NAV_TREE[view].forEach(leaf => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'sidebar-sub-item';
      item.dataset.module = leaf.id;
      item.dataset.view = leaf.view || view;
      item.textContent = leaf.label;
      item.addEventListener('click', () => switchView(item.dataset.view, true, leaf.id));
      inner.appendChild(item);
    });
    sub.appendChild(inner);
    header.insertAdjacentElement('afterend', sub);
    sub.addEventListener('transitionend', (e) => {
      if (e.target === sub && window.Atelier && window.Atelier.moveNavIndicator) window.Atelier.moveNavIndicator();
    });
  });
}

function setNavGroupExpanded(view, expanded) {
  const header = document.querySelector(`#sidebar-nav .sidebar-nav-item.has-subnav[data-view="${view}"]`);
  const sub = document.querySelector(`#sidebar-nav .nav-sublist[data-parent="${view}"]`);
  if (!header || !sub) return;
  header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  sub.classList.toggle('open', expanded);
}

function toggleNavGroup(view) {
  const header = document.querySelector(`#sidebar-nav .sidebar-nav-item.has-subnav[data-view="${view}"]`);
  if (header) setNavGroupExpanded(view, header.getAttribute('aria-expanded') !== 'true');
}

// ============================================================================
// Module 7: Gold & Bitcoin Correlation & Ratio Controller (Newhedge Benchmark)
// ============================================================================

let rawGoldData = null;
let goldChartInstance = null;
let currentGoldTimeframe = 'all';
let goldZoomReset = false; // set while a timeframe preset re-renders, so the slider jumps to it
const goldVisibleSeries = {
  ratio: true,
  corr: true,
  btcPrice: false,
  goldPrice: false
};

// DOM Elements
const elGoldDataSourceBadge = document.getElementById('gold-data-source-badge');
const elGoldHeaderRegimePill = document.getElementById('gold-header-regime-pill');
const elGoldUpdateTime = document.getElementById('gold-update-time');

const elGoldValBtcGold = document.getElementById('gold-val-btc-gold');
const elGoldSubBtcGold = document.getElementById('gold-sub-btc-gold');
const elGoldValGoldPrice = document.getElementById('gold-val-gold-price');
const elGoldSubGoldPrice = document.getElementById('gold-sub-gold-price');
const elGoldValCorr30d = document.getElementById('gold-val-corr30d');
const elGoldTagCorrRegime = document.getElementById('gold-tag-corr-regime');
const elGoldCorrBar = document.getElementById('gold-corr-bar');
const elGoldValMcapShare = document.getElementById('gold-val-mcap-share');
const elGoldSubMcapShare = document.getElementById('gold-sub-mcap-share');

const elGoldEcharts = document.getElementById('gold-correlation-echarts');
const goldTimeframeSelector = document.getElementById('gold-timeframe-selector');
const elGoldHistoryPointsBadge = document.getElementById('gold-history-points-badge');

const btnGoldToggleRatio = document.getElementById('btn-gold-toggle-ratio');
const btnGoldToggleCorr = document.getElementById('btn-gold-toggle-corr');
const btnGoldToggleBtc = document.getElementById('btn-gold-toggle-btc');
const btnGoldToggleGold = document.getElementById('btn-gold-toggle-gold');

const elGoldSideBtcGold = document.getElementById('gold-side-btc-gold');
const elGoldSideGoldBtc = document.getElementById('gold-side-gold-btc');
const elGoldSideMcapShare = document.getElementById('gold-side-mcap-share');
const elGoldSideCorr = document.getElementById('gold-side-corr');
const elGoldSideRegimeTag = document.getElementById('gold-side-regime-tag');
const elGoldSideRegimeName = document.getElementById('gold-side-regime-name');
const elGoldSideRegimeSummary = document.getElementById('gold-side-regime-summary');
const elGoldInsightsList = document.getElementById('gold-insights-list');

async function loadGoldCorrelationData(force = false) {
  try {
    const resp = await fetch(`/api/gold-correlation${force ? '?refresh=true' : ''}`);
    if (!resp.ok) {
      dhFail('gold', new Error(`HTTP ${resp.status}`));
      return;
    }
    const json = await resp.json();
    if (json.code === 0 && json.series) {
      dhUpdate('gold', json.dataHealth);
      renderGoldCorrelation(json, force);
      followRevalidation('gold', json, () => loadGoldCorrelationData(false));
    }
  } catch (err) {
    dhFail('gold', err);
    console.error('[GoldCorrelation] Error fetching data:', err);
  }
}

function renderGoldCorrelation(data, forceRedraw = false) {
  if (!data) return;
  const prevTimestamp = rawGoldData?.current?.timestamp;
  const prevLen = rawGoldData?.series?.length;
  rawGoldData = data;

  const c = data.current || {};
  const reg = data.regime || {};
  const meta = data.metadata || {};

  // Header badges
  if (elGoldHeaderRegimePill && reg.regimeName) {
    elGoldHeaderRegimePill.textContent = reg.regimeName.split(' ')[0] || '宏观联动';
    if (reg.badgeClass) {
      elGoldHeaderRegimePill.className = `tp-regime-pill ${reg.badgeClass}`;
    }
  }
  if (elGoldDataSourceBadge && meta.dataSource) {
    elGoldDataSourceBadge.title = `数据基准：${meta.dataSource} | 跨度: ${meta.timeRange} | 对标: ${meta.targetReference}`;
  }
  if (elGoldUpdateTime && c.timestamp) {
    elGoldUpdateTime.textContent = `${formatUTC8(c.timestamp)} (UTC+8)`;
  }
  if (elGoldHistoryPointsBadge && data.series) {
    elGoldHistoryPointsBadge.textContent = `${data.series.length} 连续日线 (2023~至今)`;
  }

  // Top KPIs
  if (elGoldValBtcGold && c.btcGoldRatio !== undefined) {
    elGoldValBtcGold.textContent = `${c.btcGoldRatio.toFixed(2)} oz`;
  }
  if (elGoldSubBtcGold && c.ratioChange24h !== undefined) {
    const sign = c.ratioChange24h >= 0 ? '+' : '';
    elGoldSubBtcGold.textContent = `24h 比率涨跌: ${sign}${c.ratioChange24h.toFixed(2)}%`;
    elGoldSubBtcGold.style.color = c.ratioChange24h >= 0 ? '#10b981' : '#f43f5e';
  }
  if (elGoldValGoldPrice && c.goldPrice !== undefined) {
    elGoldValGoldPrice.textContent = `$${c.goldPrice.toLocaleString()}`;
  }
  if (elGoldSubGoldPrice && c.btcPrice !== undefined) {
    elGoldSubGoldPrice.textContent = `BTC 报价: $${c.btcPrice.toLocaleString()}`;
  }
  if (elGoldValCorr30d && c.rollingCorr30d !== undefined) {
    const sign = c.rollingCorr30d >= 0 ? '+' : '';
    elGoldValCorr30d.textContent = `r = ${sign}${c.rollingCorr30d.toFixed(3)}`;
    if (c.rollingCorr30d >= 0.5) elGoldValCorr30d.style.color = '#10b981';
    else if (c.rollingCorr30d >= 0.1) elGoldValCorr30d.style.color = '#38bdf8';
    else if (c.rollingCorr30d >= -0.2) elGoldValCorr30d.style.color = '#f59e0b';
    else elGoldValCorr30d.style.color = '#f43f5e';
  }
  if (elGoldTagCorrRegime && reg.regimeCode) {
    elGoldTagCorrRegime.textContent = reg.regimeCode.replace(/_/g, ' ');
  }
  if (elGoldCorrBar && c.rollingCorr30d !== undefined) {
    const pct = Math.max(5, Math.min(95, ((c.rollingCorr30d + 1) / 2) * 100));
    elGoldCorrBar.style.width = `${pct}%`;
  }
  if (elGoldValMcapShare && c.marketCapShare !== undefined) {
    elGoldValMcapShare.textContent = `${c.marketCapShare.toFixed(2)}%`;
  }

  // Side Matrix & Insights
  if (elGoldSideBtcGold && c.btcGoldRatio !== undefined) {
    elGoldSideBtcGold.textContent = `${c.btcGoldRatio.toFixed(2)} oz/BTC`;
  }
  if (elGoldSideGoldBtc && c.goldBtcRatio !== undefined) {
    elGoldSideGoldBtc.textContent = `${c.goldBtcRatio.toFixed(5)} BTC/oz`;
  }
  if (elGoldSideMcapShare && c.marketCapShare !== undefined) {
    elGoldSideMcapShare.textContent = `${c.marketCapShare.toFixed(2)}%`;
  }
  if (elGoldSideCorr && c.rollingCorr30d !== undefined) {
    const sign = c.rollingCorr30d >= 0 ? '+' : '';
    elGoldSideCorr.textContent = `${sign}${c.rollingCorr30d.toFixed(3)}`;
    elGoldSideCorr.style.color = elGoldValCorr30d?.style?.color || '#38bdf8';
  }
  if (elGoldSideRegimeTag && reg.regimeCode) {
    elGoldSideRegimeTag.textContent = reg.regimeCode;
  }
  if (elGoldSideRegimeName && reg.regimeName) {
    elGoldSideRegimeName.textContent = reg.regimeName;
    elGoldSideRegimeName.style.color = reg.color || '#10b981';
  }
  if (elGoldSideRegimeSummary && reg.summary) {
    elGoldSideRegimeSummary.textContent = reg.summary;
  }
  if (elGoldInsightsList && reg.keyPointers) {
    elGoldInsightsList.innerHTML = reg.keyPointers.map(p => `<li>${escapeHtml(p)}</li>`).join('');
  }

  // Render chart conditionally
  const shouldRedraw = forceRedraw ||
                       !goldChartInstance ||
                       prevTimestamp !== c.timestamp ||
                       prevLen !== data.series?.length;
  if (shouldRedraw) {
    renderGoldChart();
  }
}

function renderGoldChart() {
  if (!elGoldEcharts || !rawGoldData || !rawGoldData.series) return;

  if (!goldChartInstance) {
    goldChartInstance = echarts.init(elGoldEcharts, getEchartsTheme());
  }

  const colors = getChartThemeColors();
  // The full history stays loaded; the timeframe preset only moves the slider window
  const seriesData = rawGoldData.series;
  const win = (!goldZoomReset && keptZoomWindow(goldChartInstance)) || recentZoomWindow(seriesData.length, currentGoldTimeframe);

  const dates = seriesData.map(s => s.date);
  const ratioData = seriesData.map(s => s.btcGoldRatio);
  const corrData = seriesData.map(s => s.rollingCorr30d);
  const btcPrices = seriesData.map(s => s.btcPrice);
  const goldPrices = seriesData.map(s => s.goldPrice);

  const chartSeries = [];

  // 1. BTC / Gold Ratio (Top Grid, primary Y)
  if (goldVisibleSeries.ratio) {
    chartSeries.push({
      id: 'series-gold-ratio',
      name: 'BTC/Gold 比率 (oz)',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 0,
      showSymbol: false,
      smooth: 0.15,
      data: ratioData,
      lineStyle: { width: 2.5, color: '#eab308' },
      itemStyle: { color: '#eab308' },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: 'rgba(234, 179, 8, 0.22)' },
          { offset: 1, color: 'rgba(234, 179, 8, 0.00)' }
        ])
      }
    });
  }

  // 2. BTC Price (Top Grid, secondary Y)
  if (goldVisibleSeries.btcPrice) {
    chartSeries.push({
      id: 'series-gold-btc-price',
      name: 'BTC 现货 ($)',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 1,
      showSymbol: false,
      smooth: 0.15,
      data: btcPrices,
      lineStyle: { width: 1.5, color: '#f7931a', type: 'dashed' },
      itemStyle: { color: '#f7931a' }
    });
  }

  // 3. Gold Price (Top Grid, secondary Y)
  if (goldVisibleSeries.goldPrice) {
    chartSeries.push({
      id: 'series-gold-paxg-price',
      name: '金价 XAU ($/oz)',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 1,
      showSymbol: false,
      smooth: 0.15,
      data: goldPrices,
      lineStyle: { width: 1.5, color: '#38bdf8', type: 'dotted' },
      itemStyle: { color: '#38bdf8' }
    });
  }

  // 4. 30D Rolling Correlation (Bottom Grid)
  if (goldVisibleSeries.corr) {
    chartSeries.push({
      id: 'series-gold-corr',
      name: '30D 滚动相关性 r',
      type: 'line',
      xAxisIndex: 1,
      yAxisIndex: 2,
      showSymbol: false,
      smooth: 0.2,
      data: corrData,
      lineStyle: { width: 2.0, color: '#10b981' },
      itemStyle: { color: '#10b981' },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: 'rgba(16, 185, 129, 0.25)' },
          { offset: 1, color: 'rgba(16, 185, 129, 0.02)' }
        ])
      },
      markLine: {
        silent: true,
        symbol: 'none',
        lineStyle: { type: 'dashed', width: 1 },
        data: [
          { yAxis: 0.5, lineStyle: { color: 'rgba(16, 185, 129, 0.5)' }, label: { formatter: '+0.5 强共振', position: 'end', fontSize: 10, color: '#10b981' } },
          { yAxis: 0, lineStyle: { color: colors.gridLineStrong }, label: { formatter: '0 脱钩线', position: 'end', fontSize: 10, color: colors.tickColor } },
          { yAxis: -0.2, lineStyle: { color: 'rgba(244, 63, 94, 0.5)' }, label: { formatter: '-0.2 负相关轮动', position: 'end', fontSize: 10, color: '#f43f5e' } }
        ]
      }
    });
  }

  const option = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: colors.crossColor } },
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      textStyle: { color: colors.tooltipText, fontSize: 11, fontFamily: 'monospace' },
      formatter: function (params) {
        if (!params || !params.length) return '';
        let dateStr = params[0].axisValue || '';
        let html = `<div style="font-weight:700; margin-bottom:4px; color:${colors.tooltipTitle};">${dateStr}</div>`;
        params.forEach(p => {
          let val = p.value;
          let label = p.seriesName;
          if (val === null || val === undefined) return;
          if (label.includes('比率')) val = `${val.toFixed(2)} oz/BTC`;
          else if (label.includes('相关性')) val = `${val >= 0 ? '+' : ''}${val.toFixed(3)}`;
          else if (label.includes('$')) val = `$${Math.round(val).toLocaleString()}`;
          html += `<div style="display:flex; justify-content:space-between; gap:12px; font-size:11px;">
            <span style="color:${p.color};">${label}:</span>
            <span style="font-weight:700;">${val}</span>
          </div>`;
        });
        return html;
      }
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: [
      { left: '4%', right: '4%', top: '5%', height: '54%' },
      { left: '4%', right: '4%', top: '67%', height: '22%' }
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1], win })],
    xAxis: [
      {
        type: 'category',
        data: dates,
        gridIndex: 0,
        axisLine: { lineStyle: { color: colors.axisLine } },
        axisLabel: { show: false },
        axisTick: { show: false }
      },
      {
        type: 'category',
        data: dates,
        gridIndex: 1,
        axisLine: { lineStyle: { color: colors.axisLine } },
        axisLabel: {
          color: colors.tickColor,
          fontSize: 10,
          fontFamily: 'monospace',
          formatter: v => v.slice(5)
        }
      }
    ],
    yAxis: [
      // Y0: Top Grid, Left - BTC/Gold Ratio
      {
        type: 'value',
        gridIndex: 0,
        name: 'BTC/Gold Ratio (oz)',
        nameTextStyle: { color: colors.isLight ? '#b45309' : '#eab308', fontSize: 10, fontFamily: 'monospace' },
        splitLine: { lineStyle: { color: colors.gridLine } },
        axisLabel: { color: colors.isLight ? '#b45309' : '#eab308', fontSize: 10, fontFamily: 'monospace', formatter: v => `${v.toFixed(1)} oz` }
      },
      // Y1: Top Grid, Right - USD Price
      {
        type: 'value',
        gridIndex: 0,
        name: 'USD Price',
        nameTextStyle: { color: colors.tickColor, fontSize: 10, fontFamily: 'monospace' },
        splitLine: { show: false },
        axisLabel: { color: colors.tickColor, fontSize: 10, fontFamily: 'monospace', formatter: v => `$${Math.round(v)}` }
      },
      // Y2: Bottom Grid - Correlation r
      {
        type: 'value',
        gridIndex: 1,
        name: '30D Correlation (r)',
        min: -1.0,
        max: 1.0,
        interval: 0.5,
        nameTextStyle: { color: '#10b981', fontSize: 10, fontFamily: 'monospace' },
        splitLine: { lineStyle: { color: colors.gridLine } },
        axisLabel: { color: '#10b981', fontSize: 10, fontFamily: 'monospace', formatter: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}` }
      }
    ],
    series: chartSeries
  };

  goldChartInstance.setOption(option, true);
}

function initGoldCorrelationEvents() {
  window.addEventListener('resize', () => {
    if (goldChartInstance) goldChartInstance.resize();
  });

  // Timeframe selector buttons
  if (goldTimeframeSelector) {
    goldTimeframeSelector.addEventListener('click', e => {
      const btn = e.target.closest('.timeframe-btn');
      if (!btn) return;
      goldTimeframeSelector.querySelectorAll('.timeframe-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentGoldTimeframe = btn.dataset.days;
      goldZoomReset = true;
      try { renderGoldChart(); } finally { goldZoomReset = false; }
    });
  }

  // Legend toggle pills
  const setupToggle = (btn, key) => {
    if (!btn) return;
    btn.addEventListener('click', () => {
      goldVisibleSeries[key] = !goldVisibleSeries[key];
      btn.classList.toggle('active', goldVisibleSeries[key]);
      renderGoldChart();
    });
  };

  setupToggle(btnGoldToggleRatio, 'ratio');
  setupToggle(btnGoldToggleCorr, 'corr');
  setupToggle(btnGoldToggleBtc, 'btcPrice');
  setupToggle(btnGoldToggleGold, 'goldPrice');

  // Auto-refresh gold correlation every 60 seconds when viewing (server-side cache TTL is 10 min)
  setInterval(() => {
    if (currentActiveView === 'view-gold-correlation' || currentActiveView === 'view-all') {
      loadGoldCorrelationData(false);
    }
  }, 60000);
}


// ============================================================================
// Module 1-B: Crypto McClellan Oscillator (Core Top 100 vs On-chain Meme)
// ============================================================================

let rawMcClellanData = null;
let mcclellanChartInstance = null;
let isMcClellanLoading = false;
let mcclellanActiveTimeframe = '1y';
let mcclellanZoomReset = false; // set while a timeframe preset re-renders, so the slider jumps to it
let mcclellanActiveTrack = 'core';

const MC_TRACKS = {
  core: { label: 'Core Top 100', color: '#06b6d4' },
  frontier: { label: '链上 Meme', color: '#ec4899' }
};
const MC_CHAIN_LABELS = { solana: 'SOL', bsc: 'BSC', robinhood: 'HOOD' };

function mcFmtSigned(v, digits = 1) {
  if (v === null || v === undefined || !isFinite(v)) return '--';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/**
 * Fetch Crypto McClellan data from server
 */
async function loadMcClellanData(force = false) {
  if (isMcClellanLoading) return;
  isMcClellanLoading = true;

  const btnRefresh = document.getElementById('btn-refresh-mcclellan');
  if (btnRefresh) btnRefresh.classList.add('loading');

  try {
    const url = force ? '/api/crypto-mcclellan?force=1' : '/api/crypto-mcclellan';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const resJson = await resp.json();

    if (resJson && resJson.code === 0) {
      rawMcClellanData = resJson.data || resJson;
      dhUpdate('mcclellan', resJson.dataHealth || rawMcClellanData.dataHealth);
      renderMcClellanDashboard(rawMcClellanData);
      if (force) {
        const rStatus = resJson.refreshStatus || rawMcClellanData.refresh_status;
        if (rStatus?.status === 'refreshed') {
          showToast('麦克莱伦宽度数据已重新采集并解算');
        } else if (rStatus?.status === 'pipelineUnavailable') {
          showToast('当前环境未检测到 Python 运行时，已载入最新快照数据');
        } else if (rStatus?.status === 'stale') {
          showToast('Python 管线运行异常，已回退至快照数据');
        } else {
          showToast('已更新加密麦克莱伦市场宽度数据');
        }
      }
    } else {
      throw new Error(resJson?.error || '返回数据格式不符合预期');
    }
  } catch (err) {
    dhFail('mcclellan', err);
    console.error('[CryptoMcClellan] Load data failed:', err);
    showToast(`麦克莱伦数据载入失败: ${err.message}`);
  } finally {
    isMcClellanLoading = false;
    if (btnRefresh) btnRefresh.classList.remove('loading');
  }
}

/**
 * Oscillator chip: position against the track's own 10% / 90% percentile bands
 */
function mcOscillatorChip(el, cur, bands) {
  if (!el) return;
  el.className = 'mm-chip';
  if (!cur || cur.oscillator === null || cur.oscillator === undefined) {
    el.textContent = '--';
    return;
  }
  const pct = cur.percentile !== null && cur.percentile !== undefined ? `P${cur.percentile}` : '';
  let zone = '中性';
  if (bands && cur.oscillator >= bands.high) { zone = '超买区'; el.classList.add('text-amber'); }
  else if (bands && cur.oscillator <= bands.low) { zone = '超卖区'; el.classList.add('text-neg'); }
  el.textContent = pct ? `${pct} · ${zone}` : zone;
}

function mcAdvDecText(cur) {
  if (!cur || cur.advances === undefined) return '';
  return `涨 ${cur.advances} / 跌 ${cur.declines} · RAMO ${mcFmtSigned(cur.ramo, 0)}`;
}

function mcChangeChip(v) {
  if (v === null || v === undefined) return ['--', 'mm-chip'];
  return [`10日 ${mcFmtSigned(v, 0)}`, `mm-chip ${v > 0 ? 'text-pos' : (v < 0 ? 'text-neg' : '')}`];
}

// Historical values remain explicitly dated; they never replace today's null.
function mcRecoveryText(cur, warmup) {
  const reset = cur.last_reset;
  const cause = reset ? (reset.reason === 'calendar_gap'
    ? `${reset.date} 日历缺口`
    : `${reset.date} 报价不完整（${reset.constituents}/${reset.expected_constituents}${reset.missing_members?.length ? `，缺 ${reset.missing_members.join('、')}` : ''}）`) : '';
  const last = cur.last_valid;
  return `${cause ? `${cause}，已重置；` : ''}连续有效观测 ${cur.valid_streak_days ?? cur.breadth_days ?? 0}/${warmup} 天。`
    + (last ? `最后有效 ${last.date}：振荡器 ${mcFmtSigned(last.oscillator)}，累加 ${mcFmtSigned(last.summation)}（历史值）。` : '');
}

/**
 * Render KPI cards for Crypto McClellan
 */
function renderMcClellanDashboard(data) {
  if (!data || !data.current) return;
  const { current, bands = {}, metadata = {} } = data;
  const core = current.core || {};
  const fr = current.frontier || {};
  const setText = (id, text, cls) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (cls !== undefined) el.className = cls;
  };

  // Badge: each track keeps its OWN date — current.date is only the max of
  // the two, so borrowing Core's observed_at for a newer Frontier date would
  // mix days. Verified sampling times shown; legacy rows keep their label
  // and are flagged unverified, never presented as known sample times.
  const coreDate = core.date || null;
  const frDate = fr.date || null;
  // Verified only when BOTH tracks explicitly say so — an absent flag on a
  // legacy v2 payload must render as unverified, not verified-by-default.
  const verified = core.sampling_time_verified === true && fr.sampling_time_verified === true;
  const obs = verified && core.observed_at ? ` ${String(core.observed_at).slice(11, 16)}Z` : '';
  let badge = '--';
  if (coreDate && frDate && coreDate !== frDate) {
    // Divergent track dates: label both explicitly; a lone sampling time
    // would be misattributed, so it is omitted here.
    badge = `Core ${coreDate} / Meme ${frDate} (UTC 快照)`;
    if (!verified) badge += ' · 采样时刻未核验';
  } else if (coreDate || frDate || current.date) {
    badge = `${coreDate || frDate || current.date}${obs} (UTC 快照)`;
    if (!verified) badge += ' · 采样时刻未核验';
  }
  setText('mcclellan-update-time', badge);

  const warmupDays = metadata.parameters?.warmup_days || fr.warmup_days || core.warmup_days || 40;
  const streakOf = cur => cur.valid_streak_days ?? cur.breadth_days ?? 0;

  // Core oscillator & summation — warmup (ready=false) shown like Frontier's
  if (core.ready) {
    setText('kpi-mc-core-osc', mcFmtSigned(core.oscillator, 1),
      `mm-val ${core.oscillator >= 0 ? 'text-cyan' : 'text-neg'}`);
    mcOscillatorChip(document.getElementById('kpi-mc-core-osc-chip'), core, bands.core);
  } else {
    setText('kpi-mc-core-osc', core.last_valid ? '重新预热' : '预热中', 'mm-val text-cyan');
    setText('kpi-mc-core-osc-chip', `${streakOf(core)}/${warmupDays} 天`, 'mm-chip');
  }
  setText('kpi-mc-core-osc-sub', !core.ready && core.last_valid
    ? `最后有效 ${core.last_valid.date}：${mcFmtSigned(core.last_valid.oscillator)}（历史值）`
    : mcAdvDecText(core) || 'EMA19 − EMA39 of RAMO');

  // Summation baseline is arbitrary: no automatic bullish colour when > 0.
  setText('kpi-mc-core-sum', core.ready ? mcFmtSigned(core.summation, 0) : '--', 'mm-val');
  setText('kpi-mc-core-sum-chip', ...(core.ready ? mcChangeChip(core.summation_change_10d) : ['预热', 'mm-chip']));
  setText('kpi-mc-core-sum-sub',
    !core.ready && core.last_valid
      ? `最后有效 ${core.last_valid.date}：${mcFmtSigned(core.last_valid.summation, 0)}（历史值）`
      : `${core.constituents ?? '--'} 个成分 · 任意基线非资金流 · 始于 ${metadata.core?.history_start || '--'}`);

  // Frontier: accumulated forward only, so it may still be warming up
  if (fr.ready) {
    setText('kpi-mc-fr-osc', mcFmtSigned(fr.oscillator, 1),
      `mm-val ${fr.oscillator >= 0 ? 'text-fuchsia' : 'text-neg'}`);
    mcOscillatorChip(document.getElementById('kpi-mc-fr-osc-chip'), fr, bands.frontier);
    setText('kpi-mc-fr-sum', mcFmtSigned(fr.summation, 0), 'mm-val');
    setText('kpi-mc-fr-sum-chip', ...mcChangeChip(fr.summation_change_10d));
  } else {
    setText('kpi-mc-fr-osc', '预热中', 'mm-val text-fuchsia');
    setText('kpi-mc-fr-osc-chip', `${streakOf(fr)}/${warmupDays} 天`, 'mm-chip');
    setText('kpi-mc-fr-sum', '--', 'mm-val');
    setText('kpi-mc-fr-sum-chip', '预热', 'mm-chip');
  }
  const anchorText = fr.anchor_corr !== null && fr.anchor_corr !== undefined
    ? ` · DEX 动量 r=${fr.anchor_corr.toFixed(2)}` : '';
  setText('kpi-mc-fr-osc-sub', (mcAdvDecText(fr) + anchorText)
    || (fr.started ? `${fr.started} 开始采集 · 次日起统计涨跌` : 'Solana · BSC · Robinhood 热门池'));

  const byChain = fr.tracked_by_chain || {};
  const chainText = Object.keys(byChain).map(c => `${MC_CHAIN_LABELS[c] || c} ${byChain[c]}`).join(' · ');
  const deadText = fr.dead ? ` · 撤池 ${fr.dead}` : '';
  setText('kpi-mc-fr-sum-sub', fr.tracked_today !== undefined ? `跟踪 ${fr.tracked_today} · ${chainText}${deadText}` : '--');

  renderMcClellanCharts();
  renderMcClellanStructure();
}

/**
 * Core structural breadth panel — shared by dashboard rendering and the
 * theme redraw (the theme switch disposes the chart, so it must re-render).
 * Optional module + optional payload block; missing both is a silent no-op.
 */
function renderMcClellanStructure() {
  if (!rawMcClellanData) return;
  if (window.McClellanStructure && typeof window.McClellanStructure.render === 'function') {
    window.McClellanStructure.render({
      data: rawMcClellanData,
      deps: {
        echarts: typeof echarts !== 'undefined' ? echarts : null,
        echartsTheme: typeof getEchartsTheme === 'function' ? getEchartsTheme() : null,
        colors: getChartThemeColors(),
        marketData: currentMarketData,
        zoomSlider: cfg => timeZoomSlider(getChartThemeColors(), cfg)
      }
    });
  }
}

/** The user's slider window, else the selected range counted back from the last date */
function mcZoomWindow(series) {
  const kept = !mcclellanZoomReset && keptZoomWindow(mcclellanChartInstance);
  if (kept) return kept;
  if (mcclellanActiveTimeframe === 'all') return { start: 0, end: 100 };
  return recentDaysZoomWindow(series, { '90d': 90, '180d': 180, '1y': 365 }[mcclellanActiveTimeframe] || 365);
}

/**
 * Three stacked panels on a shared time axis:
 *   BTC price  /  McClellan Oscillator  /  Summation Index
 */
function renderMcClellanCharts() {
  const dom = document.getElementById('mcclellan-echarts');
  if (!dom || !rawMcClellanData || !rawMcClellanData.series || typeof echarts === 'undefined') return;

  if (!mcclellanChartInstance) {
    mcclellanChartInstance = echarts.init(dom, getEchartsTheme());
  }

  const colors = getChartThemeColors();
  const data = rawMcClellanData;
  // The full history stays loaded; the timeframe preset only moves the slider window
  const rows = data.series;
  const dates = rows.map(d => d.date);
  const win = mcZoomWindow(rows);
  const track = mcclellanActiveTrack;
  const tracks = track === 'compare' ? ['core', 'frontier'] : [track];
  const core = data.current?.core || {};
  const fr = data.current?.frontier || {};
  const posColor = '#10b981';
  const negColor = '#f43f5e';
  const axisLabel = { color: colors.tickColor, fontSize: 10, fontFamily: 'monospace' };

  // Warm-up notice: Frontier accumulates forward; Core resets its streak on
  // incomplete quotes or calendar gaps and can be mid-warmup too.
  const notice = document.getElementById('mcclellan-warmup-notice');
  if (notice) {
    const warmup = data.metadata?.parameters?.warmup_days || fr.warmup_days || core.warmup_days || 40;
    const cold = tracks.filter(t => !(t === 'core' ? core : fr).ready);
    const showNotice = cold.length > 0;
    notice.classList.toggle('hidden', !showNotice);
    if (showNotice) {
      notice.textContent = cold.map(t => `${MC_TRACKS[t].label}：${mcRecoveryText(t === 'core' ? core : fr, warmup)}`).join(' ');
    }
  }

  const zeroLine = { yAxis: 0, lineStyle: { color: colors.gridLineStrong, type: 'solid', width: 1 }, label: { show: false } };

  const series = [{
    name: 'BTC',
    type: 'line',
    xAxisIndex: 0,
    yAxisIndex: 0,
    showSymbol: false,
    data: rows.map(d => d.btc_close),
    lineStyle: { width: 1.6, color: '#f7931a' },
    itemStyle: { color: '#f7931a' }
  }];

  const showAnchor = track !== 'core';
  if (showAnchor) {
    series.push({
      name: 'DEX 成交额动量',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 3,
      showSymbol: false,
      data: rows.map(d => d.dex_momentum),
      lineStyle: { width: 1.3, color: '#8b5cf6', type: 'dashed' },
      itemStyle: { color: '#8b5cf6' },
      markLine: { silent: true, symbol: 'none', data: [{ yAxis: 0, lineStyle: { color: 'rgba(139, 92, 246, 0.35)', type: 'dotted' }, label: { show: false } }] }
    });
  }

  tracks.forEach((t, idx) => {
    const meta = MC_TRACKS[t];
    const oscData = rows.map(d => d[`${t}_oscillator`]);
    const sumData = rows.map(d => d[`${t}_summation`]);

    if (track === 'compare') {
      series.push({
        name: `${meta.label} 振荡器`,
        type: 'line',
        xAxisIndex: 1,
        yAxisIndex: 1,
        showSymbol: false,
        data: oscData,
        lineStyle: { width: 1.6, color: meta.color },
        itemStyle: { color: meta.color },
        markLine: idx === 0 ? { silent: true, symbol: 'none', data: [zeroLine] } : undefined
      });
    } else {
      const bandLines = [zeroLine];
      // Per-date causal bands only (each date's P10/P90 of PRIOR published
      // readings). Without them there is deliberately NO line: painting
      // today's constant range over old dates would leak the future backward.
      if (rows.some(d => d[`${t}_band_low`] !== null && d[`${t}_band_low`] !== undefined)) {
        series.push(
          {
            name: `${meta.label} P90 分位`,
            type: 'line', xAxisIndex: 1, yAxisIndex: 1, showSymbol: false,
            data: rows.map(d => d[`${t}_band_high`]),
            lineStyle: { width: 1, color: 'rgba(245, 158, 11, 0.75)', type: 'dashed' },
            itemStyle: { color: '#f59e0b' }
          },
          {
            name: `${meta.label} P10 分位`,
            type: 'line', xAxisIndex: 1, yAxisIndex: 1, showSymbol: false,
            data: rows.map(d => d[`${t}_band_low`]),
            lineStyle: { width: 1, color: 'rgba(244, 63, 94, 0.75)', type: 'dashed' },
            itemStyle: { color: negColor }
          }
        );
      }
      series.push({
        name: `${meta.label} 振荡器`,
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 1,
        barCategoryGap: '20%',
        data: oscData.map(v => (v === null || v === undefined ? null : { value: v, itemStyle: { color: v >= 0 ? posColor : negColor } })),
        itemStyle: { color: meta.color },
        markLine: { silent: true, symbol: 'none', data: bandLines }
      });
    }

    series.push({
      name: `${meta.label} 累加指数`,
      type: 'line',
      xAxisIndex: 2,
      yAxisIndex: 2,
      showSymbol: false,
      data: sumData,
      lineStyle: { width: 1.8, color: meta.color },
      itemStyle: { color: meta.color },
      areaStyle: track === 'compare' ? undefined : { color: meta.color, opacity: 0.12 },
      markLine: idx === 0 ? { silent: true, symbol: 'none', data: [zeroLine] } : undefined
    });
  });

  // Hint in the empty oscillator panel while the selected track is still warming up
  const hasOsc = tracks.some(t => rows.some(d => d[`${t}_oscillator`] !== null && d[`${t}_oscillator`] !== undefined));
  const graphic = hasOsc ? [] : [{
    type: 'text',
    left: 'center',
    top: '50%',
    silent: true,
    style: { text: 'Meme 振荡器预热中', fill: colors.textMuted, fontSize: 13, fontFamily: 'monospace' }
  }];

  const option = {
    backgroundColor: 'transparent',
    animation: false,
    graphic,
    legend: {
      top: 0,
      left: 'center',
      itemWidth: 14,
      itemHeight: 8,
      textStyle: { color: colors.textSecondary, fontSize: 11 },
      data: series.map(s => s.name)
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: colors.crossColor } },
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      textStyle: { color: colors.tooltipText, fontSize: 11, fontFamily: 'monospace' },
      formatter: params => {
        if (!params || !params.length) return '';
        const d = rows[params[0].dataIndex];
        if (!d) return '';
        const line = (label, val, color) => `<div style="display:flex; justify-content:space-between; gap:14px;"><span style="color:${color || colors.tooltipText};">${label}</span><span style="font-weight:700;">${val}</span></div>`;
        let html = `<div style="font-weight:700; margin-bottom:4px; color:${colors.tooltipTitle};">${d.date}</div>`;
        if (d.btc_close) html += line('BTC', `$${Math.round(d.btc_close).toLocaleString('en-US')}`, '#f7931a');
        if (showAnchor && d.dex_momentum !== null && d.dex_momentum !== undefined) {
          html += line('DEX 成交额 / 动量', `$${d.dex_volume.toFixed(2)}B / ${mcFmtSigned(d.dex_momentum, 1)}%`, '#8b5cf6');
        }
        tracks.forEach(t => {
          const meta = MC_TRACKS[t];
          if (d[`${t}_adv`] === null || d[`${t}_adv`] === undefined) return;
          html += `<div style="margin-top:4px; border-top:1px solid ${colors.tooltipDivider}; padding-top:3px; color:${meta.color}; font-weight:700;">${meta.label}</div>`;
          html += line('振荡器', mcFmtSigned(d[`${t}_oscillator`], 1));
          html += line('累加指数', mcFmtSigned(d[`${t}_summation`], 0));
          html += line('涨 / 跌 (成分)', `${d[`${t}_adv`]} / ${d[`${t}_dec`]} (${d[`${t}_n`]})`);
          html += line(t === 'frontier' ? 'RAMO (按链等权)' : 'RAMO', mcFmtSigned(d[`${t}_ramo`], 0));
          if (t === 'frontier' && d.frontier_ramo_pooled !== undefined) {
            html += line('合并 RAMO (诊断)', mcFmtSigned(d.frontier_ramo_pooled, 0));
          }
          if (t === 'frontier' && d.frontier_dead !== undefined) {
            // Churn diagnostics: rugs counted as declines, basket turnover and age
            html += line('撤池 / 新进 / 移出', `${d.frontier_dead} / ${d.frontier_entries} / ${d.frontier_exits}`);
            html += line('成分年龄中位', d.frontier_age_median === null ? '--' : `${d.frontier_age_median} 天`);
            if (d.frontier_low_sample) html += line('⚠ 样本不足', `< ${data.metadata?.frontier?.min_constituents || 20}`, '#f59e0b');
          }
        });
        return html;
      }
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: [
      { left: 60, right: showAnchor ? 52 : 20, top: '7%', height: '27%' },
      { left: 60, right: showAnchor ? 52 : 20, top: '39%', height: '25%' },
      { left: 60, right: showAnchor ? 52 : 20, top: '69%', height: '16%' }
    ],
    xAxis: [0, 1, 2].map(i => ({
      type: 'category',
      data: dates,
      gridIndex: i,
      axisLine: { lineStyle: { color: colors.axisLine } },
      axisTick: { show: false },
      axisLabel: i === 2 ? { ...axisLabel, formatter: v => v.slice(2) } : { show: false }
    })),
    yAxis: [
      {
        type: 'value', gridIndex: 0, scale: true, name: 'BTC', nameTextStyle: { ...axisLabel, color: '#f7931a' },
        splitNumber: 3,
        splitLine: { lineStyle: { color: colors.gridLine } },
        axisLabel: { ...axisLabel, formatter: v => `$${Math.round(v / 1000)}k` }
      },
      {
        type: 'value', gridIndex: 1, name: '振荡器', nameTextStyle: axisLabel,
        splitLine: { lineStyle: { color: colors.gridLine } },
        axisLabel: { ...axisLabel, formatter: v => mcFmtSigned(v, 0) }
      },
      {
        type: 'value', gridIndex: 2, scale: true, name: '累加指数', nameTextStyle: axisLabel,
        splitNumber: 3,
        splitLine: { lineStyle: { color: colors.gridLine } },
        axisLabel: { ...axisLabel, formatter: v => mcFmtSigned(v, 0) }
      },
      {
        type: 'value', gridIndex: 0, position: 'right', show: showAnchor,
        name: 'DEX 动量', nameTextStyle: { ...axisLabel, color: '#8b5cf6' },
        splitNumber: 3,
        splitLine: { show: false },
        axisLabel: { ...axisLabel, color: '#8b5cf6', formatter: v => `${v}%` }
      }
    ],
    dataZoom: [timeZoomSlider(colors, { xAxisIndex: [0, 1, 2], bottom: 8, win })],
    series
  };

  mcclellanChartInstance.setOption(option, true);
}

/**
 * Initialize event handlers for McClellan module
 */
function initMcClellanEvents() {
  const btnRefresh = document.getElementById('btn-refresh-mcclellan');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => loadMcClellanData(true));
  }

  const bindSwitch = (containerId, attr, apply) => {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.querySelectorAll('.switch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        container.querySelectorAll('.switch-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        apply(btn.dataset[attr]);
        try { renderMcClellanCharts(); } finally { mcclellanZoomReset = false; }
      });
    });
  };
  bindSwitch('mcclellan-track-switch', 'track', v => { mcclellanActiveTrack = v || 'core'; });
  bindSwitch('mcclellan-timeframe-switch', 'range', v => { mcclellanActiveTimeframe = v || '1y'; mcclellanZoomReset = true; });

  window.addEventListener('resize', () => {
    if (mcclellanChartInstance) mcclellanChartInstance.resize();
  });

  // Collapsible methodology accordion
  const btnAccordion = document.getElementById('btn-mcclellan-methodology-toggle');
  const accContent = document.getElementById('mcclellan-methodology-content');
  if (btnAccordion && accContent) {
    btnAccordion.addEventListener('click', () => {
      const isExpanded = btnAccordion.getAttribute('aria-expanded') === 'true';
      btnAccordion.setAttribute('aria-expanded', !isExpanded);
      accContent.classList.toggle('hidden', isExpanded);
    });
  }
}

// ============================================================================
// Module 8 按需加载: 只有进入波浪研判 (或全模块平铺) 时才下载其脚本 (~440 KB)
// ============================================================================
const WAVE_MODULE_SCRIPTS = ['/lightweight-charts.min.js', '/wave_engine.js', '/wave_ui.js'];
let waveModulePromise = null;

// Module 5 与 Module 8 共用 lightweight-charts：按 src 记忆，避免重复注入同一脚本
const loadedScriptPromises = new Map();
function loadScriptOnce(src) {
  if (!loadedScriptPromises.has(src)) {
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => {
        loadedScriptPromises.delete(src); // 失败允许重试
        reject(new Error(`无法加载 ${src}`));
      };
      document.head.appendChild(el);
    });
    loadedScriptPromises.set(src, p);
  }
  return loadedScriptPromises.get(src);
}

function ensureWaveModule() {
  if (window.WaveRadarModule) return Promise.resolve(window.WaveRadarModule);
  if (!waveModulePromise) {
    waveModulePromise = WAVE_MODULE_SCRIPTS
      .reduce((chain, src) => chain.then(() => loadScriptOnce(src)), Promise.resolve())
      .then(() => {
        window.WaveRadarModule.init();
        return window.WaveRadarModule;
      })
      .catch(e => {
        waveModulePromise = null; // 允许下次进入时重试
        throw e;
      });
  }
  return waveModulePromise;
}

// ============================================================================
// Application Startup Initialization
// ============================================================================
initThemeController();
initMacroChartEvents();
initCdriEvents();
initTermPremiumEvents();
initEtfLinkageEvents();
initLeverageNormEvents();
initCycleStateEvents();
initTermCurveEvents();
initSsroEvents();
initFlowForceEvents();
initCoinbaseLiquidityEvents();
initGoldCorrelationEvents();
initMcClellanEvents();
initNavigation();
loadMarketData(false);
loadEtfLinkageData(false);
loadLeverageNorm(false);
loadCycleState(false);
loadTermCurve(false);
fetchCoinbaseLiquidityData(false);
fetchCbLiquidityHistory(false);
loadGoldCorrelationData(false);
loadMcClellanData(false);

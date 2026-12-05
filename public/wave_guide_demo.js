/**
 * Module 8 · 使用说明 · 动画演示
 * 「使用说明」弹窗默认打开这一页：一段可暂停、可跳节的模拟操作，按真实界面的按钮、状态提示与评估面板，
 * 演示波浪模块的全部功能（标的周期 / 画浪 / 子浪 / 未画满 / 评估 / 读评估 / 拖动端点 / 假设推演 /
 * 指定浪型与更可能的浪型 / 图表开关与快捷键 / 框选分析）。
 * 行情是确定性生成的演示数据，判决与数值由脚本给出（规则条文取自引擎），不调用引擎、不读写本机画板。
 * 由 wave_ui.js 在首次打开演示页时按需加载：window.WaveGuideDemo.open(host, opts) / pause() / key(e)。
 */
(function () {
  'use strict';
  if (window.WaveGuideDemo) return;

  const NS = 'http://www.w3.org/2000/svg';
  const SW = 960, SH = 540;                       // 舞台设计尺寸，按容器等比缩放
  const CW = 620, CHT = 416;                       // 图表
  const PL = 4, PR = CW - 62, PT = 14, PB = CHT - 22; // 绘图区
  const N4 = 64, N1 = N4 * 4, FUTURE_J = 4 * 76;  // 4H 根数、1H 根数、右侧留给推演的空白
  const LAST = 78150;
  const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // ---------------------------------------------------------------------------
  // 演示行情: 1H K线穿过一组拐点 (j = 1H 序号)，再合成 4H
  // 4H 上: 0-1-2-3-4-5 推动浪 (浪2 内 1H 可数出 abc)，之后 a-b 下跌，c 浪运行中
  // ---------------------------------------------------------------------------
  const ANCHORS = [
    [0, 61800, 'h'], [9, 60000, 'l'], [20, 63000, 'h'], [28, 61700, 'l'], [40, 66400, 'h'], [44, 65200, 'l'], [50, 68000, 'h'],
    [57, 64800, 'l'], [66, 66700, 'h'], [77, 63500, 'l'],
    [86, 67400, 'h'], [92, 65600, 'l'], [112, 75200, 'h'], [118, 73100, 'l'], [130, 78600, 'h'],
    [137, 75300, 'l'], [144, 77100, 'h'], [154, 73900, 'l'],
    [162, 77400, 'h'], [167, 75800, 'l'], [177, 81000, 'h'], [181, 79600, 'l'], [186, 82400, 'h'],
    [191, 80500, 'l'], [194, 81600, 'h'], [200, 78200, 'l'], [202, 79000, 'h'], [205, 77200, 'l'],
    [212, 79400, 'h'], [216, 78300, 'l'], [222, 80300, 'h'],
    [230, 78900, 'l'], [236, 79900, 'h'], [255, 77900, 'l']
  ];
  const AP = new Map(ANCHORS.map(a => [a[0], a[1]]));
  const AT = new Map(ANCHORS.map(a => [a[0], a[2]]));

  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const gauss = r => Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r());
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function makeSeries(scale, seed) {
    const r = rng(seed);
    const A = ANCHORS.map(a => ({ j: a[0], p: a[1] * scale, t: a[2] }));
    const idxOf = new Map(A.map((a, k) => [a.j, k]));
    const b1 = [];
    let k = 0, noise = 0, prev = A[0].p;
    for (let j = 0; j < N1; j++) {
      while (k < A.length - 2 && A[k + 1].j <= j) k++;
      const L = A[k], R = A[k + 1];
      const base = L.p + (R.p - L.p) * (j - L.j) / (R.j - L.j);
      const sig = Math.min(base * 0.0026, Math.abs(R.p - L.p) * 0.16);
      noise = noise * 0.55 + gauss(r) * sig * 0.6;
      const c = base + noise, o = prev;
      b1.push({ o, c, h: Math.max(o, c) + Math.abs(gauss(r)) * base * 0.0012, l: Math.min(o, c) - Math.abs(gauss(r)) * base * 0.0012 });
      prev = c;
    }
    // 拐点K线取到精确极值；其余K线夹在所在段的价格区间内，保证拐点就是该段的最高 / 最低
    let q = 0;
    for (let j = 0; j < N1; j++) {
      const b = b1[j], d = b.c * 0.00035, ai = idxOf.get(j);
      let lo, hi;
      if (ai !== undefined) {
        const a = A[ai], nb = [A[ai - 1], A[ai + 1]].filter(Boolean).map(x => x.p);
        if (a.t === 'h') { lo = Math.min(...nb) + d; hi = a.p - d; } else { lo = a.p + d; hi = Math.max(...nb) - d; }
        b.o = clamp(b.o, lo, hi); b.c = clamp(b.c, lo, hi);
        if (a.t === 'h') { b.h = a.p; b.l = clamp(Math.min(b.l, b.o, b.c), lo, hi); } else { b.l = a.p; b.h = clamp(Math.max(b.h, b.o, b.c), lo, hi); }
      } else {
        while (A[q + 1].j < j) q++;
        lo = Math.min(A[q].p, A[q + 1].p) + d; hi = Math.max(A[q].p, A[q + 1].p) - d;
        b.o = clamp(b.o, lo, hi); b.c = clamp(b.c, lo, hi);
        b.h = clamp(Math.max(b.h, b.o, b.c), lo, hi); b.l = clamp(Math.min(b.l, b.o, b.c), lo, hi);
      }
      b.lo = lo; b.hi = hi;
    }
    for (let j = 1; j < N1; j++) {
      const b = b1[j];
      b.o = clamp(b1[j - 1].c, b.lo, b.hi);
      b.h = Math.max(b.h, b.o); b.l = Math.min(b.l, b.o);
    }
    const lb = b1[N1 - 1];
    lb.c = clamp(LAST * scale, lb.lo, lb.hi); lb.h = Math.max(lb.h, lb.c);
    const b4 = [], hiJ = [], loJ = [];
    for (let i = 0; i < N4; i++) {
      let h = -Infinity, l = Infinity, hj = 4 * i, lj = 4 * i;
      for (let j = 4 * i; j < 4 * i + 4; j++) {
        if (b1[j].h > h) { h = b1[j].h; hj = j; }
        if (b1[j].l < l) { l = b1[j].l; lj = j; }
      }
      b4.push({ o: b1[4 * i].o, c: b1[4 * i + 3].c, h, l });
      hiJ.push(hj); loJ.push(lj);
    }
    return { b1, b4, hiJ, loJ, lo: Math.min(...b4.map(b => b.l)), hi: Math.max(...b4.map(b => b.h)) };
  }
  const DATA = {};
  const series = sym => DATA[sym] || (DATA[sym] = sym === 'ETH' ? makeSeries(1 / 27.4, 11) : makeSeries(1, 5));

  // ---------------------------------------------------------------------------
  // 画浪定义与演示用的浪
  // ---------------------------------------------------------------------------
  const TOOLS = {
    IMPULSE: { name: '推动浪 12345', labels: ['0', '1', '2', '3', '4', '5'], marks: ['⓪', '①', '②', '③', '④', '⑤'] },
    ABC: { name: '调整浪 abc', labels: ['0', 'a', 'b', 'c'], marks: ['⓪', 'Ⓐ', 'Ⓑ', 'Ⓒ'] }
  };
  const VERDICT = {
    VALID: { label: '成立', chip: 'pos', badge: 'badge-bull', color: '#10b981' },
    DOUBT: { label: '存疑', chip: 'warn', badge: 'badge-range', color: '#f59e0b' },
    INVALID: { label: '否决（违反手稿铁律）', chip: 'neg', badge: 'badge-bear', color: '#ef4444' }
  };
  const DEPTH = [
    { w: 3, color: '#a855f7', dash: '' },
    { w: 2, color: '#0ea5e9', dash: '6 4' },
    { w: 1, color: '#14b8a6', dash: '1.5 3' }
  ];
  const IMP_J = [[9, 'l'], [50, 'h'], [77, 'l'], [130, 'h'], [154, 'l'], [186, 'h']];
  const SUB_J = [[50, 'h'], [57, 'l'], [66, 'h'], [77, 'l']];
  const COR_J = [[186, 'h'], [205, 'l'], [222, 'h']];
  // 引擎在低周期数出的子浪 (浪1 ~ 浪5)
  const LEGS = [[9, 20, 28, 40, 44, 50], [50, 57, 66, 77], [77, 86, 92, 112, 118, 130], [130, 137, 144, 154], [154, 162, 167, 177, 181, 186]];
  const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v'], ABCL = ['', 'a', 'b', 'c'];
  const PROJ = { from: 222, to: 4 * 67 + 2, mid: 75100 };

  const pt = (j, t) => ({ j, p: AP.get(j), t });
  const mkWave = (id, tool, tf, js, extra) => Object.assign({ id, tool, tf, pts: js.map(a => pt(a[0], a[1])), depth: 0, parent: null, partial: false, forced: null, verdict: null }, extra || {});
  const W = {
    imp: () => mkWave('imp', 'IMPULSE', '4h', IMP_J),
    sub: () => mkWave('sub', 'ABC', '1h', SUB_J, { depth: 1, parent: 'imp' }),
    cor: () => mkWave('cor', 'ABC', '4h', COR_J, { partial: true }),
    boxw: () => mkWave('boxw', 'IMPULSE', '4h', IMP_J, { forced: 'IMPULSE' })
  };

  // 与真实界面一致的状态提示
  const READY = (sym, tf, n) => n
    ? `● [${sym} ${tf}] K线就绪 · 已画 ${n} 个浪（其它周期画的浪按本周期K线显示），可继续画子浪`
    : `● [${sym} ${tf}] K线就绪 (${tf === '1H' ? N1 : N4} 根) · 选择上方画浪工具，在图上从起点开始依次点击各浪端点`;
  const START = (name, tf) => `✏️ ${name}（${tf}）：从起点 0 开始依次点击各浪终点（自动吸附到 K 线最高/最低价）。画在某个浪的一段之内即为它的子浪 · 画完后可拖动端点修改 · Esc / 右键取消`;
  const ADDED = (name, tf, rel, partial) => `✓ 已加入「${name}」（${tf} · ${rel}）。${partial || ''}可继续画子浪（可切换到低周期画），画完点「评估全部」或按 Enter`;
  const PARTIAL = last => `未画满（画到「${last}」），末浪按运行中，评估后可看其余各浪的假设推演。`;
  const EVAL_ING = n => `⏳ 正在整体评估 ${n} 个浪：每个浪的铁律 / 低周期子浪 / 走势检验，以及母子级别一致性…`;
  const EVAL_DONE = (label, n, roots) => `● 整体评估：${label} · ${n} 个浪（${roots} 个母浪）· 点右侧列表查看每个浪的详情`;
  const DRAG_MSG = '✋ 拖动端点：左右移动换K线（不越过相邻点），价格取该K线的高/低点；松开后固定在这根K线上，不再自动吸附 · Esc 取消';

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------
  function fresh() {
    return {
      sym: 'BTC', tf: '4h', loading: false,
      tg: { markers: true, subwaves: false, monitor: true, targets: true, proj: true },
      tool: null, pts: [], hover: null,
      waves: [], evaluated: false, evaluating: false, dragging: false, selected: null,
      preview: null, boxMode: false, box: null, boxResult: null, boxPreview: null,
      status: READY('BTC/USDT', '4H')
    };
  }
  let S = fresh();
  let D = series('BTC');
  let view = null, mix = 0; // 图表视窗 (j 与价格) · 1H 图层占比

  const wave = (id, s) => (s || S).waves.find(w => w.id === id);
  const sel = () => (S.selected ? wave(S.selected) : null);
  function ordered(s) {
    const out = [];
    s.waves.filter(w => !w.parent).sort((a, b) => a.pts[0].j - b.pts[0].j)
      .forEach(r => { out.push(r); s.waves.filter(w => w.parent === r.id).forEach(c => out.push(c)); });
    return out;
  }
  function evalAll(s) {
    s.evaluating = false; s.evaluated = true; s.dragging = false;
    s.waves.forEach(w => { w.verdict = w.id === 'cor' && w.forced === 'FLAT' ? 'INVALID' : 'VALID'; });
    if (!s.selected || !wave(s.selected, s)) s.selected = ordered(s).length ? ordered(s)[0].id : null;
  }
  function invalidate(s) { s.evaluated = false; s.evaluating = false; s.selected = null; s.preview = null; }
  const overall = s => (s.waves.some(w => w.verdict === 'INVALID') ? 'INVALID' : 'VALID');
  function evName(w) {
    if (w.tool === 'IMPULSE') return '推动浪';
    return w.forced === 'FLAT' ? '平台形调整浪' : '单锯齿调整浪';
  }

  // ---------------------------------------------------------------------------
  // 坐标
  // ---------------------------------------------------------------------------
  const pad = n => String(n).padStart(2, '0');
  const fmtN = v => Math.round(v).toLocaleString('en-US');
  const fmtP = v => '$' + fmtN(v);
  const day = j => `11-${pad(1 + Math.floor(j / 24))}`;
  const t4 = i => `11-${pad(1 + Math.floor(i / 6))} ${pad((i % 6) * 4)}:00`;
  const r1 = v => Math.round(v * 10) / 10;
  const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function fullView() {
    const r = D.hi - D.lo; // 上下留白给浪号标注
    return { x0: -6, x1: FUTURE_J, p0: D.lo - r * 0.1, p1: D.hi + r * 0.12 };
  }
  const ZOOM = { x0: 36, x1: 92, p0: 62600, p1: 69300 };
  const lerpView = (a, b, e) => ({ x0: a.x0 + (b.x0 - a.x0) * e, x1: a.x1 + (b.x1 - a.x1) * e, p0: a.p0 + (b.p0 - a.p0) * e, p1: a.p1 + (b.p1 - a.p1) * e });
  const X = j => PL + (j - view.x0) / (view.x1 - view.x0) * (PR - PL);
  const Y = p => PT + (view.p1 - p) / (view.p1 - view.p0) * (PB - PT);
  const invX = x => view.x0 + (x - PL) / (PR - PL) * (view.x1 - view.x0);
  const invY = y => view.p1 - (y - PT) / (PB - PT) * (view.p1 - view.p0);
  // 4H 上显示在所在 4H K线中心，1H 上显示在极值所在的 1H K线
  const dispJ = j => (4 * Math.floor(j / 4) + 2) * (1 - mix) + (j + 0.5) * mix;
  const qx = q => X(dispJ(q.j));

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  let root = null, ui = {}, g = {}, cEls4 = [], cEls1 = [], lastVK = '', lastPanel = '', axisTags = [];
  const waveEls = new Map();
  let scale = 1, options = {};
  const cur = { x: 330, y: 330, force: null, shown: '' };

  const ICONS = {
    arrow: '<svg width="18" height="22" viewBox="0 0 18 22"><path d="M1.5 1.5v15.2l4-3.6 2.9 6.6 2.7-1.2-2.8-6.4h5.6z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>',
    cross: '<svg width="21" height="21" viewBox="0 0 21 21"><path d="M10.5 1v7.5M10.5 12.5V20M1 10.5h7.5M12.5 10.5H20" stroke="#111" stroke-width="3.2" stroke-linecap="round"/><path d="M10.5 1v7.5M10.5 12.5V20M1 10.5h7.5M12.5 10.5H20" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/></svg>',
    grab: '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M7 11V4.5a1.5 1.5 0 0 1 3 0V10V3.2a1.5 1.5 0 0 1 3 0V10V4.4a1.5 1.5 0 0 1 3 0V11V7a1.5 1.5 0 0 1 3 0v6.5c0 4.3-2.9 7.5-6.9 7.5h-1.4c-2.1 0-3.6-.9-4.8-2.6L2.4 14a1.5 1.5 0 0 1 2.4-1.8L7 14.6z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>',
    grabbing: '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M6.5 10.5V8a1.5 1.5 0 0 1 3 0v1.5V7a1.5 1.5 0 0 1 3 0v2.5V7.6a1.5 1.5 0 0 1 3 0v2.4V9a1.5 1.5 0 0 1 3 0v4.5c0 4.3-2.9 7.5-6.9 7.5h-1.4c-2.1 0-3.6-.9-4.8-2.6l-2-3.2a1.5 1.5 0 0 1 2.4-1.8l.7.9z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>'
  };
  const HOT = { arrow: [1.5, 1.5], cross: [10.5, 10.5], grab: [11, 9], grabbing: [11, 11] };

  function btnHTML(k, text, cls, extra) {
    return `<button class="${cls}" type="button" tabindex="-1" data-k="${k}"${extra || ''}>${text}</button>`;
  }

  function build(host) {
    host.innerHTML = '';
    root = document.createElement('div');
    root.className = 'wgd';
    const tb = 'chart-tool-btn';
    root.innerHTML = `
      <div class="wgd-viewport" title="点击暂停 / 继续">
        <div class="wgd-stage" aria-hidden="true">
          <div class="wgd-row1">
            <div class="wave-symbol-group" data-k="g-sym">${btnHTML('sym-BTC', 'BTC / USDT', 'wave-symbol-btn')}${btnHTML('sym-ETH', 'ETH / USDT', 'wave-symbol-btn')}</div>
            <div class="wave-symbol-group" data-k="g-tf">${btnHTML('tf-15m', '15m', 'wave-symbol-btn')}${btnHTML('tf-1h', '1H', 'wave-symbol-btn')}${btnHTML('tf-4h', '4H', 'wave-symbol-btn')}</div>
            <span class="wgd-ttl" data-k="title"></span>
            <div class="chart-tools-group" data-k="g-toggles">${btnHTML('tg-markers', '浪号标注', tb)}${btnHTML('tg-subwaves', '低周期子浪', tb)}${btnHTML('tg-monitor', '监测点 / 失效位', tb)}${btnHTML('tg-targets', '目标位', tb)}${btnHTML('tg-proj', '假设推演', tb)}</div>
          </div>
          <div class="wave-draw-toolbar" data-k="g-draw">
            <span class="wave-draw-label">✏️ 画浪</span>
            ${btnHTML('tool-IMPULSE', '推动浪 12345', tb)}${btnHTML('tool-ABC', 'abc', tb)}${btnHTML('tool-WXY', 'wxy', tb)}${btnHTML('tool-WXYXZ', 'w-x-y-xx-z', tb)}${btnHTML('tool-ABCDE', '三角形 abcde', tb)}
            <span class="wave-draw-sep"></span>${btnHTML('box', '框选分析', tb)}<span class="wave-draw-sep"></span>
            ${btnHTML('undo', '撤销', tb)}${btnHTML('finish', '结束本浪', tb)}${btnHTML('eval', '评估全部', tb + ' draw-eval-btn')}${btnHTML('clear', '清除全部', tb)}
          </div>
          <div class="wgd-status" data-k="status"></div>
          <div class="wgd-main">
            <div class="wgd-chart" data-k="chart"><svg class="wgd-svg" viewBox="0 0 ${CW} ${CHT}" width="${CW}" height="${CHT}"></svg></div>
            <div class="wgd-panel" data-k="panel">
              <div class="wgd-panel-head"><h4>画浪评估 · 柳氏证伪</h4><span class="card-badge badge-neutral" data-k="badge">待画浪</span></div>
              <div class="wgd-panel-scroll" data-k="scroll"></div>
            </div>
          </div>
          <div class="wgd-spot" data-k="spot"><b></b></div>
          <div class="wgd-card wgd-legend" data-k="legend">
            <div><span class="liu-chip pos">成立</span>铁律 · 子浪结构 · 画完后的走势都通过</div>
            <div><span class="liu-chip warn">存疑</span>规则通过，但有指引偏离或接近阈值</div>
            <div><span class="liu-chip neg">走势证伪</span>画完之后的走势打破了计数</div>
            <div><span class="liu-chip neg">小级别证伪</span>低周期子浪结构与浪型不符</div>
            <div><span class="liu-chip neg">否决</span>违反手稿铁律</div>
          </div>
          <div class="wgd-card wgd-keys" data-k="keys">
            <div><kbd>Enter</kbd>评估全部 · 画浪中结束本浪</div>
            <div><kbd>Backspace</kbd>撤销上一个点 · 删除最后一个浪</div>
            <div><kbd>Esc</kbd><kbd>右键</kbd>取消正在画的浪 / 拖动</div>
            <div><kbd>双击</kbd>画浪中提前结束本浪</div>
            <div><kbd>拖动</kbd><kbd>滚轮</kbd>平移 · 缩放图表</div>
          </div>
          <div class="wgd-key" data-k="key"><kbd></kbd></div>
          <div class="wgd-cursor" data-k="cursor"></div>
        </div>
        <div class="wgd-end" data-k="end">
          <div class="wgd-end-title">演示结束</div>
          <div class="wgd-end-sub">点下方任一节可重看 · 其它分页是文字说明</div>
          <div class="wgd-end-btns"><button class="${tb}" type="button" data-act="replay">↺ 重播</button><button class="${tb} active" type="button" data-act="exit">开始画浪</button></div>
        </div>
      </div>
      <div class="wgd-cap" aria-live="polite"><span class="wgd-cap-no"></span><span class="wgd-cap-title"></span><span class="wgd-cap-text"></span></div>
      <div class="wgd-ctrl">
        <button class="${tb} wgd-play" type="button" data-act="toggle" aria-label="暂停">❚❚</button>
        <div class="wgd-segs">${CH.map((c, k) => `<button class="wgd-seg" type="button" data-seg="${k}" title="${k + 1}. ${c.t}"><i></i><span>${c.t}</span></button>`).join('')}</div>
        <button class="${tb}" type="button" data-act="replay" title="从头播放">↺ 重播</button>
      </div>`;
    host.appendChild(root);
    const q = k => root.querySelector(`[data-k="${k}"]`);
    ui = {
      viewport: root.querySelector('.wgd-viewport'), stage: root.querySelector('.wgd-stage'), chart: q('chart'), svg: root.querySelector('.wgd-svg'),
      scroll: q('scroll'), badge: q('badge'), status: q('status'), title: q('title'), spot: q('spot'), legend: q('legend'), keys: q('keys'),
      key: q('key'), cursor: q('cursor'), end: q('end'), capNo: root.querySelector('.wgd-cap-no'), capTitle: root.querySelector('.wgd-cap-title'),
      capText: root.querySelector('.wgd-cap-text'), play: root.querySelector('.wgd-play'), segs: Array.from(root.querySelectorAll('.wgd-seg'))
    };
    buildChart();

    ui.viewport.addEventListener('click', e => {
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'replay') { seek(0); setPlaying(true); return; }
      if (act && act.dataset.act === 'exit') { setPlaying(false); if (options.onExit) options.onExit(); return; }
      toggle();
    });
    root.querySelector('.wgd-ctrl').addEventListener('click', e => {
      const seg = e.target.closest('[data-seg]');
      if (seg) { go(+seg.dataset.seg); return; }
      const act = e.target.closest('[data-act]');
      if (!act) return;
      if (act.dataset.act === 'toggle') toggle();
      else if (act.dataset.act === 'replay') { seek(0); setPlaying(true); }
    });
    if (window.ResizeObserver) new ResizeObserver(() => fit()).observe(root);
    window.addEventListener('resize', fit);
  }

  function fit() {
    if (!root) return;
    const w = root.clientWidth;
    if (!w) return;
    const availH = Math.max(260, window.innerHeight * 0.88 - 250);
    scale = Math.min(1, w / SW, availH / SH);
    ui.viewport.style.width = `${SW * scale}px`;
    ui.viewport.style.height = `${SH * scale}px`;
    ui.stage.style.transform = `scale(${scale})`;
  }

  // ---------------------------------------------------------------------------
  // 图表渲染 (SVG，像素坐标；视窗缩放时逐帧重排)
  // ---------------------------------------------------------------------------
  function buildChart() {
    ui.svg.innerHTML = `
      <defs>
        <clipPath id="wgd-clip"><rect x="${PL}" y="0" width="${PR - PL}" height="${PB}"/></clipPath>
        <linearGradient id="wgd-scan-g" x1="0" x2="1"><stop offset="0" stop-color="currentColor" stop-opacity="0"/><stop offset="0.8" stop-color="currentColor" stop-opacity="0.18"/><stop offset="1" stop-color="currentColor" stop-opacity="0.5"/></linearGradient>
      </defs>
      <g class="grid"></g>
      <g clip-path="url(#wgd-clip)">
        <g class="c4"></g><g class="c1"></g><g class="boxg"></g><g class="pl"></g>
        <path class="wl subl"/><g class="waves"></g>
        <polyline class="wl prev"/><polyline class="wl proj"/><polyline class="wl act"/>
        <g class="marks"></g>
        <rect class="scan" x="0" y="${PT - 14}" width="70" height="${PB - PT + 14}" fill="url(#wgd-scan-g)" style="display:none"/>
      </g>
      <g class="axis"></g><g class="cross"></g>
      <text class="hud" x="10" y="17"></text>`;
    const s = k => ui.svg.querySelector(k);
    g = { grid: s('.grid'), c4: s('.c4'), c1: s('.c1'), box: s('.boxg'), pl: s('.pl'), sub: s('.subl'), waves: s('.waves'), prev: s('.prev'),
      proj: s('.proj'), act: s('.act'), marks: s('.marks'), scan: s('.scan'), axis: s('.axis'), cross: s('.cross'), hud: s('.hud') };
    waveEls.clear();
    buildCandles();
  }

  function buildCandles() {
    const mk = arr => arr.map(b => `<g class="${b.c >= b.o ? 'up' : 'dn'}"><line stroke="currentColor" stroke-width="1"/><rect fill="currentColor"/></g>`).join('');
    g.c4.innerHTML = mk(D.b4);
    g.c1.innerHTML = mk(D.b1);
    cEls4 = Array.from(g.c4.children);
    cEls1 = Array.from(g.c1.children);
    lastVK = '';
  }

  function setData() {
    const next = series(S.sym);
    if (next !== D) { D = next; if (ui.svg) buildCandles(); }
    if (S.tf === '1h') { view = Object.assign({}, ZOOM); mix = 1; } else { view = fullView(); mix = 0; }
  }

  function layer(els, bars, step, cj) {
    const bw = Math.max(1, step * 0.62);
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i], x = X(cj(i)), el = els[i];
      if (x < PL - 20 || x > PR + 20) { el.style.display = 'none'; continue; }
      el.style.display = '';
      const ln = el.firstChild, rc = el.lastChild;
      const yt = Y(Math.max(b.o, b.c)), yb = Y(Math.min(b.o, b.c));
      ln.setAttribute('x1', r1(x)); ln.setAttribute('x2', r1(x)); ln.setAttribute('y1', r1(Y(b.h))); ln.setAttribute('y2', r1(Y(b.l)));
      rc.setAttribute('x', r1(x - bw / 2)); rc.setAttribute('width', r1(bw)); rc.setAttribute('y', r1(yt)); rc.setAttribute('height', r1(Math.max(1, yb - yt)));
    }
  }

  function layoutCandles() {
    const vk = `${view.x0}|${view.x1}|${view.p0}|${view.p1}|${mix}|${S.sym}`;
    if (vk === lastVK) return;
    lastVK = vk;
    g.c4.style.opacity = String(1 - mix);
    g.c4.style.display = mix >= 0.999 ? 'none' : '';
    g.c1.style.opacity = String(mix);
    g.c1.style.display = mix <= 0.001 ? 'none' : '';
    if (mix < 0.999) layer(cEls4, D.b4, X(4) - X(0), i => 4 * i + 2);
    if (mix > 0.001) layer(cEls1, D.b1, X(1) - X(0), j => j + 0.5);
    renderGrid();
  }

  function renderGrid() {
    const rngP = view.p1 - view.p0;
    const steps = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000];
    const st = steps.find(s => rngP / s <= 7) || 20000;
    let h = '';
    for (let p = Math.ceil(view.p0 / st) * st; p <= view.p1; p += st) {
      const y = r1(Y(p));
      if (y < PT - 4 || y > PB) continue;
      h += `<line x1="${PL}" x2="${PR}" y1="${y}" y2="${y}"/><text class="ax" x="${PR + 6}" y="${y + 3.5}">${fmtN(p)}</text>`;
    }
    const span = view.x1 - view.x0, tj = span > 160 ? 48 : span > 80 ? 24 : 12;
    for (let j = Math.ceil(Math.max(0, view.x0) / tj) * tj; j <= Math.min(view.x1, FUTURE_J); j += tj) {
      const x = r1(X(j));
      if (x < PL + 14 || x > PR - 18) continue;
      h += `<line x1="${x}" x2="${x}" y1="${PT - 14}" y2="${PB}"/><text class="ax" x="${x}" y="${PB + 15}" text-anchor="middle">${day(j)}${tj < 24 ? ' ' + pad(j % 24) + ':00' : ''}</text>`;
    }
    h += `<line class="bd" x1="${PR}" x2="${PR}" y1="0" y2="${PB}"/><line class="bd" x1="0" x2="${CW}" y1="${PB}" y2="${PB}"/>`;
    g.grid.innerHTML = h;
  }

  function textW(s) {
    let w = 0;
    for (const ch of s) w += ch.charCodeAt(0) > 0x2e80 ? 10 : 6;
    return w;
  }
  /** 浪号标注: big = 母浪 (箭头 + 浪号 + 价格)；dot = 子浪 / 正在画 / 预览；far = 与已画浪重叠时外移；tiny = 低周期子浪 */
  function mark(x, y, t, color, text, kind) {
    const up = t === 'h', s = up ? -1 : 1;
    const off = kind === 'big' ? (up ? 14 : 22) : kind === 'far' ? (up ? 30 : 38) : kind === 'tiny' ? (up ? 8 : 15) : (up ? 13 : 21);
    let shape = '';
    if (kind === 'big') shape = `<path d="M${r1(x - 4)} ${r1(y + s * 10)}L${r1(x + 4)} ${r1(y + s * 10)}L${r1(x)} ${r1(y + s * 4)}Z" style="fill:${color}"/>`;
    else if (kind !== 'tiny') shape = `<circle cx="${r1(x)}" cy="${r1(y + s * (kind === 'far' ? 22 : 7))}" r="2.6" style="fill:${color}"/>`;
    const w = textW(text);
    let anchor = 'middle', tx = x;
    if (x + w / 2 > PR - 2) { anchor = 'end'; tx = x + 6; } else if (x - w / 2 < PL + 2) { anchor = 'start'; tx = x - 6; }
    return `${shape}<text class="mk${kind === 'tiny' ? ' xs' : ''}" x="${r1(tx)}" y="${r1(y + (up ? -off : off))}" text-anchor="${anchor}" style="fill:${color}">${text}</text>`;
  }

  function priceLines() {
    const w = sel();
    if (!w || !S.evaluated || S.dragging || S.evaluating) return [];
    const L = [];
    if (w.tool === 'IMPULSE' && S.tg.monitor) L.push({ p: 73900, c: '#0ea5e9', dash: '5 4', t: '完成确认位' });
    if (w.id === 'cor' && w.verdict === 'VALID') {
      if (S.tg.monitor) L.push({ p: 82400, c: '#ef4444', dash: '6 4', w: 1.8, t: '计数否定位' });
      if (S.tg.proj) L.push({ p: 80300, c: '#f59e0b', dash: '5 4', t: '推演失效' });
      if (S.tg.targets) L.push({ p: 75100, c: 'var(--wgd-tgt)', dash: '2 3', t: '目标 c = a' }, { p: 71886, c: 'var(--wgd-tgt)', dash: '2 3', t: '目标 c = 1.618a' });
    }
    return L;
  }

  function renderChart() {
    if (!ui.svg || !view) return;
    layoutCandles();
    const marks = [];
    // 框选区
    if (S.box) {
      const a = Math.min(S.box.a, S.box.b), b = Math.max(S.box.a, S.box.b), x0 = X(4 * a), x1 = X(4 * b + 4);
      g.box.innerHTML = `<rect x="${r1(x0)}" y="0" width="${r1(Math.max(2, x1 - x0))}" height="${PB}"/><text x="${r1((x0 + x1) / 2)}" y="${PT + 4}" text-anchor="middle">${b - a + 1} 根</text>`;
    } else g.box.innerHTML = '';
    // 价位线
    const L = priceLines();
    g.pl.innerHTML = L.map(l => {
      const y = r1(Y(l.p));
      return `<line x1="${PL}" x2="${PR}" y1="${y}" y2="${y}" style="stroke:${l.c};stroke-width:${l.w || 1};stroke-dasharray:${l.dash}"/><text class="mk sm" x="${PR - 4}" y="${y - 4}" text-anchor="end" style="fill:${l.c}">${l.t}</text>`;
    }).join('');
    axisTags = L.map(l => ({ p: l.p, c: l.c }));
    // 低周期子浪 (没画子浪的段)
    const w0 = sel();
    let sd = '';
    if (w0 && w0.tool === 'IMPULSE' && S.evaluated && !S.evaluating && S.tg.subwaves) {
      LEGS.forEach((leg, k) => {
        if (k === 1 && S.waves.some(c => c.parent === w0.id)) return;
        leg.forEach((j, i) => {
          const x = X(dispJ(j)), y = Y(AP.get(j));
          sd += `${i ? 'L' : 'M'}${r1(x)} ${r1(y)}`;
          if (S.tg.markers && i > 0 && i < leg.length - 1) marks.push(mark(x, y, AT.get(j), 'var(--wgd-sub)', `(${(leg.length === 6 ? ROMAN : ABCL)[i]})`, 'tiny'));
        });
      });
    }
    g.sub.setAttribute('d', sd);
    // 已画的浪
    const showVerdict = S.evaluated && !S.dragging;
    const alive = new Set();
    S.waves.forEach(w => {
      alive.add(w.id);
      let el = waveEls.get(w.id);
      if (!el) {
        el = document.createElementNS(NS, 'polyline');
        el.setAttribute('class', 'wl');
        g.waves.appendChild(el);
        waveEls.set(w.id, el);
      }
      const ds = DEPTH[Math.min(w.depth, 2)];
      const color = showVerdict && w.verdict ? VERDICT[w.verdict].color : ds.color;
      el.style.stroke = color;
      el.style.strokeWidth = String(ds.w + (showVerdict && S.selected === w.id ? 1 : 0));
      el.style.strokeDasharray = ds.dash;
      el.setAttribute('points', w.pts.map(q => `${r1(qx(q))},${r1(Y(q.p))}`).join(' '));
      if (!S.tg.markers) return;
      const tool = TOOLS[w.tool];
      w.pts.forEach((q, i) => {
        if (w.depth > 0 && i === 0) return;
        marks.push(mark(qx(q), Y(q.p), q.t, color, w.depth === 0 ? `${tool.marks[i]} ${fmtN(q.p)}` : tool.labels[i], w.depth === 0 ? 'big' : 'dot'));
      });
    });
    waveEls.forEach((el, id) => { if (!alive.has(id)) { el.remove(); waveEls.delete(id); } });
    // 预览 (绿色虚线)
    const pv = S.preview;
    g.prev.setAttribute('points', pv ? pv.pts.map(q => `${r1(qx(q))},${r1(Y(q.p))}`).join(' ') : '');
    if (pv && S.tg.markers) pv.pts.forEach((q, i) => { if (i) marks.push(mark(qx(q), Y(q.p), q.t, '#10b981', pv.labels[i], pv.far ? 'far' : 'dot')); });
    // 假设推演 (橙色虚线，可延伸到最新K线之后)
    const cw = sel();
    if (cw && cw.id === 'cor' && cw.verdict === 'VALID' && S.evaluated && !S.dragging && !S.evaluating && S.tg.proj) {
      const ax = X(dispJ(PROJ.from)), ay = Y(AP.get(PROJ.from)), bx = X(PROJ.to), by = Y(PROJ.mid);
      g.proj.setAttribute('points', `${r1(ax)},${r1(ay)} ${r1(bx)},${r1(by)}`);
      if (S.tg.markers) marks.push(mark(bx, by, 'l', '#f59e0b', 'c? 最低 77,510 · 常见 75,100 / 71,886', 'dot'));
    } else g.proj.setAttribute('points', '');
    // 正在画的浪 (含跟随光标的橡皮筋)
    if (S.tool) {
      const pts = S.pts.slice();
      if (S.hover && pts.length && S.hover.j > pts[pts.length - 1].j) pts.push(S.hover);
      g.act.setAttribute('points', pts.map(q => `${r1(qx(q))},${r1(Y(q.p))}`).join(' '));
      if (S.tg.markers) {
        S.pts.forEach((q, i) => {
          if (S.waves.some(w => w.pts.some(p => p.j === q.j))) return; // 与已画浪的拐点重合，不重复标注
          marks.push(mark(qx(q), Y(q.p), q.t, '#a855f7', TOOLS[S.tool].labels[i], 'dot'));
        });
      }
    } else g.act.setAttribute('points', '');
    g.marks.innerHTML = marks.join('');
    renderAxis();
    renderCross();
    g.hud.textContent = `${S.sym}/USDT ${S.tf.toUpperCase()} · 演示行情`;
  }

  function renderAxis() {
    const lb = mix > 0.5 ? D.b1[N1 - 1] : D.b4[N4 - 1];
    const tags = [{ p: lb.c, c: lb.c >= lb.o ? 'var(--wgd-up)' : 'var(--wgd-down)' }].concat(axisTags)
      .map(t => Object.assign({}, t, { y: Y(t.p) })).filter(t => t.y > PT - 8 && t.y < PB + 4).sort((a, b) => a.y - b.y);
    for (let k = 1; k < tags.length; k++) if (tags[k].y - tags[k - 1].y < 15) tags[k].y = tags[k - 1].y + 15;
    g.axis.innerHTML = tags.map(t => `<rect x="${PR + 1}" y="${r1(t.y - 7.5)}" width="58" height="15" rx="3" style="fill:${t.c}"/><text class="tag" x="${PR + 6}" y="${r1(t.y + 3.5)}">${fmtN(t.p)}</text>`).join('');
  }

  function renderCross() {
    const c = o(), x = cur.x - c.x, y = cur.y - c.y;
    if (!(x >= PL && x <= PR && y >= PT && y <= PB)) { g.cross.innerHTML = ''; return; }
    g.cross.innerHTML = `<line x1="${r1(x)}" x2="${r1(x)}" y1="0" y2="${PB}"/><line x1="${PL}" x2="${PR}" y1="${r1(y)}" y2="${r1(y)}"/>` +
      `<rect x="${PR + 1}" y="${r1(y - 7.5)}" width="58" height="15" rx="3"/><text x="${PR + 6}" y="${r1(y + 3.5)}">${fmtN(invY(y))}</text>`;
  }

  // ---------------------------------------------------------------------------
  // 工具栏与评估面板
  // ---------------------------------------------------------------------------
  function renderToolbar() {
    const set = (k, on) => { const b = el(k); if (b) b.classList.toggle('active', !!on); };
    const dis = (k, off) => { const b = el(k); if (b) b.disabled = !!off; };
    set('sym-BTC', S.sym === 'BTC'); set('sym-ETH', S.sym === 'ETH');
    ['15m', '1h', '4h'].forEach(t => set(`tf-${t}`, S.tf === t));
    Object.keys(S.tg).forEach(k => set(`tg-${k}`, S.tg[k]));
    ['IMPULSE', 'ABC', 'WXY', 'WXYXZ', 'ABCDE'].forEach(t => set(`tool-${t}`, S.tool === t));
    set('box', S.boxMode);
    dis('undo', !S.tool && !S.waves.length);
    dis('finish', !S.tool || S.pts.length < 3);
    dis('eval', !S.waves.length);
    dis('clear', !S.waves.length && !S.tool);
    ui.title.textContent = `${S.tf.toUpperCase()} K 线图 · 画浪`;
    ui.status.textContent = S.status;
    ui.chart.classList.toggle('loading', S.loading);
  }

  const chip = v => `<span class="liu-chip ${VERDICT[v].chip}">${VERDICT[v].label}</span>`;
  const row = (sec, title, right, body) => `<div class="liu-signal-row" data-sec="${sec}"><div class="liu-signal-title"><span>${title}</span><span>${right || ''}</span></div>${body}</div>`;
  const table = rows => `<table class="liu-parts-table">${rows.map(r => `<tr>${r.map((c, k) => `<td${typeof c === 'number' ? ' class="num"' : ''}>${typeof c === 'number' ? fmtP(c) : c}</td>`).join('')}</tr>`).join('')}</table>`;
  const ptsLine = (pts, labels) => pts.map((q, i) => `${labels[i]} ${fmtP(q.p)}（${day(q.j)}）`).join(' → ');

  function listHTML() {
    const rows = ordered(S).map(w => {
      const v = S.evaluated && w.verdict ? w.verdict : null;
      const name = S.evaluated ? evName(w) : TOOLS[w.tool].name;
      return `<div class="wave-sketch-row${S.selected === w.id && S.evaluated ? ' selected' : ''}${S.evaluated ? ' clickable' : ''}" data-row="${w.id}" style="padding-left:${8 + 16 * w.depth}px">
        <span class="wave-sketch-name">${w.depth ? '└ ' : ''}${name}${w.forced ? '（指定）' : ''}</span>
        <span class="wave-sketch-meta">${w.tf.toUpperCase()} · ${w.parent ? '浪2子浪' : '母浪'}</span>${v ? chip(v) : ''}<button class="wave-sketch-del" type="button" tabindex="-1">×</button></div>`;
    }).join('');
    return `<div class="wave-sketch-list" data-sec="list"><div class="liu-signal-title"><span>已画的浪（${S.waves.length}）</span><span>${S.evaluated ? '点击查看详情' : '未评估'}</span></div>${rows}</div>`;
  }

  const RULES_OK = n => row('rules', '手稿铁律', `<span class="liu-chip pos">${n}/${n} 通过</span>`, '<div class="ue-line">全部通过</div>');

  function detailImpulse(w) {
    const hasChild = S.waves.some(c => c.parent === w.id);
    const legRows = [['浪1', '五浪', '五浪', '15m'], ['浪2', '三浪', hasChild ? '子浪' : '3段', '1H'], ['浪3', '五浪', '五浪', '15m'], ['浪4', '三浪', '3段', '1H'], ['浪5', '五浪', '五浪', '15m']];
    let rows = '<tr><td>段</td><td>要求</td><td>实测</td><td>来源</td><td>结论</td></tr>';
    legRows.forEach((r, k) => {
      rows += `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${r[2]}</td><td>${r[3]}</td><td><span class="liu-chip pos">符合</span></td></tr>`;
      if (k === 1 && hasChild) rows += '<tr><td colspan="5" class="ue-note">你画的子浪：单锯齿调整浪（1H）· 成立，与母浪浪2 相符</td></tr>';
    });
    return row('verdict', `柳氏研判 · 推动浪（${w.tf.toUpperCase()}）`, chip(w.verdict),
      '<div class="ue-line">五浪完整：浪3 最长，为浪1 的 1.89 倍；浪5 ≈ 浪1</div><div class="ue-line">浪4 未进入浪1 价格区；画完后回落，未破完成确认位</div>') +
      row('sub', '子浪结构 · 15m/1H', '手稿 P28', `<table class="liu-parts-table">${rows}</table>`) +
      row('lv', '监测点 · 防线 · 否定位 · 目标', `现价 ${fmtP(LAST)}`, table([['完成确认位', 73900, '跌破浪4终点，确认五浪完成']])) +
      RULES_OK(9);
  }

  function detailSub(w) {
    return row('verdict', '柳氏研判 · 单锯齿调整浪（1H）', chip(w.verdict),
      '<div class="ue-line">c 浪 = a 浪（1.00 倍）· b 回撤 a 的 59%</div><div class="ue-line">与母浪浪2 相符：调整浪 · 向下 · 位置一致</div>') +
      row('sub', '子浪结构 · 15m/5m', '手稿 P142', table([['段', '要求', '实测', '来源', '结论'],
        ['a', '五浪', '五浪', '5m', '<span class="liu-chip pos">符合</span>'], ['b', '三浪', '3段', '15m', '<span class="liu-chip pos">符合</span>'], ['c', '五浪', '五浪', '5m', '<span class="liu-chip pos">符合</span>']])) +
      RULES_OK(7);
  }

  function typeRow(w) {
    const b = (k, text) => `<button class="chart-tool-btn${(w.forced || '') === k ? ' active' : ''}" type="button" tabindex="-1" data-force="${k}">${text}</button>`;
    return row('type', '判定浪型', w.forced ? '已指定' : '自动择优',
      `<div class="wave-type-switch">${b('', '自动')}${b('ZIGZAG', '单锯齿调整浪')}${b('FLAT', '平台形调整浪')}</div>` +
      (w.forced ? '' : '<div class="ue-note">自动选择了「单锯齿调整浪」。若你画的是另一种，点上面的按钮指定后会重新整体评估。</div>'));
  }

  function detailCor(w) {
    if (w.verdict === 'INVALID') {
      const on = !!S.preview;
      return row('verdict', `柳氏研判 · 平台形调整浪（${w.tf.toUpperCase()}）`, chip('INVALID'),
        '<div class="ue-line">b 浪只回撤 a 浪的 59.6%，不符合平台形</div>') +
        row('sug', '更可能的浪型', '按画浪规则重新验证',
          `<div class="ue-sug${on ? ' active' : ''}"><div class="liu-signal-title"><span>单锯齿调整浪</span>${chip('VALID')}</div>
           <div class="ue-note">同样的点换浪型 · 指引符合度 74%</div>
           <div class="ue-line">${ptsLine(w.pts, ['0', 'a', 'b'])}</div>
           <div class="wave-type-switch"><button class="chart-tool-btn${on ? ' active' : ''}" type="button" tabindex="-1" data-sg-preview="0">${on ? '取消预览' : '预览'}</button><button class="chart-tool-btn" type="button" tabindex="-1" data-sg-adopt="0">采用</button></div></div>`) +
        typeRow(w) +
        row('rules', '手稿铁律', '<span class="liu-chip neg">6/7 通过</span>', '<div class="ue-line">✗ b浪运行总量回撤不少于a浪运行总量的70%（P200）：b总量/a总量=59.6%</div>');
    }
    return row('verdict', `柳氏研判 · 单锯齿调整浪（${w.tf.toUpperCase()}）`, chip(w.verdict),
      '<div class="ue-line">a 浪五浪下跌，b 浪回撤 a 浪的 59.6%</div><div class="ue-line">c 浪运行中：最低要求 0.9×b = $77,510，尚未到达</div>') +
      row('proj', '假设推演 · 单锯齿调整浪', '手稿常见比率 · 中值衔接',
        `<table class="liu-parts-table"><tr><td>浪</td><td>价格</td><td>常见结束时间</td></tr>
          <tr><td>c（运行中）</td><td><div>最低 <span class="num">$77,510</span> · c浪最低 0.9×b（P143/P173，硬规则）</div><div>常见 <span class="num">$75,100</span>（c=a）/ <span class="num">$71,886</span>（c=1.618a）</div></td><td>${t4(58)} ~ ${t4(68)}</td></tr>
          <tr><td colspan="3" class="ue-note">中值按 c = a 衔接；失效 $80,300：越过 b 浪终点，b 浪仍在延伸</td></tr></table>
         <div class="ue-note">「最低」是手稿硬规则，「常见」是常见比率（不是最低要求）。图上橙色虚线为中值路径。这是计数成立时的常见走法，不是预测。</div>`) +
      typeRow(w) +
      row('lv', '监测点 · 防线 · 否定位 · 目标', `现价 ${fmtP(LAST)}`, table([
        ['计数否定位', 82400, 'b浪不能超过a浪起点（P143）'], ['目标', 77510, 'c浪最低要求: 0.9×b浪(P143)'], ['目标', 75100, 'c = a'], ['目标', 71886, 'c = 1.618a']])) +
      RULES_OK(7);
  }

  function boxHTML() {
    const head = `框选分析 · 4H · ${t4(1)} ~ ${t4(48)}`;
    const close = '<button class="chart-tool-btn" type="button" tabindex="-1">关闭</button>';
    if (S.boxResult === 'busy') return row('box', head, close, '<div class="ue-note">正在分析：在框内的起点与终点之间，对每种浪型重新数浪并做画浪评估…</div>');
    const imp = W.imp().pts;
    const cards = [
      { name: '推动浪', v: 'VALID', meta: '最符合手稿规则 · 指引符合度 78%', line: ptsLine(imp, TOOLS.IMPULSE.labels) },
      { name: '单锯齿调整浪', v: 'DOUBT', meta: '第 2 · 指引符合度 52%', line: ptsLine([imp[0], imp[3], imp[4], imp[5]], ['0', 'a', 'b', 'c']), doubt: 'a 浪内部是三浪，不是五浪' }
    ].map((c, k) => {
      const on = S.boxPreview === k;
      return `<div class="ue-sug${on ? ' active' : ''}" data-box-card="${k}"><div class="liu-signal-title"><span>${c.name}</span>${chip(c.v)}</div>
        <div class="ue-note">${c.meta}</div><div class="ue-line">${c.line}</div>${c.doubt ? `<div class="ue-note">存疑：${c.doubt}</div>` : ''}
        <div class="wave-type-switch"><button class="chart-tool-btn${on ? ' active' : ''}" type="button" tabindex="-1" data-box-preview="${k}">${on ? '取消预览' : '预览'}</button><button class="chart-tool-btn" type="button" tabindex="-1" data-box-adopt="${k}">采用</button></div></div>`;
    }).join('');
    return row('box', head, close, `<div class="ue-note">48 根K线 · 上涨 $60,000 → $82,400 · 共 2 种成立 / 存疑的数法</div>${cards}<div class="ue-note">按铁律判决、指引符合度排序，不是概率</div>`);
  }

  function panelHTML() {
    let html = S.boxResult ? boxHTML() : '';
    if (S.waves.length) html += listHTML();
    let body;
    if (!S.waves.length) {
      body = '<p class="liu-idle">选择上方画浪工具（推动浪 12345 / abc / wxy / w-x-y-xx-z / 三角形 abcde），在图上依次点击各浪端点。同一种画法可对应多种浪型，评估后可在详情里指定。</p>';
    } else if (!S.evaluated) {
      body = '<p class="liu-idle">画完母浪与需要的子浪后，点「评估全部」（或按 Enter）。画在某个浪一段之内的浪自动作为那一段的子浪；可切换到 1H / 15m 画更细的子浪。</p>';
    } else {
      const ov = overall(S);
      const lines = ordered(S).map(w => `<div class="ue-line">${w.depth ? '└ ' : ''}${evName(w)}（${w.tf.toUpperCase()}）：${VERDICT[w.verdict].label}${w.partial ? ' · 末浪运行中' : ''}</div>`).join('');
      body = row('overall', '整体结论', chip(ov), lines + (S.waves.some(w => w.parent) ? '<div class="ue-line">子浪与母浪该段相符：类别 · 方向 · 位置</div>' : ''));
      const w = sel();
      if (w) body += w.id === 'sub' ? detailSub(w) : w.id === 'cor' ? detailCor(w) : detailImpulse(w);
    }
    return `${html}<div class="liu-signals-body">${body}</div>`;
  }

  function renderPanel() {
    const html = panelHTML();
    if (html !== lastPanel) { ui.scroll.innerHTML = html; lastPanel = html; }
    let cls = 'badge-neutral', text = S.waves.length ? '待评估' : '待画浪';
    if (S.evaluating) text = '评估中…';
    else if (S.evaluated) { const v = VERDICT[overall(S)]; cls = v.badge; text = v.label; }
    ui.badge.className = `card-badge ${cls}`;
    ui.badge.textContent = text;
  }

  function render() {
    if (!root) return;
    renderToolbar();
    renderChart();
    renderPanel();
  }

  // ---------------------------------------------------------------------------
  // 光标与提示层
  // ---------------------------------------------------------------------------
  const el = k => (ui.stage ? ui.stage.querySelector(`[data-k="${k}"]`) : null);
  const o = () => ({ x: ui.chart.offsetLeft + 1, y: ui.chart.offsetTop + 1 });
  const chartPt = (x, y) => ({ x: o().x + x, y: o().y + y });
  const sec = name => ui.scroll.querySelector(`[data-sec="${name}"]`);
  const panelEl = q => ui.scroll.querySelector(q);
  const rowEl = id => ui.scroll.querySelector(`[data-row="${id}"]`);

  function rectIn(node) {
    const a = node.getBoundingClientRect(), s = ui.stage.getBoundingClientRect(), k = s.width / SW || 1;
    return { x: (a.left - s.left) / k, y: (a.top - s.top) / k, w: a.width / k, h: a.height / k };
  }
  function pos(t) {
    if (typeof t === 'string') t = el(t);
    if (t && t.nodeType === 1) { const r = rectIn(t); return { x: r.x + r.w / 2, y: r.y + r.h / 2, node: t }; }
    if (t && t.j !== undefined) return { x: o().x + X(dispJ(t.j)), y: o().y + Y(t.p) + (t.dy || 0) };
    return t;
  }
  function inPlot() {
    const c = o(), x = cur.x - c.x, y = cur.y - c.y;
    return x >= PL && x <= PR && y >= PT && y <= PB;
  }
  function drawCursor() {
    const mode = cur.force || ((S.tool || S.boxMode) && inPlot() ? 'cross' : 'arrow');
    if (mode !== cur.shown) { ui.cursor.innerHTML = ICONS[mode]; cur.shown = mode; }
    const h = HOT[mode];
    ui.cursor.style.transform = `translate(${r1(cur.x - h[0])}px, ${r1(cur.y - h[1])}px)`;
  }
  function nextType() {
    const n = S.pts.length;
    if (!n) return 'l';
    const first = S.pts[0].t;
    return n % 2 === 0 ? first : (first === 'h' ? 'l' : 'h');
  }
  /** 正在画浪时，光标所在K线按应有的高 / 低点吸附 (橡皮筋预览) */
  function hoverAt() {
    if (!S.tool || !S.pts.length || !inPlot()) return null;
    const jx = invX(cur.x - o().x), t = nextType();
    if (S.tf === '1h') {
      const j = clamp(Math.floor(jx), 0, N1 - 1);
      return { j, p: t === 'h' ? D.b1[j].h : D.b1[j].l, t };
    }
    const i = clamp(Math.floor(jx / 4), 0, N4 - 1);
    return t === 'h' ? { j: D.hiJ[i], p: D.b4[i].h, t } : { j: D.loJ[i], p: D.b4[i].l, t };
  }
  function onCursor() {
    drawCursor();
    if (S.tool) S.hover = hoverAt();
    renderChart();
  }
  let hovered = null;
  function setHover(node) {
    if (hovered && hovered !== node) hovered.classList.remove('wgd-hover');
    hovered = node && (node.tagName === 'BUTTON' || node.classList.contains('wave-sketch-row')) ? node : null;
    if (hovered) hovered.classList.add('wgd-hover');
  }

  async function moveTo(target, ms) {
    const p = pos(target);
    if (!p) return;
    const fx = cur.x, fy = cur.y, d = Math.hypot(p.x - fx, p.y - fy);
    setHover(null);
    if (d > 1) {
      await tween(ms || clamp(240 + d * 0.9, 320, 950), e => { cur.x = fx + (p.x - fx) * e; cur.y = fy + (p.y - fy) * e; onCursor(); });
    }
    if (p.node) setHover(p.node);
  }
  function ripple() {
    const r = document.createElement('span');
    r.className = 'wgd-ripple';
    r.style.left = `${cur.x}px`;
    r.style.top = `${cur.y}px`;
    ui.stage.appendChild(r);
    setTimeout(() => r.remove(), 600);
  }
  async function press(node) {
    ripple();
    ui.cursor.classList.add('down');
    if (node) node.classList.add('wgd-press');
    try { await wait(140); } finally {
      ui.cursor.classList.remove('down');
      if (node) node.classList.remove('wgd-press');
    }
  }
  async function click(target) {
    const p = pos(target);
    await moveTo(target);
    await press(p && p.node);
    await wait(90);
  }
  async function snapFx(x, y0, y1) {
    if (Math.abs(y1 - y0) < 2) return;
    const d = document.createElement('span');
    d.className = 'wgd-snapdot';
    ui.stage.appendChild(d);
    try { await tween(240, e => { d.style.transform = `translate(${r1(x)}px, ${r1(y0 + (y1 - y0) * e)}px)`; }); } finally { d.remove(); }
  }
  async function scanFx(ms, x0, x1) {
    const a = x0 === undefined ? PL : x0, b = x1 === undefined ? PR : x1;
    g.scan.style.display = '';
    await tween(ms, e => { g.scan.setAttribute('x', r1(a - 70 + (b - a + 70) * e)); });
    g.scan.style.display = 'none';
  }
  function spot(targets, label) {
    if (!targets) { ui.spot.classList.remove('on'); return; }
    const rs = [].concat(targets).filter(Boolean).map(t => (typeof t === 'string' ? rectIn(el(t)) : t.nodeType === 1 ? rectIn(t) : t));
    if (!rs.length) return;
    const x0 = Math.min(...rs.map(r => r.x)) - 5, y0 = Math.min(...rs.map(r => r.y)) - 5;
    const x1 = Math.max(...rs.map(r => r.x + r.w)) + 5, y1 = Math.max(...rs.map(r => r.y + r.h)) + 5;
    Object.assign(ui.spot.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
    ui.spot.querySelector('b').textContent = label || '';
    ui.spot.classList.toggle('below', y0 < 26);
    ui.spot.classList.add('on');
  }
  const chartRect = (x0, y0, x1, y1) => ({ x: o().x + x0, y: o().y + y0, w: x1 - x0, h: y1 - y0 });
  let keyTimer = 0;
  function showKey(label) {
    ui.key.querySelector('kbd').textContent = label;
    ui.key.style.left = `${o().x + CW / 2}px`;
    ui.key.style.top = `${o().y + CHT - 76}px`;
    ui.key.classList.add('on');
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => ui.key.classList.remove('on'), 1200);
  }
  function card(node, on) {
    if (on) { node.style.left = `${o().x + 14}px`; node.style.top = `${o().y + 30}px`; }
    node.classList.toggle('on', on);
  }
  async function scrollPanel(selector, ms) {
    const sc = ui.scroll;
    let top = 0;
    if (selector) {
      const t = sc.querySelector(selector);
      if (t) top = clamp(t.offsetTop - 8, 0, Math.max(0, sc.scrollHeight - sc.clientHeight));
    }
    const from = sc.scrollTop;
    if (Math.abs(top - from) < 2) return;
    await tween(ms || 520, e => { sc.scrollTop = from + (top - from) * e; });
  }
  let sayTimer = 0;
  function say(text) {
    ui.capText.classList.add('fade');
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => { ui.capText.textContent = text; ui.capText.classList.remove('fade'); }, 160);
  }

  // ---------------------------------------------------------------------------
  // 画浪动作
  // ---------------------------------------------------------------------------
  async function placePoint(j, t, dy) {
    const p = AP.get(j);
    await moveTo({ j, p, dy });
    await press();
    const fromY = cur.y;
    S.pts.push({ j, p, t });
    S.hover = null;
    const tool = TOOLS[S.tool], n = S.pts.length, L = tool.labels;
    if (n < L.length) {
      S.status = `✏️ ${tool.name}（${S.tf.toUpperCase()}）：已点 ${n}/${L.length}，下一个点「${L[n]}」` +
        `${n >= 3 ? ' · 双击 /「结束本浪」可提前结束（末浪按运行中）' : ''} · Backspace 撤销 · Esc / 右键取消`;
    }
    render();
    await snapFx(cur.x, fromY, pos({ j, p }).y);
    await wait(240);
  }
  function commit(id) {
    S.waves.push(W[id]());
    S.tool = null; S.pts = []; S.hover = null;
    invalidate(S);
  }

  // ---------------------------------------------------------------------------
  // 章节脚本: run() 演示操作；after(S) 给出本节结束时的状态 (跳节时直接套用)
  // ---------------------------------------------------------------------------
  const CH = [
    {
      t: '界面', dur: 9500, lead: '四块：标的周期 · 图表开关 · 画浪工具 · 评估面板',
      async run() {
        await moveTo(chartPt(300, 210), 500);
        spot(['g-sym', 'g-tf'], '标的 · 周期'); await moveTo('tf-1h'); await wait(1200);
        spot(['g-toggles'], '图表开关'); await moveTo('tg-monitor'); await wait(1200);
        spot(['g-draw'], '画浪工具'); await moveTo('tool-IMPULSE'); await wait(1200);
        spot(['status'], '状态提示 · 告诉你下一步'); await moveTo(chartPt(240, -14)); await wait(1200);
        spot(['panel'], '评估面板 · 判决与依据'); await moveTo(pos('panel')); await wait(1400);
        spot(null);
        await moveTo(chartPt(320, 220));
      },
      after() {}
    },
    {
      t: '标的 · 周期', dur: 9500, lead: '标的 BTC / ETH · 画板按标的分别保存',
      async run() {
        await click('sym-ETH');
        S.sym = 'ETH'; setData(); S.loading = true; S.status = '正在拉取 ETH/USDT 4H K 线…'; render();
        await wait(700);
        S.loading = false; S.status = READY('ETH/USDT', '4H'); render();
        await wait(1200);
        say('周期 15m / 1H / 4H · 已画的浪在各周期都显示');
        spot(['g-tf'], '15m / 1H / 4H');
        await moveTo('tf-15m'); await wait(300);
        await moveTo('tf-1h'); await wait(300);
        await moveTo('tf-4h'); await wait(900);
        spot(null);
        say('回到 BTC / USDT');
        await click('sym-BTC');
        S.sym = 'BTC'; setData(); S.loading = true; S.status = '正在拉取 BTC/USDT 4H K 线…'; render();
        await wait(600);
        S.loading = false; S.status = READY('BTC/USDT', '4H'); render();
        await wait(900);
      },
      after(s) { s.sym = 'BTC'; s.status = READY('BTC/USDT', '4H'); }
    },
    {
      t: '画推动浪', dur: 14500, lead: '选「推动浪 12345」',
      async run() {
        await click('tool-IMPULSE');
        S.tool = 'IMPULSE'; S.pts = []; S.status = START('推动浪 12345', '4H'); render();
        await wait(800);
        say('从起点 0 依次点击 0-1-2-3-4-5 · 自动吸附到K线最高 / 最低价');
        const dys = [-14, 13, 12, -13, -13, 12];
        for (let k = 0; k < IMP_J.length; k++) await placePoint(IMP_J[k][0], IMP_J[k][1], dys[k]);
        commit('imp');
        S.status = ADDED('推动浪 12345', '4H', '母浪'); render();
        say('画满自动加入画板');
        await wait(1500);
      },
      after(s) { s.waves.push(W.imp()); s.status = ADDED('推动浪 12345', '4H', '母浪'); }
    },
    {
      t: '画子浪', dur: 16000, lead: '切到 1H，画更细的子浪',
      async run() {
        await click('tf-1h');
        S.tf = '1h'; S.status = '正在拉取 BTC/USDT 1H K 线…'; render();
        const A = fullView();
        await tween(1300, e => { view = lerpView(A, ZOOM, e); mix = e; renderChart(); });
        S.status = READY('BTC/USDT', '1H', 1); render();
        say('在浪2 之内画 abc · 自动成为浪2 的子浪');
        await wait(500);
        await click('tool-ABC');
        S.tool = 'ABC'; S.status = START('调整浪 abc', '1H'); render();
        await wait(500);
        const dys = [13, -13, 12, -13];
        for (let k = 0; k < SUB_J.length; k++) await placePoint(SUB_J[k][0], SUB_J[k][1], dys[k]);
        commit('sub');
        S.status = ADDED('调整浪 abc', '1H', '「推动浪 12345」浪2的子浪'); render();
        say('列表按母浪 / 子浪分级');
        spot([rowEl('sub')], '浪2 的子浪'); await moveTo(rowEl('sub')); await wait(1600); spot(null);
        say('切回 4H');
        await click('tf-4h');
        S.tf = '4h'; render();
        await tween(1100, e => { view = lerpView(ZOOM, A, e); mix = 1 - e; renderChart(); });
        S.status = READY('BTC/USDT', '4H', 2); render();
        await wait(900);
      },
      after(s) { s.waves.push(W.sub()); s.status = READY('BTC/USDT', '4H', 2); }
    },
    {
      t: '未画满', dur: 10500, lead: '只画到当前那一浪：0-a-b',
      async run() {
        await click('tool-ABC');
        S.tool = 'ABC'; S.status = START('调整浪 abc', '4H'); render();
        await wait(400);
        const dys = [13, -12, 13];
        for (let k = 0; k < COR_J.length; k++) await placePoint(COR_J[k][0], COR_J[k][1], dys[k]);
        say('双击或点「结束本浪」提前结束 · 末浪按运行中');
        spot(['finish'], '结束本浪 · 或双击'); await wait(700);
        await click('finish');
        spot(null);
        commit('cor');
        S.status = ADDED('调整浪 abc', '4H', '母浪', PARTIAL('b')); render();
        await wait(1800);
      },
      after(s) { s.waves.push(W.cor()); s.status = ADDED('调整浪 abc', '4H', '母浪', PARTIAL('b')); }
    },
    {
      t: '评估', dur: 9500, lead: '点「评估全部」或按 Enter',
      async run() {
        await moveTo('eval'); await wait(200);
        showKey('Enter');
        await press(el('eval'));
        S.evaluating = true; S.status = EVAL_ING(3); render();
        say('逐个检验：手稿铁律 · 低周期子浪 · 画完后的走势 · 母子级别一致性');
        await scanFx(1600);
        evalAll(S); S.status = EVAL_DONE('成立', 3, 2); render();
        say('线色即判决：绿 成立 · 黄 存疑 · 红 证伪 / 否决');
        spot([sec('list')], '判决'); await moveTo(rowEl('cor')); await wait(2000); spot(null);
        await wait(400);
      },
      after(s) { evalAll(s); s.status = EVAL_DONE('成立', 3, 2); }
    },
    {
      t: '读评估', dur: 15000, lead: '点列表里的浪，看判决与依据',
      async run() {
        await click(rowEl('imp'));
        S.selected = 'imp'; render();
        say('五种判决');
        card(ui.legend, true); await wait(3200); card(ui.legend, false);
        say('子浪结构：每一段在低周期数成五浪还是三浪');
        await scrollPanel('[data-sec="sub"]'); spot([sec('sub')], '子浪结构'); await wait(2200);
        say('手稿铁律：✗ 违反 · ≈ 接近阈值（判存疑）');
        await scrollPanel('[data-sec="rules"]'); spot([sec('rules')], '手稿铁律'); await wait(1800);
        spot(null);
        say('「低周期子浪」：图上显示引擎在低周期数出的子浪');
        await click('tg-subwaves'); S.tg.subwaves = true; render(); await wait(2600);
        await click('tg-subwaves'); S.tg.subwaves = false; render();
        await scrollPanel(null);
        await wait(300);
      },
      after(s) { s.selected = 'imp'; }
    },
    {
      t: '拖动端点', dur: 11500, lead: '鼠标移到端点上出现抓手',
      async run() {
        const imp = wave('imp');
        await moveTo({ j: 154, p: AP.get(154) });
        cur.force = 'grab'; drawCursor(); renderChart();
        await wait(800);
        say('按住左右拖动换K线 · 价格取该K线的高 / 低点');
        cur.force = 'grabbing'; drawCursor();
        S.dragging = true; S.status = DRAG_MSG; render();
        for (const i of [39, 40]) {
          const q = { j: D.loJ[i], p: D.b4[i].l, t: 'l' };
          await moveTo({ j: q.j, p: q.p }, 420);
          imp.pts[4] = q; render();
          await wait(260);
        }
        say('松开：固定在这根K线上，不再吸附，并自动重评 · Esc 取消');
        await wait(1500);
        showKey('Esc');
        imp.pts[4] = pt(154, 'l'); S.dragging = false; cur.force = 'grab'; S.status = '已取消拖动'; render();
        await moveTo({ j: 154, p: AP.get(154) }, 300);
        S.evaluating = true; render();
        await wait(800);
        evalAll(S); S.status = EVAL_DONE('成立', 3, 2); render();
        cur.force = null;
        await moveTo(chartPt(400, 260));
        await wait(400);
      },
      after() {}
    },
    {
      t: '假设推演', dur: 11000, lead: '点「调整浪」：未画满的计数给出假设推演',
      async run() {
        await click(rowEl('cor'));
        S.selected = 'cor'; render();
        say('橙色虚线：按手稿常见比率推演其余各浪，可延伸到最新K线之后');
        const ax = X(dispJ(PROJ.from)), bx = X(PROJ.to);
        spot(chartRect(ax - 12, Y(80300) - 20, Math.min(PR, bx + 16), Y(PROJ.mid) + 34), '假设推演');
        await moveTo(chartPt(bx - 20, Y(PROJ.mid) - 30));
        await wait(2200);
        say('价位线：计数否定位 · 推演失效 · 目标');
        spot(chartRect(PR - 92, Y(82400) - 14, CW - 2, Y(71886) + 10), '价位线');
        await wait(2200);
        say('「最低」是手稿硬规则，「常见」是常见比率 · 不是预测');
        await scrollPanel('[data-sec="proj"]'); spot([sec('proj')], '其余各浪 · 价格与时间'); await moveTo(sec('proj'));
        await wait(2400);
        spot(null);
        await scrollPanel(null);
      },
      after(s) { s.selected = 'cor'; }
    },
    {
      t: '指定浪型', dur: 17000, lead: '同一画法可对应多种浪型 · abc：单锯齿 / 平台形',
      async run() {
        const cor = wave('cor');
        await scrollPanel('[data-sec="type"]'); spot([sec('type')], '判定浪型 · 默认自动择优'); await wait(1800); spot(null);
        say('指定为「平台形」，重新整体评估');
        await click(panelEl('[data-force="FLAT"]'));
        cor.forced = 'FLAT'; S.evaluating = true; S.status = EVAL_ING(3); render();
        await wait(1000);
        evalAll(S); S.status = EVAL_DONE(VERDICT.INVALID.label, 3, 2); render();
        await scrollPanel(null);
        say('否决：b 浪只回撤 a 浪 59.6%，平台形要求 ≥ 70%');
        spot([sec('verdict')], '违反手稿铁律'); await wait(2200);
        say('更可能的浪型：同一起点、终点之间，判决更好的数法');
        await scrollPanel('[data-sec="sug"]'); spot([sec('sug')], '更可能的浪型'); await wait(1600); spot(null);
        await click(panelEl('[data-sg-preview]'));
        S.preview = { pts: cor.pts.map(q => Object.assign({}, q)), labels: ['0', 'a', 'b'], far: true }; render();
        say('预览：图上绿色虚线');
        await wait(2000);
        say('采用：替换你画的浪并重新评估');
        await click(panelEl('[data-sg-adopt]'));
        S.preview = null; cor.forced = 'ZIGZAG'; S.evaluating = true; S.status = '✓ 已采用「单锯齿调整浪」，正在重新整体评估…'; render();
        await wait(1000);
        evalAll(S); S.status = EVAL_DONE('成立', 3, 2); render();
        await scrollPanel(null);
        await wait(1400);
      },
      after(s) { s.selected = 'cor'; wave('cor', s).forced = 'ZIGZAG'; evalAll(s); s.status = EVAL_DONE('成立', 3, 2); }
    },
    {
      t: '开关 · 按键', dur: 15000, lead: '图表开关：随时显示 / 隐藏图上元素',
      async run() {
        for (const k of ['markers', 'targets', 'proj']) {
          await click(`tg-${k}`); S.tg[k] = false; render(); await wait(750);
          await click(`tg-${k}`); S.tg[k] = true; render(); await wait(300);
        }
        say('快捷键');
        card(ui.keys, true); await wait(4000); card(ui.keys, false);
        say('Backspace：删除最后画的浪');
        showKey('Backspace');
        S.waves = S.waves.filter(w => w.id !== 'cor'); invalidate(S); S.status = '已删除一个浪，剩余 2 个'; render();
        await wait(1600);
        say('「清除全部」：清空画板');
        await click('clear');
        S.waves = []; invalidate(S); S.status = '已清除全部画浪'; render();
        await wait(1200);
      },
      after(s) { s.waves = []; invalidate(s); s.status = '已清除全部画浪'; }
    },
    {
      t: '框选分析', dur: 18000, lead: '点「框选分析」',
      async run() {
        await click('box');
        S.boxMode = true; S.status = '🔍 框选分析：在图上按住左键拖动，框选至少 10 根K线，松开后开始分析 · Esc 取消'; render();
        say('按住左键拖动，框选至少 10 根K线');
        await moveTo(chartPt(X(4 * 1 + 1), 300));
        ripple(); ui.cursor.classList.add('down');
        S.box = { a: 1, b: 1 }; render();
        const x0 = cur.x, x1 = o().x + X(4 * 48 + 3);
        await tween(1900, e => {
          cur.x = x0 + (x1 - x0) * e;
          const i = clamp(Math.floor(invX(cur.x - o().x) / 4), 1, 48);
          S.box.b = i;
          S.status = `框选中：${i} 根 4H K线（至少 10 根），松开左键开始分析`;
          drawCursor(); render();
        });
        ui.cursor.classList.remove('down');
        S.boxMode = false; S.boxResult = 'busy'; S.status = '🔍 正在分析框选的 48 根 4H K线（逐个浪型做画浪评估，约需几秒）…'; render();
        say('对每种浪型重新数浪，并做完整的画浪评估');
        await scanFx(1400, X(4), X(4 * 49));
        S.boxResult = 'done'; S.status = '✓ 框选分析完成：最符合手稿规则的是「推动浪」（成立），共 2 种成立 / 存疑的数法'; render();
        say('列出最符合手稿规则的前 3 种 · 按判决与指引符合度排序，不是概率');
        spot([panelEl('[data-box-card="0"]')], '最符合手稿规则'); await wait(2200); spot(null);
        say('预览 · 采用到画板');
        await click(panelEl('[data-box-preview="0"]'));
        S.boxPreview = 0; S.preview = { pts: W.imp().pts, labels: TOOLS.IMPULSE.labels }; render();
        await wait(2000);
        await click(panelEl('[data-box-adopt="0"]'));
        S.preview = null; S.boxPreview = null; S.waves.push(W.boxw()); S.evaluating = true; S.status = '✓ 已把「推动浪」加入画板，正在整体评估…'; render();
        await wait(1100);
        evalAll(S); S.selected = 'boxw'; S.status = EVAL_DONE('成立', 1, 1); render();
        await wait(2000);
      },
      after(s) { s.box = { a: 1, b: 48 }; s.boxResult = 'done'; s.waves = [W.boxw()]; evalAll(s); s.selected = 'boxw'; s.status = EVAL_DONE('成立', 1, 1); }
    }
  ];

  // ---------------------------------------------------------------------------
  // 播放: 自有时钟 (暂停即停)，所有等待与补间都挂在时钟上，跳节时整体取消
  // ---------------------------------------------------------------------------
  const CANCEL = { cancelled: true };
  let clock = 0, playing = false, raf = 0, lastTs = 0, jobs = [];
  let runTok = 0, curCh = 0, chStart = 0, ended = false, started = false;

  function job(ms, tick) {
    return new Promise((res, rej) => { jobs.push({ t0: clock, ms: Math.max(1, ms), tick, res, rej }); });
  }
  const wait = ms => job(ms);
  const tween = (ms, fn) => job(ms, t => fn(ease(t)));
  function cancelJobs() {
    const js = jobs;
    jobs = [];
    js.forEach(j => j.rej(CANCEL));
  }
  function frame(ts) {
    raf = 0;
    if (!playing) return;
    raf = requestAnimationFrame(frame);
    const dt = lastTs ? Math.min(80, ts - lastTs) : 16;
    lastTs = ts;
    clock += dt;
    const due = [];
    jobs.slice().forEach(j => {
      if (j.tick) j.tick(Math.min(1, (clock - j.t0) / j.ms));
      if (clock >= j.t0 + j.ms) due.push(j);
    });
    if (due.length) {
      jobs = jobs.filter(j => due.indexOf(j) < 0);
      due.forEach(j => j.res());
    }
    progress();
  }
  function setPlaying(on) {
    playing = !!on && !ended;
    ui.play.textContent = playing ? '❚❚' : '▶';
    ui.play.setAttribute('aria-label', playing ? '暂停' : '播放');
    root.classList.toggle('paused', !playing);
    if (playing && !raf) { lastTs = 0; raf = requestAnimationFrame(frame); }
  }
  function toggle() {
    if (ended) { seek(0); setPlaying(true); return; }
    setPlaying(!playing);
  }
  function go(k) {
    seek(clamp(k, 0, CH.length - 1));
    if (!playing) setPlaying(true);
  }

  function progress() {
    ui.segs.forEach((s, k) => {
      const f = ended || k < curCh ? 1 : k > curCh ? 0 : Math.min(0.98, (clock - chStart) / CH[k].dur);
      const v = `${Math.round(f * 1000) / 10}%`;
      if (s.style.getPropertyValue('--p') !== v) s.style.setProperty('--p', v);
      s.classList.toggle('cur', k === curCh && !ended);
    });
  }

  function stateAt(k) {
    const s = fresh();
    for (let c = 0; c < k; c++) CH[c].after(s);
    return s;
  }
  /** 状态切到第 k 节开始时 (光标留在原处) */
  function syncTo(k) {
    S = stateAt(k);
    setData();
    lastPanel = '';
    ui.scroll.scrollTop = 0;
    cur.force = null;
    setHover(null);
    spot(null);
    card(ui.legend, false);
    card(ui.keys, false);
    ui.key.classList.remove('on');
    g.scan.style.display = 'none';
    ui.stage.querySelectorAll('.wgd-snapdot, .wgd-ripple').forEach(n => n.remove());
    ui.cursor.classList.remove('down');
    render();
    drawCursor();
  }
  function enter(k) {
    curCh = k;
    chStart = clock;
    ui.capNo.textContent = `${pad(k + 1)} / ${CH.length}`;
    ui.capTitle.textContent = CH[k].t;
    say(CH[k].lead);
    progress();
  }
  async function runFrom(k) {
    const tok = ++runTok;
    for (let c = k; c < CH.length; c++) {
      if (c !== k) syncTo(c);
      enter(c);
      try {
        await CH[c].run();
        await wait(700);
      } catch (e) {
        if (e !== CANCEL) console.error('[WaveGuideDemo]', e);
        return;
      }
      if (tok !== runTok) return;
    }
    ended = true;
    progress();
    ui.end.classList.add('on');
    setPlaying(false);
    ui.play.textContent = '↺';
    ui.play.setAttribute('aria-label', '重播');
  }
  function seek(k) {
    cancelJobs();
    runTok++;
    ended = false;
    ui.end.classList.remove('on');
    syncTo(k);
    runFrom(k);
  }

  window.WaveGuideDemo = {
    /** 打开演示页: 首次从头自动播放 (减少动态效果时不自动播放)；restart=true 且已播完时重播 */
    open(host, opts) {
      options = opts || {};
      if (!host) return;
      if (!root || !host.contains(root)) build(host);
      fit();
      if (!started) {
        started = true;
        cur.x = o().x + 320; cur.y = o().y + 220;
        seek(0);
        setPlaying(!REDUCED);
        return;
      }
      if (ended) {
        if (options.restart) { seek(0); setPlaying(true); }
        return;
      }
      setPlaying(true);
    },
    pause() { if (root) setPlaying(false); },
    /** 弹窗打开时的按键: 空格 播放 / 暂停，← → 上一节 / 下一节；返回 true 表示已处理 */
    key(e) {
      if (!root || !root.offsetParent) return false;
      if (e.key === ' ' || e.key === 'Spacebar') { toggle(); return true; }
      if (e.key === 'ArrowRight') { go(curCh + 1); return true; }
      if (e.key === 'ArrowLeft') { go(curCh - 1); return true; }
      return false;
    }
  };
})();

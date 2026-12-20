(function () {
  'use strict';

  const C = window.FlatCore;
  const {
    parseByMode, detectDelimiter, inferType, sortKey, compareKeys, toNum, unescapeDelim, isNum, YES_RE,
    compileRule, ruleTest, splitTable, OP_LABEL, OP_ORDER, safeRegex, formatThousands, colKeys,
    columnStats, toDelimited, toJson, toJsonLines, toMarkdown,
    normalizeLayout, fixedRecords, parseFixedLayout, suggestLayout, checkLayout, parseLayoutText, parseStarts
  } = C;

  const LG = window.FlatLogs;
  const Q = window.FlatQuality;
  // 'table' in Flat Table Viewer, 'log' in Flat Log Viewer: each extension ships this same page
  const PRODUCT = document.body.dataset.product === 'log' ? 'log' : 'table';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const app = $('app');

  const TYPE_LABEL = { num: '123', date: 'date', bool: 'y/n', text: 'abc' };
  const TYPE_NAME = { text: 'Text', num: 'Number', date: 'Date', bool: 'Yes/No' };
  const DELIM_LABEL = {
    comma: 'comma-delimited', tab: 'tab-delimited', pipe: 'pipe-delimited',
    semicolon: 'semicolon-delimited', space: 'space-delimited', fixed: 'fixed width',
    fixedmanual: 'fixed width (manual columns)', fixedlayout: 'fixed width (your layout)', spaces: 'space-aligned'
  };
  const PALETTE = [
    ['#ef5350', 'Red'], ['#ff9800', 'Orange'], ['#ffd54f', 'Yellow'], ['#66bb6a', 'Green'],
    ['#26c6da', 'Teal'], ['#42a5f5', 'Blue'], ['#9575cd', 'Purple'], ['#ec407a', 'Pink']
  ];
  const THEMES = [
    { id: 'native', name: 'Native', color: null },
    { id: 'ocean', name: 'Ocean', color: '#1e88e5' },
    { id: 'forest', name: 'Forest', color: '#2e9d5b' },
    { id: 'sunset', name: 'Sunset', color: '#f2762e' },
    { id: 'berry', name: 'Berry', color: '#d63384' },
    { id: 'grape', name: 'Grape', color: '#7e57c2' },
    { id: 'rainbow', name: 'Rainbow columns', color: null }
  ];
  const EXPORTS = {
    csv: { ext: 'csv', label: 'CSV' }, tsv: { ext: 'tsv', label: 'TSV' }, json: { ext: 'json', label: 'JSON' },
    jsonl: { ext: 'jsonl', label: 'JSON Lines' }, md: { ext: 'md', label: 'Markdown table' }
  };
  const HEX_RE = /^#[0-9a-fA-F]{6}$/;
  const safeColor = (c, fallback) => (typeof c === 'string' && HEX_RE.test(c) ? c : fallback || '#ffd54f');
  const MASK = '\u2022\u2022\u2022\u2022\u2022\u2022';
  const MASK_TEXT = '[masked]';
  const RN_W = 56; // width of the row-number column

  const S = {
    raw: '', name: '', size: 0, rowH: 28,
    delimSel: 'auto', delim: 'comma', customDelim: '', quote: '"', fixedCols: '', collapse: false,
    headerRows: 1, skipLines: 0, fillHeader: true, dataStart: 1,
    numMode: 'plain', typeColors: false, theme: 'native', thousands: false,
    mode: 'text', tableData: null, meta: null, partial: null,
    headers: [], headerLines: [], keys: [], keyIndex: new Map(),
    rows: [], baseTypes: [], types: [], ranges: [], widths: [],
    // column view
    hiddenKeys: new Set(), pinnedKeys: new Set(), maskedKeys: new Set(), orderKeys: [], typeOver: {},
    cols: [], allOrder: [], pos: [], nPinned: 0, pinLeft: [],
    // row view
    order: [], sorts: [], query: '', qRegex: false, qCase: false, qError: '',
    filters: [], filterMode: 'and',
    sel: null, selEnd: null, detailOpen: false,
    marks: { cells: {}, rows: {}, cols: {} },
    rules: [], compiled: [], compiledFilters: [], counts: {},
    paint: { on: false, erase: false, color: '#ffd54f', mode: 'cell' },
    exp: { format: 'csv', rows: 'view', cols: 'shown', protect: true },
    profile: { col: 0, scope: 'view' },
    // log mode
    layout: { cols: [], recordLen: 0, trim: true, skipEnd: 0 }, encoding: 'auto',
    layoutStructural: false, needAutoLayout: false, layoutWarn: [],
    log: null, levelRules: [], logFormat: 'auto', inferLevels: true, savedMode: null,
    lf: { off: new Set(), tpl: null, from: null, to: null, ctx: 0 }, follow: false,
    analysis: null, tpls: null, ctxMask: null, tl: null, tlAnchor: null, lvCounts: null, patternScope: 'issues',
    panel: null, loaded: false
  };

  const scroller = $('scroller');
  const grid = $('grid');
  const head = $('head');
  const body = $('body');
  const message = $('message');

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function formatBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
  }
  const fmtNum = (n) => (Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 6 }) : String(n));

  function measureCharWidth() {
    const cs = getComputedStyle(document.body);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `${cs.getPropertyValue('--vscode-editor-font-size') || '13px'} ${cs.getPropertyValue('--vscode-editor-font-family') || 'monospace'}`;
    const w = ctx.measureText('0').width;
    return w > 0 ? w : 8;
  }

  // `details` (optional) is text the person can copy into a bug report
  let diagText = '';
  function showMessage(text, details) {
    message.textContent = text;
    diagText = details || '';
    if (diagText) {
      const b = document.createElement('button');
      b.id = 'diagBtn';
      b.textContent = 'Copy diagnostics';
      b.title = 'Copies the structure of the file (column names, types, compression). It contains none of your data.';
      message.appendChild(document.createElement('br'));
      message.appendChild(b);
    }
    message.hidden = false;
  }
  message.addEventListener('click', (e) => {
    if (e.target.id !== 'diagBtn') return;
    copyText(diagText);
    flashBtn(e.target, 'Copied. Paste it into your message');
  });

  function flashBtn(el, text) {
    const old = el.dataset.label || el.textContent;
    el.dataset.label = old;
    el.textContent = text;
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.textContent = old), 1500);
  }

  const maskedCol = (c) => S.maskedKeys.has(S.keys[c]);

  // What a cell shows. Masked columns never reveal their values; numbers can get thousands separators.
  function disp(v, c) {
    if (v === '') return '';
    if (maskedCol(c)) return MASK;
    if (S.thousands && S.types[c] === 'num') return formatThousands(v);
    return v;
  }
  // What copy and export use: the real value, or [masked]
  const outVal = (v, c) => (maskedCol(c) ? (v === '' ? '' : MASK_TEXT) : v);

  /* ------------------------------------------------------------------ *
   * Saved state (kept per file by the extension)
   * ------------------------------------------------------------------ */

  function stateObject() {
    return {
      marks: S.marks,
      rules: S.rules,
      filters: S.filters,
      view: {
        hidden: Array.from(S.hiddenKeys), pinned: Array.from(S.pinnedKeys), masked: Array.from(S.maskedKeys),
        order: S.orderKeys, typeOver: S.typeOver
      },
      settings: {
        delimSel: S.delimSel, customDelim: S.customDelim, quote: S.quote,
        fixedCols: S.fixedCols, collapse: S.collapse, layout: S.layout, encoding: S.encoding,
        headerRows: S.headerRows, skipLines: S.skipLines, fillHeader: S.fillHeader,
        numMode: S.numMode, typeColors: S.typeColors, theme: S.theme, thousands: S.thousands,
        filterMode: S.filterMode, exp: S.exp,
        viewMode: S.mode === 'table' ? undefined : S.mode, levelRules: S.levelRules, logFormat: S.logFormat,
        inferLevels: S.inferLevels, lfCtx: S.lf.ctx
      }
    };
  }

  let saveTimer;
  function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => vscode.postMessage({ type: 'saveState', state: stateObject() }), 400);
  }
  // for changes that the extension must see before it reads the file again
  function saveStateNow() {
    clearTimeout(saveTimer);
    vscode.postMessage({ type: 'saveState', state: stateObject() });
  }

  function applySaved(saved) {
    if (!saved || typeof saved !== 'object') return;
    const st = saved.settings || {};
    if (typeof st.delimSel === 'string') S.delimSel = st.delimSel;
    if (typeof st.customDelim === 'string') S.customDelim = st.customDelim;
    if (typeof st.quote === 'string') S.quote = st.quote.slice(0, 1);
    if (typeof st.fixedCols === 'string') S.fixedCols = st.fixedCols;
    if (typeof st.encoding === 'string') S.encoding = st.encoding;
    if (st.layout && typeof st.layout === 'object') {
      const lay = normalizeLayout(st.layout);
      S.layout = { cols: lay.cols.slice(0, 2000), recordLen: lay.recordLen, trim: lay.trim, skipEnd: lay.skipEnd };
    }
    // the earlier "my columns" mode kept start positions in a box. Turn them into a layout.
    if (S.delimSel === 'fixedmanual') {
      S.delimSel = 'fixedlayout';
      if (!S.layout.cols.length && S.fixedCols) {
        S.layout.cols = parseStarts(S.fixedCols).map((st0, i, arr) => ({ name: '', start: st0 + 1, len: i + 1 < arr.length ? arr[i + 1] - st0 : 1000, dec: 0 }));
      }
    }
    if (typeof st.collapse === 'boolean') S.collapse = st.collapse;
    if (typeof st.hasHeader === 'boolean') S.headerRows = st.hasHeader ? 1 : 0; // older versions
    if (Number.isInteger(st.headerRows) && st.headerRows >= 0 && st.headerRows <= 5) S.headerRows = st.headerRows;
    if (Number.isInteger(st.skipLines) && st.skipLines >= 0 && st.skipLines <= 1000) S.skipLines = st.skipLines;
    if (typeof st.fillHeader === 'boolean') S.fillHeader = st.fillHeader;
    if (['plain', 'bars', 'heat'].includes(st.numMode)) S.numMode = st.numMode;
    if (typeof st.typeColors === 'boolean') S.typeColors = st.typeColors;
    if (typeof st.thousands === 'boolean') S.thousands = st.thousands;
    if (THEMES.some((t) => t.id === st.theme)) S.theme = st.theme;
    if (st.filterMode === 'or' || st.filterMode === 'and') S.filterMode = st.filterMode;
    if (st.viewMode === 'log' || st.viewMode === 'text') S.savedMode = st.viewMode;
    if (LG && typeof st.logFormat === 'string' && (st.logFormat === 'auto' || LG.FORMATS[st.logFormat])) S.logFormat = st.logFormat;
    if (typeof st.inferLevels === 'boolean') S.inferLevels = st.inferLevels;
    if ([0, 2, 5, 10].includes(st.lfCtx)) S.lf.ctx = st.lfCtx;
    if (LG && Array.isArray(st.levelRules)) {
      S.levelRules = st.levelRules.filter((r) => r && typeof r.text === 'string' && r.text && LG.levelCode(r.level)).slice(0, 40)
        .map((r) => ({ id: r.id || Date.now() + Math.random(), text: r.text.slice(0, 200), regex: !!r.regex, level: String(r.level).toUpperCase() }));
    }
    if (st.exp && typeof st.exp === 'object') {
      if (EXPORTS[st.exp.format]) S.exp.format = st.exp.format;
      if (['view', 'all'].includes(st.exp.rows)) S.exp.rows = st.exp.rows;
      if (['shown', 'all'].includes(st.exp.cols)) S.exp.cols = st.exp.cols;
      if (typeof st.exp.protect === 'boolean') S.exp.protect = st.exp.protect;
    }

    const m = saved.marks || {};
    const clean = (obj) => {
      const out = {};
      if (obj && typeof obj === 'object') for (const k of Object.keys(obj)) out[k] = safeColor(obj[k]);
      return out;
    };
    S.marks = { cells: clean(m.cells), rows: clean(m.rows), cols: clean(m.cols) };

    const keyOf = (r) => (typeof r.colKey === 'string' ? r.colKey : (Number.isInteger(r.col) && r.col >= 0 ? undefined : null));
    const legacy = (r) => (typeof r.colKey !== 'string' && Number.isInteger(r.col) && r.col >= 0 ? r.col : undefined);
    if (Array.isArray(saved.rules)) {
      S.rules = saved.rules.filter((r) => r && OP_LABEL[r.op]).map((r) => ({
        id: r.id || Date.now() + Math.random(), colKey: keyOf(r), legacyCol: legacy(r),
        op: r.op, value: String(r.value === undefined ? '' : r.value),
        color: safeColor(r.color), scope: r.scope === 'row' ? 'row' : 'cell'
      }));
    }
    if (Array.isArray(saved.filters)) {
      S.filters = saved.filters.filter((r) => r && OP_LABEL[r.op]).slice(0, 50).map((r) => ({
        id: r.id || Date.now() + Math.random(), colKey: typeof r.colKey === 'string' ? r.colKey : null,
        op: r.op, value: String(r.value === undefined ? '' : r.value)
      }));
    }

    const vw = saved.view || {};
    const strs = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string').slice(0, 5000) : []);
    S.hiddenKeys = new Set(strs(vw.hidden));
    S.pinnedKeys = new Set(strs(vw.pinned));
    S.maskedKeys = new Set(strs(vw.masked));
    S.orderKeys = strs(vw.order);
    S.typeOver = {};
    if (vw.typeOver && typeof vw.typeOver === 'object') {
      for (const k of Object.keys(vw.typeOver)) if (TYPE_NAME[vw.typeOver[k]]) S.typeOver[k] = vw.typeOver[k];
    }
  }

  /* ------------------------------------------------------------------ *
   * Rules and filters: resolving columns, counting duplicates
   * ------------------------------------------------------------------ */

  function getCounts(col) {
    if (!S.counts[col]) {
      const m = new Map();
      for (const r of S.rows) {
        const t = r[col].trim();
        if (t !== '') m.set(t, (m.get(t) || 0) + 1);
      }
      S.counts[col] = m;
    }
    return S.counts[col];
  }

  // Rules and filters remember their column by name, so they survive reordering and re-parsing
  function compileAll() {
    S.counts = {};
    for (const r of S.rules) {
      if (r.colKey === undefined) {
        r.colKey = r.legacyCol !== undefined && S.keys[r.legacyCol] !== undefined ? S.keys[r.legacyCol] : (r.legacyCol === undefined ? null : '\u0000');
      }
      delete r.legacyCol;
    }
    const compileOne = (o) => {
      const col = o.colKey === null || o.colKey === undefined ? -1 : (S.keyIndex.has(o.colKey) ? S.keyIndex.get(o.colKey) : -2);
      if (col === -2) return null;
      const r = compileRule(Object.assign({}, o, { col }));
      if (r.op === 'duplicate' || r.op === 'unique') {
        if (col < 0) return null;
        r.cnt = getCounts(col);
      }
      return r;
    };
    S.compiled = S.rules.map(compileOne).filter(Boolean);
    S.compiledFilters = S.filters.map(compileOne).filter(Boolean);
  }

  /* ------------------------------------------------------------------ *
   * Building the table
   * ------------------------------------------------------------------ */

  function build(keepScroll) {
    let given = null;
    S.log = null;
    if (S.mode === 'log') {
      const p = LG.parseLog(S.raw.replace(/^\uFEFF/, ''), { format: S.logFormat, infer: S.inferLevels });
      if (S.levelRules.length) LG.applyLevelRules(p, S.levelRules);
      S.log = p;
      S.analysis = null; S.tpls = null; S.tl = null; S.tlAnchor = null;
      S.lf.tpl = null; S.lf.from = null; S.lf.to = null;
      S.headers = p.columns.map((c) => c.label);
      S.headerLines = S.headers.map((h) => [h]);
      S.rows = p.rows;
      S.dataStart = 0;
      given = p.columns.map((c) => c.type);
      S.delim = 'log';
      countLevels();
    } else if (S.mode === 'table') {
      S.headers = S.tableData.headers;
      S.headerLines = S.headers.map((h) => [h]);
      S.rows = S.tableData.rows;
      S.dataStart = 0;
      given = S.tableData.types;
      S.delim = 'parquet';
    } else {
      const text = S.raw.replace(/^\uFEFF/, '');
      S.delim = S.delimSel === 'auto' ? detectDelimiter(text) : S.delimSel;
      if (S.needAutoLayout && S.delim === 'fixedlayout' && !S.layout.cols.length) autoLayout();
      S.needAutoLayout = false;
      const fixedLayout = S.delim === 'fixedlayout';
      // for a layout the lines to skip are raw lines, before they are cut into columns
      const all = fixedLayout
        ? parseFixedLayout(text, Object.assign({}, S.layout, { skip: S.skipLines }))
        : parseByMode(text, S.delim, { custom: S.customDelim, quote: S.quote, collapse: S.collapse, fixedCols: S.fixedCols });
      const t = splitTable(all, fixedLayout ? 0 : S.skipLines, S.headerRows, S.fillHeader);
      if (fixedLayout) {
        // a name you typed wins over the text of the header row
        normalizeLayout(S.layout).cols.forEach((c, i) => { if (c.name && i < t.headers.length) { t.headers[i] = c.name; t.headerLines[i] = [c.name]; } });
      }
      S.headers = t.headers;
      S.headerLines = t.headerLines;
      S.rows = t.rows;
      S.dataStart = t.dataStart;
    }
    const ncols = S.headers.length;
    S.keys = colKeys(S.headers);
    S.keyIndex = new Map(S.keys.map((k, i) => [k, i]));

    S.baseTypes = [];
    S.widths = [];
    const charW = measureCharWidth();
    const sample = S.rows.slice(0, 400);
    for (let c = 0; c < ncols; c++) {
      const values = sample.map((r) => r[c]);
      S.baseTypes.push(given && given[c] ? given[c] : inferType(values));
      let longest = 0;
      for (const v of values) if (v.length > longest) longest = v.length;
      const byData = Math.min(longest, 56) * charW + 28;
      const longestHead = Math.max(...S.headerLines[c].map((l) => l.length));
      const byHeader = longestHead * (charW * 0.95) + 96;
      S.widths.push(Math.round(Math.max(76, Math.min(440, Math.max(byData, byHeader)))));
    }
    S.types = S.baseTypes.map((t, c) => S.typeOver[S.keys[c]] || t);
    if (S.log) applyLogWidths();
    computeRanges();

    S.sorts = [];
    S.sel = null;
    S.selEnd = null;
    compileAll();
    computeView();
    fillColumnSelects();
    renderColumnList();
    renderRules();
    renderFilters();
    renderInfo();
    refreshOrder();
    renderHead();
    if (!keepScroll) scroller.scrollTop = 0;
    paint();
    updateStatus();
    updateMessage();
    renderDetail();
    renderProfileIfOpen();
    S.quality = null;
    if (S.panel === 'quality') renderQuality();
    if (S.panel === 'code') renderCode();
    if (isLayoutMode()) { renderLayoutPanel(S.layoutStructural); S.layoutStructural = false; }
  }

  function computeRanges() {
    S.ranges = S.types.map((t, c) => {
      if (t !== 'num') return null;
      let min = Infinity, max = -Infinity;
      for (const r of S.rows) {
        const v = r[c].trim();
        if (v === '') continue;
        const x = toNum(v);
        if (x < min) min = x;
        if (x > max) max = x;
      }
      return min <= max ? [min, max] : null;
    });
  }

  // Which columns are shown, in what order, and which are pinned
  function computeView() {
    const n = S.headers.length;
    const byKey = new Map(S.keys.map((k, i) => [k, i]));
    const seen = new Set();
    const order = [];
    for (const k of S.orderKeys) {
      const i = byKey.get(k);
      if (i !== undefined && !seen.has(i)) { order.push(i); seen.add(i); }
    }
    for (let i = 0; i < n; i++) if (!seen.has(i)) order.push(i);
    const shown = order.filter((i) => !S.hiddenKeys.has(S.keys[i]));
    const pinned = shown.filter((i) => S.pinnedKeys.has(S.keys[i]));
    const rest = shown.filter((i) => !S.pinnedKeys.has(S.keys[i]));
    S.allOrder = order;
    S.cols = pinned.concat(rest);
    S.nPinned = pinned.length;
    S.pos = new Array(n).fill(-1);
    S.cols.forEach((c, p) => { S.pos[c] = p; });
    computePinLeft();
  }

  function computePinLeft() {
    S.pinLeft = [];
    let left = RN_W;
    for (let p = 0; p < S.nPinned; p++) {
      const c = S.cols[p];
      S.pinLeft[c] = left;
      left += S.widths[c];
    }
  }

  const sameOrder = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  /* ------------------------------------------------------------------ *
   * Which rows are shown, and in what order
   * ------------------------------------------------------------------ */

  function refreshOrder() {
    const t0 = performance.now();
    S.qError = '';
    const q = S.qRegex ? S.query : S.query.trim();
    let matcher = null;
    if (q !== '') {
      if (S.qRegex) {
        const r = safeRegex(q, S.qCase ? '' : 'i');
        if (r.error) S.qError = r.error;
        else matcher = (s) => r.re.test(s);
      } else if (S.qCase) matcher = (s) => s.includes(q);
      else { const ql = q.toLowerCase(); matcher = (s) => s.toLowerCase().includes(ql); }
    }
    // the filter box only looks at columns you can see, and never at masked ones
    const searchCols = S.cols.filter((c) => !maskedCol(c));
    const filters = S.compiledFilters;
    const useAnd = S.filterMode === 'and';
    const test = (f, row) => (f.col === -1
      ? row.some((v, c) => !maskedCol(c) && ruleTest(f, v))
      : ruleTest(f, row[f.col], f.cnt));

    const n = S.rows.length;
    let idx = [];
    let aborted = false;
    const lg = S.log, lf = S.lf;
    if (lg && lf.tpl !== null) ensureTemplates();
    const logFiltering = !!lg && (lf.off.size > 0 || lf.tpl !== null || lf.from !== null || lf.to !== null);
    const matched = lg && lf.ctx > 0 ? new Uint8Array(n) : null;
    S.ctxMask = null;
    for (let i = 0; i < n; i++) {
      const row = S.rows[i];
      if (logFiltering) {
        if (lf.off.has(lg.lv[i])) continue;
        if (lf.tpl !== null && S.tpls.ids[i] !== lf.tpl) continue;
        if (lf.from !== null && !(lg.t[i] >= lf.from)) continue;
        if (lf.to !== null && !(lg.t[i] <= lf.to)) continue;
      }
      if (matcher) {
        let hit = false;
        for (let k = 0; k < searchCols.length; k++) if (matcher(row[searchCols[k]])) { hit = true; break; }
        if (!hit) continue;
      }
      if (filters.length) {
        let ok = useAnd;
        for (const f of filters) {
          const m = test(f, row);
          if (useAnd && !m) { ok = false; break; }
          if (!useAnd && m) { ok = true; break; }
        }
        if (!ok) continue;
      }
      idx.push(i);
      if (matched) matched[i] = 1;
      if ((i & 2047) === 0 && performance.now() - t0 > 3000) { aborted = true; break; }
    }
    // like grep -C: also show the entries around each match, dimmed
    if (matched && !aborted && idx.length && idx.length < n && (matcher || filters.length || logFiltering)) {
      const keep = new Uint8Array(n);
      const N = lf.ctx;
      for (const i of idx) for (let k = Math.max(0, i - N); k <= Math.min(n - 1, i + N); k++) keep[k] = 1;
      idx = [];
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (keep[i]) { idx.push(i); if (!matched[i]) mask[i] = 1; }
      S.ctxMask = mask;
    }
    if (aborted) {
      S.qError = 'The filter was taking too long and was stopped';
      idx = Array.from({ length: n }, (_, i) => i);
    }

    if (S.sorts.length) {
      const specs = S.sorts.map(({ col, dir }) => ({ dir, type: S.types[col], col, keys: new Map() }));
      for (const sp of specs) {
        for (const i of idx) {
          const v = S.rows[i][sp.col].trim();
          let k = v === '' ? null : sortKey(v, sp.type);
          if (typeof k === 'number' && Number.isNaN(k)) k = null;
          sp.keys.set(i, k);
        }
      }
      idx.sort((a, b) => {
        for (const sp of specs) {
          const ka = sp.keys.get(a), kb = sp.keys.get(b);
          if (ka === null && kb === null) continue;
          if (ka === null) return 1; // empty values always sort last
          if (kb === null) return -1;
          const d = compareKeys(ka, kb);
          if (d) return sp.dir * d;
        }
        return 0;
      });
    }
    S.order = idx;
    $('q').classList.toggle('bad', !!S.qError);
    $('q').title = S.qError || 'Searches the columns that are shown';
  }

  function applyWidths() {
    computePinLeft();
    const total = RN_W + S.cols.reduce((a, c) => a + S.widths[c], 0);
    grid.style.setProperty('--cols', RN_W + 'px ' + S.cols.map((c) => S.widths[c] + 'px').join(' '));
    grid.style.setProperty('--total', total + 'px');
    head.querySelectorAll('.h.pin').forEach((h) => { h.style.left = S.pinLeft[+h.dataset.c] + 'px'; });
  }

  /* ------------------------------------------------------------------ *
   * Drawing the table
   * ------------------------------------------------------------------ */

  function renderHead() {
    applyWidths();
    const lineCount = Math.min(4, Math.max(1, ...S.cols.map((c) => S.headerLines[c].length)));
    grid.style.setProperty('--hlines', lineCount);
    let html = '<div class="rn corner"></div>';
    S.cols.forEach((c, p) => {
      const si = S.sorts.findIndex((s) => s.col === c);
      const sorted = si >= 0;
      const arrow = sorted ? (S.sorts[si].dir === 1 ? '\u25B2' : '\u25BC') + (S.sorts.length > 1 ? `<sup>${si + 1}</sup>` : '') : '';
      const mk = S.marks.cols[c];
      const pin = p < S.nPinned;
      const lines = S.headerLines[c].slice(-4);
      const nameHtml = lines.length > 1
        ? `<span class="name multi">${lines.slice(0, -1).map((l) => `<small>${esc(l)}</small>`).join('')}<span>${esc(lines[lines.length - 1])}</span></span>`
        : `<span class="name">${esc(lines[0])}</span>`;
      const style = (mk ? `--mk:${mk};` : '') + (pin ? `left:${S.pinLeft[c]}px;` : '');
      html +=
        `<div class="h t-${S.types[c]} hue-${c % 8}${sorted ? ' sorted' : ''}${mk ? ' mk' : ''}${pin ? ' pin' : ''}${maskedCol(c) ? ' masked' : ''}" data-c="${c}" title="${esc(S.headers[c])}"${style ? ` style="${style}"` : ''}>` +
        `<span class="tag">${TYPE_LABEL[S.types[c]]}</span>` +
        nameHtml +
        `<span class="arrow">${arrow}</span>` +
        `<i class="grip" data-c="${c}"></i></div>`;
    });
    head.innerHTML = html;
  }

  let rafPending = false;
  function schedulePaint() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; paint(); });
  }

  function selRect() {
    if (!S.sel) return null;
    const a = S.sel, b = S.selEnd || S.sel;
    return {
      r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r),
      p1: Math.min(S.pos[a.c], S.pos[b.c]), p2: Math.max(S.pos[a.c], S.pos[b.c])
    };
  }

  function paint() {
    const H = S.rowH;
    const headH = head.offsetHeight || H + 4;
    const total = S.order.length;
    body.style.height = total * H + 'px';

    const top = scroller.scrollTop;
    const viewH = scroller.clientHeight;
    const start = Math.max(0, Math.floor((top - headH) / H) - 12);
    const end = Math.min(total, Math.ceil((top + viewH) / H) + 12);

    const off = S.dataStart;
    const cellRules = S.compiled.filter((r) => r.scope === 'cell');
    const rowRules = S.compiled.filter((r) => r.scope === 'row');
    const bars = S.numMode === 'bars';
    const heat = S.numMode === 'heat';
    const cols = S.cols;
    const sortedCols = new Set(S.sorts.map((s) => s.col));
    const multi = !!S.selEnd;
    const rect = selRect();
    const lg = S.log;
    const hl = lg ? highlighter() : null;

    let html = '';
    for (let i = start; i < end; i++) {
      const rowIdx = S.order[i];
      const row = S.rows[rowIdx];
      const abs = rowIdx + off;
      const selRow = S.sel && !multi && S.sel.r === i;

      const rowManual = S.marks.rows[abs] || null;
      let rowRule = null;
      for (const r of rowRules) {
        const hit = r.col === -1 ? row.some((v) => ruleTest(r, v)) : ruleTest(r, row[r.col], r.cnt);
        if (hit) { rowRule = r.color; break; }
      }
      const rowColor = rowManual || rowRule;

      const lvc = lg ? ' lv-' + (LG.LEVEL_NAMES[lg.lv[rowIdx]] || 'none').toLowerCase() : '';
      const dim = S.ctxMask && S.ctxMask[rowIdx] ? ' ctxrow' : '';
      html += `<div class="row${i % 2 ? ' odd' : ''}${selRow ? ' selrow' : ''}${lvc}${dim}" style="top:${i * H}px">`;
      html += `<div class="rn${rowColor ? ' mk' : ''}" data-r="${i}"${rowColor ? ` style="--mk:${rowColor}"` : ''}>${rowIdx + 1}</div>`;

      for (let p = 0; p < cols.length; p++) {
        const c = cols[p];
        const v = row[c];
        const t = S.types[c];
        const masked = maskedCol(c);
        let cls = 'c t-' + t;
        let style = '';
        const numVal = !masked && t === 'num' && v.trim() !== '';

        if (v === '') cls += ' nil';
        if (sortedCols.has(c)) cls += ' scol';
        if (S.sel && S.sel.r === i && S.sel.c === c) cls += ' sel';
        if (multi && rect && i >= rect.r1 && i <= rect.r2 && p >= rect.p1 && p <= rect.p2) cls += ' insel';
        if (numVal && toNum(v) < 0) cls += ' neg';
        if (!masked && t === 'bool') cls += YES_RE.test(v.trim()) ? ' yes' : ' no';

        // Manual marks win over rules: cell, then row, then column, then rule colors
        let mk = S.marks.cells[abs + ':' + c], mp = 46;
        if (!mk && rowManual) { mk = rowManual; mp = 30; }
        if (!mk && S.marks.cols[c]) { mk = S.marks.cols[c]; mp = 24; }
        if (!mk) {
          for (const r of cellRules) {
            if ((r.col === -1 || r.col === c) && ruleTest(r, v, r.cnt)) { mk = r.color; mp = 40; break; }
          }
        }
        if (!mk && rowRule) { mk = rowRule; mp = 26; }
        if (mk) { cls += ' mk'; style += `--mk:${mk};--mp:${mp}%;`; }

        if (p < S.nPinned) { cls += ' pin'; style += `left:${S.pinLeft[c]}px;`; }

        const numX = numVal && S.ranges[c] ? toNum(v) : NaN;
        if (!Number.isNaN(numX) && (bars || heat)) {
          const [min, max] = S.ranges[c];
          const pct = max === min ? 100 : ((numX - min) / (max - min)) * 100;
          if (bars) { cls += ' bar'; style += `--bar:${Math.max(2, pct).toFixed(1)}%;`; }
          else { cls += ' heat'; style += `--hp:${(6 + pct * 0.52).toFixed(0)}%;`; }
        } else if (S.theme === 'rainbow') {
          cls += ' hue-' + (c % 8);
        }

        const tip = !masked && v.length > 28 ? ` title="${esc(v.length > 400 ? v.slice(0, 400) + '\u2026' : v)}"` : '';
        html += `<div class="${cls}" data-r="${i}" data-c="${c}"${style ? ` style="${style}"` : ''}${tip}>${lg ? logCell(v, c, rowIdx, hl) : esc(disp(v, c))}</div>`;
      }
      html += '</div>';
    }
    body.innerHTML = html;
  }

  function delimLabel() {
    if (S.mode === 'table') return S.meta && S.meta.format ? S.meta.format + ' file' : 'table file';
    if (S.mode === 'log' && S.log) return S.log.formatLabel;
    if (S.delim === 'custom') {
      const d = unescapeDelim(S.customDelim);
      return d ? 'custom delimiter ' + JSON.stringify(d) : 'custom delimiter (type one in Source)';
    }
    return DELIM_LABEL[S.delim] || S.delim;
  }

  function updateStatus() {
    const shown = S.order.length.toLocaleString();
    const all = S.rows.length.toLocaleString();
    const filtered = S.order.length !== S.rows.length;
    let rows = filtered ? `${shown} of ${all} rows` : `${all} rows`;
    if (S.meta && S.meta.truncated) rows = (filtered ? `${shown} of ` : '') + `first ${all} of ${S.meta.numRows.toLocaleString()} rows`;
    const sort = S.sorts.length
      ? 'sorted by ' + S.sorts.map((s) => `${S.headers[s.col]} ${s.dir === 1 ? '\u2191' : '\u2193'}`).join(', then ')
      : '';
    const nMarks = Object.keys(S.marks.cells).length + Object.keys(S.marks.rows).length + Object.keys(S.marks.cols).length;
    const nCols = S.cols.length === S.headers.length ? `${S.headers.length} columns` : `${S.cols.length} of ${S.headers.length} columns`;
    $('status').innerHTML =
      `<span>${esc(S.name)}</span><span>${rows}</span><span>${nCols}</span>` +
      `<span>${esc(delimLabel())}</span><span>${formatBytes(S.size)}</span>` +
      (S.partial ? `<span class="warn">showing the ${S.partial.from === 'end' ? 'last' : 'first'} ${formatBytes(S.partial.shown)} of ${formatBytes(S.partial.total)}</span>` : '') +
      (S.log && S.log.totalLines !== S.log.count ? `<span>${S.log.totalLines.toLocaleString()} lines</span>` : '') +
      (sort ? `<span>${esc(sort)}</span>` : '') +
      (nMarks ? `<span>${nMarks} marked</span>` : '') +
      (S.rules.length ? `<span>${S.rules.length} highlight rule${S.rules.length > 1 ? 's' : ''}</span>` : '') +
      (S.meta && S.meta.errors.length ? `<span class="warn">${S.meta.errors.length} column${S.meta.errors.length > 1 ? 's' : ''} could not be read (see File info)</span>` : '');
    if (S.mode === 'log') { renderLogBar(); renderTimeline(); }
  }

  function updateMessage() {
    if (isLayoutMode() && !S.layout.cols.length) {
      showMessage('This layout has no columns yet. Open the Source tab and click Detect columns, paste a layout, or click in the ruler.');
      return;
    }
    if (!S.rows.length) {
      showMessage(S.mode === 'table'
        ? 'This Parquet file has no rows.'
        : 'There are no data rows to show. Try fewer header rows, a different delimiter, or fewer skipped lines.');
    } else if (!S.cols.length) {
      showMessage('Every column is hidden. Open the Columns tab and tick the ones you want to see.');
    } else if (!S.order.length) {
      showMessage(S.qError || 'No rows match the current filters. Clear the filter box and the Filter tab to see every row.');
    } else message.hidden = true;
  }

  /* ------------------------------------------------------------------ *
   * Panels: file info, columns, filters, rules, profile, row details
   * ------------------------------------------------------------------ */

  function renderInfo() {
    const box = $('infoBody');
    if (S.mode !== 'table' || !S.meta) { box.innerHTML = ''; return; }
    const m = S.meta;
    if (m.json) {
      const jf = [['Format', m.format], ['Records', m.numRows.toLocaleString() + (m.truncated ? ` (showing the first ${m.shownRows.toLocaleString()})` : '')],
        ['Columns', S.headers.length], ['Nested columns', m.nestedColumns], ['Mostly empty columns', m.sparseColumns], ['Size', formatBytes(S.size)]];
      box.innerHTML = '<div class="facts">' + jf.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') + '</div>' +
        '<p class="hint">Nested objects are shown as <b>parent.child</b> columns and arrays as JSON text. The Code tab turns them back into structs.</p>' +
        (m.badLines ? `<p class="warn">${m.badLines.toLocaleString()} lines are not valid JSON and were skipped.</p>` : '');
      return;
    }
    const facts = [
      ['Rows', m.numRows.toLocaleString() + (m.truncated ? ` (showing the first ${m.shownRows.toLocaleString()})` : '')],
      ['Columns', S.headers.length], ['Row groups', m.rowGroups], ['Size', formatBytes(S.size)],
      ['Written by', m.createdBy || 'unknown']
    ];
    let html = '<div class="facts">' + facts.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') + '</div>';
    if (m.cellLimited) html += '<p class="hint">This file is wide, so only the first rows are loaded to keep VS Code from running out of memory.</p>';
    else if (m.truncated) html += '<p class="hint">Only the first rows are loaded to keep VS Code fast. Raise <b>flatTable.parquetMaxRows</b> in Settings to load more.</p>';
    m.errors.forEach((er) => { html += `<p class="warn">Column <b>${esc(er.column)}</b> could not be read: ${esc(er.message)}</p>`; });
    html += '<table class="schema"><thead><tr><th>Column</th><th>Type</th><th>Logical type</th><th>Nullable</th><th>Compression</th><th>Encodings</th></tr></thead><tbody>';
    m.columns.forEach((c) => {
      html += `<tr><td>${esc(c.name)}</td><td>${esc(c.physical)}${c.repeated ? ' (list)' : ''}</td><td>${esc(c.logical || '')}</td>` +
        `<td>${c.required ? 'no' : 'yes'}</td><td>${esc(c.compression)}</td><td>${esc(c.encodings)}</td></tr>`;
    });
    html += '</tbody></table>';
    const advice = Q.parquetAdvice(m, { facts: Q.scan(qualityCtx(20000)) });
    if (advice.length) html += '<div class="qlist"><div class="topttl">Layout advice</div>' + advice.map(findingHtml).join('') + '</div>';
    box.innerHTML = html;
  }

  function fillColumnSelects() {
    const opts = S.headers.map((h, i) => `<option value="${i}">${esc(h)}</option>`).join('');
    const keep = (id, html, any) => {
      const sel = $(id);
      const prev = sel.value;
      sel.innerHTML = (any ? '<option value="-1">Any column</option>' : '') + html;
      if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
    };
    keep('ruleCol', opts, true);
    keep('fCol', opts, true);
    keep('profCol', opts, false);
    S.profile.col = Math.max(0, Math.min(S.profile.col, S.headers.length - 1));
    $('profCol').value = String(S.profile.col);
  }

  function renderColumnList() {
    const find = $('colFind').value.trim().toLowerCase();
    const n = S.headers.length;
    $('colCount').textContent = `${S.cols.length} of ${n} shown`;
    const tab = document.querySelector('.tab[data-panel=columns]');
    tab.textContent = 'Columns' + (S.cols.length < n ? ` (${S.cols.length}/${n})` : '');

    let html = '';
    let rendered = 0;
    S.allOrder.forEach((c, pos) => {
      if (find && !S.headers[c].toLowerCase().includes(find)) return;
      if (rendered++ >= 1000) return;
      const key = S.keys[c];
      const hidden = S.hiddenKeys.has(key);
      html += `<div class="crow${hidden ? ' off' : ''}" data-c="${c}">` +
        `<label class="cshow"><input type="checkbox" data-act="show"${hidden ? '' : ' checked'} aria-label="Show ${esc(S.headers[c])}"><span class="cname" title="${esc(S.headers[c])}">${esc(S.headers[c])}</span></label>` +
        `<select data-act="type" aria-label="Type of ${esc(S.headers[c])}">${Object.keys(TYPE_NAME).map((t) => `<option value="${t}"${S.types[c] === t ? ' selected' : ''}>${TYPE_NAME[t]}</option>`).join('')}</select>` +
        `<button data-act="up" title="Move left"${pos === 0 ? ' disabled' : ''}>\u25B2</button>` +
        `<button data-act="down" title="Move right"${pos === n - 1 ? ' disabled' : ''}>\u25BC</button>` +
        `<button data-act="pin" aria-pressed="${S.pinnedKeys.has(key)}" title="Keep this column in view while scrolling sideways">Pin</button>` +
        `<button data-act="mask" aria-pressed="${S.maskedKeys.has(key)}" title="Hide this column's values, handy when sharing your screen">Mask</button></div>`;
    });
    if (!html) html = '<p class="hint">No column matches.</p>';
    if (rendered > 1000) html += '<p class="hint">Showing the first 1,000 matches. Type in the box to narrow the list.</p>';
    $('colList').innerHTML = html;
  }

  // Called after anything that changes which columns are shown or how they are ordered
  function columnsChanged() {
    S.sorts = S.sorts.filter((s) => !S.hiddenKeys.has(S.keys[s.col]));
    computeView();
    if (S.sel && S.pos[S.sel.c] < 0) { S.sel = null; S.selEnd = null; }
    if (S.selEnd && S.pos[S.selEnd.c] < 0) S.selEnd = null;
    const prev = S.order;
    refreshOrder();
    if (!sameOrder(prev, S.order)) { S.sel = null; S.selEnd = null; }
    renderHead();
    paint();
    updateStatus();
    updateMessage();
    renderColumnList();
    renderDetail();
    renderProfileIfOpen();
    saveState();
  }

  function setHidden(c, hide) {
    const key = S.keys[c];
    if (hide) S.hiddenKeys.add(key); else S.hiddenKeys.delete(key);
  }
  function toggleSet(set, c, force) {
    const key = S.keys[c];
    const on = force === undefined ? !set.has(key) : force;
    if (on) set.add(key); else set.delete(key);
  }
  function moveCol(c, dir) {
    const order = S.allOrder.slice();
    const i = order.indexOf(c), j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    S.orderKeys = order.map((x) => S.keys[x]);
    columnsChanged();
  }
  function setType(c, t) {
    const key = S.keys[c];
    if (t === S.baseTypes[c]) delete S.typeOver[key]; else S.typeOver[key] = t;
    S.types[c] = t;
    computeRanges();
    refreshOrder();
    renderHead();
    paint();
    renderColumnList();
    renderProfileIfOpen();
    saveState();
  }

  const noValueOp = (op) => op === 'empty' || op === 'notempty' || op === 'duplicate' || op === 'unique';

  function renderFilters() {
    const list = $('fList');
    $('fMode').value = S.filterMode;
    if (!S.filters.length) {
      list.innerHTML = '<p class="hint">No filters yet. A filter keeps only the rows that match, for example "amount is greater than 1000". Add several to narrow things down.</p>';
    } else {
      list.innerHTML = S.filters.map((f) => {
        const col = f.colKey === null ? 'any column' : f.colKey;
        const val = noValueOp(f.op) ? '' : ` "${esc(f.value)}"`;
        return `<div class="rule"><span class="fchip"><b>${esc(col)}</b> ${OP_LABEL[f.op]}${val}</span>` +
          `<button class="x" data-id="${f.id}" title="Remove filter" aria-label="Remove filter">\u00D7</button></div>`;
      }).join('');
    }
    const tab = document.querySelector('.tab[data-panel=filter]');
    tab.textContent = 'Filter' + (S.filters.length ? ` (${S.filters.length})` : '');
  }

  function filtersChanged() {
    compileAll();
    refreshOrder();
    S.sel = null; S.selEnd = null;
    scroller.scrollTop = 0;
    paint();
    updateStatus();
    updateMessage();
    renderFilters();
    renderRules();
    renderDetail();
    renderProfileIfOpen();
    saveState();
  }

  function addFilter(colIdx, op, value) {
    S.filters.push({ id: Date.now() + Math.random(), colKey: colIdx < 0 ? null : S.keys[colIdx], op, value });
    filtersChanged();
  }

  function renderRules() {
    const list = $('ruleList');
    if (!S.rules.length) {
      list.innerHTML = '<p class="hint">No rules yet. A rule colors every cell or row that matches, such as amount greater than 1000.</p>';
      return;
    }
    list.innerHTML = S.rules.map((r) => {
      const col = r.colKey === null || r.colKey === undefined ? 'any column' : r.colKey;
      const val = noValueOp(r.op) ? '' : ` "${esc(r.value)}"`;
      return `<div class="rule"><i class="dot" style="background:${r.color}"></i>` +
        `<span>Color the ${r.scope} when <b>${esc(col)}</b> ${OP_LABEL[r.op]}${val}</span>` +
        `<button class="x" data-id="${r.id}" title="Delete rule" aria-label="Delete rule">\u00D7</button></div>`;
    }).join('');
  }

  function rulesChanged() {
    compileAll();
    renderRules();
    paint();
    updateStatus();
    saveState();
  }

  /* ---- column profile ---- */

  function renderProfileIfOpen() { if (S.panel === 'profile') renderProfile(); }

  function renderProfile() {
    const box = $('profBody');
    if (!S.headers.length) { box.innerHTML = ''; return; }
    const c = S.profile.col;
    if (maskedCol(c)) { box.innerHTML = '<p class="hint">This column is masked, so its values are not shown or summarized.</p>'; return; }
    const vals = S.profile.scope === 'all' ? S.rows.map((r) => r[c]) : S.order.map((i) => S.rows[i][c]);
    const st = columnStats(vals, S.types[c]);
    const fact = (k, v) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`;
    let html = '<div class="facts">' +
      fact('Rows', st.total.toLocaleString()) + fact('Filled', st.filled.toLocaleString()) +
      fact('Empty', st.empty.toLocaleString()) + fact('Different values', st.distinct.toLocaleString());
    if (st.num) {
      html += fact('Smallest', fmtNum(st.num.min)) + fact('Largest', fmtNum(st.num.max)) + fact('Average', fmtNum(st.num.mean)) +
        fact('Median', fmtNum(st.num.median)) + fact('Total', fmtNum(st.num.sum));
    } else if (st.dateMin) {
      html += fact('Earliest', st.dateMin) + fact('Latest', st.dateMax);
    } else if (st.filled) {
      html += fact('Shortest', st.minLen + ' characters') + fact('Longest', st.maxLen + ' characters');
    }
    html += '</div>';
    if (st.hist) {
      const mx = Math.max(...st.hist);
      html += '<div class="hist" role="img" aria-label="Distribution of values">' +
        st.hist.map((n, i) => `<i style="height:${Math.max(3, (n / mx) * 100).toFixed(0)}%" title="${n.toLocaleString()} rows"></i>`).join('') +
        `</div><div class="histaxis"><span>${esc(fmtNum(st.num.min))}</span><span>${esc(fmtNum(st.num.max))}</span></div>`;
    }
    if (st.top.length) {
      const mx = st.top[0].n;
      html += '<div class="topvals"><div class="topttl">Most common values. Click one to filter the table to it.</div>' +
        st.top.map((t) =>
          `<button class="topv" data-v="${esc(t.value)}" title="Show only rows with this value">` +
          `<span class="bar" style="width:${((t.n / mx) * 100).toFixed(1)}%"></span>` +
          `<span class="t">${esc(t.value.length > 60 ? t.value.slice(0, 60) + '\u2026' : t.value)}</span>` +
          `<span class="n">${t.n.toLocaleString()} (${((t.n / st.filled) * 100).toFixed(1)}%)</span></button>`).join('') + '</div>';
    }
    box.innerHTML = html;
  }

  /* ---- data quality ---- */

  const QUALITY_ROWS = 200000;
  function qualityCtx(limit) {
    const rows = S.rows.length > limit ? S.rows.slice(0, limit) : S.rows;
    const skip = new Set(S.headers.map((_, c) => c).filter((c) => maskedCol(c)));
    return { headers: S.headers, types: S.types, rows, meta: S.meta, delim: S.delim, headerRows: S.headerRows, name: S.name, skip };
  }
  const SEV_LABEL = { high: 'High', medium: 'Medium', low: 'Low' };
  function findingHtml(f) {
    return `<div class="qitem sev-${f.severity}${f.col >= 0 ? ' clickable' : ''}" data-col="${f.col}">` +
      `<span class="qsev">${SEV_LABEL[f.severity]}</span>` +
      `<div class="qtext"><div class="qtitle">${f.column !== null && f.column !== undefined ? `<b>${esc(f.column)}</b>: ` : ''}${esc(f.title)} <span class="qcode">${esc(f.code)}</span></div>` +
      `<div class="qdetail">${esc(f.detail)}</div><div class="qfix">${esc(f.fix)}</div></div></div>`;
  }
  function renderQuality() {
    const box = $('qBody');
    if (!S.headers.length || S.mode === 'log') { box.innerHTML = ''; $('qScore').textContent = ''; return; }
    if (!S.quality) S.quality = Q.checks(qualityCtx(QUALITY_ROWS));
    const r = S.quality;
    const cls = r.score >= 90 ? 'good' : r.score >= 70 ? 'ok' : r.score >= 50 ? 'poor' : 'bad';
    $('qScore').className = 'qscore ' + cls;
    $('qScore').innerHTML = `<b>${r.score}</b><span>quality score</span>`;
    const counts = ['high', 'medium', 'low'].map((s) => [s, r.findings.filter((f) => f.severity === s).length]).filter(([, n]) => n);
    let html = `<p class="hint">${r.findings.length ? counts.map(([s, n]) => `${n} ${SEV_LABEL[s].toLowerCase()}`).join(', ') : 'No problems found'} in ${S.headers.length} columns and ${Math.min(S.rows.length, QUALITY_ROWS).toLocaleString()} rows${S.rows.length > QUALITY_ROWS ? ` (the first ${QUALITY_ROWS.toLocaleString()} rows were checked)` : ''}.</p>`;
    html += '<div class="qlist">' + r.findings.map(findingHtml).join('') + '</div>';
    box.innerHTML = html;
  }
  $('qRun').addEventListener('click', () => { S.quality = null; renderQuality(); });
  $('qBody').addEventListener('click', (e) => {
    const it = e.target.closest('.qitem.clickable');
    if (!it) return;
    S.profile.col = +it.dataset.col;
    $('profCol').value = String(S.profile.col);
    showPanel('profile');
  });

  /* ---- code generation ---- */

  if (Q) $('codeKind').innerHTML = Q.KINDS.map(([k, label]) => `<option value="${k}">${esc(label)}</option>`).join('');
  function currentCode() {
    try {
      return Q.generate($('codeKind').value, qualityCtx(20000), { table: $('codeTable').value.trim(), location: $('codeLoc').value.trim() });
    } catch (e) { return { language: 'sql', content: '-- ' + e.message }; }
  }
  function renderCode() {
    if (!S.headers.length || S.mode === 'log') { $('codeOut').textContent = ''; return; }
    $('codeOut').textContent = currentCode().content;
  }
  ['codeKind', 'codeTable', 'codeLoc'].forEach((id) => $(id).addEventListener(id === 'codeKind' ? 'change' : 'input', renderCode));
  $('codeCopy').addEventListener('click', (e) => { copyText(currentCode().content); flashBtn(e.currentTarget, 'Copied'); });
  $('codeOpen').addEventListener('click', () => { const c = currentCode(); vscode.postMessage({ type: 'openCode', language: c.language, content: c.content }); });

  /* ---- row details ---- */

  function prettyValue(v) {
    const t = v.trim();
    if ((t[0] === '[' || t[0] === '{') && t.length > 1) {
      try { return JSON.stringify(JSON.parse(t), null, 2); } catch (e) { /* not JSON */ }
    }
    return v;
  }

  function currentRowObject() {
    if (!S.sel) return null;
    const rowIdx = S.order[S.sel.r];
    if (rowIdx === undefined) return null;
    const row = S.rows[rowIdx];
    const o = {};
    S.headers.forEach((h, c) => { o[S.keys[c]] = outVal(row[c], c); });
    return { rowIdx, row, obj: o };
  }

  function renderDetail() {
    const pane = $('detail');
    pane.hidden = !S.detailOpen;
    $('detailBtn').setAttribute('aria-pressed', S.detailOpen ? 'true' : 'false');
    if (!S.detailOpen) return;
    const cur = currentRowObject();
    $('dMsg').hidden = !S.log;
    if (S.log && cur) { $('dTitle').textContent = 'Entry ' + (cur.rowIdx + 1); $('dBody').innerHTML = logDetailHtml(cur.rowIdx); return; }
    if (!cur) { $('dTitle').textContent = 'Row details'; $('dBody').innerHTML = '<p class="hint">Click a cell to see its whole row here. Press Enter to show or hide this panel.</p>'; return; }
    $('dTitle').textContent = 'Row ' + (cur.rowIdx + 1);
    $('dBody').innerHTML = S.headers.map((h, c) => {
      const v = cur.row[c];
      const hidden = S.hiddenKeys.has(S.keys[c]);
      const val = v === '' ? '<span class="nil">empty</span>' : esc(maskedCol(c) ? MASK : prettyValue(v));
      return `<div class="fld${hidden ? ' dim' : ''}"><div class="k">${esc(h)}${hidden ? ' <em>(hidden column)</em>' : ''}</div><div class="v">${val}</div></div>`;
    }).join('');
  }

  /* ------------------------------------------------------------------ *
   * Selection, clipboard, scrolling
   * ------------------------------------------------------------------ */

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }

  function selectionRows() {
    const rect = selRect();
    if (!rect) return null;
    const cols = S.cols.slice(rect.p1, rect.p2 + 1);
    const rows = [];
    for (let r = rect.r1; r <= rect.r2; r++) {
      const row = S.rows[S.order[r]];
      rows.push(cols.map((c) => outVal(row[c], c)));
    }
    return rows;
  }

  function copySelection() {
    const rows = selectionRows();
    if (!rows) return false;
    if (rows.length === 1 && rows[0].length === 1) copyText(rows[0][0]);
    else copyText(toDelimited(null, rows, '\t', false));
    return true;
  }

  function ensureVisible() {
    if (!S.sel) return;
    const cur = S.selEnd || S.sel;
    const H = S.rowH;
    const headH = head.offsetHeight;
    const y = cur.r * H + headH;
    if (y < scroller.scrollTop + headH) scroller.scrollTop = y - headH;
    else if (y + H > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = y + H - scroller.clientHeight;

    const p = S.pos[cur.c];
    if (p >= S.nPinned) {
      let left = RN_W;
      for (let k = 0; k < p; k++) left += S.widths[S.cols[k]];
      const w = S.widths[cur.c];
      const last = S.nPinned ? S.cols[S.nPinned - 1] : null;
      const pinW = last === null ? RN_W : S.pinLeft[last] + S.widths[last];
      if (left < scroller.scrollLeft + pinW) scroller.scrollLeft = left - pinW;
      else if (left + w > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = left + w - scroller.clientWidth;
    }
  }

  function gotoRow(n) {
    const rowIdx = n - 1;
    if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx >= S.rows.length) return 'There is no row ' + n;
    const pos = S.order.indexOf(rowIdx);
    if (pos < 0) return `Row ${n} is hidden by the current filters`;
    if (!S.cols.length) return 'Every column is hidden';
    S.sel = { r: pos, c: S.cols[0] };
    S.selEnd = null;
    ensureVisible();
    paint();
    renderDetail();
    return '';
  }

  /* ------------------------------------------------------------------ *
   * Marking
   * ------------------------------------------------------------------ */

  function toggleMark(bucket, key) {
    if (S.paint.erase) delete bucket[key];
    else if (bucket[key] === S.paint.color) delete bucket[key];
    else bucket[key] = S.paint.color;
  }

  function applyMark(r, c) {
    const rowIdx = S.order[r];
    if (rowIdx === undefined) return;
    const abs = rowIdx + S.dataStart;
    const mode = S.paint.mode;
    if (mode === 'cell') { if (c < 0) return; toggleMark(S.marks.cells, abs + ':' + c); }
    else if (mode === 'row') toggleMark(S.marks.rows, abs);
    else { if (c < 0) return; toggleMark(S.marks.cols, c); renderHead(); }
    paint();
    updateStatus();
    saveState();
  }

  function markColumn(c) {
    toggleMark(S.marks.cols, c);
    renderHead();
    paint();
    updateStatus();
    saveState();
  }

  function updatePaintUI() {
    const p = S.paint;
    scroller.classList.toggle('painting', p.on);
    $('chip').hidden = !p.on;
    if (p.on) {
      $('chip').innerHTML =
        `<i class="dot" style="background:${p.erase ? 'transparent' : p.color}"></i>` +
        `${p.erase ? 'Erasing' : 'Marking'} ${p.mode === 'cell' ? 'cells' : p.mode === 'row' ? 'rows' : 'columns'}. Click here or press Esc to stop`;
    }
    document.querySelectorAll('#palette .sw').forEach((b) => {
      const on = b.dataset.tool === 'off' ? !p.on
        : b.dataset.tool === 'erase' ? p.on && p.erase
        : p.on && !p.erase && b.dataset.color === p.color;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    document.querySelectorAll('#modeSeg button').forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.mode === p.mode ? 'true' : 'false'));
  }

  function buildPalette() {
    let html = '<button class="sw tool" data-tool="off" title="Select cells without marking">Select</button>';
    PALETTE.forEach(([c, name]) => {
      html += `<button class="sw" data-color="${c}" title="${name}" aria-label="${name}" style="--sw:${c}"></button>`;
    });
    html += '<label class="sw custom" title="Pick any color"><input type="color" id="customColor" value="#ffd54f" aria-label="Custom color"></label>';
    html += '<button class="sw tool" data-tool="erase" title="Remove marks">Erase</button>';
    $('palette').innerHTML = html;
  }

  function buildThemes() {
    $('themes').innerHTML = THEMES.map((t) =>
      `<button class="theme ${t.id === 'rainbow' ? 'rainbow-sw' : ''}" data-theme="${t.id}" aria-pressed="${S.theme === t.id}" ` +
      `style="${t.color ? `--sw:${t.color}` : ''}" title="${t.name}"><i></i>${t.name}</button>`).join('');
  }

  function setTheme(id) {
    S.theme = id;
    const t = THEMES.find((x) => x.id === id) || THEMES[0];
    app.classList.toggle('themed', !!t.color);
    app.classList.toggle('rainbow', id === 'rainbow');
    if (t.color) app.style.setProperty('--ta', t.color); else app.style.removeProperty('--ta');
    document.querySelectorAll('#themes .theme').forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.theme === id ? 'true' : 'false'));
  }

  /* ------------------------------------------------------------------ *
   * Export
   * ------------------------------------------------------------------ */

  function buildExport() {
    const idxs = S.exp.rows === 'all' ? S.rows.map((_, i) => i) : S.order;
    const cols = S.exp.cols === 'all' ? S.headers.map((_, i) => i) : S.cols;
    const rows = idxs.map((i) => cols.map((c) => outVal(S.rows[i][c], c)));
    const types = cols.map((c) => S.types[c]);
    const names = cols.map((c) => S.headers[c]);
    const keys = cols.map((c) => S.keys[c]);
    const f = S.exp.format;
    let text;
    if (f === 'csv') text = toDelimited(names, rows, ',', S.exp.protect);
    else if (f === 'tsv') text = toDelimited(names, rows, '\t', S.exp.protect);
    else if (f === 'json') text = toJson(keys, rows, types);
    else if (f === 'jsonl') text = toJsonLines(keys, rows, types);
    else text = toMarkdown(names, rows, types);
    return { text, ext: EXPORTS[f].ext, count: rows.length, columns: cols.length };
  }

  /* ------------------------------------------------------------------ *
   * Context menu
   * ------------------------------------------------------------------ */

  const ctx = $('ctx');
  function hideMenu() { ctx.hidden = true; ctx._items = null; }
  function showMenu(x, y, items) {
    ctx.innerHTML = items.map((it, i) => (it === '-' ? '<hr>' : `<button role="menuitem" data-i="${i}"${it.disabled ? ' disabled' : ''}>${esc(it.label)}</button>`)).join('');
    ctx._items = items;
    ctx.hidden = false;
    ctx.style.left = Math.max(4, Math.min(x, window.innerWidth - ctx.offsetWidth - 4)) + 'px';
    ctx.style.top = Math.max(4, Math.min(y, window.innerHeight - ctx.offsetHeight - 4)) + 'px';
  }
  ctx.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !ctx._items) return;
    const item = ctx._items[+b.dataset.i];
    hideMenu();
    item.fn();
  });

  function openProfile(c) {
    S.profile.col = c;
    $('profCol').value = String(c);
    if (S.panel !== 'profile') showPanel('profile'); else renderProfile();
  }

  function headerMenu(c) {
    const key = S.keys[c];
    return [
      { label: 'Sort ascending', fn: () => applySort(c, false, 1) },
      { label: 'Sort descending', fn: () => applySort(c, false, -1) },
      { label: 'Add as secondary sort', fn: () => applySort(c, true, 1) },
      '-',
      { label: 'Hide column', fn: () => { setHidden(c, true); columnsChanged(); } },
      { label: S.pinnedKeys.has(key) ? 'Unpin column' : 'Pin column', fn: () => { toggleSet(S.pinnedKeys, c); columnsChanged(); } },
      { label: S.maskedKeys.has(key) ? 'Show values' : 'Mask values', fn: () => { toggleSet(S.maskedKeys, c); columnsChanged(); } },
      '-',
      { label: 'Column profile', fn: () => openProfile(c) }
    ];
  }

  function cellMenu(r, c) {
    const rowIdx = S.order[r];
    const v = S.rows[rowIdx][c];
    const masked = maskedCol(c);
    return [
      { label: 'Copy value', fn: () => copyText(outVal(v, c)) },
      { label: 'Show row details', fn: () => { S.sel = { r, c }; S.selEnd = null; S.detailOpen = true; paint(); renderDetail(); } },
      '-',
      { label: 'Keep only rows with this value', disabled: masked || v.trim() === '', fn: () => addFilter(c, 'equals', v.trim()) },
      { label: 'Hide rows with this value', disabled: masked || v.trim() === '', fn: () => addFilter(c, 'notequals', v.trim()) }
    ];
  }

  function applySort(col, multi, dir) {
    const i = S.sorts.findIndex((s) => s.col === col);
    if (dir) S.sorts = multi ? S.sorts.filter((s) => s.col !== col).concat({ col, dir }) : [{ col, dir }];
    else if (multi) {
      if (i < 0) S.sorts.push({ col, dir: 1 });
      else if (S.sorts[i].dir === 1) S.sorts[i].dir = -1;
      else S.sorts.splice(i, 1);
    } else if (i < 0 || S.sorts.length > 1) S.sorts = [{ col, dir: 1 }];
    else if (S.sorts[0].dir === 1) S.sorts[0].dir = -1;
    else S.sorts = [];
    S.sel = null; S.selEnd = null;
    refreshOrder();
    renderHead();
    paint();
    updateStatus();
    renderDetail();
    renderProfileIfOpen();
  }

  /* ------------------------------------------------------------------ *
   * Log mode
   * ------------------------------------------------------------------ */

  const LV_ORDER = [6, 5, 4, 3, 2, 1, 0];
  const lvLabel = (code) => LG.LEVEL_NAMES[code] || 'NO LEVEL';
  const lvClass = (code) => (LG.LEVEL_NAMES[code] || 'none').toLowerCase();
  const fmtMs = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '');
  function fmtDur(sec) {
    if (!Number.isFinite(sec)) return '';
    if (sec < 60) return sec.toFixed(sec < 10 ? 2 : 1) + ' s';
    if (sec < 3600) return Math.floor(sec / 60) + ' min ' + Math.round(sec % 60) + ' s';
    return Math.floor(sec / 3600) + ' h ' + Math.round((sec % 3600) / 60) + ' min';
  }

  function countLevels() {
    const c = [0, 0, 0, 0, 0, 0, 0];
    const lv = S.log.lv;
    for (let i = 0; i < lv.length; i++) c[lv[i]]++;
    S.lvCounts = c;
  }

  // Message columns are long, so give them room; the rest stay compact
  function applyLogWidths() {
    const W = { line: 78, time: 208, gap: 96, level: 98, thread: 160, source: 170, code: 170, message: 760, lines: 84 };
    S.log.columns.forEach((col, i) => { if (W[col.key]) S.widths[i] = W[col.key]; });
  }

  function ensureTemplates() { if (!S.tpls && S.log) S.tpls = LG.buildTemplates(S.log); }
  function analysis() { if (!S.analysis && S.log) S.analysis = LG.analyzeLog(S.log); return S.analysis; }

  /* ---- cells ---- */

  // Words to emphasise inside a log message: Informatica codes, database errors, exception names, [values]
  const TOK = /(\b[A-Za-z][A-Za-z0-9]*_\d{3,6}\b)|(\bORA-\d{4,6}\b|\bSQL\d{4,6}N\b)|((?:\b[a-z_]\w*\.){2,}[A-Z]\w*(?:Exception|Error)\b|\b[A-Z]\w*(?:Error|Exception)\b)|(\[[^\]\n]{0,120}\])/g;
  function tokenHtml(text) {
    return esc(text).replace(TOK, (m, code, ora, exc) =>
      code ? `<span class="tk-code">${m}</span>` : ora ? `<span class="tk-ora">${m}</span>` : exc ? `<span class="tk-exc">${m}</span>` : `<span class="tk-br">${m}</span>`);
  }

  // The search term, as a global regex, so matches in the message can be marked
  function highlighter() {
    const q = S.qRegex ? S.query : S.query.trim();
    if (!q) return null;
    const flags = S.qCase ? 'g' : 'gi';
    if (S.qRegex) { const r = safeRegex(q, flags); return r.re || null; }
    return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }
  function markHtml(text, re) {
    let out = '', last = 0, m, guard = 0;
    re.lastIndex = 0;
    while ((m = re.exec(text)) && guard++ < 50) {
      if (m[0] === '') { re.lastIndex++; continue; }
      out += esc(text.slice(last, m.index)) + '<mark>' + esc(m[0]) + '</mark>';
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }

  function logCell(v, c, rowIdx, hl) {
    const LC = S.log.colIndex;
    if (c === LC.level && v) {
      const how = S.log.inf[rowIdx];
      const tip = how === 1 ? 'Level guessed from the message text' : how === 3 ? 'Level set by one of your rules' : '';
      return `<span class="lvb lvb-${v.toLowerCase()}${how === 1 ? ' guess' : ''}${how === 3 ? ' rule' : ''}"${tip ? ` title="${tip}"` : ''}>${v}</span>`;
    }
    if (c === LC.message && !maskedCol(c)) {
      const nl = v.indexOf('\n');
      let shown = nl < 0 ? v : v.slice(0, nl);
      let tag = '';
      if (nl >= 0) {
        const lines = v.split('\n');
        // while searching, show the line that matches (it may be deep inside a stack trace), not just the first
        let k = 0;
        if (hl) { for (; k < lines.length; k++) { hl.lastIndex = 0; if (hl.test(lines[k])) break; } if (k >= lines.length) k = 0; }
        shown = lines[k];
        tag = k > 0 ? `<span class="more" title="The search matches this line of the entry">line ${k + 1} of ${lines.length}</span>`
          : `<span class="more">+${lines.length - 1} line${lines.length > 2 ? 's' : ''}</span>`;
      }
      shown = shown.slice(0, 700);
      return (hl ? markHtml(shown, hl) : tokenHtml(shown)) + tag;
    }
    if (c === LC.code && v) return `<span class="tk-code">${esc(v)}</span>`;
    return esc(disp(v, c));
  }

  function formatLogText(text) {
    return text.split('\n').map((l) => {
      let cls = '';
      if (/^\s+at\s/.test(l) || /^\s*\.\.\. \d+ more/.test(l)) cls = 'st-frame';
      else if (/^\s*Caused by:/.test(l)) cls = 'st-cause';
      else if (/^Traceback \(most recent call last\)/.test(l)) cls = 'st-tb';
      else if (/^\s+File "/.test(l)) cls = 'st-py';
      return `<div class="ln ${cls}">${cls === 'st-frame' ? esc(l) : tokenHtml(l)}</div>`;
    }).join('');
  }

  function logDetailHtml(rowIdx) {
    const p = S.log, row = S.rows[rowIdx], LC = p.colIndex;
    const get = (k) => (LC[k] === undefined ? '' : row[LC[k]]);
    const msgMasked = LC.message !== undefined && maskedCol(LC.message);
    const lvl = p.lv[rowIdx];
    const code = get('code');
    const meta = [];
    if (get('time')) meta.push(['Time', esc(get('time'))]);
    if (get('gap')) meta.push(['Since the previous time', esc(get('gap')) + ' s']);
    if (lvl) meta.push(['Level', `<span class="lvb lvb-${lvClass(lvl)}${p.inf[rowIdx] === 1 ? ' guess' : ''}">${lvLabel(lvl)}</span>${p.inf[rowIdx] === 1 ? ' <em>guessed from the text</em>' : p.inf[rowIdx] === 3 ? ' <em>set by your rule</em>' : ''}`]);
    if (get('thread')) meta.push(['Thread', esc(get('thread'))]);
    if (get('source')) meta.push(['Source', esc(get('source'))]);
    if (code) meta.push(['Code', `<span class="tk-code">${esc(code)}</span>`]);
    meta.push(['Line in file', esc(get('line'))]);
    let html = '<div class="dmeta">' + meta.map(([k, v]) => `<div><span>${k}</span>${v}</div>`).join('') + '</div>';
    const info = code ? LG.describeCode(code) : null;
    if (info) html += `<div class="dcode"><b>${esc(code)}</b> ${esc(info.family)}${info.note ? '. ' + esc(info.note) : ''}</div>`;
    const msg = get('message');
    if (!msgMasked && lvl >= 4) {
      for (const k of LG.matchIssues(msg)) html += `<div class="dhint"><b>${esc(k.title)}</b><p>${esc(k.hint)}</p></div>`;
    }
    html += `<div class="dlabel">Message</div><div class="dtext">${msgMasked ? MASK : formatLogText(msg)}</div>`;
    return html;
  }

  /* ---- level chips, filters and the strip above the table ---- */

  function renderLogBar() {
    const bar = $('logbar');
    bar.hidden = S.mode !== 'log' || !S.log;
    $('timeline').hidden = bar.hidden;
    if (bar.hidden) return;
    const c = S.lvCounts || [0, 0, 0, 0, 0, 0, 0];
    $('lvChips').innerHTML = LV_ORDER.filter((code) => c[code] > 0).map((code) =>
      `<button class="lvchip lvb-${lvClass(code)}" data-lv="${code}" aria-pressed="${!S.lf.off.has(code)}" title="Click to show or hide ${lvLabel(code)} entries. Shift+click shows only these.">` +
      `<b>${lvLabel(code)}</b> ${c[code].toLocaleString()}</button>`).join('');
    const chips = [];
    if (S.lf.tpl !== null && S.tpls) chips.push(['tpl', 'Pattern: ' + S.tpls.list[S.lf.tpl].key.slice(0, 60)]);
    if (S.lf.from !== null || S.lf.to !== null) chips.push(['time', `Time: ${fmtMs(S.lf.from)} to ${fmtMs(S.lf.to)}`]);
    $('logChips').innerHTML = chips.map(([k, t]) => `<span class="fchip">${esc(t)} <button class="x" data-clear="${k}" aria-label="Clear this filter">\u00D7</button></span>`).join('');
    $('logCtx').value = String(S.lf.ctx);
    $('follow').checked = S.follow;
  }

  function logFilterChanged() {
    refreshOrder();
    S.sel = null; S.selEnd = null;
    scroller.scrollTop = 0;
    paint();
    updateStatus();
    updateMessage();
    renderDetail();
    renderProfileIfOpen();
    saveState();
  }

  function selectViewRow(pos, center) {
    if (pos < 0 || pos >= S.order.length || !S.cols.length) return;
    const msgCol = S.log && S.log.colIndex.message;
    const c = msgCol !== undefined && S.pos[msgCol] >= 0 ? msgCol : S.cols[0];
    S.sel = { r: pos, c };
    S.selEnd = null;
    if (center) scroller.scrollTop = Math.max(0, pos * S.rowH + head.offsetHeight - scroller.clientHeight / 2);
    else ensureVisible();
    paint();
    renderDetail();
  }

  // Next or previous entry at or above a level (5 = errors, 4 = warnings and errors). Wraps around.
  function jumpLevel(minLevel, dir, btn) {
    const lg = S.log;
    if (!lg || !S.order.length) return;
    const n = S.order.length;
    const start = S.sel ? S.sel.r : (dir > 0 ? -1 : n);
    for (let k = 1; k <= n; k++) {
      const pos = (((start + dir * k) % n) + n) % n;
      if (lg.lv[S.order[pos]] >= minLevel) { selectViewRow(pos, true); return; }
    }
    if (btn) flashBtn(btn, 'None in view');
  }

  // Jump to an entry by its position in the file. If a filter hides it, the filters are cleared first.
  function jumpToEntry(rowIdx) {
    let pos = S.order.indexOf(rowIdx);
    if (pos < 0) {
      S.lf.off = new Set(); S.lf.tpl = null; S.lf.from = null; S.lf.to = null;
      S.filters = []; S.query = ''; $('q').value = '';
      compileAll();
      renderFilters();
      refreshOrder();
      updateStatus();
      updateMessage();
      pos = S.order.indexOf(rowIdx);
    }
    if (pos >= 0) selectViewRow(pos, true);
  }

  /* ---- timeline ---- */

  function renderTimeline() {
    const box = $('timeline');
    const p = S.log;
    if (S.mode !== 'log' || !p || !S.order.length) { box.hidden = true; S.tl = null; return; }
    box.hidden = false;
    const N = S.order.length;
    const B = Math.max(20, Math.min(120, Math.floor((box.clientWidth || 900) / 8)));
    let t0 = Infinity, t1 = -Infinity;
    for (const i of S.order) { const t = p.t[i]; if (t === t) { if (t < t0) t0 = t; if (t > t1) t1 = t; } }
    const timeBased = p.explicitTimes >= 2 && t1 > t0;
    const buckets = Array.from({ length: B }, () => ({ n: 0, e: 0, w: 0, first: -1, firstErr: -1 }));
    S.order.forEach((rowIdx, pos) => {
      let b = 0;
      if (timeBased) { const t = p.t[rowIdx]; b = t === t ? Math.min(B - 1, Math.floor(((t - t0) / (t1 - t0)) * B)) : 0; }
      else b = Math.min(B - 1, Math.floor((pos / N) * B));
      const k = buckets[b];
      k.n++;
      const lv = p.lv[rowIdx];
      if (lv >= 5) { k.e++; if (k.firstErr < 0) k.firstErr = pos; } else if (lv === 4) k.w++;
      if (k.first < 0) k.first = pos;
    });
    const mx = Math.max(1, ...buckets.map((b) => b.n));
    const when = (i) => (timeBased ? fmtMs(t0 + ((t1 - t0) * i) / B) : `entries ${Math.floor((i / B) * N) + 1} to ${Math.floor(((i + 1) / B) * N)}`);
    box.querySelector('.tlbars').innerHTML = buckets.map((b, i) => {
      const h = b.n ? Math.max(8, Math.round((b.n / mx) * 100)) : 0;
      const other = b.n - b.e - b.w;
      return `<button class="tb" data-b="${i}" ${b.n ? '' : 'tabindex="-1"'} title="${esc(when(i))}: ${b.n.toLocaleString()} entries, ${b.e.toLocaleString()} errors, ${b.w.toLocaleString()} warnings">` +
        `<span class="o" style="height:${h}%"><i class="e" style="flex:${b.e}"></i><i class="w" style="flex:${b.w}"></i><i class="k" style="flex:${other}"></i></span></button>`;
    }).join('');
    box.querySelector('.tlaxis').innerHTML = timeBased
      ? `<span>${esc(fmtMs(t0))}</span><span>Entries over time. Click a bar to jump there, shift+click another to keep only that time range.</span><span>${esc(fmtMs(t1))}</span>`
      : '<span>Start of file</span><span>Entries along the file (this log has no timestamps). Click a bar to jump there.</span><span>End</span>';
    S.tl = { timeBased, t0, t1, B, buckets };
  }

  /* ---- Insights ---- */

  const jumpBtn = (idx, label) => `<button class="lnk" data-jump="${idx}">${esc(label)}</button>`;
  const firstLine = (i) => (S.rows[i][S.log.colIndex.message] || '').split('\n', 1)[0].slice(0, 110);

  function renderInsights() {
    const box = $('insBody');
    if (!S.log) { box.innerHTML = ''; return; }
    const a = analysis();
    const p = S.log;
    const fact = (k, v) => `<div><span>${esc(k)}</span><b>${v}</b></div>`;
    const lvBadges = [6, 5, 4, 3, 2, 1].filter((c) => a.counts[c]).map((c) => `<span class="lvb lvb-${lvClass(c)}">${lvLabel(c)} ${a.counts[c].toLocaleString()}</span>`).join(' ');
    let html = '<div class="facts">' +
      fact('Entries', p.count.toLocaleString()) + fact('Lines', p.totalLines.toLocaleString()) +
      (a.first ? fact('From', esc(a.first)) + fact('To', esc(a.last)) : '') +
      (a.spanSeconds !== null ? fact('Duration', esc(fmtDur(a.spanSeconds))) : '') +
      fact('Levels', lvBadges || 'none found') + '</div>';

    const look = [];
    if (a.firstErr >= 0) look.push(`First error: ${jumpBtn(a.firstErr, firstLine(a.firstErr))}`);
    if (a.lastErr >= 0 && a.lastErr !== a.firstErr) look.push(`Last error: ${jumpBtn(a.lastErr, firstLine(a.lastErr))}`);
    if (a.firstWarn >= 0) look.push(`First warning: ${jumpBtn(a.firstWarn, firstLine(a.firstWarn))}`);
    if (a.outcome) look.push(`How it ended: ${jumpBtn(a.outcome.index, a.outcome.text)}`);
    if (look.length) html += '<h4>Where to look first</h4><ul class="ilist">' + look.map((x) => `<li>${x}</li>`).join('') + '</ul>';
    if (a.firstErr >= 0) html += '<p class="hint">The first error is usually the cause. Later errors are often follow-on effects.</p>';

    if (a.issues.length) {
      html += '<h4>Known problems found</h4>' + a.issues.map((s) => {
        const k = LG.KNOWN_ISSUES.find((x) => x.id === s.id);
        const canFilter = k && k.re.source.length <= 200;
        return `<div class="issue"><div class="ih"><span class="lvb lvb-${lvClass(s.level)}">${lvLabel(s.level)}</span><b>${esc(s.title)}</b><span class="muted">${s.count.toLocaleString()} time${s.count > 1 ? 's' : ''}</span>` +
          `${jumpBtn(s.first, 'First')}${canFilter ? `<button class="lnk" data-issue="${esc(s.id)}">Show only these</button>` : ''}</div><p>${esc(s.hint)}</p></div>`;
      }).join('');
    } else if (a.counts[4] + a.counts[5] + a.counts[6] > 0) {
      html += '<h4>Known problems found</h4><p class="hint">None of the built-in patterns matched. Check the errors above.</p>';
    }

    if (a.exceptions.length) {
      html += '<h4>Exceptions and error types</h4><ul class="ilist">' + a.exceptions.map((e) =>
        `<li><button class="lnk" data-exc="${esc(e.name)}" title="Filter the table to this name">${esc(e.name)}</button> <span class="muted">${e.count.toLocaleString()} entr${e.count > 1 ? 'ies' : 'y'}</span></li>`).join('') + '</ul>';
    }
    if (a.python) {
      const t = a.python.last;
      html += `<h4>Python</h4><ul class="ilist"><li>${a.python.tracebacks} traceback${a.python.tracebacks > 1 ? 's' : ''}</li>` +
        (t && t.file ? `<li>Last one ended in <b>${esc(t.file)}</b>, line ${t.line}, in ${esc(t.func)}: ${jumpBtn(t.index, t.error || 'see entry')}</li>` : '') + '</ul>';
    }
    if (a.infa) {
      const n = a.infa.names;
      const names = [['Session', n.session], ['Mapping', n.mapping], ['Workflow', n.workflow], ['Folder', n.folder], ['Repository', n.repository], ['Integration Service', n.service]].filter((x) => x[1]);
      html += '<h4>Informatica run</h4>';
      if (names.length) html += '<div class="facts">' + names.map(([k, v]) => fact(k, esc(v))).join('') + '</div>';
      if (a.infa.sources.length) {
        html += '<table class="schema"><thead><tr><th>Source</th><th>Rows read</th><th>Error rows</th><th></th></tr></thead><tbody>' + a.infa.sources.map((x) =>
          `<tr><td>${esc(x.name)}</td><td>${x.rows.toLocaleString()}</td><td class="${x.errors ? 'bad' : ''}">${x.errors.toLocaleString()}</td><td>${jumpBtn(x.index, 'Show')}</td></tr>`).join('') + '</tbody></table>';
      }
      if (a.infa.targets.length) {
        html += '<table class="schema"><thead><tr><th>Target</th><th>Output rows</th><th>Applied</th><th>Rejected</th><th></th></tr></thead><tbody>' + a.infa.targets.map((x) =>
          `<tr><td>${esc(x.name)}</td><td>${x.output.toLocaleString()}</td><td>${x.applied.toLocaleString()}</td><td class="${x.rejected ? 'bad' : ''}">${x.rejected.toLocaleString()}</td><td>${jumpBtn(x.index, 'Show')}</td></tr>`).join('') + '</tbody></table>';
      }
    }
    if (a.spark) {
      const sp = a.spark;
      const f = [['Spark version', sp.version], ['Application', sp.appName], ['Application ID', sp.appId], ['Lost tasks', sp.lostTasks], ['Lost executors', sp.lostExecutors], ['Jobs seen', sp.jobs]].filter((x) => x[1] !== undefined);
      html += '<h4>Spark</h4><div class="facts">' + f.map(([k, v]) => fact(k, esc(v))).join('') + '</div>';
      if (sp.slowestJobs) html += '<ul class="ilist">' + sp.slowestJobs.map((j) => `<li>Job ${j.id} took ${esc(fmtDur(j.seconds))} ${jumpBtn(j.index, j.what || 'see entry')}</li>`).join('') + '</ul>';
    }
    if (a.gaps.length) {
      html += '<h4>Longest pauses between timestamps</h4><ul class="ilist">' + a.gaps.map((g) => `<li><b>${esc(fmtDur(g.seconds))}</b> before ${jumpBtn(g.index, firstLine(g.index))}</li>`).join('') + '</ul>' +
        '<p class="hint">A long pause means whatever ran between the two lines was slow. The entry shown is the one that came after the wait.</p>';
    }
    box.innerHTML = html;
  }

  function renderLevelRules() {
    const list = $('lvlRuleList');
    if (!S.levelRules.length) { list.innerHTML = '<p class="hint">No rules. Use one when the guessed level is wrong, for example text "Rejected" counts as WARN.</p>'; return; }
    list.innerHTML = S.levelRules.map((r) =>
      `<div class="rule"><span class="lvb lvb-${r.level.toLowerCase()}">${esc(r.level)}</span><span>when the message ${r.regex ? 'matches' : 'contains'} <b>${esc(r.text)}</b></span>` +
      `<button class="x" data-id="${r.id}" aria-label="Remove rule">\u00D7</button></div>`).join('');
  }

  /* ---- Patterns ---- */

  function renderPatterns() {
    const box = $('patBody');
    if (!S.log) { box.innerHTML = ''; return; }
    ensureTemplates();
    $('patScope').value = S.patternScope;
    const all = S.tpls.list.map((t, id) => ({ t, id }));
    const shown = (S.patternScope === 'issues' ? all.filter((x) => x.t.maxLevel >= 4) : all)
      .sort((a, b) => b.t.maxLevel - a.t.maxLevel || b.t.n - a.t.n).slice(0, 80);
    if (!shown.length) { box.innerHTML = '<p class="hint">No warnings or errors to group.</p>'; return; }
    box.innerHTML = `<p class="hint">${all.length.toLocaleString()} different message patterns. Numbers, names in brackets, paths and ids are treated as the same.</p>` +
      shown.map(({ t, id }) =>
        `<div class="pat"><span class="lvb lvb-${lvClass(t.maxLevel)}">${lvLabel(t.maxLevel)}</span><span class="pn">${t.n.toLocaleString()}</span>` +
        `<span class="pt" title="${esc(t.sample)}">${esc(t.key)}</span>` +
        `<button class="lnk" data-tpl="${id}">Show only these</button>${jumpBtn(t.first, 'First')}</div>`).join('');
  }

  /* ------------------------------------------------------------------ *
   * Fixed-width layout editor
   * ------------------------------------------------------------------ */

  const isLayoutMode = () => S.mode === 'text' && S.delimSel === 'fixedlayout';
  const SAMPLE_CHARS = 400000;

  // The first lines of the file, enough for the ruler and the checks, without splitting a huge file
  function sampleRecords() {
    const raw = S.raw.replace(/^\uFEFF/, '');
    const cut = raw.length > SAMPLE_CHARS;
    const recs = fixedRecords(cut ? raw.slice(0, SAMPLE_CHARS) : raw, { skip: S.skipLines, recordLen: S.layout.recordLen });
    if (cut && recs.length > 1) recs.pop(); // the last one is cut short
    return recs;
  }

  function autoLayout() {
    S.layout.cols = suggestLayout(S.raw.replace(/^\uFEFF/, ''), {
      skip: S.skipLines, recordLen: S.layout.recordLen, names: S.headerRows > 0
    }).cols;
    S.layoutWarn = [];
    S.layoutStructural = true;
  }

  const layoutText = () => S.layout.cols.map((c, i) =>
    `${(c.name || '').replace(/[,;\t]/g, ' ').trim() || 'COL' + (i + 1)}, ${c.start}, ${c.len}, ${c.dec}`).join('\n') + '\n';

  function renderLayoutTable() {
    const tb = $('layTable').querySelector('tbody');
    tb.innerHTML = S.layout.cols.map((c, i) =>
      `<tr data-i="${i}"><td class="n">${i + 1}</td>` +
      `<td><input data-f="name" class="input" type="text" value="${esc(c.name)}" placeholder="Column ${i + 1}" spellcheck="false" aria-label="Name of column ${i + 1}"></td>` +
      `<td><input data-f="start" class="input num" type="number" min="1" value="${c.start}" aria-label="Start of column ${i + 1}"></td>` +
      `<td><input data-f="len" class="input num" type="number" min="1" value="${c.len}" aria-label="Length of column ${i + 1}"></td>` +
      `<td class="end">${c.start + c.len - 1}</td>` +
      `<td><input data-f="dec" class="input num" type="number" min="0" max="18" value="${c.dec}" aria-label="Decimals of column ${i + 1}"></td>` +
      `<td><button class="x" data-del="${i}" aria-label="Remove column ${i + 1}" title="Remove this column">\u00D7</button></td></tr>`).join('') ||
      '<tr><td colspan="7" class="hint">No columns yet. Click Detect columns, paste a layout, or click in the ruler.</td></tr>';
  }

  function renderRuler() {
    const box = $('ruler');
    const recs = sampleRecords().slice(0, 10);
    if (!recs.length) { box.innerHTML = '<span class="hint">There is nothing to show yet.</span>'; return; }
    const cols = normalizeLayout(S.layout).cols;
    let width = 0;
    for (const r of recs) if (r.length > width) width = r.length;
    width = Math.min(width, 320);
    const owner = new Int16Array(width + 2).fill(-1);
    const starts = new Uint8Array(width + 2);
    cols.forEach((c, i) => {
      for (let p = c.start; p < c.start + c.len && p <= width; p++) if (owner[p] < 0) owner[p] = i;
      if (c.start <= width) starts[c.start] = 1;
    });
    const lab = new Array(width).fill(' ');
    for (let p = 10; p <= width; p += 10) { const s = String(p); for (let k = 0; k < s.length; k++) lab[p - s.length + k] = s[k]; }
    let digits = '';
    for (let p = 1; p <= width; p++) digits += p % 10;
    let html = `<div class="rt">${esc(lab.join(''))}</div><div class="rt">${digits}</div>`;
    for (const r of recs) {
      let line = '';
      for (let p = 1; p <= width; p++) {
        const ch = p <= r.length ? r[p - 1] : ' ';
        const o = owner[p];
        line += `<span class="ch${o >= 0 ? ' rc' + (o % 8) : ''}${starts[p] ? ' st' : ''}" data-p="${p}">${ch === ' ' ? '&nbsp;' : esc(ch)}</span>`;
      }
      html += `<div class="rl">${line}</div>`;
    }
    box.innerHTML = html;
  }

  function renderLayoutChecks() {
    const recs = sampleRecords();
    const cols = S.layout.cols;
    const r = checkLayout(recs, cols);
    const out = [`<div class="lsum"><b>${cols.length}</b> column${cols.length === 1 ? '' : 's'}, <b>${recs.length.toLocaleString()}</b> record${recs.length === 1 ? '' : 's'} checked${r.maxLen ? `, longest line <b>${r.maxLen}</b> characters` : ''}</div>`];
    for (const it of r.issues.concat(S.layoutWarn.map((t) => ({ level: 'info', text: t })))) {
      out.push(`<div class="lchk ${it.level}">${it.level === 'warn' ? '\u26A0' : '\u2139'} ${esc(it.text)}</div>`);
    }
    if (cols.length && !r.issues.length && !S.layoutWarn.length) out.push('<div class="lchk ok">\u2713 No columns overlap, and no text falls outside them.</div>');
    $('layChecks').innerHTML = out.join('');
  }

  function renderLayoutPanel(full) {
    if (!isLayoutMode()) return;
    if (full) {
      renderLayoutTable();
      $('layRecLen').value = S.layout.recordLen || '';
      $('laySkipEnd').value = S.layout.skipEnd || 0;
      $('layTrim').checked = S.layout.trim;
    }
    renderRuler();
    renderLayoutChecks();
  }

  // Something about the layout changed: after the edit, read the file again
  function layoutEdited() {
    renderRuler();
    renderLayoutChecks();
    rebuildSoon();
  }
  function layoutRebuilt() {
    S.layoutStructural = true;
    build(true);
    saveState();
  }

  // Clicking a character in the ruler starts a column there, or joins the column to the one before it
  function toggleBoundary(p) {
    const cols = S.layout.cols;
    const sorted = cols.map((c, i) => ({ c, i })).sort((a, b) => a.c.start - b.c.start);
    const here = sorted.find((x) => x.c.start === p);
    if (here) {
      const k = sorted.indexOf(here);
      if (k === 0) return;
      const prev = sorted[k - 1];
      prev.c.len = here.c.start + here.c.len - prev.c.start;
      cols.splice(cols.indexOf(here.c), 1);
    } else {
      const owner = sorted.find((x) => p > x.c.start && p <= x.c.start + x.c.len - 1);
      if (owner) {
        const oldEnd = owner.c.start + owner.c.len - 1;
        owner.c.len = p - owner.c.start;
        cols.splice(cols.indexOf(owner.c) + 1, 0, { name: '', start: p, len: oldEnd - p + 1, dec: 0 });
      } else {
        const next = sorted.find((x) => x.c.start > p);
        cols.push({ name: '', start: p, len: next ? next.c.start - p : 10, dec: 0 });
      }
    }
    cols.sort((a, b) => a.start - b.start);
    S.layoutWarn = [];
    layoutRebuilt();
  }

  /* ------------------------------------------------------------------ *
   * Panels and controls
   * ------------------------------------------------------------------ */

  function syncControls() {
    $('delim').value = S.delimSel;
    $('custom').value = S.customDelim;
    $('quote').value = S.quote;
    $('encoding').value = S.encoding;
    $('collapse').checked = S.collapse;
    $('headerRows').value = String(S.headerRows);
    $('skipLines').value = String(S.skipLines);
    $('fillHeader').checked = S.fillHeader;
    $('numMode').value = S.numMode;
    $('typeColors').checked = S.typeColors;
    $('thousands').checked = S.thousands;
    app.classList.toggle('tc', S.typeColors);
    $('fMode').value = S.filterMode;
    $('expFormat').value = S.exp.format;
    $('expRows').value = S.exp.rows;
    $('expCols').value = S.exp.cols;
    $('expProtect').checked = S.exp.protect;
    $('logFormat').value = S.logFormat;
    $('inferLevels').checked = S.inferLevels;
    renderLevelRules();
    updateExportFields();
    updateSourceFields();
    setTheme(S.theme);
  }

  function updateSourceFields() {
    $('fillWrap').hidden = S.headerRows < 2;
    const m = S.delimSel;
    $('customWrap').hidden = m !== 'custom';
    $('layoutWrap').hidden = m !== 'fixedlayout';
    $('srcHint').hidden = m === 'fixedlayout';
    const delimited = !['fixed', 'fixedlayout', 'spaces'].includes(m);
    $('quoteWrap').hidden = !delimited;
    $('collapseWrap').hidden = !delimited;
  }

  function updateExportFields() {
    $('expProtectWrap').hidden = !(S.exp.format === 'csv' || S.exp.format === 'tsv');
  }

  function showPanel(name) {
    S.panel = S.panel === name ? null : name;
    $('drawer').hidden = !S.panel;
    document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.dataset.panel !== S.panel));
    document.querySelectorAll('.tab').forEach((t) =>
      t.setAttribute('aria-selected', t.dataset.panel === S.panel ? 'true' : 'false'));
    if (S.panel === 'profile') renderProfile();
    if (S.panel === 'quality') renderQuality();
    if (S.panel === 'code') renderCode();
    if (S.panel === 'columns') renderColumnList();
    if (S.panel === 'insights') { renderInsights(); renderLevelRules(); }
    if (S.panel === 'patterns') renderPatterns();
    schedulePaint();
  }

  function applyMode() {
    const table = S.mode === 'table', logm = S.mode === 'log';
    const tab = (name) => document.querySelector('.tab[data-panel=' + name + ']');
    tab('source').hidden = table || logm;
    tab('info').hidden = !table;
    tab('insights').hidden = !logm;
    tab('patterns').hidden = !logm;
    tab('quality').hidden = logm;
    tab('code').hidden = logm;
    $('text').hidden = table;
    $('viewAs').hidden = true; // one product per extension: no switching between table and log
    $('viewAs').value = logm ? 'log' : 'text';
    $('logbar').hidden = !logm;
    $('timeline').hidden = !logm;
    app.classList.toggle('logmode', logm);
    const open = S.panel && tab(S.panel);
    if (open && open.hidden) showPanel(S.panel);
  }

  function fillOps(sel) {
    sel.innerHTML = OP_ORDER.map((op) => `<option value="${op}">${OP_LABEL[op]}</option>`).join('');
  }
  function syncOpField(opSel, valInput) {
    valInput.disabled = noValueOp(opSel.value);
    if (valInput.disabled) valInput.value = '';
  }

  /* ------------------------------------------------------------------ *
   * Events
   * ------------------------------------------------------------------ */

  scroller.addEventListener('scroll', () => { schedulePaint(); if (!ctx.hidden) hideMenu(); }, { passive: true });
  window.addEventListener('resize', schedulePaint);
  window.addEventListener('click', (e) => { if (!ctx.hidden && !ctx.contains(e.target)) hideMenu(); });
  window.addEventListener('blur', hideMenu);

  body.addEventListener('click', (e) => {
    const rn = e.target.closest('.rn');
    if (rn) {
      if (S.paint.on && S.paint.mode === 'row') applyMark(+rn.dataset.r, -1);
      return;
    }
    const cell = e.target.closest('.c');
    if (!cell) return;
    const r = +cell.dataset.r, c = +cell.dataset.c;
    if (S.paint.on) { applyMark(r, c); return; }
    if (e.shiftKey && S.sel) S.selEnd = { r, c };
    else { S.sel = { r, c }; S.selEnd = null; }
    paint();
    renderDetail();
    scroller.focus({ preventScroll: true });
  });

  body.addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.c');
    if (!cell || S.paint.on) return;
    S.detailOpen = true;
    renderDetail();
  });

  body.addEventListener('contextmenu', (e) => {
    const cell = e.target.closest('.c');
    if (!cell) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, cellMenu(+cell.dataset.r, +cell.dataset.c));
  });

  head.addEventListener('click', (e) => {
    if (e.target.classList.contains('grip')) return;
    const h = e.target.closest('.h');
    if (!h) return;
    const col = +h.dataset.c;
    if (S.paint.on && S.paint.mode === 'col') { markColumn(col); return; }
    applySort(col, e.shiftKey);
  });

  head.addEventListener('contextmenu', (e) => {
    const h = e.target.closest('.h');
    if (!h) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, headerMenu(+h.dataset.c));
  });

  head.addEventListener('mousedown', (e) => {
    if (!e.target.classList.contains('grip')) return;
    e.preventDefault();
    const col = +e.target.dataset.c;
    const startX = e.clientX;
    const startW = S.widths[col];
    document.body.classList.add('resizing');
    const move = (ev) => {
      S.widths[col] = Math.max(60, Math.round(startW + ev.clientX - startX));
      applyWidths();
      schedulePaint();
    };
    const up = () => {
      document.body.classList.remove('resizing');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  head.addEventListener('dblclick', (e) => {
    if (!e.target.classList.contains('grip')) return;
    const col = +e.target.dataset.c;
    const charW = measureCharWidth();
    let longest = Math.max(...S.headerLines[col].map((l) => l.length));
    for (let i = 0; i < Math.min(S.rows.length, 1000); i++) longest = Math.max(longest, S.rows[i][col].length);
    S.widths[col] = Math.round(Math.max(76, Math.min(600, longest * charW + 36)));
    applyWidths();
    schedulePaint();
  });

  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    const mod = e.ctrlKey || e.metaKey;

    if (e.key === 'Escape') {
      if (!ctx.hidden) { hideMenu(); e.preventDefault(); return; }
      if (S.paint.on) { S.paint.on = false; updatePaintUI(); e.preventDefault(); }
      return;
    }
    if (mod && e.key.toLowerCase() === 'c') { if (copySelection()) e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'f') { $('q').focus(); $('q').select(); e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'g') { $('goto').focus(); $('goto').select(); e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'a') {
      if (S.order.length && S.cols.length) {
        S.sel = { r: 0, c: S.cols[0] };
        S.selEnd = { r: S.order.length - 1, c: S.cols[S.cols.length - 1] };
        paint();
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'Enter') { S.detailOpen = !S.detailOpen; renderDetail(); e.preventDefault(); return; }
    if (e.key === 'F8' && S.log) { jumpLevel(e.altKey ? 4 : 5, e.shiftKey ? -1 : 1); e.preventDefault(); return; }
    if (mod && e.key === 'Home' && S.order.length) { selectViewRow(0, false); scroller.scrollTop = 0; e.preventDefault(); return; }
    if (mod && e.key === 'End' && S.order.length) { selectViewRow(S.order.length - 1, false); scroller.scrollTop = scroller.scrollHeight; e.preventDefault(); return; }

    const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const page = Math.max(1, Math.floor(scroller.clientHeight / S.rowH) - 1);
    if (e.key === 'PageDown') moves.PageDown = [page, 0];
    if (e.key === 'PageUp') moves.PageUp = [-page, 0];
    const m = moves[e.key];
    if (!m || !S.order.length || !S.cols.length) return;

    e.preventDefault();
    const base = e.shiftKey && S.sel ? (S.selEnd || S.sel) : (S.sel || { r: 0, c: S.cols[0] });
    const next = {
      r: Math.min(S.order.length - 1, Math.max(0, base.r + m[0])),
      c: S.cols[Math.min(S.cols.length - 1, Math.max(0, S.pos[base.c] + m[1]))]
    };
    if (e.shiftKey && S.sel) S.selEnd = next;
    else { S.sel = next; S.selEnd = null; }
    ensureVisible();
    paint();
    renderDetail();
  });

  // ---- quick filter ----
  let queryTimer;
  function runQuery() {
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => {
      S.query = $('q').value;
      S.sel = null; S.selEnd = null;
      refreshOrder();
      scroller.scrollTop = 0;
      paint();
      updateStatus();
      updateMessage();
      renderDetail();
      renderProfileIfOpen();
    }, 150);
  }
  $('q').addEventListener('input', runQuery);
  $('qCase').addEventListener('click', (e) => {
    S.qCase = !S.qCase;
    e.currentTarget.setAttribute('aria-pressed', S.qCase ? 'true' : 'false');
    runQuery();
  });
  $('qRegex').addEventListener('click', (e) => {
    S.qRegex = !S.qRegex;
    e.currentTarget.setAttribute('aria-pressed', S.qRegex ? 'true' : 'false');
    runQuery();
  });
  $('goto').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const err = gotoRow(parseInt($('goto').value, 10));
    $('goto').classList.toggle('bad', !!err);
    $('goto').title = err || 'Go to a row number';
    if (err) showMessage(err); else { updateMessage(); scroller.focus({ preventScroll: true }); }
  });

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showPanel(t.dataset.panel)));

  $('detailBtn').addEventListener('click', () => { S.detailOpen = !S.detailOpen; renderDetail(); });
  $('dClose').addEventListener('click', () => { S.detailOpen = false; renderDetail(); });
  $('dJson').addEventListener('click', (e) => {
    const cur = currentRowObject();
    if (!cur) { flashBtn(e.target, 'Select a row first'); return; }
    copyText(JSON.stringify(cur.obj, null, 2));
    flashBtn(e.target, 'Copied');
  });

  $('resetView').addEventListener('click', (e) => {
    S.hiddenKeys = new Set(); S.pinnedKeys = new Set(); S.maskedKeys = new Set(); S.orderKeys = []; S.typeOver = {};
    S.types = S.baseTypes.slice();
    S.sorts = []; S.filters = []; S.query = ''; $('q').value = ''; S.sel = null; S.selEnd = null;
    S.lf.off = new Set(); S.lf.tpl = null; S.lf.from = null; S.lf.to = null;
    computeRanges();
    compileAll();
    computeView();
    refreshOrder();
    renderHead();
    scroller.scrollTop = 0;
    paint();
    updateStatus();
    updateMessage();
    renderColumnList();
    renderFilters();
    renderRules();
    renderDetail();
    renderProfileIfOpen();
    saveState();
    flashBtn(e.currentTarget, 'View reset');
  });

  // ---- Source ----
  $('delim').addEventListener('change', (e) => {
    S.delimSel = e.target.value;
    S.layoutStructural = true;
    if (S.delimSel === 'fixedlayout' && !S.layout.cols.length) S.needAutoLayout = true;
    updateSourceFields();
    build();
    saveState();
    if (S.delimSel === 'custom') $('custom').focus();
  });
  let rebuildTimer;
  const rebuildSoon = () => { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(() => { build(); saveState(); }, 300); };
  $('custom').addEventListener('input', (e) => { S.customDelim = e.target.value; rebuildSoon(); });
  $('quote').addEventListener('input', (e) => { S.quote = e.target.value.slice(0, 1); rebuildSoon(); });
  $('collapse').addEventListener('change', (e) => { S.collapse = e.target.checked; build(); saveState(); });
  $('headerRows').addEventListener('change', (e) => { S.headerRows = +e.target.value; updateSourceFields(); build(); saveState(); });
  $('skipLines').addEventListener('input', (e) => {
    S.skipLines = Math.max(0, Math.min(1000, parseInt(e.target.value, 10) || 0));
    rebuildSoon();
  });
  $('fillHeader').addEventListener('change', (e) => { S.fillHeader = e.target.checked; build(); saveState(); });

  // ---- Fixed-width layout ----
  $('encoding').addEventListener('change', (e) => {
    S.encoding = e.target.value;
    saveStateNow();                       // the extension reads the choice when it reloads the file
    vscode.postMessage({ type: 'reload' });
  });
  $('layDetect').addEventListener('click', () => { autoLayout(); layoutRebuilt(); });
  $('layAdd').addEventListener('click', () => {
    const last = S.layout.cols.reduce((m, c) => Math.max(m, c.start + c.len - 1), 0);
    S.layout.cols.push({ name: '', start: last + 1, len: 10, dec: 0 });
    S.layoutWarn = [];
    layoutRebuilt();
  });
  $('layClear').addEventListener('click', () => { S.layout.cols = []; S.layoutWarn = []; layoutRebuilt(); });
  $('layCopy').addEventListener('click', (e) => { copyText(layoutText()); flashBtn(e.target, 'Copied'); });
  $('layPasteBtn').addEventListener('click', () => { $('layPaste').hidden = !$('layPaste').hidden; if (!$('layPaste').hidden) $('layPasteText').focus(); });
  $('layPasteCancel').addEventListener('click', () => { $('layPaste').hidden = true; });
  $('layPasteApply').addEventListener('click', (e) => {
    const r = parseLayoutText($('layPasteText').value, { second: $('layPasteMode').value });
    if (!r.cols.length) {
      S.layoutWarn = r.warnings.length ? r.warnings : ['No columns were found in the text.'];
      renderLayoutChecks();
      flashBtn(e.target, 'No columns found');
      return;
    }
    S.layout.cols = r.cols.slice(0, 2000);
    S.layoutWarn = r.warnings.slice(0, 12);
    $('layPaste').hidden = true;
    layoutRebuilt();
  });
  $('layLengthsApply').addEventListener('click', (e) => {
    const nums = ($('layLengths').value.match(/\d+/g) || []).map(Number).filter((n) => n > 0);
    if (!nums.length) { flashBtn(e.target, 'Enter some lengths'); return; }
    let pos = 1;
    S.layout.cols = nums.slice(0, 2000).map((len, i) => {
      const old = S.layout.cols[i];
      const c = { name: old ? old.name : '', start: pos, len, dec: old ? old.dec : 0 };
      pos += len;
      return c;
    });
    S.layoutWarn = [];
    layoutRebuilt();
  });
  $('layRecLen').addEventListener('input', (e) => { S.layout.recordLen = Math.max(0, parseInt(e.target.value, 10) || 0); layoutEdited(); });
  $('laySkipEnd').addEventListener('input', (e) => { S.layout.skipEnd = Math.max(0, parseInt(e.target.value, 10) || 0); layoutEdited(); });
  $('layTrim').addEventListener('change', (e) => { S.layout.trim = e.target.checked; layoutEdited(); });
  $('ruler').addEventListener('click', (e) => {
    const sp = e.target.closest('[data-p]');
    if (sp) toggleBoundary(+sp.dataset.p);
  });
  $('layTable').addEventListener('input', (e) => {
    const inp = e.target;
    const tr = inp.closest('tr[data-i]');
    const f = inp.dataset.f;
    const c = tr && S.layout.cols[+tr.dataset.i];
    if (!c || !f) return;
    if (f === 'name') c.name = inp.value;
    else {
      const v = Math.floor(Number(inp.value));
      const lo = f === 'dec' ? 0 : 1, hi = f === 'dec' ? 18 : 1e6;
      if (!(v >= lo && v <= hi)) { inp.classList.add('bad'); return; }
      inp.classList.remove('bad');
      c[f] = v;
    }
    tr.querySelector('.end').textContent = c.start + c.len - 1;
    S.layoutWarn = [];
    layoutEdited();
  });
  $('layTable').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    S.layout.cols.splice(+b.dataset.del, 1);
    S.layoutWarn = [];
    layoutRebuilt();
  });

  // ---- Columns ----
  $('colFind').addEventListener('input', renderColumnList);
  $('colShowAll').addEventListener('click', () => { S.hiddenKeys = new Set(); columnsChanged(); });
  $('colHideAll').addEventListener('click', () => { S.hiddenKeys = new Set(S.keys); columnsChanged(); });
  $('colInvert').addEventListener('click', () => {
    const next = new Set();
    S.keys.forEach((k) => { if (!S.hiddenKeys.has(k)) next.add(k); });
    S.hiddenKeys = next;
    columnsChanged();
  });
  $('colReset').addEventListener('click', () => {
    S.hiddenKeys = new Set(); S.pinnedKeys = new Set(); S.maskedKeys = new Set(); S.orderKeys = [];
    columnsChanged();
  });
  $('colList').addEventListener('change', (e) => {
    const row = e.target.closest('.crow');
    if (!row) return;
    const c = +row.dataset.c;
    if (e.target.dataset.act === 'show') { setHidden(c, !e.target.checked); columnsChanged(); }
    if (e.target.dataset.act === 'type') setType(c, e.target.value);
  });
  $('colList').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    const row = e.target.closest('.crow');
    if (!b || !row || b.disabled) return;
    const c = +row.dataset.c;
    const act = b.dataset.act;
    if (act === 'up') moveCol(c, -1);
    else if (act === 'down') moveCol(c, 1);
    else if (act === 'pin') { toggleSet(S.pinnedKeys, c); columnsChanged(); }
    else if (act === 'mask') { toggleSet(S.maskedKeys, c); columnsChanged(); }
  });

  // ---- Filter builder ----
  $('fOp').addEventListener('change', () => syncOpField($('fOp'), $('fVal')));
  $('fMode').addEventListener('change', (e) => { S.filterMode = e.target.value; filtersChanged(); });
  $('fAdd').addEventListener('click', (e) => {
    const col = +$('fCol').value;
    const op = $('fOp').value;
    const value = $('fVal').value;
    if ((op === 'duplicate' || op === 'unique') && col < 0) { flashBtn(e.target, 'Choose a column'); return; }
    if (!noValueOp(op) && value === '') { flashBtn(e.target, 'Enter a value'); $('fVal').focus(); return; }
    if (op === 'regex') { const r = safeRegex(value, 'i'); if (r.error) { flashBtn(e.target, r.error); return; } }
    $('fVal').value = '';
    addFilter(col, op, value);
  });
  $('fVal').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('fAdd').click(); });
  $('fClear').addEventListener('click', () => { S.filters = []; filtersChanged(); });
  $('fList').addEventListener('click', (e) => {
    const b = e.target.closest('.x');
    if (!b) return;
    S.filters = S.filters.filter((f) => String(f.id) !== b.dataset.id);
    filtersChanged();
  });

  // ---- Colors ----
  $('themes').addEventListener('click', (e) => {
    const b = e.target.closest('.theme');
    if (!b) return;
    setTheme(b.dataset.theme);
    paint();
    saveState();
  });
  $('numMode').addEventListener('change', (e) => { S.numMode = e.target.value; paint(); saveState(); });
  $('thousands').addEventListener('change', (e) => { S.thousands = e.target.checked; paint(); saveState(); });
  $('typeColors').addEventListener('change', (e) => {
    S.typeColors = e.target.checked;
    app.classList.toggle('tc', S.typeColors);
    saveState();
  });

  // ---- Mark ----
  $('palette').addEventListener('click', (e) => {
    const b = e.target.closest('.sw');
    if (!b || b.classList.contains('custom')) return;
    if (b.dataset.tool === 'off') S.paint.on = false;
    else if (b.dataset.tool === 'erase') { S.paint.on = true; S.paint.erase = true; }
    else { S.paint.on = true; S.paint.erase = false; S.paint.color = b.dataset.color; }
    updatePaintUI();
  });
  $('palette').addEventListener('input', (e) => {
    if (e.target.id !== 'customColor') return;
    S.paint.on = true; S.paint.erase = false; S.paint.color = safeColor(e.target.value);
    updatePaintUI();
  });
  $('modeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.paint.mode = b.dataset.mode;
    updatePaintUI();
  });
  $('chip').addEventListener('click', () => { S.paint.on = false; updatePaintUI(); });

  const MARK_CAP = 50000;
  $('markMatches').addEventListener('click', (e) => {
    const q = S.query.trim().toLowerCase();
    if (!q) { flashBtn(e.target, 'Type in the filter box first'); return; }
    const off = S.dataStart;
    const cols = S.cols.filter((c) => !maskedCol(c));
    let count = 0;
    const keys = [];
    for (const i of S.order) {
      const row = S.rows[i];
      for (const c of cols) {
        if (row[c].toLowerCase().includes(q)) {
          keys.push((i + off) + ':' + c);
          if (++count > MARK_CAP) { flashBtn(e.target, 'Too many matches (limit 50,000)'); return; }
        }
      }
    }
    keys.forEach((k) => { if (S.paint.erase) delete S.marks.cells[k]; else S.marks.cells[k] = S.paint.color; });
    paint(); updateStatus(); saveState();
    flashBtn(e.target, (S.paint.erase ? 'Cleared ' : 'Marked ') + count.toLocaleString() + ' cells');
  });
  $('markSel').addEventListener('click', (e) => {
    const rect = selRect();
    if (!rect) { flashBtn(e.target, 'Select cells first'); return; }
    const n = (rect.r2 - rect.r1 + 1) * (rect.p2 - rect.p1 + 1);
    if (n > MARK_CAP) { flashBtn(e.target, 'Select fewer cells (limit 50,000)'); return; }
    for (let r = rect.r1; r <= rect.r2; r++) {
      const abs = S.order[r] + S.dataStart;
      for (let p = rect.p1; p <= rect.p2; p++) {
        const key = abs + ':' + S.cols[p];
        if (S.paint.erase) delete S.marks.cells[key]; else S.marks.cells[key] = S.paint.color;
      }
    }
    paint(); updateStatus(); saveState();
    flashBtn(e.target, (S.paint.erase ? 'Cleared ' : 'Marked ') + n.toLocaleString() + ' cells');
  });
  $('clearMarks').addEventListener('click', (e) => {
    S.marks = { cells: {}, rows: {}, cols: {} };
    renderHead(); paint(); updateStatus(); saveState();
    flashBtn(e.target, 'Marks cleared');
  });

  // ---- Rules ----
  $('ruleOp').addEventListener('change', () => syncOpField($('ruleOp'), $('ruleVal')));
  $('ruleAdd').addEventListener('click', (e) => {
    const col = +$('ruleCol').value;
    const op = $('ruleOp').value;
    const value = $('ruleVal').value;
    if ((op === 'duplicate' || op === 'unique') && col < 0) { flashBtn(e.target, 'Choose a column'); return; }
    if (!noValueOp(op) && value === '') { flashBtn(e.target, 'Enter a value'); $('ruleVal').focus(); return; }
    if (op === 'regex') { const r = safeRegex(value, 'i'); if (r.error) { flashBtn(e.target, r.error); return; } }
    S.rules.push({
      id: Date.now() + Math.random(), colKey: col < 0 ? null : S.keys[col], op, value,
      color: safeColor($('ruleColor').value), scope: $('ruleScope').value
    });
    $('ruleVal').value = '';
    rulesChanged();
  });
  $('ruleVal').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('ruleAdd').click(); });
  $('ruleList').addEventListener('click', (e) => {
    const b = e.target.closest('.x');
    if (!b) return;
    S.rules = S.rules.filter((r) => String(r.id) !== b.dataset.id);
    rulesChanged();
  });

  // ---- Profile ----
  $('profCol').addEventListener('change', (e) => { S.profile.col = +e.target.value; renderProfile(); });
  $('profScope').addEventListener('change', (e) => { S.profile.scope = e.target.value; renderProfile(); });
  $('profBody').addEventListener('click', (e) => {
    const b = e.target.closest('.topv');
    if (!b) return;
    addFilter(S.profile.col, 'equals', b.dataset.v);
  });

  // ---- Export ----
  $('expFormat').addEventListener('change', (e) => { S.exp.format = e.target.value; updateExportFields(); saveState(); });
  $('expRows').addEventListener('change', (e) => { S.exp.rows = e.target.value; saveState(); });
  $('expCols').addEventListener('change', (e) => { S.exp.cols = e.target.value; saveState(); });
  $('expProtect').addEventListener('change', (e) => { S.exp.protect = e.target.checked; saveState(); });
  $('expCopy').addEventListener('click', (e) => {
    const out = buildExport();
    if (out.text.length > 25 * 1024 * 1024) { flashBtn(e.target, 'Too big to copy. Use Save as file'); return; }
    copyText(out.text);
    flashBtn(e.target, `Copied ${out.count.toLocaleString()} rows`);
  });
  $('expSave').addEventListener('click', (e) => {
    const out = buildExport();
    vscode.postMessage({ type: 'export', ext: out.ext, content: out.text, baseName: S.name });
    flashBtn(e.target, 'Choose where to save\u2026');
  });

  // ---- Toolbar ----
  $('text').addEventListener('click', () => vscode.postMessage({ type: 'openAsText' }));
  $('copy').addEventListener('click', (e) => {
    const cols = S.cols;
    const rows = S.order.map((i) => cols.map((c) => outVal(S.rows[i][c], c)));
    copyText(toDelimited(cols.map((c) => S.headers[c]), rows, '\t', false));
    flashBtn(e.currentTarget, 'Copied ' + S.order.length.toLocaleString() + ' rows');
  });

  /* ------------------------------------------------------------------ *
   * Messages from the extension
   * ------------------------------------------------------------------ */

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'busy') { showMessage(msg.text); return; }
    if (msg.type === 'error') { showMessage(msg.message, msg.details); return; }
    if (msg.type === 'exportResult') {
      const b = $('expSave');
      b.dataset.label = b.dataset.label || 'Save as file\u2026';
      flashBtn(b, msg.ok ? 'Saved' : (msg.message || 'Not saved'));
      return;
    }
    if (msg.type !== 'load' && msg.type !== 'loadTable') return;

    S.name = msg.name;
    S.size = msg.size;
    S.partial = msg.partial || null;
    S.rowH = msg.rowHeight || 28;
    document.documentElement.style.setProperty('--row-h', S.rowH + 'px');

    const firstLoad = !S.loaded;
    if (msg.type === 'load') {
      if (firstLoad || S.mode === 'table') S.mode = 'text';
      S.raw = msg.text;
      S.meta = null;
      S.tableData = null;
    } else {
      S.mode = 'table';
      S.raw = '';
      S.tableData = { headers: msg.headers, types: msg.types, rows: msg.rows };
      S.meta = msg.meta;
    }

    if (firstLoad) {
      S.headerRows = msg.firstRowIsHeader === false ? 0 : 1;
      applySaved(msg.saved);
      if (msg.type === 'load') {
        S.mode = PRODUCT === 'log' ? 'log' : 'text';
        if (S.mode === 'log') S.detailOpen = true;
      }
      if (S.mode === 'text' && S.delimSel === 'fixedlayout' && !S.layout.cols.length) S.needAutoLayout = true;
      S.layoutStructural = true;
      syncControls();
      S.loaded = true;
    }
    applyMode();
    const reload = !firstLoad && !!msg.reload;
    build(reload);
    if (reload && S.mode === 'log' && S.follow) scroller.scrollTop = scroller.scrollHeight;
  });

  /* ---- log mode controls ---- */

  if (LG) $('logFormat').innerHTML = '<option value="auto">Auto-detect</option>' +
    Object.keys(LG.FORMATS).map((k) => `<option value="${k}">${esc(LG.FORMATS[k].label)}</option>`).join('');

  $('viewAs').addEventListener('change', (e) => {
    S.mode = e.target.value === 'log' ? 'log' : 'text';
    if (S.mode === 'log') S.detailOpen = true;
    applyMode();
    build();
    saveState();
  });
  $('lvChips').addEventListener('click', (e) => {
    const b = e.target.closest('.lvchip');
    if (!b) return;
    const code = +b.dataset.lv;
    const present = LV_ORDER.filter((c) => S.lvCounts[c] > 0);
    if (e.shiftKey) {
      const onlyThis = present.every((c) => (c === code ? !S.lf.off.has(c) : S.lf.off.has(c)));
      S.lf.off = onlyThis ? new Set() : new Set(present.filter((c) => c !== code));
    } else if (S.lf.off.has(code)) S.lf.off.delete(code);
    else S.lf.off.add(code);
    logFilterChanged();
  });
  $('logChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-clear]');
    if (!b) return;
    if (b.dataset.clear === 'tpl') S.lf.tpl = null; else { S.lf.from = null; S.lf.to = null; }
    logFilterChanged();
  });
  $('logCtx').addEventListener('change', (e) => { S.lf.ctx = +e.target.value; logFilterChanged(); });
  $('follow').addEventListener('change', (e) => { S.follow = e.target.checked; if (S.follow) scroller.scrollTop = scroller.scrollHeight; });
  $('reload').addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
  $('prevErr').addEventListener('click', (e) => jumpLevel(5, -1, e.currentTarget));
  $('nextErr').addEventListener('click', (e) => jumpLevel(5, 1, e.currentTarget));
  $('nextWarn').addEventListener('click', (e) => jumpLevel(4, 1, e.currentTarget));
  $('logTop').addEventListener('click', () => { if (S.order.length) selectViewRow(0, false); scroller.scrollTop = 0; });
  $('logEnd').addEventListener('click', () => { if (S.order.length) selectViewRow(S.order.length - 1, false); scroller.scrollTop = scroller.scrollHeight; });
  $('timeline').addEventListener('click', (e) => {
    const b = e.target.closest('.tb');
    if (!b || !S.tl) return;
    const i = +b.dataset.b;
    const k = S.tl.buckets[i];
    if (!k.n) return;
    if (e.shiftKey && S.tlAnchor !== null && S.tl.timeBased) {
      const lo = Math.min(S.tlAnchor, i), hi = Math.max(S.tlAnchor, i);
      const span = S.tl.t1 - S.tl.t0;
      S.lf.from = S.tl.t0 + (span * lo) / S.tl.B;
      S.lf.to = S.tl.t0 + (span * (hi + 1)) / S.tl.B;
      S.tlAnchor = null;
      logFilterChanged();
      return;
    }
    S.tlAnchor = i;
    selectViewRow(k.firstErr >= 0 ? k.firstErr : k.first, true);
  });
  $('insBody').addEventListener('click', (e) => {
    const j = e.target.closest('[data-jump]');
    if (j) { jumpToEntry(+j.dataset.jump); return; }
    const iss = e.target.closest('[data-issue]');
    if (iss) {
      const k = LG.KNOWN_ISSUES.find((x) => x.id === iss.dataset.issue);
      if (k) {
        S.filters.push({ id: Date.now() + Math.random(), colKey: S.keys[S.log.colIndex.message], op: 'regex', value: k.re.source });
        filtersChanged();
      }
      return;
    }
    const ex = e.target.closest('[data-exc]');
    if (ex) {
      S.query = ex.dataset.exc;
      S.qRegex = false;
      $('q').value = S.query;
      $('qRegex').setAttribute('aria-pressed', 'false');
      logFilterChanged();
    }
  });
  $('patScope').addEventListener('change', (e) => { S.patternScope = e.target.value; renderPatterns(); });
  $('patBody').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tpl]');
    if (t) { ensureTemplates(); S.lf.tpl = +t.dataset.tpl; logFilterChanged(); return; }
    const j = e.target.closest('[data-jump]');
    if (j) jumpToEntry(+j.dataset.jump);
  });
  const reparse = () => { build(true); saveState(); renderLevelRules(); if (S.panel === 'insights') renderInsights(); if (S.panel === 'patterns') renderPatterns(); };
  $('logFormat').addEventListener('change', (e) => { S.logFormat = e.target.value; reparse(); });
  $('inferLevels').addEventListener('change', (e) => { S.inferLevels = e.target.checked; reparse(); });
  $('lvlRuleAdd').addEventListener('click', (e) => {
    const text = $('lvlRuleText').value.trim();
    if (!text) { flashBtn(e.target, 'Enter some text'); $('lvlRuleText').focus(); return; }
    const isRe = $('lvlRuleRegex').checked;
    if (isRe) { const r = safeRegex(text, 'i'); if (r.error) { flashBtn(e.target, r.error); return; } }
    S.levelRules.push({ id: Date.now() + Math.random(), text: text.slice(0, 200), regex: isRe, level: $('lvlRuleLevel').value });
    $('lvlRuleText').value = '';
    reparse();
  });
  $('lvlRuleText').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('lvlRuleAdd').click(); });
  $('lvlRuleList').addEventListener('click', (e) => {
    const b = e.target.closest('.x');
    if (!b) return;
    S.levelRules = S.levelRules.filter((r) => String(r.id) !== b.dataset.id);
    reparse();
  });
  $('dMsg').addEventListener('click', (e) => {
    const cur = currentRowObject();
    if (!cur || !S.log) { flashBtn(e.target, 'Select an entry first'); return; }
    const mi = S.log.colIndex.message;
    copyText(maskedCol(mi) ? MASK_TEXT : cur.row[mi]);
    flashBtn(e.target, 'Copied');
  });

  fillOps($('ruleOp'));
  fillOps($('fOp'));
  buildPalette();
  buildThemes();
  updatePaintUI();
  syncOpField($('ruleOp'), $('ruleVal'));
  syncOpField($('fOp'), $('fVal'));
  vscode.postMessage({ type: 'ready' });
})();

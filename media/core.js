/*
 * Pure data helpers for Flat Table Viewer: parsing, type detection, rules, statistics and
 * export formats. No DOM and no VS Code APIs, so the same file runs in the webview and in tests.
 */
(function (root) {
  'use strict';

  const DELIMS = { comma: ',', tab: '\t', pipe: '|', semicolon: ';', space: ' ' };
  const DETECT = ['comma', 'tab', 'pipe', 'semicolon'];

  // Turns what the user typed ("\t", "\s", "||") into the real delimiter text
  function unescapeDelim(s) {
    return String(s || '').replace(/\\t/g, '\t').replace(/\\s/g, ' ');
  }

  // opts: { quote: '"' | '' (none), collapse: bool }
  function parseDelimited(text, d, opts) {
    opts = opts || {};
    if (!d) d = ',';
    const quote = opts.quote === undefined ? '"' : opts.quote;
    const collapse = !!opts.collapse;
    const dl = d.length;
    const d0 = d[0];
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let lastDelim = true;
    const n = text.length;

    const endRow = () => {
      if (!(collapse && field === '' && row.length)) row.push(field);
      field = '';
      rows.push(row);
      row = [];
      lastDelim = true;
    };

    for (let i = 0; i < n; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === quote) {
          if (text[i + 1] === quote) { field += quote; i++; }
          else inQuotes = false;
        } else field += ch;
      } else if (quote && ch === quote && field === '') {
        inQuotes = true;
        lastDelim = false;
      } else if (ch === d0 && (dl === 1 || text.startsWith(d, i))) {
        i += dl - 1;
        if (collapse && lastDelim) continue;
        row.push(field);
        field = '';
        lastDelim = true;
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        endRow();
      } else {
        field += ch;
        lastDelim = false;
      }
    }
    if (field !== '' || row.length) endRow();
    return rows.filter((r) => !(r.length === 1 && r[0] === ''));
  }

  function fixedStarts(lines) {
    let maxLen = 0;
    for (const l of lines) if (l.length > maxLen) maxLen = l.length;
    const blank = new Array(maxLen).fill(true);
    for (const l of lines) {
      for (let i = 0; i < l.length; i++) {
        if (l[i] !== ' ' && l[i] !== '\t') blank[i] = false;
      }
    }
    // A single blank column is usually a space inside a value ("John Smith"),
    // so only gaps of 2+ characters count as column separators.
    for (let i = 0; i < maxLen; i++) {
      if (blank[i] && (i === 0 || !blank[i - 1]) && (i + 1 >= maxLen || !blank[i + 1])) {
        if (i > 0 && i + 1 < maxLen) blank[i] = false;
      }
    }
    const starts = [];
    for (let i = 0; i < maxLen; i++) {
      if (!blank[i] && (i === 0 || blank[i - 1])) starts.push(i);
    }
    return starts;
  }

  function sliceFixed(lines, starts) {
    return lines.map((l) =>
      starts.map((s, i) => l.slice(s, i + 1 < starts.length ? starts[i + 1] : undefined).trim())
    );
  }

  function parseFixed(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (!lines.length) return [];
    return sliceFixed(lines, fixedStarts(lines.slice(0, 500)));
  }

  // "0, 12, 30" -> [0, 12, 30]  (0-based offsets where each column starts)
  function parseStarts(str) {
    const nums = String(str || '')
      .split(/[\s,;]+/)
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0);
    const uniq = Array.from(new Set(nums)).sort((a, b) => a - b);
    if (!uniq.length || uniq[0] !== 0) uniq.unshift(0);
    return uniq;
  }

  function parseFixedAt(text, starts) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    return sliceFixed(lines, starts);
  }

  function parseSpaces(text) {
    return text
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '')
      .map((l) => l.trim().split(/\s{2,}/));
  }

  // opts: { custom, quote, collapse, fixedCols }
  function parseByMode(text, mode, opts) {
    opts = opts || {};
    if (mode === 'fixed') return parseFixed(text);
    if (mode === 'fixedmanual') return parseFixedAt(text, parseStarts(opts.fixedCols));
    if (mode === 'fixedlayout') return parseFixedLayout(text, opts.layout);
    if (mode === 'spaces') return parseSpaces(text);
    if (mode === 'custom') {
      return parseDelimited(text, unescapeDelim(opts.custom) || ',', { quote: opts.quote, collapse: opts.collapse });
    }
    return parseDelimited(text, DELIMS[mode] || ',', {
      quote: opts.quote,
      collapse: mode === 'space' ? true : opts.collapse
    });
  }

  function countOutsideQuotes(line, ch) {
    let q = false;
    let c = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') q = !q;
      else if (!q && line[i] === ch) c++;
    }
    return c;
  }

  function detectDelimiter(text) {
    const lines = text
      .slice(0, 65536)
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '')
      .slice(0, 50);
    if (!lines.length) return 'comma';

    let best = null;
    let bestCount = 0;
    for (const name of DETECT) {
      const ch = DELIMS[name];
      const counts = lines.map((l) => countOutsideQuotes(l, ch));
      const freq = new Map();
      counts.forEach((c) => freq.set(c, (freq.get(c) || 0) + 1));
      let modal = 0;
      let modalFreq = 0;
      freq.forEach((f, c) => { if (f > modalFreq || (f === modalFreq && c > modal)) { modal = c; modalFreq = f; } });
      if (modal >= 1 && modalFreq / lines.length >= 0.8 && modal > bestCount) {
        best = name;
        bestCount = modal;
      }
    }
    if (best) return best;
    if (lines.length >= 2 && fixedStarts(lines).length >= 2) return 'fixed';
    return 'comma';
  }

  const NUM_RE = /^[-+]?[$€£]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?%?$/;
  const NUM_GROUPED_RE = /^[-+]?[$€£]?\d{1,3}(,\d{3})+(\.\d+)?%?$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[-+]\d{2}:?\d{2})?)?$/;
  const DATE_SLASH_RE = /^\d{1,2}\/\d{1,2}\/\d{2,4}$/;
  const BOOL_RE = /^(true|false|yes|no|y|n)$/i;
  const YES_RE = /^(true|yes|y)$/i;

  const isNum = (s) => NUM_RE.test(s) || NUM_GROUPED_RE.test(s);
  const isDate = (s) => DATE_RE.test(s) || DATE_SLASH_RE.test(s);
  const toNum = (s) => parseFloat(String(s).replace(/[$€£,%]/g, ''));

  function inferType(values) {
    let n = 0, nums = 0, dates = 0, bools = 0;
    for (const raw of values) {
      const v = raw.trim();
      if (v === '') continue;
      n++;
      if (isNum(v)) nums++;
      else if (isDate(v)) dates++;
      else if (BOOL_RE.test(v)) bools++;
      if (n >= 500) break;
    }
    if (n === 0) return 'text';
    if (nums === n) return 'num';
    if (dates === n) return 'date';
    if (bools === n) return 'bool';
    return 'text';
  }

  function sortKey(value, type) {
    if (type === 'num') return toNum(value);
    if (type === 'date') {
      const t = Date.parse(value);
      return Number.isNaN(t) ? value : t;
    }
    return value.toLowerCase();
  }

  function compareKeys(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const sa = String(a), sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  /*
   * Splits parsed rows into header and data.
   *   skip        top lines to ignore (titles, notes)
   *   headerRows  how many rows form the header (0 = no header, 2+ = multi-line header)
   *   fill        repeat a group name across empty cells to its right in the upper header rows
   */
  function splitTable(all, skip, headerRows, fill) {
    const rows = all.slice(Math.max(0, skip | 0));
    let ncols = 0;
    for (const r of rows) if (r.length > ncols) ncols = r.length;
    for (const r of rows) while (r.length < ncols) r.push('');

    const hr = Math.min(Math.max(0, headerRows | 0), rows.length);
    const lines = rows.slice(0, hr).map((r) => r.map((c) => c.trim()));
    if (fill) {
      for (let k = 0; k < lines.length - 1; k++) {
        for (let c = 1; c < ncols; c++) if (lines[k][c] === '') lines[k][c] = lines[k][c - 1];
      }
    }

    const headers = [];
    const headerLines = [];
    for (let c = 0; c < ncols; c++) {
      const parts = [];
      for (const ln of lines) if (ln[c] !== '' && ln[c] !== parts[parts.length - 1]) parts.push(ln[c]);
      const fallback = 'Column ' + (c + 1);
      headerLines.push(parts.length ? parts : [fallback]);
      headers.push(parts.length ? parts.join(' \u203a ') : fallback);
    }
    return { headers, headerLines, rows: rows.slice(hr), dataStart: Math.max(0, skip | 0) + hr, ncols };
  }

  /* ---- highlight rules ---- */

  const OP_LABEL = {
    contains: 'contains', equals: 'equals', notequals: 'does not equal',
    starts: 'starts with', ends: 'ends with', regex: 'matches regex',
    gt: 'is greater than', gte: 'is at least', lt: 'is less than', lte: 'is at most',
    empty: 'is empty', notempty: 'is not empty',
    duplicate: 'is duplicated in its column', unique: 'is unique in its column'
  };
  const OP_ORDER = ['contains', 'equals', 'notequals', 'starts', 'ends', 'gt', 'gte', 'lt', 'lte',
    'regex', 'empty', 'notempty', 'duplicate', 'unique'];

  function compileRule(r) {
    let re = null;
    if (r.op === 'regex') re = safeRegex(String(r.value), 'i').re;
    return Object.assign({}, r, { re, num: toNum(r.value), lower: String(r.value).toLowerCase() });
  }

  // counts: Map of trimmed value -> occurrences in its column (needed for duplicate / unique)
  function ruleTest(rule, value, counts) {
    const s = String(value === undefined ? '' : value).trim();
    switch (rule.op) {
      case 'duplicate': return s !== '' && !!counts && counts.get(s) > 1;
      case 'unique': return s !== '' && !!counts && counts.get(s) === 1;
      case 'empty': return s === '';
      case 'notempty': return s !== '';
      case 'contains': return rule.lower !== '' && s.toLowerCase().includes(rule.lower);
      case 'equals': return s.toLowerCase() === rule.lower;
      case 'notequals': return s.toLowerCase() !== rule.lower;
      case 'starts': return rule.lower !== '' && s.toLowerCase().startsWith(rule.lower);
      case 'ends': return rule.lower !== '' && s.toLowerCase().endsWith(rule.lower);
      case 'regex': return !!rule.re && rule.re.test(s);
      case 'gt': case 'gte': case 'lt': case 'lte': {
        if (s === '' || !isNum(s) || Number.isNaN(rule.num)) return false;
        const x = toNum(s);
        if (rule.op === 'gt') return x > rule.num;
        if (rule.op === 'gte') return x >= rule.num;
        if (rule.op === 'lt') return x < rule.num;
        return x <= rule.num;
      }
      default: return false;
    }
  }


  /* ---- safety: regular expressions ---- */

  // Refuses patterns that are very long or that nest one repeat inside another, such as (a+)+,
  // which can make the browser hang. Returns { re, error }.
  function safeRegex(pattern, flags) {
    if (pattern.length > 200) return { re: null, error: 'Pattern is too long (200 characters at most)' };
    if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) {
      return { re: null, error: 'Pattern could be very slow (a repeat inside a repeat)' };
    }
    try { return { re: new RegExp(pattern, flags || ''), error: '' }; }
    catch (e) { return { re: null, error: 'Not a valid pattern' }; }
  }

  /* ---- display helpers ---- */

  // "1234567.89" -> "1,234,567.89". Anything that is not a plain number is returned unchanged.
  function formatThousands(s) {
    const m = /^([-+]?)(\d+)(\.\d+)?$/.exec(String(s).trim());
    if (!m) return s;
    return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (m[3] || '');
  }

  // Unique, stable names for columns: a second "name" becomes "name#2"
  function colKeys(headers) {
    const seen = new Map();
    return headers.map((h) => {
      const n = (seen.get(h) || 0) + 1;
      seen.set(h, n);
      return n === 1 ? h : `${h}#${n}`;
    });
  }

  /* ---- column profile ---- */

  function columnStats(values, type) {
    let empty = 0, minLen = Infinity, maxLen = 0;
    const freq = new Map();
    const nums = [];
    let dateMin = null, dateMax = null, dateMinT = Infinity, dateMaxT = -Infinity;
    for (const raw of values) {
      const t = raw.trim();
      if (t === '') { empty++; continue; }
      freq.set(t, (freq.get(t) || 0) + 1);
      if (t.length < minLen) minLen = t.length;
      if (t.length > maxLen) maxLen = t.length;
      if (type === 'num' && isNum(t)) { const x = toNum(t); if (!Number.isNaN(x)) nums.push(x); }
      if (type === 'date') {
        const ms = Date.parse(t);
        if (!Number.isNaN(ms)) {
          if (ms < dateMinT) { dateMinT = ms; dateMin = t; }
          if (ms > dateMaxT) { dateMaxT = ms; dateMax = t; }
        }
      }
    }
    const top = Array.from(freq).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 10)
      .map(([value, n]) => ({ value, n }));

    let num = null, hist = null;
    if (nums.length) {
      nums.sort((a, b) => a - b);
      let sum = 0;
      for (const x of nums) sum += x;
      const mid = nums.length >> 1;
      const median = nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
      num = { count: nums.length, min: nums[0], max: nums[nums.length - 1], sum, mean: sum / nums.length, median };
      if (num.max > num.min) {
        const bins = new Array(12).fill(0);
        const w = (num.max - num.min) / bins.length;
        for (const x of nums) bins[Math.min(bins.length - 1, Math.floor((x - num.min) / w))]++;
        hist = bins;
      }
    }
    return {
      total: values.length, empty, filled: values.length - empty, distinct: freq.size, top,
      minLen: minLen === Infinity ? 0 : minLen, maxLen, num, hist, dateMin, dateMax
    };
  }

  /* ---- export formats ---- */

  // Spreadsheet programs run cells that start with = + - @ as formulas. When `protect` is on,
  // such cells (other than plain numbers) get a leading apostrophe so they stay text.
  function protectCell(s) {
    return /^[=+\-@\t\r]/.test(s) && !isNum(s.trim()) ? "'" + s : s;
  }

  // headers: array, or null for no header line
  function toDelimited(headers, rows, delim, protect) {
    const cell = (v) => {
      let s = String(v);
      if (protect) s = protectCell(s);
      if (s.includes(delim) || s.includes('"') || /[\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const lines = [];
    if (headers) lines.push(headers.map(cell).join(delim));
    for (const r of rows) lines.push(r.map(cell).join(delim));
    return lines.join('\n') + '\n';
  }

  function jsonValue(s, type) {
    const t = String(s).trim();
    if (t === '') return null;
    if (type === 'num' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t)) {
      const x = Number(t);
      if (Number.isFinite(x) && String(x) === t) return x;
    }
    if (type === 'bool' && /^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
    return s;
  }

  function toObjects(keys, rows, types) {
    return rows.map((r) => {
      const o = {};
      keys.forEach((k, i) => { o[k] = jsonValue(r[i], types[i]); });
      return o;
    });
  }
  const toJson = (keys, rows, types) => JSON.stringify(toObjects(keys, rows, types), null, 2) + '\n';
  const toJsonLines = (keys, rows, types) => toObjects(keys, rows, types).map((o) => JSON.stringify(o)).join('\n') + '\n';

  function toMarkdown(headers, rows, types) {
    const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n|\r/g, ' ');
    const lines = [
      '| ' + headers.map(esc).join(' | ') + ' |',
      '| ' + headers.map((_, i) => (types[i] === 'num' ? '---:' : '---')).join(' | ') + ' |'
    ];
    for (const r of rows) lines.push('| ' + r.map(esc).join(' | ') + ' |');
    return lines.join('\n') + '\n';
  }


  /* ------------------------------------------------------------------ *
   * Fixed-width files with a layout you can edit
   * A column is { name, start (1-based), len, dec (implied decimal places) }.
   * ------------------------------------------------------------------ */

  function normalizeLayout(layout) {
    const cols = [];
    for (const c of (layout && layout.cols) || []) {
      const start = Math.floor(Number(c.start)), len = Math.floor(Number(c.len));
      if (!(start >= 1) || !(len >= 1) || start > 1e6 || len > 1e6) continue;
      cols.push({
        name: String(c.name == null ? '' : c.name).slice(0, 120), start, len,
        dec: Math.max(0, Math.min(18, Math.floor(Number(c.dec)) || 0))
      });
    }
    const int = (v) => Math.max(0, Math.floor(Number(v)) || 0);
    return { cols, recordLen: int(layout && layout.recordLen), trim: !layout || layout.trim !== false, skip: int(layout && layout.skip), skipEnd: int(layout && layout.skipEnd) };
  }

  // The raw records of a fixed-width file: one per line, or one every `recordLen` characters when the
  // file has no line breaks (as on a mainframe). `skip` and `skipEnd` drop header and trailer lines.
  function fixedRecords(text, layoutIn) {
    const layout = normalizeLayout(layoutIn);
    let recs;
    if (layout.recordLen > 0) {
      const flat = text.replace(/\r\n|\n|\r/g, '');
      recs = [];
      for (let i = 0; i < flat.length; i += layout.recordLen) recs.push(flat.slice(i, i + layout.recordLen));
    } else {
      recs = text.split(/\r\n|\n|\r/);
    }
    if (layout.skip) recs = recs.slice(layout.skip);
    recs = recs.filter((r) => r.trim() !== '');
    if (layout.skipEnd) recs = recs.slice(0, Math.max(0, recs.length - layout.skipEnd));
    return recs;
  }

  // "0012345" with 2 implied decimals is 123.45
  function applyImplied(v, dec) {
    const m = /^([+-]?)(\d+)$/.exec(v);
    if (!dec || !m) return v;
    const digits = m[2].padStart(dec + 1, '0');
    const int = digits.slice(0, digits.length - dec).replace(/^0+(?=\d)/, '');
    return m[1] + int + '.' + digits.slice(digits.length - dec);
  }

  function parseFixedLayout(text, layoutIn) {
    const layout = normalizeLayout(layoutIn);
    const recs = fixedRecords(text, layout);
    const cols = layout.cols;
    const rows = new Array(recs.length);
    for (let i = 0; i < recs.length; i++) {
      const row = new Array(cols.length);
      for (let c = 0; c < cols.length; c++) {
        let v = recs[i].substr(cols[c].start - 1, cols[c].len);
        if (layout.trim) v = v.trim();
        if (cols[c].dec) v = applyImplied(v.trim(), cols[c].dec);
        row[c] = v;
      }
      rows[i] = row;
    }
    return rows;
  }

  // Finds column boundaries from the gaps of blanks that every line shares. Names come from the first line.
  function suggestLayout(text, opts) {
    opts = opts || {};
    const sample = fixedRecords(text, { skip: opts.skip || 0, recordLen: opts.recordLen || 0 }).slice(0, 500);
    if (!sample.length) return { cols: [] };
    const starts = fixedStarts(sample);
    let maxLen = 0;
    for (const l of sample) if (l.length > maxLen) maxLen = l.length;
    if (!starts.length) starts.push(0);
    const cols = starts.map((s, i) => {
      const end = i + 1 < starts.length ? starts[i + 1] : maxLen;
      return { name: opts.names === false ? '' : sample[0].slice(s, end).trim(), start: s + 1, len: Math.max(1, end - s), dec: 0 };
    });
    return { cols };
  }

  // Looks for mistakes in a layout: overlaps, text outside every column, lines of different lengths
  function checkLayout(recs, colsIn) {
    const cols = normalizeLayout({ cols: colsIn }).cols;
    const sample = recs.slice(0, 5000);
    const issues = [];
    let maxLen = 0, modal = 0, modalN = 0;
    const freq = new Map();
    for (const r of sample) { if (r.length > maxLen) maxLen = r.length; freq.set(r.length, (freq.get(r.length) || 0) + 1); }
    freq.forEach((n, len) => { if (n > modalN) { modalN = n; modal = len; } });
    const ragged = sample.length - modalN;
    const label = (c, i) => c.name || 'column ' + (i + 1);
    const end = (c) => c.start + c.len - 1;

    const sorted = cols.map((c, i) => Object.assign({ i }, c)).sort((a, b) => a.start - b.start);
    for (let k = 1; k < sorted.length; k++) {
      const a = sorted[k - 1], b = sorted[k];
      if (b.start <= end(a)) issues.push({ level: 'warn', text: `${label(a, a.i)} (${a.start}-${end(a)}) overlaps ${label(b, b.i)} (${b.start}-${end(b)}).` });
    }
    cols.forEach((c, i) => {
      if (maxLen && c.start > maxLen) issues.push({ level: 'warn', text: `${label(c, i)} starts at ${c.start}, after the end of the longest line (${maxLen}).` });
      else if (maxLen && end(c) > maxLen) issues.push({ level: 'info', text: `${label(c, i)} reaches position ${end(c)}, past the longest line (${maxLen}). The extra length is ignored.` });
    });
    if (maxLen && maxLen <= 5000 && cols.length) {
      const cov = new Uint8Array(maxLen + 2);
      for (const c of cols) for (let p = c.start; p <= end(c) && p <= maxLen; p++) cov[p] = 1;
      for (let p = 1; p <= maxLen; p++) {
        if (cov[p]) continue;
        let q = p;
        while (q + 1 <= maxLen && !cov[q + 1]) q++;
        if (sample.slice(0, 300).some((r) => r.slice(p - 1, q).trim() !== '')) issues.push({ level: 'warn', text: `Positions ${p}-${q} hold text but belong to no column.` });
        p = q;
      }
    }
    if (ragged > 0) issues.push({ level: 'info', text: `${ragged.toLocaleString()} of ${sample.length.toLocaleString()} lines are not ${modal} characters long. Fixed-width files normally have one length, so lines may have been trimmed.` });
    return { issues, maxLen, modal, ragged, count: sample.length };
  }

  /* ---- layouts from text ---- */

  // Length of a COBOL PICTURE clause, and how many of its digits are implied decimals
  function picLength(pic) {
    const s = pic.toUpperCase().replace(/\s+/g, '').replace(/([A-Z9])\((\d+)\)/g, (m, ch, n) => ch.repeat(Math.min(+n, 5000)));
    let len = 0, dec = 0, afterV = false;
    for (const ch of s) {
      if (ch === 'V') { afterV = true; continue; }
      if (ch === 'S' || ch === 'P') continue; // the sign is overpunched in the last digit; P is a scaling position
      len++;
      if (afterV && ch === '9') dec++;
    }
    return { len, dec, digits: (s.match(/9/g) || []).length };
  }

  // Display fields only produce readable text. Binary and packed fields are given their byte length,
  // so everything after them still lines up, and are reported.
  function parseCopybook(text) {
    const warnings = [];
    const cols = [];
    const src = String(text).split(/\r?\n/).filter((l) => !/^.{6}\*/.test(l) && !/^\s*\*/.test(l)).join(' ');
    const stmts = src.split(/\.(?=\s|$)/).map((x) => x.trim()).filter(Boolean);
    let pos = 1, skipBelow = null;
    for (const st of stmts) {
      const m = /^(\d{1,2})\s+([A-Za-z0-9][A-Za-z0-9-]*)(.*)$/i.exec(st);
      if (!m) continue;
      const level = +m[1], name = m[2], rest = m[3];
      if (level === 88 || level === 66) continue;
      if (skipBelow !== null) { if (level > skipBelow) continue; skipBelow = null; }
      if (/\bREDEFINES\b/i.test(rest)) { skipBelow = level; warnings.push(`${name} redefines another field, so it was skipped.`); continue; }
      const pic = /\bPIC(?:TURE)?\s+(?:IS\s+)?(\S+)/i.exec(rest);
      const occurs = /\bOCCURS\s+(\d+)/i.exec(rest);
      if (!pic) { if (occurs) warnings.push(`${name} is a group with OCCURS. Its repeats were not expanded.`); continue; }
      const p = picLength(pic[1]);
      let len = p.len, dec = p.dec;
      if (/\b(?:COMP-3|COMPUTATIONAL-3|PACKED-DECIMAL)\b/i.test(rest)) { len = Math.floor(p.digits / 2) + 1; dec = 0; warnings.push(`${name} is packed decimal (COMP-3), which is binary and cannot be shown as text.`); }
      else if (/\b(?:COMP|COMP-4|COMP-5|COMPUTATIONAL|COMPUTATIONAL-4|BINARY)\b/i.test(rest)) { len = p.digits <= 4 ? 2 : p.digits <= 9 ? 4 : 8; dec = 0; warnings.push(`${name} is binary (COMP), which cannot be shown as text.`); }
      else if (/\bSIGN\s+(?:IS\s+)?(?:LEADING\s+|TRAILING\s+)?SEPARATE\b/i.test(rest)) len += 1;
      const copies = occurs ? Math.min(+occurs[1], 500) : 1;
      for (let k = 1; k <= copies; k++) {
        cols.push({ name: copies > 1 ? `${name}_${k}` : name, start: pos, len, dec });
        pos += len;
      }
    }
    if (!cols.length) warnings.push('No fields with a PIC clause were found.');
    return { cols, warnings };
  }

  /**
   * Reads a layout pasted from a spreadsheet or a spec:
   *   name, length            (columns follow each other)
   *   name, start, length     or  name, start, end   (opts.second = 'end'), optionally followed by the implied decimals
   *   name, 1-10              (a range)
   * A COBOL copybook is recognised by its PIC clauses.
   */
  /* ---- Informatica layouts: expression SUBSTR ports, PowerCenter XML, Designer column grids ---- */

  function xmlUnescape(s) {
    return String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&#x0*D;|&#13;/gi, '').replace(/&#x0*A;|&#10;/gi, '\n').replace(/&amp;/g, '&');
  }
  function xmlAttrs(tag) {
    const a = {};
    tag.replace(/([A-Za-z_][\w.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g, (m, k, q, d, s) => { a[k.toUpperCase()] = xmlUnescape(d !== undefined ? d : s); return m; });
    return a;
  }

  // Every SUBSTR(x, start, length) in an expression, with the implied decimals a "/ 100" or "* 0.01" adds
  function substrSpan(expr) {
    const re = /\bSUBSTR\s*\(\s*[^,()]+(?:\([^()]*\))?\s*,\s*(-?\d+)\s*(?:,\s*(\d+)\s*)?\)/gi;
    let m, lo = Infinity, hi = -Infinity, n = 0, openEnded = false, bad = false;
    while ((m = re.exec(expr))) {
      n++;
      let start = +m[1];
      if (start < 0) { bad = true; continue; }
      if (start === 0) start = 1; // Informatica treats a start of 0 as 1
      if (m[2] === undefined) { openEnded = true; lo = Math.min(lo, start); continue; }
      lo = Math.min(lo, start);
      hi = Math.max(hi, start + +m[2] - 1);
    }
    if (!n) return null;
    let dec = 0;
    const div = /\)\s*\/\s*(1(?:0)+)\b/.exec(expr) || /\)\s*\*\s*0\.(0*1)\b/.exec(expr);
    if (div) dec = div[1].startsWith('1') ? div[1].length - 1 : div[1].length;
    return { start: lo, len: hi >= lo ? hi - lo + 1 : 0, dec: Math.min(18, dec), openEnded, bad, merged: n > 1 };
  }

  function parseInfaExpressions(text) {
    const cols = [], warnings = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || !/SUBSTR\s*\(/i.test(line) || /^(?:--|\/\/)/.test(line)) continue;
      const span = substrSpan(line);
      // the port name: "NAME = expr", "NAME: expr", or the first cell of a copied port grid
      let name = '';
      const eq = /^([A-Za-z_][\w$#]*)\s*[:=]\s*(?!=)/.exec(line);
      if (eq) name = eq[1];
      else { const cells = line.split('\t').map((s) => s.trim()).filter(Boolean); if (cells.length > 1 && /^[A-Za-z_][\w$#]*$/.test(cells[0])) name = cells[0]; }
      if (!name) name = 'FIELD_' + (cols.length + 1);
      if (span.bad) warnings.push(`${name}: SUBSTR with a negative start counts from the end of the record, so it was skipped.`);
      if (span.openEnded && !span.len) { warnings.push(`${name}: SUBSTR has no length (reads to the end of the record), so it was skipped. Add its length by hand.`); continue; }
      if (!span.len) continue;
      if (span.merged) warnings.push(`${name}: several SUBSTR calls were joined into one column (${span.start}-${span.start + span.len - 1}).`);
      cols.push({ name, start: span.start, len: span.len, dec: span.dec });
    }
    return { cols, warnings };
  }

  function parseInfaXml(text) {
    const cols = [], warnings = [];
    const tags = String(text).match(/<(SOURCEFIELD|TRANSFORMFIELD|TARGETFIELD)\b[^>]*>/gi) || [];
    const kinds = new Set(tags.map((t) => /^<(\w+)/.exec(t)[1].toUpperCase()));
    // prefer the source definition; fall back to expression ports, then target fields
    const use = kinds.has('SOURCEFIELD') ? 'SOURCEFIELD' : kinds.has('TRANSFORMFIELD') ? 'TRANSFORMFIELD' : 'TARGETFIELD';
    let next = 1;
    for (const tag of tags) {
      if (/^<(\w+)/.exec(tag)[1].toUpperCase() !== use) continue;
      const a = xmlAttrs(tag);
      const name = a.NAME || 'FIELD_' + (cols.length + 1);
      if (use === 'TRANSFORMFIELD') {
        if (!a.EXPRESSION || !/SUBSTR\s*\(/i.test(a.EXPRESSION)) continue; // input ports and other logic
        const span = substrSpan(a.EXPRESSION);
        if (!span.len) { warnings.push(`${name}: SUBSTR has no length, so it was skipped.`); continue; }
        cols.push({ name, start: span.start, len: span.len, dec: span.dec });
        continue;
      }
      const len = +(a.PHYSICALLENGTH || a.LENGTH || a.PRECISION || 0);
      if (!(len >= 1)) { warnings.push(`${name}: no length in the export, so it was skipped.`); continue; }
      const off = a.PHYSICALOFFSET !== undefined ? +a.PHYSICALOFFSET : a.OFFSET !== undefined ? +a.OFFSET : NaN;
      const start = Number.isFinite(off) ? off + 1 : next; // offsets in the export count from 0
      cols.push({ name, start, len, dec: 0 });
      next = start + len;
    }
    if (!cols.length && tags.length) warnings.push('The export has fields, but none with a position or a SUBSTR expression.');
    if (use === 'SOURCEFIELD' && kinds.has('TRANSFORMFIELD')) warnings.push('Used the source definition. Paste just the expression to use its SUBSTR positions instead.');
    return { cols, warnings };
  }

  // A pasted grid with a header row, such as the Designer's column list or a spec sheet
  const HEAD = {
    name: /^(?:column\s*name|field\s*name|port\s*name|name|field|column)$/i,
    start: /^(?:physical\s*offset|offset|start(?:\s*pos(?:ition)?)?|from|position|pos|begin)$/i,
    end: /^(?:end(?:\s*pos(?:ition)?)?|to)$/i,
    len: /^(?:physical\s*length|length|len|width|size|prec(?:ision)?|bytes)$/i,
    dec: /^(?:implied\s*dec(?:imals?)?|decimals?|implied)$/i
  };
  function parseHeaderGrid(text) {
    const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return null;
    const split = (l) => (l.includes('\t') ? l.split('\t') : l.split(/\s*[,;|]\s*|\s{2,}/)).map((s) => s.trim());
    const head = split(lines[0]);
    const idx = {};
    for (const k of Object.keys(HEAD)) {
      // "Physical Length" wins over "Prec", and "Physical Offset" over "Offset"
      const hits = head.map((h, i) => (HEAD[k].test(h) ? i : -1)).filter((i) => i >= 0);
      if (hits.length) idx[k] = hits.find((i) => /physical/i.test(head[i])) !== undefined ? hits.find((i) => /physical/i.test(head[i])) : hits[0];
    }
    if (idx.name === undefined || (idx.len === undefined && idx.end === undefined)) return null;
    const zeroBased = idx.start !== undefined && /offset/i.test(head[idx.start]);
    const cols = [], warnings = [];
    let next = 1;
    for (const l of lines.slice(1)) {
      const c = split(l);
      const name = c[idx.name];
      if (!name) continue;
      const num = (k) => (idx[k] !== undefined && /^\d+$/.test(c[idx[k]] || '') ? +c[idx[k]] : NaN);
      let start = num('start');
      if (Number.isFinite(start) && zeroBased) start += 1;
      if (!Number.isFinite(start)) start = next;
      let len = num('len');
      if (!Number.isFinite(len) && Number.isFinite(num('end'))) len = num('end') - start + 1;
      if (!(len >= 1)) { warnings.push(`Skipped "${name}": no length found.`); continue; }
      const dec = Number.isFinite(num('dec')) ? Math.min(18, num('dec')) : 0;
      cols.push({ name, start, len, dec });
      next = start + len;
    }
    if (zeroBased) warnings.push('Offsets were read as counting from 0 (as Informatica does) and shifted by one.');
    return { cols, warnings };
  }

  function parseLayoutText(text, opts) {
    opts = opts || {};
    if (/\bPIC(?:TURE)?\b/i.test(text)) return parseCopybook(text);
    if (/<(?:SOURCEFIELD|TRANSFORMFIELD|TARGETFIELD)\b/i.test(text)) return parseInfaXml(text);
    if (/\bSUBSTR\s*\(/i.test(text)) return parseInfaExpressions(text);
    const grid = parseHeaderGrid(text);
    if (grid && grid.cols.length) return grid;
    const warnings = [];
    const cols = [];
    let next = 1;
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^(?:#|\/\/)/.test(line)) continue;
      let pieces = line.split(/[\t;,]/).map((s) => s.trim()).filter((s) => s !== '');
      if (pieces.length === 1) pieces = line.split(/\s+/);
      const nums = [];
      while (pieces.length && nums.length < 3 && /^\d+(?:\s*-\s*\d+)?$/.test(pieces[pieces.length - 1])) nums.unshift(pieces.pop());
      const name = pieces.join(' ');
      if (!nums.length) { warnings.push(`Skipped "${line.slice(0, 40)}": no length found.`); continue; }
      let start, len;
      const range = nums.length === 1 ? /^(\d+)\s*-\s*(\d+)$/.exec(nums[0]) : null;
      if (range) { start = +range[1]; len = +range[2] - +range[1] + 1; }
      else if (nums.length === 1) { start = next; len = +nums[0]; }
      else { start = +nums[0]; len = opts.second === 'end' ? +nums[1] - +nums[0] + 1 : +nums[1]; }
      if (!(start >= 1) || !(len >= 1)) { warnings.push(`Skipped "${line.slice(0, 40)}": the position or length is not valid.`); continue; }
      const dec = nums.length >= 3 ? Math.min(18, +nums[2]) : 0; // a third number is the implied decimals
      cols.push({ name, start, len, dec });
      next = start + len;
    }
    return { cols, warnings };
  }


  const api = {
    parseDelimited, parseFixed, parseFixedAt, parseStarts, parseSpaces, parseByMode,
    detectDelimiter, inferType, sortKey, compareKeys, toNum, unescapeDelim, isNum, YES_RE,
    compileRule, ruleTest, splitTable, OP_LABEL, OP_ORDER,
    safeRegex, formatThousands, colKeys, columnStats,
    protectCell, toDelimited, toJson, toJsonLines, toMarkdown,
    normalizeLayout, fixedRecords, applyImplied, parseFixedLayout, suggestLayout, checkLayout, parseLayoutText, parseCopybook, fixedStarts,
    parseInfaExpressions, parseInfaXml, parseHeaderGrid
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FlatCore = api;
})(typeof window !== 'undefined' ? window : globalThis);

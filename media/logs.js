/*
 * Log engine for Flat Table Viewer. Pure functions only (no DOM, no VS Code), so it runs in the
 * webview and in the tests.
 *
 * Formats understood
 *   pc     Informatica PowerCenter / IDMC session log     THREAD> CODE [timestamp] [INFO] message
 *   dis    Informatica BDM / Data Integration Service     2015-02-20 12:49:24 <thread> INFO: ...
 *   spark  Spark / Hadoop log4j                           23/01/09 04:38:35 INFO SparkContext: ...
 *   json   JSON lines                                     {"level":"ERROR","message":"..."}
 *   syslog                                                Mar  5 10:00:00 host prog[123]: ...
 *   ts     any line that starts with a timestamp          Python logging, logback, log4j2, ...
 *   lvl    any line that starts with a level              ERROR:root:message
 *   plain  anything else
 *
 * A PowerCenter session log file has no severity at all, so levels are inferred from the text.
 * Inferred levels are flagged so the viewer can show that they are a guess.
 */
(function (root) {
  'use strict';

  const core = typeof module !== 'undefined' && module.exports ? require('./core.js') : root.FlatCore;

  const LEVEL_NAMES = ['', 'TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
  const LEVEL_MAP = {
    TRACE: 1, FINEST: 1, VERBOSE: 1, DEBUG: 2, FINE: 2, FINER: 2,
    INFO: 3, INFORMATION: 3, INFORMATIONAL: 3, NOTICE: 3,
    WARN: 4, WARNING: 4, ERROR: 5, ERR: 5, SEVERE: 5,
    CRITICAL: 6, FATAL: 6, ALERT: 6, EMERG: 6, EMERGENCY: 6
  };
  const levelCode = (tok) => LEVEL_MAP[String(tok || '').toUpperCase()] || 0;

  const MAX_MESSAGE = 20000; // longest message kept per entry (a stack trace dump can be huge)

  /* ------------------------------------------------------------------ *
   * Time
   * ------------------------------------------------------------------ */

  const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const p2 = (n) => String(n).padStart(2, '0');

  function stamp(y, mo, d, h, mi, s, frac) {
    const f = frac ? String(frac).replace(',', '.').padEnd(3, '0').slice(0, 3) : '';
    const ms = Date.UTC(y, mo, d, h, mi, s, f ? +f : 0);
    if (Number.isNaN(ms) || mo > 11 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
    return { ms, only: false, text: `${y}-${p2(mo + 1)}-${p2(d)} ${p2(h)}:${p2(mi)}:${p2(s)}${f ? '.' + f : ''}` };
  }

  // Returns { ms, text, only } or null. `only` means the time had no date, so ms counts from midnight.
  function parseTime(s) {
    let m;
    s = String(s).trim();
    if ((m = /^(\d{4})[-\/](\d{2})[-\/](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?/.exec(s))) {
      return stamp(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7]);
    }
    if ((m = /^(\d{2})\/(\d{2})\/(\d{4})[ T](\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?/.exec(s))) {
      return stamp(+m[3], m[1] - 1, +m[2], +m[4], +m[5], +m[6], m[7]);
    }
    if ((m = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?/.exec(s))) {
      return stamp(2000 + +m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7]);
    }
    if ((m = /^[A-Z][a-z]{2} ([A-Z][a-z]{2})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2})(?: [A-Z]{2,5})? (\d{4})/.exec(s)) && MONTHS[m[1]] !== undefined) {
      return stamp(+m[6], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]);
    }
    if ((m = /^([A-Z][a-z]{2})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s)) && MONTHS[m[1]] !== undefined) {
      return stamp(new Date().getUTCFullYear(), MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]);
    }
    if ((m = /^(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?/.exec(s))) {
      const f = m[4] ? m[4].padEnd(3, '0').slice(0, 3) : '';
      if (+m[1] > 23 || +m[2] > 59 || +m[3] > 60) return null;
      return { ms: ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + (f ? +f : 0), only: true, text: `${m[1]}:${m[2]}:${m[3]}${f ? '.' + f : ''}` };
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * Line recognisers. Each returns the fields of a NEW entry, or null for a continuation line.
   * ------------------------------------------------------------------ */

  const LW = 'FATAL|CRITICAL|SEVERE|ERROR|ERR|WARNING|WARN|NOTICE|INFORMATION|INFO|DEBUG|FINEST|FINER|FINE|TRACE|VERBOSE';
  const RE_LEVEL_HDR = new RegExp('(?:^|[\\s\\[(|<=,:\\-])(' + LW + ')(?=$|[\\s\\])|>:,;.\\-])');
  const RE_LEVEL_HDR_CI = /(?:\[|\blevel[=:]\s*"?)(fatal|critical|severe|error|warning|warn|notice|info|debug|trace)(?:\]|"|\b)/i;
  const RE_TS_START = /^[\[(]?(\d{4}[-\/]\d{2}[-\/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?|\d{2}\/\d{2}\/\d{4}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?|\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?|[A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2}(?: [A-Z]{2,5})? \d{4})[\])]?[\s,|\-:]*/;
  const RE_LVL_START = new RegExp('^\\[?(' + LW + ')\\]?(?:\\s*[:|]\\s*|\\s+-\\s+|\\s+)(.*)$');
  const RE_DIS = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)(?:\s+([A-Za-z]{2,5}))?\s+<([^>]*)>\s+(FATAL|ERROR|WARNING|WARN|INFO|DEBUG|TRACE)\s*:\s?(.*)$/;
  const RE_DIS_TAGGED = /^([A-Za-z][\w*.\-]*),\s*([A-Za-z][A-Za-z0-9]*_\d+),\s*([\s\S]*)$/;
  const RE_DIS_BRACKET = /^\[([A-Za-z][A-Za-z0-9]*_\d+)\]\s*([\s\S]*)$/;
  const RE_PC = /^([A-Z][A-Za-z0-9]{2,}(?:_[0-9*]+)*(?::[A-Z][A-Za-z0-9_*]+)?)>\s+([\s\S]*)$/;
  const RE_PC_REST = /^(?:([A-Za-z][A-Za-z0-9]*_\d+)\b\s*)?(?:\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]\s*)?(?:\[(INFO|WARNING|WARN|ERROR|FATAL|DEBUG|TRACE)\]\s*)?([\s\S]*)$/;
  const RE_CTIME = /[A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2}(?: [A-Z]{2,5})? \d{4}/;
  const RE_SPARK = /^(\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})(?:[.,]\d+)?\s+(FATAL|ERROR|WARN|INFO|DEBUG|TRACE)\s+(\S+?)(?::\s+|\s+-\s+|\s+)([\s\S]*)$/;
  const RE_SYSLOG = /^([A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2}) (\S+) ([^\s:\[]+)(?:\[(\d+)\])?:\s*([\s\S]*)$/;
  const RE_CONT = /^(?:\s+\S|\s*at\s+\S|Caused by:|\.\.\.\s+\d+\s+more)/;
  // lines that clearly start an error even when the log format gave them no header of their own
  const RE_STRONG_ERR = /^(?:Traceback \(most recent call last\):|Exception in thread "|(?:[a-z_]\w*\.){2,}[A-Za-z_$][\w$]*(?:Exception|Error|Throwable)\b)/;
  const RE_TRACE_LINE = /^(?:\s+at [\w$.<>\[\]]+\(.*\)|Caused by:|Traceback \(most recent call last\)|\s+File ".*", line \d+)/;

  // Splits a header such as "[main] INFO c.e.Class: message" into level, thread, source (logger) and message
  function parseHeader(rest) {
    const head = rest.length > 200 ? rest.slice(0, 200) : rest;
    let level = null, idx = -1, len = 0, m = RE_LEVEL_HDR.exec(head);
    if (m) { level = m[1]; idx = m.index + m[0].indexOf(m[1]); len = m[1].length; }
    else if ((m = RE_LEVEL_HDR_CI.exec(head))) { level = m[1]; idx = m.index + m[0].toLowerCase().indexOf(m[1].toLowerCase()); len = m[1].length; }
    if (level === null) return { level: '', thread: '', source: '', message: rest.trim() };

    const clean = (s) => s.replace(/^[\s\-|:\[\]()<>,;=]+|[\s\-|:\[\]()<>,;=]+$/g, '');
    const before = rest.slice(0, idx);
    let thread = '', source = '';
    const bt = /\[([^\]]+)\]/.exec(before);
    if (bt) thread = bt[1].trim();
    const b2 = clean(before.replace(/\[[^\]]*\]/g, '')).replace(/^(?:level|levelname)$/i, '');
    if (b2 && b2.length <= 80 && !/\s{2,}/.test(b2)) source = b2;

    let after = rest.slice(idx + len).replace(/^[\s\])|>:,;"=\-]+/, '');
    const t2 = /^\[([^\]]+)\]\s*/.exec(after);
    if (t2) { if (!thread) thread = t2[1]; after = after.slice(t2[0].length); }
    const lg = /^([A-Za-z_][\w.$\/\-]{0,80}?)(?:\s*:\s+|\s+-\s+)([\s\S]*)$/.exec(after);
    if (lg && !source) { source = lg[1]; after = lg[2]; }
    return { level, thread, source, message: after.trim() };
  }

  const F = {};

  F.dis = {
    label: 'Informatica BDM / Data Integration Service log',
    start(line) {
      const m = RE_DIS.exec(line);
      if (!m) return null;
      const f = { time: m[1], thread: m[3], level: m[4], source: '', code: '', message: m[5] };
      let t;
      if ((t = RE_DIS_TAGGED.exec(m[5]))) { f.source = t[1]; f.code = t[2]; f.message = t[3]; }
      else if ((t = RE_DIS_BRACKET.exec(m[5]))) { f.code = t[1]; f.message = t[2]; }
      return f;
    }
  };

  F.pc = {
    label: 'Informatica PowerCenter / IDMC session log',
    default: 3, // a session log has no severity, so unlabeled lines are treated as INFO unless the text says otherwise
    start(line) {
      const m = RE_PC.exec(line);
      if (!m) return null;
      const r = RE_PC_REST.exec(m[2]);
      const f = { time: r[2] || '', thread: m[1], level: r[3] || '', source: '', code: r[1] || '', message: r[4] };
      if (!f.time) {
        const c = RE_CTIME.exec(f.message.slice(0, 200));
        if (c) f.time = c[0];
      }
      return f;
    }
  };

  F.spark = {
    label: 'Spark / Hadoop log (log4j)',
    start(line) {
      const m = RE_SPARK.exec(line);
      if (!m) return null;
      return { time: m[1], thread: '', level: m[2], source: m[3], code: '', message: m[4] };
    }
  };

  const pickKey = (o, keys) => {
    for (const k of keys) {
      const v = k.includes('.') ? k.split('.').reduce((a, p) => (a && typeof a === 'object' ? a[p] : undefined), o) : o[k];
      if (v !== undefined && v !== null && typeof v !== 'object') return String(v);
    }
    return '';
  };
  F.json = {
    label: 'JSON lines',
    start(line) {
      if (line.charCodeAt(0) !== 123) return null;
      const t = line.trimEnd();
      if (t[t.length - 1] !== '}') return null;
      let o;
      try { o = JSON.parse(t); } catch (e) { return null; }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
      let time = pickKey(o, ['@timestamp', 'timestamp', 'time', 'ts', 'asctime', 'datetime', 'date', 't']);
      if (/^\d{13}$/.test(time)) { const p = parseTime(new Date(+time).toISOString()); time = p ? p.text : time; }
      else if (/^\d{10}(\.\d+)?$/.test(time)) { const p = parseTime(new Date(parseFloat(time) * 1000).toISOString()); time = p ? p.text : time; }
      let message = pickKey(o, ['message', 'msg', 'event', 'log', 'text']);
      const extra = pickKey(o, ['exception', 'exc_info', 'stack_trace', 'stack', 'error']);
      if (extra) message += (message ? '\n' : '') + extra;
      return {
        time, level: pickKey(o, ['level', 'levelname', 'severity', 'lvl', 'log.level', 'levelName', 'log_level']),
        thread: pickKey(o, ['thread', 'thread_name', 'threadName']), source: pickKey(o, ['logger', 'logger_name', 'name', 'module', 'component']),
        code: '', message
      };
    }
  };

  F.syslog = {
    label: 'Syslog',
    start(line) {
      const m = RE_SYSLOG.exec(line);
      if (!m) return null;
      return { time: m[1], thread: m[4] || '', level: '', source: m[3], code: '', message: m[5] };
    }
  };

  F.ts = {
    label: 'Timestamped log (Python logging, logback, log4j2, ...)',
    start(line) {
      const m = RE_TS_START.exec(line);
      if (!m || !parseTime(m[1])) return null;
      const h = parseHeader(line.slice(m[0].length));
      return { time: m[1], thread: h.thread, level: h.level, source: h.source, code: '', message: h.message };
    }
  };

  F.lvl = {
    label: 'Log with a level at the start of each line',
    start(line) {
      const m = RE_LVL_START.exec(line);
      if (!m) return null;
      let rest = m[2], time = '', source = '';
      const t = RE_TS_START.exec(rest);
      if (t && parseTime(t[1])) { time = t[1]; rest = rest.slice(t[0].length); }
      const p = /^([A-Za-z_][\w.\-]*):(?!\/\/)([\s\S]*)$/.exec(rest); // Python default: ERROR:root:message
      if (p) { source = p[1]; rest = p[2]; }
      return { time, thread: '', level: m[1], source, code: '', message: rest.trim() };
    }
  };

  F.plain = {
    label: 'Plain text log',
    start(line) {
      if (line.trim() === '' || RE_CONT.test(line)) return null;
      const m = RE_LEVEL_HDR.exec(line.slice(0, 100));
      return { time: '', thread: '', level: m ? m[1] : '', source: '', code: '', message: line.trim() };
    }
  };

  const DETECT_ORDER = ['dis', 'pc', 'spark', 'json', 'syslog', 'ts', 'lvl'];

  function detectFormat(lines) {
    const sample = [];
    for (let i = 0; i < lines.length && sample.length < 4000; i++) if (lines[i].trim() !== '') sample.push(lines[i]);
    if (!sample.length) return 'plain';
    let best = null, bestCov = 0;
    for (const id of DETECT_ORDER) {
      let n = 0;
      for (const l of sample) if (F[id].start(l)) n++;
      const cov = n / sample.length;
      if (cov >= 0.2) return id;
      if (cov > bestCov) { bestCov = cov; best = id; }
    }
    return bestCov >= 0.05 ? best : 'plain';
  }

  /* ------------------------------------------------------------------ *
   * Level inference (for lines that carry no level of their own)
   * ------------------------------------------------------------------ */

  const NEG = [
    /\b(?:no|zero|0)\s+(?:row\s+)?(?:transformation\s+)?(?:errors?|failures?|exceptions?|warnings?)\b/gi,
    /without\s+(?:any\s+)?(?:errors?|warnings?)/gi,
    /\[0\]\s*(?:row\s+)?(?:transformation\s+)?(?:errors?|rejected|failed|failures?|warnings?)\b/gi,
    /\b(?:errors?|failed|failures?|rejected(?:\s+rows?)?|warnings?)\s*(?:count|rows?)?\s*[:=\[]\s*0\b(?![.,]?\d)/gi,
    /\b(?:error|rejected|failed)\s+rows?\s*\[0\]/gi,
    /\berrors?\s*\(\s*0\s*\)/gi
  ];
  const NOISE = /\b(?:error|errors|reject(?:ed)?|bad)\s+(?:file|files|log|logs|directory|dir|folder|threshold|handling|table|path|output)\b|\bon error\b|\berror[_\- ]?(?:file|log|dir|threshold|handling)\b|\bfail(?:ed)?[_\- ]?over\b/gi;
  const ERR_WORDS = /\b(?:fatal|error|errors|failed|failure|failures|exception|exceptions|traceback|aborted|abnormally|terminated|cannot|can't|could not|couldn't|unable to|denied|refused|timed out|out of memory|killed|ORA-\d{4,5}|SQLSTATE|SQL ?Error|segmentation fault)\b/i;
  const WARN_WORDS = /\b(?:warning|warn|warned|deprecated|deprecation|retrying|will be ignored|ignoring|skipping|skipped|truncated)\b/i;
  const WARN_ROWS = /read\s*\[[1-9]\d*\]\s*error rows|rejected\s+rows?\s*\[[1-9]\d*\]|\[[1-9]\d*\]\s+(?:rows?\s+)?rejected|\[[1-9]\d*\]\s+row transformation errors/i;

  const WARN_ROWS_G = new RegExp(WARN_ROWS.source, 'gi');
  const PATHS = /[A-Za-z]:\\[^\s\]]+|(?:\/[\w.\-]+){2,}\/?/g; // file paths often contain words like "error" or "failed"

  function inferLevel(text, hasTrace) {
    if (hasTrace) return 5;
    const head = text.length > 1500 ? text.slice(0, 1500) : text;
    const warnRows = WARN_ROWS.test(head);
    let t = head.replace(PATHS, ' ').replace(NOISE, ' ').replace(WARN_ROWS_G, ' '); // "[2] rows rejected" is a warning, not a failure
    for (const r of NEG) t = t.replace(r, ' ');
    // "Oracle Fatal Error" inside a database message is still just an error; only a message that opens with FATAL is
    if (/^\W*fatal\b/i.test(t.trim())) return 6;
    if (ERR_WORDS.test(t)) return 5;
    if (warnRows || WARN_WORDS.test(t)) return 4;
    return 0;
  }

  /* ------------------------------------------------------------------ *
   * parseLog
   * ------------------------------------------------------------------ */

  // Splits text into lines the way a terminal shows them: a bare carriage return overwrites the line
  // (so Spark's progress bars collapse to their last state instead of thousands of lines).
  function splitLines(text) {
    const raw = text.split('\n');
    const out = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      let l = raw[i];
      if (l.endsWith('\r')) l = l.slice(0, -1);
      if (l.indexOf('\r') >= 0) l = l.split('\r').filter(Boolean).pop() || '';
      out[i] = l;
    }
    if (out.length && out[out.length - 1] === '') out.pop();
    return out;
  }

  const COLUMNS = [
    { key: 'line', label: 'Line', type: 'num' },
    { key: 'time', label: 'Time', type: 'date' },
    { key: 'gap', label: 'Gap (s)', type: 'num' },
    { key: 'level', label: 'Level', type: 'text' },
    { key: 'thread', label: 'Thread', type: 'text' },
    { key: 'source', label: 'Source', type: 'text' },
    { key: 'code', label: 'Code', type: 'text' },
    { key: 'message', label: 'Message', type: 'text' },
    { key: 'lines', label: 'Lines', type: 'num' }
  ];

  /**
   * opts: { format: 'auto' | id, infer: true }
   * Returns { format, formatLabel, columns, colIndex, rows, lv, inf, t, count, totalLines, explicitTimes }
   *   lv   level of each entry (0 unknown, 1 trace ... 6 fatal)
   *   inf  0 level was in the file, 1 guessed from the text, 2 default for this format, 3 set by a custom rule
   *   t    time of each entry in ms (the last known time is carried forward), NaN before the first time
   */
  function parseLog(text, opts) {
    opts = opts || {};
    const lines = splitLines(text);
    const fmtId = opts.format && opts.format !== 'auto' && F[opts.format] ? opts.format : detectFormat(lines);
    const fmt = F[fmtId];
    const infer = opts.infer !== false;

    const entries = [];
    let cur = null;
    const begin = (f, lineNo) => {
      cur = { line: lineNo, f, rest: [], trace: false, level: levelCode(f.level), inferred: 0 };
      entries.push(cur);
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const f = fmt.start(line);
      if (f) { begin(f, i + 1); continue; }
      if (cur === null) {
        if (line.trim() === '') continue;
        begin({ time: '', thread: '', level: '', source: '', code: '', message: line.trim() }, i + 1);
        continue;
      }
      // an error that arrives with no header of its own, right after a quieter entry
      if (cur.level < 5 && fmtId !== 'pc' && RE_STRONG_ERR.test(line)) {
        begin({ time: '', thread: '', level: 'ERROR', source: '', code: '', message: line.trim() }, i + 1);
        cur.inferred = 1;
        continue;
      }
      cur.rest.push(line);
      if (RE_TRACE_LINE.test(line)) cur.trace = true;
    }

    const n = entries.length;
    const lv = new Uint8Array(n), inf = new Uint8Array(n);
    const t = new Float64Array(n);
    const rows = new Array(n);
    const explicit = new Float64Array(n).fill(NaN);
    let explicitTimes = 0, lastExplicit = NaN, lastCarried = NaN, dayAdd = 0, lastOnly = -Infinity;
    const gaps = new Array(n).fill('');
    const used = {};

    for (let i = 0; i < n; i++) {
      const e = entries[i], f = e.f;
      while (e.rest.length && e.rest[e.rest.length - 1].trim() === '') e.rest.pop();
      let message = e.rest.length ? f.message + '\n' + e.rest.join('\n') : f.message;
      if (message.length > MAX_MESSAGE) message = message.slice(0, MAX_MESSAGE) + '\n… (message cut at ' + MAX_MESSAGE + ' characters)';

      // level
      let level = e.level;
      let how = e.inferred;
      if (!level && infer) {
        const g = inferLevel(message, e.trace);
        if (g) { level = g; how = 1; } else if (fmt.default) { level = fmt.default; how = 2; }
      }
      lv[i] = level;
      inf[i] = how;

      // time
      let timeText = '';
      const pt = f.time ? parseTime(f.time) : null;
      if (pt) {
        timeText = pt.text;
        let ms = pt.ms;
        if (pt.only) {
          if (ms < lastOnly - 12 * 3600000) dayAdd += 86400000;
          lastOnly = ms;
          ms += dayAdd;
        }
        explicit[i] = ms;
        explicitTimes++;
        if (!Number.isNaN(lastExplicit) && ms >= lastExplicit) gaps[i] = ((ms - lastExplicit) / 1000).toFixed(3);
        lastExplicit = ms;
        lastCarried = ms;
      }
      t[i] = lastCarried;

      const nLines = 1 + e.rest.length;
      rows[i] = [String(e.line), timeText, gaps[i], LEVEL_NAMES[level] || '', f.thread || '', f.source || '', f.code || '', message, String(nLines)];
      for (let c = 0; c < 9; c++) if (rows[i][c] !== '') used[c] = true;
    }

    // keep only the columns that carry information
    const keep = [];
    COLUMNS.forEach((c, idx) => {
      if (c.key === 'message' || c.key === 'line' || used[idx]) keep.push(idx);
    });
    if (!used[8] || !rows.some((r) => r[8] !== '1')) { const k = keep.indexOf(8); if (k >= 0) keep.splice(k, 1); }
    const columns = keep.map((i) => COLUMNS[i]);
    const colIndex = {};
    columns.forEach((c, i) => { colIndex[c.key] = i; });
    const slim = rows.map((r) => keep.map((i) => r[i]));

    return {
      format: fmtId, formatLabel: fmt.label, columns, colIndex, rows: slim, lv, inf, t,
      count: n, totalLines: lines.length, explicitTimes, explicit
    };
  }

  /**
   * Applies the person's own rules to the levels: each rule is { text, regex, level } where level is a
   * name such as "ERROR". The first matching rule wins and marks the entry as set by a rule.
   */
  function applyLevelRules(p, rules) {
    const li = p.colIndex.level, mi = p.colIndex.message;
    const compiled = [];
    for (const r of rules || []) {
      const code = levelCode(r.level);
      if (!code || !r.text) continue;
      if (r.regex) {
        const sr = core.safeRegex(r.text, 'i');
        if (sr.re) compiled.push({ test: (s) => sr.re.test(s), code });
      } else {
        const needle = r.text.toLowerCase();
        compiled.push({ test: (s) => s.toLowerCase().includes(needle), code });
      }
    }
    if (!compiled.length || li === undefined) return 0;
    let changed = 0;
    for (let i = 0; i < p.count; i++) {
      const msg = p.rows[i][mi];
      const head = msg.length > 2000 ? msg.slice(0, 2000) : msg;
      for (const c of compiled) {
        if (c.test(head)) {
          if (p.lv[i] !== c.code) changed++;
          p.lv[i] = c.code;
          p.inf[i] = 3;
          p.rows[i][li] = LEVEL_NAMES[c.code];
          break;
        }
      }
    }
    return changed;
  }

  /* ------------------------------------------------------------------ *
   * Message templates: "Read [200] rows ..." and "Read [350] rows ..." are the same pattern
   * ------------------------------------------------------------------ */

  function messageTemplate(msg) {
    let s = (msg.split('\n', 1)[0] || '').slice(0, 300);
    s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
      .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
      .replace(/\[[^\]]*\]/g, '[?]')
      .replace(/'[^']*'|"[^"]*"/g, '?')
      .replace(/\b(?:application|app|job|stage|task|container|executor|attempt)[_-][\w-]+/gi, (m) => m.split(/[_-]/)[0] + '_?')
      .replace(/[A-Za-z]:\\[^\s]+|\/(?:[\w.\-]+\/)+[\w.\-]*/g, '<path>')
      .replace(/\d+(?:\.\d+)?/g, '#')
      .replace(/\s+/g, ' ')
      .trim();
    return s;
  }

  function buildTemplates(p) {
    const mi = p.colIndex.message;
    const map = new Map();
    const ids = new Int32Array(p.count);
    const list = [];
    for (let i = 0; i < p.count; i++) {
      const key = messageTemplate(p.rows[i][mi]);
      let id = map.get(key);
      if (id === undefined) {
        id = list.length;
        map.set(key, id);
        list.push({ key, n: 0, maxLevel: 0, first: i, sample: p.rows[i][mi].split('\n', 1)[0].slice(0, 200) });
      }
      ids[i] = id;
      const tpl = list[id];
      tpl.n++;
      if (p.lv[i] > tpl.maxLevel) tpl.maxLevel = p.lv[i];
    }
    return { ids, list };
  }

  /* ------------------------------------------------------------------ *
   * Informatica message codes
   * ------------------------------------------------------------------ */

  const CODE_FAMILIES = {
    TM: 'Session run (Data Transformation Manager)', LM: 'Workflow (Load Manager)', BLKR: 'Reader (source side)',
    RR: 'Reader (source side)', WRT: 'Writer (target side)', CMN: 'Common services, such as database drivers',
    TE: 'Transformation engine', TT: 'Transformations', PETL: 'Pipeline engine (partitioning)', SORT: 'Sorter transformation',
    VAR: 'Mapping variables and parameters', DBG: 'Reader and writer status detail', DISP: 'Process start-up (dispatcher)',
    SDK: 'Session recovery', FTP: 'File transfer (FTP)', XMLR: 'XML reader', XMLW: 'XML writer', SF: 'Server framework',
    MPSVCCMN: 'Mapping service (Data Integration Service)', LDTM: 'Mapping run (Data Integration Service)'
  };
  const CODE_NOTES = {
    TM_6014: 'The session is starting.', TM_6683: 'Names the repository.', TM_6684: 'Names the Integration Service.',
    TM_6685: 'Names the workflow.', TM_6686: 'Names the folder.', TM_6101: 'Names the mapping.',
    TM_6703: 'Shows which Integration Service and version ran the session.',
    BLKR_16003: 'The reader started up correctly.', BLKR_16008: 'The reader finished.',
    BLKR_16019: 'How many rows the reader read from a source, and how many of them were error rows.',
    WRT_8001: 'The writer could not connect to the target database.', WRT_8068: 'The writer could not start, so the load stopped.',
    WRT_8229: 'The target database returned an error. The database message follows in the text.',
    WRT_8085: 'The writer stopped because of an internal error.', WRT_8167: 'The writer started loading a target table.',
    WRT_8158: 'Start of the load, with its target tables.',
    CMN_1021: 'A database driver event (connection details).', CMN_1022: 'A database driver reported an error. The database message follows in the text.',
    PETL_24020: 'A summary line for a target load order group.', TE_7212: 'A transformation cache was enlarged.',
    DBG_21438: 'Which source and user the reader uses.', DBG_21430: 'Which input the reader is reading.'
  };

  function describeCode(code) {
    if (!code) return null;
    const m = /^([A-Za-z]+)_(\d+)$/.exec(code);
    if (!m) return null;
    const fam = CODE_FAMILIES[m[1].toUpperCase()] || '';
    const note = CODE_NOTES[code.toUpperCase()] || '';
    if (!fam && !note) return null;
    return { family: fam, note };
  }

  /* ------------------------------------------------------------------ *
   * Known problems: plain-English hints for errors seen in Informatica, Spark and database logs
   * ------------------------------------------------------------------ */

  const KNOWN_ISSUES = [
    // Spark / JVM
    { id: 'oom-heap', re: /java\.lang\.OutOfMemoryError: Java heap space/, title: 'Java heap space ran out', hint: 'A JVM (a Spark driver or executor, or an Informatica service) ran out of heap memory. Usual fixes: give it more memory (in Spark, spark.executor.memory or spark.driver.memory), work in smaller partitions, or avoid pulling large data to the driver with collect() or toPandas().' },
    { id: 'oom-gc', re: /GC overhead limit exceeded/, title: 'Too much time spent in garbage collection', hint: 'The JVM is almost out of memory and spending its time cleaning up. Treat it like a heap problem: more memory, or smaller partitions.' },
    { id: 'oom-other', re: /OutOfMemoryError: (?:Metaspace|Direct buffer memory|unable to create (?:new )?native thread)/, title: 'Out of a non-heap memory area', hint: 'The JVM ran out of memory outside the normal heap (Metaspace, direct buffers or threads). Raise the matching limit, or check for a leak of threads or classes.' },
    { id: 'yarn-mem', re: /Container killed by YARN for exceeding (?:physical |virtual )?memory limits|exceeding memory limits/i, title: 'YARN killed a container for using too much memory', hint: 'The executor used more memory than YARN allowed (heap plus off-heap overhead). Raise spark.executor.memoryOverhead or spark.executor.memory, or reduce the data each task handles.' },
    { id: 'exit143', re: /Container killed on request\. Exit code is 143|exit(?:ed)? (?:with )?(?:code|status) 143/i, title: 'A container was stopped from outside (exit 143)', hint: 'Something stopped the container, often YARN (a memory limit or preemption) or the job being killed. Look just before this line for a memory message or a kill request.' },
    { id: 'executor-lost', re: /ExecutorLostFailure|Lost executor \d+|Executor (?:\d+ )?lost/, title: 'An executor was lost', hint: 'An executor stopped mid-job. Common causes are running out of memory, a node going away or being preempted, or a very long garbage collection pause.' },
    { id: 'fetch-failed', re: /FetchFailedException|MetadataFetchFailedException/, title: 'A shuffle fetch failed', hint: 'A task could not read shuffle data from another executor, usually because that executor or node was lost or ran out of memory. Look for an executor loss or memory message just before.' },
    { id: 'stage-abort', re: /Job aborted due to stage failure/, title: 'Spark gave up after repeated task failures', hint: 'A task failed several times and Spark stopped the job. The real cause is in the "Caused by" lines of this entry or in the first error before it.' },
    { id: 'py4j', re: /Py4JJavaError|py4j\.protocol\.Py4J/, title: 'A Java error surfaced through PySpark', hint: 'PySpark called Java code that threw an exception. The cause is on the lines starting with ":" or "Caused by:" below it, not in the Python frames above.' },
    { id: 'analysis', re: /AnalysisException|cannot resolve '?`?[\w.]+`?'? given input columns|Table or view not found|UNRESOLVED_COLUMN|TABLE_OR_VIEW_NOT_FOUND|Column '[^']+' does not exist/, title: 'Spark could not find a column or table', hint: 'A column or table name in the query does not match the data. Check spelling and case, and print df.columns to see what is really there.' },
    { id: 'path-missing', re: /Path does not exist|FileNotFoundException|NoSuchFileException|No such file or directory/, title: 'A file or path was not found', hint: 'The path does not exist where the job looks for it. Check the path, whether an earlier step wrote the data yet, and that the same path is visible from the executors.' },
    { id: 'py-worker', re: /Python worker (?:exited unexpectedly|failed to connect back)|python worker crashed/i, title: 'The Python worker process died', hint: 'The Python side of an executor crashed or could not start. Common causes are running out of memory in Python code (a UDF or pandas) or a Python version or environment mismatch.' },
    { id: 'py-version', re: /Python in worker has different version/, title: 'Python versions differ between driver and workers', hint: 'Set PYSPARK_PYTHON and PYSPARK_DRIVER_PYTHON so the driver and every executor use the same Python version.' },
    { id: 'module-missing', re: /ModuleNotFoundError|ImportError: No module named/, title: 'A Python package is missing', hint: 'The package is not installed where the code ran. On a cluster, make it available to executors too (a packaged environment or --py-files), not only the driver.' },
    { id: 'not-serializable', re: /Task not serializable|NotSerializableException/, title: 'Spark could not send an object to the executors', hint: 'A function captured something that cannot be serialized, such as a connection, a SparkSession or a class holding one. Create it inside the function, or broadcast plain data instead.' },
    { id: 'conn-refused', re: /Connection refused|ConnectException/, title: 'A connection was refused', hint: 'Nothing accepted the connection at that host and port. Check that the service is running, the address and port are right, and that no firewall blocks it.' },
    { id: 'timeout', re: /SocketTimeoutException|Read timed out|Connection timed out|connect timed out|Futures timed out|RpcTimeoutException/, title: 'A network call timed out', hint: 'The other side did not answer in time. It may be overloaded, unreachable, or paused in garbage collection. For Spark, raising spark.network.timeout can help once the cause is understood.' },
    { id: 'disk-full', re: /No space left on device/, title: 'A disk is full', hint: 'There is no free space where the job writes (often shuffle or spill directories, or temp space). Free space or point the directories at a larger disk.' },
    { id: 'too-many-files', re: /Too many open files/, title: 'Too many open files', hint: 'The process hit the operating system limit on open files. Raise the ulimit, or reduce the number of shuffle or output files.' },
    { id: 'permission', re: /Permission denied|AccessControlException|AccessDeniedException/, title: 'Permission was denied', hint: 'The user running the job is not allowed to read or write that location. Check file or folder permissions, HDFS or bucket policies, and which user the job runs as.' },
    { id: 'broken-pipe', re: /Broken pipe|Connection reset by peer/, title: 'The other side closed the connection', hint: 'The remote process closed the connection. This often follows a crash or restart on the other side, so look for an earlier error there.' },
    { id: 'max-result', re: /Total size of serialized results .* is bigger than spark\.driver\.maxResultSize/, title: 'Too much data was sent back to the driver', hint: 'A collect() or toPandas() returned more than spark.driver.maxResultSize. Aggregate or filter first, write to storage instead, or raise the limit and driver memory.' },
    { id: 'kerberos', re: /GSSException|Failed to find any Kerberos tgt|KrbException/, title: 'A Kerberos login problem', hint: 'The Kerberos ticket is missing or expired, or the keytab or principal is wrong. Run kinit, or check the keytab and principal settings.' },
    { id: 'ctx-stopped', re: /Cannot call methods on a stopped SparkContext|SparkContext was shut down|SparkContext has been shutdown/, title: 'The SparkContext was already stopped', hint: 'This is usually a follow-on error. Something failed earlier and stopped Spark, so find the first error above this one.' },
    { id: 'classpath', re: /ClassNotFoundException|NoClassDefFoundError|NoSuchMethodError|UnsupportedClassVersionError/, title: 'A Java class or method is missing', hint: 'A jar is missing from the classpath, or two versions of a library clash. Check the jars given to the job and the Java and library versions.' },
    { id: 'npe', re: /NullPointerException/, title: 'A null value was used', hint: 'Code used a value that was null. In Spark this is often a UDF or a lookup on a missing key. Check for null handling near the line shown in the stack trace.' },
    { id: 'py-none', re: /'NoneType' object/, title: 'A Python value was None', hint: "The code treated None as if it held data. Find the call that returned None (often a failed lookup or a function with no return)." },
    { id: 'py-error', re: /\b(?:ZeroDivisionError|KeyError|IndexError|TypeError|ValueError|AttributeError|NameError)\b/, title: 'A Python error in the script', hint: 'The script itself raised the error. The last "File ..., line N" in the traceback is where it happened.' },
    { id: 'task-size', re: /contains a task of very large size/, title: 'Tasks are very large', hint: 'Each task carries a lot of data in its closure. Use broadcast variables for big lookup data and avoid capturing large objects in functions.' },
    // Databases
    { id: 'ora-12154', re: /ORA-12154/, title: 'Oracle: could not resolve the connect identifier', hint: 'The TNS name in the connection is not found. Check the name against tnsnames.ora on the machine that runs the job, and TNS_ADMIN.' },
    { id: 'ora-conn', re: /ORA-125(?:41|14)|ORA-12170|ORA-12505/, title: 'Oracle: cannot reach the database listener', hint: 'No listener answered, or it does not know the service. Check host, port and service name, that the database is up, and the network path.' },
    { id: 'ora-01017', re: /ORA-01017/, title: 'Oracle: invalid username or password', hint: 'The login was rejected. Check the connection object credentials, and whether the password changed or the account is locked.' },
    { id: 'ora-00942', re: /ORA-00942/, title: 'Oracle: table or view does not exist', hint: 'The table is not there, or the user has no privilege on it. Check the schema prefix, the spelling, and the grants.' },
    { id: 'ora-00001', re: /ORA-00001/, title: 'Oracle: unique constraint violated', hint: 'A row duplicates an existing key. Check the source for duplicates, or whether the target was already loaded.' },
    { id: 'ora-01400', re: /ORA-01400/, title: 'Oracle: cannot insert NULL', hint: 'A required target column received no value. Check the mapping for that column and the source data for nulls.' },
    { id: 'ora-12899', re: /ORA-12899/, title: 'Oracle: value too large for the column', hint: 'A value is longer than the target column allows. Widen the column or trim the value in the mapping.' },
    { id: 'ora-01722', re: /ORA-01722/, title: 'Oracle: invalid number', hint: 'Text that is not a number was converted to a number. Check the source data and the data types in the mapping.' },
    { id: 'ora-01555', re: /ORA-01555/, title: 'Oracle: snapshot too old', hint: 'A long read could not keep a consistent view because undo data was overwritten. Run during a quieter period, shorten the read, or ask the DBA about undo retention.' },
    { id: 'ora-space', re: /ORA-0165[23]/, title: 'Oracle: a tablespace is full', hint: 'The database could not extend a table or index. The DBA needs to add space.' },
    { id: 'mssql-login', re: /Login failed for user/, title: 'SQL Server: login failed', hint: 'The credentials were rejected, or the account cannot reach that database. Check the user, password and default database.' },
    { id: 'truncated', re: /String or binary data would be truncated/, title: 'SQL Server: value too long for the column', hint: 'A value is longer than the target column. Widen the column or trim the value.' },
    { id: 'deadlock', re: /deadlock victim|ORA-00060|Deadlock found when trying to get lock/i, title: 'A database deadlock', hint: 'Two sessions waited on each other and the database stopped one. Retrying often works; reduce parallel writes to the same table if it repeats.' },
    { id: 'pk-violation', re: /Violation of PRIMARY KEY constraint|duplicate key value violates unique constraint|Duplicate entry '.*' for key|DUPLICATE_VALUE/i, title: 'A duplicate key', hint: 'A row duplicates an existing key in the target. Check the source for duplicates, or whether this data was already loaded.' },
    // Informatica
    { id: 'infa-db-connect', re: /WRT_8001|Error connecting to database|Failed to connect to database using user/, title: 'Informatica: cannot connect to the database', hint: 'The writer or reader could not log in to a database. Check the connection object (user, password, connect string), that the database is up, and the network path from the Integration Service machine.' },
    { id: 'infa-writer-init', re: /WRT_8068|Writer initialization failed/, title: 'Informatica: the writer could not start', hint: 'The load stopped before any rows were written. The cause is usually a connection or target table problem, so read the messages just above this one.' },
    { id: 'infa-db-errors', re: /WRT_8229|Database errors occurred/, title: 'Informatica: the target database returned an error', hint: 'The database message is in the text of this entry. Look up its code (for example the ORA- number) to see what the database objected to.' },
    { id: 'infa-driver', re: /CMN_1022|Database driver error/, title: 'Informatica: a database driver error', hint: 'The driver passed on an error from the database. The database message follows in the text, so use that to find the cause.' },
    { id: 'infa-rejected', re: /Rejected Rows \[[1-9]\d*\]|read \[[1-9]\d*\] error rows|\[[1-9]\d*\] row transformation errors/i, title: 'Informatica: some rows were rejected or had errors', hint: 'Not all rows made it through. Open the reject (bad) file or the session error log to see which rows were rejected and why.' },
    { id: 'infa-session-failed', re: /Session (?:run )?(?:completed )?(?:with )?(?:failure|failed)|completed with failure/i, title: 'Informatica: the session or workflow failed', hint: 'Look at the first error before this line. It is usually the cause, and the failure message is only the summary.' },
    { id: 'infa-service', re: /Cannot connect to (?:the )?(?:Integration|Repository|Data Integration) Service/i, title: 'Informatica: a service could not be reached', hint: 'Check that the service is running in the Administrator tool and that the node and network are healthy.' },
    { id: 'infa-memory', re: /Insufficient buffer|Unable to allocate memory|memory allocation failed|DTM buffer/i, title: 'Informatica: the session ran short of memory or buffer', hint: 'Consider raising the DTM Buffer Size or the cache sizes in the session properties, or reduce the number of partitions.' },
    { id: 'idmc-agent', re: /Secure Agent.{0,60}(?:not running|unavailable|is down|unreachable)/i, title: 'IDMC: the Secure Agent is not available', hint: 'Check that the Secure Agent service is running and shows as available in Administrator, and that the machine can reach IDMC.' }
  ];

  function matchIssues(text) {
    const head = text.length > 6000 ? text.slice(0, 6000) : text;
    const out = [];
    for (const k of KNOWN_ISSUES) if (k.re.test(head)) out.push(k);
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Run analysis
   * ------------------------------------------------------------------ */

  const RE_EXC_JAVA = /\b((?:[a-z_][\w]*\.)+[A-Z][\w$]*(?:Exception|Error|Throwable))\b/g;
  const RE_EXC_PY = /(?:^|\n)([A-Z]\w*(?:Error|Exception|Warning)|KeyboardInterrupt)(?::|\n|$)/g;

  function analyzeLog(p) {
    const n = p.count;
    const mi = p.colIndex.message;
    const ti = p.colIndex.time;
    const ci = p.colIndex.code;
    const counts = [0, 0, 0, 0, 0, 0, 0];
    let firstErr = -1, lastErr = -1, firstWarn = -1, firstTime = null, lastTime = null;
    for (let i = 0; i < n; i++) {
      counts[p.lv[i]]++;
      if (p.lv[i] >= 5) { if (firstErr < 0) firstErr = i; lastErr = i; }
      else if (p.lv[i] === 4 && firstWarn < 0) firstWarn = i;
      if (ti !== undefined && p.rows[i][ti]) { if (firstTime === null) firstTime = i; lastTime = i; }
    }

    // known problems and exceptions (only entries that are warnings or worse, to keep this quick)
    const issues = new Map();
    const exceptions = new Map();
    let tracebacks = 0, lastTrace = null;
    for (let i = 0; i < n; i++) {
      const lvl = p.lv[i];
      const msg = p.rows[i][mi];
      const hasPyTrace = msg.indexOf('Traceback (most recent call last)') >= 0;
      if (hasPyTrace) {
        tracebacks++;
        const frames = msg.match(/File "([^"]+)", line (\d+), in ([^\n]+)/g);
        const last = frames ? /File "([^"]+)", line (\d+), in ([^\n]+)/.exec(frames[frames.length - 1]) : null;
        // the exception is the first unindented line after the last stack frame
        const ml = msg.split('\n');
        let lastFrame = -1;
        ml.forEach((l, k) => { if (/^\s+File "/.test(l)) lastFrame = k; });
        let exLine = '';
        for (let k = lastFrame + 1; k < ml.length; k++) { if (ml[k] && !/^\s/.test(ml[k]) && !/^Traceback/.test(ml[k])) { exLine = ml[k]; break; } }
        lastTrace = { index: i, file: last ? last[1] : '', line: last ? +last[2] : 0, func: last ? last[3].trim() : '', error: exLine.slice(0, 200) };
      }
      if (lvl < 4) continue;
      for (const k of KNOWN_ISSUES) {
        if (!k.re.test(msg.length > 6000 ? msg.slice(0, 6000) : msg)) continue;
        let s = issues.get(k.id);
        if (!s) { s = { id: k.id, title: k.title, hint: k.hint, count: 0, first: i, last: i, level: lvl }; issues.set(k.id, s); }
        s.count++; s.last = i;
        if (lvl > s.level) s.level = lvl;
      }
      const seen = new Set();
      let m;
      RE_EXC_JAVA.lastIndex = 0;
      while ((m = RE_EXC_JAVA.exec(msg.length > 6000 ? msg.slice(0, 6000) : msg)) && seen.size < 4) seen.add(m[1]);
      RE_EXC_PY.lastIndex = 0;
      while ((m = RE_EXC_PY.exec(msg.length > 6000 ? msg.slice(0, 6000) : msg)) && seen.size < 6) seen.add(m[1]);
      for (const name of seen) {
        const e = exceptions.get(name) || { name, count: 0, first: i };
        e.count++;
        exceptions.set(name, e);
      }
    }

    // Informatica: names, source and target row counts
    const infa = { names: {}, sources: [], targets: [] };
    const take = (re, key, group) => {
      for (let i = 0; i < n; i++) {
        const msg = p.rows[i][mi];
        const m = re.exec(msg);
        if (m) { infa.names[key] = m[group || 1]; return; }
      }
    };
    take(/Initializing session \[([^\]]+)\]/, 'session');
    take(/Mapping name:\s*\[?([^\s\]\[]+)/, 'mapping');
    take(/Workflow:\s*\[([^\]]+)\]/, 'workflow');
    take(/Folder:\s*\[([^\]]*)\]/, 'folder');
    take(/Repository Name:\s*\[([^\]]+)\]/, 'repository');
    take(/run by [^\[]*Integration Service \[([^\]]+)\](?:, version \[([^\]]+)\])?/, 'service');
    for (let i = 0; i < n; i++) {
      const msg = p.rows[i][mi];
      let m = /Read \[(\d+)\] rows, read \[(\d+)\] error rows for source table \[([^\]]*)\](?: instance name \[([^\]]*)\])?/.exec(msg);
      if (m) { infa.sources.push({ name: m[4] || m[3], rows: +m[1], errors: +m[2], index: i }); continue; }
      m = /Output Rows \[(\d+)\][\s\S]{0,80}?Applied Rows \[(\d+)\][\s\S]{0,80}?Rejected Rows \[(\d+)\]/.exec(msg);
      if (m) {
        const nm = /(?:Table|Target)[^\n]{0,40}?:\s*\[?([A-Za-z0-9_$.\-]+)\]?/.exec(msg) || /Target:?\s*\[?([A-Za-z0-9_$.\-]+)/.exec(msg);
        infa.targets.push({ name: nm ? nm[1] : '(target)', output: +m[1], applied: +m[2], rejected: +m[3], index: i });
      }
    }
    const hasInfa = !!(Object.keys(infa.names).length || infa.sources.length || infa.targets.length);

    // Spark
    const spark = {};
    for (let i = 0; i < n; i++) {
      const msg = p.rows[i][mi];
      let m;
      if (!spark.version && (m = /Running Spark version ([\d.]+)/.exec(msg))) spark.version = m[1];
      if (!spark.appName && (m = /Submitted application: (.+)/.exec(msg))) spark.appName = m[1].split('\n')[0].trim();
      if (!spark.appId && (m = /\b(application_\d+_\d+|app-\d{14}-\d+|local-\d+)\b/.exec(msg))) spark.appId = m[1];
    }
    let lostTasks = 0, lostExecutors = 0;
    const jobs = [];
    for (let i = 0; i < n; i++) {
      const msg = p.rows[i][mi];
      if (msg.indexOf('Lost task') >= 0) lostTasks++;
      if (/Lost executor|ExecutorLostFailure/.test(msg)) lostExecutors++;
      const m = /Job (\d+) (?:finished|failed): (.*?), took ([\d.]+) s/.exec(msg);
      if (m) jobs.push({ id: +m[1], seconds: parseFloat(m[3]), index: i, what: m[2].slice(0, 80) });
    }
    if (lostTasks) spark.lostTasks = lostTasks;
    if (lostExecutors) spark.lostExecutors = lostExecutors;
    if (jobs.length) { spark.jobs = jobs.length; spark.slowestJobs = jobs.sort((a, b) => b.seconds - a.seconds).slice(0, 3); }

    // slowest gaps between timestamped entries
    const gi = p.colIndex.gap;
    const gaps = [];
    if (gi !== undefined) {
      for (let i = 0; i < n; i++) {
        const g = parseFloat(p.rows[i][gi]);
        if (g > 0) gaps.push({ index: i, seconds: g });
      }
      gaps.sort((a, b) => b.seconds - a.seconds);
    }

    // how did it end?
    let outcome = null;
    for (let i = n - 1; i >= Math.max(0, n - 60); i--) {
      const msg = p.rows[i][mi].split('\n', 1)[0];
      if (/\b(?:complet|succe|fail|finish|terminat|abort|exit|stopp|shut ?down)/i.test(msg)) { outcome = { index: i, text: msg.slice(0, 200) }; break; }
    }

    let spanSeconds = null;
    if (firstTime !== null && lastTime !== null && !Number.isNaN(p.t[firstTime]) && !Number.isNaN(p.t[lastTime])) {
      spanSeconds = (p.t[lastTime] - p.t[firstTime]) / 1000;
    }

    return {
      counts, firstErr, lastErr, firstWarn,
      first: firstTime !== null ? p.rows[firstTime][ti] : '', last: lastTime !== null ? p.rows[lastTime][ti] : '', spanSeconds,
      issues: Array.from(issues.values()).sort((a, b) => b.level - a.level || b.count - a.count),
      exceptions: Array.from(exceptions.values()).sort((a, b) => b.count - a.count).slice(0, 8),
      infa: hasInfa ? infa : null, spark: Object.keys(spark).length ? spark : null,
      python: tracebacks ? { tracebacks, last: lastTrace } : null,
      gaps: gaps.slice(0, 8), outcome
    };
  }

  const api = {
    LEVEL_NAMES, levelCode, parseTime, parseLog, splitLines, detectFormat, inferLevel, applyLevelRules,
    messageTemplate, buildTemplates, describeCode, matchIssues, analyzeLog, KNOWN_ISSUES, FORMATS: F
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FlatLogs = api;
})(typeof window !== 'undefined' ? window : globalThis);

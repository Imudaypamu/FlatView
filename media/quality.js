/*
 * Data quality checks and schema/code generation for Flat Table Viewer.
 * Works on the loaded table (headers, types, string rows) plus Parquet/JSON metadata.
 * Runs in the webview and in Node (tests).
 */
(function (root) {
  'use strict';

  const NUM_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
  const INT_RE = /^[-+]?\d+$/;
  const NULLISH = new Set(['null', 'none', 'nil', 'n/a', 'na', 'nan', '#n/a', '-', '?', 'undefined', '(null)']);
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
  const PHONE_RE = /^\+?[\d ()\-.]{9,17}$/;
  const SSN_RE = /^\d{3}-\d{2}-\d{4}$/;
  const CARD_RE = /^(?:\d[ -]?){13,19}$/;
  const KEY_RE = /(^id$|_id$|^.*Id$|^key$|_key$|uuid|guid|^pk$)/;
  const PK_RE = /^(id|uuid|guid|pk|row_id|record_id)$/i;
  const AMOUNT_RE = /(amount|price|qty|quantity|count|total|cost|revenue|age)/i;
  const SAMPLE = 5;

  function luhn(s) {
    const d = s.replace(/\D/g, ''); let sum = 0; let alt = false;
    for (let i = d.length - 1; i >= 0; i--) { let n = +d[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; }
    return d.length >= 13 && sum % 10 === 0;
  }
  function parseDateMs(v) {
    if (!/\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) return NaN;
    const t = Date.parse(v.length === 10 && v[4] === '-' ? v + 'T00:00:00Z' : v);
    return t;
  }

  /** One pass over every column: counts and facts used by checks and code generation. */
  function scan(ctx) {
    const { headers, rows } = ctx;
    return headers.map((h, c) => {
      const f = { col: c, name: h, total: rows.length, empty: 0, filled: 0, distinct: 0, nums: 0, ints: 0, nullish: 0, padded: 0, maxLen: 0,
        minNum: Infinity, maxNum: -Infinity, maxScale: 0, maxPrecision: 0, emails: 0, phones: 0, ssns: 0, cards: 0, hasTime: 0, future: 0, ancient: 0, negatives: 0,
        samples: { nonNum: [], nullish: [], padded: [], future: [] }, freq: new Map(), numbers: [] };
      const now = Date.now() + 86400e3;
      for (const r of rows) {
        const raw = r[c] == null ? '' : String(r[c]);
        const v = raw.trim();
        if (!v) { f.empty++; continue; }
        f.filled++;
        if (v.length > f.maxLen) f.maxLen = v.length;
        if (f.freq.size < 50000 || f.freq.has(v)) f.freq.set(v, (f.freq.get(v) || 0) + 1);
        if (raw !== v) { f.padded++; if (f.samples.padded.length < SAMPLE) f.samples.padded.push(raw); }
        if (NULLISH.has(v.toLowerCase())) { f.nullish++; if (f.samples.nullish.length < SAMPLE && !f.samples.nullish.includes(v)) f.samples.nullish.push(v); continue; }
        if (NUM_RE.test(v)) {
          f.nums++; const x = +v; f.numbers.push(x);
          if (x < f.minNum) f.minNum = x; if (x > f.maxNum) f.maxNum = x; if (x < 0) f.negatives++;
          if (INT_RE.test(v)) f.ints++;
          const dot = v.replace(/[eE].*$/, '').split('.');
          const scale = dot[1] ? dot[1].length : 0; const prec = dot[0].replace(/[-+]/, '').replace(/^0+/, '').length + scale;
          if (scale > f.maxScale) f.maxScale = scale; if (prec > f.maxPrecision) f.maxPrecision = prec;
        } else if (f.samples.nonNum.length < SAMPLE && !f.samples.nonNum.includes(v)) f.samples.nonNum.push(v);
        if (EMAIL_RE.test(v)) f.emails++;
        else if (SSN_RE.test(v)) f.ssns++;
        else if (CARD_RE.test(v) && luhn(v)) f.cards++;
        else if (PHONE_RE.test(v) && /\d{3}.*\d{3}.*\d{2}/.test(v) && !INT_RE.test(v)) f.phones++;
        const t = parseDateMs(v);
        if (!Number.isNaN(t)) {
          if (/\d{1,2}:\d{2}/.test(v)) f.hasTime++;
          if (t > now) { f.future++; if (f.samples.future.length < SAMPLE) f.samples.future.push(v); }
          if (t < -2208988800000) f.ancient++;
        }
      }
      f.distinct = f.freq.size;
      return f;
    });
  }

  function iqrOutliers(nums) {
    if (nums.length < 20) return { count: 0 };
    const s = nums.slice().sort((a, b) => a - b);
    const q = (p) => s[Math.floor((s.length - 1) * p)];
    const q1 = q(0.25), q3 = q(0.75), iqr = q3 - q1;
    if (iqr <= 0) return { count: 0 };
    const lo = q1 - 3 * iqr, hi = q3 + 3 * iqr;
    const out = s.filter((x) => x < lo || x > hi);
    return { count: out.length, lo, hi, samples: [...new Set([out[0], out[out.length - 1]])].filter((x) => x !== undefined) };
  }

  const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);

  /**
   * @param {{headers:string[], types:string[], rows:string[][], meta?:object, skip?:Set<number>}} ctx
   */
  function checks(ctx) {
    const facts = scan(ctx); const out = []; const skip = ctx.skip || new Set();
    const add = (severity, code, col, title, detail, fix) => out.push({ severity, code, col, column: col >= 0 ? ctx.headers[col] : null, title, detail, fix });
    for (const f of facts) {
      const c = f.col; const masked = skip.has(c); const show = (arr) => (masked ? '(masked)' : arr.map((x) => JSON.stringify(x)).join(', '));
      if (!f.total) break;
      if (!f.filled) { add('medium', 'Q01', c, 'Column is always empty', `All ${f.total.toLocaleString()} rows are empty.`, 'Drop it, or check that the source system still fills it.'); continue; }
      const emptyPct = pct(f.empty, f.total);
      if (emptyPct >= 50) add(emptyPct >= 90 ? 'medium' : 'low', 'Q02', c, `${emptyPct}% empty`, `${f.empty.toLocaleString()} of ${f.total.toLocaleString()} rows have no value.`, 'Confirm the column is optional, or fix the load that leaves it blank.');
      if (f.distinct === 1 && f.filled > 1) add('low', 'Q03', c, 'Same value in every row', `Always ${masked ? '(masked)' : JSON.stringify([...f.freq.keys()][0])}.`, 'A constant column adds nothing to analysis. Drop it or check the extract.');
      if (f.distinct < f.filled && f.filled > 1 && (PK_RE.test(f.name) || (KEY_RE.test(f.name) && f.distinct / f.filled >= 0.9))) {
        const dups = [...f.freq.entries()].filter(([, n]) => n > 1);
        add('high', 'Q04', c, 'Key column has duplicates', `${dups.length.toLocaleString()} values appear more than once, e.g. ${show(dups.slice(0, 3).map(([v]) => v))}.`, 'Deduplicate (row_number() over the key) or find the join that fans out.');
      }
      if (f.empty > 0 && f.empty === f.total) continue;
      const numShare = f.nums / Math.max(1, f.filled - f.nullish);
      if (numShare >= 0.5 && numShare < 1 && f.filled - f.nullish >= 10) add('medium', 'Q05', c, 'Mostly numbers, but not all', `${pct(f.nums, f.filled - f.nullish)}% of values are numbers. Others: ${show(f.samples.nonNum)}.`, 'Clean the stray values or they become NULL when cast to a numeric type in Spark, Athena or Redshift.');
      if (f.nullish) add('medium', 'Q06', c, 'Text placeholders instead of empty', `${f.nullish.toLocaleString()} values such as ${show(f.samples.nullish)} look like "no value" but are stored as text.`, "Convert them to real NULLs (nullValue / na_values options, or NULLIF(col, 'NULL')).");
      if (f.padded) add('low', 'Q07', c, 'Spaces around values', `${f.padded.toLocaleString()} values start or end with spaces, e.g. ${show(f.samples.padded.slice(0, 3))}.`, 'Trim on load (trim() / ignoreLeadingWhiteSpace) so joins and group-bys match.');
      if (f.nums >= 20 && numShare >= 0.95) {
        const o = iqrOutliers(f.numbers);
        if (o.count) add('low', 'Q08', c, `${o.count.toLocaleString()} numeric outliers`, `Values outside ${fmt(o.lo)} … ${fmt(o.hi)} (3×IQR), e.g. ${masked ? '(masked)' : o.samples.map(fmt).join(', ')}.`, 'Check for unit errors, test data or default values such as 999999.');
        if (f.negatives && AMOUNT_RE.test(f.name)) add('low', 'Q09', c, 'Negative values', `${f.negatives.toLocaleString()} values are below zero (min ${masked ? '(masked)' : fmt(f.minNum)}).`, 'Fine for refunds or adjustments. Otherwise a sign or parsing problem.');
      }
      if (f.distinct > 1 && f.distinct <= 500 && numShare < 0.5) {
        const groups = new Map();
        for (const v of f.freq.keys()) { const k = v.toLowerCase().trim(); groups.set(k, (groups.get(k) || []).concat(v)); }
        const variants = [...groups.values()].filter((g) => g.length > 1);
        if (variants.length) add('low', 'Q10', c, 'Same value in different case', `${variants.length} values are written several ways, e.g. ${show(variants[0].slice(0, 3))}.`, 'Standardize case (upper()/lower()) before grouping or joining.');
      }
      if (f.future) add('medium', 'Q11', c, 'Dates in the future', `${f.future.toLocaleString()} dates are after today, e.g. ${show(f.samples.future.slice(0, 3))}.`, 'Often a default like 9999-12-31 or a day/month mix-up.');
      if (f.ancient) add('low', 'Q12', c, 'Dates before 1900', `${f.ancient.toLocaleString()} dates are before 1900.`, 'Usually a placeholder like 0001-01-01 or 1800-01-01.');
      const pii = [['email addresses', f.emails], ['card numbers', f.cards], ['social security numbers', f.ssns], ['phone numbers', f.phones]].find(([, n]) => n / f.filled >= 0.3);
      if (pii && !masked) add(pii[0] === 'card numbers' || pii[0] === 'social security numbers' ? 'high' : 'medium', 'Q13', c, `Looks like ${pii[0]}`, `${pct(pii[1], f.filled)}% of values look like ${pii[0]}.`, 'Personal data: mask it in the Columns tab before sharing your screen, and check it is allowed in this dataset.');
    }
    // file-level checks
    if (ctx.rows.length > 1) {
      const seen = new Map(); let dupRows = 0;
      for (const r of ctx.rows) { const k = r.join('\u0001'); const n = seen.get(k) || 0; if (n) dupRows++; seen.set(k, n + 1); }
      if (dupRows) add('medium', 'F01', -1, `${dupRows.toLocaleString()} duplicate rows`, `${pct(dupRows, ctx.rows.length)}% of rows are exact copies of another row.`, 'Use dropDuplicates() / SELECT DISTINCT, and check for double loads.');
    }
    const badNames = ctx.headers.filter((h) => !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(h));
    if (badNames.length) add('low', 'F02', -1, `${badNames.length} column names need quoting`, `Names with spaces or symbols, e.g. ${badNames.slice(0, 3).map((x) => JSON.stringify(x)).join(', ')}.`, 'Spark, Athena and Redshift need backticks or quotes for these. The Code tab renames them safely.');
    const lower = new Map(); ctx.headers.forEach((h) => { const k = h.toLowerCase(); lower.set(k, (lower.get(k) || 0) + 1); });
    const clash = [...lower.entries()].filter(([, n]) => n > 1).map(([k]) => k);
    if (clash.length) add('medium', 'F03', -1, 'Column names differ only by case', `${clash.slice(0, 3).join(', ')}: Athena, Glue and Spark (case-insensitive by default) treat these as the same column.`, 'Rename one of them before loading.');
    const m = ctx.meta || {};
    if (m.json && m.badLines) add('medium', 'F04', -1, `${m.badLines.toLocaleString()} lines are not valid JSON`, 'Those lines were skipped.', 'Check for truncated writes or multi-line records in a JSON Lines file.');
    if (m.format === 'Parquet') parquetAdvice(m, { facts }).forEach((x) => out.push(x));
    const W = { high: 15, medium: 6, low: 2 };
    const score = Math.max(0, Math.round(100 - out.reduce((a, x) => a + W[x.severity], 0)));
    const order = { high: 0, medium: 1, low: 2 };
    out.sort((a, b) => order[a.severity] - order[b.severity] || (a.col - b.col));
    return { score, findings: out, facts };
  }

  /** Layout advice for Parquet files, based on the footer metadata. */
  function parquetAdvice(m, ctx) {
    const out = []; const add = (severity, code, title, detail, fix) => out.push({ severity, code, col: -1, column: null, title, detail, fix });
    if (m.rowGroups > 1 && m.numRows / m.rowGroups < 50000) add('medium', 'P01', `${m.rowGroups} small row groups`, `About ${Math.round(m.numRows / m.rowGroups).toLocaleString()} rows per row group. Small row groups mean more metadata, more seeks and poorer compression.`, 'Aim for 128 MB–1 GB row groups (parquet.block.size), and compact small files.');
    const unc = (m.columns || []).filter((c) => /UNCOMPRESSED/.test(c.compression || ''));
    if (unc.length) add('medium', 'P02', `${unc.length} uncompressed column${unc.length > 1 ? 's' : ''}`, unc.slice(0, 4).map((c) => c.name).join(', '), "Write with snappy or zstd (spark.sql.parquet.compression.codec='zstd').");
    const facts = ctx && ctx.facts;
    if (facts) {
      const noDict = (m.columns || []).map((c, i) => ({ c, f: facts[i] })).filter(({ c, f }) => f && /BYTE_ARRAY/.test(c.physical || '') && !/DICTIONARY/.test(c.encodings || '') && f.distinct > 0 && f.distinct <= Math.max(50, f.filled * 0.05));
      if (noDict.length) add('low', 'P03', 'Low-cardinality text without dictionary encoding', noDict.slice(0, 4).map(({ c }) => c.name).join(', '), 'Dictionary encoding would shrink these a lot. Check the writer did not disable it or hit the dictionary page size limit.');
    }
    if ((m.columns || []).some((c) => /INT96/.test(c.physical || ''))) add('low', 'P04', 'INT96 timestamps', 'INT96 is deprecated, and some engines read it in the wrong time zone.', 'Write TIMESTAMP_MICROS (spark.sql.parquet.outputTimestampType=TIMESTAMP_MICROS).');
    return out;
  }

  function fmt(x) { return Math.abs(x) >= 1e6 || (Math.abs(x) < 1e-3 && x !== 0) ? x.toExponential(2) : String(Math.round(x * 1000) / 1000); }

  /* ------------------------------------------------------------------ schema */

  function safeName(n, used) {
    let s = String(n).trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'col';
    if (/^\d/.test(s)) s = '_' + s;
    let out = s; let i = 2; while (used.has(out)) out = `${s}_${i++}`; used.add(out);
    return out;
  }

  /** Column kind: boolean|int|bigint|float|double|decimal(p,s)|date|timestamp|string|binary, optionally array<…>. */
  function kindOf(ctx, c, f) {
    const pc = ctx.meta && ctx.meta.columns && ctx.meta.columns[c];
    if (pc) {
      const lg = String(pc.logical || ''); const ph = String(pc.physical || '');
      let k;
      const dec = lg.match(/DECIMAL\D*(\d+)\D+(\d+)/i);
      if (dec) k = `decimal(${dec[1]},${dec[2]})`;
      else if (/TIMESTAMP/i.test(lg) || /INT96/.test(ph)) k = 'timestamp';
      else if (/DATE/i.test(lg)) k = 'date';
      else if (/STRING|UTF8|ENUM|JSON|UUID/i.test(lg)) k = 'string';
      else if (/INT\D*(8|16)/i.test(lg)) k = 'int';
      else if (/INT32/.test(ph)) k = 'int';
      else if (/INT64/.test(ph)) k = 'bigint';
      else if (/BOOLEAN/.test(ph)) k = 'boolean';
      else if (/FLOAT/.test(ph)) k = 'float';
      else if (/DOUBLE/.test(ph)) k = 'double';
      else if (/BYTE_ARRAY/.test(ph)) k = /BSON|binary/i.test(lg) ? 'binary' : 'string';
      else k = 'string';
      return pc.repeated ? `array<${k}>` : k;
    }
    const t = ctx.types[c]; const real = f.filled - f.nullish;
    if (t === 'bool') return 'boolean';
    if (t === 'date') return f.hasTime > 0 ? 'timestamp' : 'date';
    if (t === 'num' || (real > 0 && f.nums === real)) {
      if (f.ints === f.nums) return f.minNum >= -2147483648 && f.maxNum <= 2147483647 ? 'int' : 'bigint';
      if (f.maxScale > 0 && f.maxScale <= 4 && f.maxPrecision <= 18 && /amount|price|cost|total|revenue|balance|rate|tax|fee/i.test(f.name)) return `decimal(${Math.min(38, Math.max(f.maxPrecision + 2, 10))},${f.maxScale})`;
      return 'double';
    }
    return 'string';
  }

  /** Build a field tree; dotted names become structs for Parquet/JSON sources. */
  function fields(ctx, facts) {
    facts = facts || scan(ctx);
    const nest = !!(ctx.meta && (ctx.meta.json || ctx.meta.format === 'Parquet'));
    const rootF = { children: [], map: new Map() };
    ctx.headers.forEach((h, c) => {
      const parts = nest && h.includes('.') ? h.split('.') : [h];
      let node = rootF;
      parts.forEach((p, i) => {
        if (i === parts.length - 1) node.children.push({ name: p, kind: kindOf(ctx, c, facts[c]), nullable: facts[c].empty > 0 || !(ctx.meta && ctx.meta.columns && ctx.meta.columns[c] && ctx.meta.columns[c].required), maxLen: facts[c].maxLen, col: c });
        else {
          let next = node.map.get(p);
          if (!next || !next.struct) { next = { name: p, struct: true, children: [], map: new Map() }; node.map.set(p, next); node.children.push(next); }
          node = next;
        }
      });
    });
    const used = new Set();
    const name = (n, u) => safeName(n, u);
    (function fix(list, u) { list.forEach((f) => { f.safe = name(f.name, u); if (f.struct) fix(f.children, new Set()); }); })(rootF.children, used);
    return rootF.children;
  }

  const SPARK_TYPE = { boolean: 'BooleanType()', int: 'IntegerType()', bigint: 'LongType()', float: 'FloatType()', double: 'DoubleType()', date: 'DateType()', timestamp: 'TimestampType()', string: 'StringType()', binary: 'BinaryType()' };
  function sparkType(k) {
    const arr = k.match(/^array<(.+)>$/); if (arr) return `ArrayType(${sparkType(arr[1])})`;
    const d = k.match(/^decimal\((\d+),(\d+)\)$/); if (d) return `DecimalType(${d[1]}, ${d[2]})`;
    return SPARK_TYPE[k] || 'StringType()';
  }
  function hiveType(f) {
    if (f.struct) return `struct<${f.children.map((x) => `${x.safe}:${hiveType(x)}`).join(',')}>`;
    return f.kind;
  }

  function sourceInfo(ctx) {
    const m = ctx.meta || {};
    if (m.format === 'Parquet') return { fmt: 'parquet' };
    if (m.json) return { fmt: 'json' };
    const ch = { comma: ',', tab: '\\t', pipe: '|', semicolon: ';', space: ' ' }[ctx.delim] || (ctx.delim && ctx.delim.length === 1 ? ctx.delim : ',');
    return { fmt: 'csv', sep: ch, header: ctx.headerRows !== 0 };
  }

  /**
   * @param {'pyspark'|'sparkddl'|'athena'|'redshift'|'pandas'} kind
   * @param {object} ctx  table context ({headers, types, rows, meta, delim, headerRows, name})
   * @param {{table?:string, location?:string, database?:string}} [o]
   */
  function generate(kind, ctx, o = {}) {
    const facts = scan(ctx); const fl = fields(ctx, facts); const src = sourceInfo(ctx);
    const base = String(ctx.name || 'data').replace(/\.[^.]+$/, '').replace(/(\.snappy|\.gz|\.zstd)$/i, '');
    const table = o.table || safeName(base.replace(/^part-\d+.*$/, 'my_table'), new Set());
    const loc = o.location || 's3://your-bucket/path/to/' + table + '/';
    const db = o.database || 'default';
    const renamed = fl.filter((f) => f.safe !== f.name);
    const note = (pre) => (renamed.length ? `${pre} Renamed ${renamed.length} column(s) to safe names: ${renamed.slice(0, 5).map((f) => `${f.name} -> ${f.safe}`).join(', ')}${renamed.length > 5 ? ', ...' : ''}\n` : '');
    if (kind === 'pyspark') {
      const types = new Set(['StructType', 'StructField']);
      const walk = (k) => { const a = k.match(/^array<(.+)>$/); if (a) { types.add('ArrayType'); walk(a[1]); return; } if (/^decimal/.test(k)) types.add('DecimalType'); else types.add((SPARK_TYPE[k] || 'StringType()').replace('()', '')); };
      const field = (f, ind) => f.struct
        ? `${ind}StructField("${f.name}", StructType([\n${f.children.map((x) => field(x, ind + '    ')).join(',\n')}\n${ind}]), True)`
        : (walk(f.kind), `${ind}StructField("${f.name}", ${sparkType(f.kind)}, ${f.nullable ? 'True' : 'False'})`);
      const body = fl.map((f) => field(f, '    ')).join(',\n');
      const read = src.fmt === 'parquet' ? `spark.read.schema(schema).parquet("${loc}")`
        : src.fmt === 'json' ? `spark.read.schema(schema).json("${loc}")`
          : `(spark.read.schema(schema)\n      .option("header", ${src.header ? 'True' : 'False'})\n      .option("sep", "${src.sep}")\n      .option("mode", "PERMISSIVE")\n      .csv("${loc}"))`;
      return { language: 'python', content: `# Generated by Flat Table Viewer from ${ctx.name}\nfrom pyspark.sql.types import ${[...types].sort().join(', ')}\n\nschema = StructType([\n${body}\n])\n\ndf = ${read}\n` };
    }
    if (kind === 'sparkddl') {
      const using = src.fmt === 'csv' ? `USING csv\nOPTIONS (header '${src.header}', sep '${src.sep}')` : `USING ${src.fmt}`;
      return { language: 'sql', content: `-- Generated by Flat Table Viewer from ${ctx.name} (Spark SQL / Databricks)\n${note('--')}CREATE TABLE IF NOT EXISTS ${db}.${table} (\n${fl.map((f) => `  \`${f.safe}\` ${hiveType(f).toUpperCase()}`).join(',\n')}\n)\n${using}\nLOCATION '${loc}';\n` };
    }
    if (kind === 'athena') {
      let fmt;
      if (src.fmt === 'parquet') fmt = "STORED AS PARQUET\nLOCATION '" + loc + "'\nTBLPROPERTIES ('parquet.compression' = 'SNAPPY')";
      else if (src.fmt === 'json') fmt = "ROW FORMAT SERDE 'org.openx.data.jsonserde.JsonSerDe'\nWITH SERDEPROPERTIES ('ignore.malformed.json' = 'true')\nLOCATION '" + loc + "'";
      else fmt = `ROW FORMAT SERDE 'org.apache.hadoop.hive.serde2.OpenCSVSerde'\nWITH SERDEPROPERTIES ('separatorChar' = '${src.sep}', 'quoteChar' = '"', 'escapeChar' = '\\\\')\nLOCATION '${loc}'\nTBLPROPERTIES (${src.header ? "'skip.header.line.count' = '1'" : "'has_encrypted_data' = 'false'"})`;
      const csvNote = src.fmt === 'csv' ? '-- Note: OpenCSVSerde reads every value as text and casts on query. Empty strings in numeric columns fail; consider converting to Parquet with CTAS.\n' : '';
      return { language: 'sql', content: `-- Generated by Flat Table Viewer from ${ctx.name} (Amazon Athena / AWS Glue Data Catalog)\n${note('--')}${csvNote}CREATE EXTERNAL TABLE IF NOT EXISTS \`${db}\`.\`${table}\` (\n${fl.map((f) => `  \`${f.safe}\` ${hiveType(f)}`).join(',\n')}\n)\n${fmt};\n` };
    }
    if (kind === 'redshift') {
      const rs = (f) => {
        if (f.struct || /^array/.test(f.kind)) return 'SUPER';
        const d = f.kind.match(/^decimal\((\d+),(\d+)\)$/); if (d) return `DECIMAL(${d[1]},${d[2]})`;
        return { boolean: 'BOOLEAN', int: 'INTEGER', bigint: 'BIGINT', float: 'REAL', double: 'DOUBLE PRECISION', date: 'DATE', timestamp: 'TIMESTAMP', binary: 'VARBYTE' }[f.kind] || `VARCHAR(${Math.min(65535, Math.max(16, Math.ceil(((f.maxLen || 16) * 1.25) / 16) * 16))})`;
      };
      const copy = src.fmt === 'parquet' ? 'FORMAT AS PARQUET' : src.fmt === 'json' ? "FORMAT AS JSON 'auto ignorecase'" : `CSV DELIMITER '${src.sep}'${src.header ? ' IGNOREHEADER 1' : ''} EMPTYASNULL BLANKSASNULL`;
      return { language: 'sql', content: `-- Generated by Flat Table Viewer from ${ctx.name} (Amazon Redshift)\n${note('--')}CREATE TABLE IF NOT EXISTS ${table} (\n${fl.map((f) => `  ${f.safe} ${rs(f)}${f.nullable === false ? ' NOT NULL' : ''}`).join(',\n')}\n);\n\nCOPY ${table}\nFROM '${loc}'\nIAM_ROLE 'arn:aws:iam::<account-id>:role/<redshift-copy-role>'\n${copy};\n` };
    }
    if (kind === 'pandas') {
      const flatAll = ctx.headers.map((h, c) => ({ name: h, kind: kindOf(ctx, c, facts[c]), empty: facts[c].empty }));
      const pd = (f) => (/^decimal|double|float/.test(f.kind) ? 'float64' : f.kind === 'int' || f.kind === 'bigint' ? (f.empty ? 'Int64' : 'int64') : f.kind === 'boolean' ? 'boolean' : /date|timestamp/.test(f.kind) ? null : 'string');
      const dtypes = flatAll.filter((f) => pd(f)).map((f) => `    ${JSON.stringify(f.name)}: "${pd(f)}",`).join('\n');
      const dates = flatAll.filter((f) => /date|timestamp/.test(f.kind)).map((f) => JSON.stringify(f.name));
      const read = src.fmt === 'parquet' ? `df = pd.read_parquet("${ctx.name}")\ndf = df.astype(dtypes)`
        : src.fmt === 'json' ? `df = pd.json_normalize(pd.read_json("${ctx.name}"${ctx.meta && ctx.meta.format === 'JSON Lines' ? ', lines=True' : ''}).to_dict("records"))\ndf = df.astype(dtypes)${dates.length ? `\nfor c in parse_dates:\n    df[c] = pd.to_datetime(df[c], errors="coerce")` : ''}`
          : `df = pd.read_csv(\n    "${ctx.name}",\n    sep="${src.sep}",\n    dtype=dtypes,${dates.length ? '\n    parse_dates=parse_dates,' : ''}\n    na_values=["NULL", "null", "N/A", "NA", "None", ""],\n    keep_default_na=True,\n)`;
      return { language: 'python', content: `# Generated by Flat Table Viewer from ${ctx.name}\nimport pandas as pd\n\ndtypes = {\n${dtypes}\n}\n${dates.length ? `parse_dates = [${dates.join(', ')}]\n` : ''}\n${read}\n` };
    }
    throw new Error('Unknown code kind: ' + kind);
  }

  const KINDS = [
    ['pyspark', 'PySpark schema (StructType)'], ['sparkddl', 'Spark SQL / Databricks CREATE TABLE'],
    ['athena', 'Athena / Glue CREATE EXTERNAL TABLE'], ['redshift', 'Redshift CREATE TABLE + COPY'], ['pandas', 'pandas dtypes + reader']
  ];

  const api = { checks, generate, scan, fields, safeName, parquetAdvice, KINDS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FlatQuality = api;
})(typeof window !== 'undefined' ? window : globalThis);

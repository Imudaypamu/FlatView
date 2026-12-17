'use strict';
/* Tests for JSON tables, data-quality checks and code generation. Run: node test/quality.test.js */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { readJsonTable } = require('../json.js');
const Q = require('../media/quality.js');
const { readParquet } = require('../parquet.js');
const { inferType } = require('../media/core.js');

const S = (f) => path.join(__dirname, '..', 'samples', f);
let passed = 0; let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
}
const codes = (r) => r.findings.map((f) => f.code + (f.column ? ':' + f.column : ''));

test('JSON Lines become a table with nested columns', () => {
  const t = readJsonTable(fs.readFileSync(S('clickstream.jsonl'), 'utf8'), 'clickstream.jsonl');
  assert.strictEqual(t.meta.format, 'JSON Lines');
  assert.strictEqual(t.rows.length, 8);
  assert.ok(t.headers.includes('user.id') && t.headers.includes('device.os'), t.headers.join());
  assert.strictEqual(t.types[t.headers.indexOf('duration_ms')], 'num');
  assert.strictEqual(t.rows[1][t.headers.indexOf('duration_ms')], '', 'null becomes empty');
  assert.ok(t.headers.includes('element'), 'late keys are added');
});

test('JSON array, API envelope, bad lines and non-tabular JSON', () => {
  const a = readJsonTable('[{"a":1,"b":{"c":"x"}},{"a":2,"tags":["p","q"]}]', 'x.json');
  assert.deepStrictEqual(a.headers, ['a', 'b.c', 'tags']);
  assert.strictEqual(a.rows[1][2], '["p","q"]');
  const env = readJsonTable('{"page":1,"data":[{"id":1},{"id":2},{"id":3}]}', 'resp.json');
  assert.strictEqual(env.rows.length, 3);
  const bad = readJsonTable('{"a":1}\n{oops\n{"a":3}\n', 'x.jsonl');
  assert.strictEqual(bad.meta.badLines, 1);
  assert.strictEqual(readJsonTable('not json at all', 'x.json'), null);
  assert.strictEqual(readJsonTable('42', 'x.json'), null);
});

test('quality checks find the planted problems', () => {
  const headers = ['customer_id', 'amount', 'status', 'email', 'note', 'country', 'created', 'empty'];
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push([String(i % 55), String(10 + (i % 7)), i % 9 === 0 ? 'NULL' : 'ok', `user${i}@example.com`, i % 4 ? ' padded' : 'x', i % 2 ? 'US' : 'us', '2024-01-0' + (1 + (i % 9)), '']);
  rows[3][1] = 'n/a-ish'; rows[4][1] = 'abc'; rows[5][1] = '99999';
  rows[6][6] = '2099-12-31';
  rows.push(rows[10].slice());
  const types = headers.map((_, c) => inferType(rows.map((r) => r[c])));
  const r = Q.checks({ headers, types, rows });
  const got = codes(r);
  ['Q04:customer_id', 'Q05:amount', 'Q06:status', 'Q07:note', 'Q10:country', 'Q11:created', 'Q13:email', 'Q01:empty', 'F01'].forEach((c) => assert.ok(got.includes(c), c + ' missing from ' + got.join(' ')));
  assert.ok(r.score < 60, 'score ' + r.score);
  assert.strictEqual(r.findings[0].severity, 'high');
  const masked = Q.checks({ headers, types, rows, skip: new Set([3]) });
  assert.ok(!codes(masked).includes('Q13:email'), 'masked columns are not reported as PII');
});

test('clean data scores 100', () => {
  const rows = Array.from({ length: 50 }, (_, i) => [String(i + 1), 'Name ' + i, String(100 + i)]);
  const r = Q.checks({ headers: ['id', 'name', 'value'], types: ['num', 'text', 'num'], rows });
  assert.deepStrictEqual(codes(r), []);
  assert.strictEqual(r.score, 100);
});

test('Parquet: checks, layout advice and code from footer types', () => {
  const t = readParquet(fs.readFileSync(S('orders.parquet')), { maxRows: 100000 });
  const ctx = { headers: t.headers, types: t.types, rows: t.rows, meta: t.meta, name: 'orders.parquet' };
  const r = Q.checks(ctx);
  assert.ok(!codes(r).includes('Q04:customer_id'), 'a repeated foreign key is not a duplicate-key problem');
  const py = Q.generate('pyspark', ctx).content;
  assert.ok(/StructType\(\[/.test(py) && /spark\.read\.schema\(schema\)\.parquet/.test(py), py);
  const ath = Q.generate('athena', ctx, { table: 'orders', location: 's3://lake/orders/' }).content;
  assert.ok(ath.includes('STORED AS PARQUET') && ath.includes("LOCATION 's3://lake/orders/'") && ath.includes('`default`.`orders`'), ath);
  const rs = Q.generate('redshift', ctx).content;
  assert.ok(rs.includes('FORMAT AS PARQUET'));
  const adv = Q.parquetAdvice({ format: 'Parquet', numRows: 100000, rowGroups: 50, columns: [{ name: 'a', physical: 'INT96', compression: 'UNCOMPRESSED', encodings: 'PLAIN' }] }, {});
  assert.deepStrictEqual(adv.map((a) => a.code), ['P01', 'P02', 'P04']);
});

test('code generation for CSV and nested JSON', () => {
  const rows = [['1', 'A b', '12.50', '2024-01-01', 'true'], ['2', 'C', '7.25', '2024-02-01', 'false']];
  const ctx = { headers: ['Order ID', 'Customer Name', 'total_amount', 'order_date', 'paid'], types: ['num', 'text', 'num', 'date', 'bool'], rows, delim: 'pipe', headerRows: 1, name: 'orders.csv' };
  const ath = Q.generate('athena', ctx).content;
  assert.ok(ath.includes("'separatorChar' = '|'") && ath.includes("'skip.header.line.count' = '1'"), ath);
  assert.ok(ath.includes('`order_id` int') && ath.includes('`total_amount` decimal(10,2)') && ath.includes('`order_date` date') && ath.includes('`paid` boolean'), ath);
  assert.ok(ath.includes('Order ID -> order_id'), 'rename note');
  const pd = Q.generate('pandas', ctx).content;
  assert.ok(pd.includes('sep="|"') && pd.includes('parse_dates = ["order_date"]'), pd);
  const t = readJsonTable(fs.readFileSync(S('clickstream.jsonl'), 'utf8'), 'clickstream.jsonl');
  const jctx = { headers: t.headers, types: t.types, rows: t.rows, meta: t.meta, name: 'clickstream.jsonl' };
  const py = Q.generate('pyspark', jctx).content;
  assert.ok(/StructField\("user", StructType\(\[/.test(py) && py.includes('.json('), py);
  const jath = Q.generate('athena', jctx).content;
  assert.ok(jath.includes('`user` struct<id:int,tier:string>') && jath.includes('JsonSerDe'), jath);
  const ddl = Q.generate('sparkddl', jctx).content;
  assert.ok(ddl.includes('USING json'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

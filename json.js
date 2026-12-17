'use strict';
/**
 * JSON and JSON Lines as a table. Reads an array of objects, an object holding one
 * array of objects (an API response such as {"data": [...]}), or one JSON object per line.
 * Nested objects become parent.child columns; arrays stay as JSON text.
 */
const { inferType } = require('./media/core.js');

const MAX_DEPTH = 4;

function flatten(value, prefix, out, depth) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && depth < MAX_DEPTH && Object.keys(value).length) {
    for (const k of Object.keys(value)) flatten(value[k], prefix ? `${prefix}.${k}` : k, out, depth + 1);
  } else {
    out[prefix || 'value'] = value;
  }
  return out;
}

function cell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Find the records in a parsed JSON document, or null when it is not tabular. */
function records(doc) {
  if (Array.isArray(doc)) return doc.length && doc.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) ? doc : (doc.length ? doc.map((v) => ({ value: v })) : null);
  if (doc && typeof doc === 'object') {
    const arrays = Object.entries(doc).filter(([, v]) => Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object' && !Array.isArray(x)));
    if (arrays.length === 1) return arrays[0][1];
    return [doc];
  }
  return null;
}

/**
 * @param {string} text  file contents
 * @param {string} name  file name (decides JSON vs JSON Lines first)
 * @param {{maxRows?:number}} [o]
 * @returns {null | {headers:string[], types:string[], rows:string[][], meta:object}}
 */
function readJsonTable(text, name, o = {}) {
  const maxRows = o.maxRows || 500000;
  const src = String(text || '').replace(/^﻿/, '');
  let recs = null; let format = 'JSON'; let badLines = 0; let total = 0;
  const lines = () => {
    const out = [];
    for (const line of src.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      total++;
      if (out.length >= maxRows) continue;
      try { const v = JSON.parse(t); out.push(v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v }); } catch (e) { badLines++; }
    }
    return out;
  };
  if (/\.(jsonl|ndjson)$/i.test(name)) { recs = lines(); format = 'JSON Lines'; }
  else {
    try { recs = records(JSON.parse(src)); total = recs ? recs.length : 0; } catch (e) {
      recs = lines(); format = 'JSON Lines';
      if (!recs.length || badLines > recs.length) return null; // not JSON at all
    }
  }
  if (!recs || !recs.length) return null;
  if (format === 'JSON' && recs.length > maxRows) recs = recs.slice(0, maxRows);

  const flat = recs.map((r) => flatten(r, '', {}, 0));
  const index = new Map();
  flat.forEach((r) => Object.keys(r).forEach((k) => { if (!index.has(k)) index.set(k, index.size); }));
  const headers = [...index.keys()];
  const rows = flat.map((r) => { const row = new Array(headers.length).fill(''); for (const k in r) row[index.get(k)] = cell(r[k]); return row; });
  const types = headers.map((_, c) => inferType(rows.slice(0, 2000).map((r) => r[c])));
  const sparse = headers.filter((_, c) => rows.filter((r) => r[c] === '').length / rows.length > 0.5).length;
  return {
    headers, types, rows,
    meta: {
      format, json: true, numRows: total, shownRows: rows.length, truncated: rows.length < total,
      badLines, nestedColumns: headers.filter((h) => h.includes('.')).length, sparseColumns: sparse,
      rowGroups: null, createdBy: '', columns: [], errors: []
    }
  };
}

module.exports = { readJsonTable, flatten, records };

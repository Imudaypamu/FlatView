'use strict';
/*
 * A dependency-free Parquet reader for Flat Table Viewer.
 *
 * Supports: all physical types, logical types (string, decimal, date, time, timestamp,
 * int, uuid, json, enum), nested data (lists, maps, structs), data page v1 and v2,
 * dictionary encoding, plain, RLE, delta binary packed, delta (length) byte array and
 * byte stream split encodings, and the SNAPPY, GZIP, BROTLI, ZSTD*, LZ4_RAW and LZ4
 * codecs.  (*ZSTD needs a VS Code build that ships Node 22.15 or newer.)
 *
 * Nested values are flattened into one column per leaf: lists become JSON arrays,
 * structs become "parent.child" columns.
 */
const zlib = require('zlib');

const STRICT = new TextDecoder('utf-8', { fatal: true });

const PHYS = ['BOOLEAN', 'INT32', 'INT64', 'INT96', 'FLOAT', 'DOUBLE', 'BYTE_ARRAY', 'FIXED_LEN_BYTE_ARRAY'];
const CODEC = { 0: 'UNCOMPRESSED', 1: 'SNAPPY', 2: 'GZIP', 3: 'LZO', 4: 'BROTLI', 5: 'LZ4', 6: 'ZSTD', 7: 'LZ4_RAW' };
const ENC = {
  0: 'PLAIN', 2: 'PLAIN_DICTIONARY', 3: 'RLE', 4: 'BIT_PACKED', 5: 'DELTA_BINARY_PACKED',
  6: 'DELTA_LENGTH_BYTE_ARRAY', 7: 'DELTA_BYTE_ARRAY', 8: 'RLE_DICTIONARY', 9: 'BYTE_STREAM_SPLIT'
};
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/* ------------------------------------------------------------------ *
 * Thrift compact protocol reader
 * ------------------------------------------------------------------ */

class Thrift {
  constructor(buf, pos) {
    this.buf = buf;
    this.pos = pos || 0;
  }
  byte() { return this.buf[this.pos++]; }
  uvarint() {
    let r = 0, mul = 1, b;
    do { b = this.buf[this.pos++]; r += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return r;
  }
  uvarintBig() {
    let r = 0n, shift = 0n, b;
    do { b = this.buf[this.pos++]; r |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80);
    return r;
  }
  zigzag32() {
    const n = this.uvarint();
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }
  zigzag64() {
    const n = this.uvarintBig();
    return (n >> 1n) ^ -(n & 1n);
  }
  readStruct() {
    const obj = {};
    let lastId = 0;
    for (;;) {
      const hdr = this.byte();
      if (hdr === undefined) throw new Error('Unexpected end of Parquet metadata');
      if (hdr === 0) break;
      const type = hdr & 0x0f;
      const delta = hdr >> 4;
      const id = delta === 0 ? this.zigzag32() : lastId + delta;
      lastId = id;
      obj[id] = this.readValue(type);
    }
    return obj;
  }
  readValue(type) {
    switch (type) {
      case 1: return true;
      case 2: return false;
      case 3: return (this.byte() << 24) >> 24;
      case 4: case 5: return this.zigzag32();
      case 6: return this.zigzag64();
      case 7: { const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
      case 8: {
        const len = this.uvarint();
        if (len > this.buf.length - this.pos) throw new Error('Damaged Parquet metadata (string runs past the end)');
        const v = this.buf.subarray(this.pos, this.pos + len);
        this.pos += len;
        return v;
      }
      case 9: case 10: {
        const hdr = this.byte();
        let size = hdr >> 4;
        const elem = hdr & 0x0f;
        if (size === 15) size = this.uvarint();
        if (size > this.buf.length - this.pos) throw new Error('Damaged Parquet metadata (list runs past the end)');
        const arr = new Array(size);
        for (let i = 0; i < size; i++) {
          arr[i] = (elem === 1 || elem === 2) ? this.byte() === 1 : this.readValue(elem);
        }
        return arr;
      }
      case 11: {
        const size = this.uvarint();
        if (size > this.buf.length - this.pos) throw new Error('Damaged Parquet metadata (map runs past the end)');
        const m = new Map();
        if (size > 0) {
          const kv = this.byte();
          for (let i = 0; i < size; i++) m.set(this.readValue(kv >> 4), this.readValue(kv & 0x0f));
        }
        return m;
      }
      case 12: return this.readStruct();
      default: throw new Error('Unknown thrift type ' + type);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Decompression
 * ------------------------------------------------------------------ */

function snappyDecompress(input) {
  let pos = 0, len = 0, shift = 0, b;
  do { b = input[pos++]; len += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80 && shift < 56);
  if (!(len >= 0) || len > MAX_OUTPUT) throw new Error('Damaged Parquet data (Snappy size is not believable)');
  const out = Buffer.allocUnsafe(len);
  let o = 0;
  while (pos < input.length) {
    const tag = input[pos++];
    const type = tag & 3;
    if (type === 0) {
      let l = tag >> 2;
      if (l < 60) l += 1;
      else {
        const nb = l - 59;
        l = 0;
        for (let i = 0; i < nb; i++) l += input[pos++] * 2 ** (8 * i);
        l += 1;
      }
      input.copy(out, o, pos, pos + l);
      pos += l;
      o += l;
    } else {
      let l, off;
      if (type === 1) { l = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | input[pos++]; }
      else if (type === 2) { l = (tag >> 2) + 1; off = input[pos] | (input[pos + 1] << 8); pos += 2; }
      else { l = (tag >> 2) + 1; off = input.readUInt32LE(pos); pos += 4; }
      if (off === 0 || off > o) throw new Error('Corrupt Snappy data');
      for (let i = 0; i < l; i++) { out[o] = out[o - off]; o++; }
    }
  }
  if (o !== len) throw new Error('Snappy length mismatch');
  return out;
}

function lz4BlockDecompress(src, outLen) {
  if (!(outLen >= 0) || outLen > MAX_OUTPUT) throw new Error('Damaged Parquet data (LZ4 size is not believable)');
  const out = Buffer.allocUnsafe(outLen);
  let s = 0, d = 0;
  while (s < src.length) {
    const token = src[s++];
    let lit = token >> 4;
    if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
    src.copy(out, d, s, s + lit);
    s += lit;
    d += lit;
    if (s >= src.length) break;
    const off = src[s] | (src[s + 1] << 8);
    s += 2;
    let ml = token & 15;
    if (ml === 15) { let b; do { b = src[s++]; ml += b; } while (b === 255); }
    ml += 4;
    if (off === 0 || off > d) throw new Error('Corrupt LZ4 data');
    for (let i = 0; i < ml; i++) { out[d] = out[d - off]; d++; }
  }
  return out.subarray(0, d);
}

// Old "LZ4" codec used by Hadoop: [uncompressed size BE][compressed size BE][block]...
function lz4Hadoop(data, outLen) {
  const parts = [];
  let p = 0;
  while (p + 8 <= data.length) {
    const rawLen = data.readUInt32BE(p);
    const compLen = data.readUInt32BE(p + 4);
    p += 8;
    parts.push(lz4BlockDecompress(data.subarray(p, p + compLen), rawLen));
    p += compLen;
  }
  return Buffer.concat(parts);
}

function decompress(codec, data, uncompressedSize) {
  switch (codec) {
    case 0: return data;
    case 1: return snappyDecompress(data);
    case 2: {
      const o = { maxOutputLength: MAX_OUTPUT };
      try { return zlib.gunzipSync(data, o); } catch (e) { return zlib.inflateSync(data, o); }
    }
    case 4: return zlib.brotliDecompressSync(data, { maxOutputLength: MAX_OUTPUT });
    case 6:
      if (typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(data, { maxOutputLength: MAX_OUTPUT });
      throw new Error('ZSTD compression needs a newer VS Code (Node 22.15 or later)');
    case 7: return lz4BlockDecompress(data, uncompressedSize);
    case 5:
      try { return lz4Hadoop(data, uncompressedSize); } catch (e) { return lz4BlockDecompress(data, uncompressedSize); }
    default: throw new Error('Unsupported compression codec: ' + (CODEC[codec] || codec));
  }
}

/* ------------------------------------------------------------------ *
 * Level / value decoders
 * ------------------------------------------------------------------ */

const bitWidth = (n) => (n === 0 ? 0 : 32 - Math.clz32(n));

// RLE / bit-packed hybrid, returns Int32Array of `count` values
const MAX_VALUES = 8388608; // 2^23: a page this big would be a row group of 8 million rows, so more means damaged data
const MAX_OUTPUT = 1073741824; // never inflate more than 1 GB from one page

function rleHybrid(buf, pos, end, bw, count) {
  if (!(count >= 0) || count > MAX_VALUES) throw new Error('Damaged Parquet data (impossible number of values)');
  // `end` comes from a length stored in the file. If it is damaged it can point far past the data,
  // and the loop below would spin over bytes that do not exist.
  if (end > buf.length) end = buf.length;
  const out = new Int32Array(count);
  if (count === 0) return out;
  const byteW = (bw + 7) >> 3;
  let n = 0;
  while (n < count && pos < end) {
    let h = 0, mul = 1, b;
    do { b = buf[pos++]; h += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    if (h % 2 === 1) {
      const groups = (h - 1) / 2;
      const total = groups * 8;
      // the packed values must really be there; otherwise a damaged header makes us "decode" millions of zeros
      if (pos + groups * bw > end || pos + groups * bw > buf.length) throw new Error('Damaged Parquet data (a bit-packed run is longer than its data)');
      const take = Math.min(total, count - n);
      if (bw === 0) { n += take; }
      else if (bw <= 24) {
        let acc = 0, bits = 0, p = pos;
        const mask = (1 << bw) - 1;
        for (let i = 0; i < take; i++) {
          while (bits < bw) { acc |= buf[p++] << bits; bits += 8; }
          out[n++] = acc & mask;
          acc >>>= bw;
          bits -= bw;
        }
      } else {
        let acc = 0, bits = 0, p = pos;
        const div = 2 ** bw;
        for (let i = 0; i < take; i++) {
          while (bits < bw) { acc += buf[p++] * 2 ** bits; bits += 8; }
          out[n++] = acc % div;
          acc = Math.floor(acc / div);
          bits -= bw;
        }
      }
      pos += groups * bw;
    } else {
      const run = h / 2;
      let v = 0;
      for (let i = 0; i < byteW; i++) v += buf[pos + i] * 2 ** (8 * i);
      pos += byteW;
      const take = Math.min(run, count - n);
      if (v !== 0) out.fill(v, n, n + take);
      n += take;
    }
  }
  return out;
}

function readBitsNum(buf, bitPos, w) {
  let v = 0, got = 0;
  while (got < w) {
    const byte = buf[bitPos >> 3];
    const off = bitPos & 7;
    const take = Math.min(8 - off, w - got);
    v += ((byte >> off) & ((1 << take) - 1)) * 2 ** got;
    got += take;
    bitPos += take;
  }
  return v;
}

function readBitsBig(buf, bitPos, w) {
  let v = 0n, got = 0;
  while (got < w) {
    const byte = buf[bitPos >> 3];
    const off = bitPos & 7;
    const take = Math.min(8 - off, w - got);
    v |= BigInt((byte >> off) & ((1 << take) - 1)) << BigInt(got);
    got += take;
    bitPos += take;
  }
  return v;
}

function deltaBinaryPacked(buf, pos, is64) {
  const t = new Thrift(buf, pos);
  const blockSize = t.uvarint();
  const miniPer = t.uvarint();
  const total = t.uvarint();
  const first = t.zigzag64();
  const perMini = blockSize / miniPer;
  if (!(miniPer > 0) || !(blockSize > 0) || !Number.isInteger(perMini) || perMini % 8 !== 0 || total > MAX_VALUES) {
    throw new Error('Damaged Parquet data (bad delta block header)');
  }
  const out = new Array(total);
  let n = 0;
  if (total > 0) out[n++] = is64 ? BigInt.asIntN(64, first) : Number(BigInt.asIntN(32, first));

  if (is64) {
    let last = first;
    while (n < total) {
      const before = n;
      if (t.pos >= buf.length) throw new Error('Damaged Parquet data (delta block runs past the end)');
      const minDelta = t.zigzag64();
      const widths = buf.subarray(t.pos, t.pos + miniPer);
      t.pos += miniPer;
      for (let m = 0; m < miniPer && n < total; m++) {
        const w = widths[m];
        let bitPos = t.pos * 8;
        const cnt = Math.min(perMini, total - n);
        for (let i = 0; i < cnt; i++) {
          const delta = w === 0 ? 0n : readBitsBig(buf, bitPos, w);
          bitPos += w;
          last = BigInt.asIntN(64, last + minDelta + delta);
          out[n++] = last;
        }
        t.pos += (perMini * w) >> 3;
      }
      if (n === before) throw new Error('Damaged Parquet data (delta block holds no values)');
    }
  } else {
    let last = Number(BigInt.asIntN(32, first));
    while (n < total) {
      const before = n;
      if (t.pos >= buf.length) throw new Error('Damaged Parquet data (delta block runs past the end)');
      const minDelta = Number(t.zigzag64());
      const widths = buf.subarray(t.pos, t.pos + miniPer);
      t.pos += miniPer;
      for (let m = 0; m < miniPer && n < total; m++) {
        const w = widths[m];
        let bitPos = t.pos * 8;
        const cnt = Math.min(perMini, total - n);
        for (let i = 0; i < cnt; i++) {
          const delta = w === 0 ? 0 : readBitsNum(buf, bitPos, w);
          bitPos += w;
          last = (last + minDelta + delta) | 0;
          out[n++] = last;
        }
        t.pos += (perMini * w) >> 3;
      }
      if (n === before) throw new Error('Damaged Parquet data (delta block holds no values)');
    }
  }
  return { values: out, pos: t.pos };
}

function deltaLengthByteArray(buf, pos, n) {
  const lens = deltaBinaryPacked(buf, pos, false);
  let p = lens.pos;
  const values = new Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens.values[i];
    values[i] = buf.subarray(p, p + len);
    p += len;
  }
  return { values, pos: p };
}

function deltaByteArray(buf, pos, n) {
  const prefix = deltaBinaryPacked(buf, pos, false);
  const suffix = deltaLengthByteArray(buf, prefix.pos, n);
  const out = new Array(n);
  let prev = Buffer.alloc(0);
  for (let i = 0; i < n; i++) {
    prev = Buffer.concat([prev.subarray(0, prefix.values[i]), suffix.values[i]]);
    out[i] = prev;
  }
  return out;
}

function plainDecode(buf, pos, count, phys, typeLength) {
  const width = [0, 4, 8, 12, 4, 8, 4, typeLength || 0][phys];
  const need = phys === 0 ? Math.ceil(count / 8) : count * (width || 0);
  if (!(count >= 0) || count > MAX_VALUES || need > buf.length - pos) {
    throw new Error('Damaged Parquet data (a page is shorter than it claims)');
  }
  const values = new Array(count);
  switch (phys) {
    case 0:
      for (let i = 0; i < count; i++) values[i] = ((buf[pos + (i >> 3)] >> (i & 7)) & 1) === 1;
      pos += Math.ceil(count / 8);
      break;
    case 1:
      for (let i = 0; i < count; i++) { values[i] = buf.readInt32LE(pos); pos += 4; }
      break;
    case 2:
      for (let i = 0; i < count; i++) { values[i] = buf.readBigInt64LE(pos); pos += 8; }
      break;
    case 3:
      for (let i = 0; i < count; i++) { values[i] = buf.subarray(pos, pos + 12); pos += 12; }
      break;
    case 4:
      for (let i = 0; i < count; i++) { values[i] = buf.readFloatLE(pos); pos += 4; }
      break;
    case 5:
      for (let i = 0; i < count; i++) { values[i] = buf.readDoubleLE(pos); pos += 8; }
      break;
    case 6:
      for (let i = 0; i < count; i++) {
        const len = buf.readUInt32LE(pos);
        pos += 4;
        values[i] = buf.subarray(pos, pos + len);
        pos += len;
      }
      break;
    case 7:
      for (let i = 0; i < count; i++) { values[i] = buf.subarray(pos, pos + typeLength); pos += typeLength; }
      break;
    default: throw new Error('Unknown physical type ' + phys);
  }
  return { values, pos };
}

function byteStreamSplit(buf, pos, n, phys, typeLength) {
  const k = phys === 4 || phys === 1 ? 4 : phys === 5 || phys === 2 ? 8 : typeLength;
  const tmp = Buffer.alloc(n * k);
  for (let j = 0; j < k; j++) for (let i = 0; i < n; i++) tmp[i * k + j] = buf[pos + j * n + i];
  return plainDecode(tmp, 0, n, phys, typeLength).values;
}

/* ------------------------------------------------------------------ *
 * Schema, logical types and value formatting
 * ------------------------------------------------------------------ */

function buildSchema(flat) {
  let i = 0;
  const str = (b) => (b ? b.toString('utf8') : '');
  function node() {
    const e = flat[i++];
    if (!e) throw new Error('Corrupt Parquet schema');
    const n = {
      name: str(e[4]), type: e[1], typeLength: e[2], rep: e[3], converted: e[6],
      scale: e[7], precision: e[8], logical: e[10], children: []
    };
    const nc = e[5] || 0;
    for (let k = 0; k < nc; k++) n.children.push(node());
    return n;
  }
  return node();
}

const isList = (n) => n.converted === 3 || !!(n.logical && n.logical[3]);
const isMap = (n) => n.converted === 1 || n.converted === 2 || !!(n.logical && n.logical[2]);

function unitOf(u) {
  if (u && u[1] !== undefined) return 'ms';
  if (u && u[2] !== undefined) return 'us';
  if (u && u[3] !== undefined) return 'ns';
  return 'ms';
}

function logicalKind(n) {
  const l = n.logical;
  if (l) {
    if (l[1] || l[4] || l[12]) return { k: 'string' };
    if (l[5]) return { k: 'decimal', scale: l[5][1] || 0, precision: l[5][2] };
    if (l[6]) return { k: 'date' };
    if (l[7]) return { k: 'time', unit: unitOf(l[7][2]) };
    if (l[8]) return { k: 'timestamp', unit: unitOf(l[8][2]) };
    if (l[10]) return { k: 'int', bits: l[10][1], signed: l[10][2] !== false };
    if (l[14]) return { k: 'uuid' };
    if (l[15]) return { k: 'float16' };
    if (l[13]) return { k: 'binary' };
  }
  switch (n.converted) {
    case 0: case 4: case 19: return { k: 'string' };
    case 5: return { k: 'decimal', scale: n.scale || 0, precision: n.precision };
    case 6: return { k: 'date' };
    case 7: return { k: 'time', unit: 'ms' };
    case 8: return { k: 'time', unit: 'us' };
    case 9: return { k: 'timestamp', unit: 'ms' };
    case 10: return { k: 'timestamp', unit: 'us' };
    case 11: return { k: 'int', bits: 8, signed: false };
    case 12: return { k: 'int', bits: 16, signed: false };
    case 13: return { k: 'int', bits: 32, signed: false };
    case 14: return { k: 'int', bits: 64, signed: false };
    case 15: return { k: 'int', bits: 8, signed: true };
    case 16: return { k: 'int', bits: 16, signed: true };
    case 17: return { k: 'int', bits: 32, signed: true };
    case 18: return { k: 'int', bits: 64, signed: true };
    case 20: return { k: 'binary' };
    default: return { k: null };
  }
}

function leafLabel(path) {
  const parts = [];
  for (let i = 0; i < path.length; i++) {
    const n = path[i];
    const parent = path[i - 1];
    if (parent && (isList(parent) || isMap(parent)) && n.rep === 2) continue; // list / key_value wrapper
    const gp = path[i - 2];
    if (gp && isList(gp) && parent.rep === 2) {
      if (i === path.length - 1) continue; // primitive list element: the column itself
      // a struct element gets "[]" (items[].sku); a nested list or map element does not
      if (parts.length && !isList(n) && !isMap(n)) parts[parts.length - 1] += '[]';
      continue;
    }
    parts.push(n.name);
  }
  return parts.join('.') || path[path.length - 1].name;
}

function leafInfo(path) {
  let def = 0, rep = 0;
  const dList = [], dElem = [];
  for (const n of path) {
    if (n.rep === 1) def++;
    else if (n.rep === 2) { def++; rep++; dList[rep] = def - 1; dElem[rep] = def; }
  }
  const node = path[path.length - 1];
  return { node, path, maxDef: def, maxRep: rep, dList, dElem, label: leafLabel(path), kind: logicalKind(node) };
}

function collectLeaves(root) {
  const leaves = [];
  (function walk(node, path) {
    for (const c of node.children) {
      const p = path.concat(c);
      if (c.children.length) walk(c, p);
      else leaves.push(leafInfo(p));
    }
  })(root, []);
  return leaves;
}

const pad = (n, w) => String(n).padStart(w, '0');

function floorDiv(a, b) {
  let q = a / b;
  if (a % b !== 0n && (a < 0n) !== (b < 0n)) q -= 1n;
  return q;
}

function fmtTimestamp(ms, subDigits) {
  const d = new Date(ms);
  const y = d.getTime();
  if (Number.isNaN(y) || d.getUTCFullYear() < 0 || d.getUTCFullYear() > 9999) return String(ms);
  const iso = d.toISOString();
  const base = iso.slice(0, 10) + ' ' + iso.slice(11, 19);
  const frac = (iso.slice(20, 23) + subDigits).replace(/0+$/, '');
  return frac ? base + '.' + frac : base;
}

function tsFromBig(v, unit) {
  const div = unit === 'ms' ? 1n : unit === 'us' ? 1000n : 1000000n;
  const ms = floorDiv(v, div);
  const rem = Number(v - ms * div);
  return fmtTimestamp(Number(ms), unit === 'ms' ? '' : pad(rem, unit === 'us' ? 3 : 6));
}

function timeFromBig(v, unit) {
  const perSec = unit === 'ms' ? 1000n : unit === 'us' ? 1000000n : 1000000000n;
  const secs = floorDiv(v, perSec);
  const rem = Number(v - secs * perSec);
  const s = Number(secs);
  const hh = Math.floor(s / 3600) % 24, mm = Math.floor(s / 60) % 60, ss = s % 60;
  const digits = unit === 'ms' ? 3 : unit === 'us' ? 6 : 9;
  const frac = pad(rem, digits).replace(/0+$/, '');
  return `${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}${frac ? '.' + frac : ''}`;
}

function int96ToString(b) {
  const nanos = b.readBigInt64LE(0);
  const day = b.readInt32LE(8);
  const ms = (day - 2440588) * 86400000 + Number(nanos / 1000000n);
  return fmtTimestamp(ms, pad(Number(nanos % 1000000n), 6).slice(0, 3));
}

function bytesToBigInt(buf) {
  let v = 0n;
  for (const b of buf) v = (v << 8n) | BigInt(b);
  if (buf.length && (buf[0] & 0x80)) v -= 1n << BigInt(buf.length * 8);
  return v;
}

function decimalStr(unscaled, scale) {
  const neg = unscaled < 0n;
  let s = (neg ? -unscaled : unscaled).toString();
  if (scale > 0) {
    s = s.padStart(scale + 1, '0');
    s = s.slice(0, -scale) + '.' + s.slice(-scale);
  }
  return (neg ? '-' : '') + s;
}

function float32Short(v) {
  if (!Number.isFinite(v)) return v;
  for (let p = 1; p <= 9; p++) {
    const c = Number(v.toPrecision(p));
    if (Math.fround(c) === v) return c;
  }
  return v;
}

function half(b) {
  const h = b.readUInt16LE(0);
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * 2 ** (e - 15) * (1 + f / 1024);
}

const utf8 = (b) => {
  try { return STRICT.decode(b); } catch (e) { return '0x' + b.toString('hex'); }
};
const big = (v) => (v >= -MAX_SAFE && v <= MAX_SAFE ? Number(v) : v.toString());

function makeConverter(leaf) {
  const phys = leaf.node.type;
  const k = leaf.kind;
  switch (k.k) {
    case 'string': return utf8;
    case 'binary': return (v) => '0x' + v.toString('hex');
    case 'decimal':
      return phys === 6 || phys === 7
        ? (v) => decimalStr(bytesToBigInt(v), k.scale)
        : (v) => decimalStr(BigInt(v), k.scale);
    case 'date':
      return (v) => {
        const d = new Date(v * 86400000);
        return Number.isNaN(d.getTime()) || Math.abs(v) > 3000000 ? String(v) : d.toISOString().slice(0, 10);
      };
    case 'timestamp': return (v) => tsFromBig(BigInt(v), k.unit);
    case 'time': return (v) => timeFromBig(BigInt(v), k.unit);
    case 'int':
      if (phys === 2) return k.signed ? big : (v) => big(BigInt.asUintN(64, v));
      return k.signed ? (v) => v : (v) => v >>> 0;
    case 'uuid':
      return (v) => {
        const h = v.toString('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      };
    case 'float16': return (v) => half(v);
    default: break;
  }
  switch (phys) {
    case 0: case 1: case 5: return (v) => v;
    case 2: return big;
    case 3: return int96ToString;
    case 4: return float32Short;
    case 6: return utf8;
    default: return (v) => '0x' + v.toString('hex');
  }
}

function columnType(leaf) {
  if (leaf.maxRep > 0) return 'text';
  const k = leaf.kind.k;
  if (k === 'decimal') return 'num';
  if (k === 'date' || k === 'timestamp') return 'date';
  if (k === 'int') return 'num';
  if (k !== null) return 'text';
  const p = leaf.node.type;
  if (p === 0) return 'bool';
  if (p === 1 || p === 2 || p === 4 || p === 5) return 'num';
  if (p === 3) return 'date';
  return 'text';
}

function describeLogical(leaf) {
  const k = leaf.kind;
  switch (k.k) {
    case 'decimal': return `DECIMAL(${k.precision || '?'},${k.scale})`;
    case 'timestamp': return `TIMESTAMP(${k.unit})`;
    case 'time': return `TIME(${k.unit})`;
    case 'int': return `${k.signed ? 'INT' : 'UINT'}(${k.bits})`;
    case 'string': return 'STRING';
    case 'date': return 'DATE';
    case 'uuid': return 'UUID';
    case 'binary': return 'BINARY';
    case 'float16': return 'FLOAT16';
    default: return '';
  }
}

function fmtCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  return JSON.stringify(v);
}

/* ------------------------------------------------------------------ *
 * Column chunks
 * ------------------------------------------------------------------ */

function decodeLevels(buf, pos, end, bw, n, maxLevel) {
  if (maxLevel === 0) return new Int32Array(n);
  return rleHybrid(buf, pos, end, bw, n);
}

function decodeValues(enc, buf, p, nn, leaf, dictVals, convert) {
  const phys = leaf.node.type;
  const tl = leaf.node.typeLength;
  switch (enc) {
    case 0: return plainDecode(buf, p, nn, phys, tl).values.map(convert);
    case 2: case 8: {
      if (!dictVals) throw new Error('Dictionary page is missing');
      const idx = rleHybrid(buf, p + 1, buf.length, buf[p], nn);
      const out = new Array(nn);
      for (let i = 0; i < nn; i++) {
        const v = dictVals[idx[i]];
        if (v === undefined) throw new Error('Dictionary index out of range');
        out[i] = v;
      }
      return out;
    }
    case 3: {
      const len = buf.readUInt32LE(p);
      return Array.from(rleHybrid(buf, p + 4, p + 4 + len, 1, nn), (x) => x === 1);
    }
    case 5: return deltaBinaryPacked(buf, p, phys === 2).values.slice(0, nn).map(convert);
    case 6: return deltaLengthByteArray(buf, p, nn).values.map(convert);
    case 7: return deltaByteArray(buf, p, nn).map(convert);
    case 9: return byteStreamSplit(buf, p, nn, phys, tl).map(convert);
    default: throw new Error('Unsupported encoding: ' + (ENC[enc] || enc));
  }
}

function readColumnChunk(file, cm, leaf, convert, limit, stats) {
  const codec = cm[4];
  const total = Number(cm[5]);
  const dataOff = Number(cm[9]);
  const dictOff = cm[11] !== undefined ? Number(cm[11]) : 0;
  const start = dictOff > 0 && dictOff < dataOff ? dictOff : dataOff;
  const size = Number(cm[7]);
  const chunk = file.subarray(start, Math.min(file.length, start + size));
  const { maxDef, maxRep } = leaf;
  const defW = bitWidth(maxDef), repW = bitWidth(maxRep);
  const phys = leaf.node.type, tl = leaf.node.typeLength;

  let pos = 0, seen = 0, dictVals = null, starts = 0;
  const defs = [], reps = [], vals = [];

  while (pos < chunk.length && seen < total) {
    const t = new Thrift(chunk, pos);
    const ph = t.readStruct();
    pos = t.pos;
    const comp = ph[3], uncomp = ph[2];
    if (!Number.isInteger(comp) || !Number.isInteger(uncomp) || comp < 0 || uncomp < 0 || comp > chunk.length - pos) {
      throw new Error('Damaged Parquet data (a page header has impossible sizes)');
    }
    const body = chunk.subarray(pos, pos + comp);
    pos += comp;
    const type = ph[1];

    if (type === 2) {
      const dh = ph[7];
      const data = decompress(codec, body, uncomp);
      dictVals = plainDecode(data, 0, dh[1], phys, tl).values.map(convert);
      continue;
    }
    if (type !== 0 && type !== 3) continue;

    let nv, enc, d, r, valBuf, vp, use;
    // For a flat column only the first `limit` values matter. A page may hold millions, so (for the
    // encodings that can be read from the start) decode just the values still needed.
    const room = (encoding, count) => {
      const remaining = limit === undefined || maxRep > 0 ? Infinity : Math.max(0, limit - seen);
      const cuttable = encoding === 0 || encoding === 2 || encoding === 8 || encoding === 3;
      return cuttable ? Math.min(count, remaining) : count;
    };
    if (type === 0) {
      const dh = ph[5];
      nv = dh[1];
      enc = dh[2];
      use = room(enc, nv);
      valBuf = decompress(codec, body, uncomp);
      let p = 0;
      if (maxRep > 0) {
        const len = valBuf.readUInt32LE(p);
        r = rleHybrid(valBuf, p + 4, p + 4 + len, repW, use);
        p += 4 + len;
      } else r = new Int32Array(use);
      if (maxDef > 0) {
        const len = valBuf.readUInt32LE(p);
        d = rleHybrid(valBuf, p + 4, p + 4 + len, defW, use);
        p += 4 + len;
      } else d = new Int32Array(use);
      vp = p;
    } else {
      const dh = ph[8];
      nv = dh[1];
      enc = dh[4];
      use = room(enc, nv);
      const defLen = dh[5] || 0, repLen = dh[6] || 0;
      r = decodeLevels(body, 0, repLen, repW, use, maxRep);
      d = decodeLevels(body, repLen, repLen + defLen, defW, use, maxDef);
      valBuf = body.subarray(repLen + defLen);
      if (dh[7] !== false) valBuf = decompress(codec, valBuf, uncomp - repLen - defLen);
      vp = 0;
    }

    let nn = 0;
    if (maxDef === 0) nn = use;
    else for (let i = 0; i < use; i++) if (d[i] === maxDef) nn++;

    vals.push(decodeValues(enc, valBuf, vp, nn, leaf, dictVals, convert));
    defs.push(d);
    reps.push(r);
    seen += use;
    if (stats) stats.pages++;

    // A big row group can hold millions of rows. Stop as soon as the rows we need are complete.
    if (limit !== undefined) {
      if (maxRep === 0) starts = seen;
      else for (let i = 0; i < use; i++) if (r[i] === 0) starts++;
      if (maxRep === 0 ? starts >= limit : starts > limit) break;
    }
  }
  const out = assemble(defs, reps, vals, leaf);
  if (limit !== undefined && out.length > limit) out.length = limit;
  return out;
}

// Turns (repetition level, definition level, value) streams into one value per record.
// `A` (the arrays currently being filled at each nesting level) lives across pages,
// because a version 1 data page may continue a record that started on the previous page.
function assemble(defsPages, repsPages, valsPages, leaf) {
  const { maxDef, maxRep, dList, dElem } = leaf;
  const out = [];
  const A = [];
  for (let pg = 0; pg < defsPages.length; pg++) {
    const vals = valsPages[pg];
    const d = defsPages[pg], r = repsPages[pg];
    const n = d.length;
    let vi = 0;
    const leafOrNull = (dd) => (dd === maxDef ? vals[vi++] : null);

    if (maxRep === 0) {
      for (let i = 0; i < n; i++) out.push(d[i] === maxDef ? vals[vi++] : null);
      continue;
    }
    for (let i = 0; i < n; i++) {
      const rr = r[i], dd = d[i];
      let L;
      if (rr === 0) {
        if (dd < dList[1]) { out.push(null); continue; }
        A[1] = [];
        out.push(A[1]);
        if (dd < dElem[1]) continue;
        if (maxRep === 1) { A[1].push(leafOrNull(dd)); continue; }
        L = 2;
      } else {
        if (rr === maxRep) { A[maxRep].push(leafOrNull(dd)); continue; }
        L = rr + 1;
      }
      for (; L <= maxRep; L++) {
        if (dd < dList[L]) { A[L - 1].push(null); break; }
        const arr = [];
        A[L - 1].push(arr);
        A[L] = arr;
        if (dd < dElem[L]) break;
        if (L === maxRep) { arr.push(leafOrNull(dd)); break; }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

function isParquet(buf) {
  return buf.length >= 12 && buf.toString('latin1', 0, 4) === 'PAR1' && buf.toString('latin1', buf.length - 4) === 'PAR1';
}

function readParquet(input, opts) {
  opts = opts || {};
  const file = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const maxRows = opts.maxRows > 0 ? opts.maxRows : Infinity;

  if (file.length >= 4 && file.toString('latin1', 0, 4) === 'PARE') {
    throw new Error('This Parquet file is encrypted, which is not supported');
  }
  if (!isParquet(file)) throw new Error('This is not a Parquet file (the PAR1 marker is missing)');

  const footerLen = file.readUInt32LE(file.length - 8);
  const footerStart = file.length - 8 - footerLen;
  if (footerStart < 4) throw new Error('Corrupt Parquet footer');
  const meta = new Thrift(file, footerStart).readStruct();

  const root = buildSchema(meta[2]);
  const leaves = collectLeaves(root);
  const converters = leaves.map(makeConverter);
  const rowGroups = meta[4] || [];
  const totalRows = Number(meta[3] || 0);
  // Keep memory sane: a table of tens of millions of cells would exhaust the extension host
  const maxCells = opts.maxCells > 0 ? opts.maxCells : 20000000;
  const cellRowCap = leaves.length ? Math.floor(maxCells / leaves.length) : maxRows;
  const rowLimit = Math.min(maxRows, cellRowCap);
  const stats = { pages: 0 };

  // unique column names
  const seen = new Map();
  const headers = leaves.map((l) => {
    const c = (seen.get(l.label) || 0) + 1;
    seen.set(l.label, c);
    return c === 1 ? l.label : `${l.label}_${c}`;
  });

  const rows = [];
  const errors = new Map();
  const encodings = leaves.map(() => new Set());
  const codecs = leaves.map(() => new Set());

  for (const rg of rowGroups) {
    const n = Number(rg[3]);
    const chunks = rg[1] || [];
    for (let ci = 0; ci < chunks.length && ci < leaves.length; ci++) {
      const cm = chunks[ci][3];
      if (!cm) continue;
      codecs[ci].add(CODEC[cm[4]] || String(cm[4]));
      (cm[2] || []).forEach((e) => encodings[ci].add(ENC[e] || String(e)));
    }
    if (rows.length >= rowLimit) continue; // still gather statistics, but skip decoding

    const take = Math.min(n, rowLimit - rows.length);
    const records = leaves.map((leaf, ci) => {
      try {
        const chunk = chunks[ci];
        if (!chunk || !chunk[3]) throw new Error('Column data is missing');
        if (chunk[1] && chunk[1].length) throw new Error('Column data is stored in another file');
        const out = readColumnChunk(file, chunk[3], leaf, converters[ci], take, stats);
        while (out.length < take) out.push(null);
        return out;
      } catch (e) {
        if (!errors.has(headers[ci])) errors.set(headers[ci], e.message);
        return new Array(take).fill(null);
      }
    });

    for (let r = 0; r < take; r++) {
      const row = new Array(leaves.length);
      for (let c = 0; c < leaves.length; c++) row[c] = fmtCell(records[c][r]);
      rows.push(row);
    }
  }

  const kv = {};
  (meta[5] || []).forEach((e) => { if (e[1]) kv[e[1].toString('utf8')] = e[2] ? e[2].toString('utf8') : ''; });

  return {
    headers,
    types: leaves.map(columnType),
    rows,
    meta: {
      format: 'Parquet',
      numRows: totalRows,
      shownRows: rows.length,
      truncated: rows.length < totalRows,
      cellLimited: rows.length < totalRows && rowLimit === cellRowCap && cellRowCap < maxRows,
      pagesRead: stats.pages,
      rowGroups: rowGroups.length,
      version: meta[1],
      createdBy: meta[6] ? meta[6].toString('utf8') : '',
      keyValueKeys: Object.keys(kv),
      columns: leaves.map((l, i) => ({
        name: headers[i],
        physical: PHYS[l.node.type] + (l.node.type === 7 ? `(${l.node.typeLength})` : ''),
        logical: describeLogical(l),
        required: l.path.every((n) => n.rep === 0),
        nested: l.maxRep > 0 || l.path.length > 1,
        repeated: l.maxRep > 0,
        compression: Array.from(codecs[i]).join(', '),
        encodings: Array.from(encodings[i]).join(', ')
      })),
      errors: Array.from(errors, ([column, message]) => ({ column, message }))
    }
  };
}

/**
 * A plain-text summary of a file's structure (schema, compression, encodings, first page headers)
 * for bug reports. It contains column names and types but none of the data.
 */
function describeParquet(input, error) {
  const L = [];
  L.push('Flat Table Viewer diagnostics (file structure only, none of your data)');
  L.push('Node ' + (typeof process !== 'undefined' && process.versions ? process.versions.node : 'unknown'));
  try {
    const file = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    L.push('File size: ' + file.length + ' bytes');
    L.push('Starts with: ' + JSON.stringify(file.toString('latin1', 0, 4)) + '   ends with: ' + JSON.stringify(file.toString('latin1', Math.max(0, file.length - 4))));
    if (error) {
      L.push('Error: ' + error.message);
      if (error.stack) L.push(String(error.stack).split('\n').slice(1, 4).map((x) => '  ' + x.trim()).join('\n'));
    }
    try {
      const footerLen = file.readUInt32LE(file.length - 8);
      L.push('Footer length: ' + footerLen);
      const meta = new Thrift(file, file.length - 8 - footerLen).readStruct();
      const REP = ['required', 'optional', 'repeated'];
      const flat = meta[2] || [];
      L.push(`Version ${meta[1]}, rows ${meta[3]}, row groups ${(meta[4] || []).length}, written by ${meta[6] ? meta[6].toString('utf8') : 'unknown'}`);
      L.push('Schema:');
      let i = 0;
      (function walk(depth) {
        const e = flat[i++];
        if (!e) return;
        const bits = [PHYS[e[1]] || 'group', e[3] === undefined ? '' : REP[e[3]], e[6] !== undefined ? 'converted=' + e[6] : '',
          e[10] ? 'logical=' + Object.keys(e[10]).join('/') : '', e[5] ? 'children=' + e[5] : ''].filter(Boolean);
        L.push('  '.repeat(depth + 1) + (e[4] ? e[4].toString('utf8') : '?') + '  ' + bits.join(' '));
        for (let k = 0; k < (e[5] || 0); k++) walk(depth + 1);
      })(0);
      const rg = (meta[4] || [])[0];
      if (rg) {
        L.push(`Row group 1: ${rg[3]} rows`);
        (rg[1] || []).slice(0, 60).forEach((c, ci) => {
          const cm = c[3];
          if (!cm) { L.push('  column ' + ci + ': no metadata'); return; }
          L.push(`  ${(cm[3] || []).map((x) => x.toString('utf8')).join('.')}: ${PHYS[cm[1]]}, ${CODEC[cm[4]] || cm[4]}, encodings [${(cm[2] || []).map((e) => ENC[e] || e).join(', ')}], values ${cm[5]}, bytes ${cm[7]}, data page at ${cm[9]}${cm[11] !== undefined ? ', dictionary at ' + cm[11] : ''}`);
        });
        const first = (rg[1] || [])[0];
        if (first && first[3]) {
          const cm = first[3];
          const start = Number(cm[11] > 0 && Number(cm[11]) < Number(cm[9]) ? cm[11] : cm[9]);
          L.push('First pages of the first column:');
          let pos = 0;
          const chunk = file.subarray(start, start + Number(cm[7]));
          for (let k = 0; k < 4 && pos < chunk.length; k++) {
            const t = new Thrift(chunk, pos);
            const ph = t.readStruct();
            L.push(`  page ${k + 1}: type ${ph[1]}, compressed ${ph[3]}, uncompressed ${ph[2]}${ph[5] ? ', encoding ' + (ENC[ph[5][2]] || ph[5][2]) : ''}${ph[8] ? ', v2 encoding ' + (ENC[ph[8][4]] || ph[8][4]) : ''}${ph[7] ? ', dictionary values ' + ph[7][1] : ''}`);
            pos = t.pos + ph[3];
          }
        }
      }
    } catch (e) {
      L.push('Could not read the footer: ' + e.message);
    }
  } catch (e) {
    L.push('Could not describe the file: ' + e.message);
  }
  return L.join('\n');
}

module.exports = {
  readParquet, isParquet, describeParquet,
  // exported for tests
  _internal: { snappyDecompress, lz4BlockDecompress, rleHybrid, deltaBinaryPacked, plainDecode, Thrift }
};

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const workerCode = fs.readFileSync(path.join(rootDir, 'assets', 'local-worker.js'), 'utf8');
const wasmBytes = fs.readFileSync(path.join(rootDir, 'assets', 'coords.wasm'));

function createWorkerHarness() {
  const posted = [];
  const context = {
    console,
    Date,
    Math,
    Number,
    Map,
    Set,
    Array,
    Float32Array,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    TextDecoder,
    WebAssembly,
    DecompressionStream,
    ReadableStream,
    Blob,
    Error,
    Promise,
    JSON,
    Infinity,
    NaN,
    postMessage(msg) {
      posted.push(msg);
    },
    coords: wasmBytes,
    presets: [
      [[10, 0, 'Active', 'active']],
      [[65, 20, 'Active', 'active']],
    ],
    onmessage: null,
    OffscreenCanvas: class {
      constructor(width, height) {
        this.width = width;
        this.height = height;
        this.calls = [];
      }
      getContext() {
        const self = this;
        return {
          canvas: self,
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 0,
          lineCap: 'butt',
          fillRect(x, y, w, h) {
            self.calls.push({ op: 'fillRect', x, y, w, h });
          },
          beginPath() {
            self.calls.push({ op: 'beginPath' });
          },
          moveTo(x, y) {
            self.calls.push({ op: 'moveTo', x, y });
          },
          lineTo(x, y) {
            self.calls.push({ op: 'lineTo', x, y });
          },
          stroke() {
            self.calls.push({ op: 'stroke', lineWidth: this.lineWidth, lineCap: this.lineCap });
          },
          fill() {
            self.calls.push({ op: 'fill' });
          },
        };
      }
      transferToImageBitmap() {
        return { width: this.width, height: this.height, calls: this.calls, close() {} };
      }
    },
  };
  context.self = context;
  vm.createContext(context);
  vm.runInContext(workerCode, context, { filename: 'assets/local-worker.js' });
  return { context, posted };
}

function encodeGdsReal(value) {
  const buf = Buffer.alloc(8);
  if (value === 0) return buf;
  let v = value;
  let sign = 0;
  if (v < 0) {
    sign = 0x80;
    v = -v;
  }
  let exp = 0;
  while (v >= 1) {
    v /= 16;
    exp++;
  }
  while (v < 1 / 16) {
    v *= 16;
    exp--;
  }
  buf[0] = sign | ((exp + 64) & 0x7f);
  let mant = v;
  for (let i = 1; i < 8; i++) {
    mant *= 256;
    const digit = Math.floor(mant);
    buf[i] = digit & 0xff;
    mant -= digit;
  }
  return buf;
}

function rec(type, dataType, payload = Buffer.alloc(0)) {
  const len = 4 + payload.length;
  const header = Buffer.alloc(4);
  header.writeUInt16BE(len, 0);
  header.writeUInt8(type, 2);
  header.writeUInt8(dataType, 3);
  return Buffer.concat([header, payload]);
}

function i16(vals) {
  const b = Buffer.alloc(vals.length * 2);
  vals.forEach((v, i) => b.writeInt16BE(v, i * 2));
  return b;
}

function u16(vals) {
  const b = Buffer.alloc(vals.length * 2);
  vals.forEach((v, i) => b.writeUInt16BE(v, i * 2));
  return b;
}

function i32(vals) {
  const b = Buffer.alloc(vals.length * 4);
  vals.forEach((v, i) => b.writeInt32BE(v, i * 4));
  return b;
}

function str(text) {
  const padded = text.length % 2 === 1 ? text + '\0' : text;
  return Buffer.from(padded, 'ascii');
}

function xy(pairs) {
  return i32(pairs.flat());
}

function makeLib(body, { userUnits = 0.001, metersPerDbu = 1e-9 } = {}) {
  return Buffer.concat([
    rec(0, 2, u16([600])), // HEADER
    rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])), // BGNLIB
    rec(2, 6, str('TESTLIB')), // LIBNAME
    rec(3, 5, Buffer.concat([encodeGdsReal(userUnits), encodeGdsReal(metersPerDbu)])), // UNITS
    ...body,
    rec(4, 0), // ENDLIB
  ]);
}

function makeCell(name, elements) {
  return [
    rec(5, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])), // BGNSTR
    rec(6, 6, str(name)), // STRNAME
    ...elements,
    rec(7, 0), // ENDSTR
  ];
}

function makeRect(layer, datatype, x0, y0, x1, y1) {
  return [
    rec(8, 0), // BOUNDARY
    rec(13, 2, u16([layer])),
    rec(14, 2, u16([datatype])),
    rec(16, 3, xy([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]])),
    rec(17, 0), // ENDEL
  ];
}

function makePath(layer, datatype, width, pathtype, pts) {
  return [
    rec(9, 0), // PATH
    rec(13, 2, u16([layer])),
    rec(14, 2, u16([datatype])),
    rec(33, 2, u16([pathtype])),
    rec(15, 3, i32([width])),
    rec(16, 3, xy(pts)),
    rec(17, 0),
  ];
}

function makeFile(buf) {
  return new Blob([buf]);
}

test('parses valid GDSII geometry and separates layer/datatype pairs', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib(
    makeCell('TOP', [
      ...makeRect(1, 0, 0, 0, 1000, 500),
      ...makeRect(1, 1, 0, 0, 2000, 1000),
    ])
  );
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  assert.equal(root.bounds.size, 2);
  assert.deepEqual(Array.from(root.bounds.get('1/0')), [0, 0, 1000, 500]);
  assert.deepEqual(Array.from(root.bounds.get('1/1')), [0, 0, 2000, 1000]);
  const dbu = vm.runInContext('dbu', context);
  assert.ok(Math.abs(dbu - 0.001) < 1e-12);
});

test('handles SREF rotation, reflection, and AREF array bounds', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('LEAF', makeRect(2, 0, 0, 0, 100, 50)),
    ...makeCell('TOP', [
      // SREF rotated 90 deg at (500, 100)
      rec(10, 0),
      rec(18, 6, str('LEAF')),
      rec(26, 1, u16([0])),
      rec(28, 5, encodeGdsReal(90)),
      rec(16, 3, xy([[500, 100]])),
      rec(17, 0),
      // AREF 3x2 starting at (0, 0), col end (300, 0), row end (0, 200)
      rec(11, 0),
      rec(18, 6, str('LEAF')),
      rec(19, 2, u16([3, 2])),
      rec(16, 3, xy([[0, 0], [300, 0], [0, 200]])),
      rec(17, 0),
      // Reflected SREF (STRANS 0x8000) at (1000, 0)
      rec(10, 0),
      rec(18, 6, str('LEAF')),
      rec(26, 1, u16([0x8000])),
      rec(16, 3, xy([[1000, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  const b = root.bounds.get('2/0');
  assert.ok(Math.abs(b[0] - 0) < 1e-6);
  assert.ok(Math.abs(b[1] - -50) < 1e-6); // reflection flips Y from [0,50] to [-50,0]
  assert.ok(Math.abs(b[2] - 1100) < 1e-6); // reflected leaf at 1000..1100
  assert.ok(Math.abs(b[3] - 200) < 1e-6); // rotated 90 leaf reaches y=200
});

test('preserves signed negative PATH width as invariant under reference MAG', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('WIRE', [
      ...makePath(5, 0, 100, 1, [[0, 0], [500, 0]]),    // positive width: scales with MAG
      ...makePath(5, 0, -100, 2, [[0, 200], [500, 200]]), // negative width: absolute
    ]),
    ...makeCell('TOP', [
      rec(10, 0),
      rec(18, 6, str('WIRE')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(2)),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  const canvas = new context.OffscreenCanvas(1000, 1000);
  const ctx = canvas.getContext('2d');
  vm.runInContext('paint', context)(ctx, root, '5/0', 0.5, 0, 0, -0.5, 0, 500, null);
  const strokes = canvas.calls.filter(c => c.op === 'stroke');
  assert.equal(strokes.length, 2);
  // Positive width 100 * mag 2 * baseScale 0.5 = 100
  const pos = strokes.find(s => s.lineCap === 'round');
  // Negative width -100 => abs width 100 * baseScale 0.5 = 50 (invariant under MAG=2)
  const neg = strokes.find(s => s.lineCap === 'square');
  assert.ok(pos && Math.abs(pos.lineWidth - 100) < 1e-9);
  assert.ok(neg && Math.abs(neg.lineWidth - 50) < 1e-9);
});

test('emits explicit warnings for unsupported STRANS flags and PATHTYPE 4', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('LEAF', makePath(1, 0, 20, 4, [[0, 0], [100, 0]])),
    ...makeCell('TOP', [
      rec(10, 0),
      rec(18, 6, str('LEAF')),
      rec(26, 1, u16([0x0004 | 0x0002])),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const warns = [...vm.runInContext('warnings', context)];
  assert.equal(warns.length, 3);
  assert.ok(warns.some(w => w.includes('STRANS bit 13')));
  assert.ok(warns.some(w => w.includes('STRANS bit 14')));
  assert.ok(warns.some(w => w.includes('PATHTYPE 4')));
});

test('decodes gzipped GDS.GZ identically to uncompressed GDSII', async () => {
  const raw = makeLib(makeCell('TOP', makeRect(3, 0, 10, 20, 310, 220)));
  const gz = zlib.gzipSync(raw);

  const h1 = createWorkerHarness();
  await vm.runInContext('parse', h1.context)(makeFile(raw));
  const r1 = vm.runInContext('cells.get("TOP")', h1.context);
  vm.runInContext('measure', h1.context)(r1);

  const h2 = createWorkerHarness();
  await vm.runInContext('parse', h2.context)(makeFile(gz));
  const r2 = vm.runInContext('cells.get("TOP")', h2.context);
  vm.runInContext('measure', h2.context)(r2);

  assert.deepEqual(Array.from(r2.bounds.get('3/0')), Array.from(r1.bounds.get('3/0')));
  assert.equal(vm.runInContext('dbu', h2.context), vm.runInContext('dbu', h1.context));
});

test('rejects malformed GDSII records and enforces parser limits', async () => {
  const cases = [
    ['empty file', Buffer.alloc(0)],
    ['non-GDS header', Buffer.from('not-a-gds-file')],
    ['zero DBU', makeLib(makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)), { metersPerDbu: 0 })],
    ['duplicate cell', makeLib([...makeCell('DUP', makeRect(1, 0, 0, 0, 10, 10)), ...makeCell('DUP', makeRect(1, 0, 0, 0, 10, 10))])],
    ['BOUNDARY with < 4 points', makeLib(makeCell('TOP', [rec(8, 0), rec(13, 2, u16([1])), rec(16, 3, xy([[0, 0], [10, 0], [0, 10]])), rec(17, 0)]))],
    ['PATH with < 2 points', makeLib(makeCell('TOP', [rec(9, 0), rec(13, 2, u16([1])), rec(16, 3, xy([[0, 0]])), rec(17, 0)]))],
    ['zero AREF COLROW', makeLib([...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)), ...makeCell('TOP', [rec(11, 0), rec(18, 6, str('LEAF')), rec(19, 2, u16([0, 2])), rec(16, 3, xy([[0, 0], [10, 0], [0, 20]])), rec(17, 0)])])],
    ['unclosed structure', makeLib([rec(5, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])), rec(6, 6, str('OPEN'))])],
  ];
  for (const [label, buf] of cases) {
    const { context } = createWorkerHarness();
    await assert.rejects(() => vm.runInContext('parse', context)(makeFile(buf)), Error, label);
  }

  // Decompression size limit
  const big = makeLib(makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)));
  const { context: cLim } = createWorkerHarness();
  await assert.rejects(
    () => vm.runInContext('parse', cLim)(makeFile(zlib.gzipSync(big)), { maxDecompressedBytes: 32 }),
    /limit/i
  );

  // AREF instance limit
  const hugeAref = makeLib([
    ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
    ...makeCell('TOP', [
      rec(11, 0),
      rec(18, 6, str('LEAF')),
      rec(19, 2, u16([2000, 2000])),
      rec(16, 3, xy([[0, 0], [2000, 0], [0, 2000]])),
      rec(17, 0),
    ]),
  ]);
  const { context: cAref } = createWorkerHarness();
  await assert.rejects(() => vm.runInContext('parse', cAref)(makeFile(hugeAref)), /instance count/i);
});

test('seeded reservoir sampling produces deterministic sequence', () => {
  const h1 = createWorkerHarness();
  const h2 = createWorkerHarness();
  vm.runInContext('seedRng("TOP|1/0|100x50")', h1.context);
  vm.runInContext('seedRng("TOP|1/0|100x50")', h2.context);
  const seq1 = Array.from({ length: 10 }, () => vm.runInContext('nextRand()', h1.context));
  const seq2 = Array.from({ length: 10 }, () => vm.runInContext('nextRand()', h2.context));
  assert.deepEqual(seq1, seq2);
});

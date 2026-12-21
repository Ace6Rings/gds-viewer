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
          lineJoin: 'miter',
          miterLimit: 10,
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
            self.calls.push({ op: 'stroke', lineWidth: this.lineWidth, lineCap: this.lineCap, lineJoin: this.lineJoin, miterLimit: this.miterLimit });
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

test('GDS-017: absolute PATH width bounds stay invariant under MAG < 1, MAG > 1, nested refs, and edge culling', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('WIRE', [
      // Centerline (0,0) -> (500,0), absolute width 100 (half-width 50)
      ...makePath(5, 0, -100, 0, [[0, 0], [500, 0]]),
    ]),
    ...makeCell('MID', [
      rec(10, 0),
      rec(18, 6, str('WIRE')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(0.5)),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
    ...makeCell('TOP_HALF', [
      rec(10, 0),
      rec(18, 6, str('MID')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(0.5)), // cumulative MAG = 0.25 -> centerline [0..125], abs half-width MUST stay 50!
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
    ...makeCell('TOP_DBL', [
      rec(10, 0),
      rec(18, 6, str('WIRE')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(2)), // centerline [0..1000], abs half-width MUST stay 50!
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const half = vm.runInContext('cells.get("TOP_HALF")', context);
  const dbl = vm.runInContext('cells.get("TOP_DBL")', context);
  vm.runInContext('measure', context)(half);
  vm.runInContext('measure', context)(dbl);
  assert.deepEqual(Array.from(half.bounds.get('5/0')), [-50, -50, 175, 50]);
  assert.deepEqual(Array.from(dbl.bounds.get('5/0')), [-50, -50, 1050, 50]);

  // Edge culling: place viewport just inside the stroke overhang (x in [-45, -20]).
  // Under naive MAG-scaled bounds (half-width 12.5), this would be wrongly culled.
  const canvas = new context.OffscreenCanvas(25, 100);
  const ctx = canvas.getContext('2d');
  vm.runInContext('paint', context)(ctx, half, '5/0', 1, 0, 0, 1, 45, 50, null, 1);
  const strokes = canvas.calls.filter(c => c.op === 'stroke');
  assert.equal(strokes.length, 1);
  assert.ok(Math.abs(strokes[0].lineWidth - 100) < 1e-9);
});

test('GDS-018: enforces maxElementsPerCell and cumulative traversal budget on nested AREFs', async () => {
  // Per-cell element limit
  const manyElems = makeLib(
    makeCell('TOP', [
      ...makeRect(1, 0, 0, 0, 10, 10),
      ...makeRect(1, 0, 20, 0, 30, 10),
      ...makeRect(1, 0, 40, 0, 50, 10),
    ])
  );
  const h1 = createWorkerHarness();
  await assert.rejects(
    () => vm.runInContext('parse', h1.context)(makeFile(manyElems), { maxElementsPerCell: 2 }),
    /element count/i
  );

  // Nested AREFs: 1000 x 1000 inside 1000 x 1000 would be 1e12 leaf visits without traversal budget.
  const adversarial = makeLib([
    ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
    ...makeCell('MID', [
      rec(11, 0),
      rec(18, 6, str('LEAF')),
      rec(19, 2, u16([500, 500])),
      rec(16, 3, xy([[0, 0], [5000, 0], [0, 5000]])),
      rec(17, 0),
    ]),
    ...makeCell('TOP', [
      rec(11, 0),
      rec(18, 6, str('MID')),
      rec(19, 2, u16([500, 500])),
      rec(16, 3, xy([[0, 0], [5000, 0], [0, 5000]])),
      rec(17, 0),
    ]),
  ]);
  const h2 = createWorkerHarness();
  await vm.runInContext('parse', h2.context)(makeFile(adversarial));
  const root = vm.runInContext('cells.get("TOP")', h2.context);
  vm.runInContext('measure', h2.context)(root);
  const canvas = new h2.context.OffscreenCanvas(1000, 1000);
  const budget = vm.runInContext('createBudget', h2.context)({ maxTraversalVisits: 50, maxRenderShapes: 1000 });
  const res = vm.runInContext('paint', h2.context)(canvas.getContext('2d'), root, '1/0', 1, 0, 0, 1, 0, 0, null, 1, budget);
  assert.equal(res.truncated, true);
  assert.ok(res.visits <= 51);
});

test('GDS-019: enforces mandatory records, data types, polygon closure, and allows valid zero values', async () => {
  const invalidCases = [
    [
      'missing LAYER on BOUNDARY',
      makeLib(makeCell('TOP', [
        rec(8, 0),
        rec(14, 2, u16([0])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]])),
        rec(17, 0),
      ])),
    ],
    [
      'missing COLROW on AREF',
      makeLib([
        ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
        ...makeCell('TOP', [
          rec(11, 0),
          rec(18, 6, str('LEAF')),
          rec(16, 3, xy([[0, 0], [10, 0], [0, 10]])),
          rec(17, 0),
        ]),
      ]),
    ],
    [
      'missing SNAME on SREF',
      makeLib([
        ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
        ...makeCell('TOP', [
          rec(10, 0),
          rec(16, 3, xy([[0, 0]])),
          rec(17, 0),
        ]),
      ]),
    ],
    [
      'invalid data type byte for LAYER',
      makeLib(makeCell('TOP', [
        rec(8, 0),
        rec(13, 3, u16([1])), // wrong data type: 3 instead of 2
        rec(14, 2, u16([0])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]])),
        rec(17, 0),
      ])),
    ],
    [
      'unclosed BOUNDARY polygon',
      makeLib(makeCell('TOP', [
        rec(8, 0),
        rec(13, 2, u16([1])),
        rec(14, 2, u16([0])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10]])), // missing closing [0, 0]
        rec(17, 0),
      ])),
    ],
    [
      'unclosed BOX polygon',
      makeLib(makeCell('TOP', [
        rec(45, 0),
        rec(13, 2, u16([1])),
        rec(46, 2, u16([0])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10], [1, 0]])),
        rec(17, 0),
      ])),
    ],
  ];
  for (const [label, buf] of invalidCases) {
    const { context } = createWorkerHarness();
    await assert.rejects(() => vm.runInContext('parse', context)(makeFile(buf)), Error, label);
  }

  // Valid zero-valued attributes: LAYER 0, DATATYPE 0, WIDTH 0, ANGLE 0
  const zeroBuf = makeLib([
    ...makeCell('ZERO_LEAF', makePath(0, 0, 0, 0, [[0, 0], [100, 0]])),
    ...makeCell('TOP', [
      rec(10, 0),
      rec(18, 6, str('ZERO_LEAF')),
      rec(26, 1, u16([0])),
      rec(28, 5, encodeGdsReal(0)),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  const { context } = createWorkerHarness();
  await vm.runInContext('parse', context)(makeFile(zeroBuf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  assert.deepEqual(Array.from(root.bounds.get('0/0')), [0, 0, 100, 0]);
});

test('GDS-020: memoized DAG depth validation catches exceeding depth regardless of traversal order', async () => {
  const sref = name => [rec(10, 0), rec(18, 6, str(name)), rec(16, 3, xy([[0, 0]])), rec(17, 0)];
  function buildDag(shallowFirst) {
    const topRefs = shallowFirst
      ? [...sref('SHARED'), ...sref('D1')] // shallow path (depth 1 -> SHARED) first, then deep path (depth 3 -> SHARED)
      : [...sref('D1'), ...sref('SHARED')]; // deep path first
    return makeLib([
      ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
      ...makeCell('SHARED', sref('LEAF')), // subtree depth = 1
      ...makeCell('D2', sref('SHARED')),   // subtree depth = 2
      ...makeCell('D1', sref('D2')),       // subtree depth = 3
      ...makeCell('TOP', topRefs),         // max path depth = 4 (TOP->D1->D2->SHARED->LEAF)
    ]);
  }
  for (const shallowFirst of [true, false]) {
    const { context } = createWorkerHarness();
    await vm.runInContext('parse', context)(makeFile(buildDag(shallowFirst)));
    const root = vm.runInContext('cells.get("TOP")', context);
    assert.throws(
      () => vm.runInContext('measure', context)(root, 0, 3),
      /maximum depth/i,
      shallowFirst ? 'shallowFirst' : 'deepFirst'
    );
  }
});

test('GDS-009: stack preset JSON files use named layer objects and build() emits named rows', async () => {
  const gf = JSON.parse(fs.readFileSync(path.join(rootDir, 'assets', 'example-stack.json'), 'utf8'));
  const sky = JSON.parse(fs.readFileSync(path.join(rootDir, 'assets', 'sky130-stack.json'), 'utf8'));
  for (const preset of [gf, sky]) {
    assert.ok(Array.isArray(preset) && preset.length > 0);
    for (const entry of preset) {
      assert.equal(typeof entry, 'object');
      assert.equal(typeof entry.layer, 'number');
      assert.equal(typeof entry.datatype, 'number');
      assert.equal(typeof entry.name, 'string');
      assert.equal(typeof entry.role, 'string');
    }
  }
  const { context, posted } = createWorkerHarness();
  context.presets = [gf, sky];
  const buf = makeLib(makeCell('TOP', makeRect(1, 0, 0, 0, 100, 100)));
  await vm.runInContext('build', context)(makeFile(buf));
  const done = posted.at(-1);
  assert.equal(done.rows.length, 1);
  assert.deepEqual({ ...done.rows[0] }, { layer: 1, datatype: 0, name: '1/0', role: 'top', enabled: true });
  assert.equal(done.truncated, false);
});

test('prisms.js centralizes GPU buffer accounting across resident, region, full, bin, and static buffers', () => {
  const prismsCode = fs.readFileSync(path.join(rootDir, 'assets', 'prisms.js'), 'utf8');
  let lostHandler = null;
  let boundTarget = null;
  const mockGl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, ELEMENT_ARRAY_BUFFER: 6, STATIC_DRAW: 7, STREAM_DRAW: 8,
    FLOAT: 9, DEPTH_TEST: 10, CULL_FACE: 11, COLOR_BUFFER_BIT: 12, DEPTH_BUFFER_BIT: 13,
    TRIANGLES: 14, UNSIGNED_BYTE: 15, OUT_OF_MEMORY: 0x0505, NO_ERROR: 0,
    createProgram: () => ({}), createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, getShaderInfoLog: () => '', attachShader() {}, deleteShader() {},
    linkProgram() {}, getProgramParameter: () => true, getProgramInfoLog: () => '', useProgram() {},
    getUniformLocation: () => ({}), createBuffer: () => ({}), deleteBuffer() {},
    bindBuffer() {}, bufferData() {}, enableVertexAttribArray() {}, vertexAttribPointer() {},
    vertexAttribDivisor() {}, enable() {}, disable() {}, viewport() {}, clear() {},
    colorMask() {}, uniform1i() {}, uniform1f() {}, uniform2f() {}, uniform3f() {},
    uniform3fv() {}, uniform4f() {}, uniform4fv() {}, drawElementsInstanced() {}, drawArrays() {},
    isContextLost: () => false, getError: () => 0,
  };
  const canvas = {
    width: 100, height: 100,
    getContext: () => mockGl,
    addEventListener(type, fn) { if (type === 'webglcontextlost') lostHandler = fn; },
  };
  const ctx2d = { save() {}, restore() {}, drawImage() {} };
  const sandbox = {
    navigator: { deviceMemory: 4 },
    document: { createElement: () => canvas },
    Float32Array, Uint8Array, Map, Math, Number, Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(prismsCode, sandbox, { filename: 'assets/prisms.js' });
  const prisms = vm.runInContext('createPrisms()', sandbox);
  const initial = prisms.getMemoryStats();
  assert.equal(initial.staticBytes, 36);
  assert.equal(initial.budgetBytes, 256 * 1024 * 1024);

  const view = { w: 100, h: 100, width: 100, height: 100, x: 0, y: 0, c: 1, s: 0, t: 1, u: 0, scale: 1, lightX: 0, lightY: 0, stack: [], zoom: 1, cssScale: 1, lite: false, zooming: false, solo: -1, gap: 0, occlusion: 0 };
  const finish = { lightLeft: [1, 1, 1], lightRight: [1, 1, 1] };
  const layer = { index: 0, thickness: 1, tint: [1, 1, 1] };
  prisms.prewarmLayer(layer, new Float32Array(40)); // 160 bytes
  prisms.draw(ctx2d, view, [
    { layer, z: 0, data: new Float32Array(20), residentBins: [0, 20], opacity: 1 }, // 80 bytes
    { layer, z: 0, data: new Float32Array(12), region: {}, opacity: 1 }, // 48 bytes
  ], finish);
  const after = prisms.getMemoryStats();
  assert.equal(after.fullLayerBytes, 160);
  assert.equal(after.residentBytes, 80);
  assert.equal(after.regionBytes, 48);
  assert.equal(after.totalBytes, 36 + 160 + 80 + 48);

  prisms.releaseRegions();
  assert.equal(prisms.getMemoryStats().regionBytes, 0);

  assert.ok(lostHandler);
  lostHandler({ preventDefault() { boundTarget = true; } });
  assert.equal(boundTarget, true);
  assert.equal(prisms.getMemoryStats().fullLayerBytes, 0);
  assert.equal(prisms.getMemoryStats().residentBytes, 0);
});

test('coords.wasm matches documented SHA-256 and decodes negative coordinates accurately', async () => {
  const crypto = await import('node:crypto');
  const hash = crypto.createHash('sha256').update(wasmBytes).digest('hex');
  assert.equal(hash, 'fb4801612622fbd508d085680d786617459844c80ceb9a7f236237fe39c2ce97');
  const wasm = await WebAssembly.instantiate(wasmBytes);
  const { memory, xy } = wasm.instance.exports;
  const view = new DataView(memory.buffer);
  view.setInt32(0, -123456, false);
  view.setInt32(4, 7890, false);
  view.setInt32(8, 500, false);
  view.setInt32(12, -42, false);
  const bbox = xy(0, 16);
  assert.deepEqual(bbox, [-123456, -42, 500, 7890]);
  assert.equal(view.getInt32(0, true), -123456);
  assert.equal(view.getInt32(4, true), 7890);
});

test('GDS-017: rotated square-cap relative and absolute PATH bounds include sqrt(2) padding and survive AREF MAG < 1 culling', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('SQ_ABS', makePath(7, 0, -100, 2, [[0, 0], [400, 0]])),
    ...makeCell('SQ_REL', makePath(8, 0, 100, 2, [[0, 0], [400, 0]])),
    ...makeCell('TOP', [
      // AREF 2x1 of SQ_ABS with MAG=0.5, rotated 45 deg
      rec(11, 0),
      rec(18, 6, str('SQ_ABS')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(0.5)),
      rec(28, 5, encodeGdsReal(45)),
      rec(19, 2, u16([2, 1])),
      rec(16, 3, xy([[0, 0], [600, 0], [0, 100]])),
      rec(17, 0),
      // SREF of SQ_REL rotated 45 deg
      rec(10, 0),
      rec(18, 6, str('SQ_REL')),
      rec(26, 1, u16([0])),
      rec(28, 5, encodeGdsReal(45)),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);

  const absGroup = vm.runInContext('cells.get("SQ_ABS").groups.get("7/0")', context);
  assert.equal(absGroup.hasAbsSquareCap, true);
  assert.equal(root.absSquare.get('7/0'), true);
  assert.equal(root.absHalf.get('7/0'), 50);

  // Relative PATHTYPE 2 path must include sqrt(2) * half-width (50 * sqrt(2)) in coreBox
  const relGroup = vm.runInContext('cells.get("SQ_REL").groups.get("8/0")', context);
  const expectedPad = 50 * Math.SQRT2;
  assert.ok(Math.abs(relGroup.coreBox[0] - -expectedPad) < 1e-9);
  assert.ok(Math.abs(relGroup.coreBox[1] - -expectedPad) < 1e-9);
  assert.ok(Math.abs(relGroup.coreBox[2] - (400 + expectedPad)) < 1e-9);
  assert.ok(Math.abs(relGroup.coreBox[3] - expectedPad) < 1e-9);

  // Edge culling around the overhang of the absolute-width rotated square cap
  const canvas = new context.OffscreenCanvas(20, 40);
  const ctx = canvas.getContext('2d');
  vm.runInContext('paint', context)(ctx, root, '7/0', 1, 0, 0, 1, 60, 20, null, 1);
  const strokes = canvas.calls.filter(c => c.op === 'stroke');
  assert.ok(strokes.length >= 1);
  assert.ok(Math.abs(strokes[0].lineWidth - 100) < 1e-9);
  assert.equal(strokes[0].lineCap, 'square');
});

test('GDS-018: enforces maxRenderShapes truncation budget', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib(
    makeCell('TOP', [
      ...makeRect(1, 0, 0, 0, 10, 10),
      ...makeRect(1, 0, 20, 0, 30, 10),
      ...makeRect(1, 0, 40, 0, 50, 10),
      ...makeRect(1, 0, 60, 0, 70, 10),
    ])
  );
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  const canvas = new context.OffscreenCanvas(200, 100);
  const budget = vm.runInContext('createBudget', context)({ maxTraversalVisits: 100, maxRenderShapes: 2 });
  const res = vm.runInContext('paint', context)(canvas.getContext('2d'), root, '1/0', 1, 0, 0, 1, 0, 0, null, 1, budget);
  assert.equal(res.truncated, true);
  assert.equal(canvas.calls.filter(c => c.op === 'fillRect').length, 2);
});

test('GDS-019: validates BGNLIB length, extended data types, and element attribute context', async () => {
  const invalidCases = [
    [
      'truncated BGNLIB record',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1])),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(4, 0),
      ]),
    ],
    [
      'invalid TEXTTYPE data type byte',
      makeLib(makeCell('TOP', [
        rec(12, 0),
        rec(13, 2, u16([1])),
        rec(22, 3, u16([0])), // expected data type 2
        rec(16, 3, xy([[0, 0]])),
        rec(17, 0),
      ])),
    ],
    [
      'LAYER inside SREF',
      makeLib([
        ...makeCell('LEAF', makeRect(1, 0, 0, 0, 10, 10)),
        ...makeCell('TOP', [
          rec(10, 0),
          rec(18, 6, str('LEAF')),
          rec(13, 2, u16([1])),
          rec(16, 3, xy([[0, 0]])),
          rec(17, 0),
        ]),
      ]),
    ],
    [
      'PATHTYPE inside BOUNDARY',
      makeLib(makeCell('TOP', [
        rec(8, 0),
        rec(13, 2, u16([1])),
        rec(14, 2, u16([0])),
        rec(33, 2, u16([1])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]])),
        rec(17, 0),
      ])),
    ],
    [
      'STRANS inside BOUNDARY',
      makeLib(makeCell('TOP', [
        rec(8, 0),
        rec(13, 2, u16([1])),
        rec(14, 2, u16([0])),
        rec(26, 1, u16([0])),
        rec(16, 3, xy([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]])),
        rec(17, 0),
      ])),
    ],
  ];
  for (const [label, buf] of invalidCases) {
    const { context } = createWorkerHarness();
    await assert.rejects(() => vm.runInContext('parse', context)(makeFile(buf)), Error, label);
  }
});

test('prisms.js accounts for streamBytes and lazy plane static buffer initialization', () => {
  const prismsCode = fs.readFileSync(path.join(rootDir, 'assets', 'prisms.js'), 'utf8');
  const mockGl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, ELEMENT_ARRAY_BUFFER: 6, STATIC_DRAW: 7, STREAM_DRAW: 8,
    FLOAT: 9, DEPTH_TEST: 10, CULL_FACE: 11, COLOR_BUFFER_BIT: 12, DEPTH_BUFFER_BIT: 13,
    TRIANGLES: 14, UNSIGNED_BYTE: 15, OUT_OF_MEMORY: 0x0505, NO_ERROR: 0,
    createProgram: () => ({}), createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, getShaderInfoLog: () => '', attachShader() {}, deleteShader() {},
    linkProgram() {}, getProgramParameter: () => true, getProgramInfoLog: () => '', useProgram() {},
    getUniformLocation: () => ({}), createBuffer: () => ({}), deleteBuffer() {},
    bindBuffer() {}, bufferData() {}, enableVertexAttribArray() {}, vertexAttribPointer() {},
    vertexAttribDivisor() {}, enable() {}, disable() {}, viewport() {}, clear() {},
    colorMask() {}, uniform1i() {}, uniform1f() {}, uniform2f() {}, uniform3f() {},
    uniform3fv() {}, uniform4f() {}, uniform4fv() {}, drawElementsInstanced() {}, drawArrays() {},
    isContextLost: () => false, getError: () => 0,
  };
  const canvas = { width: 100, height: 100, getContext: () => mockGl, addEventListener() {} };
  const ctx2d = { save() {}, restore() {}, drawImage() {} };
  const sandbox = {
    navigator: { deviceMemory: 4 },
    document: { createElement: () => canvas },
    Float32Array, Uint8Array, Map, Math, Number, Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(prismsCode, sandbox, { filename: 'assets/prisms.js' });
  const prisms = vm.runInContext('createPrisms()', sandbox);
  const layer = { index: 0, thickness: 1, tint: [1, 1, 1] };
  const view = { w: 100, h: 100, width: 100, height: 100, x: 0, y: 0, c: 1, s: 0, t: 1, u: 0, scale: 1, lightX: 0, lightY: 0, stack: [], zoom: 1, cssScale: 1, lite: false, zooming: false, solo: -1, gap: 0, occlusion: 1 };
  const finish = { lightLeft: [1, 1, 1], lightRight: [1, 1, 1] };
  // Draw without calling warmup() first, using occlusion=1 and a transient STREAM_DRAW batch.
  prisms.draw(ctx2d, view, [{ layer, z: 0, data: new Float32Array(16), opacity: 1 }], finish);
  const stats = prisms.getMemoryStats();
  assert.equal(stats.staticBytes, 36 + 16);
  assert.equal(stats.streamBytes, 64);
  assert.equal(stats.totalBytes, 36 + 16 + 64);

  prisms.releaseAll();
  assert.equal(prisms.getMemoryStats().streamBytes, 0);
});

test('GDS-004: buildViewerDocument neutralizes HTML injection in cell names', () => {
  const appCode = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
  const match = appCode.match(/function buildViewerDocument[\s\S]*?\n\}/);
  assert.ok(match, 'buildViewerDocument should exist in app.js');

  // Verify no script tags are created from cellName text replacement
  const templateHtml = fs.readFileSync(path.join(rootDir, 'assets', 'index.html'), 'utf8');
  assert.ok(templateHtml.includes('{{TITLE}}'));
  assert.ok(match[0].includes('DOMParser'));
  assert.ok(match[0].includes('node.nodeValue = node.nodeValue.replaceAll'));
  assert.ok(match[0].includes('el.setAttribute(attr, val.replaceAll'));
  assert.ok(!match[0].includes('innerHTML'));
});

test('GDS-021: multi-segment PATH sets explicit lineJoin/miterLimit and propagates join bound factor', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib([
    ...makeCell('ACUTE', [
      // Butt-cap absolute-width multi-segment acute bend -> padFactor = 2 (PATH_MITER_LIMIT)
      ...makePath(10, 0, -100, 0, [[0, 0], [200, 0], [20, 40]]),
      // Round-cap multi-segment acute bend -> lineJoin = round, padFactor = 1
      ...makePath(11, 0, -100, 1, [[0, 0], [200, 0], [20, 40]]),
    ]),
    ...makeCell('TOP', [
      rec(10, 0),
      rec(18, 6, str('ACUTE')),
      rec(26, 1, u16([0])),
      rec(27, 5, encodeGdsReal(0.5)),
      rec(16, 3, xy([[0, 0]])),
      rec(17, 0),
    ]),
  ]);
  await vm.runInContext('parse', context)(makeFile(buf));
  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);

  assert.equal(root.absFactor.get('10/0'), 2);
  assert.equal(root.absFactor.get('11/0') || 1, 1);
  // Half-width 50 * factor 2 = 100 overhang beyond MAG=0.5 centerline [0..100] -> [-100..200]
  assert.deepEqual(Array.from(root.bounds.get('10/0')), [-100, -100, 200, 120]);
  // Round join stays at half-width 50 -> [-50..150]
  assert.deepEqual(Array.from(root.bounds.get('11/0')), [-50, -50, 150, 70]);

  // Culling viewport positioned inside miter overhang (x in [-90, -60]) must still draw the butt-cap path.
  const canvas = new context.OffscreenCanvas(30, 80);
  vm.runInContext('paint', context)(canvas.getContext('2d'), root, '10/0', 1, 0, 0, 1, 90, 40, null, 1);
  const buttStrokes = canvas.calls.filter(c => c.op === 'stroke');
  assert.equal(buttStrokes.length, 1);
  assert.equal(buttStrokes[0].lineJoin, 'miter');
  assert.equal(buttStrokes[0].miterLimit, 2);

  const canvasRound = new context.OffscreenCanvas(200, 200);
  vm.runInContext('paint', context)(canvasRound.getContext('2d'), root, '11/0', 1, 0, 0, 1, 50, 50, null, 1);
  const roundStrokes = canvasRound.calls.filter(c => c.op === 'stroke');
  assert.equal(roundStrokes.length, 1);
  assert.equal(roundStrokes[0].lineJoin, 'round');
});

test('GDS-022: enforces strict GDSII library grammar ordering and accepts valid optional header records', async () => {
  const invalidCases = [
    [
      'missing LIBNAME',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(4, 0),
      ]),
    ],
    [
      'duplicate UNITS',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(2, 6, str('TESTLIB')),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(4, 0),
      ]),
    ],
    [
      'missing UNITS before BGNSTR',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(2, 6, str('TESTLIB')),
        ...makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)),
        rec(4, 0),
      ]),
    ],
    [
      'duplicate BGNLIB',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(2, 6, str('TESTLIB')),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(4, 0),
      ]),
    ],
    [
      'missing STRNAME after BGNSTR',
      makeLib([
        rec(5, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(7, 0),
      ]),
    ],
    [
      'duplicate HEADER',
      Buffer.concat([
        rec(0, 2, u16([600])),
        rec(0, 2, u16([600])),
        rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
        rec(2, 6, str('TESTLIB')),
        rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
        rec(4, 0),
      ]),
    ],
  ];
  for (const [label, buf] of invalidCases) {
    const { context } = createWorkerHarness();
    await assert.rejects(() => vm.runInContext('parse', context)(makeFile(buf)), Error, label);
  }

  // Valid optional GENERATIONS and FORMAT records between LIBNAME and UNITS must succeed.
  const validWithOptionals = Buffer.concat([
    rec(0, 2, u16([600])),
    rec(1, 2, u16([2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0])),
    rec(2, 6, str('OPTLIB')),
    rec(36, 2, u16([3])), // GENERATIONS
    rec(37, 2, u16([0])), // FORMAT (GDSII Archive)
    rec(3, 5, Buffer.concat([encodeGdsReal(0.001), encodeGdsReal(1e-9)])),
    ...makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)),
    rec(4, 0),
  ]);
  const { context } = createWorkerHarness();
  await vm.runInContext('parse', context)(makeFile(validWithOptionals));
  assert.ok(vm.runInContext('cells.has("TOP")', context));
});

test('GDS-023: rejects aliasing of unsupported PATHTYPE values and warns explicitly', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib(makeCell('TOP', [
    ...makePath(1, 0, 20, 5, [[0, 0], [100, 0]]), // 5 must NOT alias to 1 (round)
    ...makePath(2, 0, 20, 6, [[0, 0], [100, 0]]), // 6 must NOT alias to 2 (square)
    ...makePath(3, 0, 20, 4, [[0, 0], [100, 0]]), // 4 warns custom extension
  ]));
  await vm.runInContext('parse', context)(makeFile(buf));
  const warns = [...vm.runInContext('warnings', context)];
  assert.ok(warns.some(w => w.includes('PATHTYPE (5)')));
  assert.ok(warns.some(w => w.includes('PATHTYPE (6)')));
  assert.ok(warns.some(w => w.includes('PATHTYPE 4')));

  const root = vm.runInContext('cells.get("TOP")', context);
  vm.runInContext('measure', context)(root);
  const c1 = new context.OffscreenCanvas(200, 200);
  const c2 = new context.OffscreenCanvas(200, 200);
  vm.runInContext('paint', context)(c1.getContext('2d'), root, '1/0', 1, 0, 0, 1, 50, 50, null, 1);
  vm.runInContext('paint', context)(c2.getContext('2d'), root, '2/0', 1, 0, 0, 1, 50, 50, null, 1);
  assert.equal(c1.calls.find(c => c.op === 'stroke').lineCap, 'butt');
  assert.equal(c2.calls.find(c => c.op === 'stroke').lineCap, 'butt');
});

test('GDS-024: spatial bin keys do not collide across extreme or negative coordinates', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib(makeCell('TOP', [
    ...makeRect(1, 0, -2000000000, -2000000000, -1999999000, -1999999000),
    ...makeRect(1, 0, -2000000000, 2000000000, -1999999000, 2000001000),
    ...makeRect(1, 0, 2000000000, -2000000000, 2000001000, -1999999000),
    ...makeRect(1, 0, 2000000000, 2000000000, 2000001000, 2000001000),
  ]), { metersPerDbu: 1e-3 }); // span = Math.max(1, Math.round(64/1000)) = 1
  await vm.runInContext('parse', context)(makeFile(buf));
  const group = vm.runInContext('cells.get("TOP").groups.get("1/0")', context);
  assert.equal(group.bins.size, 4);
  for (const key of group.bins.keys()) {
    assert.equal(typeof key, 'string');
    assert.ok(key.includes(','));
  }

  // Verify GeometryIndex bucket keys do not collide for coordinates >= 1536
  vm.runInContext('model = { width: 4000, height: 4000 }', context);
  const idx = vm.runInContext('new GeometryIndex(100000, 0)', context);
  idx.fillRect(0, 24, 10, 10);    // (0, 1)
  idx.fillRect(1536, 0, 10, 10);  // (64, 0) -> used to collide with (0, 1) under x + 64*y
  assert.equal(idx.groups.size, 2);
});

test('GDS-025: enforces separate WASM memory allocation ceiling independently of maxDecompressedBytes', async () => {
  const { context } = createWorkerHarness();
  const buf = makeLib(makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)));
  // Initial WASM memory is 1 page (64 KiB). Setting maxWasmBytes below a needed growth
  // while keeping maxDecompressedBytes large must fail cleanly with the WASM ceiling error.
  const padded = makeLib(makeCell('TOP', Array.from({ length: 10 }, (_, i) => makeRect(1, 0, i * 10, 0, i * 10 + 5, 5)).flat()));
  await assert.rejects(
    () => vm.runInContext('parse', context)(makeFile(padded), { maxDecompressedBytes: 1024 * 1024, maxWasmBytes: 100 }),
    /WebAssembly memory/i
  );
  assert.ok(buf.length > 0);
});

test('large 400 MB+ GDSII limits and clear maxRecords / OOM diagnostics', async () => {
  const { context } = createWorkerHarness();
  const limits = vm.runInContext('LIMITS', context);
  assert.ok(limits.maxDecompressedBytes >= 1536 * 1024 * 1024);
  assert.ok(limits.maxWasmBytes >= 2048 * 1024 * 1024);
  assert.ok(limits.maxRecords >= 150000000);
  assert.ok(limits.maxElementsPerCell >= 50000000);
  assert.ok(limits.maxTraversalVisits >= 10000000);
  assert.ok(limits.maxRenderShapes >= 25000000);

  const buf = makeLib(makeCell('TOP', makeRect(1, 0, 0, 0, 10, 10)));
  await assert.rejects(
    () => vm.runInContext('parse', context)(makeFile(buf), { maxRecords: 5 }),
    /maximum record count \(5\)/i
  );

  // Verify growMemory wraps WebAssembly.Memory.grow RangeError with a readable browser-memory message.
  const failingMemory = {
    buffer: new ArrayBuffer(65536),
    grow() { throw new RangeError('Out of memory'); },
  };
  assert.throws(
    () => vm.runInContext('growMemory', context)(failingMemory, 10 * 1024 * 1024),
    /Not enough browser memory/i
  );
});

test('GDS-030: single-pass GeometryIndex compaction drops fine then coarse tiers and reports adaptive quality', async () => {
  const { context } = createWorkerHarness();
  vm.runInContext('model = { width: 100, height: 100, origin: [0, 0], unit: 1, layers: [{ pair: "1/0" }] }', context);

  // Budget fits ~3 rects (12 floats) plus 1 small path (7 floats): 20 floats total.
  const idx = vm.runInContext('new GeometryIndex(20, 0)', context);
  idx.fillRect(0, 0, 3.0, 3.0);     // macro (4 floats)
  idx.fillRect(1, 0, 0.8, 0.8);     // coarse (4 floats)
  idx.fillRect(2, 0, 0.1, 0.1);     // fine (4 floats)
  idx.beginPath();
  idx.lineWidth = 0.05;
  idx.lineCap = 'butt';
  idx.moveTo(50, 50);
  idx.lineTo(50.1, 50);             // fine path in separate bucket (7 floats)
  idx.fill(0.05);
  assert.equal(idx.totalFloats, 19);
  assert.equal(idx.groups.size, 2);

  // Adding another fine rect exceeds 20 floats -> triggers compactTo(COARSE_SIZE) dropping fine rect + tiny path + empty bucket.
  idx.fillRect(3, 0, 1.0, 1.0);     // coarse (4 floats)
  assert.equal(idx.minSize, 0.45);
  assert.equal(idx.compactions, 1);
  assert.equal(idx.totalFloats, 12); // macro(4) + coarse(4) + coarse(4)
  assert.equal(idx.groups.size, 1);  // tiny path bucket removed

  // Adding 3 macro rects triggers compactTo(MACRO_SIZE) dropping coarse tier.
  idx.fillRect(4, 0, 3.0, 3.0);
  idx.fillRect(5, 0, 3.0, 3.0);
  idx.fillRect(6, 0, 3.0, 3.0);
  assert.equal(idx.minSize, 2.0);
  assert.equal(idx.compactions, 2);
  assert.equal(idx.totalFloats, 16); // 4 macro rects

  // Still fits inside budget? Adding two more macro rects throws TooLargeError.
  idx.fillRect(7, 0, 3.0, 3.0);
  assert.throws(() => idx.fillRect(8, 0, 3.0, 3.0), err => err.name === 'TooLargeError');

  // Verify progressive chunk release on pack()
  const packed = idx.pack();
  assert.equal(packed.geometry.minSize, 2.0);
  assert.equal(packed.geometry.macroEnd, 20);
  assert.equal(packed.geometry.coarseEnd, 20);
  assert.equal(packed.geometry.fineEnd, 20);
  assert.equal(packed.compactions, 2);
  assert.equal(idx.groups.size, 0);

  // Verify packLayerAdaptive traverses once and returns quality: 'adaptive' after in-place compaction.
  const rects = [
    ...makeRect(1, 0, 0, 0, 5000, 5000),      // macro (5.0)
    ...makeRect(1, 0, 6000, 0, 6100, 100),    // fine (0.1)
    ...makeRect(1, 0, 7000, 0, 7100, 100),    // fine (0.1)
    ...makeRect(1, 0, 8000, 0, 8100, 100),    // fine (0.1)
  ];
  const buf = makeLib(makeCell('TOP', rects));
  await vm.runInContext('parse', context)(makeFile(buf));
  vm.runInContext(`
    root = cells.get("TOP");
    measure(root);
    model = { origin: [0, 0], unit: 0.001, width: 20, height: 20, layers: [{ pair: '1/0' }] };
  `, context);
  const adapted = vm.runInContext('packLayerAdaptive("1/0", [0, 0], 0.001, 12)', context);
  assert.ok(!adapted.tooLarge);
  assert.equal(adapted.quality, 'adaptive');
  assert.ok(adapted.compactions >= 1);
  assert.ok(adapted.stats.visits > 0);
});

test('GDS-031: negotiatePrepBudget honors GPU budget without floor inflation and exhausts cleanly', async () => {
  const { context, posted } = createWorkerHarness();
  const smallGpu = vm.runInContext('negotiatePrepBudget({ budgetBytes: 400, maxLayerBufferBytes: 200 })', context);
  assert.equal(smallGpu.maxTotalFloats, Math.floor((400 * 0.9) / 4));
  assert.equal(smallGpu.maxLayerFloats, Math.floor((200 * 0.9) / 4));

  // Aggregate budget smaller than needed for 4 layers of macro rects must fall back cleanly.
  const elements = [];
  for (let l = 1; l <= 4; l++) {
    for (let i = 0; i < 6; i++) {
      elements.push(...makeRect(l, 0, i * 4000, 0, i * 4000 + 3000, 3000));
    }
  }
  const buf = makeLib(makeCell('TOP', elements));
  await vm.runInContext('parse', context)(makeFile(buf));
  vm.runInContext(`
    root = cells.get("TOP");
    measure(root);
    model = {
      origin: [0, 0],
      unit: 0.001,
      width: 30,
      height: 10,
      layers: [{ pair: '1/0' }, { pair: '2/0' }, { pair: '3/0' }, { pair: '4/0' }],
    };
  `, context);

  // 160 bytes total => 36 floats total => ~9 floats/layer, cannot hold 6 macro rects (24 floats) per layer.
  vm.runInContext('prepareIndices([0, 1, 2, 3], { budgetBytes: 160, maxLayerBufferBytes: 160 })', context);
  const fallback = posted.find(m => m.tooLarge);
  assert.ok(fallback, 'expected tooLarge fallback message');
  assert.match(fallback.reason, /budget|macro/i);
  assert.equal(posted.some(m => m.complete), false);
});

test('GDS-032: app.js stopWorkers terminates active worker and resets queue, layout.js caps prewarm retries', () => {
  const appCode = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
  const layoutCode = fs.readFileSync(path.join(rootDir, 'assets', 'layout.js'), 'utf8');

  assert.match(appCode, /function releaseWorker\(\)\s*\{[\s\S]*?tail = Promise\.resolve\(\);[\s\S]*?currentWorker\.terminate\(\);/);
  assert.match(appCode, /cancelPool = releaseWorker;/);
  assert.match(appCode, /model\.stopWorkers = \(\) => \{\s*releaseWorker\(\);\s*\};/);
  assert.match(layoutCode, /\(item\.attempts \|\| 0\) < 2/);
});

test('GDS-033 / GDS-036: prepareIndices emits structured prepProgress, enforces deadlines, and reports fidelity', async () => {
  const { context, posted } = createWorkerHarness();
  const buf = makeLib(makeCell('TOP', [
    ...makeRect(1, 0, 0, 0, 5000, 5000),
    ...makeRect(2, 0, 0, 0, 5000, 5000),
  ]));
  await vm.runInContext('parse', context)(makeFile(buf));
  vm.runInContext(`
    root = cells.get("TOP");
    measure(root);
    model = {
      origin: [0, 0],
      unit: 0.001,
      width: 10,
      height: 10,
      layers: [{ pair: '1/0' }, { pair: '2/0' }],
    };
  `, context);

  // Exact run: verifies telemetry fields and overall quality: 'exact'.
  vm.runInContext('prepareIndices([0, 1], { budgetBytes: 1048576, maxLayerBufferBytes: 1048576 })', context);
  const progressEvents = posted.filter(m => m.prepProgress).map(m => m.prepProgress);
  assert.ok(progressEvents.length >= 4);
  for (const ev of progressEvents) {
    assert.equal(typeof ev.doneLayers, 'number');
    assert.equal(ev.totalLayers, 2);
    assert.ok(ev.pair === '1/0' || ev.pair === '2/0');
    assert.ok(['traversal', 'compacting', 'packing', 'transfer', 'fallback'].includes(ev.stage));
  }
  const done = posted.find(m => m.complete);
  assert.ok(done);
  assert.equal(done.quality, 'exact');
  assert.equal(done.anyLossy, false);
  assert.equal(done.truncated, false);

  // Incomplete run via tight render shape budget (2 shapes on layer 1/0 with maxRenderShapes: 1).
  posted.length = 0;
  vm.runInContext('cells.clear();', context);
  const twoShapeBuf = makeLib(
    makeCell('TOP', [
      ...makeRect(1, 0, 0, 0, 5000, 5000),
      ...makeRect(1, 0, 6000, 0, 9000, 5000),
      ...makeRect(2, 0, 0, 0, 5000, 5000),
    ]),
  );
  await vm.runInContext('parse', context)(makeFile(twoShapeBuf));
  vm.runInContext('root = cells.get("TOP"); measure(root);', context);
  vm.runInContext('prepareIndices([0, 1], { budgetBytes: 1048576, maxLayerBufferBytes: 1048576 }, { maxRenderShapes: 1 })', context);
  const incompleteDone = posted.find(m => m.complete);
  assert.ok(incompleteDone);
  assert.equal(incompleteDone.truncated, true);
  assert.equal(incompleteDone.quality, 'incomplete');

  // Deadline exceeded run via maxTotalMs: 0.
  posted.length = 0;
  vm.runInContext('prepareIndices([0, 1], { budgetBytes: 1048576, maxLayerBufferBytes: 1048576 }, { maxTotalMs: 0 })', context);
  const timedOut = posted.find(m => m.tooLarge);
  assert.ok(timedOut);
  assert.match(timedOut.reason, /time budget/i);
  const fallbackProgress = posted.find(m => m.prepProgress?.stage === 'fallback')?.prepProgress;
  assert.ok(fallbackProgress);
  assert.equal(fallbackProgress.quality, 'fallback');
});

test('4K screenshot feature supports assembled, exploded, and combined export without mutating viewer state', () => {
  const indexHtml = fs.readFileSync(path.join(rootDir, 'assets', 'index.html'), 'utf8');
  const dieJs = fs.readFileSync(path.join(rootDir, 'assets', 'die.js'), 'utf8');
  const dieCss = fs.readFileSync(path.join(rootDir, 'assets', 'die.css'), 'utf8');
  const layoutJs = fs.readFileSync(path.join(rootDir, 'assets', 'layout.js'), 'utf8');

  // Toolbar button and popover controls
  assert.match(indexHtml, /data-action="screenshot"/);
  assert.match(indexHtml, /id="die-capture"/);
  assert.match(indexHtml, /value="assembled"/);
  assert.match(indexHtml, /value="exploded"/);
  assert.match(indexHtml, /value="both"/);
  assert.match(indexHtml, /name="capture-bg"/);
  assert.match(indexHtml, /name="capture-label"/);

  // Exact 4K dimensions, auto-unhide guard, theme/brightness parity, and cleanup
  assert.match(dieJs, /const CAPTURE_W = 3840;/);
  assert.match(dieJs, /const CAPTURE_H = 2160;/);
  assert.match(dieJs, /:not\(#die-capture\)/);
  assert.match(dieJs, /const reflectCam = \{ angle: cam\.angle, tilt: cam\.tilt, highQuality: true \};/);
  assert.match(dieJs, /exporting: true/);
  assert.match(dieJs, /outCtx\.filter = 'brightness\('/);
  assert.match(dieJs, /URL\.revokeObjectURL\(url\)/);
  assert.match(dieJs, /sceneCanvas\.width = sceneCanvas\.height = 0;/);
  assert.match(dieJs, /captureMode === 'both' \? \['assembled', 'exploded'\] : \[captureMode\]/);

  // layout.js export path avoids mutating interactive state and bypasses 256px bareFilmCache
  assert.match(layoutJs, /const exporting = !!v\.exporting;/);
  assert.match(layoutJs, /if \(!exporting\) \{\s*queue = \[\.\.\.missing\.keys\(\)\]/);
  assert.match(layoutJs, /if \(v\.exporting\) \{\s*ctx\.save\(\);\s*transform\(ctx, v, z\);\s*paintFilmBase\(ctx, v, layer\);/);

  // Settings bar cleared to avoid overlapping new toolbar button
  assert.match(dieCss, /\.die-settings\s*\{[^}]*right:\s*268px;/);
  assert.match(dieCss, /#die-capture\s*\{/);
});


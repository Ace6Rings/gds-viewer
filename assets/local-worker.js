// Keep one copy of the coordinates, indexed by cell and layer/datatype.
const cells = new Map(), referenced = new Set(), warnings = new Set();
const LIMITS = {
  maxDecompressedBytes: 1536 * 1024 * 1024, // 1.5 GiB
  maxWasmBytes: 2048 * 1024 * 1024,         // 2 GiB
  maxRecords: 150000000,
  maxHierarchyDepth: 128,
  maxArrayInstances: 1000000,
  maxElementsPerCell: 50000000,
  maxTraversalVisits: 10000000,
  maxRenderShapes: 25000000,
  maxExpandedWarning: 25000000,
};
const SUPPORTED_PATHTYPES = new Set([0, 1, 2]);
const PATH_MITER_LIMIT = 2;
const LIB_PRE_NAME_RECORDS = new Set([51, 52, 53]); // LIBDIRSIZE, SRFNAME, LIBSECUR
const LIB_HEADER_OPTIONAL_RECORDS = new Set([31, 32, 35, 36, 37, 38, 39]); // REFLIBS..ENDMASKS
const PARSER_STATE = {
  START: 0,
  EXPECT_BGNLIB: 1,
  EXPECT_LIBNAME: 2,
  LIB_HEADER: 3,
  LIB_BODY: 4,
  EXPECT_STRNAME: 5,
  STRUCT_BODY: 6,
  ELEMENT: 7,
};
const EXPECTED_DATA_TYPES = new Map([
  [0, 2],   // HEADER
  [1, 2],   // BGNLIB
  [2, 6],   // LIBNAME
  [3, 5],   // UNITS
  [4, 0],   // ENDLIB
  [5, 2],   // BGNSTR
  [6, 6],   // STRNAME
  [7, 0],   // ENDSTR
  [8, 0],   // BOUNDARY
  [9, 0],   // PATH
  [10, 0],  // SREF
  [11, 0],  // AREF
  [12, 0],  // TEXT
  [13, 2],  // LAYER
  [14, 2],  // DATATYPE
  [15, 3],  // WIDTH
  [16, 3],  // XY
  [17, 0],  // ENDEL
  [18, 6],  // SNAME
  [19, 2],  // COLROW
  [20, 0],  // TEXTNODE
  [21, 0],  // NODE
  [22, 2],  // TEXTTYPE
  [23, 1],  // PRESENTATION
  [25, 6],  // STRING
  [26, 1],  // STRANS
  [27, 5],  // MAG
  [28, 5],  // ANGLE
  [33, 2],  // PATHTYPE
  [34, 2],  // NODETYPE
  [43, 2],  // PROPATTR
  [44, 6],  // PROPVALUE
  [45, 0],  // BOX
  [46, 2],  // BOXTYPE
  [47, 3],  // PLEX
  [48, 3],  // BGNEXTN
  [49, 3],  // ENDEXTN
]);
const ZERO_DATA_TYPES = new Set([4, 7, 8, 9, 10, 11, 12, 17, 20, 21, 45]);
function createBudget(customLimits) {
  return {
    visits: 0,
    maxVisits: customLimits?.maxTraversalVisits ?? LIMITS.maxTraversalVisits,
    shapes: 0,
    maxShapes: customLimits?.maxRenderShapes ?? LIMITS.maxRenderShapes,
    deadlineMs: customLimits?.deadlineMs ?? 0,
    nextBeatMs: customLimits?.onHeartbeat ? Date.now() + (customLimits.beatIntervalMs ?? 250) : 0,
    beatIntervalMs: customLimits?.beatIntervalMs ?? 250,
    onHeartbeat: customLimits?.onHeartbeat ?? null,
    truncated: false,
    timedOut: false,
  };
}
function checkBudgetHeartbeat(budget) {
  if (!budget.deadlineMs && !budget.onHeartbeat) return false;
  const now = Date.now();
  if (budget.deadlineMs && now >= budget.deadlineMs) {
    budget.timedOut = true;
    budget.truncated = true;
    return true;
  }
  if (budget.onHeartbeat && now >= budget.nextBeatMs) {
    budget.nextBeatMs = now + budget.beatIntervalMs;
    budget.onHeartbeat(budget, now);
  }
  return false;
}
function normalizePreset(entry) {
  if (Array.isArray(entry)) {
    const [layer, datatype, name, role] = entry;
    return { layer, datatype, name, role };
  }
  return { layer: entry.layer, datatype: entry.datatype, name: entry.name, role: entry.role };
}
function normalizeRow(entry) {
  if (Array.isArray(entry)) {
    const [layer, datatype, name, role, enabled] = entry;
    return { layer, datatype, name, role, enabled: !!enabled };
  }
  return {
    layer: entry.layer,
    datatype: entry.datatype,
    name: entry.name,
    role: entry.role,
    enabled: !!entry.enabled,
  };
}
let data, dbu, root, model, rngState = 1;
const empty = () => [Infinity,Infinity,-Infinity,-Infinity];
function seedRng(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  rngState = (h >>> 0) || 1;
}
function nextRand() {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function include(box,x,y,r=x,t=y) {
  if(x<box[0]) box[0]=x;
  if(y<box[1]) box[1]=y;
  if(r>box[2]) box[2]=r;
  if(t>box[3]) box[3]=t;
}
function real(p) {
  let mantissa=0;
  for(let j=1;j<8;j++) mantissa=mantissa*256+data.getUint8(p+j);
  if (mantissa === 0) return 0;
  const head=data.getUint8(p);
  return (head&128?-1:1)*mantissa*16**((head&127)-78);
}
const int = p => data.getInt32(p,true);
function growMemory(memory, neededBytes, maxBytes = LIMITS.maxWasmBytes) {
  if (neededBytes > maxBytes) {
    throw Error('WebAssembly memory request exceeds the ' + Math.round(maxBytes / 1048576) + ' MiB ceiling.');
  }
  const curBytes = memory.buffer.byteLength;
  const extra = neededBytes - curBytes;
  if (extra <= 0) return;
  const minPages = Math.ceil(extra / 65536);
  const curPages = curBytes >>> 16;
  const maxPages = Math.floor(maxBytes / 65536);
  const headroom = maxPages - curPages;
  if (minPages > headroom) {
    throw Error('WebAssembly memory request exceeds the ' + Math.round(maxBytes / 1048576) + ' MiB ceiling.');
  }
  // Grow exponentially while capping single jumps at 256 MiB and never exceeding maxPages.
  const doublePages = Math.min(Math.max(curPages, 256), 4096);
  const targetPages = Math.min(headroom, Math.max(minPages, doublePages));
  try {
    memory.grow(targetPages);
  } catch {
    try {
      memory.grow(Math.min(headroom, Math.max(minPages, 64)));
    } catch {
      throw Error('Not enough browser memory to allocate ' + Math.ceil(neededBytes / 1048576) + ' MiB for this GDSII file.');
    }
  }
}
function pushShape(bin, start, end, width, cap) {
  let used = bin.used;
  let arr = bin.shapes;
  if (used + 4 > arr.length) {
    const next = new Uint32Array(arr.length * 2);
    next.set(arr);
    bin.shapes = arr = next;
  }
  arr[used] = start;
  arr[used + 1] = end;
  arr[used + 2] = width;
  arr[used + 3] = cap;
  bin.used = used + 4;
}
function buildGrid(items, getBox) {
  const count = items.length;
  if (count <= 64) return null;
  const bounds = empty();
  for (let i = 0; i < count; i++) {
    const b = getBox(items[i]);
    include(bounds, b[0], b[1], b[2], b[3]);
  }
  const spanX = bounds[2] - bounds[0];
  const spanY = bounds[3] - bounds[1];
  if (!(spanX > 0 || spanY > 0)) return null;
  const dim = Math.min(64, Math.max(4, Math.ceil(Math.sqrt(count / 16))));
  const invX = spanX > 0 ? dim / spanX : 0;
  const invY = spanY > 0 ? dim / spanY : 0;
  const buckets = new Map();
  // Assign every item to exactly one coarse cell by its center, while storing
  // the exact union bounding box of all members so spanning shapes are never missed.
  for (let i = 0; i < count; i++) {
    const item = items[i];
    const b = getBox(item);
    const cx = Math.min(dim - 1, Math.max(0, Math.floor(((b[0] + b[2]) * 0.5 - bounds[0]) * invX)));
    const cy = Math.min(dim - 1, Math.max(0, Math.floor(((b[1] + b[3]) * 0.5 - bounds[1]) * invY)));
    const id = cy * dim + cx;
    let bucket = buckets.get(id);
    if (!bucket) buckets.set(id, bucket = { box: empty(), items: [] });
    include(bucket.box, b[0], b[1], b[2], b[3]);
    bucket.items.push(item);
  }
  return [...buckets.values()];
}
function refWorldBox(ref, childBox) {
  const [i, j, k, m] = ref.m;
  const sdx = ref.dx * (ref.cols - 1), sdy = ref.dy * (ref.cols - 1);
  const sex = ref.ex * (ref.rows - 1), sey = ref.ey * (ref.rows - 1);
  const al = childBox[0] * i + childBox[1] * k, ar = childBox[2] * i + childBox[3] * k;
  const al2 = childBox[0] * i + childBox[3] * k, ar2 = childBox[2] * i + childBox[1] * k;
  const bl = childBox[0] * j + childBox[1] * m, br = childBox[2] * j + childBox[3] * m;
  const bl2 = childBox[0] * j + childBox[3] * m, br2 = childBox[2] * j + childBox[1] * m;
  return [
    ref.x + Math.min(al, ar, al2, ar2) + Math.min(0, sdx) + Math.min(0, sex),
    ref.y + Math.min(bl, br, bl2, br2) + Math.min(0, sdy) + Math.min(0, sey),
    ref.x + Math.max(al, ar, al2, ar2) + Math.max(0, sdx) + Math.max(0, sex),
    ref.y + Math.max(bl, br, bl2, br2) + Math.max(0, sdy) + Math.max(0, sey),
  ];
}
async function parse(file, customLimits, onProgress) {
  cells.clear();
  referenced.clear();
  warnings.clear();
  dbu = 0;
  const lim = customLimits ? { ...LIMITS, ...customLimits } : LIMITS;
  const wasm=await WebAssembly.instantiate(self.coords ?? await (await fetch('coords.wasm')).arrayBuffer());
  const {memory,xy}=wasm.instance.exports;
  const headBytes = await file.slice(0, 2).arrayBuffer();
  if (headBytes.byteLength < 2) throw Error('Choose a valid GDSII file.');
  const gzip=new DataView(headBytes).getUint16(0)===0x1f8b;
  if (!gzip && file.size > lim.maxDecompressedBytes) {
    throw Error('GDSII file exceeds the maximum allowed size (' + Math.round(lim.maxDecompressedBytes / 1048576) + ' MiB).');
  }
  // Pre-size WASM linear memory once for uncompressed GDSII files.
  if (!gzip && file.size > 0) {
    growMemory(memory, file.size, lim.maxWasmBytes);
  }
  const stream=gzip ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
  let length=0;
  let nextReadReport = 32 * 1024 * 1024;
  let bytes=new Uint8Array(memory.buffer);
  for await(const chunk of stream) {
    if (length + chunk.length > lim.maxDecompressedBytes) {
      throw Error('Decompressed GDSII data exceeds the ' + Math.round(lim.maxDecompressedBytes / 1048576) + ' MiB limit.');
    }
    if (length + chunk.length > memory.buffer.byteLength) {
      growMemory(memory, length + chunk.length, lim.maxWasmBytes);
      bytes = new Uint8Array(memory.buffer);
    }
    bytes.set(chunk, length);
    length+=chunk.length;
    if (onProgress && length >= nextReadReport) {
      const pct = !gzip && file.size > 0 ? Math.min(45, Math.round((length / file.size) * 45)) : null;
      onProgress('Reading GDSII locally · ' + Math.round(length / 1048576) + ' MiB…', pct);
      nextReadReport = length + 32 * 1024 * 1024;
    }
  }
  if (length < 4) throw Error('Choose a valid GDSII file.');
  data=new DataView(memory.buffer,0,length);
  const decoder=new TextDecoder();
  let cell, kind = 0, layer = 0, datatype = 0, width = 0, cap = 0, angle = 0, mag = 1, flip = 0;
  let sname = '', cols = 1, rows = 1, start = 0, end = 0, xyBox = null;
  let hasXY = false, hasLayer = false, hasDatatype = false, hasSname = false, hasColrow = false;
  let recordCount = 0;
  let state = PARSER_STATE.START;
  function resetElement() {
    kind = 0;
    width = 0;
    cap = 0;
    angle = 0;
    datatype = 0;
    layer = 0;
    flip = 0;
    start = 0;
    end = 0;
    xyBox = null;
    sname = '';
    mag = 1;
    cols = 1;
    rows = 1;
    hasXY = false;
    hasLayer = false;
    hasDatatype = false;
    hasSname = false;
    hasColrow = false;
  }
  function expectLen(n, expected, label) {
    if (n !== expected) throw Error('Invalid ' + label + ' record length.');
  }
  const progressStride = 4000000;
  for(let p=0;p+4<=length;) {
    if (++recordCount > lim.maxRecords) {
      throw Error('GDSII file exceeds maximum record count (' + lim.maxRecords.toLocaleString() + ').');
    }
    if (onProgress && recordCount % progressStride === 0) {
      const pct = Math.min(99, 45 + Math.round((p / length) * 55));
      onProgress('Parsing GDSII · ' + Math.round(recordCount / 1000000) + 'M records…', pct);
    }
    const n=data.getUint16(p), type=data.getUint8(p+2), recDataType=data.getUint8(p+3), a=p+4;
    if(n<4 || n%2 || p+n>length || (!p && type!==0)) throw Error('Choose a valid GDSII file. OASIS is not supported in the browser viewer.');
    const expectedType = EXPECTED_DATA_TYPES.get(type);
    if (expectedType !== undefined && recDataType !== expectedType) {
      throw Error('Invalid GDSII data type (' + recDataType + ') for record ' + type + '; expected ' + expectedType + '.');
    }
    if (ZERO_DATA_TYPES.has(type) && n !== 4) {
      throw Error('Invalid non-empty payload for GDSII record ' + type + '.');
    }
    if (state === PARSER_STATE.START) {
      if (type !== 0) throw Error('GDSII file must start with HEADER.');
      expectLen(n, 6, 'HEADER');
      state = PARSER_STATE.EXPECT_BGNLIB;
      p += n;
      continue;
    }
    if (type === 0) throw Error('Duplicate HEADER record.');
    if (state === PARSER_STATE.EXPECT_BGNLIB && type !== 1) {
      throw Error('Expected BGNLIB record after HEADER.');
    }
    if (state === PARSER_STATE.EXPECT_LIBNAME && type !== 2 && !LIB_PRE_NAME_RECORDS.has(type)) {
      throw Error('Expected LIBNAME record in GDSII library header.');
    }
    if (state === PARSER_STATE.LIB_HEADER && type !== 3 && !LIB_HEADER_OPTIONAL_RECORDS.has(type)) {
      throw Error('Expected UNITS record before structure definitions.');
    }
    if (state === PARSER_STATE.EXPECT_STRNAME && type !== 6) {
      throw Error('Expected STRNAME record immediately after BGNSTR.');
    }
    switch(type) {
      case 1: // BGNLIB
        if (state !== PARSER_STATE.EXPECT_BGNLIB) throw Error('Unexpected or duplicate BGNLIB record.');
        expectLen(n, 28, 'BGNLIB');
        state = PARSER_STATE.EXPECT_LIBNAME;
        break;
      case 2: // LIBNAME
        if (state !== PARSER_STATE.EXPECT_LIBNAME) throw Error('Unexpected or duplicate LIBNAME record.');
        if (n <= 4) throw Error('Empty library name in GDSII record.');
        state = PARSER_STATE.LIB_HEADER;
        break;
      case 3: { // UNITS
        if (state !== PARSER_STATE.LIB_HEADER) throw Error('Unexpected or duplicate UNITS record.');
        expectLen(n, 20, 'UNITS');
        const userUnits = real(a);
        const metersPerDbu = real(a+8);
        if (!Number.isFinite(userUnits) || !Number.isFinite(metersPerDbu) || !(metersPerDbu > 0)) {
          throw Error('Invalid GDSII database units.');
        }
        dbu = metersPerDbu * 1e6;
        state = PARSER_STATE.LIB_BODY;
        break;
      }
      case 4: // ENDLIB
        if (state !== PARSER_STATE.LIB_BODY) {
          if (cell) throw Error('Unclosed structure before ENDLIB.');
          if (kind) throw Error('Unclosed element before ENDLIB.');
          throw Error('Incomplete GDSII library header or units before ENDLIB.');
        }
        if (!(dbu > 0)) throw Error('Incomplete GDSII library header or units.');
        return;
      case 5: // BGNSTR
        if (state !== PARSER_STATE.LIB_BODY) throw Error('Unexpected BGNSTR record.');
        if (n < 28) throw Error('Invalid BGNSTR record length.');
        state = PARSER_STATE.EXPECT_STRNAME;
        break;
      case 6: { // STRNAME
        if (state !== PARSER_STATE.EXPECT_STRNAME) throw Error('Unexpected STRNAME record.');
        if (n <= 4) throw Error('Empty cell name in GDSII record.');
        const strName = decoder.decode(new Uint8Array(memory.buffer,a,n-4)).replace(/\0+$/,'');
        if (!strName) throw Error('Empty cell name in GDSII record.');
        if (cells.has(strName)) throw Error('Duplicate GDSII cell definition: ' + strName);
        cell = {
          name: strName,
          groups: new Map(),
          refs: [],
          bounds: new Map(),
          coreBounds: new Map(),
          absHalf: new Map(),
          absSquare: new Map(),
          absFactor: new Map(),
          absAll: 0,
          absSquareAll: false,
          absFactorAll: 1,
          coreAllBounds: empty(),
          allBounds: empty(),
          refsGrid: null,
          elementCount: 0,
          maxSubtreeDepth: 0,
          instanceCount: 1,
        };
        cells.set(strName, cell);
        state = PARSER_STATE.STRUCT_BODY;
        break;
      }
      case 18: // SNAME
        if (kind !== 10 && kind !== 11 && kind !== 12) {
          throw Error('Unexpected SNAME outside reference or text element.');
        }
        if (n <= 4) throw Error('Empty cell name in GDSII record.');
        sname = decoder.decode(new Uint8Array(memory.buffer,a,n-4)).replace(/\0+$/,'');
        if (!sname) throw Error('Empty cell name in GDSII record.');
        hasSname = true;
        break;
      case 7: // ENDSTR
        if (state !== PARSER_STATE.STRUCT_BODY) {
          if (kind) throw Error('Unclosed element before ENDSTR.');
          throw Error('Unexpected ENDSTR outside structure.');
        }
        cell = null;
        state = PARSER_STATE.LIB_BODY;
        break;
      case 8: case 9: case 10: case 11: case 12: case 20: case 21: case 45:
        if (state !== PARSER_STATE.STRUCT_BODY) {
          if (kind) throw Error('Nested element record before ENDEL.');
          throw Error('Element record outside structure.');
        }
        if (++cell.elementCount > lim.maxElementsPerCell) {
          throw Error('Cell "' + cell.name + '" exceeds maximum element count (' + lim.maxElementsPerCell + ').');
        }
        resetElement();
        kind = type;
        state = PARSER_STATE.ELEMENT;
        break;
      case 13:
        if (!kind) throw Error('Unexpected LAYER record outside element.');
        if (kind === 10 || kind === 11) throw Error('Unexpected LAYER record inside reference element.');
        expectLen(n, 6, 'LAYER');
        layer = data.getUint16(a);
        hasLayer = true;
        break;
      case 14: case 46:
        if (!kind) throw Error('Unexpected DATATYPE/BOXTYPE record outside element.');
        if (kind === 10 || kind === 11) throw Error('Unexpected DATATYPE/BOXTYPE record inside reference element.');
        expectLen(n, 6, 'DATATYPE');
        datatype = data.getUint16(a);
        hasDatatype = true;
        break;
      case 15:
        if (!kind) throw Error('Unexpected WIDTH record outside element.');
        if (kind === 10 || kind === 11) throw Error('Unexpected WIDTH record inside reference element.');
        expectLen(n, 8, 'WIDTH');
        // Preserve signed width: negative WIDTH denotes absolute width invariant under MAG.
        width = data.getInt32(a);
        break;
      case 19:
        if (kind !== 11) throw Error('Unexpected COLROW record outside AREF element.');
        expectLen(n, 8, 'COLROW');
        cols = data.getUint16(a); rows = data.getUint16(a+2);
        if (cols < 1 || rows < 1) throw Error('Invalid array dimensions (cols/rows must be positive).');
        if (cols * rows > lim.maxArrayInstances) throw Error('Array reference exceeds maximum instance count.');
        hasColrow = true;
        break;
      case 26: { // STRANS
        if (!kind) throw Error('Unexpected STRANS record outside element.');
        if (kind !== 10 && kind !== 11 && kind !== 12) throw Error('Unexpected STRANS outside reference or text element.');
        expectLen(n, 6, 'STRANS');
        const flags=data.getUint16(a);
        flip=flags&0x8000;
        if (flags & 0x0004) warnings.add('Absolute magnification flag (STRANS bit 13) is not fully supported.');
        if (flags & 0x0002) warnings.add('Absolute angle flag (STRANS bit 14) is not fully supported.');
        break;
      }
      case 27:
        if (!kind) throw Error('Unexpected MAG record outside element.');
        if (kind !== 10 && kind !== 11 && kind !== 12) throw Error('Unexpected MAG outside reference or text element.');
        expectLen(n, 12, 'MAG');
        mag=real(a);
        if (!Number.isFinite(mag) || !(mag > 0)) throw Error('Invalid MAG value in reference.');
        break;
      case 28:
        if (!kind) throw Error('Unexpected ANGLE record outside element.');
        if (kind !== 10 && kind !== 11 && kind !== 12) throw Error('Unexpected ANGLE outside reference or text element.');
        expectLen(n, 12, 'ANGLE');
        angle=real(a)*Math.PI/180;
        if (!Number.isFinite(angle)) throw Error('Invalid ANGLE value in reference.');
        break;
      case 33:
        if (!kind) throw Error('Unexpected PATHTYPE record outside element.');
        if (kind !== 9 && kind !== 12) throw Error('Unexpected PATHTYPE outside PATH or TEXT element.');
        expectLen(n, 6, 'PATHTYPE');
        cap=data.getUint16(a);
        if (cap === 4) {
          warnings.add('Custom path extension (PATHTYPE 4) is rendered with butt caps.');
        } else if (!SUPPORTED_PATHTYPES.has(cap)) {
          warnings.add('Unsupported PATHTYPE (' + cap + ') is rendered with butt caps.');
        }
        break;
      case 16: // XY
        if (!kind) throw Error('Unexpected XY record outside element.');
        if(n<12 || (n-4)%8) throw Error('Invalid GDS coordinates.');
        start=a; end=p+n; hasXY=true;
        if(kind===10 || kind===11) {
          if(kind===10 && n!==12) throw Error('Invalid SREF coordinate count.');
          if(kind===11 && n!==28) throw Error('Invalid array reference.');
          xy(start,end);
        } else if(kind===8 || kind===9 || kind===45) {
          if(kind===8 && n<36) throw Error('BOUNDARY requires at least 4 coordinate pairs.');
          if(kind===9 && n<20) throw Error('PATH requires at least 2 coordinate pairs.');
          if(kind===45 && n!==44) throw Error('BOX requires exactly 5 coordinate pairs.');
          xyBox = xy(start,end);
          if ((kind === 8 || kind === 45) && (int(start) !== int(end - 8) || int(start + 4) !== int(end - 4))) {
            throw Error((kind === 8 ? 'BOUNDARY' : 'BOX') + ' polygon is not closed.');
          }
        }
        break;
      case 17: // ENDEL
        if (!kind) throw Error('Unexpected ENDEL outside element.');
        if (kind===10 || kind===11) {
          if (!hasSname || !hasXY) throw Error('Reference element missing SNAME or XY record.');
          if (kind === 11 && !hasColrow) throw Error('AREF element missing COLROW record.');
          const x=int(start), y=int(start+4), array=kind===11;
          const c=mag*Math.cos(angle), s=mag*Math.sin(angle);
          cell.refs.push({name:sname,x,y,cols,rows,mag,m:[c,s,flip?s:-s,flip?-c:c],
            dx:array?(int(start+8)-x)/cols:0,dy:array?(int(start+12)-y)/cols:0,
            ex:array?(int(start+16)-x)/rows:0,ey:array?(int(start+20)-y)/rows:0,
            worldBox:null,absAll:0,absSquareAll:false});
          referenced.add(sname);
        } else if (kind===8 || kind===9 || kind===45) {
          if (!hasLayer) throw Error('Geometry element missing LAYER record.');
          if (!hasXY || !xyBox) throw Error('Geometry element missing XY record.');
          if (!hasDatatype) warnings.add('Element missing DATATYPE/BOXTYPE record; defaulting to 0.');
          if (!(dbu > 0)) throw Error('UNITS record must appear before geometry elements.');
          const key=layer+'/'+datatype;
          let group=cell.groups.get(key);
          if(!group) {
            group={box:empty(),coreBox:empty(),bins:new Map(),grid:null,maxAbsHalfWidth:0,hasAbsSquareCap:false,maxAbsPadFactor:1};
            cell.groups.set(key,group);
          }
          const [l,b,r,t]=xyBox, absW=Math.abs(width), pad=absW/2;
          const isAbsWidth = kind===9 && width < 0;
          const pathtype = SUPPORTED_PATHTYPES.has(cap) ? cap : 0;
          const hasJoin = kind===9 && (end - start) > 16;
          // Square caps (PATHTYPE 2) protrude up to sqrt(2) * halfWidth under rotation;
          // miter joins on multi-segment butt/square paths are clamped to PATH_MITER_LIMIT.
          let padFactor = 1;
          if (kind===9 && pathtype !== 1) {
            if (pathtype === 2) padFactor = Math.SQRT2;
            if (hasJoin && PATH_MITER_LIMIT > padFactor) padFactor = PATH_MITER_LIMIT;
          }
          const padBound = pad * padFactor;
          const relPad = isAbsWidth ? 0 : padBound;
          if (isAbsWidth && pad > group.maxAbsHalfWidth) group.maxAbsHalfWidth = pad;
          if (isAbsWidth && pathtype === 2) group.hasAbsSquareCap = true;
          if (isAbsWidth && padFactor > group.maxAbsPadFactor) group.maxAbsPadFactor = padFactor;
          include(group.coreBox,l-relPad,b-relPad,r+relPad,t+relPad);
          include(group.box,l-padBound,b-padBound,r+padBound,t+padBound);
          // Group nearby records so a zoom only revisits intersecting bins.
          // Use tuple string keys so extreme/negative coordinates never collide.
          const span=Math.max(1,Math.round(64/dbu));
          const id=Math.floor(l/span)+','+Math.floor(b/span);
          let bin=group.bins.get(id);
          if(!bin) group.bins.set(id,bin={box:empty(),shapes:new Uint32Array(64),used:0,maxAbsHalfWidth:0,hasAbsSquareCap:false,maxAbsPadFactor:1});
          include(bin.box,l-padBound,b-padBound,r+padBound,t+padBound);
          if (isAbsWidth && pad > bin.maxAbsHalfWidth) bin.maxAbsHalfWidth = pad;
          if (isAbsWidth && pathtype === 2) bin.hasAbsSquareCap = true;
          if (isAbsWidth && padFactor > bin.maxAbsPadFactor) bin.maxAbsPadFactor = padFactor;
          // Pack absWidth flag in bit 2 of cap so Uint32Array stays compact.
          const packedCap = kind===9 ? (pathtype | (isAbsWidth ? 4 : 0)) : 0;
          pushShape(bin,start,end,kind===9?absW:0,packedCap);
        }
        resetElement();
        state = PARSER_STATE.STRUCT_BODY;
        break;
    }
    p+=n;
  }
  throw Error('Incomplete GDSII file.');
}
function measure(cell, depth = 0, maxDepth = LIMITS.maxHierarchyDepth) {
  if(!cell || cell.busy) throw Error('Missing or circular cell reference.');
  if(depth > maxDepth) throw Error('Cell hierarchy exceeds maximum depth (' + maxDepth + ').');
  if(cell.done) {
    if (depth + cell.maxSubtreeDepth > maxDepth) {
      throw Error('Cell hierarchy exceeds maximum depth (' + maxDepth + ').');
    }
    return cell.maxSubtreeDepth;
  }
  cell.busy=true;
  let maxSub = 0;
  let instanceCount = 1;
  for(const [key,g] of cell.groups) {
    cell.coreBounds.set(key,g.coreBox.slice());
    include(cell.coreAllBounds, g.coreBox[0], g.coreBox[1], g.coreBox[2], g.coreBox[3]);
    if (g.maxAbsHalfWidth > 0) {
      cell.absHalf.set(key, Math.max(cell.absHalf.get(key) || 0, g.maxAbsHalfWidth));
      if (g.maxAbsHalfWidth > cell.absAll) cell.absAll = g.maxAbsHalfWidth;
    }
    if (g.hasAbsSquareCap) {
      cell.absSquare.set(key, true);
      cell.absSquareAll = true;
    }
    if (g.maxAbsPadFactor > 1) {
      cell.absFactor.set(key, Math.max(cell.absFactor.get(key) || 1, g.maxAbsPadFactor));
      if (g.maxAbsPadFactor > cell.absFactorAll) cell.absFactorAll = g.maxAbsPadFactor;
    }
    // Trim oversized trailing capacity and build a coarse spatial index for dense groups.
    const bins = [...g.bins.values()];
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i];
      if (bin.shapes.length > 64 && bin.used * 2 < bin.shapes.length) {
        bin.shapes = bin.shapes.slice(0, bin.used);
      }
    }
    g.binList = bins;
    g.grid = buildGrid(bins, b => b.box);
    g.bins = null;
  }
  for(const ref of cell.refs) {
    const child=cells.get(ref.name);
    const childSub = measure(child, depth + 1, maxDepth);
    if (childSub + 1 > maxSub) maxSub = childSub + 1;
    const expanded = ref.cols * ref.rows * child.instanceCount;
    instanceCount = Math.min(Number.MAX_SAFE_INTEGER, instanceCount + expanded);
    const [a,b,c,d]=ref.m;
    const dx=ref.dx*(ref.cols-1),dy=ref.dy*(ref.cols-1);
    const ex=ref.ex*(ref.rows-1),ey=ref.ey*(ref.rows-1);
    // Transform magnification-dependent core bounds only; absolute PATH half-widths
    // remain invariant under MAG and are propagated separately per layer.
    for(const [key,box] of child.coreBounds) {
      let out=cell.coreBounds.get(key);
      if(!out) cell.coreBounds.set(key,out=empty());
      for(const x of [box[0],box[2]]) for(const y of [box[1],box[3]]) {
        const u=ref.x+a*x+c*y,v=ref.y+b*x+d*y;
        include(out,u+Math.min(0,dx)+Math.min(0,ex),v+Math.min(0,dy)+Math.min(0,ey),
          u+Math.max(0,dx)+Math.max(0,ex),v+Math.max(0,dy)+Math.max(0,ey));
      }
    }
    for(const [key,absW] of child.absHalf) {
      const prev = cell.absHalf.get(key) || 0;
      if (absW > prev) cell.absHalf.set(key, absW);
    }
    for(const [key,sq] of child.absSquare) {
      if (sq) cell.absSquare.set(key, true);
    }
    for(const [key,factor] of child.absFactor) {
      if (factor > (cell.absFactor.get(key) || 1)) cell.absFactor.set(key, factor);
    }
    if (child.absAll > cell.absAll) cell.absAll = child.absAll;
    if (child.absSquareAll) cell.absSquareAll = true;
    if (child.absFactorAll > cell.absFactorAll) cell.absFactorAll = child.absFactorAll;
    ref.absAll = child.absAll;
    ref.absSquareAll = child.absSquareAll;
    ref.absFactorAll = child.absFactorAll;
    if (child.coreAllBounds[0] <= child.coreAllBounds[2]) {
      const rawWorld = refWorldBox(ref, child.coreAllBounds);
      const pad = child.absAll * (child.absFactorAll || 1);
      ref.worldBox = [rawWorld[0] - pad, rawWorld[1] - pad, rawWorld[2] + pad, rawWorld[3] + pad];
      include(cell.coreAllBounds, rawWorld[0], rawWorld[1], rawWorld[2], rawWorld[3]);
    }
  }
  for (const [key, core] of cell.coreBounds) {
    const pad = (cell.absHalf.get(key) || 0) * (cell.absFactor.get(key) || 1);
    cell.bounds.set(key, [core[0] - pad, core[1] - pad, core[2] + pad, core[3] + pad]);
  }
  if (cell.coreAllBounds[0] <= cell.coreAllBounds[2]) {
    const pad = cell.absAll * (cell.absFactorAll || 1);
    cell.allBounds = [
      cell.coreAllBounds[0] - pad,
      cell.coreAllBounds[1] - pad,
      cell.coreAllBounds[2] + pad,
      cell.coreAllBounds[3] + pad,
    ];
  }
  if (cell.refs.length > 64) {
    const boundedRefs = cell.refs.filter(r => r.worldBox);
    cell.refsGrid = buildGrid(boundedRefs, r => r.worldBox);
  }
  cell.maxSubtreeDepth = maxSub;
  cell.instanceCount = instanceCount;
  if (depth === 0 && instanceCount > LIMITS.maxExpandedWarning) {
    warnings.add('Layout expands to ' + instanceCount.toLocaleString() + ' instances; viewport previews may be truncated.');
  }
  cell.busy=false; cell.done=true;
  return maxSub;
}

// A bounded rectangle sample is resident in the viewer before the first
// wheel event. Sample across the entire hierarchy, even on very dense dies.
let sample, seen;
function paintShapes(ctx, bin, cw, ch, ortho, a, b, c, d, e, f, rects, baseScale, budget) {
  const bx = bin.box;
  const binPad = bin.maxAbsHalfWidth ? bin.maxAbsHalfWidth * (bin.maxAbsPadFactor || 1) * baseScale : 0;
  if(e+Math.max(a*bx[0],a*bx[2])+Math.max(c*bx[1],c*bx[3])+binPad<0 ||
     f+Math.max(b*bx[0],b*bx[2])+Math.max(d*bx[1],d*bx[3])+binPad<0 ||
     e+Math.min(a*bx[0],a*bx[2])+Math.min(c*bx[1],c*bx[3])-binPad>cw ||
     f+Math.min(b*bx[0],b*bx[2])+Math.min(d*bx[1],d*bx[3])-binPad>ch) return;
  const shapes = bin.shapes;
  const used = bin.used;
  // Transform in double precision before passing pixel coordinates to Canvas.
  for(let k=0;k<used;k+=4) {
    if (budget) {
      const s = ++budget.shapes;
      if (s > budget.maxShapes) {
        budget.truncated = true;
        return;
      }
      if ((s & 4095) === 0 && checkBudgetHeartbeat(budget)) return;
    }
    const p=shapes[k],end=shapes[k+1],width=shapes[k+2],capFlags=shapes[k+3];
    const x=int(p),y=int(p+4),u=a*x+c*y+e,v=b*x+d*y+f;
    if(!width && end-p===40 && ortho &&
        ((x===int(p+8) && y===int(p+28) && int(p+16)===int(p+24) && int(p+20)===int(p+12)) ||
         (y===int(p+12) && x===int(p+24) && int(p+16)===int(p+8) && int(p+20)===int(p+28)))) {
      const dx=int(p+16)-x,dy=int(p+20)-y,w=a*dx+c*dy,h=b*dx+d*dy;
      const aw=w<0?-w:w, ah=h<0?-h:h;
      const left=w<0?u+w:u, top=h<0?v+h:v;
      if(left>cw || top>ch || left+aw<0 || top+ah<0) continue;
      ctx.fillRect(u,v,w,h);
      if(sample) {
        const cap=sample.length/4;
        const slot=seen<cap ? seen : Math.floor(nextRand()*(seen+1));
        seen++;
        if(slot<cap) {
          const s4=slot*4;
          sample[s4]=left;
          sample[s4+1]=top;
          sample[s4+2]=aw;
          sample[s4+3]=ah;
        }
      }
      // Keep every resolvable rectangle or long thin wire for 3D relief;
      // sub-0.4px specks in both axes are already drawn in the raster mask.
      if(rects && (aw>=0.4 || ah>=0.4)) rects.push(left,top,aw,ah);
    } else {
      ctx.beginPath(); ctx.moveTo(u,v);
      for(let j=p+8;j<end;j+=8) {
        const X=int(j),Y=int(j+4);
        ctx.lineTo(a*X+c*Y+e,b*X+d*Y+f);
      }
      if(width) {
        const isAbs = (capFlags & 4) !== 0;
        const pathtype = capFlags & 3;
        ctx.lineWidth=width*(isAbs?baseScale:Math.hypot(a,b));
        ctx.lineCap=pathtype===1?'round':pathtype===2?'square':'butt';
        ctx.lineJoin=pathtype===1?'round':'miter';
        ctx.miterLimit=PATH_MITER_LIMIT;
        ctx.stroke();
      } else ctx.fill();
    }
  }
}
function paintRef(ctx, ref, key, cw, ch, a, b, c, d, e, f, rects, baseScale, budget) {
  if (budget?.truncated) return;
  const child=cells.get(ref.name);
  const cb=child.coreBounds.get(key);
  if(!cb) return;
  const [i,j,k,m]=ref.m;
  const na=a*i+c*j, nb=b*i+d*j, nc=a*k+c*m, nd=b*k+d*m;
  const countC=ref.cols-1, countR=ref.rows-1;
  // Skip entire offscreen arrays in O(1) instead of testing every instance.
  // Expand array bounds using invariant absolute-width padding in pixel space.
  if(countC || countR) {
    const absPadPx = (child.absHalf.get(key) || 0) * (child.absFactor.get(key) || 1) * baseScale;
    const sdx=ref.dx*countC, sdy=ref.dy*countC, sex=ref.ex*countR, sey=ref.ey*countR;
    const al=cb[0]*i+cb[1]*k, ar=cb[2]*i+cb[3]*k;
    const al2=cb[0]*i+cb[3]*k, ar2=cb[2]*i+cb[1]*k;
    const bl=cb[0]*j+cb[1]*m, br=cb[2]*j+cb[3]*m;
    const bl2=cb[0]*j+cb[3]*m, br2=cb[2]*j+cb[1]*m;
    const gx0=ref.x+Math.min(al,ar,al2,ar2)+Math.min(0,sdx)+Math.min(0,sex);
    const gx1=ref.x+Math.max(al,ar,al2,ar2)+Math.max(0,sdx)+Math.max(0,sex);
    const gy0=ref.y+Math.min(bl,br,bl2,br2)+Math.min(0,sdy)+Math.min(0,sey);
    const gy1=ref.y+Math.max(bl,br,bl2,br2)+Math.max(0,sdy)+Math.max(0,sey);
    if(e+Math.max(a*gx0,a*gx1)+Math.max(c*gy0,c*gy1)+absPadPx<0 ||
       f+Math.max(b*gx0,b*gx1)+Math.max(d*gy0,d*gy1)+absPadPx<0 ||
       e+Math.min(a*gx0,a*gx1)+Math.min(c*gy0,c*gy1)-absPadPx>cw ||
       f+Math.min(b*gx0,b*gx1)+Math.min(d*gy0,d*gy1)-absPadPx>ch) return;
  }
  for(let row=0;row<ref.rows;row++) for(let col=0;col<ref.cols;col++) {
    if (budget?.truncated) return;
    const x=ref.x+col*ref.dx+row*ref.ex,y=ref.y+col*ref.dy+row*ref.ey;
    paint(ctx,child,key,na,nb,nc,nd,a*x+c*y+e,b*x+d*y+f,rects,baseScale,budget);
  }
}
function paint(ctx,cell,key,a,b,c,d,e,f,rects,baseScale=Math.hypot(a,b),budget=createBudget()) {
  if (budget.truncated) return budget;
  const v = ++budget.visits;
  if (v > budget.maxVisits) {
    budget.truncated = true;
    return budget;
  }
  if ((v & 1023) === 0 && checkBudgetHeartbeat(budget)) return budget;
  const coreBox=cell.coreBounds.get(key);
  if(!coreBox) return budget;
  const cw=ctx.canvas.width, ch=ctx.canvas.height;
  const [l,bottom,r,t]=coreBox;
  const absPadPx = (cell.absHalf.get(key) || 0) * (cell.absFactor.get(key) || 1) * baseScale;
  if(e+Math.max(a*l,a*r)+Math.max(c*bottom,c*t)+absPadPx<0 ||
     f+Math.max(b*l,b*r)+Math.max(d*bottom,d*t)+absPadPx<0 ||
     e+Math.min(a*l,a*r)+Math.min(c*bottom,c*t)-absPadPx>cw ||
     f+Math.min(b*l,b*r)+Math.min(d*bottom,d*t)-absPadPx>ch) return budget;
  const group=cell.groups.get(key);
  if(group) {
    const groupPadPx = (group.maxAbsHalfWidth || 0) * (group.maxAbsPadFactor || 1) * baseScale;
    const ortho=Math.abs(a*b)<1e-18;
    const grid=group.grid;
    if(grid) {
      for(let g=0;g<grid.length;g++) {
        if (budget.truncated) return budget;
        const gb=grid[g].box;
        if(e+Math.max(a*gb[0],a*gb[2])+Math.max(c*gb[1],c*gb[3])+groupPadPx<0 ||
           f+Math.max(b*gb[0],b*gb[2])+Math.max(d*gb[1],d*gb[3])+groupPadPx<0 ||
           e+Math.min(a*gb[0],a*gb[2])+Math.min(c*gb[1],c*gb[3])-groupPadPx>cw ||
           f+Math.min(b*gb[0],b*gb[2])+Math.min(d*gb[1],d*gb[3])-groupPadPx>ch) continue;
        const items=grid[g].items;
        for(let i=0;i<items.length;i++) {
          paintShapes(ctx,items[i],cw,ch,ortho,a,b,c,d,e,f,rects,baseScale,budget);
          if (budget.truncated) return budget;
        }
      }
    } else {
      const bins=group.binList;
      for(let i=0;i<bins.length;i++) {
        paintShapes(ctx,bins[i],cw,ch,ortho,a,b,c,d,e,f,rects,baseScale,budget);
        if (budget.truncated) return budget;
      }
    }
  }
  const refsGrid=cell.refsGrid;
  if(refsGrid) {
    const refsPadPx = (cell.absAll || 0) * (cell.absFactorAll || 1) * baseScale;
    for(let g=0;g<refsGrid.length;g++) {
      if (budget.truncated) return budget;
      const gb=refsGrid[g].box;
      if(e+Math.max(a*gb[0],a*gb[2])+Math.max(c*gb[1],c*gb[3])+refsPadPx<0 ||
         f+Math.max(b*gb[0],b*gb[2])+Math.max(d*gb[1],d*gb[3])+refsPadPx<0 ||
         e+Math.min(a*gb[0],a*gb[2])+Math.min(c*gb[1],c*gb[3])-refsPadPx>cw ||
         f+Math.min(b*gb[0],b*gb[2])+Math.min(d*gb[1],d*gb[3])-refsPadPx>ch) continue;
      const items=refsGrid[g].items;
      for(let i=0;i<items.length;i++) {
        paintRef(ctx,items[i],key,cw,ch,a,b,c,d,e,f,rects,baseScale,budget);
        if (budget.truncated) return budget;
      }
    }
  } else {
    const refs=cell.refs;
    for(let i=0;i<refs.length;i++) {
      paintRef(ctx,refs[i],key,cw,ch,a,b,c,d,e,f,rects,baseScale,budget);
      if (budget.truncated) return budget;
    }
  }
  return budget;
}
function render([index,x,y,step,w,h,ink],detail) {
  const canvas=new OffscreenCanvas(w,h), ctx=canvas.getContext('2d');
  ctx.fillStyle=ctx.strokeStyle=ink||'#fff';
  const rects=detail && step*model.unit<.25?[]:null;
  const budget = paint(ctx,root,model.layers[index].pair,1/step,0,0,-1/step,
    -(model.origin[0]+x)/step,(model.origin[1]-y)/step,rects,1/step);
  if (budget.truncated) {
    warnings.add('Preview truncated after reaching traversal budget (incomplete geometry).');
  }
  const mesh=new Float32Array(rects||[]);
  const scale=step*model.unit;
  const ox=x*model.unit, oy=y*model.unit;
  for(let i=0;i<mesh.length;i+=4) {
    mesh[i]=mesh[i]*scale+ox;
    mesh[i+1]=mesh[i+1]*scale+oy;
    mesh[i+2]*=scale; mesh[i+3]*=scale;
  }
  return {image:canvas.transferToImageBitmap(),mesh,truncated:budget.truncated};
}
const styles={
  active:[0,.2,'#508375','#577f70',.42],poly:[1,.26,'#bd805a','#b58c61',.28],
  contact:[2,.4,'#eacead','#d7b890',.5],lower:[3,.4,'#629eaa','#54848b',.72],
  via:[4,.48,'#e5a35e','#dcb17a',.68],metal:[5,.48,'#70c6ab','#77b8a0',.66],
  upper:[7,.58,'#c2d9ba','#b6d0b3',.70],top:[9,1.05,'#ffda83','#ffda83',.80]
};
function packResident(coords) {
  const count = coords.length;
  const rectCount = count >>> 2;
  if (!rectCount) return { packed: coords, bins: [] };
  // Two-pass counting sort into 32x32 row-major spatial buckets using only 4 KB
  // of temp memory so adjacent bins stay contiguous for WebGL draw coalescing.
  const NUM = 1024;
  const counts = new Int32Array(NUM);
  const keys = new Uint16Array(rectCount);
  for (let i = 0; i < rectCount; i++) {
    const j = i << 2;
    const bx = Math.min(31, Math.max(0, Math.floor(coords[j] / 48)));
    const by = Math.min(31, Math.max(0, Math.floor(coords[j + 1] / 48)));
    const k = (by << 5) | bx;
    keys[i] = k;
    counts[k]++;
  }
  const offsets = new Int32Array(NUM);
  let sum = 0;
  for (let k = 0; k < NUM; k++) {
    offsets[k] = sum;
    sum += counts[k] << 2;
  }
  const packed = new Float32Array(count);
  const write = offsets.slice();
  const bins = [];
  const binBoxes = new Float32Array(NUM * 4);
  for (let k = 0; k < NUM; k++) {
    const b4 = k << 2;
    binBoxes[b4] = Infinity;
    binBoxes[b4 + 1] = Infinity;
    binBoxes[b4 + 2] = -Infinity;
    binBoxes[b4 + 3] = -Infinity;
  }
  for (let i = 0; i < rectCount; i++) {
    const k = keys[i];
    const j = i << 2;
    const x = coords[j], y = coords[j + 1], w = coords[j + 2], h = coords[j + 3];
    const o = write[k];
    packed[o] = x;
    packed[o + 1] = y;
    packed[o + 2] = w;
    packed[o + 3] = h;
    write[k] = o + 4;
    const b4 = k << 2;
    if (x < binBoxes[b4]) binBoxes[b4] = x;
    if (y < binBoxes[b4 + 1]) binBoxes[b4 + 1] = y;
    if (x + w > binBoxes[b4 + 2]) binBoxes[b4 + 2] = x + w;
    if (y + h > binBoxes[b4 + 3]) binBoxes[b4 + 3] = y + h;
  }
  for (let k = 0; k < NUM; k++) {
    if (!counts[k]) continue;
    const b4 = k << 2;
    const begin = offsets[k];
    const end = begin + (counts[k] << 2);
    bins.push(binBoxes[b4], binBoxes[b4 + 1], binBoxes[b4 + 2], binBoxes[b4 + 3], begin, end);
  }
  return { packed, bins };
}
async function build(file,options) {
  postMessage({message:'Reading GDSII locally…', percent: 0});
  await parse(file, undefined, (message, percent) => postMessage({ message, percent }));
  const roots=[...cells.keys()].filter(name=>!referenced.has(name));
  if(!roots.length || !(dbu>0)) throw Error('No valid GDSII top cell or units.');
  if(!options && roots.length>1) return postMessage({choose:true,roots});
  root=cells.get(options?.cell || roots[0]);
  measure(root);
  const pairs=root.bounds;
  const [gfRaw,skyRaw]=self.presets ?? await Promise.all(['example-stack','sky130-stack'].map(async n=>(await fetch(n+'.json')).json()));
  const gf = gfRaw.map(normalizePreset);
  const sky = skyRaw.map(normalizePreset);
  const has=({layer,datatype})=>pairs.has(layer+'/'+datatype);
  let known='', preset=[];
  if(gf.every(has)) {
    known='GF180'; preset=gf.slice();
    if(has({layer:41,datatype:0}) && has({layer:81,datatype:0})) {
      preset.at(-1).role='upper';
      preset.push({layer:41,datatype:0,name:'Via 4',role:'via'},{layer:81,datatype:0,name:'Metal 5',role:'top'});
    }
  } else if([0,1,3,4,5,6,7].every(i=>has(sky[i]))) {
    known='SKY130'; preset=sky.filter(has);
    while(preset.at(-1)?.role==='via') preset.pop();
  }
  const rows=options?.rows?.length
    ? options.rows.map(normalizeRow)
    : preset.map(row=>({...row,enabled:true}));
  if(!options?.rows?.length) {
    const keys=[...pairs.keys()].map(k=>k.split('/').map(Number)).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    for(const [layer,datatype] of keys) if(!preset.some(r=>r.layer===layer && r.datatype===datatype))
      rows.push({layer,datatype,name:layer+'/'+datatype,role:['active','poly','lower','metal','upper'][rows.length%5],enabled:!known});
  }
  const job={roots,cell:root.name,known,rows,warnings:[...warnings],truncated:false};
  if(!known && rows.length>16 && !options?.rows?.length) return postMessage({...job,choose:true});
  const selected=rows.filter(row=>row.enabled);
  if(!selected.length) throw Error('No shapes in this cell.');
  selected.at(-1).role='top';
  const bounds=empty();
  const layers=selected.map(({layer,datatype,name,role})=>{
    const pair=layer+'/'+datatype;
    include(bounds,...pairs.get(pair));
    const [material,thickness,metal,pigment,opacity]=styles[role];
    return {pair,name,role,material,thickness,metal,pigment,opacity,tiled:true};
  });
  const [l,b,r,t]=bounds,W=r-l,H=t-b,unit=1440/Math.max(W,H);
  if(!(W>0 && H>0)) throw Error('Empty layout bounds.');
  model={local:true,viewport:true,origin:[l,t],unit,umPerUnit:dbu/unit,width:W*unit,height:H*unit,
    layers,cell:root.name,overview:layers.map(()=>[])};
  const step=Math.max(W,H)/Math.min(3072,Math.sqrt(90000000/layers.length));
  const images=[];
  let anyTruncated = false;
  // Cap the resident preview budget so 400 MB files stay smooth while zooming;
  // exact shapes for zoomed viewports still stream from the worker on demand.
  const perLayerCap=Math.min(200000,Math.floor(1800000/layers.length));
  for(let i=0;i<layers.length;i++) {
    postMessage({message:'Drawing '+layers[i].name+' · '+(i+1)+'/'+layers.length});
    seen=0;
    seedRng(root.name + '|' + layers[i].pair + '|' + W + 'x' + H);
    sample=new Float32Array(4*perLayerCap);
    const rendered = render([i,0,0,step,Math.max(1,Math.round(W/step)),Math.max(1,Math.round(H/step))],false);
    if (rendered.truncated) anyTruncated = true;
    images.push(rendered.image);
    const coords=sample.slice(0,Math.min(sample.length,4*seen));
    const s=step*unit;
    for(let j=0;j<coords.length;j++) coords[j]*=s;
    const {packed,bins}=packResident(coords);
    layers[i].resident=packed;
    layers[i].bins=bins;
    sample=null;
  }
  job.truncated = anyTruncated;
  job.warnings = [...warnings];
  postMessage({...job,model,images,size:[W,H].map(n=>+((n*dbu).toFixed(5)))},[...images,...layers.map(l=>l.resident.buffer)]);
}
const MAX_FULL_FLOATS = 160000000; // Fallback ceiling if GPU budget is not provided
const MAX_PREP_MS_PER_LAYER = 15000;
const MAX_PREP_MS_TOTAL = 45000;
const MACRO_SIZE = 2.0;  // Large rails, pads, and wide buses (visible even zoomed out).
const COARSE_SIZE = 0.45; // Medium routing; separates rails from fine standard cells.
class TooLargeError extends Error {
  constructor(reason = 'Layer exceeds memory budget.') {
    super(reason);
    this.name = 'TooLargeError';
  }
}

function tierFloatCount(list, used) {
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    total += i === list.length - 1 ? used : list[i].length;
  }
  return total;
}

// Store every instance once in layout coordinates, split into THREE globally
// contiguous tiers [all macro | all mid | all fine] so adjacent spatial bins
// coalesce into minimal WebGL2 draw calls and sub-pixel tiers are skipped with
// zero wasted vertex shader invocations during zooming.
// If a layer exceeds its budget mid-traversal, drop fine then coarse tiers in
// place instead of discarding all work and re-traversing up to 7 times.
class GeometryIndex {
  constructor(maxFloats = MAX_FULL_FLOATS, minSize = 0, onCompact = null) {
    this.canvas={width:model.width,height:model.height};
    this.groups=new Map();
    this.points=[];
    this.maxFloats=maxFloats;
    this.minSize=minSize;
    this.totalFloats=0;
    this.compactions=0;
    this.onCompact=onCompact;
  }
  compactTo(nextMinSize) {
    if (this.minSize >= nextMinSize) return false;
    let freed = 0;
    for (const [key, group] of this.groups) {
      if (nextMinSize >= COARSE_SIZE && group.fine && group.fine.length) {
        freed += tierFloatCount(group.fine, group.fineUsed);
        group.fine = [];
        group.fineUsed = 0;
      }
      if (nextMinSize >= MACRO_SIZE && group.coarse && group.coarse.length) {
        freed += tierFloatCount(group.coarse, group.coarseUsed);
        group.coarse = [];
        group.coarseUsed = 0;
      }
      if (group.paths && group.paths.length) {
        const nextPaths = [];
        const src = group.paths;
        for (let i = 0; i < src.length; ) {
          const len = src[i];
          const w = src[i + 1];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (let j = 0; j < len; j += 2) {
            const px = src[i + 3 + j], py = src[i + 4 + j];
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
          if ((maxX - minX + w * 2) >= nextMinSize || (maxY - minY + w * 2) >= nextMinSize) {
            for (let j = 0; j < 3 + len; j++) nextPaths.push(src[i + j]);
          } else {
            freed += 3 + len;
          }
          i += 3 + len;
        }
        group.paths = nextPaths;
      }
      if (!group.macro.length && !group.coarse.length && !group.fine.length && !group.paths.length) {
        this.groups.delete(key);
      }
    }
    this.minSize = nextMinSize;
    this.totalFloats = Math.max(0, this.totalFloats - freed);
    this.compactions++;
    if (this.onCompact) this.onCompact(nextMinSize, this.totalFloats, freed);
    return true;
  }
  ensureRoom(addFloats) {
    if (this.totalFloats + addFloats <= this.maxFloats) return;
    if (this.minSize < COARSE_SIZE) {
      this.compactTo(COARSE_SIZE);
      if (this.totalFloats + addFloats <= this.maxFloats) return;
    }
    if (this.minSize < MACRO_SIZE) {
      this.compactTo(MACRO_SIZE);
      if (this.totalFloats + addFloats <= this.maxFloats) return;
    }
    throw new TooLargeError('Layer geometry exceeded its allocated memory budget even at macro detail.');
  }
  bucket(x,y,r,t) {
    const bx=Math.floor(x/24), by=Math.floor(y/24);
    const key=bx+','+by;
    let group=this.groups.get(key);
    if(!group) {
      group={bx,by,box:empty(),macro:[],macroUsed:0,coarse:[],coarseUsed:0,fine:[],fineUsed:0,paths:[]};
      this.groups.set(key,group);
    }
    include(group.box,x,y,r,t);
    return group;
  }
  fillRect(x,y,w,h) {
    const aw = w < 0 ? -w : w;
    const ah = h < 0 ? -h : h;
    if (this.minSize && aw < this.minSize && ah < this.minSize) return;
    const maxDim = aw > ah ? aw : ah;
    if (this.minSize >= MACRO_SIZE && maxDim < MACRO_SIZE) return;
    if (this.minSize >= COARSE_SIZE && maxDim < COARSE_SIZE) return;
    this.ensureRoom(4);
    this.totalFloats += 4;
    const l = w < 0 ? x + w : x;
    const b = h < 0 ? y + h : y;
    const group=this.bucket(l,b,l+aw,b+ah);
    let list, usedKey;
    if (maxDim >= MACRO_SIZE) { list = group.macro; usedKey = 'macroUsed'; }
    else if (maxDim >= COARSE_SIZE) { list = group.coarse; usedKey = 'coarseUsed'; }
    else { list = group.fine; usedKey = 'fineUsed'; }
    let block=list.at(-1);
    if(!block || group[usedKey]===block.length) {
      block=new Float32Array(block?Math.min(16384,block.length*2):128);
      list.push(block);
      group[usedKey]=0;
    }
    let u = group[usedKey];
    block[u++]=l;
    block[u++]=b;
    block[u++]=aw;
    block[u++]=ah;
    group[usedKey]=u;
  }
  beginPath() { this.points.length=0; this.bounds=empty(); }
  moveTo(x,y) { this.points.push(x,y); include(this.bounds,x,y); }
  lineTo(x,y) { this.moveTo(x,y); }
  stroke() { this.fill(this.lineWidth); }
  fill(width=0) {
    const [l,b,r,t]=this.bounds;
    if (this.minSize && (r - l + width * 2) < this.minSize && (t - b + width * 2) < this.minSize) return;
    const add = 3 + this.points.length;
    this.ensureRoom(add);
    this.totalFloats += add;
    const group=this.bucket(l-width,b-width,r+width,t+width);
    group.paths.push(this.points.length,width,this.lineCap==='round'?1:this.lineCap==='square'?2:0);
    for(const n of this.points) group.paths.push(n);
  }
  pack() {
    let macroCount=0, coarseCount=0, fineCount=0;
    const entries=[...this.groups.entries()].sort((a,b)=>(a[1].bx-b[1].bx)||(a[1].by-b[1].by));
    for(const [,group] of entries) {
      macroCount += tierFloatCount(group.macro, group.macroUsed);
      coarseCount += tierFloatCount(group.coarse, group.coarseUsed);
      fineCount += tierFloatCount(group.fine, group.fineUsed);
    }
    const count = macroCount + coarseCount + fineCount;
    const rects=new Float32Array(count), bins=[], transfer=[rects.buffer];
    let mOff = 0, cOff = macroCount, fOff = macroCount + coarseCount;
    for(const [,group] of entries) {
      const ms = mOff;
      for (let i = 0; i < group.macro.length; i++) {
        const a = group.macro[i];
        const slice = i === group.macro.length - 1 ? a.subarray(0, group.macroUsed) : a;
        rects.set(slice, mOff);
        mOff += slice.length;
        group.macro[i] = null; // Free source chunk immediately to reduce peak RAM
      }
      group.macro = null;
      const me = mOff;
      const cs = cOff;
      for (let i = 0; i < group.coarse.length; i++) {
        const a = group.coarse[i];
        const slice = i === group.coarse.length - 1 ? a.subarray(0, group.coarseUsed) : a;
        rects.set(slice, cOff);
        cOff += slice.length;
        group.coarse[i] = null;
      }
      group.coarse = null;
      const ce = cOff;
      const fs = fOff;
      for (let i = 0; i < group.fine.length; i++) {
        const a = group.fine[i];
        const slice = i === group.fine.length - 1 ? a.subarray(0, group.fineUsed) : a;
        rects.set(slice, fOff);
        fOff += slice.length;
        group.fine[i] = null;
      }
      group.fine = null;
      const fe = fOff;
      const paths=group.paths.length?Float32Array.from(group.paths):null;
      group.paths = null;
      if(paths) transfer.push(paths.buffer);
      bins.push({box:group.box,ms,me,cs,ce,fs,fe,paths});
    }
    this.groups.clear();
    return {
      geometry:{rects,bins,minSize:this.minSize,macroEnd:macroCount,coarseEnd:macroCount+coarseCount,fineEnd:count,tiered:true},
      transfer,
      floats:this.totalFloats,
      compactions:this.compactions,
    };
  }
}

function packLayerAdaptive(pair, origin, u, layerBudget, options = {}) {
  const [x, y] = origin;
  const startMs = Date.now();
  const maxLayerMs = options.maxLayerMs ?? MAX_PREP_MS_PER_LAYER;
  const deadlineMs = options.totalDeadlineMs
    ? Math.min(startMs + maxLayerMs, options.totalDeadlineMs)
    : startMs + maxLayerMs;
  const onProgress = options.onProgress ?? null;
  let stage = 'traversal';
  const emit = (extra = {}) => {
    if (!onProgress) return;
    onProgress({
      pair,
      stage: extra.stage ?? stage,
      tier: index.minSize,
      elapsedMs: Date.now() - startMs,
      visits: budget.visits,
      shapes: budget.shapes,
      allocatedBytes: index.totalFloats * 4,
      budgetBytes: layerBudget * 4,
      compactions: index.compactions,
      quality: index.minSize > 0 ? 'adaptive' : (budget.truncated ? 'incomplete' : 'exact'),
      ...extra,
    });
  };
  const index = new GeometryIndex(layerBudget, 0, () => {
    stage = 'compacting';
    emit({ stage: 'compacting' });
    stage = 'traversal';
  });
  const budget = createBudget({
    maxTraversalVisits: options.maxVisits ?? LIMITS.maxTraversalVisits,
    maxRenderShapes: options.maxShapes ?? LIMITS.maxRenderShapes,
    deadlineMs,
    beatIntervalMs: options.beatIntervalMs ?? 250,
    onHeartbeat: () => emit({ stage: 'traversal' }),
  });
  try {
    paint(index, root, pair, u, 0, 0, -u, -x * u, y * u, null, u, budget);
    if (budget.timedOut) {
      return { tooLarge: true, reason: 'Layer ' + pair + ' exceeded preparation time budget (' + Math.round(maxLayerMs / 1000) + 's).', stats: { elapsedMs: Date.now() - startMs, visits: budget.visits, shapes: budget.shapes } };
    }
    if (budget.truncated) {
      warnings.add('Full-detail index truncated after reaching traversal budget (incomplete geometry).');
    }
    stage = 'packing';
    emit({ stage: 'packing' });
    const packed = index.pack();
    const quality = index.minSize > 0 ? 'adaptive' : (budget.truncated ? 'incomplete' : 'exact');
    packed.geometry.quality = quality;
    packed.quality = quality;
    packed.truncated = budget.truncated;
    packed.stats = {
      pair,
      quality,
      minSize: index.minSize,
      elapsedMs: Date.now() - startMs,
      visits: budget.visits,
      shapes: budget.shapes,
      allocatedBytes: packed.floats * 4,
      compactions: packed.compactions,
    };
    return packed;
  } catch (error) {
    index.groups.clear();
    if (error instanceof TooLargeError) {
      return { tooLarge: true, reason: error.message, stats: { elapsedMs: Date.now() - startMs, visits: budget.visits, shapes: budget.shapes } };
    }
    throw error;
  }
}

function negotiatePrepBudget(gpuBudget) {
  const maxTotalFloats = gpuBudget?.budgetBytes > 0
    ? Math.min(MAX_FULL_FLOATS, Math.floor((gpuBudget.budgetBytes * 0.9) / 4))
    : MAX_FULL_FLOATS;
  const maxLayerFloats = gpuBudget?.maxLayerBufferBytes > 0
    ? Math.min(maxTotalFloats, Math.floor((gpuBudget.maxLayerBufferBytes * 0.9) / 4))
    : maxTotalFloats;
  return { maxTotalFloats, maxLayerFloats };
}

function prepareIndices(indices, gpuBudget, prepLimits) {
  const u = model.unit;
  const { maxTotalFloats, maxLayerFloats } = negotiatePrepBudget(gpuBudget);
  const totalStartMs = Date.now();
  const totalDeadlineMs = totalStartMs + (prepLimits?.maxTotalMs ?? MAX_PREP_MS_TOTAL);
  let remaining = maxTotalFloats;
  let anyLossy = false;
  let anyTruncated = false;
  const layerStats = [];
  for (let k = 0; k < indices.length; k++) {
    const idx = indices[k];
    const pair = model.layers[idx].pair;
    const left = Math.max(1, indices.length - k);
    const layerBudget = Math.min(maxLayerFloats, Math.floor(remaining / left));
    if (layerBudget <= 0 || Date.now() >= totalDeadlineMs) {
      const reason = layerBudget <= 0
        ? 'Aggregate full-detail memory budget exhausted before layer ' + pair + '.'
        : 'Full-detail preparation time budget exceeded before layer ' + pair + '.';
      postMessage({ prepProgress: { doneLayers: k, totalLayers: indices.length, layerIndex: idx, pair, stage: 'fallback', quality: 'fallback' } });
      postMessage({ tooLarge: true, reason, layerIndex: idx, pair, layerStats, warnings: [...warnings] });
      return;
    }
    postMessage({
      prepProgress: {
        doneLayers: k,
        totalLayers: indices.length,
        layerIndex: idx,
        pair,
        stage: 'traversal',
        tier: 0,
        elapsedMs: 0,
        visits: 0,
        shapes: 0,
        allocatedBytes: 0,
        budgetBytes: layerBudget * 4,
        totalBudgetBytes: maxTotalFloats * 4,
        quality: 'exact',
      }
    });
    const packed = packLayerAdaptive(pair, model.origin, u, layerBudget, {
      maxLayerMs: prepLimits?.maxLayerMs ?? MAX_PREP_MS_PER_LAYER,
      totalDeadlineMs,
      maxVisits: prepLimits?.maxTraversalVisits ?? LIMITS.maxTraversalVisits,
      maxShapes: prepLimits?.maxRenderShapes ?? LIMITS.maxRenderShapes,
      beatIntervalMs: prepLimits?.beatIntervalMs ?? 250,
      onProgress: info => postMessage({
        prepProgress: {
          doneLayers: k,
          totalLayers: indices.length,
          layerIndex: idx,
          totalBudgetBytes: maxTotalFloats * 4,
          ...info,
        }
      }),
    });
    if (packed.tooLarge) {
      postMessage({ prepProgress: { doneLayers: k, totalLayers: indices.length, layerIndex: idx, pair, stage: 'fallback', quality: 'fallback' } });
      postMessage({ tooLarge: true, reason: packed.reason, layerIndex: idx, pair, layerStats, warnings: [...warnings] });
      return;
    }
    const { geometry, transfer, floats, truncated, quality, stats } = packed;
    remaining = Math.max(0, remaining - floats);
    if (geometry.minSize > 0) anyLossy = true;
    if (truncated) anyTruncated = true;
    layerStats.push(stats);
    postMessage({
      prepProgress: {
        doneLayers: k,
        totalLayers: indices.length,
        layerIndex: idx,
        pair,
        stage: 'transfer',
        tier: geometry.minSize,
        elapsedMs: stats.elapsedMs,
        visits: stats.visits,
        shapes: stats.shapes,
        allocatedBytes: floats * 4,
        budgetBytes: layerBudget * 4,
        totalBudgetBytes: maxTotalFloats * 4,
        quality,
      }
    });
    postMessage({ geometry, layerIndex: idx, truncated, quality, stats }, transfer);
  }
  const overallQuality = anyTruncated ? 'incomplete' : (anyLossy ? 'adaptive' : 'exact');
  postMessage({ complete: true, anyLossy, truncated: anyTruncated, quality: overallQuality, layerStats, warnings: [...warnings] });
}

function prepareFull(visibleIndices, gpuBudget, prepLimits) {
  const indices = visibleIndices?.length
    ? visibleIndices
    : model.layers.map((_, i) => i);
  prepareIndices(indices, gpuBudget, prepLimits);
}

async function ensureParsed(file, meta) {
  if (root && model) return;
  await parse(file, undefined, (message, percent) => postMessage({ message, percent }));
  root = cells.get(meta.cell);
  if (!root) throw Error('Top cell not found in worker.');
  measure(root);
  model = {
    origin: meta.origin,
    unit: meta.unit,
    width: meta.width,
    height: meta.height,
    layers: meta.pairs.map(pair => ({ pair })),
  };
}

async function prepareAssigned(file, meta, indices, gpuBudget, prepLimits) {
  await ensureParsed(file, meta);
  prepareIndices(indices, gpuBudget, prepLimits);
}

onmessage=async ({data:request})=>{
  try {
    if(request.prepareLayers) return await prepareAssigned(request.file, request.modelMeta, request.prepareLayers, request.gpuBudget, request.prepLimits);
    if(request.full) return prepareFull(request.visibleIndices, request.gpuBudget, request.prepLimits);
    if(request.windows) {
      if (request.modelMeta && request.file) await ensureParsed(request.file, request.modelMeta);
      const results=request.windows.map(row=>render(row,request.detail));
      postMessage({results,truncated:results.some(r=>r.truncated),warnings:[...warnings]},results.flatMap(r=>[r.image,r.mesh.buffer]));
    } else await build(request.file,request.options);
  } catch(error) { postMessage({error:error.message || 'Unable to render this layout.'}); }
};

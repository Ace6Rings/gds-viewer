# GDS Viewer

Interactive browser-based 3D GDSII and GDS.GZ chip layout viewer built with WebAssembly coordinate decoding, Web Workers, Canvas 2D compositing, and WebGL2 instanced extrusion.

All layout parsing and rendering run locally in the browser. Design files are never uploaded to the server; `server.js` only serves static assets (including `coords.wasm` with `application/wasm`).

## Running locally

Requires **Node.js 20+**.

```bash
npm install
npm start
```

The server binds to `process.env.HOST` (default `0.0.0.0` for container compatibility) and `process.env.PORT` (default `3000`). For strict loopback-only local use:

```bash
HOST=127.0.0.1 npm start
```

## Verification scripts

```bash
npm ci        # Reproducible install using committed package-lock.json
npm test      # Runs automated GDSII binary parser, bounds, accounting & validation tests (node:test)
npm run lint  # Syntax check across server, UI, worker, and renderer modules
npm run build # Build/syntax check
```

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `coords.wasm` SHA-256 verification, `npm test`, `npm run lint`, and `npm run build` on Node.js 20 and 22.

## Shipped edition & known limitations

This repository ships the **browser-only** Express/WebAssembly edition (`server.js`, `index.html`, `app.js`, `app.css`, and `assets/`). It does **not** include the external desktop Python/KLayout conversion launcher (`viewer.py`, `Start Viewer.cmd`, `scripts/offline.py`, `scripts/build.py`) or OASIS parsing.

- **Visual preview, not DRC / sign-off**: Layer thicknesses, materials, and vertical spacing are illustrative. No DRC, LVS, or KLayout XOR verification is performed in this browser edition.
- **Supported formats**: Uncompressed GDSII (`.gds`, `.gdsii`, `.gds2`, `.str`, `.strm`, `.stream`) and gzipped GDSII (`.gz`).
- **Signed `PATH` widths**: Negative GDSII `WIDTH` values are preserved as absolute widths invariant under reference magnification (`MAG`).
- **Transformation & path warnings**: `STRANS` absolute magnification (bit 13), absolute angle (bit 14), and custom path extensions (`PATHTYPE 4`) are explicitly detected and surfaced as UI warnings instead of being silently ignored.
- **Parser safety limits**: Decompressed input is capped at 1.5 GiB (`maxWasmBytes`: 2 GiB), record count at 150M, elements per cell at 50M, hierarchy depth at 128, per-`AREF` instance count at 1M, traversal visits at 10M, and render shapes at 25M. Record lengths, database units, duplicate cell names, array dimensions, and minimum vertex counts are validated during decoding.
- **Deterministic previews**: Reservoir sampling for the resident overview geometry uses a seeded PRNG derived from cell/layer identity and layout bounds.
- **Adaptive GPU memory budgets**: Full-detail WebGL2 layer buffers are capped conservatively using `navigator.deviceMemory`:
  - Devices reporting `<= 4 GiB` (or unknown): **128 MiB** per layer / **256 MiB** combined budget.
  - Devices reporting `> 4 GiB`: **256 MiB** per layer / **512 MiB** combined budget.
- **Bounded full-detail preparation**: Worker preparation negotiates 90% of the active GPU budget, compacts layers in a single pass (dropping fine then coarse tiers in place instead of re-traversing), frees source chunks progressively during packing, enforces per-layer (**15s**) and total (**45s**) time bounds, terminates active workers immediately when switching to Performance mode, and reports explicit `exact`, `adaptive`, `incomplete`, or `fallback` status.
- **Performance mode**: Draws visible viewports on demand without allocating the full-detail geometry index in memory.

## Layer stack presets

- **GF180** (`assets/example-stack.json`): Named layer objects (`{ layer, datatype, name, role }`) suggested when its core layer/datatype pairs are present (also includes Via 4 `41/0` and Metal 5 `81/0` when present).
- **SKY130** (`assets/sky130-stack.json`): Named layer objects suggested when diffusion, poly, local interconnect, mcon, Metal 1, Via 1, and Metal 2 pairs are present.
- Other processes default to numeric layer/datatype order and can be reordered, renamed, toggled, or reassigned materials in **Layer map**.

## WebAssembly coordinate decoder

`assets/coords.wat` is the source for `assets/coords.wasm`. It converts big-endian signed 32-bit `XY` record coordinates in place and returns each record's integer bounding box.

- **Verified binary SHA-256** (`assets/coords.wasm`): `fb4801612622fbd508d085680d786617459844c80ceb9a7f236237fe39c2ce97`
- **Reproducible compilation**:
  ```bash
  # Using wasmtime (Python)
  python3 -c "from wasmtime import wat2wasm; open('assets/coords.wasm','wb').write(wat2wasm(open('assets/coords.wat').read()))"
  # Or using wabt
  wat2wasm assets/coords.wat -o assets/coords.wasm
  # Verify output hash
  sha256sum assets/coords.wasm
  ```

## Safety & integrity guarantees

- **Absolute `PATH` width bounds (`GDS-017`)**: Magnification-dependent core bounds and magnification-invariant absolute half-widths are tracked and propagated separately through the entire hierarchy and spatial culling grids (including conservative `√2` padding for rotated square caps on both absolute and relative `PATHTYPE 2` paths).
- **Bounded traversal & allocations (`GDS-018`)**: Per-cell element limits (`maxElementsPerCell`), cumulative render traversal visit limits (`maxTraversalVisits`), and render shape limits (`maxRenderShapes`) are enforced with explicit truncation warnings.
- **Strict record & grammar validation (`GDS-019`, `GDS-022`)**: An explicit GDSII Stream 6.0 library grammar state machine enforces `HEADER -> BGNLIB -> [optional] LIBNAME -> [optional] UNITS -> {BGNSTR -> STRNAME -> elements -> ENDSTR}* -> ENDLIB`, rejecting missing, duplicated, or out-of-order mandatory records while accepting valid optional header records. Record data-type bytes, zero-payload records, element-specific record contexts, mandatory `LAYER`/`SNAME`/`COLROW`/`XY` presence, valid zero-valued attributes, and `BOUNDARY`/`BOX` polygon closure are validated explicitly.
- **Exact DAG depth checking (`GDS-020`)**: `measure()` memoizes maximum descendant subtree depth so shared-cell DAGs enforce the hierarchy depth limit identically regardless of traversal order.
- **PATH joins & strict `PATHTYPE` handling (`GDS-021`, `GDS-023`)**: Multi-segment butt/square paths render with explicit `lineJoin = 'miter'` and `miterLimit = 2` (round paths use `lineJoin = 'round'`), with matching `maxAbsPadFactor` bounding-box propagation. `PATHTYPE` is validated against `{0, 1, 2}` instead of bitmask aliasing; `PATHTYPE 4` and any other unsupported values emit explicit warnings and fall back to butt caps.
- **Collision-free spatial bin keys (`GDS-024`)**: Both parser bins and `GeometryIndex` buckets use tuple string keys (`bx,by`) rather than numeric packing so extreme or negative coordinates never collide.
- **Separate WASM allocation ceiling (`GDS-025`)**: `growMemory()` enforces `LIMITS.maxWasmBytes` (`2 GiB` default) independently of `maxDecompressedBytes` so exponential growth can never overshoot the configured ceiling.
- **Centralized GPU buffer accounting**: `assets/prisms.js` tracks full-layer, LRU bin, resident preview, region mesh, transient streaming (`STREAM_DRAW`), and static index/plane buffers under a unified budget with eviction, OOM checks, and `webglcontextlost` cleanup.


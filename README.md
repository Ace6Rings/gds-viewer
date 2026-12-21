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
npm test      # Runs automated GDSII binary parser & validation tests (node:test)
npm run lint  # Syntax check across server, UI, worker, and renderer modules
npm run build # Build/syntax check
```

## Shipped edition & known limitations

This repository ships the **browser-only** Express/WebAssembly edition (`server.js`, `index.html`, `app.js`, `app.css`, and `assets/`). It does **not** include the external desktop Python/KLayout conversion launcher (`viewer.py`, `Start Viewer.cmd`, `scripts/offline.py`, `scripts/build.py`) or OASIS parsing.

- **Visual preview, not DRC / sign-off**: Layer thicknesses, materials, and vertical spacing are illustrative. No DRC, LVS, or KLayout XOR verification is performed in this browser edition.
- **Supported formats**: Uncompressed GDSII (`.gds`, `.gdsii`, `.gds2`, `.str`, `.strm`, `.stream`) and gzipped GDSII (`.gz`).
- **Signed `PATH` widths**: Negative GDSII `WIDTH` values are preserved as absolute widths invariant under reference magnification (`MAG`).
- **Transformation & path warnings**: `STRANS` absolute magnification (bit 13), absolute angle (bit 14), and custom path extensions (`PATHTYPE 4`) are explicitly detected and surfaced as UI warnings instead of being silently ignored.
- **Parser safety limits**: Decompressed input is capped at 512 MiB, record count at 20M, hierarchy depth at 128, and per-`AREF` instance count at 1M. Record lengths, database units, duplicate cell names, array dimensions, and minimum vertex counts are validated during decoding.
- **Deterministic previews**: Reservoir sampling for the resident overview geometry uses a seeded PRNG derived from cell/layer identity and layout bounds.
- **Adaptive GPU memory budgets**: Full-detail WebGL2 layer buffers are capped conservatively using `navigator.deviceMemory`:
  - Devices reporting `<= 4 GiB` (or unknown): **128 MiB** per layer / **256 MiB** combined budget.
  - Devices reporting `> 4 GiB`: **256 MiB** per layer / **512 MiB** combined budget.
- **Performance mode**: Draws visible viewports on demand without allocating the full-detail geometry index in memory.

## Layer stack presets

- **GF180** (`assets/example-stack.json`): Automatically suggested when its core layer/datatype pairs are present (also includes Via 4 `41/0` and Metal 5 `81/0` when present).
- **SKY130** (`assets/sky130-stack.json`): Automatically suggested when diffusion, poly, local interconnect, mcon, Metal 1, Via 1, and Metal 2 pairs are present.
- Other processes default to numeric layer/datatype order and can be reordered, renamed, toggled, or reassigned materials in **Layer map**.

## WebAssembly coordinate decoder

`assets/coords.wat` is the source for `assets/coords.wasm`. It converts big-endian signed 32-bit `XY` record coordinates in place and returns each record's integer bounding box.

# GDS Viewer

## Browser-only viewer

With **Performance mode off**, the browser prepares all selected layers in memory after the overview opens. Wait for **Preparing full detail** to finish. Zooming then uses the same geometry everywhere, with a uniform transition from the overview. The GPU caches up to 128 MiB of recently drawn rectangle buffers. Very large layouts can require several GB of system memory.

With **Performance mode on**, the browser draws the current viewport on demand. To avoid allocating the full index, enable this mode before opening a large layout. Switching back to Performance mode keeps an existing index available until the layout is replaced or the page reloads.

Open **GDS Viewer.html** in a recent Edge or Chrome browser for offline viewing. Generate this standalone file from a checkout with `python scripts/offline.py` (standard library only). Alternatively serve the repository as a static website, including the assets directory. All GDSII and GDS.GZ parsing and rendering run in the browser. The static page never sends design files to a server.

The worker uses WebAssembly for coordinate decoding, walks cell references and arrays, and rasterizes each visible layer locally. At high zoom it adds 3D relief for rectangles. Other polygons and paths are drawn on the layer surfaces. This is a visual preview. Custom path extensions and absolute transform flags are not implemented, and large files can exceed browser memory limits. Use the KLayout launcher for OASIS, geometry verification and detailed polygon meshes.

Run `python test_static.py offline` with the test layout and Playwright installed to exercise a disconnected browser. Use `python test_static.py wrapper` with WRAPPER set for the static large-layout test.

## Desktop KLayout viewer

Double-click **Start Viewer.cmd** on Windows. Keep its window open and use **Ctrl+C** there to stop the server. The browser opens on a loopback port. The launcher needs Python 3.10+ and installs missing dependencies in `.deps` on first use. To run manually, install `requirements.txt` and run `python viewer.py`.

## Opening a layout

Drop a GDSII, gzipped GDSII or OASIS layout into the dashed box or click anywhere inside to browse. **View sample chip** appears only if the local demo is installed. To replace the current chip, drop another file onto the canvas or click **Import GDS**. The previous chip stays interactive during conversion. **Cancel** stops the upload or requests a stop at the next conversion checkpoint.

Choose a top cell when prompted. **Layer map** lets you change the order, names, inclusion and materials. For an unrecognized process with more than 16 pairs this opens before rendering so you can select a smaller stack. The last included layer uses the gold finish. Vias start unchecked.

Drag to orbit, Shift-drag or right-drag to pan, scroll or pinch to zoom. In exploded mode, click a layer name to isolate it and **All layers** to return to the checked subset. Click the canvas for arrow keys, +/− and Home. Under **Customize → Gold layer**, choose which layer gets the gold finish. It starts on the highest layer of each layout. The two layers swap colors without changing visibility, order or geometry. **Restore defaults** returns gold to the top layer and resets the palette and spacing.

## Geometry and privacy

KLayout reads hierarchy, arrays, transformations, paths, boxes and polygons. The converter tiles Manhattan rectangles, triangulates remaining polygons and extrudes their perimeter edges. Small designs are verified before display. For large designs the overview comes directly from the KLayout hierarchy. As you zoom, each requested mesh tile is decoded and compared with its source region by integer-grid XOR before delivery. The rest of the die is not exhaustively checked at import time. Text is omitted. The ruler uses the file's database units.

The GF180 preset in `assets/example-stack.json` is inferred when all ten pairs exist. The [SKY130 layer reference](https://skywater-pdk.readthedocs.io/en/main/rules/layers.html) supplies drawing pairs for `assets/sky130-stack.json`. Its preset requires diffusion, poly, local interconnect, mcon, Metal 1, Via 1 and Metal 2. Other processes default to numeric layer/datatype order. Confirm the suggested map against your technology files. The slab, film thicknesses, materials and vertical distances are illustrative. No process extraction or DRC is performed.

The GF180 preset also includes Via 4 (41/0) and Metal 5 (81/0) when both are present, as in the five-metal wrapper.

## Large layouts

Files starting at 16 MiB or one million expanded shapes use progressive rendering. You can rotate, select layers and zoom while **Refining** is visible. KLayout draws a supersampled overview first. Workers calculate full-resolution area coverage in strips, with a 5760-pixel composite for the standard GF180 and SKY130 stacks. On zoom, KLayout renders the visible area of all displayed layers in a single request. The browser keeps the last sharp view where it still covers the screen, then shows the new masks together. Exact 3D geometry replaces the flat detail once the visible tiles are ready. Offscreen geometry is evicted above a 256 MiB cache target.

The server uses up to ten worker processes, bounded by processor count and estimated free memory on Windows. Workers cache the current layout to avoid reparsing for each request. Reopening an identical file in the same session reuses its completed or active conversion after the local file transfer. Complex geometry, extreme arrays or many layers can still exceed memory, disk or GPU capacity. Use trusted files.

Files are processed locally. The server keeps imports and generated models in a temporary directory until normal shutdown. A forced exit may leave temporary data. Appearance settings use browser storage. The optional local `demo/` contains geometry from the portfolio project and is ignored by Git. A fresh checkout starts with an import prompt. Do not publish generated models without permission.

## Verification

Set the `WRAPPER` environment variable to the five-metal wrapper GDS path, then run `python test_viewer.py wrapper refine` to measure the first fully painted view, repeat open and background refinement. The benchmark also requests zoom geometry and checks for all twelve layer controls.

With Edge and Python Playwright installed, run `python test_viewer.py` with the demo present for the UI and gzip drop tests. Run `python test_viewer.py real` to repeat the portfolio import using its original local Downloads path and compare with the original renderer when present. The self-contained `python test_viewer.py flat` and `python test_viewer.py large` tests generate 2.2 million rectangles as flat GDSII and hierarchical OASIS respectively. The tests start their own ephemeral loopback server.

To regenerate the optional reference in an unused directory, use the following commands in PowerShell.

```powershell
$env:PYTHONPATH = ".deps"
python scripts/build.py "path/to/tt_um_ace_dynoputer.gds" --map assets/example-stack.json --title AceputerV2 --out demo --pixels 4096
```

The reference uses top cell `tt_um_ace_dynoputer` at 0.001 µm/DBU with bounds (0,0) to (1440320,736960). The ten selected pairs passed XOR. The preset omits 0/0, 21/0, 21/10, 31/0, 32/0, 34/10, 36/10, 42/10, 46/10, 55/0, 63/63, 108/5, 112/1, 115/5, 204/0 and 204/10. The 0/0 outline sets the reference die bounds.

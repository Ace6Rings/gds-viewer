# GDS Viewer

Double-click **Start Viewer.cmd** on Windows. Keep its window open and use **Ctrl+C** there to stop the server. The browser opens on a loopback port. The launcher needs Python 3.10+ and installs missing dependencies in `.deps` on first use. To run manually, install `requirements.txt` and run `python viewer.py`.

## Opening a layout

Drop a GDSII file onto the viewport or click **Import GDS**. Pick a root for a multi-root layout. The previous chip stays interactive during conversion. A dense layout can take minutes. **Layer map** edits order, names, inclusion and materials after import. For more than 16 unrecognized pairs, choose the map before rendering. The last included layer uses the gold finish. Vias start unchecked.

Drag to orbit, Shift-drag or right-drag to pan, scroll or pinch to zoom. In exploded mode, click a layer name to isolate it and **All layers** to return to the checked subset. Click the canvas for arrow keys, +/− and Home. Use Customize for finishes and layer spacing.

## Geometry and privacy

KLayout reads hierarchy, arrays, transformations, paths, boxes and polygons. The converter merges each selected pair, tiles Manhattan rectangles, triangulates remaining polygons and extrudes their perimeter edges. Before displaying a model it decodes the geometry back onto the database grid and checks that its symmetric difference with each source region is empty. Text is omitted. The ruler uses the file's database units.

The GF180 preset in `assets/example-stack.json` is inferred when all ten pairs exist. Other processes default to numeric layer/datatype order with illustrative materials. Confirm the map against your technology files. The slab, film thicknesses, colors and vertical distances are illustrative. No process extraction or DRC is performed. Large arrays, many layers and dense angled meshes can exceed RAM or GPU capacity. Use trusted files. Unresolved references and geometry mismatches stop conversion.

Files are processed locally. The server keeps imports and generated models in a temporary directory until normal shutdown. A forced exit may leave temporary data. Appearance settings use browser storage. The optional local `demo/` contains geometry from the portfolio project and is ignored by Git. A fresh checkout starts with an import prompt. Do not publish generated models without permission.

## Verification

With Edge and the Python Playwright package installed, run `python test_viewer.py` in this workspace with the demo present. Run `python test_viewer.py real` to repeat the portfolio import using its original local Downloads path. The tests start their own ephemeral loopback server.

To regenerate the optional reference in an unused directory, use the following commands in PowerShell.

```powershell
$env:PYTHONPATH = ".deps"
python scripts/build.py "path/to/tt_um_ace_dynoputer.gds" --map assets/example-stack.json --title AceputerV2 --out demo --pixels 4096
```

The reference uses top cell `tt_um_ace_dynoputer` at 0.001 µm/DBU with bounds (0,0) to (1440320,736960). The ten selected pairs passed XOR. The preset omits 0/0, 21/0, 21/10, 31/0, 32/0, 34/10, 36/10, 42/10, 46/10, 55/0, 63/63, 108/5, 112/1, 115/5, 204/0 and 204/10. The 0/0 outline sets the reference die bounds.

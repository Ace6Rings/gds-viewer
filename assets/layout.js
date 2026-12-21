// Geometry and material are independent. The same masks are used for a
// single layer, all separated layers, and the composed top surface.
function createLayoutRenderer(redraw) {
  // Material indices are shared by any number of physical layers.
  const layers = gdsModel.layers.map((spec,index) => ({
    ...spec, index, id:index, visible:spec.role !== 'via',
    overview: Float32Array.from(gdsModel.overview[index], n => n * gdsModel.unit)
  }));
  function makeMesh(layer,t,e,x=0,y=0) {
    layer.capLength = t.length*1.5;
    const vertices = new Float32Array(layer.capLength+e.length*4.5);
    let pos=0;
    function vertex(points,i,z) {
      vertices[pos++]=x+points[i]*gdsModel.unit;
      vertices[pos++]=y+points[i+1]*gdsModel.unit;
      vertices[pos++]=z;
    }
    for (let i=0;i<t.length;i+=2) vertex(t,i,1);
    for (let i=0;i<e.length;i+=4) {
      for (const k of [0,1,2,2,1,3]) {
        const j=i+2*(k&1);
        vertex(e,j,k>>1);
      }
    }
    layer.mesh = vertices;
  }
  for (const layer of layers) {
    if (gdsModel.local) {
      const image = gdsModel.images[layer.index];
      layer.mask = document.createElement('canvas');
      layer.mask.width = image.width;
      layer.mask.height = image.height;
      layer.mask.getContext('2d').drawImage(image,0,0);
      image.close();
    }
    makeMesh(layer,layer.triangles || [],layer.edges || []);
    layer.triangles = layer.edges = null;
  }
  gdsModel.layers = gdsModel.overview = null;
  // Film colors are independent so the metal remains distinct at any zoom.
  const finishes = {
    original: {
      swatch: '#16382f, #5e9f8c 38%, #ecda95 58%, #31464d',
      reflection: ['#e0a878','#6fe9b0','#59c6b6','#948ace','#d36b6e'],
      lightLeft: [.80,1.12,1.02], lightRight: [1.10,.92,1.15],
      coat: ['#244237','#23544f','#163a44','#362e41']
    },
    blue: {
      swatch: '#193053, #5685ca 33%, #87c7d6 50%, #ffd196 69%, #35305a',
      metals: ['#4b7895','#ad806e','#e3c5a4','#7185ad','#9abad4',
               '#76b4ca','#e9bb8b','#91b6ee','#bed9f1','#ffd29b'],
      face: ['#0d1831','#183768','#174252','#211e42'],
      reflection: ['#e9b88d','#7ddcd9','#408df5','#9487e7','#f6b888'],
      lightLeft: [.86,1.15,1.08], lightRight: [1.14,.94,1.16],
      coat: ['#11344b','#185164','#1c336b','#352953'],
      inkBase: [112,147,189]
    },
    red: {
      swatch: '#130d10, #b51d17 32%, #ff7427 53%, #ffca60 68%, #390a10',
      metals: ['#6a2721','#b4481d','#ffc474','#8b5943','#ed6827',
               '#be4b1c','#ff9639','#c42817','#ff7f24','#ffb440'],
      face: ['#100b10','#5a0e0b','#662005','#180b10'],
      reflection: ['#df531d','#ff3415','#d62d0c','#ff922a','#cf2616'],
      lightLeft: [1.14,.74,.56], lightRight: [1.13,1.08,.74],
      coat: ['#0e0909','#480c06','#351006','#110a0d'],
      coatFloor: .26, reflectionStrength: .70, detailStrength: .16
    },
    pink: {
      swatch: '#442940, #cc86ab 30%, #f1b3bd 48%, #ffdaa0 63%, #709789',
      metals: ['#72978a','#ac7772','#ecc69b','#987ba7','#daa985',
               '#c090ad','#dcbadc','#f0b2c4','#9dc9b4','#ffdaa0'],
      face: ['#231930','#49283d','#572738','#213734'],
      reflection: ['#9576b7','#de79ad','#f594a3','#e4b080','#77d5af'],
      lightLeft: [1.06,.92,1.12], lightRight: [1.02,1.06,.94],
      coat: ['#302139','#4c2b44','#562e3b','#253e36'],
      inkBase: [184,132,156]
    }
  };
  let finish = finishes.original;
  function setFinish(name, goldIndex) {
    // Swap only the finishes. Geometry, thickness and visibility stay with each layer.
    const top = layers.at(-1);
    const gold = layers[goldIndex] ?? top;
    finish = finishes[name];
    layers.forEach(layer => {
      const style = layer === gold ? top : layer === top ? gold : layer;
      layer.recolored = style !== layer;
      layer.gold = layer === gold;
      const i = style.material;
      layer.color = finish.metals?.[i] ?? style.metal;
      layer.tint = layer.color.slice(1).match(/../g).map(x => parseInt(x,16)/255);
      // Give the buried masks a common undertone while leaving exposed
      // traces and their highlights in the full metal color.
      layer.ink = finish.inkBase
        ? '#' + layer.tint.map((value,k) => Math.round(.72*value*255 + .28*finish.inkBase[k])
            .toString(16).padStart(2,'0')).join('')
        : finish.metals?.[i] ?? style.pigment;
      if (gdsModel.local && !finish.metals) {
        layer.ink = ({0:'#509a87',3:'#58afbf',5:'#63d9be',7:'#c2e2bb'})[i] ?? layer.ink;
      }
      layer.filmCache = null;
      layer.filmStamp = null;
      layer.bareFilmCache = null;
      layer.bareFilmStamp = null;
    });
    finishVersion++;
    invalidateSnapshot();
    redraw();
  }
  const {columns, rows, unit} = gdsModel;
  const size = gdsModel.tile * unit;
  const tiles = new Map();
  let source, gpu, blend = 0, relief = 0, fullOpacity = 0, snapshotOpacity = 0, lastFrame = 0, filmBuildsLeft = 0;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  try { gpu = createPrisms(); } catch (err) { console.warn('Using software 3D', err); }

  function loadLayout() {
    if (!source) {
      source = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'tiles.js';
        script.onload = () => resolve(window.gdsTiles);
        script.onerror = reject;
        document.head.append(script);
      });
    }
    return source;
  }

  async function unpack(index, x, y) {
    let compressed;
    if (gdsModel.streamed) {
      const response = await fetch('tiles/'+index+'.bin');
      if (!response.ok) throw Error('Missing layout tile '+index);
      compressed = response.body;
    } else {
      const data = (await loadLayout())[index];
      compressed = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))]).stream();
    }
    const stream = compressed.pipeThrough(new DecompressionStream('deflate'));
    const buffer = await new Response(stream).arrayBuffer();
    const layers = [];
    // Per layer: rectangle count followed by four uint32 arrays.
    // X and Y are delta-coded in the original database grid.
    for (let pos = 0; pos < buffer.byteLength;) {
      const entry = {};
      if (gdsModel.progressive) {
        const [caps,edges] = new Uint32Array(buffer,pos,2);
        pos += 8;
        if (caps) {
          makeMesh(entry,new Int32Array(buffer,pos,caps),
                   new Int32Array(buffer,pos+4*caps,edges),x,y);
          entry.clip = [x,y,x+size,y+size];
        }
        pos += (caps+edges)*4;
      }
      const count = new DataView(buffer).getUint32(pos, true);
      const coords = new Uint32Array(buffer, pos + 4, count * 4);
      for (let i = 1; i < count; i++) {
        coords[i] += coords[i - 1];
        coords[count + i] += coords[count + i - 1];
      }
      const rects = new Float32Array(count * 4);
      for (let i = 0; i < count; ++i) {
        rects[i*4] = x + coords[i] * unit;
        rects[i*4+1] = y + coords[count+i] * unit;
        rects[i*4+2] = coords[2*count+i] * unit;
        rects[i*4+3] = coords[3*count+i] * unit;
      }
      entry.rects=rects;
      layers.push(entry);
      pos += 4 + coords.byteLength;
    }
    return layers;
  }

  // Cull each layer independently. In an exploded view the same viewport
  // covers a different region of silicon on each level of the stack.
  function boundsAt(v, layer, z) {
    const dx = (v.w/2 - v.x)/v.scale;
    const dy = ((v.h/2 - v.y)/v.scale + z*v.u)/v.t;
    const cx = dx*v.c + dy*v.s, cy = dy*v.c - dx*v.s;
    const pad = 2 + layer.thickness*v.u/v.t;
    const rx = (v.w*Math.abs(v.c) + v.h*Math.abs(v.s)/v.t)/(2*v.scale) + pad;
    const ry = (v.w*Math.abs(v.s) + v.h*Math.abs(v.c)/v.t)/(2*v.scale) + pad;
    return {left:cx-rx,right:cx+rx,top:cy-ry,bottom:cy+ry};
  }

  function smoothstep(low, high, value) {
    const t = Math.max(0, Math.min(1, (value-low)/(high-low)));
    return t*t*(3 - 2*t);
  }

  // Render the current field of view as a single set of sharp masks. Only
  // the newest camera position waits behind an active raster request.
  let desired, snapshot, fetching = false, timer, failedKey, streaming, pendingWindows, finishVersion = 0;
  function disposeSnapshot(snap, releaseGpu = false) {
    if (!snap) return;
    for (const region of snap.masks.values()) {
      if (region.isBitmap) region.mask.close();
    }
    if (releaseGpu) gpu?.releaseRegions();
  }
  function invalidateSnapshot() {
    clearTimeout(timer);
    timer = null;
    if (snapshot) {
      disposeSnapshot(snapshot, true);
      snapshot = null;
    }
    desired = failedKey = pendingWindows = null;
  }
  // A frame started earlier in the gesture is still useful if it covers
  // the new camera at a compatible resolution.
  let visibleBounds = [];
  function covers(masks, maxStepRatio = Infinity, minStepRatio = 0) {
    return masks && visibleBounds.every(([index,l,t,r,b,step])=>{
      const region = masks.get(index);
      if (!region) return false;
      const rect = region.rect;
      if (rect[0]>l || rect[1]>t || rect[0]+rect[2]<r || rect[1]+rect[3]<b) return false;
      if (step && region.step) {
        if (region.step > step * maxStepRatio || region.step < step * minStepRatio) return false;
      }
      return true;
    });
  }
  function requestViewport(v) {
    if (!gdsModel.viewport) return;
    const windows = [];
    visibleBounds = [];
    if (v.zoom > 1.04 && v.scale > 1.05) {
      const tiled = v.stack.filter(item => item.layer.tiled);
      const limit = Math.min(3200,Math.floor(Math.sqrt(60000000/Math.max(1,tiled.length))));
      for (const {layer,z} of tiled) {
        const box = boundsAt(v,layer,v.gap ? z : 0);
        const left = Math.max(0,box.left), top = Math.max(0,box.top);
        const right = Math.min(v.width,box.right), bottom = Math.min(v.height,box.bottom);
        if (right<=left || bottom<=top) continue;
        // Quantize step slightly so micro-zoom jitter hits the cached sharp mask.
        const pad = (gdsModel.local ? 240 : 64)/v.cssScale;
        const x = Math.max(0,Math.floor((left-pad)/unit));
        const y = Math.max(0,Math.floor((top-pad)/unit));
        const w = Math.min(right+pad,v.width)/unit-x;
        const h = Math.min(bottom+pad,v.height)/unit-y;
        if (w<=0 || h<=0) continue;
        const rawStep = Math.max(1,Math.ceil(Math.max(w,h)/limit),Math.floor(.65/(v.scale*unit)));
        const step = gdsModel.local && rawStep > 2 ? Math.ceil(rawStep / 2) * 2 : rawStep;
        visibleBounds.push([layer.index,left,top,right,bottom,step]);
        const polished = gdsModel.local && layer.gold && !finish.metals;
        windows.push(gdsModel.local
          ? [layer.index,x,y,step,Math.ceil(w/step),Math.ceil(h/step),polished?null:layer.ink]
          : [layer.index,x,y,step,Math.ceil(w/step),Math.ceil(h/step)]);
      }
    }
    const key = windows.length ? JSON.stringify(windows) : null;
    // Reuse the existing sharp mask during small pans and smooth zoom frames
    // when it already covers the visible region at an appropriate resolution.
    const goodEnough = !!(key && snapshot && covers(snapshot.masks, v.zooming ? 2.2 : 1.32, 0.45));
    const urgent = !!(key && gdsModel.local && !covers(snapshot?.masks, 2.5, 0));
    if (key !== desired) {
      desired = key;
      pendingWindows = windows.length ? windows : null;
      clearTimeout(timer);
      if (key && !goodEnough && key !== snapshot?.key) {
        if (gdsModel.local) {
          // Keep smooth zoom frames free of worker stalls; refine promptly once
          // zooming settles, or after a short debounce if way outside the cache.
          const delay = v.zooming ? (urgent ? 220 : 140) : (urgent ? 55 : 100);
          streaming = false;
          timer = setTimeout(fetchViewport, delay);
        } else {
          streaming = false;
          timer = setTimeout(fetchViewport, 65);
        }
      }
    } else if (key && !v.zooming && !goodEnough && !fetching && !timer && key !== snapshot?.key && key !== failedKey) {
      // Zoom animation just settled on a frame that could use sharper detail.
      timer = setTimeout(fetchViewport, 45);
    }
    v.viewportReady = !!key && (snapshot?.key === key || goodEnough);
    v.partial = !!(key && snapshot && !covers(snapshot.masks));
    v.masks = key && (gdsModel.local || !v.partial) ? snapshot?.masks : null;
  }

  async function fetchViewport() {
    timer = null;
    const key = desired;
    const windows = pendingWindows;
    const version = finishVersion;
    if (!key || fetching || key === snapshot?.key || key === failedKey) return;
    fetching = true;
    try {
      if (gdsModel.local) {
        const parsed = windows || JSON.parse(key);
        const results = await gdsModel.render(parsed);
        const masks = new Map();
        parsed.forEach(([index,x,y,step,w,h,ink],i)=>{
          const {image,mesh} = results[i];
          if (ink) {
            // Non-gold masks are already tinted in the worker; draw the ImageBitmap directly.
            masks.set(index,{mask:image,isBitmap:true,ink,step,mesh,rect:[x*unit,y*unit,w*step*unit,h*step*unit]});
          } else {
            const mask = document.createElement('canvas');
            mask.width=w; mask.height=h;
            mask.getContext('2d').drawImage(image,0,0);
            image.close();
            masks.set(index,{mask,isBitmap:false,step,mesh,rect:[x*unit,y*unit,w*step*unit,h*step*unit]});
          }
        });
        const nextSnap = {key,masks};
        if (version === finishVersion && desired && (desired===key || covers(masks) || !covers(snapshot?.masks))) {
          const prev = snapshot;
          snapshot = nextSnap;
          // Crossfade newly arrived detail softly over the previous surface.
          snapshotOpacity = reducedMotion.matches ? 1 : (prev ? 0.18 : 0);
          disposeSnapshot(prev, true);
          redraw();
        } else {
          disposeSnapshot(nextSnap, false);
        }
        return;
      }
      const response = await fetch('viewport',{method:'POST',headers:{'X-GDS':'local'},body:key});
      if (!response.ok) throw Error('Viewport status '+response.status);
      const buffer = await response.arrayBuffer();
      if (desired !== key) return;
      const view = new DataView(buffer);
      const masks = new Map();
      let pos = 0;
      await Promise.all(JSON.parse(key).map(async ([index,x,y,step,w,h]) => {
        const length = view.getUint32(pos,true);
        pos += 4;
        const image = new Blob([new Uint8Array(buffer,pos,length)],{type:'image/png'});
        pos += length;
        const bitmap = await createImageBitmap(image);
        const mask = document.createElement('canvas');
        mask.width = w;
        mask.height = h;
        mask.getContext('2d').drawImage(bitmap,0,0);
        bitmap.close();
        masks.set(index,{mask,step,rect:[x*unit,y*unit,w*step*unit,h*step*unit]});
      }));
      if (key === desired) {
        snapshot = {key,masks};
        redraw();
      }
    } catch (error) {
      failedKey = key;
      console.warn('Using overview until geometry is ready',error);
    } finally {
      fetching = false;
      // If the camera moved while a worker render was in flight, schedule a
      // trailing refresh for the latest view instead of stalling until next input.
      if (desired && desired !== key && !timer && desired !== snapshot?.key && desired !== failedKey) {
        timer = setTimeout(fetchViewport, gdsModel.local ? 40 : 0);
      }
    }
  }

  let inflight=0, cacheBytes=0, epoch=0, queue=[];
  const maxBytes=256*1024*1024;
  function pump() {
    // Reserve a localhost connection for the viewport and replace queued
    // work on every camera change. Tile completions do not repaint the die.
    while (inflight < 5 && queue.length) {
      const i = queue.pop();
      if (tiles.has(i)) continue;
      const tile = {used:epoch};
      tiles.set(i,tile);
      inflight++;
      unpack(i,(i%columns)*size,Math.floor(i/columns)*size).then(data=>{
        if (tiles.get(i)!==tile) return;
        tile.data=data;
        tile.bytes=data.reduce((sum,layer)=>sum+layer.rects.byteLength+(layer.mesh?.byteLength||0),0);
        cacheBytes+=tile.bytes;
      }).catch(error=>{
        tile.failed=true;
        console.warn('Using the mask for tile '+i,error);
      }).finally(()=>{
        inflight--;
        pump();
        if (!queue.length && !inflight) redraw();
      });
    }
  }

  // Collect intersecting spatial bins and coalesce contiguous [begin, end]
  // ranges so WebGL draws directly from one immutable buffer with minimal calls.
  function visibleResidentBins(layer, box) {
    const bins = layer.bins;
    if (!bins?.length || !layer.resident?.length) return null;
    const out = [];
    for (let i = 0; i < bins.length; i += 6) {
      if (bins[i] > box.right || bins[i + 1] > box.bottom || bins[i + 2] < box.left || bins[i + 3] < box.top) continue;
      const begin = bins[i + 4], end = bins[i + 5];
      if (out.length && out[out.length - 1] === begin) {
        out[out.length - 1] = end;
      } else {
        out.push(begin, end);
      }
    }
    return out.length ? out : null;
  }

  // Fallback for software renderer when WebGL2 is unavailable.
  function residentRects(layer,box) {
    const a=layer.resident;
    if (!a?.length) return;
    const out=layer.visibleRects ??= new Float32Array(a.length);
    let n=0;
    const bins=layer.bins;
    for(let i=0;i<bins.length;i+=6) {
      if(bins[i]>box.right || bins[i+1]>box.bottom || bins[i+2]<box.left || bins[i+3]<box.top) continue;
      for(let j=bins[i+4];j<bins[i+5];j+=4) {
        if(a[j]>box.right || a[j+1]>box.bottom || a[j]+a[j+2]<box.left || a[j+1]+a[j+3]<box.top) continue;
        out[n++]=a[j]; out[n++]=a[j+1]; out[n++]=a[j+2]; out[n++]=a[j+3];
      }
    }
    return out.subarray(0,n);
  }

  function buildFullGrid(bins) {
    if (bins.length <= 128) return null;
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < bins.length; i++) {
      const b = bins[i].box;
      if (b[0] < bounds[0]) bounds[0] = b[0];
      if (b[1] < bounds[1]) bounds[1] = b[1];
      if (b[2] > bounds[2]) bounds[2] = b[2];
      if (b[3] > bounds[3]) bounds[3] = b[3];
    }
    const sx = bounds[2] - bounds[0], sy = bounds[3] - bounds[1];
    if (!(sx > 0 || sy > 0)) return null;
    const dim = Math.min(32, Math.max(4, Math.ceil(Math.sqrt(bins.length / 16))));
    const invX = sx > 0 ? dim / sx : 0, invY = sy > 0 ? dim / sy : 0;
    const buckets = new Map();
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i], b = bin.box;
      const cx = Math.min(dim - 1, Math.max(0, Math.floor(((b[0] + b[2]) * 0.5 - bounds[0]) * invX)));
      const cy = Math.min(dim - 1, Math.max(0, Math.floor(((b[1] + b[3]) * 0.5 - bounds[1]) * invY)));
      const id = cy * dim + cx;
      let cell = buckets.get(id);
      if (!cell) buckets.set(id, cell = { box: [Infinity, Infinity, -Infinity, -Infinity], bins: [] });
      if (b[0] < cell.box[0]) cell.box[0] = b[0];
      if (b[1] < cell.box[1]) cell.box[1] = b[1];
      if (b[2] > cell.box[2]) cell.box[2] = b[2];
      if (b[3] > cell.box[3]) cell.box[3] = b[3];
      cell.bins.push(bin);
    }
    return [...buckets.values()];
  }

  let fullReady=false, fullFallback=false, preparing, prepEpoch=0;
  const prewarmQueue = [];
  let prewarmScheduled = false;
  function drainPrewarm() {
    prewarmScheduled = false;
    while (prewarmQueue.length) {
      const item = prewarmQueue.shift();
      const { index, entry } = item;
      if (layers[index]?.full === entry && entry.rects?.byteLength && gpu) {
        if (gpu.prewarmLayer(layers[index], entry.rects)) {
          // Free the duplicate JS copy once the layer resides in GPU VRAM.
          entry.rects = null;
        } else if ((item.attempts || 0) < 2) {
          item.attempts = (item.attempts || 0) + 1;
          prewarmQueue.push(item);
        }
        break;
      }
    }
    if (prewarmQueue.length) schedulePrewarm();
  }
  function schedulePrewarm() {
    if (prewarmScheduled || !prewarmQueue.length) return;
    prewarmScheduled = true;
    const schedule = window.requestIdleCallback || (fn => setTimeout(fn, 16));
    schedule(drainPrewarm);
  }
  function attachFullLayer(i, entry) {
    entry.grid = buildFullGrid(entry.bins);
    layers[i].full = entry;
    // Upload each layer straight to GPU VRAM as it arrives and immediately
    // release the duplicate JS ArrayBuffer so RAM stays flat at 1 layer peak.
    if (gpu && entry.rects?.byteLength) {
      if (gpu.prewarmLayer(layers[i], entry.rects)) {
        entry.rects = null;
      } else {
        prewarmQueue.push({ index: i, entry, attempts: 1 });
        schedulePrewarm();
      }
    }
  }
  function prepare(progress, onStatus) {
    if (fullReady) return Promise.resolve({ tooLarge: false, quality: layers.some(l => l.full?.quality === 'incomplete') ? 'incomplete' : (layers.some(l => l.full?.quality === 'adaptive') ? 'adaptive' : 'exact') });
    if (fullFallback) return Promise.resolve({ tooLarge: true, quality: 'fallback' });
    const visibleIndices = layers.filter(l => l.visible).map(l => l.index);
    const total = visibleIndices.length;
    const myEpoch = prepEpoch;
    const gpuStats = gpu?.getMemoryStats?.();
    const gpuBudget = gpuStats
      ? { budgetBytes: gpuStats.budgetBytes, maxLayerBufferBytes: gpuStats.maxLayerBufferBytes }
      : undefined;
    if (!preparing) preparing = gdsModel.prepare((count, layerIndex, geometry) => {
      if (myEpoch !== prepEpoch) return;
      if (geometry && typeof layerIndex === 'number' && !layers[layerIndex].full) {
        attachFullLayer(layerIndex, geometry);
        redraw();
      }
      progress(count, total);
    }, visibleIndices, gpuBudget, status => {
      if (myEpoch !== prepEpoch) return;
      onStatus?.(status);
    }).then(all => {
      if (myEpoch !== prepEpoch) return { cancelled: true };
      if (all?.tooLarge) {
        // Free partial full-detail memory immediately and stream exact viewports.
        for (const layer of layers) layer.full = null;
        prewarmQueue.length = 0;
        gpu?.releaseFull();
        fullFallback = true;
        fullReady = false;
        redraw();
        return { tooLarge: true, reason: all.reason, quality: 'fallback' };
      }
      layers.forEach((layer, i) => {
        if (!layer.full && all[i]) attachFullLayer(i, all[i]);
      });
      fullReady = true;
      redraw();
      return {
        tooLarge: false,
        quality: all.quality || (all.truncated ? 'incomplete' : (all.anyLossy ? 'adaptive' : 'exact')),
        anyLossy: !!all.anyLossy,
        truncated: !!all.truncated,
      };
    }).finally(() => { if (myEpoch === prepEpoch) preparing = null; });
    return preparing;
  }

  // The complete index never depends on a camera position. Collect intersecting
  // bins, coalesce contiguous [start, end] ranges per tier into minimal WebGL2
  // draw calls, and mathematically skip tiers whose maximum feature size is
  // strictly below the shader's minFeaturePx cutoff (100% pixel-identical).
  function pushCoalesced(ranges, begin, end) {
    if (end <= begin) return;
    if (ranges.length && ranges[ranges.length - 1] === begin) {
      ranges[ranges.length - 1] = end;
    } else {
      ranges.push(begin, end);
    }
  }
  function minPxFor(op) {
    return op < 1 ? 0.22 + Math.pow(1 - op, 1.35) * 1.9 : 0.22;
  }
  function fullGeometry(v,layer,z,detail,reliefVal=relief) {
    if (!layer.full) return;
    const view=boundsAt(v,layer,z);
    const {rects,bins,grid,tiered}=layer.full;
    const fullOp = v.fullOpacity;
    const collectPaths = !(v.zooming && fullOp < 0.75);
    const visible = collectPaths ? [] : null;
    const hitBins = gpu ? [] : null;
    const midOp = fullOp >= 1 ? 1 : smoothstep(0.12, 0.72, fullOp);
    const fineOp = fullOp >= 1 ? 1 : smoothstep(0.42, 0.98, fullOp);
    const drawMid = midOp > 0 && (2.0 * v.scale >= minPxFor(midOp));
    const drawFine = fineOp > 0 && (0.45 * v.scale >= minPxFor(fineOp));
    function visit(bin) {
      const [l,b,r,t]=bin.box;
      if(l>view.right || r<view.left || b>view.bottom || t<view.top) return;
      if(visible && bin.paths) visible.push(bin);
      if (hitBins) {
        if (tiered ? (bin.me > bin.ms || (drawMid && bin.ce > bin.cs) || (drawFine && bin.fe > bin.fs)) : (bin.end > bin.start)) {
          hitBins.push(bin);
        }
      } else if (rects) {
        if (tiered) {
          if (bin.me > bin.ms) detail.push({layer,z,bin,data:rects.subarray(bin.ms,bin.me),opacity:fullOp,relief:reliefVal});
          if (drawMid && bin.ce > bin.cs) detail.push({layer,z,bin,data:rects.subarray(bin.cs,bin.ce),opacity:midOp,relief:reliefVal});
          if (drawFine && bin.fe > bin.fs) detail.push({layer,z,bin,data:rects.subarray(bin.fs,bin.fe),opacity:fineOp,relief:reliefVal});
        } else if (bin.end > bin.start) {
          detail.push({layer,z,bin,data:rects.subarray(bin.start,bin.end),opacity:fullOp,relief:reliefVal});
        }
      }
    }
    if (grid) {
      for (let i = 0; i < grid.length; i++) {
        const gb = grid[i].box;
        if (gb[0] > view.right || gb[2] < view.left || gb[1] > view.bottom || gb[3] < view.top) continue;
        const list = grid[i].bins;
        for (let j = 0; j < list.length; j++) visit(list[j]);
      }
    } else {
      for (let i = 0; i < bins.length; i++) visit(bins[i]);
    }
    if (hitBins && hitBins.length) {
      // Restore monotonic bin order after 2D grid traversal so contiguous
      // row-major slices coalesce into minimal WebGL2 draw calls.
      if (grid && hitBins.length > 1) {
        hitBins.sort(tiered ? (a, b) => (a.ms - b.ms) || (a.cs - b.cs) || (a.fs - b.fs) : (a, b) => a.start - b.start);
      }
      if (tiered) {
        const macroRanges = [], midRanges = [], fineRanges = [];
        for (let i = 0; i < hitBins.length; i++) {
          const bin = hitBins[i];
          pushCoalesced(macroRanges, bin.ms, bin.me);
          if (drawMid) pushCoalesced(midRanges, bin.cs, bin.ce);
          if (drawFine) pushCoalesced(fineRanges, bin.fs, bin.fe);
        }
        if (macroRanges.length) detail.push({layer,z,data:rects,fullRanges:macroRanges,opacity:fullOp,relief:reliefVal});
        if (midRanges.length) detail.push({layer,z,data:rects,fullRanges:midRanges,opacity:midOp,relief:reliefVal});
        if (fineRanges.length) detail.push({layer,z,data:rects,fullRanges:fineRanges,opacity:fineOp,relief:reliefVal});
      } else if (fullOp >= 1) {
        const ranges = [];
        for (let i = 0; i < hitBins.length; i++) pushCoalesced(ranges, hitBins[i].start, hitBins[i].end);
        detail.push({layer,z,data:rects,fullRanges:ranges,opacity:1,relief:reliefVal});
      } else {
        const coarseRanges = [], fineRanges = [];
        for (let i = 0; i < hitBins.length; i++) {
          const bin = hitBins[i];
          const mid = bin.mid ?? bin.end;
          pushCoalesced(coarseRanges, bin.start, mid);
          if (drawFine) pushCoalesced(fineRanges, mid, bin.end);
        }
        if (coarseRanges.length) detail.push({layer,z,data:rects,fullRanges:coarseRanges,opacity:fullOp,relief:reliefVal});
        if (fineRanges.length) detail.push({layer,z,data:rects,fullRanges:fineRanges,opacity:fineOp,relief:reliefVal});
      }
    }
    if (visible) v.paths.set(layer.index,visible);
  }

  // Bounded LRU cache so native Skia Path2D objects never leak on huge chips.
  const pathCache = new Map();
  const MAX_PATH_CACHE = 256;
  function buildBinPaths(bin) {
    let cached = pathCache.get(bin);
    if (cached) {
      pathCache.delete(bin);
      pathCache.set(bin, cached);
      return cached;
    }
    const paths = bin.paths;
    const fills = new Path2D();
    const strokes = [];
    let hasFill = false;
    for (let i = 0; i < paths.length;) {
      const count = paths[i++], width = paths[i++], cap = paths[i++];
      const end = i + count;
      if (width) {
        const p = new Path2D();
        p.moveTo(paths[i++], paths[i++]);
        while (i < end) p.lineTo(paths[i++], paths[i++]);
        strokes.push({ p, width, cap: cap === 1 ? 'round' : cap === 2 ? 'square' : 'butt' });
      } else {
        hasFill = true;
        fills.moveTo(paths[i++], paths[i++]);
        while (i < end) fills.lineTo(paths[i++], paths[i++]);
      }
    }
    cached = { fills: hasFill ? fills : null, strokes };
    if (pathCache.size >= MAX_PATH_CACHE) pathCache.delete(pathCache.keys().next().value);
    pathCache.set(bin, cached);
    return cached;
  }

  function drawPaths(ctx,bins,layer) {
    if (!bins?.length) return;
    ctx.fillStyle=ctx.strokeStyle=layer.ink;
    for (let b = 0; b < bins.length; b++) {
      const { fills, strokes } = buildBinPaths(bins[b]);
      if (fills) ctx.fill(fills);
      for (let s = 0; s < strokes.length; s++) {
        const st = strokes[s];
        ctx.lineWidth = st.width;
        ctx.lineCap = st.cap;
        ctx.stroke(st.p);
      }
    }
  }

  function geometry(v) {
    const exporting = !!v.exporting;
    if (!exporting) epoch++;
    const now = performance.now();
    const elapsed = Math.max(1,now-lastFrame);
    if (!exporting) lastFrame = now;
    const density = Math.max(v.zoom*.25, v.cssScale*Math.sqrt(Math.max(.5,v.t)));
    // Continuous sliding-scale progression from macro overview to crisp 3D relief.
    const target = v.lite ? smoothstep(2.0,6.8,density) : smoothstep(1.2,4.8,density);
    const lift = smoothstep(1.6,9.5,density);
    let activeBlend = blend;
    let activeRelief = relief;
    if (exporting) {
      activeBlend = target;
      activeRelief = lift;
    } else {
      const step = reducedMotion.matches ? 1 : 1-Math.exp(-Math.min(32,elapsed)/95);
      blend += (target-blend)*step;
      relief += (lift-relief)*step;
      if (Math.abs(target-blend) < .003) blend = target;
      else redraw();
      if (Math.abs(lift-relief) < .003) relief = lift;
      else redraw();
      activeBlend = blend;
      activeRelief = relief;
    }

    if (gdsModel.local && !v.lite && !fullFallback) {
      v.masks=null;
      v.paths=new Map();
      v.viewportReady=fullReady;
      if (exporting) {
        v.fullOpacity = fullReady ? 1 : 0;
      } else {
        // Wide sliding-scale crossfade across the entire die instead of a cliff.
        const fullTarget = fullReady ? smoothstep(1.2,4.8,density) : 0;
        const fullStep = reducedMotion.matches ? 1 : 1-Math.exp(-Math.min(32,elapsed)/95);
        fullOpacity += (fullTarget - fullOpacity) * fullStep;
        if (Math.abs(fullTarget - fullOpacity) < .002) fullOpacity = fullTarget;
        else redraw();
        v.fullOpacity = fullOpacity;
      }
      v.maskOpacity = 0;
    } else {
      if (!exporting) {
        fullOpacity = 0;
        requestViewport(v);
        const maskTarget = v.masks ? smoothstep(1.05,4.2,density) : 0;
        const maskStep = reducedMotion.matches ? 1 : 1-Math.exp(-Math.min(32,elapsed)/110);
        snapshotOpacity += (maskTarget - snapshotOpacity) * maskStep;
        if (Math.abs(maskTarget - snapshotOpacity) < .003) snapshotOpacity = maskTarget;
        else redraw();
        v.maskOpacity = v.masks ? snapshotOpacity : 0;
      } else {
        v.fullOpacity = 0;
        v.maskOpacity = v.masks ? 1 : 0;
      }
    }
    // Warm up the WebGL2 framebuffer & shader PSO right before the sliding scale begins.
    if (!exporting && gpu && density > 1.15 && !v.fullOpacity) gpu.warmup(v.w, v.h);
    // Avoid an abrupt cutoff when returning to the overview.
    const localOpacity = activeBlend * smoothstep(1.15,5.8,density);
    const batches = [], detail = [];
    const missing = new Map();
    let complete = true;
    for (const {layer,z} of v.stack) {
      if (gdsModel.local) {
        if (!v.lite && !fullFallback) {
          if (v.fullOpacity) fullGeometry(v,layer,z,detail,activeRelief);
          continue;
        }
        const region=v.masks?.get(layer.index);
        if (!localOpacity) continue;
        if (region?.mesh?.length)
          detail.push({layer,z,data:region.mesh,region,opacity:localOpacity,relief:activeRelief});
        if (v.partial || !region?.mesh?.length) {
          const box = boundsAt(v,layer,z);
          if (gpu) {
            const residentBins = visibleResidentBins(layer, box);
            if (residentBins) detail.push({layer,z,data:layer.resident,residentBins,opacity:localOpacity,relief:activeRelief});
          } else {
            const rects=residentRects(layer,box);
            if (rects?.length) detail.push({layer,z,data:rects,opacity:localOpacity,relief:activeRelief});
          }
        }
        continue;
      }
      // Large features stay solid, including all of the gold top metal.
      if (layer.mesh.length && (layer.role==='top' || activeBlend))
        batches.push({layer,z,data:layer.mesh,mesh:true,capLength:layer.capLength,opacity:layer.role==='top'?1:activeBlend,relief:layer.role==='top'?1:activeRelief});
      if (layer.overview.length) batches.push({layer,z,data:layer.overview,opacity:1});
      if ((layer.role === 'top' && !layer.tiled) || !window.DecompressionStream ||
          density < (v.lite ? 3.5 : 1.2)) continue;
      const box = boundsAt(v,layer,z);
      const x0 = Math.max(0, Math.floor(box.left/size));
      const y0 = Math.max(0, Math.floor(box.top/size));
      const x1 = Math.min(columns, Math.ceil(box.right/size));
      const y1 = Math.min(rows, Math.ceil(box.bottom/size));
      for (let y=y0;y<y1;y++) {
        for (let x=x0;x<x1;x++) {
          const index = y*columns+x;
          const tile = tiles.get(index);
          if (!tile) {
            const d = (2*x+1-x0-x1)**2+(2*y+1-y0-y1)**2;
            missing.set(index,Math.min(d,missing.get(index) ?? Infinity));
            complete = false;
            continue;
          }
          if (!exporting) tile.used = epoch;
          if (!tile.data) {
            if (!tile.failed) complete = false;
            continue;
          }
          if (!activeBlend || !complete) continue;
          const {rects,mesh,capLength,clip} = tile.data[layer.index];
          const batch={layer,z,opacity:activeBlend,relief:activeRelief};
          if(rects.length) detail.push({...batch,data:rects});
          if(mesh) detail.push({...batch,data:mesh,mesh:true,clip,capLength});
        }
      }
    }
    if (!exporting) {
      queue = [...missing.keys()].sort((a,b)=>missing.get(b)-missing.get(a));
      pump();
    }
    // Publish all visible prisms together, including in the software renderer.
    v.meshReady = complete && detail.length > 0;
    if (v.meshReady) {
      for (const batch of detail) batches.push(batch);
      batches.sort((a,b)=>a.layer.index-b.layer.index);
    }
    if(!exporting && cacheBytes>maxBytes) {
      for(const [index,tile] of tiles) {
        if(cacheBytes<=maxBytes) break;
        if(!tile.data || tile.used===epoch) continue;
        cacheBytes-=tile.bytes;
        tiles.delete(index);
      }
    }
    return batches;
  }

  function maskReady(layer) {
    if (layer.role === 'top' && !layer.tiled) return true;
    if (!layer.mask) {
      const mask = new Image();
      mask.onload = redraw;
      mask.src = 'layers/' + layer.id + '.webp';
      layer.mask = mask;
    }
    if (layer.mask instanceof Image) {
      if (!layer.mask.complete || !layer.mask.naturalWidth) return false;
      // The original WebP is already colored. Allocate a mutable copy only
      // when the user switches finishes, then reuse its exact alpha mask.
      if (!finish.metals && !layer.recolored) return true;
      const mask = document.createElement('canvas');
      mask.width = layer.mask.naturalWidth;
      mask.height = layer.mask.naturalHeight;
      mask.getContext('2d').drawImage(layer.mask,0,0);
      layer.mask = mask;
    }
    if (layer.maskInk !== layer.ink) {
      layer.mask.polish = null;
      const ctx = layer.mask.getContext('2d');
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = layer.ink;
      ctx.fillRect(0,0,layer.mask.width,layer.mask.height);
      layer.maskInk = layer.ink;
    }
    return true;
  }

  // Broad highlights follow the room lights. Tint only the selected metal's
  // alpha mask, preserving the dark channels and the underlying wiring.
  function polish(mask,v,[left,top,width,height]=[0,0,v.width,v.height]) {
    const x = v.c + .23*v.s, y = .23*v.c - v.s;
    const shift = (v.u-.69)*570 + 130*v.s;
    const stamp = [x,y,shift/500].map(n=>Math.round(n*40)).join('/');
    if (mask.polish === stamp) return;
    mask.polish = stamp;
    const ink = mask.getContext('2d');
    const dx=x*width/mask.width, dy=y*height/mask.height;
    const norm=dx*dx+dy*dy;
    const cx=(v.width/2-left)*mask.width/width-shift*dx/norm;
    const cy=(v.height/2-top)*mask.height/height-shift*dy/norm;
    const gradient=ink.createLinearGradient(cx-850*dx/norm,cy-850*dy/norm,
                                            cx+850*dx/norm,cy+850*dy/norm);
    for (const [p,color] of [[0,'#b4df85'],[.21,'#cde997'],[.27,'#faf8c4'],
        [.34,'#d1e698'],[.5,'#efdc94'],[.61,'#ffc887'],[.68,'#fff1cf'],[.8,'#ffb67c'],[1,'#f69c77']])
      gradient.addColorStop(p,color);
    ink.globalCompositeOperation='source-in';
    ink.fillStyle=gradient;
    ink.fillRect(0,0,mask.width,mask.height);
  }

  function coating(ctx, v, layer, separate, z = 0) {
    if (layer.role === 'top' && !layer.tiled) return;
    const sparse = layer.role === 'contact' || layer.role === 'via';
    const opacity = separate ? (sparse ? .96 : .85) : layer.opacity;
    const polished = gdsModel.local && layer.gold && !finish.metals;
    ctx.globalAlpha = polished ? .99 : opacity;
    const region = v.masks?.get(layer.index);
    if (region) {
      const baseAlpha = ctx.globalAlpha;
      const regionAlpha = v.maskOpacity ?? 1;
      if ((v.partial || regionAlpha < 1) && maskReady(layer)) {
        if (polished) polish(layer.mask,v);
        if (regionAlpha < 1) {
          // Draw the full overview underneath so higher-detail masks glide in smoothly.
          ctx.drawImage(layer.mask, 0, 0, v.width, v.height);
        } else {
          // Draw only the 4 outer strips around region.rect using direct source
          // crops, avoiding evenodd path clipping and double-drawing thin traces.
          const [rx,ry,rw,rh] = region.rect;
          const mw = layer.mask.naturalWidth || layer.mask.width;
          const mh = layer.mask.naturalHeight || layer.mask.height;
          const sx = mw / v.width, sy = mh / v.height;
          const cl = Math.max(0, Math.min(v.width, rx));
          const ct = Math.max(0, Math.min(v.height, ry));
          const cr = Math.max(0, Math.min(v.width, rx + rw));
          const cb = Math.max(0, Math.min(v.height, ry + rh));
          if (ct > 0) ctx.drawImage(layer.mask, 0, 0, mw, ct * sy, 0, 0, v.width, ct);
          if (cb < v.height) ctx.drawImage(layer.mask, 0, cb * sy, mw, (v.height - cb) * sy, 0, cb, v.width, v.height - cb);
          if (cb > ct) {
            if (cl > 0) ctx.drawImage(layer.mask, 0, ct * sy, cl * sx, (cb - ct) * sy, 0, ct, cl, cb - ct);
            if (cr < v.width) ctx.drawImage(layer.mask, cr * sx, ct * sy, (v.width - cr) * sx, (cb - ct) * sy, cr, ct, v.width - cr, cb - ct);
          }
        }
      }
      if (!region.isBitmap && region.ink !== layer.ink) {
        region.mask.polish = null;
        const ink = region.mask.getContext('2d');
        ink.globalCompositeOperation = 'source-in';
        ink.fillStyle = region.ink = layer.ink;
        ink.fillRect(0,0,region.mask.width,region.mask.height);
      }
      if (polished && !region.isBitmap) polish(region.mask,v,region.rect);
      if (regionAlpha > 0) {
        ctx.globalAlpha = baseAlpha * regionAlpha;
        ctx.drawImage(region.mask,...region.rect);
        ctx.globalAlpha = baseAlpha;
      }
    } else if (v.fullOpacity) {
      const alpha=ctx.globalAlpha;
      if (v.fullOpacity<1 && maskReady(layer)) {
        if (polished) polish(layer.mask,v);
        ctx.globalAlpha=alpha*(1-v.fullOpacity);
        drawCroppedLayer(ctx,layer.mask,v,layer,z);
      }
      ctx.globalAlpha=alpha*v.fullOpacity;
      drawPaths(ctx,v.paths.get(layer.index),layer);
    } else if (maskReady(layer)) {
      if (polished) polish(layer.mask,v);
      drawCroppedLayer(ctx,layer.mask,v,layer,z);
    }
    ctx.globalAlpha = 1;
  }

  // A tinted overcoat separates the exposed gold from buried routing.
  // Ease in continuously in CSS pixels, independently of render resolution.
  function overcoat(ctx,v) {
    const strength = Math.min(.53, Math.max(finish.coatFloor ?? 0, Math.log2(v.cssScale + .35) * .135));
    if (strength < 0.005) return;
    const coat = ctx.createLinearGradient(0,0,v.width,v.height*.4);
    [0,.32,.62,1].forEach((stop,i) => coat.addColorStop(stop,finish.coat[i]));
    ctx.globalAlpha = strength;
    ctx.fillStyle = coat;
    ctx.fillRect(0,0,v.width,v.height);
    ctx.globalAlpha = 1;
  }

  function paintFilmBase(ctx, v, layer) {
    const warm = layer.role === 'poly' || layer.role === 'contact' || layer.role === 'via';
    const base = ctx.createLinearGradient(0,0,v.width,v.height*.4);
    if (finish.face) {
      [0,.36,.68,1].forEach((stop,i) => base.addColorStop(stop,finish.face[i]));
    } else {
      base.addColorStop(0,warm ? '#281e1b' : '#0c1b1e');
      base.addColorStop(.45,warm ? '#382d24' : '#142b25');
      base.addColorStop(1,warm ? '#2a2021' : '#151d29');
    }
    ctx.fillStyle = base;
    ctx.fillRect(0,0,v.width,v.height);
    if (finish.metals && layer.role !== 'top') {
      ctx.fillStyle = finish.inkBase ? '#090b1480' : '#090b14c4';
      ctx.fillRect(0,0,v.width,v.height);
      ctx.fillStyle = layer.ink + (finish.inkBase ? '13' : '23');
      ctx.fillRect(0,0,v.width,v.height);
    }
  }

  // The upper film carries the broad iridescent reflection. Lower films
  // pick up a little of the color of their own routing.
  function film(ctx, v, layer, z) {
    ctx.save();
    transform(ctx,v,z);
    paintFilmBase(ctx, v, layer);
    coating(ctx,v,layer,true,z);
    ctx.restore();
  }

  function transform(ctx, v, z) {
    ctx.setTransform(v.scale*v.c, v.scale*v.s*v.t, -v.scale*v.s, v.scale*v.c*v.t,
      v.x, v.y - v.scale*v.u*z);
  }

  // Orthographic fallback for browsers without WebGL2. Within a layer all
  // prisms share the same two Z planes, so caps occlude the vertical faces.
  function software(ctx, v, batches) {
    for (const {layer, z, data, opacity, relief=1,mesh,capLength,clip} of batches) {
      ctx.globalAlpha = opacity;
      const caps = new Path2D(), sides = new Path2D(), ends = new Path2D();
      const height = layer.thickness * (.08+.92*relief);
      const dy = height * v.u / v.t;
      const bx = v.s * dy, by = v.c * dy;
      function face(path,x,y,dx,dy) {
        path.moveTo(x,y);
        path.lineTo(x+dx,y+dy);
        path.lineTo(x+dx+bx,y+dy+by);
        path.lineTo(x+bx,y+by);
        path.closePath();
      }
      if (mesh) {
        for(let i=0;i<data.length;i+=9){
          const path = i < capLength ? caps : sides;
          for(let j=i;j<i+9;j+=3){
            const x=data[j]+bx*(1-data[j+2]), y=data[j+1]+by*(1-data[j+2]);
            if(j===i) path.moveTo(x,y); else path.lineTo(x,y);
          }
          path.closePath();
        }
      } else for (let i=0; i<data.length; i+=4) {
        const x=data[i], y=data[i+1], w=data[i+2], h=data[i+3];
        caps.rect(x,y,w,h);
        face(sides,v.s>0 ? x+w : x,y,0,h);
        face(ends,x,v.c>0 ? y+h : y,w,0);
      }
      transform(ctx, v, z+height);
      if(clip){
        ctx.save();
        ctx.beginPath();
        ctx.rect(clip[0],clip[1],size,size);
        ctx.clip();
      }
      ctx.fillStyle = '#25323b';
      ctx.fill(sides);
      ctx.fillStyle = '#544b3b';
      ctx.fill(ends);
      const metal = ctx.createLinearGradient(0,0,v.width,v.height*.25);
      metal.addColorStop(0,layer.color);
      metal.addColorStop(.3,'#fff9dc');
      metal.addColorStop(.5,layer.color);
      metal.addColorStop(.75,'#f6e1c5');
      metal.addColorStop(1,layer.color);
      ctx.fillStyle = metal;
      ctx.fill(caps);
      if(clip) ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  function clear(releaseFull = false) {
    queue = [];
    invalidateSnapshot();
    tiles.clear();
    pathCache.clear();
    if (releaseFull) {
      prepEpoch++;
      preparing = null;
      prewarmQueue.length = 0;
      gpu?.releaseAll();
      fullReady = fullFallback = false;
      for (const layer of layers) layer.full = null;
    }
    for (const layer of layers) {
      layer.filmCache = null;
      layer.filmStamp = null;
      layer.bareFilmCache = null;
      layer.bareFilmStamp = null;
    }
    cacheBytes=0;
    blend = relief = fullOpacity = snapshotOpacity = 0;
  }

  function renderFilmToCache(v, layer, reflect, modeTag, stamp, refBucket) {
    const cacheKey = modeTag === 0 ? 'filmCache' : 'bareFilmCache';
    const stampKey = modeTag === 0 ? 'filmStamp' : 'bareFilmStamp';
    const existing = layer[cacheKey];
    const hasCompatibleKey = existing && layer[stampKey]?.startsWith(finishVersion + '|' + (v.lite ? 'L|' : 'H|') + layer.ink + '|');
    // Stagger cosmetic angle/reflection rebakes across frames (max 2/frame) when
    // a compatible cache already exists, preventing multi-layer hitching spikes.
    if (hasCompatibleKey && (v.zooming || filmBuildsLeft <= 0)) {
      if (!v.zooming) redraw();
      return existing;
    }
    if (hasCompatibleKey) filmBuildsLeft--;
    const long = Math.max(v.width, v.height);
    const maxDim = modeTag === 0 ? (v.lite ? 512 : 1024) : 256;
    const scale = Math.min(1, maxDim / long);
    const cw = Math.max(1, Math.round(v.width * scale));
    const ch = Math.max(1, Math.round(v.height * scale));
    const off = existing || document.createElement('canvas');
    if (off.width !== cw || off.height !== ch) {
      off.width = cw;
      off.height = ch;
    }
    const octx = off.getContext('2d');
    octx.setTransform(scale, 0, 0, scale, 0, 0);
    octx.clearRect(0, 0, v.width, v.height);
    const warm = layer.role === 'poly' || layer.role === 'contact' || layer.role === 'via';
    const base = octx.createLinearGradient(0, 0, v.width, v.height * .4);
    if (finish.face) {
      [0, .36, .68, 1].forEach((stop, i) => base.addColorStop(stop, finish.face[i]));
    } else {
      base.addColorStop(0, warm ? '#281e1b' : '#0c1b1e');
      base.addColorStop(.45, warm ? '#382d24' : '#142b25');
      base.addColorStop(1, warm ? '#2a2021' : '#151d29');
    }
    octx.fillStyle = base;
    octx.fillRect(0, 0, v.width, v.height);
    if (finish.metals && layer.role !== 'top') {
      octx.fillStyle = finish.inkBase ? '#090b1480' : '#090b14c4';
      octx.fillRect(0, 0, v.width, v.height);
      octx.fillStyle = layer.ink + (finish.inkBase ? '13' : '23');
      octx.fillRect(0, 0, v.width, v.height);
    }
    let ready = true;
    if (modeTag === 0) {
      ready = maskReady(layer);
      if (ready) coating(octx, v, layer, true);
    }
    octx.save();
    reflect(v.cssScale, .52, octx);
    octx.restore();
    layer[cacheKey] = off;
    layer[stampKey] = ready ? stamp + refBucket : null;
    return off;
  }

  function drawCroppedLayer(ctx, img, v, layer, z) {
    const box = boundsAt(v, layer, z);
    const cl = Math.max(0, box.left);
    const ct = Math.max(0, box.top);
    const cr = Math.min(v.width, box.right);
    const cb = Math.min(v.height, box.bottom);
    if (cr <= cl || cb <= ct) return false;
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (!iw || !ih) return false;
    const sx = cl * iw / v.width;
    const sy = ct * ih / v.height;
    const sw = (cr - cl) * iw / v.width;
    const sh = (cb - ct) * ih / v.height;
    ctx.drawImage(img, sx, sy, sw, sh, cl, ct, cr - cl, cb - ct);
    return true;
  }

  function paintFilmCached(ctx, v, layer, z, reflect) {
    // Skip layers whose projected quad falls completely outside the viewport.
    const box = boundsAt(v, layer, z);
    if (box.right <= 0 || box.bottom <= 0 || box.left >= v.width || box.top >= v.height) return;
    const f = (!v.lite && layer.full) ? (v.fullOpacity || 0) : 0;
    const sparse = layer.role === 'contact' || layer.role === 'via';
    const polished = gdsModel.local && layer.gold && !finish.metals;
    const pathAlpha = polished ? .99 : (sparse ? .96 : .85);
    // High-resolution export bypasses the 256px offscreen cache so gradients,
    // reflections, and vector paths render crisply at native 4K resolution.
    if (v.exporting) {
      ctx.save();
      transform(ctx, v, z);
      paintFilmBase(ctx, v, layer);
      reflect(v.cssScale, .52, ctx);
      if (f >= 1) {
        const bins = v.paths?.get(layer.index);
        if (bins?.length) {
          ctx.globalAlpha = pathAlpha;
          drawPaths(ctx, bins, layer);
        }
      } else {
        coating(ctx, v, layer, true, z);
      }
      ctx.globalAlpha = 1;
      ctx.restore();
      return;
    }
    // Only bypass the film cache when an actively updated high-res viewport
    // patch mask must be drawn directly over this layer.
    const region = v.masks?.get(layer.index);
    if (region && (v.maskOpacity ?? 1) > 0) {
      film(ctx, v, layer, z);
      ctx.save();
      transform(ctx, v, z);
      reflect(v.cssScale, .52, ctx);
      ctx.restore();
      return;
    }
    // Quantize view angle and reflection strength so zooming/panning (including
    // Performance mode) always hits pre-baked offscreen layer textures with
    // zero repeated soft-light/screen/color-dodge blend passes per frame.
    const refStrength = 0.84 - 0.55 * smoothstep(0, 1, (v.cssScale - 0.75) / 4);
    const baseStamp = finishVersion + '|' + (v.lite ? 'L|' : 'H|') + layer.ink + '|' +
      Math.round(v.c * 60) + '|' + Math.round(v.s * 60) + '|' + Math.round(v.u * 40) + '|';
    const refBucket = Math.round(refStrength * 10);
    const fullStamp = baseStamp + refBucket;
    const bareFilm = layer.bareFilmStamp === fullStamp && layer.bareFilmCache
      ? layer.bareFilmCache
      : renderFilmToCache(v, layer, reflect, 1, baseStamp, refBucket);

    ctx.save();
    transform(ctx, v, z);
    drawCroppedLayer(ctx, bareFilm, v, layer, z);
    if (f < 1 && !(layer.role === 'top' && !layer.tiled) && maskReady(layer)) {
      if (polished) polish(layer.mask, v);
      ctx.globalAlpha = pathAlpha * (1 - f);
      drawCroppedLayer(ctx, layer.mask, v, layer, z);
    }
    if (f > 0) {
      const bins = v.paths?.get(layer.index);
      if (bins?.length) {
        ctx.globalAlpha = pathAlpha * f;
        drawPaths(ctx, bins, layer);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  function draw(ctx, v, paintBase, reflect) {
    filmBuildsLeft = 2;
    const separate = v.gap > 0 || v.solo >= 0;
    const batches = geometry(v);
    if (v.masks || gdsModel.local) v.defaultStack = false;
    ctx.save();
    ctx.resetTransform();
    if (v.solo < 0) {
      transform(ctx,v,0);
      ctx.fillStyle = '#0c1620';
      ctx.fillRect(0,0,v.width,v.height);
      if (!separate) {
        if (v.defaultStack && !finish.metals) paintBase();
        else {
          for (const {layer} of v.stack) coating(ctx,v,layer,false);
          if (v.defaultStack) {
            // Keep fine luminance detail from the high-resolution composite.
            ctx.save();
            ctx.globalCompositeOperation = 'luminosity';
            ctx.globalAlpha = finish.detailStrength ?? .55;
            paintBase();
            ctx.restore();
          }
        }
        overcoat(ctx,v);
      }
      ctx.resetTransform();
    }
    function paintFilm({layer,z}) {
      paintFilmCached(ctx, v, layer, z, reflect);
    }
    if (separate && gpu) v.stack.forEach(paintFilm);
    if (!gpu?.draw(ctx,v,batches,finish)) {
      if (separate) {
        for (const item of v.stack) {
          paintFilm(item);
          software(ctx,v,batches.filter(b => b.layer === item.layer));
        }
      } else software(ctx,v,batches);
    }
    ctx.restore();
  }
  return { draw, clear, prepare, layers, finishes, setFinish, get finish() { return finish; } };
}

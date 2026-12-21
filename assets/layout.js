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
      const i = style.material;
      layer.color = finish.metals?.[i] ?? style.metal;
      layer.tint = layer.color.slice(1).match(/../g).map(x => parseInt(x,16)/255);
      // Give the buried masks a common undertone while leaving exposed
      // traces and their highlights in the full metal color.
      layer.ink = finish.inkBase
        ? '#' + layer.tint.map((value,k) => Math.round(.72*value*255 + .28*finish.inkBase[k])
            .toString(16).padStart(2,'0')).join('')
        : finish.metals?.[i] ?? style.pigment;
    });
    redraw();
  }
  const {columns, rows, unit} = gdsModel;
  const size = gdsModel.tile * unit;
  const tiles = new Map();
  let source, gpu, blend = 0, relief = 0, lastFrame = 0;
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
  let desired, snapshot, fetching = false, timer, failedKey;
  function requestViewport(v) {
    if (!gdsModel.viewport) return;
    const windows = [];
    let covered = !!snapshot;
    if (v.zoom > 1 && v.scale > 1.4) {
      const tiled = v.stack.filter(item => item.layer.tiled);
      const limit = Math.min(3200,Math.floor(Math.sqrt(60000000/Math.max(1,tiled.length))));
      for (const {layer,z} of tiled) {
        const box = boundsAt(v,layer,v.gap ? z : 0);
        const left = Math.max(0,box.left), top = Math.max(0,box.top);
        const right = Math.min(v.width,box.right), bottom = Math.min(v.height,box.bottom);
        if (right<=left || bottom<=top) continue;
        // Keep the preceding sharp image during zoom and small pans.
        const old = snapshot?.masks.get(layer.index)?.rect;
        if (!old || old[0]>left || old[1]>top || old[0]+old[2]<right || old[1]+old[3]<bottom)
          covered = false;
        const pad = 64/v.cssScale;
        const x = Math.max(0,Math.floor((left-pad)/unit));
        const y = Math.max(0,Math.floor((top-pad)/unit));
        const w = Math.min(right+pad,v.width)/unit-x;
        const h = Math.min(bottom+pad,v.height)/unit-y;
        if (w<=0 || h<=0) continue;
        const step = Math.max(1,Math.ceil(Math.max(w,h)/limit),Math.floor(.65/(v.scale*unit)));
        windows.push([layer.index,x,y,step,Math.ceil(w/step),Math.ceil(h/step)]);
      }
    }
    const key = windows.length ? JSON.stringify(windows) : null;
    if (key !== desired) {
      desired = key;
      clearTimeout(timer);
      if (key && key !== snapshot?.key) timer = setTimeout(fetchViewport,65);
    }
    v.viewportReady = !!key && snapshot?.key === key;
    v.masks = key && (covered || v.viewportReady) ? snapshot.masks : null;
  }

  async function fetchViewport() {
    const key = desired;
    if (!key || fetching || key === snapshot?.key || key === failedKey) return;
    fetching = true;
    try {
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
        masks.set(index,{mask,rect:[x*unit,y*unit,w*step*unit,h*step*unit]});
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
      if (desired !== key) fetchViewport();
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

  // Interpolate relief over several zoom steps.
  function geometry(v) {
    epoch++;
    const now = performance.now();
    const elapsed = Math.max(1,now-lastFrame);
    lastFrame = now;
    const density = Math.max(v.zoom*.2, v.cssScale*Math.sqrt(Math.max(.24,v.t)));
    // Resolve the fine lines before raising them. A grazing view otherwise
    // presents almost exclusively side walls as soon as the mesh appears.
    const target = v.lite ? smoothstep(4,8,density) : smoothstep(1.4,4.6,density);
    const lift = smoothstep(2.6,8.4,density);
    const step = reducedMotion.matches ? 1 : 1-Math.exp(-Math.min(32,elapsed)/95);
    blend += (target-blend)*step;
    relief += (lift-relief)*step;
    if (Math.abs(target-blend) < .003) blend = target;
    else redraw();
    if (Math.abs(lift-relief) < .003) relief = lift;
    else redraw();

    requestViewport(v);
    const batches = [], detail = [];
    const missing = new Map();
    let complete = true;
    for (const {layer,z} of v.stack) {
      // Large features stay solid, including all of the gold top metal.
      if (layer.mesh.length && (layer.role==='top' || blend))
        batches.push({layer,z,data:layer.mesh,mesh:true,capLength:layer.capLength,opacity:layer.role==='top'?1:blend,relief:layer.role==='top'?1:relief});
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
          tile.used = epoch;
          if (!tile.data) {
            if (!tile.failed) complete = false;
            continue;
          }
          if (!blend || !complete) continue;
          const {rects,mesh,capLength,clip} = tile.data[layer.index];
          const batch={layer,z,opacity:blend,relief};
          if(rects.length) detail.push({...batch,data:rects});
          if(mesh) detail.push({...batch,data:mesh,mesh:true,clip,capLength});
        }
      }
    }
    queue = [...missing.keys()].sort((a,b)=>missing.get(b)-missing.get(a));
    pump();
    // Publish all visible prisms together, including in the software renderer.
    v.meshReady = complete && detail.length > 0;
    if (v.meshReady) {
      for (const batch of detail) batches.push(batch);
      batches.sort((a,b)=>a.layer.index-b.layer.index);
    }
    if(cacheBytes>maxBytes) {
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
      const ctx = layer.mask.getContext('2d');
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = layer.ink;
      ctx.fillRect(0,0,layer.mask.width,layer.mask.height);
      layer.maskInk = layer.ink;
    }
    return true;
  }

  function coating(ctx, v, layer, separate) {
    if (layer.role === 'top' && !layer.tiled) return;
    const sparse = layer.role === 'contact' || layer.role === 'via';
    const opacity = separate ? (sparse ? .96 : .85) : layer.opacity;
    ctx.globalAlpha = opacity;
    const region = v.masks?.get(layer.index);
    if (region) {
      if (region.ink !== layer.ink) {
        const ink = region.mask.getContext('2d');
        ink.globalCompositeOperation = 'source-in';
        ink.fillStyle = region.ink = layer.ink;
        ink.fillRect(0,0,region.mask.width,region.mask.height);
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(0,0,v.width,v.height);
      ctx.clip();
      ctx.drawImage(region.mask,...region.rect);
      ctx.restore();
    } else if (maskReady(layer)) ctx.drawImage(layer.mask, 0,0,v.width,v.height);
    ctx.globalAlpha = 1;
  }

  // A tinted overcoat separates the exposed gold from buried routing.
  // Ease in continuously in CSS pixels, independently of render resolution.
  function overcoat(ctx,v) {
    const strength = Math.min(.53, Math.max(finish.coatFloor ?? 0, Math.log2(v.cssScale + .35) * .135));
    if (!strength) return;
    const coat = ctx.createLinearGradient(0,0,v.width,v.height*.4);
    [0,.32,.62,1].forEach((stop,i) => coat.addColorStop(stop,finish.coat[i]));
    ctx.globalAlpha = strength;
    ctx.fillStyle = coat;
    ctx.fillRect(0,0,v.width,v.height);
    ctx.globalAlpha = 1;
  }

  // The upper film carries the broad iridescent reflection. Lower films
  // pick up a little of the color of their own routing.
  function film(ctx, v, layer, z) {
    ctx.save();
    transform(ctx,v,z);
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
    coating(ctx,v,layer,true);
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

  function clear() {
    queue = [];
    desired = snapshot = failedKey = null;
    tiles.clear();
    cacheBytes=0;
    blend = relief = 0;
  }

  function draw(ctx, v, paintBase, reflect) {
    const separate = v.gap > 0 || v.solo >= 0;
    const batches = geometry(v);
    if (v.masks) v.defaultStack = false;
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
      film(ctx,v,layer,z);
      ctx.save();
      transform(ctx,v,z);
      reflect(v.cssScale, .52);
      ctx.restore();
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
  return { draw, clear, layers, finishes, setFinish, get finish() { return finish; } };
}

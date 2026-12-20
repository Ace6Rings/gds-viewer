// Geometry and material are independent. The same masks are used for a
// single layer, all separated layers, and the composed top surface.
function createLayoutRenderer(redraw) {
  // Material indices are shared by any number of physical layers.
  const layers = gdsModel.layers.map((spec,index) => ({
    ...spec, index, id:index, visible:spec.role !== 'via',
    overview: Float32Array.from(gdsModel.overview[index], n => n * gdsModel.unit)
  }));
  for (const layer of layers) {
    const vertices = [];
    const t = layer.triangles || [], e = layer.edges || [];
    for (let i=0;i<t.length;i+=2) vertices.push(t[i]*gdsModel.unit,t[i+1]*gdsModel.unit,1);
    for (let i=0;i<e.length;i+=4) {
      for (const k of [0,1,2,2,1,3]) {
        const j=i+2*(k&1);
        vertices.push(e[j]*gdsModel.unit,e[j+1]*gdsModel.unit,k>>1);
      }
    }
    layer.mesh = new Float32Array(vertices);
  }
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
  function setFinish(name) {
    finish = finishes[name];
    layers.forEach(layer => {
      const i = layer.material;
      layer.color = finish.metals?.[i] ?? layer.metal;
      layer.tint = layer.color.slice(1).match(/../g).map(x => parseInt(x,16)/255);
      // Give the buried masks a common undertone while leaving exposed
      // traces and their highlights in the full metal color.
      layer.ink = finish.inkBase
        ? '#' + layer.tint.map((value,k) => Math.round(.72*value*255 + .28*finish.inkBase[k])
            .toString(16).padStart(2,'0')).join('')
        : finish.metals?.[i] ?? layer.pigment;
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

  async function unpack(data, x, y) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    const buffer = await new Response(stream).arrayBuffer();
    const layers = [];
    // Per layer: rectangle count followed by four uint32 arrays.
    // X and Y are delta-coded in the original database grid.
    for (let pos = 0; pos < buffer.byteLength;) {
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
      layers.push(rects);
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

  function tileAt(x, y) {
    const i = y*columns+x;
    if (!tiles.has(i)) {
      const tile = {};
      tiles.set(i, tile);
      loadLayout().then(packed => unpack(packed[i], x*size, y*size)).then(data => {
        tile.data = data;
        tile.ready = performance.now();
        redraw();
      }).catch(error => {
        if (!sourceFailed) console.warn('Using filtered layout masks', error);
        sourceFailed = true;
      });
    }
    return tiles.get(i);
  }
  let sourceFailed = false;

  // Interpolate over several zoom steps. Smooth the time response as well
  // so button zooms, camera changes and asynchronous tile arrivals never
  // replace the complete surface in a single frame.
  function geometry(v) {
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

    const batches = [];
    for (const {layer,z} of v.stack) {
      // Large features stay solid, including all of the gold top metal.
      if (layer.mesh.length && (layer.role==='top' || blend))
        batches.push({layer,z,data:layer.mesh,mesh:true,opacity:layer.role==='top'?1:blend,relief:layer.role==='top'?1:relief});
      if (layer.overview.length) batches.push({layer,z,data:layer.overview,opacity:1});
      if (layer.role === 'top' || !window.DecompressionStream || sourceFailed ||
          density < (v.lite ? 3.5 : 1.2)) continue;
      const box = boundsAt(v,layer,z);
      const x0 = Math.max(0, Math.floor(box.left/size));
      const y0 = Math.max(0, Math.floor(box.top/size));
      const x1 = Math.min(columns, Math.ceil(box.right/size));
      const y1 = Math.min(rows, Math.ceil(box.bottom/size));
      for (let y=y0; y<y1; y++) {
        for (let x=x0; x<x1; x++) {
          const tile = tileAt(x,y);
          if (!tile.data || !blend) continue;
          const data = tile.data[layer.index];
          if (!data.length) continue;
          const fade = reducedMotion.matches ? 1 : smoothstep(0,320,now-tile.ready);
          if (fade < 1) redraw();
          batches.push({layer,z,data,opacity:blend*fade,relief:relief*fade});
        }
      }
    }
    return batches;
  }

  function maskReady(layer) {
    if (layer.role === 'top') return true;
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
      if (!finish.metals) return true;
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
    if (layer.role === 'top') return;
    const sparse = layer.role === 'contact' || layer.role === 'via';
    const opacity = separate ? (sparse ? .96 : .85) : layer.opacity;
    ctx.globalAlpha = opacity;
    if (maskReady(layer)) ctx.drawImage(layer.mask, 0,0,v.width,v.height);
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
    for (const {layer, z, data, opacity, relief=1} of batches) {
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
      if (data === layer.mesh) {
        for(let i=0;i<data.length;i+=9){
          const path = i < layer.triangles.length*1.5 ? caps : sides;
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
    }
    ctx.globalAlpha = 1;
  }

  function clear() {
    tiles.clear();
    blend = relief = 0;
  }

  function draw(ctx, v, paintBase, reflect) {
    const separate = v.gap > 0 || v.solo >= 0;
    const batches = geometry(v);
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

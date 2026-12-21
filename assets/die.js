(() => {
  try { document.documentElement.classList.toggle('dark', localStorage.getItem('gds-theme') === 'dark'); } catch {}
  const themes = document.querySelectorAll('.theme-switch');
  function setTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    if (parent !== window) parent.postMessage({dark},window.origin==='null'?'*':window.origin);
    for (const toggle of themes) {
      toggle.setAttribute('aria-pressed', dark);
      toggle.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
      if (!toggle.querySelector('svg')) toggle.textContent = dark ? 'Light mode' : 'Dark mode';
    }
  }
  setTheme(document.documentElement.classList.contains('dark'));
  for (const toggle of themes) toggle.onclick = () => {
    const dark = !document.documentElement.classList.contains('dark');
    setTheme(dark);
    try { localStorage.setItem('gds-theme', dark ? 'dark' : 'light'); } catch {}
  };
  const die = document.querySelector('.die');
  const canvas = die.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const preview = die.querySelector('img');
  let detail = new Image();
  const mode = die.querySelector('.die-mode input');
  const brightness = die.querySelector('.die-brightness input');
  function updateBrightness() {
    const level = brightness.value + '%';
    canvas.style.setProperty('--brightness', level);
    brightness.nextElementSibling.textContent = level;
    brightness.setAttribute('aria-valuetext', level);
  }
  if (brightness) {
    try { brightness.value = localStorage.getItem('gds-brightness') || brightness.defaultValue; } catch {}
    brightness.oninput = updateBrightness;
    brightness.onchange = () => {
      try { localStorage.setItem('gds-brightness', brightness.value); } catch {}
    };
    updateBrightness();
  }
  const layout = createLayoutRenderer(requestDraw);
  let refined = false;
  function quality(message) {
    if(parent!==window) parent.postMessage({quality:message},window.origin==='null'?'*':window.origin);
  }
  async function watchQuality() {
    let loaded=0;
    while(true) {
      const res=await fetch('quality');
      if(!res.ok) throw Error('Could not read refinement status');
      const state=await res.json();
      while(loaded<state.layers) {
        const layer=layout.layers[loaded];
        const image=new Image();
        image.src='fine/'+loaded+'.webp';
        await image.decode();
        layer.mask=image;
        layer.maskInk=null;
        loaded++;
        requestDraw();
      }
      if(state.done) {
        refined=true;
        quality('');
        requestDraw();
        return;
      }
      if(state.error) throw Error(state.error);
      if(state.stopped) { quality('Overview'); return; }
      quality('Refining · '+loaded+'/'+layout.layers.length);
      await new Promise(resolve=>setTimeout(resolve,1500));
    }
  }
  if(gdsModel.progressive) watchQuality().catch(error=>{
    quality('Overview');
    console.warn('Keeping overview masks',error);
  });
  try { mode.checked = localStorage.getItem('gds-performance') === 'on'; } catch {}
  const dialog = document.querySelector('#expanded-die');
  const scaleBar = die.querySelector('.die-scale');
  const button = action => die.querySelector('[data-action="' + action + '"]');
  const pointers = new Map();
  // Scene units are normalized to the longer die dimension.
  const {width,height} = gdsModel, thickness = 40;
  const corners = [[0, 0], [width, 0], [width, height], [0, height]];
  let angle, tilt, fitAngle, fitTilt, zoom, panX, panY, frame;
  const lightX = 0, lightY = 0;

  function requestDraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  const explode = button('explode');
  const list = die.querySelector('.die-layers');
  const picker = die.querySelector('.die-picker');
  const stackView = {angle: .465, tilt: .996};
  const assembledView = {angle: .245, tilt: .76};
  const maxZoom = 48;
  // Keep animation progress independent of the user's layer spacing.
  let exploded = true, gap = 1, solo = -1, transition;
  let savedView = {...assembledView, zoom: 1, panX: 0, panY: 0};
  const customize = button('customize');
  const options = die.querySelector('#die-options');
  const spacingControl = options.querySelector('.die-spacing input');
  const palettes = options.querySelectorAll('.die-palettes button');
  const goldLabel = document.createElement('label');
  goldLabel.className = 'die-gold';
  goldLabel.textContent = 'Gold layer';
  const gold = document.createElement('select');
  for (const layer of [...layout.layers].reverse()) {
    gold.add(new Option(layer.name + ' · ' + layer.pair, layer.index));
  }
  goldLabel.append(gold);
  options.querySelector('.die-options-heading').after(goldLabel);
  gold.onchange = () => setPalette(die.dataset.palette);

  function setPalette(name) {
    die.dataset.palette = name;
    layout.setFinish(name, +gold.value);
    for (const button of list.querySelectorAll('button')) {
      const layer = layout.layers[button.value];
      if (layer) button.style.setProperty('--metal', layer.color);
    }
    for (const preset of palettes) {
      preset.setAttribute('aria-pressed', preset.value === name);
      if (preset.value === name) options.querySelector('legend span').textContent = preset.textContent;
    }
  }
  function updateSpacing() {
    const percent = spacingControl.value + '%';
    spacingControl.previousElementSibling.lastElementChild.textContent = percent;
    spacingControl.setAttribute('aria-valuetext', percent);
    requestDraw();
  }
  function saveOptions() {
    try {
      localStorage.setItem('gds-palette', die.dataset.palette);
      localStorage.setItem('gds-spacing', spacingControl.value);
    } catch {}
  }
  let palette;
  try {
    palette = localStorage.getItem('gds-palette');
    spacingControl.value = localStorage.getItem('gds-spacing') || spacingControl.defaultValue;
  } catch {}
  setPalette([...palettes].some(p => p.value === palette) ? palette : 'original');
  for (const preset of palettes) {
    preset.title = preset.textContent;
    preset.style.setProperty('--swatch', layout.finishes[preset.value].swatch);
    preset.onclick = () => {
      setPalette(preset.value);
      saveOptions();
    };
  }
  spacingControl.oninput = updateSpacing;
  spacingControl.onchange = saveOptions;
  button('defaults').onclick = () => {
    gold.selectedIndex = 0;
    setPalette('original');
    spacingControl.value = spacingControl.defaultValue;
    updateSpacing();
    saveOptions();
  };
  function showOptions(open) {
    togglePicker(false);
    if (open && !capturePanel.hidden) showCapture(false);
    customize.setAttribute('aria-expanded', open);
    options.hidden = !open;
    if (open) button('dismiss').focus({preventScroll:true});
    else customize.focus({preventScroll:true});
    requestDraw();
  }
  customize.onclick = () => showOptions(true);
  button('dismiss').onclick = () => showOptions(false);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  function smooth(value) {
    const t = Math.min(1, Math.max(0, value));
    return t*t*(3-2*t);
  }

  function togglePicker(open) {
    if (open && !options.hidden) showOptions(false);
    if (open && !capturePanel.hidden) showCapture(false);
    list.classList.toggle('open',open);
    picker.setAttribute('aria-expanded',open);
  }
  picker.onclick = () => togglePicker(!list.classList.contains('open'));
  die.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !options.hidden) {
      e.preventDefault();
      showOptions(false);
    } else if (e.key === 'Escape' && !capturePanel.hidden) {
      e.preventDefault();
      showCapture(false);
    } else if (e.key === 'Escape' && list.classList.contains('open')) {
      e.preventDefault();
      togglePicker(false);
      picker.focus();
    }
  });
  die.addEventListener('pointerdown',e => {
    if (!list.contains(e.target) && !picker.contains(e.target)) togglePicker(false);
  });

  function updateControls() {
    die.classList.toggle('exploded', exploded);
    explode.setAttribute('aria-pressed', exploded);
    explode.querySelector('span').textContent = exploded ? 'Assemble' : 'Explode';
    explode.title = exploded ? 'Reassemble the die' : 'Separate the GDS layers';
    list.hidden = picker.hidden = !exploded;
    spacingControl.closest('label').hidden = !exploded || solo >= 0;
    const count = layout.layers.filter(layer => layer.visible).length;
    picker.textContent = solo < 0 ? 'Layers (' + count + ') ▾' : layout.layers[solo].name + ' ▾';
    for (const b of list.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', +b.value === solo);
    }
  }

  function selectLayer(index) {
    const keepCamera = solo >= 0 && index >= 0;
    const top = tilt === 0;
    transition = null;
    solo = index;
    if (keepCamera) requestDraw();
    else reset(top);
    togglePicker(false);
    updateControls();
  }

  for (let i = layout.layers.length-1; i >= -1; i--) {
    const layer = layout.layers[i];
    const row = document.createElement('div');
    const b = document.createElement('button');
    b.type = 'button';
    b.value = i;
    b.textContent = layer?.name || 'All layers';
    if (layer) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = layer.visible;
      check.setAttribute('aria-label','Include ' + layer.name);
      check.title = 'Show ' + layer.name + ' in All layers';
      check.onchange = () => {
        stopTransition();
        layer.visible = check.checked;
        if (solo >= 0) {
          solo = -1;
          reset(tilt === 0);
        }
        updateControls();
        requestDraw();
      };
      row.append(check);
      b.style.setProperty('--metal',layer.color);
      b.title = 'Isolate ' + layer.name + ' (GDS ' + layer.pair + ')';
    } else b.title = 'Compare the checked layers';
    b.onclick = () => selectLayer(solo === i ? -1 : i);
    row.append(b);
    list.append(row);
  }

  explode.onclick = () => {
    if (!exploded) savedView = { angle, tilt, zoom, panX, panY };
    else if (tilt === 0 && solo < 0) savedView = { angle, tilt, zoom, panX, panY };
    exploded = !exploded;
    solo = -1;
    moveTo(exploded ? {...stackView, zoom: 1, panX: 0, panY: 0} : savedView);
    updateControls();
  };

  let zoomGoal;
  function moveTo(to) {
    zoomGoal = null;
    // Follow the short arc even after several rotations.
    const delta = angle - to.angle;
    const fitDelta = fitAngle - to.angle;
    transition = {
      start: performance.now(),
      from: {
        angle: to.angle + Math.atan2(Math.sin(delta), Math.cos(delta)),
        tilt,
        fitAngle: to.angle + Math.atan2(Math.sin(fitDelta), Math.cos(fitDelta)),
        fitTilt,
        zoom, panX, panY, gap
      },
      to: {...to, fitAngle: to.angle, fitTilt: to.tilt, gap: exploded && solo < 0 ? 1 : 0}
    };
    requestDraw();
  }

  function animate() {
    if (zoomGoal) {
      const now = performance.now();
      const dt = Math.min(50, Math.max(0, now - zoomGoal.time));
      const t = 1 - Math.exp(-dt / 52);
      zoomGoal.time = now;
      const delta = Math.log(zoomGoal.zoom / zoom);
      const next = Math.abs(delta) < .0015 ? zoomGoal.zoom : zoom * Math.exp(delta * t);
      const span = zoomGoal.zoom - zoom;
      const ratio = span ? Math.max(0, Math.min(1, (next - zoom) / span)) : 1;
      panX += (zoomGoal.x - panX) * ratio;
      panY += (zoomGoal.y - panY) * ratio;
      zoom = next;
      if (next === zoomGoal.zoom) zoomGoal = null;
      else requestDraw();
    }
    if (!transition) return;
    const {start,from,to} = transition;
    const t = reducedMotion.matches ? 1 : smooth((performance.now()-start)/800);
    const mix = name => t === 1 ? to[name] : from[name]+(to[name]-from[name])*t;
    angle = mix('angle');
    tilt = mix('tilt');
    fitAngle = mix('fitAngle');
    fitTilt = mix('fitTilt');
    zoom = from.zoom * Math.pow(to.zoom / from.zoom, t);
    panX = zoom * ((1-t)*from.panX/from.zoom + t*to.panX/to.zoom);
    panY = zoom * ((1-t)*from.panY/from.zoom + t*to.panY/to.zoom);
    gap = mix('gap');
    if (t === 1) transition = null;
    else requestDraw();
  }

  function stopTransition() {
    if (!transition) return;
    ({ angle,tilt,fitAngle,fitTilt,zoom,panX,panY,gap } = transition.to);
    transition = null;
  }

  function reset(top = false) {
    zoomGoal = null;
    transition = null;
    gap = exploded && solo < 0 ? 1 : 0;
    angle = top ? 0 : gap ? stackView.angle : assembledView.angle;
    tilt = top ? 0 : gap ? stackView.tilt : assembledView.tilt;
    fitAngle = angle;
    fitTilt = tilt;
    zoom = 1;
    panX = panY = 0;
    requestDraw();
  }

  // Dicing leaves directional striations and small fractures in the silicon.
  const edge = document.createElement('canvas');
  edge.width = 2880;
  edge.height = 164;
  const stripes = edge.getContext('2d');
  const grain = stripes.createImageData(edge.width, edge.height);
  for (let x = 0; x < edge.width; x++) {
    const groove = 16 * Math.random() + 32 * Math.random() ** 10;
    let fracture = 0;
    for (let y = 0; y < edge.height; y++) {
      const i = (y * edge.width + x) * 4;
      if (Math.random() < 0.12) fracture = 26 * Math.random() ** 3;
      const value = groove + fracture + Math.random() * 20;
      grain.data[i] = value;
      grain.data[i + 1] = value * 1.06;
      grain.data[i + 2] = value * 1.14;
      grain.data[i + 3] = 255;
    }
  }
  stripes.putImageData(grain, 0, 0);

  function drawWalls(top, drop, scale, dpr, targetCtx = ctx, highQuality = false) {
    const lite = highQuality ? false : mode.checked;
    targetCtx.save();
    targetCtx.beginPath();
    for (const [x, y] of top) targetCtx.lineTo(x, y + drop);
    targetCtx.closePath();
    targetCtx.fillStyle = '#121819';
    // Skip expensive full-slab Gaussian shadow blurs while actively zooming.
    if (highQuality || !zoomGoal) {
      // A broad cast shadow and a narrower, darker contact shadow at the base.
      const spread = Math.min(30, 42 * scale) * dpr;
      targetCtx.shadowColor = 'rgba(16, 25, 33, .37)';
      targetCtx.shadowBlur = lite ? 6 : spread;
      targetCtx.shadowOffsetY = spread * 0.56;
      targetCtx.shadowOffsetX = -spread * 0.3;
      targetCtx.fill();
      if (!lite) {
        targetCtx.shadowBlur = spread * 0.24;
        targetCtx.shadowOffsetX = 0;
        targetCtx.shadowOffsetY = spread * 0.08;
        targetCtx.shadowColor = 'rgba(12, 21, 29, .52)';
        targetCtx.fill();
      }
    } else {
      targetCtx.fill();
    }
    targetCtx.restore();

    for (let i = 0; i < 4; ++i) {
      const [x, y] = top[i], [nx, ny] = top[(i + 1) % 4];
      if (nx >= x || drop < 0.01) continue;
      const length = i % 2 ? height : width;
      const normalX = (ny - y) / (length * scale * Math.cos(camTiltFor(highQuality)));
      const normalY = (x - nx) / (length * scale);
      const brightness = Math.max(0, normalY * 0.65 - normalX * 0.76);
      targetCtx.save();
      targetCtx.transform(nx - x, ny - y, 0, drop + 0.45, x, y - 0.45);
      targetCtx.fillStyle = '#080b10';
      targetCtx.fillRect(0, 0, 1, 1);
      targetCtx.globalAlpha = 0.35 + 0.65 * brightness;
      targetCtx.drawImage(edge, 0, 0, Math.min(edge.width,length*2), edge.height, 0, 0, 1, 1);
      targetCtx.globalAlpha = 1;
      const wall = targetCtx.createLinearGradient(0, 0, 0, 1);
      wall.addColorStop(0, '#060811');
      wall.addColorStop(0.025, '#c9d0c589');
      wall.addColorStop(0.055, '#12181d');
      wall.addColorStop(0.11, '#29344722');
      wall.addColorStop(0.76, '#08091622');
      wall.addColorStop(1, '#020408ba');
      targetCtx.fillStyle = wall;
      targetCtx.fillRect(0, 0, 1, 1);
      if (!lite) {
        const center = 0.5 + 0.7 * normalX + lightX * 0.28;
        const shine = targetCtx.createLinearGradient(center - 0.42, 0, center + 0.42, 0);
        shine.addColorStop(0, '#9fb8c000');
        shine.addColorStop(0.5, '#afc4cc30');
        shine.addColorStop(1, '#88999900');
        targetCtx.fillStyle = shine;
        targetCtx.fillRect(0, 0, 1, 1);
      }
      targetCtx.restore();
    }
  }
  let wallTiltOverride = null;
  function camTiltFor(highQuality) {
    return highQuality && wallTiltOverride !== null ? wallTiltOverride : tilt;
  }

  function reflectLight(scale, strength = 1, ctx = canvas.getContext('2d'), cam = null) {
    const a = cam ? cam.angle : angle;
    const tl = cam ? cam.tilt : tilt;
    const lite = cam?.highQuality ? false : mode.checked;
    // Resolved metal already carries its own specular highlights.
    strength *= 0.84 - 0.55 * smooth((scale - 0.75) / 4);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    // Orient the lighting in the room, independently of the rotating die.
    ctx.translate(width / 2, height / 2);
    ctx.rotate(-a);
    const radius = Math.hypot(width, height) / 2;
    function coat(blend, gradient, opacity = 1) {
      const alpha = opacity * strength;
      if (alpha < 0.005) return;
      ctx.globalCompositeOperation = blend;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = gradient;
      ctx.fillRect(-radius, -radius, 2 * radius, 2 * radius);
    }

    // The apparent colour of the passivation changes with the viewing angle.
    const shift = 185 * Math.sin(2 * a) + 230 * (tl - 0.76) + lightX * 210;
    const film = ctx.createLinearGradient(-780 + shift, -170, 780 + shift, 170);
    strength *= layout.finish.reflectionStrength ?? 1;
    [0,.25,.48,.75,1].forEach((stop,i) => film.addColorStop(stop,layout.finish.reflection[i]));
    coat('soft-light', film, 0.67);
    coat('screen', film, 0.07 + 0.24 * (1 - Math.cos(tl)) ** 4);

    // A broad softbox and a narrow strip light. Colour dodge keeps the
    // brightest reflections on the metal instead of bleaching the dark gaps.
    const beam = 330 + lightX * 410 + lightY * 140 + 680 * (0.76 - tl);
    const key = ctx.createLinearGradient(beam - 440, -85, beam + 440, 85);
    key.addColorStop(0, '#beaaff00');
    key.addColorStop(0.25, '#dac9fc40');
    key.addColorStop(0.45, '#fff9e985');
    key.addColorStop(0.54, '#fffdfcab');
    key.addColorStop(0.68, '#ffdfeb49');
    key.addColorStop(1, '#cea3db00');
    coat(lite ? 'screen' : 'color-dodge', key, lite ? 0.43 : 0.54);
    if (!lite) {
      coat('screen', key, 0.28);
      // Low, crosswise reflected light gives the unlit metal contrast
      // without turning the dark channels between traces white.
      const fill = ctx.createLinearGradient(-260,-490 + shift,180,440 + shift);
      fill.addColorStop(0, '#edbb7a30');
      fill.addColorStop(.24, '#b5f5d456');
      fill.addColorStop(.44, '#16323944');
      fill.addColorStop(.62, '#bbe7ff44');
      fill.addColorStop(.83, '#25313a3d');
      fill.addColorStop(1, '#facc9552');
      coat('overlay',fill,0.88);
      const strip = ctx.createLinearGradient(-640 + shift, -120, -420 + shift, 120);
      strip.addColorStop(0, '#f8ffdf00');
      strip.addColorStop(0.5, '#efffcd5c');
      strip.addColorStop(1, '#c2f6fc00');
      coat('color-dodge', strip, 0.66);
    }
    ctx.restore();

    // A narrow polished perimeter catches the light along the cut edge.
    const rim = ctx.createLinearGradient(0, 0, width, height);
    rim.addColorStop(0, '#eeecca8c');
    rim.addColorStop(0.36, '#eaffffec');
    rim.addColorStop(0.6, '#ceccec65');
    rim.addColorStop(1, '#ffffe3ca');
    ctx.strokeStyle = rim;
    ctx.lineWidth = Math.max(0.32, 0.9 / scale);
    ctx.strokeRect(0, 0, width, height);
  }

  function separation() {
    return smooth(tilt / .48) * smooth(gap);
  }

  function margins() {
    if (die.clientWidth <= 710) {
      const reserve = !options.hidden && (die.clientHeight < 540 || die.clientWidth > 430);
      return {left: 0, right: reserve ? 196 : 32};
    }
    const side = solo >= 0 ? 1 : separation();
    return {left: 157 * side, right: options.hidden ? 74 * side : 226};
  }

  const zoomOutput = die.querySelector('output');
  const outButton = button('out');
  const inButton = button('in');
  let canvasRect = { left: 0, top: 0, width: 0, height: 0 };
  let lastScaleLen = '', lastScaleText = '', lastZoomText = '', lastListOpacity = '';
  let lastOutDisabled = null, lastInDisabled = null, lastOverhead = null;

  const composite = document.createElement('canvas');
  function draw() {
    frame = 0;
    const w = canvasRect.width || canvas.clientWidth, h = canvasRect.height || canvas.clientHeight;
    if (!w || !h || !preview.naturalWidth) return;
    animate();
    // Supersample fine routing on standard screens and bound the framebuffer
    // size on large displays. Performance mode stays at one pixel per CSS px.
    const dpr = mode.checked ? 1 : Math.max(1, Math.min(2,
      Math.max(1.5, window.devicePixelRatio || 1), Math.sqrt(3600000 / (w*h))));
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const c = Math.cos(angle), s = Math.sin(angle);
    const t = Math.cos(tilt), u = Math.sin(tilt);
    // Overhead projection is identical in both modes, including framing.
    const amount = separation();
    const overhead = solo < 0 && amount < .01;
    if (overhead !== lastOverhead) die.classList.toggle('overhead', lastOverhead = overhead);
    const nextListOpacity = String(solo < 0 && w > 710 && !picker.offsetWidth ? amount : 1);
    if (nextListOpacity !== lastListOpacity) {
      list.style.opacity = lastListOpacity = nextListOpacity;
    }
    const spacing = gap * smooth(tilt / .48) * (1050 / Math.max(1, layout.layers.filter(l => l.role !== 'via').length)) * spacingControl.valueAsNumber / 100;
    const stack = [];
    let base = 0;
    layout.layers.forEach((layer,i) => {
      if (solo < 0 ? layer.visible : solo === i) {
        stack.push({layer, z: solo >= 0 ? 0 : base + (stack.length+1)*spacing});
      }
      base += layer.thickness;
    });
    const depth = solo < 0 ? thickness : 0;
    const topZ = solo >= 0 ? 1.05 : base + stack.length*spacing;
    const fc = Math.cos(fitAngle), fs = Math.sin(fitAngle);
    const ft = Math.cos(fitTilt), fu = Math.sin(fitTilt);
    const boxW = Math.abs(fc) * width + Math.abs(fs) * height;
    const boxH = (Math.abs(fs)*width + Math.abs(fc)*height)*ft + (depth+topZ)*fu;
    const {left, right} = margins();
    const narrow = w <= 710;
    const space = w - left - right;
    const fit = Math.min(space * 0.94 / boxW, (h - (narrow ? 148 : 116)) / boxH);
    const scale = zoom * Math.max(0.01, Math.min(fit, space * 0.85 / width));
    const ox = (w + left - right)/2 + panX;
    const oy = h/2 + panY + (topZ-depth)*u*scale/2 + (narrow ? 20 : 0);
    const x0 = ox - scale * (c*width - s*height) / 2;
    const y0 = oy - scale * t * (s*width + c*height) / 2;
    if (solo < 0) {
      const drop = depth*u*scale;
      const top = corners.map(([x,y]) => [
        x0 + scale*(c*x - s*y), y0 + scale*t*(s*x + c*y)
      ]);
      // Skip slab shadow blurs and dicing edge textures only when every padded
      // viewport corner lies strictly inside the projected rotated die top quad.
      const pad = Math.min(30, 42 * scale) * 1.6 + 16;
      const cross0 = (top[1][0]-top[0][0])*(top[2][1]-top[1][1]) - (top[1][1]-top[0][1])*(top[2][0]-top[1][0]);
      const sign = cross0 >= 0 ? 1 : -1;
      let edgesOffscreen = cross0 !== 0;
      if (edgesOffscreen) {
        const viewCorners = [[-pad,-pad],[w+pad,-pad],[w+pad,h+pad],[-pad,h+pad]];
        for (let ci = 0; ci < 4 && edgesOffscreen; ci++) {
          const px = viewCorners[ci][0], py = viewCorners[ci][1];
          for (let i = 0; i < 4; i++) {
            const ax = top[i][0], ay = top[i][1];
            const bx = top[(i+1)&3][0], by = top[(i+1)&3][1];
            const ex = bx - ax, ey = by - ay;
            const len = Math.hypot(ex, ey);
            if (!len || sign * (ex*(py-ay) - ey*(px-ax)) / len < 0) {
              edgesOffscreen = false;
              break;
            }
          }
        }
      }
      if (!edgesOffscreen) drawWalls(top, drop, scale, dpr);
    }
    const density = scale*dpr;
    const defaultStack = solo < 0 && gold.selectedIndex === 0 && layout.layers.every(l => l.visible === (l.role !== 'via'));
    const view = { w:pw, h:ph, x:x0*dpr, y:y0*dpr, scale:density, cssScale:scale, width, height,
      occlusion:spacing ? 1 : 0, c,s,t,u,stack,gap:spacing,solo,zoom,defaultStack,
      lightX,lightY,lite:mode.checked,zooming:!!zoomGoal };
    function paintBase(target) {
      if (!gdsModel.local && !detail.src && (refined || (!gdsModel.progressive && density > 1.1))) {
        detail.onload = requestDraw;
        detail.src = (refined?'fine/':'')+(mode.checked ? 'lite.webp' : 'detail.webp');
      }
      const surface = detail.complete && detail.naturalWidth ? detail : preview;
      target.drawImage(surface,0,0,width,height);
    }
    // Crossfade the opaque films into the combined mask while the layer
    // spacing collapses. At zero tilt both modes use exactly the same pass.
    if (solo >= 0 || amount > 0) layout.draw(ctx, view, null, reflectLight);
    if (solo < 0 && amount < 1) {
      const blending = amount > 0;
      if (blending && (composite.width !== pw || composite.height !== ph)) {
        composite.width = pw;
        composite.height = ph;
      }
      const target = blending ? composite.getContext('2d') : ctx;
      const flat = blending ? {...view, gap:0, occlusion:0,
        y:view.y - (topZ-base)*u*density,
        stack:stack.map(({layer,z},i) => ({layer,z:z-(i+1)*spacing}))} : view;
      if (blending) target.clearRect(0,0,pw,ph);
      layout.draw(target, flat, () => paintBase(target), reflectLight);
      view.viewportReady = flat.viewportReady;
      view.meshReady = flat.meshReady;
      target.save();
      target.setTransform(density*c,density*s*t,-density*s,density*c*t,flat.x,flat.y-base*u*density);
      reflectLight(scale, 1, target);
      target.restore();
      if (blending) {
        ctx.save();
        ctx.resetTransform();
        ctx.globalAlpha = 1-amount;
        ctx.drawImage(composite,0,0);
        ctx.restore();
      }
    }

    canvas.toggleAttribute('data-viewport',!!view.viewportReady);
    canvas.toggleAttribute('data-mesh',!!view.meshReady);
    if(gdsModel.progressive && !canvas.dataset.painted && stack.every(({layer}) =>
        !layer.tiled || layer.mask instanceof HTMLCanvasElement || layer.mask?.naturalWidth)) {
      canvas.dataset.painted='true';
    }
    const physicalScale = scale / gdsModel.umPerUnit;
    const decade = 10 ** Math.floor(Math.log10(82 / physicalScale));
    const length = [5,2,1].find(n => n * decade * physicalScale <= 82.001) * decade;
    const scaleLen = (length * physicalScale).toFixed(1) + 'px';
    if (scaleLen !== lastScaleLen) scaleBar.style.setProperty('--length', lastScaleLen = scaleLen);
    const scaleText = Number(length.toPrecision(3)) + ' \u00b5m';
    if (scaleText !== lastScaleText) scaleBar.textContent = lastScaleText = scaleText;
    const zoomText = +zoom.toFixed(1) + '×';
    if (zoomText !== lastZoomText) zoomOutput.value = lastZoomText = zoomText;
    const outDisabled = zoom <= 0.5;
    if (outDisabled !== lastOutDisabled) outButton.disabled = lastOutDisabled = outDisabled;
    const inDisabled = zoom >= maxZoom;
    if (inDisabled !== lastInDisabled) inButton.disabled = lastInDisabled = inDisabled;
  }

  function magnify(factor, x = 0, y = 0) {
    stopTransition();
    const goal = zoomGoal || {zoom,x:panX,y:panY,time:performance.now()-12};
    const next = Math.max(0.5, Math.min(maxZoom, goal.zoom * factor));
    const {left, right} = margins();
    x -= (left - right) / 2;
    if (die.clientWidth <= 710) y -= 20;
    goal.x = x + (goal.x - x) * next / goal.zoom;
    goal.y = y + (goal.y - y) * next / goal.zoom;
    goal.zoom = next;
    if (reducedMotion.matches || pointers.size>=2 || next===zoom) {
      zoomGoal=null;
      zoom=next; panX=goal.x; panY=goal.y;
    } else zoomGoal=goal;
    requestDraw();
  }

  function drag(dx, dy, pan) {
    zoomGoal=null;
    stopTransition();
    if (pan) {
      panX += dx;
      panY += dy;
    } else {
      angle -= dx * 0.008;
      tilt = Math.max(0, Math.min(1.49, tilt - dy * 0.008));
    }
    requestDraw();
  }

  let spacePan = false, lastTap = null, lastTouchZoom = 0;
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && !e.target?.closest?.('input,select,textarea,button')) {
      spacePan = true;
      canvas.style.cursor = 'grab';
      e.preventDefault();
    }
  });
  document.addEventListener('keyup', e => {
    if (e.code === 'Space') {
      spacePan = false;
      canvas.style.cursor = '';
    }
  });
  window.addEventListener('blur', () => { spacePan = false; pointers.clear(); canvas.style.cursor = ''; });

  function zoomAtPoint(clientX, clientY) {
    const cw = canvasRect.width || canvas.clientWidth;
    const ch = canvasRect.height || canvas.clientHeight;
    if (zoom >= maxZoom * 0.75) {
      moveTo({
        angle, tilt,
        zoom: 1, panX: 0, panY: 0
      });
    } else {
      magnify(2.2, clientX - canvasRect.left - cw / 2, clientY - canvasRect.top - ch / 2);
    }
  }

  canvas.oncontextmenu = event => event.preventDefault();
  canvas.ondblclick = e => {
    if (performance.now() - lastTouchZoom < 500) return;
    canvasRect = canvas.getBoundingClientRect();
    zoomAtPoint(e.clientX, e.clientY);
  };
  canvas.onpointerdown = e => {
    canvasRect = canvas.getBoundingClientRect();
    if (document.activeElement !== canvas) canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
    if (e.pointerType === 'touch' && pointers.size === 1) {
      const now = performance.now();
      if (lastTap && now - lastTap.time < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 28) {
        lastTap = null;
        lastTouchZoom = now;
        zoomAtPoint(e.clientX, e.clientY);
      } else {
        lastTap = { time: now, x: e.clientX, y: e.clientY };
      }
    } else if (pointers.size > 1) {
      lastTap = null;
    }
  };
  const endPointer = e => pointers.delete(e.pointerId);
  canvas.onpointerup = endPointer;
  canvas.onpointercancel = endPointer;
  canvas.onlostpointercapture = endPointer;
  canvas.onpointermove = e => {
    const old = pointers.get(e.pointerId);
    if (!old) return;
    pointers.set(e.pointerId, e);
    const dx = e.clientX - old.clientX, dy = e.clientY - old.clientY;
    if (lastTap && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) > 12) lastTap = null;
    if (pointers.size === 1) {
      drag(dx, dy, e.shiftKey || spacePan || e.buttons === 2 || e.buttons === 4);
    } else if (pointers.size === 2) {
      const other = [...pointers.values()].find(p => p !== e);
      const dist = p => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
      const cw = canvasRect.width || canvas.clientWidth;
      const ch = canvasRect.height || canvas.clientHeight;
      magnify(dist(e) / Math.max(1, dist(old)),
        (old.clientX + other.clientX) / 2 - canvasRect.left - cw / 2,
        (old.clientY + other.clientY) / 2 - canvasRect.top - ch / 2);
      drag(dx / 2, dy / 2, true);
    }
  };
  canvas.addEventListener('wheel', e => {
    const targetZoom = zoomGoal ? zoomGoal.zoom : zoom;
    if ((targetZoom <= 0.5 && zoom <= 0.5 && e.deltaY > 0) ||
        (targetZoom >= maxZoom && zoom >= maxZoom && e.deltaY < 0)) return;
    e.preventDefault();
    const cw = canvasRect.width || canvas.clientWidth;
    const ch = canvasRect.height || canvas.clientHeight;
    const modeScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? ch : 1;
    const delta = e.deltaY * modeScale;
    // Trackpad pinch gestures set ctrlKey and emit much smaller deltaY ticks.
    const sensitivity = e.ctrlKey ? 0.01 : 0.002;
    magnify(Math.exp(-delta * sensitivity),
      e.clientX - canvasRect.left - cw / 2,
      e.clientY - canvasRect.top - ch / 2);
  }, { passive: false });
  canvas.onkeydown = e => {
    const arrows = { ArrowLeft: [-14, 0], ArrowRight: [14, 0], ArrowUp: [0, -14], ArrowDown: [0, 14] };
    const k = e.key.toLowerCase();
    if (Object.hasOwn(arrows, e.key)) drag(...arrows[e.key], e.shiftKey);
    else if (e.key === '+' || e.key === '=') magnify(1.5);
    else if (e.key === '-') magnify(1 / 1.5);
    else if (e.key === 'Home' || k === 'r') moveTo({ ...(exploded && solo < 0 ? stackView : assembledView), zoom: 1, panX: 0, panY: 0 });
    else if (k === 'e') explode.click();
    else if (k === 't') button('top').click();
    else return;
    e.preventDefault();
  };

  function placeViewer() {
    if (dialog.open) dialog.close();
    document.querySelector('#gds').append(die);
    button('expand').title = 'Expand viewer';
    button('expand').setAttribute('aria-label', 'Expand viewer');
  }

  button('reset').onclick = () => moveTo({
    ...(exploded && solo < 0 ? stackView : assembledView),
    zoom: 1, panX: 0, panY: 0
  });
  button('top').onclick = () => moveTo({angle: 0, tilt: 0, zoom: 1, panX: 0, panY: 0});
  button('in').onclick = () => magnify(1.5);
  button('out').onclick = () => magnify(1 / 1.5);
  document.addEventListener('fullscreenchange', () => {
    const full = document.fullscreenElement === die;
    die.classList.toggle('full',full);
    const label = full ? 'Close viewer' : 'Expand viewer';
    button('expand').title = label;
    button('expand').setAttribute('aria-label',label);
    canvasRect = canvas.getBoundingClientRect();
  });
  button('expand').onclick = async () => {
    if (document.fullscreenElement === die) return document.exitFullscreen();
    if (document.fullscreenEnabled && die.requestFullscreen) {
      try { await die.requestFullscreen(); return; } catch {}
    }
    if (dialog.open) return dialog.close();
    // Keep the document height stable while the viewer lives in the dialog.
    die.parentElement.style.minHeight = die.offsetHeight + 'px';
    dialog.append(die);
    dialog.showModal();
    canvasRect = canvas.getBoundingClientRect();
    button('expand').title = 'Close viewer';
    button('expand').setAttribute('aria-label', 'Close viewer');
    canvas.focus();
  };
  dialog.onclose = () => {
    document.querySelector('#gds').style.minHeight = '';

    placeViewer();
    canvasRect = canvas.getBoundingClientRect();
    button('expand').focus({ preventScroll: true });
  };

  function formatPrepStatus(status) {
    const parts = [status.pair, status.stage];
    if (status.shapes > 0) {
      parts.push(status.shapes >= 1e6 ? (status.shapes / 1e6).toFixed(1) + 'M shapes' : status.shapes.toLocaleString() + ' shapes');
    }
    if (status.budgetBytes > 0 && status.allocatedBytes > 0) {
      const usedMb = Math.round(status.allocatedBytes / 1048576);
      const maxMb = Math.round(status.budgetBytes / 1048576);
      parts.push(usedMb + '/' + maxMb + ' MiB');
    }
    if (status.quality && status.quality !== 'exact') parts.push(status.quality);
    return 'Preparing full detail · ' + status.doneLayers + '/' + status.totalLayers + ' (' + parts.join(' · ') + ')';
  }
  async function prepareDetail() {
    if (!gdsModel.local) return;
    if (mode.checked) {
      gdsModel.stopWorkers?.();
      quality('');
      return;
    }
    const visibleCount = layout.layers.filter(l => l.visible).length;
    const progress=(n, total=visibleCount)=>{
      if(!mode.checked) quality('Preparing full detail · '+n+'/'+total);
    };
    const onStatus = status => {
      if (!mode.checked && status) quality(formatPrepStatus(status));
    };
    progress(0, visibleCount);
    try {
      const outcome = await layout.prepare(progress, onStatus);
      if (outcome?.cancelled || mode.checked) return;
      if (outcome?.tooLarge) {
        if (outcome.reason) console.warn(outcome.reason);
        mode.checked = true;
        quality('Full detail too large · Performance mode');
        requestDraw();
        return;
      }
      if (outcome?.quality === 'incomplete') {
        quality('Partial full detail · zoom for exact');
      } else if (outcome?.quality === 'adaptive') {
        quality('Adaptive full detail');
      } else {
        quality('');
      }
    } catch(error) {
      if (error?.cancelled) return;
      console.warn(error);
      mode.checked=true;
      quality('Full detail unavailable · Performance mode');
      requestDraw();
    }
  }
  mode.onchange = () => {
    try { localStorage.setItem('gds-performance', mode.checked ? 'on' : 'off'); } catch {}
    layout.clear(mode.checked);
    detail.removeAttribute('src');
    detail = new Image();
    prepareDetail();
    requestDraw();
  };
  const CAPTURE_W = 3840;
  const CAPTURE_H = 2160;
  const screenshotBtn = button('screenshot');
  const capturePanel = die.querySelector('#die-capture');
  const captureClose = button('capture-close');
  const captureRun = button('capture-run');
  const captureBg = capturePanel.querySelector('input[name="capture-bg"]');
  const captureLabel = capturePanel.querySelector('input[name="capture-label"]');
  const captureViews = capturePanel.querySelectorAll('.die-capture-views button');
  const captureStatus = capturePanel.querySelector('.die-capture-status');
  const captureResults = capturePanel.querySelector('.die-capture-results');
  let captureMode = 'both';
  let captureBusy = false;
  let captureUrls = [];

  function revokeCaptureUrls() {
    for (const url of captureUrls) URL.revokeObjectURL(url);
    captureUrls = [];
  }
  function updateCaptureMode(next) {
    captureMode = next;
    for (const b of captureViews) b.setAttribute('aria-pressed', b.value === next);
    captureRun.textContent = next === 'both' ? 'Capture both 4K PNGs' : 'Capture 4K PNG';
  }
  function showCapture(open) {
    if (open) {
      if (!options.hidden) showOptions(false);
      togglePicker(false);
    }
    capturePanel.hidden = !open;
    screenshotBtn.setAttribute('aria-expanded', open);
    if (open) captureClose.focus({ preventScroll: true });
    else screenshotBtn.focus({ preventScroll: true });
  }
  screenshotBtn.onclick = () => showCapture(capturePanel.hidden);
  captureClose.onclick = () => showCapture(false);
  for (const b of captureViews) b.onclick = () => updateCaptureMode(b.value);
  die.addEventListener('pointerdown', e => {
    if (!captureBusy && !capturePanel.hidden && !capturePanel.contains(e.target) && !screenshotBtn.contains(e.target)) {
      showCapture(false);
    }
  });
  window.addEventListener('pagehide', revokeCaptureUrls);

  function sanitizeFilename(raw) {
    return (raw || 'chip-layout').trim().replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'chip-layout';
  }
  function formatFileSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }
  function resolveCaptureCamera(viewKind) {
    if (viewKind === 'exploded') {
      if (exploded) {
        return { angle, tilt, fitAngle, fitTilt, zoom, panX, panY, gap: 1, solo };
      }
      return { ...stackView, fitAngle: stackView.angle, fitTilt: stackView.tilt, zoom: 1, panX: 0, panY: 0, gap: 1, solo: -1 };
    }
    if (!exploded && solo < 0) {
      return { angle, tilt, fitAngle, fitTilt, zoom, panX, panY, gap: 0, solo: -1 };
    }
    const baseCam = savedView || assembledView;
    return {
      angle: baseCam.angle,
      tilt: baseCam.tilt,
      fitAngle: baseCam.angle,
      fitTilt: baseCam.tilt,
      zoom: baseCam.zoom ?? 1,
      panX: baseCam.panX ?? 0,
      panY: baseCam.panY ?? 0,
      gap: 0,
      solo: -1,
    };
  }
  function drawBackground(targetCtx, w, h, dark) {
    targetCtx.save();
    targetCtx.translate(w * 0.48, h * 0.38);
    targetCtx.scale(w * 0.52, h * 0.62);
    const bg = targetCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
    bg.addColorStop(0, dark ? '#192826' : '#ffffff');
    bg.addColorStop(1, dark ? '#080e10' : '#f1f5f3');
    targetCtx.fillStyle = bg;
    targetCtx.fillRect(-2, -2, 4, 4);
    targetCtx.restore();
  }
  function drawCaptureOverlay(targetCtx, w, h, dark, viewKind, density) {
    const titleNode = die.querySelector('figcaption');
    const rawTitle = (titleNode?.textContent || 'GDS Layout').replace(/\s+/g, ' ').trim();
    const label = rawTitle + ' · ' + (viewKind === 'exploded' ? 'Exploded' : 'Assembled');
    const panelBg = dark ? 'rgba(19, 31, 30, 0.90)' : 'rgba(249, 251, 250, 0.90)';
    const border = dark ? '#40504e' : '#ced6d3';
    const ink = dark ? '#e0ede8' : '#263832';
    const pad = 48;

    targetCtx.save();
    targetCtx.font = '600 32px "Open Sans", "Segoe UI", system-ui, sans-serif';
    const textW = targetCtx.measureText(label).width;
    targetCtx.fillStyle = panelBg;
    targetCtx.strokeStyle = border;
    targetCtx.lineWidth = 2;
    targetCtx.fillRect(pad, pad, textW + 48, 66);
    targetCtx.strokeRect(pad, pad, textW + 48, 66);
    targetCtx.fillStyle = ink;
    targetCtx.textBaseline = 'middle';
    targetCtx.fillText(label, pad + 24, pad + 33);

    const physicalScale = density / gdsModel.umPerUnit;
    if (physicalScale > 0 && Number.isFinite(physicalScale)) {
      const targetBarPx = 246;
      const decade = 10 ** Math.floor(Math.log10(targetBarPx / physicalScale));
      const length = [5, 2, 1].find(n => n * decade * physicalScale <= targetBarPx + 0.01) * decade;
      const barPx = length * physicalScale;
      const scaleText = Number(length.toPrecision(3)) + ' \u00b5m';
      targetCtx.font = '500 28px "Open Sans", "Segoe UI", system-ui, sans-serif';
      const boxW = Math.max(barPx + 40, targetCtx.measureText(scaleText).width + 40);
      const boxH = 74;
      const bx = pad;
      const by = h - pad - boxH;
      targetCtx.fillStyle = panelBg;
      targetCtx.fillRect(bx, by, boxW, boxH);
      targetCtx.strokeStyle = border;
      targetCtx.strokeRect(bx, by, boxW, boxH);
      targetCtx.fillStyle = ink;
      targetCtx.textAlign = 'center';
      targetCtx.textBaseline = 'top';
      targetCtx.fillText(scaleText, bx + boxW / 2, by + 12);
      const lineX = bx + (boxW - barPx) / 2;
      const lineY = by + 56;
      targetCtx.strokeStyle = ink;
      targetCtx.lineWidth = 3;
      targetCtx.beginPath();
      targetCtx.moveTo(lineX, lineY - 10);
      targetCtx.lineTo(lineX, lineY);
      targetCtx.lineTo(lineX + barPx, lineY);
      targetCtx.lineTo(lineX + barPx, lineY - 10);
      targetCtx.stroke();
    }
    targetCtx.restore();
  }
  async function renderCapturePng(viewKind, { includeBg, includeLabel }) {
    const w = CAPTURE_W, h = CAPTURE_H;
    const cam = resolveCaptureCamera(viewKind);
    const refH = Math.max(1, canvas.clientHeight || 720);
    const refDpr = h / refH;
    const panScale = (w / Math.max(1, canvas.clientWidth || 1280) + h / refH) / 2;
    const c = Math.cos(cam.angle), s = Math.sin(cam.angle);
    const t = Math.cos(cam.tilt), u = Math.sin(cam.tilt);
    const amount = smooth(cam.tilt / .48) * smooth(cam.gap);
    const spacing = cam.gap * smooth(cam.tilt / .48) * (1050 / Math.max(1, layout.layers.filter(l => l.role !== 'via').length)) * spacingControl.valueAsNumber / 100;
    const stack = [];
    let base = 0;
    layout.layers.forEach((layer, i) => {
      if (cam.solo < 0 ? layer.visible : cam.solo === i) {
        stack.push({ layer, z: cam.solo >= 0 ? 0 : base + (stack.length + 1) * spacing });
      }
      base += layer.thickness;
    });
    const depth = cam.solo < 0 ? thickness : 0;
    const topZ = cam.solo >= 0 ? 1.05 : base + stack.length * spacing;
    const fc = Math.cos(cam.fitAngle), fs = Math.sin(cam.fitAngle);
    const ft = Math.cos(cam.fitTilt), fu = Math.sin(cam.fitTilt);
    const boxW = Math.abs(fc) * width + Math.abs(fs) * height;
    const boxH = (Math.abs(fs) * width + Math.abs(fc) * height) * ft + (depth + topZ) * fu;
    const fit = Math.min(w * 0.90 / boxW, h * 0.86 / boxH);
    const scale = cam.zoom * Math.max(0.01, Math.min(fit, w * 0.84 / width));
    const cssScale = scale / refDpr;
    const ox = w / 2 + cam.panX * panScale;
    const oy = h / 2 + cam.panY * panScale + (topZ - depth) * u * scale / 2;
    const x0 = ox - scale * (c * width - s * height) / 2;
    const y0 = oy - scale * t * (s * width + c * height) / 2;

    const sceneCanvas = document.createElement('canvas');
    sceneCanvas.width = w;
    sceneCanvas.height = h;
    const sceneCtx = sceneCanvas.getContext('2d');
    if (cam.solo < 0) {
      const drop = depth * u * scale;
      const top = corners.map(([x, y]) => [
        x0 + scale * (c * x - s * y),
        y0 + scale * t * (s * x + c * y),
      ]);
      const prevTilt = wallTiltOverride;
      wallTiltOverride = cam.tilt;
      try {
        drawWalls(top, drop, cssScale, refDpr, sceneCtx, true);
      } finally {
        wallTiltOverride = prevTilt;
      }
    }

    const reflectCam = { angle: cam.angle, tilt: cam.tilt, highQuality: true };
    const reflectCap = (sc, str, tctx) => reflectLight(sc, str, tctx, reflectCam);
    const defaultStack = cam.solo < 0 && gold.selectedIndex === 0 && layout.layers.every(l => l.visible === (l.role !== 'via'));
    const view = {
      w, h, x: x0, y: y0, scale, cssScale, width, height,
      occlusion: spacing ? 1 : 0, c, s, t, u, stack, gap: spacing,
      solo: cam.solo, zoom: cam.zoom, defaultStack,
      lightX, lightY, lite: mode.checked, zooming: false, exporting: true,
    };
    const paintBase = target => {
      const surface = detail.complete && detail.naturalWidth ? detail : preview;
      target.drawImage(surface, 0, 0, width, height);
    };
    if (cam.solo >= 0 || amount > 0) {
      layout.draw(sceneCtx, view, null, reflectCap);
    }
    if (cam.solo < 0 && amount < 1) {
      layout.draw(sceneCtx, view, () => paintBase(sceneCtx), reflectCap);
      sceneCtx.save();
      sceneCtx.setTransform(scale * c, scale * s * t, -scale * s, scale * c * t, view.x, view.y - base * u * scale);
      reflectCap(cssScale, 1, sceneCtx);
      sceneCtx.restore();
    }

    const outCanvas = document.createElement('canvas');
    outCanvas.width = w;
    outCanvas.height = h;
    const outCtx = outCanvas.getContext('2d');
    const dark = document.documentElement.classList.contains('dark');
    if (includeBg) drawBackground(outCtx, w, h, dark);
    outCtx.save();
    const level = brightness ? brightness.value + '%' : '85%';
    if ('filter' in outCtx) outCtx.filter = 'brightness(' + level + ')';
    outCtx.drawImage(sceneCanvas, 0, 0);
    outCtx.restore();
    if (includeLabel) drawCaptureOverlay(outCtx, w, h, dark, viewKind, scale);

    sceneCanvas.width = sceneCanvas.height = 0;
    const blob = await new Promise((resolve, reject) => {
      outCanvas.toBlob(b => b ? resolve(b) : reject(Error('Unable to encode 4K PNG image.')), 'image/png');
    });
    outCanvas.width = outCanvas.height = 0;
    const url = URL.createObjectURL(blob);
    captureUrls.push(url);
    const titleText = sanitizeFilename(document.title.replace(/\|\s*3D GDS$/i, ''));
    const filename = titleText + '-' + viewKind + '-4k.png';
    return { viewKind, filename, url, size: blob.size, width: w, height: h };
  }
  function triggerDownload(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
  }
  captureRun.onclick = async () => {
    if (captureBusy) return;
    captureBusy = true;
    captureRun.disabled = true;
    captureStatus.hidden = false;
    captureResults.hidden = true;
    captureResults.replaceChildren();
    revokeCaptureUrls();
    const includeBg = captureBg.checked;
    const includeLabel = captureLabel.checked;
    const kinds = captureMode === 'both' ? ['assembled', 'exploded'] : [captureMode];
    try {
      const items = [];
      for (const kind of kinds) {
        captureStatus.textContent = 'Rendering 4K ' + kind + ' view…';
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        const item = await renderCapturePng(kind, { includeBg, includeLabel });
        items.push(item);
        const card = document.createElement('div');
        card.className = 'die-capture-card';
        const thumb = document.createElement('img');
        thumb.src = item.url;
        thumb.alt = kind + ' 4K preview';
        const meta = document.createElement('div');
        meta.className = 'die-capture-meta';
        const name = document.createElement('strong');
        name.textContent = kind === 'exploded' ? 'Exploded 4K' : 'Assembled 4K';
        const info = document.createElement('span');
        info.textContent = item.width + ' × ' + item.height + ' · ' + formatFileSize(item.size);
        const link = document.createElement('a');
        link.href = item.url;
        link.download = item.filename;
        link.textContent = 'Save PNG';
        meta.append(name, info, link);
        card.append(thumb, meta);
        captureResults.append(card);
        captureResults.hidden = false;
        triggerDownload(item.url, item.filename);
        if (kinds.length > 1 && kind === 'assembled') {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      captureStatus.textContent = items.length === 2 ? 'Saved assembled & exploded 4K PNGs.' : 'Saved 4K PNG.';
      requestDraw();
    } catch (error) {
      console.warn(error);
      captureStatus.textContent = error?.message || 'Unable to capture 4K screenshot.';
      requestDraw();
    } finally {
      captureBusy = false;
      captureRun.disabled = false;
    }
  };

  function start() {
    prepareDetail();
    preview.hidden = true;
    die.querySelectorAll(':scope > [hidden]:not(img):not(#die-capture)').forEach(el => el.hidden = false);
    updateSpacing();
    updateControls();
    placeViewer();
    new ResizeObserver(() => {
      canvasRect = canvas.getBoundingClientRect();
      requestDraw();
    }).observe(canvas);
    canvasRect = canvas.getBoundingClientRect();
    reset();
  }
  if (preview.complete && preview.naturalWidth) start();
  else preview.onload = start;
})();

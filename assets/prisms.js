// One reusable cuboid. Every instance carries a layout rectangle in micrometres.
// Z bounds come from the layer stack; the depth buffer resolves crossing wires.
function createPrisms() {
  const target = document.createElement('canvas');
  const gl = target.getContext('webgl2', { antialias: true, alpha: true });
  if (!gl) return null;

  const program = gl.createProgram();
  function shader(type, code) {
    const stage = gl.createShader(type);
    gl.shaderSource(stage, '#version 300 es\nprecision highp float;\n' + code);
    gl.compileShader(stage);
    if (!gl.getShaderParameter(stage, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(stage));
    gl.attachShader(program, stage);
    gl.deleteShader(stage);
  }

  shader(gl.VERTEX_SHADER, `
    layout(location=0) in vec4 rect;
    uniform vec4 spin;     // cos, sin of azimuth and inclination
    uniform vec4 viewport; // width, height, projected die origin
    uniform bool polygonMesh;
    uniform float depthLimit;
    uniform float minFeaturePx;
    uniform vec3 stack;    // pixels per um, bottom, thickness
    out vec3 point;
    out vec3 local;
    flat out vec2 size;
    void main() {
      size = rect.zw;
      // Discard sub-pixel specks in both axes before rasterization; long thin
      // traces still pass, and the lithography mask underneath preserves haze.
      if (!polygonMesh && max(size.x, size.y) * stack.x < minFeaturePx) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        point = vec3(0.0);
        local = vec3(0.0);
        return;
      }
      int id = gl_VertexID;
      local = vec3(id & 1, (id >> 1) & 1, (id >> 2) & 1);
      vec2 p = rect.xy + local.xy * size;
      if (polygonMesh) {
        p = rect.xy;
        local = vec3(.5,.5,rect.z);
        size = vec2(1.);
      }
      float z = stack.y + local.z * stack.z;
      vec2 rotated = mat2(spin.x, spin.y, -spin.y, spin.x) * p;
      vec2 screen = viewport.zw + stack.x *
          vec2(rotated.x, rotated.y * spin.z - z * spin.w);
      float depth = rotated.y * spin.w + z * spin.z;
      // Bound the die diagonal and the entire exploded stack.
      gl_Position = vec4(screen / viewport.xy * vec2(2.,-2.) + vec2(-1.,1.),
                         -depth / depthLimit, 1.);
      point = vec3(p, z);
    }`);
  shader(gl.FRAGMENT_SHADER, `
    in vec3 point;
    in vec3 local;
    flat in vec2 size;
    uniform vec4 spin;
    uniform vec2 center;
    uniform vec4 clipBox;
    uniform vec3 tint;
    uniform vec3 lightLeft, lightRight;
    uniform vec2 light;
    uniform float opacity;
    uniform float relief;
    out vec4 color;

    float strip(float u, float invWidth) {
      float d = u * invWidth;
      return exp(-d*d);
    }
    void main() {
      if (point.x<clipBox.x || point.y<clipBox.y || point.x>=clipBox.z || point.y>=clipBox.w) discard;
      vec2 p = mat2(spin.x,spin.y,-spin.y,spin.x) * (point.xy - center);
      vec3 normal = normalize(cross(dFdy(point), dFdx(point)));
      vec3 eye = vec3(spin.y*spin.w, spin.x*spin.w, spin.z);
      if (dot(normal,eye) < 0.) normal = -normal;
      float u = p.x + p.y*.23 - light.x*490. + (spin.w-.69)*570.;
      float reflection = .39*strip(u-278., 0.0054054054) + .48*strip(u-310., 0.0185185185)
                       + .50*strip(u+390.+light.y*245., 0.0105263158)
                       + .18*strip(u+80.-light.y*165., 0.0098039216)
                       + .16*strip(u+650., 0.0069930070);
      vec3 film = mix(lightLeft,lightRight,
                      smoothstep(-440.,450.,u+130.*spin.y));
      vec3 metal = tint * film;
      if (normal.z > .5) {
        // Fine highlights at the sides of long runs, not across tile joins.
        float dist = size.x < size.y ? min(local.x,1.-local.x)*size.x
                                     : min(local.y,1.-local.y)*size.y;
        float bevel = 1.-smoothstep(0., min(.11,.23*min(size.x,size.y)), dist);
        float brushed = fract(sin(dot(floor(point.xy*11.),vec2(8.79,3.51)))*4731.21);
        // Keep gold polished without adding a second full-strength light
        // to every narrow wire as its beveled edges become visible.
        float gold = smoothstep(.83,.98,tint.r) * (1.-smoothstep(.55,.75,tint.b));
        metal *= .66 + .10*spin.z + .065*brushed + .10*gold;
        metal += vec3(.94,.99,1.)*(.21*bevel + (.32+.13*gold)*reflection);
      } else {
        float facing = dot(normal.xy,vec2(spin.x,-spin.y));
        metal *= (.27+.25*local.z+.14*facing);
        metal += .29*reflection*local.z + .26*smoothstep(.86,1.,local.z);
      }
      // The depth test resolves the visible surface before compositing it
      // with the lithography pass. Use premultiplied alpha for Canvas2D.
      vec3 flatInk = tint * film * (.59 + .18*reflection);
      metal = mix(flatInk, metal, relief);
      color = vec4(min(metal,vec3(1.)) * opacity,opacity);
    }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const uniforms = {};
  for (const name of ['clipBox','polygonMesh','depthLimit','minFeaturePx','center','spin','viewport','stack','light','tint','opacity','relief','lightLeft','lightRight']) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  const rects = gl.createBuffer();
  const plane = gl.createBuffer();
  const planeData = new Float32Array(4);
  let planeW = -1, planeH = -1;
  gl.bindBuffer(gl.ARRAY_BUFFER, rects);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 1);
  const indexBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  const indexData = new Uint8Array([
    4,6,5, 5,6,7, 0,1,2, 1,3,2, 0,4,1, 1,4,5,
    2,3,6, 3,7,6, 0,2,4, 2,6,4, 1,5,3, 3,5,7
  ]);
  // Index order is reversed in screen Y. Only outward faces are drawn.
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexData, gl.STATIC_DRAW);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);

  // Centralized accounting across ALL application-managed GPU buffer allocations.
  const fullLayerBuffers = new Map();
  const buffers = new Map();
  const residentBuffers = new Map();
  const regionBuffers = new Map();
  const gpuAccounting = {
    fullLayerBytes: 0,
    binBytes: 0,
    residentBytes: 0,
    regionBytes: 0,
    streamBytes: 0,
    staticBytes: indexData.byteLength,
    peakBytes: indexData.byteLength,
    evictions: 0,
    oomRejections: 0,
    totalBytes() {
      return this.fullLayerBytes + this.binBytes + this.residentBytes + this.regionBytes + this.streamBytes + this.staticBytes;
    },
    recordPeak() {
      const total = this.totalBytes();
      if (total > this.peakBytes) this.peakBytes = total;
    },
  };
  let frameEpoch = 0;
  // Adaptive GPU buffer budgets based on reported device memory (conservative
  // defaults for integrated graphics and memory-constrained systems).
  const deviceMemGiB = Number(typeof navigator !== 'undefined' ? navigator.deviceMemory : 0) || 4;
  const maxLayerBufferBytes = (deviceMemGiB <= 4 ? 128 : 256) * 1024 * 1024;
  const maxGpuBytes = (deviceMemGiB <= 4 ? 256 : 512) * 1024 * 1024;

  let warmedW = -1, warmedH = -1;

  function evictBins(neededBytes = 0, allowCurrentEpoch = false) {
    if (!buffers.size) return;
    for (const [bin, entry] of buffers) {
      if (gpuAccounting.totalBytes() + neededBytes <= maxGpuBytes) break;
      if (!allowCurrentEpoch && entry.used === frameEpoch) continue;
      gl.deleteBuffer(entry.buffer);
      buffers.delete(bin);
      gpuAccounting.binBytes -= entry.bytes;
      gpuAccounting.evictions++;
    }
  }

  function uploadBufferChecked(data, usage = gl.STATIC_DRAW) {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    if (gl.getError && gl.getError() === gl.OUT_OF_MEMORY) {
      gl.deleteBuffer(buffer);
      gpuAccounting.oomRejections++;
      return null;
    }
    return buffer;
  }

  function ensureFullLayer(layer, fullData) {
    const cached = fullLayerBuffers.get(layer);
    if (cached) {
      cached.used = frameEpoch;
      return cached.buffer;
    }
    if (!fullData?.byteLength || fullData.byteLength > maxLayerBufferBytes) return null;
    if (gpuAccounting.totalBytes() + fullData.byteLength > maxGpuBytes) {
      evictBins(fullData.byteLength, false);
    }
    if (gpuAccounting.totalBytes() + fullData.byteLength > maxGpuBytes) return null;
    const buffer = uploadBufferChecked(fullData, gl.STATIC_DRAW);
    if (!buffer) return null;
    fullLayerBuffers.set(layer, { buffer, bytes: fullData.byteLength, used: frameEpoch });
    gpuAccounting.fullLayerBytes += fullData.byteLength;
    gpuAccounting.recordPeak();
    return buffer;
  }

  function prewarmLayer(layer, fullData) {
    if (gl.isContextLost()) return false;
    const buf = ensureFullLayer(layer, fullData);
    gl.bindBuffer(gl.ARRAY_BUFFER, rects);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    return !!buf;
  }

  function releaseFull() {
    if (!fullLayerBuffers.size) return;
    for (const entry of fullLayerBuffers.values()) gl.deleteBuffer(entry.buffer);
    fullLayerBuffers.clear();
    gpuAccounting.fullLayerBytes = 0;
  }

  function releaseResident() {
    if (!residentBuffers.size) return;
    for (const entry of residentBuffers.values()) gl.deleteBuffer(entry.buffer);
    residentBuffers.clear();
    gpuAccounting.residentBytes = 0;
  }

  // Pre-allocate the WebGL2 framebuffer and compile driver pipeline state
  // before the zoom transition hits so the first detailed frame does not stall.
  function warmup(w, h) {
    if (gl.isContextLost() || !w || !h) return;
    if (warmedW === w && warmedH === h && target.width === w && target.height === h) return;
    warmedW = w;
    warmedH = h;
    if (target.width !== w || target.height !== h) {
      target.width = w;
      target.height = h;
      gl.viewport(0, 0, w, h);
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindBuffer(gl.ARRAY_BUFFER, plane);
    if (planeW !== 1 || planeH !== 1) {
      planeData[2] = planeW = 1;
      planeData[3] = planeH = 1;
      gl.bufferData(gl.ARRAY_BUFFER, planeData, gl.STATIC_DRAW);
      gpuAccounting.staticBytes = indexData.byteLength + planeData.byteLength;
      gpuAccounting.recordPeak();
    }
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.uniform4f(uniforms.clipBox, -1, -1, 2, 2);
    gl.uniform1f(uniforms.depthLimit, 100);
    gl.uniform1f(uniforms.minFeaturePx, 0.22);
    gl.uniform2f(uniforms.center, 0.5, 0.5);
    gl.uniform4f(uniforms.spin, 1, 0, 1, 0);
    gl.uniform4f(uniforms.viewport, w, h, 0, 0);
    gl.uniform3f(uniforms.stack, 1, 0, 1);
    gl.uniform1f(uniforms.opacity, 0);
    gl.uniform1f(uniforms.relief, 0);
    gl.colorMask(false, false, false, false);
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0, 1);
    gl.colorMask(true, true, true, true);
    gl.bindBuffer(gl.ARRAY_BUFFER, rects);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  }

  function bindBin(bin, data) {
    let entry = buffers.get(bin);
    if (entry) {
      buffers.delete(bin);
      entry.used = frameEpoch;
      buffers.set(bin, entry);
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer);
    } else {
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, false);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, true);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) return false;
      const buffer = uploadBufferChecked(data, gl.STATIC_DRAW);
      if (!buffer) return false;
      entry = { buffer, bytes: data.byteLength, used: frameEpoch };
      gpuAccounting.binBytes += entry.bytes;
      gpuAccounting.recordPeak();
      buffers.set(bin, entry);
    }
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    return true;
  }

  // Resident preview buffers are uploaded once per layer so Performance mode
  // never copies or re-uploads millions of rectangles during zoom gestures.
  function bindResident(layer, data) {
    let entry = residentBuffers.get(layer);
    if (!entry || entry.bytes !== data.byteLength) {
      if (entry) {
        gl.deleteBuffer(entry.buffer);
        residentBuffers.delete(layer);
        gpuAccounting.residentBytes -= entry.bytes;
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, false);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, true);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) return false;
      const buffer = uploadBufferChecked(data, gl.STATIC_DRAW);
      if (!buffer) return false;
      entry = { buffer, bytes: data.byteLength };
      residentBuffers.set(layer, entry);
      gpuAccounting.residentBytes += entry.bytes;
      gpuAccounting.recordPeak();
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer);
    }
    return true;
  }

  // Cached GPU buffers for worker-rendered viewport meshes. Released when the
  // snapshot is replaced or cleared.
  function bindRegion(region, data) {
    let entry = regionBuffers.get(region);
    if (!entry || entry.bytes !== data.byteLength) {
      if (entry) {
        gl.deleteBuffer(entry.buffer);
        regionBuffers.delete(region);
        gpuAccounting.regionBytes -= entry.bytes;
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, false);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) {
        evictBins(data.byteLength, true);
      }
      if (gpuAccounting.totalBytes() + data.byteLength > maxGpuBytes) return false;
      const buffer = uploadBufferChecked(data, gl.STATIC_DRAW);
      if (!buffer) return false;
      entry = { buffer, bytes: data.byteLength };
      regionBuffers.set(region, entry);
      gpuAccounting.regionBytes += entry.bytes;
      gpuAccounting.recordPeak();
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer);
    }
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    return true;
  }

  function releaseRegions() {
    for (const entry of regionBuffers.values()) gl.deleteBuffer(entry.buffer);
    regionBuffers.clear();
    gpuAccounting.regionBytes = 0;
  }

  function resetTrackingOnContextLoss() {
    fullLayerBuffers.clear();
    buffers.clear();
    residentBuffers.clear();
    regionBuffers.clear();
    gpuAccounting.fullLayerBytes = 0;
    gpuAccounting.binBytes = 0;
    gpuAccounting.residentBytes = 0;
    gpuAccounting.regionBytes = 0;
    gpuAccounting.streamBytes = 0;
    planeW = planeH = warmedW = warmedH = -1;
  }

  target.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    resetTrackingOnContextLoss();
  });

  function releaseAll() {
    if (!gl.isContextLost()) {
      releaseFull();
      releaseResident();
      releaseRegions();
      for (const entry of buffers.values()) gl.deleteBuffer(entry.buffer);
      buffers.clear();
      gpuAccounting.binBytes = 0;
      gpuAccounting.streamBytes = 0;
      gl.bindBuffer(gl.ARRAY_BUFFER, rects);
      gl.bufferData(gl.ARRAY_BUFFER, 0, gl.STREAM_DRAW);
    } else {
      resetTrackingOnContextLoss();
    }
  }

  function getMemoryStats() {
    return {
      fullLayerBytes: gpuAccounting.fullLayerBytes,
      binBytes: gpuAccounting.binBytes,
      residentBytes: gpuAccounting.residentBytes,
      regionBytes: gpuAccounting.regionBytes,
      streamBytes: gpuAccounting.streamBytes,
      staticBytes: gpuAccounting.staticBytes,
      totalBytes: gpuAccounting.totalBytes(),
      peakBytes: gpuAccounting.peakBytes,
      budgetBytes: maxGpuBytes,
      maxLayerBufferBytes,
      evictions: gpuAccounting.evictions,
      oomRejections: gpuAccounting.oomRejections,
    };
  }

  const fullClip = new Float32Array([-1, -1, 1441, 1441]);
  function draw(ctx, v, batches, finish) {
    if (gl.isContextLost()) return false;
    if (!batches.length) return true;
    frameEpoch++;
    if (target.width !== v.w || target.height !== v.h) {
      target.width = v.w;
      target.height = v.h;
      gl.viewport(0, 0, v.w, v.h);
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    fullClip[2] = v.width + 1;
    fullClip[3] = v.height + 1;
    let hasCustomClip = false;
    gl.uniform4fv(uniforms.clipBox, fullClip);
    let zMax = 0;
    for (let i = 0; i < v.stack.length; i++) {
      const s = v.stack[i];
      const top = s.z + s.layer.thickness;
      if (top > zMax) zMax = top;
    }
    gl.uniform1f(uniforms.depthLimit, Math.hypot(v.width, v.height, zMax) + 5);
    gl.uniform2f(uniforms.center, v.width / 2, v.height / 2);
    gl.uniform4f(uniforms.spin, v.c, v.s, v.t, v.u);
    gl.uniform4f(uniforms.viewport, v.w, v.h, v.x, v.y);
    gl.uniform2f(uniforms.light, v.lightX, v.lightY);
    gl.uniform3fv(uniforms.lightLeft, finish.lightLeft);
    gl.uniform3fv(uniforms.lightRight, finish.lightRight);
    // The layer surfaces are painted on the 2D canvas. Write their depths
    // here too, so hidden wires cannot be composited on top of a higher layer.
    if (v.occlusion === 1) {
      gl.colorMask(false, false, false, false);
      gl.bindBuffer(gl.ARRAY_BUFFER, plane);
      if (planeW !== v.width || planeH !== v.height) {
        planeData[2] = planeW = v.width;
        planeData[3] = planeH = v.height;
        gl.bufferData(gl.ARRAY_BUFFER, planeData, gl.STATIC_DRAW);
        gpuAccounting.staticBytes = indexData.byteLength + planeData.byteLength;
        gpuAccounting.recordPeak();
      }
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
      for (let i = 0; i < v.stack.length; i++) {
        gl.uniform3f(uniforms.stack, v.scale, v.stack[i].z - .12, .04);
        gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0, 1);
      }
      gl.colorMask(true, true, true, true);
    }
    let lastLayer = null, lastZ = NaN, lastOpacity = NaN, lastRelief = NaN, lastMinPx = NaN, maxOpacity = 0;
    for (let b = 0; b < batches.length; b++) {
      const { layer, z, data, mesh, opacity, relief = 1, clip, bin, residentBins, fullRanges, region } = batches[b];
      if (opacity > maxOpacity) maxOpacity = opacity;
      if (clip) {
        gl.uniform4fv(uniforms.clipBox, clip);
        hasCustomClip = true;
      } else if (hasCustomClip) {
        gl.uniform4fv(uniforms.clipBox, fullClip);
        hasCustomClip = false;
      }
      const wallH = layer.thickness * (.08 + .92 * relief);
      if (layer !== lastLayer || z !== lastZ || relief !== lastRelief) {
        gl.uniform3f(uniforms.stack, v.scale, z, wallH);
        lastZ = z;
      }
      if (opacity !== lastOpacity) {
        gl.uniform1f(uniforms.opacity, lastOpacity = opacity);
        // Continuous sliding-scale LOD: large traces emerge first, finer traces
        // follow smoothly as the view zooms in (lossless 0.22px once at 1.0).
        const minPx = opacity < 1 ? 0.22 + Math.pow(1 - opacity, 1.35) * 1.9 : 0.22;
        if (minPx !== lastMinPx) gl.uniform1f(uniforms.minFeaturePx, lastMinPx = minPx);
      }
      if (relief !== lastRelief) {
        gl.uniform1f(uniforms.relief, lastRelief = relief);
      }
      if (layer !== lastLayer) {
        gl.uniform3fv(uniforms.tint, layer.tint);
        lastLayer = layer;
      }
      // Skip the 30 side-wall indices when top-down, flat, fading in, or zooming with thin walls.
      const wallPx = wallH * v.scale * v.u;
      const indexCount = (v.u === 0 || relief < 0.08 || opacity < 0.55 || wallPx < (v.zooming ? 1.8 : 0.45)) ? 6 : 36;
      if (fullRanges) {
        const buffer = ensureFullLayer(layer, data);
        if (buffer) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          for (let i = 0; i < fullRanges.length; i += 2) {
            const begin = fullRanges[i], end = fullRanges[i + 1];
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, begin * 4);
            gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_BYTE, 0, (end - begin) / 4);
          }
          continue;
        }
        if (!data) continue;
        // Fallback for ultra-huge single layers: draw via LRU bin buffers.
        for (let i = 0; i < fullRanges.length; i += 2) {
          const begin = fullRanges[i], end = fullRanges[i + 1];
          const key = layer.index + ':' + begin + ':' + end;
          if (!bindBin(key, data.subarray(begin, end))) continue;
          gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_BYTE, 0, (end - begin) / 4);
        }
        continue;
      }
      if (residentBins) {
        if (!bindResident(layer, data)) continue;
        for (let i = 0; i < residentBins.length; i += 2) {
          const begin = residentBins[i], end = residentBins[i + 1];
          gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, begin * 4);
          gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_BYTE, 0, (end - begin) / 4);
        }
        continue;
      }
      if (bin) {
        if (!bindBin(bin, data)) continue;
      } else if (region) {
        if (!bindRegion(region, data)) continue;
      } else {
        gl.bindBuffer(gl.ARRAY_BUFFER, rects);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
        gpuAccounting.streamBytes = data.byteLength;
        gpuAccounting.recordPeak();
      }
      if (mesh) {
        gl.uniform1i(uniforms.polygonMesh, 1);
        gl.disable(gl.CULL_FACE);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, data.length / 3);
        gl.vertexAttribDivisor(0, 1);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.enable(gl.CULL_FACE);
        gl.uniform1i(uniforms.polygonMesh, 0);
        continue;
      }
      gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_BYTE, 0, data.length / 4);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, rects);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    if (v.lite) releaseFull();
    if (buffers.size && (v.lite || gpuAccounting.totalBytes() > maxGpuBytes)) {
      for (const [bin, entry] of buffers) {
        if (!v.lite && gpuAccounting.totalBytes() <= maxGpuBytes) break;
        if (!v.lite && entry.used === frameEpoch) continue;
        gl.deleteBuffer(entry.buffer);
        buffers.delete(bin);
        gpuAccounting.binBytes -= entry.bytes;
        gpuAccounting.evictions++;
      }
    }
    ctx.save();
    // Never run a full-canvas Skia shadowBlur over the WebGL2 framebuffer during
    // active zooming or when the zoomed-in die fills the viewport.
    if (!v.lite && !v.zooming && maxOpacity > 0.12 && v.zoom <= 1.5) {
      if (v.solo >= 0) {
        ctx.shadowColor = 'rgba(14,26,34,.38)';
        ctx.shadowBlur = Math.min(8, v.scale);
        ctx.shadowOffsetY = Math.min(10, 1.25 * v.scale);
        ctx.shadowOffsetX = -ctx.shadowOffsetY * .4;
      } else if (!v.gap && v.cssScale > 1) {
        const radius = Math.min(16, v.scale * .27);
        ctx.shadowColor = 'rgba(3,12,17,.65)';
        ctx.shadowBlur = radius;
        ctx.shadowOffsetY = radius * .85;
        ctx.shadowOffsetX = -radius * .46;
      }
    }
    ctx.drawImage(target, 0, 0);
    ctx.restore();
    return true;
  }
  return { draw, releaseRegions, releaseResident, releaseFull, releaseAll, prewarmLayer, warmup, getMemoryStats };
}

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
    uniform vec3 stack;    // pixels per um, bottom, thickness
    out vec3 point;
    out vec3 local;
    flat out vec2 size;
    void main() {
      int id = gl_VertexID;
      local = vec3(id & 1, (id >> 1) & 1, (id >> 2) & 1);
      size = rect.zw;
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

    float strip(float u, float width) {
      float d = u / width;
      return exp(-d*d);
    }
    void main() {
      if (point.x<clipBox.x || point.y<clipBox.y || point.x>=clipBox.z || point.y>=clipBox.w) discard;
      vec2 p = mat2(spin.x,spin.y,-spin.y,spin.x) * (point.xy - center);
      vec3 normal = normalize(cross(dFdy(point), dFdx(point)));
      vec3 eye = vec3(spin.y*spin.w, spin.x*spin.w, spin.z);
      if (dot(normal,eye) < 0.) normal = -normal;
      float u = p.x + p.y*.23 - light.x*490. + (spin.w-.69)*570.;
      float reflection = .39*strip(u-278.,185.) + .48*strip(u-310.,54.)
                       + .50*strip(u+390.+light.y*245.,95.)
                       + .18*strip(u+80.-light.y*165.,102.)
                       + .16*strip(u+650.,143.);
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
  for (const name of ['clipBox','polygonMesh','depthLimit','center','spin','viewport','stack','light','tint','opacity','relief','lightLeft','lightRight']) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  const rects = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, rects);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  // Index order is reversed in screen Y. Only outward faces are drawn.
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array([
    4,6,5, 5,6,7, 0,1,2, 1,3,2, 0,4,1, 1,4,5,
    2,3,6, 3,7,6, 0,2,4, 2,6,4, 1,5,3, 3,5,7
  ]), gl.STATIC_DRAW);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);

  // Full-detail bins are immutable. Reuse their GPU buffers across frames.
  const buffers = new Map();
  let bytes = 0;
  function bindBin(bin,data) {
    let buffer=buffers.get(bin);
    if (buffer) buffers.delete(bin);
    else {
      buffer=gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
      bytes+=data.byteLength;
    }
    buffers.set(bin,buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.vertexAttribPointer(0,4,gl.FLOAT,false,0,0);
  }

  function draw(ctx, v, batches, finish) {
    if (gl.isContextLost()) return false;
    if (target.width !== v.w || target.height !== v.h) {
      target.width = v.w;
      target.height = v.h;
      gl.viewport(0, 0, v.w, v.h);
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const full = [-1,-1,v.width+1,v.height+1];
    gl.uniform4fv(uniforms.clipBox,full);
    const zMax = Math.max(0,...v.stack.map(({z,layer}) => z + layer.thickness));
    gl.uniform1f(uniforms.depthLimit, Math.hypot(v.width,v.height,zMax) + 5);
    gl.uniform2f(uniforms.center,v.width/2,v.height/2);
    gl.uniform4f(uniforms.spin, v.c, v.s, v.t, v.u);
    gl.uniform4f(uniforms.viewport, v.w, v.h, v.x, v.y);
    gl.uniform2f(uniforms.light, v.lightX, v.lightY);
    gl.uniform3fv(uniforms.lightLeft,finish.lightLeft);
    gl.uniform3fv(uniforms.lightRight,finish.lightRight);
    // The layer surfaces are painted on the 2D canvas. Write their depths
    // here too, so hidden wires cannot be composited on top of a higher layer.
    if (v.occlusion === 1) {
      gl.colorMask(false,false,false,false);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([0,0,v.width,v.height]),gl.STREAM_DRAW);
      for (const {z} of v.stack) {
        gl.uniform3f(uniforms.stack,v.scale,z-.04,.02);
        gl.drawElementsInstanced(gl.TRIANGLES,6,gl.UNSIGNED_BYTE,0,1);
      }
      gl.colorMask(true,true,true,true);
    }
    for (const { layer, z, data, mesh, opacity, relief=1, clip, bin } of batches) {
      gl.uniform4fv(uniforms.clipBox,clip||full);
      gl.uniform3f(uniforms.stack, v.scale, z, layer.thickness*(.08+.92*relief));
      gl.uniform1f(uniforms.opacity,opacity);
      gl.uniform1f(uniforms.relief,relief);
      gl.uniform3fv(uniforms.tint, layer.tint);
      if (bin) bindBin(bin,data);
      else gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
      if (mesh) {
        gl.uniform1i(uniforms.polygonMesh,1);
        gl.disable(gl.CULL_FACE);
        gl.vertexAttribPointer(0,3,gl.FLOAT,false,0,0);
        gl.vertexAttribDivisor(0,0);
        gl.drawArrays(gl.TRIANGLES,0,data.length/3);
        gl.vertexAttribDivisor(0,1);
        gl.vertexAttribPointer(0,4,gl.FLOAT,false,0,0);
        gl.enable(gl.CULL_FACE);
        gl.uniform1i(uniforms.polygonMesh,0);
        continue;
      }
      // At normal incidence all side walls have zero projected area.
      gl.drawElementsInstanced(gl.TRIANGLES, v.u===0 ? 6 : 36, gl.UNSIGNED_BYTE, 0, data.length / 4);
    }
    if (buffers.size) {
      gl.bindBuffer(gl.ARRAY_BUFFER,rects);
      gl.vertexAttribPointer(0,4,gl.FLOAT,false,0,0);
      for (const [bin,buffer] of buffers) {
        if (!v.lite && bytes<=128*1024*1024) break;
        gl.deleteBuffer(buffer);
        buffers.delete(bin);
        bytes-=(bin.end-bin.start)*16;
      }
    }
    ctx.save();
    if (v.solo >= 0 && !v.lite) {
      ctx.shadowColor = 'rgba(14,26,34,.38)';
      ctx.shadowBlur = Math.min(8,v.scale);
      ctx.shadowOffsetY = Math.min(10,1.25*v.scale);
      ctx.shadowOffsetX = -ctx.shadowOffsetY * .4;
    } else if (!v.lite && !v.gap && v.cssScale > 1) {
      const radius = Math.min(16, v.scale * .27);
      ctx.shadowColor = 'rgba(3,12,17,.65)';
      ctx.shadowBlur = radius;
      ctx.shadowOffsetY = radius * .85;
      ctx.shadowOffsetX = -radius * .46;
    }
    ctx.drawImage(target, 0, 0);
    ctx.restore();
    return true;
  }
  return { draw };
}

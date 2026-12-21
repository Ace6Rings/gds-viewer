// Keep one copy of the coordinates, indexed by cell and layer/datatype.
const cells = new Map(), referenced = new Set();
let data, dbu, root, model;
const empty = () => [Infinity,Infinity,-Infinity,-Infinity];
function include(box,x,y,r=x,t=y) {
  box[0]=Math.min(box[0],x); box[1]=Math.min(box[1],y);
  box[2]=Math.max(box[2],r); box[3]=Math.max(box[3],t);
}
function real(p) {
  let mantissa=0;
  for(let j=1;j<8;j++) mantissa=mantissa*256+data.getUint8(p+j);
  const head=data.getUint8(p);
  return (head&128?-1:1)*mantissa*16**((head&127)-78);
}
const int = p => data.getInt32(p,true);
async function parse(file) {
  const wasm=await WebAssembly.instantiate(self.coords ?? await (await fetch('coords.wasm')).arrayBuffer());
  const {memory,xy}=wasm.instance.exports;
  const gzip=new DataView(await file.slice(0,2).arrayBuffer()).getUint16(0)===0x1f8b;
  const stream=gzip ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
  let length=0;
  for await(const chunk of stream) {
    const extra=length+chunk.length-memory.buffer.byteLength;
    if(extra>0) memory.grow(Math.max(64,Math.ceil(extra/65536)));
    new Uint8Array(memory.buffer,length,chunk.length).set(chunk);
    length+=chunk.length;
  }
  data=new DataView(memory.buffer,0,length);
  const decoder=new TextDecoder();
  let cell, kind, layer, datatype, width, cap, angle, mag, flip, name, cols, rows, start,end;
  for(let p=0;p+4<=length;) {
    const n=data.getUint16(p), type=data.getUint8(p+2), a=p+4;
    if(n<4 || n%2 || p+n>length || (!p && type!==0)) throw Error('Choose a valid GDSII file. OASIS needs the desktop launcher.');
    switch(type) {
      case 3: dbu=real(a+8)*1e6; break;
      case 4: return;
      case 6: case 18:
        name=decoder.decode(new Uint8Array(memory.buffer,a,n-4)).replace(/\0+$/,'');
        if(type===6) {
          cell={name,groups:new Map(),refs:[],bounds:new Map()};
          cells.set(name,cell);
        }
        break;
      case 8: case 9: case 10: case 11: case 12: case 20: case 21: case 45:
        kind=type; width=cap=angle=datatype=flip=start=0; mag=cols=rows=1; break;
      case 13: layer=data.getUint16(a); break;
      case 14: case 46: datatype=data.getUint16(a); break;
      case 15: width=Math.abs(data.getInt32(a)); break;
      case 19: cols=data.getUint16(a); rows=data.getUint16(a+2); break;
      case 26: flip=data.getUint16(a)&32768; break;
      case 27: mag=real(a); break;
      case 28: angle=real(a)*Math.PI/180; break;
      case 33: cap=data.getUint16(a); break;
      case 16:
        if(n<12 || (n-4)%8) throw Error('Invalid GDS coordinates.');
        start=a; end=p+n;
        if(kind===10 || kind===11) {
          if(kind===11 && n!==28) throw Error('Invalid array reference.');
          xy(start,end);
        } else if(kind===8 || kind===9 || kind===45) {
          const key=layer+'/'+datatype;
          if(!cell.groups.has(key)) cell.groups.set(key,{box:empty(),bins:new Map()});
          const group=cell.groups.get(key);
          const [l,b,r,t]=xy(start,end), pad=width/2;
          include(group.box,l-pad,b-pad,r+pad,t+pad);
          // Group nearby records so a zoom only revisits intersecting bins.
          // Keep each shape once, including wires that span several bins.
          const span=Math.max(1,Math.round(64/dbu));
          const id=Math.floor(l/span)*4294967296+Math.floor(b/span);
          let bin=group.bins.get(id);
          if(!bin) group.bins.set(id,bin={box:empty(),shapes:[]});
          include(bin.box,l-pad,b-pad,r+pad,t+pad);
          bin.shapes.push(start,end,kind===9?width:0,cap);
        }
        break;
      case 17:
        if(kind===10 || kind===11) {
          const x=int(start), y=int(start+4), array=kind===11;
          const c=mag*Math.cos(angle), s=mag*Math.sin(angle);
          cell.refs.push({name,x,y,cols,rows,m:[c,s,flip?s:-s,flip?-c:c],
            dx:array?(int(start+8)-x)/cols:0,dy:array?(int(start+12)-y)/cols:0,
            ex:array?(int(start+16)-x)/rows:0,ey:array?(int(start+20)-y)/rows:0});
          referenced.add(name);
        }
        kind=0; break;
    }
    p+=n;
  }
  throw Error('Incomplete GDSII file.');
}
function measure(cell) {
  if(!cell || cell.busy) throw Error('Missing or circular cell reference.');
  if(cell.done) return;
  cell.busy=true;
  for(const [key,g] of cell.groups) cell.bounds.set(key,g.box.slice());
  for(const ref of cell.refs) {
    const child=cells.get(ref.name);
    measure(child);
    const [a,b,c,d]=ref.m;
    for(const [key,box] of child.bounds) {
      if(!cell.bounds.has(key)) cell.bounds.set(key,empty());
      const out=cell.bounds.get(key);
      for(const x of [box[0],box[2]]) for(const y of [box[1],box[3]]) {
        const u=ref.x+a*x+c*y,v=ref.y+b*x+d*y;
        const dx=ref.dx*(ref.cols-1),dy=ref.dy*(ref.cols-1);
        const ex=ref.ex*(ref.rows-1),ey=ref.ey*(ref.rows-1);
        include(out,u+Math.min(0,dx)+Math.min(0,ex),v+Math.min(0,dy)+Math.min(0,ey),
          u+Math.max(0,dx)+Math.max(0,ex),v+Math.max(0,dy)+Math.max(0,ey));
      }
    }
  }
  cell.busy=false; cell.done=true;
}

// A bounded rectangle sample is resident in the viewer before the first
// wheel event. Sample across the entire hierarchy, even on very dense dies.
let sample, seen;
function paint(ctx,cell,key,a,b,c,d,e,f,rects) {
  const box=cell.bounds.get(key);
  if(!box) return;
  const [l,bottom,r,t]=box;
  if(e+Math.max(a*l,a*r)+Math.max(c*bottom,c*t)<0 ||
     f+Math.max(b*l,b*r)+Math.max(d*bottom,d*t)<0 ||
     e+Math.min(a*l,a*r)+Math.min(c*bottom,c*t)>ctx.canvas.width ||
     f+Math.min(b*l,b*r)+Math.min(d*bottom,d*t)>ctx.canvas.height) return;
  const group=cell.groups.get(key);
  if(group) for(const {box:[x0,y0,x1,y1],shapes} of group.bins.values()) {
    if(e+Math.max(a*x0,a*x1)+Math.max(c*y0,c*y1)<0 ||
       f+Math.max(b*x0,b*x1)+Math.max(d*y0,d*y1)<0 ||
       e+Math.min(a*x0,a*x1)+Math.min(c*y0,c*y1)>ctx.canvas.width ||
       f+Math.min(b*x0,b*x1)+Math.min(d*y0,d*y1)>ctx.canvas.height) continue;
    // Transform in double precision before passing pixel coordinates to Canvas.
    for(let k=0;k<shapes.length;k+=4) {
      const p=shapes[k],end=shapes[k+1],width=shapes[k+2];
      const x=int(p),y=int(p+4),u=a*x+c*y+e,v=b*x+d*y+f;
      if(!width && end-p===40 && Math.abs(a*b)<1e-18 &&
          ((x===int(p+8) && y===int(p+28) && int(p+16)===int(p+24) && int(p+20)===int(p+12)) ||
           (y===int(p+12) && x===int(p+24) && int(p+16)===int(p+8) && int(p+20)===int(p+28)))) {
        const dx=int(p+16)-x,dy=int(p+20)-y,w=a*dx+c*dy,h=b*dx+d*dy;
        const left=Math.min(u,u+w),top=Math.min(v,v+h);
        if(left>ctx.canvas.width || top>ctx.canvas.height || left+Math.abs(w)<0 || top+Math.abs(h)<0) continue;
        ctx.fillRect(u,v,w,h);
        if(sample) {
          const slot=seen<sample.length/4 ? seen : Math.floor(Math.random()*(seen+1));
          seen++;
          if(slot<sample.length/4) {
            sample[slot*4]=left;
            sample[slot*4+1]=top;
            sample[slot*4+2]=Math.abs(w);
            sample[slot*4+3]=Math.abs(h);
          }
        }
        if(rects) rects.push(left,top,Math.abs(w),Math.abs(h));
      } else {
        ctx.beginPath(); ctx.moveTo(u,v);
        for(let j=p+8;j<end;j+=8) {
          const X=int(j),Y=int(j+4);
          ctx.lineTo(a*X+c*Y+e,b*X+d*Y+f);
        }
        if(width) {
          ctx.lineWidth=width*Math.hypot(a,b);
          ctx.lineCap=shapes[k+3]===1?'round':shapes[k+3]===2?'square':'butt';
          ctx.stroke();
        } else ctx.fill();
      }
    }
  }
  for(const ref of cell.refs) {
    const child=cells.get(ref.name);
    if(!child.bounds.has(key)) continue;
    const [i,j,k,m]=ref.m;
    for(let row=0;row<ref.rows;row++) for(let col=0;col<ref.cols;col++) {
      const x=ref.x+col*ref.dx+row*ref.ex,y=ref.y+col*ref.dy+row*ref.ey;
      paint(ctx,child,key,a*i+c*j,b*i+d*j,a*k+c*m,b*k+d*m,a*x+c*y+e,b*x+d*y+f,rects);
    }
  }
}
function render([index,x,y,step,w,h],detail) {
  const canvas=new OffscreenCanvas(w,h), ctx=canvas.getContext('2d');
  ctx.fillStyle=ctx.strokeStyle='#fff';
  const rects=detail && step*model.unit<.25?[]:null;
  paint(ctx,root,model.layers[index].pair,1/step,0,0,-1/step,
    -(model.origin[0]+x)/step,(model.origin[1]-y)/step,rects);
  const mesh=new Float32Array(rects||[]);
  for(let i=0;i<mesh.length;i+=4) {
    mesh[i]=(mesh[i]*step+x)*model.unit;
    mesh[i+1]=(mesh[i+1]*step+y)*model.unit;
    mesh[i+2]*=step*model.unit; mesh[i+3]*=step*model.unit;
  }
  return {image:canvas.transferToImageBitmap(),mesh};
}
const styles={
  active:[0,.2,'#508375','#577f70',.42],poly:[1,.26,'#bd805a','#b58c61',.28],
  contact:[2,.4,'#eacead','#d7b890',.5],lower:[3,.4,'#629eaa','#54848b',.72],
  via:[4,.48,'#e5a35e','#dcb17a',.68],metal:[5,.48,'#70c6ab','#77b8a0',.66],
  upper:[7,.58,'#c2d9ba','#b6d0b3',.70],top:[9,1.05,'#ffda83','#ffda83',.80]
};
async function build(file,options) {
  postMessage({message:'Reading GDSII locally…'});
  await parse(file);
  const roots=[...cells.keys()].filter(name=>!referenced.has(name));
  if(!roots.length || !(dbu>0)) throw Error('No valid GDSII top cell or units.');
  if(!options && roots.length>1) return postMessage({choose:true,roots});
  root=cells.get(options?.cell || roots[0]);
  measure(root);
  const pairs=root.bounds;
  const [gf,sky]=self.presets ?? await Promise.all(['example-stack','sky130-stack'].map(async n=>(await fetch(n+'.json')).json()));
  const has=([n,d])=>pairs.has(n+'/'+d);
  let known='', preset=[];
  if(gf.every(has)) {
    known='GF180'; preset=gf;
    if(has([41,0]) && has([81,0])) {
      preset.at(-1)[3]='upper';
      preset.push([41,0,'Via 4','via'],[81,0,'Metal 5','top']);
    }
  } else if([0,1,3,4,5,6,7].every(i=>has(sky[i]))) {
    known='SKY130'; preset=sky.filter(has);
    while(preset.at(-1)[3]==='via') preset.pop();
  }
  const rows=options?.rows?.length?options.rows:preset.map(row=>[...row,true]);
  if(!options?.rows?.length) {
    const keys=[...pairs.keys()].map(k=>k.split('/').map(Number)).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    for(const [n,d] of keys) if(!preset.some(r=>r[0]===n && r[1]===d))
      rows.push([n,d,n+'/'+d,['active','poly','lower','metal','upper'][rows.length%5],!known]);
  }
  const job={roots,cell:root.name,known,rows};
  if(!known && rows.length>16 && !options?.rows?.length) return postMessage({...job,choose:true});
  const selected=rows.filter(row=>row[4]);
  if(!selected.length) throw Error('No shapes in this cell.');
  selected.at(-1)[3]='top';
  const bounds=empty();
  const layers=selected.map(([n,d,name,role])=>{
    const pair=n+'/'+d;
    include(bounds,...pairs.get(pair));
    const [material,thickness,metal,pigment,opacity]=styles[role];
    return {pair,name,role,material,thickness,metal,pigment,opacity,tiled:true};
  });
  const [l,b,r,t]=bounds,W=r-l,H=t-b,unit=1440/Math.max(W,H);
  if(!(W>0 && H>0)) throw Error('Empty layout bounds.');
  model={local:true,viewport:true,origin:[l,t],unit,umPerUnit:dbu/unit,width:W*unit,height:H*unit,
    layers,cell:root.name,overview:layers.map(()=>[])};
  const step=Math.max(W,H)/Math.min(3072,Math.sqrt(90000000/layers.length));
  const images=[];
  for(let i=0;i<layers.length;i++) {
    postMessage({message:'Drawing '+layers[i].name+' · '+(i+1)+'/'+layers.length});
    seen=0;
    sample=new Float32Array(4*Math.min(450000,Math.floor(3500000/layers.length)));
    images.push(render([i,0,0,step,Math.max(1,Math.round(W/step)),Math.max(1,Math.round(H/step))],false).image);
    const coords=sample.slice(0,Math.min(sample.length,4*seen));
    for(let j=0;j<coords.length;j++) coords[j]*=step*unit;
    // Store the preview in spatial order. The viewer can reject a bin
    // without walking every rectangle in it during camera motion.
    const buckets=new Map();
    for(let j=0;j<coords.length;j+=4) {
      const key=Math.floor(coords[j]/48)+32*Math.floor(coords[j+1]/48);
      if(!buckets.has(key)) buckets.set(key,[]);
      buckets.get(key).push(j);
    }
    const packed=new Float32Array(coords.length), bins=[];
    let offset=0;
    for(const bucket of buckets.values()) {
      const box=empty(), begin=offset;
      for(const j of bucket) {
        include(box,coords[j],coords[j+1],coords[j]+coords[j+2],coords[j+1]+coords[j+3]);
        for(let k=0;k<4;k++) packed[offset++]=coords[j+k];
      }
      bins.push(...box,begin,offset);
    }
    layers[i].resident=packed;
    layers[i].bins=bins;
    sample=null;
  }
  postMessage({...job,model,images,size:[W,H].map(n=>+((n*dbu).toFixed(5)))},[...images,...layers.map(l=>l.resident.buffer)]);
}
// Store every instance once in layout coordinates. Fixed-size blocks keep
// temporary memory bounded while expanding very dense layers.
class GeometryIndex {
  constructor() {
    this.canvas={width:model.width,height:model.height};
    this.groups=new Map();
    this.points=[];
  }
  bucket(x,y,r,t) {
    const key=Math.floor(x/24)+64*Math.floor(y/24);
    let group=this.groups.get(key);
    if(!group) {
      group={box:empty(),blocks:[],used:0,paths:[]};
      this.groups.set(key,group);
    }
    include(group.box,x,y,r,t);
    return group;
  }
  fillRect(x,y,w,h) {
    const l=Math.min(x,x+w), b=Math.min(y,y+h);
    w=Math.abs(w); h=Math.abs(h);
    const group=this.bucket(l,b,l+w,b+h);
    let block=group.blocks.at(-1);
    if(!block || group.used===block.length) {
      block=new Float32Array(block?Math.min(16384,block.length*2):128);
      group.blocks.push(block);
      group.used=0;
    }
    block[group.used++]=l;
    block[group.used++]=b;
    block[group.used++]=w;
    block[group.used++]=h;
  }
  beginPath() { this.points.length=0; this.bounds=empty(); }
  moveTo(x,y) { this.points.push(x,y); include(this.bounds,x,y); }
  lineTo(x,y) { this.moveTo(x,y); }
  stroke() { this.fill(this.lineWidth); }
  fill(width=0) {
    const [l,b,r,t]=this.bounds;
    const group=this.bucket(l-width,b-width,r+width,t+width);
    group.paths.push(this.points.length,width,this.lineCap==='round'?1:this.lineCap==='square'?2:0);
    for(const n of this.points) group.paths.push(n);
  }
  pack() {
    let count=0;
    for(const group of this.groups.values()) {
      group.blocks.forEach((a,i)=>count+=i===group.blocks.length-1?group.used:a.length);
    }
    const rects=new Float32Array(count), bins=[], transfer=[rects.buffer];
    let offset=0;
    for(const group of this.groups.values()) {
      const start=offset;
      group.blocks.forEach((a,i)=>{
        const slice=i===group.blocks.length-1?a.subarray(0,group.used):a;
        rects.set(slice,offset);
        offset+=slice.length;
      });
      const paths=group.paths.length?Float32Array.from(group.paths):null;
      if(paths) transfer.push(paths.buffer);
      bins.push({box:group.box,start,end:offset,paths});
    }
    return {geometry:{rects,bins},transfer};
  }
}

function prepareFull() {
  const [x,y]=model.origin, u=model.unit;
  for(const layer of model.layers) {
    const index=new GeometryIndex();
    paint(index,root,layer.pair,u,0,0,-u,-x*u,y*u,null);
    const {geometry,transfer}=index.pack();
    postMessage({geometry},transfer);
  }
  postMessage({complete:true});
}

onmessage=async ({data:request})=>{
  try {
    if(request.full) return prepareFull();
    if(request.windows) {
      const results=request.windows.map(row=>render(row,request.detail));
      postMessage({results},results.flatMap(r=>[r.image,r.mesh.buffer]));
    } else await build(request.file,request.options);
  } catch(error) { postMessage({error:error.message || 'Unable to render this layout.'}); }
};

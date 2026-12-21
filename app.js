const local = !document.body.hasAttribute('data-desktop');
let building, activeWorker, activePool = [], cancelPool = null;
function cancelledError(message = 'Worker request cancelled.') {
  const err = Error(message);
  err.cancelled = true;
  return err;
}
function terminatePool() {
  for (const w of activePool) w.terminate();
  activePool = [];
  if (cancelPool) {
    const fn = cancelPool;
    cancelPool = null;
    fn();
  }
}
const $ = selector => document.querySelector(selector);
const frame=$('iframe'), dialog=$('dialog'), statusBox=$('aside');
let current, editing, rows, version=0, transfer, pending;
try {document.documentElement.classList.toggle('dark',localStorage.getItem('gds-theme')==='dark')} catch {}
function show(id,name,size) {
  $('#quality').textContent='';
  document.body.classList.remove('landing');
  if(!local) frame.src='/'+id+'/index.html';
  frame.hidden=true;
  $('#file').textContent=name;
  $('#file').title=name;
  $('#size').textContent=size.join(' × ')+' µm';
  $('#edit').hidden=!current;
}
function notice(message,busy=false,percent) {
  statusBox.hidden=!message;
  $('aside span').textContent=message;
  statusBox.classList.toggle('busy',busy);
  $('aside button').textContent=busy?'Cancel':'Dismiss';
  if(percent==null) $('progress').removeAttribute('value');
  else $('progress').value=percent;
}
function stopJob(id) {
  if(id) fetch('/cancel/'+id,{method:'POST',headers:{'X-GDS':'local'}}).catch(()=>{});
}
function cancel(){
  ++version;
  building?.terminate();
  building=null;
  activeWorker?.terminate();
  activeWorker=null;
  terminatePool();
  transfer?.abort();
  stopJob(pending);
  pending=null;
  notice('');
}
$('aside button').onclick=cancel;
function upload(file,v) {
  return new Promise((resolve,reject)=>{
    const xhr=transfer=new XMLHttpRequest();
    xhr.open('POST','/import');
    xhr.setRequestHeader('X-GDS','local');
    xhr.responseType='json';
    xhr.upload.onprogress=e=>{
      if(v===version && e.lengthComputable) notice('Reading file · '+Math.round(100*e.loaded/e.total)+'%',true,100*e.loaded/e.total);
    };
    xhr.onload=()=>xhr.response?.id?resolve(xhr.response):reject(Error('Import failed. Check the local viewer server and temporary folder.'));
    xhr.onerror=()=>reject(Error('The local viewer stopped responding. Restart Start Viewer.cmd.'));
    xhr.onabort=()=>reject(Error('Cancelled'));
    xhr.send(file);
  });
}
window.onmessage=e=>{
  if(e.source!==frame.contentWindow || e.origin!==location.origin) return;
  if(typeof e.data?.dark==='boolean') document.documentElement.classList.toggle('dark',e.data.dark);
  if(typeof e.data?.quality==='string') $('#quality').textContent=e.data.quality;
};
function enableDrop(doc) {
  let timer;
  function leave(){
    document.body.classList.remove('dragging');
    $('#drop').hidden=true;
    $('#empty strong').textContent='Drop GDS file here';
  }
  doc.addEventListener('dragover',e=>{
    e.preventDefault();
    if(dialog.open) return;
    document.body.classList.add('dragging');
    $('#empty strong').textContent='Release to open';
    $('#drop').hidden=false;
    clearTimeout(timer);
    timer=setTimeout(leave,600);
  });
  doc.addEventListener('drop',e=>{
    e.preventDefault();
    leave();
    if(dialog.open) return;
    const file=e.dataTransfer.files[0];
    if(file) run(file);
  });
}
enableDrop(document);
frame.onload=()=>{
  if(!frame.getAttribute('src') && !frame.srcdoc) return;
  frame.hidden=false;
  enableDrop(frame.contentDocument);
};
$('#open').onclick=$('#empty').onclick=()=>$('#input').click();
$('#input').onchange=e=>{
  if(e.target.files.length) run(e.target.files[0]);
  e.target.value='';
};
async function json(path,opts) {
  const r=await fetch(path,opts);
  if(!r.ok) throw Error('Unable to open layout. Try reimporting the file.');
  return r.json();
}
async function run(file,options) {
  cancel();
  const v=version;
  $('aside b').textContent=file.name;
  if(!options && !file.size) return notice('This file is empty. Choose a GDSII or OASIS layout.');
  notice('Reading layout',true);
  if(local) return buildLocal(options?file.sourceFile:file,options,v);
  try {
    const {id}=options?await json('/build',{method:'POST',headers:{'X-GDS':'local'},body:JSON.stringify(options)}):await upload(file,v);
    if(v!==version) return stopJob(id);
    transfer=null;
    pending=id;
    while(v===version) {
      const job=await json('/status/'+id);
      if(v!==version) return;
      if(job.status==='error') throw Error(job.message);
      if(job.status==='busy'){
        notice(job.message,true,job.percent);
        await new Promise(resolve=>setTimeout(resolve,550));
        continue;
      }
      pending=null;
      notice('');
      job.name=file.name;
      if(job.status==='choose') return editor(job);
      current=job;
      show(job.id,job.name,job.size);
      return;
    }
  } catch(error) {
    if(v===version) {
      pending=null;
      notice(error.message);
    }
  }
}
function editor(job) {
  $('h2').textContent=job.rows?'Layer map':'Choose a top cell';
  editing=job;
  $('#cell').replaceChildren(...job.roots.map(name=>new Option(name,name,false,name===job.cell)));
  $('#cells').hidden=job.roots.length===1;
  $('#cell').onchange=()=>{
    const mapped=!!job.rows && $('#cell').value===job.cell;
    rows=mapped?structuredClone(job.rows):[];
    $('p').textContent=mapped?
      (job.known?job.known+' preset suggested by layer numbers. ':'Numeric order assumed. ')+
      'Check layers to include, from bottom to top. The last selected layer gets the gold finish. Vias start hidden.':
      'Choose the top cell to render.';
    renderRows();
  };
  $('#cell').onchange();
  dialog.showModal();
}
function renderRows() {
  const section=$('section');
  const count=rows.filter(row=>row[4]).length;
  $('#bulk').hidden=rows.length<3;
  $('#bulk small').textContent=count+' of '+rows.length+' selected';
  $('footer button').disabled=rows.length>0 && count===0;
  const top=rows.findLastIndex(row=>row[4]);
  section.replaceChildren();
  rows.forEach((row,i)=>{
    const div=document.createElement('div');
    div.className='row';
    div.innerHTML='<input type="checkbox"><span></span><input maxlength="60"><select></select><button type="button">↑</button><button type="button">↓</button>';
    const [check,pair,name,role,up,down]=div.children;
    pair.textContent=row[0]+'/'+row[1];
    check.checked=row[4];
    name.value=row[2];
    name.oninput=()=>row[2]=name.value.trim()||pair.textContent;
    const exposed=i===top;
    check.onchange=()=>{row[4]=check.checked;renderRows()};
    role.disabled=exposed;
    const material=exposed?'top':row[3]==='top'?'upper':row[3];
    for(const key of exposed?['top']:['active','poly','contact','lower','via','metal','upper'])
      role.add(new Option(key,key,false,key===material));
    role.onchange=()=>row[3]=role.value;
    for(const [control,label] of [[check,'Include'],[name,'Name'],[role,'Finish'],[up,'Move earlier'],[down,'Move later']])
      control.setAttribute('aria-label',label+' '+pair.textContent);
    function move(j){
      [rows[j],rows[i]]=[rows[i],rows[j]];
      renderRows();
      section.children[j].scrollIntoView({block:'nearest'});
    }
    up.disabled=!i;
    down.disabled=i===rows.length-1;
    up.onclick=()=>move(i-1);
    down.onclick=()=>move(i+1);
    section.append(div);
  });
}
for(const id of ['all','none']) {
  $('#'+id).onclick=()=>{
    for(const row of rows) row[4]=id==='all';
    renderRows();
  };
}
$('#edit').onclick=()=>editor(current);
$('#close').onclick=()=>dialog.close();
$('form').onsubmit=e=>{
  e.preventDefault();
  const options={source:editing.source,cell:$('#cell').value};
  if(rows.length) {
    const selected=rows.filter(r=>r[4]);
    if(!selected.length){$('p').textContent='Select at least one layer.';return}
    for(const r of selected) if(r[3]==='top') r[3]='upper';
    selected.at(-1)[3]='top';
    options.rows=rows;
  }
  dialog.close();
  run(editing,options);
};
$('#demo').onclick=()=>{cancel();show('demo','AceputerV2',[1440.32,736.96])};
if(location.protocol==='file:' && !window.offline) notice('Double-click Start Viewer.cmd in this folder to open the viewer.');
else if(local) {
  $('#input').accept='.gds,.gdsii,.gds2,.str,.strm,.stream,.gz';
} else json('/initial').then(({demo})=>$('#demo').hidden=!demo)
  .catch(()=>notice('Open Start Viewer.cmd to run the local viewer.'));

async function buildLocal(file,options,v) {
  function fail(message) {
    if(v!==version) return;
    building?.terminate();
    building=null;
    notice(message);
  }
  try {
    if(location.protocol==='file:' && !window.offline) return fail('Open this site through a local HTTP server or Start Viewer.cmd.');
    if(!window.OffscreenCanvas || !window.WebAssembly) return fail('Use a current browser with WebAssembly and OffscreenCanvas.');
    const html=window.offline?.template ?? await (await fetch('assets/index.html')).text();
    if(v!==version) return;
    const worker=building=new Worker(window.offline?.worker || 'assets/local-worker.js');
    worker.onerror=()=>fail('Browser renderer stopped. Check available memory and reload.');
    worker.onmessage=({data:job})=>{
      if(v!==version) return;
      if(job.error) return fail(job.error);
      if(job.message) return notice(job.message,true);
      building=null;
      notice(job.warnings?.length ? job.warnings.join(' · ') : '');
      job.name=file.name;
      job.sourceFile=file;
      if(job.choose) {worker.terminate();return editor(job)}
      activeWorker?.terminate();
      terminatePool();
      activeWorker=worker;
      const {model,images,...info}=job;
      current=info;
      model.images=images;
      const modelMeta = {
        cell: model.cell,
        origin: model.origin,
        unit: model.unit,
        width: model.width,
        height: model.height,
        pairs: model.layers.map(l => l.pair),
      };
      const workerUrl = window.offline?.worker || 'assets/local-worker.js';
      let currentWorker = worker;
      let workerNeedsFile = false;
      let nextRequestId = 1;
      const pendingRequests = new Map();
      function rejectPending(err) {
        if (!pendingRequests.size) return;
        for (const reject of pendingRequests.values()) reject(err);
        pendingRequests.clear();
      }
      function ensureWorker() {
        if (!currentWorker) {
          currentWorker = activeWorker = new Worker(workerUrl);
          workerNeedsFile = true;
        }
        return currentWorker;
      }
      function releaseWorker() {
        rejectPending(cancelledError());
        if (currentWorker) {
          currentWorker.terminate();
          if (activeWorker === currentWorker) activeWorker = null;
          currentWorker = null;
          workerNeedsFile = true;
        }
      }
      cancelPool = () => rejectPending(cancelledError());
      // Serialize mode changes with any viewport request still in flight.
      let tail=Promise.resolve();
      function request(payload,progress) {
        const result=tail.then(()=>new Promise((resolve,reject)=>{
          if (v !== version) return reject(cancelledError());
          const id = nextRequestId++;
          const w = ensureWorker();
          const msg = workerNeedsFile ? {...payload, file, modelMeta} : payload;
          const full=[];
          function settle(fn, value) {
            if (!pendingRequests.has(id)) return;
            pendingRequests.delete(id);
            fn(value);
          }
          pendingRequests.set(id, reject);
          w.onmessage=({data})=>{
            if(data.error) settle(reject, Error(data.error));
            else if(data.tooLarge) settle(resolve, {tooLarge:true});
            else if(data.geometry) {
              workerNeedsFile = false;
              const idx = data.layerIndex ?? full.length;
              full[idx] = data.geometry;
              const doneCount = full.filter(Boolean).length;
              progress(doneCount, idx, data.geometry);
            } else {
              workerNeedsFile = false;
              settle(resolve, data.complete?full:data.results);
            }
          };
          w.onmessageerror=()=>settle(reject, Error('Browser renderer returned invalid data.'));
          w.onerror=()=>settle(reject, Error('Browser renderer stopped.'));
          try {
            w.postMessage(msg);
          } catch (error) {
            settle(reject, error);
          }
        }));
        tail=result.then(()=>{},()=>{});
        return result;
      }
      model.render=windows=>request({windows,detail:true});
      model.prepare=(progress,visibleIndices)=>{
        const indices = visibleIndices?.length ? visibleIndices : modelMeta.pairs.map((_,i)=>i);
        const payload = currentWorker && !workerNeedsFile
          ? {full:true, visibleIndices:indices}
          : {prepareLayers:indices};
        return request(payload,progress).then(res=>{
          // All visible layers are now resident in GPU VRAM: terminate the worker
          // immediately to reclaim the entire parsed GDSII WASM + JS heap.
          if (res && !res.tooLarge) releaseWorker();
          return res;
        });
      };
      model.stopWorkers=terminatePool;
      window.localModel=model;
      const label=document.createElement('span');
      label.textContent=job.cell;
      const escaped=label.innerHTML.replaceAll('"','&quot;');
      show(null,file.name,job.size);
      frame.srcdoc=html.replace('href="die.css"','href="assets/die.css"').replaceAll('<script defer src="','<script defer src="assets/')
        .replace('<script defer src="assets/model.js"></script>','<script>const gdsModel=parent.localModel;</script>')
        .replace('preview.webp','data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=')
        .replaceAll('{{TITLE}}',()=>escaped);
    };
    worker.postMessage({file,options});
  } catch(error) {fail(error.message)}
}

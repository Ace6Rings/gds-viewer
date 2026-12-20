const $ = selector => document.querySelector(selector);
const frame=$('iframe'), dialog=$('dialog'), statusBox=$('aside');
let current, editing, rows, version=0;
function show(id,name,size) {
  frame.src='/'+id+'/index.html';
  frame.hidden=true;
  $('#empty').hidden=true;
  $('#file').textContent=name;
  $('#file').title=name;
  $('#size').textContent=size.join(' × ')+' µm';
  $('#edit').hidden=!current;
}
function notice(message,busy=false) {
  statusBox.hidden=!message;
  $('aside span').textContent=message;
  statusBox.classList.toggle('busy',busy);
  $('aside button').hidden=busy;
}
$('aside button').onclick=()=>notice('');
window.onmessage=e=>{
  if(e.source===frame.contentWindow && e.origin===location.origin)
    document.documentElement.classList.toggle('dark',!!e.data.dark);
};
function enableDrop(doc) {
  let timer;
  doc.addEventListener('dragover',e=>{
    e.preventDefault();
    $('#drop').hidden=false;
    clearTimeout(timer);
    timer=setTimeout(()=>$('#drop').hidden=true,180);
  });
  doc.addEventListener('drop',e=>{
    e.preventDefault();
    $('#drop').hidden=true;
    const file=e.dataTransfer.files[0];
    if(file) run(file);
  });
}
enableDrop(document);
frame.onload=()=>{
  if(!frame.getAttribute('src')) return;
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
  const v=++version;
  notice('Opening '+file.name,true);
  try {
    const {id}=await json(options?'/build':'/import',{method:'POST',headers:{'X-GDS':'local'},body:options?JSON.stringify(options):file});
    while(v===version) {
      const job=await json('/status/'+id);
      if(v!==version) return;
      if(job.status==='error') throw Error(job.message);
      if(job.status==='busy'){
        notice(job.message,true);
        await new Promise(resolve=>setTimeout(resolve,550));
        continue;
      }
      notice('');
      job.name=file.name;
      if(job.status==='choose') return editor(job);
      current=job;
      show(job.id,job.name,job.size);
      return;
    }
  } catch(error) {
    if(v===version) notice(error.message);
  }
}
function editor(job) {
  editing=job;
  $('#cell').replaceChildren(...job.roots.map(name=>new Option(name,name,false,name===job.cell)));
  $('#cells').hidden=job.roots.length===1;
  $('#cell').onchange=()=>{
    const mapped=!!job.rows && $('#cell').value===job.cell;
    rows=mapped?structuredClone(job.rows):[];
    $('p').textContent=mapped?
      (job.known?'GF180 preset suggested by layer numbers. ':'Numeric order assumed. ')+
      'Check layers to include, from bottom to top. The last selected layer gets the gold finish. Vias start hidden.':
      'Choose the top cell to render.';
    renderRows();
  };
  $('#cell').onchange();
  dialog.showModal();
}
function renderRows() {
  const section=$('section');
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
    const exposed=row[4] && !rows.slice(i+1).some(r=>r[4]);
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
json('/initial').then(({demo})=>{
  if(version) return;
  if(demo) show('demo','AceputerV2',[1440.32,736.96]);
  else $('#empty').hidden=false;
}).catch(()=>notice('Open Start Viewer.cmd to run the local viewer.'));

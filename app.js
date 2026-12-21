const $ = selector => document.querySelector(selector);
const frame = $('iframe');
const dialog = $('dialog');
const statusBox = $('aside');

let building = null;
let activeWorker = null;
let cancelPool = null;
let current = null;
let editing = null;
let rows = [];
let version = 0;

function cancelledError(message = 'Worker request cancelled.') {
  const err = Error(message);
  err.cancelled = true;
  return err;
}

function stopActiveWorkers() {
  building?.terminate();
  building = null;
  activeWorker?.terminate();
  activeWorker = null;
  if (cancelPool) {
    const fn = cancelPool;
    cancelPool = null;
    fn();
  }
}

try {
  document.documentElement.classList.toggle('dark', localStorage.getItem('gds-theme') === 'dark');
} catch {}

function show(name, size) {
  $('#quality').textContent = '';
  document.body.classList.remove('landing');
  frame.hidden = true;
  $('#file').textContent = name;
  $('#file').title = name;
  $('#size').textContent = size.join(' × ') + ' µm';
  $('#edit').hidden = !current;
}

function notice(message, busy = false, percent = null) {
  statusBox.hidden = !message;
  $('aside span').textContent = message;
  statusBox.classList.toggle('busy', busy);
  $('aside button').textContent = busy ? 'Cancel' : 'Dismiss';
  if (percent == null) $('progress').removeAttribute('value');
  else $('progress').value = percent;
}

function cancel() {
  ++version;
  stopActiveWorkers();
  notice('');
}

$('aside button').onclick = cancel;

window.onmessage = e => {
  if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
  if (typeof e.data?.dark === 'boolean') document.documentElement.classList.toggle('dark', e.data.dark);
  if (typeof e.data?.quality === 'string') $('#quality').textContent = e.data.quality;
};

function enableDrop(doc) {
  let timer;
  function leave() {
    document.body.classList.remove('dragging');
    $('#drop').hidden = true;
    $('#empty strong').textContent = 'Drop GDS file here';
  }
  doc.addEventListener('dragover', e => {
    e.preventDefault();
    if (dialog.open) return;
    document.body.classList.add('dragging');
    $('#empty strong').textContent = 'Release to open';
    $('#drop').hidden = false;
    clearTimeout(timer);
    timer = setTimeout(leave, 600);
  });
  doc.addEventListener('drop', e => {
    e.preventDefault();
    leave();
    if (dialog.open) return;
    const file = e.dataTransfer.files[0];
    if (file) run(file);
  });
}

enableDrop(document);
frame.onload = () => {
  if (!frame.getAttribute('src') && !frame.srcdoc) return;
  frame.hidden = false;
  enableDrop(frame.contentDocument);
};

$('#open').onclick = $('#empty').onclick = () => $('#input').click();
$('#input').onchange = e => {
  if (e.target.files.length) run(e.target.files[0]);
  e.target.value = '';
};

function normalizeRow(entry) {
  if (Array.isArray(entry)) {
    const [layer, datatype, name, role, enabled] = entry;
    return { layer, datatype, name, role, enabled: !!enabled };
  }
  return {
    layer: entry.layer,
    datatype: entry.datatype,
    name: entry.name,
    role: entry.role,
    enabled: !!entry.enabled,
  };
}

function buildViewerDocument(templateHtml, cellName) {
  const doc = new DOMParser().parseFromString(templateHtml, 'text/html');
  const titleText = cellName + ' | 3D GDS';
  doc.title = titleText;

  const stylesheet = doc.querySelector('link[href="die.css"]');
  if (stylesheet) stylesheet.setAttribute('href', 'assets/die.css');

  for (const script of doc.querySelectorAll('script[src]')) {
    const src = script.getAttribute('src');
    if (src === 'model.js') {
      const inline = doc.createElement('script');
      inline.textContent = 'const gdsModel = parent.localModel;';
      script.replaceWith(inline);
    } else if (src && !src.startsWith('assets/') && !src.startsWith('http')) {
      script.setAttribute('src', 'assets/' + src);
    }
  }

  const previewImg = doc.querySelector('img[src="preview.webp"]');
  if (previewImg) {
    previewImg.setAttribute('src', 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=');
  }

  const walker = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue.includes('{{TITLE}}')) {
      node.nodeValue = node.nodeValue.replaceAll('{{TITLE}}', cellName);
    }
  }
  for (const el of doc.querySelectorAll('[aria-label],[alt]')) {
    for (const attr of ['aria-label', 'alt']) {
      const val = el.getAttribute(attr);
      if (val && val.includes('{{TITLE}}')) {
        el.setAttribute(attr, val.replaceAll('{{TITLE}}', cellName));
      }
    }
  }

  return '<!doctype html>\n' + doc.documentElement.outerHTML;
}

function run(file, options) {
  cancel();
  const v = version;
  $('aside b').textContent = file.name;
  if (!options && !file.size) {
    return notice('This file is empty. Choose a GDSII or GDS.GZ layout.');
  }
  notice('Reading layout', true);
  return buildLocal(options ? file.sourceFile : file, options, v);
}

function editor(job) {
  $('h2').textContent = job.rows ? 'Layer map' : 'Choose a top cell';
  editing = job;
  $('#cell').replaceChildren(...job.roots.map(name => new Option(name, name, false, name === job.cell)));
  $('#cells').hidden = job.roots.length === 1;
  $('#cell').onchange = () => {
    const mapped = !!job.rows && $('#cell').value === job.cell;
    rows = mapped ? job.rows.map(r => ({ ...normalizeRow(r) })) : [];
    $('p').textContent = mapped
      ? (job.known ? job.known + ' preset suggested by layer numbers. ' : 'Numeric order assumed. ') +
        'Check layers to include, from bottom to top. The last selected layer gets the gold finish. Vias start hidden.'
      : 'Choose the top cell to render.';
    renderRows();
  };
  $('#cell').onchange();
  dialog.showModal();
}

function renderRows() {
  const section = $('section');
  const count = rows.filter(row => row.enabled).length;
  $('#bulk').hidden = rows.length < 3;
  $('#bulk small').textContent = count + ' of ' + rows.length + ' selected';
  $('footer button').disabled = rows.length > 0 && count === 0;
  const top = rows.findLastIndex(row => row.enabled);
  section.replaceChildren();
  rows.forEach((row, i) => {
    const div = document.createElement('div');
    div.className = 'row';

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = row.enabled;

    const pair = document.createElement('span');
    const pairLabel = row.layer + '/' + row.datatype;
    pair.textContent = pairLabel;

    const name = document.createElement('input');
    name.maxLength = 60;
    name.value = row.name;
    name.oninput = () => { row.name = name.value.trim() || pairLabel; };

    const role = document.createElement('select');
    const exposed = i === top;
    role.disabled = exposed;
    const material = exposed ? 'top' : (row.role === 'top' ? 'upper' : row.role);
    const roles = exposed ? ['top'] : ['active', 'poly', 'contact', 'lower', 'via', 'metal', 'upper'];
    for (const key of roles) role.add(new Option(key, key, false, key === material));
    role.onchange = () => { row.role = role.value; };

    check.onchange = () => { row.enabled = check.checked; renderRows(); };

    const up = document.createElement('button');
    up.type = 'button';
    up.textContent = '↑';
    up.disabled = !i;
    up.onclick = () => move(i - 1);

    const down = document.createElement('button');
    down.type = 'button';
    down.textContent = '↓';
    down.disabled = i === rows.length - 1;
    down.onclick = () => move(i + 1);

    function move(j) {
      [rows[j], rows[i]] = [rows[i], rows[j]];
      renderRows();
      section.children[j].scrollIntoView({ block: 'nearest' });
    }

    for (const [control, label] of [
      [check, 'Include'],
      [name, 'Name'],
      [role, 'Finish'],
      [up, 'Move earlier'],
      [down, 'Move later'],
    ]) {
      control.setAttribute('aria-label', label + ' ' + pairLabel);
    }

    div.append(check, pair, name, role, up, down);
    section.append(div);
  });
}

for (const id of ['all', 'none']) {
  $('#' + id).onclick = () => {
    for (const row of rows) row.enabled = id === 'all';
    renderRows();
  };
}

$('#edit').onclick = () => editor(current);
$('#close').onclick = () => dialog.close();
$('form').onsubmit = e => {
  e.preventDefault();
  const options = { cell: $('#cell').value };
  if (rows.length) {
    const selected = rows.filter(r => r.enabled);
    if (!selected.length) {
      $('p').textContent = 'Select at least one layer.';
      return;
    }
    for (const r of selected) if (r.role === 'top') r.role = 'upper';
    selected.at(-1).role = 'top';
    options.rows = rows.map(r => ({ ...r }));
  }
  dialog.close();
  run(editing, options);
};

if (location.protocol === 'file:') {
  notice('Open this app through a local HTTP server (npm start).');
} else {
  $('#input').accept = '.gds,.gdsii,.gds2,.str,.strm,.stream,.gz';
}

async function buildLocal(file, options, v) {
  function fail(message) {
    if (v !== version) return;
    building?.terminate();
    building = null;
    notice(message);
  }
  try {
    if (location.protocol === 'file:') {
      return fail('Open this site through a local HTTP server (npm start).');
    }
    if (!window.OffscreenCanvas || !window.WebAssembly) {
      return fail('Use a current browser with WebAssembly and OffscreenCanvas.');
    }
    const html = await (await fetch('assets/index.html')).text();
    if (v !== version) return;
    const workerUrl = 'assets/local-worker.js';
    const worker = building = new Worker(workerUrl);
    worker.onerror = () => fail('Browser renderer stopped. Check available memory and reload.');
    worker.onmessage = ({ data: job }) => {
      if (v !== version) return;
      if (job.error) return fail(job.error);
      if (job.message) return notice(job.message, true, job.percent ?? null);
      building = null;
      notice(job.warnings?.length ? job.warnings.join(' · ') : '');
      job.name = file.name;
      job.sourceFile = file;
      if (job.choose) {
        worker.terminate();
        return editor(job);
      }
      activeWorker?.terminate();
      if (cancelPool) {
        const fn = cancelPool;
        cancelPool = null;
        fn();
      }
      activeWorker = worker;
      const { model, images, ...info } = job;
      current = info;
      model.images = images;
      const modelMeta = {
        cell: model.cell,
        origin: model.origin,
        unit: model.unit,
        width: model.width,
        height: model.height,
        pairs: model.layers.map(l => l.pair),
      };
      let currentWorker = worker;
      let workerNeedsFile = false;
      let nextRequestId = 1;
      const pendingRequests = new Map();
      // Serialize mode changes with any viewport request still in flight.
      let tail = Promise.resolve();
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
        tail = Promise.resolve();
        if (currentWorker) {
          currentWorker.terminate();
          if (activeWorker === currentWorker) activeWorker = null;
          currentWorker = null;
          workerNeedsFile = true;
        }
      }
      cancelPool = releaseWorker;
      function request(payload, progress, onStatus) {
        const result = tail.then(() => new Promise((resolve, reject) => {
          if (v !== version) return reject(cancelledError());
          const id = nextRequestId++;
          const w = ensureWorker();
          const msg = workerNeedsFile ? { ...payload, file, modelMeta } : payload;
          const full = [];
          function settle(fn, value) {
            if (!pendingRequests.has(id)) return;
            pendingRequests.delete(id);
            fn(value);
          }
          pendingRequests.set(id, reject);
          w.onmessage = ({ data }) => {
            if (data.error) settle(reject, Error(data.error));
            else if (data.prepProgress) {
              workerNeedsFile = false;
              onStatus?.(data.prepProgress);
            } else if (data.message) {
              if (v === version) notice(data.message, true, data.percent ?? null);
            } else if (data.tooLarge) {
              workerNeedsFile = false;
              if (data.warnings?.length && v === version) {
                notice(data.warnings.join(' · '));
              }
              settle(resolve, {
                tooLarge: true,
                reason: data.reason,
                layerIndex: data.layerIndex,
                pair: data.pair,
                layerStats: data.layerStats,
              });
            } else if (data.geometry) {
              workerNeedsFile = false;
              const idx = data.layerIndex ?? full.length;
              full[idx] = data.geometry;
              const doneCount = full.filter(Boolean).length;
              progress(doneCount, idx, data.geometry);
            } else {
              workerNeedsFile = false;
              if (data.warnings?.length && v === version) {
                notice(data.warnings.join(' · '));
              }
              if (data.complete) {
                full.quality = data.quality;
                full.anyLossy = data.anyLossy;
                full.truncated = data.truncated;
                full.layerStats = data.layerStats;
                settle(resolve, full);
              } else {
                settle(resolve, data.results);
              }
            }
          };
          w.onmessageerror = () => settle(reject, Error('Browser renderer returned invalid data.'));
          w.onerror = () => settle(reject, Error('Browser renderer stopped.'));
          try {
            w.postMessage(msg);
          } catch (error) {
            settle(reject, error);
          }
        }));
        tail = result.then(() => {}, () => {});
        return result;
      }
      model.render = windows => request({ windows, detail: true });
      model.prepare = (progress, visibleIndices, gpuBudget, onStatus) => {
        const indices = visibleIndices?.length ? visibleIndices : modelMeta.pairs.map((_, i) => i);
        const payload = currentWorker && !workerNeedsFile
          ? { full: true, visibleIndices: indices, gpuBudget }
          : { prepareLayers: indices, gpuBudget };
        return request(payload, progress, onStatus).then(res => {
          // All visible layers are now resident in GPU VRAM: terminate the worker
          // immediately to reclaim the entire parsed GDSII WASM + JS heap.
          // On tooLarge fallback, keep the parsed worker alive so viewport streaming is instant.
          if (res && !res.tooLarge) releaseWorker();
          return res;
        });
      };
      model.stopWorkers = () => {
        releaseWorker();
      };
      window.localModel = model;
      show(file.name, job.size);
      frame.srcdoc = buildViewerDocument(html, job.cell);
    };
    worker.postMessage({ file, options });
  } catch (error) {
    fail(error.message);
  }
}

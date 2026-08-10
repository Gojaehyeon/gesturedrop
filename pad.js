import { FilesetResolver, GestureRecognizer } from '/node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';

const $ = (s) => document.querySelector(s);
const CHUNK = 512 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MY_ID = crypto.randomUUID();

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', svg: 'image/svg+xml',
  pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime',
  txt: 'text/plain', md: 'text/plain',
};
const mimeOf = (name) => MIME_BY_EXT[(name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const isImage = (name) => mimeOf(name).startsWith('image/');
const iconOf = (name) => {
  const m = mimeOf(name);
  if (m.startsWith('image/')) return '🖼️';
  if (m.startsWith('video/')) return '🎞️';
  if (m === 'application/pdf') return '📕';
  return '📄';
};
const fmtSize = (n) => n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';

function b64FromBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
function bytesFromB64(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

// ---------- storage (IndexedDB) ----------

let db = null;
function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('gesturedrop', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const dbOp = (mode, fn) => new Promise((res, rej) => {
  const t = db.transaction('files', mode);
  const req = fn(t.objectStore('files'));
  t.oncomplete = () => res(req && req.result);
  t.onerror = () => rej(t.error);
});
const dbPut = (rec) => dbOp('readwrite', (s) => s.put(rec));
const dbDel = (id) => dbOp('readwrite', (s) => s.delete(id));
const dbAll = () => dbOp('readonly', (s) => s.getAll());

// ---------- state ----------

let files = [];
let remoteHold = null; // { peer, file }
let heldLocal = null;  // record currently grabbed here
let viewing = null;    // record open in the viewer
let busy = false;
let rx = null;         // incoming transfer
const thumbUrls = new Map();

// ---------- grid ----------

async function render() {
  files = (await dbAll()).sort((a, b) => b.at - a.at);
  const grid = $('#grid');
  grid.innerHTML = '';
  $('#empty').classList.toggle('hidden', files.length > 0);
  for (const f of files) {
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.id = f.id;
    const box = document.createElement('div');
    box.className = 'box';
    if (isImage(f.name)) {
      if (!thumbUrls.has(f.id)) thumbUrls.set(f.id, URL.createObjectURL(f.blob));
      const img = document.createElement('img');
      img.src = thumbUrls.get(f.id);
      box.appendChild(img);
    } else {
      box.textContent = iconOf(f.name);
    }
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = f.name;
    const sz = document.createElement('div');
    sz.className = 'sz';
    sz.textContent = fmtSize(f.size);
    tile.append(box, name, sz);
    tile.addEventListener('click', () => openViewer(f));
    grid.appendChild(tile);
  }
}

function uniqueName(name) {
  const names = new Set(files.map((f) => f.name));
  if (!names.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 2;
  while (names.has(`${base} (${i})${ext}`)) i++;
  return `${base} (${i})${ext}`;
}

// ---------- viewer ----------

function openViewer(f, opts = {}) {
  viewing = f;
  $('#vname').textContent = f.name;
  const body = $('#vbody');
  body.innerHTML = '';
  if (isImage(f.name)) {
    const img = document.createElement('img');
    img.src = thumbUrls.get(f.id) || URL.createObjectURL(f.blob);
    if (opts.pop) img.classList.add('popin');
    body.appendChild(img);
  } else {
    body.innerHTML = `<div class="bigicon${opts.pop ? ' popin' : ''}">${iconOf(f.name)}</div>`;
  }
  $('#viewer').classList.remove('hidden');
}
function closeViewer() {
  viewing = null;
  $('#viewer').classList.add('hidden');
}
$('#vclose').addEventListener('click', closeViewer);
$('#vdelete').addEventListener('click', async () => {
  if (!viewing) return;
  await dbDel(viewing.id);
  thumbUrls.delete(viewing.id);
  closeViewer();
  render();
});
$('#vshare').addEventListener('click', async () => {
  if (!viewing) return;
  const file = new File([viewing.blob], viewing.name, { type: mimeOf(viewing.name) });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
      return;
    }
  } catch { /* fall through to download */ }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(viewing.blob);
  a.download = viewing.name;
  a.click();
});

// ---------- fx (portal / suck / pop-in) ----------

const fx = $('#fx');
const clearFx = () => (fx.innerHTML = '');

function showPortal() {
  clearFx();
  const p = document.createElement('div');
  p.className = 'portal';
  p.innerHTML = '<div class="ring"></div><div class="pct"></div>';
  fx.appendChild(p);
  p.animate(
    [{ transform: 'translate(-50%,-50%) scale(0)', opacity: 0 },
     { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
    { duration: 300, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.2)', fill: 'forwards' }
  );
}
function portalProgress(pct) {
  const el = fx.querySelector('.portal .pct');
  if (el) el.textContent = Math.round(pct * 100) + '%';
}
function endPortal() {
  const p = fx.querySelector('.portal');
  if (!p) { clearFx(); return; }
  p.animate(
    [{ transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
     { transform: 'translate(-50%,-50%) scale(2.4)', opacity: 0 }],
    { duration: 320, fill: 'forwards' }
  ).onfinish = clearFx;
}

function suckViewer(done) {
  const src = $('#vbody img');
  const rect = src ? src.getBoundingClientRect()
    : { left: innerWidth / 2 - 90, top: innerHeight / 2 - 90, width: 180, height: 180 };
  const card = document.createElement('div');
  card.className = 'fxcard' + (src ? '' : ' ph');
  Object.assign(card.style, {
    left: rect.left + 'px', top: rect.top + 'px',
    width: rect.width + 'px', height: rect.height + 'px',
  });
  if (src) { const i = document.createElement('img'); i.src = src.src; card.appendChild(i); }
  else card.textContent = viewing ? iconOf(viewing.name) : '📄';
  clearFx();
  fx.appendChild(card);
  closeViewer();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = innerWidth / 2 - cx;   // front camera: top-center
  const dy = 8 - cy;
  card.animate([
    { transform: 'translate(0,0) scale(1) rotate(0)', opacity: 1, filter: 'blur(0)' },
    { transform: `translate(${dx * 0.12}px, ${dy * 0.08}px) scale(0.92) rotate(-2deg)`, offset: 0.3 },
    { transform: `translate(${dx}px, ${dy}px) scale(0.02) rotate(14deg)`, opacity: 0.4, filter: 'blur(8px)' },
  ], { duration: 750, easing: 'cubic-bezier(0.65, -0.15, 0.9, 0.4)', fill: 'forwards' })
    .onfinish = () => { clearFx(); done && done(); };
}

function popInTile(id) {
  const tile = document.querySelector(`.tile[data-id="${id}"]`);
  if (tile) tile.classList.add('popin');
}

// ---------- websocket ----------

let ws = null;
let pullTimer = null;

function wsLog(msg) {
  try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'log', msg })); } catch { /* best effort */ }
}
window.addEventListener('error', (e) => wsLog('js-error: ' + e.message + ' @' + e.filename + ':' + e.lineno));
window.addEventListener('unhandledrejection', (e) => wsLog('promise-error: ' + (e.reason && e.reason.message || e.reason)));

function setDot(on) { $('#dot').classList.toggle('on', on); }

function renderPill() {
  $('#pill').classList.add('hidden'); // stealth mode: no hint banners
}

function connect() {
  ws = new WebSocket(`wss://${location.host}/ws`);
  ws.onopen = () => {
    setDot(true);
    ws.send(JSON.stringify({ type: 'hello', id: MY_ID, name: 'iPad' }));
  };
  ws.onclose = () => {
    setDot(false);
    remoteHold = null;
    rx = null;
    if (busy) { endPortal(); busy = false; } // never leave gestures locked
    renderPill();
    setTimeout(connect, 3000);
  };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    handle(m);
  };
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (!ws || ws.readyState > 1)) connect();
});

async function handle(m) {
  switch (m.type) {
    case 'hold':
      remoteHold = { peer: m.name, file: m.file };
      renderPill();
      break;
    case 'unhold':
      remoteHold = null;
      renderPill();
      break;
    case 'pull':
      if (heldLocal && heldLocal.id === m.fileId) {
        clearTimeout(holdTimer);
        sendHeld();
      }
      break;
    case 'file-start':
      clearTimeout(pullTimer);
      rx = { name: m.file.name, size: m.file.size, parts: [], received: 0 };
      busy = true;
      showPortal();
      break;
    case 'file-chunk': {
      if (!rx) return;
      const bytes = bytesFromB64(m.data);
      rx.parts.push(bytes);
      rx.received += bytes.length;
      portalProgress(rx.size ? rx.received / rx.size : 0);
      break;
    }
    case 'file-end': {
      if (!rx) return;
      const blob = new Blob(rx.parts, { type: mimeOf(rx.name) });
      const rec = { id: crypto.randomUUID(), name: uniqueName(rx.name), size: blob.size, blob, at: Date.now() };
      rx = null;
      remoteHold = null;
      await dbPut(rec);
      endPortal();
      await render();
      popInTile(rec.id);
      renderPill();
      busy = false;
      openViewer(rec, { pop: true }); // arrival opens centered
      break;
    }
  }
}

async function sendHeld() {
  const f = heldLocal;
  busy = true;
  ws.send(JSON.stringify({ type: 'file-start', file: { id: f.id, name: f.name, size: f.blob.size } }));
  for (let off = 0; off < f.blob.size; off += CHUNK) {
    const bytes = new Uint8Array(await f.blob.slice(off, off + CHUNK).arrayBuffer());
    ws.send(JSON.stringify({ type: 'file-chunk', data: b64FromBytes(bytes) }));
    while (ws.bufferedAmount > 4 * 1024 * 1024) await sleep(50);
  }
  ws.send(JSON.stringify({ type: 'file-end' }));
  heldLocal = null;
  renderPill();
  busy = false;
}

// ---------- gestures ----------

const FIST_FRAMES = 2;      // near-instant grab
const PALM_FRAMES = 5;      // palms false-positive more easily
const FIST_COOLDOWN = 1500; // short: a wasted trigger shouldn't lock out the retry
const PALM_COOLDOWN = 1500;
const MIN_HAND = 0.11; // hand bbox as fraction of frame — distant hands (phone grip) don't count
const EMOJI = { Closed_Fist: '✊', Open_Palm: '✋', None: '·' };
let streak = { name: 'None', n: 0, fresh: false };
let nonRun = { Closed_Fist: 100, Open_Palm: 100 }; // frames since we last saw each gesture
let cooldownUntil = 0;

function handSize(result) {
  const lm = result.landmarks && result.landmarks[0];
  if (!lm) return 0;
  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const p of lm) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return Math.max(maxX - minX, maxY - minY);
}
const HOLD_TIMEOUT = 10000; // long enough to walk over to the Mac and open the palm
let holdTimer = null;

function restoreHold() {
  if (!heldLocal || busy) return;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'unhold' }));
  const rec = heldLocal;
  heldLocal = null;
  renderPill();
  openViewer(rec, { pop: true });
}

function onGesture(name, score, size) {
  if (score < (name === 'Closed_Fist' ? 0.4 : 0.55)) name = 'None'; // fists score lower at angles
  if (name !== 'None' && size < MIN_HAND) name = 'None';
  if (name === streak.name) streak.n++;
  // "fresh" = the gesture just appeared after clearly NOT being held —
  // a hand continuously gripping a phone never re-triggers
  else streak = { name, n: 1, fresh: nonRun[name] === undefined || nonRun[name] >= 3 };
  for (const k of Object.keys(nonRun)) nonRun[k] = k === name ? 0 : nonRun[k] + 1;
  $('#badge').textContent = EMOJI[name] || '·';

  if (Date.now() < cooldownUntil) return;

  if (name === 'Closed_Fist' && streak.n >= FIST_FRAMES && streak.fresh) {
    wsLog(`fist: viewing=${!!viewing} held=${!!heldLocal} busy=${busy}`);
    if (viewing && !heldLocal && !busy) {
      cooldownUntil = Date.now() + FIST_COOLDOWN;
      streak = { name: 'None', n: 0, fresh: false };
      const rec = viewing;
      suckViewer(() => {
        heldLocal = rec;
        renderPill();
        ws.send(JSON.stringify({ type: 'hold', name: 'iPad', file: { id: rec.id, name: rec.name, size: rec.size } }));
        clearTimeout(holdTimer);
        holdTimer = setTimeout(restoreHold, HOLD_TIMEOUT);
      });
    }
  } else if (name === 'Open_Palm' && streak.n >= PALM_FRAMES && streak.fresh) {
    if (heldLocal && !busy) {
      cooldownUntil = Date.now() + PALM_COOLDOWN;
      streak = { name: 'None', n: 0, fresh: false };
      clearTimeout(holdTimer);
      restoreHold();
    } else if (remoteHold && !busy) {
      cooldownUntil = Date.now() + PALM_COOLDOWN;
      streak = { name: 'None', n: 0, fresh: false };
      busy = true;
      showPortal();
      ws.send(JSON.stringify({ type: 'pull', fileId: remoteHold.file.id }));
      clearTimeout(pullTimer);
      pullTimer = setTimeout(() => {
        // holder vanished (e.g. its 5s hold expired) — unlock instead of spinning forever
        if (busy && !rx) { wsLog('pull timeout — reset'); endPortal(); busy = false; remoteHold = null; renderPill(); }
      }, 4000);
    }
  }
}

async function loadRecognizer() {
  const vision = await FilesetResolver.forVisionTasks('/node_modules/@mediapipe/tasks-vision/wasm');
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: '/assets/gesture_recognizer.task', delegate },
    runningMode: 'VIDEO',
    numHands: 1,
  });
  try { return await GestureRecognizer.createFromOptions(vision, opts('GPU')); }
  catch { return await GestureRecognizer.createFromOptions(vision, opts('CPU')); }
}

async function startCamera() {
  const video = $('#cam');
  const recognizerP = loadRecognizer();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: 640, height: 480 },
  });
  video.srcObject = stream;
  await new Promise((r) => (video.onloadeddata = r));
  const recognizer = await recognizerP;
  const ZOOM = 2; // center-crop: halves the effective field of view
  const camview = $('#camview');
  const ctx = camview.getContext('2d');
  setInterval(() => {
    if (video.readyState < 2 || document.hidden) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;
    const sw = vw / ZOOM;
    const sh = vh / ZOOM;
    ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, camview.width, camview.height);
    const result = recognizer.recognizeForVideo(camview, performance.now());
    const g = result.gestures?.[0]?.[0];
    onGesture(g ? g.categoryName : 'None', g ? g.score : 0, handSize(result));
  }, 66);
}

async function keepAwake() {
  try {
    let lock = await navigator.wakeLock.request('screen');
    document.addEventListener('visibilitychange', async () => {
      if (!document.hidden) lock = await navigator.wakeLock.request('screen');
    });
  } catch { /* not supported — fine */ }
}

// ---------- boot ----------

$('#start').addEventListener('click', async () => {
  const start = $('#start');
  try {
    await startCamera();
    start.classList.add('hidden');
    keepAwake();
  } catch (e) {
    start.querySelector('.s').textContent = '카메라를 열 수 없습니다: ' + e.message;
  }
});

// first-load seed: bundled sample images appear in the grid automatically
async function seedSamples() {
  let names = [];
  try { names = await (await fetch('/samples.json')).json(); } catch { return; }
  const have = new Set(files.map((f) => f.name));
  let added = false;
  for (const name of names) {
    if (have.has(name)) continue;
    try {
      const res = await fetch('/assets/samples/' + encodeURIComponent(name));
      if (!res.ok) continue;
      const blob = await res.blob();
      await dbPut({ id: crypto.randomUUID(), name, size: blob.size, blob, at: Date.now() });
      added = true;
    } catch { /* skip this sample */ }
  }
  if (added) await render();
}

db = await openDb();
await render();
await seedSamples();
connect();

const {
  app, BrowserWindow, Tray, Menu, ipcMain, shell, screen,
  desktopCapturer, systemPreferences, nativeImage, clipboard,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { Bonjour } = require('bonjour-service');

const MY_ID = crypto.randomUUID();
const MY_NAME = os.hostname().replace(/\.local$/, '');

// mirror logs to a file so detached (LaunchServices) runs are debuggable
const LOG_FILE = path.join(os.homedir(), '.gesturedrop', 'gd.log');
try {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  fs.writeFileSync(LOG_FILE, `--- ${new Date().toISOString()} pid ${process.pid} ---\n`);
  for (const m of ['log', 'error']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => {
      orig(...a);
      try {
        fs.appendFileSync(LOG_FILE, a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ') + '\n');
      } catch { /* logging only */ }
    };
  }
} catch { /* logging only */ }
const CHUNK = 512 * 1024;
const SMOKE = process.argv.some((a) => a.startsWith('--smoke'));
const OWN_APP_NAMES = ['Electron', 'GestureDrop'];

let gestureWin = null;
let overlayWin = null;
let tray = null;
let held = null;  // { app, title, doc, x, y, w, h, img, file? }
let busy = false;
let quitting = false;
const HOLD_TIMEOUT = 5000; // grabbed but nobody took it → auto-restore
let holdTimer = null;

const overlayAlive = () => overlayWin && !overlayWin.isDestroyed();
const overlaySend = (ch, data) => { if (overlayAlive()) overlayWin.webContents.send(ch, data); };
const peerSockets = new Map(); // peerId -> { name, sock }
const remoteHolds = new Map(); // peerId -> { name, file, sock }
const rxState = new Map();     // sock -> in-progress download

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitIpc = (ch, ms) => new Promise((res) => {
  const timer = setTimeout(() => { ipcMain.removeListener(ch, fn); res(false); }, ms);
  const fn = () => { clearTimeout(timer); res(true); };
  ipcMain.once(ch, fn);
});
const setTray = (text) => { if (tray) tray.setTitle(' ' + text); };

// ---------- AppleScript helpers ----------

function osa(script) {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 30000 }, (err, out, stderr) => {
      if (err) { console.log('[gd] osascript error:', (stderr || err.message).trim().replace(/\n/g, ' ⏎ ')); resolve(null); }
      else resolve(out.trim());
    });
  });
}

async function getFrontWindowInfo() {
  const out = await osa(`tell application "System Events"
    set p to first application process whose frontmost is true
    set pname to name of p
    set w to front window of p
    set {xx, yy} to position of w
    set {ww, hh} to size of w
    set d to ""
    try
      set d to value of attribute "AXDocument" of w
    end try
    set t to ""
    try
      set t to name of w
    end try
    return pname & linefeed & t & linefeed & d & linefeed & xx & linefeed & yy & linefeed & ww & linefeed & hh
  end tell`);
  if (!out) return null;
  const [appName, title, doc, x, y, w, h] = out.split('\n');
  let docPath = null;
  if (doc && doc !== 'missing value' && doc.startsWith('file://')) {
    docPath = decodeURIComponent(doc.replace(/^file:\/\//, ''));
  }
  return { app: appName, title, doc: docPath, x: +x, y: +y, w: +w, h: +h };
}

const setAppVisible = (name, visible) =>
  osa(`tell application "System Events" to set visible of application process "${name}" to ${visible}`);
const activateApp = (name) => osa(`tell application "${name}" to activate`);

function centerAppFrontWindow(appName) {
  const wa = screen.getPrimaryDisplay().workArea;
  return osa(`tell application "System Events" to tell application process "${appName}"
    set frontmost to true
    set {ww, hh} to size of front window
    set position of front window to {${wa.x} + (${wa.width} - ww) div 2, ${wa.y} + (${wa.height} - hh) div 2}
  end tell`);
}

// ---------- window snapshot ----------

async function captureWindow(info) {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: Math.round(info.w * 2), height: Math.round(info.h * 2) },
    });
    const src =
      sources.find((s) => s.name === info.title) ||
      (info.title && sources.find((s) => s.name.includes(info.title)));
    if (!src || src.thumbnail.isEmpty()) return null;
    return src.thumbnail.toDataURL();
  } catch (e) {
    console.log('[gd] capture failed:', e.message);
    return null;
  }
}

// ---------- gesture actions ----------

function showOverlayOn(rect) {
  const disp = screen.getDisplayMatching(rect);
  overlayWin.setBounds(disp.bounds);
  overlayWin.showInactive();
  return disp.bounds;
}

async function onFist(src = 'gesture') {
  if (busy || held || quitting) return;
  if (src === 'camera' && remoteHolds.size) {
    // a peer just grabbed something — this fist was almost certainly aimed at
    // the peer's camera, not ours (both cameras can see the same hand)
    console.log('[gd] fist ignored — peer is holding');
    return;
  }
  console.log('[gd] onFist via', src);
  // window snapshot and AX window info race in parallel — halves grab latency
  const capP = desktopCapturer
    .getSources({ types: ['window'], thumbnailSize: { width: 1600, height: 1600 } })
    .catch(() => []);
  const info = await getFrontWindowInfo();
  if (!info || !info.app || OWN_APP_NAMES.includes(info.app)) {
    console.log('[gd] fist: no grabbable front window');
    return;
  }
  busy = true;
  console.log(`[gd] grabbing "${info.title}" (${info.app}) doc=${info.doc || 'none'}`);
  let img = null;
  const sources = await capP;
  const match =
    sources.find((s) => s.name === info.title) ||
    (info.title && sources.find((s) => s.name.includes(info.title)));
  if (match && !match.thumbnail.isEmpty()) img = match.thumbnail.toDataURL();
  if (!img) console.log('[gd] no snapshot (screen recording permission?) — using placeholder card');

  const disp = showOverlayOn({ x: info.x, y: info.y, width: info.w, height: info.h });
  overlaySend('suck', {
    img,
    rect: { x: info.x - disp.x, y: info.y - disp.y, w: info.w, h: info.h },
    target: { x: disp.width / 2, y: 10 },
    title: info.title || info.app,
  });
  await waitIpc('overlay-covering', 1500); // overlay painted the snapshot
  await setAppVisible(info.app, false);    // real window vanishes behind it

  held = { ...info, img };
  if (info.doc) {
    try {
      const st = fs.statSync(info.doc);
      if (!st.isFile()) throw new Error('AXDocument is not a regular file: ' + info.doc);
      held.file = { id: crypto.randomUUID(), name: path.basename(info.doc), size: st.size, path: info.doc };
      broadcast({ type: 'hold', name: MY_NAME, file: { id: held.file.id, name: held.file.name, size: held.file.size } });
    } catch (e) { console.log('[gd] doc stat failed:', e.message); }
  }
  setTray('•');
  console.log('[gd] held');
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    if (held && !busy) {
      console.log('[gd] hold timeout — restoring');
      onPalm('timeout', { quick: true });
    }
  }, HOLD_TIMEOUT);

  await waitIpc('overlay-done', 3000);
  overlayWin.hide();
  busy = false;
}

async function onPalm(src = 'gesture', opts = {}) {
  if (busy || quitting) return;
  console.log('[gd] onPalm via', src);
  if (remoteHolds.size) { startPull(); return; }
  if (!held) return;
  clearTimeout(holdTimer);
  busy = true;
  console.log('[gd] releasing', held.title || held.app);

  const disp = showOverlayOn({ x: held.x, y: held.y, width: held.w, height: held.h });
  if (!opts.quick) {
    overlaySend('portal', {});
    await sleep(1300);
  }
  overlaySend('materialize', {
    img: held.img,
    rect: { x: held.x - disp.x, y: held.y - disp.y, w: held.w, h: held.h },
    from: { x: disp.width / 2, y: 10 },
    title: held.title || held.app,
  });
  await waitIpc('overlay-done', 3000);
  await setAppVisible(held.app, true);
  await activateApp(held.app);
  await sleep(150);
  overlayWin.hide();

  if (held.file) broadcast({ type: 'unhold' });
  console.log('[gd] released');
  held = null;
  setTray('·');
  busy = false;
}

let pullTimer = null;

function startPull() {
  const entries = [...remoteHolds.values()];
  if (!entries.length) return;
  const hold = entries[entries.length - 1];
  if (hold.sock.readyState !== WebSocket.OPEN) return;
  busy = true;
  console.log('[gd] pulling from peer:', hold.file.name);
  hold.sock.send(JSON.stringify({ type: 'pull', fileId: hold.file.id }));
  clearTimeout(pullTimer);
  pullTimer = setTimeout(() => {
    // holder vanished (e.g. its hold expired) — unlock instead of waiting forever
    if (busy && rxState.size === 0) { console.log('[gd] pull timeout — reset'); busy = false; setTray('·'); }
  }, 4000);
}

// ---------- peer networking ----------

function startNetwork() {
  const wss = new WebSocketServer({ port: 0 }, () => {
    const port = wss.address().port;
    console.log('[gd] ws server on :' + port + ', publishing bonjour');
    const bonjour = new Bonjour();
    bonjour.publish({
      name: `GestureDrop ${MY_NAME} ${MY_ID.slice(0, 4)}`,
      type: 'gesturedrop',
      port,
      txt: { id: MY_ID, name: MY_NAME },
    });
    const browser = bonjour.find({ type: 'gesturedrop' });
    browser.on('up', (svc) => {
      const id = svc.txt && svc.txt.id;
      if (!id || id === MY_ID || peerSockets.has(id)) return;
      const addr = (svc.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      if (!addr) return;
      const sock = new WebSocket(`ws://${addr}:${svc.port}`);
      sock.on('open', () => sock.send(JSON.stringify({ type: 'hello', id: MY_ID, name: MY_NAME })));
      wireSocket(sock);
    });
  });
  wss.on('connection', (sock) => {
    sock.send(JSON.stringify({ type: 'hello', id: MY_ID, name: MY_NAME }));
    wireSocket(sock);
  });
}

function wireSocket(sock) {
  sock.peerId = null;
  sock.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    try { handleMessage(sock, msg); } catch (e) { console.error('[gd] handleMessage:', e); }
  });
  sock.on('close', () => dropSocket(sock));
  sock.on('error', () => dropSocket(sock));
}

function dropSocket(sock) {
  const id = sock.peerId;
  if (id && peerSockets.get(id)?.sock === sock) peerSockets.delete(id);
  if (id && remoteHolds.get(id)?.sock === sock) remoteHolds.delete(id);
  rxState.delete(sock);
}

function broadcast(msg) {
  const raw = JSON.stringify(msg);
  for (const { sock } of peerSockets.values()) {
    if (sock.readyState === WebSocket.OPEN) sock.send(raw);
  }
}

function handleMessage(sock, msg) {
  switch (msg.type) {
    case 'hello': {
      sock.peerId = msg.id;
      if (!peerSockets.has(msg.id)) peerSockets.set(msg.id, { name: msg.name, sock });
      console.log('[gd] peer connected:', msg.name);
      if (held && held.file) {
        sock.send(JSON.stringify({
          type: 'hold', name: MY_NAME,
          file: { id: held.file.id, name: held.file.name, size: held.file.size },
        }));
      }
      break;
    }
    case 'log': {
      console.log('[pad]', msg.msg);
      break;
    }
    case 'hold': {
      if (!sock.peerId) return;
      remoteHolds.set(sock.peerId, { name: msg.name, file: msg.file, sock });
      console.log(`[gd] ${msg.name} is holding "${msg.file.name}" — open palm to receive`);
      setTray('◦');
      break;
    }
    case 'unhold': {
      if (sock.peerId) remoteHolds.delete(sock.peerId);
      if (!held) setTray('·');
      break;
    }
    case 'pull': {
      if (held && held.file && held.file.id === msg.fileId) {
        clearTimeout(holdTimer);
        const file = held.file;
        broadcast({ type: 'unhold' });
        sendFileOver(sock, file);
        held = null;
        setTray('·');
      }
      break;
    }
    case 'file-start': {
      clearTimeout(pullTimer);
      const dest = uniquePath(app.getPath('downloads'), msg.file.name);
      rxState.set(sock, {
        stream: fs.createWriteStream(dest),
        dest, received: 0, size: msg.file.size, name: msg.file.name,
      });
      break;
    }
    case 'file-chunk': {
      const st = rxState.get(sock);
      if (!st) return;
      const buf = Buffer.from(msg.data, 'base64');
      st.stream.write(buf);
      st.received += buf.length;
      break;
    }
    case 'file-end': {
      const st = rxState.get(sock);
      if (!st) return;
      rxState.delete(sock);
      if (sock.peerId) remoteHolds.delete(sock.peerId);
      st.stream.end(() => {
        console.log('[gd] received ->', st.dest);
        setTray('·');
        busy = false;
        if (!SMOKE) shell.openPath(st.dest); // just open it — no overlay theatrics
      });
      break;
    }
  }
}

function sendFileOver(sock, file) {
  const stream = fs.createReadStream(file.path, { highWaterMark: CHUNK });
  sock.send(JSON.stringify({ type: 'file-start', file: { id: file.id, name: file.name, size: file.size } }));
  stream.on('data', (chunk) => {
    sock.send(JSON.stringify({ type: 'file-chunk', data: chunk.toString('base64') }));
    if (sock.bufferedAmount > 8 * 1024 * 1024) {
      stream.pause();
      const timer = setInterval(() => {
        if (sock.bufferedAmount < 1024 * 1024) { clearInterval(timer); stream.resume(); }
      }, 50);
    }
  });
  stream.on('end', () => {
    sock.send(JSON.stringify({ type: 'file-end' }));
    console.log('[gd] sent', file.name);
  });
  stream.on('error', (e) => console.error('[gd] read error:', e));
}

function uniquePath(dir, name) {
  let p = path.join(dir, name);
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let i = 2;
  while (fs.existsSync((p = path.join(dir, `${base} (${i})${ext}`)))) i++;
  return p;
}

// ---------- static server (fetch/wasm don't work over file://) ----------

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/' || urlPath === '/pad') urlPath = '/pad.html';
  if (urlPath === '/samples.json') {
    let names = [];
    try {
      names = fs.readdirSync(path.join(__dirname, 'assets', 'samples'))
        .filter((n) => !n.startsWith('.'));
    } catch { /* no samples dir */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(names));
    return;
  }
  const fp = path.normalize(path.join(__dirname, urlPath));
  if (!fp.startsWith(__dirname)) { res.writeHead(403); res.end(); return; }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    res.end(data);
  });
}

function startStaticServer() {
  return new Promise((resolve) => {
    const srv = http.createServer(serveStatic);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

// ---------- iPad server (HTTPS — Safari only allows the camera on secure origins) ----------

const PAD_PORT = 8890;
let padUrl = null;

function getLanIp() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return '127.0.0.1';
}

function ensureCert() {
  const dir = path.join(os.homedir(), '.gesturedrop');
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert,
      '-days', '3650', '-nodes', '-subj', '/CN=GestureDrop',
    ]);
    console.log('[gd] generated self-signed cert in', dir);
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function startPadServer() {
  return new Promise((resolve) => {
    let tls;
    try { tls = ensureCert(); }
    catch (e) { console.log('[gd] pad server disabled (cert):', e.message); resolve(null); return; }
    const srv = https.createServer(tls, serveStatic);
    const wssPad = new WebSocketServer({ server: srv });
    wssPad.on('connection', (sock) => {
      sock.send(JSON.stringify({ type: 'hello', id: MY_ID, name: MY_NAME }));
      wireSocket(sock);
    });
    srv.on('error', (e) => {
      if (e.code === 'EADDRINUSE') srv.listen(0, '0.0.0.0');
      else { console.log('[gd] pad server error:', e.message); resolve(null); }
    });
    srv.on('listening', () => {
      padUrl = `https://${getLanIp()}:${srv.address().port}/pad`;
      console.log('[gd] pad server on', padUrl);
      resolve(padUrl);
    });
    srv.listen(PAD_PORT, '0.0.0.0');
  });
}

async function showQrWindow() {
  if (!padUrl) return;
  const dataUrl = await require('qrcode').toDataURL(padUrl, { width: 260, margin: 1 });
  const w = new BrowserWindow({
    width: 320, height: 430, resizable: false, minimizable: false,
    maximizable: false, alwaysOnTop: true, title: 'iPad 연결',
  });
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;font-family:-apple-system,sans-serif;background:#fff;color:#111">
      <img src="${dataUrl}" width="260" height="260">
      <div style="font-size:13px;user-select:text">${padUrl}</div>
      <div style="font-size:11px;color:#888;text-align:center;line-height:1.5">iPad Safari로 접속 → 인증서 경고에서<br>"세부사항 보기" → "이 웹 사이트 방문"</div>
    </body>`));
}

// ---------- app ----------

process.on('uncaughtException', (e) => console.error('[gd] uncaught:', e));
process.on('unhandledRejection', (e) => console.error('[gd] unhandled rejection:', e));

app.whenReady().then(async () => {
  app.dock.hide();
  console.log('[gd] app ready');
  console.log('[gd] perm camera:', systemPreferences.getMediaAccessStatus('camera'));
  console.log('[gd] perm screen:', systemPreferences.getMediaAccessStatus('screen'));
  console.log('[gd] perm accessibility:', systemPreferences.isTrustedAccessibilityClient(!SMOKE));

  const port = await startStaticServer();
  const base = `http://127.0.0.1:${port}`;
  console.log('[gd] static server on', base);

  tray = new Tray(nativeImage.createEmpty());
  setTray('·');
  await startPadServer();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'GestureDrop — ✊ 쥐면 창이 빨려들어가고 ✋ 펴면 돌아옵니다', enabled: false },
    ...(padUrl ? [
      { label: `iPad: ${padUrl}  (클릭해서 복사)`, click: () => clipboard.writeText(padUrl) },
      { label: 'iPad 연결 QR 보기…', click: () => showQrWindow() },
    ] : []),
    { type: 'separator' },
    { label: '종료', click: () => app.quit() },
  ]));

  overlayWin = new BrowserWindow({
    show: false, frame: false, transparent: true, hasShadow: false,
    resizable: false, movable: false, focusable: false, skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreenSpaces: true });
  overlayWin.setIgnoreMouseEvents(true);
  overlayWin.loadURL(`${base}/overlay.html`);

  gestureWin = new BrowserWindow({
    show: false, skipTaskbar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  gestureWin.loadURL(`${base}/gesture.html`);

  if (SMOKE) {
    for (const w of [gestureWin, overlayWin]) {
      w.webContents.on('console-message', (_e, _lvl, msg) => console.log('[renderer]', msg));
    }
    if (padUrl) {
      const padPort = new URL(padUrl).port;
      const probe = (p) => {
        https.get({ host: '127.0.0.1', port: padPort, path: p, rejectUnauthorized: false }, (r) => {
          let n = 0;
          r.on('data', (c) => (n += c.length));
          r.on('end', () => console.log('[gd] probe', p, '->', r.statusCode, n + 'B'));
        }).on('error', (e) => console.log('[gd] probe', p, 'ERR', e.message));
      };
      ['/pad', '/pad.js', '/assets/gesture_recognizer.task',
       '/node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm'].forEach(probe);
    }
  }

  ipcMain.on('fist', () => onFist('camera'));
  ipcMain.on('palm', () => onPalm('camera'));
  ipcMain.on('gesture-live', () => { /* keep the menu bar still — stealth mode */ });

  startNetwork();

  // --smoke: boot check; --smoke-suck: grab front window after 5s, release after 12s
  if (process.argv.includes('--smoke-suck')) {
    setTimeout(() => activateApp('Preview'), 3500);
    setTimeout(() => onFist('smoke'), 5000);
    setTimeout(() => onPalm('smoke'), 12000);
  }
  if (process.argv.includes('--smoke-hold')) {
    setTimeout(() => {
      const p = path.join(__dirname, 'README.md');
      const st = fs.statSync(p);
      held = { app: null, file: { id: crypto.randomUUID(), name: 'README.md', size: st.size, path: p } };
      console.log('[gd] SMOKE: holding README.md');
      broadcast({ type: 'hold', name: MY_NAME, file: { id: held.file.id, name: held.file.name, size: held.file.size } });
    }, 5000);
  }
  if (process.argv.includes('--smoke-pull')) {
    setTimeout(() => {
      if (!remoteHolds.size) { console.log('[gd] SMOKE: no remote hold to pull'); return; }
      startPull();
    }, 9000);
  }
  if (SMOKE) setTimeout(() => app.quit(), 18000);
});

app.on('before-quit', () => {
  quitting = true;
  if (held && held.app) setAppVisible(held.app, true); // don't strand a hidden window
});

app.on('window-all-closed', () => {}); // background app: keep running without windows

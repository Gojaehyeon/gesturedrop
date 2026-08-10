import { FilesetResolver, GestureRecognizer } from '/node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';

const FIST_FRAMES = 2;      // ~0.13s — near-instant grab
const PALM_FRAMES = 5;      // ~0.33s — palms false-positive more easily
const FIST_COOLDOWN = 1500; // short: a wasted trigger shouldn't lock out the retry
const PALM_COOLDOWN = 1500;

const MIN_HAND = 0.11; // hand bbox as fraction of frame — distant hands (phone grip) don't count

let streak = { name: 'None', n: 0, fresh: false };
let nonRun = { Closed_Fist: 100, Open_Palm: 100 }; // frames since we last saw each gesture
let lastLive = 'None';
let cooldownUntil = 0;

function onGesture(name, score, size) {
  if (score < (name === 'Closed_Fist' ? 0.4 : 0.55)) name = 'None'; // fists score lower at angles
  if (name !== 'None' && size < MIN_HAND) name = 'None';
  if (name === streak.name) streak.n++;
  // "fresh" = the gesture just appeared after clearly NOT being held —
  // a hand continuously gripping a phone never re-triggers
  else streak = { name, n: 1, fresh: nonRun[name] === undefined || nonRun[name] >= 3 };
  for (const k of Object.keys(nonRun)) nonRun[k] = k === name ? 0 : nonRun[k] + 1;

  if (name !== lastLive) {
    lastLive = name;
    window.gd.send('gesture-live', { name });
  }

  if (Date.now() < cooldownUntil) return;

  if (name === 'Closed_Fist' && streak.n >= FIST_FRAMES && streak.fresh) {
    cooldownUntil = Date.now() + FIST_COOLDOWN;
    streak = { name: 'None', n: 0, fresh: false };
    window.gd.send('fist');
  } else if (name === 'Open_Palm' && streak.n >= PALM_FRAMES && streak.fresh) {
    cooldownUntil = Date.now() + PALM_COOLDOWN;
    streak = { name: 'None', n: 0, fresh: false };
    window.gd.send('palm');
  }
}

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

async function loadRecognizer() {
  const vision = await FilesetResolver.forVisionTasks('/node_modules/@mediapipe/tasks-vision/wasm');
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: '/assets/gesture_recognizer.task', delegate },
    runningMode: 'VIDEO',
    numHands: 1,
  });
  try {
    return await GestureRecognizer.createFromOptions(vision, opts('GPU'));
  } catch {
    return await GestureRecognizer.createFromOptions(vision, opts('CPU'));
  }
}

async function main() {
  const video = document.getElementById('video');
  const recognizerP = loadRecognizer()
    .then((r) => { console.log('[gd-r] recognizer ready'); return r; })
    .catch((e) => { console.error('[gd-r] recognizer failed:', e.message); return null; });

  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    console.log('[gd-r] video inputs:', cams.length, cams.map((c) => c.label || '(no label)').join(' | '));
    let stream = null;
    for (const constraints of [
      { video: { width: 640, height: 480 } },
      { video: true },
      cams.length ? { video: { deviceId: cams[0].deviceId } } : null,
    ]) {
      if (!constraints) continue;
      try { stream = await navigator.mediaDevices.getUserMedia(constraints); break; }
      catch (e) { console.log('[gd-r] getUserMedia retry after:', e.message); }
    }
    if (!stream) throw new Error('no usable camera');
    video.srcObject = stream;
    await new Promise((r) => (video.onloadeddata = r));
    console.log('[gd-r] camera ready:', stream.getVideoTracks()[0]?.label);
  } catch (e) {
    console.error('[gd-r] camera failed:', e.message);
    return;
  }

  const recognizer = await recognizerP;
  if (!recognizer) return;

  // hidden window: use a timer, not rAF
  setInterval(() => {
    if (video.readyState < 2) return;
    const result = recognizer.recognizeForVideo(video, performance.now());
    const g = result.gestures?.[0]?.[0];
    onGesture(g ? g.categoryName : 'None', g ? g.score : 0, handSize(result));
  }, 66);
}

main();

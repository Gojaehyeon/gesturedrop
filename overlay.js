const stage = document.getElementById('stage');

const clear = () => (stage.innerHTML = '');
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function makeCard({ img, rect, title }) {
  const el = document.createElement('div');
  el.className = 'card';
  Object.assign(el.style, {
    left: rect.x + 'px', top: rect.y + 'px',
    width: rect.w + 'px', height: rect.h + 'px',
  });
  if (img) {
    const i = document.createElement('img');
    i.src = img;
    el.appendChild(i);
  } else {
    el.classList.add('placeholder');
    el.innerHTML = `<span class="emoji">🖼️</span><span class="t">${esc(title)}</span>`;
  }
  stage.appendChild(el);
  return el;
}

function makeGlow(target) {
  const g = document.createElement('div');
  g.className = 'glow';
  g.style.left = target.x + 'px';
  g.style.top = target.y + 'px';
  stage.appendChild(g);
  return g;
}

// window snapshot flies into the target point (the camera)
window.gd.on('suck', ({ img, rect, target, title }) => {
  clear();
  const card = makeCard({ img, rect, title });
  const glow = makeGlow(target);
  glow.animate(
    [{ transform: 'translate(-50%,-50%) scale(0.4)', opacity: 0 },
     { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
    { duration: 300, fill: 'forwards' }
  );

  // two frames so the snapshot is definitely painted before the real window hides
  requestAnimationFrame(() => requestAnimationFrame(() => {
    window.gd.send('overlay-covering');
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const dx = target.x - cx;
    const dy = target.y - cy;
    const anim = card.animate([
      { transform: 'translate(0,0) scale(1) rotate(0deg)', opacity: 1, filter: 'blur(0)' },
      { transform: `translate(${dx * 0.12}px, ${dy * 0.08}px) scale(0.92) rotate(-2deg)`, opacity: 1, filter: 'blur(0)', offset: 0.3 },
      { transform: `translate(${dx}px, ${dy}px) scale(0.01) rotate(14deg)`, opacity: 0.4, filter: 'blur(10px)' },
    ], { duration: 800, easing: 'cubic-bezier(0.65, -0.15, 0.9, 0.4)', fill: 'forwards' });
    anim.onfinish = () => {
      glow.animate(
        [{ transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
         { transform: 'translate(-50%,-50%) scale(3)', opacity: 0 }],
        { duration: 350, fill: 'forwards' }
      ).onfinish = () => { clear(); window.gd.send('overlay-done'); };
    };
  }));
});

window.gd.on('portal', () => {
  clear();
  const p = document.createElement('div');
  p.className = 'portal';
  p.innerHTML = '<div class="ring"></div><div class="pct"></div>';
  stage.appendChild(p);
  p.animate(
    [{ transform: 'translate(-50%,-50%) scale(0)', opacity: 0 },
     { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
    { duration: 350, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.2)', fill: 'forwards' }
  );
});

window.gd.on('portal-done', () => {
  const p = stage.querySelector('.portal');
  if (!p) { clear(); return; }
  p.animate(
    [{ transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
     { transform: 'translate(-50%,-50%) scale(2.4)', opacity: 0 }],
    { duration: 320, fill: 'forwards' }
  ).onfinish = clear;
});

window.gd.on('portal-progress', ({ pct }) => {
  const el = stage.querySelector('.portal .pct');
  if (el) el.textContent = Math.round(pct * 100) + '%';
});

// snapshot flies back out of the target point to its original spot;
// with no rect (a received file) the real image lands centered on screen
window.gd.on('materialize', async ({ img, rect, from, title }) => {
  clear();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!rect && img) {
    const dims = await new Promise((res) => {
      const probe = new Image();
      probe.onload = () => res({ w: probe.naturalWidth, h: probe.naturalHeight });
      probe.onerror = () => res(null);
      probe.src = img;
    });
    if (dims && dims.w && dims.h) {
      const scale = Math.min((vw * 0.62) / dims.w, (vh * 0.68) / dims.h);
      const w = dims.w * scale;
      const h = dims.h * scale;
      rect = { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
    }
  }
  if (!rect) rect = { x: vw / 2 - 170, y: vh / 2 - 110, w: 340, h: 220 };
  if (!from) from = { x: vw / 2, y: 10 };
  const card = makeCard({ img, rect, title });
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const dx = from.x - cx;
  const dy = from.y - cy;
  const anim = card.animate([
    { transform: `translate(${dx}px, ${dy}px) scale(0.01) rotate(-14deg)`, opacity: 0.4, filter: 'blur(10px)' },
    { transform: 'translate(0,0) scale(1.02) rotate(1deg)', opacity: 1, filter: 'blur(0)', offset: 0.85 },
    { transform: 'translate(0,0) scale(1) rotate(0deg)', opacity: 1, filter: 'blur(0)' },
  ], { duration: 700, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'forwards' });
  anim.onfinish = () => window.gd.send('overlay-done');
  // no auto-clear: main hides the overlay window when it's time, and every
  // effect starts with clear(), so the card can linger on screen
});

window.gd.on('clear', clear);

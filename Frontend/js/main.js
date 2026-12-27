/**
 * SPARK 2027 interactions: 1) mobile menu  2) countdown  3) hero canopy
 * No libraries. The canopy is a pseudo-3D particle field on a 2D canvas.
 */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);

  /* ---------- 1. Mobile menu ---------- */
  const burger = $('.burger'), menu = $('#menu');
  const setMenu = open => { menu.classList.toggle('open', open); burger.setAttribute('aria-expanded', open); };
  burger.onclick = () => setMenu(!menu.classList.contains('open'));
  menu.onclick = () => setMenu(false);

  /* Logo animation: with reduced motion, show the still poster instead */
  const logo = $('#logoAnim');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    logo.autoplay = false; logo.removeAttribute('src'); logo.load();
  } else {
    logo.muted = true;
    logo.play().catch(() => {}); // if autoplay is blocked, the poster stays visible
  }

  /* Agenda tabs: show one day at a time (all days stay visible without JS) */
  const tabs = document.querySelectorAll('.tabs button'), plans = document.querySelectorAll('.plan');
  const showDay = n => {
    tabs.forEach((tab, i) => tab.setAttribute('aria-pressed', i === n));
    plans.forEach((plan, i) => plan.hidden = i !== n);
  };
  tabs.forEach((tab, i) => tab.onclick = () => showDay(i));
  showDay(0);

  /* ---------- 2. Countdown (09:00 Algeria time, UTC+1) ---------- */
  const START = new Date('2027-02-01T09:00:00+01:00');
  const END = new Date('2027-02-03T23:59:59+01:00');
  function tick() {
    const now = Date.now(), left = Math.max(0, START - now);
    if (!left) {
      $('#count').textContent = now < END ? 'The challenge is live' : 'SPARK 2027 has ended';
      return clearInterval(timer);
    }
    const parts = { d: left / 864e5, h: left / 36e5 % 24, m: left / 6e4 % 60, s: left / 1e3 % 60 };
    for (const k in parts) $(`[data-u=${k}]`).textContent = String(Math.floor(parts[k])).padStart(2, '0');
  }
  const timer = setInterval(tick, 1000);
  tick();

  /* ---------- 3. Hanging canopy ---------- */
  const canvas = $('#canopy'), ctx = canvas.getContext('2d');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const COLORS = ['#a86bff', '#35d07f', '#d6dae2', '#6c2bd9'];

  // Shapes from the design board, as SVG paths in a 24 x 24 box
  const SHAPES = [
    'M12 1Q13.5 10.5 23 12Q13.5 13.5 12 23Q10.5 13.5 1 12Q10.5 10.5 12 1Z',                 // spark
    'M9 18h6M10 21h4M9 15C3 10 6 3 12 3s9 7 3 12Z',                                          // lightbulb
    'M12 2c5 4 5 10 3 15H9C7 12 7 6 12 2ZM9 13l-4 6 4-2M15 13l4 6-4-2M12 8v2M12 19v3',       // rocket
    'M7 4h10v5a5 5 0 0 1-10 0ZM7 6H3c0 4 2 5 4 5M17 6h4c0 4-2 5-4 5M12 14v5M8 20h8',        // trophy
    'M12 2a10 10 0 1 0 .1 0M12 9a3 3 0 1 0 .1 0',                                            // disc
    'M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16',                                                 // code
    'M5 5h14v10H5ZM2 19h20l-3-4H5Z'                                                          // laptop
  ].map(d => new Path2D(d));

  // Pre-render each glowing sprite once: sprites[shape][color]
  const sprites = SHAPES.map((path, i) => COLORS.map(color => {
    const c = document.createElement('canvas');
    c.width = c.height = 80;
    const g = c.getContext('2d');
    g.translate(10, 10); g.scale(2.5, 2.5);
    g.strokeStyle = g.fillStyle = g.shadowColor = color;
    g.lineWidth = 1.4; g.lineCap = g.lineJoin = 'round'; g.shadowBlur = 12;
    i ? g.stroke(path) : g.fill(path);
    return c;
  }));

  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = n => Math.random() * n | 0;
  let W, H, strands = [];

  /** A strand hangs from a point around the arch: top and sides, never the centre. */
  function makeStrand() {
    const angle = rand(-Math.PI * 1.15, Math.PI * .15);      // upper arc plus both sides
    const radius = rand(.9, 1.35);
    const length = 4 + pick(6), color = pick(4);
    return {
      x: Math.cos(angle) * radius, y: Math.sin(angle) * radius,
      z: Math.random(), phase: rand(0, 6.3),
      beads: Array.from({ length }, (_, i) => ({
        shape: Math.random() < .4 ? 0 : pick(SHAPES.length),
        color: Math.random() < .75 ? color : pick(3),
        size: 34 * (1 - i / length * .6),                    // tapers downwards
        dx: rand(-14, 14), sx: rand(-1, 1), sy: rand(-1, 1) // scatter direction
      }))
    };
  }

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.round(Math.min(150, Math.max(70, W * H / 8000)));
    strands = Array.from({ length: count }, makeStrand);
    if (calm) draw(0);
  }

  // Input state: cursor, scroll boost and dispersal (hover / focus on the button)
  const mouse = { x: -999, y: -999 };
  let burst = 0, burstTarget = 0, boost = 0, lastY = scrollY, last = 0;
  const hero = $('.hero');
  addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    mouse.x = e.clientX - r.left; mouse.y = e.clientY - r.top;
  });
  document.documentElement.addEventListener('pointerleave', () => mouse.x = mouse.y = -999);
  for (const [ev, v] of [['pointerenter', 1], ['focus', 1], ['pointerleave', 0], ['blur', 0]])
    $('#ignite').addEventListener(ev, () => burstTarget = v);
  addEventListener('scroll', () => { boost = Math.min(boost + Math.abs(scrollY - lastY) * .0006, .3); lastY = scrollY; dim(); }, { passive: true });
  // Full strength in the hero, softer behind the text further down
  function dim() { canvas.style.opacity = 1 - Math.min(1, scrollY / hero.offsetHeight) * .5; }
  dim();

  function draw(time) {
    const dt = Math.min((time - last) / 1000, .05); last = time;
    const t = time / 1000;
    burst += (burstTarget - burst) * Math.min(1, dt * 2.5);
    const b = burst * burst * (3 - 2 * burst);               // smoothstep
    const speed = dt * (.018 * (1 - b) + boost);             // idle drift + scroll flight
    boost *= .94;
    ctx.clearRect(0, 0, W, H);
    strands.sort((p, q) => q.z - p.z);                       // far first

    for (const s of strands) {
      s.z -= speed; if (s.z < 0) s.z += 1;
      const scale = 1 / (.6 + s.z * 1.1);
      const fade = Math.min(1, s.z * 6, (1 - s.z) * 4);      // fade in far, out near
      const ox = W / 2 + s.x * W * .42 * scale + Math.sin(t * .3) * 8;
      let y = H * .5 + s.y * H * .42 * scale;
      s.beads.forEach((bead, i) => {
        const size = bead.size * scale * (W < 600 ? .7 : 1);
        let x = ox + bead.dx * scale + Math.sin(t + s.phase + i * .45) * i * 1.6;
        let py = y + bead.sy * b * H * .45;
        x += bead.sx * b * W * .45;
        y += size * .85;
        // Cursor pushes nearby shapes away and lights them up
        const mx = x - mouse.x, my = py - mouse.y, d = Math.hypot(mx, my) || 1;
        const near = Math.max(0, 1 - d / 140);
        x += mx / d * near * 45; py += my / d * near * 45;
        ctx.globalAlpha = Math.min(1, fade * (.75 - s.z * .4 + near));
        if (b > .05) {                                       // shapes melt into orbs
          ctx.fillStyle = COLORS[bead.color];
          ctx.beginPath(); ctx.arc(x, py, size * .14 * b, 0, 6.3); ctx.fill();
          ctx.globalAlpha *= 1 - b * .7;
        }
        ctx.drawImage(sprites[bead.shape][bead.color], x - size / 2, py - size / 2, size, size);
      });
    }
    ctx.globalAlpha = 1;
  }

  function loop(time) {
    draw(time);
    requestAnimationFrame(loop);
  }
  let width = innerWidth; // ignore height-only resizes from mobile toolbars
  addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; resize(); } });
  resize();
  if (!calm) requestAnimationFrame(loop);
})();

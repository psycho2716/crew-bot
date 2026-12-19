// The Crewbot mascot that keeps the user company by the pointer while Crewbot is listening or at work
// (apps/desktop/src/buddy.ts decides when it shows and sends it the pointer and Crewbot's mood).
// Everything is drawn in code on one canvas: the pearly star with its two oval eyes and its antenna, no image files.
//
// Motion layers: primary is the glide after the pointer (a slightly under-damped spring, so it overshoots and
// settles); secondary is squash and lean from its speed, the antenna's lagging wobble and the eyes following;
// ambient is the idle bob, blinks and sparkles. Moods add a layer on top: rings from the antenna while it listens,
// dots orbiting while it thinks or works, a little bounce while it speaks.
(() => {
  const canvas = document.getElementById('buddy');
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const R = 30;                    // the star's outer radius in CSS pixels
  const OFFSET = { x: 42, y: 38 }; // where it sits from the pointer: below and to the right
  const MOODS = ['idle', 'listening', 'thinking', 'speaking', 'working'];
  const ENTER_MS = 520;
  const EXIT_MS = 280;
  const MAX_SPARKS = 48;

  let dpr = 1, W = 0, H = 0;
  function fit() {
    dpr = devicePixelRatio || 1;
    W = innerWidth; H = innerHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  fit();
  addEventListener('resize', fit);

  // ---------- easing (animation-principles: enter ease-out with overshoot, exit ease-in) ----------

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const easeOutBack = (p) => { const c = 1.56, c3 = c + 1; return 1 + c3 * (p - 1) ** 3 + c * (p - 1) ** 2; };
  const easeInBack = (p) => { const c = 1.4; return (c + 1) * p ** 3 - c * p ** 2; };
  const easeOut = (p) => 1 - (1 - p) ** 3;

  // ---------- the mascot, drawn once per frame by one function with options ----------

  /** The star's outline: five puffy arms, the top one leaning a little right (as on the app icon). */
  function starPath(c, r) {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + 0.12 + (i * Math.PI) / 5;
      const rr = i % 2 ? r * 0.64 : r * 1.12;
      pts.push([Math.cos(a) * rr, Math.sin(a) * rr]);
    }
    // Round every corner: run from the middle of one side to the middle of the next, bending at the corner.
    const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    c.beginPath();
    const start = mid(pts[9], pts[0]);
    c.moveTo(start[0], start[1]);
    for (let i = 0; i < 10; i++) {
      const p = pts[i], m = mid(p, pts[(i + 1) % 10]);
      c.quadraticCurveTo(p[0], p[1], m[0], m[1]);
    }
    c.closePath();
  }

  /** Where the antenna's ball is, in the mascot's own frame (for rings and glows). */
  const antennaBase = (r) => [r * 0.36, -r * 0.6];
  function antennaTip(r, angle) {
    const [bx, by] = antennaBase(r);
    const len = r * 0.78, a = -Math.PI / 2 + 0.62 + angle;
    return [bx + Math.cos(a) * len, by + Math.sin(a) * len];
  }

  function eye(c, x, y, r, tilt, open, look) {
    const rx = r * 0.155, ry = r * 0.25 * Math.max(0.07, open);
    c.save();
    c.translate(x + look[0] * r * 0.07, y + look[1] * r * 0.06);
    c.rotate(tilt);
    const g = c.createRadialGradient(-rx * 0.3, -ry * 0.4, 0, 0, 0, Math.max(rx, ry) * 1.2);
    g.addColorStop(0, '#3b3a42'); g.addColorStop(0.6, '#121116'); g.addColorStop(1, '#040405');
    c.fillStyle = g;
    c.beginPath(); c.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2); c.fill();
    if (open > 0.35) {
      c.fillStyle = 'rgba(255,255,255,.95)';
      c.beginPath(); c.ellipse(-rx * 0.32, -ry * 0.42, rx * 0.34, ry * 0.3, -0.3, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(255,255,255,.45)';
      c.beginPath(); c.ellipse(rx * 0.35, ry * 0.45, rx * 0.14, ry * 0.1, 0, 0, Math.PI * 2); c.fill();
    }
    c.restore();
  }

  /**
   * Draw Crewbot at (x, y) with outer radius r.
   * o: { rot, sx, sy, open (eyelids, 0..1), look [-1..1, -1..1], antenna (radians), glow (antenna ball, 0..1),
   *      glowRgb, alpha, squint }
   */
  function mascot(c, x, y, r, o = {}) {
    const rot = o.rot ?? 0, sx = o.sx ?? 1, sy = o.sy ?? 1, open = (o.open ?? 1) * (o.squint ?? 1);
    const look = o.look ?? [0, 0], ant = o.antenna ?? 0, glow = o.glow ?? 0, rgb = o.glowRgb ?? '170,150,255';
    c.save();
    c.globalAlpha = o.alpha ?? 1;
    c.translate(x, y);
    c.rotate(rot);
    c.scale(sx, sy);

    // Antenna first: its stem goes in behind the body.
    const [bx, by] = antennaBase(r), [tx, ty] = antennaTip(r, ant);
    c.lineCap = 'round';
    c.strokeStyle = '#cfc8e2'; c.lineWidth = r * 0.13;
    c.beginPath(); c.moveTo(bx, by); c.lineTo(tx, ty); c.stroke();
    c.strokeStyle = '#f7f5fc'; c.lineWidth = r * 0.06;
    c.beginPath(); c.moveTo(bx - r * 0.02, by); c.lineTo(tx - r * 0.02, ty); c.stroke();
    if (glow > 0) {
      const h = c.createRadialGradient(tx, ty, 0, tx, ty, r * 0.75);
      h.addColorStop(0, `rgba(${rgb},${0.55 * glow})`); h.addColorStop(1, `rgba(${rgb},0)`);
      c.fillStyle = h; c.fillRect(tx - r, ty - r, 2 * r, 2 * r);
    }
    const bg = c.createRadialGradient(tx - r * 0.07, ty - r * 0.08, 0, tx, ty, r * 0.22);
    bg.addColorStop(0, '#ffffff'); bg.addColorStop(0.6, '#ece8f6'); bg.addColorStop(1, '#bdb4d6');
    c.fillStyle = bg;
    c.beginPath(); c.arc(tx, ty, r * 0.2, 0, Math.PI * 2); c.fill();

    // Body: soft lilac shadow so it reads on white windows too, then the pearly fill.
    starPath(c, r);
    c.save();
    c.shadowColor = 'rgba(60,45,110,.35)'; c.shadowBlur = r * 0.45; c.shadowOffsetY = r * 0.12;
    const body = c.createRadialGradient(-r * 0.3, -r * 0.4, r * 0.05, 0, 0, r * 1.25);
    body.addColorStop(0, '#ffffff'); body.addColorStop(0.45, '#f6f3fc'); body.addColorStop(0.78, '#e2dbf1'); body.addColorStop(1, '#bfb5d8');
    c.fillStyle = body; c.fill();
    c.restore();

    // Pearl sheen: pink, ice blue and lilac washed across, kept inside the star.
    c.save();
    starPath(c, r); c.clip();
    const sheen = c.createLinearGradient(-r, r, r, -r);
    sheen.addColorStop(0, 'rgba(255,190,225,.30)'); sheen.addColorStop(0.35, 'rgba(255,255,255,0)');
    sheen.addColorStop(0.6, 'rgba(185,225,255,.22)'); sheen.addColorStop(1, 'rgba(215,195,255,.30)');
    c.fillStyle = sheen; c.fillRect(-r * 1.3, -r * 1.3, r * 2.6, r * 2.6);
    // Turned away from the light: lower right goes lilac-grey, which gives it its puffy, 3D look.
    const turn = c.createRadialGradient(-r * 0.35, -r * 0.45, r * 0.6, -r * 0.2, -r * 0.25, r * 1.45);
    turn.addColorStop(0, 'rgba(120,105,170,0)'); turn.addColorStop(1, 'rgba(120,105,170,.42)');
    c.fillStyle = turn; c.fillRect(-r * 1.3, -r * 1.3, r * 2.6, r * 2.6);
    const spec = c.createRadialGradient(-r * 0.42, -r * 0.5, 0, -r * 0.42, -r * 0.5, r * 0.5);
    spec.addColorStop(0, 'rgba(255,255,255,.95)'); spec.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = spec; c.fillRect(-r * 1.3, -r * 1.3, r * 2.6, r * 2.6);
    c.restore();
    starPath(c, r);
    c.strokeStyle = 'rgba(120,105,170,.35)'; c.lineWidth = Math.max(1, r * 0.035); c.stroke();

    // Face, low and wide-set like the icon.
    eye(c, -r * 0.3, r * 0.1, r, -0.22, open, look);
    eye(c, r * 0.3, r * 0.0, r, -0.22, open, look);
    c.restore();
  }

  /** A four-point twinkle. */
  function twinkle(c, x, y, s, a, rgb) {
    c.save();
    c.globalAlpha = a;
    c.translate(x, y);
    const h = c.createRadialGradient(0, 0, 0, 0, 0, s * 2.2);
    h.addColorStop(0, `rgba(${rgb},.5)`); h.addColorStop(1, `rgba(${rgb},0)`);
    c.fillStyle = h; c.fillRect(-s * 2.2, -s * 2.2, s * 4.4, s * 4.4);
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.moveTo(0, -s); c.quadraticCurveTo(0, 0, s, 0); c.quadraticCurveTo(0, 0, 0, s);
    c.quadraticCurveTo(0, 0, -s, 0); c.quadraticCurveTo(0, 0, 0, -s);
    c.fill();
    c.restore();
  }

  // ---------- live state ----------

  const st = {
    on: false, mood: 'idle', inside: true,
    cursor: { x: W / 2, y: H / 2 },
    pos: { x: W / 2, y: H / 2 }, vel: { x: 0, y: 0 },
    ant: 0, antV: 0,                   // antenna angle and its speed
    enterAt: 0, exitAt: 0, seen: 0,    // seen: fades out when the pointer leaves this screen
    point: null,                       // { x, y, until, tapAt }
    blinkAt: 0, nextBlink: 0, double: false,
    lastSpark: 0, sparks: [],
  };
  let raf = 0, last = 0;

  const rgbFor = (m) => (m === 'listening' ? '120,220,255' : m === 'speaking' ? '255,190,230' : '175,155,255');

  function burst(x, y, n, up) {
    for (let i = 0; i < n; i++) {
      const a = up ? -Math.PI / 2 + (Math.random() - 0.5) * 1.6 : (i / n) * Math.PI * 2 + Math.random() * 0.4;
      const sp = up ? 40 + Math.random() * 70 : 90 + Math.random() * 80;
      spark(x, y, Math.cos(a) * sp, Math.sin(a) * sp, 520 + Math.random() * 380, 3 + Math.random() * 3.5);
    }
  }
  function spark(x, y, vx, vy, life, size) {
    if (st.sparks.length >= MAX_SPARKS) st.sparks.shift();
    st.sparks.push({ x, y, vx, vy, born: performance.now(), life, size, rgb: Math.random() < 0.5 ? '210,195,255' : '255,205,235' });
  }

  /** Where it wants to be: beside the pointer (stepping round the screen edges), or beside what it's pointing at. */
  function home(now) {
    if (st.point && now < st.point.until) {
      const left = st.point.x - R * 2.1 > R * 1.5;
      return { x: st.point.x + (left ? -R * 2.1 : R * 2.1), y: Math.max(R * 1.8, st.point.y - R * 1.9) };
    }
    st.point = null;
    const fx = st.cursor.x + OFFSET.x > W - R * 1.6 ? -OFFSET.x : OFFSET.x;
    const fy = st.cursor.y + OFFSET.y > H - R * 1.8 ? -OFFSET.y : OFFSET.y;
    return { x: st.cursor.x + fx, y: st.cursor.y + fy };
  }

  function step(now) {
    const dt = clamp((now - last) / 1000, 0.001, 0.05);
    last = now;
    const t = now / 1000;
    const calm = reduced.matches;

    // Primary: glide after the target. Pointing flies faster than lazily following.
    const goal = home(now);
    if (calm) {
      st.pos.x += (goal.x - st.pos.x) * 0.35; st.pos.y += (goal.y - st.pos.y) * 0.35;
      st.vel.x = st.vel.y = 0;
    } else {
      const k = st.point ? 120 : 75, damp = 2 * Math.sqrt(k) * 0.72;
      st.vel.x += ((goal.x - st.pos.x) * k - st.vel.x * damp) * dt;
      st.vel.y += ((goal.y - st.pos.y) * k - st.vel.y * damp) * dt;
      st.pos.x += st.vel.x * dt; st.pos.y += st.vel.y * dt;
    }
    const speed = Math.hypot(st.vel.x, st.vel.y);

    // Secondary: the antenna lags behind and wobbles back.
    const antGoal = calm ? 0 : clamp(-st.vel.x * 0.0011, -0.7, 0.7);
    st.antV += ((antGoal - st.ant) * 170 - st.antV * 7) * dt;
    st.ant += st.antV * dt;

    // Ambient: blinks every few seconds, sometimes twice.
    if (now > st.nextBlink) {
      st.blinkAt = now;
      st.double = Math.random() < 0.22;
      st.nextBlink = now + 2400 + Math.random() * 3200;
    }
    const bt = now - st.blinkAt;
    const lid = (b) => (b >= 0 && b < 150 ? 1 - Math.sin((b / 150) * Math.PI) : 1);
    const open = Math.min(lid(bt), st.double ? lid(bt - 210) : 1);

    // Enter and exit.
    let scale = 1, alpha = 1, rise = 0;
    if (st.on) {
      const p = clamp((now - st.enterAt) / ENTER_MS, 0, 1);
      scale = calm ? 1 : Math.max(0, easeOutBack(p));
      alpha = calm ? p : clamp(p * 3, 0, 1);
    } else {
      const p = clamp((now - st.exitAt) / EXIT_MS, 0, 1);
      scale = calm ? 1 : 1 - easeInBack(p);
      alpha = calm ? 1 - p : 1 - easeOut(p) * 0.6;
      rise = calm ? 0 : easeInBack(p) * 18;
      if (p >= 1) scale = 0;
    }
    st.seen += ((st.inside ? 1 : 0) - st.seen) * Math.min(1, dt * 10);
    alpha *= st.seen;

    // Mood on top.
    const m = st.mood;
    let bob = calm ? 0 : Math.sin(t * 2.3) * 2.6;
    let sx = 1, sy = 1;
    const rot = calm ? 0 : clamp(st.vel.x * 0.00045, -0.32, 0.32) + Math.sin(t * 1.3) * 0.04;
    if (m === 'speaking' && !calm) {
      const hop = Math.abs(Math.sin(t * 8.5));
      bob -= hop * R * 0.22;
      sy *= 1 - (1 - hop) * 0.1; sx *= 1 + (1 - hop) * 0.08;
    }
    if (st.point?.tapAt && !calm) { // the press: squash down and spring back, sparks where it pressed
      const tp = (now - st.point.tapAt) / 180;
      if (tp >= 0 && tp <= 1) { const d = Math.sin(tp * Math.PI); sy *= 1 - d * 0.22; sx *= 1 + d * 0.16; }
      if (tp >= 0.5 && !st.point.tapped) { st.point.tapped = true; burst(st.point.x, st.point.y, 5, false); }
    }
    if (!calm && speed > 40) { // stretch along the way it's going
      const s = clamp(speed / 4200, 0, 0.14);
      sx *= 1 + s; sy *= 1 - s * 0.8;
    }
    const lx = st.point ? st.point.x - st.pos.x : st.cursor.x - st.pos.x;
    const ly = st.point ? st.point.y - st.pos.y : st.cursor.y - st.pos.y;
    const ld = Math.hypot(lx, ly) || 1;
    let look = [clamp(lx / Math.max(ld, 60), -1, 1), clamp(ly / Math.max(ld, 60), -1, 1)];
    if (m === 'thinking' && !st.point) look = [0.5 + Math.sin(t * 0.7) * 0.25, -0.9];
    const glow = m === 'idle' ? 0.25 : 0.55 + Math.sin(t * (m === 'listening' ? 6 : 3.5)) * 0.35;

    // Trail of sparkles on fast moves.
    if (!calm && st.on && speed > 650 && now - st.lastSpark > 34 && st.seen > 0.5) {
      st.lastSpark = now;
      spark(st.pos.x - st.vel.x * 0.02 + (Math.random() - 0.5) * R, st.pos.y - st.vel.y * 0.02 + (Math.random() - 0.5) * R,
        -st.vel.x * 0.06, -st.vel.y * 0.06 - 20, 420 + Math.random() * 260, 2.5 + Math.random() * 3);
    }

    // ---------- draw ----------
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const x = st.pos.x, y = st.pos.y + bob - rise, r = R * scale;

    if (r > 0.5 && alpha > 0.01) {
      // A soft shadow below, smaller when it bobs up.
      ctx.save();
      ctx.globalAlpha = alpha * clamp(0.16 + bob * 0.004, 0.05, 0.2);
      ctx.fillStyle = '#2a2140';
      ctx.beginPath(); ctx.ellipse(st.pos.x, st.pos.y + R * 1.45, Math.max(1, r * (1 + bob * 0.01)), r * 0.22, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();

      const tipLocal = antennaTip(r, st.ant);
      const cs = Math.cos(rot), sn = Math.sin(rot);
      const tip = [x + (tipLocal[0] * sx) * cs - (tipLocal[1] * sy) * sn, y + (tipLocal[0] * sx) * sn + (tipLocal[1] * sy) * cs];

      // Listening: rings rise off the antenna.
      if (m === 'listening' && !calm) {
        for (let i = 0; i < 3; i++) {
          const p = ((t * 1.1 + i / 3) % 1);
          ctx.save();
          ctx.globalAlpha = alpha * (1 - p) * 0.8;
          ctx.strokeStyle = 'rgb(120,220,255)'; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(tip[0], tip[1], r * (0.22 + p * 0.75), 0, Math.PI * 2); ctx.stroke();
          ctx.restore();
        }
      }

      mascot(ctx, x, y, r, { rot, sx, sy, open, look, antenna: st.ant, glow, glowRgb: rgbFor(m), alpha, squint: m === 'working' ? 0.72 : 1 });

      // Thinking or working: three dots circle over its head.
      if (m === 'thinking' || m === 'working') {
        ctx.save();
        ctx.fillStyle = `rgb(${rgbFor(m)})`;
        for (let i = 0; i < 3; i++) {
          let ox, oy, front = true;
          if (calm) { ox = -r * 0.4 + i * r * 0.4; oy = -r * 1.4; } else {
            const a = t * (m === 'working' ? 4.2 : 2.4) + (i * Math.PI * 2) / 3;
            ox = Math.cos(a) * r * 1.05; oy = -r * 1.35 + Math.sin(a) * r * 0.28; front = Math.sin(a) > 0;
          }
          ctx.globalAlpha = alpha * (front ? 0.95 : 0.5);
          ctx.beginPath(); ctx.arc(x + ox, y + oy, r * (front ? 0.11 : 0.08), 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
    }

    // Sparkles drift, slow down and fade.
    st.sparks = st.sparks.filter((s) => now - s.born < s.life);
    for (const s of st.sparks) {
      const p = (now - s.born) / s.life;
      s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.94; s.vy *= 0.94;
      twinkle(ctx, s.x, s.y, s.size * (1 - p * 0.6) * (0.6 + 0.4 * Math.sin(p * Math.PI)), (1 - p) * st.seen, s.rgb);
    }

    // Off and settled: stop drawing until it's called again (the window stays hidden meanwhile).
    if (!st.on && now - st.exitAt > EXIT_MS && !st.sparks.length) { ctx.clearRect(0, 0, W, H); raf = 0; return; }
    raf = requestAnimationFrame(step);
  }

  function run() {
    if (raf) return;
    last = performance.now();
    raf = requestAnimationFrame(step);
  }

  // ---------- messages from the main process ----------

  const num = (v) => typeof v === 'number' && Number.isFinite(v);

  function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const now = performance.now();
    if (msg.t === 'cursor' && num(msg.x) && num(msg.y)) {
      st.cursor = { x: msg.x, y: msg.y };
      st.inside = msg.inside !== false;
    } else if (msg.t === 'mood' && MOODS.includes(msg.mood)) {
      st.mood = msg.mood;
    } else if (msg.t === 'on') {
      if (MOODS.includes(msg.mood)) st.mood = msg.mood;
      if (st.on) return;
      st.on = true;
      st.enterAt = now;
      st.nextBlink = now + 900;
      const g = home(now);
      // It comes in from just below and glides up into place (a physical entry, never a fade at rest).
      st.pos = reduced.matches ? { ...g } : { x: g.x, y: g.y + R * 1.8 };
      st.vel = { x: 0, y: reduced.matches ? 0 : -260 }; st.ant = 0; st.antV = 0;
      if (!reduced.matches) burst(g.x, g.y + R * 0.6, 9, false);
      run();
    } else if (msg.t === 'off') {
      if (!st.on) return;
      st.on = false;
      st.exitAt = now;
      st.point = null;
      if (!reduced.matches) burst(st.pos.x, st.pos.y - R * 0.4, 7, true);
      run();
    } else if ((msg.t === 'point' || msg.t === 'tap') && num(msg.x) && num(msg.y)) {
      // point: fly beside a spot and look at it. tap: the same, briefly, with a little press when it gets there.
      const ms = msg.t === 'tap' ? 1400 : clamp(num(msg.ms) ? msg.ms : 4000, 500, 15000);
      st.point = { x: msg.x, y: msg.y, until: now + ms, tapAt: msg.t === 'tap' ? now + 320 : 0 };
      st.antV -= 6; // a small start before it flies off
    }
  }

  window.crewbotOverlay?.onBuddy(onMessage);
  // For the preview sheet only: the page has no way to send anything back to the app.
  window.crewbotMascot = { draw: mascot, twinkle, onMessage };
})();

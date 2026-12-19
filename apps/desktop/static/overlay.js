// Draws a Bot's marks on the click-through overlay (apps/desktop/src/pc-overlay.ts calls window.drawMarks).
// Boxes arrive as fractions of the screen. Labels and the caption are set as text, never as HTML.
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.getElementById('marks');
  const notes = document.getElementById('notes');
  let timer = 0;

  const el = (name, attrs, cls) => {
    const e = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    if (cls) e.setAttribute('class', cls);
    return e;
  };

  const drawn = (shape) => {
    svg.appendChild(shape);
    const len = Math.ceil(shape.getTotalLength ? shape.getTotalLength() : 1000);
    shape.style.setProperty('--len', String(len));
    return shape;
  };

  const note = (text, x, y, cls = 'label') => {
    const d = document.createElement('div');
    d.className = cls;
    d.textContent = text;
    notes.appendChild(d);
    if (cls === 'label') {
      const w = d.offsetWidth, h = d.offsetHeight;
      d.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, x - w / 2))}px`;
      d.style.top = `${y + h + 8 > innerHeight ? y - h - 40 : y}px`;
    }
  };

  function clearMarks() {
    clearTimeout(timer);
    svg.replaceChildren();
    notes.replaceChildren();
  }

  function mark(m) {
    if (!Array.isArray(m.box)) return;
    const [fx, fy, fw, fh] = m.box;
    const x = fx * innerWidth, y = fy * innerHeight, w = Math.max(fw * innerWidth, 2), h = Math.max(fh * innerHeight, 2);
    const cx = x + w / 2, cy = y + h / 2;
    let labelY = y + h + 12;
    if (m.kind === 'point') {
      svg.appendChild(el('circle', { cx, cy, r: 18 }, 'pulse'));
      svg.appendChild(el('circle', { cx, cy, r: 7 }, 'dot'));
      // An arrow coming in from the upper left, ending just short of the spot.
      drawn(el('path', { d: `M ${cx - 70} ${cy - 70} L ${cx - 14} ${cy - 14} M ${cx - 14} ${cy - 14} l -4 -20 M ${cx - 14} ${cy - 14} l -20 -4` }, 'mark draw'));
      labelY = cy + 26;
    } else if (m.kind === 'ring') {
      drawn(el('ellipse', { cx, cy, rx: w / 2 + 14, ry: h / 2 + 12 }, 'mark draw'));
      labelY = cy + h / 2 + 22;
    } else if (m.kind === 'frame') {
      drawn(el('rect', { x: x - 8, y: y - 8, width: w + 16, height: h + 16, rx: 10 }, 'mark draw'));
    } else if (m.kind === 'underline') {
      drawn(el('path', { d: `M ${x} ${y + h + 4} Q ${cx} ${y + h + 10} ${x + w} ${y + h + 4}` }, 'mark draw'));
    }
    if (m.label) note(String(m.label), cx, labelY);
  }

  window.drawMarks = (p) => {
    clearMarks();
    for (const m of Array.isArray(p.marks) ? p.marks : []) mark(m);
    if (p.say) note(String(p.say), 0, 0, 'caption');
    const ms = Math.max(2, Math.min(60, Number(p.seconds) || 15)) * 1000;
    timer = setTimeout(() => {
      for (const n of [...svg.children, ...notes.children]) n.classList.add('out');
      timer = setTimeout(clearMarks, 450);
    }, ms);
  };
  window.clearMarks = clearMarks;
})();

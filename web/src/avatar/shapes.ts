import type { AvatarShape } from '@shared/types';

/**
 * Bot character set: a robot head per shape, each with an antenna and two upright oval eyes.
 * Built from basic geometry at load time. Coordinates live in a 100×100 box; everything stays
 * within 8–92 so the picker ring has room.
 */
export interface ShapeDef {
  /** Head silhouette (also used for the selection ring). */
  d: string;
  /** Eye placement: centre line `y`, half-distance `dx` between the eyes, scale `s`. */
  eyes: { y: number; dx: number; s: number };
  /** Antenna: a stalk from (x1, y1) to (x2, y2) with a ball (or a small square) on the end. */
  antenna: { x1: number; y1: number; x2: number; y2: number; tip?: 'ball' | 'square' };
  /** Extra pieces in the body colour: ears, a headband, ear cups. */
  parts?: string;
  /** What the selection ring follows, when not the head and all its parts. */
  outline?: string;
  /** A dark visor behind the eyes; the eyes then take the body colour. */
  visor?: string;
}

type Pt = [number, number];
const f = (n: number) => +n.toFixed(2);

/** Polygon with every corner softened by a quadratic curve of (at most) radius `r`. */
function roundPoly(pts: Pt[], r: number): string {
  const n = pts.length;
  let d = '';
  for (let i = 0; i < n; i++) {
    const p = pts[i], a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
    const da = Math.hypot(a[0] - p[0], a[1] - p[1]), db = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const ra = Math.min(r, da / 2), rb = Math.min(r, db / 2);
    const p1: Pt = [p[0] + ((a[0] - p[0]) * ra) / da, p[1] + ((a[1] - p[1]) * ra) / da];
    const p2: Pt = [p[0] + ((b[0] - p[0]) * rb) / db, p[1] + ((b[1] - p[1]) * rb) / db];
    d += `${i === 0 ? 'M' : 'L'}${f(p1[0])} ${f(p1[1])}Q${f(p[0])} ${f(p[1])} ${f(p2[0])} ${f(p2[1])}`;
  }
  return `${d}Z`;
}

/** Closed Catmull-Rom spline through `pts`, emitted as cubic Béziers. */
function smooth(pts: Pt[]): string {
  const n = pts.length;
  const at = (i: number) => pts[(i + n) % n];
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    const c1: Pt = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2: Pt = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += `C${f(c1[0])} ${f(c1[1])} ${f(c2[0])} ${f(c2[1])} ${f(p2[0])} ${f(p2[1])}`;
  }
  return `${d}Z`;
}

/** Circle subpath. Every circle winds the same way, so overlapping circles fill as one union. */
const circle = (cx: number, cy: number, r: number) => `M${f(cx - r)} ${f(cy)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

const rect = (x: number, y: number, w: number, h: number, r: number) => roundPoly([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], r);

const ring = (n: number, radius: number, cx: number, cy: number, rot = -Math.PI / 2): Pt[] =>
  Array.from({ length: n }, (_, i) => {
    const a = rot + (i / n) * Math.PI * 2;
    return [cx + radius * Math.cos(a), cy + radius * Math.sin(a)];
  });

function starPts(points: number, outer: number, inner: number, cx: number, cy: number): Pt[] {
  return Array.from({ length: points * 2 }, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI) / points;
    const r = i % 2 ? inner : outer;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

/** A gear: `teeth` flat-topped teeth between radius `inner` and `outer`, the first centred at angle `rot`. */
function gearPts(teeth: number, inner: number, outer: number, cx: number, cy: number, rot: number): Pt[] {
  const step = (Math.PI * 2) / teeth;
  const at = (a: number, r: number): Pt => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  return Array.from({ length: teeth }, (_, i) => {
    const a = rot + i * step;
    return [at(a - step * 0.3, inner), at(a - step * 0.17, outer), at(a + step * 0.17, outer), at(a + step * 0.3, inner)];
  }).flat();
}

const E = (y = 48, dx = 10, s = 1) => ({ y, dx, s });
const EAR_CUPS = rect(8, 50, 12, 24, 5) + rect(80, 50, 12, 24, 5);
const A = (x1: number, y1: number, x2: number, y2: number, tip: 'ball' | 'square' = 'ball') => ({ x1, y1, x2, y2, tip });

/** The bot faces offered when making or editing a Bot. */
const FACES = {
  capsule: { d: rect(10, 38, 80, 44, 22), eyes: E(60, 12), antenna: A(50, 40, 50, 24) },
  circle: { d: circle(50, 57, 33), eyes: E(57, 11), antenna: A(59, 28, 68, 15) },
  square: {
    d: rect(18, 28, 64, 60, 13), eyes: E(57, 11), antenna: A(50, 30, 50, 18, 'square'),
    parts: rect(10, 48, 10, 20, 3) + rect(80, 48, 10, 20, 3),
  },
  hex: { d: roundPoly(ring(6, 36, 50, 55), 7), eyes: E(56, 10), antenna: A(61, 31, 70, 17) },
  triangle: { d: roundPoly([[12, 30], [88, 30], [50, 90]], 12), eyes: E(47, 10, 0.9), antenna: A(58, 32, 66, 17) },
  shield: {
    d: roundPoly([[16, 26], [50, 20], [84, 26], [82, 62], [50, 90], [18, 62]], 10),
    eyes: E(52, 10, 0.8), antenna: A(63, 25, 70, 15), visor: rect(27, 41, 46, 23, 10),
  },
  comm: {
    d: rect(22, 36, 56, 44, 18), eyes: E(58, 10), antenna: A(79, 32, 86, 17),
    parts: 'M14 62A36 36 0 0 1 86 62L81 62A31 31 0 0 0 19 62Z' + EAR_CUPS,
    outline: 'M10 62A40 40 0 0 1 90 62L90 80L10 80Z',
  },
  cyber: {
    d: roundPoly([[26, 26], [74, 26], [86, 38], [88, 62], [76, 84], [24, 84], [12, 62], [14, 38]], 5),
    eyes: E(54, 11), antenna: A(62, 28, 70, 15),
  },
  blob: {
    d: smooth([[30, 34], [52, 25], [71, 30], [84, 47], [86, 66], [72, 84], [50, 87], [28, 82], [14, 66], [16, 46]]),
    eyes: E(57, 10), antenna: A(62, 29, 70, 16),
  },
  semicircle: { d: 'M10 82A40 40 0 0 1 90 82Q90 86 86 86L14 86Q10 86 10 82Z', eyes: E(68, 11, 0.95), antenna: A(50, 44, 50, 27) },
  pentagon: { d: roundPoly(starPts(5, 42, 27, 50, 58), 8), eyes: E(60, 9, 0.85), antenna: A(55, 27, 62, 15) },
  cloud: {
    d: circle(32, 62, 17) + circle(52, 50, 22) + circle(71, 60, 16),
    parts: rect(12, 58, 76, 28, 14), eyes: E(66, 11), antenna: A(62, 31, 70, 17),
  },
  diamond: { d: roundPoly([[50, 22], [88, 57], [50, 90], [12, 57]], 14), eyes: E(57, 10, 0.9), antenna: A(57, 29, 66, 16) },
  chat: {
    d: rect(10, 30, 80, 46, 22), eyes: E(53, 12), antenna: A(50, 32, 50, 17),
    parts: roundPoly([[20, 66], [40, 72], [16, 88]], 3),
  },
  teardrop: {
    d: smooth([[64, 22], [72, 42], [77, 62], [68, 81], [49, 88], [29, 82], [20, 64], [26, 45], [44, 31]]),
    eyes: E(63, 10), antenna: A(70, 38, 80, 27),
  },
  crown: {
    d: roundPoly([[14, 86], [14, 48], [32, 64], [50, 38], [68, 64], [86, 48], [86, 86]], 5),
    parts: circle(14, 42, 6) + circle(86, 42, 6), eyes: E(70, 10, 0.85), antenna: A(50, 40, 50, 27),
  },
  gear: { d: roundPoly(gearPts(6, 27, 35, 50, 57, -Math.PI / 6), 3), eyes: E(58, 10), antenna: A(58, 30, 66, 16) },
} satisfies Record<string, ShapeDef>;

type Face = keyof typeof FACES;

/**
 * Every stored shape name and the face it shows. Picker names come first; the older names
 * from earlier versions map onto the closest face, so existing Bots keep a sensible look.
 */
const SHAPE_FACE: Record<AvatarShape, Face> = {
  capsule: 'capsule', circle: 'circle', square: 'square', hex: 'hex', wedge: 'triangle', shield: 'shield',
  comm: 'comm', cyber: 'cyber', blob: 'blob', dome: 'semicircle', star: 'pentagon',
  cloud: 'cloud', diamond: 'diamond', chat: 'chat', teardrop: 'teardrop', crown: 'crown', gear: 'gear',
  pebble: 'blob', bean: 'blob', egg: 'circle', squircle: 'square', tablet: 'square', cylinder: 'capsule',
  gem: 'hex', crystal: 'hex', arch: 'semicircle', leaf: 'blob',
  sparkle: 'pentagon', clover: 'blob', flower: 'circle', heart: 'circle', house: 'square',
};

export const SHAPES = Object.fromEntries(
  Object.entries(SHAPE_FACE).map(([shape, face]) => [shape, FACES[face]]),
) as Record<AvatarShape, ShapeDef>;

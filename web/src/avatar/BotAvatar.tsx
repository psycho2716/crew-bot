import { useId } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { palette } from '../lib/colors';
import { Icon } from '../components/Icon';
import { SHAPES, type ShapeDef } from './shapes';
import { CostumeAvatar, costumeFor, useCostumePicks, useDressedUp } from './CostumeAvatar';

export function shapeDef(shape: AvatarShape | string): ShapeDef {
  return SHAPES[shape as AvatarShape] ?? SHAPES.blob;
}

/** Shapes offered in the Create New Bot picker (rows of 5/5/3). */
export const PICKER_SHAPES: AvatarShape[] = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex'];

interface Props {
  shape: AvatarShape | string;
  color: AvatarColor | string;
  /** Slot size in px. The body fills the slot; the ring draws just outside it. */
  size: number;
  star?: boolean;
  /** Selected-shape ring (white gap + gray outline following the silhouette). */
  ring?: boolean;
  className?: string;
  title?: string;
}

/** The part of the 100×100 drawing box that maps onto the slot. */
const VIEW = { x: 8, w: 84 };
/** Below this size the eyes are plain white dots (pupils would blur). The chat header pill (24 px) keeps its pupils. */
const PUPIL_MIN_SIZE = 18;
const INK = '#1C1C1C';

function Eyes({ def, size }: { def: ShapeDef; size: number }) {
  const { y, dx, s } = def.eyes;
  const pupils = size >= PUPIL_MIN_SIZE;
  return (
    <g>
      {[-1, 1].map((side) => {
        const cx = 50 + side * dx;
        return (
          <g key={side}>
            <ellipse cx={cx} cy={y} rx={7 * s} ry={9 * s} fill="#FFFFFF" />
            {pupils && <circle cx={cx + 1.1 * s} cy={y + 2 * s} r={4 * s} fill={INK} />}
            {pupils && <circle cx={cx + 2.5 * s} cy={y + 0.5 * s} r={1.4 * s} fill="#FFFFFF" />}
          </g>
        );
      })}
    </g>
  );
}

export function BotAvatar({ shape, color, size, star, ring, className, title }: Props) {
  const def = shapeDef(shape);
  const fill = palette(color).fill;
  const unit = VIEW.w / size; // viewBox units per CSS px
  return (
    <span className={`bot-avatar ${className ?? ''}`} style={{ width: size, height: size }} title={title} role="img" aria-label={title}>
      <svg width={size} height={size} viewBox={`${VIEW.x} ${VIEW.x} ${VIEW.w} ${VIEW.w}`} style={{ position: 'absolute', inset: 0, overflow: 'visible' }} aria-hidden>
        {ring && <path d={def.d} fill="#1C1C1C3D" stroke="#1C1C1C3D" strokeWidth={unit * 2 * 3.4} strokeLinejoin="round" />}
        {ring && <path d={def.d} fill="#FFFFFF" stroke="#FFFFFF" strokeWidth={unit * 2 * 2.4} strokeLinejoin="round" />}
        <path d={def.d} fill={fill} />
        <Eyes def={def} size={size} />
      </svg>
      {star && (
        <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
          <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
        </span>
      )}
    </span>
  );
}

function mix(hex: string, toward: string, t: number): string {
  const a = Number.parseInt(hex.slice(1, 7), 16);
  const b = Number.parseInt(toward.slice(1, 7), 16);
  const ch = (s: number) => Math.round(((a >> s) & 0xff) + ((((b >> s) & 0xff) - ((a >> s) & 0xff)) * t));
  return `#${[ch(16), ch(8), ch(0)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function lum(hex: string): number {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

interface GroupTones { front: string; back: string; ink: string; rib: string }

/** Front figure in the room's color, two behind in a lighter or darker mix of it. Black follows the theme. */
function groupTones(color: string): GroupTones {
  const raw = palette(color).fill;
  if (raw === '#000000') {
    return {
      front: 'var(--color-text-primary)',
      back: 'color-mix(in srgb, var(--color-text-primary) 46%, transparent)',
      ink: 'var(--color-bg-primary)',
      rib: 'color-mix(in srgb, var(--color-text-primary) 58%, var(--color-bg-primary))',
    };
  }
  const light = lum(raw) > 0.72;
  return {
    front: raw,
    back: light ? mix(raw, '#1C1C1C', 0.5) : mix(raw, '#FFFFFF', 0.55),
    ink: lum(raw) < 0.22 ? '#F8EFE2' : '#1A120C',
    rib: mix(raw, '#1C1C1C', light ? 0.42 : 0.24),
  };
}

const LEFT_BODY = 'M5.1 33.4C5.1 23.2 7.2 16.7 9.8 16.7C12.4 16.7 14.5 23.2 14.5 33.4C14.5 36.8 12.4 38.3 9.8 38.3C7.2 38.3 5.1 36.8 5.1 33.4Z';
const RIGHT_BODY = 'M25.5 33.4C25.5 23.2 27.6 16.7 30.2 16.7C32.8 16.7 34.9 23.2 34.9 33.4C34.9 36.8 32.8 38.3 30.2 38.3C27.6 38.3 25.5 36.8 25.5 33.4Z';
const FRONT_BODY = 'M13.2 32.2C13.2 24.4 16 21.15 20 21.15C24 21.15 26.8 24.4 26.8 32.2C26.8 37.2 23.8 38.5 20 38.5C16.2 38.5 13.2 37.2 13.2 32.2Z';

/** Three busts: two behind, one in front, separated by a gap so the cluster stays readable when small. */
function CrewMark({ uid, front, back }: { uid: string; front: string; back: string }) {
  return (
    <>
      <defs>
        <mask id={`grp-${uid}`} maskUnits="userSpaceOnUse">
          <rect width="40" height="40" fill="white" />
          <g fill="black" stroke="black" strokeWidth="2.2" strokeLinejoin="round">
            <circle cx="20" cy="17.4" r="5.45" />
            <path d={FRONT_BODY} />
          </g>
        </mask>
      </defs>
      <g mask={`url(#grp-${uid})`} fill={back}>
        <circle cx="9.8" cy="12.3" r="4.85" />
        <path d={LEFT_BODY} />
        <circle cx="30.2" cy="12.3" r="4.85" />
        <path d={RIGHT_BODY} />
      </g>
      <g fill={front}>
        <path d={FRONT_BODY} />
        <circle cx="20" cy="17.4" r="5.45" />
      </g>
    </>
  );
}

/** Pumpkin body in a local box about 16 wide. Stem sits above the gourd. */
const GOURD = 'M0-6.15C2.05-6.45 3.15-4.9 3.85-3.35C5.15-4.55 7.15-3.85 7.05-1.55C8.45.15 8.05 3.85 6.15 5.35C4.15 6.9 2.05 6.7 0 6.25C-2.05 6.7-4.15 6.9-6.15 5.35C-8.05 3.85-8.45.15-7.05-1.55C-7.15-3.85-5.15-4.55-3.85-3.35C-3.15-4.9-2.05-6.45 0-6.15Z';
const GOURD_STEM = 'M-1.05-5.55C-1.25-8.15-.15-9.45 1.05-9.05C1.85-8.75 1.55-7.15 1.05-6.05C.55-5.35-.15-5.35-.55-5.5C-.8-5.4-1-5.45-1.05-5.55Z';
const GOURD_RIBS = 'M-2.2-4.7C-2.65-.2-2.45 3.4-2.05 5.35M2.2-4.7C2.65-.2 2.45 3.4 2.05 5.35';

const FRONT_JACK = { x: 20, y: 27.6, scale: 1.5 };
const SIDE_JACK = { y: 16.1, scale: 1.16 };

function JackOLantern({
  x, y, scale, rotate = 0, fill, ink, rib, wide,
}: { x: number; y: number; scale: number; rotate?: number; fill: string; ink: string; rib: string; wide?: boolean }) {
  const mouth = wide ? 3.15 : 2.15;
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate}) scale(${scale})`}>
      <path d={GOURD_STEM} fill={ink} />
      <path d={GOURD} fill={fill} />
      <path d={GOURD_RIBS} fill="none" stroke={rib} strokeWidth="0.7" strokeLinecap="round" />
      <g fill={ink}>
        <polygon points="-3.55,-2.05 -0.85,-1.6 -2.25,0.85" />
        <polygon points="0.85,-1.6 3.55,-2.05 2.25,0.85" />
        <path d={`M${-mouth} 1.35Q0 4.15 ${mouth} 1.35`} fill="none" stroke={ink} strokeWidth={wide ? 1.35 : 1.15} strokeLinecap="round" />
      </g>
    </g>
  );
}

/** Three jack-o'-lanterns. Not a single bot pumpkin: two behind, one larger in front. */
function HalloweenCrew({ uid, tones }: { uid: string; tones: GroupTones }) {
  const id = `grp-h-${uid}`;
  const jack = { ink: tones.ink, rib: tones.rib };
  return (
    <>
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse">
          <rect width="40" height="40" fill="white" />
          <g transform={`translate(${FRONT_JACK.x} ${FRONT_JACK.y}) scale(${FRONT_JACK.scale})`} fill="black" stroke="black" strokeWidth="1.35" strokeLinejoin="round">
            <path d={GOURD_STEM} />
            <path d={GOURD} />
          </g>
        </mask>
      </defs>
      <g mask={`url(#${id})`}>
        <JackOLantern x={10.2} y={SIDE_JACK.y} scale={SIDE_JACK.scale} rotate={-5} fill={tones.back} {...jack} />
        <JackOLantern x={29.8} y={SIDE_JACK.y} scale={SIDE_JACK.scale} rotate={5} fill={tones.back} {...jack} />
      </g>
      <JackOLantern x={FRONT_JACK.x} y={FRONT_JACK.y} scale={FRONT_JACK.scale} fill={tones.front} wide {...jack} />
    </>
  );
}

/**
 * Group chats use this instead of a bot shape or costume.
 * While Bots are dressed up (Halloween theme and "Dress up Bots"), the mark is a cluster of jack-o'-lanterns.
 */
export function GroupAvatar({ color, size, star, className, title }: { color: string; size: number; star?: boolean; className?: string; title?: string }) {
  const uid = useId().replace(/:/g, '');
  const dressed = useDressedUp();
  const tones = groupTones(color);
  const label = title ? `${title} (${dressed ? 'Halloween group' : 'group'})` : dressed ? 'Halloween group' : 'Group';
  return (
    <span className={`bot-avatar bot-avatar--group${dressed ? ' bot-avatar--halloween' : ''} ${className ?? ''}`} style={{ width: size, height: size }} title={title} role="img" aria-label={label}>
      <svg width={size} height={size} viewBox="0 0 40 40" style={{ position: 'absolute', inset: 0, overflow: 'hidden' }} aria-hidden>
        {dressed ? <HalloweenCrew uid={uid} tones={tones} /> : <CrewMark uid={uid} front={tones.front} back={tones.back} />}
      </svg>
      {star && (
        <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
          <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
        </span>
      )}
    </span>
  );
}

type AvatarBot = Pick<Bot, 'avatarShape' | 'avatarColor' | 'name'> & { id?: string; isPrimary?: boolean; kind?: Bot['kind'] };

/** A real Bot's avatar. Group chats (kind === 'room') get a group mark, never a bot shape or costume. */
export function BotAvatarFor({ bot, size, star, className }: { bot: AvatarBot; size: number; star?: boolean; className?: string }) {
  if (bot.kind === 'room') return <GroupAvatar color={bot.avatarColor} size={size} star={star} className={className} title={bot.name} />;
  return <AgentAvatar bot={bot} size={size} star={star} className={className} />;
}

/** An individual Bot: in a Halloween costume while that theme is on (see CostumeAvatar). */
function AgentAvatar({ bot, size, star, className }: { bot: AvatarBot; size: number; star?: boolean; className?: string }) {
  const dressed = useDressedUp();
  const key = bot.id ?? bot.name;
  const picked = useCostumePicks((s) => s.picks[key]);
  if (dressed) {
    return (
      <span className="bot-avatar-wrap" style={{ position: 'relative', display: 'inline-flex', width: size, height: size }}>
        <CostumeAvatar costume={costumeFor(key, picked)} color={bot.avatarColor} size={size} title={bot.name} className={className} />
        {star && (
          <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
            <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
          </span>
        )}
      </span>
    );
  }
  return <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={size} star={star} className={className} title={bot.name} />;
}

import { useId } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { palette } from '../lib/colors';
import { Icon } from '../components/Icon';
import { SHAPES, type ShapeDef } from './shapes';
import { CostumeAvatar, costumeFor, useCostumePicks, useDressedUp } from './CostumeAvatar';

export function shapeDef(shape: AvatarShape | string): ShapeDef {
  return SHAPES[shape as AvatarShape] ?? SHAPES.blob;
}

/** Bot faces offered in the Create New Bot picker and in Bot settings. */
/** Picker rows: six faces per row. */
export const pickerRows = <T,>(list: T[], per = 6): T[][] => Array.from({ length: Math.ceil(list.length / per) }, (_, i) => list.slice(i * per, i * per + per));

export const PICKER_SHAPES: AvatarShape[] = ['capsule', 'circle', 'square', 'hex', 'wedge', 'shield', 'comm', 'cyber', 'blob', 'dome', 'star', 'cloud', 'diamond', 'chat', 'teardrop', 'crown', 'gear'];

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
const ANTENNA_WIDTH = 4;
const ANTENNA_BALL = 5;

function Eyes({ def, fill }: { def: ShapeDef; fill: string }) {
  const { y, dx, s } = def.eyes;
  return (
    <g fill={fill}>
      {[-1, 1].map((side) => <ellipse key={side} cx={50 + side * dx} cy={y} rx={5.6 * s} ry={8.4 * s} />)}
    </g>
  );
}

function Antenna({ def, fill }: { def: ShapeDef; fill: string }) {
  const { x1, y1, x2, y2, tip } = def.antenna;
  return (
    <g fill={fill}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={fill} strokeWidth={ANTENNA_WIDTH} strokeLinecap="round" />
      {tip === 'square'
        ? <rect x={x2 - ANTENNA_BALL} y={y2 - ANTENNA_BALL * 1.6} width={ANTENNA_BALL * 2} height={ANTENNA_BALL * 2} rx={2} />
        : <circle cx={x2} cy={y2} r={ANTENNA_BALL} />}
    </g>
  );
}

/**
 * A bot head drawn in the 100×100 box. The eyes (or the visor, around solid eyes) are cut out
 * of the head, so they show whatever is behind the avatar and follow the light or dark theme.
 */
export function BotFace({ def, fill }: { def: ShapeDef; fill: string }) {
  const id = `face-${useId().replace(/:/g, '')}`;
  return (
    <>
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
          <rect width="100" height="100" fill="white" />
          {def.visor && <path d={def.visor} fill="black" />}
          <Eyes def={def} fill={def.visor ? 'white' : 'black'} />
        </mask>
      </defs>
      <Antenna def={def} fill={fill} />
      <g mask={`url(#${id})`} fill={fill}>
        {def.parts && <path d={def.parts} />}
        <path d={def.d} />
      </g>
    </>
  );
}

/** Black Bots follow the theme's text colour, so they stay visible (and their cut-out eyes readable) in dark mode. */
function themedFill(color: string): string {
  const raw = palette(color).fill;
  return raw === '#000000' ? 'var(--color-text-primary)' : raw;
}

export function BotAvatar({ shape, color, size, star, ring, className, title }: Props) {
  const def = shapeDef(shape);
  const fill = themedFill(color);
  const outline = def.outline ?? def.d + (def.parts ?? '');
  const unit = VIEW.w / size; // viewBox units per CSS px
  return (
    <span className={`bot-avatar ${className ?? ''}`} style={{ width: size, height: size }} title={title} role="img" aria-label={title}>
      <svg width={size} height={size} viewBox={`${VIEW.x} ${VIEW.x} ${VIEW.w} ${VIEW.w}`} style={{ position: 'absolute', inset: 0, overflow: 'visible' }} aria-hidden>
        {ring && <path d={outline} fill="none" stroke="#1C1C1C3D" strokeWidth={unit * 2 * 3.4} strokeLinejoin="round" />}
        {ring && <path d={outline} fill="none" stroke="#FFFFFF" strokeWidth={unit * 2 * 2.4} strokeLinejoin="round" />}
        <BotFace def={def} fill={fill} />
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

/** A small bot bust in the 40×40 group box: capsule head with antenna, eyes and rounded shoulders. */
interface BotSpot { x: number; y: number; scale: number }

function MiniBot({ x, y, scale, fill }: BotSpot & { fill: string }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`} fill={fill}>
      <line x1="0" y1="-6" x2="0" y2="-9.2" stroke={fill} strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="0" cy="-10" r="1.7" />
      <rect x="-7" y="-6.4" width="14" height="10" rx="5" />
      <path d="M-7.5 14.5C-7.5 8.5-4.5 5.6 0 5.6C4.5 5.6 7.5 8.5 7.5 14.5Z" />
    </g>
  );
}

function MiniBotEyes({ x, y, scale }: BotSpot) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`} fill="black">
      <ellipse cx="-2.7" cy="-1.4" rx="1.2" ry="1.9" />
      <ellipse cx="2.7" cy="-1.4" rx="1.2" ry="1.9" />
    </g>
  );
}

const FRONT_BOT: BotSpot = { x: 20, y: 21.5, scale: 1.25 };
const BACK_BOTS: BotSpot[] = [{ x: 8.6, y: 17.5, scale: 0.9 }, { x: 31.4, y: 17.5, scale: 0.9 }];

/**
 * Three bots: two behind, one larger in front, separated by a gap so the cluster stays readable when small.
 * Their eyes are cut out, so they show the background.
 */
function CrewMark({ uid, front, back }: { uid: string; front: string; back: string }) {
  return (
    <>
      <defs>
        <mask id={`grp-${uid}`} maskUnits="userSpaceOnUse">
          <rect width="40" height="40" fill="white" />
          <g transform={`translate(${FRONT_BOT.x} ${FRONT_BOT.y}) scale(${FRONT_BOT.scale})`} fill="black" stroke="black" strokeWidth="1.8" strokeLinejoin="round">
            <rect x="-7" y="-6.4" width="14" height="10" rx="5" />
            <path d="M-7.5 14.5C-7.5 8.5-4.5 5.6 0 5.6C4.5 5.6 7.5 8.5 7.5 14.5Z" />
          </g>
        </mask>
        <mask id={`grp-eyes-${uid}`} maskUnits="userSpaceOnUse">
          <rect width="40" height="40" fill="white" />
          {[...BACK_BOTS, FRONT_BOT].map((spot, i) => <MiniBotEyes key={i} {...spot} />)}
        </mask>
      </defs>
      <g mask={`url(#grp-eyes-${uid})`}>
        <g mask={`url(#grp-${uid})`}>
          {BACK_BOTS.map((spot, i) => <MiniBot key={i} {...spot} fill={back} />)}
        </g>
        <MiniBot {...FRONT_BOT} fill={front} />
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

/**
 * Calibrate the speaker-verification threshold on labelled clips.
 *
 *   npx tsx scripts/voiceprint-calibrate.ts <dir> [--opus]
 *
 * <dir> holds audio files named "<speaker>__<anything>.<ext>". Each speaker's first three clips are
 * enrolled (as the app does), and every other clip is scored against every speaker's voiceprint.
 * --seconds N cuts every test clip (not the enrolment clips) to its first N seconds.
 * --opus first re-encodes each clip as 24 kbit/s Opus in WebM, the way browser dictation arrives.
 * Prints the score spread, the equal-error rate and the false-accept / false-reject rates at a
 * few thresholds.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { embedAudio } from '../src/voiceprint-engine.js';
import { centroid, cosine } from '../src/voiceprint-features.js';

const dir = process.argv[2];
const opus = process.argv.includes('--opus');
const secIdx = process.argv.indexOf('--seconds');
const seconds = secIdx > 0 ? Number(process.argv[secIdx + 1]) : 0;
if (!dir) throw new Error('usage: voiceprint-calibrate.ts <dir> [--opus]');

const transcode = (file: string, cut: number) => execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg',
  ['-hide_banner', '-loglevel', 'error', '-i', file, ...(cut ? ['-t', String(cut)] : []),
    ...(opus ? ['-c:a', 'libopus', '-b:a', '24k', '-f', 'webm'] : ['-f', 'wav']), 'pipe:1'], { maxBuffer: 64 << 20 });

const bySpeaker = new Map<string, number[][]>();
const shortBySpeaker = new Map<string, number[][]>();
const t0 = Date.now();
let clips = 0;
for (const f of readdirSync(dir).sort()) {
  const speaker = f.split('__')[0];
  const file = path.join(dir, f);
  const e = await embedAudio(opus ? transcode(file, 0) : readFileSync(file));
  if (!e.vector) continue;
  clips++;
  bySpeaker.set(speaker, [...(bySpeaker.get(speaker) ?? []), e.vector]);
  if (seconds) {
    const short = await embedAudio(transcode(file, seconds));
    shortBySpeaker.set(speaker, [...(shortBySpeaker.get(speaker) ?? []), short.vector ?? []]);
  }
}
console.log(`${clips} clips, ${bySpeaker.size} speakers, ${((Date.now() - t0) / clips).toFixed(0)} ms per clip${opus ? ' (opus)' : ''}${seconds ? `, tests cut to ${seconds} s` : ''}`);

const enrolled = [...bySpeaker].filter(([, v]) => v.length >= 4).map(([s, v]) => ({ s, print: centroid(v.slice(0, 3)), tests: (seconds ? shortBySpeaker.get(s)! : v).slice(3).filter((t) => t.length) }));
const same: number[] = [];
const diff: number[] = [];
for (const a of enrolled) for (const b of enrolled) for (const t of b.tests) (a.s === b.s ? same : diff).push(cosine(a.print, t));

const stats = (x: number[]) => { const s = [...x].sort((p, q) => p - q); return `min ${s[0].toFixed(3)} p05 ${s[Math.floor(s.length * 0.05)].toFixed(3)} median ${s[Math.floor(s.length / 2)].toFixed(3)} p95 ${s[Math.floor(s.length * 0.95)].toFixed(3)} max ${s[s.length - 1].toFixed(3)}`; };
console.log(`same speaker  (${same.length}): ${stats(same)}`);
console.log(`other speaker (${diff.length}): ${stats(diff)}`);

const rates = (t: number) => ({ far: diff.filter((d) => d >= t).length / diff.length, frr: same.filter((d) => d < t).length / same.length });
let eer = { t: 0, gap: Infinity, far: 0, frr: 0 };
for (let t = 0; t <= 1; t += 0.005) {
  const r = rates(t);
  if (Math.abs(r.far - r.frr) < eer.gap) eer = { t, gap: Math.abs(r.far - r.frr), ...r };
}
console.log(`EER about ${(((eer.far + eer.frr) / 2) * 100).toFixed(2)}% at threshold ${eer.t.toFixed(3)}`);
for (const t of [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]) {
  const r = rates(t);
  console.log(`threshold ${t.toFixed(2)}: false accept ${(r.far * 100).toFixed(2)}%, false reject ${(r.frr * 100).toFixed(2)}%`);
}

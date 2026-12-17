/**
 * Voice ID for the primary Bot: enrol the account owner's voiceprint, check spoken requests
 * against it, and hand the result to the agent loop in a way the browser cannot forge.
 *
 * A check is a soft signal, not a login. A recording or a cloned voice can pass it, and a quiet or
 * short clip can fail it. So a recognised voice removes no safeguard, and an unrecognised voice on
 * an enrolled account adds one: every action in that turn needs the owner's approval.
 *
 * Flow: the server scores the audio it received (dictation upload, call audio, Telegram voice note)
 * and keeps the result under a one-time id for 10 minutes. The client sends back only that id with
 * the message; the server looks the result up, so a client can't claim "verified".
 */
import { Hono } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { newId } from './lib/ids.js';
import { decryptKey, encryptKey } from './providers/store.js';
import { embedAudio, MIN_SPEECH_SECONDS, voiceprintAvailable, VOICEPRINT_MODEL_ID, type RawPcm } from './voiceprint-engine.js';
import { centroid, cosine } from './voiceprint-features.js';

export type SpeakerStatus = 'verified' | 'unverified' | 'unknown';
export type SpeakerSource = 'dictation' | 'call' | 'telegram';

export interface SpeakerCheck {
  status: SpeakerStatus;
  /** Why the status is "unknown" (or why a check could not be made). */
  reason?: 'not-enrolled' | 'too-short' | 'unavailable' | 'no-sample';
  /** Cosine similarity to the voiceprint, 0–1, rounded. */
  score?: number;
  /** True when the account has a voiceprint, so an unmatched voice is gated. */
  enrolled: boolean;
  source: SpeakerSource;
}

/** Default match threshold. Calibrated on LibriSpeech dev-clean (22 speakers, Opus at 24 kbit/s,
 *  test clips cut to 3 s): same-speaker scores ≥ 0.69, other speakers ≤ 0.47. */
export const DEFAULT_THRESHOLD = Number(process.env.VOICEPRINT_THRESHOLD ?? 0.55);
const MIN_THRESHOLD = 0.52;
/** Enrolment clips need more speech than checks, so the voiceprint is stable. */
export const ENROL_MIN_SPEECH_SECONDS = 3;
export const ENROL_SAMPLES = 4;
/** Each enrolment clip must match the others at least this well, or they aren't one voice. */
const ENROL_MIN_CONSISTENCY = 0.6;
const CHECK_TTL_MS = 10 * 60_000;
const ENROL_TTL_MS = 15 * 60_000;

// ---------- the stored voiceprint ----------

interface Profile { vector: number[]; threshold: number; samples: number; consistency: number; enrolledAt: number; model: string }

export async function getProfile(userId: string): Promise<Profile | null> {
  const r = await db.prepare('SELECT * FROM voice_profiles WHERE user_id=?').get(userId) as any;
  if (!r) return null;
  const plain = decryptKey(r.embedding_enc);
  if (!plain) return null; // SESSION_SECRET changed: the owner has to enrol again.
  try {
    return { vector: JSON.parse(plain), threshold: Number(r.threshold), samples: Number(r.samples), consistency: Number(r.consistency), enrolledAt: Number(r.enrolled_at), model: r.model };
  } catch {
    return null;
  }
}

export const hasProfile = async (userId: string) => !!(await db.prepare('SELECT 1 FROM voice_profiles WHERE user_id=?').get(userId));

/**
 * How well each enrolment clip matches the centroid of the others (leave one out); the lowest
 * value is the enrolment's consistency. The per-user threshold sits below it, within bounds, so a
 * noisy microphone doesn't reject its owner and a clean one isn't held to a looser bar.
 */
export function enrolmentStats(vectors: number[][]) {
  const loo = vectors.map((v, i) => cosine(v, centroid(vectors.filter((_, j) => j !== i))));
  const consistency = Math.min(...loo);
  const threshold = Math.min(DEFAULT_THRESHOLD, Math.max(MIN_THRESHOLD, consistency - 0.2));
  return { consistency, threshold, print: centroid(vectors) };
}

// ---------- checking a voice ----------

/** Decision for a score against a stored threshold. */
export const statusFor = (score: number, threshold: number): SpeakerStatus => (score >= threshold ? 'verified' : 'unverified');

export async function checkVoice(userId: string, audio: Buffer | RawPcm, source: SpeakerSource): Promise<SpeakerCheck> {
  const profile = await getProfile(userId);
  if (!profile) return { status: 'unknown', reason: 'not-enrolled', enrolled: await hasProfile(userId), source };
  if (!voiceprintAvailable()) return { status: 'unknown', reason: 'unavailable', enrolled: true, source };
  try {
    const e = await embedAudio(audio);
    if (!e.vector) return { status: 'unknown', reason: 'too-short', enrolled: true, source };
    const score = cosine(profile.vector, e.vector);
    return { status: statusFor(score, profile.threshold), score: Math.round(score * 100) / 100, enrolled: true, source };
  } catch (err: any) {
    console.warn('[voiceprint] check failed:', err?.message ?? err);
    return { status: 'unknown', reason: 'unavailable', enrolled: true, source };
  }
}

/**
 * Whether a turn started by this check must ask before every action: the account has a voiceprint
 * and the voice was not recognised (no match, too short to tell, or the check failed). Typed text
 * carries no check and is never gated.
 */
export const speakerGated = (c?: SpeakerCheck | null) => !!c && c.enrolled && c.status !== 'verified';

/** A line for the Bot, next to the request, saying what the voice check found. */
export function speakerNote(c?: SpeakerCheck | null): string | null {
  if (!c || !c.enrolled) return null;
  const via = c.source === 'call' ? 'on this voice call' : c.source === 'telegram' ? 'in this Telegram voice note' : 'in this dictated message';
  if (c.status === 'verified') return `[Voice ID: the voice ${via} matches the account owner's voiceprint.]`;
  const why = c.reason === 'too-short' ? 'too little speech to tell' : c.reason === 'unavailable' ? 'the check could not run' : 'it does not match the account owner\'s voiceprint';
  return `[Voice ID: the voice ${via} was NOT recognised (${why}). It may be someone else. Every action in this turn needs the owner's approval; do not share private details (messages, contacts, memories, files, secrets) until the owner confirms it is them.]`;
}

// ---------- one-time check ids ----------

const checks = new Map<string, { userId: string; check: SpeakerCheck; at: number }>();

function sweep(map: Map<string, { at: number }>, ttl: number) {
  const cutoff = Date.now() - ttl;
  for (const [k, v] of map) if (v.at < cutoff) map.delete(k);
}

/** Keep a server-made check for the message that will carry its id. */
export function issueCheck(userId: string, check: SpeakerCheck): string {
  sweep(checks, CHECK_TTL_MS);
  const id = newId('vck');
  checks.set(id, { userId, check, at: Date.now() });
  return id;
}

/** The check behind an id, once, for the same user only. Anything else is treated as no check. */
export function takeCheck(userId: string, id: unknown): SpeakerCheck | null {
  if (typeof id !== 'string') return null;
  sweep(checks, CHECK_TTL_MS);
  const hit = checks.get(id);
  if (!hit || hit.userId !== userId) return null;
  checks.delete(id);
  return hit.check;
}

// ---------- enrolment API ----------

const pendingEnrolments = new Map<string, { vectors: number[][]; at: number }>();

export const voiceprintApi = new Hono<AuthVars>();
voiceprintApi.use('/*', requireUser);

async function view(userId: string) {
  const p = await getProfile(userId);
  const pending = pendingEnrolments.get(userId);
  return {
    available: voiceprintAvailable(),
    enrolled: !!p,
    // A row we can't decrypt (the server secret changed) means: enrol again.
    needsReEnrol: !p && await hasProfile(userId),
    enrolledAt: p?.enrolledAt ?? null,
    samples: p?.samples ?? 0,
    pendingSamples: pending?.vectors.length ?? 0,
    samplesNeeded: ENROL_SAMPLES,
    minSeconds: ENROL_MIN_SPEECH_SECONDS,
  };
}

voiceprintApi.get('/', async (c) => c.json(await view(c.get('user').id)));

async function audioFrom(c: any): Promise<Buffer | null> {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || typeof file === 'string' || file.size > 10 * 1024 * 1024) return null;
  return Buffer.from(await file.arrayBuffer());
}

/** One enrolment recording. Rejected if it holds too little speech. */
voiceprintApi.post('/enroll/sample', async (c) => {
  const userId = c.get('user').id;
  if (!voiceprintAvailable()) return c.json({ error: 'Voice ID is not available on this server.' }, 503);
  const audio = await audioFrom(c);
  if (!audio) return c.json({ error: 'Recording missing or too large.' }, 400);
  sweep(pendingEnrolments, ENROL_TTL_MS);
  let e;
  try {
    e = await embedAudio(audio);
  } catch (err: any) {
    console.warn('[voiceprint] enrol sample failed:', err?.message ?? err);
    return c.json({ error: "Couldn't read that recording. Try again." }, 422);
  }
  if (!e.vector || e.speechSeconds < ENROL_MIN_SPEECH_SECONDS) {
    return c.json({ error: `I heard about ${e.speechSeconds.toFixed(1)} s of speech. Read the whole sentence, at a normal volume, close to the mic.` }, 422);
  }
  const p = pendingEnrolments.get(userId) ?? { vectors: [], at: Date.now() };
  const next = { vectors: [...p.vectors, e.vector].slice(-ENROL_SAMPLES), at: Date.now() };
  pendingEnrolments.set(userId, next);
  return c.json({ ...(await view(userId)), speechSeconds: Math.round(e.speechSeconds * 10) / 10 });
});

/** Save the voiceprint from the enrolment recordings. */
voiceprintApi.post('/enroll/finish', async (c) => {
  const userId = c.get('user').id;
  const p = pendingEnrolments.get(userId);
  if (!p || p.vectors.length < ENROL_SAMPLES) return c.json({ error: `Record ${ENROL_SAMPLES} sentences first.` }, 400);
  const { consistency, threshold, print } = enrolmentStats(p.vectors);
  if (consistency < ENROL_MIN_CONSISTENCY) {
    pendingEnrolments.delete(userId);
    return c.json({ error: "Those recordings don't sound like one voice (background voices, or a different speaker). Start again somewhere quiet." }, 422);
  }
  const t = now();
  await db.prepare(`INSERT INTO voice_profiles(user_id,embedding_enc,model,samples,consistency,threshold,enrolled_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET embedding_enc=excluded.embedding_enc, model=excluded.model, samples=excluded.samples,
      consistency=excluded.consistency, threshold=excluded.threshold, enrolled_at=excluded.enrolled_at, updated_at=excluded.updated_at`)
    .run(userId, encryptKey(JSON.stringify(print)), VOICEPRINT_MODEL_ID, p.vectors.length, consistency, threshold, t, t);
  pendingEnrolments.delete(userId);
  return c.json(await view(userId));
});

/** Drop recordings of an enrolment in progress. */
voiceprintApi.post('/enroll/reset', async (c) => {
  pendingEnrolments.delete(c.get('user').id);
  return c.json(await view(c.get('user').id));
});

/** Try the voiceprint: score a recording without sending anything to a Bot. */
voiceprintApi.post('/test', async (c) => {
  const userId = c.get('user').id;
  const audio = await audioFrom(c);
  if (!audio) return c.json({ error: 'Recording missing or too large.' }, 400);
  const check = await checkVoice(userId, audio, 'dictation');
  return c.json({ status: check.status, reason: check.reason ?? null, score: check.score ?? null, minSeconds: MIN_SPEECH_SECONDS });
});

/** Delete the voiceprint. */
voiceprintApi.delete('/', async (c) => {
  const userId = c.get('user').id;
  pendingEnrolments.delete(userId);
  await db.prepare('DELETE FROM voice_profiles WHERE user_id=?').run(userId);
  return c.json(await view(userId));
});

/**
 * Speaker embeddings: decode any audio to 16 kHz mono with ffmpeg, compute the Kaldi fbank in
 * voiceprint-features.ts, and run the WeSpeaker ResNet34 VoxCeleb model (256-dim embedding) with
 * onnxruntime. The model is loaded once, on first use. Everything runs on this server: voice audio
 * is never sent anywhere else for verification.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fbank, l2normalise, NUM_MEL_BINS, SAMPLE_RATE, selectAndNormalise, speechFrames } from './voiceprint-features.js';

export const VOICEPRINT_MODEL_ID = 'wespeaker-voxceleb-resnet34';
/** Below this much speech the embedding is too noisy to judge: the result is "unknown". */
export const MIN_SPEECH_SECONDS = 2;
/** Longer clips add little and cost CPU: only the first 20 s of speech is used. */
const MAX_SPEECH_FRAMES = 2000;
const MAX_INPUT_SECONDS = 180;

const here = path.dirname(fileURLToPath(import.meta.url));
const modelPath = () => process.env.VOICEPRINT_MODEL ?? path.resolve(here, '../models/voxceleb_resnet34.onnx');
const ffmpegPath = () => process.env.FFMPEG_PATH ?? 'ffmpeg';

type Ort = typeof import('onnxruntime-node');
let session: Promise<{ ort: Ort; s: import('onnxruntime-node').InferenceSession }> | null = null;

export const voiceprintAvailable = () => existsSync(modelPath());

/** One startup line saying whether Voice ID can run, and if not, what the server looked for. */
export function logVoiceprintStatus(): void {
  const file = modelPath();
  if (existsSync(file)) { console.log(`[voiceprint] model found at ${file}`); return; }
  const dir = path.dirname(file);
  let listing = 'folder missing';
  try { listing = existsSync(dir) ? `folder has: ${readdirSync(dir).join(', ') || '(empty)'}` : 'folder missing'; } catch (e: any) { listing = `folder unreadable: ${e?.message ?? e}`; }
  console.warn(`[voiceprint] Voice ID off: no model at ${file} (${listing})`);
}

function loadModel() {
  session ??= (async () => {
    const ort = await import('onnxruntime-node');
    const s = await ort.InferenceSession.create(modelPath(), { intraOpNumThreads: 2, graphOptimizationLevel: 'all' });
    return { ort, s };
  })().catch((e) => { session = null; throw e; });
  return session;
}

export interface RawPcm {
  /** Little-endian signed 16-bit mono samples. */
  pcm: Buffer;
  sampleRate: number;
}

/** Decode a compressed file (webm/ogg/opus, mp3, m4a, wav) or raw PCM to 16 kHz mono floats. */
export function decodeAudio(input: Buffer | RawPcm): Promise<Float32Array> {
  const raw = !Buffer.isBuffer(input);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (raw) args.push('-f', 's16le', '-ar', String(input.sampleRate), '-ac', '1');
  args.push('-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-t', String(MAX_INPUT_SECONDS), '-f', 's16le', '-ac', '1', '-ar', String(SAMPLE_RATE), 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    p.on('error', (e) => reject(new Error(`ffmpeg could not start: ${e.message}`)));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg failed (${code}): ${err.trim().slice(0, 300)}`));
      const buf = Buffer.concat(out);
      const n = Math.floor(buf.length / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(i * 2) / 32768;
      resolve(samples);
    });
    p.stdin.on('error', () => { /* ffmpeg closed early; the close handler reports it */ });
    p.stdin.end(raw ? input.pcm : input);
  });
}

export interface Embedding {
  /** L2-normalised speaker embedding, or null when there was too little speech. */
  vector: number[] | null;
  speechSeconds: number;
}

/** Speaker embedding of 16 kHz mono samples. */
export async function embedSamples(samples: Float32Array): Promise<Embedding> {
  const fb = fbank(samples);
  const keep = speechFrames(fb.logEnergy).slice(0, MAX_SPEECH_FRAMES);
  const speechSeconds = keep.length / 100;
  if (speechSeconds < MIN_SPEECH_SECONDS) return { vector: null, speechSeconds };
  const feats = selectAndNormalise(fb, keep);
  const { ort, s } = await loadModel();
  const out = await s.run({ feats: new ort.Tensor('float32', feats, [1, keep.length, NUM_MEL_BINS]) });
  return { vector: l2normalise(out.embs.data as Float32Array), speechSeconds };
}

export async function embedAudio(input: Buffer | RawPcm): Promise<Embedding> {
  return embedSamples(await decodeAudio(input));
}

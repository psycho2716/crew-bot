/**
 * Speaker-embedding front end: Kaldi-style 80-bin log-mel filterbank, matching what the WeSpeaker
 * ResNet34 model was trained on (torchaudio.compliance.kaldi.fbank with frame_length 25 ms,
 * frame_shift 10 ms, hamming window, dither 0, samples scaled to int16 range), followed by
 * cepstral mean normalisation. Pure functions, no I/O, so they can be tested on their own.
 */

export const SAMPLE_RATE = 16000;
export const NUM_MEL_BINS = 80;
const FRAME_LENGTH = 400; // 25 ms at 16 kHz
const FRAME_SHIFT = 160; // 10 ms at 16 kHz
const FFT_SIZE = 512; // next power of two above 400
const PREEMPHASIS = 0.97;
const LOW_FREQ = 20;
const FLOAT_EPS = 1.1920928955078125e-7;

const melScale = (f: number) => 1127 * Math.log(1 + f / 700);

const HAMMING = Float64Array.from({ length: FRAME_LENGTH }, (_, n) => 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FRAME_LENGTH - 1)));

/** Triangular mel filters over FFT bins 0..FFT_SIZE/2-1 (Kaldi drops the Nyquist bin). */
const MEL_BANKS: Float64Array[] = (() => {
  const binWidth = SAMPLE_RATE / FFT_SIZE;
  const melLow = melScale(LOW_FREQ);
  const melHigh = melScale(SAMPLE_RATE / 2);
  const delta = (melHigh - melLow) / (NUM_MEL_BINS + 1);
  return Array.from({ length: NUM_MEL_BINS }, (_, b) => {
    const left = melLow + b * delta;
    const center = left + delta;
    const right = center + delta;
    const w = new Float64Array(FFT_SIZE / 2);
    for (let i = 0; i < FFT_SIZE / 2; i++) {
      const mel = melScale(i * binWidth);
      const up = (mel - left) / (center - left);
      const down = (right - mel) / (right - center);
      w[i] = Math.max(0, Math.min(up, down));
    }
    return w;
  });
})();

/** In-place iterative radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export interface Fbank {
  /** frames × NUM_MEL_BINS log-mel energies, row-major. */
  feats: Float32Array;
  frames: number;
  /** Log energy of each frame, used to find speech. */
  logEnergy: Float64Array;
}

/** Kaldi fbank of 16 kHz mono samples in [-1, 1]. */
export function fbank(samples: Float32Array): Fbank {
  const frames = samples.length < FRAME_LENGTH ? 0 : 1 + Math.floor((samples.length - FRAME_LENGTH) / FRAME_SHIFT);
  const feats = new Float32Array(frames * NUM_MEL_BINS);
  const logEnergy = new Float64Array(frames);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const frame = new Float64Array(FRAME_LENGTH);
  const power = new Float64Array(FFT_SIZE / 2);
  for (let f = 0; f < frames; f++) {
    const start = f * FRAME_SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME_LENGTH; i++) mean += samples[start + i] * 32768;
    mean /= FRAME_LENGTH;
    let energy = 0;
    for (let i = 0; i < FRAME_LENGTH; i++) {
      frame[i] = samples[start + i] * 32768 - mean;
      energy += frame[i] * frame[i];
    }
    logEnergy[f] = Math.log(Math.max(energy, FLOAT_EPS));
    for (let i = FRAME_LENGTH - 1; i > 0; i--) frame[i] -= PREEMPHASIS * frame[i - 1];
    frame[0] -= PREEMPHASIS * frame[0];
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME_LENGTH; i++) re[i] = frame[i] * HAMMING[i];
    fft(re, im);
    for (let i = 0; i < FFT_SIZE / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
    for (let b = 0; b < NUM_MEL_BINS; b++) {
      const w = MEL_BANKS[b];
      let e = 0;
      for (let i = 0; i < FFT_SIZE / 2; i++) e += w[i] * power[i];
      feats[f * NUM_MEL_BINS + b] = Math.log(Math.max(e, FLOAT_EPS));
    }
  }
  return { feats, frames, logEnergy };
}

/**
 * Indices of frames that hold speech: louder than a fixed floor and within 40 dB of the loudest
 * frame. Long pauses carry no speaker information and pull the embedding toward the room noise.
 */
export function speechFrames(logEnergy: Float64Array): number[] {
  if (!logEnergy.length) return [];
  let peak = -Infinity;
  for (const e of logEnergy) peak = Math.max(peak, e);
  const ABS_FLOOR = Math.log(FRAME_LENGTH * 100 * 100); // about -50 dBFS RMS
  const REL_FLOOR = peak - 9.2; // 40 dB below the peak (ln(10^4))
  const floor = Math.max(ABS_FLOOR, REL_FLOOR);
  const out: number[] = [];
  logEnergy.forEach((e, i) => { if (e >= floor) out.push(i); });
  return out;
}

/** Keep the given frames and subtract each bin's mean over them (CMN). */
export function selectAndNormalise(fb: Fbank, keep: number[]): Float32Array {
  const out = new Float32Array(keep.length * NUM_MEL_BINS);
  const mean = new Float64Array(NUM_MEL_BINS);
  keep.forEach((f, r) => {
    for (let b = 0; b < NUM_MEL_BINS; b++) {
      const v = fb.feats[f * NUM_MEL_BINS + b];
      out[r * NUM_MEL_BINS + b] = v;
      mean[b] += v;
    }
  });
  if (keep.length) for (let b = 0; b < NUM_MEL_BINS; b++) mean[b] /= keep.length;
  for (let r = 0; r < keep.length; r++) for (let b = 0; b < NUM_MEL_BINS; b++) out[r * NUM_MEL_BINS + b] -= mean[b];
  return out;
}

export function l2normalise(v: ArrayLike<number>): number[] {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  return Array.from(v, (x) => x / n);
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Mean of L2-normalised embeddings, normalised again. */
export function centroid(embs: number[][]): number[] {
  if (!embs.length) return [];
  const sum = new Array(embs[0].length).fill(0);
  for (const e of embs) l2normalise(e).forEach((x, i) => { sum[i] += x; });
  return l2normalise(sum);
}

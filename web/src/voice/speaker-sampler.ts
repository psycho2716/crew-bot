// Voice ID on calls: cut the caller's mic audio into utterances and send each one to the server,
// which checks it against the account owner's voiceprint. Only the server's verdict counts; this
// file just chooses which audio to send. Audio played by the Bot is skipped (no echo scoring).
import { pcmToBase64 } from './audio';

const FRAME_RMS_SPEECH = 0.02; // about -34 dBFS: louder than a quiet room through noise suppression
const END_SILENCE_MS = 700;
const MIN_VOICED_MS = 2000;
const MAX_UTTERANCE_MS = 12_000;

export class SpeakerSampler {
  private chunks: Int16Array[] = [];
  private totalMs = 0;
  private voicedMs = 0;
  private silentMs = 0;
  private stopped = false;
  private inFlight = false;

  constructor(
    private rate: number,
    private send: (pcmBase64: string, rate: number) => Promise<{ skipped?: boolean } | void>,
    /** True while the Bot is talking or the mic is muted: those frames are dropped. */
    private paused: () => boolean,
  ) {}

  push(pcm: Int16Array) {
    if (this.stopped) return;
    if (this.paused()) { this.reset(); return; }
    const ms = (pcm.length / this.rate) * 1000;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += (pcm[i] / 32768) ** 2;
    const speech = Math.sqrt(sum / Math.max(1, pcm.length)) > FRAME_RMS_SPEECH;
    if (!this.chunks.length && !speech) return; // wait for speech to start
    this.chunks.push(pcm);
    this.totalMs += ms;
    if (speech) { this.voicedMs += ms; this.silentMs = 0; } else this.silentMs += ms;
    if (this.silentMs >= END_SILENCE_MS || this.totalMs >= MAX_UTTERANCE_MS) this.flush();
  }

  stop() { this.stopped = true; this.reset(); }

  private reset() { this.chunks = []; this.totalMs = this.voicedMs = this.silentMs = 0; }

  private flush() {
    const enough = this.voicedMs >= MIN_VOICED_MS;
    const chunks = this.chunks;
    this.reset();
    // One check at a time: a slow server must not pile up uploads.
    if (!enough || this.inFlight) return;
    const all = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    this.inFlight = true;
    this.send(pcmToBase64(all), this.rate)
      .then((r) => { if (r && r.skipped) this.stop(); }) // not the primary Bot, or no voiceprint
      .catch(() => { /* a failed check leaves the server's earlier verdict */ })
      .finally(() => { this.inFlight = false; });
  }
}

// Voice messages as text. Claude cannot listen to audio, so a voice message (also a video message, or an
// audio file) is turned into text by one of two methods, tried in the order TG_TRANSCRIBE lists them:
//
//   telegram  messages.transcribeAudio: Telegram's own speech recognition. Unlimited with Telegram Premium,
//             a few free tries a week without it. The text is visible only to this account.
//             CAUTION (checked live 2026-12-15): Telegram marks the voice message as LISTENED when it transcribes
//             it. So this method is used only for messages already listened to (mediaUnread not set); a new one
//             goes to whisper, and stays unlistened.
//   whisper   the file is downloaded (upload.getFile) and sent to the local whisper.cpp container
//             (deploy/whisper), which has no internet access. Nothing leaves the server.
//
// Recognition can take longer than a tool call may wait (minutes for a long voice message on this CPU), so
// every message becomes a job: the call waits up to WAIT_MS, then answers "pending, ask again in N s" while
// the job goes on. Finished texts are kept in memory for a day, so asking again is free.

import { downloadMedia, type MediaInvoker } from './media.js';

type AnyObj = Record<string, any>;
const tl = (o: unknown): string => (o && typeof o === 'object' && typeof (o as AnyObj)._ === 'string' ? (o as AnyObj)._ : '');

export type VoiceMethod = 'telegram' | 'whisper';
export const VOICE_METHODS: readonly VoiceMethod[] = ['telegram', 'whisper'];

export interface VoiceConfig {
  methods: VoiceMethod[];
  whisperUrl: string;
  /** Longer recordings are refused for whisper (CPU time); Telegram's own recognition has its own limits. */
  maxSeconds: number;
  /** File size cap for the whisper download. */
  maxBytes: number;
}

/** What kind of recording a message carries, or why it has none. */
export function describeVoice(message: AnyObj): { kind: string; duration: number; size: number; doc: AnyObj } | string {
  const media = message.media as AnyObj | undefined;
  if (tl(media) !== 'messageMediaDocument' || tl(media!.document) !== 'document') return 'this message has no voice or audio';
  const doc = media!.document as AnyObj;
  const attrs = (doc.attributes ?? []) as AnyObj[];
  const audio = attrs.find((a) => tl(a) === 'documentAttributeAudio');
  const video = attrs.find((a) => tl(a) === 'documentAttributeVideo');
  const size = Number(String(doc.size ?? 0)) || 0;
  if (audio?.voice) return { kind: 'voice message', duration: Math.round(audio.duration ?? 0), size, doc };
  if (video?.roundMessage) return { kind: 'video message', duration: Math.round(video.duration ?? 0), size, doc };
  if (audio) return { kind: 'audio file', duration: Math.round(audio.duration ?? 0), size, doc };
  if (video) return { kind: 'video', duration: Math.round(video.duration ?? 0), size, doc };
  return 'this message has no voice or audio';
}

export interface VoiceResult {
  status: 'done' | 'pending' | 'failed';
  text?: string;
  method?: VoiceMethod;
  /** pending: ask again after about this many seconds. */
  retry_after_sec?: number;
  error?: string;
  /** Telegram's free tries left this week (accounts without Premium). */
  telegram_trials_left?: number;
}

interface Job {
  result: VoiceResult;
  done: Promise<void>;
  finishedAt?: number;
  startedAt: number;
  estimateSec: number;
}

const WAIT_MS = 25_000;
const KEEP_MS = 24 * 3600_000;
const MAX_JOBS = 300;
const TELEGRAM_POLL_MS = 2_000;
const TELEGRAM_MAX_MS = 180_000;
/** whisper.cpp on this host (small model, 2 old cores): roughly this many seconds of work per second of audio. */
const WHISPER_SEC_PER_AUDIO_SEC = 1.2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (err: unknown) => String((err as { text?: string })?.text ?? (err as Error)?.message ?? err);

export class VoiceTranscriber {
  private readonly jobs = new Map<string, Job>();
  /** whisper.cpp works on one file at a time; queue here so timeouts count only our own turn. */
  private whisperQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly tg: MediaInvoker,
    private readonly cfg: VoiceConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get enabled(): boolean {
    return this.cfg.methods.length > 0;
  }

  /** Start (or look up) the job for this message and wait for it up to WAIT_MS. */
  async transcribe(chatId: string, inputPeer: AnyObj, message: AnyObj, waitMs = WAIT_MS): Promise<VoiceResult> {
    if (!this.enabled) return { status: 'failed', error: 'voice transcription is turned off on this server (TG_TRANSCRIBE)' };
    const voice = describeVoice(message);
    if (typeof voice === 'string') return { status: 'failed', error: voice };
    this.prune();
    const key = `${chatId}:${message.id}`;
    let job = this.jobs.get(key);
    if (!job || job.result.status === 'failed') {
      const estimateSec = Math.ceil(10 + voice.duration * WHISPER_SEC_PER_AUDIO_SEC);
      const fresh: Job = { result: { status: 'pending' }, startedAt: Date.now(), estimateSec, done: Promise.resolve() };
      fresh.done = this.run(fresh, inputPeer, message, voice).finally(() => {
        fresh.finishedAt = Date.now();
      });
      this.jobs.set(key, fresh);
      job = fresh;
    }
    if (job.result.status === 'pending') await Promise.race([job.done, sleep(waitMs)]);
    if (job.result.status !== 'pending') return job.result;
    const left = Math.max(5, Math.round(job.estimateSec - (Date.now() - job.startedAt) / 1000));
    return { status: 'pending', method: job.result.method, retry_after_sec: left };
  }

  private async run(job: Job, inputPeer: AnyObj, message: AnyObj, voice: Exclude<ReturnType<typeof describeVoice>, string>) {
    const errors: string[] = [];
    for (const method of this.cfg.methods) {
      job.result = { status: 'pending', method };
      try {
        job.result =
          method === 'telegram'
            ? await this.viaTelegram(inputPeer, message, voice.kind)
            : await this.inWhisperQueue(() => this.viaWhisper(voice));
        return;
      } catch (err) {
        errors.push(`${method}: ${errText(err)}`);
      }
    }
    job.result = { status: 'failed', error: errors.join('; ') };
  }

  /** messages.transcribeAudio, asked again every 2 s while Telegram says "pending" (updates are off). */
  private async viaTelegram(inputPeer: AnyObj, message: AnyObj, kind: string): Promise<VoiceResult> {
    if (kind !== 'voice message' && kind !== 'video message') throw new Error(`Telegram transcribes only voice and video messages, not a ${kind}`);
    // Telegram would mark it as listened: never for a message the owner has not listened to yet.
    if (message.mediaUnread) throw new Error('not listened to yet, and Telegram would mark it as listened');
    const started = Date.now();
    for (;;) {
      const res = (await this.tg.invoke({ _: 'messages.transcribeAudio', peer: inputPeer, msgId: message.id })) as AnyObj;
      if (tl(res) !== 'messages.transcribedAudio') throw new Error(`unexpected answer ${tl(res)}`);
      const trials = typeof res.trialRemainsNum === 'number' ? { telegram_trials_left: res.trialRemainsNum as number } : {};
      if (!res.pending) {
        const text = String(res.text ?? '').trim();
        if (!text) throw new Error('Telegram returned an empty transcription');
        return { status: 'done', method: 'telegram', text, ...trials };
      }
      if (Date.now() - started > TELEGRAM_MAX_MS) throw new Error('Telegram did not finish the transcription in 3 minutes');
      await sleep(TELEGRAM_POLL_MS);
    }
  }

  private inWhisperQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.whisperQueue.then(fn, fn);
    this.whisperQueue = run.catch(() => undefined);
    return run;
  }

  /** Download the recording and post it to whisper.cpp's /inference (it converts OGG/MP4 with ffmpeg). */
  private async viaWhisper(voice: Exclude<ReturnType<typeof describeVoice>, string>): Promise<VoiceResult> {
    if (voice.duration > this.cfg.maxSeconds) {
      throw new Error(`the recording is ${voice.duration}s long, local recognition takes at most ${this.cfg.maxSeconds}s`);
    }
    if (voice.size > this.cfg.maxBytes) throw new Error(`the file is too large (${Math.round(voice.size / 1048576)} MB)`);
    const d = voice.doc;
    const bytes = await downloadMedia(
      this.tg,
      {
        shows: voice.kind,
        dcId: Number(d.dcId),
        size: voice.size,
        location: { _: 'inputDocumentFileLocation', id: d.id, accessHash: d.accessHash, fileReference: d.fileReference, thumbSize: '' },
      },
      this.cfg.maxBytes,
    );
    const form = new FormData();
    const mime = String(d.mimeType || 'application/octet-stream');
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), mime.startsWith('video/') ? 'voice.mp4' : 'voice.ogg');
    form.append('response_format', 'json');
    form.append('temperature', '0');
    const timeoutMs = (60 + voice.duration * WHISPER_SEC_PER_AUDIO_SEC * 3) * 1000;
    const res = await this.fetchImpl(`${this.cfg.whisperUrl.replace(/\/+$/, '')}/inference`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`whisper answered HTTP ${res.status}`);
    const body = (await res.json()) as { text?: string; error?: string };
    if (body.error) throw new Error(`whisper: ${body.error}`);
    const text = String(body.text ?? '').replace(/\s+\n/g, '\n').trim();
    if (!text) throw new Error('whisper returned no text (silence?)');
    return { status: 'done', method: 'whisper', text };
  }

  private prune() {
    const now = Date.now();
    for (const [k, j] of this.jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) this.jobs.delete(k);
    while (this.jobs.size > MAX_JOBS) this.jobs.delete(this.jobs.keys().next().value!);
  }
}

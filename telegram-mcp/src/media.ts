// What of a message's media can be shown to Claude as a picture, and downloading it.
//
// Claude sees images, not video or audio. So:
//   photo (also a link preview's photo)      -> the photo, in the largest stored size up to ~1280 px
//   image sent as a file (jpg/png/webp/...)  -> the file itself (up to maxMediaBytes), resized later
//   video, GIF, video message, other files   -> the preview frame Telegram keeps for them (thumbs)
//   voice, audio, sticker without thumb ...  -> nothing to show, only a description
//
// Downloading is upload.getFile in 512 KB parts, on the DC that stores the file. A file in another DC
// needs mtcute's auth.exportAuthorization/importAuthorization; both are on the guard's allowlist only for that.

type AnyObj = Record<string, any>;

/** Minimal client surface: one raw TL request, optionally on another DC / connection pool. */
export interface MediaInvoker {
  invoke(request: AnyObj, opts?: { dcId?: number; kind?: 'main' | 'download' | 'downloadSmall' }): Promise<unknown>;
}

export interface MediaPlan {
  /** What the picture is, for Claude: "photo", "preview frame of a video (12s)", ... */
  shows: string;
  location: AnyObj;
  dcId: number;
  /** Expected size in bytes if known (0 = unknown). */
  size: number;
}

const tl = (o: unknown): string => (o && typeof o === 'object' && typeof (o as AnyObj)._ === 'string' ? (o as AnyObj)._ : '');

/** Photo sizes worth sending, best first: 'y' 1280 px, 'x' 800 px, then whatever is largest up to 1600 px. */
const PHOTO_EDGE_MAX = 1600;

/** Largest downloadable size with both edges <= PHOTO_EDGE_MAX (else the smallest one above it). */
export function pickPhotoSize(sizes: AnyObj[] | undefined): { type: string; size: number } | undefined {
  const usable = (sizes ?? [])
    .filter((s) => tl(s) === 'photoSize' || tl(s) === 'photoSizeProgressive')
    .map((s) => ({
      type: String(s.type),
      edge: Math.max(Number(s.w) || 0, Number(s.h) || 0),
      size: tl(s) === 'photoSize' ? Number(s.size) || 0 : Math.max(0, ...((s.sizes ?? []) as number[])),
    }));
  if (!usable.length) return undefined;
  const fitting = usable.filter((s) => s.edge <= PHOTO_EDGE_MAX).sort((a, b) => b.edge - a.edge);
  const best = fitting[0] ?? usable.sort((a, b) => a.edge - b.edge)[0]!;
  return { type: best.type, size: best.size };
}

const IMAGE_MIME = /^image\/(jpeg|png|webp|gif|bmp|tiff|avif|heif)$/i;

function photoPlan(photo: AnyObj | undefined, shows: string): MediaPlan | string {
  if (tl(photo) !== 'photo') return 'the photo is no longer available';
  const best = pickPhotoSize(photo!.sizes);
  if (!best) return 'the photo has no downloadable size';
  return {
    shows,
    dcId: Number(photo!.dcId),
    size: best.size,
    location: {
      _: 'inputPhotoFileLocation',
      id: photo!.id,
      accessHash: photo!.accessHash,
      fileReference: photo!.fileReference,
      thumbSize: best.type,
    },
  };
}

/**
 * Decide what to download for a message, or say why there is nothing to show.
 * Returns a plan, or a string explaining the absence (shown to Claude as is).
 */
export function planMedia(message: AnyObj, maxBytes: number): MediaPlan | string {
  const media = message.media as AnyObj | undefined;
  switch (tl(media)) {
    case '':
    case 'messageMediaEmpty':
      return 'this message has no media';
    case 'messageMediaPhoto':
      return photoPlan(media!.photo, 'photo');
    case 'messageMediaWebPage': {
      const page = media!.webpage as AnyObj | undefined;
      if (tl(page?.photo) === 'photo') return photoPlan(page!.photo, 'picture of the link preview');
      return 'the link preview has no picture';
    }
    case 'messageMediaDocument':
      break;
    case 'messageMediaUnsupported':
      return 'Telegram did not send this media to this server (feature too new); open it in the Telegram app';
    default:
      return `${tl(media).replace(/^messageMedia/, '').toLowerCase()} media has no picture`;
  }

  const doc = media!.document as AnyObj | undefined;
  if (tl(doc) !== 'document') return 'the file is no longer available';
  const attrs = (doc!.attributes ?? []) as AnyObj[];
  const has = (name: string) => attrs.find((a) => tl(a) === name);
  const audio = has('documentAttributeAudio');
  const video = has('documentAttributeVideo');
  const size = Number(String(doc!.size ?? 0)) || 0;
  const base = { id: doc!.id, accessHash: doc!.accessHash, fileReference: doc!.fileReference };
  const dcId = Number(doc!.dcId);

  if (audio && !video) return audio.voice ? 'a voice message is audio: it cannot be shown as a picture' : 'audio cannot be shown as a picture';

  // An image sent "as a file": the file itself, if it is not huge.
  const mime = String(doc!.mimeType ?? '');
  if (IMAGE_MIME.test(mime) && !has('documentAttributeSticker') && !has('documentAttributeAnimated') && size > 0 && size <= maxBytes) {
    return { shows: `image file (${mime})`, dcId, size, location: { _: 'inputDocumentFileLocation', ...base, thumbSize: '' } };
  }

  // Everything else: the preview frame, if Telegram has one.
  const thumb = pickPhotoSize(doc!.thumbs);
  if (!thumb) {
    if (IMAGE_MIME.test(mime) && size > maxBytes) return `the image file is too large to download (${Math.round(size / 1048576)} MB)`;
    return 'this file has no preview picture';
  }
  let shows = 'preview picture of a file';
  if (video?.roundMessage) shows = `preview frame of a video message (${Math.round(video.duration)}s)`;
  else if (has('documentAttributeAnimated')) shows = 'preview frame of a GIF';
  else if (video) shows = `preview frame of a video (${Math.round(video.duration)}s); the video itself cannot be shown`;
  else if (has('documentAttributeSticker')) shows = 'sticker preview';
  else if (IMAGE_MIME.test(mime)) shows = `small preview of an image file too large to download (${Math.round(size / 1048576)} MB)`;
  return { shows, dcId, size: thumb.size, location: { _: 'inputDocumentFileLocation', ...base, thumbSize: thumb.type } };
}

/** Part size: Telegram wants a divisor of 1 MB, a multiple of 4 KB, and offsets that are multiples of it. */
export const PART = 512 * 1024;
const SMALL_FILE = 128 * 1024;

/** Download a planned file. Follows FILE_MIGRATE_X. Stops at maxBytes (throws: never returns a cut image). */
export async function downloadMedia(tg: MediaInvoker, plan: MediaPlan, maxBytes: number): Promise<Buffer> {
  let dcId = plan.dcId || undefined;
  const kind = plan.size > 0 && plan.size <= SMALL_FILE ? 'downloadSmall' : 'download';
  const parts: Uint8Array[] = [];
  let total = 0;
  let migrations = 0;
  for (let offset = 0; ; offset += PART) {
    let res: AnyObj;
    try {
      res = (await tg.invoke({ _: 'upload.getFile', location: plan.location, offset, limit: PART }, { dcId, kind })) as AnyObj;
    } catch (err) {
      const m = /^FILE_MIGRATE_(\d+)$/.exec(String((err as { text?: string })?.text ?? ''));
      if (m && migrations++ < 2) {
        dcId = Number(m[1]);
        offset -= PART; // same part again, on the right DC
        continue;
      }
      throw err;
    }
    if (tl(res) !== 'upload.file') throw new Error(`Telegram sent ${tl(res) || 'an unexpected answer'} instead of the file`);
    const bytes = res.bytes as Uint8Array;
    total += bytes.length;
    if (total > maxBytes) throw new Error(`file is larger than the ${Math.round(maxBytes / 1048576)} MB limit`);
    parts.push(bytes);
    if (bytes.length < PART) break;
  }
  if (!total) throw new Error('Telegram returned an empty file');
  return Buffer.concat(parts);
}

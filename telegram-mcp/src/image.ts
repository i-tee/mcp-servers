// Turn downloaded image bytes into something Claude can look at: JPEG or PNG, longest edge <= 1568 px
// (Claude scales larger images down anyway), small enough for a tool result.
//
// Every image is decoded and re-encoded, never passed through: that drops EXIF (GPS, camera, author)
// and anything appended to the file, and a file that is not really an image fails here.
// (The same file exists in yandex-mail-mcp/src/image.ts; keep them in sync.)

import sharp from 'sharp';

sharp.cache(false); // one image at a time, nothing kept in memory between calls
sharp.concurrency(1);

export const MAX_EDGE = 1568;
/** Encoded size cap. Base64 adds a third, so ~1.3 MB in the tool result. */
const MAX_OUT_BYTES = 1_000_000;
/** Decompression-bomb guard: 40 megapixels is a 7700x5200 photo. */
const MAX_INPUT_PIXELS = 40_000_000;
const FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif', 'avif', 'bmp']);

export interface ClaudeImage {
  data: string; // base64
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  /** Original pixel size, for the description. */
  original: { width: number; height: number; format: string };
}

export async function toClaudeImage(input: Uint8Array): Promise<ClaudeImage> {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw new Error('not a readable image');
  }
  const format = String(meta.format ?? '');
  if (!FORMATS.has(format)) throw new Error(`unsupported image format: ${format || 'unknown'}`);
  const original = { width: meta.width ?? 0, height: meta.height ?? 0, format };

  const base = () =>
    sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, animated: false }) // animated GIF/WebP: first frame
      .rotate() // apply EXIF orientation before it is dropped
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true });

  // Screenshots and drawings with transparency stay PNG if that is small enough; photos become JPEG.
  if (meta.hasAlpha || format === 'png') {
    const { data, info } = await base().png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    if (data.length <= MAX_OUT_BYTES) return { data: data.toString('base64'), mimeType: 'image/png', width: info.width, height: info.height, original };
  }
  for (const [edge, quality] of [[MAX_EDGE, 85], [MAX_EDGE, 70], [1024, 70], [768, 60]] as const) {
    const { data, info } = await base()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= MAX_OUT_BYTES) return { data: data.toString('base64'), mimeType: 'image/jpeg', width: info.width, height: info.height, original };
  }
  throw new Error('image is too large even after resizing');
}

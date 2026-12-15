// get_media: what is shown for which media, downloading in parts across DCs, only from whitelisted chats,
// and the image conversion (resize, EXIF dropped, non-images refused).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createFakeTelegram, WHITELIST, PHOTO, THUMB } from './fake-telegram.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TelegramReader } = await import(path.join(root, 'dist/telegram.js'));
const { planMedia, pickPhotoSize, PART } = await import(path.join(root, 'dist/media.js'));
const { toClaudeImage, MAX_EDGE } = await import(path.join(root, 'dist/image.js'));
const { parseAllowedChats } = await import(path.join(root, 'dist/config.js'));

const limits = { maxMessages: 100, maxTextChars: 4000, floodSleepMaxSec: 10, maxDialogScan: 1000, maxSearchChats: 30 };
const make = () => {
  const fake = createFakeTelegram();
  return { fake, reader: new TelegramReader(fake, parseAllowedChats(WHITELIST.join(',')), limits) };
};

test('photo size: the largest up to 1600 px, progressive sizes count', () => {
  const sizes = [
    { _: 'photoStrippedSize', type: 'i' },
    { _: 'photoSize', type: 'x', w: 800, h: 600, size: 50 },
    { _: 'photoSizeProgressive', type: 'y', w: 1280, h: 960, sizes: [1, 2, 300] },
    { _: 'photoSize', type: 'w', w: 2560, h: 1920, size: 900 },
  ];
  assert.deepEqual(pickPhotoSize(sizes), { type: 'y', size: 300 });
  assert.deepEqual(pickPhotoSize([sizes[3]]), { type: 'w', size: 900 }, 'only a big one: take it, it is resized later');
  assert.equal(pickPhotoSize([sizes[0]]), undefined, 'stripped previews are not downloadable');
});

test('plan: photo, link preview, image file, video frame, and plain "no" for audio', () => {
  const L = (n) => ({ low: n, high: 0, toString: () => String(n) });
  const doc = (mimeType, size, attributes, thumbs) => ({
    _: 'messageMediaDocument',
    document: { _: 'document', id: 1, accessHash: 2, fileReference: new Uint8Array(1), mimeType, size: L(size), dcId: 2, attributes, thumbs },
  });
  const thumbs = [{ _: 'photoSize', type: 'm', w: 320, h: 240, size: 5000 }];
  const photo = { _: 'photo', id: 1, accessHash: 2, fileReference: new Uint8Array(1), dcId: 3, sizes: [{ _: 'photoSize', type: 'x', w: 800, h: 600, size: 50 }] };

  const p = planMedia({ media: { _: 'messageMediaPhoto', photo } }, 1e7);
  assert.equal(p.shows, 'photo');
  assert.equal(p.dcId, 3);
  assert.deepEqual([p.location._, p.location.thumbSize], ['inputPhotoFileLocation', 'x']);

  assert.equal(planMedia({ media: { _: 'messageMediaWebPage', webpage: { _: 'webPage', photo } } }, 1e7).shows, 'picture of the link preview');
  assert.match(planMedia({ media: { _: 'messageMediaWebPage', webpage: { _: 'webPage' } } }, 1e7), /no picture/);

  const png = planMedia({ media: doc('image/png', 3_000_000, [{ _: 'documentAttributeFilename', fileName: 'a.png' }], thumbs) }, 1e7);
  assert.equal(png.location.thumbSize, '', 'an image file is downloaded whole');
  const huge = planMedia({ media: doc('image/png', 30_000_000, [], thumbs) }, 1e7);
  assert.equal(huge.location.thumbSize, 'm', 'too big: its preview instead');
  assert.match(huge.shows, /too large/);

  const video = planMedia({ media: doc('video/mp4', 9e7, [{ _: 'documentAttributeVideo', duration: 61.6, w: 1, h: 1 }], thumbs) }, 1e7);
  assert.match(video.shows, /^preview frame of a video \(62s\)/);
  assert.equal(video.location.thumbSize, 'm');
  const round = planMedia({ media: doc('video/mp4', 1e6, [{ _: 'documentAttributeVideo', roundMessage: true, duration: 9, w: 1, h: 1 }], thumbs) }, 1e7);
  assert.match(round.shows, /video message \(9s\)/);
  const gif = planMedia({ media: doc('video/mp4', 1e6, [{ _: 'documentAttributeAnimated' }, { _: 'documentAttributeVideo', duration: 2, w: 1, h: 1 }], thumbs) }, 1e7);
  assert.match(gif.shows, /GIF/);

  assert.match(planMedia({ media: doc('audio/ogg', 9000, [{ _: 'documentAttributeAudio', voice: true, duration: 3 }]) }, 1e7), /voice message is audio/);
  assert.match(planMedia({ media: doc('application/pdf', 9000, []) }, 1e7), /no preview picture/);
  assert.match(planMedia({ message: 'x' }, 1e7), /no media/);
  assert.match(planMedia({ media: { _: 'messageMediaGeo' } }, 1e7), /geo media has no picture/);
  assert.match(planMedia({ media: { _: 'messageMediaUnsupported' } }, 1e7), /open it in the Telegram app/);
});

test('get_media: photo downloaded in parts from the DC Telegram points to, read-only calls only', async () => {
  const { reader, fake } = make();
  const { info, bytes } = await reader.getMedia({ chat: 'me', messageId: 50 });
  assert.deepEqual(Buffer.compare(bytes, PHOTO), 0, 'the whole file, parts glued in order');
  assert.ok(PHOTO.length > PART, `fixture spans several parts (${PHOTO.length} bytes)`);
  assert.equal(info.picture, 'photo');
  assert.equal(info.caption, 'скрин схемы');
  assert.equal(info.chat.id, '111');
  const gets = fake.calls.filter((c) => c.startsWith('upload.GetFile'));
  assert.equal(gets[0], 'upload.GetFile@4/download', 'first asked where the photo says it is');
  assert.ok(gets.slice(1).every((c) => c === 'upload.GetFile@2/download'), 'then followed FILE_MIGRATE_2');
  assert.equal(gets.length, 1 + Math.ceil(PHOTO.length / PART) + (PHOTO.length % PART === 0 ? 1 : 0));
  assert.ok(fake.calls.includes('messages.GetHistory'));
  assert.ok(!fake.calls.some((c) => /Read|Send|Forward/.test(c)));
});

test('get_media: video gives its preview frame, voice gives a plain "none"', async () => {
  const { reader, fake } = make();
  const v = await reader.getMedia({ chat: 'me', messageId: 51 });
  assert.equal(Buffer.compare(v.bytes, THUMB), 0);
  assert.match(v.info.picture, /^preview frame of a video \(42s\)/);
  assert.match(v.info.media, /^video 42s/);
  assert.ok(fake.calls.includes('upload.GetFile@2/downloadSmall'), 'small file -> small-download pool');

  const voice = await reader.getMedia({ chat: 'me', messageId: 52 });
  assert.equal(voice.bytes, undefined);
  assert.match(voice.info.picture, /^none: a voice message is audio/);
  const text = await reader.getMedia({ chat: 'me', messageId: 49 });
  assert.match(text.info.picture, /^none: this message has no media/);
  await assert.rejects(reader.getMedia({ chat: 'me', messageId: 48 }), /No message 48/);
});

test('get_media: chats outside the whitelist are refused before any download', async () => {
  const { reader, fake } = make();
  await assert.rejects(reader.getMedia({ chat: '444', messageId: 1 }), /not in the whitelist/);
  assert.ok(!fake.calls.some((c) => c.startsWith('upload.') || c === 'messages.GetHistory'));
});

test('image conversion: resized to 1568 px, EXIF dropped, transparency kept, junk refused', async () => {
  const photo = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#a0c0e0' } })
    .withMetadata({ orientation: 6, exif: { IFD0: { Artist: 'someone', Copyright: 'x' } } })
    .jpeg()
    .toBuffer();
  const out = await toClaudeImage(photo);
  assert.equal(out.mimeType, 'image/jpeg');
  // orientation 6 = rotated 90°: auto-rotated first, so 3000x4000 -> 1176x1568
  assert.deepEqual([out.width, out.height], [1176, MAX_EDGE]);
  assert.deepEqual(out.original, { width: 4000, height: 3000, format: 'jpeg' });
  const back = await sharp(Buffer.from(out.data, 'base64')).metadata();
  assert.equal(back.exif, undefined, 'EXIF (GPS, author) is not passed on');

  const noisy = await toClaudeImage(PHOTO); // noise compresses badly: quality/size steps down until it fits
  assert.ok(Buffer.from(noisy.data, 'base64').length <= 1_000_000);
  assert.ok(Math.max(noisy.width, noisy.height) <= MAX_EDGE);

  const png = await sharp({ create: { width: 300, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
  const p = await toClaudeImage(png);
  assert.deepEqual([p.mimeType, p.width, p.height], ['image/png', 300, 200], 'small images are not enlarged');

  await assert.rejects(toClaudeImage(Buffer.from('definitely not an image')), /not a readable image/);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  await assert.rejects(toClaudeImage(svg), /unsupported image format: svg/);
});

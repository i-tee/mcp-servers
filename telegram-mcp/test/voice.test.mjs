// get_voice_text: Telegram's own recognition (with "pending"), the local whisper fallback, background jobs,
// limits, and that only allowed chats and allowed requests are involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeTelegram, WHITELIST, VOICE_OGG } from './fake-telegram.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TelegramReader } = await import(path.join(root, 'dist/telegram.js'));
const { VoiceTranscriber, describeVoice } = await import(path.join(root, 'dist/voice.js'));
const { parseAllowedChats, parseVoiceMethods } = await import(path.join(root, 'dist/config.js'));

const limits = { maxMessages: 100, maxTextChars: 4000, floodSleepMaxSec: 10, maxDialogScan: 1000, maxSearchChats: 30 };

/** A fake whisper.cpp /inference endpoint: records what it got, answers after `delayMs`. */
function fakeWhisper({ delayMs = 0, text = 'Текст от whisper.', status = 200 } = {}) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const file = init.body.get('file');
    seen.push({ url, name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()), format: init.body.get('response_format') });
    await new Promise((r) => setTimeout(r, delayMs));
    return new Response(JSON.stringify({ text }), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, seen };
}

function make(methods, whisper = fakeWhisper(), extra = {}) {
  const fake = createFakeTelegram();
  const voice = new VoiceTranscriber(
    fake,
    { methods, whisperUrl: 'http://whisper:8080/', maxSeconds: 900, maxBytes: 25 * 1048576, ...extra },
    whisper.fetchImpl,
  );
  const reader = new TelegramReader(fake, parseAllowedChats(WHITELIST.join(',')), limits, {}, voice);
  return { fake, reader, whisper };
}

test('TG_TRANSCRIBE parsing', () => {
  assert.deepEqual(parseVoiceMethods(''), []);
  assert.deepEqual(parseVoiceMethods(' Telegram , whisper,telegram'), ['telegram', 'whisper']);
  assert.throws(() => parseVoiceMethods('openai'), /unknown method "openai"/);
});

test('telegram: waits through "pending" and returns the final text', async () => {
  const { reader, fake } = make(['telegram']);
  const r = await reader.getVoiceText({ chat: 'me', messageId: 52 });
  assert.equal(r.status, 'done');
  assert.equal(r.method, 'telegram');
  assert.equal(r.text, 'Привет, это голосовое для теста.');
  assert.deepEqual([r.recording, r.duration_sec], ['voice message', 7]);
  assert.equal(fake.calls.filter((c) => c === 'messages.TranscribeAudio:52').length, 2);
  assert.ok(!fake.calls.some((c) => /ReadMessageContents|ReadHistory/.test(c)), 'nothing is marked as listened or read');

  // Cached: asking again sends nothing to Telegram.
  const n = fake.calls.length;
  assert.equal((await reader.getVoiceText({ chat: 'me', messageId: 52 })).text, r.text);
  assert.equal(fake.calls.filter((c) => c.startsWith('messages.TranscribeAudio')).length, 2);
  assert.ok(fake.calls.length - n <= 1, 'only the message itself is read again');
});

test('telegram is never used for a voice message not listened to yet (it would mark it listened)', async () => {
  const fake = createFakeTelegram();
  const whisper = fakeWhisper();
  const voice = new VoiceTranscriber(fake, { methods: ['telegram', 'whisper'], whisperUrl: 'http://w', maxSeconds: 900, maxBytes: 1e7 }, whisper.fetchImpl);
  const chat = { id: '111', inputPeer: { _: 'inputPeerSelf' } };
  const msg = { id: 52, mediaUnread: true, media: { _: 'messageMediaDocument', document: { _: 'document', id: 70, accessHash: 71, fileReference: new Uint8Array(1), mimeType: 'audio/ogg', size: 9000, dcId: 2, attributes: [{ _: 'documentAttributeAudio', voice: true, duration: 7 }] } } };
  const r = await voice.transcribe(chat.id, chat.inputPeer, msg);
  assert.equal(r.status, 'done');
  assert.equal(r.method, 'whisper');
  assert.ok(!fake.calls.some((c) => c.startsWith('messages.TranscribeAudio')), 'transcribeAudio was not sent');

  const only = new VoiceTranscriber(fake, { methods: ['telegram'], whisperUrl: 'http://w', maxSeconds: 900, maxBytes: 1e7 }, whisper.fetchImpl);
  const f = await only.transcribe(chat.id, chat.inputPeer, { ...msg, id: 53 });
  assert.equal(f.status, 'failed');
  assert.match(f.error, /would mark it as listened/);
});

test('whisper: downloads the voice file and posts it to the local service', async () => {
  const { reader, whisper, fake } = make(['whisper']);
  const r = await reader.getVoiceText({ chat: 'me', messageId: 52 });
  assert.equal(r.status, 'done');
  assert.equal(r.method, 'whisper');
  assert.equal(r.text, 'Текст от whisper.');
  assert.equal(whisper.seen.length, 1);
  assert.equal(whisper.seen[0].url, 'http://whisper:8080/inference');
  assert.equal(Buffer.compare(whisper.seen[0].bytes, VOICE_OGG), 0, 'the very file from Telegram');
  assert.deepEqual([whisper.seen[0].name, whisper.seen[0].type, whisper.seen[0].format], ['voice.ogg', 'audio/ogg', 'json']);
  assert.ok(!fake.calls.some((c) => c.startsWith('messages.TranscribeAudio')), 'Telegram recognition is not used when not listed');
});

test('telegram failing falls back to whisper; both failing says why', async () => {
  // Message 51 is a video (not a voice/round message): Telegram cannot transcribe it, whisper can.
  const { reader, whisper } = make(['telegram', 'whisper'], fakeWhisper(), { maxBytes: 40 * 1048576 });
  const v = await reader.getVoiceText({ chat: 'me', messageId: 51 });
  assert.equal(v.status, 'done');
  assert.equal(v.method, 'whisper');
  assert.equal(whisper.seen[0].name, 'voice.mp4', 'video goes to whisper as mp4 (ffmpeg takes the sound)');

  const broken = make(['telegram', 'whisper'], fakeWhisper({ status: 500 }), { maxSeconds: 30 });
  const f = await broken.reader.getVoiceText({ chat: 'me', messageId: 51 });
  assert.equal(f.status, 'failed');
  assert.match(f.error, /telegram: Telegram transcribes only voice and video messages/);
  assert.match(f.error, /whisper: the recording is 42s long, local recognition takes at most 30s/);
});

test('long recognition: "pending" with a retry hint, then the text on the next call', async () => {
  const fake = createFakeTelegram();
  const whisper = fakeWhisper({ delayMs: 300 });
  const voice = new VoiceTranscriber(fake, { methods: ['whisper'], whisperUrl: 'http://w', maxSeconds: 900, maxBytes: 1e7 }, whisper.fetchImpl);
  const reader = new TelegramReader(fake, parseAllowedChats('me'), limits, {}, voice);
  const chat = await reader.findChat('me');
  const { messages } = await fake.invoke({ _: 'messages.getHistory', peer: chat.inputPeer, offsetId: 53, offsetDate: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0, hash: 0 });
  const first = await voice.transcribe(chat.id, chat.inputPeer, messages[0], 50);
  assert.equal(first.status, 'pending');
  assert.ok(first.retry_after_sec >= 5);
  await new Promise((r) => setTimeout(r, 400));
  const second = await voice.transcribe(chat.id, chat.inputPeer, messages[0], 50);
  assert.equal(second.status, 'done');
  assert.equal(whisper.seen.length, 1, 'the job ran once, the second call only picked up its result');
});

test('no voice, turned off, or a foreign chat', async () => {
  const { reader } = make(['telegram']);
  const photo = await reader.getVoiceText({ chat: 'me', messageId: 50 });
  assert.equal(photo.status, 'failed');
  assert.match(photo.error, /no voice or audio/);

  const off = make([]);
  const r = await off.reader.getVoiceText({ chat: 'me', messageId: 52 });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /turned off/);

  const { reader: r2, fake } = make(['telegram']);
  await assert.rejects(r2.getVoiceText({ chat: '444', messageId: 1 }), /not in the whitelist/);
  assert.ok(!fake.calls.some((c) => c.startsWith('messages.TranscribeAudio')));

  assert.equal(describeVoice({ media: { _: 'messageMediaPhoto' } }), 'this message has no voice or audio');
});

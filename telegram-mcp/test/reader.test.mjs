// TelegramReader against the fake account: whitelist, formatting, paging, search, read-only calls only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeTelegram, WHITELIST } from './fake-telegram.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TelegramReader, ChatNotAllowedError } = await import(path.join(root, 'dist/telegram.js'));
const { parseAllowedChats } = await import(path.join(root, 'dist/config.js'));

const limits = { maxMessages: 100, maxTextChars: 4000, floodSleepMaxSec: 10, maxDialogScan: 1000 };
const make = () => {
  const fake = createFakeTelegram();
  return { fake, reader: new TelegramReader(fake, parseAllowedChats(WHITELIST.join(',')), limits) };
};

test('whitelist parsing rejects junk', () => {
  assert.deepEqual(parseAllowedChats(' me, @Boris_Test ,-100333,'), ['me', '@boris_test', '-100333']);
  assert.throws(() => parseAllowedChats('me,https://t.me/x'), /TG_ALLOWED_CHATS/);
  assert.throws(() => parseAllowedChats('@a'), /TG_ALLOWED_CHATS/);
});

test('list_chats resolves usernames, "me" and numeric ids (with dialog paging)', async () => {
  const { reader, fake } = make();
  const { chats, not_found } = await reader.listChats();
  assert.deepEqual(chats.map((c) => [c.id, c.type, c.title]), [
    ['111', 'self', 'Saved Messages (Избранное)'],
    ['222', 'user', 'Boris Test'],
    ['-100333', 'supergroup', 'Prism team'],
    ['-555', 'group', 'Family'],
  ]);
  assert.deepEqual(not_found.sort(), ['999', '@nobody_here']);
  assert.ok(chats.every((c) => !('inputPeer' in c)), 'internal peers are not exposed');
  assert.equal(fake.calls.filter((c) => c === 'messages.GetDialogs').length, 2, 'paged to the second dialog page');
  // Cached: a second call sends nothing new.
  const n = fake.calls.length;
  await reader.listChats();
  assert.equal(fake.calls.length, n);
});

test('get_messages: formatting, foreign messages dropped, long text cut, since and paging', async () => {
  const { reader, fake } = make();
  const r = await reader.getMessages({ chat: '@boris_test', limit: 30 });
  assert.equal(r.chat.title, 'Boris Test');
  assert.deepEqual(r.messages.map((m) => m.id), [5, 4, 3, 2, 1], 'message from another chat (id 99) is dropped');
  const [m5, m4, m3, m2, m1] = r.messages;
  assert.equal(m5.from, 'Boris Test');
  assert.equal(m5.from_id, '222');
  assert.equal(m4.from, 'me');
  assert.equal(m4.reply_to, 3);
  assert.equal(m3.media, 'voice message 12s');
  assert.ok(m2.text.length < 4100 && /\[cut \d+ chars\]$/.test(m2.text));
  assert.equal(m1.service, 'PhoneCall');
  assert.equal(m5.date, '2026-12-10T10:06:40.000Z');
  assert.equal(r.has_more, false);

  const since = await reader.getMessages({ chat: '222', limit: 30, since: new Date('2026-12-10T10:04:00Z') });
  assert.deepEqual(since.messages.map((m) => m.id), [5, 4]);

  const page1 = await reader.getMessages({ chat: 'boris_test', limit: 2 });
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_offset_id, 4);
  const page2 = await reader.getMessages({ chat: 'boris_test', limit: 2, offsetId: page1.next_offset_id });
  assert.deepEqual(page2.messages.map((m) => m.id), [3, 2]);

  const group = await reader.getMessages({ chat: '-100333', limit: 5 });
  assert.equal(group.messages[0].from, 'Boris Test');
  assert.ok(fake.calls.every((c) => c !== 'messages.ReadHistory'));
});

test('chats outside the whitelist are refused without asking Telegram', async () => {
  const { reader, fake } = make();
  await reader.listChats();
  const before = fake.calls.length;
  for (const ref of ['444', '@stranger', '999', 'https://t.me/x', '-100']) {
    await assert.rejects(reader.getMessages({ chat: ref, limit: 5 }), ChatNotAllowedError, ref);
    await assert.rejects(reader.search({ query: 'x', chat: ref, limit: 5 }), ChatNotAllowedError, ref);
  }
  assert.equal(fake.calls.length, before, 'no request was sent for a non-whitelisted chat');
});

test('search: per chat and across whitelisted chats only, never SearchGlobal', async () => {
  const { reader, fake } = make();
  const one = await reader.search({ query: 'промпт', chat: '@boris_test', limit: 10 });
  assert.deepEqual(one.messages.map((m) => m.id), [2]);
  assert.equal(one.messages[0].chat.title, 'Boris Test');

  const all = await reader.search({ query: 'промпт', limit: 10 });
  assert.deepEqual(all.messages.map((m) => `${m.chat.id}:${m.id}`), ['222:2', '-100333:7']);
  const searches = fake.calls.filter((c) => c.startsWith('messages.Search'));
  assert.ok(searches.every((c) => c === 'messages.Search'));
  assert.equal(searches.length, 1 + 4, 'one per whitelisted chat');

  const dated = await reader.search({ query: 'промпт', limit: 10, since: new Date('2026-12-10T10:01:00Z') });
  assert.deepEqual(dated.messages.map((m) => m.id), [2]);
});

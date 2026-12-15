// TelegramReader against the fake account: whitelist, formatting, paging, search, read-only calls only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeTelegram, WHITELIST } from './fake-telegram.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TelegramReader, ChatNotAllowedError } = await import(path.join(root, 'dist/telegram.js'));
const { parseAllowedChats } = await import(path.join(root, 'dist/config.js'));

const limits = { maxMessages: 100, maxTextChars: 4000, floodSleepMaxSec: 10, maxDialogScan: 1000, maxSearchChats: 30 };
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

// ---------- recent:N + blacklist ----------------------------------------------------------

const { parseExcludedChats, parseRecentTypes, describeWhitelist } = await import(path.join(root, 'dist/config.js'));
const { RECENT_REFRESH_MS } = await import(path.join(root, 'dist/telegram.js'));
const FILLER_IDS = Array.from({ length: 100 }, (_, i) => String(1000 + i));

const makeWith = (allowed, policy = {}, fake = createFakeTelegram()) => ({
  fake,
  reader: new TelegramReader(fake, parseAllowedChats(allowed), limits, policy),
});

test('config: recent:N, blacklist and chat types are validated', () => {
  assert.deepEqual(parseAllowedChats('Recent:200, me'), ['recent:200', 'me']);
  for (const bad of ['recent:0', 'recent:2001', 'recent:', 'recent:10,recent:20', 'recent:-5']) {
    assert.throws(() => parseAllowedChats(bad), /TG_ALLOWED_CHATS/, bad);
  }
  assert.deepEqual(parseExcludedChats(' -100333, @Bank_Bot ,'), ['-100333', '@bank_bot']);
  assert.throws(() => parseExcludedChats('recent:5'), /TG_EXCLUDED_CHATS/);
  assert.deepEqual(parseRecentTypes('User, BOT'), ['user', 'bot']);
  assert.throws(() => parseRecentTypes('user,robot'), /TG_RECENT_TYPES/);
  assert.throws(() => parseRecentTypes(' , '), /TG_RECENT_TYPES/);
  assert.equal(describeWhitelist(['recent:200'], ['1', '2']), 'последние 200 чатов, кроме 2 исключённых');
  assert.equal(describeWhitelist(['me', '-5'], []), '2 чат(ов) из списка');
});

test('recent:N takes the head of the dialog list, bots in, channels out, blacklist wins', async () => {
  const { reader, fake } = makeWith('recent:105,me', { excludedChats: parseExcludedChats('444,-555') });
  const { chats, not_found, recent } = await reader.listChats();
  const ids = chats.map((c) => c.id);
  assert.deepEqual(ids, ['111', ...FILLER_IDS, '-100333', '777']);
  assert.equal(chats.find((c) => c.id === '777').type, 'bot', 'bots are in by default');
  assert.ok(!ids.includes('-100666'), 'broadcast channels are out by default');
  assert.ok(!ids.includes('444') && !ids.includes('-555'), 'blacklisted chats are hidden');
  assert.deepEqual(not_found, []);
  assert.equal(recent.limit, 105);
  assert.equal(recent.excluded, 2);
  assert.ok(!recent.types.includes('channel'));
  assert.equal(fake.calls.filter((c) => c === 'messages.GetDialogs').length, 2);

  // Hidden chats are refused without a request, and "recent:105" is not a chat name.
  const before = fake.calls.length;
  for (const ref of ['444', '-555', '-100666', 'recent:105']) {
    await assert.rejects(reader.getMessages({ chat: ref, limit: 5 }), ChatNotAllowedError, ref);
  }
  assert.equal(fake.calls.length, before);
  // A recent chat is readable like an explicit one.
  const group = await reader.getMessages({ chat: '-100333', limit: 5 });
  assert.equal(group.messages[0].text, 'Деплой призмы в понедельник');
});

test('recent:N stops early and honours TG_RECENT_TYPES', async () => {
  const small = makeWith('recent:50');
  const { chats } = await small.reader.listChats();
  assert.deepEqual(chats.map((c) => c.id), FILLER_IDS.slice(0, 50));
  assert.equal(small.fake.calls.filter((c) => c === 'messages.GetDialogs').length, 1, 'one page is enough');

  const typed = makeWith('recent:105', { recentTypes: parseRecentTypes('channel,group') });
  const t = await typed.reader.listChats();
  assert.deepEqual(t.chats.map((c) => c.id), ['-555', '-100666']);
});

test('blacklist also hides explicit entries, and they are not reported as missing', async () => {
  const { reader, fake } = makeWith('me,-555,@Boris_Test', { excludedChats: parseExcludedChats('-555,@boris_test') });
  const { chats, not_found } = await reader.listChats();
  assert.deepEqual(chats.map((c) => c.id), ['111']);
  assert.deepEqual(not_found, []);
  const before = fake.calls.length;
  await assert.rejects(reader.search({ query: 'x', chat: '@boris_test', limit: 5 }), ChatNotAllowedError);
  assert.equal(fake.calls.length, before);

  const noMe = makeWith('recent:105', { excludedChats: ['me'] });
  await noMe.reader.listChats(); // fake has no self dialog; "me" exclusion must simply not break anything
});

test('recent:N is re-read every 10 minutes; a failed refresh keeps the previous set', async () => {
  const base = createFakeTelegram();
  let failing = false;
  const fake = { calls: base.calls, invoke: (req) => (failing ? Promise.reject(new Error('network down')) : base.invoke(req)) };
  const { reader } = makeWith('recent:105', {}, fake);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const origError = console.error;
  console.error = () => {};
  try {
    const first = await reader.listChats();
    const dialogs = () => base.calls.filter((c) => c === 'messages.GetDialogs').length;
    assert.equal(dialogs(), 2);
    now += RECENT_REFRESH_MS - 1000;
    await reader.listChats();
    assert.equal(dialogs(), 2, 'still fresh');
    now += 2000;
    await reader.listChats();
    assert.equal(dialogs(), 4, 'refreshed after 10 min');

    failing = true;
    now += RECENT_REFRESH_MS + 1000;
    const kept = await reader.listChats();
    assert.deepEqual(kept.chats.map((c) => c.id), first.chats.map((c) => c.id), 'previous set kept on failure');
    failing = false;
    now += 30_000;
    await reader.listChats();
    assert.equal(dialogs(), 4, 'no retry storm: waits about a minute');
    now += 31_000;
    await reader.listChats();
    assert.equal(dialogs(), 6, 'retried after a minute');
  } finally {
    Date.now = realNow;
    console.error = origError;
  }
});

test('search across recent:N is capped to the newest maxSearchChats chats', async () => {
  const { reader, fake } = makeWith('recent:105');
  const r = await reader.search({ query: 'промпт', limit: 10 });
  assert.equal(fake.calls.filter((c) => c === 'messages.Search').length, 30, 'one request per searched chat, no more');
  assert.equal(r.searched_chats, 30);
  assert.equal(r.skipped_chats, 74); // 104 visible (105 dialogs minus the broadcast channel) - 30 searched
  assert.match(r.note, /Pass "chat"/);
  // An older chat is still searchable by name.
  const one = await reader.search({ query: 'промпт', chat: '-100333', limit: 10 });
  assert.deepEqual(one.messages.map((m) => m.id), [7]);
  assert.equal(one.skipped_chats, undefined);
});

test('a message Telegram sends as MessageMediaUnsupported is described, not shown as empty', async () => {
  const { UNSUPPORTED_MEDIA } = await import(path.join(root, 'dist/telegram.js'));
  const base = createFakeTelegram();
  const peerId = { _: "peerUser", userId: 222 };
  const fake = {
    calls: base.calls,
    invoke: async (req) => {
      if (req._ !== 'messages.getHistory') return base.invoke(req);
      base.calls.push('messages.GetHistory');
      // What Telegram really returns to an old API layer for a newer kind of message: no text at all.
      const unsupported = { _: "message", id: 41467, peerId, date: base.T0, out: true, message: "", media: { _: "messageMediaUnsupported" } };
      const normal = { _: "message", id: 41462, peerId, date: base.T0 - 60, message: "обычный текст" };
      return { _: "messages.messages", messages: [unsupported, normal], chats: [], users: [] };
    },
  };
  const reader = new TelegramReader(fake, parseAllowedChats('@boris_test'), limits);
  const r = await reader.getMessages({ chat: '@boris_test', limit: 10 });
  const [u, n] = r.messages;
  assert.equal(u.id, 41467);
  assert.equal(u.text, '');
  assert.equal(u.media, UNSUPPORTED_MEDIA);
  assert.match(u.media, /not available/);
  assert.equal(n.text, 'обычный текст');
  assert.equal(n.media, undefined);
});

test('rich messages (empty "message", content in richMessage blocks) come back as plain text', async () => {
  const P = (text) => ({ _: 'textPlain', text });
  const para = (text) => ({ _: 'pageBlockParagraph', text });
  const richMessage = {
    _: 'richMessage',
    blocks: [
      para({ _: 'textConcat', texts: [P('План на '), { _: 'textBold', text: P('неделю') }, P(':')] }),
      {
        _: 'pageBlockOrderedList',
        items: [
          { _: 'pageListOrderedItemText', num: '1', text: P('Промпт → категория') },
          { _: 'pageListOrderedItemText', num: '2', text: { _: 'textUrl', text: P('отчёт'), url: 'https://example.com/r' } },
        ],
      },
      { _: 'pageBlockList', items: [{ _: 'pageListItemText', checkbox: true, checked: true, text: P('готово') }, { _: 'pageListItemText', text: P('пункт') }] },
      { _: 'pageBlockBlockquote', text: P('цитата'), caption: { _: 'textEmpty' } },
      { _: 'pageBlockTable', title: { _: 'textEmpty' }, rows: [{ _: 'pageTableRow', cells: [{ _: 'pageTableCell', text: P('a') }, { _: 'pageTableCell', text: P('b') }] }] },
      { _: 'pageBlockPhoto', photoId: 1, caption: { _: 'pageCaption', text: P('скрин'), credit: { _: 'textEmpty' } } },
      { _: 'pageBlockDivider' },
      // A block type from the future: its text must survive.
      { _: 'pageBlockSomethingNew', inner: { _: 'whatever', text: { _: 'textItalic', text: P('новый блок') } } },
    ],
    photos: [],
    documents: [],
  };
  const base = createFakeTelegram();
  const peerId = { _: 'peerUser', userId: 222 };
  const fake = {
    calls: base.calls,
    invoke: async (req) =>
      req._ !== 'messages.getHistory'
        ? base.invoke(req)
        : { _: 'messages.messages', messages: [{ _: 'message', id: 41467, peerId, date: base.T0, out: true, message: '', richMessage }], chats: [], users: [] },
  };
  const reader = new TelegramReader(fake, parseAllowedChats('@boris_test'), limits);
  const [m] = (await reader.getMessages({ chat: '@boris_test', limit: 5 })).messages;
  assert.equal(
    m.text,
    [
      'План на неделю:',
      '1. Промпт → категория\n2. отчёт (https://example.com/r)',
      '• [x] готово\n• пункт',
      '> цитата',
      'a | b',
      '[photo] скрин',
      '———',
      'новый блок',
    ].join('\n\n'),
  );
  assert.equal(m.media, undefined);
});

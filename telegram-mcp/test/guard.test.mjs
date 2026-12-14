// Read-only guard tests against the REAL GramJS classes (MessagePacker, MTProtoSender, TelegramClient),
// without any network: requests are inspected at the send queue and never leave the process.
//   npm run build && npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bigInt from 'big-integer';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { MTProtoSender } from 'telegram/network/MTProtoSender.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { checkRequest, installReadOnlyGuard } = await import(path.join(root, 'dist/readonly-guard.js'));
installReadOnlyGuard();

const self = new Api.InputPeerSelf();
const chan = new Api.InputChannel({ channelId: bigInt(1), accessHash: bigInt(2) });
const history = new Api.messages.GetHistory({ peer: self, offsetId: 0, offsetDate: 0, addOffset: 0, limit: 10, maxId: 0, minId: 0, hash: bigInt.zero });

const FORBIDDEN = [
  new Api.messages.ReadHistory({ peer: self, maxId: 0 }),
  new Api.channels.ReadHistory({ channel: chan, maxId: 0 }),
  new Api.messages.ReadMentions({ peer: self }),
  new Api.messages.ReadReactions({ peer: self }),
  new Api.messages.SendMessage({ peer: self, message: 'x', randomId: bigInt(1) }),
  new Api.messages.EditMessage({ peer: self, id: 1, message: 'x' }),
  new Api.messages.DeleteMessages({ id: [1], revoke: true }),
  new Api.messages.ForwardMessages({ fromPeer: self, toPeer: self, id: [1], randomId: [bigInt(1)] }),
  new Api.messages.SearchGlobal({ q: 'x', filter: new Api.InputMessagesFilterEmpty(), minDate: 0, maxDate: 0, offsetRate: 0, offsetPeer: new Api.InputPeerEmpty(), offsetId: 0, limit: 10 }),
  new Api.account.UpdateStatus({ offline: false }),
  new Api.auth.ResetAuthorizations(),
  new Api.auth.ExportAuthorization({ dcId: 2 }),
  new Api.contacts.GetContacts({ hash: bigInt.zero }),
  new Api.upload.GetFile({ location: new Api.InputPeerPhotoFileLocation({ peer: self, photoId: bigInt(1) }), offset: bigInt.zero, limit: 1024 }),
  new Api.InvokeWithLayer({ layer: 198, query: new Api.messages.SendMessage({ peer: self, message: 'x', randomId: bigInt(1) }) }),
];

test('allowlist: read methods pass, everything else is blocked', () => {
  assert.doesNotThrow(() => checkRequest(history));
  assert.doesNotThrow(() =>
    checkRequest(new Api.messages.Search({ peer: self, q: 'x', filter: new Api.InputMessagesFilterEmpty(), minDate: 0, maxDate: 0, offsetId: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0, hash: bigInt.zero })),
  );
  assert.doesNotThrow(() => checkRequest(new Api.contacts.ResolveUsername({ username: 'durov' })));
  // The real connection setup GramJS sends: InvokeWithLayer(InitConnection(help.GetConfig))
  const init = new Api.InitConnection({ apiId: 1, deviceModel: 'x', systemVersion: 'x', appVersion: 'x', systemLangCode: 'en', langPack: '', langCode: 'en', query: new Api.help.GetConfig() });
  assert.doesNotThrow(() => checkRequest(new Api.InvokeWithLayer({ layer: 198, query: init })));
  for (const req of FORBIDDEN) assert.throws(() => checkRequest(req), /Read-only guard blocked/, req.className);
  // A forged object with an allowed name but another constructor id is rejected too.
  assert.throws(() => checkRequest({ className: 'messages.GetHistory', CONSTRUCTOR_ID: 238054714 }), /Read-only guard/);
  assert.throws(() => checkRequest(undefined), /Read-only guard/);
});

test('guard sits in the real MTProtoSender send queue', async () => {
  const sender = new MTProtoSender(undefined, { logger: new Logger(LogLevel.NONE) });
  for (const req of FORBIDDEN) {
    await assert.rejects(sender.send(req), /Read-only guard blocked/, req.className);
  }
  assert.equal(sender._sendQueue.values().length, 0, 'no forbidden request reached the queue');
  void sender.send(history); // allowed: enqueued (never sent, there is no connection)
  assert.equal(sender._sendQueue.values().length, 1);
  assert.equal(sender._sendQueue.values()[0].request.className, 'messages.GetHistory');
});

test('high-level GramJS helpers that write are blocked before the wire', async () => {
  const client = new TelegramClient(new StringSession(''), 1, '0'.repeat(32), { baseLogger: new Logger(LogLevel.NONE) });
  const sender = new MTProtoSender(undefined, { logger: new Logger(LogLevel.NONE) });
  client._sender = sender; // pretend we are connected; nothing can actually be sent
  client._connectedDeferred.resolve();
  await assert.rejects(client.markAsRead(self), /Read-only guard blocked Telegram request: messages.ReadHistory/);
  await assert.rejects(client.sendMessage(self, { message: 'hi' }), /Read-only guard blocked Telegram request: messages.SendMessage/);
  await assert.rejects(client.deleteMessages(self, [1], { revoke: true }), /Read-only guard blocked Telegram request: messages.DeleteMessages/);
  await assert.rejects(client.invoke(new Api.account.UpdateProfile({ about: 'pwned' })), /account.UpdateProfile/);
  assert.equal(sender._sendQueue.values().length, 0);
});

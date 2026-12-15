// Read-only guard tests against the REAL mtcute classes (SessionConnection, TelegramClient),
// without any network: forbidden requests are rejected before serialization and never leave the process.
//   npm run build && npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Long } from '@mtcute/core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { checkRequest, installReadOnlyGuard, isGuardInstalled, ALLOWED_METHODS } = await import(path.join(root, 'dist/readonly-guard.js'));
const { createClient } = await import(path.join(root, 'dist/client.js'));
await installReadOnlyGuard();

// The same SessionConnection module @mtcute/core itself loads.
const coreEntry = createRequire(import.meta.url).resolve('@mtcute/core').replace(/index\.cjs$/, 'index.js');
const { SessionConnection } = await import(pathToFileURL(path.join(path.dirname(coreEntry), 'network', 'session-connection.js')).href);

const self = { _: 'inputPeerSelf' };
const chan = { _: 'inputChannel', channelId: 1, accessHash: Long.fromNumber(2) };
const history = { _: 'messages.getHistory', peer: self, offsetId: 0, offsetDate: 0, addOffset: 0, limit: 10, maxId: 0, minId: 0, hash: Long.ZERO };

const FORBIDDEN = [
  { _: 'messages.readHistory', peer: self, maxId: 0 },
  { _: 'channels.readHistory', channel: chan, maxId: 0 },
  { _: 'messages.readMentions', peer: self },
  { _: 'messages.readReactions', peer: self },
  { _: 'messages.sendMessage', peer: self, message: 'x', randomId: Long.fromNumber(1) },
  { _: 'messages.editMessage', peer: self, id: 1, message: 'x' },
  { _: 'messages.deleteMessages', id: [1], revoke: true },
  { _: 'messages.forwardMessages', fromPeer: self, toPeer: self, id: [1], randomId: [Long.fromNumber(1)] },
  { _: 'messages.searchGlobal', q: 'x', filter: { _: 'inputMessagesFilterEmpty' }, minDate: 0, maxDate: 0, offsetRate: 0, offsetPeer: { _: 'inputPeerEmpty' }, offsetId: 0, limit: 10 },
  { _: 'account.updateStatus', offline: false },
  { _: 'account.updateProfile', about: 'pwned' },
  { _: 'auth.resetAuthorizations' },
  { _: 'auth.exportAuthorization', dcId: 99 },
  { _: 'contacts.getContacts', hash: Long.ZERO },
  { _: 'upload.getFile', location: { _: 'inputPeerPhotoFileLocation', peer: self, photoId: Long.fromNumber(1) }, offset: Long.ZERO, limit: 1024 },
  // Media download is allowed only in its narrow form (see the allowed cases below)
  { _: 'upload.getFile', location: { _: 'inputDocumentFileLocation', id: 1, accessHash: 1, fileReference: new Uint8Array(0), thumbSize: '' }, offset: 0, limit: 64 * 1048576 },
  { _: 'upload.getFile', location: { _: 'inputSecureFileLocation', id: 1, accessHash: 1 }, offset: 0, limit: 1024 },
  { _: 'upload.getWebFile', location: { _: 'inputWebFileLocation', url: 'https://x', accessHash: 1 }, offset: 0, limit: 1024 },
  { _: 'upload.saveFilePart', fileId: Long.fromNumber(1), filePart: 0, bytes: new Uint8Array(1) },
  { _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [] },
  { _: 'auth.acceptLoginToken', token: new Uint8Array(1) },
  { _: 'auth.logOut' },
  { _: 'messages.readMessageContents', id: [1] },
  { _: 'messages.rateTranscribedAudio', peer: self, msgId: 1, transcriptionId: Long.fromNumber(1), good: true },
  // Wrappers are never allowed directly: mtcute adds them itself after the guard has checked the inner request.
  { _: 'invokeWithLayer', layer: 223, query: { _: 'messages.sendMessage', peer: self, message: 'x', randomId: Long.fromNumber(1) } },
  { _: 'invokeWithoutUpdates', query: history },
];

test('allowlist: read methods pass, everything else is blocked', () => {
  assert.doesNotThrow(() => checkRequest(history));
  assert.doesNotThrow(() => checkRequest({ _: 'messages.search', peer: self, q: 'x', filter: { _: 'inputMessagesFilterEmpty' } }));
  assert.doesNotThrow(() => checkRequest({ _: 'contacts.resolveUsername', username: 'durov' }));
  assert.doesNotThrow(() => checkRequest({ _: 'help.getConfig' }));
  const docLoc = { _: 'inputDocumentFileLocation', id: 1, accessHash: 1, fileReference: new Uint8Array(0), thumbSize: 'm' };
  assert.doesNotThrow(() => checkRequest({ _: 'upload.getFile', location: docLoc, offset: 0, limit: 524288 }));
  assert.doesNotThrow(() => checkRequest({ _: 'upload.getFile', location: { ...docLoc, _: 'inputPhotoFileLocation' }, offset: 0, limit: 524288 }));
  assert.doesNotThrow(() => checkRequest({ _: 'auth.exportAuthorization', dcId: 4 }));
  assert.doesNotThrow(() => checkRequest({ _: 'auth.importAuthorization', id: 1, bytes: new Uint8Array(1) }));
  for (const req of FORBIDDEN) assert.throws(() => checkRequest(req), /Read-only guard blocked/, req._);
  // Case and look-alike names do not pass: exact match only.
  for (const name of ['Messages.getHistory', 'messages.getHistory ', 'messages.gethistory', 'messages.getHistoryX']) {
    assert.throws(() => checkRequest({ _: name }), /Read-only guard/, name);
  }
  assert.throws(() => checkRequest(undefined), /Read-only guard/);
  assert.throws(() => checkRequest({ className: 'messages.GetHistory' }), /Read-only guard/, 'GramJS-style objects are not accepted');
  // auth.* and upload.* only for media download: exactly these three, nothing else from those namespaces.
  const special = ['auth.exportAuthorization', 'auth.importAuthorization', 'upload.getFile'];
  assert.ok(ALLOWED_METHODS.has('messages.transcribeAudio'));
  assert.ok(!ALLOWED_METHODS.has('messages.readMessageContents'), 'listening marks stay untouched');
  assert.deepEqual([...ALLOWED_METHODS].filter((m) => /^(auth|account|upload)\./.test(m)).sort(), special);
  assert.ok(![...ALLOWED_METHODS].some((m) => /send|edit|delete|forward|read|searchGlobal|save/i.test(m)));
});

test('guard sits in the real SessionConnection.sendRpc, before serialization', async () => {
  assert.ok(isGuardInstalled(SessionConnection.prototype), 'patched the class @mtcute/core uses');
  // A stub "connection": if the guard lets a request through, the original sendRpc runs and fails with
  // "Connection destroyed" (no network). A blocked request never gets that far.
  const stub = { _destroyed: true };
  for (const req of FORBIDDEN) {
    await assert.rejects(SessionConnection.prototype.sendRpc.call(stub, req), /Read-only guard blocked/, req._);
  }
  await assert.rejects(SessionConnection.prototype.sendRpc.call(stub, history), /Connection destroyed/, 'allowed request reaches mtcute');
  // Installing twice does not wrap twice.
  await installReadOnlyGuard();
  await assert.rejects(SessionConnection.prototype.sendRpc.call(stub, FORBIDDEN[0]), /Read-only guard blocked Telegram request: messages.readHistory/);
});

test('a guarded mtcute client refuses writes before touching the network', async () => {
  const client = createClient({ apiId: 1, apiHash: '0'.repeat(32) }, 10, true);
  try {
    const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: request was not rejected locally')), 3000))]);
    for (const req of [FORBIDDEN[0], FORBIDDEN[4], FORBIDDEN[6], FORBIDDEN[10], FORBIDDEN[11]]) {
      await assert.rejects(withTimeout(client.call(req)), /Read-only guard blocked Telegram request/, req._);
    }
  } finally {
    await client.destroy().catch(() => undefined);
  }
});

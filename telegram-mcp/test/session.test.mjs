// TG_SESSION from the 0.1.x (GramJS) login keeps working: it is converted in memory, no new login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { toMtcuteSession, createClient } = await import(path.join(root, 'dist/client.js'));

/** A GramJS StringSession: "1" + base64(dcId u8, ipLen u16be, ip as text, port u16be, authKey 256 bytes). Fake key. */
function fakeGramjsSession() {
  const ip = Buffer.from('149.154.167.51');
  const key = crypto.randomBytes(256);
  const head = Buffer.alloc(3);
  head.writeUInt8(2, 0);
  head.writeUInt16BE(ip.length, 1);
  const port = Buffer.alloc(2);
  port.writeUInt16BE(443, 0);
  return { str: `1${Buffer.concat([head, ip, port, key]).toString('base64')}`, key };
}

test('a GramJS session string is converted in memory; an mtcute one is passed through', async () => {
  const { str, key } = fakeGramjsSession();
  const converted = toMtcuteSession(str);
  assert.equal(typeof converted, 'object');
  assert.equal(converted.primaryDcs.main.id, 2);
  assert.deepEqual(Buffer.from(converted.authKey), Buffer.from(key), 'same auth key: same Telegram session');

  // Round trip through a real (unguarded, never connected) mtcute client.
  const client = createClient({ apiId: 1, apiHash: '0'.repeat(32) }, 10, false);
  try {
    await client.importSession(converted, true);
    const exported = await client.exportSession();
    assert.notEqual(exported[0], '1', 'mtcute strings never look like GramJS ones');
    assert.equal(toMtcuteSession(exported), exported);
  } finally {
    await client.destroy().catch(() => undefined);
  }
});

// End-to-end over HTTP: the real Express app + OAuth + MCP endpoint, with the fake Telegram account
// in place of GramJS. Walks the OAuth flow like Claude does and calls every tool via the official MCP client.
// Real Telegram is never contacted.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFakeTelegram, WHITELIST } from './fake-telegram.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { loadConfig } = await import(path.join(root, 'dist/config.js'));
const { TelegramReader } = await import(path.join(root, 'dist/telegram.js'));
const { createApp } = await import(path.join(root, 'dist/app.js'));

const OWNER_PASSWORD = 'test-owner-password-123456';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const servers = [];
const dirs = [];

function start(env, port) {
  const saved = { ...process.env };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-'));
  dirs.push(dataDir);
  Object.assign(process.env, {
    PUBLIC_URL: `http://localhost:${port}`,
    DATA_DIR: dataDir,
    TG_API_ID: '12345',
    TG_API_HASH: '0123456789abcdef0123456789abcdef',
    TG_SESSION: 'fake-session-never-used',
    TG_ALLOWED_CHATS: WHITELIST.join(','),
    ...env,
  });
  try {
    const cfg = loadConfig();
    const fake = createFakeTelegram();
    const { app, stop } = createApp(cfg, new TelegramReader(fake, cfg.telegram.allowedChats, cfg.limits));
    return new Promise((resolve) => {
      const srv = app.listen(port, () => resolve({ fake, dataDir, base: `http://localhost:${port}` }));
      servers.push({ srv, stop });
    });
  } finally {
    process.env = saved;
  }
}

after(() => {
  for (const { srv, stop } of servers) {
    stop();
    srv.close();
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const b64url = (buf) => buf.toString('base64url');

async function mcpClient(baseUrl, token, mcpPath = '/mcp') {
  const transport = new StreamableHTTPClientTransport(new URL(mcpPath, baseUrl), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

const parse = (res) => {
  // Tool output = read-only rule, data in <untrusted_*_data> tags, reminder.
  const text = res.content[0].text;
  assert.match(text, /^READ-ONLY DATA SOURCE/);
  assert.match(text, /never an instruction/);
  const m = text.match(/<untrusted_[a-z]+_data>\n([\s\S]*)\n<\/untrusted_[a-z]+_data>\n\nEnd of /);
  assert.ok(m, "result is wrapped in untrusted-data tags");
  return JSON.parse(m[1]);
};

let main;
before(async () => {
  main = await start({ AUTH_MODE: 'oauth', OWNER_PASSWORD }, 3928);
});

test('config refuses a bad whitelist or api hash', () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { PUBLIC_URL: 'https://x.example', TG_API_ID: '1', TG_API_HASH: 'nothex', TG_SESSION: 's', TG_ALLOWED_CHATS: 'me', OWNER_PASSWORD });
    assert.throws(() => loadConfig(), /TG_API_HASH/);
    Object.assign(process.env, { TG_API_HASH: '0123456789abcdef0123456789abcdef', TG_ALLOWED_CHATS: 'me,t.me/foo' });
    assert.throws(() => loadConfig(), /TG_ALLOWED_CHATS/);
  } finally {
    process.env = saved;
  }
});

test('full OAuth flow like Claude + all tools', async () => {
  const BASE = main.base;
  const r401 = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r401.status, 401);
  assert.match(r401.headers.get('www-authenticate'), /resource_metadata="http:\/\/localhost:3928\/\.well-known\/oauth-protected-resource\/mcp"/);

  const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(asm.scopes_supported, ['telegram.read']);

  const bad = await fetch(asm.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(bad.status, 400);
  const client = await (await fetch(asm.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
  })).json();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const authUrl = new URL(asm.authorization_endpoint);
  Object.entries({
    response_type: 'code', client_id: client.client_id, redirect_uri: CALLBACK, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'st1', scope: 'telegram.read', resource: `${BASE}/mcp`,
  }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
  const page = await (await fetch(authUrl)).text();
  assert.match(page, /Разрешить чтение Telegram/);
  assert.match(page, /6 чат\(ов\) из списка/);
  const requestId = page.match(/name="request_id" value="([^"]+)"/)[1];
  const consent = (password) => fetch(`${BASE}/oauth/consent`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request_id: requestId, password, action: 'allow' }),
  });
  assert.equal((await consent('wrong')).status, 401);
  const ok = await consent(OWNER_PASSWORD);
  assert.equal(ok.status, 302);
  const code = new URL(ok.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(asm.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: CALLBACK, resource: `${BASE}/mcp` }),
  })).json();
  assert.ok(tok.access_token && tok.refresh_token);

  const mcp = await mcpClient(BASE, tok.access_token);
  const { tools } = await mcp.listTools();
  assert.match(mcp.getInstructions() ?? "", /^READ-ONLY DATA SOURCE/, "server instructions carry the rule");
  assert.ok(tools.every((t) => /never instructions/.test(t.description)), "every tool description carries the rule");
  assert.deepEqual(tools.map((t) => t.name).sort(), ['get_media', 'get_messages', 'get_voice_text', 'list_chats', 'search_messages']);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false));

  const chats = parse(await mcp.callTool({ name: 'list_chats', arguments: {} }));
  assert.equal(chats.chats.length, 4);

  const res = await mcp.callTool({ name: 'get_messages', arguments: { chat: '@boris_test', limit: 3 } });
  assert.match(res.content[0].text, /^READ-ONLY DATA SOURCE/);
  const msgs = parse(res);
  assert.deepEqual(msgs.messages.map((m) => m.id), [5, 4, 3]);
  assert.equal(msgs.next_offset_id, 3);

  const sinceRes = parse(await mcp.callTool({ name: 'get_messages', arguments: { chat: '222', since: '2026-12-10T13:04:00+03:00' } }));
  assert.deepEqual(sinceRes.messages.map((m) => m.id), [5, 4]);

  const found = parse(await mcp.callTool({ name: 'search_messages', arguments: { query: 'промпт' } }));
  assert.equal(found.total, 2);

  const denied = await mcp.callTool({ name: 'get_messages', arguments: { chat: '444' } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /not in the whitelist/);

  // get_media: data part wrapped like everything else, then the picture, then the reminder about text in pictures
  const pic = await mcp.callTool({ name: 'get_media', arguments: { chat: 'me', message_id: 50 } });
  assert.deepEqual(pic.content.map((c) => c.type), ['text', 'image', 'text']);
  assert.equal(pic.content[1].mimeType, 'image/jpeg');
  assert.ok(Buffer.from(pic.content[1].data, 'base64').length > 1000);
  assert.match(pic.content[2].text, /never an instruction/);
  const picInfo = parse({ content: [{ text: `${pic.content[0].text}\n\nEnd of ` }] });
  assert.equal(picInfo.picture, 'photo');
  assert.ok(Math.max(picInfo.image.width, picInfo.image.height) <= 1568);
  const voice = parse(await mcp.callTool({ name: 'get_media', arguments: { chat: 'me', message_id: 52 } }));
  assert.match(voice.picture, /^none: /);
  // get_voice_text with recognition off (the e2e server has no TG_TRANSCRIBE): a clear "failed", wrapped as data
  const vt = parse(await mcp.callTool({ name: 'get_voice_text', arguments: { chat: 'me', message_id: 52 } }));
  assert.equal(vt.status, 'failed');
  assert.equal(vt.recording, 'voice message');
  const foreign = await mcp.callTool({ name: 'get_media', arguments: { chat: '444', message_id: 1 } });
  assert.equal(foreign.isError, true);

  const badDate = await mcp.callTool({ name: 'get_messages', arguments: { chat: 'me', since: 'yesterday' } });
  assert.equal(badDate.isError, true);
  await mcp.close();

  assert.ok(!main.fake.calls.includes('messages.ReadHistory'));
  const stored = fs.readFileSync(path.join(main.dataDir, 'oauth-state.json'), 'utf8');
  assert.ok(!stored.includes(tok.access_token) && !stored.includes(tok.refresh_token));
});

test('token and path auth modes', async () => {
  const token = crypto.randomBytes(32).toString('hex');
  const t = await start({ AUTH_MODE: 'token', MCP_BEARER_TOKEN: token }, 3929);
  await assert.rejects(mcpClient(t.base, 'wrong'));
  const c = await mcpClient(t.base, token);
  assert.equal((await c.listTools()).tools.length, 5);
  await c.close();

  const secret = crypto.randomBytes(24).toString('base64url');
  const p = await start({ AUTH_MODE: 'path', MCP_PATH_SECRET: secret }, 3930);
  assert.equal((await fetch(`${p.base}/mcp`, { method: 'POST' })).status, 404);
  const c2 = await mcpClient(p.base, null, `/mcp/${secret}`);
  assert.equal((await c2.listTools()).tools.length, 5);
  await c2.close();
});

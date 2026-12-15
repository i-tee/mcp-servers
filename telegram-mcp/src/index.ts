// Server entry point: connect to Telegram with the read-only guard, resolve the whitelist, serve MCP.
import { loadConfig } from './config.js';
import { createGuardedClient, invoker, isAuthorized } from './client.js';
import { TelegramReader } from './telegram.js';
import { VoiceTranscriber } from './voice.js';
import { createApp } from './app.js';

const cfg = loadConfig();

const client = await createGuardedClient(cfg.telegram, cfg.telegram.session, cfg.limits.floodSleepMaxSec);
await client.connect();
if (!(await isAuthorized(client))) {
  console.error('Telegram session is not authorized. Run the login step again (README, "Сессия") and update TG_SESSION.');
  process.exit(1);
}

const voice = new VoiceTranscriber(invoker(client), cfg.voice);
console.log(`telegram: voice to text: ${cfg.voice.methods.join(' -> ') || 'off'}`);
const reader = new TelegramReader(invoker(client), cfg.telegram.allowedChats, cfg.limits, cfg.telegram, voice);
// Counts only: chat titles are personal data and stay out of the logs.
const { chats, not_found } = await reader.listChats();
console.log(`telegram: ${chats.length} whitelisted chat(s) resolved, ${not_found.length} not found`);
if (not_found.length) console.warn(`telegram: not found in your account: ${not_found.join(', ')}`);

const { app, mcpPath } = createApp(cfg, reader);
const resourceUrl = new URL(mcpPath, cfg.publicUrl);
const httpServer = app.listen(cfg.port, () => {
  const shown = cfg.authMode === 'path' ? resourceUrl.href.replace(cfg.pathSecret!, '***') : resourceUrl.href;
  console.log(`telegram-mcp listening on :${cfg.port}, auth=${cfg.authMode}, endpoint ${shown}`);
});

async function shutdown(): Promise<void> {
  httpServer.close();
  await client.destroy().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

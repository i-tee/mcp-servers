// Helper CLI: print your dialogs (id, type, title, @username) so you can pick ids for TG_ALLOWED_CHATS.
//   docker compose run --rm telegram-mcp node dist/list-chats.js [count=100]
// Uses the same read-only guard as the server. Output goes only to your terminal.

import { loadLimits, loadTelegramApiConfig } from './config.js';
import { createGuardedClient, invoker, isAuthorized } from './client.js';
import { iterDialogs } from './telegram.js';

const max = Math.min(Number.parseInt(process.argv[2] ?? '100', 10) || 100, 2000);
const session = process.env.TG_SESSION?.trim();
if (!session) {
  console.error('TG_SESSION is empty: run the login step first (README, "Сессия").');
  process.exit(1);
}

const client = await createGuardedClient(loadTelegramApiConfig(), session, loadLimits().floodSleepMaxSec);
try {
  await client.connect();
  if (!(await isAuthorized(client))) throw new Error('session is not authorized, run the login step again');
  console.log(['id', 'type', 'title', 'username'].join('\t'));
  for await (const c of iterDialogs(invoker(client), max)) {
    console.log([c.id, c.type, c.title.replace(/\s+/g, ' '), c.username ? `@${c.username}` : ''].join('\t'));
  }
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await client.destroy().catch(() => undefined);
}
process.exit();

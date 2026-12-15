// The mtcute client: created here and nowhere else, always with the read-only guard (except login.ts).

import { MemoryStorage, TelegramClient, networkMiddlewares } from '@mtcute/node';
import { convertFromGramjsSession } from '@mtcute/convert';
import type { TelegramApiConfig } from './config.js';
import { installReadOnlyGuard, readOnlyMiddleware } from './readonly-guard.js';
import type { Invoker } from './telegram.js';

/** Shows up in Telegram -> Settings -> Devices, so you can recognize and terminate it. */
export const DEVICE = { deviceModel: 'Claude MCP (read-only)', systemVersion: 'Linux', appVersion: '0.3.0' };

/** mtcute log levels: 0 off, 1 error, 2 warn, 3 info. Errors only: info would include DCs and method names. */
const LOG_ERRORS_ONLY = 1;

/**
 * TG_SESSION may still be a GramJS StringSession (made by the 0.1.x login). It holds the same auth key,
 * so it is converted in memory: no new login, the device in Telegram stays the same.
 * GramJS strings start with "1" (StringSession version); mtcute's never do.
 */
export function toMtcuteSession(session: string): ReturnType<typeof convertFromGramjsSession> | string {
  return session.startsWith('1') ? convertFromGramjsSession(session) : session;
}

export function createClient(api: TelegramApiConfig, floodSleepMaxSec: number, guarded: boolean): TelegramClient {
  return new TelegramClient({
    apiId: api.apiId,
    apiHash: api.apiHash,
    // Nothing on disk: the session comes from .env, the container filesystem is read-only.
    storage: new MemoryStorage(),
    // No update stream at all: we never need updates, and it saves updates.getDifference & co.
    disableUpdates: true,
    initConnectionOptions: DEVICE,
    logLevel: LOG_ERRORS_ONLY,
    network: guarded ? { middlewares: [readOnlyMiddleware as never, ...defaultMiddlewares(floodSleepMaxSec)] } : undefined,
  });
}

function defaultMiddlewares(floodSleepMaxSec: number) {
  // Same as mtcute's basic(), with our flood limit: short FLOOD_WAITs are waited out, longer ones become errors.
  return networkMiddlewares.basic({ floodWaiter: { maxWait: floodSleepMaxSec * 1000 } });
}

/** Guarded client with the session imported. Used by the server and the list-chats CLI. */
export async function createGuardedClient(api: TelegramApiConfig, session: string, floodSleepMaxSec: number): Promise<TelegramClient> {
  await installReadOnlyGuard();
  const client = createClient(api, floodSleepMaxSec, true);
  await client.importSession(toMtcuteSession(session), true);
  return client;
}

/** True if the session is a logged-in account. Uses users.getUsers(self), which the guard allows. */
export async function isAuthorized(client: TelegramClient): Promise<boolean> {
  try {
    const users = (await client.call({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] })) as unknown[];
    return users.length > 0;
  } catch (err) {
    const text = (err as { text?: string }).text ?? '';
    if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_INVALID|SESSION_EXPIRED/.test(text)) return false;
    throw err;
  }
}

/** Adapter for TelegramReader: one raw TL request through the guarded client. */
export function invoker(client: TelegramClient): Invoker {
  // opts (dcId, kind) only for file downloads: mtcute routes them to the file's DC and connection pool.
  return { invoke: (request, opts) => client.call(request as never, opts as never) as Promise<unknown> };
}

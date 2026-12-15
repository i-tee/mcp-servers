// Code-level read-only enforcement for mtcute.
//
// The Telegram session string gives FULL access to the account. Telegram has no "read-only session",
// so read-only exists only in code. Two layers, both deny by default:
//
// 1. An RPC middleware (mtcute's official hook): every client.call() passes through it first.
// 2. A patch of SessionConnection.prototype.sendRpc: every Telegram API request mtcute sends goes
//    through it right before serialization, including the ones mtcute sends on its own (updates.getState,
//    help.getNearestDc, help.getConfig). It is checked BEFORE mtcute wraps it into invokeWithLayer /
//    initConnection / invokeWithoutUpdates, so the wrappers never need to be allowed.
//    MTProto service messages (ping, msgs_ack, msgs_state_req) are not API calls and do not pass here.
//
// Notably absent (blocked): messages.readHistory / channels.readHistory / readMentions / readReactions
// (would mark messages as read), every send*/edit*/delete*/forward*, account.* (incl. updateStatus),
// auth.* (incl. resetAuthorizations) except the export/import pair below, contacts.* except resolveUsername,
// messages.searchGlobal (would see chats outside the whitelist), upload.* except getFile.
//
// Media download (get_media, since 0.3.0) needs three methods, each also checked by its arguments:
//   upload.getFile             reading a photo/document by its location, at most 1 MB per request;
//   auth.exportAuthorization   when the file is on another Telegram DC, mtcute asks the home DC for a one-time
//   auth.importAuthorization   token and hands it to that DC. Same account, same session, no new device.
// Which messages' media can be downloaded is decided by the reader (only whitelisted chats).
//
// The login CLI (src/login.ts) does NOT install this guard, because signing in needs auth.* calls.
// The server and the list-chats CLI always do.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** Allowed requests by TL name (mtcute's `_`). Exact match only. */
export const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  // Connection setup and keep-alive mtcute sends by itself
  'help.getConfig',
  'help.getNearestDc',
  'updates.getState',
  // Reading
  'messages.getDialogs',
  'messages.getPeerDialogs',
  'messages.getHistory', // does NOT mark as read (unlike readHistory)
  'messages.search', // per-chat search only
  'messages.getMessages',
  'channels.getMessages',
  // Resolving names/ids of whitelisted chats, and the "who am I" check
  'contacts.resolveUsername',
  'users.getUsers',
  'messages.getChats',
  'channels.getChannels',
  // Media download, see the header
  'upload.getFile',
  'auth.exportAuthorization',
  'auth.importAuthorization',
  // Voice to text (get_voice_text, since 0.4.0): Telegram's own speech recognition of one message, visible only
  // to this account. Telegram marks the message as listened when transcribing, so voice.ts calls it only for
  // messages already listened to (mediaUnread not set). readMessageContents itself stays blocked.
  'messages.transcribeAudio',
]);

const FILE_LOCATIONS = new Set(['inputPhotoFileLocation', 'inputDocumentFileLocation']);
const isDc = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 5;

/** Argument checks for the methods that are not plain reads of the chat list or history. */
function checkArguments(name: string, r: Record<string, unknown>): void {
  switch (name) {
    case 'upload.getFile': {
      const loc = r.location as { _?: unknown } | undefined;
      if (!loc || !FILE_LOCATIONS.has(String(loc._))) throw new ReadOnlyViolation(`${name} of ${String(loc?._)}`);
      if (!(Number.isInteger(r.limit) && (r.limit as number) > 0 && (r.limit as number) <= 1048576)) {
        throw new ReadOnlyViolation(`${name} with limit ${String(r.limit)}`);
      }
      return;
    }
    case 'auth.exportAuthorization':
      if (!isDc(r.dcId)) throw new ReadOnlyViolation(`${name} to dc ${String(r.dcId)}`);
      return;
  }
}

export class ReadOnlyViolation extends Error {
  constructor(what: string) {
    super(`Read-only guard blocked Telegram request: ${what}`);
    this.name = 'ReadOnlyViolation';
  }
}

/** Throws ReadOnlyViolation unless the request is on the allowlist. */
export function checkRequest(request: unknown): void {
  const r = request as { _?: unknown } | null | undefined;
  const name = r && typeof r === 'object' && typeof r._ === 'string' ? r._ : undefined;
  if (!name) throw new ReadOnlyViolation('unknown object');
  if (!ALLOWED_METHODS.has(name)) throw new ReadOnlyViolation(name);
  checkArguments(name, r as Record<string, unknown>);
}

export function isAllowed(request: unknown): boolean {
  try {
    checkRequest(request);
    return true;
  } catch {
    return false;
  }
}

/** mtcute RPC middleware: rejects before the request reaches the network manager. */
export function readOnlyMiddleware(
  ctx: { request: unknown },
  next: (ctx: { request: unknown }) => Promise<unknown>,
): Promise<unknown> {
  try {
    checkRequest(ctx.request);
  } catch (err) {
    return Promise.reject(err);
  }
  return next(ctx);
}

const INSTALLED = Symbol.for('telegram-mcp.readonly-guard');

type SendRpc = (this: unknown, request: unknown, ...rest: unknown[]) => Promise<unknown>;

/** The very file @mtcute/core loads, so we patch the same class instance it uses. */
function sessionConnectionFile(): string {
  const require = createRequire(import.meta.url);
  // The package's "exports" hides internals; resolve its ESM entry and walk to network/ from there.
  const entry = require.resolve('@mtcute/core').replace(/index\.cjs$/, 'index.js');
  const file = path.join(path.dirname(entry), 'network', 'session-connection.js');
  if (!fs.existsSync(file)) {
    throw new Error(`mtcute internals changed: ${file} not found, refusing to run without read-only guard`);
  }
  return file;
}

/**
 * Patch mtcute's SessionConnection.sendRpc. Idempotent. Fails closed: if the library internals changed
 * and the hook point is gone, we throw instead of running unguarded.
 */
export async function installReadOnlyGuard(): Promise<void> {
  const mod = (await import(pathToFileURL(sessionConnectionFile()).href)) as {
    SessionConnection?: { prototype: { sendRpc?: SendRpc; [INSTALLED]?: boolean } };
  };
  const proto = mod.SessionConnection?.prototype;
  if (!proto || typeof proto.sendRpc !== 'function') {
    throw new Error('mtcute internals changed: SessionConnection.sendRpc() not found, refusing to run without read-only guard');
  }
  if (proto[INSTALLED]) return;
  const original = proto.sendRpc;
  proto.sendRpc = function guardedSendRpc(this: unknown, request: unknown, ...rest: unknown[]) {
    try {
      checkRequest(request);
    } catch (err) {
      return Promise.reject(err); // never serialized, never reaches the socket
    }
    return original.call(this, request, ...rest);
  };
  proto[INSTALLED] = true;
}

export function isGuardInstalled(proto: object): boolean {
  return (proto as { [INSTALLED]?: boolean })[INSTALLED] === true;
}

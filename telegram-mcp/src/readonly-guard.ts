// Code-level read-only enforcement for GramJS.
//
// The Telegram session string gives FULL access to the account. Telegram has no "read-only session",
// so read-only exists only in code. This guard is the last line of defense:
//
// Every MTProto request GramJS sends (client.invoke(), sender.send(), pings, acks, the initial
// InvokeWithLayer(InitConnection(...))) is put into the sender's MessagePacker queue via append().
// We patch MessagePacker.prototype.append ONCE per process, so it covers the main sender and any
// sender created later (reconnects, other DCs). Anything outside the allowlist is rejected BEFORE
// it is serialized onto the wire. Deny by default: a new GramJS feature cannot slip through.
//
// Notably absent (blocked): messages.ReadHistory / channels.ReadHistory / ReadMentions / ReadReactions
// (would mark messages as read), every Send*/Edit*/Delete*/Forward*, account.* (incl. UpdateStatus),
// auth.* (incl. ResetAuthorizations, ExportAuthorization), contacts.* except ResolveUsername,
// messages.SearchGlobal (would see chats outside the whitelist), upload.* (no media download).
//
// The login CLI (src/login.ts) does NOT install this guard, because signing in needs auth.* calls.
// The server and the list-chats CLI always do.

import { Api } from 'telegram';
import { MessagePacker } from 'telegram/extensions/MessagePacker.js';

type TlClass = { className: string; CONSTRUCTOR_ID: number };

// Allowed requests, by class. We compare className AND constructor id, so a renamed object can't pass.
const ALLOWED_CLASSES: TlClass[] = [
  // MTProto service messages the library sends by itself
  Api.MsgsAck,
  Api.MsgsStateInfo,
  Api.Ping,
  Api.PingDelayDisconnect,
  // Connection setup: InvokeWithLayer(InitConnection(help.GetConfig)). Wrapped queries are checked too.
  Api.InvokeWithLayer,
  Api.InitConnection,
  Api.InvokeWithoutUpdates,
  Api.help.GetConfig,
  // Keep-alive the library sends every 30 min
  Api.updates.GetState,
  // Reading
  Api.messages.GetDialogs,
  Api.messages.GetPeerDialogs,
  Api.messages.GetHistory, // does NOT mark as read (unlike ReadHistory)
  Api.messages.Search, // per-chat search only
  Api.messages.GetMessages,
  Api.channels.GetMessages,
  // Resolving names/ids of whitelisted chats
  Api.contacts.ResolveUsername,
  Api.users.GetUsers,
  Api.messages.GetChats,
  Api.channels.GetChannels,
];

const ALLOWED = new Map<string, number>(ALLOWED_CLASSES.map((c) => [c.className, c.CONSTRUCTOR_ID]));

// Wrappers whose inner request must also be checked.
const WRAPPERS = new Set(['InvokeWithLayer', 'InitConnection', 'InvokeWithoutUpdates']);

export class ReadOnlyViolation extends Error {
  constructor(what: string) {
    super(`Read-only guard blocked Telegram request: ${what}`);
    this.name = 'ReadOnlyViolation';
  }
}

type TlRequest = { className?: unknown; CONSTRUCTOR_ID?: unknown; query?: unknown };

/** Throws ReadOnlyViolation unless the request (and any wrapped query) is on the allowlist. */
export function checkRequest(request: unknown, depth = 0): void {
  if (depth > 4) throw new ReadOnlyViolation('nesting too deep');
  const r = request as TlRequest | null;
  const name = r && typeof r.className === 'string' ? r.className : undefined;
  if (!name) throw new ReadOnlyViolation('unknown object');
  const expectedId = ALLOWED.get(name);
  if (expectedId === undefined || r!.CONSTRUCTOR_ID !== expectedId) throw new ReadOnlyViolation(name);
  if (WRAPPERS.has(name)) checkRequest(r!.query, depth + 1);
}

export function isAllowed(request: unknown): boolean {
  try {
    checkRequest(request);
    return true;
  } catch {
    return false;
  }
}

const INSTALLED = Symbol.for('telegram-mcp.readonly-guard');

type State = { request: unknown; reject?: (err: unknown) => void; finished?: { resolve: () => void } };
type Packer = { append: (state: State | undefined, ...rest: unknown[]) => unknown };

/**
 * Patch GramJS's send queue. Idempotent. Fails closed: if the library internals changed and the
 * hook point is gone, we throw instead of running unguarded.
 */
export function installReadOnlyGuard(): void {
  const proto = (MessagePacker as unknown as { prototype: Packer & { [INSTALLED]?: boolean } }).prototype;
  if (proto[INSTALLED]) return;
  if (typeof proto.append !== 'function') {
    throw new Error('GramJS internals changed: MessagePacker.append() not found, refusing to run without read-only guard');
  }
  const original = proto.append;
  proto.append = function guardedAppend(this: Packer, state: State | undefined, ...rest: unknown[]) {
    // GramJS sometimes appends `undefined` as a wake-up marker; that sends nothing.
    if (state !== undefined && state !== null) {
      try {
        checkRequest(state.request);
      } catch (err) {
        state.finished?.resolve();
        state.reject?.(err);
        return undefined; // never reaches the queue, never serialized
      }
    }
    return original.call(this, state, ...rest);
  };
  proto[INSTALLED] = true;
}

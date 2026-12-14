// Code-level read-only enforcement.
//
// Every IMAP command ImapFlow sends goes through its internal `exec(command, attributes)`.
// We wrap that method on each client instance and reject anything outside a small allowlist
// BEFORE it reaches the wire. So even a bug in our code (or in a library update) cannot
// send STORE / COPY / MOVE / EXPUNGE / APPEND / DELETE / SELECT etc.

import type { ImapFlow } from 'imapflow';

const ALLOWED_COMMANDS = new Set([
  'CAPABILITY',
  'ID',
  'LOGIN',
  'AUTHENTICATE',
  'ENABLE',
  'COMPRESS',
  'NAMESPACE',
  'LIST',
  'XLIST',
  'LSUB',
  'STATUS',
  'EXAMINE', // read-only open; SELECT is deliberately absent
  'SEARCH',
  'UID SEARCH',
  'FETCH',
  'UID FETCH',
  'UNSELECT', // leaves the mailbox without the implicit expunge CLOSE could imply
  'NOOP',
  'LOGOUT',
]);

// FETCH data items that set \Seen as a side effect (RFC 3501 6.4.5).
const SEEN_SETTING_ITEMS = new Set(['RFC822', 'RFC822.TEXT']);

export class ReadOnlyViolation extends Error {
  constructor(message: string) {
    super(`Read-only guard blocked IMAP command: ${message}`);
    this.name = 'ReadOnlyViolation';
  }
}

type Token = { type?: string; value?: unknown; section?: unknown };

/** Walk the attribute tree and throw on any FETCH item that could mark a message as read. */
function assertPeekOnly(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(assertPeekOnly);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const t = node as Token;
  if (typeof t.value === 'string') {
    const v = t.value.toUpperCase();
    if (SEEN_SETTING_ITEMS.has(v)) throw new ReadOnlyViolation(`FETCH ${v}`);
    // BODY[...] and BINARY[...] (without .PEEK) set \Seen. Bare BODY without a section is BODYSTRUCTURE-lite and harmless.
    if ((v === 'BODY' || v === 'BINARY') && t.section !== undefined) {
      throw new ReadOnlyViolation(`FETCH ${v}[] without .PEEK`);
    }
  }
  if (Array.isArray(t.value)) assertPeekOnly(t.value);
  if (Array.isArray(t.section)) assertPeekOnly(t.section);
}

export function checkCommand(command: string, attributes: unknown): void {
  const cmd = String(command).toUpperCase().trim();
  if (!ALLOWED_COMMANDS.has(cmd)) throw new ReadOnlyViolation(cmd);
  if (cmd === 'FETCH' || cmd === 'UID FETCH') assertPeekOnly(attributes);
}

export function installReadOnlyGuard(client: ImapFlow): void {
  const anyClient = client as unknown as {
    exec: (command: string, attributes?: unknown, options?: unknown) => Promise<unknown>;
  };
  if (typeof anyClient.exec !== 'function') {
    // Fail closed: if a library update renames the method we refuse to run instead of running unguarded.
    throw new Error('ImapFlow internals changed: exec() not found, refusing to run without read-only guard');
  }
  const original = anyClient.exec.bind(client);
  anyClient.exec = (command, attributes, options) => {
    try {
      checkCommand(command, attributes);
    } catch (err) {
      return Promise.reject(err);
    }
    return original(command, attributes, options);
  };
}

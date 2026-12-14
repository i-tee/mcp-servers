// Read-only IMAP access. Only three operations exist: listFolders, searchMessages, getMessage.
// There is no generic "run command" path, every mailbox is opened with EXAMINE,
// bodies are fetched with BODY.PEEK[], and installReadOnlyGuard() blocks anything else on the wire.

import { ImapFlow, type FetchMessageObject, type MessageAddressObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import type { Config } from './config.js';
import { installReadOnlyGuard } from './readonly-guard.js';

export interface FolderInfo {
  path: string;
  name: string;
  specialUse?: string;
  delimiter?: string;
}

export interface MessageSummary {
  uid: number;
  date?: string;
  from?: string;
  to?: string;
  subject?: string;
  seen: boolean;
  size?: number;
}

export interface MessageDetail extends MessageSummary {
  cc?: string;
  replyTo?: string;
  messageId?: string;
  inReplyTo?: string;
  text: string;
  textTruncated: boolean;
  sourceTruncated: boolean;
  attachments: { filename?: string; contentType: string; size: number }[];
}

export interface SearchParams {
  folder: string;
  since?: string; // YYYY-MM-DD
  before?: string; // YYYY-MM-DD
  from?: string;
  subject?: string;
  limit?: number;
}

// Yandex limits parallel IMAP sessions; keep our own usage small.
const MAX_CONCURRENT = 2;
let active = 0;
const waiters: (() => void)[] = [];
async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  active++;
}
function release(): void {
  active--;
  waiters.shift()?.();
}

function fmtAddrs(list?: MessageAddressObject[]): string | undefined {
  if (!list?.length) return undefined;
  return list.map((a) => (a.name ? `${a.name} <${a.address ?? ''}>` : (a.address ?? ''))).join(', ');
}

function fmtParsed(a?: AddressObject | AddressObject[]): string | undefined {
  if (!a) return undefined;
  const arr = Array.isArray(a) ? a : [a];
  return arr.map((x) => x.text).join(', ') || undefined;
}

function toIso(d: Date | string | undefined): string | undefined {
  if (!d) return undefined;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseDay(s: string, field: string): Date {
  if (!DATE_RE.test(s)) throw new Error(`${field} must be YYYY-MM-DD`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`${field} is not a valid date`);
  return d;
}

export class ReadOnlyMailbox {
  constructor(private readonly cfg: Config) {}

  private async withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    await acquire();
    const client = new ImapFlow({
      host: this.cfg.imap.host,
      port: this.cfg.imap.port,
      secure: this.cfg.imap.secure,
      auth: { user: this.cfg.imap.user, pass: this.cfg.imap.password },
      tls: { rejectUnauthorized: this.cfg.imap.rejectUnauthorized },
      logger: false, // never log protocol traffic: it would contain mail content
      disableAutoIdle: true,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });
    installReadOnlyGuard(client);
    // Errors on an idle socket must not crash the process.
    client.on('error', () => {});
    try {
      await client.connect();
      return await fn(client);
    } catch (err) {
      const e = err as { authenticationFailed?: boolean; responseText?: string };
      if (e?.authenticationFailed || /AUTHENTICATIONFAILED/i.test(e?.responseText ?? '')) {
        throw new Error('IMAP AUTHENTICATIONFAILED: IMAP is not enabled in Yandex Mail settings, or the app password is wrong/revoked');
      }
      throw err;
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
      release();
    }
  }

  /** EXAMINE the folder and double-check the server agrees it is read-only. */
  private async examine(client: ImapFlow, folder: string): Promise<void> {
    const box = await client.mailboxOpen(folder, { readOnly: true });
    if (!box.readOnly) {
      throw new Error(`Server did not open "${folder}" read-only, refusing to continue`);
    }
  }

  async listFolders(): Promise<FolderInfo[]> {
    return this.withClient(async (client) => {
      const list = await client.list();
      // ImapFlow already decodes modified UTF-7 folder names into normal UTF-8.
      return list.map((f) => ({
        path: f.path,
        name: f.name,
        specialUse: f.specialUse || undefined,
        delimiter: f.delimiter || undefined,
      }));
    });
  }

  async searchMessages(p: SearchParams): Promise<{ total: number; returned: number; messages: MessageSummary[] }> {
    const limits = this.cfg.limits;
    const since = p.since
      ? parseDay(p.since, 'since')
      : new Date(Date.now() - limits.defaultSinceDays * 86_400_000);
    const before = p.before ? parseDay(p.before, 'before') : undefined;
    const limit = Math.min(Math.max(p.limit ?? 20, 1), limits.maxSearchResults);

    return this.withClient(async (client) => {
      await this.examine(client, p.folder);
      const query: Record<string, unknown> = { since };
      if (before) query.before = before;
      if (p.from) query.from = p.from;
      if (p.subject) query.subject = p.subject;

      const uids = (await client.search(query, { uid: true })) || [];
      // Newest first: highest UIDs are the most recently added messages.
      const picked = [...uids].sort((a, b) => b - a).slice(0, limit);
      const messages: MessageSummary[] = [];
      if (picked.length) {
        const rows: FetchMessageObject[] = await client.fetchAll(
          picked.join(','),
          { uid: true, envelope: true, flags: true, size: true, internalDate: true },
          { uid: true },
        );
        for (const m of rows) {
          messages.push({
            uid: m.uid,
            date: toIso(m.envelope?.date) ?? toIso(m.internalDate),
            from: fmtAddrs(m.envelope?.from),
            to: fmtAddrs(m.envelope?.to),
            subject: m.envelope?.subject,
            seen: m.flags?.has('\\Seen') ?? false,
            size: m.size,
          });
        }
        messages.sort((a, b) => b.uid - a.uid);
      }
      return { total: uids.length, returned: messages.length, messages };
    });
  }

  async getMessage(folder: string, uid: number): Promise<MessageDetail | null> {
    const limits = this.cfg.limits;
    return this.withClient(async (client) => {
      await this.examine(client, folder);
      const meta = await client.fetchOne(String(uid), { uid: true, flags: true, size: true, envelope: true }, { uid: true });
      if (!meta) return null;

      // BODY.PEEK[]<0.maxBytes>: never sets \Seen, never pulls huge attachments in full.
      const msg = await client.fetchOne(
        String(uid),
        { uid: true, source: { start: 0, maxLength: limits.maxMessageBytes } },
        { uid: true },
      );
      if (!msg || !msg.source) return null;
      const sourceTruncated = (meta.size ?? 0) > limits.maxMessageBytes;

      const parsed = await simpleParser(msg.source, { skipImageLinks: true });
      let text = (parsed.text ?? '').trim();
      const textTruncated = text.length > limits.maxBodyChars;
      if (textTruncated) text = text.slice(0, limits.maxBodyChars);

      return {
        uid,
        date: toIso(parsed.date) ?? toIso(meta.envelope?.date),
        from: fmtParsed(parsed.from),
        to: fmtParsed(parsed.to),
        cc: fmtParsed(parsed.cc),
        replyTo: fmtParsed(parsed.replyTo),
        subject: parsed.subject,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        seen: meta.flags?.has('\\Seen') ?? false,
        size: meta.size,
        text,
        textTruncated,
        sourceTruncated,
        // Listed only. Contents are never downloaded or returned.
        attachments: parsed.attachments.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          size: a.size,
        })),
      };
    });
  }
}

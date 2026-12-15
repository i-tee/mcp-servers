// Read-only IMAP access. Only three operations exist: listFolders, searchMessages, getMessage.
// There is no generic "run command" path, every mailbox is opened with EXAMINE,
// bodies are fetched with BODY.PEEK[], and installReadOnlyGuard() blocks anything else on the wire.

import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject } from 'imapflow';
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
  attachments: AttachmentInfo[];
}

export interface AttachmentInfo {
  /** Body part number for get_attachment, e.g. "2" or "1.2". */
  part?: string;
  filename?: string;
  contentType: string;
  /** Approximate decoded size in bytes. */
  size: number;
  /** Shown inside the HTML body (a picture of the letter itself) rather than attached. */
  inline?: true;
}

export interface AttachmentContent {
  info: AttachmentInfo;
  bytes: Buffer;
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

/** "=?UTF-8?B?...?=" words in a filename (imapflow leaves them as is). RFC 2231 names are decoded by imapflow. */
function decodeWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=\s*/g, (all, charset: string, enc: string, text: string) => {
    try {
      const bytes =
        enc.toUpperCase() === 'B'
          ? Buffer.from(text, 'base64')
          : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return new TextDecoder(charset.toLowerCase().split('*')[0]).decode(bytes);
    } catch {
      return all;
    }
  });
}

/**
 * Attachments from BODYSTRUCTURE: every leaf that is not the letter's own text. Unlike the parsed source this
 * also sees attachments beyond the MAX_MESSAGE_BYTES cut, and gives each a part number to download it by.
 * A forwarded message (message/rfc822) counts as one attachment.
 */
export function listAttachments(root: MessageStructureObject | undefined): AttachmentInfo[] {
  const out: AttachmentInfo[] = [];
  const walk = (node: MessageStructureObject, parent: string) => {
    const type = String(node.type ?? '').toLowerCase();
    if (type.startsWith('multipart/')) {
      for (const child of node.childNodes ?? []) walk(child, type);
      return;
    }
    const rawName = node.dispositionParameters?.filename ?? node.parameters?.name;
    const filename = rawName ? decodeWords(String(rawName)) : undefined;
    const disposition = String(node.disposition ?? '').toLowerCase();
    const isBodyText = (type === 'text/plain' || type === 'text/html') && disposition !== 'attachment' && !filename;
    if (isBodyText) return;
    // A single-part message whose only part is, say, a PDF: it is still an attachment ("1" or "TEXT").
    const size = Math.round((node.size ?? 0) * (String(node.encoding ?? '').toLowerCase() === 'base64' ? 0.74 : 1));
    out.push({
      part: node.part ?? (parent ? undefined : '1'),
      ...(filename ? { filename } : {}),
      contentType: type || 'application/octet-stream',
      size,
      // Pictures of the letter itself: inline, or referenced by Content-ID from the HTML of a multipart/related.
      ...(disposition === 'inline' || (node.id && parent === 'multipart/related') ? { inline: true as const } : {}),
    });
  };
  if (root) walk(root, '');
  return out;
}

function findPart(node: MessageStructureObject | undefined, part: string): MessageStructureObject | undefined {
  if (!node) return undefined;
  if ((node.part ?? '1') === part && !String(node.type).toLowerCase().startsWith('multipart/')) return node;
  for (const child of node.childNodes ?? []) {
    const hit = findPart(child, part);
    if (hit) return hit;
  }
  return undefined;
}

/** Undo the part's Content-Transfer-Encoding. */
export function decodeTransfer(raw: Buffer, encoding: string | undefined): Buffer {
  switch (String(encoding ?? '').toLowerCase()) {
    case 'base64':
      return Buffer.from(raw.toString('latin1'), 'base64'); // whitespace and line breaks are skipped
    case 'quoted-printable': {
      const text = raw.toString('latin1').replace(/=\r?\n/g, '');
      return Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    }
    default:
      return raw; // 7bit, 8bit, binary
  }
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
      const meta = await client.fetchOne(
        String(uid),
        { uid: true, flags: true, size: true, envelope: true, bodyStructure: true },
        { uid: true },
      );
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
        // Listed here; get_attachment shows one (images as pictures, text files as text).
        attachments: meta.bodyStructure
          ? listAttachments(meta.bodyStructure)
          : parsed.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size })),
      };
    });
  }

  /**
   * One attachment by its part number from get_message. Downloaded with BODY.PEEK[part] / BINARY.PEEK[part]
   * (imapflow's download), so the message stays unread; capped at maxAttachmentBytes.
   */
  async getAttachment(folder: string, uid: number, part: string): Promise<AttachmentContent | null> {
    if (!/^\d+(\.\d+)*$/.test(part)) throw new Error('part must look like "2" or "1.2" (from get_message attachments)');
    const max = this.cfg.limits.maxAttachmentBytes;
    return this.withClient(async (client) => {
      await this.examine(client, folder);
      const meta = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
      if (!meta) return null;
      const info = listAttachments(meta.bodyStructure).find((a) => a.part === part);
      if (!info) throw new Error(`Message ${uid} has no attachment with part "${part}" (see "attachments" in get_message)`);
      if (info.size > max) throw new Error(`Attachment is too large to download (~${Math.round(info.size / 1048576)} MB, limit ${Math.round(max / 1048576)} MB)`);
      // BODY.PEEK[part] as is, decoded here from our own BODYSTRUCTURE: imapflow's download() re-reads the
      // part's MIME headers and gets nested parts (1.2.2) wrong on some servers. Capped like everything else.
      const node = findPart(meta.bodyStructure, part);
      const maxRaw = Math.ceil(max / 0.74) + 65536;
      const msg = await client.fetchOne(String(uid), { uid: true, bodyParts: [{ key: part, start: 0, maxLength: maxRaw }] } as never, { uid: true });
      const raw = msg ? (msg.bodyParts?.get(part) ?? [...(msg.bodyParts?.values() ?? [])][0]) : undefined;
      if (!raw) throw new Error(`Could not download part "${part}" of message ${uid}`);
      const bytes = decodeTransfer(raw, node?.encoding);
      if (bytes.length > max) throw new Error(`Attachment is larger than the ${Math.round(max / 1048576)} MB limit`);
      return { info, bytes };
    });
  }
}

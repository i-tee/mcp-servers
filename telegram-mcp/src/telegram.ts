// Telegram access, read-only and limited to a whitelist of chats.
//
// We call the raw MTProto methods ourselves (messages.GetHistory, messages.Search, ...) instead of
// GramJS's high-level helpers, so we know exactly which requests go out. The read-only guard
// (readonly-guard.ts) still checks every request at the transport level as a second layer.

import bigInt from 'big-integer';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { DEFAULT_RECENT_TYPES, recentLimit, type ChatPolicy, type ChatType, type Limits, type TelegramApiConfig } from './config.js';
import { installReadOnlyGuard } from './readonly-guard.js';

export type { ChatType };

/** The only thing the reader needs from GramJS. Tests pass a fake. */
export interface Invoker {
  invoke<R extends Api.AnyRequest>(request: R): Promise<R['__response']>;
}

export interface AllowedChat {
  /** Marked id as Telegram clients show it: user 123, basic group -456, channel/supergroup -100789. */
  id: string;
  title: string;
  type: ChatType;
  username?: string;
  /** The whitelist entry that matched this chat. */
  allowedAs: string;
  inputPeer: Api.TypeInputPeer;
}

export interface MessageOut {
  id: number;
  date: string;
  chat?: { id: string; title: string };
  from: string;
  from_id?: string;
  text: string;
  reply_to?: number;
  forwarded_from?: string;
  media?: string;
  service?: string;
  edited?: string;
}

/** Create a GramJS client with the read-only guard installed. Used by the server and the list-chats CLI. */
export function createGuardedClient(api: TelegramApiConfig, session: string, floodSleepMaxSec: number): TelegramClient {
  installReadOnlyGuard();
  return new TelegramClient(new StringSession(session), api.apiId, api.apiHash, {
    connectionRetries: 5,
    autoReconnect: true,
    floodSleepThreshold: floodSleepMaxSec,
    // Shows up in Telegram -> Settings -> Devices, so you can recognize and terminate it.
    deviceModel: 'Claude MCP (read-only)',
    systemVersion: 'Linux',
    appVersion: '0.1.0',
    // No info-level logs: they would include DC addresses and request names, never needed in prod.
    baseLogger: new Logger(LogLevel.ERROR),
  });
}

// ---------- small helpers ----------------------------------------------------------------

type AnyObj = Record<string, any>;
const cls = (o: unknown): string => (o && typeof o === 'object' ? String((o as AnyObj).className ?? '') : '');
const idStr = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
const iso = (unix: number): string => new Date(unix * 1000).toISOString();

export function markedPeerId(peer: AnyObj | undefined): string | undefined {
  switch (cls(peer)) {
    case 'PeerUser':
      return idStr(peer!.userId);
    case 'PeerChat':
      return `-${idStr(peer!.chatId)}`;
    case 'PeerChannel':
      return `-100${idStr(peer!.channelId)}`;
    default:
      return undefined;
  }
}

function userName(u: AnyObj): string {
  if (cls(u) !== 'User') return 'Unknown user';
  if (u.self) return 'me';
  if (u.deleted) return 'Deleted account';
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
  return name || (u.username ? `@${u.username}` : `user ${idStr(u.id)}`);
}

/** Index users and chats returned alongside messages/dialogs by marked id. */
class Entities {
  readonly byId = new Map<string, AnyObj>();

  constructor(result: AnyObj) {
    for (const u of (result.users ?? []) as AnyObj[]) this.byId.set(idStr(u.id), u);
    for (const c of (result.chats ?? []) as AnyObj[]) {
      const k = cls(c);
      if (k === 'Chat' || k === 'ChatForbidden') this.byId.set(`-${idStr(c.id)}`, c);
      else if (k === 'Channel' || k === 'ChannelForbidden') this.byId.set(`-100${idStr(c.id)}`, c);
    }
  }

  name(markedId: string | undefined): string {
    if (!markedId) return 'unknown';
    const e = this.byId.get(markedId);
    if (!e) return markedId;
    return cls(e) === 'User' ? userName(e) : String(e.title ?? markedId);
  }

  username(markedId: string): string | undefined {
    const u = this.byId.get(markedId)?.username;
    return typeof u === 'string' && u ? u : undefined;
  }

  /** Build an AllowedChat (with an InputPeer carrying the access hash) from an entity. */
  toChat(markedId: string, allowedAs: string): AllowedChat | undefined {
    const e = this.byId.get(markedId);
    if (!e) return undefined;
    const k = cls(e);
    if (k === 'User') {
      return {
        id: markedId,
        title: e.self ? 'Saved Messages (Избранное)' : userName(e),
        type: e.self ? 'self' : e.bot ? 'bot' : 'user',
        username: e.username || undefined,
        allowedAs,
        inputPeer: e.self
          ? new Api.InputPeerSelf()
          : new Api.InputPeerUser({ userId: e.id, accessHash: e.accessHash ?? bigInt.zero }),
      };
    }
    if (k === 'Chat' || k === 'ChatForbidden') {
      return {
        id: markedId,
        title: String(e.title ?? markedId),
        type: 'group',
        allowedAs,
        inputPeer: new Api.InputPeerChat({ chatId: e.id }),
      };
    }
    if (k === 'Channel' || k === 'ChannelForbidden') {
      return {
        id: markedId,
        title: String(e.title ?? markedId),
        type: e.broadcast ? 'channel' : 'supergroup',
        username: e.username || undefined,
        allowedAs,
        inputPeer: new Api.InputPeerChannel({ channelId: e.id, accessHash: e.accessHash ?? bigInt.zero }),
      };
    }
    return undefined;
  }
}

export const UNSUPPORTED_MEDIA =
  'not available: this message uses a Telegram feature newer than this server supports, ' +
  'so Telegram sent neither its text nor its content. It is not empty: open it in the Telegram app';

function describeMedia(media: AnyObj | undefined): string | undefined {
  const k = cls(media);
  if (!k || k === 'MessageMediaEmpty') return undefined;
  switch (k) {
    case 'MessageMediaPhoto':
      return 'photo';
    case 'MessageMediaDocument': {
      const doc = media!.document as AnyObj | undefined;
      if (cls(doc) !== 'Document') return 'file';
      const attrs = (doc!.attributes ?? []) as AnyObj[];
      const find = (name: string) => attrs.find((a) => cls(a) === name);
      const kb = Math.max(1, Math.round(Number(idStr(doc!.size) || 0) / 1024));
      const audio = find('DocumentAttributeAudio');
      const video = find('DocumentAttributeVideo');
      const sticker = find('DocumentAttributeSticker');
      const fileName = find('DocumentAttributeFilename')?.fileName as string | undefined;
      if (audio?.voice) return `voice message ${Math.round(audio.duration)}s`;
      if (video?.roundMessage) return `video message ${Math.round(video.duration)}s`;
      if (sticker) return `sticker ${sticker.alt ?? ''}`.trim();
      if (find('DocumentAttributeAnimated')) return 'GIF';
      if (video) return `video ${Math.round(video.duration)}s, ${kb} KB`;
      if (audio)
        return `audio ${[audio.performer, audio.title].filter(Boolean).join(' - ')} ${Math.round(audio.duration)}s`.replace(
          /\s+/g,
          ' ',
        );
      return `file ${fileName ?? doc!.mimeType ?? ''}, ${kb} KB`.replace(/\s+,/, ',');
    }
    case 'MessageMediaWebPage':
      return 'link preview';
    case 'MessageMediaGeo':
    case 'MessageMediaGeoLive':
      return 'location'; // coordinates deliberately left out
    case 'MessageMediaVenue':
      return `place: ${media!.title ?? ''}`;
    case 'MessageMediaContact':
      return `contact: ${[media!.firstName, media!.lastName].filter(Boolean).join(' ')}`; // phone number left out
    case 'MessageMediaUnsupported':
      // Telegram sends this when the message uses a feature newer than our API layer: the text is not in
      // the response at all (message is ""), so there is nothing to extract. Say so plainly.
      return UNSUPPORTED_MEDIA;
    case 'MessageMediaPoll': {
      const q = media!.poll?.question;
      return `poll: ${typeof q === 'string' ? q : (q?.text ?? '')}`;
    }
    default:
      return k.replace(/^MessageMedia/, '').toLowerCase();
  }
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [cut ${text.length - max} chars]`;
}

/** Page through the account's dialog list (messages.GetDialogs), newest first, up to `max` dialogs. */
export async function* iterDialogs(tg: Invoker, max: number): AsyncGenerator<AllowedChat> {
  let offsetDate = 0;
  let offsetId = 0;
  let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty();
  let scanned = 0;
  while (scanned < max) {
    const res = (await tg.invoke(
      new Api.messages.GetDialogs({ offsetDate, offsetId, offsetPeer, limit: Math.min(100, max - scanned), hash: bigInt.zero }),
    )) as AnyObj;
    const dialogs = (res.dialogs ?? []) as AnyObj[];
    if (!dialogs.length) return;
    const ents = new Entities(res);
    for (const d of dialogs) {
      const id = markedPeerId(d.peer);
      const chat = id ? ents.toChat(id, '') : undefined;
      if (chat) yield chat;
    }
    scanned += dialogs.length;
    // messages.Dialogs (not Slice) means this was the whole list.
    if (cls(res) !== 'messages.DialogsSlice') return;
    // Next page starts after the last dialog: its top message date/id and its peer.
    const last = dialogs[dialogs.length - 1];
    const lastId = markedPeerId(last.peer)!;
    const top = ((res.messages ?? []) as AnyObj[]).find((m) => m.id === last.topMessage && markedPeerId(m.peerId) === lastId);
    const lastPeer = ents.toChat(lastId, '');
    if (!top || !lastPeer) return;
    offsetDate = top.date;
    offsetId = top.id;
    offsetPeer = lastPeer.inputPeer;
  }
}

// ---------- the reader ---------------------------------------------------------------------

export class ChatNotAllowedError extends Error {
  constructor(chat: string) {
    super(`Chat "${chat}" is not in the whitelist (use list_chats to see allowed chats)`);
    this.name = 'ChatNotAllowedError';
  }
}

const RETRY_UNRESOLVED_MS = 10 * 60_000;
/** recent:N follows the dialog list: a chat that became active shows up, one that sank drops out. */
export const RECENT_REFRESH_MS = 10 * 60_000;
/** After a failed refresh the previous set stays in use and the next attempt comes this much later. */
const REFRESH_RETRY_MS = 60_000;

export class TelegramReader {
  private chats: AllowedChat[] = [];
  private unresolved: string[] = [];
  private resolvedAt = 0;
  private resolving?: Promise<void>;
  private readonly recent: number;
  private readonly explicit: string[];
  private readonly excluded: string[];
  private readonly recentTypes: Set<ChatType>;

  constructor(
    private readonly tg: Invoker,
    allowed: string[],
    private readonly limits: Limits,
    policy: Partial<ChatPolicy> = {},
  ) {
    this.recent = recentLimit(allowed);
    this.explicit = allowed.filter((a) => !a.toLowerCase().startsWith('recent:'));
    this.excluded = policy.excludedChats ?? [];
    this.recentTypes = new Set(policy.recentTypes ?? DEFAULT_RECENT_TYPES);
  }

  /** True if the chat matches a TG_EXCLUDED_CHATS entry (by marked id, @username or "me"). */
  private isExcluded(chat: AllowedChat): boolean {
    return this.excluded.some(
      (e) =>
        e === chat.id ||
        (e === 'me' && chat.type === 'self') ||
        (e.startsWith('@') && !!chat.username && e === `@${chat.username.toLowerCase()}`),
    );
  }

  /**
   * Turn whitelist entries into peers with access hashes. Unresolved entries are retried at most every
   * 10 min; with recent:N the whole set is rebuilt every 10 min.
   */
  async ensureResolved(): Promise<void> {
    const age = Date.now() - this.resolvedAt;
    const stale =
      this.resolvedAt === 0 ||
      (this.recent > 0 && age > RECENT_REFRESH_MS) ||
      (this.unresolved.length > 0 && age > RETRY_UNRESOLVED_MS);
    if (!stale) return;
    this.resolving ??= this.refresh().finally(() => {
      this.resolving = undefined;
    });
    await this.resolving;
  }

  private async refresh(): Promise<void> {
    try {
      await this.resolve();
    } catch (err) {
      // First resolution has nothing to fall back to. Later ones keep the previous set for a while.
      if (this.resolvedAt === 0) throw err;
      console.error(`telegram: refreshing the chat list failed, keeping the previous ${this.chats.length} chat(s)`);
      this.resolvedAt = Date.now() - Math.max(RECENT_REFRESH_MS, RETRY_UNRESOLVED_MS) + REFRESH_RETRY_MS;
    }
  }

  private async resolve(): Promise<void> {
    const found = new Map<string, AllowedChat>();
    const missing: string[] = [];
    const numeric: string[] = [];

    for (const entry of this.explicit) {
      if (entry === 'me') {
        const users = (await this.tg.invoke(new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }))) as AnyObj[];
        const ents = new Entities({ users });
        const chat = users[0] ? ents.toChat(idStr(users[0].id), entry) : undefined;
        if (chat) found.set(chat.id, chat);
        else missing.push(entry);
      } else if (entry.startsWith('@')) {
        try {
          const res = (await this.tg.invoke(new Api.contacts.ResolveUsername({ username: entry.slice(1) }))) as AnyObj;
          const chat = new Entities(res).toChat(markedPeerId(res.peer) ?? '', entry);
          if (chat) found.set(chat.id, chat);
          else missing.push(entry);
        } catch {
          missing.push(entry);
        }
      } else {
        numeric.push(entry);
      }
    }

    // Numeric ids need an access hash, which only comes with the dialog list, and recent:N is the head
    // of that list. One pass over the dialogs serves both.
    const want = new Set(numeric);
    const scan = Math.max(this.recent, want.size ? this.limits.maxDialogScan : 0);
    if (scan > 0) {
      let position = 0;
      for await (const chat of iterDialogs(this.tg, scan)) {
        if (want.delete(chat.id)) found.set(chat.id, { ...chat, allowedAs: chat.id });
        else if (position < this.recent && this.recentTypes.has(chat.type) && !found.has(chat.id)) {
          found.set(chat.id, { ...chat, allowedAs: `recent:${this.recent}` });
        }
        position += 1;
        if (!want.size && position >= this.recent) break;
      }
      missing.push(...want);
    }

    // The blacklist wins over everything, explicit entries included.
    this.chats = [...found.values()].filter((c) => !this.isExcluded(c));
    // An excluded explicit entry is not "missing": it is hidden on purpose.
    this.unresolved = missing.filter((m) => !this.excluded.includes(m));
    this.resolvedAt = Date.now();
  }

  async listChats(): Promise<{
    chats: Omit<AllowedChat, 'inputPeer'>[];
    not_found: string[];
    recent?: { limit: number; types: ChatType[]; excluded: number; refreshed_at: string };
  }> {
    await this.ensureResolved();
    return {
      chats: this.chats.map(({ inputPeer: _p, ...rest }) => rest),
      not_found: this.unresolved,
      ...(this.recent
        ? {
            recent: {
              limit: this.recent,
              types: [...this.recentTypes],
              excluded: this.excluded.length,
              refreshed_at: new Date(this.resolvedAt).toISOString(),
            },
          }
        : {}),
    };
  }

  /** Find a whitelisted chat by id, @username, "me" or its whitelist entry. Never resolves anything new. */
  async findChat(ref: string): Promise<AllowedChat> {
    await this.ensureResolved();
    const r = ref.trim().toLowerCase();
    const chat = this.chats.find(
      (c) =>
        c.id === r ||
        // "recent:N" names a whole set, not one chat
        (!c.allowedAs.startsWith('recent:') && c.allowedAs.toLowerCase() === r) ||
        (c.username && `@${c.username.toLowerCase()}` === r) ||
        (c.username && c.username.toLowerCase() === r) ||
        (r === 'me' && c.type === 'self'),
    );
    if (!chat) throw new ChatNotAllowedError(ref);
    return chat;
  }

  private format(chat: AllowedChat, result: AnyObj, withChat: boolean): MessageOut[] {
    const ents = new Entities(result);
    const out: MessageOut[] = [];
    for (const m of (result.messages ?? []) as AnyObj[]) {
      const k = cls(m);
      if (k !== 'Message' && k !== 'MessageService') continue;
      // Defense in depth: drop anything that is not from the requested chat.
      if (markedPeerId(m.peerId) !== chat.id) continue;
      const fromId = m.out ? undefined : (markedPeerId(m.fromId) ?? markedPeerId(m.peerId));
      const msg: MessageOut = {
        id: m.id,
        date: iso(m.date),
        from: m.out ? 'me' : ents.name(fromId),
        text: cut(String(m.message ?? ''), this.limits.maxTextChars),
      };
      if (withChat) msg.chat = { id: chat.id, title: chat.title };
      if (fromId && !m.out) msg.from_id = fromId;
      if (m.replyTo?.replyToMsgId) msg.reply_to = m.replyTo.replyToMsgId;
      if (m.fwdFrom) msg.forwarded_from = m.fwdFrom.fromName ?? ents.name(markedPeerId(m.fwdFrom.fromId));
      const media = describeMedia(m.media);
      if (media) msg.media = media;
      if (k === 'MessageService') msg.service = cls(m.action).replace(/^MessageAction/, '');
      if (m.editDate && !m.editHide) msg.edited = iso(m.editDate);
      out.push(msg);
    }
    return out;
  }

  /** Latest messages of one chat, newest first. Uses messages.GetHistory, which does not mark anything as read. */
  async getMessages(args: { chat: string; limit: number; since?: Date; before?: Date; offsetId?: number }) {
    const chat = await this.findChat(args.chat);
    const limit = Math.min(args.limit, this.limits.maxMessages);
    const res = (await this.tg.invoke(
      new Api.messages.GetHistory({
        peer: chat.inputPeer,
        offsetId: args.offsetId ?? 0,
        offsetDate: args.before ? Math.floor(args.before.getTime() / 1000) : 0,
        addOffset: 0,
        limit,
        maxId: 0,
        minId: 0,
        hash: bigInt.zero,
      }),
    )) as AnyObj;
    if (cls(res) === 'messages.MessagesNotModified')
      return { chat: { id: chat.id, title: chat.title }, messages: [], has_more: false };
    const all = this.format(chat, res, false);
    const sinceSec = args.since ? args.since.getTime() : undefined;
    const messages = sinceSec === undefined ? all : all.filter((m) => Date.parse(m.date) >= sinceSec);
    const reachedSince = messages.length < all.length;
    const hasMore = !reachedSince && all.length === limit;
    return {
      chat: { id: chat.id, title: chat.title, type: chat.type },
      messages,
      has_more: hasMore,
      ...(hasMore ? { next_offset_id: all[all.length - 1]!.id } : {}),
    };
  }

  /** Full-text search with messages.Search, only inside whitelisted chats (never SearchGlobal). */
  async search(args: { query: string; chat?: string; limit: number; since?: Date; before?: Date }) {
    // One messages.Search per chat: across all chats only the first maxSearchChats (the list is newest
    // first for recent:N), so recent:200 does not fire 200 requests and hit Telegram's rate limit.
    const all = args.chat ? [await this.findChat(args.chat)] : (await this.ensureResolved(), this.chats);
    const targets = all.slice(0, this.limits.maxSearchChats);
    const skipped = all.length - targets.length;
    const limit = Math.min(args.limit, this.limits.maxMessages);
    const results: MessageOut[] = [];
    const errors: { chat: string; error: string }[] = [];
    for (const chat of targets) {
      try {
        const res = (await this.tg.invoke(
          new Api.messages.Search({
            peer: chat.inputPeer,
            q: args.query,
            filter: new Api.InputMessagesFilterEmpty(),
            minDate: args.since ? Math.floor(args.since.getTime() / 1000) : 0,
            maxDate: args.before ? Math.floor(args.before.getTime() / 1000) : 0,
            offsetId: 0,
            addOffset: 0,
            limit,
            maxId: 0,
            minId: 0,
            hash: bigInt.zero,
          }),
        )) as AnyObj;
        results.push(...this.format(chat, res, true));
      } catch (err) {
        if (targets.length === 1) throw err;
        errors.push({ chat: chat.title, error: err instanceof Error ? err.message : String(err) });
      }
    }
    results.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    return {
      total: Math.min(results.length, limit),
      messages: results.slice(0, limit),
      ...(skipped > 0
        ? {
            searched_chats: targets.length,
            skipped_chats: skipped,
            note: `Searched only the first ${targets.length} of ${all.length} allowed chats. Pass "chat" to search an older one.`,
          }
        : {}),
      ...(errors.length ? { errors } : {}),
    };
  }
}

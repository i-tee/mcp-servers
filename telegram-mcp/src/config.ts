// Configuration is read once from environment variables (.env in Docker).
// Secrets (Telegram session, api_hash, owner password, tokens) live only here, never in code, logs or chat.

function req(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    throw new Error(`Missing required env var ${name}`);
  }
  return v.trim();
}

function opt(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : fallback;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Env var ${name} must be a positive integer`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

import { VOICE_METHODS, type VoiceConfig, type VoiceMethod } from './voice.js';

export type AuthMode = 'oauth' | 'token' | 'path';

export interface TelegramApiConfig {
  apiId: number;
  apiHash: string;
}

export interface Limits {
  /** Max messages per tool call (Telegram returns at most 100 per request anyway). */
  maxMessages: number;
  /** Long messages are cut to this many characters. */
  maxTextChars: number;
  /** FLOOD_WAIT shorter than this is waited out silently, longer ones become a tool error. */
  floodSleepMaxSec: number;
  /** How many dialogs to scan when resolving numeric ids from the whitelist. */
  maxDialogScan: number;
  /** search_messages without "chat" searches at most this many chats (one request each). */
  maxSearchChats: number;
  /** get_media downloads at most this many bytes of one file (photos are far smaller, this caps image files). */
  maxMediaBytes?: number;
}

export interface Config {
  port: number;
  /** Public base URL, e.g. https://tg-mcp.example.com (no trailing slash). */
  publicUrl: URL;
  authMode: AuthMode;
  ownerPassword?: string;
  allowedRedirectUris: string[];
  allowLoopbackRedirects: boolean;
  dataDir: string;
  accessTokenTtlSec: number;
  bearerToken?: string;
  pathSecret?: string;
  telegram: TelegramApiConfig & {
    /** StringSession created by `npm run login`. Equals full account access: keep it secret. */
    session: string;
    /** Raw whitelist entries: "@username", "me", a marked numeric id (123, -456, -100789) or "recent:N". */
    allowedChats: string[];
  } & ChatPolicy;
  limits: Limits;
  voice: VoiceConfig;
}

/** TG_TRANSCRIBE: methods to turn voice messages into text, in order ("telegram,whisper", "whisper", or empty = off). */
export function parseVoiceMethods(raw: string): VoiceMethod[] {
  const list = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const m of list) {
    if (!VOICE_METHODS.includes(m as VoiceMethod)) throw new Error(`TG_TRANSCRIBE: unknown method "${m}" (use telegram, whisper)`);
  }
  return [...new Set(list)] as VoiceMethod[];
}

export function loadVoiceConfig(): VoiceConfig {
  const whisperUrl = opt('WHISPER_URL', 'http://whisper:8080');
  if (!/^https?:\/\/[^/]+/.test(whisperUrl)) throw new Error('WHISPER_URL must be an http(s) URL');
  return {
    methods: parseVoiceMethods(opt('TG_TRANSCRIBE', '')),
    whisperUrl,
    maxSeconds: Math.min(int('TG_MAX_VOICE_SECONDS', 900), 3600),
    maxBytes: 25 * 1024 * 1024,
  };
}

export function loadTelegramApiConfig(): TelegramApiConfig {
  const apiId = Number.parseInt(req('TG_API_ID'), 10);
  if (!Number.isFinite(apiId) || apiId <= 0) throw new Error('TG_API_ID must be a positive integer');
  const apiHash = req('TG_API_HASH');
  if (!/^[0-9a-f]{32}$/i.test(apiHash)) throw new Error('TG_API_HASH must be 32 hex characters (from my.telegram.org)');
  return { apiId, apiHash };
}

export type ChatType = 'self' | 'user' | 'bot' | 'group' | 'supergroup' | 'channel';
export const CHAT_TYPES: readonly ChatType[] = ['self', 'user', 'bot', 'group', 'supergroup', 'channel'];
/** Channels are left out of recent:N by default: mostly noise and the usual source of injected text. */
export const DEFAULT_RECENT_TYPES: readonly ChatType[] = ['self', 'user', 'bot', 'group', 'supergroup'];
export const MAX_RECENT = 2000;

export interface ChatPolicy {
  /** Never visible, even if listed in TG_ALLOWED_CHATS or among the recent dialogs. */
  excludedChats: string[];
  /** Chat types that recent:N lets in. Explicit whitelist entries are not filtered by type. */
  recentTypes: ChatType[];
}

const CHAT_REF = /^(me|@[A-Za-z0-9_]{4,32}|-?\d{1,20})$/;
const RECENT_REF = /^recent:(\d{1,4})$/i;

function splitList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const normalize = (s: string) => (s.startsWith('@') || RECENT_REF.test(s) ? s.toLowerCase() : s);

export function parseAllowedChats(raw: string): string[] {
  const items = splitList(raw);
  let recent = 0;
  for (const item of items) {
    const m = RECENT_REF.exec(item);
    if (m) {
      const n = Number(m[1]);
      if (n < 1 || n > MAX_RECENT) throw new Error(`TG_ALLOWED_CHATS: "${item}" must be recent:1..recent:${MAX_RECENT}`);
      recent += 1;
      continue;
    }
    if (!CHAT_REF.test(item)) {
      throw new Error(`TG_ALLOWED_CHATS: "${item}" is not "me", an @username, a numeric chat id or recent:N`);
    }
  }
  if (recent > 1) throw new Error('TG_ALLOWED_CHATS: only one recent:N entry is allowed');
  return [...new Set(items.map(normalize))];
}

export function parseExcludedChats(raw: string): string[] {
  const items = splitList(raw);
  for (const item of items) {
    if (!CHAT_REF.test(item)) {
      throw new Error(`TG_EXCLUDED_CHATS: "${item}" is not "me", an @username or a numeric chat id`);
    }
  }
  return [...new Set(items.map(normalize))];
}

export function parseRecentTypes(raw: string): ChatType[] {
  const items = splitList(raw).map((s) => s.toLowerCase());
  for (const item of items) {
    if (!(CHAT_TYPES as readonly string[]).includes(item)) {
      throw new Error(`TG_RECENT_TYPES: "${item}" is not one of ${CHAT_TYPES.join(', ')}`);
    }
  }
  if (!items.length) throw new Error('TG_RECENT_TYPES must list at least one chat type');
  return [...new Set(items)] as ChatType[];
}

/** recent:N from the whitelist, or 0 when there is none. */
export function recentLimit(allowed: string[]): number {
  for (const a of allowed) {
    const m = RECENT_REF.exec(a);
    if (m) return Number(m[1]);
  }
  return 0;
}

/** Human description of what the server can see, for the consent page (Russian, like the page). */
export function describeWhitelist(allowed: string[], excluded: string[]): string {
  const recent = recentLimit(allowed);
  const explicit = allowed.length - (recent ? 1 : 0);
  const parts: string[] = [];
  if (recent) parts.push(`последние ${recent} чатов`);
  if (explicit) parts.push(`${explicit} чат(ов) из списка`);
  let s = parts.join(' и ');
  if (excluded.length) s += `, кроме ${excluded.length} исключённых`;
  return s;
}

export function loadLimits(): Limits {
  return {
    maxMessages: Math.min(int('MAX_MESSAGES', 100), 100),
    maxTextChars: int('MAX_TEXT_CHARS', 4000),
    floodSleepMaxSec: int('TG_FLOOD_SLEEP_MAX_SEC', 10),
    maxDialogScan: int('TG_MAX_DIALOG_SCAN', 1000),
    maxSearchChats: Math.min(int('TG_MAX_SEARCH_CHATS', 30), 200),
    maxMediaBytes: Math.min(int('TG_MAX_MEDIA_BYTES', 20 * 1024 * 1024), 50 * 1024 * 1024),
  };
}

export function loadChatPolicy(): ChatPolicy {
  return {
    excludedChats: parseExcludedChats(opt('TG_EXCLUDED_CHATS', '')),
    recentTypes: parseRecentTypes(opt('TG_RECENT_TYPES', DEFAULT_RECENT_TYPES.join(','))),
  };
}

export function loadConfig(): Config {
  const authMode = opt('AUTH_MODE', 'oauth') as AuthMode;
  if (!['oauth', 'token', 'path'].includes(authMode)) {
    throw new Error('AUTH_MODE must be one of: oauth, token, path');
  }

  const publicUrl = new URL(req('PUBLIC_URL').replace(/\/+$/, ''));

  const allowedChats = parseAllowedChats(req('TG_ALLOWED_CHATS'));
  if (allowedChats.length === 0) throw new Error('TG_ALLOWED_CHATS must list at least one chat');

  const cfg: Config = {
    port: int('PORT', 3000),
    publicUrl,
    authMode,
    allowedRedirectUris: opt('OAUTH_ALLOWED_REDIRECT_URIS', 'https://claude.ai/api/mcp/auth_callback')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowLoopbackRedirects: bool('OAUTH_ALLOW_LOOPBACK_REDIRECTS', false),
    dataDir: opt('DATA_DIR', '/data'),
    accessTokenTtlSec: int('OAUTH_ACCESS_TOKEN_TTL_SEC', 3600),
    telegram: {
      ...loadTelegramApiConfig(),
      session: req('TG_SESSION'),
      allowedChats,
      ...loadChatPolicy(),
    },
    limits: loadLimits(),
    voice: loadVoiceConfig(),
  };

  if (authMode === 'oauth') {
    cfg.ownerPassword = req('OWNER_PASSWORD');
    if (cfg.ownerPassword.length < 16) throw new Error('OWNER_PASSWORD must be at least 16 characters');
  }
  if (authMode === 'token') {
    cfg.bearerToken = req('MCP_BEARER_TOKEN');
    if (cfg.bearerToken.length < 32) throw new Error('MCP_BEARER_TOKEN must be at least 32 characters');
  }
  if (authMode === 'path') {
    cfg.pathSecret = req('MCP_PATH_SECRET');
    if (!/^[A-Za-z0-9_-]{32,}$/.test(cfg.pathSecret)) {
      throw new Error('MCP_PATH_SECRET must be 32+ chars of [A-Za-z0-9_-]');
    }
  }
  if (publicUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(publicUrl.hostname)) {
    throw new Error('PUBLIC_URL must be https (except localhost for testing)');
  }
  return cfg;
}

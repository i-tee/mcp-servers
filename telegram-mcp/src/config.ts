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
    /** Raw whitelist entries: "@username", "me", or a marked numeric id (123, -456, -100789). */
    allowedChats: string[];
  };
  limits: Limits;
}

export function loadTelegramApiConfig(): TelegramApiConfig {
  const apiId = Number.parseInt(req('TG_API_ID'), 10);
  if (!Number.isFinite(apiId) || apiId <= 0) throw new Error('TG_API_ID must be a positive integer');
  const apiHash = req('TG_API_HASH');
  if (!/^[0-9a-f]{32}$/i.test(apiHash)) throw new Error('TG_API_HASH must be 32 hex characters (from my.telegram.org)');
  return { apiId, apiHash };
}

export function parseAllowedChats(raw: string): string[] {
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!/^(me|@[A-Za-z0-9_]{4,32}|-?\d{1,20})$/.test(item)) {
      throw new Error(`TG_ALLOWED_CHATS: "${item}" is not "me", an @username or a numeric chat id`);
    }
  }
  return [...new Set(items.map((s) => (s.startsWith('@') ? s.toLowerCase() : s)))];
}

export function loadLimits(): Limits {
  return {
    maxMessages: Math.min(int('MAX_MESSAGES', 100), 100),
    maxTextChars: int('MAX_TEXT_CHARS', 4000),
    floodSleepMaxSec: int('TG_FLOOD_SLEEP_MAX_SEC', 10),
    maxDialogScan: int('TG_MAX_DIALOG_SCAN', 1000),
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
    },
    limits: loadLimits(),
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

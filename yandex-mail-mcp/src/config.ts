// Configuration is read once from environment variables (.env in Docker).
// Secrets (IMAP password, owner password, tokens) live only here, never in code or chat.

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

export interface Config {
  port: number;
  /** Public base URL, e.g. https://mail-mcp.example.com (no trailing slash). */
  publicUrl: URL;
  authMode: AuthMode;
  /** oauth: password typed on the consent page. */
  ownerPassword?: string;
  /** oauth: redirect URIs a client may register. */
  allowedRedirectUris: string[];
  /** oauth: also allow http://localhost|127.0.0.1:<any>/callback (Claude Code). */
  allowLoopbackRedirects: boolean;
  /** oauth: where clients/tokens are persisted. */
  dataDir: string;
  accessTokenTtlSec: number;
  /** token: static bearer token. */
  bearerToken?: string;
  /** path: secret path segment, endpoint becomes /mcp/<secret>. */
  pathSecret?: string;
  imap: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
    rejectUnauthorized: boolean;
  };
  limits: {
    defaultSinceDays: number;
    maxSearchResults: number;
    maxMessageBytes: number;
    maxBodyChars: number;
    /** get_attachment downloads at most this many (decoded) bytes of one attachment. */
    maxAttachmentBytes: number;
  };
}

export function loadConfig(): Config {
  const authMode = opt('AUTH_MODE', 'oauth') as AuthMode;
  if (!['oauth', 'token', 'path'].includes(authMode)) {
    throw new Error('AUTH_MODE must be one of: oauth, token, path');
  }

  const publicUrl = new URL(req('PUBLIC_URL').replace(/\/+$/, ''));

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
    imap: {
      host: opt('IMAP_HOST', 'imap.yandex.ru'),
      port: int('IMAP_PORT', 993),
      secure: bool('IMAP_SECURE', true),
      user: req('IMAP_USER'),
      password: req('IMAP_PASSWORD'),
      // Keep true in production. Only the local test against a self-signed mock sets it to false.
      rejectUnauthorized: bool('IMAP_TLS_REJECT_UNAUTHORIZED', true),
    },
    limits: {
      defaultSinceDays: int('DEFAULT_SINCE_DAYS', 30),
      maxSearchResults: int('MAX_SEARCH_RESULTS', 50),
      maxMessageBytes: int('MAX_MESSAGE_BYTES', 5 * 1024 * 1024),
      maxBodyChars: int('MAX_BODY_CHARS', 40_000),
      maxAttachmentBytes: Math.min(int('MAX_ATTACHMENT_BYTES', 15 * 1024 * 1024), 50 * 1024 * 1024),
    },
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

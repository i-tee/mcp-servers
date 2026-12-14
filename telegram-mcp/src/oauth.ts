// Minimal single-owner OAuth 2.1 authorization server for the MCP endpoint.
//
// Flow (what Claude does when you add the connector):
//   1. POST /mcp without a token -> 401 + WWW-Authenticate: resource_metadata=...
//   2. Claude reads /.well-known/oauth-protected-resource/mcp and /.well-known/oauth-authorization-server
//   3. Claude registers itself via DCR (POST /register); we only accept allow-listed redirect URIs
//   4. Browser opens /authorize -> our consent page asks for OWNER_PASSWORD
//   5. Code -> /token (PKCE S256 checked by the SDK) -> access + refresh tokens
//
// Tokens are random 32-byte strings; only their SHA-256 hashes are stored on disk.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { describeWhitelist, type Config } from './config.js';

const SCOPE = 'telegram.read';
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const REFRESH_TTL_SEC = 90 * 86_400;
const MAX_PASSWORD_TRIES_PER_REQUEST = 5;

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

function safeEqual(a: string, b: string): boolean {
  // Compare hashes so lengths are equal and timing does not leak the password.
  return crypto.timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

interface StoredToken {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

interface PersistedState {
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, StoredToken>; // key = sha256(token)
  refreshTokens: Record<string, StoredToken>; // key = sha256(token)
}

class FileStore {
  private state: PersistedState = { clients: {}, accessTokens: {}, refreshTokens: {} };
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'oauth-state.json');
    if (fs.existsSync(this.file)) {
      this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PersistedState;
    }
    this.prune();
  }

  get data(): PersistedState {
    return this.state;
  }

  prune(): void {
    const now = nowSec();
    for (const bag of [this.state.accessTokens, this.state.refreshTokens]) {
      for (const [k, v] of Object.entries(bag)) if (v.expiresAt < now) delete bag[k];
    }
  }

  save(): void {
    this.prune();
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

interface PendingAuth {
  clientId: string;
  params: AuthorizationParams;
  expires: number;
  tries: number;
}

interface IssuedCode {
  clientId: string;
  params: AuthorizationParams;
  expires: number;
}

export class OwnerOAuthProvider implements OAuthServerProvider {
  private readonly store: FileStore;
  private readonly pending = new Map<string, PendingAuth>();
  private readonly codes = new Map<string, IssuedCode>();

  constructor(private readonly cfg: Config) {
    this.store = new FileStore(cfg.dataDir);
  }

  // ---- client registry (DCR) ------------------------------------------------

  private redirectAllowed(uri: string): boolean {
    if (this.cfg.allowedRedirectUris.includes(uri)) return true;
    if (this.cfg.allowLoopbackRedirects) {
      try {
        const u = new URL(uri);
        return u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname) && u.pathname === '/callback';
      } catch {
        return false;
      }
    }
    return false;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => this.store.data.clients[clientId],
      registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) => {
        const bad = client.redirect_uris.filter((u) => !this.redirectAllowed(String(u)));
        if (bad.length) {
          throw new InvalidClientMetadataError(`redirect_uri not allowed on this server: ${bad.join(', ')}`);
        }
        const full: OAuthClientInformationFull = {
          ...client,
          client_id: crypto.randomUUID(),
          client_id_issued_at: nowSec(),
        };
        this.store.data.clients[full.client_id] = full;
        this.store.save();
        return full;
      },
    };
  }

  // ---- authorization ----------------------------------------------------------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const requestId = randomToken();
    this.pending.set(requestId, { clientId: client.client_id, params, expires: Date.now() + PENDING_TTL_MS, tries: 0 });
    res
      .status(200)
      .type('html')
      .send(this.consentPage(requestId, client, params));
  }

  private consentPage(
    requestId: string,
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    error?: string,
  ): string {
    const host = new URL(params.redirectUri).host;
    const name = client.client_name ?? 'Unknown client';
    return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Доступ к Telegram</title>
<style>body{font:16px system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px}
.box{border:1px solid #ccc;border-radius:10px;padding:20px}input,button{font:inherit;padding:8px;width:100%;box-sizing:border-box;margin-top:8px}
.err{color:#b00020}.muted{color:#666;font-size:14px}</style></head><body><div class="box">
<h2>Разрешить чтение Telegram?</h2>
<p><b>${esc(name)}</b> запрашивает доступ <b>только на чтение</b> к разрешённым чатам твоего Telegram (${esc(describeWhitelist(this.cfg.telegram.allowedChats, this.cfg.telegram.excludedChats))}).</p>
<p class="muted">Код вернётся на: <b>${esc(host)}</b>. Если это не claude.ai, нажми «Отклонить».</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/consent" autocomplete="off">
<input type="hidden" name="request_id" value="${esc(requestId)}">
<label>Пароль владельца<input type="password" name="password" required autofocus></label>
<button type="submit" name="action" value="allow">Разрешить</button>
<button type="submit" name="action" value="deny">Отклонить</button>
</form></div></body></html>`;
  }

  /** Express router for the consent form POST. Mounted by index.ts. */
  consentRouter(): Router {
    const router = express.Router();
    router.use(
      '/oauth/consent',
      rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
      express.urlencoded({ extended: false, limit: '4kb' }),
    );
    router.post('/oauth/consent', (req, res) => {
      const { request_id: requestId, password, action } = (req.body ?? {}) as Record<string, string>;
      const pending = requestId ? this.pending.get(requestId) : undefined;
      if (!pending || pending.expires < Date.now()) {
        if (requestId) this.pending.delete(requestId);
        res.status(400).type('text').send('Запрос устарел. Начни подключение заново из Claude.');
        return;
      }
      const target = new URL(pending.params.redirectUri);
      if (pending.params.state) target.searchParams.set('state', pending.params.state);

      if (action === 'deny') {
        this.pending.delete(requestId);
        target.searchParams.set('error', 'access_denied');
        res.redirect(302, target.href);
        return;
      }

      if (!password || !safeEqual(password, this.cfg.ownerPassword!)) {
        pending.tries += 1;
        if (pending.tries >= MAX_PASSWORD_TRIES_PER_REQUEST) {
          this.pending.delete(requestId);
          res.status(403).type('text').send('Слишком много попыток. Начни подключение заново.');
          return;
        }
        const client = this.store.data.clients[pending.clientId];
        res
          .status(401)
          .type('html')
          .send(this.consentPage(requestId, client, pending.params, 'Неверный пароль'));
        return;
      }

      this.pending.delete(requestId);
      const code = randomToken();
      this.codes.set(code, { clientId: pending.clientId, params: pending.params, expires: Date.now() + CODE_TTL_MS });
      target.searchParams.set('code', code);
      res.redirect(302, target.href);
    });
    return router;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.codes.get(code);
    if (!c || c.clientId !== client.client_id || c.expires < Date.now())
      throw new InvalidGrantError('Invalid authorization code');
    return c.params.codeChallenge;
  }

  // ---- tokens -----------------------------------------------------------------

  private issue(clientId: string, scopes: string[], resource?: URL): OAuthTokens {
    const access = randomToken();
    const refresh = randomToken();
    const base = { clientId, scopes, resource: resource?.href };
    this.store.data.accessTokens[sha256(access)] = { ...base, expiresAt: nowSec() + this.cfg.accessTokenTtlSec };
    this.store.data.refreshTokens[sha256(refresh)] = { ...base, expiresAt: nowSec() + REFRESH_TTL_SEC };
    this.store.save();
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: this.cfg.accessTokenTtlSec,
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const c = this.codes.get(code);
    this.codes.delete(code); // one-time use, even on failure
    if (!c || c.clientId !== client.client_id || c.expires < Date.now())
      throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri && redirectUri !== c.params.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    return this.issue(client.client_id, [SCOPE], c.params.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const key = sha256(refreshToken);
    const t = this.store.data.refreshTokens[key];
    if (!t || t.clientId !== client.client_id || t.expiresAt < nowSec()) throw new InvalidGrantError('Invalid refresh token');
    delete this.store.data.refreshTokens[key]; // rotation: old refresh token dies now
    return this.issue(client.client_id, t.scopes, t.resource ? new URL(t.resource) : undefined);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.store.data.accessTokens[sha256(token)];
    if (!t || t.expiresAt < nowSec()) throw new InvalidTokenError('Invalid or expired token');
    return {
      token,
      clientId: t.clientId,
      scopes: t.scopes,
      expiresAt: t.expiresAt,
      resource: t.resource ? new URL(t.resource) : undefined,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha256(request.token);
    for (const bag of [this.store.data.accessTokens, this.store.data.refreshTokens]) {
      if (bag[key]?.clientId === client.client_id) delete bag[key];
    }
    this.store.save();
  }

  /** Housekeeping for in-memory maps. */
  sweep(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expires < now) this.codes.delete(k);
  }
}

export const OAUTH_SCOPE = SCOPE;

import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Config } from './config.js';
import type { TelegramReader } from './telegram.js';
import { createMcpServer } from './tools.js';
import { OwnerOAuthProvider, OAUTH_SCOPE } from './oauth.js';

/** Express app: OAuth (or token/path auth) + the stateless MCP endpoint. index.ts starts it; tests start it with a fake reader. */
export function createApp(cfg: Config, reader: TelegramReader): { app: express.Express; mcpPath: string; stop: () => void } {
  const app = express();
  app.disable('x-powered-by');
  // Caddy runs in front of us; trust exactly one proxy hop so rate limits see the real client IP.
  app.set('trust proxy', 1);

  // Access log without bodies, query strings or the secret path segment.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      let p = req.originalUrl.split('?')[0];
      if (cfg.pathSecret) p = p.replaceAll(cfg.pathSecret, '***');
      console.log(`${new Date().toISOString()} ${req.ip} ${req.method} ${p} ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  const mcpPath = cfg.authMode === 'path' ? `/mcp/${cfg.pathSecret}` : '/mcp';
  const resourceUrl = new URL(mcpPath, cfg.publicUrl);

  const timers: NodeJS.Timeout[] = [];
  let auth: (req: Request, res: Response, next: NextFunction) => void = (_req, _res, next) => next();

  if (cfg.authMode === 'oauth') {
    const provider = new OwnerOAuthProvider(cfg);
    timers.push(setInterval(() => provider.sweep(), 60_000));
    timers.at(-1)!.unref();

    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl: cfg.publicUrl,
        resourceServerUrl: resourceUrl,
        scopesSupported: [OAUTH_SCOPE],
        resourceName: 'Telegram (read-only)',
        // Claude registers as a public client; a client that never expires avoids surprise re-auth.
        clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
      }),
    );
    app.use(provider.consentRouter());

    // Tokens are bound to this resource when the client sent RFC 8707 `resource`.
    const verifier = {
      verifyAccessToken: async (token: string) => {
        const info = await provider.verifyAccessToken(token);
        if (info.resource && info.resource.href.replace(/\/$/, '') !== resourceUrl.href.replace(/\/$/, '')) {
          throw new InvalidTokenError('Token was not issued for this resource');
        }
        return info;
      },
    };
    auth = requireBearerAuth({
      verifier,
      requiredScopes: [OAUTH_SCOPE],
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    });
  } else if (cfg.authMode === 'token') {
    const expected = crypto.createHash('sha256').update(cfg.bearerToken!).digest();
    auth = (req, res, next) => {
      const header = req.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const got = crypto.createHash('sha256').update(token).digest();
      if (!token || !crypto.timingSafeEqual(got, expected)) {
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
        return;
      }
      next();
    };
  }

  // Stateless Streamable HTTP: a fresh MCP server + transport per request, no session state to leak or lose.
  async function handleMcp(req: Request, res: Response): Promise<void> {
    const server = createMcpServer(reader, cfg.limits.maxMessages);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP request failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  }

  app.post(mcpPath, auth, express.json({ limit: '1mb' }), handleMcp);
  // No server-initiated streams and no sessions in stateless mode.
  app.all(mcpPath, auth, (_req, res) => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  return { app, mcpPath, stop: () => timers.forEach(clearInterval) };
}

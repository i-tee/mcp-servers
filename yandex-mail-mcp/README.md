# yandex-mail-mcp

Remote MCP-сервер, который даёт Claude **только чтение** Яндекс Почты по IMAP.
Node 22 + TypeScript + официальный `@modelcontextprotocol/sdk` (Streamable HTTP, stateless) + `imapflow` + `mailparser`.

Выбран Node, потому что ты его сейчас прокачиваешь. Python (FastMCP + `imaplib`) тоже реален, логика та же; скажи, если нужен.

## Что умеет

| Tool | Что делает |
|---|---|
| `list_folders` | Список папок (имена уже декодированы из modified UTF-7, есть флаги `\Inbox`, `\Sent`, `\Junk`) |
| `search_messages` | `folder`, `since`, `before` (YYYY-MM-DD), `from`, `subject`, `limit`. Всегда ограничено датой: без `since` ищет за `DEFAULT_SINCE_DAYS` дней. Свежие сверху |
| `get_message` | `folder` + `uid`: заголовки и текст (HTML переводится в текст). Вложения списком: `part`, имя, тип, примерный размер; `inline: true` – картинка внутри самого письма |
| `get_attachment` | `folder` + `uid` + `part`: картинка (JPEG, PNG, GIF, WebP, HEIF, TIFF, BMP) приходит изображением до 1568 px, без EXIF; текстовый файл (txt, csv, ics, json, xml) – текстом. PDF, Office, архивы, аудио, видео не открываются, только имя и размер. До `MAX_ATTACHMENT_BYTES` (15 МБ) |

## Почему он правда read-only

1. В коде нет «выполнить произвольную команду»: только четыре операции выше.
2. Папка открывается только через `EXAMINE` (`mailboxOpen(..., { readOnly: true })`), и сервер обязан ответить `[READ-ONLY]`, иначе запрос падает.
3. Тело берётся через `BODY.PEEK[]<0.N>`, вложение – через `BODY.PEEK[part]<0.N>`: письмо не помечается прочитанным, огромные вложения не тянутся целиком. Список вложений строится по `BODYSTRUCTURE`, поэтому видны и вложения за пределом `MAX_MESSAGE_BYTES`.
4. **Guard на уровне протокола** (`src/readonly-guard.ts`): все команды ImapFlow проходят через `exec()`, мы его оборачиваем и до отправки в сокет режем всё, кроме allowlist (`LOGIN`, `LIST`, `EXAMINE`, `UID SEARCH`, `UID FETCH`, `LOGOUT` и т.п.). `SELECT`, `STORE`, `COPY`, `MOVE`, `EXPUNGE`, `APPEND`, `DELETE`, `CREATE` и `FETCH BODY[]` без `.PEEK` блокируются. Если библиотека когда-то переименует `exec()`, сервер откажется стартовать запрос (fail closed).
5. Логирование IMAP выключено, в access-логе нет тел и query-строк.

## Деплой на VDS (Ubuntu + Docker + Caddy)

1. **DNS:** A-запись, например `mail-mcp.твойдомен` → IP VDS.
2. **Яндекс:** Почта → Настройки → Почтовые программы → включить IMAP. Яндекс ID → Безопасность → Пароли приложений → Почта → создать. Пароль сразу в `.env`, больше никуда.
3. **Код на сервер:**
   ```bash
   sudo mkdir -p /opt/yandex-mail-mcp && cd /opt/yandex-mail-mcp
   # скопируй сюда содержимое этой папки (scp/rsync/git)
   cp .env.example .env && chmod 600 .env
   openssl rand -base64 24   # -> OWNER_PASSWORD
   nano .env                 # PUBLIC_URL, IMAP_USER, IMAP_PASSWORD, OWNER_PASSWORD
   docker compose up -d --build
   curl -s http://127.0.0.1:3917/healthz   # {"ok":true}
   ```
4. **Caddy:** добавь блок из `deploy/Caddyfile.example` (вариант A для OAuth), поменяй домен, `sudo systemctl reload caddy`. Сертификат Caddy выпустит сам. Если Caddy у тебя в Docker, проксируй на `yandex-mail-mcp:3000` в общей docker-сети.
5. Проверка снаружи: `curl -i -X POST https://mail-mcp.твойдомен/mcp` должен вернуть `401` с `WWW-Authenticate: Bearer ... resource_metadata=...`.

## Защита доступа

Без защиты твоя почта открыта всем, кто узнает адрес. Режим выбирается `AUTH_MODE`.

### `oauth` (рекомендую, по умолчанию)

Встроенный маленький OAuth 2.1 сервер на одного владельца: DCR (`/register`), PKCE S256, refresh-токены с ротацией, discovery по RFC 9728/8414. Когда Claude подключается, в браузере открывается страница «Разрешить чтение почты?», где ты вводишь `OWNER_PASSWORD`.

- Регистрировать клиента можно только с redirect URI из `OAUTH_ALLOWED_REDIRECT_URIS` (по умолчанию `https://claude.ai/api/mcp/auth_callback`), так что чужое приложение код не получит.
- Пароль сравнивается за постоянное время, 10 попыток на 15 минут с IP, 5 попыток на один запрос.
- Токены случайные 32 байта, на диске (`/data/oauth-state.json`, volume) лежат только SHA-256 хэши.
- Доп. слой: в варианте A Caddyfile всё, кроме `/authorize` и `/oauth/consent` (их открывает твой браузер), пускается только с IP Anthropic.
- Для Claude Code поставь `OAUTH_ALLOW_LOOPBACK_REDIRECTS=true`.

**Минусы:** больше кода, чем в других режимах; при утечке `OWNER_PASSWORD` злоумышленник сможет пройти consent (но redirect только на claude.ai). Сбросить все сессии: `docker compose down && docker volume rm yandex-mail-mcp_oauth-data && docker compose up -d`.

### `path` (проще, слабее)

Эндпоинт становится `https://домен/mcp/<MCP_PATH_SECRET>`, плюс в Caddy allowlist IP Anthropic (`160.79.104.0/21`, `153.61.208.0/20`, [источник](https://platform.claude.com/docs/en/api/ip-addresses)), вариант B.

**Минусы:** секрет в URL, а URL попадает в логи и историю; IP Anthropic общие для всех клиентов, так что allowlist сам по себе не защищает, он только сужает круг. Годится как временный вариант.

### `token`

Статичный `Authorization: Bearer <MCP_BEARER_TOKEN>`. Удобно для Claude Code (`claude mcp add --transport http yandex-mail https://домен/mcp --header "Authorization: Bearer ..."`). В claude.ai заголовки для custom connector пока в бете только у части организаций, поэтому для приложения бери `oauth`.

## Подключение в Claude

Settings → Plugins (или Connections) → **Add custom connector** → URL `https://mail-mcp.твойдомен/mcp` (в режиме `path` с секретом). Client ID/secret не нужны: Claude зарегистрируется сам. Дальше Connect → откроется страница согласия → пароль владельца → готово.

## Если что-то утекло

- **Пароль приложения:** Яндекс ID → Безопасность → Пароли приложений → удалить. Создать новый, положить в `.env`, `docker compose up -d`.
- **OWNER_PASSWORD:** сменить в `.env`, перезапустить и сбросить volume с токенами (см. выше).
- Когда сервер больше не нужен: `docker compose down -v` и удалить пароль приложения.

## Ошибки

- `AUTHENTICATIONFAILED`: не включён IMAP в настройках почты или пароль приложения не тот/удалён.
- `Couldn't reach the MCP server` в Claude: проверь, что `curl` снаружи даёт 401 с `resource_metadata`, и что Caddy пускает IP Anthropic к `/.well-known/*`, `/register`, `/token`, `/mcp`.

## Разработка и тесты

```bash
npm ci && npm run typecheck && npm run build
# мок-IMAP для e2e (никогда не трогает Яндекс)
docker run -d --name gm -p 3025:3025 -p 3993:3993 \
  -e GREENMAIL_OPTS='-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=owner:testpass@example.com -Dgreenmail.users.login=email' \
  greenmail/standalone:2.1.3
python3 test/seed_greenmail.py
npm run test:e2e
```

e2e проходит весь OAuth-поток как Claude (401 → discovery → DCR → consent → token → refresh), вызывает все три tool через официальный MCP-клиент, проверяет guard на живом соединении и что ни одно письмо не получило `\Seen`.

## Конфиг

Все переменные с комментариями в `.env.example`. Лимиты: `MAX_SEARCH_RESULTS` (50), `MAX_MESSAGE_BYTES` (5 МБ на письмо), `MAX_BODY_CHARS` (40 000 символов текста, и текстового вложения тоже), `MAX_ATTACHMENT_BYTES` (15 МБ на вложение для `get_attachment`).

Картинки перекодирует `src/image.ts` (sharp), тот же файл, что в `telegram-mcp`.

// One-off interactive login. Run it yourself in the server terminal:
//   docker compose run --rm -it telegram-mcp node dist/login.js
//
// It asks for your phone number, the code Telegram sends to your app, and the cloud password (2FA)
// if you have one, then prints a session string for TG_SESSION in .env.
//
// The session string is FULL access to your account. It is printed once, here, and nowhere else:
// nothing is written to disk or logs. Paste it into .env, then run `clear`.
//
// This script never creates an account: if the number is not registered in Telegram, it stops.
// It does NOT install the read-only guard, because signing in needs auth.* requests.

import readline from 'node:readline';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { loadTelegramApiConfig } from './config.js';

/** Prompt on stderr; with hidden=true the typed characters are not echoed. */
function ask(question: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  if (hidden) {
    const r = rl as unknown as { _writeToOutput: (s: string) => void };
    r._writeToOutput = (s: string) => {
      if (s.startsWith(question) || s === '\r\n' || s === '\n') process.stderr.write(s.startsWith(question) ? question : s);
    };
  }
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stderr.write('\n');
      resolve(answer.trim());
    });
  });
}

const say = (s: string) => process.stderr.write(`${s}\n`);

async function main(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('Run this in an interactive terminal (docker compose run --rm -it ...)');
  const api = loadTelegramApiConfig();
  const client = new TelegramClient(new StringSession(''), api.apiId, api.apiHash, {
    connectionRetries: 3,
    deviceModel: 'Claude MCP (read-only)',
    systemVersion: 'Linux',
    appVersion: '0.1.0',
    baseLogger: new Logger(LogLevel.ERROR),
  });
  await client.connect();

  try {
    const phone = await ask('Номер телефона в международном формате (например +79991234567): ');
    if (!/^\+?\d{7,15}$/.test(phone.replace(/[\s()-]/g, ''))) throw new Error('Неверный формат номера');
    const phoneNumber = phone.replace(/[\s()-]/g, '');

    const { phoneCodeHash, isCodeViaApp } = await client.sendCode(api, phoneNumber);
    say(isCodeViaApp ? 'Код отправлен в приложение Telegram (чат «Telegram»).' : 'Код отправлен по SMS.');
    const code = (await ask('Код из Telegram: ', true)).replace(/\D/g, '');

    try {
      const res = await client.invoke(new Api.auth.SignIn({ phoneNumber, phoneCodeHash, phoneCode: code }));
      if (res instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('Этот номер не зарегистрирован в Telegram. Скрипт не создаёт аккаунты, выход.');
      }
    } catch (err) {
      if ((err as { errorMessage?: string }).errorMessage !== 'SESSION_PASSWORD_NEEDED') throw err;
      let tries = 0;
      await client.signInWithPassword(api, {
        password: async (hint) => ask(`Облачный пароль (2FA)${hint ? `, подсказка: ${hint}` : ''}: `, true),
        onError: async (e) => {
          tries += 1;
          say(`Ошибка: ${e.message}${tries < 3 ? ', попробуй ещё раз' : ''}`);
          return tries >= 3;
        },
      });
    }

    const me = await client.getMe();
    const session = client.session.save() as unknown as string;
    say('');
    say(`Вход выполнен: ${[me.firstName, me.lastName].filter(Boolean).join(' ')}${me.username ? ` (@${me.username})` : ''}`);
    say('Скопируй строку ниже в .env как TG_SESSION=... и потом выполни `clear`.');
    say('Это полный доступ к аккаунту: никуда больше её не отправляй.');
    say('----- TG_SESSION -----');
    process.stdout.write(`${session}\n`);
    say('----------------------');
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    say(`Не получилось: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

// One-off interactive login. Run it yourself in the server terminal:
//   docker compose run --rm -it telegram-mcp node dist/login.js
//
// It asks for your phone number, the code Telegram sends to your app, and the cloud password (2FA)
// if you have one, then prints a session string for TG_SESSION in .env.
//
// The session string is FULL access to your account. It is printed once, here, and nowhere else:
// nothing is written to disk or logs. Paste it into .env, then run `clear`.
//
// This script never creates an account: it only calls sendCode / signIn / checkPassword, never signUp.
// If the number is not registered in Telegram, signIn fails and the script stops.
// It does NOT install the read-only guard, because signing in needs auth.* requests.

import readline from 'node:readline';
import { loadTelegramApiConfig } from './config.js';
import { createClient } from './client.js';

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
const errText = (err: unknown) => (err as { text?: string }).text ?? (err instanceof Error ? err.message : String(err));

async function main(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('Run this in an interactive terminal (docker compose run --rm -it ...)');
  const api = loadTelegramApiConfig();
  const client = createClient(api, 10, false);
  await client.connect();

  try {
    const phone = (await ask('Номер телефона в международном формате (например +79991234567): ')).replace(/[\s()-]/g, '');
    if (!/^\+?\d{7,15}$/.test(phone)) throw new Error('Неверный формат номера');

    const sent = await client.sendCode({ phone });
    if (!('phoneCodeHash' in sent)) throw new Error('Неожиданный ответ Telegram: уже авторизовано');
    say(sent.type === 'app' ? 'Код отправлен в приложение Telegram (чат «Telegram»).' : `Код отправлен (${sent.type}).`);
    const code = (await ask('Код из Telegram: ', true)).replace(/\D/g, '');

    let me;
    try {
      me = await client.signIn({ phone, phoneCodeHash: sent.phoneCodeHash, phoneCode: code });
    } catch (err) {
      const text = errText(err);
      if (/PHONE_NUMBER_UNOCCUPIED|SIGN_UP|sign up/i.test(text)) {
        throw new Error('Этот номер не зарегистрирован в Telegram. Скрипт не создаёт аккаунты, выход.');
      }
      if (!/SESSION_PASSWORD_NEEDED/.test(text)) throw err;
      for (let tries = 1; ; tries++) {
        const hint = await client.getPasswordHint().catch(() => null);
        const password = await ask(`Облачный пароль (2FA)${hint ? `, подсказка: ${hint}` : ''}: `, true);
        try {
          me = await client.checkPassword(password);
          break;
        } catch (e) {
          say(`Ошибка: ${errText(e)}${tries < 3 ? ', попробуй ещё раз' : ''}`);
          if (tries >= 3) throw e;
        }
      }
    }

    const session = await client.exportSession();
    say('');
    say(`Вход выполнен: ${me.displayName}${me.username ? ` (@${me.username})` : ''}`);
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
    say(`Не получилось: ${errText(err)}`);
    process.exit(1);
  });

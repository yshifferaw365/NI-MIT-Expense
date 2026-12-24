/**
 * `npm run dashboard:set-token`: makes the dashboard accept your authorized access token from now on.
 *
 * It asks for the token (typed or pasted, never shown), saves it for this codespace in your private configuration
 * folder (outside the repository, readable by you only), and restarts the dashboard with it. Every later start, by
 * `npm run dashboard` in any terminal or by the codespace itself (postAttachCommand), uses the same saved token, so
 * restarts and branch updates no longer change which token is accepted, whatever the Codespaces secret or a
 * terminal's DASHBOARD_ACCESS_TOKEN holds.
 *
 *   npm run dashboard:set-token                  ask, save, restart the dashboard
 *   npm run dashboard:set-token -- --no-start    ask and save only
 *   npm run dashboard:set-token -- --clear       forget the saved token: starts use DASHBOARD_ACCESS_TOKEN again
 *
 * The token is never printed, logged, sent anywhere or put on a command line; only its length and check code are
 * shown, the same check code the sign-in page shows for a token it rejects.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MIN_TOKEN_LENGTH, checkCode, clearSavedToken, saveToken } from './access-token.mjs';

const SERVER = fileURLToPath(new URL('./dashboard-server.mjs', import.meta.url));

/** Why the token cannot be used, or null. Browsers can send only Latin-1 characters in the sign-in header. */
export function tokenProblem(token) {
  if (token.length < MIN_TOKEN_LENGTH) return `it has ${token.length} characters; at least ${MIN_TOKEN_LENGTH} are needed.`;
  if (/[^\x20-\x7e\xa0-\xff]/u.test(token)) return 'it contains characters a browser cannot send (for example curly quotes or long dashes).';
  return null;
}

/** Reads one line without showing it: from a terminal in raw mode (nothing echoed), otherwise from piped input. */
export function readHidden({ input = process.stdin, output = process.stdout, prompt = '' } = {}) {
  if (!input.isTTY) {
    return new Promise((resolve, reject) => {
      let text = '';
      input.setEncoding('utf8');
      input.on('data', chunk => { text += chunk; });
      input.on('end', () => resolve(text.split(/\r?\n/).find(line => line.trim()) ?? ''));
      input.on('error', reject);
    });
  }
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error, result) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      output.write('\n');
      if (error) reject(error); else resolve(result);
    };
    const onData = chunk => {
      // Pasted text can arrive wrapped in bracketed-paste markers; they are not part of the token.
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (ch === '\r' || ch === '\n') return finish(null, value);
        if (ch === '\u0003' || (ch === '\u0004' && !value)) return finish(Object.assign(new Error('Cancelled: nothing was changed.'), { cancelled: true }));
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('');
        else if (ch === '\u0015') value = '';
        else value += ch;
      }
    };
    input.setEncoding('utf8');
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--clear')) {
    const removed = clearSavedToken(env);
    console.log(removed
      ? 'Removed the saved dashboard token. From the next start, the dashboard uses DASHBOARD_ACCESS_TOKEN again: restart it with npm run dashboard -- --switch-token.'
      : 'No dashboard token was saved; the dashboard uses DASHBOARD_ACCESS_TOKEN.');
    return 0;
  }
  let token;
  try {
    token = (await readHidden({ prompt: 'Dashboard access token (typed or pasted; not shown), then Enter: ' })).trim();
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const problem = tokenProblem(token);
  if (problem) { console.error(`Token not saved: ${problem} Nothing was changed.`); return 1; }
  saveToken(env, token);
  console.log(`Saved the dashboard access token for this codespace: ${token.length} characters, check code ${checkCode(token)}.`);
  console.log('It is kept outside the repository, readable by you only, and used by every start of the dashboard, including after restarts and branch updates.');
  if (argv.includes('--no-start')) { console.log('Restart the dashboard to use it: npm run dashboard'); return 0; }
  console.log('Restarting the dashboard with it…');
  // The server reads the saved token itself: the token is not passed on the command line or in the environment.
  const server = spawn(process.execPath, [SERVER], { stdio: 'inherit', env });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => server.kill(signal));
  return new Promise(resolve => server.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; });
}

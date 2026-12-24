/**
 * `npm run dashboard:token`: which access token the dashboard would use, and which one the server already running
 * accepts, shown as check codes only (server/access-token.mjs). Nothing is changed, nothing is sent anywhere and no
 * token is printed.
 *
 * Compare the check codes with the one the sign-in page shows when it rejects a token.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MIN_TOKEN_LENGTH, TOKEN_VARIABLE, checkCode, sameToken } from './access-token.mjs';
import { portHolders, startedWithToken } from './older-server.mjs';

export function tokenStatus(env, { port = Number(env.PORT || 8080), serverFile = fileURLToPath(new URL('./dashboard-server.mjs', import.meta.url)), proc = '/proc', self = process.pid } = {}) {
  const lines = [];
  const mine = env[TOKEN_VARIABLE]?.trim() || null;
  if (!mine) lines.push(`${TOKEN_VARIABLE} is not set here: npm run dashboard would not start. In a codespace, add it as a Codespaces secret for this repository, then stop and restart the codespace.`);
  else if (mine.length < MIN_TOKEN_LENGTH) lines.push(`${TOKEN_VARIABLE} here has ${mine.length} characters; at least ${MIN_TOKEN_LENGTH} are needed, so npm run dashboard would not start.`);
  else lines.push(`${TOKEN_VARIABLE} here: ${mine.length} characters, check code ${checkCode(mine)}.`);
  const { older: running, other } = portHolders(port, serverFile, { proc, self });
  if (!running.length) lines.push(other ? `Port ${port} is used by another program, not the dashboard.` : `No dashboard server is running on port ${port}.`);
  for (const pid of running) {
    const theirs = startedWithToken(pid, { proc });
    if (!theirs) { lines.push(`Dashboard server on port ${port} (process ${pid}): its access token could not be read.`); continue; }
    const same = mine && sameToken(mine, theirs);
    lines.push(`Dashboard server on port ${port} (process ${pid}) accepts a token of ${theirs.length} characters, check code ${checkCode(theirs)}${mine ? (same ? ': the same token as here.' : ': a different token from the one here.') : '.'}`);
  }
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const line of tokenStatus(process.env)) console.log(line);
}

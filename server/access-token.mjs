/**
 * The dashboard access token: one rule for reading it, one comparison, and a short check code for telling two tokens
 * apart without showing either.
 *
 * The token is never generated or changed by the dashboard. Every start uses, in this order:
 * 1. the token saved for this codespace with `npm run dashboard:set-token` (server/set-token.mjs), kept in the user's
 *    private configuration folder, outside the repository, so restarts and branch updates keep it;
 * 2. otherwise DASHBOARD_ACCESS_TOKEN from the environment of the process (in a codespace, the Codespaces secret,
 *    unless the shell running `npm run dashboard` set a different value).
 * The saved token resolves a mismatch between the Codespaces secret (which a running codespace only sees after a
 * restart), a terminal's environment and the running server: once saved, every start uses the same token.
 *
 * The check code is the first 32 bits of a SHA-256 hash of the token, domain-separated so that it matches no other
 * hash of it. It is printed in the server terminal at start-up, and the sign-in page works out the same code, in the
 * browser only, for the token that was typed, so a person can see whether the two are the same token. It is never sent
 * over HTTP. 32 bits of a hash of a passphrase of at least 32 characters do not help anyone guess it, and whoever can
 * read the server terminal can already read the server's environment. The browser copy is public/it/access.mjs.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_VARIABLE = 'DASHBOARD_ACCESS_TOKEN';
export const MIN_TOKEN_LENGTH = 32;
export const CHECK_CODE_DOMAIN = 'ni-mit-dashboard access-token check code v1\n';

/** The token as the server uses it: trimmed, at least 32 characters. Throws when it is missing or shorter. */
export function readAccessToken(env) {
  const token = env[TOKEN_VARIABLE]?.trim();
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Set ${TOKEN_VARIABLE} (at least ${MIN_TOKEN_LENGTH} characters) as a private secret before starting the dashboard.`);
  }
  return token;
}

/**
 * Where `npm run dashboard:set-token` keeps the token: <config folder>/ni-mit-dashboard/access-token, readable by this
 * user only (0600, folder 0700). null when the environment names no home or configuration folder.
 */
export function savedTokenFile(env) {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : null);
  return base ? path.join(base, 'ni-mit-dashboard', 'access-token') : null;
}

/** The saved token (trimmed), or null when none is saved. */
export function readSavedToken(env) {
  const file = savedTokenFile(env);
  if (!file) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`The saved dashboard token could not be read (${error?.code ?? 'error'}): run npm run dashboard:set-token again.`);
  }
  try { fs.chmodSync(file, 0o600); } catch { /* keep using it; it was written 0600 */ }
  return text.trim();
}

/** The token every start uses, and where it came from: 'saved' (dashboard:set-token) or 'environment'. */
export function resolveAccessToken(env) {
  const saved = readSavedToken(env);
  if (saved === null) return { token: readAccessToken(env), source: 'environment' };
  if (saved.length < MIN_TOKEN_LENGTH) throw new Error(`The saved dashboard token is shorter than ${MIN_TOKEN_LENGTH} characters: run npm run dashboard:set-token again.`);
  return { token: saved, source: 'saved' };
}

/** Saves the token for every later start (replacing a saved one). Returns the file. */
export function saveToken(env, token) {
  const file = savedTokenFile(env);
  if (!file) throw new Error('No home folder is set (HOME), so the token cannot be saved.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, token + '\n', { mode: 0o600, flag: 'w' });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, file); // all at once: a start never reads half a token
  return file;
}

/** Removes the saved token, so starts use DASHBOARD_ACCESS_TOKEN again. Returns whether one was saved. */
export function clearSavedToken(env) {
  const file = savedTokenFile(env);
  if (!file) return false;
  try { fs.unlinkSync(file); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

export const tokenDigest = token => createHash('sha256').update(token).digest();

/** Whether two tokens are the same, compared by digest in constant time. */
export const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(tokenDigest(a), tokenDigest(b));

/** The short check code of a token, e.g. "3f9a-0c12". */
export function checkCode(token) {
  const hex = createHash('sha256').update(CHECK_CODE_DOMAIN + token).digest('hex');
  return hex.slice(0, 4) + '-' + hex.slice(4, 8);
}

/** The start-up line that says which token the server accepts, without the token. */
export const tokenSummary = (token, source = 'environment') => `Access token: ${source === 'saved' ? 'the token saved with npm run dashboard:set-token' : `${TOKEN_VARIABLE} from this process's environment`}, ${token.length} characters, check code ${checkCode(token)} (the token itself is never printed).`;

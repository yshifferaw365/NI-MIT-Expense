/**
 * The dashboard access token: one rule for reading it, one comparison, and a short check code for telling two tokens
 * apart without showing either.
 *
 * The token is never generated or changed by the dashboard: every start reads DASHBOARD_ACCESS_TOKEN from the
 * environment of the process (in a codespace, the Codespaces secret, unless the shell running `npm run dashboard`
 * set a different value).
 *
 * The check code is the first 32 bits of a SHA-256 hash of the token, domain-separated so that it matches no other
 * hash of it. It is printed in the server terminal at start-up, and the sign-in page works out the same code, in the
 * browser only, for the token that was typed, so a person can see whether the two are the same token. It is never sent
 * over HTTP. 32 bits of a hash of a passphrase of at least 32 characters do not help anyone guess it, and whoever can
 * read the server terminal can already read the server's environment. The browser copy is public/it/access.mjs.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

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

export const tokenDigest = token => createHash('sha256').update(token).digest();

/** Whether two tokens are the same, compared by digest in constant time. */
export const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(tokenDigest(a), tokenDigest(b));

/** The short check code of a token, e.g. "3f9a-0c12". */
export function checkCode(token) {
  const hex = createHash('sha256').update(CHECK_CODE_DOMAIN + token).digest('hex');
  return hex.slice(0, 4) + '-' + hex.slice(4, 8);
}

/** The start-up line that says which token the server accepts, without the token. */
export const tokenSummary = token => `Access token: ${TOKEN_VARIABLE} from this process's environment, ${token.length} characters, check code ${checkCode(token)} (the sign-in page shows the check code of a token it rejects; the token itself is never printed).`;

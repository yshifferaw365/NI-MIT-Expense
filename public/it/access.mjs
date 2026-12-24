// Sign-in help for the access token, worked out in the browser only: nothing here is sent anywhere.
// The check code matches the one `npm run dashboard` prints for the token it accepts (server/access-token.mjs), so a
// person can see whether the token they typed is that token, without either token being shown.

export const CHECK_CODE_DOMAIN = 'ni-mit-dashboard access-token check code v1\n';

/** The short check code of a token, e.g. "3f9a-0c12"; null where the browser offers no hashing (not a secure page). */
export async function checkCode(token, subtle = globalThis.crypto?.subtle) {
  if (!subtle) return null;
  const bytes = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(CHECK_CODE_DOMAIN + token)));
  const hex = [...bytes.slice(0, 4)].map(b => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 4) + '-' + hex.slice(4);
}

/**
 * Characters a browser cannot put in the sign-in header (control characters, and anything beyond Latin-1 such as
 * curly quotes or long dashes copied from a document). Such a token never reaches the server.
 */
export const unsendable = token => /[^\x20-\x7e\xa0-\xff]/u.test(token);

export const UNSENDABLE_MESSAGE = 'The token contains characters a browser cannot send (for example curly quotes or long dashes copied from a document), so it was not sent. Type or paste the token exactly as it was set.';

/** The message for a token the dashboard checked and rejected, with the check code of what was typed. */
export function rejectedMessage(token, code) {
  return 'The dashboard server did not accept this access token. ' +
    (code ? `The token you entered has ${token.length} characters and check code ${code}. ` : '') +
    'The terminal running npm run dashboard shows the check code of the token it accepts (the line starting "Access token:"); npm run dashboard:token shows it again. If the codes differ, enter that token.';
}

/**
 * Says on the connect screen why the dashboard did not start, instead of leaving Connect disabled with no reason:
 * - a dashboard file that did not load: usually a dashboard server started before the last update, which answers
 *   404 for newer files;
 * - an error while the dashboard starts.
 * It runs on its own, before the dashboard's modules, and imports nothing, so it works when they fail. When the
 * dashboard starts, it removes the note and this script does nothing.
 */
const reasons = [];
const where = url => { try { return new URL(url).pathname; } catch { return ''; } };
addEventListener('error', event => {
  if (event.target instanceof HTMLScriptElement) {
    reasons.push({ missing: true, text: `a dashboard file did not load (${where(event.target.src)} or a file it imports)` });
  } else if (event instanceof ErrorEvent && event.message) {
    reasons.push({ missing: false, text: `${event.message}${event.filename ? ` (${where(event.filename)}, line ${event.lineno})` : ''}` });
  }
}, true);
addEventListener('load', () => {
  const note = document.getElementById('connect-boot');
  if (!note || !reasons.length) return; // started, or still nothing to report (the page's own note stays)
  const missing = reasons.some(r => r.missing);
  note.classList.add('failed');
  note.setAttribute('role', 'alert');
  note.textContent = `The dashboard could not start: ${reasons.map(r => r.text).join('; ')}. ` + (missing
    ? 'The dashboard server is most likely running older code than these pages (it was started before the last update). Restart it: run npm run dashboard in a terminal of the codespace (it stops the older server and starts the current code), then reload this page.'
    : 'Reload the page; if this stays, report this message.');
});

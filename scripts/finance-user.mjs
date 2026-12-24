// Makes the private settings of Administration → Financial Configuration. Nothing is sent anywhere or written to disk.
//
//   npm run finance-user -- --name "Jane Doe" --role approver     a personal Finance token and its FINANCE_CONFIG_USERS entry
//   npm run finance-user -- --log-key                             a BUDGET_OWNERSHIP_LOG_KEY value
//
// Give the token to that person only (they type it into the dashboard); put the entry, never the token, in the
// FINANCE_CONFIG_USERS secret. Roles: editor, approver, or editor+approver.
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ROLES, parseFinanceUsers } from '../server/budget-ownership.mjs';

export function financeUserEntry(name, role, token = randomBytes(32).toString('base64url')) {
  const roles = String(role ?? '').toLowerCase().split(/[+,]/).map(s => s.trim()).filter(Boolean);
  const entry = `${String(name ?? '').trim()}|${roles.join('+')}|${createHash('sha256').update(token).digest('hex')}`;
  const { errors } = parseFinanceUsers(entry);
  if (errors.length) throw new Error(errors[0].replace(/^entry 1: /, ''));
  return { token, entry };
}

function argument(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--log-key')) {
      console.log('BUDGET_OWNERSHIP_LOG_KEY (store it as a private secret; changing it later makes the existing log unverifiable):');
      console.log(randomBytes(48).toString('base64url'));
    } else {
      const { token, entry } = financeUserEntry(argument(args, '--name'), argument(args, '--role'));
      console.log(`Personal Finance token (give it to this person only; it is not stored anywhere):\n${token}\n`);
      console.log(`FINANCE_CONFIG_USERS entry (add it to the secret; separate entries with ";"):\n${entry}`);
    }
  } catch (error) {
    console.error(`Not created: ${error.message}. Usage: --name "Full Name" --role ${ROLES.join('|')}|editor+approver, or --log-key`);
    process.exitCode = 1;
  }
}

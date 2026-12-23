// Synthetic natural-account scope for tests only. Every identifier and name here is invented; none comes from NetSuite.
// The scope is built the way the dashboard builds it at run time: an /api/accounts month result is merged into an
// empty directory, and the accounts under the chosen root become the scope.
import { setItScope } from '../../public/it/mapping.mjs';
import { addDiscovery, buildScope, emptyDirectory } from '../../public/it/scope.mjs';

export const SYN_ROOT = 'Synthetic Expense : Synthetic Technology';
export const SYN_ACCOUNTS = Object.freeze([
  { id: '9101', number: '7101', leaf: 'Syn Voice' },
  { id: '9102', number: '7102', leaf: 'Syn Mobile' },
  { id: '9103', number: '7103', leaf: 'Syn Devices' },
  { id: '9104', number: '7104', leaf: 'Syn Licences' },
  { id: '9105', number: '7105', leaf: 'Syn Supplies' },
  { id: '9106', number: '7106', leaf: 'Syn Services' }
]);
export const synName = number => `${SYN_ROOT} : ${SYN_ACCOUNTS.find(a => a.number === number).leaf}`;

/** A month result shaped like GET /api/accounts (metadata only). */
export const syntheticMonth = (month = '2026-11', accounts = SYN_ACCOUNTS, extra = []) => ({
  month, lines: accounts.length + extra.length, expected: accounts.length + extra.length, withoutAccount: 0, complete: true, cached: false,
  fetchedAt: `${month}-28T00:00:00.000Z`, requests: 1,
  accounts: [...accounts.map(a => ({ id: a.id, number: a.number, name: `${SYN_ROOT} : ${a.leaf}`, type: 'Expense', lines: 1 })), ...extra]
});

/** Sets the dashboard scope to the synthetic accounts (as if the user chose SYN_ROOT). Returns the scope. */
export function useSyntheticScope() {
  const dir = emptyDirectory();
  addDiscovery(dir, syntheticMonth('2026-11', SYN_ACCOUNTS, [{ id: '9900', number: '7900', name: 'Synthetic Expense : Synthetic Travel : Syn Local', type: 'Expense', lines: 1 }]));
  const scope = buildScope(dir, SYN_ROOT, { how: 'chosen' });
  setItScope(scope);
  return scope;
}

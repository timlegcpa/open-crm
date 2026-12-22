// Bank details on a request (a `bank` item): the one parser and the one written form, used
// by the portal's form before it saves and by needs-save, which is what decides. The
// answer is stored encrypted, as the text formatBankDetails writes, so every reader of a
// sensitive answer (Reveal, the AI connector) shows it as it is. No Deno global.

export type BankAccountType = 'checking' | 'savings';

export interface BankDetails {
  routing: string;
  account: string;
  account_type: BankAccountType;
}

/** Nine digits whose check digit agrees (weights 3, 7, 1; the sum a multiple of ten). */
export function isRoutingNumber(value: string): boolean {
  if (!/^[0-9]{9}$/.test(value) || value === '000000000') return false;
  return [...value].reduce((sum, digit, i) => sum + Number(digit) * [3, 7, 1][i % 3], 0) % 10 === 0;
}

/** The digits of a number typed with spaces or dashes in it. */
const digits = (value: unknown): string => (typeof value === 'string' && value.length <= 64 ? value.replace(/[\s-]/g, '') : '');

/** The details, or what is wrong with them, in words for the person typing. */
export function parseBankDetails(raw: unknown): { details: BankDetails } | { problem: string } {
  const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const routing = digits(v.routing);
  const account = digits(v.account);
  if (!isRoutingNumber(routing)) return { problem: 'Check the routing number: it has nine digits.' };
  if (!/^[0-9]{4,17}$/.test(account)) return { problem: 'Check the account number: it has 4 to 17 digits.' };
  if (v.account_type !== 'checking' && v.account_type !== 'savings') return { problem: 'Choose checking or savings.' };
  return { details: { routing, account, account_type: v.account_type } };
}

/** The answer as it is encrypted, and as the owner reads it back. */
export function formatBankDetails(d: BankDetails): string {
  return `Account type: ${d.account_type === 'checking' ? 'Checking' : 'Savings'}\nRouting number: ${d.routing}\nAccount number: ${d.account}`;
}

// Fax numbers: one form in storage (+1 and ten digits), one form on screen. The browser
// imports this file too, so what the form accepts is what the server accepts.
//
// United States and Canada only. A wrong digit in an international number reaches a
// stranger's machine in another country at another price, and the provider account an
// adopter opens for a US or Canadian number often cannot reach one anyway. The Caribbean
// and Pacific area codes that share +1 are refused for the same reason: they look domestic
// and are not.

const OVERSEAS_AREA_CODES = new Set([
  '242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658', '664', '670', '671', '684',
  '721', '758', '767', '784', '787', '809', '829', '849', '868', '869', '876', '939',
]);

/** '+15555550142' for a US or Canadian number typed any usual way; null for anything else. */
export function normalizeFaxNumber(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const typed = input.trim();
  if (!/^\+?[\d\s().-]+$/.test(typed)) return null;
  let digits = typed.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  // A plus sign states the country, so a ten-digit number after one is another country's.
  else if (typed.startsWith('+')) return null;
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  return OVERSEAS_AREA_CODES.has(digits.slice(0, 3)) ? null : `+1${digits}`;
}

/** '(555) 555-0142' for a stored number; anything else (a foreign sender) as it came. */
export function formatFaxNumber(stored: string): string {
  const m = /^\+?1?(\d{3})(\d{3})(\d{4})$/.exec(stored);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : stored;
}

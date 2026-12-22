/**
 * The board's one setting, `app_settings` key 'board': how many days a card stays in Done
 * before it archives itself. The nightly archive reads the same row in the database
 * (board_auto_archive_days, 0023_board_issues.sql) by the same rules: a missing or
 * non-numeric value is the default, and a number is rounded down and held to the range.
 */
export const BOARD_SETTINGS_KEY = 'board';
export const DEFAULT_AUTO_ARCHIVE_DAYS = 14;
export const AUTO_ARCHIVE_DAYS_RANGE = { min: 1, max: 365 } as const;

export interface BoardSettings {
  auto_archive_days: number;
}

export function normalizeBoardSettings(raw: unknown): BoardSettings {
  const days = raw !== null && typeof raw === 'object' ? (raw as { auto_archive_days?: unknown }).auto_archive_days : undefined;
  if (typeof days !== 'number' || Number.isNaN(days)) return { auto_archive_days: DEFAULT_AUTO_ARCHIVE_DAYS };
  return { auto_archive_days: Math.min(Math.max(Math.floor(days), AUTO_ARCHIVE_DAYS_RANGE.min), AUTO_ARCHIVE_DAYS_RANGE.max) };
}

/** What the Done lane says about itself. `null`: the setting is not known, so no number is claimed. */
export function doneHint(days: number | null): string {
  if (days === null) return 'Archives by itself';
  return `Archives after ${days} ${days === 1 ? 'day' : 'days'}`;
}

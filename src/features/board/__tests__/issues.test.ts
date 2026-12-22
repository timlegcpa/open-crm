import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { groupIssuesByCard, ISSUE_NOTES_MAX, ISSUE_STATUSES, ISSUE_TITLE_MAX, issueGroups, issueProgress, progressLabel, type WorkItemIssue } from '../lib/issues';
import { normalizeBoardSettings } from '../lib/settings';

const issue = (id: string, over: Partial<WorkItemIssue> = {}): WorkItemIssue => ({
  id, work_item_id: 'card', title: id, status: 'todo', priority: 'normal', due_date: null, notes: null, completed_at: null, created_at: '2026-09-01T00:00:00Z', ...over,
});

describe('a card’s issues', () => {
  it('the statuses and caps are the table’s CHECKs', () => {
    const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations/0023_board_issues.sql'), 'utf8');
    expect(sql).toContain(`CHECK (status IN (${ISSUE_STATUSES.map((s) => `'${s}'`).join(', ')}))`);
    expect(sql).toContain(`char_length(title) <= ${ISSUE_TITLE_MAX}`);
    expect(sql).toContain(`char_length(notes) <= ${ISSUE_NOTES_MAX}`);
  });

  it('progress leaves canceled issues out, and is nothing when nothing counts', () => {
    expect(issueProgress([])).toBeNull();
    expect(issueProgress([issue('a', { status: 'canceled' })])).toBeNull();
    const p = issueProgress([issue('a', { status: 'done' }), issue('b', { status: 'in_progress' }), issue('c'), issue('d', { status: 'canceled' })])!;
    expect(p).toEqual({ done: 1, total: 3, percent: 33 });
    expect(progressLabel(p)).toBe('1 of 3 issues done');
    expect(progressLabel({ done: 0, total: 1, percent: 0 })).toBe('0 of 1 issue done');
  });

  it('groups by status with work in hand first; open work by priority, date and age, closed work latest first', () => {
    const groups = issueGroups([
      issue('old-done', { status: 'done', completed_at: '2026-09-02T00:00:00Z' }),
      issue('new-done', { status: 'done', completed_at: '2026-09-05T00:00:00Z' }),
      issue('undated'),
      issue('dated', { due_date: '2026-10-01' }),
      issue('urgent', { priority: 'urgent' }),
      issue('doing', { status: 'in_progress' }),
    ]);
    expect(groups.map((g) => [g.label, g.issues.map((i) => i.id)])).toEqual([
      ['In progress', ['doing']],
      ['To do', ['urgent', 'dated', 'undated']],
      ['Done', ['new-done', 'old-done']],
    ]);
  });

  it('keeps each card’s issues apart', () => {
    const by = groupIssuesByCard([issue('a'), issue('b', { work_item_id: 'other' }), issue('c')]);
    expect(by.get('card')?.map((i) => i.id)).toEqual(['a', 'c']);
    expect(by.get('other')?.map((i) => i.id)).toEqual(['b']);
  });
});

describe('normalizeBoardSettings', () => {
  // The same cases boardIssues.test.ts runs through the SQL reader.
  it('reads junk as 14 and holds a number to 1 to 365', () => {
    const days = (value: unknown) => normalizeBoardSettings(value).auto_archive_days;
    for (const junk of [null, {}, { auto_archive_days: '3' }, { auto_archive_days: null }, { auto_archive_days: [3] }, { auto_archive_days: true }]) expect(days(junk)).toBe(14);
    for (const low of [-1, 0, 0.4, -1e300]) expect(days({ auto_archive_days: low })).toBe(1);
    for (const high of [1e12, 1e300, 366]) expect(days({ auto_archive_days: high })).toBe(365);
    expect(days({ auto_archive_days: 3.9 })).toBe(3);
  });
});

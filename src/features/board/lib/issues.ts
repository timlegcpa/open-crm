import type { WorkItemPriority } from '../api';

/** The issues inside a card (work_item_issues, 0023_board_issues.sql): the steps the work breaks into. */
export const ISSUE_STATUSES = ['todo', 'in_progress', 'done', 'canceled'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const ISSUE_STATUS_LABELS: Record<IssueStatus, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
  canceled: 'Canceled',
};

/** The CHECKs on the table. */
export const ISSUE_TITLE_MAX = 200;
export const ISSUE_NOTES_MAX = 4000;

export interface WorkItemIssue {
  id: string;
  work_item_id: string;
  title: string;
  status: IssueStatus;
  priority: WorkItemPriority;
  due_date: string | null;
  notes: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface IssueProgress {
  done: number;
  total: number;
  percent: number;
}

/** Done out of what is still meant to happen: a canceled issue counts on neither side. Null with nothing to count. */
export function issueProgress(issues: readonly WorkItemIssue[]): IssueProgress | null {
  const total = issues.filter((i) => i.status !== 'canceled').length;
  if (total === 0) return null;
  const done = issues.filter((i) => i.status === 'done').length;
  return { done, total, percent: Math.round((done / total) * 100) };
}

export function progressLabel(p: IssueProgress): string {
  return `${p.done} of ${p.total} ${p.total === 1 ? 'issue' : 'issues'} done`;
}

export function groupIssuesByCard(issues: readonly WorkItemIssue[]): Map<string, WorkItemIssue[]> {
  const byCard = new Map<string, WorkItemIssue[]>();
  for (const issue of issues) byCard.set(issue.work_item_id, [...(byCard.get(issue.work_item_id) ?? []), issue]);
  return byCard;
}

const GROUP_ORDER: readonly IssueStatus[] = ['in_progress', 'todo', 'done', 'canceled'];
const PRIORITY_RANK: Record<WorkItemPriority, number> = { urgent: 0, normal: 1, low: 2 };

/**
 * The panel's sections, empty ones left out. Open work by priority, then due date (none
 * last), then age; closed work with the latest first.
 */
export function issueGroups(issues: readonly WorkItemIssue[]): { status: IssueStatus; label: string; issues: WorkItemIssue[] }[] {
  const byAge = (a: WorkItemIssue, b: WorkItemIssue) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
  const open = (a: WorkItemIssue, b: WorkItemIssue) =>
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') || byAge(a, b);
  const closed = (a: WorkItemIssue, b: WorkItemIssue) => (b.completed_at ?? '').localeCompare(a.completed_at ?? '') || byAge(a, b);
  return GROUP_ORDER.map((status) => ({
    status,
    label: ISSUE_STATUS_LABELS[status],
    issues: issues.filter((i) => i.status === status).sort(status === 'done' || status === 'canceled' ? closed : open),
  })).filter((g) => g.issues.length > 0);
}

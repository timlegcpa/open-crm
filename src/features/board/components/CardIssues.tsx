import { useId, useState } from 'react';
import { Circle, CircleCheck, CircleDashed, CircleSlash, MoreHorizontal } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { toast } from '@/components/ui/sonner';
import { Textarea } from '@/components/ui/textarea';
import { getErrorMessage } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { boardKeys, createIssue, deleteIssue, updateIssue, type IssuePatch } from '../api';
import {
  ISSUE_NOTES_MAX,
  ISSUE_STATUS_LABELS,
  ISSUE_STATUSES,
  ISSUE_TITLE_MAX,
  issueGroups,
  issueProgress,
  progressLabel,
  type IssueStatus,
  type WorkItemIssue,
} from '../lib/issues';
import { DueChip, PriorityChip } from './WorkItemChips';

const STATUS_ICON: Record<IssueStatus, typeof Circle> = { todo: Circle, in_progress: CircleDashed, done: CircleCheck, canceled: CircleSlash };
const STATUS_TONE: Record<IssueStatus, string> = {
  todo: 'text-muted-foreground',
  in_progress: 'text-warning',
  done: 'text-success',
  canceled: 'text-muted-foreground',
};

const NOOP = () => undefined;

/** The issues inside one card: how far along they are, the list by status, and one line to add the next. */
export function CardIssues({
  workItemId,
  issues,
  status,
  today,
  onRetry,
}: {
  workItemId: string;
  issues: readonly WorkItemIssue[];
  status: 'pending' | 'error' | 'success';
  today: string;
  onRetry: () => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [deleting, setDeleting] = useState<WorkItemIssue | null>(null);
  const settle = () => queryClient.invalidateQueries({ queryKey: boardKeys.issues() });

  const add = useMutation({
    mutationFn: (text: string) => createIssue({ work_item_id: workItemId, title: text }),
    // Cleared only if it is still what was sent: the next one may already be half typed.
    onSuccess: (_data, sent) => setTitle((now) => (now.trim() === sent ? '' : now)),
    onError: (err) => toast.error('Could not add the issue.', { description: getErrorMessage(err, 'Please try again.') }),
    onSettled: settle,
  });
  // Drawn at once, rolled back on failure, like the chips on a card. Only the changed issue
  // rolls back, so an edit to another one made meanwhile keeps its picture.
  const change = useMutation({
    mutationFn: (args: { issue: WorkItemIssue; patch: IssuePatch }) => updateIssue(args.issue.id, args.patch),
    onMutate: async ({ issue, patch }) => {
      await queryClient.cancelQueries({ queryKey: boardKeys.issues() });
      queryClient.setQueryData<WorkItemIssue[]>(boardKeys.issues(), (rows) => rows?.map((r) => (r.id === issue.id ? { ...r, ...patch } : r)));
    },
    onError: (err, { issue }) => {
      queryClient.setQueryData<WorkItemIssue[]>(boardKeys.issues(), (rows) => rows?.map((r) => (r.id === issue.id ? issue : r)));
      toast.error('Could not save the issue.', { description: getErrorMessage(err, 'Please try again.') });
    },
    onSettled: settle,
  });
  const remove = useMutation({
    mutationFn: (issue: WorkItemIssue) => deleteIssue(issue.id),
    onSuccess: () => setDeleting(null),
    onError: (err) => toast.error('Could not delete the issue.', { description: getErrorMessage(err, 'Please try again.') }),
    onSettled: settle,
  });

  const headingId = useId();
  const progress = issueProgress(issues);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={headingId} className="text-[13px] font-semibold text-foreground">
          Issues
        </h3>
        {status === 'success' && progress && <span className="text-[12px] tabular-nums text-muted-foreground">{progressLabel(progress)}</span>}
      </div>
      {status === 'success' && progress && <Progress value={progress.percent} aria-label={progressLabel(progress)} className="h-1.5" />}

      {status === 'pending' ? (
        <p className="text-[12.5px] text-muted-foreground">Loading issues...</p>
      ) : status === 'error' ? (
        <div role="alert" className="flex items-center gap-2 text-[12.5px] text-destructive">
          Could not load this card&apos;s issues.
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            Reload issues
          </Button>
        </div>
      ) : issues.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">No issues yet. Add the steps this work breaks into.</p>
      ) : (
        issueGroups(issues).map((group) => (
          <div key={group.status}>
            <h4 className="pb-0.5 pt-1 text-[11.5px] font-medium text-muted-foreground">
              {group.label} <span className="tabular-nums">{group.issues.length}</span>
            </h4>
            <ul className="divide-y divide-border rounded-md border border-border">
              {group.issues.map((issue) => (
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  today={today}
                  onChange={(patch) => change.mutateAsync({ issue, patch }).then(() => true, () => false)}
                  onDelete={() => setDeleting(issue)}
                />
              ))}
            </ul>
          </div>
        ))
      )}

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const text = title.trim();
          if (text && !add.isPending) add.mutateAsync(text).catch(NOOP);
        }}
      >
        <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={ISSUE_TITLE_MAX} placeholder="Add an issue" aria-label="New issue" className="h-8 text-[13px]" />
        <Button type="submit" size="sm" variant="outline" disabled={title.trim() === '' || add.isPending}>
          {add.isPending ? 'Adding...' : 'Add issue'}
        </Button>
      </form>

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this issue?</AlertDialogTitle>
            <AlertDialogDescription>{deleting?.title}. It goes for good. Canceled keeps it on the card instead.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending}
              onClick={(e) => {
                e.preventDefault();
                if (deleting) remove.mutateAsync(deleting).catch(NOOP);
              }}
            >
              Delete issue
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function IssueRow({
  issue,
  today,
  onChange,
  onDelete,
}: {
  issue: WorkItemIssue;
  today: string;
  /** Resolves to whether it saved. */
  onChange: (patch: IssuePatch) => Promise<boolean>;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const closed = issue.status === 'done' || issue.status === 'canceled';
  const Icon = STATUS_ICON[issue.status];

  if (editing) return <IssueEditor issue={issue} onClose={() => setEditing(false)} onSave={onChange} />;
  return (
    <li className="flex items-start gap-1.5 px-1.5 py-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="h-6 w-6 shrink-0"
            aria-label={`${issue.title}: ${ISSUE_STATUS_LABELS[issue.status]}. Change status`}
          >
            <Icon className={STATUS_TONE[issue.status]} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup
            value={issue.status}
            onValueChange={(next) => {
              if (next !== issue.status) void onChange({ status: next as IssueStatus });
            }}
          >
            {ISSUE_STATUSES.map((s) => (
              <DropdownMenuRadioItem key={s} value={s}>
                {ISSUE_STATUS_LABELS[s]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="min-w-0 flex-1">
        <p className={cn('pt-0.5 text-[13px] leading-snug text-foreground [overflow-wrap:anywhere]', closed && 'text-muted-foreground line-through')}>{issue.title}</p>
        {issue.notes && <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{issue.notes}</p>}
        <div role="group" aria-label={`${issue.title}, priority and due date`} className="mt-1 flex flex-wrap gap-1">
          <PriorityChip priority={issue.priority} onChange={(priority) => void onChange({ priority })} />
          <DueChip item={{ due_date: issue.due_date, stage: closed ? 'done' : 'todo' }} today={today} onChange={(due_date) => void onChange({ due_date })} />
        </div>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-xs" className="h-6 w-6 shrink-0 text-muted-foreground" aria-label={`${issue.title}: actions`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setEditing(true)}>Edit title and notes</DropdownMenuItem>
          <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={onDelete}>
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function IssueEditor({ issue, onClose, onSave }: { issue: WorkItemIssue; onClose: () => void; onSave: (patch: IssuePatch) => Promise<boolean> }) {
  const [title, setTitle] = useState(issue.title);
  const [notes, setNotes] = useState(issue.notes ?? '');
  const [saving, setSaving] = useState(false);
  const id = useId();
  return (
    <li className="p-2">
      {/* Escape leaves the editor, not the panel: the panel asks for this attribute first. */}
      <form
        data-issue-editor=""
        className="flex flex-col gap-2"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        onSubmit={async (e) => {
          e.preventDefault();
          if (title.trim() === '' || saving) return;
          setSaving(true);
          // A failed save keeps the words on screen to try again.
          const saved = await onSave({ title: title.trim(), notes: notes.trim() === '' ? null : notes });
          setSaving(false);
          if (saved) onClose();
        }}
      >
        <div className="space-y-1">
          <Label htmlFor={`${id}-title`}>Title</Label>
          <Input id={`${id}-title`} autoFocus value={title} maxLength={ISSUE_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} className="h-8 text-[13px]" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-notes`}>Notes</Label>
          <Textarea id={`${id}-notes`} rows={3} value={notes} maxLength={ISSUE_NOTES_MAX} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" size="xs" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="xs" disabled={title.trim() === '' || saving}>
            {saving ? 'Saving...' : 'Save issue'}
          </Button>
        </div>
      </form>
    </li>
  );
}

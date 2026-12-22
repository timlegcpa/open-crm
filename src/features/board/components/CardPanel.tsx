import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { toast } from '@/components/ui/sonner';
import { Textarea } from '@/components/ui/textarea';
import { links } from '@/features/links';
import { getErrorMessage } from '@/lib/errors';
import { addWorkItemNote, boardKeys, type BoardStage, type WorkItem, type WorkItemPatch, type WorkItemType } from '../api';
import { cardContactName, draftAfterNoteSaved, EVENT_NOTE_MAX, stageLabel, type BoardHistoryEvent, type NoteDraft } from '../board';
import type { WorkItemIssue } from '../lib/issues';
import { BoardHistoryPanel } from './BoardHistoryList';
import { CardIssues } from './CardIssues';
import { WorkItemChips } from './WorkItemChips';

type ReadStatus = 'pending' | 'error' | 'success';

interface CardPanelProps {
  item: WorkItem | null;
  stages: ReadonlyMap<string, BoardStage>;
  types: ReadonlyMap<string, WorkItemType>;
  today: string;
  events: readonly BoardHistoryEvent[];
  historyStatus: ReadStatus;
  onRetryHistory: () => void;
  issues: readonly WorkItemIssue[];
  issuesStatus: ReadStatus;
  onRetryIssues: () => void;
  onChange: (patch: WorkItemPatch) => void;
  onArchive: () => void;
  archiving: boolean;
  onClose: () => void;
  /** Where the keyboard goes when the panel closes: the card it was opened from. */
  returnFocusTo: () => HTMLElement | null;
}

/**
 * One card, worked in a panel beside the board: its issues, its notes and moves. The board
 * stays live behind it, so clicking another card switches the panel to that card, and only
 * Escape, the close button or archiving the card closes it.
 */
export function CardPanel(props: CardPanelProps) {
  const { item, onClose, returnFocusTo } = props;
  const content = useRef<HTMLDivElement>(null);
  return (
    <Sheet modal={false} open={item !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        ref={content}
        className="flex w-full flex-col gap-0 p-0 sm:max-w-[460px]"
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          content.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          returnFocusTo()?.focus();
        }}
        onEscapeKeyDown={(e) => {
          if ((e.target as HTMLElement | null)?.closest?.('[data-issue-editor]')) e.preventDefault();
        }}
      >
        {/* Keyed by the card, so a draft typed for one is never shown under another. */}
        {item && <PanelBody key={item.id} {...props} item={item} />}
      </SheetContent>
    </Sheet>
  );
}

function PanelBody({
  item,
  stages,
  types,
  today,
  events,
  historyStatus,
  onRetryHistory,
  issues,
  issuesStatus,
  onRetryIssues,
  onChange,
  onArchive,
  archiving,
}: CardPanelProps & { item: WorkItem }) {
  const queryClient = useQueryClient();
  const contact = cardContactName(item);

  // A note lands in the timeline without a move. It writes only history, so only the
  // history read refetches.
  const [draft, setDraft] = useState<NoteDraft>({ itemId: item.id, text: '' });
  const noteMutation = useMutation({
    mutationFn: (args: { id: string; note: string }) => addWorkItemNote(args.id, args.note),
    onSuccess: (_data, saved) => setDraft((now) => draftAfterNoteSaved(now, saved)),
    onError: (err) => toast.error('Could not add the note.', { description: getErrorMessage(err, 'Please try again.') }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: boardKeys.events() }),
  });

  return (
    <>
      <SheetHeader className="space-y-1.5 border-b border-border px-4 pb-3 pt-4 text-left">
        <SheetTitle className="pr-8 text-[15px] leading-snug [overflow-wrap:anywhere]">{item.title}</SheetTitle>
        <SheetDescription className="text-[12.5px]">
          {stageLabel(item.stage, stages)}
          {item.contact && contact && (
            <>
              {' · '}
              <Link to={links.contact(item.contact.id)} className="text-foreground underline-offset-2 hover:underline">
                {contact}
              </Link>
            </>
          )}
        </SheetDescription>
        <WorkItemChips item={item} types={types} today={today} onChange={onChange} />
      </SheetHeader>

      <ScrollArea fitWidth className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 px-4 py-4">
          <CardIssues workItemId={item.id} issues={issues} status={issuesStatus} today={today} onRetry={onRetryIssues} />

          <section aria-label="Notes and moves" className="flex flex-col gap-3">
            <form
              className="space-y-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                const note = draft.text.trim();
                if (note && !noteMutation.isPending) noteMutation.mutateAsync({ id: item.id, note }).catch(() => undefined);
              }}
            >
              <Label htmlFor="board-note">Add a note</Label>
              <Textarea
                id="board-note"
                maxLength={EVENT_NOTE_MAX}
                value={draft.text}
                onChange={(e) => setDraft({ itemId: item.id, text: e.target.value })}
                rows={3}
                placeholder="What changed?"
              />
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={draft.text.trim() === '' || noteMutation.isPending}>
                  {noteMutation.isPending ? 'Saving...' : 'Add note'}
                </Button>
              </div>
            </form>
            <BoardHistoryPanel status={historyStatus} events={events} rows={stages} onRetry={onRetryHistory} />
          </section>
        </div>
      </ScrollArea>

      <div className="flex justify-end border-t border-border px-4 py-3">
        <Button type="button" size="sm" variant="outline" disabled={archiving} onClick={onArchive}>
          {archiving ? 'Archiving...' : 'Archive'}
        </Button>
      </div>
    </>
  );
}

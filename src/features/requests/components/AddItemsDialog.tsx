import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/components/ui/sonner';
import { usePickList } from '@/hooks/usePickLists';
import { getErrorMessage } from '@/lib/errors';
import { addItems, REQUEST_CATEGORIES, REQUEST_TAGS } from '../api';
import { requestKeys } from '../keys';
import { draftProblem, MAX_ADDED_ITEMS, newDraftItem, type DraftItem, type RequestWithItems } from '../lib/requests';
import { ItemEditor } from './ItemEditor';

/**
 * Add items to a request that is out: they go on top, nothing there changes, a submitted
 * request opens again and whoever it goes to is emailed. The version is the one on screen
 * when the dialog opened, never a refreshed one: if an answer is lost on the way back,
 * trying again is refused instead of adding everything twice. What was typed stays until
 * it is added.
 */
export function AddItemsDialog({ request, open, onOpenChange }: { request: RequestWithItems; open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient();
  const categories = usePickList(REQUEST_CATEGORIES);
  const tags = usePickList(REQUEST_TAGS);
  const [items, setItems] = useState<DraftItem[]>(() => [newDraftItem()]);
  const [version, setVersion] = useState(request.content_version);
  const add = useMutation({
    mutationFn: async () => {
      const blocked = items.length === 0 ? 'Add at least one item.' : draftProblem(request.title, items, '');
      if (blocked) throw new Error(blocked);
      return addItems(request.id, version, items);
    },
    onSuccess: (r) => {
      const what = `Added ${r.added} ${r.added === 1 ? 'item' : 'items'}${r.reopened ? ' and opened the request again' : ''}.`;
      if (r.email_sent === false) toast.warning(`${what} The email did not go out; the client can still see it in the portal. Use Remind to try again.`);
      else if (r.email_sent === null) toast.success(`${what} The email may not have gone out; check with the client if they do not see it.`);
      else toast.success(what);
      setItems([newDraftItem()]);
      onOpenChange(false);
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: requestKeys.all }),
  });
  const { reset } = add;

  useEffect(() => {
    if (!open) return;
    setVersion(request.content_version);
    reset();
    // Only when it opens: see above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const update = (index: number, change: Partial<DraftItem>) => setItems((rows) => rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const move = (index: number, by: -1 | 1) =>
    setItems((rows) => {
      const next = [...rows];
      const [row] = next.splice(index, 1);
      next.splice(index + by, 0, row);
      return next;
    });
  const to = request.recipient === 'spouse' ? "the contact's spouse or partner" : 'the client';

  return (
    <Dialog open={open} onOpenChange={(next) => !add.isPending && onOpenChange(next)}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add items</DialogTitle>
          <DialogDescription>
            They go at the top of the request, and {to} is emailed.
            {request.status === 'submitted' ? ' The request opens again; what was already answered stays.' : ' Nothing already there changes.'}
          </DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border rounded-md border border-border">
          {items.length === 0 && <p className="px-4 py-6 text-center text-[13px] text-muted-foreground">No items yet.</p>}
          {items.map((item, index) => (
            <ItemEditor
              key={index}
              index={index}
              item={item}
              count={items.length}
              categories={categories.data ?? []}
              tags={tags.data ?? []}
              onChange={(change) => update(index, change)}
              onMove={(by) => move(index, by)}
              onRemove={() => setItems((rows) => rows.filter((_, i) => i !== index))}
            />
          ))}
        </div>
        <div>
          <Button size="sm" variant="ghost" disabled={items.length >= MAX_ADDED_ITEMS} onClick={() => setItems((rows) => [...rows, newDraftItem()])}>
            <Plus aria-hidden /> Another item
          </Button>
        </div>
        {add.error && (
          <p role="alert" className="text-[13px] text-destructive">
            {getErrorMessage(add.error, 'The items may not have been added. Close this and look at the request before trying again.')}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={add.isPending}>
            Cancel
          </Button>
          <Button onClick={() => add.mutate()} disabled={add.isPending}>
            {add.isPending ? 'Adding...' : 'Add and email'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

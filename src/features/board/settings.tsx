import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Panel } from '@/components/layout/page';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/components/ui/sonner';
import { getErrorMessage } from '@/lib/errors';
import { boardKeys, getBoardSettings, saveBoardSettings } from './api';
import { AUTO_ARCHIVE_DAYS_RANGE, normalizeBoardSettings } from './lib/settings';

/** Settings, Board: how long a finished card stays before it archives itself. */
export function BoardSettingsSection() {
  const queryClient = useQueryClient();
  const stored = useQuery({ queryKey: boardKeys.settings(), queryFn: getBoardSettings });
  const [days, setDays] = useState<string | null>(null);
  // Filled once the stored value is known, never from a default that a save would then write.
  useEffect(() => {
    if (stored.data) setDays((typed) => typed ?? String(stored.data.auto_archive_days));
  }, [stored.data]);

  const save = useMutation({
    mutationFn: saveBoardSettings,
    onSuccess: () => {
      toast.success('Board settings saved.');
      void queryClient.invalidateQueries({ queryKey: boardKeys.settings() });
    },
    onError: (err) => toast.error(getErrorMessage(err, 'The settings were not saved.')),
  });
  const valid = days !== null && /^\s*\d+\s*$/.test(days);

  return (
    <Panel title="Done cards" bodyClassName="p-4">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || save.isPending) return;
          // What is saved is what is shown: an out-of-range number lands on its bound first.
          const next = normalizeBoardSettings({ auto_archive_days: Number(days) });
          setDays(String(next.auto_archive_days));
          save.mutate(next);
        }}
      >
        <p className="text-[13px] text-muted-foreground">
          A card archives itself after this many days in Done. Archived cards are kept: open Archived on the board to bring one back, which starts its days again.
        </p>
        {stored.error && (
          <p role="alert" className="text-[13px] text-destructive">
            Could not load the settings: {getErrorMessage(stored.error)}
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="board-archive-days">Days in Done before archiving</Label>
          <Input
            id="board-archive-days"
            className="w-28"
            inputMode="numeric"
            disabled={days === null}
            value={days ?? ''}
            onChange={(e) => setDays(e.target.value)}
            aria-describedby="board-archive-days-range"
          />
          <p id="board-archive-days-range" className="text-[12px] text-muted-foreground">
            {AUTO_ARCHIVE_DAYS_RANGE.min} to {AUTO_ARCHIVE_DAYS_RANGE.max}
          </p>
        </div>
        <div>
          <Button type="submit" size="sm" disabled={!valid || save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Panel>
  );
}

import { CircleAlert, CircleCheck, Clock, Loader2, RotateCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import { GROUP_LABELS, pathParts, uploadSummary } from './explorerModel';
import type { UploadItem } from './types';

const STATUS: Record<UploadItem['status'], { text: string; Icon: typeof Clock; tone: string }> = {
  pending: { text: 'Waiting', Icon: Clock, tone: 'text-muted-foreground' },
  uploading: { text: 'Uploading', Icon: Loader2, tone: 'text-muted-foreground' },
  done: { text: 'Uploaded', Icon: CircleCheck, tone: 'text-success' },
  error: { text: 'Not uploaded', Icon: CircleAlert, tone: 'text-destructive' },
};

/**
 * What became of each file picked. It stays until dismissed, so a client who looked away
 * still learns that a file did not arrive, and why.
 */
export function UploadPanel({ queue, onRetry, onDismiss }: { queue: readonly UploadItem[]; onRetry: (item: UploadItem) => void; onDismiss: () => void }) {
  const summary = uploadSummary(queue);
  return (
    <section aria-label="Uploads" className={cn('shrink-0 rounded-lg border border-border bg-card', queue.length === 0 && 'hidden')}>
      <div className="flex items-center gap-2 px-3 py-2">
        {/* Always in the page, so its first words are announced too. */}
        <p role="status" className="min-w-0 flex-1 text-[13px] font-medium text-foreground">
          {queue.length > 0 ? summary.text : ''}
        </p>
        {!summary.busy && (
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Dismiss uploads" onClick={onDismiss}>
            <X />
          </Button>
        )}
      </div>
      {summary.busy && <Progress value={summary.percent} aria-label="Upload progress" className="h-1 rounded-none" />}
      <ul className="max-h-40 overflow-y-auto border-t border-border px-3 py-1">
        {queue.map((item, i) => {
          const { text, Icon, tone } = STATUS[item.status];
          const folder = pathParts(item.targetPath).pop() ?? GROUP_LABELS.client;
          return (
            <li key={`${i}-${item.file.name}`} className="flex min-w-0 items-center gap-2 py-1">
              <Icon size={14} aria-hidden="true" className={cn('shrink-0', tone, item.status === 'uploading' && 'animate-spin motion-reduce:animate-none')} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] text-foreground">{item.file.name}</p>
                {item.reason && <p className="break-words text-[12px] text-destructive">{item.reason}</p>}
              </div>
              <span className={cn('shrink-0 text-[12px]', tone)}>{item.status === 'done' ? `${text} to ${folder}` : text}</span>
              {item.status === 'error' && !item.refused && (
                <Button type="button" variant="outline" size="xs" aria-label={`Try ${item.file.name} again`} onClick={() => onRetry(item)}>
                  <RotateCw />
                  Try again
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

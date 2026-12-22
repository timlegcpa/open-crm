import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { dropboxKey, googleKeys } from './config';
import { chooseFromDropbox, downloadFromDropbox, dropboxReady, loadDropbox } from './dropbox';
import { CloudFileError, NOT_DOWNLOADED } from './files';
import { chooseFromGoogle, downloadFromGoogle, googleReady, loadGoogle } from './google';

type Source = 'Dropbox' | 'Google Drive';

interface Job {
  name: string;
  download: () => Promise<File>;
}

/** Each opens its window and resolves to what was picked, ready to download. */
const SOURCES: Record<Source, { ready: () => boolean; load: () => Promise<void>; choose: () => Promise<Job[]> }> = {
  Dropbox: {
    ready: dropboxReady,
    load: loadDropbox,
    choose: async () => (await chooseFromDropbox()).map((pick) => ({ name: pick.name, download: () => downloadFromDropbox(pick) })),
  },
  'Google Drive': {
    ready: googleReady,
    load: loadGoogle,
    choose: async () => {
      const { token, picks } = await chooseFromGoogle();
      return picks.map((pick) => ({ name: pick.name, download: () => downloadFromGoogle(token, pick) }));
    },
  },
};

/**
 * "From Dropbox" and "From Google Drive" beside a portal upload. The client picks in the
 * provider's own window, the browser downloads copies, and `onFiles` gets them: the same
 * function the file input calls, so they meet the same checks and the same encrypted upload.
 *
 * A provider whose keys are not in this build has no button. Its script loads on the click
 * and never before, so a client who does not use it never meets it. Viewing as a client
 * shows neither: that session is read-only, and it holds the owner's browser.
 */
export function CloudPickButtons({ onFiles, disabled = false, className }: { onFiles: (files: File[]) => void; disabled?: boolean; className?: string }) {
  const { isViewAsClientSession } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const sources: Source[] = [...(dropboxKey() ? ['Dropbox' as const] : []), ...(googleKeys() ? ['Google Drive' as const] : [])];
  if (isViewAsClientSession || sources.length === 0) return null;

  const bring = async (source: Source) => {
    // The handler as it was at the click: files land in the folder that was open when they
    // were chosen, wherever the client has gone since.
    const deliver = onFiles;
    const provider = SOURCES[source];
    setProblems([]);
    try {
      if (!provider.ready()) {
        setBusy(`Opening ${source}...`);
        await provider.load();
        setBusy(null);
        // Loading can use up the click's leave to open a window, and the browser would then
        // block it without a word.
        if (navigator.userActivation && !navigator.userActivation.isActive) {
          throw new CloudFileError(`${source} is ready. Choose From ${source} again to open it.`);
        }
      }
      const jobs = await provider.choose();
      if (jobs.length === 0) return;
      setBusy(`Getting ${jobs.length === 1 ? 'your file' : `${jobs.length} files`} from ${source}. Keep this page open.`);
      const files: File[] = [];
      const failed: string[] = [];
      for (const job of jobs) {
        try {
          files.push(await job.download());
        } catch (err) {
          failed.push(`${job.name}: ${err instanceof CloudFileError ? err.message : NOT_DOWNLOADED}.`);
        }
      }
      setProblems(failed);
      if (files.length > 0) deliver(files);
    } catch (err) {
      setProblems([err instanceof CloudFileError ? err.message : `${source} did not open. Try again.`]);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={className}>
      <div className="flex flex-wrap gap-2">
        {sources.map((source) => (
          <Button key={source} type="button" size="sm" variant="outline" disabled={disabled || busy !== null} onClick={() => void bring(source)}>
            From {source}
          </Button>
        ))}
      </div>
      <div aria-live="polite" className="text-[12.5px]">
        {busy && (
          <p className="mt-1.5 flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {busy}
          </p>
        )}
        {problems.length > 0 && (
          <ul className="mt-1.5 text-destructive">
            {problems.map((problem, i) => (
              <li key={i} className="break-words">
                {problem}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

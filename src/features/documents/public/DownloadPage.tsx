import { useEffect, useState } from 'react';
import { PublicPage } from '@/components/layout/PublicPage';
import { Button } from '@/components/ui/button';
import { usePublicBranding } from '@/hooks/usePublicBranding';
import { downloadBlob } from '@/lib/download';
import { formatFileSize } from '@/lib/format';
import { publicEdgeFetch } from '@/lib/publicEdge';

/**
 * /download#t=<token>: the page behind a one-time document link in an email.
 *
 * Opening the page only looks (`peek`). Mail scanners open links too, so the link is used
 * up by the button alone. The token stays after '#', which no server log or Referer holds.
 * The file is saved, never shown here: its bytes are kept as application/octet-stream, so
 * nothing in it can run on this site.
 */

type View = 'loading' | 'ready' | 'working' | 'done' | 'used' | 'expired' | 'invalid' | 'locked' | 'rate_limited' | 'error';

const TITLES: Record<View, string> = {
  loading: 'Your document',
  ready: 'Your document is ready',
  working: 'Your document',
  done: 'Your document was downloaded',
  used: 'This link was already used',
  expired: 'This link has expired',
  invalid: 'This link could not be read',
  locked: "This file can't be opened",
  rate_limited: 'Try again shortly',
  error: 'Something went wrong',
};

const tokenFromHash = () => new URLSearchParams(window.location.hash.slice(1)).get('t') ?? '';

async function ask(action: 'peek' | 'download', token: string): Promise<{ view: View; res?: Response }> {
  try {
    const res = await publicEdgeFetch('document-link', { method: 'POST', body: { action, token } });
    if (res.ok) return { view: action === 'peek' ? 'ready' : 'done', res };
    if (res.status === 423) return { view: 'locked' };
    if (res.status === 429) return { view: 'rate_limited' };
    const state = res.status === 410 ? ((await res.json().catch(() => null)) as { state?: unknown } | null)?.state : null;
    return { view: state === 'used' || state === 'expired' || state === 'invalid' ? state : 'error' };
  } catch {
    return { view: 'error' };
  }
}

/** A name safe to save under: no path, no control characters, no leading dot. */
export function downloadName(name: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/g, '_').replace(/^\.+/, '_').trim() || 'document';
}

export function DownloadPage() {
  const [token] = useState(tokenFromHash);
  const { displayName } = usePublicBranding();
  const [view, setView] = useState<View>(token ? 'loading' : 'invalid');
  const [file, setFile] = useState<{ filename: string; size: number } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    document.title = 'Download your document';
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setView('loading');
    void (async () => {
      const { view: next, res } = await ask('peek', token);
      const body = res ? ((await res.json().catch(() => null)) as { filename?: unknown; file_size?: unknown } | null) : null;
      if (cancelled) return;
      if (next === 'ready' && typeof body?.filename !== 'string') return setView('error');
      if (body) setFile({ filename: String(body.filename), size: Number(body.file_size) || 0 });
      setView(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  async function download() {
    setView('working');
    const { view: next, res } = await ask('download', token);
    if (!res) return setView(next);
    try {
      downloadBlob(new Blob([await res.arrayBuffer()], { type: 'application/octet-stream' }), downloadName(file?.filename ?? ''));
      setView('done');
    } catch {
      setView('error');
    }
  }

  const from = displayName ?? 'the sender';
  const body = 'text-[14px] leading-relaxed text-muted-foreground';
  return (
    <PublicPage title={TITLES[view]}>
      <div role="status" aria-live="polite" className="flex flex-col items-start gap-4">
        {view === 'loading' && <p className={body}>One moment.</p>}
        {(view === 'ready' || view === 'working') && file && (
          <>
            <p className="text-[14px] font-medium [overflow-wrap:anywhere]">{file.filename}{file.size > 0 && ` (${formatFileSize(file.size)})`}</p>
            <p className={body}>From {from}. This link works once, so download it on the device where you want to keep it.</p>
            <Button disabled={view === 'working'} onClick={() => void download()}>{view === 'working' ? 'Downloading...' : 'Download'}</Button>
          </>
        )}
        {view === 'done' && <p className={body}>Look in your downloads folder. The link does not work again; ask {from} for a new one if you need it.</p>}
        {(view === 'used' || view === 'expired') && <p className={body}>Reply to the email and ask {from} for a new link.</p>}
        {view === 'invalid' && <p className={body}>It may have been cut off by your email program. Open the link again from the email, or ask {from} for a new one.</p>}
        {view === 'locked' && <p className={body}>Reply to the email and ask {from} about it.</p>}
        {(view === 'rate_limited' || view === 'error') && (
          <>
            <p className={body}>{view === 'rate_limited' ? 'There have been too many requests from your network. Try again in a few minutes.' : 'We could not get your document just now.'}</p>
            <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
          </>
        )}
      </div>
    </PublicPage>
  );
}

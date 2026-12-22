import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EdgeError } from '@/lib/edge';

const asked = vi.fn();
let setting: { data: unknown; error: unknown };
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({ from: (table: string) => ({ select: () => ({ eq: (_c: string, key: string) => ({ maybeSingle: async () => { asked(table, key); return setting; } }) }) }) }),
}));

import { ScanBadge } from '../ScanBadge';
import DocumentViewer from '../viewer/DocumentViewer';

type Doc = Parameters<typeof ScanBadge>[0]['doc'];
const show = (doc: Doc) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ScanBadge doc={doc} /></QueryClientProvider>);
const waiting: Doc = { virus_scanned_at: null, virus_name: null, injection_risk: 'none', injection_flags: [], active_content_flags: [] };
const scanned: Doc = { ...waiting, virus_scanned_at: '2026-12-22T00:00:00Z' };

beforeEach(() => {
  asked.mockClear();
  setting = { data: null, error: null };
});

describe('ScanBadge', () => {
  it('with no scanner set up, or when that cannot be told, an unscanned file looks as it always did', async () => {
    for (const answer of [{ data: null, error: null }, { data: null, error: { message: 'down' } }]) {
      setting = answer;
      asked.mockClear();
      const { container, unmount } = show(waiting);
      await waitFor(() => expect(asked).toHaveBeenCalledWith('app_settings', 'document_scan'));
      await new Promise((r) => setTimeout(r, 0));
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it('says a file waits only once a scanner is set up', async () => {
    setting = { data: { key: 'document_scan' }, error: null };
    show(waiting);
    expect(await screen.findByText('Not scanned yet')).toBeInTheDocument();
  });

  it('labels what was found, and nothing on a clean file or a row read without its scan', () => {
    show({ ...scanned, virus_name: 'Test.Virus-1', injection_risk: 'suspect' });
    expect(screen.getByText('Infected, locked')).toHaveAttribute('title', expect.stringContaining('Test.Virus-1'));
    show({ ...scanned, injection_risk: 'suspect' });
    show({ ...scanned, active_content_flags: [{ flag: 'pdf_javascript', severity: 'high' }] });
    expect(screen.getAllByText('Suspicious content')).toHaveLength(2);
    for (const doc of [scanned, {}, { ...scanned, active_content_flags: [{ flag: 'pdf_open_action', severity: 'low' }] }]) {
      expect(show(doc).container).toBeEmptyDOMElement();
    }
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('the viewer on a locked file', () => {
  it('shows the server\'s plain words and offers no download in their place', async () => {
    const locked = new EdgeError('invalid', { status: 423, code: 'document_locked', message: "This file can't be opened." });
    render(<DocumentViewer docId="d" name="a.pdf" onClose={() => {}} onDownload={() => {}} onLoadPreview={() => Promise.reject(locked)} />);
    expect(await screen.findByText("This file can't be opened.")).toBeInTheDocument();
    expect(screen.queryByText('Download instead')).toBeNull();
    expect(document.body.textContent).not.toMatch(/virus|infected|scan/i);
  });
});

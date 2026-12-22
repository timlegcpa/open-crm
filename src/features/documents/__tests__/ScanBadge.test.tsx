import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EdgeError } from '@/lib/edge';

const rpc = vi.fn();
vi.mock('@/lib/supabase', () => ({ getSupabase: () => ({ rpc }) }));

import { ScanBadge } from '../ScanBadge';
import DocumentViewer from '../viewer/DocumentViewer';

const nothing = { locked: false, virus_name: null, injection_risk: 'none', active_content_flags: [], waiting: false };
const show = (...ids: string[]) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {ids.map((id) => <ScanBadge key={id} contactId="c" docId={id} />)}
    </QueryClientProvider>,
  );

beforeEach(() => rpc.mockReset());

describe('ScanBadge', () => {
  it('labels what the server names, with one request for the whole list', async () => {
    rpc.mockResolvedValue({
      data: {
        virus: { ...nothing, locked: true, virus_name: 'Test.Virus-1', injection_risk: 'suspect' },
        made: { ...nothing, locked: true },
        text: { ...nothing, injection_risk: 'suspect' },
        script: { ...nothing, active_content_flags: [{ flag: 'pdf_javascript', severity: 'high' }] },
        mild: { ...nothing, active_content_flags: [{ flag: 'pdf_open_action', severity: 'low' }] },
        waits: { ...nothing, waiting: true },
      },
      error: null,
    });
    const { container } = show('virus', 'made', 'text', 'script', 'mild', 'waits', 'clean');
    const locked = await screen.findAllByText('Infected, locked');
    expect(locked.map((b) => b.title)).toEqual([expect.stringContaining('Test.Virus-1'), expect.stringContaining('made from one')]);
    expect(screen.getAllByText('Suspicious content')).toHaveLength(2);
    expect(screen.getAllByText('Not scanned yet')).toHaveLength(1);
    expect(container.children).toHaveLength(5);
    expect(rpc.mock.calls).toEqual([['contact_document_scans', { p_contact_id: 'c' }]]);
  });

  it('shows nothing when there is nothing to say, or it cannot be told', async () => {
    for (const answer of [{ data: {}, error: null }, { data: null, error: { message: 'down' } }]) {
      rpc.mockReset().mockResolvedValue(answer);
      const { container, unmount } = show('a');
      await waitFor(() => expect(rpc).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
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

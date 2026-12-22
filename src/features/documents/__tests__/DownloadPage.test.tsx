import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const publicEdgeFetch = vi.fn();
vi.mock('@/lib/publicEdge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/publicEdge')>()),
  publicEdgeFetch: (...a: unknown[]) => publicEdgeFetch(...a),
  fetchPublicBranding: async () => ({ displayName: 'Example Co', logoPath: null, legalName: null, contactEmail: null }),
}));
const downloadBlob = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));

import { DownloadPage, downloadName } from '../public/DownloadPage';

const TOKEN = 'k'.repeat(43);
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const actions = () => publicEdgeFetch.mock.calls.map(([, o]) => (o as { body: { action: string } }).body.action);
const show = () => render(<MemoryRouter><DownloadPage /></MemoryRouter>);

beforeEach(() => {
  publicEdgeFetch.mockReset();
  downloadBlob.mockReset();
  window.location.hash = `#t=${TOKEN}`;
});
afterEach(() => { window.location.hash = ''; });

describe('DownloadPage', () => {
  it('opening the page only looks; the button downloads, once, as bytes the site never runs', async () => {
    publicEdgeFetch.mockResolvedValueOnce(answer(200, { state: 'ready', filename: '../Agreement.pdf', file_size: 3 }));
    show();
    const button = await screen.findByRole('button', { name: 'Download' });
    expect(actions()).toEqual(['peek']);
    publicEdgeFetch.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'text/html' } }));
    fireEvent.click(button);
    expect(await screen.findByText('Your document was downloaded')).toBeInTheDocument();
    expect(actions()).toEqual(['peek', 'download']);
    const [blob, name] = downloadBlob.mock.calls[0] as [Blob, string];
    expect(blob.type).toBe('application/octet-stream');
    expect(name).not.toMatch(/[/\\]|^\./);
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });

  it.each([['used', 'This link was already used'], ['expired', 'This link has expired'], ['invalid', 'This link could not be read']])(
    '%s offers no download', async (state, title) => {
      publicEdgeFetch.mockResolvedValue(answer(410, { state }));
      show();
      expect(await screen.findByText(title)).toBeInTheDocument();
      expect(screen.queryByRole('button')).toBeNull();
    });

  it('a locked file says only that it cannot be opened', async () => {
    publicEdgeFetch.mockResolvedValueOnce(answer(200, { state: 'ready', filename: 'Agreement.pdf', file_size: 3 }));
    show();
    publicEdgeFetch.mockResolvedValueOnce(answer(423, { error: "This file can't be opened.", code: 'document_locked' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    expect(await screen.findByText("This file can't be opened")).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.body.textContent).not.toMatch(/virus|infected/i);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('a link with no token asks nothing; a server error can be tried again', async () => {
    window.location.hash = '';
    const { unmount } = show();
    expect(screen.getByText('This link could not be read')).toBeInTheDocument();
    expect(publicEdgeFetch).not.toHaveBeenCalled();
    unmount();
    window.location.hash = `#t=${TOKEN}`;
    publicEdgeFetch.mockResolvedValueOnce(answer(500, {}));
    show();
    const again = await screen.findByRole('button', { name: 'Try again' });
    publicEdgeFetch.mockResolvedValueOnce(answer(200, { state: 'ready', filename: 'a.pdf', file_size: 3 }));
    fireEvent.click(again);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument());
  });

  it('names a download safely', () => {
    expect(downloadName('../a/b\u202e.pdf')).toBe('__a_b_.pdf');
    expect(downloadName('  ')).toBe('document');
  });
});

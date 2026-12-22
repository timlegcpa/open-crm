// The download page: starts once when it opens, again on the button, reads the request
// fresh each time, and makes nothing of a draft.
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const ID = '00000000-0000-4000-8000-0000000000aa';
const h = vi.hoisted(() => ({ request: null as unknown, saved: [] as string[], fail: false }));

vi.mock('../api', () => ({ getRequest: async () => h.request }));
vi.mock('@/api/contacts', async (original) => ({
  ...(await original<typeof import('@/api/contacts')>()),
  getContact: async () => null,
}));
vi.mock('@/features/documents/api', () => ({
  documentBlob: async () => {
    if (h.fail) throw new Error('gone');
    return new Blob(['x']);
  },
}));
vi.mock('@/lib/download', () => ({ downloadBlob: (_: Blob, name: string) => h.saved.push(name) }));

import { RequestDownloadPage } from '../components/RequestDownloadPage';

const request = (status: string) => ({
  id: ID, contact_id: 'c', title: 'Onboarding', recipient: 'contact', status, intro_message: null, include_contact_confirm: false,
  reminders_paused: false, reminder_count: 0, last_reminded_at: null, created_at: '2026-01-01T12:00:00Z', sent_at: '2026-01-02T12:00:00Z',
  submitted_at: null, closed_at: null, content_version: 1,
  items: [
    { id: 'i', list_id: ID, kind: 'document', label: 'Scan', description: null, sort_order: 0, required: true, status: 'fulfilled', answer_text: null,
      sensitive: false, has_secret_answer: false, category: 'general', tag: 'general',
      documents: [{ id: 'l', document_id: 'd', uploaded_at: 'x', original_filename: 'scan.pdf', mime_type: 'application/pdf' }] },
    { id: 'b', list_id: ID, kind: 'bank', label: 'Pay', description: null, sort_order: 1, required: true, status: 'fulfilled', answer_text: null,
      sensitive: true, has_secret_answer: true, category: 'general', tag: 'general', documents: [] },
  ],
});
const show = () =>
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[`/requests/${ID}/download`]}>
          <Routes>
            <Route path="/requests/:id/download" element={<RequestDownloadPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>,
  );

beforeEach(() => {
  h.saved = [];
  h.fail = false;
});

describe('the download page', () => {
  it('downloads once on opening, says what is left out, and again on the button', async () => {
    h.request = request('sent');
    show();
    expect(await screen.findByText('Downloaded with 1 file.')).toBeTruthy();
    expect(h.saved).toEqual(['Onboarding – 2026-01-02.zip']);
    expect(screen.getByText(/1 sensitive answer is left out/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download again' }));
    await waitFor(() => expect(h.saved).toHaveLength(2));
  });

  it('names a file that could not be read', async () => {
    h.request = request('sent');
    h.fail = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toContain('scan.pdf');
  });

  it('makes nothing of a draft or a request that is gone', async () => {
    h.request = request('draft');
    const { unmount } = show();
    expect(await screen.findByText('A draft has nothing to download')).toBeTruthy();
    unmount();
    h.request = null;
    show();
    expect(await screen.findByText('This request no longer exists')).toBeTruthy();
    expect(h.saved).toEqual([]);
  });
});

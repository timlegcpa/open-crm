// The client's request page: an answer saves on its own after a pause and on leaving the
// box, only when it changed; an empty sensitive box never erases a stored answer; Submit
// waits for every required item and every save in flight; View as client changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { RequestItem, RequestWithItems } from '../lib/requests';

const CONTACT = '10000000-0000-4000-8000-000000000001';
const LIST = '00000000-0000-4000-8000-0000000000aa';

const h = vi.hoisted(() => ({
  request: null as unknown,
  viewing: false,
  uploads: [] as string[],
  /** When set, an upload waits until its signal is aborted, then fails or (too late to stop) lands. */
  holdUpload: false as false | 'fails' | 'lands',
  authListeners: [] as Array<(event: string, session: unknown) => void>,
  toastError: vi.fn(),
  saves: [] as Array<{ action: string; args: unknown[] }>,
  /** When set, each answer save waits until the test lets it go (in the order made). */
  hold: false,
  release: [] as Array<() => void>,
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ clientContactId: CONTACT, isViewAsClientSession: h.viewing, session: { user: { id: 'ada-user' } } }) }));
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({ auth: { onAuthStateChange: (l: (event: string, session: unknown) => void) => { h.authListeners.push(l); return {}; } } }),
}));
vi.mock('@/features/portal/api', () => ({
  getMyContact: async () => null,
  portalKeys: { myContact: () => ['portal', 'my-contact'] },
}));
vi.mock('@/components/ui/sonner', () => ({ toast: { success: vi.fn(), error: h.toastError } }));
vi.mock('../portalApi', () => ({
  CONFIRM_FIELDS: ['first_name'],
  getMyRequest: async () => h.request,
  listMyRequests: async () => [],
  subscribeToMyRequests: () => () => {},
  ensureRequestFolder: async () => {},
  uploadToItem: async ({ file, signal }: { file: File; signal?: AbortSignal }) => {
    h.uploads.push(file.name);
    if (h.holdUpload) await new Promise<void>((resolve, reject) => signal!.addEventListener('abort', () => (h.holdUpload === 'fails' ? reject(new Error('cancelled')) : resolve())));
    return 'linked';
  },
  saveContactDetails: async () => 'saved',
  saveAnswer: async (...args: unknown[]) => {
    h.saves.push({ action: 'save_answer', args });
    if (h.hold) await new Promise<void>((resolve) => h.release.push(resolve));
    return 'fulfilled';
  },
  saveBankDetails: async (...args: unknown[]) => {
    h.saves.push({ action: 'save_bank', args });
    return 'fulfilled';
  },
  markItem: async (...args: unknown[]) => {
    h.saves.push({ action: 'mark_item', args });
    return 'fulfilled';
  },
  submitRequest: async (...args: unknown[]) => {
    h.saves.push({ action: 'submit', args });
    return 'submitted';
  },
}));

import { AUTOSAVE_MS, PortalRequestPage } from '../portal';

function item(id: string, fields: Partial<RequestItem>): RequestItem {
  return {
    id, list_id: LIST, kind: 'question', label: `Item ${id}`, description: null, sort_order: 0, required: true, status: 'pending',
    answer_text: null, sensitive: false, has_secret_answer: false, category: 'general', tag: 'general', documents: [], ...fields,
  };
}

function request(items: RequestItem[], fields: Partial<RequestWithItems> = {}): RequestWithItems {
  return {
    id: LIST, contact_id: CONTACT, title: 'Onboarding', recipient: 'contact', status: 'sent', intro_message: null, include_contact_confirm: false,
    reminders_paused: false, reminder_count: 0, last_reminded_at: null, created_at: '2026-06-01T00:00:00Z', sent_at: '2026-06-02T00:00:00Z',
    submitted_at: null, closed_at: null, content_version: 1, items, ...fields,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/portal/requests/${LIST}`]}>
        <Routes>
          <Route path="/portal/requests/:id" element={<PortalRequestPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.saves = [];
  h.uploads = [];
  h.holdUpload = false;
  h.toastError.mockReset();
  h.viewing = false;
  h.hold = false;
  h.release = [];
});
afterEach(() => vi.useRealTimers());

describe('the portal request page', () => {
  it('saves an answer after a pause, once, and not again on an unchanged blur', async () => {
    h.request = request([item('q1', {})]);
    renderPage();
    const box = await screen.findByRole('textbox', { name: 'Item q1' });
    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: 'Yes' } });
    expect(h.saves).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_MS);
    });
    vi.useRealTimers();
    await waitFor(() => expect(h.saves).toEqual([{ action: 'save_answer', args: ['q1', 'Yes'] }]));
    fireEvent.blur(box);
    expect(h.saves).toHaveLength(1);
  });

  it('sends one save at a time, only the newest waiting value next, and says Saved only for it', async () => {
    h.request = request([item('q1', {})]);
    h.hold = true;
    renderPage();
    const box = await screen.findByRole('textbox', { name: 'Item q1' });
    fireEvent.change(box, { target: { value: 'a' } });
    fireEvent.blur(box);
    await waitFor(() => expect(h.saves).toHaveLength(1));
    // Two more edits while the first is out: neither goes yet, and only the newest will.
    fireEvent.change(box, { target: { value: 'ab' } });
    fireEvent.blur(box);
    fireEvent.change(box, { target: { value: 'abc' } });
    fireEvent.blur(box);
    expect(h.saves).toHaveLength(1);
    await act(async () => {
      h.release.shift()!();
    });
    await waitFor(() => expect(h.saves).toHaveLength(2));
    expect(h.saves[1]).toEqual({ action: 'save_answer', args: ['q1', 'abc'] });
    expect(screen.queryByText('Saved')).toBeNull(); // the older value landed, the newest has not
    await act(async () => {
      h.release.shift()!();
    });
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(h.saves).toHaveLength(2);
  });

  it('never erases a stored sensitive answer with an empty box', async () => {
    h.request = request([item('s1', { sensitive: true, has_secret_answer: true, required: false })]);
    renderPage();
    const box = await screen.findByRole('textbox', { name: /Item s1/ });
    expect((box as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByText(/saved securely/)).toBeTruthy();
    fireEvent.change(box, { target: { value: 'x' } });
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.blur(box);
    await new Promise((r) => setTimeout(r, AUTOSAVE_MS + 50));
    expect(h.saves).toEqual([]);
  });

  it('saves bank details together, on the button, once they check out, and never shows them back', async () => {
    h.request = request([item('b1', { kind: 'bank', label: 'Where to pay you', sensitive: true })]);
    renderPage();
    const save = await screen.findByRole('button', { name: 'Save bank details' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    const routing = screen.getByLabelText('Routing number') as HTMLInputElement;
    const account = screen.getByLabelText('Account number') as HTMLInputElement;
    fireEvent.change(routing, { target: { value: '123456789' } });
    fireEvent.change(account, { target: { value: '0001-2345 67' } });
    fireEvent.blur(account);
    fireEvent.click(save);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Check the routing number/);
    fireEvent.change(routing, { target: { value: '1234 5678 0' } });
    fireEvent.click(save);
    expect((await screen.findByRole('alert')).textContent).toBe('Choose checking or savings.');
    expect(h.saves).toEqual([]);
    fireEvent.click(screen.getByLabelText('Savings'));
    fireEvent.click(save);
    await waitFor(() => expect(h.saves).toEqual([{ action: 'save_bank', args: ['b1', { routing: '123456780', account: '0001234567', account_type: 'savings' }] }]));
    await waitFor(() => expect([routing.value, account.value]).toEqual(['', '']));
  });

  it('allows Submit only when every required item is done', async () => {
    h.request = request([item('t1', { kind: 'todo' }), item('i1', { kind: 'info' })]);
    renderPage();
    const submit = await screen.findByRole('button', { name: 'Submit' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('1 required item is still open.')).toBeTruthy();
  });

  it('submits a complete request', async () => {
    h.request = request([item('t1', { kind: 'todo', status: 'fulfilled' }), item('i1', { kind: 'info' })]);
    renderPage();
    const ready = await screen.findByRole('button', { name: 'Submit' });
    expect((ready as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(ready);
    await waitFor(() => expect(h.saves).toEqual([{ action: 'submit', args: [LIST] }]));
  });

  it('changes nothing while viewing as the client', async () => {
    h.viewing = true;
    h.request = request([item('q1', {}), item('t1', { kind: 'todo', status: 'fulfilled' })]);
    renderPage();
    const box = await screen.findByRole('textbox', { name: 'Item q1' });
    expect((box as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/viewing as the client/)).toBeTruthy();
  });

  it('shows a submitted request read only', async () => {
    h.request = request([item('q1', { answer_text: 'Yes', status: 'reviewed' })], { status: 'submitted' });
    renderPage();
    expect(await screen.findByText(/You submitted this request/)).toBeTruthy();
    expect(((await screen.findByRole('textbox', { name: 'Item q1' })) as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
  });

  it('checks each file in the browser first, and uploads only the ones that pass', async () => {
    h.request = request([item('d1', { kind: 'document' })]);
    renderPage();
    await screen.findByRole('button', { name: 'Upload a file' });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: {
        files: [
          new File(['<html>'], 'fake.pdf', { type: 'application/pdf' }),
          new File(['MZ'], 'run.exe', { type: 'application/x-msdownload' }),
          new File(['%PDF-1.7\n'], 'Lease.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    await waitFor(() => expect(h.uploads).toEqual(['Lease.pdf']));
    expect(h.toastError.mock.calls.map(([m]) => m)).toEqual([
      'fake.pdf was not uploaded: the content does not match its type.',
      'run.exe was not uploaded: unsupported file type.',
    ]);
    // No provider key in this build: no button for one.
    expect(screen.queryByRole('button', { name: /Dropbox|Google/ })).toBeNull();
  });

  it('offers a cloud drive only while the request can be answered', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    try {
      h.request = request([item('d1', { kind: 'document' })]);
      renderPage();
      expect(await screen.findByRole('button', { name: 'From Dropbox' })).toBeTruthy();
      cleanup();
      h.request = request([item('d1', { kind: 'document' })], { status: 'submitted' });
      renderPage();
      expect(await screen.findByText(/You submitted this request/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'From Dropbox' })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['fails', 'lands'] as const)('a cloud pick stops uploading once its account has signed out, when the file under way %s', async (how) => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    let pick!: (files: unknown[]) => void;
    vi.stubGlobal('Dropbox', { choose: (o: { success: typeof pick }) => { pick = o.success; } });
    vi.stubGlobal('fetch', async () => new Response('%PDF-1.7\n'));
    try {
      h.holdUpload = how;
      h.request = request([item('d1', { kind: 'document' })]);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'From Dropbox' }));
      await waitFor(() => expect(pick).toBeDefined());
      pick(['one', 'two'].map((n) => ({ name: `${n}.pdf`, bytes: 9, link: `https://uc0.dl.dropboxusercontent.com/${n}` })));
      await waitFor(() => expect(h.uploads).toEqual(['one.pdf']));
      for (const l of h.authListeners) l('SIGNED_IN', { user: { id: 'ada-user' } });
      for (const l of h.authListeners) l('SIGNED_OUT', null);
      expect(await screen.findByRole('button', { name: 'Upload a file' })).toBeTruthy();
      expect(h.uploads).toEqual(['one.pdf']);
      expect(h.toastError).not.toHaveBeenCalled();
    } finally {
      for (const l of h.authListeners) l('SIGNED_IN', { user: { id: 'ada-user' } });
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

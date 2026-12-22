// A cloud pick belongs to the account that was signed in at the click. When that account
// signs out, or another takes its place, Google's window closes, its token is revoked,
// downloads stop, and nothing already fetched is handed over. A token refresh changes nothing.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: string, session: { user: { id: string } } | null) => void;
const auth = vi.hoisted(() => ({ userId: 'ada' as string | null, listeners: [] as unknown[] }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isViewAsClientSession: false, session: auth.userId ? { user: { id: auth.userId } } : null }) }));
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({
    auth: { onAuthStateChange: (l: Listener) => { auth.listeners.push(l); return { data: { subscription: { unsubscribe: () => undefined } } }; } },
  }),
}));
const emit = (event: string, userId: string | null) => {
  auth.userId = userId;
  act(() => { for (const l of auth.listeners as Listener[]) l(event, userId ? { user: { id: userId } } : null); });
};

const w = window as unknown as Record<string, unknown>;
const fetchMock = vi.fn();
const PDF = { id: 'x', name: 'Lease.pdf', mimeType: 'application/pdf' };
const dialog = { setVisible: vi.fn(), dispose: vi.fn() };
const revoke = vi.fn();
let tokens: { callback: (r: Record<string, unknown>) => void }[];
let onPick: (data: Record<string, unknown>) => void;

function installGoogle() {
  const chain = (names: string[]) => {
    const o: Record<string, unknown> = {};
    for (const n of names) o[n] = () => o;
    return o;
  };
  const builder = chain(['addView', 'enableFeature', 'setOAuthToken', 'setDeveloperKey', 'setAppId', 'setOrigin']);
  builder.setCallback = (cb: typeof onPick) => { onPick = cb; return builder; };
  builder.build = () => dialog;
  const view = chain(['setMode', 'setMimeTypes', 'setIncludeFolders', 'setSelectFolderEnabled']);
  w.google = {
    accounts: { oauth2: { initTokenClient: (c: (typeof tokens)[number]) => { tokens.push(c); return { requestAccessToken: () => undefined }; }, hasGrantedAllScopes: () => true, revoke } },
    picker: {
      PickerBuilder: function () { return builder; }, DocsView: function () { return view; }, ViewId: { DOCS: 'docs' }, DocsViewMode: { LIST: 'list' },
      Feature: { MULTISELECT_ENABLED: 'multi' }, Action: { PICKED: 'picked', CANCEL: 'cancel' }, Response: { ACTION: 'action', DOCUMENTS: 'docs' }, Document: { ID: 'id', NAME: 'name', MIME_TYPE: 'mimeType' },
    },
  };
}

async function show() {
  vi.resetModules();
  const { CloudPickButtons } = await import('../cloud/CloudPickButtons');
  const onFiles = vi.fn();
  render(<CloudPickButtons onFiles={onFiles} />);
  return onFiles;
}
const click = (source: string) => fireEvent.click(screen.getByRole('button', { name: `From ${source}` }));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

async function pickerOpen() {
  const onFiles = await show();
  click('Google Drive');
  await waitFor(() => expect(tokens).toHaveLength(1));
  tokens[0].callback({ access_token: 'token' });
  await waitFor(() => expect(dialog.setVisible).toHaveBeenCalledWith(true));
  return onFiles;
}

const answer = (url: string) => (url.includes('fields=size') ? Response.json({ size: '9' }) : new Response('%PDF-1.7\n'));

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset().mockImplementation(async (url: string) => answer(url));
  auth.userId = 'ada';
  auth.listeners = [];
  tokens = [];
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
  vi.stubEnv('VITE_GOOGLE_PICKER_API_KEY', 'example-api-key');
  vi.stubEnv('VITE_GOOGLE_OAUTH_CLIENT_ID', 'example-client');
  vi.stubEnv('VITE_GOOGLE_PROJECT_NUMBER', '1');
  installGoogle();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  document.querySelectorAll('script[src]').forEach((s) => s.remove());
  for (const name of ['Dropbox', 'google', 'gapi']) delete w[name];
});

describe('Google Drive, when the session ends', () => {
  it.each([['a sign-out', 'SIGNED_OUT', null], ['another account signing in', 'SIGNED_IN', 'grace']])('%s closes the open window, revokes the token and brings nothing', async (_n, event, user) => {
    const onFiles = await pickerOpen();
    emit(event, user);
    expect(dialog.setVisible).toHaveBeenLastCalledWith(false);
    expect(dialog.dispose).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('token', expect.any(Function));
    // A click already on its way out of the closed window.
    onPick({ action: 'picked', docs: [PDF] });
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a sign-out after the page is gone still revokes, and stops the download', async () => {
    const onFiles = await pickerOpen();
    let signal!: AbortSignal;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal!;
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    }));
    onPick({ action: 'picked', docs: [PDF, PDF] });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    cleanup();
    expect(signal.aborted).toBe(false);
    emit('SIGNED_OUT', null);
    expect(signal.aborted).toBe(true);
    expect(revoke).toHaveBeenCalledTimes(1);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a token that arrives after the sign-out is revoked and opens nothing', async () => {
    const onFiles = await show();
    click('Google Drive');
    await waitFor(() => expect(tokens).toHaveLength(1));
    emit('SIGNED_OUT', null);
    tokens[0].callback({ access_token: 'late' });
    await settle();
    expect(revoke).toHaveBeenCalledWith('late', expect.any(Function));
    expect(dialog.setVisible).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a sign-out between the token and the window opens nothing', async () => {
    await show();
    click('Google Drive');
    await waitFor(() => expect(tokens).toHaveLength(1));
    tokens[0].callback({ access_token: 'token' });
    emit('SIGNED_OUT', null); // before the page has acted on the token
    await settle();
    expect(revoke).toHaveBeenCalledWith('token', expect.any(Function));
    expect(dialog.setVisible).not.toHaveBeenCalledWith(true);
  });

  it('a sign-out as the last file lands drops them all', async () => {
    const onFiles = await pickerOpen();
    // The body ends, and the account signs out in the same breath.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('fields=size')) return answer(url);
      return new Response(new ReadableStream({ pull: (c) => { c.enqueue(new Uint8Array(4)); c.close(); emit('SIGNED_OUT', null); } }, { highWaterMark: 0 }));
    });
    onPick({ action: 'picked', docs: [PDF] });
    await waitFor(() => expect(revoke).toHaveBeenCalled());
    await settle();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a token refresh, or the same account confirmed again, stops nothing; the token is kept', async () => {
    const onFiles = await pickerOpen();
    emit('INITIAL_SESSION', 'ada');
    emit('TOKEN_REFRESHED', 'ada');
    emit('SIGNED_IN', 'ada');
    expect(dialog.dispose).not.toHaveBeenCalled();
    onPick({ action: 'picked', docs: [PDF] });
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    const [files, signal] = onFiles.mock.calls[0] as [File[], AbortSignal];
    expect(files.map((f) => f.name)).toEqual(['Lease.pdf']);
    // Revoking would make the client approve access again at every pick.
    expect(revoke).not.toHaveBeenCalled();
    // What the upload then holds goes on following the account.
    expect(signal.aborted).toBe(false);
    emit('SIGNED_OUT', null);
    expect(signal.aborted).toBe(true);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('leaving the page closes the window, and a token still to come opens none', async () => {
    const onFiles = await pickerOpen();
    cleanup();
    expect(dialog.dispose).toHaveBeenCalledTimes(1);
    await settle();
    expect(onFiles).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();

    dialog.setVisible.mockClear();
    await show();
    click('Google Drive');
    await waitFor(() => expect(tokens).toHaveLength(2));
    cleanup();
    tokens[1].callback({ access_token: 'token' });
    await settle();
    expect(dialog.setVisible).not.toHaveBeenCalled();
  });
});

describe('Dropbox, when the session ends', () => {
  let choice: { success: (files: unknown[]) => void };
  const choose = vi.fn((o: typeof choice) => { choice = o; });
  const LEASE = { name: 'Lease.pdf', bytes: 9, link: 'https://uc0.dl.dropboxusercontent.com/a' };

  it('files it returns after a sign-out are ignored', async () => {
    w.Dropbox = { choose };
    const onFiles = await show();
    click('Dropbox');
    await waitFor(() => expect(choose).toHaveBeenCalled());
    emit('SIGNED_OUT', null);
    emit('SIGNED_IN', 'grace');
    choice.success([LEASE]);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a sign-out mid-download cancels it, and the rest are never fetched', async () => {
    w.Dropbox = { choose };
    const cancelled = vi.fn();
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({ cancel: cancelled })));
    const onFiles = await show();
    click('Dropbox');
    await waitFor(() => expect(choose).toHaveBeenCalled());
    choice.success([LEASE, LEASE]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settle();
    emit('SIGNED_OUT', null);
    await waitFor(() => expect(cancelled).toHaveBeenCalled());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('a sign-out while its script loads opens nothing', async () => {
    await show();
    click('Dropbox');
    await waitFor(() => expect(document.getElementById('dropboxjs')).not.toBeNull());
    emit('SIGNED_OUT', null);
    choose.mockClear();
    w.Dropbox = { choose };
    (document.getElementById('dropboxjs') as HTMLScriptElement).onload!(new Event('load'));
    await settle();
    expect(choose).not.toHaveBeenCalled();
  });
});

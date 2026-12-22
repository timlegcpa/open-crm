// Dropbox and Google Drive beside a portal upload: absent without keys, nothing of theirs
// loaded before a click, only the provider's own download hosts fetched, and every file
// typed from our own list and held to the upload limit.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ viewing: false }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isViewAsClientSession: auth.viewing, session: { user: { id: 'ada' } } }) }));

vi.mock('@/lib/supabase', () => ({ getSupabase: () => ({ auth: { onAuthStateChange: () => ({}) } }) }));

import { MAX_FILE_SIZE } from '../lib/documentNames';
import { googleExportType, nameWithExtension, PICKABLE_EXTENSIONS, readCapped, typeFromName } from '../cloud/files';
import { downloadFromDropbox, isDropboxDownload } from '../cloud/dropbox';
import { downloadFromGoogle } from '../cloud/google';

const LINK = 'https://uc0.dl.dropboxusercontent.com/file.pdf';
const fetchMock = vi.fn();
const live = new AbortController().signal;
const w = window as unknown as Record<string, unknown>;
const scripts = () => [...document.querySelectorAll<HTMLScriptElement>('script[src]')].map((s) => s.src);
const settle = (src: string, event: 'load' | 'error') => {
  const el = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`)!;
  if (event === 'load') el.onload!(new Event('load'));
  else (el.onerror as () => void)();
};

/** A fresh copy each time: loadScript remembers what this page has loaded. */
async function buttons(onFiles = vi.fn()) {
  vi.resetModules();
  const { CloudPickButtons } = await import('../cloud/CloudPickButtons');
  render(<CloudPickButtons onFiles={onFiles} />);
  return onFiles;
}

beforeEach(() => {
  auth.viewing = false;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  for (const name of ['VITE_DROPBOX_APP_KEY', 'VITE_GOOGLE_PICKER_API_KEY', 'VITE_GOOGLE_OAUTH_CLIENT_ID', 'VITE_GOOGLE_PROJECT_NUMBER']) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  document.querySelectorAll('script[src]').forEach((s) => s.remove());
  for (const name of ['Dropbox', 'google', 'gapi']) delete w[name];
});

const DROPBOX_SDK = 'https://www.dropbox.com/static/api/2/dropins.js';
const google = () => {
  vi.stubEnv('VITE_GOOGLE_PICKER_API_KEY', 'example-api-key');
  vi.stubEnv('VITE_GOOGLE_OAUTH_CLIENT_ID', 'example-client');
  vi.stubEnv('VITE_GOOGLE_PROJECT_NUMBER', '1');
};

describe('what is offered', () => {
  it('nothing without keys, and no script', async () => {
    await buttons();
    expect(screen.queryByRole('button')).toBeNull();
    expect(scripts()).toEqual([]);
  });

  it('Google needs all three of its values', async () => {
    google();
    vi.stubEnv('VITE_GOOGLE_PROJECT_NUMBER', ' ');
    await buttons();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('nothing while viewing as a client', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    google();
    auth.viewing = true;
    await buttons();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('loads a script on the click only: not on render, hover or focus, and only that provider’s', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    google();
    await buttons();
    const button = screen.getByRole('button', { name: 'From Dropbox' });
    fireEvent.pointerEnter(button);
    fireEvent.mouseOver(button);
    fireEvent.focus(button);
    fireEvent.touchStart(button);
    expect(scripts()).toEqual([]);
    fireEvent.click(button);
    await waitFor(() => expect(scripts()).toEqual([DROPBOX_SDK]));
    expect(document.getElementById('dropboxjs')).toHaveAttribute('data-app-key', 'example');
  });

  it('is used by the portal’s two uploads and nowhere else', () => {
    const root = resolve(process.cwd(), 'src');
    const users = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__') && !f.includes('/cloud/'))
      .filter((f) => /\/cloud\//.test(readFileSync(join(root, f), 'utf8')));
    expect(users.sort()).toEqual(['features/documents/portal/PortalDocuments.tsx', 'features/requests/portal.tsx']);
  });
});

describe('from Dropbox', () => {
  const choose = vi.fn();
  const pick = (over = {}) => ({ name: 'Lease.pdf', link: LINK, bytes: 9, ...over });

  it('hands over the good files, says why another was left, and asks for nothing but our types', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    fetchMock.mockImplementation(async () => new Response('%PDF-1.7\n'));
    choose.mockImplementation((o) => o.success([pick(), pick({ name: 'run.exe' }), pick({ name: 'far.pdf', link: 'https://evil.example.test/far.pdf' })]));
    const onFiles = await buttons();
    fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
    await waitFor(() => expect(scripts()).toHaveLength(1));
    w.Dropbox = { choose };
    settle(DROPBOX_SDK, 'load');
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    const files = onFiles.mock.calls[0][0] as File[];
    expect(files.map((f) => [f.name, f.type])).toEqual([['Lease.pdf', 'application/pdf']]);
    expect(await screen.findByText('run.exe: unsupported file type.')).toBeInTheDocument();
    expect(screen.getByText('far.pdf: could not be downloaded.')).toBeInTheDocument();
    expect(fetchMock.mock.calls).toEqual([[LINK, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: expect.any(AbortSignal) }]]);
    expect(choose.mock.calls[0][0]).toMatchObject({ extensions: PICKABLE_EXTENSIONS, sizeLimit: MAX_FILE_SIZE, folderselect: false });
  });

  it('asks for a second click when loading used up the first', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    vi.stubGlobal('navigator', Object.create(navigator, { userActivation: { value: { isActive: false } } }));
    choose.mockClear();
    await buttons();
    fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
    await waitFor(() => expect(scripts()).toHaveLength(1));
    w.Dropbox = { choose };
    settle(DROPBOX_SDK, 'load');
    expect(await screen.findByText('Dropbox is ready. Choose From Dropbox again to open it.')).toBeInTheDocument();
    expect(choose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
    await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
  });

  it('a script that did not load says so, and the next click tries again', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    await buttons();
    fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
    await waitFor(() => expect(scripts()).toHaveLength(1));
    settle(DROPBOX_SDK, 'error');
    expect(await screen.findByText('Dropbox did not open. Try again.')).toBeInTheDocument();
    expect(scripts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
    await waitFor(() => expect(scripts()).toHaveLength(1));
  });

  it('fetches only from Dropbox’s own download hosts, over https', async () => {
    expect(isDropboxDownload(LINK)).toBe(true);
    for (const bad of [
      'http://uc0.dl.dropboxusercontent.com/f', 'https://dropboxusercontent.com.evil.example.test/f', 'https://evildropboxusercontent.com/f',
      'https://uc0.dl.dropboxusercontent.com@evil.example.test/f', 'https://www.dropbox.com/f', 'javascript:alert(1)', 'nonsense',
    ]) {
      expect(isDropboxDownload(bad), bad).toBe(false);
      await expect(downloadFromDropbox(pick({ link: bad }), live)).rejects.toThrow('could not be downloaded');
    }
    await expect(downloadFromDropbox(pick({ bytes: MAX_FILE_SIZE + 1 }), live)).rejects.toThrow(/over the/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('from Google Drive', () => {
  const urls = () => fetchMock.mock.calls.map(([url]) => url as string);

  it('exports Google’s own files, and downloads others with the token to Google only', async () => {
    fetchMock.mockImplementation(async (url: string) => (url.includes('fields=size') ? Response.json({ size: '9' }) : new Response('%PDF-1.7\n')));
    const sheet = await downloadFromGoogle('token', { id: 'a/../b', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet' }, live);
    expect([sheet.name, sheet.type]).toEqual(['Budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);
    expect(urls()[0]).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/a%2F\.\.%2Fb\/export\?/);
    const pdf = await downloadFromGoogle('token', { id: 'x', name: 'Lease.pdf', mimeType: 'application/pdf' }, live);
    expect([pdf.name, pdf.type]).toEqual(['Lease.pdf', 'application/pdf']);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(new URL(url as string).origin).toBe('https://www.googleapis.com');
      expect(init).toMatchObject({ headers: { Authorization: 'Bearer token' }, credentials: 'omit' });
    }
  });

  it('asks the size before the bytes, and refuses a type we do not take', async () => {
    fetchMock.mockImplementation(async () => Response.json({ size: String(MAX_FILE_SIZE + 1) }));
    await expect(downloadFromGoogle('token', { id: 'x', name: 'Big.pdf', mimeType: 'application/pdf' }, live)).rejects.toThrow(/over the/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(downloadFromGoogle('token', { id: 'x', name: 'run.exe', mimeType: 'application/x-msdownload' }, live)).rejects.toThrow('unsupported file type');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks for drive.file only, a new token for every pick, and stops when the client closes the window', async () => {
    google();
    const configs: Record<string, any>[] = [];
    const builder: Record<string, any> = {};
    let onPick!: (data: Record<string, unknown>) => void;
    for (const m of ['addView', 'enableFeature', 'setOAuthToken', 'setDeveloperKey', 'setAppId', 'setOrigin']) builder[m] = vi.fn(() => builder);
    builder.setCallback = (cb: typeof onPick) => { onPick = cb; return builder; };
    builder.build = () => ({ setVisible: () => undefined, dispose: () => undefined });
    const view: Record<string, any> = {};
    for (const m of ['setMode', 'setMimeTypes', 'setIncludeFolders', 'setSelectFolderEnabled']) view[m] = () => view;
    w.google = {
      accounts: { oauth2: { initTokenClient: (c: Record<string, any>) => { configs.push(c); return { requestAccessToken: () => undefined }; }, hasGrantedAllScopes: () => true } },
      picker: {
        PickerBuilder: function () { return builder; }, DocsView: function () { return view; }, ViewId: { DOCS: 'docs' }, DocsViewMode: { LIST: 'list' },
        Feature: { MULTISELECT_ENABLED: 'multi' }, Action: { PICKED: 'picked', CANCEL: 'cancel' }, Response: { ACTION: 'action', DOCUMENTS: 'docs' }, Document: { ID: 'id', NAME: 'name', MIME_TYPE: 'mimeType' },
      },
    };
    fetchMock.mockImplementation(async (url: string) => (url.includes('fields=size') ? Response.json({ size: '9' }) : new Response('%PDF-1.7\n')));
    const onFiles = await buttons();
    const button = screen.getByRole('button', { name: 'From Google Drive' });

    fireEvent.click(button);
    await waitFor(() => expect(configs).toHaveLength(1));
    expect(configs[0]).toMatchObject({ client_id: 'example-client', scope: 'https://www.googleapis.com/auth/drive.file', include_granted_scopes: false });
    configs[0].error_callback({ type: 'popup_closed' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(builder.setOAuthToken).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(configs).toHaveLength(2));
    configs[1].callback({ access_token: 'fresh' });
    await waitFor(() => expect(builder.setOAuthToken).toHaveBeenCalledWith('fresh'));
    onPick({ action: 'loaded' });
    onPick({ action: 'picked', docs: [{ id: 'x', name: 'Lease.pdf', mimeType: 'application/pdf' }] });
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect(scripts()).toEqual([]);
  });
});

describe('names, types and size', () => {
  it('types a file by our list alone', () => {
    expect(typeFromName('A.B.PDF')).toBe('application/pdf');
    for (const bad of ['README', 'x.html', 'x.xlsm', 'x.', '.']) expect(typeFromName(bad), bad).toBeNull();
    expect(nameWithExtension('Budget.pdf', 'text/csv')).toBe('Budget.pdf.csv');
    expect(googleExportType('constructor')).toBeNull();
  });

  it('stops reading at the limit, whatever the size header says', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => { sent += 1; c.enqueue(new Uint8Array(10)); } });
    await expect(readCapped(new Response(endless, { headers: { 'content-length': '5' } }), live, 35)).rejects.toThrow(/over the/);
    expect(sent).toBeLessThan(10);
    await expect(readCapped(new Response('small', { headers: { 'content-length': '99' } }), live, 35)).rejects.toThrow(/over the/);
    expect((await readCapped(new Response('fits'), live, 4)).size).toBe(4);
  });
});

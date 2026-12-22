import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { EdgeError } from '@/lib/edge';
import type { ClientDocument, ClientFolder, Section } from '../types';

const h = vi.hoisted(() => ({
  width: 0,
  folders: [] as unknown[],
  docs: [] as unknown[],
  shared: [] as unknown[],
  upload: vi.fn(),
  download: vi.fn(),
  deleteDocument: vi.fn(),
  createFolder: vi.fn(),
  authListeners: [] as Array<(event: string, session: unknown) => void>,
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ clientContactId: 'ada', isViewAsClientSession: false, session: { user: { id: 'ada-user' } } }) }));
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({ auth: { onAuthStateChange: (l: (event: string, session: unknown) => void) => { h.authListeners.push(l); return {}; } } }),
}));
vi.mock('@/hooks/usePublicBranding', () => ({ usePublicBranding: () => ({ displayName: 'Example Co' }) }));
vi.mock('../portal/useWidth', () => ({ useWidth: () => ({ ref: () => undefined, width: h.width }) }));
vi.mock('../viewer/DocumentViewer', () => ({
  default: ({ name, onClose }: { name: string; onClose: () => void }) => (
    <div>
      <p>Previewing {name}</p>
      <button type="button" onClick={onClose}>Close preview</button>
    </div>
  ),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  listFoldersAtPath: async (_c: string, path: string, held: Section) => (h.folders as ClientFolder[]).filter((f) => f.parent_path === path && f.held_by === held),
  listDocumentsAtPath: async (_c: string, path: string, held: Section) => (h.docs as ClientDocument[]).filter((d) => d.folder_path === path && d.held_by === held),
  listAllFolders: async (_c: string, held: Section) => (h.folders as ClientFolder[]).filter((f) => f.held_by === held),
  listSharedWithMe: async () => h.shared,
  folderChildCounts: async () => ({}),
  uploadDocument: h.upload,
  downloadDocument: h.download,
  deleteDocument: h.deleteDocument,
  createFolder: h.createFolder,
}));

import PortalDocuments from '../portal/PortalDocuments';

const folder = (id: string, name: string, parent_path: string, held_by: Section) => ({ id, name, parent_path, held_by, contact_id: 'ada', created_at: '2026-09-01T00:00:00Z' });
const doc = (id: string, original_filename: string, folder_path: string, held_by: Section) => ({
  id, original_filename, folder_path, held_by, contact_id: 'ada', file_size: 2048, mime_type: 'application/pdf', created_at: '2026-09-01T00:00:00Z',
});
const pdf = (name: string) => new File(['%PDF-1.7\n'], name, { type: 'application/pdf' });

async function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <PortalDocuments />
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: 'All documents' });
}
const tree = () => within(screen.getByRole('navigation', { name: 'Folders' }));
const pick = (...files: File[]) => fireEvent.change(screen.getByLabelText('Choose files to upload'), { target: { files } });

beforeEach(() => {
  vi.clearAllMocks();
  h.width = 0;
  h.folders = [folder('f1', 'Agreements', '/', 'owner'), folder('f2', 'Receipts', '/', 'client'), folder('f3', 'March', '/Receipts/', 'client')];
  h.docs = [doc('d1', 'Terms.pdf', '/Agreements/', 'owner'), doc('d2', 'Lunch.pdf', '/Receipts/March/', 'client')];
  h.shared = [];
  h.upload.mockResolvedValue({ id: 'new', filename: 'x' });
});

describe('getting around', () => {
  it('starts on the groups, opens a folder from the list, and the focus follows to its name', async () => {
    await open();
    const top = within(screen.getByRole('list', { name: 'All documents' }));
    expect(top.queryByText('Shared from another account')).toBeNull();
    fireEvent.click(top.getByRole('button', { name: /Shared with you/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder Agreements' }));
    expect(await screen.findByRole('button', { name: 'Preview Terms.pdf' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Agreements' })).toHaveFocus());
    fireEvent.click(screen.getByRole('button', { name: 'Back to Shared with you' }));
    expect(await screen.findByRole('button', { name: 'Open folder Agreements' })).toBeInTheDocument();
  });

  it('the tree unfolds and says which folder is open', async () => {
    await open();
    fireEvent.click(await tree().findByRole('button', { name: 'Folders in Receipts' }));
    expect(tree().getByRole('button', { name: 'Folders in Receipts' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(tree().getByRole('button', { name: 'March' }));
    expect(await screen.findByRole('button', { name: 'Preview Lunch.pdf' })).toBeInTheDocument();
    expect(tree().getByRole('button', { name: 'March' })).toHaveAttribute('aria-current', 'true');
    expect(within(screen.getByRole('navigation', { name: 'You are in' })).getByRole('button', { name: 'Receipts' })).toBeInTheDocument();
  });

  it('what the owner shared can be read and downloaded, never changed', async () => {
    h.shared = [doc('d9', 'Lease.pdf', '/', 'owner')];
    await open();
    fireEvent.click(await tree().findByRole('button', { name: 'Agreements' }));
    await screen.findByRole('button', { name: 'Download Terms.pdf' });
    fireEvent.click(await tree().findByRole('button', { name: 'Shared from another account' }));
    await screen.findByRole('button', { name: 'Download Lease.pdf' });
    expect(screen.queryByRole('button', { name: /^(Rename|Move|Delete) / })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('a preview opens beside the list, and closing it returns to the row', async () => {
    await open();
    fireEvent.click(await tree().findByRole('button', { name: 'Agreements' }));
    const file = await screen.findByRole('button', { name: 'Preview Terms.pdf' });
    file.focus();
    fireEvent.click(file);
    expect(await screen.findByText('Previewing Terms.pdf')).toBeInTheDocument();
    expect(screen.getByRole('separator', { name: 'Resize the preview' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview Terms.pdf' })).toHaveFocus());
  });
});

describe('uploads', () => {
  it('from a read-only place they land in Your uploads, one after the other, and the panel says how it went', async () => {
    let first!: () => void;
    h.upload.mockImplementationOnce(() => new Promise((r) => { first = () => r({ id: '1', filename: 'a' }); }));
    await open();
    fireEvent.click(await tree().findByRole('button', { name: 'Agreements' }));
    await screen.findByRole('button', { name: 'Preview Terms.pdf' });
    pick(pdf('a.pdf'), pdf('b.pdf'));
    expect(await screen.findByRole('heading', { name: 'Your uploads' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Uploading 1 of 2'));
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.upload.mock.calls[0][0]).toMatchObject({ contactId: 'ada', folderPath: '/', heldBy: 'client' });
    expect(screen.queryByRole('button', { name: 'Dismiss uploads' })).toBeNull();
    first();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 files uploaded'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss uploads' }));
    expect(screen.queryByText('a.pdf')).toBeNull();
  });

  it('goes to the open folder of the client’s own', async () => {
    await open();
    fireEvent.click(await tree().findByRole('button', { name: 'Receipts' }));
    await screen.findByRole('heading', { name: 'Receipts' });
    pick(pdf('a.pdf'));
    await waitFor(() => expect(h.upload.mock.calls[0]?.[0]).toMatchObject({ folderPath: '/Receipts/' }));
    expect(await screen.findByText('Uploaded to Receipts')).toBeInTheDocument();
  });

  it('a file the checks refuse is never sent and cannot be retried; one the server refused can', async () => {
    h.upload.mockRejectedValueOnce(new Error('The server is busy.'));
    await open();
    pick(new File(['MZ'], 'run.exe', { type: 'application/x-msdownload' }), new File(['nope'], 'fake.pdf', { type: 'application/pdf' }), pdf('a.pdf'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('3 files not uploaded'));
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Not uploaded: unsupported file type.')).toBeInTheDocument();
    expect(screen.getByText('Not uploaded: the content does not match its type.')).toBeInTheDocument();
    expect(screen.getByText('The server is busy.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Try .* again$/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try a.pdf again' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 file uploaded, 2 not uploaded'));
  });
});

describe('from a cloud drive', () => {
  it('a picked file meets the same checks, and lands in the folder that was open at the click', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    let pick!: (files: unknown[]) => void;
    vi.stubGlobal('Dropbox', { choose: (o: { success: typeof pick }) => { pick = o.success; } });
    vi.stubGlobal('fetch', async (url: string) => new Response(url.endsWith('good') ? '%PDF-1.7\n' : '<html>'));
    try {
      await open();
      fireEvent.click(await tree().findByRole('button', { name: 'Receipts' }));
      await screen.findByRole('heading', { name: 'Receipts' });
      fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
      await waitFor(() => expect(pick).toBeDefined());
      fireEvent.click(tree().getByRole('button', { name: 'All documents' }));
      pick(['good', 'bad'].map((n) => ({ name: `${n}.pdf`, bytes: 9, link: `https://uc0.dl.dropboxusercontent.com/${n}` })));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 file uploaded, 1 not uploaded'));
      expect(h.upload.mock.calls.map(([i]) => [i.file.name, i.folderPath, i.heldBy])).toEqual([['good.pdf', '/Receipts/', 'client']]);
      expect(screen.getByText('Not uploaded: the content does not match its type.')).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('an upload stops, and the next never starts, once another account is signed in', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'example');
    let pick!: (files: unknown[]) => void;
    vi.stubGlobal('Dropbox', { choose: (o: { success: typeof pick }) => { pick = o.success; } });
    vi.stubGlobal('fetch', async () => new Response('%PDF-1.7\n'));
    h.upload.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
    try {
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'From Dropbox' }));
      await waitFor(() => expect(pick).toBeDefined());
      pick(['one', 'two'].map((n) => ({ name: `${n}.pdf`, bytes: 9, link: `https://uc0.dl.dropboxusercontent.com/${n}` })));
      await waitFor(() => expect(h.upload).toHaveBeenCalledTimes(1));
      expect(await screen.findByText('two.pdf')).toBeInTheDocument();
      for (const l of h.authListeners) l('TOKEN_REFRESHED', { user: { id: 'ada-user' } });
      expect(h.upload.mock.calls[0][0].signal.aborted).toBe(false);
      for (const l of h.authListeners) l('SIGNED_IN', { user: { id: 'grace-user' } });
      await waitFor(() => expect(screen.queryByText('two.pdf')).toBeNull());
      expect(screen.queryByText('one.pdf')).toBeNull();
      expect(h.upload).toHaveBeenCalledTimes(1);
    } finally {
      for (const l of h.authListeners) l('SIGNED_IN', { user: { id: 'ada-user' } });
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

describe('a locked file', () => {
  it('is listed like any other, and says only that it cannot be opened when it is asked for', async () => {
    const said = vi.spyOn(toast, 'error');
    h.download.mockRejectedValueOnce(new EdgeError('invalid', { status: 423, code: 'document_locked', message: "This file can't be opened." }));
    h.width = 360;
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Folders' }));
    fireEvent.click(await tree().findByRole('button', { name: 'Folders in Receipts' }));
    fireEvent.click(tree().getByRole('button', { name: 'March' }));
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Actions for Lunch.pdf' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(said).toHaveBeenCalledWith('The download did not start', expect.objectContaining({ description: "This file can't be opened." })));
    expect(JSON.stringify(said.mock.calls) + document.body.textContent).not.toMatch(/virus|infected|scan/i);
  });
});

describe('on a phone', () => {
  it('has no panes: folders open in a sheet, a row keeps its actions in a menu, a document fills the screen', async () => {
    h.width = 360;
    await open();
    expect(screen.queryByRole('navigation', { name: 'Folders' })).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Folders' }));
    fireEvent.click(await tree().findByRole('button', { name: 'Folders in Receipts' }));
    fireEvent.click(tree().getByRole('button', { name: 'March' }));
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Folders' })).toBeNull());

    const actions = await screen.findByRole('button', { name: 'Actions for Lunch.pdf' });
    fireEvent.keyDown(actions, { key: 'Enter' });
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Download', 'Rename', 'Move', 'Delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download' }));
    expect(h.download).toHaveBeenCalledWith(expect.objectContaining({ id: 'd2' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Preview Lunch.pdf' }));
    const sheet = await screen.findByRole('dialog', { name: 'Lunch.pdf' });
    expect(await within(sheet).findByText('Previewing Lunch.pdf')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close preview' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

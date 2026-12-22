// An upload to a request item stops between any two of its steps once its signal is aborted,
// and both calls it makes carry that signal.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ upload: vi.fn(), invoke: vi.fn() }));
vi.mock('@/features/documents/api', () => ({ uploadDocument: h.upload, ensureFolder: vi.fn() }));
vi.mock('@/lib/edge', () => ({ invokeEdge: h.invoke }));

import { uploadToItem } from '../portalApi';

const run = (signal: AbortSignal, ensureListFolder: () => Promise<void> = async () => undefined) =>
  uploadToItem({
    file: new File(['x'], 'a.pdf'), contactId: 'ada', itemId: 'i1', category: 'general', signal, ensureListFolder,
    list: { title: 'Onboarding', sent_at: '2026-06-02T00:00:00Z', created_at: '2026-06-01T00:00:00Z' },
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.upload.mockResolvedValue({ id: 'd1', filename: 'a.pdf' });
  h.invoke.mockResolvedValue('fulfilled');
});

describe('uploadToItem', () => {
  it('passes its signal to the upload and to the link', async () => {
    const { signal } = new AbortController();
    await run(signal);
    expect(h.upload.mock.calls[0][0].signal).toBe(signal);
    expect(h.invoke.mock.calls[0][2].signal).toBe(signal);
  });

  it('does nothing when already aborted, and uploads nothing when aborted while the folder is made', async () => {
    const folder = vi.fn(async () => undefined);
    await expect(run(AbortSignal.abort(), folder)).rejects.toThrow();
    expect(folder).not.toHaveBeenCalled();
    const c = new AbortController();
    await expect(run(c.signal, async () => c.abort())).rejects.toThrow();
    expect(h.upload).not.toHaveBeenCalled();
  });
});

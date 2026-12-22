import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), getBoardSettings: h.get, saveBoardSettings: h.save }));

import { BoardSettingsSection } from '../settings';

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BoardSettingsSection />
    </QueryClientProvider>,
  );
const field = () => screen.getByLabelText('Days in Done before archiving') as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  h.save.mockResolvedValue(undefined);
});

it('shows the stored days and saves a whole number, held to the range', async () => {
  h.get.mockResolvedValue({ auto_archive_days: 30 });
  open();
  await waitFor(() => expect(field().value).toBe('30'));
  fireEvent.change(field(), { target: { value: '2.5' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(field(), { target: { value: '900' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(h.save.mock.calls[0]?.[0]).toEqual({ auto_archive_days: 365 }));
  expect(field().value).toBe('365');
});

it('a failed read offers nothing to save, so the stored value cannot be overwritten blind', async () => {
  h.get.mockRejectedValue(new Error('offline'));
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the settings');
  expect(field()).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
});

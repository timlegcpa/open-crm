import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

vi.mock('@/lib/supabase', async () => (await import('@/__tests__/fakeSupabase')).supabaseModule);
const invoke = vi.fn();
vi.mock('@/lib/edge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/edge')>()),
  invokeEdge: async (name: string, body: Record<string, unknown>, opts?: { parse?: (d: unknown) => unknown }) => {
    const data = await invoke(name, body);
    return opts?.parse ? opts.parse(data) : data;
  },
}));
vi.mock('@/features/documents/viewer/PreviewSurface', () => ({ default: () => <p>pages</p> }));
vi.mock('@/components/contacts/ContactPicker', () => ({
  ContactPicker: ({ onSelect }: { onSelect: (c: { id: string; name: string }) => void }) => (
    <button type="button" onClick={() => onSelect({ id: '10000000-0000-4000-8000-00000000000a', name: 'Ada Example' })}>Pick Ada</button>
  ),
}));

import { fake } from '@/__tests__/fakeSupabase';
import { EdgeError } from '@/lib/edge';
import { WaitingFaxBadge } from '../badges';
import { FaxesPage } from '../pages';
import { SendAsFaxButton } from '../SendAsFaxButton';

const ADA = '10000000-0000-4000-8000-00000000000a';
const DOC = '20000000-0000-4000-8000-000000000001';

const fax = (id: string, over: Record<string, unknown> = {}) => ({
  id, direction: 'inbound', status: 'received', remote_number: '+15555550177', contact_id: null, document_id: null, document_name: null,
  pages: 2, failure_code: null, file_size: 900, filed_at: null, dismissed_at: null, created_at: '2026-10-01T15:00:00Z', completed_at: null, ...over,
});
const out = (id: string, over: Record<string, unknown> = {}) =>
  fax(id, { direction: 'outbound', status: 'delivered', document_id: DOC, document_name: 'Agreement.pdf', remote_number: '+15555550142', ...over });

let setup: { configured: boolean; fax_number: string | null };
let sendAnswer: () => unknown;

function show(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);
}
const sends = () => invoke.mock.calls.filter(([, b]) => (b as { action?: string }).action === 'send').map(([, b]) => b as Record<string, string>);

beforeEach(() => {
  fake.reset();
  setup = { configured: true, fax_number: '+15555550100' };
  sendAnswer = () => ({ id: 'x', status: 'sending', failure_code: null });
  invoke.mockReset();
  invoke.mockImplementation(async (_name: string, body: { action?: string }) => {
    if (body.action === 'status') return setup;
    if (body.action === 'send') return sendAnswer();
    return {};
  });
  fake.state.tables.contacts = [{ id: ADA, first_name: 'Ada', last_name: 'Example', full_name: 'Ada Example', status: 'client', source: 'other', contact_services: [] }];
  fake.state.tables.faxes = [];
});

describe('the Faxes page', () => {
  it('says plainly when faxing is not set up, and offers no check', async () => {
    setup = { configured: false, fax_number: null };
    show(<FaxesPage />);
    expect(await screen.findByText('Faxing is not set up')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });

  it('lists what waits and what was sent, and an unclear send never reads as a failure', async () => {
    fake.state.tables.faxes = [
      fax('f1'), fax('f2', { filed_at: '2026-10-02T00:00:00Z', remote_number: '+15555550188' }),
      out('o1'), out('o2', { status: 'unknown', remote_number: '+15555550143' }),
    ];
    show(<FaxesPage />);
    expect(await screen.findByRole('button', { name: 'Open the fax from (555) 555-0177' })).toBeInTheDocument();
    expect(screen.queryByText('(555) 555-0188')).toBeNull();
    const unclear = (await screen.findByText('(555) 555-0143')).closest('tr') as HTMLElement;
    expect(within(unclear).getByText('Unconfirmed')).toBeInTheDocument();
    expect(within(unclear).queryByRole('button', { name: 'Confirmation' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Confirmation' })).toHaveLength(1);
  });

  it('files a received fax once a contact is picked, or dismisses it', async () => {
    fake.state.tables.faxes = [fax('f1', { created_at: '2026-10-01T15:00:00Z' })];
    show(<FaxesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Open the fax/ }));
    expect(screen.getByRole('button', { name: 'File' })).toBeDisabled();
    expect(screen.getByText('The contact will see this file in their portal.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pick Ada' }));
    fireEvent.click(screen.getByRole('button', { name: 'File' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('crm-fax', {
      action: 'file', fax_id: 'f1', contact_id: ADA, filename: 'Fax 2026-10-01', folder_path: '/Faxes/',
    }));
    fireEvent.click(await screen.findByRole('button', { name: /Open the fax/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('crm-fax', { action: 'dismiss', fax_id: 'f1' }));
  });

  it('counts only the faxes nobody handled', async () => {
    fake.state.tables.faxes = [fax('f1'), fax('f2'), fax('f3', { dismissed_at: '2026-10-02T00:00:00Z' }), out('o1')];
    show(<WaitingFaxBadge />);
    expect(await screen.findByText('2')).toBeInTheDocument();
  });
});

describe('Send as fax', () => {
  const button = (mimeType = 'application/pdf') => <SendAsFaxButton contactId={ADA} documentId={DOC} name="Agreement.pdf" mimeType={mimeType} />;
  const toLastLook = async () => {
    show(button());
    fireEvent.click(await screen.findByRole('button', { name: 'Send as fax' }));
    fireEvent.change(screen.getByLabelText('Fax number'), { target: { value: '555 555 0142' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  };

  it('is offered for a PDF only, and only when faxing is set up', async () => {
    const image = show(button('image/png'));
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).toBeNull();
    image.unmount();
    setup = { configured: false, fax_number: null };
    show(button());
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the file, the contact and the number before it sends', async () => {
    await toLastLook();
    expect(await screen.findByText('Ada Example')).toBeInTheDocument();
    expect(screen.getByText('(555) 555-0142')).toBeInTheDocument();
    expect(sends()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Send fax' }));
    expect(await screen.findByText(/shows the result within a few minutes/)).toBeInTheDocument();
    expect(sends()).toEqual([expect.objectContaining({ contact_id: ADA, document_id: DOC, to: '+15555550142' })]);
  });

  it('after a lost answer it asks again with the SAME id, and offers no way back to a new one', async () => {
    sendAnswer = () => { throw new EdgeError('network'); };
    await toLastLook();
    fireEvent.click(screen.getByRole('button', { name: 'Send fax' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('will not send twice');
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    sendAnswer = () => ({ id: 'x', status: 'sending', failure_code: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText(/shows the result within a few minutes/);
    const ids = sends().map((b) => b.request_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });

  it('a certain refusal says so and lets the number be corrected', async () => {
    sendAnswer = () => { throw new EdgeError('server', { status: 502, code: 'unreachable' }); };
    await toLastLook();
    fireEvent.click(screen.getByRole('button', { name: 'Send fax' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was sent.');
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
  });
});

describe('the numbers an assistant may fax', () => {
  it('lists them, adds a whole number only, and removes one', async () => {
    fake.state.tables.fax_numbers = [{ number: '+15555550142', created_at: '2026-10-01T15:00:00Z' }];
    show(<FaxesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove (555) 555-0142' }));
    await waitFor(() => expect(fake.state.rpcCalls).toContainEqual({ name: 'fax_number_set', args: { p_number: '+15555550142', p_allowed: false } }));

    const allow = screen.getByRole('button', { name: 'Allow' });
    const input = screen.getByLabelText('Fax number to allow');
    fireEvent.change(input, { target: { value: '555-01' } });
    expect(allow).toBeDisabled();
    fireEvent.change(input, { target: { value: '555 555 0199' } });
    await waitFor(() => expect(allow).toBeEnabled());
    fireEvent.click(allow);
    await waitFor(() => expect(fake.state.rpcCalls).toContainEqual({ name: 'fax_number_set', args: { p_number: '+15555550199', p_allowed: true } }));
    await waitFor(() => expect(input).toHaveValue(''));
  });
});

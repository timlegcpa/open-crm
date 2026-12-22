import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/lib/supabase', async () => (await import('@/__tests__/fakeSupabase')).supabaseModule);

import { fake } from '@/__tests__/fakeSupabase';
import { ClientEmailHistory } from '../ClientEmailHistory';

const ADA = '10000000-0000-4000-8000-00000000000a';
const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `e${n}`, contact_id: ADA, recipient: 'ada@example.test', subject: `Subject ${n}`, body: `Body ${n}`, document_name: null,
  status: 'sent', attempted_at: '2026-10-01T15:00:00Z', created_at: `2026-10-0${n}T15:00:00Z`, link: null, ...over,
});
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ClientEmailHistory contactId={ADA} />
    </QueryClientProvider>,
  );

beforeEach(() => fake.reset());

describe('ClientEmailHistory', () => {
  it('shows what was sent in full, with the link used or not, and an unsettled send as unconfirmed', async () => {
    fake.state.tables.client_emails = [
      row(1, { document_name: 'Agreement.pdf', link: { used_at: '2026-10-02T15:00:00Z', expires_at: '2026-10-08T15:00:00Z' } }),
      row(2, { status: 'attempting' }),
      row(3, { status: 'previewed', attempted_at: null }),
      row(4, { contact_id: 'someone-else' }),
    ];
    show();
    expect(await screen.findByText('Body 1')).toBeInTheDocument();
    expect(screen.getByText(/Agreement\.pdf\. Downloaded/)).toBeInTheDocument();
    expect(screen.getByText('Unconfirmed')).toBeInTheDocument();
    expect(screen.queryByText('Subject 3')).toBeNull();
    expect(screen.queryByText('Subject 4')).toBeNull();
  });

  it('renders nothing when nothing was sent, and says when it cannot load', async () => {
    fake.state.tables.client_emails = [];
    const { container, unmount } = show();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();
    fake.state.errors['client_emails:select'] = { message: 'permission denied' };
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
  });
});

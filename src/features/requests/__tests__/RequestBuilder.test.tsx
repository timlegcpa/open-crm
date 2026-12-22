// Who a request goes to, in the builder: a choice only where there is a spouse address, and
// what choosing it means said before anything is sent.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { RequestWithItems } from '../lib/requests';

const h = vi.hoisted(() => ({ spouse: null as string | null, saved: [] as Array<{ recipient: string }> }));
vi.mock('@/api/contacts', async (original) => ({
  ...(await original<typeof import('@/api/contacts')>()),
  getContact: async () => ({ email: 'ada@example.test', spouse_email: h.spouse, spouse_name: 'Grace Example' }),
}));
vi.mock('@/hooks/usePickLists', () => ({ usePickList: () => ({ data: [] }) }));
vi.mock('../api', () => ({
  listDraftIds: async () => [],
  listTemplates: async () => [],
  deleteTemplate: async () => {},
  saveTemplate: async () => {},
  sendRequest: async () => {},
  updateDraft: async (_: unknown, input: { recipient: string }) => void h.saved.push(input),
  createDraft: async (_: unknown, input: { recipient: string }) => (h.saved.push(input), 'new'),
  REQUEST_CATEGORIES: {},
  REQUEST_TAGS: {},
}));

import { RequestBuilder } from '../components/RequestBuilder';

const draft = { id: 'd', contact_id: 'c', title: 'T', recipient: 'spouse', intro_message: null, include_contact_confirm: false, content_version: 1, items: [] } as unknown as RequestWithItems;
const show = (d?: RequestWithItems) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <RequestBuilder contactId="c" contactName="Ada Example" draft={d} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

beforeEach(() => {
  h.spouse = null;
  h.saved = [];
});

describe('who a request goes to', () => {
  it('offers no choice without a spouse address, and saves for the contact', async () => {
    show();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'T' } });
    fireEvent.change(screen.getByLabelText('What you need'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(h.saved).toEqual([expect.objectContaining({ recipient: 'contact' })]));
    expect(screen.queryByLabelText('Email it to')).toBeNull();
  });

  it('starts at the contact when there is one', async () => {
    h.spouse = 'grace@example.test';
    show();
    expect((await screen.findByLabelText('Email it to')).textContent).toBe('Ada Example (ada@example.test)');
    expect(screen.queryByText(/shows everything/)).toBeNull();
  });

  it('keeps a draft to the spouse, and says they can reach the whole portal', async () => {
    h.spouse = 'grace@example.test';
    show(draft);
    await waitFor(() => expect(screen.getByLabelText('Email it to').textContent).toBe('Grace Example (grace@example.test)'));
    expect(screen.getByText(/Only they are emailed\..*shows everything in this contact's portal/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(h.saved).toEqual([expect.objectContaining({ recipient: 'spouse' })]));
  });
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardStage, WorkItem, WorkItemType } from '../api';
import type { WorkItemIssue } from '../lib/issues';

// The board's own wiring, with its reads and writes stubbed: the network and the database
// rules are the db suite's; here it is what the board does with a slow or failed answer.
const h = vi.hoisted(() => ({
  history: { status: 'success' as 'pending' | 'error' | 'success', refetch: vi.fn() },
  laneLimit: null as number | null,
  addNote: vi.fn(),
  issues: { status: 'success' as 'pending' | 'error' | 'success', rows: [] as unknown[], refetch: vi.fn() },
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  deleteIssue: vi.fn(),
  reorder: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock('@/components/ui/sonner', () => ({ toast: h.toast }));

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  addWorkItemNote: h.addNote,
  reorderLane: h.reorder,
  createIssue: h.createIssue,
  updateIssue: h.updateIssue,
  deleteIssue: h.deleteIssue,
}));

// The real bound is 2,000 (board.test.ts pins it to the SQL); a small stand-in keeps the
// lane renderable while proving the board asks before it writes.
vi.mock('../board', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../board')>();
  return {
    ...actual,
    laneOrderFits: (order: readonly string[]) => (h.laneLimit === null ? actual.laneOrderFits(order) : order.length <= h.laneLimit),
  };
});

vi.mock('../hooks', async () => {
  const { boardColumns } = await import('../board');
  const stages: BoardStage[] = [
    { key: 'todo', label: 'To do', colour: null, sort_order: 10 },
    { key: 'waiting', label: 'Waiting', colour: null, sort_order: 20 },
    { key: 'doing', label: 'In progress', colour: null, sort_order: 30 },
    { key: 'done', label: 'Done', colour: null, sort_order: 40 },
  ];
  const rows = new Map(stages.map((s) => [s.key, s]));
  const columns = boardColumns(rows);
  const types: WorkItemType[] = [{ key: 'task', label: 'Task', colour: null, sort_order: 10, is_active: true, is_system: true }];
  const typeRows = new Map(types.map((t) => [t.key, t]));
  return {
    useBoardStages: () => ({ rows, columns, query: { data: stages } }),
    useWorkItemTypes: () => ({ rows: typeRows, query: { data: types } }),
    useBoardIssues: () => ({ data: h.issues.status === 'success' ? h.issues.rows : undefined, status: h.issues.status, refetch: h.issues.refetch }),
    useBoardHistory: () => ({
      data: h.history.status === 'success' ? [] : undefined,
      status: h.history.status,
      isPending: h.history.status === 'pending',
      isError: h.history.status === 'error',
      refetch: h.history.refetch,
    }),
  };
});

import { LANE_TOO_LONG } from '../board';
import { Board } from '../components/Board';

const card = (id: string, priority: WorkItem['priority']): WorkItem => ({
  id,
  contact_id: null,
  title: `Card ${id}`,
  work_item_type: 'task',
  stage: 'todo',
  priority,
  due_date: null,
  lane_position: null,
  archived_at: null,
  created_at: `2026-09-0${id === 'a' ? 1 : id === 'b' ? 2 : 3}T00:00:00Z`,
  contact: null,
});
const ITEMS = [card('a', 'low'), card('b', 'normal'), card('c', 'urgent')];

function renderBoard(openItemId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (id: string | null) => (
    <QueryClientProvider client={client}>
      <Board items={ITEMS} laneItems={ITEMS} hiddenLanes={[]} onHideLane={vi.fn()} onShowLane={vi.fn()} onAddToLane={vi.fn()} openItemId={id} />
    </QueryClientProvider>
  );
  const view = render(ui(openItemId));
  return { ...view, open: (id: string) => view.rerender(ui(id)) };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.history.status = 'success';
  h.issues.status = 'success';
  h.issues.rows = [];
  for (const write of [h.createIssue, h.updateIssue, h.deleteIssue]) write.mockResolvedValue(undefined);
  h.laneLimit = null;
  h.reorder.mockResolvedValue(undefined);
});

describe('a lane sort and the lane limit', () => {
  const sortByPriority = () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'To do options' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sort by priority' }));
  };

  it('saves the sorted lane when it fits', async () => {
    renderBoard();
    sortByPriority();
    await waitFor(() => expect(h.reorder).toHaveBeenCalledWith('todo', ['c', 'b', 'a']));
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it('refuses a lane over the limit with a toast, and writes nothing', () => {
    h.laneLimit = 2;
    renderBoard();
    sortByPriority();
    expect(h.toast.error).toHaveBeenCalledWith(LANE_TOO_LONG);
    expect(h.reorder).not.toHaveBeenCalled();
  });
});

describe('the history in the card panel', () => {
  it('says the history read failed, offers a retry, and never claims the card has no history', () => {
    h.history.status = 'error';
    renderBoard('a');
    expect(screen.getByRole('alert')).toHaveTextContent("Could not load this card's history.");
    expect(screen.queryByText('No notes or moves yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(h.history.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows loading while the read is pending, and the empty state only once it succeeded', () => {
    h.history.status = 'pending';
    const { open } = renderBoard('a');
    expect(screen.getByLabelText('Loading history')).toBeInTheDocument();
    expect(screen.queryByText('No notes or moves yet.')).toBeNull();
    h.history.status = 'success';
    open('a');
    expect(screen.getByText('No notes or moves yet.')).toBeInTheDocument();
  });
});

describe('the note composer', () => {
  const note = () => screen.getByLabelText('Add a note') as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.change(note(), { target: { value: text } });
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Add note' }));

  it('clears the draft once its note saved', async () => {
    const save = deferred();
    h.addNote.mockReturnValue(save.promise);
    renderBoard('a');
    type('Called back');
    submit();
    await waitFor(() => expect(h.addNote).toHaveBeenCalledWith('a', 'Called back'));
    await act(async () => save.resolve());
    await waitFor(() => expect(note().value).toBe(''));
  });

  it('a slow save for one card leaves the draft typed since for another card alone', async () => {
    const save = deferred();
    h.addNote.mockReturnValue(save.promise);
    const { open } = renderBoard('a');
    type('Called back');
    submit();
    open('b');
    type('Draft for b');
    await act(async () => save.resolve());
    await waitFor(() => expect(h.addNote).toHaveBeenCalledTimes(1));
    expect(note().value).toBe('Draft for b');
  });

  it('a draft typed for one card is never shown under another', () => {
    const { open } = renderBoard('a');
    type('Meant for a');
    fireEvent.change(screen.getByLabelText('New issue'), { target: { value: 'Issue for a' } });
    open('b');
    expect(screen.getByRole('dialog', { name: 'Card b' })).toBeInTheDocument();
    expect(note().value).toBe('');
    expect(screen.getByLabelText('New issue')).toHaveValue('');
  });

  it('a slow save leaves a newer draft on the same card alone', async () => {
    const save = deferred();
    h.addNote.mockReturnValue(save.promise);
    renderBoard('a');
    type('Called back');
    submit();
    type('Called back, left a voicemail');
    await act(async () => save.resolve());
    expect(note().value).toBe('Called back, left a voicemail');
  });
});

describe('the card panel', () => {
  const issue = (id: string, over: Partial<WorkItemIssue> = {}): WorkItemIssue => ({
    id, work_item_id: 'a', title: `Issue ${id}`, status: 'todo', priority: 'normal', due_date: null, notes: null, completed_at: null, created_at: `2026-09-0${id}T00:00:00Z`, ...over,
  });
  const menu = (name: string) => fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' });

  it('shows each card its own progress, canceled issues on neither side', () => {
    h.issues.rows = [issue('1', { status: 'done' }), issue('2'), issue('3', { status: 'canceled' }), issue('4', { work_item_id: 'b', status: 'canceled' })];
    renderBoard();
    expect(screen.getByRole('button', { name: 'Card a, 1 of 2 issues done' })).toHaveTextContent('1/2');
    expect(screen.getByRole('button', { name: 'Card b' })).toBeInTheDocument();
  });

  it('opens on a click, switches to the next card clicked, and Escape closes it back onto the card', async () => {
    h.issues.rows = [issue('1'), issue('2', { work_item_id: 'b' })];
    renderBoard();
    fireEvent.click(screen.getByRole('button', { name: /^Card a,/ }));
    expect(within(screen.getByRole('dialog', { name: 'Card a' })).getByText('Issue 1')).toBeInTheDocument();
    const b = screen.getByRole('button', { name: /^Card b,/ });
    b.focus();
    fireEvent.click(b);
    expect(within(screen.getByRole('dialog', { name: 'Card b' })).getByText('Issue 2')).toBeInTheDocument();
    expect(screen.queryByText('Issue 1')).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(b).toHaveFocus());
  });

  it('adds an issue to the open card and clears the line only once it saved', async () => {
    renderBoard('a');
    const line = screen.getByLabelText('New issue') as HTMLInputElement;
    expect(screen.getByRole('button', { name: 'Add issue' })).toBeDisabled();
    h.createIssue.mockRejectedValueOnce(new Error('offline'));
    fireEvent.change(line, { target: { value: '  Collect the signed copy ' } });
    fireEvent.submit(line.closest('form')!);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalled());
    expect(line.value).toBe('  Collect the signed copy ');
    fireEvent.submit(line.closest('form')!);
    await waitFor(() => expect(line.value).toBe(''));
    expect(h.createIssue).toHaveBeenLastCalledWith({ work_item_id: 'a', title: 'Collect the signed copy' });
  });

  it('changes status and priority in place, edits title and notes, and Escape in the editor leaves the panel open', async () => {
    h.issues.rows = [issue('1', { notes: 'Old notes' })];
    renderBoard('a');
    menu('Issue 1: To do. Change status');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Done' }));
    await waitFor(() => expect(h.updateIssue).toHaveBeenCalledWith('1', { status: 'done' }));

    menu('Issue 1: actions');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit title and notes' }));
    fireEvent.keyDown(await screen.findByLabelText('Title'), { key: 'Escape' });
    expect(screen.queryByLabelText('Title')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Card a' })).toBeInTheDocument();

    menu('Issue 1: actions');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit title and notes' }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Renamed' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: ' ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save issue' }));
    await waitFor(() => expect(h.updateIssue).toHaveBeenCalledWith('1', { title: 'Renamed', notes: null }));
    await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull());
  });

  it('deletes an issue only after asking', async () => {
    h.issues.rows = [issue('1')];
    renderBoard('a');
    menu('Issue 1: actions');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(h.deleteIssue).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete issue' }));
    await waitFor(() => expect(h.deleteIssue).toHaveBeenCalledWith('1'));
  });

  it('says the issues did not load instead of calling the card empty, and claims no progress', () => {
    h.issues.status = 'error';
    renderBoard('a');
    expect(screen.getByRole('alert')).toHaveTextContent("Could not load this card's issues.");
    expect(screen.queryByText(/No issues yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload issues' }));
    expect(h.issues.refetch).toHaveBeenCalledTimes(1);
  });
});

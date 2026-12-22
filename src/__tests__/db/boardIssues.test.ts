// @vitest-environment node
// 0023_board_issues on the real migrations: issues inside a board card (the owner's alone),
// the connector's functions over them, archiving a card, and the owner's interval for
// archiving finished cards. Every test runs in a transaction that is rolled back.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  asAnon,
  asClient,
  asOwner,
  asServer,
  become,
  becomeSuperuser,
  createDb,
  errorOf,
  OWNER_ID,
  seedContact,
  seedCore,
  seedPortalAccount,
  session,
  tryIn,
  user,
  type Principal,
} from './harness';

type Tx = Parameters<Parameters<typeof session>[2]>[0];
type Json = Record<string, unknown>;

let db: PGlite;
let contactA: string;
let clientA: Principal;
let viewing: Principal;
let cardA: string;
let issueA: string;

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contactA = await seedContact(db, { first_name: 'Ada', last_name: 'Example' });
  const { userId } = await seedPortalAccount(db, contactA);
  clientA = asClient(userId);
  const minted = randomUUID();
  viewing = asClient(userId, { sessionId: minted });
  await db.query(
    `INSERT INTO public.impersonation_sessions (owner_user_id, target_contact_id, target_user_id, target_email, session_id)
     VALUES ($1, $2, $3, 'a@example.test', $4)`, [OWNER_ID, contactA, userId, minted]);
  cardA = (await db.query<{ id: string }>(`INSERT INTO public.work_items (title, contact_id) VALUES ('Send the proposal', $1) RETURNING id`, [contactA])).rows[0].id;
  issueA = (await db.query<{ id: string }>(`INSERT INTO public.work_item_issues (work_item_id, title) VALUES ($1, 'Draft it') RETURNING id`, [cardA])).rows[0].id;
}, 60_000);

const row = async <T = Json>(tx: Tx, sql: string, params: unknown[] = []) => (await tx.query<T>(sql, params)).rows[0];
/** As the database superuser for setup, then back to the server for the call under test. */
async function setup(tx: Tx, sql: string, params: unknown[] = []) {
  await becomeSuperuser(tx);
  await tx.query(sql, params);
  await become(tx, asServer);
}
const audit = { p_actor: OWNER_ID, p_ip: '203.0.113.7', p_user_agent: 'test-agent' };
async function call<T = Json>(tx: Tx, fn: string, args: Json): Promise<T> {
  const all: Json = { ...args, ...audit };
  const keys = Object.keys(all);
  const params = keys.map((k) => (all[k] && typeof all[k] === 'object' ? JSON.stringify(all[k]) : all[k]));
  return (await row<{ r: T }>(tx, `SELECT public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS r`, params)).r;
}
/** The audit rows of one action, in no order: rows of one transaction share a timestamp. */
const audits = async (tx: Tx, action: string) =>
  (await tx.query<{ details: Json }>(`SELECT details FROM public.audit_logs WHERE action = $1`, [action])).rows.map((r) => r.details);

describe('who can read and write a card’s issues', () => {
  it('the owner adds, changes and deletes them; anon, a client and View as client do not', async () => {
    const own = await session(db, asOwner, async (tx) => {
      const added = await row(tx, `INSERT INTO public.work_item_issues (work_item_id, title, status, priority, due_date, notes)
        VALUES ($1, 'Check the price', 'in_progress', 'urgent', '2026-10-20', 'Ask twice') RETURNING status, priority, completed_at`, [cardA]);
      const changed = await row(tx, `UPDATE public.work_item_issues SET title = 'Draft again' WHERE id = $1 RETURNING title`, [issueA]);
      const gone = await row(tx, `DELETE FROM public.work_item_issues WHERE id = $1 RETURNING id`, [issueA]);
      return { added, changed, gone };
    });
    expect(own).toEqual({ added: { status: 'in_progress', priority: 'urgent', completed_at: null }, changed: { title: 'Draft again' }, gone: { id: issueA } });

    expect(await errorOf(db, asAnon, 'SELECT 1 FROM public.work_item_issues')).toMatch(/permission denied/);
    const forger = user(randomUUID(), { appRole: 'admin' });
    for (const who of [clientA, viewing, forger]) {
      const out = await session(db, who, async (tx) => ({
        seen: (await tx.query('SELECT id FROM public.work_item_issues')).rows,
        changed: (await tx.query(`UPDATE public.work_item_issues SET title = 'x' RETURNING id`)).rows,
        gone: (await tx.query('DELETE FROM public.work_item_issues RETURNING id')).rows,
        added: await tryIn(tx, `INSERT INTO public.work_item_issues (work_item_id, title) VALUES ($1, 'x')`, [cardA]),
      }));
      expect(out).toEqual({ seen: [], changed: [], gone: [], added: expect.stringMatching(/row-level security/) });
    }
  });

  it('an MFA-enrolled owner at aal1 reads nothing', async () => {
    const n = await session(db, asServer, async (tx) => {
      await setup(tx, `INSERT INTO auth.mfa_factors (user_id, status) VALUES ($1, 'verified')`, [OWNER_ID]);
      await tx.exec('RESET ROLE');
      const read = async (aal: 'aal1' | 'aal2') => {
        await become(tx, user(OWNER_ID, { aal }));
        const { n: seen } = await row<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM public.work_item_issues');
        await tx.exec('RESET ROLE');
        return seen;
      };
      return [await read('aal1'), await read('aal2')];
    });
    expect(n).toEqual([0, 1]);
  });

  it('a session cannot move an issue to another card or set its stamps, and the server cannot move one either', async () => {
    for (const column of ['work_item_id', 'completed_at', 'created_at', 'updated_at']) {
      expect(await errorOf(db, asOwner, `UPDATE public.work_item_issues SET ${column} = ${column}`), column).toMatch(/permission denied/);
    }
    expect(await errorOf(db, asServer, `UPDATE public.work_item_issues SET work_item_id = gen_random_uuid()`)).toMatch(/stays on its card/);
  });

  it('refuses a blank or oversized title, long notes, and an unknown status or priority', async () => {
    for (const patch of [`title = '  '`, `title = repeat('x', 201)`, `notes = repeat('x', 4001)`, `status = 'blocked'`, `priority = 'high'`]) {
      expect(await errorOf(db, asOwner, `UPDATE public.work_item_issues SET ${patch}`), patch).toMatch(/check constraint/);
    }
  });

  it('the server functions are the server’s alone', async () => {
    const calls = [
      `SELECT public.mcp_list_card_issues('${cardA}', '${OWNER_ID}', NULL, NULL)`,
      `SELECT public.mcp_create_card_issue('${cardA}', 'x', NULL, NULL, NULL, NULL, '${OWNER_ID}', NULL, NULL)`,
      `SELECT public.mcp_update_card_issue('${issueA}', '{}', '${OWNER_ID}', NULL, NULL)`,
      `SELECT public.mcp_delete_card_issue('${issueA}', '${cardA}', '${OWNER_ID}', NULL, NULL)`,
      `SELECT public.mcp_set_work_item_archived('${cardA}', true, '${OWNER_ID}', NULL, NULL)`,
      `SELECT public.mcp_lock_open_card('${cardA}')`,
      'SELECT public.board_auto_archive_days()',
    ];
    for (const who of [asAnon, clientA, viewing, asOwner]) {
      for (const sql of calls) expect(await errorOf(db, who, sql), sql).toMatch(/permission denied/);
    }
  });
});

describe('an issue’s stamps', () => {
  it('completed_at is set on closing, kept from done to canceled, and cleared on reopening', async () => {
    const seen = await session(db, asServer, async (tx) => {
      const set = async (status: string) => row<{ closed: boolean; at: string | null }>(tx,
        `UPDATE public.work_item_issues SET status = $1 WHERE id = $2 RETURNING completed_at IS NOT NULL AS closed`, [status, issueA]);
      const done = await set('done');
      // Backdated past the trigger, so keeping it and restamping it look different.
      await setup(tx, 'ALTER TABLE public.work_item_issues DISABLE TRIGGER trg_work_item_issues_stamp');
      await setup(tx, `UPDATE public.work_item_issues SET completed_at = now() - interval '3 days' WHERE id = $1`, [issueA]);
      await setup(tx, 'ALTER TABLE public.work_item_issues ENABLE TRIGGER trg_work_item_issues_stamp');
      await set('canceled');
      const kept = await row(tx, `SELECT completed_at < now() - interval '2 days' AS kept FROM public.work_item_issues WHERE id = $1`, [issueA]);
      const reopened = await set('todo');
      return { done, kept, reopened };
    });
    expect(seen).toEqual({ done: { closed: true }, kept: { kept: true }, reopened: { closed: false } });
  });

  it('go with their card on delete, and stay with it when it is archived', async () => {
    const n = await session(db, asOwner, async (tx) => {
      const count = async () => (await row<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM public.work_item_issues WHERE work_item_id = $1', [cardA])).n;
      await tx.query('UPDATE public.work_items SET archived_at = now() WHERE id = $1', [cardA]);
      const archived = await count();
      await tx.query('DELETE FROM public.work_items WHERE id = $1', [cardA]);
      return [archived, await count()];
    });
    expect(n).toEqual([1, 0]);
  });
});

describe('the connector’s issue functions', () => {
  it('adds an issue, lists open ones first with the progress, and audits ids only', async () => {
    const out = await session(db, asServer, async (tx) => {
      const add = (over: Json) => call<{ outcome: string; issue: Json }>(tx, 'mcp_create_card_issue', {
        p_work_item_id: cardA, p_title: 'x', p_status: null, p_priority: null, p_due_date: null, p_notes: null, ...over });
      const full = await add({ p_title: ' Private words ', p_status: 'in_progress', p_priority: 'urgent', p_due_date: '2026-10-20', p_notes: '  ' });
      await add({ p_title: 'Finished', p_status: 'done' });
      await add({ p_title: 'Dropped', p_status: 'canceled' });
      const missing = await add({ p_work_item_id: randomUUID() });
      const list = await call<{ issues: Json[] }>(tx, 'mcp_list_card_issues', { p_work_item_id: cardA });
      const none = await call(tx, 'mcp_list_card_issues', { p_work_item_id: randomUUID() });
      return { full, missing, list, none, rows: [...await audits(tx, 'mcp_create_card_issue'), ...await audits(tx, 'mcp_list_card_issues')] };
    });
    expect(out.full).toMatchObject({ outcome: 'created', issue: { title: 'Private words', status: 'in_progress', priority: 'urgent', due_date: '2026-10-20', notes: null } });
    expect(out.missing).toEqual({ outcome: 'not_found' });
    expect(out.none).toEqual({ outcome: 'not_found' });
    expect(out.list).toMatchObject({ outcome: 'listed', card: { id: cardA, title: 'Send the proposal', archived: false }, progress: { total: 3, done: 1 }, truncated: false });
    expect(out.list.issues.map((i) => i.title)).toEqual(['Private words', 'Draft it', 'Finished', 'Dropped']);
    expect(out.rows).toHaveLength(4);
    expect(JSON.stringify(out.rows)).not.toMatch(/Private words|Finished|Draft it/);
  });

  it('cuts a very long list at 200 and says so', async () => {
    const out = await session(db, asServer, async (tx) => {
      await tx.query(`INSERT INTO public.work_item_issues (work_item_id, title) SELECT $1, 'Step ' || g FROM generate_series(1, 200) g`, [cardA]);
      return call<{ issues: Json[]; truncated: boolean; progress: Json }>(tx, 'mcp_list_card_issues', { p_work_item_id: cardA });
    });
    expect([out.issues.length, out.truncated, out.progress]).toEqual([200, true, { total: 201, done: 0 }]);
  });

  it('changes only the fields present; an explicit null clears', async () => {
    const out = await session(db, asServer, async (tx) => {
      const edit = (p_patch: Json, id = issueA) => call(tx, 'mcp_update_card_issue', { p_issue_id: id, p_patch });
      await edit({ notes: 'Call first', due_date: '2026-10-20', status: 'done' });
      const cleared = await edit({ due_date: null, priority: 'low' });
      return { cleared, missing: await edit({ title: 'x' }, randomUUID()), rows: await audits(tx, 'mcp_update_card_issue') };
    });
    expect(out.cleared).toMatchObject({ outcome: 'updated', issue: { title: 'Draft it', status: 'done', priority: 'low', due_date: null, notes: 'Call first' } });
    expect(out.missing).toEqual({ outcome: 'not_found' });
    expect(out.rows.map((r) => r.fields)).toEqual([['due_date', 'notes', 'status'], ['due_date', 'priority']]);
  });

  it('deletes an issue only on the card it was read on', async () => {
    const out = await session(db, asServer, async (tx) => {
      const other = (await row<{ id: string }>(tx, `INSERT INTO public.work_items (title) VALUES ('Another') RETURNING id`)).id;
      const del = (card: string) => call(tx, 'mcp_delete_card_issue', { p_issue_id: issueA, p_work_item_id: card });
      const wrong = await del(other);
      const still = await row(tx, 'SELECT count(*)::int AS n FROM public.work_item_issues WHERE id = $1', [issueA]);
      return { wrong, still, right: await del(cardA), again: await del(cardA), rows: (await audits(tx, 'mcp_delete_card_issue')).map((r) => r.outcome) };
    });
    expect(out).toEqual({
      wrong: { outcome: 'not_found' }, still: { n: 1 }, right: { outcome: 'deleted', title: 'Draft it' }, again: { outcome: 'not_found' },
      rows: ['not_found', 'deleted', 'not_found'],
    });
  });

  it('an archived card’s issues can be read, not written', async () => {
    const out = await session(db, asServer, async (tx) => {
      await tx.query('UPDATE public.work_items SET archived_at = now() WHERE id = $1', [cardA]);
      const add = await call(tx, 'mcp_create_card_issue', { p_work_item_id: cardA, p_title: 'x', p_status: null, p_priority: null, p_due_date: null, p_notes: null });
      const edit = await call(tx, 'mcp_update_card_issue', { p_issue_id: issueA, p_patch: { title: 'x' } });
      const del = await call(tx, 'mcp_delete_card_issue', { p_issue_id: issueA, p_work_item_id: cardA });
      const list = await call(tx, 'mcp_list_card_issues', { p_work_item_id: cardA });
      return { add, edit, del, list, left: await row(tx, 'SELECT title FROM public.work_item_issues WHERE work_item_id = $1', [cardA]) };
    });
    for (const r of [out.add, out.edit, out.del]) expect(r).toEqual({ outcome: 'not_on_board' });
    expect(out.list).toMatchObject({ card: { archived: true }, issues: [{ title: 'Draft it' }] });
    expect(out.left).toEqual({ title: 'Draft it' });
  });

  it('the board listing carries each card’s progress, canceled ones left out', async () => {
    const cards = await session(db, asServer, async (tx) => {
      await tx.query(`INSERT INTO public.work_items (title) VALUES ('Bare')`);
      await tx.query(`INSERT INTO public.work_item_issues (work_item_id, title, status) VALUES ($1, 'a', 'done'), ($1, 'b', 'canceled')`, [cardA]);
      const board = await call<{ cards: Json[] }>(tx, 'mcp_list_board', { p_stage: null, p_contact_id: null, p_limit: null });
      return Object.fromEntries(board.cards.map((c) => [c.title, c.issues]));
    });
    expect(cards).toEqual({ 'Send the proposal': { total: 2, done: 1 }, Bare: null });
  });
});

describe('mcp_set_work_item_archived', () => {
  it('archives and restores, keeps the issues, restamps the restore, and says when nothing changed', async () => {
    const out = await session(db, asServer, async (tx) => {
      const set = (p_archived: boolean, id = cardA) => call<Json>(tx, 'mcp_set_work_item_archived', { p_id: id, p_archived });
      const outcomes = [];
      for (const to of [true, true, false, false]) outcomes.push((await set(to)).outcome);
      const after = await row(tx, `SELECT archived_at, restored_at IS NOT NULL AS stamped,
        (SELECT count(*)::int FROM public.work_item_issues i WHERE i.work_item_id = w.id) AS issues FROM public.work_items w WHERE id = $1`, [cardA]);
      return { outcomes, after, missing: await set(true, randomUUID()), rows: (await audits(tx, 'mcp_set_work_item_archived')).map((r) => r.outcome) };
    });
    expect(out.outcomes).toEqual(['archived', 'unchanged', 'restored', 'unchanged']);
    expect(out.after).toEqual({ archived_at: null, stamped: true, issues: 1 });
    expect(out.missing).toEqual({ outcome: 'not_found' });
    expect([...out.rows].sort()).toEqual([...out.outcomes].sort());
  });
});

describe('the owner’s archive interval', () => {
  /** Two finished cards, 5 and 20 days old; the titles left on the board after one run. */
  const leftAfter = (value: string | null) =>
    session(db, asServer, async (tx) => {
      if (value !== null) await setup(tx, `INSERT INTO public.app_settings (key, value) VALUES ('board', $1::jsonb)`, [value]);
      await tx.query(`INSERT INTO public.work_items (title, stage, stage_updated_at)
        VALUES ('5 days', 'done', now() - interval '5 days'), ('20 days', 'done', now() - interval '20 days')`);
      await tx.query('SELECT public.auto_archive_done_work_items()');
      return (await tx.query<{ title: string }>(`SELECT title FROM public.work_items WHERE stage = 'done' AND archived_at IS NULL ORDER BY title`)).rows.map((r) => r.title);
    });

  it('is 14 days until the owner sets another', async () => {
    expect(await leftAfter(null)).toEqual(['5 days']);
    expect(await leftAfter('{"auto_archive_days": 3}')).toEqual([]);
    expect(await leftAfter('{"auto_archive_days": 30}')).toEqual(['20 days', '5 days']);
  });

  it('never raises: junk reads as 14, and a number is held to 1 to 365', async () => {
    for (const junk of ['{}', '{"auto_archive_days": "3"}', '{"auto_archive_days": null}', '{"auto_archive_days": [3]}', '{"auto_archive_days": {"days": 3}}', '{"auto_archive_days": true}']) {
      expect(await leftAfter(junk), junk).toEqual(['5 days']);
    }
    for (const low of ['-1', '0', '0.4', '-1e300']) expect(await leftAfter(`{"auto_archive_days": ${low}}`), low).toEqual([]);
    for (const high of ['1e12', '1e300', '366']) expect(await leftAfter(`{"auto_archive_days": ${high}}`), high).toEqual(['20 days', '5 days']);
  });
});

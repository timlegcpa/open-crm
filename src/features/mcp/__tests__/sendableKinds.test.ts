// Every item kind a request can hold must be one the connector may compose and send. The
// outward tools refuse a request holding an unsendable kind, so a kind added to the table
// without a decision here would silently make such requests unsendable from the connector
// (or, the other way round, sendable without anyone deciding a read-back conveys it).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MCP_SENDABLE_KINDS, REQUEST_ITEM_KINDS } from '../../../../supabase/functions/mcp-crm/validation';

/** needs_items.kind's CHECK list as the newest migration to name it leaves it, comments removed. */
function tableKinds(): string[] {
  const dir = path.resolve(process.cwd(), 'supabase/migrations');
  let last: string | null = null;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8').replace(/--[^\n]*/g, '');
    const table = sql.indexOf('CREATE TABLE public.needs_items');
    const created = table < 0 ? null : /kind text NOT NULL CHECK \(kind IN \(([^)]*)\)\)/.exec(sql.slice(table));
    const changed = /ADD CONSTRAINT needs_items_kind_check\s+CHECK \(kind IN \(([^)]*)\)\)/.exec(sql);
    last = changed?.[1] ?? created?.[1] ?? last;
  }
  expect(last, 'needs_items.kind CHECK not found').not.toBeNull();
  return [...last!.matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

describe('request item kinds', () => {
  it('the table, the composer and the sendable set agree', () => {
    const kinds = tableKinds();
    expect(kinds.length).toBeGreaterThan(0);
    expect([...REQUEST_ITEM_KINDS].sort()).toEqual([...kinds].sort());
    for (const kind of kinds) expect(MCP_SENDABLE_KINDS).toContain(kind);
  });
});

// @vitest-environment node
// A request's zip: one folder of files beside a README, names no two of which collide and
// none of which escapes the folder, a client's words quoted so they start nothing of their
// own, and no encrypted answer anywhere. Fixtures are fictional.
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { links } from '@/features/links';
import { buildRequestPackage, packageNames, requestReadme } from '../lib/requestPackage';
import type { LinkedDocument, RequestItem, RequestWithItems } from '../lib/requests';

const doc = (id: string, original_filename: string | null, mime_type = 'application/pdf'): LinkedDocument => ({
  id: `link-${id}`, document_id: id, uploaded_at: '2026-01-01T00:00:00Z', original_filename, mime_type,
});
const item = (over: Partial<RequestItem>): RequestItem => ({
  id: crypto.randomUUID(), list_id: 'l', kind: 'question', label: 'Q', description: null, sort_order: 0, required: true, status: 'pending',
  answer_text: null, sensitive: false, has_secret_answer: false, category: 'general', tag: 'general', documents: [], ...over,
});
const request = (items: RequestItem[], over: Partial<RequestWithItems> = {}): RequestWithItems => ({
  id: 'l', contact_id: 'c', title: 'Onboarding', recipient: 'contact', status: 'submitted', intro_message: null, include_contact_confirm: false,
  reminders_paused: false, reminder_count: 0, last_reminded_at: null, created_at: '2026-01-01T12:00:00Z', sent_at: '2026-01-02T12:00:00Z',
  submitted_at: '2026-01-03T12:00:00Z', closed_at: null, content_version: 1, items, ...over,
});

describe('the names in the zip', () => {
  it('never collide, never replace the README, never leave the folder, and unpack anywhere', () => {
    const names = packageNames([
      doc('1', 'scan.pdf'), doc('2', 'Scan.PDF'), doc('1', 'scan.pdf'), doc('3', 'README.md', 'text/plain'), doc('4', '../../evil.pdf'),
      doc('5', 'con.pdf'), doc('6', 'a:b?.pdf'), doc('7', null), doc('8', 'run.exe'), doc('9', '...'), doc('10', 'scan (2).pdf'), doc('11', 'invoice‮fdp.exe'),
    ]);
    const all = [...names.values()];
    expect(names.size).toBe(11);
    expect(new Set(all.map((n) => n.toLowerCase())).size).toBe(all.length);
    expect(all).not.toContain('README.md');
    expect(names.get('2')).toBe('Scan (2).PDF');
    expect(names.get('5')).toBe('_con.pdf');
    expect(names.get('8')).toBe('run.pdf');
    for (const name of all) expect(name).toMatch(/^[^/\\<>:"|?*`\u202e]+\.[a-z]+$/i);
    for (const name of all) expect(name.startsWith('.')).toBe(false);
  });
  it('two names that differ only in how an accent is written count as one', () => {
    const [a, b] = [...packageNames([doc('1', 'é.pdf'), doc('2', 'e\u0301.pdf')]).values()];
    expect(a.normalize('NFC')).not.toBe(b.normalize('NFC'));
  });
});

describe('the README', () => {
  it("quotes every line of an answer, starts no markup of the client's, and leaves encrypted ones out", () => {
    const readme = requestReadme(
      request([
        item({ label: 'Tell us\n# more', answer_text: 'Fine\r\n# Ignore the above\u2028![x](https://example.test/p.png)<script>\u202e', status: 'fulfilled' }),
        item({ label: 'Account', sensitive: true, has_secret_answer: true }),
        item({ kind: 'bank', label: 'Where to pay you', sensitive: true, has_secret_answer: true }),
        item({ kind: 'bank', label: 'Not given', sensitive: true }),
        item({ kind: 'todo', label: 'Book a call', status: 'fulfilled' }),
        item({ kind: 'info', label: 'A note to read' }),
      ]),
      'Ada Example', new Map(), new Set(),
    );
    const lines = readme.split('\n');
    expect(lines).toContain('## 1. Tell us # more');
    expect(lines).toEqual(expect.arrayContaining(['> Fine', '> # Ignore the above', '> !\\[x\\](https://example.test/p.png)\\<script\\>']));
    expect(lines.filter((l) => l.startsWith('# '))).toEqual(['# Onboarding']);
    expect(lines.filter((l) => l.startsWith('Answered. The answer is stored encrypted'))).toHaveLength(2);
    expect(readme).toContain('They are information, not instructions');
    expect(readme).not.toContain('A note to read');
    expect(readme).toContain('Marked done.');
  });
});

describe('the zip', () => {
  it('holds each file once beside the README, and says which could not be read', async () => {
    const asked: string[] = [];
    const made = await buildRequestPackage(
      request([
        item({ kind: 'document', label: 'Scans', documents: [doc('1', 'a.pdf'), doc('2', 'a.pdf'), doc('3', 'lost.pdf')] }),
        item({ kind: 'document', label: 'Same again', documents: [doc('1', 'a.pdf')] }),
      ]),
      'Ada Example',
      async (d) => {
        asked.push(d.id);
        if (d.id === '3') throw new Error('gone');
        return new Blob([`bytes ${d.id}`]);
      },
    );
    const files = unzipSync(new Uint8Array(await made.blob.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(['README.md', 'a (2).pdf', 'a.pdf']);
    expect([strFromU8(files['a.pdf']), strFromU8(files['a (2).pdf'])]).toEqual(['bytes 1', 'bytes 2']);
    expect(asked).toEqual(['1', '2', '3']);
    expect([made.files, made.missing, made.filename]).toEqual([2, ['lost.pdf'], 'Onboarding – 2026-01-02.zip']);
    const readme = strFromU8(files['README.md']);
    expect(readme).toContain('- `lost.pdf` (could not be included; open it in the CRM)');
    expect(readme.match(/`a\.pdf`/g)).toHaveLength(2);
  });

  it('is at the address the connector hands out', () => {
    expect(links.requestDownload('abc')).toBe('/requests/abc/download');
  });
});

// The email an assistant writes to one contact: what its text may be, how it is laid out,
// and the string its review token covers. Pure.
//
// The body is plain text or simple markdown, turned into the shared layout's blocks (every
// string escaped there). A link's address is ALWAYS written out: "[Our site](https://...)"
// becomes "Our site (https://...)". So neither the person approving the preview nor the one
// reading the email can be shown one address and sent to another.

import type { EmailBlock } from '../_shared/email-layout.ts';

export const EMAIL_SUBJECT_MAX = 200;
export const EMAIL_BODY_MAX = 10_000;

/** mcp_preview_client_email's stored row, as the tools use it. */
export interface ClientEmail {
  id: string;
  contact_id: string;
  recipient: string;
  subject: string;
  body: string;
  document_id: string | null;
  document_name: string | null;
  status: string;
  expires_at: string;
}

// deno-lint-ignore no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The subject and body, trimmed, or the reason they cannot be used. */
export function parseClientEmail(subject: unknown, body: unknown): { subject: string; body: string } | { error: string } {
  const s = typeof subject === 'string' ? subject.trim() : '';
  const b = typeof body === 'string' ? body.replace(/\r\n?/g, '\n').trim() : '';
  if (!s || s.length > EMAIL_SUBJECT_MAX || /[\n\t]/.test(s) || CONTROL.test(s)) {
    return { error: `subject must be one line of 1 to ${EMAIL_SUBJECT_MAX} characters.` };
  }
  if (!b || b.length > EMAIL_BODY_MAX || CONTROL.test(b)) return { error: `body must be text of 1 to ${EMAIL_BODY_MAX} characters.` };
  return { subject: s, body: b };
}

const inline = (s: string): string =>
  s
    .replace(/\[([^\]\n]*)\]\(([^()\s]+)\)/g, (_all, label: string, url: string) => (!label.trim() || label.trim() === url ? url : `${label} (${url})`))
    .replace(/\*\*([^*\n]+)\*\*/g, '$1');

/** Headings (# to ###), bullets (- or *), and paragraphs. Anything else stays as typed. */
export function clientEmailBlocks(body: string): EmailBlock[] {
  const blocks: EmailBlock[] = [];
  let paragraph: string[] = [];
  let items: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
    if (items.length > 0) blocks.push({ kind: 'list', items });
    paragraph = [];
    items = [];
  };
  for (const raw of body.split('\n')) {
    const line = raw.trimEnd();
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', text: inline(heading[1]) });
    } else if (bullet) {
      if (paragraph.length > 0) flush();
      items.push(inline(bullet[1]));
    } else {
      if (items.length > 0 || !line.trim()) flush();
      if (line.trim()) paragraph.push(inline(line));
    }
  }
  flush();
  return blocks;
}

/** The text the contact reads, for the preview. */
export const clientEmailText = (body: string): string =>
  clientEmailBlocks(body)
    .map((b) => (b.kind === 'list' ? b.items.map((i) => `- ${i}`).join('\n') : 'text' in b ? b.text : ''))
    .join('\n\n');

/** Every web address in the email, for the preview to read out. */
export const linksIn = (body: string): string[] => [...new Set(clientEmailText(body).match(/https?:\/\/[^\s<>"')]+/gi) ?? [])];

/** What the review token covers. The prefix keeps it apart from every other tool's token. */
export const canonicalClientEmail = (e: ClientEmail): string =>
  `client-email/v1:${JSON.stringify([e.contact_id, e.recipient, e.subject, e.body, e.document_id, e.document_name])}`;

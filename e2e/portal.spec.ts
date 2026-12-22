import { expect, ID, ORG_NAME, signIn, test } from './test';
import { REQUEST_ID } from './mocks/requests';
import { CLIENT_MESSAGE, withMessages } from './mocks/messages';
import type { CallContext, MockSupabase } from './mocks/supabase';

test.describe('client portal', () => {
  test('home: what is waiting on the client, their requests and documents', async ({ page, mock }) => {
    await signIn(page, mock, 'client');
    await page.goto('/portal');
    await expect(page.getByText(/^Good (morning|afternoon|evening), Ada\.$/)).toBeVisible();
    await expect(page.getByText('1 item needs you. Everything else is with us.')).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Sign: Service agreement');
    await expect(page.getByRole('main')).toContainText('Onboarding documents');
    await expect(page.getByRole('main')).toContainText('Service agreement.pdf');
    // A client never asks the owner check twice and never reads another contact's rows.
    expect(mock.callsTo('rpc', 'get_client_contact_id').every((c) => c.principal === 'client')).toBe(true);
    expect(mock.calls.filter((c) => c.kind === 'rest' && c.url.includes('contact_id=eq.') && !c.url.includes(ID.ada))).toEqual([]);
  });

  test('documents: the explorer fills the window, opens folders, previews beside the list and resizes', async ({ page, mock }) => {
    await signIn(page, mock, 'client');
    await page.goto('/portal/documents');
    await expect(page.getByRole('heading', { name: 'Documents', level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    const tree = main.getByRole('navigation', { name: 'Folders' });
    await expect(tree.getByRole('button', { name: 'Shared with you', exact: true })).toBeVisible();

    // It takes the window: nothing scrolls the page, and the panes reach past the old column.
    const explorer = main.locator('[data-layout]');
    const box = (await explorer.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(box.width).toBeGreaterThan(1100);
    expect(box.y + box.height).toBeGreaterThan(viewport.height - 40);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);

    await tree.getByRole('button', { name: 'Agreements', exact: true }).click();
    const row = main.getByRole('button', { name: 'Preview Service agreement.pdf' });
    await row.click();
    await expect(main.getByRole('button', { name: 'Close preview' })).toBeVisible();

    // The divider answers the keyboard.
    const divider = main.getByRole('separator', { name: 'Resize the folders' });
    const before = (await tree.boundingBox())!.width;
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await tree.boundingBox())!.width).toBeGreaterThan(before);

    await tree.getByRole('button', { name: 'Your uploads', exact: true }).click();
    await expect(main.getByRole('button', { name: 'Preview Company registration.pdf' })).toBeVisible();
  });

  test('documents on a phone: folders in a sheet, an upload that says it arrived, no sideways scroll', async ({ page, mock }) => {
    await page.setViewportSize({ width: 375, height: 740 });
    await signIn(page, mock, 'client');
    await page.goto('/portal/documents');
    const main = page.getByRole('main');
    await main.getByRole('button', { name: /Shared with you/ }).click();
    await main.getByRole('button', { name: 'Open folder Agreements' }).click();
    await expect(main.getByText('Service agreement')).toBeVisible();
    await expect(main.getByRole('heading', { name: 'Agreements' })).toBeFocused();

    // No provider key is set, so there is no button for one and nothing of theirs loads.
    await expect(main.getByRole('button', { name: /Dropbox|Google Drive/ })).toHaveCount(0);

    await main.getByRole('button', { name: 'Folders' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Your uploads' }).click();
    await main.getByLabel('Choose files to upload').setInputFiles({ name: 'Lease.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n%%EOF\n') });
    await expect(main.getByRole('status')).toHaveText('1 file uploaded');
    const sent = mock.callsTo('functions', 'encrypt-document');
    expect(sent).toHaveLength(1);
    expect(sent[0].body!.toString('latin1')).toContain('name="held_by"\r\n\r\nclient');

    await main.getByRole('button', { name: 'Preview Company registration.pdf' }).click();
    const preview = page.getByRole('dialog', { name: 'Company registration.pdf' });
    expect((await preview.boundingBox())!.width).toBe(375);
    await preview.getByRole('button', { name: 'Close preview' }).click();
    await expect(preview).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });

  test('messages: the client reads the conversation and sends only ciphertext', async ({ page, mock }) => {
    await withMessages(mock);
    await signIn(page, mock, 'client');
    await page.goto('/portal/messages');
    const thread = page.getByRole('list', { name: 'Your messages' });
    await expect(thread).toContainText('Could you send the signed agreement when you have a moment?');

    const plain = 'Is Thursday at ten good for the call?';
    await page.getByLabel(`New message to ${ORG_NAME}`).fill(plain);
    await page.getByRole('button', { name: 'Send securely' }).click();
    await expect(thread).toContainText(plain);

    const sent = mock.callsTo('rest', 'client_messages').filter((c) => c.method === 'POST');
    expect(sent).toHaveLength(1);
    const row = sent[0].json as Record<string, unknown>;
    expect(row).toMatchObject({ contact_id: ID.ada, sender_role: 'client', body: null, is_encrypted: true });
    expect(typeof row.encrypted_body).toBe('string');
    // Encrypted in the browser: the words never travel.
    expect(sent[0].body!.toString('utf8')).not.toContain(plain);
    expect(sent[0].body!.toString('utf8')).not.toContain(CLIENT_MESSAGE);
  });
});

/** The admin-impersonate function and the database's answer to is_view_as_client(). */
function viewAsClientBackend(mock: MockSupabase) {
  const sessions = mock.table('impersonation_sessions');
  mock.scenario.functions['admin-impersonate'] = (req, ctx) => {
    if (ctx.principal !== 'owner') return { status: 403, json: { error: 'forbidden' } };
    const id = ctx.newId();
    sessions.push({ id, contact_id: ID.ada, ended_at: null });
    const minted = mock.session('client', 'aal2');
    return {
      json: {
        session_id: id,
        access_token: minted.access_token,
        refresh_token: minted.refresh_token,
        contact_id: ID.ada,
        contact_name: 'Ada Lovelace',
        client_user_id: ID.clientUser,
      },
    };
  };
  mock.scenario.functions['admin-impersonate-end'] = (req) => {
    const row = sessions.find((s) => s.id === (req.json as { session_id: string }).session_id);
    if (row) row.ended_at = new Date().toISOString();
    return { json: { ok: true } };
  };
  mock.scenario.rpc.is_view_as_client = (_args: Record<string, unknown>, ctx: CallContext) =>
    ctx.principal === 'client' && sessions.some((s) => s.ended_at === null);
}

test('View as client: the owner sees the portal under a read-only banner, then exits', async ({ page, mock }) => {
  viewAsClientBackend(mock);
  await signIn(page, mock, 'owner');
  await page.goto(`/contacts/${ID.ada}/portal`);
  await page.getByRole('button', { name: 'View as client' }).first().click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'View as client' }).click();

  const banner = page.getByRole('status').filter({ hasText: 'Read-only: nothing here changes their account.' });
  await expect(banner).toContainText('Viewing as Ada Lovelace. Read-only: nothing here changes their account.');
  await expect(page).toHaveURL(/\/portal/);
  await expect(page.getByText(/Good (morning|afternoon|evening), Ada\./)).toBeVisible();

  // A request in the view can be read but not answered or submitted.
  await page.goto(`/portal/requests/${REQUEST_ID}`);
  await expect(banner).toBeVisible();
  await expect(page.getByText('You are viewing as the client. Nothing here can be changed.')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Which day of the month suits a check-in call?' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Submit' })).toBeDisabled();
  expect(mock.callsTo('functions', 'needs-save')).toEqual([]);

  await banner.getByRole('button', { name: 'Exit' }).click();
  await expect(page).toHaveURL(`/contacts/${ID.ada}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Ada Lovelace' })).toBeVisible();
  await expect(banner).toHaveCount(0);
  expect(mock.table('impersonation_sessions').every((s) => s.ended_at !== null)).toBe(true);
});

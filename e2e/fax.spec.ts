import { expect, ID, signIn, test } from './test';
import { AGREEMENT_DOC } from './mocks/documents';

test.beforeEach(async ({ page, mock }) => {
  await signIn(page, mock, 'owner');
});

test('a received fax is opened and filed to a contact, and leaves the list', async ({ page, mock }) => {
  await page.goto('/faxes');
  await expect(page.getByText('Your number is (555) 555-0100')).toBeVisible();
  await page.getByRole('button', { name: 'Open the fax from (555) 555-0142' }).click();
  const dialog = page.getByRole('dialog', { name: 'Fax from (555) 555-0142' });
  await expect(dialog.locator('iframe')).toHaveAttribute('src', /^blob:/);
  await expect(dialog.getByRole('button', { name: 'File', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Choose a contact' }).click();
  await page.getByRole('option', { name: /Ada Lovelace/ }).click();
  await dialog.getByRole('button', { name: 'File', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('No faxes are waiting.', { exact: false })).toBeVisible();
  expect(mock.callsTo('functions', 'crm-fax').map((c) => c.json)).toContainEqual(expect.objectContaining({ action: 'file', contact_id: ID.ada, folder_path: '/Faxes/' }));
});

test("a contact's PDF is faxed after a last look, and shows on the Faxes page", async ({ page, mock }) => {
  const sends = () => mock.callsTo('functions', 'crm-fax').filter((c) => (c.json as { action: string }).action === 'send');
  await page.goto(`/documents/${AGREEMENT_DOC}`);
  await page.getByRole('button', { name: 'Send as fax' }).click();
  await page.getByLabel('Fax number').fill('555-555-0142');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('dialog', { name: 'Check before sending' })).toContainText('(555) 555-0142');
  await expect(page.getByRole('dialog')).toContainText('Ada Lovelace');
  expect(sends()).toEqual([]);
  await page.getByRole('button', { name: 'Send fax' }).click();
  await expect(page.getByText('The Faxes page shows the result within a few minutes.')).toBeVisible();
  expect(sends().map((c) => c.json)).toEqual([expect.objectContaining({ contact_id: ID.ada, document_id: AGREEMENT_DOC, to: '+15555550142' })]);

  await page.goto('/faxes');
  await expect(page.getByRole('heading', { name: 'Numbers your assistant may fax' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Service agreement\.pdf/ })).toContainText('(555) 555-0142');
});

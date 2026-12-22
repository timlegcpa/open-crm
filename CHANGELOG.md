# Changelog

## 1.1.0

### New

- **The AI connector works without a browser.** An assistant can file, move, rename and delete a
  contact's documents and folders; add items to a request that is already out; draft, place, send
  and cancel an e-signature envelope from a PDF on file; work the issues inside a board card; fax
  a document; and email one contact. It can also delete a contact, at most 10 in 24 hours. The
  full list is under [AI connector](README.md#ai-connector).
- **Fax**, through [Sinch](https://sinch.com) (optional). Send a contact's PDF, receive faxes, and
  file them to a contact.
- **One-time download links.** An email to a contact can carry a link that opens one document, once.
- **Requests**: add items after sending, ask for bank details (stored encrypted), and send a
  request to a contact's spouse or partner.
- **Work board**: issues inside a card, and a setting for how long a card stays in Done.
- **A virus scan of stored documents** (optional). Run the included worker beside ClamAV, and a
  file with a known virus in it is locked everywhere and you are emailed once
  ([Virus scan](docs/configuration.md#virus-scan)).
- **Client portal**: a documents explorer with folders and previews, and uploads from Dropbox or
  Google Drive (each optional).

### Safer

- **An email address an assistant sets does nothing until you confirm it.** In 1.0 an assistant
  could change the address of a contact with no portal account and then send that contact a
  request, whose link opens the contact's portal. Now no request, reminder, start link, envelope
  or portal invitation goes to such an address, and the assistant cannot email it, until you
  press Confirm address on the contact. A group email you send yourself still goes.
  The upgrade also marks the contacts whose address your audit log shows an assistant set
  under 1.0, including those who sign in to the portal: check each address before you confirm
  it, and look at who has access to that contact's portal.
- **The same holds for an address that came in through lead intake**, since anyone can fill in a
  form. Leads you already have are marked by the upgrade too, unless you invited them to the
  portal. The upgrade withdraws open portal invitations to a marked address.
- An assistant can fax only the numbers you have faxed yourself or allowed on the Faxes page.
- Word and Excel uploads with macros, passwords, or content linked or embedded in ways known to
  carry attacks are refused. Clients see a message asking for a plain copy or a PDF.
- Packages with known vulnerabilities are updated.

### Upgrading from 1.0

Back up your database first. Then, in this order:

```sh
git pull
npm ci
npx supabase db push
npx supabase functions deploy --use-api
npm run schedules:install
npm run build
```

Publish the new `dist/` as you did before. Then **connect your assistant again**: it can do more
than you approved, so the old connection stops working.

Some contacts may be waiting for you to press Confirm address. Until you do, they get no
requests, reminders or envelopes. To list them, run this in the Supabase SQL editor:

```sql
SELECT full_name, email, email_unconfirmed_since IS NOT NULL AS confirm_email,
       spouse_email, spouse_email_unconfirmed_since IS NOT NULL AS confirm_spouse_email
  FROM public.contacts
 WHERE email_unconfirmed_since IS NOT NULL OR spouse_email_unconfirmed_since IS NOT NULL
 ORDER BY full_name;
```

An envelope you sent under 1.0 keeps working, also one that went to such an address. This lists
those still open; void any that went to the wrong person:

```sql
SELECT e.title, s.email, e.sent_at
  FROM public.esign_envelopes e
  JOIN public.esign_envelope_signers s ON s.envelope_id = e.id
 WHERE e.status IN ('sent', 'partially_signed')
   AND (s.contact_id IS NULL OR NOT public.contact_address_vouched(s.contact_id, s.email));
```

Fax, the virus scan, Dropbox and Google Drive stay off until you add their settings
([Configuration](docs/configuration.md)).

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

Fax, the virus scan, Dropbox and Google Drive stay off until you add their settings
([Configuration](docs/configuration.md)).

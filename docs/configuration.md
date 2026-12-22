# Configuration

Every setting Open CRM reads, where it goes, and what stops working without it. There are three
places:

- **`.env.local`** in the repository root: the frontend's `VITE_` variables, read at build time
  (and by `npm run dev`). They end up in the JavaScript every visitor downloads, so they hold
  nothing secret.
- **Edge function secrets**: written to `supabase/functions/.env`, then sent to the project with
  `npx supabase secrets set --env-file supabase/functions/.env` (or set one at a time with
  `npx supabase secrets set NAME=value`). Redeploy the functions after a change.
- **The scripts' own inputs**: environment variables `npm run dev:bootstrap` reads for one run.

`.env.example` lists the same names with short comments.

## Frontend (`.env.local`)

| Variable | Required | What it is | Without it |
| --- | --- | --- | --- |
| `VITE_SUPABASE_URL` | Yes | The project URL, `https://<ref>.supabase.co` (Project Settings, API). Written by `dev:bootstrap`. | The app cannot start. `schedules:install` also reads it. |
| `VITE_SUPABASE_ANON_KEY` | Yes | The anon (publishable) key. Written by `dev:bootstrap`. Never the service role key. | The app cannot start. |
| `VITE_SITE_URL` | For the AI connector | The site's public address, the same value as `SITE_URL`. Read only by the build. | `npm run build` does not write `dist/.well-known/oauth-authorization-server`, so an AI assistant cannot find the connector's sign-in. Everything else works. |
| `VITE_DROPBOX_APP_KEY` | No | A Dropbox app's key, for "From Dropbox" on the portal's uploads. | No Dropbox button, and nothing of Dropbox's loads. |
| `VITE_GOOGLE_PICKER_API_KEY` | No | A Google API key, for "From Google Drive" on the portal's uploads. | No Google Drive button, and nothing of Google's loads. All three Google values are needed. |
| `VITE_GOOGLE_OAUTH_CLIENT_ID` | No | The OAuth client id (web application) from the same Google Cloud project. | As above. |
| `VITE_GOOGLE_PROJECT_NUMBER` | No | That project's number (not its id). | As above. |

### Files from Dropbox and Google Drive

A client can bring files into their portal Documents page, or into a request's document item,
from their own Dropbox or Google Drive. Each provider is separate and optional. The client picks
in the provider's own window; the browser downloads copies and uploads them like any other file,
through the same type, size and content checks. Your server never sees the client's Dropbox or
Google account, and no access to it is kept. If the client signs out, or the portal signs them
out, during a pick, Google's window closes, anything still downloading stops, and the approval they
gave Google is withdrawn (they approve it again next time). Dropbox's own window may stay open, but
what is chosen in it is ignored. A provider's script loads when its button is
pressed, never before, and only in the portal.

**Dropbox.** Create an app in the Dropbox App Console, add your site's domain under
"Chooser / Saver / Embedder domains", and put the app key in `VITE_DROPBOX_APP_KEY`.

**Google Drive.** In one Google Cloud project:

1. Enable the Google Picker API and the Google Drive API.
2. Create an API key, restricted to your site's address and to the Picker API, for
   `VITE_GOOGLE_PICKER_API_KEY`.
3. Set up the OAuth consent screen with the `drive.file` scope (it reaches only the files the
   client picks), and publish it: in testing mode only listed test users can sign in.
4. Create an OAuth client of type "Web application" with your site's address as an authorized
   JavaScript origin, for `VITE_GOOGLE_OAUTH_CLIENT_ID`.
5. Put the project number (on the project's dashboard) in `VITE_GOOGLE_PROJECT_NUMBER`.

These values are built into the site and visible to anyone, which is why the restrictions above
matter. Rebuild and redeploy the site after a change.

**Content-Security-Policy.** Nothing here is needed for a policy that only sets
`frame-ancestors`. If yours limits scripts, connections or frames, add these sources for the
providers you turned on:

| Directive | Dropbox | Google Drive |
| --- | --- | --- |
| `script-src` | `https://www.dropbox.com/static/api/2/dropins.js` | `https://accounts.google.com/gsi/` `https://apis.google.com/js/api.js` `https://apis.google.com/_/scs/` |
| `connect-src` | `https://*.dropboxusercontent.com` | `https://www.googleapis.com/drive/v3/files/` `https://accounts.google.com/gsi/` |
| `frame-src` | none | `https://docs.google.com` `https://accounts.google.com/gsi/` |
| `style-src` | none | `'unsafe-inline'` `https://accounts.google.com/gsi/style` |

A policy belongs to the page as it was first loaded, and the app moves between pages without
loading a new one. If you send a different policy per path, someone who signs in at `/` and
lands in the portal still has the policy of `/`, so send these sources for the whole site.
Do not send `Cross-Origin-Opener-Policy: same-origin`: it cuts the page off from the provider's
window, and the pick never comes back. Use `same-origin-allow-popups`.

## Edge function secrets

### Set by Supabase

Every deployed function gets these from the platform; you never set them.

| Variable | What it is |
| --- | --- |
| `SUPABASE_URL` | The project URL. |
| `SUPABASE_ANON_KEY` | The anon key. |
| `SUPABASE_SERVICE_ROLE_KEY` | The service role key. Two-factor backup codes are hashed with a key derived from it, so rotating it invalidates every outstanding backup code. |

A function that cannot read all three refuses to start.

### Generated by `npm run dev:bootstrap`

The bootstrap writes each one into `supabase/functions/.env` once, only when it is missing, and
never changes an existing value. Do not edit them, and do not copy them between projects.

| Variable | What it is | Without it |
| --- | --- | --- |
| `DOCUMENT_ENCRYPTION_KEY` | AES-256 key (base64) that encrypts every stored document. | `encrypt-document` and `decrypt-document` do not start: no upload, preview or download; the AI connector's `read_document_text` cannot read an encrypted document. Changing it makes every stored document unreadable. |
| `PII_ENCRYPTION_KEY` | AES-256 key (base64) for sensitive request answers and e-sign signers' phone numbers. | A client's sensitive answer is refused and the owner's Reveal fails (`encryption_unavailable`); text message codes for e-signature are refused; the AI connector's `read_request_answers` returns sensitive answers unopened. Changing it makes those values unreadable. |
| `CRON_SHARED_SECRET` | 64 hex characters. Scheduled calls send it in the `x-cron-secret` header; `schedules:install` copies it into Vault. | Every scheduled call is refused (an unset or shorter-than-32-character secret refuses all callers), so reminders, digests, envelope expiry and clean-up never run. Run `schedules:install` again after changing it. |
| `ESIGN_INTERNAL_TOKEN` | 64 hex characters, sent by `esign-signer-sign` to `esign-finalize-envelope`. | The last signature is recorded but finalize is skipped: no executed PDF, no completion emails. |
| `ESIGN_SMS_CODE_KEY` | 32 bytes as 64 hex characters, the HMAC key for e-sign text message codes. | High-verification signing (a text message code) fails. |

### Set by you

| Variable | Required | What it is | Without it |
| --- | --- | --- | --- |
| `SITE_URL` | Yes, on any install that sends links | The address the app is served from, e.g. `https://crm.example.com` (`http://localhost:5173` while developing). It is the browser origin the functions accept and the base of every link in an email. | Portal invitations, e-sign sends, resends and finalize, request sends and reminders, and group email are refused (`site_url_missing`). The AI connector cannot issue sign-ins. `csp-report` drops every report. Browser calls are accepted from localhost only, while `ENVIRONMENT` is not `production`. |
| `ENVIRONMENT` | Yes, in production (`production`) | Production mode. | Not `production`: the functions also accept `http://localhost:5173`, and any message with no provider configured is written to the dev outbox instead of sent. In production a missing provider is an error. |
| `ALLOWED_ORIGINS` | No | Extra browser origins, comma-separated. In production, local origins are dropped from it. | Only `SITE_URL` (and localhost outside production) may call the functions from a browser. |
| `RESEND_API_KEY` | For real email | A [Resend](https://resend.com) API key. Turns on real email: invitations, requests, e-sign, group email, the owner's notices and two-factor recovery alerts. | Outside production, email goes to the dev outbox (System, Outbox). In production, every send fails. |
| `EMAIL_FROM` | With `RESEND_API_KEY` | The sender, e.g. `Example Co <crm@example.com>`, on a domain verified in Resend. | Email sends fail while `RESEND_API_KEY` is set. |
| `EMAIL_REPLY_TO` | No | Where replies go. | Replies go to `EMAIL_FROM`. |
| `TWILIO_ACCOUNT_SID` | For real text messages | Twilio account SID. All three Twilio values turn on real texts (e-sign codes). | Outside production, codes go to the dev outbox. In production, High verification is not offered (turn SMS off in Settings, E-sign). |
| `TWILIO_AUTH_TOKEN` | With the SID | Twilio auth token. | As above. |
| `TWILIO_FROM` | With the SID | The sending number in E.164 (`+1...`) or a Messaging Service SID. In the United States a long-code number needs a registered A2P 10DLC campaign. | As above. |
| `MCP_EXTRA_REDIRECT_URIS` | No | Exact OAuth callback addresses of AI assistants beyond Claude and ChatGPT, comma-separated, each `https` with no query or fragment (e.g. `https://assistant.example.com/oauth/callback`). Read by `mcp-oauth`; an entry that is not a plain `https` address is ignored and logged. | Only Claude, ChatGPT and local (loopback) assistants can connect. |
| `SINCH_PROJECT_ID` | For faxing | The Sinch project that holds the fax service. All four Sinch values turn on faxing. | The Faxes page says faxing is not set up, Send as fax is not shown, and the AI connector's fax tools say so. |
| `SINCH_KEY_ID` | With the project | A Sinch access key's id. | As above. |
| `SINCH_KEY_SECRET` | With the project | That key's secret. | As above. |
| `SINCH_FAX_NUMBER` | With the project | Your fax number in Sinch, in E.164 (`+1...`). Faxes go out from it and arrive at it. | As above. |
| `DOCUMENT_SCAN_SECRET` | For the virus scan | What your scanner proves itself with, at least 32 characters (`openssl rand -hex 32`). Whoever holds it can read documents that wait for a scan. See [Virus scan](#virus-scan). | `document-scan` refuses every call, nothing is scanned and no screen mentions scanning. A file found infected earlier stays locked. |
| `RESEND_WEBHOOK_SECRET` | No | The signing secret of a Resend webhook pointed at `https://<ref>.supabase.co/functions/v1/esign-resend-webhook`. | The webhook answers 503 and e-sign emails show no delivered or opened time. |

## Virus scan

Optional, and off until you set it up. You run a small worker on a machine of your own with
[ClamAV](https://www.clamav.net). It asks your project which documents wait, streams each one
into ClamAV and reports the answer. It only calls out, so the machine needs no open port, and it
writes no file.

1. On that machine, install ClamAV's daemon and its updater (on Debian or Ubuntu,
   `sudo apt install clamav-daemon clamav-freshclam`) and Node 22 or later. In `clamd.conf`, set
   `StreamMaxLength`, `MaxFileSize` and `MaxScanSize` to `30M` or more: uploads go up to 25 MB.
   ClamAV refuses a longer stream, and calls a file clean without reading what lies past the
   other two.
2. Set the secret on your project, and deploy the functions:
   `npx supabase secrets set DOCUMENT_SCAN_SECRET=<openssl rand -hex 32>`, then
   `npx supabase db push` and `npx supabase functions deploy --use-api`.
3. Copy `scripts/scan-worker.mjs` to the machine (it needs nothing else from this repository),
   with a settings file only its user can read:

   | Variable | What it is |
   | --- | --- |
   | `DOCUMENT_SCAN_URL` | `https://<project-ref>.supabase.co/functions/v1/document-scan` |
   | `DOCUMENT_SCAN_SECRET` | The same secret. |
   | `CLAMD_SOCKET` | clamd's socket, when it is not `/var/run/clamav/clamd.ctl`. The worker's user must be able to open it. |
   | `CLAMD_HOST`, `CLAMD_PORT` | clamd over TCP instead; the port defaults to 3310. That connection is not encrypted, so keep it on the same machine or a private network. |

4. Run `node --env-file=scan.env scan-worker.mjs`, as a service that restarts. It looks for new
   files every minute; with `--once` it works through what waits and stops, for a timer.
   Everything already stored is scanned too, oldest first.

What it does: a file in which a virus is found is locked. Nobody can open, download, fax, email
or send it for signature, in the CRM, the portal or through the AI connector, and envelopes made
from it, with their signed PDFs, are locked too, even after an envelope is deleted. You get one email about it. If files wait more than a day you get one
email a day, from the daily digest schedule (`npm run schedules:install`). A file not scanned yet
opens as usual, whether or not the scanner runs.

What it does not do:

- ClamAV finds known viruses only. A clean result is not a promise that a file is safe.
- A file is scanned once, soon after it arrives. It is not scanned again when signatures improve.
- Until it is scanned a file can be opened. A link signed just before a lock works until it
  expires (up to 5 minutes, 30 for the pages of an envelope draft).
- Received faxes are scanned once filed to a contact. A PDF uploaded straight into an envelope
  is scanned once its signed copy is filed.
- The worker here reports viruses only. The interface also takes findings about text written to
  steer an AI assistant and about active content (macros, scripts), for a scanner that looks for
  them; those files are marked Suspicious content and still open.

**A false alarm.** Nothing in the app lifts a lock. If you are certain, run this in the SQL
editor, with the document's id from its address in the CRM (`/documents/<id>`):

```sql
update public.document_scans set virus_name = null
 where storage_path = (select storage_path from public.client_documents where id = '<id>');
```

A file that is locked because it was made from another (a signed PDF) opens again once the lock
on that other file is lifted.

## Script inputs

| Variable | Read by | What it is |
| --- | --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | `npm run dev:bootstrap` | The project's URL and keys, if you would rather not type them at the prompt. The service role key is used for that run only and never written to disk. |

`dev:bootstrap` also takes `--email`, `--password`, `--org-name`, `--yes` (fail instead of
asking) and `--adopt-existing` (take over an Auth account that already holds the owner's email,
setting its password). `schedules:install` reads `VITE_SUPABASE_URL` from `.env.local` and
`CRON_SHARED_SECRET` from `supabase/functions/.env`.

## Supabase project settings

These live in `supabase/config.toml` and reach your project with `npx supabase config push`:
public sign-up off, passwords of at least eight characters with a lower-case letter, an
upper-case letter, a digit and a symbol, authenticator-app two-factor on, a password change
that needs a recent sign-in or an emailed code, and the site URL. Before pushing to a live
project, replace `site_url` and the localhost entries in `additional_redirect_urls` with your
site (`<your site>/reset-password` and `<your site>/settings/security`, or `<your site>/**`).

Custom SMTP for Supabase Auth is set in the dashboard (Authentication, Emails). Without it,
Auth's built-in sender allows only a few emails an hour across the whole project.

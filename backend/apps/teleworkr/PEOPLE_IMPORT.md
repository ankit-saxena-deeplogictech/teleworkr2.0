# People and import

Open **Admin → People & import → Import people** with `people.import`. Choose CSV upload, IdP push / LoginCat, or manual entry. Use the downloadable CSV header for spreadsheet exports. The limit is 500 people and 1 MiB per batch. A preview lasts 15 minutes. Only the latest preview by that operator in the organization can be committed. Editing data or a change to validation results requires a new preview.

Review warnings before confirming. An absent manager leaves the reporting line unset. The manager can appear anywhere in the same batch. Valid rows import together. Rejected rows must be corrected and submitted separately. Active, probation and notice records receive the Employee role from their start date. Creating an employee in Teleworkr does not provision an account at the identity provider.

## Directory submissions

Send JSON to `POST /apps/teleworkr/peopleimport` over HTTPS using the configured application API key and a Teleworkr bearer token for an authorized import operator. The top-level `id` and `org` must match the token. Use these request fields.

| Field | Value |
|---|---|
| `op` | `idp_push` |
| `id` | Operator email |
| `org` | Operator organization |
| `users` | Array of identity objects |

Supply `email`, `display_name`, `start_date` (YYYY-MM-DD), `jurisdiction` and `contract_type`. Optional attributes are `employment_status` (defaults to active), `manager_email` and `home_timezone` (IANA name). LoginCat exports may supply `id`, `name` and `manager` for the email, display name and manager email. Do not include tokens, credentials or role assignments in user records.

A successful push returns `push_id`, `row_count` and `expires_at` in epoch seconds. The mapping also accepts a JSON file in the admin screen. The directory inbox stores mapped attributes for review. A batch becomes unavailable after 24 hours. The hourly cleanup removes expired rows. A successful commit or explicit discard removes the pending batch immediately.

To automate review, use the same endpoint and credentials with `op` set to `preview` and `input` set to `{"source":"idp","push_id":"…"}`. CSV uses `{"source":"csv","csv":"…"}` and manual entries use `{"source":"manual","rows":[…]}`. After review, submit `op` set to `commit`, the identical `input`, and the returned `preview_id`. The older setup API also requires the preview ID when committing people.

## Invitations and onboarding

Use **Invite & onboard** to select the imported recipients and confirm an invitation. Preparing the sign-in link leaves delivery to the operator. Email is optional. Either action locks import rollback. Unused batches can be rolled back for 24 hours.

Prepared links default to `/apps/teleworkr/index.html` on the current site. This entry point loads Teleworkr and renders the `login.html` template. To override the link, set `invitations.login_url` in the deployment’s `conf/teleworkr.json` to a public HTTPS entry point such as `https://example.org/apps/teleworkr/index.html`.

To enable the email queue, configure `login_url`, `from` (the approved sender) and `smtp` (the Nodemailer transport settings including host, port and secure) in the same `invitations` object. Provide SMTP credentials through `TELEWORKR_SMTP_USER` and `TELEWORKR_SMTP_PASS` when required. Restart the backend to activate the worker and apply migrations.

Delivery requires a recipient time zone and waits until the employment start date and a local working window. Before a window is declared, delivery runs from 09:00 to 17:00 local time. Review failed deliveries before retrying. Users sign in through the existing identity provider and confirm their time zone and working hours. Refresh onboarding to track both steps.

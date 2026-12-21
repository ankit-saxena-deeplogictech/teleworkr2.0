# Candidate interview email

Interview email shares the [invitations configuration](PEOPLE_IMPORT.md#invitations-and-onboarding). Set `invitations.login_url` to the public HTTPS application entry point, `invitations.from` to one approved sender and `invitations.smtp` to the TLS-capable SMTP service in the deployment’s `conf/teleworkr.json`. Supply `TELEWORKR_SMTP_USER` and `TELEWORKR_SMTP_PASS` through the environment if required. Restart Teleworkr to apply migrations and start the worker.

Ensure the candidate’s browser can reach `portal.html` in the same directory as the configured login page. The offer email includes a private, revocable portal link. Keep query strings out of access logs and avoid sharing links in tickets. For booking, choose an HTTPS conference link that accepts external participants. Teleworkr checks the URL format and rejects local addresses. It cannot verify the conference provider’s guest permissions.

Booking, rescheduling and cancellation emails include an iCalendar event. Each revision keeps the same calendar identifier. Confirmation times use the candidate’s time zone when available, otherwise the scheduler’s zone. A reminder is due ten minutes before the start. A confirmation sent within that window replaces the separate reminder.

## Checking delivery

- `portal_only` means no email was queued. Contact the candidate through an approved channel and share the current portal link privately when available.
- `queued` means scheduling saved the email request. The worker checks every 30 seconds and skips obsolete requests. A cancelled job may mean a booking changed or a link was revoked.
- `sent` in `interview_delivery` means SMTP accepted the message. Check the provider for bounces.
- A transport failure or unconfirmed claim older than 30 minutes becomes `failed`. Check the provider before following up. The worker avoids automatic retries because SMTP may have accepted a message before the connection failed.

Run the backend `interviewdelivery` suite against an isolated test database. Its in-memory transports verify the calendar attachment and delivery timing without contacting SMTP.

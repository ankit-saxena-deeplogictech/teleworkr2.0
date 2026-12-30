# Account access and provider revocation

## Operating the controls

**Identity → Account access** requires both `identity.manage` and `session.manage`. Choose someone other than yourself and enter a reason. The employment period, session changes and audit event commit together. The provider call runs after that commit. If delivery fails, workspace revocation stays in force.

| Action | Effect |
| --- | --- |
| Revoke sessions | End all the person's current Teleworkr sessions in this organization. A fresh provider sign-in is allowed. |
| Suspend | End those sessions and start a suspended employment period. Assignment pickers exclude the person. Existing tasks and history remain in place. |
| Task handover | Review unfinished assignments in People and open the matching Tasks list. Transfer work in the drawer. The reporter stays unchanged. This action has its own People and Tasks permissions. |
| Restore | Confirm the person is allowed back at the provider, review the listed roles and direct grants, then acknowledge the review. Change grants in Permissions first if necessary. A changed grant list requires a new review. Restoration resumes the last working status or active for a first imported suspension. It never grants a new role or reactivates a session. |
| Retry provider | Resend the latest unconfirmed request with the same event ID. Check the provider result before restoring access. |

The current employment record controls workspace access for both imported and provider-provisioned people. Verified suspended and ended assertions restrict access immediately. Active assertions cannot clear those restrictions. Ended employment requires a separate rehire process. Existing assignments, grants and memberships are retained. Suspension can be used to contain access before completing a handover.

The registry checks the signed session ID, organization, current person and session status on each authenticated request. The event stream checks on every poll. Old tokens without a session ID require sign-in after deployment. Data already delivered to an open browser or downloaded to disk cannot be recalled.

## Configure a provider bridge

The configured Tekmonks Unified Login `tkmlogin_api` validates sign-in assertions. It supplies no revocation URL in this repository. Use an authorized server-side bridge that maps Teleworkr organization and person IDs to provider accounts. The bridge must confirm only after it has ended all upstream sessions for the mapped account. Disable upstream sign-in separately when suspending a person.

Use the [production setup and checks](ops/PRODUCTION.md) to validate the deployment settings. Set the following environment variables on **every** backend worker. Keep credentials in deployment secrets, separate from browser configuration. Configuration targets one organization per deployment. Other organizations retain workspace controls and show that provider revocation is unconfigured.

| Variable | Purpose |
| --- | --- |
| `TELEWORKR_IDP_ORG` | Exact workspace organization ID for the bridge |
| `TELEWORKR_IDP_REVOKE_URL` | Dedicated HTTPS endpoint with no embedded credentials, query parameters or fragment |
| `TELEWORKR_IDP_REVOKE_TOKEN` | Outbound bearer credential for the revocation endpoint, separate from the inbound secret and attachment key |
| `TELEWORKR_IDP_EVENTS_TOKEN` | Distinct inbound bearer secret of at least 32 characters for revocation events |

The app sends this JSON by POST with the configured bearer credential and an `Idempotency-Key` equal to the event ID.

```json
{"op":"revoke_sessions","org":"example","person_id":"person-7","event_id":"evt-10"}
```

The endpoint must return a successful HTTP status and a matching JSON acknowledgement. It must deduplicate retries using the organization and event ID.

```json
{"revoked":true,"org":"example","person_id":"person-7","event_id":"evt-10"}
```

A mismatched acknowledgement, redirect, network failure or five-second timeout leaves the action unconfirmed. Workspace-only status means no upstream confirmation exists. **Sessions and security** handles local sign-out and bulk containment. Use **Account access** for an upstream request.

## Receive verified events

Expose `POST /apps/teleworkr/identityevents` through HTTPS only. Send `Content-Type: application/json` and `Authorization: Bearer <inbound secret>`. Set `issued_at` to current Unix seconds. The example timestamp is illustrative.

```json
{"org":"example","person_id":"person-7","event_id":"evt-11","action":"suspend","issued_at":1798675200}
```

Supported actions are `suspend`, `revoke` and `end`. Events outside the five-minute window are refused. Reuse the event ID for the same delivery only. The response must include `result: true` and the matching event ID. Duplicates return `duplicate: true` without applying the action again. This endpoint cannot restore accounts, grant roles or create users.

## Verify before deployment

1. Verify the provider returns authenticated JWTs with integer `iat` in Unix seconds. After revocation, login requires an assertion issued strictly after the latest account event and revoked session. Clock skew more than 60 seconds into the future is refused. Keep clocks synchronized.
2. On staging, sign in as an imported employee and a provider-provisioned employee. For each, suspend from another administrator's account. Confirm a previous Bearer token fails for both Tasks and the shell, including after restoration.
3. Confirm the provider actually rejects the previous upstream session and that a fresh login requires the expected authentication. Exercise a provider timeout, retry with the same ID and verify exactly one upstream operation. Send a provider suspension while the user is already signed in.
4. Transfer unfinished work, restore after reviewing grants, sign in again and verify the transfer and original reporter. Review `identity_event` delivery state and the audit trail. Do not log bearer tokens or provider assertions.

The `sessionbinding` and `identityaccess` backend test selectors use the application registry and isolated test doubles for the login verifier and revocation endpoint. The `identitybridge` selector exercises a loopback HTTPS provider with temporary certificates, including sign-in, failure and retry, multi-session revocation, restoration and inbound events. None of these tests use live provider credentials. Complete the dedicated-account checks on the deployed provider before signing off.

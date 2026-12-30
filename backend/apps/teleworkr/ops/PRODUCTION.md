# Deploy private task files and account revocation

Run the commands from the Teleworkr repository root on each backend host. The launcher targets a linked Monkshu checkout with one foreground backend per process. It does not install a service manager, change a running instance or contact the identity provider. Use the deployment's existing supervisor to restart services after failure and reboot.

## Prepare the host

1. Back up the database and its original attachment key separately. Keep the current release available for rollback. Test reading a previously attached file in a restored copy. Never generate another key for an existing file store.
2. Install Node and the repository dependencies in the linked application and server as described in the [project README](../../../../README.md). Use a dedicated unprivileged Unix service account. Set `MONKSHU_ROOT` to the absolute Monkshu checkout if the repositories are not siblings. Check that `backend/apps/teleworkr` in Monkshu links to this release.
3. Configure the deployed copy of `backend/apps/teleworkr/conf/httpd.json` with HTTPS and readable certificate and key paths, or set an explicit loopback host (`127.0.0.1` or `::1`) behind an HTTPS reverse proxy. Set the allowed virtual hosts and browser origin to the deployed names. Check the effective listener after startup, including any other linked apps. The development defaults do not provide a production listener.
4. Disable `debug` in Monkshu's `backend/server/conf/log.json` and `debug_mode` in `server.json`. Exclude authorization headers, cookies, request and response bodies, and query strings from proxy and application logs. Unified Login's callback and verifier can carry assertions in their URLs. The browser submits the assertion to Teleworkr via `POST /apps/teleworkr/loginpost`. Deploy the backend first, then refresh cached frontend assets together.

## Configure scanning

Install ClamAV with clamd, FreshClam and the distribution's trusted CVD certificates. The generated configuration was exercised with ClamAV 1.5.5. Check the [ClamAV configuration guide](https://docs.clamav.net/manual/Usage/Configuration.html) and [signature management guide](https://docs.clamav.net/manual/Usage/SignatureManagement.html) for your package. Use a short private state directory outside the repository, web root and shared temporary directories. Set `STATE` to its absolute path and `CVD_CERTS` to the package directory containing `clamav.crt`. Use the service account for all three processes.

```sh
APP=backend/apps/teleworkr
umask 077
node "$APP/ops/configure-clamav.cjs" "$STATE" "$CVD_CERTS"
freshclam --config-file="$STATE/freshclam.conf" --stdout
```

The generator refuses to replace differing files. Review existing configuration before upgrading. Allow FreshClam access to the official update service. Keep the state, scratch and definitions directories private (0700), and exclude scanner scratch data from backups. The scanner may temporarily spool unencrypted bytes there. Use the same host clock and timezone for clamd and Node.

Register each of the following as a separate foreground service. Resolve paths and variables in the supervisor. Neither scanner service needs any application secrets.

```sh
freshclam --daemon --foreground --config-file="$STATE/freshclam.conf"
clamd --foreground --config-file="$STATE/clamd.conf"
```

The updater checks 12 times daily. The scanner rechecks every five minutes and exposes only a private Unix socket (0600). Wait for readiness before starting the backend. Alert on failed updates, unsuccessful scans or definitions approaching 72 hours old. Production uploads stop when the daemon is unreachable, its active definition date is invalid or the verdict is inconclusive. Existing authorized downloads remain available during a scanner outage.

## Configure the backend

Inject these settings into every backend process through the deployment secret store. Do not set them in the frontend, commit an environment file or pass credentials as command arguments.

| Setting | Source |
| --- | --- |
| `NODE_ENV` | `production` for the preflight. The launcher sets it for the service. |
| `TELEWORKR_CLAMD_SOCKET` | Absolute path to `$STATE/clamd.sock` |
| `TELEWORKR_TASK_FILE_KEY` | Original 32-byte key encoded as 64 hex characters. For a new installation generate an independent random secret. |
| `TELEWORKR_IDP_ORG` | Exact lowercase Teleworkr organization ID mapped by the provider |
| `TELEWORKR_IDP_REVOKE_URL` | Dedicated HTTPS endpoint implementing the [revocation contract](../IDENTITY_REVOCATION.md). The login verifier cannot serve as this endpoint. |
| `TELEWORKR_IDP_REVOKE_TOKEN` | Outbound bearer credential scoped to that organization and service |
| `TELEWORKR_IDP_EVENTS_TOKEN` | Separate inbound secret of at least 32 characters for signed-in account changes sent by the provider |

Confirm that the provider maps each Teleworkr person ID to the intended account, ends all its sessions, honors idempotency keys and returns the matching acknowledgement. Configure the inbound event destination as `POST /apps/teleworkr/identityevents` over HTTPS. Keep trust verification enabled. Supply a private CA through `NODE_EXTRA_CA_CERTS` at process start if needed.

```sh
export NODE_ENV=production
node "$APP/ops/check-production.cjs" --host "$MONKSHU_ROOT"
```

Set `MONKSHU_ROOT` explicitly for the command above. The check verifies settings, the app link, logging, listener configuration, socket ownership, PING, active signature date and a clean stream scan. It does not validate the secret values with the provider or perform a revocation. Make `backend/apps/teleworkr/ops/start-production.sh` the supervised backend command. It repeats the checks and starts Node directly to avoid legacy shell wrappers that disable TLS verification.

## Verify the release

Run these from an isolated test checkout with OpenSSL and the same scanner installation. The tests use disposable databases and generated keys. The mock provider binds only to loopback. The custom rejection signature lives only in a temporary test daemon. Official mode sends clean samples to the specified scanner.

```sh
node --test "$APP/tests/production.test.cjs" frontend/tests/identitylogin.test.mjs
node "$APP/tests/run-clamd.cjs"
node "$APP/tests/taskfiles-clamd.cjs" --official "$TELEWORKR_CLAMD_SOCKET"
node "$APP/tests/test_identitybridge.js" --official "$TELEWORKR_CLAMD_SOCKET"
```

Before opening production traffic, verify all of the following on the deployed service with an approved test account.

1. Sign in from two separate browser profiles. Attach a clean test image to a private task. Download it, compare the bytes and verify that the saved record has `verification = 'clamd'`. Check access from an unrelated account.
2. From a separate administrator account use **Identity → Account access → Revoke sessions** for that test person. Record the event ID and timestamp. Look for the same event in the provider audit trail. Check that both upstream sessions require fresh authentication and that Teleworkr denies the old sessions and an existing download ticket. A local denial or a provider acknowledgement alone is insufficient.
3. Sign in again and check the task and attachment. Trigger a provider-side logout for the same dedicated account. Confirm receipt of the event and immediate denial of the new Teleworkr session. Remove test data under the site's retention rules.
4. If upstream delivery is unconfirmed, preserve local enforcement and use **Retry provider** with the original event ID. Do not retry by issuing a second account action. If deployment fails, drain the release, retain the original database and key, and restore the previous compatible release with uploads blocked until scanning is healthy. Keep revoked sessions revoked and reconcile outstanding events before reopening traffic.

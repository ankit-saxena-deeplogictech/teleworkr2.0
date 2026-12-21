# Meeting alerts

The notification feed and alerts in an open tab work without a push provider.
To deliver meeting alerts when Teleworkr is closed, serve the frontend over
HTTPS and install the repository dependencies with `npm ci`. The backend
creates the subscription table through its normal migrations.

1. Generate one VAPID key pair for the deployment with the installed
   `web-push` tool (`npx --no-install web-push generate-vapid-keys`) in a
   private terminal. Store the key pair in the deployment's secret manager.
2. Set `TELEWORKR_VAPID_PUBLIC_KEY`, `TELEWORKR_VAPID_PRIVATE_KEY` and
   `TELEWORKR_VAPID_SUBJECT` on every backend instance. Use an operator
   contact such as `mailto:ops@example.org` for the subject. Restart the
   backend. Keep the keys stable across restarts and worker processes.
3. Allow outbound HTTPS to the browser push services you use. The server
   accepts subscriptions for Google FCM, Mozilla Autopush, Apple Web Push
   and Windows notification endpoints. Keep private keys, subscription
   endpoints and request bodies out of logs.
4. In notification settings, enable meeting alerts on each browser and
   grant permission. After a key rotation, disable and re-enable alerts
   to renew the subscription.

Only live meeting notifications routed for immediate delivery are sent.
The server removes expired endpoints on HTTP 404 or 410. Other provider
failures leave the notification available in Teleworkr.

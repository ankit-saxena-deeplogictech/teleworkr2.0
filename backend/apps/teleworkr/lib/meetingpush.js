/**
 * Optional browser delivery for A9 meeting notifications. The feed remains
 * authoritative when Web Push is disabled or the provider is unavailable.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);
const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const CATEGORIES = ["meeting_scheduled", "meeting_starting", "meeting_started"];
const MAX_BROWSERS = 10;

// The server may be started with --preserve-symlinks. Resolve dependencies
// from Teleworkr's own installation in either layout.
const _webPush = () => require(require.resolve("web-push", {
    paths: [require("fs").realpathSync(TELEWORKR_CONSTANTS.APPROOT)]}));

function _vapid() {
    const {TELEWORKR_VAPID_PUBLIC_KEY: publicKey, TELEWORKR_VAPID_PRIVATE_KEY: privateKey,
        TELEWORKR_VAPID_SUBJECT: subject} = process.env;
    if (!publicKey || !privateKey || !subject) return null;
    return {publicKey, privateKey, subject};
}

exports.publicKey = () => _vapid()?.publicKey || null;
exports.employedAsync = async (org_id, person_id) => {
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    return ["active", "probation", "notice"].includes(employment?.status);
}

// A subscription is untrusted input. Restrict outbound requests to known
// HTTPS push services on their standard port and pass only canonical URLs.
function _endpoint(value) {
    if (typeof value != "string" || value.length > 2048 || !URL.canParse(value)) return null;
    const url = new URL(value);
    if (url.protocol != "https:" || url.username || url.password || url.port || url.hash ||
        url.pathname == "/" || url.href != value) return null;
    if (url.hostname == "fcm.googleapis.com" && /^\/(fcm\/send|wp)\/.+/.test(url.pathname) ||
        url.hostname == "updates.push.services.mozilla.com" && url.pathname.startsWith("/wpush/") ||
        url.hostname == "web.push.apple.com" || /^[a-z0-9-]+\.notify\.windows\.com$/.test(url.hostname))
        return url.href;
    return null;
}

exports.subscribeAsync = async (org_id, person_id, subscription) => {
    const endpoint = _endpoint(subscription?.endpoint), vapidDetails = _vapid();
    const {p256dh, auth} = subscription?.keys || {};
    if (!vapidDetails || !endpoint || typeof p256dh != "string" || typeof auth != "string" ||
        !/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) throw new Error("Invalid Web Push subscription.");
    // Validate the browser keys and server settings without sending a message.
    _webPush().generateRequestDetails({endpoint, keys: {p256dh, auth}}, "{}", {vapidDetails});
    await db.runInTransactionAsync(async exec => {
        const rows = await exec.getQuery("SELECT org_id, person_id FROM meeting_push_subscription WHERE endpoint=?", [endpoint]);
        if (rows.length && (rows[0].org_id != org_id || rows[0].person_id != person_id))
            throw new Error("This subscription belongs to another account.");
        const [count] = await exec.getQuery(
            "SELECT COUNT(*) AS n FROM meeting_push_subscription WHERE org_id=? AND person_id=?", [org_id, person_id]);
        if (!rows.length && count.n >= MAX_BROWSERS) throw new Error("Too many subscribed browsers.");
        await exec.runCmd(
            "INSERT OR REPLACE INTO meeting_push_subscription (endpoint,org_id,person_id,p256dh,auth) VALUES (?,?,?,?,?)",
            [endpoint, org_id, person_id, p256dh, auth]);
    });
}

exports.unsubscribeAsync = async (org_id, person_id, endpoint) => {
    if (!endpoint || typeof endpoint != "string" || endpoint.length > 2048) throw new Error("Invalid endpoint.");
    await db.runCmdOrThrow("DELETE FROM meeting_push_subscription WHERE org_id=? AND person_id=? AND endpoint=?",
        [org_id, person_id, endpoint]);
}

exports.sendAsync = async (row, sender) => {
    const vapidDetails = _vapid();
    if (!vapidDetails || row.status != "delivered" || !CATEGORIES.includes(row.category)) return;
    const {org_id, recipient_person_id, notification_id, category, object_ref} = row;
    const browsers = await db.getQueryOrThrow(
        "SELECT endpoint,p256dh,auth FROM meeting_push_subscription WHERE org_id=? AND person_id=?",
        [org_id, recipient_person_id]);
    if (!browsers.length || !await exports.employedAsync(org_id, recipient_person_id)) return;
    const payload = typeof row.payload == "string" ? JSON.parse(row.payload) : row.payload;
    const now = Math.floor(Date.now()/1000);
    const expires = category == "meeting_started" ? now + 60 : payload.starts_at;
    const TTL = Math.min(600, expires - now);
    if (!Number.isFinite(TTL) || TTL < 0) return;
    // Resolve the recipient's current profile at delivery. A background
    // service worker cannot read the signed-in user's session.
    const language = await languages.preferenceAsync(org_id, recipient_person_id);
    const timezone = await profiletime.zoneAsync(org_id, recipient_person_id);
    const message = JSON.stringify({notification_id, category, object_ref, payload, timezone,
        ...notifications.presentation(row, language)});
    const transport = sender || _webPush();
    await Promise.all(browsers.map(async ({endpoint, p256dh, auth}) => {
        if (!_endpoint(endpoint)) return;
        try {
            await transport.sendNotification({endpoint, keys: {p256dh, auth}}, message,
                {vapidDetails, TTL, urgency: "high", timeout: 8000});
        } catch (err) {
            if (err.statusCode == 404 || err.statusCode == 410)
                await exports.unsubscribeAsync(org_id, recipient_person_id, endpoint);
            else LOG.warn("Meeting push failed. The in-app notification remains available.");
        }
    }));
}

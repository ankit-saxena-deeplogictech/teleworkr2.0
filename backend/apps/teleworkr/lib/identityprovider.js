/**
 * Optional bridge for providers which can end every session for one account.
 * The login verifier is a separate protocol and never receives this credential.
 * (C) 2026 TekMonks. All rights reserved.
 */
const {timingSafeEqual} = require("node:crypto");
const transport = require("./identitytransport.js");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);

function outbound(org) {
    const {TELEWORKR_IDP_ORG, TELEWORKR_IDP_REVOKE_URL, TELEWORKR_IDP_REVOKE_TOKEN} = process.env;
    if (!org || org !== TELEWORKR_IDP_ORG || !TELEWORKR_IDP_REVOKE_URL || !TELEWORKR_IDP_REVOKE_TOKEN) return null;
    try {
        const url = new URL(TELEWORKR_IDP_REVOKE_URL);
        if (url.protocol == "https:" && !url.username && !url.password && !url.search && !url.hash)
            return {url, token: TELEWORKR_IDP_REVOKE_TOKEN};
    } catch { /* Invalid configuration must never result in a request. */ }
    return null;
}

exports.configured = org => !!outbound(org);

/** A separate server-to-server credential permits only offboarding and logout. */
exports.authenticated = function(org, authorization) {
    const token = process.env.TELEWORKR_IDP_EVENTS_TOKEN;
    if (!org || org !== process.env.TELEWORKR_IDP_ORG || !token || token.length < 32 ||
        token == process.env.TELEWORKR_IDP_REVOKE_TOKEN || typeof authorization != "string") return false;
    const expected = Buffer.from("Bearer " + token), provided = Buffer.from(authorization);
    return expected.length == provided.length && timingSafeEqual(expected, provided);
}

/** Send only after local enforcement commits. A timeout or mismatched response
 * never undoes the local action and never counts as confirmation. */
exports.deliverAsync = async function({org_id, event_id, person_id}) {
    const config = outbound(org_id);
    if (!config) return "local";
    let confirmed = false;
    try {
        const response = await transport.fetch(config.url, {method: "POST",
            headers: {Authorization: "Bearer " + config.token, "Content-Type": "application/json", "Idempotency-Key": event_id},
            body: JSON.stringify({op: "revoke_sessions", org: org_id, person_id, event_id})});
        if (response.ok) {
            const ack = await response.json();
            confirmed = ack?.revoked === true && ack.event_id === event_id && ack.org === org_id && ack.person_id === person_id;
        }
    } catch { /* No request bodies, headers or provider errors in logs. */ }
    const now = Math.floor(Date.now()/1000), state = confirmed ? "confirmed" : "failed";
    try {
        return await db.runInTransactionAsync(async exec => {
            const [event] = await exec.getQuery("SELECT provider_state FROM identity_event WHERE org_id=? AND event_id=?",
                [org_id, event_id]);
            if (event.provider_state == "confirmed") return "confirmed";
            await exec.runCmd(`UPDATE identity_event SET provider_state=?, attempted_at=?, confirmed_at=?
                WHERE org_id=? AND event_id=? AND person_id=?`, [state, now, confirmed ? now : null, org_id, event_id, person_id]);
            await audit.insertEntryViaAsync(exec, {org_id, action: "session.provider_" + state, object_type: "identity_event",
                object_ref: event_id, subject_person_id: person_id, actor_kind: "system"});
            return state;
        });
    } catch {
        LOG.error("Provider revocation result could not be persisted. Check pending requests.");
        return "pending";
    }
}

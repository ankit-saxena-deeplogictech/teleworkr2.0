/** Run after token and API key checks, only on this app's authenticated routes.
 * The account, shell and new-org flows must work before a role is assigned.
 * Individual handlers still enforce their own capabilities and object scope. */
const PRE_ADMISSION = new Set(["shell", "org", "joinrequests"]);

// The registry already validated the token. Read exactly the same source as
// JWTTokenManager, even on SSE, where a query parameter takes precedence.
exports.claims = function(headers, url, get) {
    const params = get && new URL(url).searchParams;
    const auth = (params && (params.get("authorization") || params.get("Authorization"))) || headers?.authorization;
    return APIREGISTRY.getExtension("jwttokenmanager").getClaims(auth?.split(/[ \t]+/)[1]);
}

exports.checkSecurity = async function(entry, url, request, headers, service, reason) {
    const endpoint = new URL(url).pathname;
    if (!endpoint.startsWith("/apps/teleworkr/") || entry.query.checkClaims != "id,org") return true;
    const route = endpoint.slice("/apps/teleworkr/".length);
    try {
        const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
        const today = new Date().toISOString().slice(0, 10);
        const claims = exports.claims(headers, url, entry.query.get == "true");
        const sid = claims.session_id;
        if (!sid || typeof sid != "string" || claims.id !== request?.id || claims.org !== request?.org)
            throw new Error("A fresh sign-in is required.");
        // Before bootstrap no org, person or session can be inserted. Only the
        // org creation flow may consume this server-generated first session.
        if (sid.startsWith("bootstrap-") && (route == "org" || route == "shell") &&
            !(await db.getQueryOrThrow("SELECT 1 FROM org WHERE org_id=?", [request.org])).length) return true;
        const [owner] = await db.getQueryOrThrow(
            `SELECT p.person_id, (SELECT status FROM employment e WHERE e.org_id=s.org_id AND e.person_id=s.person_id
                AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?) ORDER BY valid_from DESC LIMIT 1) AS status
             FROM session s JOIN person p ON p.person_id=s.person_id
             WHERE s.session_id=? AND s.org_id=? AND p.email=? AND p.pseudonymised_at IS NULL AND s.revoked_at IS NULL`,
            [today, today, sid, request.org, request.id.toLowerCase()]);
        if (!owner || ["suspended", "ended"].includes(owner.status))
            throw new Error("The session is no longer active.");
        if (PRE_ADMISSION.has(route)) return true;
        if (!["active", "probation", "notice"].includes(owner.status)) throw new Error("Employment is inactive.");
        const found = await db.getQueryOrThrow(
            `SELECT 1 FROM capability_grant g WHERE g.person_id=? AND g.org_id=?
               AND g.effect='allow' AND g.revoked_at IS NULL AND g.valid_from<=?
               AND (g.valid_to IS NULL OR g.valid_to>?)
               AND NOT EXISTS (SELECT 1 FROM capability_grant d
                 WHERE d.org_id=g.org_id AND d.person_id=g.person_id AND d.capability=g.capability
                 AND d.effect='deny' AND d.scope_type='org' AND d.revoked_at IS NULL
                 AND d.valid_from<=? AND (d.valid_to IS NULL OR d.valid_to>?))
             LIMIT 1`, [owner.person_id, request.org, today, today, today, today]);
        if (found.length) return true;
    } catch (err) {LOG.warn(`Workspace admission check failed: ${err.message}`);}
    reason.code = 403;
    reason.reason = "Workspace access required.";
    return false;
}

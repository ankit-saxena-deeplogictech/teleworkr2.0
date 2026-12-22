/** Run after token and API key checks, only on this app's authenticated routes.
 * The account, shell and new-org flows must work before a role is assigned.
 * Individual handlers still enforce their own capabilities and object scope. */
const PRE_ADMISSION = new Set(["shell", "org", "joinrequests"]);

exports.checkSecurity = async function(entry, url, request, headers, service, reason) {
    const endpoint = new URL(url).pathname;
    if (!endpoint.startsWith("/apps/teleworkr/") || entry.query.checkClaims != "id,org" ||
        PRE_ADMISSION.has(endpoint.slice("/apps/teleworkr/".length))) return true;
    // A transport may preflight before decoding a POST body. The registry
    // checks the actual claims again with the decoded body before dispatch.
    if (!request?.id && !request?.org && entry.query.get != "true") return true;
    try {
        const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
        const today = new Date().toISOString().slice(0, 10);
        const found = await db.getQueryOrThrow(
            `SELECT 1 FROM person p JOIN employment e ON e.person_id=p.person_id
             JOIN capability_grant g ON g.org_id=e.org_id AND g.person_id=e.person_id
             WHERE p.email=? AND e.org_id=? AND e.status IN ('active','probation','notice')
               AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
               AND g.effect='allow' AND g.revoked_at IS NULL AND g.valid_from<=?
               AND (g.valid_to IS NULL OR g.valid_to>?)
               AND NOT EXISTS (SELECT 1 FROM capability_grant d
                 WHERE d.org_id=g.org_id AND d.person_id=g.person_id AND d.capability=g.capability
                 AND d.effect='deny' AND d.scope_type='org' AND d.revoked_at IS NULL
                 AND d.valid_from<=? AND (d.valid_to IS NULL OR d.valid_to>?))
             LIMIT 1`, [request.id.toLowerCase(), request.org, today, today, today, today, today, today]);
        if (found.length) return true;
    } catch (err) {LOG.error(`Workspace admission check failed: ${err.message}`);}
    reason.code = 403;
    reason.reason = "Workspace access required.";
    return false;
}

/**
 * Employment is the workspace authority. Verified provider assertions and
 * events may close access. Only an administrator can restore a suspended
 * account, following review of the person's still-effective grants.
 * (C) 2026 TekMonks. All rights reserved.
 */
const {randomUUID} = require("node:crypto");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const provider = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identityprovider.js`);

const working = ["active", "probation", "notice"];
const today = () => new Date().toISOString().slice(0,10);
const now = () => Math.floor(Date.now()/1000);
const events = {revoke: "session.revoked", suspend: "identity.suspended", end: "identity.ended", restore: "identity.restored"};

async function requireManager(org_id, actor_person_id) {
    const employment = await spine.employmentAsOfAsync(org_id, actor_person_id);
    if (!working.includes(employment?.status)) throw new Error("An active administrator is required.");
    for (const capability of ["identity.manage", "session.manage"])
        await permissions.requireAsync({org_id, actor_person_id, capability});
}

exports.directoryAsync = async function(org_id, actor_person_id) {
    await requireManager(org_id, actor_person_id);
    const people = await db.getQueryOrThrow(
        `SELECT p.person_id, p.display_name, p.email, e.employment_id, e.status, e.source, e.valid_from,
            i.event_id, i.provider_state, i.action, i.occurred_at,
            (SELECT COUNT(*) FROM session s WHERE s.org_id=e.org_id AND s.person_id=e.person_id
                AND s.revoked_at IS NULL) AS sessions
         FROM employment e JOIN person p ON p.person_id=e.person_id
         LEFT JOIN identity_event i ON i.rowid=(SELECT rowid FROM identity_event
             WHERE org_id=e.org_id AND person_id=e.person_id ORDER BY occurred_at DESC, rowid DESC LIMIT 1)
         WHERE e.org_id=? AND e.valid_to IS NULL AND e.valid_from<=? AND p.pseudonymised_at IS NULL
         ORDER BY e.status='suspended' DESC, p.display_name COLLATE NOCASE, p.person_id`, [org_id, today()]);
    return {people, actor_person_id, provider_configured: provider.configured(org_id)};
}

async function reviewVia(exec, org_id, person_id) {
    const grants = await permissions.activeGrantsAsync(org_id, person_id, {}, exec);
    const roles = [...new Set(grants.filter(g => g.source_role).map(g => g.source_role))].sort();
    const direct = grants.filter(g => !g.source_role).map(g => ({effect: g.effect, capability: g.capability,
        scope_type: g.scope_type, scope_ref: g.scope_ref}));
    return {roles, direct, grant_ids: grants.map(g => g.grant_id).sort()};
}

exports.reviewAsync = async function(org_id, actor_person_id, person_id) {
    await requireManager(org_id, actor_person_id);
    const target = await spine.getOpenEmploymentAsync(org_id, person_id);
    if (target?.status != "suspended") throw new Error("Choose a suspended account.");
    return reviewVia(null, org_id, person_id);
}

async function applyVia(exec, {org_id, person_id, origin, action, event_id, actor_person_id, employment_id, grant_ids}) {
    const open = await spine.getOpenEmploymentAsync(org_id, person_id, exec);
    if (!open || open.valid_from > today() || (origin == "admin" && open.employment_id !== employment_id))
        throw new Error("Employment changed or is unavailable. Refresh the account list.");
    const [person] = await exec.getQuery("SELECT 1 FROM person WHERE person_id=? AND pseudonymised_at IS NULL", [person_id]);
    if (!person) throw new Error("Account unavailable.");
    let status = open.status;
    if (action == "restore") {
        if (origin != "admin" || status != "suspended") throw new Error("Choose a suspended account.");
        const review = await reviewVia(exec, org_id, person_id);
        if (!Array.isArray(grant_ids) || JSON.stringify(grant_ids) != JSON.stringify(review.grant_ids))
            throw new Error("Grants changed. Review access again.");
        const [prior] = await exec.getQuery(`SELECT previous_status FROM identity_event
            WHERE org_id=? AND person_id=? AND action='suspend' AND previous_status IN ('active','probation','notice')
            ORDER BY occurred_at DESC, rowid DESC LIMIT 1`, [org_id, person_id]);
        status = prior?.previous_status || "active";
    } else if (action == "suspend") {
        if (status == "ended" || (origin == "admin" && !working.includes(status)))
            throw new Error("Choose an active account.");
        status = "suspended";
    } else if (action == "end") status = "ended";
    else if (action != "revoke") throw new Error("Unknown account action.");

    let employment = open;
    if (status != open.status) {
        employment = await spine.recordEmploymentAsync({org_id, person_id, status, jurisdiction: open.jurisdiction,
            contract_type: open.contract_type, contracted_pattern: open.contracted_pattern, manager_person_id: open.manager_person_id,
            source: origin == "admin" ? "manual" : "idp", recorded_by: actor_person_id || "idp", valid_from: today()}, exec);
    }

    const occurred_at = now();
    const revoked = await exec.getQuery(`UPDATE session SET revoked_at=?, revoked_by=?, revoke_reason=?
        WHERE org_id=? AND person_id=? AND revoked_at IS NULL RETURNING session_id`,
        [occurred_at, actor_person_id || "idp", action, org_id, person_id]);
    const provider_state = origin != "admin" ? "received" :
        action != "restore" && provider.configured(org_id) ? "pending" : "local";
    await exec.runCmd(`INSERT INTO identity_event (org_id,event_id,person_id,origin,action,previous_status,current_status,
        occurred_at,provider_state) VALUES (?,?,?,?,?,?,?,?,?)`,
        [org_id, event_id, person_id, origin, action, open.status, status, occurred_at, provider_state]);
    if (origin != "admin") await audit.insertEntryViaAsync(exec, {org_id, object_type: "identity_event", object_ref: event_id,
        action: events[action], subject_person_id: person_id, actor_kind: "system",
        detail: {origin, from: open.status, to: status, revoked_count: revoked.length}});
    return {employment, event_id, provider_state, revoked_count: revoked.length};
}

exports.manageAsync = async function(request) {
    const {org_id, actor_person_id, person_id, action, reason, employment_id, grant_ids} = request;
    await requireManager(org_id, actor_person_id);
    if (!person_id || person_id == actor_person_id) throw new Error("Choose another account.");
    if (!["revoke", "suspend", "restore", "retry"].includes(action)) throw new Error("Unknown account action.");
    if (typeof reason != "string" || !reason.trim() || reason.trim().length > 500) throw new Error("Give a reason of up to 500 characters.");
    if (action == "restore" && request.reviewed !== true) throw new Error("Review access before restoring the account.");
    const event_id = action == "retry" ? request.event_id : randomUUID();
    const result = await audit.performAsync({org_id, actor_person_id, capability: "identity.manage", reason: reason.trim(),
        audit: {action: events[action] || "session.provider_retried", object_type: "identity_event", object_ref: event_id,
            subject_person_id: person_id, detail: {employment_id, reviewed: action == "restore"}},
        action: async exec => {
            if (action != "retry") return applyVia(exec,
                {org_id, person_id, origin: "admin", actor_person_id, action, event_id, employment_id, grant_ids});
            const [last] = await exec.getQuery(`SELECT event_id, provider_state, action, origin FROM identity_event
                WHERE org_id=? AND person_id=? ORDER BY occurred_at DESC, rowid DESC LIMIT 1`, [org_id, person_id]);
            if (!last || last.event_id !== event_id || last.origin != "admin" || last.action == "restore" ||
                last.provider_state == "confirmed" || !provider.configured(org_id)) throw new Error("No pending revocation.");
            return {event_id, provider_state: "pending", revoked_count: 0};
        }});
    if (result.provider_state == "pending")
        result.provider_state = await provider.deliverAsync({org_id, person_id, event_id});
    return {event_id, provider_state: result.provider_state, revoked_count: result.revoked_count};
}

/** Called for a verified sign-in. A claim can restrict but never grant access
 * over a suspension. An assertion's original hire date cannot backdate it. */
exports.fromAssertionAsync = async function(org_id, person_id, status) {
    if (!["suspended", "ended"].includes(status)) throw new Error("Invalid restriction.");
    return db.runInTransactionAsync(async exec => {
        const open = await spine.getOpenEmploymentAsync(org_id, person_id, exec);
        if (!open || open.status == status || open.status == "ended") return null;
        const result = await applyVia(exec, {org_id, person_id, event_id: randomUUID(), origin: "login",
            action: status == "ended" ? "end" : "suspend"});
        return result.employment;
    });
}

/** The server-to-server route authenticates the configured tenant before
 * calling this. Duplicate delivery must never suspend a restored account. */
exports.receiveAsync = async function({org: org_id, person_id, event_id, action, issued_at}) {
    if (!["suspend", "revoke", "end"].includes(action) || typeof event_id != "string" ||
        !/^[a-zA-Z0-9._-]{1,128}$/.test(event_id) || typeof person_id != "string" ||
        !Number.isSafeInteger(issued_at) || Math.abs(now() - issued_at) > 300) throw new Error("Invalid event.");
    return db.runInTransactionAsync(async exec => {
        const [seen] = await exec.getQuery("SELECT * FROM identity_event WHERE org_id=? AND event_id=?", [org_id, event_id]);
        if (seen) {
            if (seen.origin != "provider" || seen.person_id !== person_id || seen.action !== action)
                throw new Error("Event ID already used.");
            return {event_id, duplicate: true};
        }
        const {revoked_count} = await applyVia(exec, {org_id, person_id, action, event_id, origin: "provider"});
        return {event_id, revoked_count};
    });
}

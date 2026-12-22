/** Admission is separate from authentication. The signed org and person never
 * come from editable form fields. A request stays visible after either decision. */
const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);

const _today = () => new Date().toISOString().slice(0, 10);
const _now = () => Math.floor(Date.now()/1000);
const _refuse = publicReason => {throw Object.assign(new Error(publicReason), {publicReason});};
const _active = row => ["active", "notice", "probation"].includes(row?.status);

async function _adminAsync(org_id, actor_person_id) {
    if (!_active(await spine.employmentAsOfAsync(org_id, actor_person_id))) return false;
    for (const capability of ["capability.grant", "role.assign"]) {
        if (!(await permissions.checkAsync({org_id, actor_person_id, capability})).allowed) return false;
    }
    return true;
}

// Re-read on the write connection to protect against concurrent imports,
// offboarding and decisions. Never reopen a closed or future employment.
exports.membershipAsync = async function(org_id, person_id, exec) {
    const query = (sql, params) => exec ? exec.getQuery(sql, params) : db.getQueryOrThrow(sql, params);
    const today = _today();
    const [latest] = await query(`SELECT status, valid_from, valid_to FROM employment
        WHERE org_id=? AND person_id=? ORDER BY valid_from DESC, recorded_at DESC LIMIT 1`, [org_id, person_id]);
    // This entry point is for first admission, never for restoring a revoked role.
    const [granted] = await query(`SELECT 1 FROM capability_grant WHERE org_id=? AND person_id=? LIMIT 1`,
        [org_id, person_id]);
    return {exists: Boolean(latest), eligible: !granted && (!latest ||
        (_active(latest) && latest.valid_from <= today && (!latest.valid_to || latest.valid_to > today)))};
}

async function _noticeAsync(org_id, recipient_person_id, actor_person_id, category, object_ref) {
    try {await notifications.notifyAsync({org_id, recipient_person_id, actor_person_id, category, object_ref});}
    catch (err) {LOG.error(`Access notification failed for ${object_ref}: ${err.message}`);}
}

async function _statusAsync(org, actor) {
    const {org_id} = org, {person_id} = actor;
    const [request] = await db.getQueryOrThrow(`SELECT request_id, display_name, status, created_at, decided_at, role
        FROM join_request WHERE org_id=? AND person_id=?`, [org_id, person_id]);
    return {account: {email: actor.email, display_name: request?.display_name || actor.display_name,
        org_id, org_name: org.name}, request: request || null,
        eligible: !request && (await exports.membershipAsync(org_id, person_id)).eligible};
}

async function _submitAsync(org, actor, input) {
    const {org_id} = org, {person_id} = actor;
    const name = typeof input.display_name == "string" && input.display_name.trim();
    if (!name || name.length > 120 || /[\x00-\x1f]/.test(name) || input.confirmed !== true)
        _refuse("Check your name, email and workspace before submitting.");
    const request_id = serverutils.generateUUID(false);
    const created = await db.runInTransactionAsync(async exec => {
        const [prior] = await exec.getQuery("SELECT status FROM join_request WHERE org_id=? AND person_id=?", [org_id, person_id]);
        if (prior) return false; // Safe replay after a lost response.
        if (!(await exports.membershipAsync(org_id, person_id, exec)).eligible)
            _refuse("This account is not eligible for a new access request.");
        await exec.runCmd(`INSERT INTO join_request (request_id,org_id,person_id,display_name,created_at,status)
            VALUES (?,?,?,?,?,'pending')`, [request_id, org_id, person_id, name, _now()]);
        return true;
    });
    if (created) {
        const admins = await db.getQueryOrThrow(`SELECT DISTINCT person_id FROM capability_grant
            WHERE org_id=? AND capability='role.assign' AND effect='allow' AND revoked_at IS NULL`, [org_id]);
        for (const admin of admins) if (await _adminAsync(org_id, admin.person_id))
            await _noticeAsync(org_id, admin.person_id, person_id, "access_requested", request_id);
    }
    return _statusAsync(org, actor);
}

async function _decideAsync(org, actor_person_id, input) {
    const {org_id} = org, {decision, request_id} = input;
    const role = decision == "approved" ? input.role ?? "employee" : null;
    if (!["approved", "rejected"].includes(decision) || typeof request_id != "string" ||
        (decision == "approved" && !["employee", "lead", "hr", "guest"].includes(role)))
        _refuse("Choose a valid role and decision.");
    const [pending] = await db.getQueryOrThrow(`SELECT person_id, display_name FROM join_request
        WHERE org_id=? AND request_id=? AND status='pending'`, [org_id, request_id]);
    if (!pending || pending.person_id == actor_person_id) _refuse("This request is unavailable.");
    const {person_id, display_name} = pending;
    // Check the org object. The applicant is not yet an employment subject.
    await audit.performAsync({org_id, actor_person_id, capability: "role.assign",
        audit: {action: `access.${decision}`, object_type: "join_request", object_ref: request_id,
            subject_person_id: person_id, detail: {role}},
        action: async exec => {
            const [current] = await exec.getQuery(`SELECT status FROM join_request WHERE org_id=? AND request_id=?`,
                [org_id, request_id]);
            if (current?.status != "pending") _refuse("This request has already been reviewed.");
            if (role) {
                const membership = await exports.membershipAsync(org_id, person_id, exec);
                if (!membership.eligible) _refuse("Account access changed. Review the current membership.");
                if (!membership.exists) {
                    const jurisdiction = input.jurisdiction || org.home_jurisdiction;
                    if (typeof jurisdiction != "string" || !jurisdiction.trim() || jurisdiction.length > 80)
                        _refuse("Provide the employment jurisdiction.");
                    await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: jurisdiction.trim(),
                        contract_type: role == "guest" ? "contractor" : "employee", valid_from: _today(),
                        recorded_by: actor_person_id, source: "manual"}, exec);
                }
                await exec.runCmd(`UPDATE person SET display_name=COALESCE(NULLIF(display_name,''),?),
                    provisioning_status=NULL WHERE person_id=?`, [display_name, person_id]);
                await permissions.assignRoleAsync(org_id, person_id, role, {granted_by: actor_person_id, valid_from: _today()}, exec);
            }
            await exec.runCmd(`UPDATE join_request SET status=?, role=?, decided_at=?, decided_by=?
                WHERE org_id=? AND request_id=?`, [decision, role, _now(), actor_person_id, org_id, request_id]);
        }});
    await _noticeAsync(org_id, person_id, actor_person_id, `access_${decision}`, request_id);
    return {status: decision};
}

exports.handleAsync = async function(org, actor, input) {
    const {org_id} = org;
    if (input.op == "status") return _statusAsync(org, actor);
    if (input.op == "submit") return _submitAsync(org, actor, input);
    if (!await _adminAsync(org_id, actor.person_id)) _refuse("Only an administrator can review access requests.");
    if (input.op == "pending") return {requests: await db.getQueryOrThrow(
        `SELECT j.request_id, j.org_id, j.display_name, p.email, j.created_at, o.home_jurisdiction AS jurisdiction
         FROM join_request j JOIN person p ON j.person_id=p.person_id JOIN org o ON j.org_id=o.org_id
         WHERE j.org_id=? AND j.status='pending' ORDER BY j.created_at, j.request_id`, [org_id])};
    if (input.op == "decide") return _decideAsync(org, actor.person_id, input);
    _refuse("Unknown access request operation.");
}

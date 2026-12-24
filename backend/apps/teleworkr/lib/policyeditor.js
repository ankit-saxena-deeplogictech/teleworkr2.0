/**
 * J2 versioned policy drafts, validation and release. The audit wrapper in
 * leave.js commits the policy pointer, verified draft removal and audit together.
 * (C) 2026 TekMonks. All rights reserved.
 */
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const validator = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policyvalidation.js`);

const PUBLISH = "leave_policy.publish", FRESH_LOGIN_SECONDS = 600;
const _now = () => Math.floor(Date.now()/1000);
const _today = () => new Date().toISOString().slice(0, 10);
const _scopeKey = s => [s.jurisdiction, s.contract_type || "", [...(s.status || [])].sort().join("+")].join("|");
const _record = obj => obj && typeof obj == "object" && !Array.isArray(obj);
const _requireHR = (actor, scope) => permissions.requireAsync({...actor, capability: PUBLISH, context: {target: scope}});
const _isActive = row => ["active", "probation", "notice"].includes(row?.status);
const _isEditor = (grants, scope) => {
    const scoped = grants.filter(g => g.capability == PUBLISH && (g.scope_type == "org" ||
        (g.scope_type == "jurisdiction" && g.scope_ref == scope.jurisdiction)));
    return scoped.some(g => g.effect == "allow") && !scoped.some(g => g.effect == "deny");
};

function _draft(row, person_id) {
    return {draft_id: row.draft_id, revision: row.revision, author_name: row.author_name,
        is_owner: row.author_person_id == person_id, base_version_id: row.base_version_id,
        effective_from: row.effective_from, policy: JSON.parse(row.policy), resolutions: JSON.parse(row.resolutions),
        simulation: row.simulation ? JSON.parse(row.simulation) : null};
}

function _forEditor(draft) {
    if (draft.simulation) {
        const {fingerprint, ...summary} = draft.simulation;
        return {...draft, simulation: summary};
    }
    return draft;
}

const DRAFTS = `SELECT d.*, p.display_name AS author_name FROM leave_policy_draft d
    JOIN person p ON p.person_id=d.author_person_id WHERE d.org_id=?`;

async function _listAsync({org_id, actor_person_id}) {
    const grants = await permissions.activeGrantsAsync(org_id, actor_person_id);
    const admin = grants.filter(g => g.capability == "capability.grant" && g.scope_type == "org");
    const readAll = admin.some(g => g.effect == "allow") && !admin.some(g => g.effect == "deny");
    const can_edit = grants.some(g => g.capability == PUBLISH && g.effect == "allow" &&
        _isEditor(grants, {jurisdiction: g.scope_ref}));
    if (!can_edit && !readAll) throw new Error("You do not have permission to view leave policies.");

    const versions = [], drafts = [], current = new Set(), today = _today();
    const records = await db.getQueryOrThrow(
        `SELECT v.*, h.policy_version_id AS latest, p.display_name AS author_name
         FROM leave_policy_version v LEFT JOIN person p ON p.person_id=v.created_by
         LEFT JOIN leave_policy_pointer h ON h.org_id=v.org_id AND h.policy_version_id=v.policy_version_id
         WHERE v.org_id=? AND v.status IN ('published','superseded') ORDER BY v.version DESC`, [org_id]);
    for (const row of records) {
        const scope = JSON.parse(row.scope);
        if (!readAll && !_isEditor(grants, scope)) continue;
        const key = _scopeKey(scope);
        const status = row.effective_from > today ? "scheduled" : current.has(key) ? "superseded" : "published";
        if (status == "published") current.add(key);
        versions.push({policy_version_id: row.policy_version_id, version: row.version, scope, effective_from: row.effective_from,
            status, is_latest: !!row.latest, author_name: row.author_name, policy: JSON.parse(row.policy),
            resolutions: JSON.parse(row.resolutions || "{}")});
    }
    if (can_edit) {
        const rows = await db.getQueryOrThrow(DRAFTS + " ORDER BY d.updated_at DESC, d.rowid DESC", [org_id]);
        for (const row of rows) {
            const draft = _draft(row, actor_person_id);
            if (_isEditor(grants, draft.policy.scope) && (draft.is_owner || draft.simulation?.includes_author))
                drafts.push(_forEditor(draft));
        }
    }
    return {can_edit, drafts, versions};
}

async function _readAsync(exec, actor, id, revision) {
    const [row] = await exec.getQuery(DRAFTS + " AND d.draft_id=?", [actor.org_id, id]);
    if (!row || row.revision !== revision) throw new Error("The draft changed or is unavailable. Reopen it to review the latest revision.");
    return _draft(row, actor.actor_person_id);
}

function _checkOwner(draft) {
    if (!draft.is_owner) throw new Error("Only the author can change this draft.");
}

function _choices(value) {
    if (value == null) return {};
    if (!_record(value) || Object.values(value).some(choice => typeof choice != "string"))
        throw new Error("Review the policy resolution choices.");
    return value;
}

async function _saveAsync(actor, request) {
    const {policy, effective_from, base_version_id=null, draft_id, revision} = request;
    const scope = policy?.scope;
    if (!_record(scope) || typeof scope.jurisdiction != "string" || !scope.jurisdiction.trim() ||
        !Array.isArray(policy.leave_types) || policy.leave_types.some(t => !_record(t)) ||
        typeof effective_from != "string") throw new Error("Enter a jurisdiction and supply a policy draft.");
    // Partial drafts can omit required fields. Keep lists safe to render
    // even before the full structural checks at validation and publication.
    const lists = [scope.status, policy.holidays, ...policy.leave_types.flatMap(type => [type.eligibility?.states, type.approval_route,
        type.accrual?.freezes_on, type.combinable_with, type.requires_exhausted, type.backdating?.for_types])];
    if (lists.some(list => list != null && (!Array.isArray(list) || list.some(item => typeof item != "string"))))
        throw new Error("Check the lists of employment statuses, public holidays, leave types and approval steps.");
    await _requireHR(actor, scope);
    const {org_id, actor_person_id} = actor;
    const resolutions = JSON.stringify(_choices(request.resolutions));
    const id = draft_id || utils.generateUUID(false);
    return db.runInTransactionAsync(async exec => {
        if (base_version_id) {
            const [base] = await exec.getQuery("SELECT scope FROM leave_policy_version WHERE org_id=? AND policy_version_id=?",
                [org_id, base_version_id]);
            if (!base || _scopeKey(JSON.parse(base.scope)) !== _scopeKey(scope))
                throw new Error("Use a new policy for a different scope.");
        }
        if (draft_id) {
            const draft = await _readAsync(exec, actor, id, revision);
            _checkOwner(draft);
            const grants = await permissions.activeGrantsAsync(org_id, actor_person_id, {capability: PUBLISH}, exec);
            if (!_isEditor(grants, draft.policy.scope)) throw new Error("This draft is no longer in your scope.");
            if (base_version_id !== draft.base_version_id) throw new Error("Start a new draft to change the base version.");
            await exec.runCmd(`UPDATE leave_policy_draft SET revision=revision+1, effective_from=?, policy=?, resolutions=?,
                simulation=NULL, updated_at=? WHERE org_id=? AND draft_id=?`,
                [effective_from, JSON.stringify(policy), resolutions, _now(), org_id, id]);
        } else {
            await exec.runCmd(`INSERT INTO leave_policy_draft (draft_id, org_id, author_person_id, base_version_id, revision,
                effective_from, policy, resolutions, updated_at) VALUES (?,?,?,?,1,?,?,?,?)`,
                [id, org_id, actor_person_id, base_version_id, effective_from, JSON.stringify(policy), resolutions, _now()]);
        }
        return {draft: await _readAsync(exec, actor, id, draft_id ? revision+1 : 1)};
    });
}

const _spec = (actor, source) => ({...actor, policy: source.policy, effective_from: source.effective_from,
    base_version_id: source.base_version_id ?? null, resolutions: _choices(source.resolutions)});

async function _validateAsync(spec, final) {
    await _requireHR(spec, spec.policy?.scope);
    validator.validate(spec.policy, spec.effective_from, spec.resolutions, final);
    return leave.validatePolicyAsync(spec);
}

async function _dryRunAsync(actor, request, draft) {
    _checkOwner(draft);
    const spec = _spec(actor, {...draft, resolutions: request.resolutions ?? draft.resolutions});
    await _validateAsync(spec, true);
    return db.runInTransactionAsync(async exec => {
        await _readAsync(exec, actor, draft.draft_id, draft.revision);
        await validator.validateDatesAsync(spec, exec);
        const simulation = await leave.simulatePolicyAsync(spec, exec);
        await exec.runCmd(`UPDATE leave_policy_draft SET revision=revision+1, resolutions=?, simulation=?, updated_at=?
            WHERE org_id=? AND draft_id=?`, [JSON.stringify(spec.resolutions), JSON.stringify(simulation), _now(),
            actor.org_id, draft.draft_id]);
        return {draft: _forEditor({...draft, revision: draft.revision+1, resolutions: spec.resolutions, simulation})};
    });
}

async function _checkSessionAsync(exec, actor, session_id) {
    const [login] = await exec.getQuery(
        `SELECT signed_in_at FROM session WHERE org_id=? AND person_id=? AND session_id=? AND revoked_at IS NULL`,
        [actor.org_id, actor.actor_person_id, session_id || ""]);
    if (!login || login.signed_in_at < _now()-FRESH_LOGIN_SECONDS || login.signed_in_at > _now())
        throw new Error("Publishing needs a recent sign-in. Sign out, sign in again and reopen this saved draft within 10 minutes.");
}

// Published versions are immutable. The pointer is checked again inside the
// publication transaction, so an intervening publish invalidates this diff.
async function _diffAsync({org_id, base_version_id, policy, resolutions}) {
    const [base] = base_version_id ? await db.getQueryOrThrow(
        "SELECT policy, resolutions FROM leave_policy_version WHERE org_id=? AND policy_version_id=?",
        [org_id, base_version_id]) : [];
    const original = JSON.parse(base?.policy || "{}");
    const fields = (value, choices) => ({...Object.fromEntries((value.leave_types || []).map(t => [t.code, t])),
        "calendar.holidays": [...(value.holidays || [])].sort(),
        "approval.escalation": value.escalation_after_days, "conflict.choices": choices});
    const before = fields(original, Object.fromEntries(Object.entries(JSON.parse(base?.resolutions || "{}"))
        .map(([id, entry]) => [id, entry.choice])));
    const after = fields(policy, resolutions), diff = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
            diff.push({key, before: Object.hasOwn(before, key) ? before[key] ?? null : null,
                after: Object.hasOwn(after, key) ? after[key] ?? null : null});
    }
    return diff;
}

async function _publishAsync(actor, request, draft, author) {
    const simulation = draft.simulation;
    if (!simulation) throw new Error("Validate and run a dry run for this revision before publishing.");
    if (simulation.includes_author && draft.is_owner)
        throw new Error("This policy covers you. A second authorised HR reviewer must approve and publish it.");
    if (!simulation.includes_author) _checkOwner(draft);
    const reductions = simulation.reductions.length;
    if (reductions && request.confirm_reductions !== reductions)
        throw new Error("Confirm the number of reductions shown by this dry run.");
    const honoured = request.honour_request_ids ?? [];
    if (!Array.isArray(honoured) || honoured.length != simulation.conflicts.length ||
        !simulation.conflicts.every(c => honoured.includes(c.leave_request_id)))
        throw new Error("Review and honour each conflicting request before publishing.");
    const spec = _spec(actor, draft);
    await _validateAsync(spec, true);
    // All guards are repeated on the same transaction as moving the pointer.
    // The reviewer cannot replace the author's snapshot or supply a policy.
    const {version} = await leave.publishPolicyAsync({...spec, step_up_verified: true, dry_run: true,
        audit_detail: {author, diff: await _diffAsync(spec), base_version_id: draft.base_version_id, draft_revision: draft.revision,
            approval_by: actor.actor_person_id, employees: simulation.people_count, pending: simulation.pending_count,
            approved: simulation.approved_count,
            reductions, increases: simulation.increases.length, lost_eligibility: simulation.lost_eligibility.length,
            honoured_request_ids: honoured, simulation_fingerprint: simulation.fingerprint},
        beforePublish: async (exec, version) => {
            await _checkSessionAsync(exec, actor, request.session_id);
            await _readAsync(exec, actor, draft.draft_id, draft.revision);
            for (const person_id of new Set([actor.actor_person_id, author])) {
                const grants = await permissions.activeGrantsAsync(actor.org_id, person_id, {capability: PUBLISH}, exec);
                const [employment] = await exec.getQuery(
                    `SELECT status FROM employment WHERE org_id=? AND person_id=? AND valid_from<=?
                     AND (valid_to IS NULL OR valid_to>?) ORDER BY valid_from DESC LIMIT 1`,
                    [actor.org_id, person_id, _today(), _today()]);
                if (!_isActive(employment) || !_isEditor(grants, draft.policy.scope))
                    throw new Error("Both the author and publisher must still have HR access to this scope.");
            }
            await validator.validateDatesAsync(spec, exec);
            const current = await leave.simulatePolicyAsync({...spec, actor_person_id: author}, exec);
            if (!simulation.fingerprint || current.fingerprint !== simulation.fingerprint ||
                current.includes_author !== simulation.includes_author)
                throw new Error("Employee or leave records changed. The author must repeat the dry run.");
            version.created_by = author;
            await exec.runCmd("DELETE FROM leave_policy_draft WHERE org_id=? AND draft_id=?", [actor.org_id, draft.draft_id]);
        }});
    return {version: {policy_version_id: version.policy_version_id, version: version.version,
        effective_from: version.effective_from}};
}

exports.handleAsync = async function(org_id, actor_person_id, request) {
    const actor = {org_id, actor_person_id};
    if (!_isActive(await spine.employmentAsOfAsync(org_id, actor_person_id)))
        throw new Error("A current employment is required.");
    if (request.op == "list") return _listAsync(actor);
    if (request.op == "save") return _saveAsync(actor, request);
    if (request.op == "validate") {
        const spec = _spec(actor, request);
        const review = await _validateAsync(spec, false);
        await db.runInTransactionAsync(exec => validator.validateDatesAsync(spec, exec));
        return {conflicts: review};
    }
    if (!["dry_run", "publish", "discard"].includes(request.op) || !request.draft_id || !Number.isInteger(request.revision))
        throw new Error("Select a saved draft and its current revision.");
    const [row] = await db.getQueryOrThrow(DRAFTS + " AND d.draft_id=?", [org_id, request.draft_id]);
    if (!row || row.revision !== request.revision) throw new Error("Reopen the latest draft to continue.");
    const draft = _draft(row, actor_person_id);
    await _requireHR(actor, draft.policy.scope);
    if (request.op == "publish") return _publishAsync(actor, request, draft, row.author_person_id);
    _checkOwner(draft);
    if (request.op == "dry_run") return _dryRunAsync(actor, request, draft);
    await db.runInTransactionAsync(async exec => {
        await _readAsync(exec, actor, draft.draft_id, draft.revision);
        await exec.runCmd("DELETE FROM leave_policy_draft WHERE org_id=? AND draft_id=?", [org_id, draft.draft_id]);
    });
    return {};
};

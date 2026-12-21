/**
 * J2 policy dry run. Called on the publishing transaction's executor, with the
 * same version selector, balance projection and request evaluator as My leave.
 * (C) 2026 TekMonks. All rights reserved.
 */
const crypto = require("node:crypto");

const _eligible = (type, employment) => Boolean(type &&
    (!type.eligibility?.states?.length || type.eligibility.states.includes(employment.status)));
const _typeMap = policy => new Map((policy?.leave_types || []).map(type => [type.code, type]));
const _date = epoch => new Date(epoch*1000).toISOString().slice(0, 10);

// Object keys are not significant. Preserve array order (e.g. approval steps)
// and order all database inputs explicitly to make a repeatable review token.
function _stable(key, value) {
    if (value && typeof value == "object" && !Array.isArray(value))
        return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
    return value;
}

exports.simulateAsync = async function(spec, exec, engine) {
    const {org_id, actor_person_id, policy, effective_from} = spec;
    const result = {people_count: 0, pending_count: 0, approved_count: 0,
        increases: [], reductions: [], lost_eligibility: [], conflicts: [], includes_author: false};
    const proposed = {version: "draft", policy: JSON.stringify(policy), scope: JSON.stringify(policy.scope), effective_from};
    const versions = await engine.versions(org_id, policy.scope.jurisdiction, effective_from, exec.getQuery);
    const employees = await exec.getQuery(
        `SELECT e.person_id, p.display_name, e.employment_id, e.jurisdiction, e.contract_type, e.status,
            e.manager_person_id, e.valid_from, e.valid_to
         FROM employment e JOIN person p ON p.person_id=e.person_id
         WHERE e.org_id=? AND e.jurisdiction=? AND p.pseudonymised_at IS NULL
            AND e.status IN ('active','probation','notice') AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
         ORDER BY e.person_id, e.valid_from DESC`, [org_id, policy.scope.jurisdiction, effective_from, effective_from]);
    const people = [];
    for (const employee of employees) {
        if (!engine.covers(policy.scope, employee)) continue;
        if (employee.person_id == actor_person_id) result.includes_author = true;
        // A scoped override continues to protect its own population when a
        // broader policy is edited.
        if (engine.selectVersion([proposed, ...versions], employee).version != proposed) continue;
        const {version} = engine.selectVersion(versions, employee);
        people.push({...employee, version_id: version?.policy_version_id || null});
    }
    result.people_count = people.length;
    const scope = [org_id, JSON.stringify(people.map(p => p.person_id))];
    const scoped = "org_id=? AND person_id IN (SELECT value FROM json_each(?))";
    const requests = await exec.getQuery(
        `SELECT person_id, leave_request_id, policy_version_id, leave_type, from_date, to_date,
            days_requested, days_deducted, status, notice_days, evaluation, submitted_at, approval_step,
            approval_exceptions, decided_at, json_extract(fields, '$.proof') IS NOT NULL OR
            json_extract(fields, '$.medical_certificate') IS NOT NULL AS has_proof
         FROM leave_request WHERE ${scoped} AND status IN ('pending','approved')
         ORDER BY person_id, from_date, leave_request_id`, scope);
    const shifts = await exec.getQuery(
        `SELECT person_id, days, valid_from, valid_to FROM working_window WHERE ${scoped}
         ORDER BY person_id, valid_from, window_id`, scope);
    const grants = await exec.getQuery(
        `SELECT person_id, leave_type, cutover_date, days FROM opening_balance_entry WHERE ${scoped}
         ORDER BY person_id, leave_type, cutover_date, opening_balance_id`, scope);
    const ledger = await exec.getQuery(
        `SELECT person_id, leave_type, days, kind, entry_date, source_request_id FROM leave_ledger_entry
         WHERE ${scoped} ORDER BY person_id, entry_date, leave_ledger_entry_id`, scope);

    const afterTypes = _typeMap(policy);
    const firstApproved = [effective_from, new Date().toISOString().slice(0, 10)].sort().pop();
    for (const person of people) {
        const {person_id, display_name} = person;
        const version = versions.find(v => v.policy_version_id == person.version_id);
        const beforeTypes = _typeMap(version && JSON.parse(version.policy));
        const project = async (code, candidate, exclude) => {
            const type = (candidate ? afterTypes : beforeTypes).get(code);
            if (!_eligible(type, person)) return {available: 0, requestable: 0};
            return engine.balance({org_id, person_id, leave_type: code, asOf: effective_from, preview: true},
                candidate ? proposed : version, exec, exclude);
        };
        for (const code of new Set([...beforeTypes.keys(), ...afterTypes.keys()])) {
            const details = {person_id, display_name, leave_type: code};
            if (_eligible(beforeTypes.get(code), person) && !_eligible(afterTypes.get(code), person))
                result.lost_eligibility.push(details);
            let before = (await project(code, false)).available;
            let after = (await project(code, true)).available;
            // An annual entitlement is not a ceiling on a multi-year ledger.
            // Show the allowance separately when no funded balance changed.
            if (before == after) {
                before = _eligible(beforeTypes.get(code), person) ? beforeTypes.get(code).quantum?.annual_days ?? 0 : 0;
                after = _eligible(afterTypes.get(code), person) ? afterTypes.get(code).quantum?.annual_days ?? 0 : 0;
                details.basis = "annual_entitlement";
            }
            if (before != after) result[before > after ? "reductions" : "increases"].push({...details, before, after});
        }

        const windows = shifts.filter(s => s.person_id == person_id);
        for (const row of requests) {
            if (row.person_id != person_id || (row.status == "approved" && row.from_date < firstApproved)) continue;
            result[row.status == "pending" ? "pending_count" : "approved_count"]++;
            const {leave_request_id, leave_type, from_date, to_date, status} = row;
            const original = JSON.parse(row.evaluation || "{}");
            const evaluated = await engine.evaluate({org_id, person_id, leave_type, from_date, to_date,
                asOf: effective_from, shifts: windows, duration: original.duration || "full", notice_days: row.notice_days ?? 0},
                exec, {employment: person, version: proposed, exclude: leave_request_id,
                    submitted_date: row.submitted_at ? _date(row.submitted_at) : from_date,
                    balanceFor: code => project(code, true, leave_request_id)});
            const reason = _conflict(evaluated, row, original, afterTypes.get(leave_type));
            if (reason) result.conflicts.push({leave_request_id, display_name, leave_type, from_date, to_date, status, reason});
        }
    }

    // Include material inputs even when a change happens to net to the same
    // counts. Private notes and proof documents are not part of the review.
    result.fingerprint = crypto.createHash("sha256").update(JSON.stringify({
        org_id, actor_person_id, policy, effective_from, choices: engine.choices,
        people, requests, shifts, grants, ledger, result
    }, _stable)).digest("hex");
    return result;
};

function _conflict(evaluation, row, original, type) {
    if (!evaluation.allowed) return evaluation.reason.replace(/Policy vdraft/gi, "Proposed policy");
    if (row.days_deducted != null && evaluation.days_deducted > row.days_deducted)
        return `The proposed rule deducts ${evaluation.days_deducted} days instead of ${row.days_deducted}.`;
    if (evaluation.proof_required && !original.proof_required && !row.has_proof)
        return "The proposed policy requires proof for this request.";
    const required = Math.max(type.notice?.floor_days || 0, (type.notice?.multiplier || 0)*evaluation.days_deducted);
    if ((row.notice_days ?? 0) < required && !JSON.parse(row.approval_exceptions || "[]").includes("short_notice") &&
        (!type.notice?.short_notice_approvable || !original.warnings?.some(w => w.rule == "notice")))
        return `The proposed rule requires ${required} days' notice.`;
    return null;
}

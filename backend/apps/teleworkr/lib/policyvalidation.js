/**
 * J2 checks for new policies. These checks run alongside leave.validatePolicyAsync
 * (schema and conflict catalogue), never when reading a historical version.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const conflicts = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policy_conflicts.js`);

const STATES = ["active", "probation", "notice"];
const ROUTE = ["manager", "hr", "manager_or_hr", "management_review", "hr_informed"];
const WINDOWS = conflicts.CONFLICTS.find(c => c.id == "clubbing_window").choices;
const _object = value => !!value && typeof value == "object" && !Array.isArray(value);
const _text = value => typeof value == "string" && value.trim().length && value == value.trim();
const _states = list => list?.length ? list : STATES;
const _intersect = (a, b) => a.some(state => b.includes(state));
const _subset = (a, b) => (!b.contract_type || b.contract_type == a.contract_type) &&
    _states(a.status).every(state => _states(b.status).includes(state));

function _keys(record, allowed, label) {
    if (!_object(record)) throw new Error(`Enter a valid ${label}.`);
    for (const key of Object.keys(record))
        if (!allowed.includes(key)) throw new Error(`Unsupported ${label} field “${key}”.`);
}

function _number(value, label, minimum=0, whole=false) {
    if (!Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER || value < minimum || (whole && !Number.isInteger(value)))
        throw new Error(`${label} must be a ${whole ? "whole " : ""}number of at least ${minimum}.`);
}

function _list(list, label, allowed) {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some(v => !_text(v)) || new Set(list).size != list.length)
        throw new Error(`${label} must be a list with no duplicates or empty entries.`);
    if (allowed && list.some(v => !allowed.includes(v)))
        throw new Error(`${label} must use only ${allowed.join(", ")}.`);
    return list;
}

const _calendarDate = date => typeof date == "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) == date;

exports.validateHolidays = function(holidays) {
    if (!_list(holidays, "Public holidays").every(_calendarDate))
        throw new Error("Enter each public holiday as a valid YYYY-MM-DD date.");
}

function _scopeAndDate(scope, date) {
    _keys(scope, ["jurisdiction", "contract_type", "status"], "policy scope");
    if (!_text(scope.jurisdiction) || scope.jurisdiction.includes("|")) throw new Error("Enter a valid jurisdiction.");
    if (scope.contract_type != null && (!_text(scope.contract_type) || scope.contract_type.includes("|")))
        throw new Error("Enter a valid contract type or leave it blank for all contracts.");
    _list(scope.status, "Employment status", STATES);
    if (!_calendarDate(date))
        throw new Error("Enter an effective date in YYYY-MM-DD format.");
}

function _checkType(type, scope, types, effectiveFrom) {
    const {code, quantum, accrual, notice, max_per_period, carry_forward, expiry, clubbing, backdating} = type;
    const check = (valid, message) => {if (!valid) throw new Error(`${code} — ${message}`);};
    for (const key of ["quantum", "accrual", "notice", "eligibility", "max_per_period", "carry_forward",
        "expiry", "clubbing", "backdating"])
        if (type[key] !== undefined) check(_object(type[key]), `Check the ${key.replaceAll("_", " ")} settings.`);
    check(_text(type.label), "Enter the leave type name.");
    for (const flag of [type.allow_half_days, accrual?.pro_rata, notice?.short_notice_approvable])
        check(flag === undefined || typeof flag == "boolean", "Half days, pro rata and notice exceptions must be yes or no.");
    const eligible = _list(type.eligibility?.states, `${code} eligibility`, STATES);
    check(_intersect(_states(eligible), _states(scope.status)), "No eligible employment status is in the policy scope.");

    const route = _list(type.approval_route, `${code} approval steps`, ROUTE);
    check(route.some(step => step != "hr_informed"), "Choose at least one approver. Notifying HR is not an approval.");
    check(!route.includes("hr_informed") || route.at(-1) == "hr_informed", "Notify HR after the approval steps.");
    check(!route.includes("manager_or_hr") || (!route.includes("manager") && !route.includes("hr")),
        "Choose either manager or HR, or list them as separate steps.");

    if (quantum) _number(quantum.annual_days, `${code} annual entitlement`);
    if (accrual) {
        _number(accrual.per_month, `${code} monthly accrual`);
        check(accrual.from === undefined || accrual.from === "employment", "Accrual starts with employment.");
        check(!quantum || accrual.per_month * 12 <= quantum.annual_days + 1e-9,
            "Twelve monthly credits exceed the annual entitlement.");
        check(accrual.per_month || (!accrual.pro_rata && !accrual.freezes_on?.length),
            "Proration and freezing require a positive monthly accrual.");
    }
    if (carry_forward) {
        _number(carry_forward.cap_days, `${code} carry-forward cap`);
        check(quantum && carry_forward.cap_days <= quantum.annual_days,
            "The carry-forward cap must not exceed the annual entitlement. Set the entitlement first.");
    }
    if (expiry) {
        _number(expiry.months, `${code} expiry in months`, 1, true);
        const firstExpiry = new Date(effectiveFrom);
        check(firstExpiry.setUTCMonth(firstExpiry.getUTCMonth() + expiry.months) <= Date.parse("9999-12-31"),
            "Enter an expiry within the supported calendar range.");
        check(quantum || accrual, "Expiry requires a leave balance.");
    }
    if (notice?.multiplier !== undefined) _number(notice.multiplier, `${code} notice multiplier`);
    if (notice?.floor_days !== undefined) _number(notice.floor_days, `${code} minimum notice`, 0, true);
    if (type.lifetime_max !== undefined) _number(type.lifetime_max, `${code} lifetime limit`, 1, true);
    if (type.proof_after_consecutive_days !== undefined)
        _number(type.proof_after_consecutive_days, `${code} consecutive days for proof`, 1, true);

    function checkDays(value, name) {
        _number(value, `${code} ${name}`, type.allow_half_days ? 0.5 : 1);
        check(Number.isInteger(value * (type.allow_half_days ? 2 : 1)),
            `Enter ${name} in ${type.allow_half_days ? "half-day" : "whole-day"} increments.`);
    }
    if (type.max_per_request !== undefined) checkDays(type.max_per_request, "request limit");
    if (max_per_period) {
        check(["quarter", "year"].includes(max_per_period.period), "Choose a quarter or year for the period limit.");
        checkDays(max_per_period.days, "period limit");
        check(type.max_per_request === undefined || type.max_per_request <= max_per_period.days,
            "The request limit exceeds the period limit.");
    }
    if (clubbing) {
        check(["never", "always", "exempt_first"].includes(clubbing.mode), "Choose how to count non-working days.");
        if (clubbing.mode == "exempt_first") check(WINDOWS.includes(clubbing.window), "Choose a clubbing window for the first exemption.");
        else check(clubbing.window === undefined, "Only the first-exemption rule uses a clubbing window.");
    }
    if (backdating) {
        _number(backdating.allowed_days, `${code} backdating allowance`, 0, true);
        const refs = _list(backdating.for_types, `${code} backdating types`);
        check(backdating.allowed_days ? refs.length == 1 && refs[0] == code : !refs.length,
            "Apply a positive backdating allowance to this type alone. Set other types separately.");
    }
    for (const [key, refs] of [["combine", type.combinable_with], ["exhaust", type.requires_exhausted],
        ["freeze accrual during", accrual?.freezes_on]]) {
        for (const ref of _list(refs, `${code} types to ${key}`)) {
            const target = types.get(ref);
            check(target && ref != code, `Choose a different, defined leave type to ${key}. Check ${ref}.`);
            if (key == "exhaust") check(target.quantum || target.accrual, `${ref} has no balance to exhaust.`);
            if (key == "combine") check(Array.isArray(target.combinable_with) && target.combinable_with.includes(code),
                `Allow the combination with ${ref} in both types or remove it from both.`);
        }
    }
}

function _checkOrder(types) {
    const visiting = new Set(), resolved = new Set();
    function visit(code) {
        if (resolved.has(code)) return;
        if (visiting.has(code)) throw new Error(`${code} has a circular requirement to exhaust other balances first.`);
        visiting.add(code);
        for (const ref of types.get(code).requires_exhausted || []) visit(ref);
        visiting.delete(code);
        resolved.add(code);
    }
    for (const code of types.keys()) visit(code);
}

exports.validate = function(policy, effective_from, resolutions={}, final=false) {
    _keys(policy, ["scope", "leave_types", "escalation_after_days", "holidays"], "leave policy");
    _scopeAndDate(policy.scope, effective_from);
    exports.validateHolidays(policy.holidays);
    if (policy.escalation_after_days !== undefined)
        _number(policy.escalation_after_days, "Days until escalation", 1, true);
    if (!Array.isArray(policy.leave_types) || !policy.leave_types.length) throw new Error("Add at least one leave type.");
    const types = new Map(), codes = new Set();
    for (const type of policy.leave_types) {
        if (!_object(type) || !_text(type.code) || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(type.code))
            throw new Error("Enter a leave code beginning with a letter. Use letters, numbers, hyphens or underscores.");
        if (codes.has(type.code.toUpperCase())) throw new Error(`Leave code ${type.code} appears more than once.`);
        types.set(type.code, type);
        codes.add(type.code.toUpperCase());
    }
    for (const type of types.values()) _checkType(type, policy.scope, types, effective_from);
    // A version stores one choice for this conflict, so a mix of different
    // exemption windows cannot be resolved at the review step.
    const windows = policy.leave_types.filter(t => t.clubbing?.mode == "exempt_first").map(t => t.clubbing.window);
    if (new Set(windows).size > 1) throw new Error("Choose the same clubbing window for all first-exemption rules.");
    _checkOrder(types);
    if (!_object(resolutions)) throw new Error("Check the policy conflict choices.");
    if (!final) return;
    const chosen = conflicts.resolveForPolicy(policy, resolutions);
    for (const type of types.values()) {
        if (resolutions.leave_during_probation == "no_leave_during_probation" &&
            _states(policy.scope.status).includes("probation") && _states(type.eligibility?.states).includes("probation"))
            throw new Error(`${type.code} allows probation leave. Exclude probation or change the conflict choice.`);
        const days = type.backdating?.allowed_days;
        if (days && chosen.backdating_exception?.choice == "2d_snl_only" && (days > 2 || type.code != "SNL"))
            throw new Error(`${type.code} backdating conflicts with the two-day short-notice exception. Review the backdating choice.`);
    }
}

// The same scope advances one version at a time, allowing a corrected
// revision on the same date. A strict subset can override a broader scope.
// A partial intersection gives neither rule precedence and is ambiguous.
exports.validateDatesAsync = async function({org_id, policy, effective_from, base_version_id}, exec) {
    const scope = policy?.scope;
    _scopeAndDate(scope, effective_from);
    const query = exec ? exec.getQuery : db.getQueryOrThrow;
    const rows = await query(
        `SELECT p.scope_key, v.policy_version_id, v.effective_from, v.scope FROM leave_policy_pointer p
            JOIN leave_policy_version v ON v.org_id=p.org_id AND v.policy_version_id=p.policy_version_id
            WHERE p.org_id=?`, [org_id]);
    const key = [scope.jurisdiction, scope.contract_type || "", (scope.status || []).slice().sort().join("+")].join("|");
    const current = rows.find(row => row.scope_key == key);
    if ((current?.policy_version_id ?? null) !== (base_version_id ?? null))
        throw new Error("This scope has changed. Reopen the latest version before publishing.");
    if (current && effective_from < current.effective_from)
        throw new Error(`Use an effective date on or after ${current.effective_from}, the latest version in this scope.`);
    for (const row of rows) {
        if (row == current) continue;
        const other = JSON.parse(row.scope);
        if (scope.jurisdiction != other.jurisdiction ||
            (scope.contract_type && other.contract_type && scope.contract_type != other.contract_type) ||
            !_intersect(_states(scope.status), _states(other.status))) continue;
        if (_subset(scope, other) == _subset(other, scope))
            throw new Error("This scope overlaps another published policy. Use distinct scopes or make one a strict subset of the other.");
    }
}

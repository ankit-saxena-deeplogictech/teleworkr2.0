/**
 * J1/J3 — the leave system of record.
 *
 * The policy is a versioned, effective-dated record with a published pointer.
 * Versions are immutable — supersession moves the pointer and never rewrites
 * what was published — and every evaluated record pins the version that
 * produced it, so a republished policy cannot silently re-evaluate the past.
 *
 * Balance is a projection over the append-only ledger under the policy version
 * in force on that date, plus the imported opening assertions (B6). Nothing
 * here stores a balance. Accruals are materialised as ledger rows, idempotently,
 * stamped with their policy version; expiry excludes units per their own clock.
 *
 * One evaluator answers every leave question. Screens ask; they never decide.
 * The primitives are the schema: anything the policy document contains that the
 * schema cannot express fails loudly at publish time, rather than becoming an
 * exception in a controller (J1 note 8).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const policyconflicts = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policy_conflicts.js`);
const simulation = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policysimulation.js`);
const events = require(`${TELEWORKR_CONSTANTS.LIBDIR}/events.js`);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EXPIRING_WINDOW_DAYS = 10;
const REQUEST_STATUS = Object.freeze({DRAFT: "draft", PENDING: "pending", APPROVED: "approved",
    DECLINED: "declined", CANCELLED: "cancelled"});
const DAY_MS = 86400000;

// The primitives are the schema. Unknown keys fail publish loudly (J1 note 8).
const KNOWN_TYPE_KEYS = Object.freeze(["code", "label", "allow_half_days", "quantum", "accrual",
    "eligibility", "notice", "max_per_request", "max_per_period", "carry_forward", "expiry",
    "clubbing", "approval_route", "combinable_with", "lifetime_max", "requires_exhausted",
    "proof_after_consecutive_days", "backdating"]);
const KNOWN_NESTED = Object.freeze({
    quantum: ["annual_days"], accrual: ["per_month", "pro_rata", "from", "freezes_on"],
    eligibility: ["states"], notice: ["multiplier", "floor_days", "short_notice_approvable"],
    max_per_period: ["days", "period"], carry_forward: ["cap_days"],
    expiry: ["months"], clubbing: ["mode", "window"], backdating: ["allowed_days", "for_types"]
});

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);
const _assertISODate = (date, label="date") => {
    const epoch = typeof date == "string" && ISO_DATE.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
    if (!Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) != date) throw new Error(
        `${label} must be an ISO calendar date (YYYY-MM-DD), got ${JSON.stringify(date)}.`);
    return date;
}

// ---------------------------------------------------------------------------
// publishing — versioned record, published pointer
// ---------------------------------------------------------------------------

/** Only include published scopes that this editor can manage. */
exports.editablePoliciesAsync = async function(org_id, actor_person_id) {
    const access = {org_id, actor_person_id, capability: "leave_policy.publish"};
    const decision = await permissions.checkAsync(access);
    // A jurisdiction grant needs a specific target, supplied for each row below.
    if (!decision.allowed && decision.outcome != permissions.OUTCOMES.SCOPE_UNRESOLVABLE)
        throw Object.assign(new Error(decision.reason), {decision});

    const rows = await dblayer.getQueryOrThrow(
        `SELECT v.policy_version_id, v.version, v.effective_from, v.scope, v.policy, v.resolutions
         FROM leave_policy_pointer p JOIN leave_policy_version v
           ON v.org_id=p.org_id AND v.policy_version_id=p.policy_version_id
         WHERE p.org_id=? ORDER BY v.version DESC`, [org_id]);
    const versions = [];
    for (const row of rows) {
        const scope = JSON.parse(row.scope);
        const permission = await permissions.checkAsync({...access, context: {target: scope}});
        if (permission.allowed) versions.push({...row, scope, policy: JSON.parse(row.policy),
            resolutions: JSON.parse(row.resolutions || "{}")});
    }
    return versions;
}

function _reviewPolicy(policy, effectiveFrom) {
    _validatePolicy(policy);
    _assertISODate(effectiveFrom, "effective_from");
    return policyconflicts.detect(policy).map(({id, title, why, class: cls, choices, default: def}) =>
        ({id, title, why, class: cls, choices, default_reading: def || null}));
}

/** Review only. Publication revalidates the draft and requires the selected resolutions. */
exports.validatePolicyAsync = async function(request) {
    await permissions.requireAsync({org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "leave_policy.publish", context: {target: request.policy?.scope}});
    return _reviewPolicy(request.policy, request.effective_from);
}

/**
 * Publishes a policy version. Validated first — anything the schema cannot
 * express fails here, loudly — then written as a new immutable version and made
 * the published pointer for its scope, superseding whatever it pointed at.
 * Runs through the H4 wrapper: leave_policy.publish is always audited, so the
 * publish and its audit entry commit together.
 *
 * @param {object} request {org_id, actor_person_id, step_up_verified, scope,
 *      effective_from, policy, resolutions, dry_run, base_version_id}
 * @returns {object} {version, superseded, conflicts, resolutions}
 */
exports.publishPolicyAsync = async function(request) {
    const scope = request.scope || request.policy?.scope || {};
    const policy = request.policy;
    const conflicts = _reviewPolicy(policy, request.effective_from);
    const scopeKey = _scopeKey(scope);
    const resolutions = policyconflicts.resolveForPolicy(policy, request.resolutions, request.actor_person_id);

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "leave_policy.publish", context: {target: scope}, step_up_verified: request.step_up_verified,
        audit: {action: "leave_policy.published", object_type: "leave_policy",
            object_ref: scopeKey, detail: {...request.audit_detail, scope, effective_from: request.effective_from,
                leave_types: policy.leave_types.map(type => type.code), dry_run: request.dry_run === true}},
        action: async exec => {
            const current = await exec.getQuery(
                "SELECT * FROM leave_policy_pointer WHERE org_id=? AND scope_key=?", [request.org_id, scopeKey]);
            // Editors send null for a new scope. Older API callers omit the version.
            if (request.base_version_id !== undefined && request.base_version_id !== (current[0]?.policy_version_id ?? null))
                throw new Error("A policy has already been published for this scope. Reopen Leave policy to review the latest version.");
            const versions = await exec.getQuery(
                "SELECT MAX(version) AS max FROM leave_policy_version WHERE org_id=?", [request.org_id]);
            const version = {policy_version_id: serverutils.generateUUID(false), org_id: request.org_id,
                version: (versions[0].max || 0) + 1, scope: JSON.stringify(scope),
                status: "published", effective_from: request.effective_from,
                policy: JSON.stringify(policy), resolutions: JSON.stringify(resolutions),
                published_at: _now(),
                published_by: request.actor_person_id, created_at: _now(), created_by: request.actor_person_id};

            // Trusted draft workflow only. Recheck the simulation against the
            // same snapshot that will publish this version and its audit row.
            await request.beforePublish?.(exec, version);
            await exec.runCmd(`INSERT INTO leave_policy_version (policy_version_id, org_id, version,
                scope, status, effective_from, policy, resolutions, published_at, published_by, created_at, created_by)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [version.policy_version_id, version.org_id, version.version, version.scope,
                    version.status, version.effective_from, version.policy, version.resolutions,
                    version.published_at, version.published_by, version.created_at, version.created_by]);
            if (current.length) await exec.runCmd(
                "UPDATE leave_policy_version SET status='superseded' WHERE policy_version_id=?",
                [current[0].policy_version_id]);
            await exec.runCmd(
                `INSERT INTO leave_policy_pointer (org_id, scope_key, policy_version_id, updated_at)
                    VALUES (?,?,?,?)
                    ON CONFLICT (org_id, scope_key) DO UPDATE SET policy_version_id=excluded.policy_version_id,
                        updated_at=excluded.updated_at`,
                [request.org_id, scopeKey, version.policy_version_id, _now()]);

            LOG.info(`Published leave policy v${version.version} for ${scopeKey} in ${request.org_id}.`);
            return {version, superseded: current.length ? current[0].policy_version_id : null, conflicts, resolutions};
        }});
}

/**
 * The J8 screen: all seven conflicts with, for the given policy version, which
 * were detected, what was resolved and whether it was explicit or a default.
 * @returns {array} Conflict rows with detection and resolution state
 */
exports.policyConflictsAsync = async function(org_id, policy_version_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_policy_version WHERE org_id=? AND policy_version_id=?",
        [org_id, policy_version_id]);
    if (!rows.length) throw new Error(`No policy version ${policy_version_id}.`);
    const version = rows[0];
    const policy = JSON.parse(version.policy);
    const detected = policyconflicts.detect(policy);
    const stored = JSON.parse(version.resolutions || "{}");
    return policyconflicts.CONFLICTS.map(conflict => ({
        id: conflict.id, title: conflict.title, why: conflict.why, class: conflict.class,
        choices: conflict.choices, default_reading: conflict.default || null,
        detected: detected.some(entry => entry.id == conflict.id),
        resolution: stored[conflict.id]?.choice || null,
        source: stored[conflict.id]?.source || null,
        decided_by: stored[conflict.id]?.decided_by || null,
        decided_at: stored[conflict.id]?.decided_at || null}));
}

/** The structural validator. Unknown keys and contradictory primitives fail loudly here. */
function _validatePolicy(policy) {
    if (!policy || !Array.isArray(policy.leave_types) || !policy.leave_types.length)
        throw new Error("A policy needs its leave types.");
    require(`${TELEWORKR_CONSTANTS.LIBDIR}/policyvalidation.js`).validateHolidays(policy.holidays);
    const codes = new Set();
    for (const type of policy.leave_types) {
        if (!type.code || codes.has(type.code)) throw new Error(
            `Every leave type needs a unique code; duplicate or missing: ${JSON.stringify(type.code)}.`);
        codes.add(type.code);
    }
    for (const type of policy.leave_types) {
        for (const key of Object.keys(type)) if (!KNOWN_TYPE_KEYS.includes(key)) throw new Error(
            `Leave type ${type.code} declares ${key}, which the policy schema cannot express. Publish is blocked rather than silently ignoring it (J1).`);
        for (const [group, allowed] of Object.entries(KNOWN_NESTED)) {
            if (!type[group] || typeof type[group] != "object") continue;
            for (const key of Object.keys(type[group])) if (!allowed.includes(key)) throw new Error(
                `Leave type ${type.code}: ${group}.${key} is not expressible in the schema. Publish is blocked.`);
        }
        if (!Array.isArray(type.approval_route) || !type.approval_route.length) throw new Error(
            `Leave type ${type.code} needs an approval route (J2 validator).`);
        if (type.clubbing?.mode == "exempt_first" && !type.clubbing.window) throw new Error(
            `Leave type ${type.code}: clubbing "exempt first, then counted" needs a window — the document does not specify one, so publish stays blocked (J2).`);
        if (type.notice && ((type.notice.multiplier ?? 0) < 0 || (type.notice.floor_days ?? 0) < 0))
            throw new Error(`Leave type ${type.code}: notice values cannot be negative.`);
        if (type.max_per_request !== undefined && !(type.max_per_request > 0)) throw new Error(
            `Leave type ${type.code}: max_per_request must be positive.`);
        for (const reference of [...(type.combinable_with||[]), ...(type.requires_exhausted||[])])
            if (!codes.has(reference)) throw new Error(
                `Leave type ${type.code} references ${reference}, which is not a declared type (J2 validator).`);
    }
    if (!policy.scope?.jurisdiction) throw new Error("A policy needs a scope with a jurisdiction.");
    if (policy.escalation_after_days !== undefined && !(policy.escalation_after_days > 0))
        throw new Error("escalation_after_days must be a positive number of days (J5).");
    return policy;
}

function _scopeKey(scope) {
    return [scope.jurisdiction, scope.contract_type || null,
        (scope.status||[]).slice().sort().join("+")].join("|");
}

/**
 * The publication pointer is the most recent edit and may be scheduled.
 * An earlier version still governs dates before the replacement takes effect.
 * @returns The version row, or null
 */
async function _policyForPersonAsync(org_id, person_id, asOf=_today()) {
    const employment = await spine.employmentAsOfAsync(org_id, person_id, asOf);
    return _policyForEmploymentAsync(org_id, employment, asOf, dblayer.getQueryOrThrow);
}

async function _policyForEmploymentAsync(org_id, employment, asOf, query) {
    if (!employment) return {employment: null, version: null};

    const rows = await _versionsAsync(org_id, employment.jurisdiction, asOf, query);
    return {employment, ..._selectVersion(rows, employment)};
}

function _versionsAsync(org_id, jurisdiction, asOf, query) {
    return query(
        `SELECT * FROM leave_policy_version WHERE org_id=? AND status IN ('published','superseded')
            AND effective_from<=? AND json_extract(scope,'$.jurisdiction')=?
            ORDER BY effective_from DESC, version DESC`, [org_id, asOf, jurisdiction]);
}

function _selectVersion(rows, employment) {
    // A narrower contract/status override wins. Within one scope take the
    // newest applicable date, then the last revision on that date.
    let version = null, best;
    for (const row of rows) {
        const scope = JSON.parse(row.scope);
        if (!_covers(scope, employment)) continue;
        if (!best || _narrower(scope, best)) {
            version = row;
            best = scope;
        }
    }
    return {version, scope_mismatch: rows.length > 0 && !version};
}

function _narrower(scope, other) {
    if (other.contract_type && other.contract_type != scope.contract_type) return false;
    const statuses = s => s.status?.length ? s.status : ["active","probation","notice"];
    const here = statuses(scope), there = statuses(other);
    return here.every(state => there.includes(state)) &&
        (here.length < there.length || Boolean(scope.contract_type && !other.contract_type));
}

function _covers(scope, employment) {
    return scope.jurisdiction == employment.jurisdiction &&
        (!scope.contract_type || scope.contract_type == employment.contract_type) &&
        (!scope.status?.length || scope.status.includes(employment.status));
}

/** @see _policyForPersonAsync — the policy version in force for a person on a date. */
exports.policyForPersonAsync = _policyForPersonAsync;

/** The draft workflow has already checked the author's access to this scope.
 * Use only its existing transaction for the review and the final recheck. */
exports.simulatePolicyAsync = async function(request, exec) {
    _reviewPolicy(request.policy, request.effective_from);
    const choices = policyconflicts.resolveForPolicy(request.policy, request.resolutions, request.actor_person_id);
    return simulation.simulateAsync(request, exec, {
        covers: _covers, versions: _versionsAsync, selectVersion: _selectVersion,
        evaluate: _evaluateAsync, balance: _balanceAsync,
        choices: Object.fromEntries(Object.entries(choices).map(([key, entry]) => [key, entry.choice]))
    });
}

// ---------------------------------------------------------------------------
// the evaluator — screens ask, they never decide
// ---------------------------------------------------------------------------

/**
 * The single decision point. Given a person, a date range and a leave type,
 * returns whether it is allowed, which rule decided, how many days deduct and
 * who approves — with the arithmetic shown line by line (J4).
 *
 * @param {object} request {org_id, person_id, leave_type, from_date, to_date,
 *      duration, notice_days, asOf}
 * @returns {object} The evaluation
 */
exports.evaluateAsync = async function(request) {
    const context = await _requestContextAsync(request);
    return dblayer.runInTransactionAsync(exec => _evaluateAsync(context, exec));
}

async function _requestContextAsync(request) {
    const {org_id, person_id, leave_type} = request;
    const from_date = _assertISODate(request.from_date, "from_date");
    const to_date = _assertISODate(request.to_date, "to_date");
    if (to_date < from_date) throw new Error("to_date must not be before from_date.");
    const asOf = _assertISODate(request.asOf ?? _today(), "asOf");
    const duration = request.duration === undefined ? "full" : request.duration;
    if (!["full", "am", "pm"].includes(duration)) throw new Error("Choose a full day, morning or afternoon.");
    // The employee API omits notice. Trusted callers can record an earlier
    // notice date, for example when entering a request already communicated.
    const notice_days = request.notice_days ?? Math.max(0, _daysBetween(_today(), from_date));
    if (!Number.isInteger(notice_days) || notice_days < 0) throw new Error("Notice must be a non-negative number of days.");
    const employment = await spine.employmentAsOfAsync(org_id, person_id, from_date);
    const current = asOf == from_date ? employment : await spine.employmentAsOfAsync(org_id, person_id, asOf);
    const shifts = await windows.windowHistoryAsync(org_id, person_id);
    return {org_id, person_id, leave_type, from_date, to_date, duration, asOf, employment, current, shifts, notice_days};
}

// Request creation shares this transaction with the policy, overlap, cap and
// balance checks. Simultaneous submissions cannot both spend the same days.
async function _evaluateAsync(context, exec, review) {
    const {org_id, person_id, leave_type, from_date, to_date, duration, asOf, notice_days, shifts} = context;
    const evaluation = {allowed: false, leave_type, from_date, to_date, duration, notice_days, asOf,
        policy_version_id: null, rule_fired: null, reason: null, route: null,
        steps: [], warnings: [], days_deducted: 0, clubbed_days: 0,
        working_days: 0, proof_required: null, approval_route: null, balance_available: null};

    const {employment, version, scope_mismatch} = review ||
        await _policyForEmploymentAsync(org_id, context.employment, from_date, exec.getQuery);
    if (!employment) return {...evaluation, rule_fired: "no_employment",
        reason: "No employment is in force on the requested date."};
    if (!version) return {...evaluation, rule_fired: scope_mismatch ? "policy_scope" : "no_policy",
        reason: scope_mismatch ?
            `The policy for ${employment.jurisdiction} does not cover ${employment.contract_type} / ${employment.status} employment.` :
            `No published leave policy covers ${employment.jurisdiction}.`};
    evaluation.policy_version_id = version.policy_version_id;

    const policy = JSON.parse(version.policy);
    const type = policy.leave_types.find(entry => entry.code == leave_type);
    if (!type) return {...evaluation, rule_fired: "no_type",
        reason: `${leave_type} is not a leave type in policy v${version.version}.`};
    const currentVersion = review || asOf == from_date ? version :
        (await _policyForEmploymentAsync(org_id, context.current, asOf, exec.getQuery)).version;
    const balanceFor = review?.balanceFor || (code => _balanceAsync({org_id, person_id, leave_type: code, asOf}, currentVersion, exec));

    const step = (rule, ok, reason, route) => {
        evaluation.steps.push({rule, ok, reason});
        if (!ok) {evaluation.allowed = false; evaluation.rule_fired = rule;
            evaluation.reason = reason; evaluation.route = route || null;}
        return ok;
    };

    // 1. eligibility
    if (type.eligibility?.states?.length &&
        !type.eligibility.states.includes(employment.status) && !step("eligibility", false,
            `Policy v${version.version}: ${leave_type} is eligible in ${type.eligibility.states.join(", ")}, not in ${employment.status}.`))
        return evaluation;

    // 2. backdating
    const today = review?.submitted_date || _today();
    const allowedBackdating = type.backdating?.allowed_days ?? 0;
    if (from_date < today && !step("backdating", _daysBetween(from_date, today) <= allowedBackdating,
        `Policy v${version.version} permits backdating ${allowedBackdating} day(s) for ${type.backdating?.for_types?.join(", ") || "no types"} only.`,
        "Request for the current or a future date."))
        return evaluation;

    // 3. the arithmetic — working days and the clubbing rule
    if (duration != "full" && (type.allow_half_days !== true || from_date != to_date)) {
        step("half_day", false,
            type.allow_half_days !== true ? `${leave_type} does not allow half days.` : "A half day needs a single date.");
        return evaluation;
    }
    const start = Date.parse(from_date), end = Date.parse(to_date) + DAY_MS;
    // Only subtract published holidays that would otherwise be working days.
    // A holiday on an existing day off must not be counted twice.
    const holidays = (policy.holidays || []).filter(date => {
        const day = Date.parse(date);
        return day >= start-DAY_MS && day < end+2*DAY_MS && _workingDaysInRange(shifts, day, day+DAY_MS);
    });
    const within = holidays.filter(date => date >= from_date && date <= to_date);
    const workdays = _workingDaysInRange(shifts, start, end) - within.length;
    const adjacent = duration == "full" && type.clubbing && type.clubbing.mode != "never";
    evaluation.holidays = adjacent ? holidays : within;
    evaluation.clubbing_mode = adjacent ? type.clubbing.mode : "never";
    evaluation.non_working_days = adjacent ? (end-start)/DAY_MS + 3 -
        _workingDaysInRange(shifts, start-DAY_MS, end+2*DAY_MS) + holidays.length : (end-start)/DAY_MS - workdays;
    if (!workdays) return {...evaluation, rule_fired: "no_working_days",
        reason: "The range contains no working days."};
    const workingDays = duration == "full" ? workdays : 0.5;
    // Full days use the existing clubbing window, one day before through two
    // days after the range. A half-day reserves only its requested shift.
    const candidates = adjacent ? evaluation.non_working_days : 0;
    const clubbedDays = await _clubbedDaysAsync(org_id, person_id, leave_type, type, from_date, candidates, evaluation, exec);
    const deduction = workingDays + clubbedDays;
    evaluation.working_days = workingDays;
    evaluation.clubbed_days = clubbedDays;
    evaluation.days_deducted = deduction;

    // A combinable type can share a date, never the same half of that date.
    const combinable = new Set([leave_type, ...(type.combinable_with||[])]);
    for (const overlap of await _overlappingRequestsAsync(org_id, person_id, from_date, to_date, exec, review?.exclude)) {
        if (!combinable.has(overlap.leave_type)) {
            step("exclusivity", false,
                `Policy v${version.version}: ${leave_type} cannot be combined with ${overlap.leave_type} (${overlap.from_date}–${overlap.to_date}).`,
                "Choose a different date or cancel the existing request.");
            return evaluation;
        }
        if (duration == "full" || overlap.duration == "full" || overlap.duration == duration) {
            step("overlap", false, `This overlaps your ${overlap.status} ${overlap.leave_type} request (${overlap.from_date}–${overlap.to_date}).`);
            return evaluation;
        }
    }

    // 4. lifetime counters
    if (type.lifetime_max) {
        const used = await _lifetimeUsesAsync(org_id, person_id, leave_type, exec, review?.exclude);
        if (!step("lifetime_max", used < type.lifetime_max,
            `Policy v${version.version}: ${leave_type} is allowed ${type.lifetime_max} time(s) per lifetime; ${used} already used.`))
            return evaluation;
    }

    // 5. ordered exhaustion
    if (type.requires_exhausted?.length) {
        const remaining = [];
        for (const paidType of type.requires_exhausted) {
            const balance = await balanceFor(paidType);
            if (balance.available > 0) remaining.push(`${paidType} (${balance.available})`);
        }
        if (!step("requires_exhausted", remaining.length == 0,
            `Policy v${version.version}: ${leave_type} needs ${type.requires_exhausted.join(", ")} exhausted first. Still available: ${remaining.join(", ")}.`))
            return evaluation;
    }

    // 6. consumption caps, separate from balance
    if (type.max_per_request && !step("max_per_request", deduction <= type.max_per_request,
        `Policy v${version.version}: at most ${type.max_per_request} day(s) per request; this would deduct ${deduction}.`))
        return evaluation;
    if (type.max_per_period) {
        const period = type.max_per_period.period || "quarter";
        const consumed = await _consumedInPeriodAsync(org_id, person_id, leave_type, from_date, period, exec, review?.exclude);
        if (!step("max_per_period", consumed + deduction <= type.max_per_period.days,
            `Policy v${version.version}: ${type.max_per_period.days} day(s) per ${period}, ${consumed} already used this ${period}.`,
            "Split the request across periods."))
            return evaluation;
    }

    // 7. balance — the projection. Types without a quantum (ML, LWP) are not
    // balance-gated: they are gated by eligibility, lifetime and exhaustion rules.
    const hasQuantum = Boolean(type.quantum || type.accrual);
    if (hasQuantum) {
        const balance = await balanceFor(leave_type);
        evaluation.balance_available = balance.requestable;
        const routes = [];
        if (!step("balance", balance.requestable >= deduction,
            `Policy v${version.version}: ${balance.requestable} day(s) available, ${deduction} needed.`)) {
            for (const other of policy.leave_types) {
                if (other.code == leave_type || !other.quantum) continue;
                const otherBalance = await balanceFor(other.code);
                if (otherBalance.requestable > 0) routes.push(`${other.code} (${otherBalance.requestable} available)`);
            }
            evaluation.route = routes.length ? `Use ${routes.join(" or ")}.` : evaluation.route;
            return evaluation;
        }
    }

    // 8. notice — warn when the policy allows an explicit exception.
    if (type.notice) {
        const required = Math.max(type.notice.floor_days || 0,
            (type.notice.multiplier || 0) * deduction);
        if (notice_days < required && type.notice.short_notice_approvable === false) {
            step("notice", false, `${leave_type} requires ${required} days' notice. You are giving ${notice_days}.`);
            return evaluation;
        }
        if (notice_days < required && type.notice.short_notice_approvable)
            evaluation.warnings.push({rule: "notice",
                reason: `Notice is short: ${deduction} day(s) needs ${required} days' notice, you are giving ${notice_days}. Your manager can approve it as a short-notice exception, explicitly, with HR copied.`});
    }

    // 9. escalating proof
    if (type.proof_after_consecutive_days && deduction >= type.proof_after_consecutive_days)
        evaluation.proof_required = `${leave_type} needs proof from day ${type.proof_after_consecutive_days} (policy v${version.version}).`;

    evaluation.allowed = true;
    evaluation.approval_route = type.approval_route;
    evaluation.reason = `Policy v${version.version}: ${workingDays} working day(s)${clubbedDays ? ` plus ${clubbedDays} clubbed` : ""} = ${deduction} deducted.`;
    evaluation.steps.push({rule: "allowed", ok: true, reason: evaluation.reason});
    return evaluation;
}

// ---------------------------------------------------------------------------
// the ledger and the projection
// ---------------------------------------------------------------------------

/**
 * The balance, projected over the ledger under the policy in force — never
 * stored. Opening assertions (B6), materialised accruals and deductions all
 * flow in; units past their own expiry clock do not. Accruals are materialised
 * idempotently first, so the projection always includes everything it should.
 *
 * @param {object} request {org_id, person_id, leave_type, asOf}
 * @returns {object} {available, reserved, requestable, opening, accrued, deducted, expiring, policy_version_id}
 */
exports.balanceAsync = async function(request) {
    const asOf = _assertISODate(request.asOf ?? _today(), "asOf");
    const {version} = await _policyForPersonAsync(request.org_id, request.person_id, asOf);
    return dblayer.runInTransactionAsync(exec => _balanceAsync({...request, asOf}, version, exec));
}

async function _balanceAsync(request, version, exec, exclude=null) {
    const {asOf} = request;
    const policy = version ? JSON.parse(version.policy) : null;
    const type = policy?.leave_types.find(entry => entry.code == request.leave_type) || null;

    // A run preview must include earned credits without posting them to the ledger.
    const missing = type && (type.quantum || type.accrual) ? await _missingCreditsAsync(
        request.org_id, request.person_id, asOf, exec.getQuery, request.leave_type,
        request.preview && !version.policy_version_id ? version : null) : [];
    if (!request.preview) for (const row of missing) await exports.insertLedgerEntryAsync(exec, row);

    const opening = await exec.getQuery(
        "SELECT COALESCE(SUM(days),0) AS days FROM opening_balance_entry WHERE org_id=? AND person_id=? AND leave_type=? AND cutover_date <= ?",
        [request.org_id, request.person_id, request.leave_type, asOf]);
    const entries = await exec.getQuery(
        `SELECT * FROM leave_ledger_entry WHERE org_id=? AND person_id=? AND leave_type=? AND entry_date<=?
            AND (source_request_id IS NULL OR source_request_id IS NOT ?) ORDER BY entry_date ASC`,
        [request.org_id, request.person_id, request.leave_type, asOf, exclude]);

    let accrued = 0, deducted = 0; const expiring = [];
    const ledger = request.preview ? entries.concat(missing) : entries;
    const credits = exports.isCompOffType(type) ? await _compOffCreditsAsync(ledger, type, asOf, exec.getQuery) : null;
    for (const entry of ledger) {
        const expiresOn = _expiresOn(entry, type);
        const credit = credits?.get(entry);
        if (expiresOn && expiresOn <= asOf) {
            // A recorded expiry is already a debit. Keep the original credit
            // in the projection, including after a compensating reversal.
            if (credit) accrued += entry.days - (credit.managed ? 0 : credit.remaining);
            continue;
        }
        if (entry.days > 0) accrued += entry.days; else deducted += -entry.days;
        if (expiresOn && (credit?.remaining ?? entry.days) > 0 && _daysBetween(asOf, expiresOn) <= EXPIRING_WINDOW_DAYS)
            expiring.push({entry_id: entry.leave_ledger_entry_id, leave_type: entry.leave_type,
                days: credit?.remaining ?? entry.days, entry_date: entry.entry_date, expires_on: expiresOn});
    }
    const available = opening[0].days + accrued - deducted;
    // Pending requests have no ledger entry. Approved future deductions are
    // effective on the start date. Reserve both without posting either twice.
    const [{reserved}] = await exec.getQuery(
        `SELECT COALESCE(SUM(days_deducted),0) AS reserved FROM leave_request
            WHERE org_id=? AND person_id=? AND leave_type=?
            AND (status='pending' OR (status='approved' AND from_date>?)) AND leave_request_id IS NOT ?`,
        [request.org_id, request.person_id, request.leave_type, asOf, exclude]);
    return {available, reserved, requestable: Math.max(0, available - reserved),
        opening: opening[0].days, accrued, deducted, expiring,
        policy_version_id: version?.policy_version_id || null};
}

/** J7 runs and J2 projections must apply the same rate as a balance query.
 * Collect credits without posting them. Already-posted credits remain pinned. */
exports.missingAccrualEntriesAsync = (org_id, person_id, asOf) =>
    _missingCreditsAsync(org_id, person_id, asOf, dblayer.getQueryOrThrow);

async function _missingCreditsAsync(org_id, person_id, asOf, query, leave_type, proposed) {
    const [employment] = await query(
        `SELECT * FROM employment WHERE org_id=? AND person_id=? AND valid_from<=?
            AND (valid_to IS NULL OR valid_to>?) ORDER BY valid_from DESC LIMIT 1`, [org_id, person_id, asOf, asOf]);
    if (!employment || ["terminated","exited","ended"].includes(employment.status)) return [];
    const published = await _versionsAsync(org_id, employment.jurisdiction, asOf, query);
    if (proposed) published.unshift(proposed);
    const versions = published.filter(row => _covers(JSON.parse(row.scope), employment));
    if (!versions.length) return [];
    const types = new Map(versions.map(row => [row, JSON.parse(row.policy).leave_types.filter(type =>
        (!leave_type || type.code == leave_type) && type.accrual?.per_month > 0)]));
    if (![...types.values()].some(list => list.length)) return [];

    const existing = await query(
        "SELECT leave_type, entry_date FROM leave_ledger_entry WHERE org_id=? AND person_id=? AND kind='accrual'",
        [org_id, person_id]);
    const posted = new Set(existing.map(row => `${row.leave_type}|${row.entry_date}`));
    const absences = await query(
        "SELECT leave_type, from_date, to_date FROM leave_request WHERE org_id=? AND person_id=? AND status='approved'",
        [org_id, person_id]);
    const credits = [];
    // Legacy policies accrue from employment. Only the first applicable rate
    // can fill a gap before the first policy. Revisions start on their own date.
    const earliest = versions[versions.length-1].effective_from;
    const month = new Date(employment.valid_from);
    while (month <= Date.parse(asOf)) {
        const date = month.toISOString().slice(0, 10), entry_date = date.slice(0, 7) + "-01";
        const {version} = _selectVersion(versions.filter(row => row.effective_from <= date ||
            row.effective_from == earliest), employment);
        for (const type of types.get(version)) {
            if (posted.has(`${type.code}|${entry_date}`) || absences.some(a =>
                type.accrual.freezes_on?.includes(a.leave_type) && a.from_date <= date && a.to_date >= date)) continue;
            let days = type.accrual.per_month;
            if (type.accrual.pro_rata && month.getUTCDate() != 1) {
                const last = new Date(month);
                last.setUTCMonth(last.getUTCMonth()+1, 0);
                days = Math.round(days * (last.getUTCDate()-month.getUTCDate()+1) / last.getUTCDate() * 100) / 100;
            }
            if (days) credits.push({org_id, person_id, leave_type: type.code, days, kind: "accrual",
                entry_date, policy_version_id: version.policy_version_id, recorded_by: "system"});
        }
        month.setUTCMonth(month.getUTCMonth()+1, 1);
    }
    return credits;
}

function _ledgerRow(entry) {
    return {leave_ledger_entry_id: serverutils.generateUUID(false), org_id: entry.org_id,
        person_id: entry.person_id, leave_type: entry.leave_type, days: entry.days, kind: entry.kind,
        entry_date: entry.entry_date, policy_version_id: entry.policy_version_id || null,
        reason: entry.reason || null, source_request_id: entry.source_request_id || null,
        batch_id: entry.batch_id || null, recorded_at: _now(), recorded_by: entry.recorded_by || null};
}

/**
 * Inserts a prepared ledger row through an executor — the queued path and a
 * runInTransactionAsync path share this, so a J7 run can write its rows inside
 * the run's own transaction.
 * @param {object} exec {runCmd, getQuery}
 * @param {object} entry As for recordEntryAsync
 * @returns The recorded row
 */
exports.insertLedgerEntryAsync = async function(exec, entry) {
    const row = _ledgerRow(entry);
    await exec.runCmd(
        `INSERT INTO leave_ledger_entry (leave_ledger_entry_id, org_id, person_id, leave_type, days,
            kind, entry_date, policy_version_id, reason, source_request_id, batch_id, recorded_at, recorded_by)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.leave_ledger_entry_id, row.org_id, row.person_id, row.leave_type, row.days, row.kind,
            row.entry_date, row.policy_version_id, row.reason, row.source_request_id, row.batch_id,
            row.recorded_at, row.recorded_by]);
    return row;
}

async function _appendEntryAsync(org_id, person_id, leave_type, days, kind, entry_date,
    policy_version_id, reason, source_request_id, recorded_by, batch_id) {
    return await exports.insertLedgerEntryAsync({runCmd: dblayer.runCmdOrThrow},
        {org_id, person_id, leave_type, days, kind, entry_date, policy_version_id, reason,
            source_request_id, recorded_by, batch_id});
}

function _expiresOn(entry, type) {
    if (!type?.expiry?.months || entry.days <= 0 || entry.kind == "reversal") return null;
    const expires = new Date(`${entry.entry_date}T00:00:00Z`);
    expires.setUTCMonth(expires.getUTCMonth() + type.expiry.months);
    return expires.toISOString().substring(0, 10);
}

exports.isCompOffType = type => type?.expiry?.months > 0 && [type.code, type.label].some(value =>
    /^(co|comp[ _-]?off)$/i.test(value?.trim()));

// A leave request spends the oldest usable credits first. Closing an already
// spent credit would otherwise take the same days out of the balance twice.
// J7 links each lapse to the original credit in its immutable batch detail.
async function _compOffCreditsAsync(entries, type, asOf, query) {
    const credits = new Map();
    if (!entries.length) return credits;
    const {org_id, person_id, leave_type} = entries[0];
    const history = await query(
        `SELECT r.batch_id, r.status, r.period, json_extract(j.value,'$.source_entry_id') AS source_id
            FROM leave_run r, json_each(r.detail,'$.rows') j
            WHERE r.org_id=? AND r.kind='comp_off_expiry' AND r.status IN ('executed','reversed')
                AND json_extract(j.value,'$.person_id')=? AND json_extract(j.value,'$.leave_type')=?`,
        [org_id, person_id, leave_type]);
    const batches = new Set(history.map(row => row.batch_id));
    const managed = new Set(history.filter(row => row.period <= asOf).map(row => row.source_id));
    const posted = new Set(history.filter(row => row.status == "executed").map(row => row.source_id));
    const cancelled = new Set(entries.filter(e => e.kind == "reversal" && e.source_request_id).map(e => e.source_request_id));
    const ordered = [...entries].sort((a,b) => a.entry_date.localeCompare(b.entry_date) ||
        (a.leave_ledger_entry_id || "").localeCompare(b.leave_ledger_entry_id || ""));
    for (const entry of ordered) {
        const expires_on = _expiresOn(entry, type);
        if (expires_on) credits.set(entry, {expires_on, remaining: entry.days,
            managed: managed.has(entry.leave_ledger_entry_id), posted: posted.has(entry.leave_ledger_entry_id)});
    }
    for (const debit of ordered) {
        if (debit.days >= 0 || cancelled.has(debit.source_request_id) || batches.has(debit.batch_id)) continue;
        let due = -debit.days;
        for (const [entry, credit] of credits) {
            if (!due || entry.entry_date > debit.entry_date) break;
            if (credit.expires_on <= debit.entry_date && (!credit.managed || credit.posted)) continue;
            const spent = Math.min(credit.remaining, due);
            due -= spent;
            credit.remaining -= spent;
        }
    }
    return credits;
}

/** Project the same units as the balance, without materialising credits. */
exports.expiredCompOffAsync = async function(org_id, person_id, type, asOf) {
    const entries = await dblayer.getQueryOrThrow(
        `SELECT * FROM leave_ledger_entry WHERE org_id=? AND person_id=? AND leave_type=? AND entry_date<=?`,
        [org_id, person_id, type.code, asOf]);
    const credits = await _compOffCreditsAsync(entries, type, asOf, dblayer.getQueryOrThrow);
    const expired = [];
    for (const [entry, credit] of credits) {
        if (credit.expires_on > asOf || credit.posted || credit.remaining <= 0) continue;
        expired.push({source_entry_id: entry.leave_ledger_entry_id, expires_on: credit.expires_on,
            days: -credit.remaining, restored: credit.managed});
    }
    return expired;
};

/**
 * Appends a ledger entry — the write path accruals, deductions, lapses and
 * adjustments all share. Every entry pins the policy version that produced it.
 * @param {object} entry {org_id, person_id, leave_type, days, kind, entry_date,
 *      policy_version_id, reason, source_request_id, recorded_by, batch_id}
 */
exports.recordEntryAsync = async function(entry) {
    return await _appendEntryAsync(entry.org_id, entry.person_id, entry.leave_type, entry.days,
        entry.kind, entry.entry_date, entry.policy_version_id, entry.reason,
        entry.source_request_id, entry.recorded_by, entry.batch_id);
}

// ---------------------------------------------------------------------------
// requests
// ---------------------------------------------------------------------------

/**
 * Creates a leave request. The evaluation is pinned to the request — the policy
 * version, every rule outcome and the deduction working — so a republished
 * policy never silently re-evaluates it. Hard refusals throw with the
 * evaluation attached; a short-notice warning does not block (J4).
 *
 * @param {object} request {org_id, person_id, leave_type, from_date, to_date,
 *      duration, notice_days, reason, fields, policy_version_id, days_deducted}
 * @returns {object} {request, evaluation}
 */
exports.requestLeaveAsync = async function(request) {
    const context = await _requestContextAsync(request);
    const result = await dblayer.runInTransactionAsync(exec => _submitAsync(request, context, exec));
    const row = result.request;
    LOG.info(`Leave request ${row.leave_request_id}: ${request.leave_type} ${row.from_date}–${row.to_date} for ${request.person_id}.`);

    try {await events.emitAsync({org_id: request.org_id, action: "approval.requested", person_id: request.person_id,
        source: "web", detail: {leave_request_id: row.leave_request_id}});}
    catch (err) {LOG.error(`Could not record an approval.requested event: ${err}`);}
    return result;
}

async function _submitAsync(request, context, exec) {
    const evaluation = await _evaluateAsync(context, exec);
    if (!evaluation.allowed) {
        const err = new Error(`${evaluation.rule_fired}: ${evaluation.reason}`);
        err.evaluation = evaluation;
        throw err;
    }
    if ((request.policy_version_id !== undefined && request.policy_version_id !== evaluation.policy_version_id) ||
            (request.days_deducted !== undefined && request.days_deducted !== evaluation.days_deducted))
        throw new Error("The policy or deduction changed. Review your leave request again.");

    const row = {leave_request_id: serverutils.generateUUID(false), org_id: request.org_id,
        person_id: request.person_id, leave_type: request.leave_type,
        from_date: evaluation.from_date, to_date: evaluation.to_date, duration: evaluation.duration,
        days_requested: evaluation.working_days, days_deducted: evaluation.days_deducted,
        status: REQUEST_STATUS.PENDING, policy_version_id: evaluation.policy_version_id,
        evaluation: JSON.stringify(evaluation), notice_days: evaluation.notice_days,
        fields: request.fields ? JSON.stringify(request.fields) : null,
        reason: request.reason || null, created_at: _now(), submitted_at: _now()};

    await exec.runCmd(
        `INSERT INTO leave_request (leave_request_id, org_id, person_id, leave_type, from_date, to_date,
            days_requested, days_deducted, status, policy_version_id, evaluation, notice_days, fields,
            reason, created_at, submitted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.leave_request_id, row.org_id, row.person_id, row.leave_type, row.from_date, row.to_date,
            row.days_requested, row.days_deducted, row.status, row.policy_version_id, row.evaluation,
            row.notice_days, row.fields, row.reason, row.created_at, row.submitted_at]);

    return {request: row, evaluation};
}

/**
 * A person's requests, newest first.
 * @returns {array}
 */
exports.requestsForPersonAsync = async function(org_id, person_id) {
    return await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_request WHERE org_id=? AND person_id=? ORDER BY created_at DESC",
        [org_id, person_id]);
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function _daysBetween(fromISO, toISO) {
    return Math.round((Date.parse(`${toISO}T00:00:00Z`) - Date.parse(`${fromISO}T00:00:00Z`))/DAY_MS);
}

// Effective windows and this range are both start-inclusive, end-exclusive.
// Undeclared dates retain the existing every-day-is-a-workday convention.
function _workingDaysInRange(shifts, start, end) {
    let count = (end-start) / DAY_MS;
    for (const window of shifts) {
        const first = Math.max(start, Date.parse(window.valid_from));
        const until = window.valid_to ? Math.min(end, Date.parse(window.valid_to)) : end;
        if (until <= first) continue;
        const days = new Set(JSON.parse(window.days));
        const length = (until-first) / DAY_MS;
        count -= Math.floor(length/7) * (7-days.size);
        const weekday = (new Date(first).getUTCDay()+6) % 7;
        for (let offset=0; offset < length%7; offset++)
            if (!days.has((weekday+offset)%7 + 1)) count--;
    }
    return count;
}

/**
 * Applies the clubbing rule. "Exempt first, then counted" needs a window (J2),
 * and the first occurrence is resolved against the person's history in that
 * window — a weekend adjacent to leave is free the first time, charged from
 * the second clubbing onwards.
 */
async function _clubbedDaysAsync(org_id, person_id, leave_type, type, fromISO, candidates, evaluation, exec) {
    if (!type.clubbing || !candidates || type.clubbing.mode == "never") return 0;
    if (type.clubbing.mode == "always") return candidates;

    const windowId = _clubbingWindowId(fromISO, type.clubbing.window);
    const rolling = type.clubbing.window == "rolling_12m";
    const prior = await exec.getQuery(
        `SELECT 1 FROM leave_request WHERE org_id=? AND person_id=? AND leave_type=?
            AND status IN ('approved','pending') AND from_date < ?
            AND ${rolling ? "from_date > date(?, '-12 months') AND evaluation LIKE '%\"clubbing_window\":%'" :
                "evaluation LIKE ?"} LIMIT 1`,
        [org_id, person_id, leave_type, fromISO, rolling ? fromISO : `%"clubbing_window":"${windowId}"%`]);
    if (prior.length) {
        evaluation.steps.push({rule: "clubbing", ok: true,
            reason: `This is a later clubbing in ${windowId}: ${candidates} non-working day(s) in or adjacent to the range are charged (policy: exempt first, then counted).`});
        evaluation.clubbing_window = windowId;
        return candidates;
    }
    evaluation.steps.push({rule: "clubbing", ok: true,
        reason: `First clubbing occurrence in ${windowId}: the ${candidates} adjacent non-working day(s) are not charged (policy: exempt first).`});
    evaluation.clubbing_window = windowId;
    evaluation.clubbing_exempted = candidates;
    return 0;
}

function _clubbingWindowId(isoDate, window) {
    if (window == "per_quarter") return `${isoDate.slice(0, 4)} Q${Math.ceil(Number(isoDate.slice(5, 7))/3)}`;
    if (window == "rolling_12m") return "the previous 12 months";
    if (window == "per_financial_year") {
        const month = isoDate.substring(5, 7);
        const year = parseInt(isoDate.substring(0, 4), 10);
        return month >= "04" ? `FY${year}` : `FY${year-1}`;
    }
    if (window == "per_calendar_year") return isoDate.substring(0, 4);
    return isoDate.substring(0, 7);
}

// Approved requests already account for their own ledger deductions.
async function _lifetimeUsesAsync(org_id, person_id, leave_type, exec, exclude=null) {
    const deductions = (await exec.getQuery(
        `SELECT COALESCE(COUNT(*),0) AS c FROM leave_ledger_entry WHERE org_id=? AND person_id=?
            AND leave_type=? AND kind='deduction' AND source_request_id IS NULL`, [org_id, person_id, leave_type]))[0].c;
    const requests = (await exec.getQuery(
        `SELECT COALESCE(COUNT(*),0) AS c FROM leave_request WHERE org_id=? AND person_id=?
            AND leave_type=? AND status IN ('approved','pending') AND leave_request_id IS NOT ?`,
        [org_id, person_id, leave_type, exclude]))[0].c;
    return deductions + requests;
}

async function _consumedInPeriodAsync(org_id, person_id, leave_type, fromISO, period, exec, exclude=null) {
    const start = period == "quarter" ? _quarterStart(fromISO) : `${fromISO.substring(0, 4)}-01-01`;
    const end = period == "quarter" ? _quarterEnd(fromISO) : `${fromISO.substring(0, 4)}-12-31`;
    const requests = (await exec.getQuery(
        `SELECT COALESCE(SUM(days_deducted),0) AS days FROM leave_request WHERE org_id=? AND person_id=?
            AND leave_type=? AND status IN ('approved','pending') AND from_date >= ? AND from_date <= ?
            AND leave_request_id IS NOT ?`, [org_id, person_id, leave_type, start, end, exclude]))[0].days;
    const ledger = (await exec.getQuery(
        `SELECT COALESCE(SUM(-days),0) AS days FROM leave_ledger_entry WHERE org_id=? AND person_id=?
            AND leave_type=? AND kind='deduction' AND source_request_id IS NULL AND entry_date >= ? AND entry_date <= ?`,
        [org_id, person_id, leave_type, start, end]))[0].days;
    return requests + ledger;
}

function _quarterStart(isoDate) {
    const month = isoDate.substring(5, 7);
    const year = isoDate.substring(0, 4);
    return { "01": `${year}-01-01`, "02": `${year}-01-01`, "03": `${year}-01-01`,
        "04": `${year}-04-01`, "05": `${year}-04-01`, "06": `${year}-04-01`,
        "07": `${year}-07-01`, "08": `${year}-07-01`, "09": `${year}-07-01` }[month] || `${year}-10-01`;
}

function _quarterEnd(isoDate) {
    const start = _quarterStart(isoDate);
    const d = new Date(`${start}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 3); d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().substring(0, 10);
}

// Legacy evaluations have no duration. Never include private evaluation data
// in a calendar projection.
const DURATION = `CASE json_extract(CASE WHEN json_valid(evaluation) THEN evaluation END, '$.duration')
    WHEN 'am' THEN 'am' WHEN 'pm' THEN 'pm' ELSE 'full' END AS duration`;

async function _overlappingRequestsAsync(org_id, person_id, fromISO, toISO, exec, exclude=null) {
    return await exec.getQuery(
        `SELECT leave_type, from_date, to_date, status, ${DURATION} FROM leave_request
            WHERE org_id=? AND person_id=? AND status IN ('pending','approved')
            AND from_date <= ? AND to_date >= ? AND leave_request_id IS NOT ?`,
        [org_id, person_id, toISO, fromISO, exclude]);
}

// ---------------------------------------------------------------------------
// approvals — routing is policy data (J5)
// ---------------------------------------------------------------------------

const DEFAULT_ESCALATION_DAYS = 3;

/** The sequential approval steps — hr_informed is a notification, not a step. */
function _approvalSteps(route) {
    return route.filter(token => token != "hr_informed");
}

/** Does this step token accept this actor? manager is the person's manager as of the request. */
function _stepAccepts(token, actor, managerPersonId, isOrgApprover) {
    switch (token) {
        case "manager": return managerPersonId ? managerPersonId == actor : isOrgApprover;
        case "hr":
        case "management_review": return isOrgApprover;
        case "manager_or_hr":
            return (Boolean(managerPersonId) && managerPersonId == actor) || isOrgApprover;
        default: return false;
    }
}

// A manager step must have someone who can actually sign it. A missing,
// inactive or unprivileged manager leaves the step with an org approver.
async function _approverAsync(request, actor_person_id) {
    if (!actor_person_id) return null;
    const {org_id, person_id: subject_person_id} = request;
    const employment = await spine.employmentAsOfAsync(org_id, actor_person_id);
    if (!["active", "probation", "notice"].includes(employment?.status)) return null;
    return permissions.checkAsync({org_id, actor_person_id, capability: "leave.approve", subject_person_id});
}

exports.eligibleManagerAsync = async function(request) {
    const id = await spine.managerAsOfAsync(request.org_id, request.person_id, request.from_date);
    return (await _approverAsync(request, id))?.allowed ? id : null;
};

function _checkStep(pending, expected) {
    if (expected !== undefined && pending.approval_step !== expected)
        throw new Error("This request has moved to another step. Refresh the approvals queue.");
}

async function _getRequestAsync(org_id, leave_request_id, query=dblayer.getQueryOrThrow) {
    const rows = await query(
        "SELECT * FROM leave_request WHERE org_id=? AND leave_request_id=?", [org_id, leave_request_id]);
    return rows.length ? rows[0] : null;
}

/** The routing context for a pending request: steps, current token, manager and org-approver flag. */
async function _approvalContextAsync(request, actor_person_id) {
    const [version] = await dblayer.getQueryOrThrow(
        "SELECT policy FROM leave_policy_version WHERE org_id=? AND policy_version_id=?", [request.org_id, request.policy_version_id]);
    const policy = JSON.parse(version?.policy || "{}");
    const type = policy.leave_types?.find(entry => entry.code == request.leave_type);
    const evaluation = JSON.parse(request.evaluation || "{}");
    const steps = _approvalSteps(type?.approval_route || evaluation.approval_route || []);
    const token = steps[request.approval_step];
    const manager = ["manager", "manager_or_hr"].includes(token) ? await exports.eligibleManagerAsync(request) : null;
    const decision = await _approverAsync(request, actor_person_id);
    // An approver may hold both a direct-report grant and an org grant. The
    // first matched grant alone does not describe the person's full scope.
    const isOrgApprover = decision?.allowed && (decision.matched_grant?.scope_type == "org" ||
        (await permissions.activeGrantsAsync(request.org_id, actor_person_id, {capability: "leave.approve"}))
            .some(g => g.scope_type == "org" && g.effect == "allow"));
    const accepts = decision?.allowed && _stepAccepts(token, actor_person_id, manager, isOrgApprover);
    return {policy, type, steps, token, manager, accepts, decision, evaluation};
}

async function _decisionContextAsync(pending, request) {
    _checkStep(pending, request.expected_step);
    const context = await _approvalContextAsync(pending, request.actor_person_id);
    if (context.decision?.outcome == "blocked_by_rule")
        throw Object.assign(new Error(context.decision.reason), {decision: context.decision});
    if (!context.accepts) throw new Error(`You are not the approver for this step (${context.token}).`);
    return context;
}

/**
 * Approves the request's current step. On a multi-step route the request stays
 * pending and advances; on the final step it becomes approved and the deduction
 * is written to the ledger — stamped with the policy version pinned at
 * evaluation. The approval is an audit signature; the write and the audit entry
 * commit together.
 *
 * A short-notice request needs the explicit exception flag — the policy requires
 * the manager to record it (J5), so the API refuses a silent approval.
 *
 * @param {object} request {org_id, actor_person_id, leave_request_id, approve_as_exception}
 * @returns {object} {result, balance_after}
 */
exports.approveLeaveRequestAsync = async function(request) {
    const pending = await _getRequestAsync(request.org_id, request.leave_request_id);
    if (!pending || pending.status != REQUEST_STATUS.PENDING) throw new Error(
        `Leave request ${request.leave_request_id} is not awaiting approval.`);
    const {steps, token, manager, evaluation} = await _decisionContextAsync(pending, request);
    const shortNotice = evaluation.warnings?.some(warning => warning.rule == "notice");
    if (token == "manager" && shortNotice && request.approve_as_exception !== true) throw new Error(
        "This request is short notice. The policy allows a manager-approved exception — approve it explicitly with approve_as_exception.");

    const isFinal = pending.approval_step + 1 >= steps.length;
    const result = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "leave.approve", subject_person_id: pending.person_id,
        audit: {action: "leave.approved", object_type: "leave_request", object_ref: pending.leave_request_id,
            subject_person_id: pending.person_id,
            detail: {leave_type: pending.leave_type, from_date: pending.from_date, to_date: pending.to_date,
                days_deducted: pending.days_deducted, step: token, step_index: pending.approval_step, manager_unavailable: token == "manager" && !manager,
                final: isFinal, short_notice_exception: request.approve_as_exception === true}},
        action: async exec => {
            const rows = await exec.getQuery(
                "SELECT * FROM leave_request WHERE leave_request_id=?", [pending.leave_request_id]);
            if (!rows.length || rows[0].status != REQUEST_STATUS.PENDING ||
                rows[0].approval_step != pending.approval_step) throw new Error(
                "The request moved while this approval was in flight. Refresh and try again.");

            const exceptions = JSON.parse(rows[0].approval_exceptions || "[]");
            if (request.approve_as_exception === true && !exceptions.includes("short_notice"))
                exceptions.push("short_notice");
            const exceptionsJSON = JSON.stringify(exceptions);

            if (isFinal) {
                await exec.runCmd(`UPDATE leave_request SET status='approved', decided_by=?, decided_at=?,
                    approval_exceptions=? WHERE leave_request_id=?`,
                    [request.actor_person_id, _now(), exceptionsJSON, pending.leave_request_id]);
                await exec.runCmd(`INSERT INTO leave_ledger_entry (leave_ledger_entry_id, org_id, person_id,
                    leave_type, days, kind, entry_date, policy_version_id, reason, source_request_id,
                    recorded_at, recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                    [serverutils.generateUUID(false), pending.org_id, pending.person_id, pending.leave_type,
                        -pending.days_deducted, "deduction", pending.from_date, pending.policy_version_id,
                        "approved", pending.leave_request_id, _now(), request.actor_person_id]);
                return "approved";
            }
            await exec.runCmd(`UPDATE leave_request SET approval_step=approval_step+1, decided_by=?,
                decided_at=?, approval_exceptions=? WHERE leave_request_id=?`,
                [request.actor_person_id, _now(), exceptionsJSON, pending.leave_request_id]);
            return "partial";
        }});

    const balanceAfter = isFinal ? await exports.balanceAsync({org_id: request.org_id,
        person_id: pending.person_id, leave_type: pending.leave_type, asOf: pending.from_date}) : null;

    if (isFinal) try {
        await notifications.notifyAsync({org_id: request.org_id, category: "leave_decision",
            recipient_person_id: pending.person_id, actor_person_id: request.actor_person_id,
            payload: {decision: "approved", leave_type: pending.leave_type,
                from_date: pending.from_date, to_date: pending.to_date},
            object_ref: pending.leave_request_id});
    } catch (err) {LOG.error(`Could not notify ${pending.person_id} of their leave approval: ${err}`);}

    try {await events.emitAsync({org_id: request.org_id, action: "approval.decided",
        person_id: request.actor_person_id, source: "web",
        detail: {leave_request_id: pending.leave_request_id, decision: isFinal ? "approved" : "partial"}});}
    catch (err) {LOG.error(`Could not record an approval.decided event: ${err}`);}

    return {result, step: token, final: isFinal, balance_after: balanceAfter};
}

/**
 * Declines a request, with a reason — every decline names why, and the reason
 * is kept on the record (J3 note 5). Audited like an approval.
 * @param {object} request {org_id, actor_person_id, leave_request_id, reason}
 */
exports.declineLeaveRequestAsync = async function(request) {
    if (!request.reason?.trim()) throw new Error(
        "A decline names the reason. A silent decline teaches people to stop asking (J3).");
    const pending = await _getRequestAsync(request.org_id, request.leave_request_id);
    if (!pending || pending.status != REQUEST_STATUS.PENDING) throw new Error(
        `Leave request ${request.leave_request_id} is not awaiting approval.`);
    const {token, manager} = await _decisionContextAsync(pending, request);

    const declined = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "leave.approve", subject_person_id: pending.person_id,
        audit: {action: "leave.declined", object_type: "leave_request", object_ref: pending.leave_request_id,
            subject_person_id: pending.person_id, reason: request.reason,
            detail: {leave_type: pending.leave_type, from_date: pending.from_date, step: token,
                manager_unavailable: token == "manager" && !manager}},
        action: async exec => {
            const current = await _getRequestAsync(request.org_id, pending.leave_request_id, exec.getQuery);
            if (current?.status != REQUEST_STATUS.PENDING) throw new Error("The request is no longer pending.");
            _checkStep(current, pending.approval_step);
            await exec.runCmd(`UPDATE leave_request SET status='declined', decided_by=?, decided_at=?,
                decision_reason=? WHERE leave_request_id=?`,
                [request.actor_person_id, _now(), request.reason, pending.leave_request_id]);
            return "declined";
        }});

    try {
        await notifications.notifyAsync({org_id: request.org_id, category: "leave_decision",
            recipient_person_id: pending.person_id, actor_person_id: request.actor_person_id,
            payload: {decision: "declined", leave_type: pending.leave_type, reason: request.reason},
            object_ref: pending.leave_request_id});
    } catch (err) {LOG.error(`Could not notify ${pending.person_id} of their leave decline: ${err}`);}

    try {await events.emitAsync({org_id: request.org_id, action: "approval.decided",
        person_id: request.actor_person_id, source: "web",
        detail: {leave_request_id: pending.leave_request_id, decision: "declined"}});}
    catch (err) {LOG.error(`Could not record an approval.decided event: ${err}`);}

    return declined;
}

/**
 * Cancels the person's own request. A pending request simply closes; an
 * approved one writes a reversal entry that returns the days — a cancellation
 * is a reversal, never an edit (J5 note 7).
 * @param {object} request {org_id, person_id, leave_request_id}
 */
exports.cancelLeaveRequestAsync = async function(request) {
    return await dblayer.runInTransactionAsync(async exec => {
        // Check and reverse the same version, including repeated clicks and
        // approvals that finish while a cancellation is in flight.
        const own = await _getRequestAsync(request.org_id, request.leave_request_id, exec.getQuery);
        if (!own || own.person_id != request.person_id) throw new Error(
            `Leave request ${request.leave_request_id} was not found, or it is not yours.`);
        if (![REQUEST_STATUS.PENDING, REQUEST_STATUS.APPROVED].includes(own.status)) throw new Error(
            `A ${own.status} request cannot be cancelled.`);
        let reversalDays = 0;
        if (own.status == REQUEST_STATUS.APPROVED) {
            reversalDays = own.days_deducted;
            await exec.runCmd(`INSERT INTO leave_ledger_entry (leave_ledger_entry_id, org_id, person_id,
                leave_type, days, kind, entry_date, policy_version_id, reason, source_request_id,
                recorded_at, recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [serverutils.generateUUID(false), own.org_id, own.person_id, own.leave_type,
                    own.days_deducted, "reversal", own.from_date, own.policy_version_id,
                    "cancelled before start", own.leave_request_id, _now(), request.person_id]);
        }
        await exec.runCmd("UPDATE leave_request SET status='cancelled', decided_at=? WHERE leave_request_id=?",
            [_now(), own.leave_request_id]);
        await audit.insertEntryViaAsync(exec, {org_id: request.org_id, action: "leave.cancelled",
            object_type: "leave_request", object_ref: own.leave_request_id,
            actor_person_id: request.person_id, subject_person_id: request.person_id,
            detail: {reversed_days: reversalDays}},
            await permissions.effectivePermissionsAsync(request.org_id, request.person_id, _today(), exec));
        return {status: "cancelled", reversed_days: reversalDays};
    });
}

/**
 * The approvals queue for a person — every pending request whose current step
 * accepts them, with the context that decides it: balance after approval,
 * quarter usage, the short-notice flag, and whether proof was provided.
 * Documents themselves never appear here — approvers see that a certificate
 * exists, not the certificate (J5 note 8).
 * @param {object} request {org_id, actor_person_id}
 */
exports.pendingApprovalsForAsync = async function(request) {
    const pending = await dblayer.getQueryOrThrow(
        `SELECT r.*, p.display_name FROM leave_request r JOIN person p ON p.person_id=r.person_id
            WHERE r.org_id=? AND r.status='pending' AND r.person_id<>? ORDER BY r.submitted_at ASC`,
        [request.org_id, request.actor_person_id]);
    const queue = [];
    for (const leaveRequest of pending) {
        const {policy, type, steps, token, manager, accepts, evaluation} =
            await _approvalContextAsync(leaveRequest, request.actor_person_id);
        if (!accepts) continue;
        const balanceAfter = await exports.balanceAsync({org_id: request.org_id,
            person_id: leaveRequest.person_id, leave_type: leaveRequest.leave_type, asOf: _today()});
        const fields = leaveRequest.fields ? JSON.parse(leaveRequest.fields) : {};
        queue.push({leave_request_id: leaveRequest.leave_request_id, person_id: leaveRequest.person_id,
            display_name: leaveRequest.display_name, leave_type_label: type?.label || leaveRequest.leave_type,
            manager_unavailable: token == "manager" && !manager,
            leave_type: leaveRequest.leave_type, from_date: leaveRequest.from_date,
            to_date: leaveRequest.to_date, days_deducted: leaveRequest.days_deducted, duration: evaluation.duration || "full",
            step: token, step_index: leaveRequest.approval_step, steps: steps.length,
            balance_after: balanceAfter.available,
            short_notice: Boolean(evaluation.warnings?.some(warning => warning.rule == "notice")),
            proof_provided: Boolean(fields.proof || fields.medical_certificate),
            reason: leaveRequest.reason, submitted_at: leaveRequest.submitted_at});

        // approval_sla: no scheduler exists anywhere in this backend, so this is
        // computed lazily, the moment the approver's own queue happens to load —
        // reusing the same escalation-window concept escalationsDueAsync already
        // has, not a new threshold. Deduped to once a day per request.
        const waitingDays = Math.floor((_now() - leaveRequest.submitted_at)/86400);
        const windowDays = policy.escalation_after_days || DEFAULT_ESCALATION_DAYS;
        if (waitingDays >= windowDays && !(await notifications.alreadyRaisedRecentlyAsync(
                request.org_id, request.actor_person_id, "approval_sla", leaveRequest.leave_request_id, 86400)))
            try {
                await notifications.notifyAsync({org_id: request.org_id, category: "approval_sla",
                    recipient_person_id: request.actor_person_id,
                    payload: {leave_type: leaveRequest.leave_type, waiting_days: waitingDays},
                    object_ref: leaveRequest.leave_request_id});
            } catch (err) {LOG.error(`Could not raise approval_sla for ${leaveRequest.leave_request_id}: ${err}`);}
    }
    return queue;
}

/**
 * Requests that have sat unanswered past the policy's escalation window. The
 * list names how long each has waited and where it should go next — nothing
 * sits unanswered (J5 note 6).
 * @param {string} org_id The org
 */
exports.escalationsDueAsync = async function(org_id) {
    const pending = await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_request WHERE org_id=? AND status='pending' ORDER BY submitted_at ASC", [org_id]);
    const due = [];
    for (const leaveRequest of pending) {
        const versionRows = await dblayer.getQueryOrThrow(
            "SELECT * FROM leave_policy_version WHERE policy_version_id=?", [leaveRequest.policy_version_id]);
        const policy = JSON.parse(versionRows[0].policy);
        const windowDays = policy.escalation_after_days || DEFAULT_ESCALATION_DAYS;
        const waitingDays = Math.floor((_now() - leaveRequest.submitted_at)/86400);
        if (waitingDays < windowDays) continue;
        const {token, manager} = await _approvalContextAsync(leaveRequest, null);
        let routeTo = null;
        if (token == "manager" && manager)
            routeTo = await spine.managerAsOfAsync(org_id, manager, _today());
        due.push({leave_request_id: leaveRequest.leave_request_id, person_id: leaveRequest.person_id,
            leave_type: leaveRequest.leave_type, waiting_days: waitingDays, window_days: windowDays,
            stalled_at_step: token, route_to: routeTo});
    }
    return due;
}

exports.REQUEST_STATUS = REQUEST_STATUS;

/**
 * The approved-leave facts in force over a date range — J6's single source for
 * "is this person on leave on this date". Only approved requests are facts:
 * pending and declined requests are not yet, and a cancelled one stops being
 * one (its reversal is what the ledger says).
 *
 * @param {string} org_id The org
 * @param {array} person_ids The people
 * @param {string} from_date ISO date, inclusive
 * @param {string} to_date ISO date, inclusive
 * @param {object} exec Optional transaction executor
 * @returns {array} [{leave_request_id, person_id, leave_type, from_date, to_date, days_deducted, duration}]
 */
exports.approvedLeaveForAsync = async function(org_id, person_ids, from_date, to_date, exec) {
    if (!Array.isArray(person_ids) || !person_ids.length) return [];
    const placeholders = person_ids.map(_ => "?").join(",");
    const query = exec ? exec.getQuery : dblayer.getQueryOrThrow;
    return await query(
        `SELECT leave_request_id, person_id, leave_type, from_date, to_date, days_deducted, ${DURATION}
            FROM leave_request WHERE org_id=? AND status='approved' AND from_date <= ?
                AND to_date >= ? AND person_id IN (${placeholders})
            ORDER BY from_date ASC, submitted_at ASC`,
        [org_id, to_date, from_date, ...person_ids]);
}

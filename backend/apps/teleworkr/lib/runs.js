/**
 * J7 — accrual, comp-off expiry, year-end lapse, absence detection and
 * quarterly attendance review. The last two produce reports for HR.
 * Every run is preview-able before it executes, idempotent per period, writes
 * batch-tagged ledger rows inside its own transaction, and reverses by negating
 * the batch — never by editing balances (J7 #8).
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const crypto = require("node:crypto");
const reports = require("./runreports.js");
const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);

const DAY_MS = 86400000;
const RUN_KINDS = Object.freeze({ACCRUAL: "accrual", LAPSE: "lapse", ABSENCE_SWEEP: "absence_sweep",
    COMP_OFF_EXPIRY: "comp_off_expiry", ATTENDANCE_REVIEW: "attendance_review"});
const RUN_STATUS = Object.freeze({EXECUTED: "executed", REVERSED: "reversed"});

const _now = () => Math.floor(Date.now()/1000);
const _assertISODate = (value, label="date") => {
    if (typeof value != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) != value)
        throw new Error(`${label} must be an ISO date (YYYY-MM-DD).`);
    return value;
}
const _assertMonth = value => {
    if (typeof value != "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value))
        throw new Error(`period must be a month (YYYY-MM).`);
    return value;
}
const _monthEnd = period => { const d = new Date(`${period}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().substring(0, 10); }
const _weekdayOf = dateISO => ((new Date(`${dateISO}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
const _datesBetween = (from, to) => {
    const dates = []; const d = new Date(`${from}T00:00:00Z`), end = new Date(`${to}T00:00:00Z`);
    while (d <= end) {dates.push(d.toISOString().substring(0, 10)); d.setUTCDate(d.getUTCDate() + 1);}
    return dates;
}

/** Who a run covers: everyone with employment in force on the as-of date. */
async function _scopePersonIdsAsync(org_id, asOf) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT DISTINCT person_id FROM employment WHERE org_id=? AND valid_from <= ?
            AND (valid_to IS NULL OR valid_to > ?) AND status NOT IN ('terminated','exited','ended') ORDER BY person_id`,
        [org_id, asOf, asOf]);
    return rows.map(row => row.person_id);
}

/** Accrual rows owed up to asOf that have no row yet. Read-only. */
async function _missingAccrualRowsAsync(org_id, person_id, asOf, batchId) {
    const entries = await leave.missingAccrualEntriesAsync(org_id, person_id, asOf);
    return entries.map(row => ({...row, reason: "scheduled accrual run", recorded_by: null, batch_id: batchId}));
}

/** Year-end lapse rows: above the carry cap for capped types, everything for the rest. Read-only. */
async function _lapseRowsAsync(org_id, person_id, asOf, batchId) {
    const rows = [];
    const {employment, version} = await leave.policyForPersonAsync(org_id, person_id, asOf);
    if (!employment || !version || ["terminated","exited"].includes(employment.status)) return rows;

    const policy = JSON.parse(version.policy);
    for (const type of policy.leave_types.filter(t => t.quantum || t.accrual)) {
        if (leave.isCompOffType(type)) continue;
        const balance = await leave.balanceAsync({org_id, person_id, leave_type: type.code, asOf,
            preview: true});
        const cap = type.carry_forward?.cap_days;
        const lapseDays = cap != null ? Math.max(0, balance.available - cap) : balance.available;
        if (lapseDays <= 0) continue;
        rows.push({org_id, person_id, leave_type: type.code, days: -lapseDays, kind: "lapse",
            entry_date: asOf, policy_version_id: balance.policy_version_id,
            reason: `year-end lapse${cap != null ? ` (carry cap ${cap})` : ""}`,
            source_request_id: null, recorded_by: null, batch_id: batchId});
    }
    return rows;
}

/**
 * Absence flags: 2+ consecutive working days with no clock-in and no active
 * leave request. Detection only — the product's job is to detect and route to a
 * human, never to action (J7 #5).
 */
async function _sweepFlagsAsync(org_id, from, to) {
    const persons = await _scopePersonIdsAsync(org_id, to);
    const flags = [];
    for (const person_id of persons) {
        let streak = []; const absent = [];
        for (const date of _datesBetween(from, to)) {
            const window = await windows.windowAsOfAsync(org_id, person_id, date);
            const working = Boolean(window) && JSON.parse(window.days).includes(_weekdayOf(date));
            if (!working) {if (streak.length >= 2) absent.push(...streak); streak = []; continue;}

            const events = await time.eventsForDayAsync(org_id, person_id, date);
            const requests = await dblayer.getQueryOrThrow(
                `SELECT * FROM leave_request WHERE org_id=? AND person_id=? AND status IN ('pending','approved')
                    AND from_date <= ? AND to_date >= ?`,
                [org_id, person_id, date, date]);
            const superseded = new Set(events.map(event => event.supersedes_entry_event_id).filter(Boolean));
            if (!events.some(event => event.started_at && !superseded.has(event.entry_event_id)) && !requests.length) streak.push(date);
            else {if (streak.length >= 2) absent.push(...streak); streak = [];}
        }
        if (streak.length >= 2) absent.push(...streak);
        if (absent.length) flags.push({person_id, days: [...new Set(absent)].sort()});
    }
    return {scope_count: persons.length, flags};
}

/** The run's facts, computed read-only. batchId tags would-be rows for the executed path. */
async function _computeAsync(request, batchId) {
    const {org_id, kind} = request;
    if (kind == RUN_KINDS.ACCRUAL) {
        const period = _assertMonth(request.period);
        const asOf = _monthEnd(period);
        const persons = await _scopePersonIdsAsync(org_id, asOf);
        const rows = [];
        for (const person_id of persons)
            rows.push(...await _missingAccrualRowsAsync(org_id, person_id, asOf, batchId));
        return {kind, period, as_of: asOf, scope_count: persons.length, affected_count: rows.length,
            policy_version_id: rows[0]?.policy_version_id || null, rows,
            detail: {rows: rows.map(({batch_id, ...rest}) => rest)}};
    }
    if (kind == RUN_KINDS.LAPSE) {
        const asOf = _assertISODate(request.period);
        const persons = await _scopePersonIdsAsync(org_id, asOf);
        const rows = [];
        for (const person_id of persons) rows.push(...await _lapseRowsAsync(org_id, person_id, asOf, batchId));
        return {kind, period: asOf, as_of: asOf, scope_count: persons.length,
            affected_count: rows.length, policy_version_id: rows[0]?.policy_version_id || null, rows,
            detail: {lapses: rows.map(({batch_id, ...rest}) => rest)}};
    }
    if (kind == RUN_KINDS.ABSENCE_SWEEP) {
        const from = _assertISODate(request.period);
        const to = _assertISODate(request.to_date || from, "to_date");
        if (from > to || Date.parse(to) - Date.parse(from) >= 366 * DAY_MS)
            throw new Error("Select a date range of 1 to 366 days.");
        if (to >= new Date().toISOString().slice(0,10)) throw new Error("Select completed days for absence detection.");
        const sweep = await _sweepFlagsAsync(org_id, from, to);
        return {kind, period: from, to_date: to, scope_count: sweep.scope_count,
            affected_count: sweep.flags.length, policy_version_id: null, rows: [],
            detail: {flags: sweep.flags}};
    }
    if (kind == RUN_KINDS.COMP_OFF_EXPIRY || kind == RUN_KINDS.ATTENDANCE_REVIEW) {
        const {period} = request;
        if (kind == RUN_KINDS.ATTENDANCE_REVIEW && !/^\d{4}-Q[1-4]$/.test(period))
            throw new Error("Select a quarter in YYYY-Q1 to YYYY-Q4 format.");
        const end = kind == RUN_KINDS.COMP_OFF_EXPIRY ? _assertISODate(period) :
            _monthEnd(period.slice(0, 5) + String(Number(period[6]) * 3).padStart(2, "0"));
        if (kind == RUN_KINDS.ATTENDANCE_REVIEW && end >= new Date().toISOString().slice(0,10))
            throw new Error("Choose a completed quarter to review attendance.");
        return reports.computeAsync(request, await _scopePersonIdsAsync(org_id, end));
    }
    throw new Error(`Unknown run kind ${kind}.`);
}

// Recompute for execution. Confirm both impact and scope in case a policy,
// employee, balance or clock record changed since the operator's preview.
async function _impactAsync(request) {
    const {org_id, kind} = request;
    const result = await _computeAsync(request, null);
    const date = result.as_of || result.to_date;
    const persons = await _scopePersonIdsAsync(org_id, date);
    const policies = new Set();
    for (const person_id of persons) {
        const {version} = await leave.policyForPersonAsync(org_id, person_id, date);
        if (version) policies.add(version.policy_version_id);
    }
    const deltas = new Map();
    for (const row of result.rows) {
        if (row.policy_version_id) policies.add(row.policy_version_id);
        const {person_id, leave_type} = row;
        const key = JSON.stringify([person_id, leave_type]);
        if (!deltas.has(key)) deltas.set(key, {person_id, leave_type, days: 0});
        deltas.get(key).days += row.days;
    }
    const balances = result.detail.balances || [];
    if (!result.detail.balances) for (const {person_id, leave_type, days} of deltas.values()) {
        const balance = await leave.balanceAsync({org_id, person_id, leave_type, asOf: date, preview: true});
        // Accrual credits are already projected by the balance
        // reader. Show the movement from the ledger before posting them.
        const after = kind == RUN_KINDS.LAPSE ? balance.available + days : balance.available;
        balances.push({person_id, leave_type, before: after - days, after});
    }
    result.policy_version_ids = [...policies].sort();
    result.policy_version_id ||= result.policy_version_ids[0] || null;
    result.detail.policy_version_ids = result.policy_version_ids;
    result.detail.balances = balances;
    result.digest = crypto.createHash("sha256").update(JSON.stringify([persons, result])).digest("hex");
    return result;
}

exports.previewRunAsync = async function(request) {
    const {org_id, actor_person_id} = request;
    await permissions.requireAsync({org_id, actor_person_id, capability: "leave_run.operate"});
    const {digest, rows, ...impact} = await _impactAsync(request);
    const preview_id = crypto.randomUUID(), expires_at = _now() + 15 * 60;
    await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd("DELETE FROM leave_run_preview WHERE expires_at<=?", [_now()]);
        await exec.runCmd("INSERT INTO leave_run_preview (preview_id,org_id,operator_person_id,digest,expires_at) VALUES (?,?,?,?,?)",
            [preview_id, org_id, actor_person_id, digest, expires_at]);
    });
    return {...impact, preview_id, expires_at};
}

// The computation calls several read services. Guard the interval between
// those reads and the transaction against other batches or leave deductions.
async function _ledgerState(org_id, query) {
    return (await query(`SELECT count(*) AS entries, max(rowid) AS latest, sum(days) AS total
        FROM leave_ledger_entry WHERE org_id=?`, [org_id]))[0];
}

exports.executeRunAsync = async function(request) {
    const {org_id, actor_person_id, kind, preview_id} = request;
    await permissions.requireAsync({org_id, actor_person_id, capability: "leave_run.operate"});
    if (!preview_id) throw new Error("Preview this run before executing it.");
    const batchId = request.batch_id || `run-${serverutils.generateUUID(false)}`;
    const runId = serverutils.generateUUID(false);
    const before = await _ledgerState(org_id, dblayer.getQueryOrThrow);
    const computed = await _impactAsync(request);
    const {period, to_date, policy_version_id, policy_version_ids, affected_count, scope_count} = computed;
    return audit.performAsync({
        org_id, actor_person_id, capability: "leave_run.operate",
        audit: {action: "leave_run.executed", object_type: "leave_run", object_ref: runId,
            detail: {kind, period, to_date, scope_count, affected_count, batch_id: batchId,
                policy_version_id, policy_version_ids, operator_person_id: actor_person_id}},
        action: async exec => {
            if (computed.rows.length && JSON.stringify(before) != JSON.stringify(await _ledgerState(org_id, exec.getQuery)))
                throw new Error("Leave entries changed during calculation. Preview the run again.");
            const [confirmed] = await exec.getQuery(
                `SELECT 1 FROM leave_run_preview WHERE preview_id=? AND org_id=? AND operator_person_id=?
                    AND digest=? AND expires_at>?`, [preview_id, org_id, actor_person_id, computed.digest, _now()]);
            if (!confirmed) throw new Error("The preview changed or expired. Preview the run again.");
            const existing = await exec.getQuery(
                "SELECT detail FROM leave_run WHERE org_id=? AND kind=? AND period=? AND status='executed'",
                [org_id, kind, period]);
            if (existing.some(run => !to_date || (JSON.parse(run.detail || "{}").to_date || period) == to_date))
                throw new Error("This period has already run. Reverse that batch before repeating it.");
            if ((await exec.getQuery("SELECT 1 FROM leave_run WHERE org_id=? AND batch_id=?", [org_id, batchId])).length ||
                    (await exec.getQuery("SELECT 1 FROM leave_ledger_entry WHERE org_id=? AND batch_id=?", [org_id, batchId])).length)
                throw new Error("This batch ID has already been used.");
            for (const row of computed.rows) {
                if (kind == RUN_KINDS.ACCRUAL && (await exec.getQuery(
                    `SELECT 1 FROM leave_ledger_entry WHERE org_id=? AND person_id=? AND leave_type=?
                        AND kind='accrual' AND entry_date=?`,
                    [org_id, row.person_id, row.leave_type, row.entry_date])).length)
                    throw new Error("Credits have changed. Preview the run again.");
                await leave.insertLedgerEntryAsync(exec, {...row, batch_id: batchId, recorded_by: actor_person_id});
            }
            const detail = {...computed.detail, to_date};
            await exec.runCmd(`INSERT INTO leave_run (run_id, org_id, kind, period, status, batch_id,
                policy_version_id, scope_count, affected_count, detail, operator_person_id,
                created_at, executed_at, reversed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [runId, org_id, kind, period, RUN_STATUS.EXECUTED, batchId,
                    policy_version_id, scope_count, affected_count,
                    JSON.stringify(detail), actor_person_id, _now(), _now(), null]);
            await exec.runCmd("DELETE FROM leave_run_preview WHERE preview_id=?", [preview_id]);
            return {run_id: runId, kind, period, scope_count, affected_count, batch_id: batchId};
        }});
}

/**
 * Reverses a run by undoing its batch: accrual rows are removed as a unit (the
 * months return to owed-but-unmaterialised, so a later run materialises them
 * again), lapse rows are negated with new entries — never an edit to an
 * existing balance. The run row keeps the history (J7 #8).
 *
 * @param {object} request {org_id, actor_person_id, run_id}
 * @returns {object} {run_id, reversed_entries}
 */
exports.reverseRunAsync = async function(request) {
    const {org_id, actor_person_id, run_id} = request;
    await permissions.requireAsync({org_id, actor_person_id, capability: "leave_run.operate"});
    const run = (await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_run WHERE org_id=? AND run_id=?", [org_id, run_id]))[0];
    if (!run) throw new Error(`No run ${run_id}.`);
    if (run.status == RUN_STATUS.REVERSED) throw new Error(`Run ${run_id} is already reversed.`);

    return await audit.performAsync({
        org_id, actor_person_id, capability: "leave_run.operate",
        audit: {action: "leave_run.reversed", object_type: "leave_run", object_ref: run_id,
            detail: {kind: run.kind, period: run.period, batch_id: run.batch_id,
                policy_version_id: run.policy_version_id, operator_person_id: actor_person_id,
                policy_version_ids: JSON.parse(run.detail || "{}").policy_version_ids || [run.policy_version_id].filter(Boolean),
                affected_count: run.affected_count}},
        action: async exec => {
            const [current] = await exec.getQuery("SELECT status FROM leave_run WHERE org_id=? AND run_id=?", [org_id,run_id]);
            if (current?.status != RUN_STATUS.EXECUTED) throw new Error("This run has already been reversed.");
            const rows = await exec.getQuery(
                `SELECT * FROM leave_ledger_entry WHERE org_id=? AND batch_id=? AND kind IN ('accrual','lapse')`,
                [org_id, run.batch_id]);
            for (const row of rows.filter(row => row.kind == "accrual"))
                await exec.runCmd("DELETE FROM leave_ledger_entry WHERE leave_ledger_entry_id=?",
                    [row.leave_ledger_entry_id]);
            for (const row of rows.filter(row => row.kind == "lapse"))
                await leave.insertLedgerEntryAsync(exec, {
                    org_id: row.org_id, person_id: row.person_id, leave_type: row.leave_type,
                    days: -row.days, kind: "reversal", entry_date: row.entry_date,
                    policy_version_id: row.policy_version_id, reason: "run reversed",
                    source_request_id: null, batch_id: row.batch_id, recorded_by: actor_person_id});
            await exec.runCmd("UPDATE leave_run SET status=?, reversed_at=? WHERE run_id=?",
                [RUN_STATUS.REVERSED, _now(), run_id]);
            return {run_id, reversed_entries: rows.length};
        }});
}

/** The run history, newest first. */
exports.runsAsync = async function(org_id, actor_person_id) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "leave_run.operate"});
    return await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_run WHERE org_id=? ORDER BY created_at DESC, rowid DESC", [org_id]);
}

exports.RUN_KINDS = RUN_KINDS;
exports.RUN_STATUS = RUN_STATUS;

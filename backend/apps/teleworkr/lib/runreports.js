/**
 * J7 read-only comp-off expiry and quarterly attendance projections.
 * (C) 2026 TekMonks. All rights reserved.
 */

const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);

exports.computeAsync = async function(request, persons) {
    const {org_id, kind, period} = request;
    if (kind == "comp_off_expiry") {
        if (typeof period != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(period) ||
            !Number.isFinite(Date.parse(period)) || new Date(period).toISOString().slice(0, 10) != period)
            throw new Error("Select a valid comp-off expiry date.");
        return _expiryAsync(org_id, period, persons);
    }
    if (kind != "attendance_review") throw new Error("Unknown report type.");
    if (typeof period != "string" || !/^\d{4}-Q[1-4]$/.test(period))
        throw new Error("Select a quarter (YYYY-Q1 through YYYY-Q4).");
    const start = new Date(`${period.slice(0, 4)}-01-01T00:00:00Z`);
    start.setUTCMonth(3 * (Number(period.at(-1)) - 1));
    const end = new Date(start);
    end.setUTCMonth(start.getUTCMonth() + 3, 0);
    const from = start.toISOString().slice(0, 10), as_of = end.toISOString().slice(0, 10);
    const reviews = [];
    for (const person_id of persons) {
        const {version} = await leave.policyForPersonAsync(org_id, person_id, as_of);
        const counts = await _attendanceAsync(org_id, person_id, from, as_of);
        reviews.push({person_id, policy_version_id: version?.policy_version_id || null, ...counts});
    }
    return {kind, period, as_of, scope_count: persons.length, affected_count: reviews.length,
        policy_version_id: reviews.find(row => row.policy_version_id)?.policy_version_id || null,
        rows: [], detail: {from, through: as_of, reviews}};
};

async function _expiryAsync(org_id, period, persons) {
    const rows = [], balances = [];
    for (const person_id of persons) {
        const {version} = await leave.policyForPersonAsync(org_id, person_id, period);
        if (!version) continue;
        for (const type of JSON.parse(version.policy).leave_types.filter(leave.isCompOffType)) {
            const expired = await leave.expiredCompOffAsync(org_id, person_id, type, period);
            if (!expired.length) continue;
            const key = {org_id, person_id, leave_type: type.code};
            const {available} = await leave.balanceAsync({...key, asOf: period, preview: true});
            let after = available;
            for (const {restored, ...credit} of expired) {
                // The balance already excludes unposted expired units. Reversed
                // units, however, are available until a new run closes them.
                if (restored) after += credit.days;
                rows.push({...key, ...credit, kind: "lapse", entry_date: period, reason: "comp-off expiry",
                    policy_version_id: version.policy_version_id, source_request_id: null, recorded_by: null});
            }
            balances.push({person_id, leave_type: type.code, before: available, after});
        }
    }
    return {kind: "comp_off_expiry", period, as_of: period, scope_count: persons.length, affected_count: rows.length,
        policy_version_id: rows[0]?.policy_version_id || null, rows, detail: {rows, balances}};
}

// Read each series once per employee. Only scheduled dates during employment
// count. Superseded events are history. Pending leave is shown separately so
// it cannot turn into an absence merely because it awaits a decision.
async function _attendanceAsync(org_id, person_id, from, through) {
    const params = [org_id, person_id, through, from];
    const windows = await dblayer.getQueryOrThrow(
        `SELECT valid_from, valid_to, days FROM working_window
            WHERE org_id=? AND person_id=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)
            ORDER BY valid_from DESC`, params);
    for (const window of windows) window.days = JSON.parse(window.days);
    const employment = await dblayer.getQueryOrThrow(
        `SELECT valid_from, valid_to FROM employment
            WHERE org_id=? AND person_id=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)
                AND status NOT IN ('terminated','exited','ended')`, params);
    const requests = await dblayer.getQueryOrThrow(
        `SELECT from_date, to_date, status, CASE WHEN json_valid(evaluation)
            THEN json_extract(evaluation,'$.duration') END AS duration
            FROM leave_request WHERE org_id=? AND person_id=? AND from_date<=? AND to_date>=?
                AND status IN ('approved','pending')`, params);
    const events = await dblayer.getQueryOrThrow(
        `SELECT DISTINCT e.entry_date FROM time_entry_event e WHERE e.org_id=? AND e.person_id=?
            AND e.entry_date BETWEEN ? AND ? AND e.started_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM time_entry_event newer WHERE newer.org_id=e.org_id
                AND newer.person_id=e.person_id AND newer.supersedes_entry_event_id=e.entry_event_id)`,
        [org_id, person_id, from, through]);
    const present = new Set(events.map(event => event.entry_date));
    const counts = {working_days: 0, attended_days: 0, leave_days: 0, pending_days: 0, absent_days: 0};
    const cursor = new Date(from);
    while (cursor <= Date.parse(through)) {
        const date = cursor.toISOString().slice(0, 10), weekday = cursor.getUTCDay() || 7;
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        const effective = row => row.valid_from <= date && (!row.valid_to || row.valid_to > date);
        if (!employment.some(effective) || !windows.find(effective)?.days.includes(weekday)) continue;
        counts.working_days++;
        let approved = 0, pending = 0;
        for (const request of requests) {
            if (date < request.from_date || date > request.to_date) continue;
            const amount = ["am","pm"].includes(request.duration) ? 0.5 : 1;
            if (request.status == "approved") approved += amount;
            else pending += amount;
        }
        approved = Math.min(approved, 1);
        const attended = present.has(date) ? 1 - approved : 0;
        pending = Math.min(pending, 1 - approved - attended);
        counts.leave_days += approved;
        counts.attended_days += attended;
        counts.pending_days += pending;
        counts.absent_days += 1 - approved - attended - pending;
    }
    return counts;
}

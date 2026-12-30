/**
 * H1 capacity subtracts approved leave and scheduled meetings from each
 * declared shift. Remaining time also accounts for open work in the sprint.
 * H2 uses declared time less leave as its denominator, including meeting time.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const taskvisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);

const RAMP_DAYS = 14;             // excluded from capacity flagging, per H1's own States line
const ROOM_FOR_MORE_RATIO = 0.7;  // designed thresholds, stated plainly rather than hidden in a magic number
const _today = _ => new Date().toISOString().substring(0, 10);
const _nextDay = iso => {const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate()+1); return d.toISOString().substring(0,10);};

async function _cohortAsync(org_id, actor_person_id, board=false) {
    const grants = await permissions.activeGrantsAsync(org_id, actor_person_id, {capability: "workload.read"});
    if (grants.some(g => g.effect == "deny") || !grants.some(g => g.effect == "allow" && g.scope_type == "direct_reports"))
        throw new Error("workload.read is required to read the team board.");
    // Use the same definition of org admin as permissions.countAdminsExcludingAsync.
    // Reading the board must not count as exercising the grant-management action.
    const admin = board ? (await permissions.activeGrantsAsync(org_id, actor_person_id,
        {capability: "capability.grant"})).filter(g => g.scope_type == "org") : [];
    const orgWide = admin.some(g => g.effect == "allow") && !admin.some(g => g.effect == "deny");
    const today = _today();
    const reports = orgWide ? await dblayer.getQueryOrThrow(
        `SELECT person_id, valid_from, status FROM employment WHERE org_id=? AND valid_from<=?
            AND (valid_to IS NULL OR valid_to>?)`, [org_id, today, today]) :
        await spine.directReportsAsOfAsync(org_id, actor_person_id, today);
    return {scope: orgWide ? "org" : "direct_reports",
        reports: reports.filter(p => ["active","probation","notice"].includes(p.status))};
}

// Use a single range query, including meetings crossing midnight. Return
// intervals only, never meeting titles or other attendees, to the calculation.
async function _meetingSpansAsync(org_id, from_date, to_date) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT owner_person_id, attendees, starts_at, ends_at FROM meeting
         WHERE org_id=? AND status='scheduled' AND ends_at>? AND starts_at<? ORDER BY starts_at`,
        [org_id, Date.parse(_addDays(from_date, -1))/1000, Date.parse(_addDays(to_date, 3))/1000]);
    const byPerson = new Map();
    for (const row of rows) {
        for (const id of new Set([row.owner_person_id, ...JSON.parse(row.attendees)])) {
            if (!byPerson.has(id)) byPerson.set(id, []);
            byPerson.get(id).push([row.starts_at, row.ends_at]);
        }
    }
    return byPerson;
}

function _overlapSeconds(meetings, span) {
    let busy = 0, cursor = span.from;
    for (const [start, end] of meetings) {
        if (start >= span.to) break;
        busy += Math.max(0, Math.min(end, span.to) - Math.max(start, cursor));
        cursor = Math.max(cursor, end);
    }
    return busy;
}

async function _capacityForRangeAsync(org_id, person_id, from_date, to_date, meetings=[]) {
    const leaveRows = await leave.approvedLeaveForAsync(org_id, [person_id], from_date, to_date);
    const leave_dates = [];
    let declared = 0, leaveSeconds = 0, leaveDays = 0, busy = 0, everDeclared = false;
    for (let date = from_date; date <= to_date; date = _nextDay(date)) {
        const {window, workday} = await windows.availabilityForDateAsync(org_id, person_id, date);
        if (window) everDeclared = true;
        if (!workday) continue;
        const seconds = ((window.end_minute - window.start_minute + 1440) % 1440 || 1440) * 60;
        declared += seconds;
        const duration = calendar.leaveDuration(leaveRows.filter(row => row.from_date <= date && date <= row.to_date));
        if (duration) {
            leave_dates.push(date);
            const fraction = duration == "full" ? 1 : 0.5;
            leaveDays += fraction;
            leaveSeconds += seconds * fraction;
            if (duration == "full") continue;
        }
        if (meetings.length) {
            const span = windows.windowSpanForDate(window, date);
            const working = windows.availableSpan(span.start_epoch, span.end_epoch, duration);
            busy += Math.min(duration ? seconds/2 : seconds, _overlapSeconds(meetings, working));
        }
    }
    return {declared_seconds: everDeclared ? declared : null, meeting_seconds: busy,
        leave_days: leaveDays, leave_dates, capacity_seconds: everDeclared ? declared - leaveSeconds - busy : null};
}

async function _commitmentsAsync(org_id, person_id, from_date, to_date, access) {
    const visible = access.clause("t");
    const open = await dblayer.getQueryOrThrow(
        `SELECT task_ref, title, estimate_minutes, org_id, created_by, assignee_person_id, project, project_id FROM task t
         WHERE org_id=? AND assignee_person_id=? AND archived_at IS NULL AND status!='done'
           AND (t.project_id IS NULL OR (${visible.sql}))
           AND (due_date IS NULL OR due_date BETWEEN ? AND ?) ORDER BY due_date, task_ref`,
        [org_id, person_id, ...visible.params, from_date, to_date]);
    const missing = open.filter(t => !Number.isFinite(t.estimate_minutes) || t.estimate_minutes < 0);
    const no_estimates = open.length > 0 && missing.length == open.length;
    return {committed_seconds: no_estimates ? null : open.reduce((sum, t) =>
            sum + (Number.isFinite(t.estimate_minutes) && t.estimate_minutes > 0 ? t.estimate_minutes * 60 : 0), 0),
        // Personal commitments still affect capacity. Only readable tasks can be named.
        no_estimates, unestimated_count: missing.length,
        unestimated: missing.filter(access.includes).map(({task_ref, title}) => ({task_ref, title}))};
}

function _flagFor(committed, capacity, ramping, missing) {
    if (ramping || committed == null || capacity == null) return null;
    if (committed > capacity) return "over_capacity";
    if (missing || !capacity) return null;
    if (!committed) return "nothing_scheduled";
    return committed < capacity * ROOM_FOR_MORE_RATIO ? "room_for_more" : null;
}

exports.teamCapacityAsync = async function(org_id, actor_person_id, from_date, to_date) {
    const {reports, scope} = await _cohortAsync(org_id, actor_person_id, true);
    for (const d of [from_date, to_date]) {
        if (typeof d != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) ||
            new Date(d).toISOString().slice(0, 10) != d) throw new Error("Choose valid sprint dates.");
    }
    if (from_date > to_date || Date.parse(to_date) - Date.parse(from_date) >= 93*86400000)
        throw new Error("Choose a period of 1 to 93 days.");
    const people = [];
    let blockedSeconds = 0, openSeconds = 0;
    const meetings = await _meetingSpansAsync(org_id, from_date, to_date);
    const roster = await spine.rosterAsOfAsync(org_id);
    const names = new Map(roster.map(p => [p.person_id, p.display_name]));
    const access = await taskvisibility.scopeAsync(org_id, actor_person_id);
    const can_estimate = access.allowed && (await permissions.checkAsync({org_id, actor_person_id, capability: "task.edit"})).allowed;
    for (const report of reports) {
        const id = report.person_id;
        const [capacity, committed, blocked] = await Promise.all([
            _capacityForRangeAsync(org_id, id, from_date, to_date, meetings.get(id)),
            _commitmentsAsync(org_id, id, from_date, to_date, access),
            tasks.blockedLoadForPersonAsync(org_id, id, access)]);
        const ramping = report.valid_from >= _addDays(_today(), -RAMP_DAYS);
        if (!can_estimate) delete committed.unestimated;
        const total = committed.committed_seconds, available = capacity.capacity_seconds;
        blockedSeconds += blocked.blocked_seconds; openSeconds += blocked.open_seconds;
        people.push({person_id: id, display_name: names.get(id), ...capacity, ...committed, ramping,
            remaining_seconds: available == null || committed.unestimated_count ? null : available - total,
            flag: _flagFor(total, available, ramping, committed.unestimated_count)});
    }
    return {people, scope,
        over_capacity_count: people.filter(p => p.flag == "over_capacity").length,
        nothing_scheduled_count: people.filter(p => p.flag == "nothing_scheduled").length,
        blocked_percent: openSeconds ? Math.round((blockedSeconds/openSeconds)*100) : null};
}

/**
 * H2: three aggregate reports over the caller's direct reports — never a
 * per-person ranking, per the wireframe's own explicit rule.
 * @param {string} org_id The org
 * @param {string} actor_person_id The lead
 * @param {string} from_date ISO date
 * @param {string} to_date ISO date
 * @returns {object} {blocked, estimate_accuracy, utilisation}
 */
exports.teamReportsAsync = async function(org_id, actor_person_id, from_date, to_date) {
    const {reports} = await _cohortAsync(org_id, actor_person_id);
    const personIds = reports.map(r => r.person_id);
    if (!personIds.length) return {blocked: {blocked_seconds: 0, open_seconds: 0, percent: null},
        estimate_accuracy: {ratio: null, tasks_counted: 0},
        utilisation: {billable_seconds: 0, total_seconds: 0, capacity_seconds: 0, unaccounted_seconds: 0}};

    let blockedSeconds = 0, openSeconds = 0;
    let capacitySecondsSum = 0;

    await permissions.requireAsync({org_id, actor_person_id, capability: "task.read"});
    const access = await taskvisibility.scopeAsync(org_id, actor_person_id);
    for (const personId of personIds) {
        const [blocked, capacity] = await Promise.all([
            tasks.blockedLoadForPersonAsync(org_id, personId, access),
            _capacityForRangeAsync(org_id, personId, from_date, to_date)]);
        blockedSeconds += blocked.blocked_seconds; openSeconds += blocked.open_seconds;
        capacitySecondsSum += capacity.capacity_seconds || 0;
    }

    const estimates = await _estimateTotalsAsync(org_id, personIds, access);
    const timeTotals = await _teamTimeTotalsAsync(org_id, personIds, from_date, to_date);

    return {
        blocked: {blocked_seconds: blockedSeconds, open_seconds: openSeconds,
            percent: openSeconds ? Math.round((blockedSeconds/openSeconds)*100) : null},
        estimate_accuracy: {ratio: estimates.estimated ? estimates.logged/estimates.estimated : null, tasks_counted: estimates.counted},
        utilisation: {billable_seconds: timeTotals.billable_seconds, total_seconds: timeTotals.total_seconds,
            capacity_seconds: capacitySecondsSum,
            unaccounted_seconds: Math.max(0, capacitySecondsSum - timeTotals.total_seconds)}
    };
}

/** Count each eligible task once across the whole cohort, including personal
 * work. Aggregate the current ledger entries before weighting by estimate. */
async function _estimateTotalsAsync(org_id, personIds, access) {
    const visible = access.clause("t");
    const [totals] = await dblayer.getQueryOrThrow(
        `WITH measured AS (
            SELECT t.estimate_minutes, SUM(e.duration_seconds) AS seconds
            FROM task t JOIN time_entry_event e ON e.org_id=t.org_id AND e.task_ref=t.task_ref
            WHERE t.org_id=? AND t.assignee_person_id IN (SELECT value FROM json_each(?))
                AND t.archived_at IS NULL AND t.estimate_minutes IS NOT NULL
                AND (t.project_id IS NULL OR (${visible.sql}))
                AND e.entry_event_id NOT IN (SELECT supersedes_entry_event_id FROM time_entry_event
                    WHERE org_id=? AND supersedes_entry_event_id IS NOT NULL)
            GROUP BY t.task_id, t.estimate_minutes
        )
        SELECT SUM(estimate_minutes)*60 AS estimated, SUM(seconds) AS logged, COUNT(*) AS counted
        FROM measured WHERE seconds!=0`, [org_id, JSON.stringify(personIds), ...visible.params, org_id]);
    return totals;
}

/** Billable/total seconds across a cohort's ledger in a range — the same supersession exclusion every read here uses. */
async function _teamTimeTotalsAsync(org_id, person_ids, from_date, to_date) {
    const placeholders = person_ids.map(_ => "?").join(",");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT SUM(duration_seconds) AS total, SUM(CASE WHEN billable=1 THEN duration_seconds ELSE 0 END) AS billable
            FROM time_entry_event
            WHERE org_id=? AND person_id IN (${placeholders}) AND entry_date >= ? AND entry_date <= ?
                AND entry_event_id NOT IN (SELECT supersedes_entry_event_id FROM time_entry_event
                    WHERE org_id=? AND supersedes_entry_event_id IS NOT NULL)`,
        [org_id, ...person_ids, from_date, to_date, org_id]);
    return {total_seconds: rows[0]?.total || 0, billable_seconds: rows[0]?.billable || 0};
}

function _addDays(iso, days) {
    const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().substring(0, 10);
}

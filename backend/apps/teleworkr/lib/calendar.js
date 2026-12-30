/**
 * J6 — the org calendar projection. The one module that reads leave, windows
 * and time together. It answers the E3 board's "person on leave" state and the
 * C5 close's "leave day (excluded from target, labelled)" without any of those
 * modules depending on each other beyond their existing edges.
 *
 * Nothing here is stored: every answer is recomputed from the system of record
 * on each read (A6).
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const taskvisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

const MINUTES_IN_DAY = 1440;
const MAX_CALENDAR_DAYS = 42; // a month grid can span six weeks

/** The caller's own deadlines, including completed tasks, in an inclusive range. */
exports.tasksDueAsync = async function(org_id, actor_person_id, from_date, to_date) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "task.read"});
    for (const date of [from_date, to_date]) {
        if (typeof date != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) != date)
            throw new Error("Task deadlines require valid from_date and to_date values (YYYY-MM-DD).");
    }
    if (from_date > to_date || Date.parse(to_date) - Date.parse(from_date) >= MAX_CALENDAR_DAYS * 86400000)
        throw new Error(`Choose a task deadline range of 1 to ${MAX_CALENDAR_DAYS} days.`);

    // Compare the stored calendar dates directly so local midnight never shifts a deadline.
    const visible = (await taskvisibility.scopeAsync(org_id, actor_person_id)).clause("t");
    return dblayer.getQueryOrThrow(
        `SELECT task_ref, title, due_date, status, due_time_minutes FROM task t
         WHERE ${visible.sql} AND assignee_person_id=? AND due_date BETWEEN ? AND ?
         ORDER BY due_date, due_time_minutes, task_ref`, [...visible.params, actor_person_id, from_date, to_date]);
}

/**
 * Who among these people has approved leave covering the date. The facts come
 * straight from the leave system of record — pending, declined and cancelled
 * requests are not here.
 *
 * @param {string} org_id The org
 * @param {array} person_ids The people
 * @param {string} date ISO date
 * @returns {array} [{person_id, leave_type, from_date, to_date, leave_request_id}]
 */
exports.onLeaveAsync = async function(org_id, person_ids, date) {
    return await leave.approvedLeaveForAsync(org_id, person_ids, date, date);
}

/** Combine one person's approved requests covering a single day. A legacy
 * request remains a full absence. Complementary halves consume one day. */
exports.leaveDuration = function(facts) {
    if (!facts.length) return null;
    const duration = facts[0].duration;
    return (duration == "am" || duration == "pm") &&
        facts.every(f => f.duration == duration && f.from_date == f.to_date) ? duration : "full";
}

/**
 * The labelled facts about one person's day — what C5 prints next to the day
 * and what E3 prints under the person's bar. Public holidays stay null until
 * the org holiday calendar exists (a deliberate, honest absence).
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @param {string} date ISO date
 * @returns {object} {date, leave, public_holiday}
 */
exports.dayFactsAsync = async function(org_id, person_id, date) {
    const leaveFacts = await leave.approvedLeaveForAsync(org_id, [person_id], date, date);
    return {date, leave: leaveFacts.length ? leaveFacts : null, public_holiday: null};
}

/**
 * The E3 team board with leave wired in: the windows overlap projection plus
 * the on-leave people, who are excluded from the shared span and named instead
 * of being treated as working (their bar is a leave label, not hours).
 * Travelling already flows through the window's own kind.
 *
 * @param {string} org_id The org
 * @param {array} person_ids The people
 * @param {string} date ISO date
 * @returns {object} The teamOverlapAsync shape plus on_leave
 */
exports.teamBoardAsync = async function(org_id, person_ids, date) {
    const onLeave = await exports.onLeaveAsync(org_id, person_ids, date);
    const byPerson = new Map(), unavailable = [], fullDays = [];
    for (const fact of onLeave) {
        if (!byPerson.has(fact.person_id)) byPerson.set(fact.person_id, []);
        byPerson.get(fact.person_id).push(fact);
    }
    for (const [person_id, facts] of byPerson) {
        const duration = exports.leaveDuration(facts);
        unavailable.push({person_id, reason: "on_leave", duration});
        if (duration == "full") fullDays.push({...facts[0], duration});
    }
    const board = await windows.teamOverlapAsync(org_id, person_ids, date, {unavailable});
    return {...board, on_leave: fullDays};
}

const _requireTeamAccessAsync = async (org_id, actor_person_id, today) => {
    const actor = await spine.employmentAsOfAsync(org_id, actor_person_id, today);
    if (!["active","probation","notice"].includes(actor?.status)) throw new Error("Active employment is required to view this team.");
};

/** E3 display groups only. Never expose another member's grants or use a
 * display group as authority. The ordinary picker roster remains unchanged. */
exports.teamRosterAsync = async function(org_id, actor_person_id, date) {
    if (typeof date != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) != date)
        throw new Error("Choose a valid team date.");
    await _requireTeamAccessAsync(org_id, actor_person_id, new Date().toISOString().slice(0, 10));
    const rows = await dblayer.getQueryOrThrow(
        `SELECT DISTINCT e.person_id, p.display_name, e.contract_type, g.source_role
        FROM employment e JOIN person p ON p.person_id=e.person_id
        LEFT JOIN capability_grant g ON g.org_id=e.org_id AND g.person_id=e.person_id
            AND g.effect='allow' AND g.revoked_at IS NULL AND g.source_role IN ('admin','hr','lead','employee','guest')
            AND g.valid_from<=? AND (g.valid_to IS NULL OR g.valid_to>?)
            AND NOT EXISTS (SELECT 1 FROM capability_grant d WHERE d.org_id=g.org_id AND d.person_id=g.person_id
                AND d.capability=g.capability AND d.scope_type='org' AND d.effect='deny' AND d.revoked_at IS NULL
                AND d.valid_from<=? AND (d.valid_to IS NULL OR d.valid_to>?))
        WHERE e.org_id=? AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
            AND e.status IN ('active','probation','notice') AND p.pseudonymised_at IS NULL
        ORDER BY e.person_id`, [date, date, date, date, org_id, date, date]);
    const members = new Map();
    for (const {person_id, display_name, contract_type, source_role} of rows) {
        if (!members.has(person_id)) members.set(person_id, {person_id, display_name, contract_type, roles: new Set()});
        if (source_role) members.get(person_id).roles.add(source_role);
    }
    return [...members.values()].map(({person_id, display_name, contract_type, roles}) => {
        // Imports may give contractors the employee bundle for baseline access.
        const external = ["guest", "contractor"].includes(contract_type?.toLowerCase()) ||
            (roles.has("guest") && !roles.has("employee"));
        const role = ["admin", "hr", "lead"].find(key => roles.has(key)) || (external ? "guest" : "employee");
        return {person_id, display_name, role};
    });
};

/**
 * E3 only needs a clock state, never a colleague's time entries, notes or
 * reasons for taking a break. Match the dashboard's UTC day. Both ledgers
 * are append-only, so a closed interval supersedes its open predecessor.
 * Keep this separate from the shared scheduling projection used by interviews.
 */
exports.teamPresenceAsync = async function(org_id, actor_person_id, person_ids, date) {
    const today = new Date().toISOString().slice(0, 10);
    await _requireTeamAccessAsync(org_id, actor_person_id, today);
    // Only show live presence on the viewer's current day. Clock entries retain their UTC ledger date.
    if (date != await profiletime.dateAsync(org_id, actor_person_id)) return null;
    if (!person_ids.length) return {};
    const now = Math.floor(Date.now()/1000);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT e.person_id, CASE
            WHEN EXISTS (SELECT 1 FROM clock_break b
                WHERE b.org_id=e.org_id AND b.person_id=e.person_id AND b.entry_date=?
                    AND b.started_at<=? AND b.ended_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM clock_break newer WHERE newer.org_id=b.org_id
                        AND newer.person_id=b.person_id AND newer.entry_date=b.entry_date
                        AND newer.supersedes_break_id=b.break_id)) THEN 'break'
            WHEN EXISTS (SELECT 1 FROM time_entry_event t
                WHERE t.org_id=e.org_id AND t.person_id=e.person_id AND t.entry_date=?
                    AND t.started_at<=? AND t.ended_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM time_entry_event newer WHERE newer.org_id=t.org_id
                        AND newer.person_id=t.person_id AND newer.entry_date=t.entry_date
                        AND newer.supersedes_entry_event_id=t.entry_event_id)) THEN 'working'
            ELSE 'not_clocked_in' END AS state
        FROM employment e JOIN person p ON p.person_id=e.person_id
        WHERE e.org_id=? AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
            AND e.status IN ('active','probation','notice') AND p.pseudonymised_at IS NULL
            AND e.person_id IN (${person_ids.map(() => "?").join(",")})`,
        [today, now, today, now, org_id, today, today, ...person_ids]);
    return Object.fromEntries(rows.map(row => [row.person_id, row.state]));
}

/**
 * The C5 weekly target: the working time the week asks for, per day, with
 * approved leave days excluded and labelled. The target is the declared window
 * span on each working day — the same projection E3 shows, so the two screens
 * can never disagree about what a day was worth.
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @param {string} week_start Any date inside the week; Monday is derived
 * @returns {object} {week_start, target_seconds, working_days, per_day, excluded_days}
 */
exports.weekTargetAsync = async function(org_id, person_id, week_start) {
    const start = time.weekStartOf(week_start);
    const per_day = [], excluded_days = [];
    let targetSeconds = 0, workingDays = 0;

    for (let i = 0; i < 7; i++) {
        const d = new Date(`${start}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + i);
        const date = d.toISOString().substring(0, 10);

        const leaveFacts = await leave.approvedLeaveForAsync(org_id, [person_id], date, date);
        const duration = exports.leaveDuration(leaveFacts);
        if (duration == "full") {
            const exclusion = {date, reason: "leave", leave_type: leaveFacts[0].leave_type,
                leave_request_id: leaveFacts[0].leave_request_id};
            per_day.push({date, target_seconds: 0, excluded: exclusion});
            excluded_days.push(exclusion); continue;
        }

        const availability = await windows.availabilityForDateAsync(org_id, person_id, date);
        if (!availability.window) {
            const exclusion = {date, reason: "undeclared"};
            per_day.push({date, target_seconds: 0, excluded: exclusion});
            excluded_days.push(exclusion); continue;
        }
        if (!availability.workday) {
            const exclusion = {date, reason: "off_day"};
            per_day.push({date, target_seconds: 0, excluded: exclusion});
            excluded_days.push(exclusion); continue;
        }

        const window = availability.window;
        const end = window.end_minute <= window.start_minute ?
            window.end_minute + MINUTES_IN_DAY : window.end_minute;
        const fraction = duration ? 0.5 : 1;
        const seconds = (end - window.start_minute) * 60 * fraction;
        per_day.push({date, target_seconds: seconds, excluded: null,
            ...(duration ? {unavailable_half: duration, leave_type: leaveFacts[0].leave_type} : {})});
        targetSeconds += seconds; workingDays += fraction;
    }

    return {week_start: start, target_seconds: targetSeconds, working_days: workingDays,
        per_day, excluded_days};
}

/**
 * The A11 clock screen's single read: today's total with the running entry
 * projected to now, the open window's local end, and the day's label. Everything
 * is recomputed from the ledger and the window on every read — the phone shows
 * the same numbers the timesheet will (C5).
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @param {string} date ISO date, defaults to today
 * @returns {object} {date, today_total_seconds, running, window, workday, reason, window_ends_at_minute}
 */
exports.clockStatusAsync = async function(org_id, person_id, date) {
    const day = date || new Date().toISOString().substring(0, 10);
    const availability = await windows.availabilityForDateAsync(org_id, person_id, day);
    const events = time.currentEvents(await time.eventsForDayAsync(org_id, person_id, day));
    const nowSeconds = Math.floor(Date.now()/1000);

    let total = 0, running = null;
    for (const event of events) {
        let seconds = event.duration_seconds;
        if (event.ended_at === null && event.started_at)
            seconds = Math.max(0, nowSeconds - event.started_at);
        total += seconds || 0;
        if (event.ended_at === null && event.started_at)
            running = {entry_event_id: event.entry_event_id, task_ref: event.task_ref,
                started_at: event.started_at, source: event.source, elapsed_seconds: seconds};
    }

    const window = availability.window;
    return {date: day, today_total_seconds: total, running,
        window: window ? {window_id: window.window_id, timezone: window.timezone,
            start_minute: window.start_minute, end_minute: window.end_minute, kind: window.kind} : null,
        workday: availability.workday, reason: availability.reason,
        window_ends_at_minute: window && availability.workday ?
            (window.end_minute <= window.start_minute ? window.end_minute + MINUTES_IN_DAY : window.end_minute)
            : null};
}

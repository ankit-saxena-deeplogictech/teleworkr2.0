/**
 * C1 — the Day board. One screen that answers now / next / how am I doing,
 * without a page change: the clock and what it is bound to, what is due today,
 * who needs you, a presence summary, and the week so far.
 *
 * Nothing here is stored (A6). Every field is projected from clock.js, tasks.js,
 * brief.js, windows.js and time.js on each read, the same discipline as overlap
 * and leave balance — a cached Day board would be wrong the moment a timer stops.
 *
 * What C1's wireframe shows that this does not build: meetings, a free-gap hour
 * spine, and the "block focus time" affordance. There is no calendar-event entity
 * yet — meetings are Phase 3 (F5), and inventing one here to fill a widget would
 * be exactly the failure A8 warns against, stating a fact the product cannot back.
 * Those fields report an honest zero/null and a reason, never a guess.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const clock = require(`${TELEWORKR_CONSTANTS.LIBDIR}/clock.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const taskVisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const brief = require(`${TELEWORKR_CONSTANTS.LIBDIR}/brief.js`);

const NEEDS_YOU_CAP = 5;          // C1: capped at five
const PRESENCE_SAMPLE = 8;        // C1: a summary, not a roster — E3 has the full list

const _today = _ => new Date().toISOString().substring(0, 10);

/**
 * Assembles the Day board for one person on one date.
 * @param {object} request {org_id, person_id, date}
 * @returns {object} The board
 */
exports.boardAsync = async function(request) {
    const {org_id, person_id} = request;
    const day = request.date || await profiletime.dateAsync(org_id, person_id);

    const [work, taskOverview, brief_, presence, week] = await Promise.all([
        // Keep the running session on the same ledger date as the clock API, even after a zone change.
        exports.workAsync(org_id, person_id, request.date),
        _taskOverviewAsync(org_id, person_id, day),
        brief.briefAsync({org_id, person_id}),
        exports.presenceAsync(org_id, person_id),
        _weekAsync(org_id, person_id, day)
    ]);

    return {
        date: day,
        ...work,
        ...taskOverview,
        // honest zero — no calendar-event entity exists yet (see module note)
        meetings: {count: 0, next: null, reason: "not_tracked"},
        focus: {minutes: null, reason: "not_tracked"},
        needs_you: _needsYouFrom(brief_),
        // B4's own full, uncapped card — needs_you above is the same backlog, capped and reordered for C1
        brief: brief_,
        presence,
        week
    };
}

/** The last stopped timer stays identifiable for the rest of the clock day.
 * A later unbound timer replaces it. Manual entries and superseded events do not.
 * Always re-read the task through the caller's current visibility scope. */
exports.workAsync = async function(org_id, person_id, date) {
    const session = await clock.sessionAsync(org_id, person_id, date);
    const result = {clock: session, working_on: null, last_task: null};
    let taskRef = session.running?.task_ref;
    if (!session.running && session.clocked_in_at) {
        const events = time.currentEvents(await time.eventsForDayAsync(org_id, person_id, session.date));
        let last;
        for (const event of events) {
            if (event.source != "timer" || !event.ended_at) continue;
            if (!last || event.ended_at > last.ended_at ||
                (event.ended_at == last.ended_at && event.started_at >= last.started_at)) last = event;
        }
        if (session.on_break && last?.ended_at != session.on_break.started_at) return result;
        taskRef = last?.task_ref;
    }
    if (!taskRef) return result;
    try {
        const task = await tasks.taskSummaryAsync({org_id, actor_person_id: person_id, task_ref: taskRef});
        if (!task) return result;
        const summary = {task_ref: task.task_ref, title: task.title, status: task.status};
        if (!session.running) result.last_task = summary;
        else result.working_on = {...summary, project: task.project,
            due_date: task.due_date, assignee_person_id: task.assignee_person_id,
            estimate_minutes: task.estimate_minutes, logged_seconds: task.logged_seconds,
            session_seconds: session.running.elapsed_seconds};
    } catch (err) {
        // task.read may be denied or revoked mid-session; the clock keeps running
        // regardless (A8) and the strip degrades to naming the ref without detail.
        LOG.warn(`Could not resolve task ${taskRef} for the Day board strip: ${err}`);
        if (session.running) result.working_on = {task_ref: taskRef, title: null, degraded: true};
    }
    return result;
};

/** Count both scopes in one pass over exactly the rows D1 can show. Keep
 * the owner queue separate from watched work in the overnight brief. */
async function _taskOverviewAsync(org_id, person_id, day) {
    const scope = await taskVisibility.scopeAsync(org_id, person_id);
    if (!scope.allowed) return {due_today: null, task_summary: null};
    const visible = scope.clause("t");
    const counts = await dblayer.getQueryOrThrow(
        `SELECT t.status, COUNT(*) AS total, COUNT(CASE WHEN t.assignee_person_id=? THEN 1 END) AS assigned
         FROM task t WHERE ${visible.sql} GROUP BY t.status`, [person_id, ...visible.params]);
    const list = (filters, options) => tasks.listTasksAsync({org_id, actor_person_id: person_id,
        as_of: day, preview: true, filters, page_size: 3, ...options});
    const mine = {view: "assigned"};
    const recent = {sort: "updated", direction: "desc"};
    const [due, overdue, queue, recentMine, recentAll] = await Promise.all([
        list({...mine, due_date: day, unfinished: true}, {page_size: 6}),
        list({...mine, overdue: true}, {page_size: 1}),
        list({...mine, unfinished: true}, {sort: "due_date", direction: "asc"}),
        list(mine, recent),
        list({}, recent)]);
    const preview = result => result.rows.map(({task_ref, title, status, due_date, updated_at}) =>
        ({task_ref, title, status, due_date, updated_at}));
    const summary = (column, recent) => {
        const statuses = Object.fromEntries(Object.values(tasks.STATUS).map(key => [key, 0]));
        for (const row of counts) statuses[row.status] = row[column];
        return {total: counts.reduce((sum, row) => sum + row[column], 0), statuses, recent: preview(recent)};
    };
    return {
        due_today: {count: due.total, overdue_count: overdue.total,
            rows: due.rows.map(({task_ref, title, status, priority}) => ({task_ref, title, status, priority}))},
        task_summary: {assigned: summary("assigned", recentMine), all: summary("total", recentAll),
            queue: {total: queue.total, rows: preview(queue)}}
    };
}

/**
 * Reuses B4's ranked items — blocks you, needs a reply, moved, decided — the same
 * buckets, capped to five and reordered so the person whose window is open now
 * comes first. C1 and B4 read the same backlog; B4 opens the day with it, C1
 * keeps it visible without a page change.
 *
 * Takes the already-assembled brief rather than fetching its own — briefAsync
 * runs several queries, and boardAsync now fetches it once for both this capped
 * widget and the full uncapped card (see boardAsync's own `brief` field).
 */
function _needsYouFrom(assembled) {
    if (assembled.state == "chronological") return {state: "chronological", items: assembled.items.slice(0, NEEDS_YOU_CAP)};

    const items = [...assembled.items].sort((a, b) => {
        const awake = Number(b.other_availability?.online_now) - Number(a.other_availability?.online_now);
        return awake !== 0 ? awake : b.at - a.at;
    }).slice(0, NEEDS_YOU_CAP);

    return {state: items.length ? "normal" : "quiet", items};
}

/**
 * Around now always reflects today's live clocks, even on a dated board.
 * E3 checks employment and returns only eligible, non-pseudonymised people.
 * Use working hours only to distinguish the two off-clock states.
 */
exports.presenceAsync = async function(org_id, person_id) {
    const today = _today();
    const roster = (await spine.rosterAsOfAsync(org_id, today)).filter(row => row.person_id != person_id);
    const states = await calendar.teamPresenceAsync(org_id, person_id, roster.map(row => row.person_id),
        await profiletime.dateAsync(org_id, person_id));
    const counts = {working: 0, break: 0, not_clocked_in: 0, offline: 0};
    const sample = [];
    const now = Math.floor(Date.now()/1000);
    await Promise.all(roster.map(async row => {
        let status = states?.[row.person_id];
        if (!Object.hasOwn(counts, status)) return;
        if (status == "not_clocked_in" && !(await windows.withinWindowAtAsync(org_id, row.person_id, now)).within)
            status = "offline";
        counts[status]++;
        if (status == "working" && sample.length < PRESENCE_SAMPLE)
            sample.push({person_id: row.person_id, display_name: row.display_name});
    }));
    return {online: counts.working, total: Object.keys(states || {}).length, counts, sample};
}

/**
 * The week so far against its target, for the footer link into C5.
 */
async function _weekAsync(org_id, person_id, day) {
    const weekStart = time.weekStartOf(day);
    const [sheet, target] = await Promise.all([
        time.timesheetForOwnerAsync(org_id, person_id, weekStart),
        calendar.weekTargetAsync(org_id, person_id, weekStart)]);
    return {week_start: weekStart, logged_seconds: sheet.totals.total_seconds,
        target_seconds: target.target_seconds, status: sheet.timesheet?.status || "open"};
}

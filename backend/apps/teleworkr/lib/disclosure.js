/**
 * H5 — disclosure. The screen that decides whether people adopt this product or
 * work around it: a live mirror of what each role can see about a person,
 * rendered from the same rules the API enforces, plus the personal access log,
 * self-service export, and retention in concrete numbers.
 *
 * The sees list is never hand-written here — each entry is produced by the same
 * permission check and the same read the rest of the product uses, so the mirror
 * cannot drift from what the API actually returns. The does-not-see list names
 * the never-measured set from the capability ceiling, which is the structural
 * version of the promise, plus the refusals this viewer actually got.
 *
 * The access log is the subject's own: grouped by who acted on their record and
 * what they did, counted, with the last action's time. A one-way audit log is
 * surveillance; this is the two-way half (H4).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const capabilities = require(`${TELEWORKR_CONSTANTS.LIBDIR}/capabilities.js`);
const entityshapes = require(`${TELEWORKR_CONSTANTS.LIBDIR}/entityshapes.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const taskfiles = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskfiles.js`);
const taskVisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);

/**
 * The views the mirror renders, each produced by the same permission check and
 * the same read the rest of the product uses. Add a view here, and the mirror
 * picks it up — the sees list can never drift from what the API returns.
 */
const VIEWS = Object.freeze([
    {key: "weekly_totals", capability: "timesheet.read",
        label: "Weekly total, per-task totals and the billable split",
        render: async (org_id, viewer_person_id, subject_person_id) => {
            const view = await time.timesheetForApproverAsync(org_id, viewer_person_id,
                subject_person_id, time.weekStartOf(_today()));
            return {week_start: time.weekStartOf(_today()), total_seconds: view.totals.total_seconds,
                billable_seconds: view.totals.billable_seconds,
                reconstructed_count: view.totals.reconstructed_count,
                by_task: view.totals.by_task.map(taskRow => ({task_ref: taskRow.task_ref,
                    seconds: taskRow.seconds, reconstructed: taskRow.reconstructed}))};
        }},
    {key: "task_status_and_due_dates", capability: "task.read",
        label: "Task status and due dates",
        render: async (org_id, viewer_person_id, subject_person_id) => {
            const list = await tasks.listTasksAsync({org_id, actor_person_id: viewer_person_id,
                filters: {assignee_person_id: subject_person_id}});
            const subject = await taskVisibility.scopeAsync(org_id, subject_person_id);
            return list.rows.filter(row => !row.project_id || subject.includes(row))
                .map(row => ({task_ref: row.task_ref, title: row.title, status: row.status,
                    due_date: row.due_date, project: row.project_name || row.project}));
        }},
    {key: "leave_dates", capability: "timesheet.read",
        label: "Leave dates",
        render: async () => []}       // the leave module lands with J1–J8; until then the honest answer is none
]);

/**
 * Who has accessed a person's record in the window — grouped by actor and
 * action, with counts and the most recent time. The person's own actions are
 * counted separately; the mirror shows both.
 *
 * @param {object} request {org_id, person_id, days}
 * @returns {object} {accesses, self_count, days}
 */
exports.accessLogAsync = async function(request) {
    const days = request.days || 90;
    const since = _now() - days*86400;
    const rows = await dblayer.getQueryOrThrow(
        `SELECT a.actor_person_id, a.actor_kind, a.action, COUNT(*) AS count, MAX(a.occurred_at) AS last_at,
            p.display_name FROM audit_event a LEFT JOIN person p ON p.person_id = a.actor_person_id
            WHERE a.org_id=? AND a.subject_person_id=? AND a.actor_person_id IS NOT NULL
            AND a.actor_person_id != ? AND a.occurred_at >= ?
            GROUP BY a.actor_person_id, a.action ORDER BY last_at DESC`,
        [request.org_id, request.person_id, request.person_id, since]);

    const own = (await dblayer.getQueryOrThrow(
        `SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND subject_person_id=?
            AND actor_person_id=? AND occurred_at >= ?`,
        [request.org_id, request.person_id, request.person_id, since]))[0].c;

    return {accesses: rows.map(row => ({actor_person_id: row.actor_person_id,
        display_name: row.display_name, actor_kind: row.actor_kind, action: row.action,
        count: row.count, last_at: row.last_at})), self_count: own, days};
}

/**
 * The live mirror: what the viewer sees about the person, and what they do not —
 * both lists generated from the engine, never hand-written.
 *
 * @param {object} request {org_id, person_id, viewer_person_id}
 * @returns {object} {person_id, viewer_person_id, sees, does_not_see}
 */
exports.mirrorAsync = async function(request) {
    const {org_id, person_id, viewer_person_id} = request;
    if (!org_id || !person_id || !viewer_person_id) throw new Error(
        "The mirror needs an org, the person it is about, and the person looking.");

    const sees = {}, does_not_see = [];
    for (const view of VIEWS) {
        const decision = await permissions.checkAsync({org_id, actor_person_id: viewer_person_id,
            capability: view.capability, subject_person_id: person_id});
        if (!decision.allowed) {
            // Keep the original explanation for older clients and expose the
            // message parameters so translated views need not parse prose.
            does_not_see.push({key: view.key, item: view.label, why: decision.reason,
                outcome: decision.outcome, capability: view.capability, as_of: decision.asOf});
            continue;
        }
        sees[view.key] = await view.render(org_id, viewer_person_id, person_id);
    }

    // the working window is team data — it powers the overlap board (E3)
    if (await spine.employmentAsOfAsync(org_id, viewer_person_id)) {
        const window = await windows.getOpenWindowAsync(org_id, person_id);
        if (window) sees.working_window = {timezone: window.timezone, start_minute: window.start_minute,
            end_minute: window.end_minute, days: JSON.parse(window.days), kind: window.kind,
            note: window.note};
    }

    // the never-measured set — the structural refusals, quoted from the ceiling
    for (const [capability, why] of Object.entries(capabilities.CEILING))
        does_not_see.push({item: capability, why});

    // the mirror's own promises, which hold because the data is never collected
    for (const [item, why] of Object.entries(NEVER_COLLECTED))
        does_not_see.push({item, why});

    return {person_id, viewer_person_id, sees, does_not_see};
}

/** Product facts that hold because the data is never collected, stated in-product (M1, P4, F5). */
const NEVER_COLLECTED = Object.freeze({
    "idle minutes": "Never measured.",
    "apps you opened": "Never measured.",
    "focus-block completion rate": "Never a manager metric (C4).",
    "overwork warnings": "Personal signals route to you only (M3).",
    "video notes to other people": "Never shared.",
    "call audio and video": "Telemeet calls run directly between the people on them. The server never receives, records or stores them. Anyone on a call can save a copy to their own computer; everyone on the call is told while that is happening.",
    "anything typed and deleted": "Never collected.",
    "your location": "Not tracked.",
    "whether you are online now": "Presence is summarised, not listed (E3)."
});

/**
 * The concrete perspectives H5's switcher offers — "as your manager sees it",
 * "as HR sees it", "as admin sees it" — each resolved to a real person rather
 * than a role name, because a role with nobody in it should not offer a button.
 * HR and admin are identified by a capability only that role's bundle grants
 * (BUILTIN_ROLES): the same engine that decides the mirror decides who stands
 * in for the role, so the switcher cannot name someone the mirror disagrees with.
 *
 * @param {object} request {org_id, person_id}
 * @returns {object} {viewers: [{person_id, display_name, role}]}, "self" always first
 */
exports.viewersAsync = async function(request) {
    const {org_id, person_id} = request;
    const seen = new Set([person_id]);
    const viewers = [{person_id, display_name: "Yourself", role: "self"}];

    const addIfNewAsync = async (candidate, role) => {
        if (!candidate || seen.has(candidate)) return;
        const person = await spine.getPersonAsync(candidate);
        if (!person) return;
        seen.add(candidate);
        viewers.push({person_id: candidate, display_name: person.display_name || person.email, role});
    };

    await addIfNewAsync(await spine.managerAsOfAsync(org_id, person_id), "manager");

    const hr = await permissions.whoCanAsync(org_id, "leave_policy.publish");
    if (hr.length) await addIfNewAsync(hr[0].person_id, "hr");

    const admin = await permissions.whoCanAsync(org_id, "audit.read_all");
    if (admin.length) await addIfNewAsync(admin[0].person_id, "admin");

    return {viewers};
}

/**
 * Retention in concrete numbers, straight from the entity register — the same
 * source the erasure jobs will run from, so the screen cannot disagree with the
 * product (A6: retention clocks anchor to events, never to calendar dates).
 * @returns {array} [{entity, shape, erasure, keep, anchor, note}]
 */
exports.retentionAsync = async _ => Object.entries(entityshapes.REGISTER)
    .map(([entity, declaration]) => ({entity, shape: declaration.shape,
        erasure: declaration.erasure, keep: declaration.keep, anchor: declaration.anchor,
        note: declaration.note}));

/**
 * Self-service export — "download everything". The person's own record, as a
 * JSON bundle: identity, employment history, working windows, time entries,
 * timesheets with their pins, audit entries about them, and their tasks and
 * comments. No other person's rows, and no other person's permission needed.
 *
 * @param {object} request {org_id, person_id}
 * @returns {object} The bundle
 */
exports.exportMyDataAsync = async function(request) {
    return await _exportBundleAsync(request.org_id, request.person_id);
}

/**
 * The bundle itself — shared by the self-service export above and
 * exportPersonDataAsync below, so the two paths can never produce different
 * shapes for the same person. A plain read, deliberately not exec-aware: it
 * must never run inside audit.performAsync's own transaction, or it deadlocks
 * the same way the M3 evaluator once did (this file's own lesson, reused).
 */
async function _exportBundleAsync(org_id, person_id, viewer=person_id) {
    const person = await spine.getPersonAsync(person_id);
    if (!person) throw new Error(`Person ${person_id} was not found.`);

    const employments = await spine.employmentHistoryAsync(org_id, person_id);
    const workingWindows = await windows.windowHistoryAsync(org_id, person_id);
    const timeEntries = await dblayer.getQueryOrThrow(
        "SELECT * FROM time_entry_event WHERE org_id=? AND person_id=? ORDER BY recorded_at ASC",
        [org_id, person_id]);
    const timesheets = await dblayer.getQueryOrThrow(
        "SELECT * FROM timesheet WHERE org_id=? AND person_id=? ORDER BY week_start ASC", [org_id, person_id]);
    const timesheetEntries = timesheets.length ? await dblayer.getQueryOrThrow(
        `SELECT * FROM timesheet_entry WHERE org_id=? AND timesheet_id IN (${timesheets.map(_ => "?").join(",")})`,
        [org_id, ...timesheets.map(sheet => sheet.timesheet_id)]) : [];
    const auditEntries = await dblayer.getQueryOrThrow(
        `SELECT * FROM audit_event WHERE org_id=? AND (subject_person_id=? OR (actor_person_id=? AND subject_person_id IS NULL))
            ORDER BY occurred_at ASC`,
        [org_id, person_id, person_id]);
    // Keep personal export rights for ungrouped work. Managed task content
    // requires both the subject and the exporting viewer to retain access.
    const subjectAccess = await taskVisibility.scopeAsync(org_id, person_id);
    const readerAccess = viewer == person_id ? subjectAccess : await taskVisibility.scopeAsync(org_id, viewer);
    const subject = subjectAccess.clause("t"), reader = readerAccess.clause("t");
    const scope = `(t.project_id IS NULL OR ((${subject.sql}) AND (${reader.sql})))`;
    const params = [...subject.params, ...reader.params];
    const myTasks = await dblayer.getQueryOrThrow(
        `SELECT t.* FROM task t WHERE t.org_id=? AND (t.assignee_person_id=? OR t.created_by=?)
            AND ${scope} ORDER BY t.created_at ASC`, [org_id, person_id, person_id, ...params]);
    const myComments = await dblayer.getQueryOrThrow(
        `SELECT c.* FROM task_comment c JOIN task t ON t.org_id=c.org_id AND t.task_id=c.task_id
            WHERE c.org_id=? AND c.person_id=? AND ${scope} ORDER BY c.created_at ASC`, [org_id, person_id, ...params]);
    const leaveRequests = await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_request WHERE org_id=? AND person_id=? ORDER BY created_at ASC", [org_id, person_id]);
    const leaveLedger = await dblayer.getQueryOrThrow(
        "SELECT * FROM leave_ledger_entry WHERE org_id=? AND person_id=? ORDER BY entry_date ASC", [org_id, person_id]);
    const signalLedger = await dblayer.getQueryOrThrow(
        "SELECT * FROM signal_ledger_entry WHERE org_id=? AND person_id=? ORDER BY evaluated_for ASC", [org_id, person_id]);
    const wikiPages = await dblayer.getQueryOrThrow(
        "SELECT * FROM wiki_page WHERE org_id=? AND owner_person_id=? ORDER BY created_at ASC", [org_id, person_id]);

    await _maskTaskLinksAsync(org_id, subjectAccess, readerAccess, [...timeEntries, ...timesheetEntries], auditEntries);
    return {meta: {exported_at: _now(), org_id, person_id}, person, employments,
        working_windows: workingWindows, time_entries: timeEntries, timesheets,
        timesheet_entries: timesheetEntries, audit_entries_about_me: auditEntries,
        task_files: await taskfiles.exportAsync(org_id, person_id, viewer),
        tasks: myTasks, comments: myComments, leave_requests: leaveRequests, leave_ledger: leaveLedger,
        wellbeing_signals: signalLedger, wiki_pages: wikiPages};
}

/** Redact only the query results. Historical corrections and approval signatures
 * can carry their own copies of task references, even after a handover. */
async function _maskTaskLinksAsync(org_id, subject, reader, entries, auditEntries) {
    const refs = entries.map(row => row.task_ref);
    const details = new Map();
    for (const row of auditEntries) {
        if (row.object_type == "task") refs.push(row.object_ref);
        if (!row.detail || !["time_entry", "timesheet"].includes(row.object_type)) continue;
        let detail;
        try {detail = JSON.parse(row.detail);}
        catch {row.detail = null; row.redacted = true; continue;}
        if (!detail) continue;
        const links = [detail.from?.task_ref, detail.to?.task_ref];
        if (Array.isArray(detail.by_task)) links.push(...detail.by_task.map(item => item.task_ref));
        refs.push(...links);
        details.set(row, {detail, links});
    }
    const hidden = await time.hiddenTimeRefsAsync(org_id, subject.person_id, reader.person_id, refs);
    const hiddenEvents = new Set();
    for (const row of entries) if (hidden.has(row.task_ref)) {
        hiddenEvents.add(row.entry_event_id);
        for (const key of ["task_ref", "project", "note", "client_code", "category", "signal", "reason", "client_event_id"])
            if (Object.hasOwn(row, key)) row[key] = null;
    }
    for (const row of auditEntries) {
        const linked = details.get(row);
        const hideObject = (row.object_type == "task" && hidden.has(row.object_ref)) ||
            (row.object_type == "task_project" && (!subject.projects.has(row.object_ref) || !reader.projects.has(row.object_ref)));
        if (!hideObject && !(row.object_type == "time_entry" && hiddenEvents.has(row.object_ref)) &&
            !linked?.links.some(ref => hidden.has(ref))) continue;
        if (hideObject) row.object_ref = null;
        row.reason = null;
        row.redacted = true;
        if (row.object_type == "timesheet" && linked) {
            // Keep the signed week's date and totals, omit its per-task breakdown.
            delete linked.detail.by_task;
            row.detail = JSON.stringify(linked.detail);
        } else row.detail = null;
    }
}

/**
 * Exports another person's record — the manager/HR/admin half of export,
 * gated on person_data.export. The read happens entirely outside any
 * transaction (see _exportBundleAsync's own note); audit.performAsync is
 * used only to write the signature afterward.
 *
 * @param {object} request {org_id, actor_person_id, person_id, reason, step_up_verified}
 * @returns {object} The same bundle shape exportMyDataAsync produces
 * @throws If the actor's grant does not cover this person, or no reason is given
 */
exports.exportPersonDataAsync = async function(request) {
    const {org_id, actor_person_id, person_id, reason, step_up_verified} = request;
    await permissions.requireAsync({org_id, actor_person_id,
        capability: "person_data.export", subject_person_id: person_id});

    const bundle = await _exportBundleAsync(org_id, person_id, actor_person_id);

    await audit.performAsync({
        org_id, actor_person_id, capability: "person_data.export", subject_person_id: person_id,
        reason, step_up_verified,
        audit: {action: "person_data.exported", object_type: "person", object_ref: person_id,
            subject_person_id: person_id, reason, detail: {}},
        action: async _exec => "exported"});

    return bundle;
}

exports.VIEWS = VIEWS;

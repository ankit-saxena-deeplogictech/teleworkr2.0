/**
 * D1/D2 — the task domain.
 *
 * The task row is mutable; everything around it is an edge or an append-only
 * log. Blocks, subtasks and duplicates are relations with their own timestamps
 * and reasons — that is what makes "blocked 6 days" answerable. Blocked without
 * a reason is just a colour (D1), so a blocks relation requires one, and a task
 * cannot be put in the blocked status without an active block relation.
 *
 * The task time log is projected from the time ledger by task_ref — never
 * duplicated, always carrying each entry's source (D2). Logged totals count only
 * the current version of each entry, the same projection rule the timesheet uses.
 *
 * Reassignment and deletion run through the H4 wrapper: they are always-audited
 * capabilities, and a failed audit write rolls them back.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const taskrefs = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskrefs.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const events = require(`${TELEWORKR_CONSTANTS.LIBDIR}/events.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);

const STATUS = Object.freeze({TO_DO: "to_do", IN_PROGRESS: "in_progress", IN_REVIEW: "in_review",
    DONE: "done", BLOCKED: "blocked"});
const PRIORITIES = Object.freeze({URGENT: "urgent", HIGH: "high", MEDIUM: "medium", LOW: "low"});
const RELATIONS = Object.freeze({BLOCKS: "blocks", SUBTASK: "subtask", DUPLICATE: "duplicate"});
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const EDITABLE = ["title", "description", "project", "project_id", "status", "priority",
    "due_date", "due_time_minutes", "estimate_minutes", "recurring_rule"];

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);

function _denied(decision) {
    return Object.assign(new Error("Permission denied. You cannot access this task."), {code: "forbidden",
        decision: decision || {outcome: "denied"}});
}

async function _readScopeAsync(request) {
    const scope = await visibility.scopeAsync(request.org_id, request.actor_person_id);
    if (!scope.allowed) throw _denied(scope.decision.allowed ? null : scope.decision);
    return scope;
}

/** A permission check that refuses with the decision attached. */
async function _requireAsync(org_id, actor_person_id, capability) {
    const decision = await permissions.checkAsync({org_id, actor_person_id, capability});
    if (!decision.allowed) throw Object.assign(new Error(
        `${capability} refused: ${decision.reason} ${decision.who_can||""}`), {decision});
    return decision;
}

// ---------------------------------------------------------------------------
// creating
// ---------------------------------------------------------------------------

// task.read is org-scoped. Check active grants in bulk without recording a
// permission use for every potential recipient. Recheck on the write connection.
async function _eligibleAsync(org_id, actor, target, exec, project=null) {
    const today = _today();
    const sql = `SELECT p.person_id, p.display_name
        FROM employment e JOIN person p ON p.person_id=e.person_id
        JOIN capability_grant g ON g.org_id=e.org_id AND g.person_id=e.person_id
        WHERE e.org_id=? AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
          AND e.status IN ('active','probation','notice') AND p.person_id ${target ? "=" : "<>"} ?
          AND NOT EXISTS (SELECT 1 FROM capability_grant d WHERE d.org_id=e.org_id AND d.person_id=e.person_id
              AND d.capability='task.read' AND d.effect='deny' AND d.scope_type='project' AND d.scope_ref=?
              AND d.revoked_at IS NULL AND d.valid_from<=? AND (d.valid_to IS NULL OR d.valid_to>?))
          AND g.capability='task.read' AND g.scope_type='org' AND g.revoked_at IS NULL
          AND g.valid_from<=? AND (g.valid_to IS NULL OR g.valid_to>?)
        GROUP BY p.person_id,p.display_name
        HAVING COUNT(*)=SUM(CASE WHEN g.effect='allow' THEN 1 ELSE 0 END)
        ORDER BY p.display_name,p.person_id`;
    const params = [org_id, today, today, target || actor || "", project, today, today, today, today];
    return exec ? exec.getQuery(sql, params) : dblayer.getQueryOrThrow(sql, params);
}

/** Review unfinished assignments without expanding task or directory access.
 * Keep owners with expired employment so that their work can still be moved. */
exports.handoverAsync = async function(org_id, actor_person_id) {
    const scope = await _readScopeAsync({org_id, actor_person_id});
    if (!scope.admin) throw _denied();
    await _requireAsync(org_id, actor_person_id, "people.import");
    await _requireAsync(org_id, actor_person_id, "task.assign");
    const visible = scope.clause("t"), today = _today();
    return dblayer.getQueryOrThrow(`SELECT p.person_id, p.display_name, e.status, e.source, COUNT(*) AS open_count
        FROM task t JOIN person p ON p.person_id=t.assignee_person_id
        LEFT JOIN employment e ON e.employment_id=(SELECT current.employment_id FROM employment current
            WHERE current.org_id=t.org_id AND current.person_id=p.person_id
            AND current.valid_from<=? AND (current.valid_to IS NULL OR current.valid_to>?)
            ORDER BY current.valid_from DESC LIMIT 1)
        WHERE ${visible.sql} AND t.status<>'done'
        GROUP BY p.person_id
        ORDER BY CASE WHEN e.status IN ('active','probation','notice') THEN 1 ELSE 0 END,
            p.display_name COLLATE NOCASE, p.person_id`, [today, today, ...visible.params]);
}

exports.assigneesAsync = async function(org_id, actor_person_id, task_ref, project_id) {
    const scope = await _readScopeAsync({org_id, actor_person_id});
    if (task_ref) {
        // Transferring existing work requires assign, not create. Include the
        // caller when eligible so a teammate can hand work back to themselves.
        await _requireAsync(org_id, actor_person_id, "task.assign");
        const task = await _taskByRefViaAsync(null, org_id, task_ref, scope);
        if (!task) throw new Error("Task not found.");
        if (task.project_id) return projects.assigneesAsync(org_id, task.project_id, actor_person_id, task.project);
        return _eligibleAsync(org_id, null, null, null, task.project);
    }
    await _requireAsync(org_id, actor_person_id, "task.create");
    const decision = await permissions.checkAsync({org_id, actor_person_id, capability: "task.assign"});
    if (!decision.allowed) return [];
    if (project_id) return (await projects.assigneesAsync(org_id, project_id, actor_person_id))
        .filter(p => p.person_id != actor_person_id);
    return _eligibleAsync(org_id, actor_person_id);
}

async function _checkAssigneeViaAsync(exec, org_id, person_id, project) {
    if (typeof person_id != "string" || !person_id || !(await _eligibleAsync(org_id, null, person_id, exec, project)).length)
        throw new Error("That assignee is unavailable. Choose a current team member with task access.");
}

async function _requireCreateAsync({org_id, actor_person_id, assignee_person_id}) {
    await _requireAsync(org_id, actor_person_id, "task.create");
    if (assignee_person_id && assignee_person_id !== actor_person_id)
        await _requireAsync(org_id, actor_person_id, "task.assign");
}

async function _createViaAsync(exec, row) {
    const assigned = row.assignee_person_id !== row.created_by;
    await _checkAssigneeViaAsync(exec, row.org_id, row.assignee_person_id, row.project);
    if (row.project_id != null) {
        await projects.requireAccessViaAsync(exec, row.org_id, row.project_id, row.created_by);
        const project = await projects.requireActiveViaAsync(exec, row.org_id, row.project_id, row.assignee_person_id);
        row.project_name = project.name;
    }
    row.task_ref = await taskrefs.reserveViaAsync(exec, row.org_id, row.task_id);
    await _insertTaskViaAsync(exec, row);
    await _appendEventViaAsync(exec, row.org_id, row.task_id, row.created_by,
        "task.created", {title: row.title, task_ref: row.task_ref, assignee_person_id: row.assignee_person_id});
    if (assigned) await audit.insertEntryViaAsync(exec, {
        org_id: row.org_id, actor_person_id: row.created_by, action: "task.assigned",
        object_type: "task", object_ref: row.task_ref, subject_person_id: row.assignee_person_id,
        detail: {to: row.assignee_person_id}
    }, await permissions.effectivePermissionsAsync(row.org_id, row.created_by, _today(), exec));
    return row;
}

/**
 * Creates a task. The reference is sequential per org — TASK-1, TASK-2 — and is
 * reserved permanently in the same transaction as the insert.
 *
 * @param {object} task {org_id, actor_person_id, title, description, project,
 *      status, priority, assignee_person_id, due_date, due_time_minutes,
 *      estimate_minutes, recurring_rule}
 * @returns The created task
 */
exports.createTaskAsync = async function(task) {
    const scope = await _readScopeAsync(task);
    if (scope.denied.includes(task.project)) throw _denied();
    await _requireCreateAsync(task);
    const row = _prepareTask(task, {created_by: task.actor_person_id,
        assignee_person_id: task.assignee_person_id || task.actor_person_id});

    const result = await dblayer.runInTransactionAsync(exec => _createViaAsync(exec, row));

    if (result.assignee_person_id && result.assignee_person_id != result.created_by) try {
        await notifications.notifyAsync({org_id: result.org_id, category: "task_assigned",
            recipient_person_id: result.assignee_person_id, actor_person_id: result.created_by,
            payload: {task_ref: result.task_ref}, object_ref: result.task_id});
    } catch (err) {LOG.error(`Could not raise task_assigned for ${result.task_ref}: ${err}`);}

    return result;
}

/**
 * Adds a subtask: a real task row plus a subtask relation from the parent.
 * @param {object} request {org_id, actor_person_id, parent_task_ref, ...task fields}
 * @returns {object} {parent, child, relation}
 */
exports.addSubtaskAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    await _requireCreateAsync(request);
    const result = await dblayer.runInTransactionAsync(async exec => {
        const parent = await _taskByRefViaAsync(exec, request.org_id, request.parent_task_ref, scope);
        if (!parent) throw new Error(`Parent task ${request.parent_task_ref} was not found.`);

        const child = _prepareTask({...request, project_id: parent.project_id, assignee_person_id:
            request.assignee_person_id || request.actor_person_id},
            {created_by: request.actor_person_id});
        await _createViaAsync(exec, child);

        const relation = await _insertRelationViaAsync(exec, {org_id: request.org_id,
            from_task_id: parent.task_id, to_task_id: child.task_id,
            relation_type: RELATIONS.SUBTASK, created_by: request.actor_person_id});
        await _appendEventViaAsync(exec, request.org_id, parent.task_id, request.actor_person_id,
            "task.subtask_added", {subtask: child.task_ref});
        return {parent, child, relation};
    });

    if (result.child.assignee_person_id && result.child.assignee_person_id != request.actor_person_id) try {
        await notifications.notifyAsync({org_id: request.org_id, category: "task_assigned",
            recipient_person_id: result.child.assignee_person_id, actor_person_id: request.actor_person_id,
            payload: {task_ref: result.child.task_ref}, object_ref: result.child.task_id});
    } catch (err) {LOG.error(`Could not raise task_assigned for ${result.child.task_ref}: ${err}`);}

    return result;
}

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

/**
 * The task list with exact counts (D1: "5 of 41", never just five rows). Blocked
 * rows name their blocker, its reason and how long it has blocked them, inline.
 *
 * @param {object} request {org_id, actor_person_id, filters {status, project,
 *      assignee_person_id, created_by, priority, overdue, due_date, unfinished, q}, sort, direction, page, page_size}
 * @returns {object} {rows, total, page, page_size}
 */
exports.listTasksAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    const filters = request.filters || {};
    const page = request.page ?? 1, pageSize = request.page_size ?? 50;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
        pageSize > 200 || !Number.isSafeInteger(page*pageSize)) throw new Error("Invalid task page or page size.");
    const sort = request.sort ?? "created", direction = request.direction ?? "desc";
    const sorts = {created: "task.created_at", updated: "task.updated_at", due_date: "task.due_date IS NULL, task.due_date",
        priority: "CASE task.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END"};
    if (typeof sort != "string" || !Object.hasOwn(sorts, sort) || !["asc", "desc"].includes(direction))
        throw new Error("Invalid task sort.");
    let order = `${sorts[sort]} ${direction}, CAST(substr(task.task_ref,6) AS INTEGER) ${direction}, task.task_ref`;
    const orderParams = [];

    let {sql: where, params} = scope.clause("task");
    if (filters.view == "assigned") {where += " AND task.assignee_person_id=?"; params.push(request.actor_person_id);}
    else if (filters.view == "created") {where += " AND task.created_by=?"; params.push(request.actor_person_id);}
    else if (filters.view == "watching") {
        where += " AND EXISTS (SELECT 1 FROM task_watcher w WHERE w.org_id=task.org_id AND w.task_id=task.task_id AND w.person_id=?)";
        params.push(request.actor_person_id);
    }
    if (filters.status) {where += " AND task.status=?"; params.push(filters.status);}
    if (filters.created_by) {where += " AND task.created_by=?"; params.push(filters.created_by);}
    if (filters.priority) {where += " AND task.priority=?"; params.push(filters.priority);}
    if (filters.project_id) {where += " AND task.project_id=?"; params.push(filters.project_id);}
    if (filters.ungrouped) where += " AND task.project_id IS NULL AND COALESCE(trim(task.project), '')=''";
    if (filters.project) {where += " AND task.project_id IS NULL AND task.project=?"; params.push(filters.project);}
    if (filters.assignee_person_id) {where += " AND task.assignee_person_id=?"; params.push(filters.assignee_person_id);}
    if (filters.unfinished) where += " AND task.status != 'done'";
    if (filters.overdue) {where += " AND task.due_date < ? AND task.status NOT IN ('done','blocked')"; params.push(request.as_of || await profiletime.dateAsync(request.org_id, request.actor_person_id));}
    if (filters.due_date) {_validateDate(filters.due_date); where += " AND task.due_date=?"; params.push(filters.due_date);}
    if (filters.q) {
        if (typeof filters.q != "string" || filters.q.length > 200) throw new Error("Search with up to 200 characters.");
        const text = filters.q.trim(), ref = taskrefs.parse(text);
        // Literal matching keeps %, _ and other punctuation meaningful.
        where += " AND (task.task_ref=? OR instr(lower(task.title),lower(?)) OR instr(lower(task.description),lower(?)))";
        params.push(ref, text, text);
        if (ref) {
            order = "task.task_ref=? DESC, " + order;
            orderParams.push(ref);
        }
    }

    const total = (await dblayer.getQueryOrThrow(`SELECT COUNT(*) AS c FROM task WHERE ${where}`, params))[0].c;
    const rows = await dblayer.getQueryOrThrow(
        `SELECT task.*, p.display_name AS assignee_name, cp.display_name AS created_by_name
            FROM task
            LEFT JOIN person p ON p.person_id = task.assignee_person_id
            LEFT JOIN person cp ON cp.person_id = task.created_by
            WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
        [...params, ...orderParams, pageSize, (page-1)*pageSize]);

    for (const row of rows) if (row.project_id) row.project_name = scope.projects.get(row.project_id).label;
    if (request.preview) return {rows, total, page, page_size: pageSize};
    return {rows: await _withBlockedOnAsync(request.org_id, rows, scope),
        logged_seconds: await _loggedByTaskRefAsync(request.org_id, rows),
        total, page, page_size: pageSize, ...(request.options ? {options: await _filterOptionsAsync(scope)} : {})};
}

// Filter choices cover accessible work across pages, including former owners
// and reporters. They must not depend on permission to create or transfer.
async function _filterOptionsAsync(scope) {
    const visible = scope.clause("t");
    const choices = await dblayer.getQueryOrThrow(`
        WITH visible AS (SELECT CASE WHEN project_id IS NULL THEN project END AS project, assignee_person_id, created_by FROM task t WHERE ${visible.sql})
        SELECT DISTINCT 'projects' AS kind, project AS id, project AS label FROM visible WHERE trim(project)!=''
        UNION ALL SELECT DISTINCT 'owners', p.person_id, p.display_name FROM visible v JOIN person p ON p.person_id=v.assignee_person_id
        UNION ALL SELECT DISTINCT 'reporters', p.person_id, p.display_name FROM visible v JOIN person p ON p.person_id=v.created_by
        ORDER BY label COLLATE NOCASE, id`, visible.params);
    const options = {projects: [], managed: [...scope.projects.values()], admin: scope.admin, owners: [], reporters: []};
    for (const {kind, id, label} of choices) options[kind].push({id, label});
    return options;
}

/**
 * Everything the D2 drawer needs: the task, its relations both ways, watchers,
 * comments, the activity trail, and the time log projected from the ledger.
 * @param {object} request {org_id, actor_person_id, task_ref}
 */
/**
 * The bare task row plus its live logged time, for a widget that needs to name a
 * task without pulling its relations, comments and events (taskDetailAsync).
 * The C1 clock strip is the reason this exists: it names the task the timer is
 * bound to, nothing more.
 * @param {object} request {org_id, actor_person_id, task_ref}
 * @returns The task, with logged_seconds, or null
 */
exports.taskSummaryAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    const task = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!task) return null;
    const timeLog = await time.eventsForTaskAsync(request.org_id, task.task_ref);
    return {...task, logged_seconds: _currentLoggedSeconds(timeLog, _now())};
}

exports.taskDetailAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    const task = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!task) throw Object.assign(new Error(`Task ${request.task_ref} was not found.`), {code: "not_found"});

    const other = scope.clause("t");
    const relations = await dblayer.getQueryOrThrow(
        `SELECT r.* FROM task_relation r JOIN task t
            ON t.task_id=CASE WHEN r.from_task_id=? THEN r.to_task_id ELSE r.from_task_id END
            WHERE r.org_id=? AND (r.from_task_id=? OR r.to_task_id=?) AND ${other.sql} ORDER BY r.created_at DESC`,
        [task.task_id, request.org_id, task.task_id, task.task_id, ...other.params]);
    const blockers = [], blocks = [];
    for (const relation of relations) {
        if (relation.relation_type != RELATIONS.BLOCKS) continue;
        if (relation.to_task_id == task.task_id && !relation.resolved_at) blockers.push(relation);
        if (relation.from_task_id == task.task_id) blocks.push(relation);
    }
    const subtasks = [];
    for (const relation of relations) {
        if (relation.relation_type == RELATIONS.SUBTASK && relation.from_task_id == task.task_id)
            subtasks.push(await _taskByIdViaAsync(null, relation.to_task_id));
    }
    const enrich = async relation => ({
        ...relation, reason: relation.reason,
        task: await _taskByIdViaAsync(null,
            relation.from_task_id == task.task_id ? relation.to_task_id : relation.from_task_id)});
    const watchers = await dblayer.getQueryOrThrow(
        `SELECT w.*, p.display_name FROM task_watcher w LEFT JOIN person p ON p.person_id=w.person_id WHERE w.task_id=?`,
        [task.task_id]);
    const comments = await dblayer.getQueryOrThrow(
        `SELECT c.*, p.display_name FROM task_comment c LEFT JOIN person p ON p.person_id=c.person_id
            WHERE c.task_id=? ORDER BY c.created_at ASC`, [task.task_id]);
    const events = await dblayer.getQueryOrThrow(
        `SELECT e.*, p.display_name FROM task_event e LEFT JOIN person p ON p.person_id=e.actor_person_id
            WHERE e.task_id=? ORDER BY e.created_at ASC, e.rowid ASC`, [task.task_id]);

    // Event payloads may retain references to a child or blocker after reassignment.
    for (const event of events) {
        if (event.action == "task.updated" && event.detail) {
            const data = JSON.parse(event.detail);
            // A move must not expose names or IDs of prior restricted projects.
            if (data.changed?.includes("project_id")) {
                for (const part of [data.from, data.to]) if (part?.project_id) {
                    const group = scope.projects.get(part.project_id);
                    if (group) part.project_id = group.label;
                    else delete part.project_id;
                }
                event.detail = JSON.stringify(data);
            }
        }
        if (scope.all) continue;
        if (["task.subtask_added", "task.unblocked"].includes(event.action)) event.detail = null;
        if (event.action == "task.status_changed" && event.detail) {
            const {from, to, relation_id, reason} = JSON.parse(event.detail);
            const visible = relation_id && relations.some(r => r.task_relation_id == relation_id);
            event.detail = JSON.stringify({from, to, ...(visible ? {reason} : {})});
        }
    }
    const timeLog = await time.eventsForTaskAsync(request.org_id, task.task_ref);

    // names for the drawer, so a screen never renders a raw person id as a label
    const ids = new Set([task.assignee_person_id, task.created_by]);
    for (const event of events) {
        if (!event.detail || !["task.created", "task.assigned"].includes(event.action)) continue;
        let data;
        try {data = JSON.parse(event.detail);} catch {continue;} // unknown historical value
        if (event.action == "task.created") ids.add(data?.assignee_person_id);
        else {ids.add(data?.from); ids.add(data?.to);}
    }
    const names = await dblayer.getQueryOrThrow(
        "SELECT person_id, display_name FROM person WHERE person_id IN (SELECT value FROM json_each(?))",
        [JSON.stringify([...ids].filter(Boolean))]);
    const nameOf = id => names.find(row => row.person_id == id)?.display_name || null;

    return {managed: [...scope.projects.values()], can_manage: scope.admin,
        task: {...task, assignee_name: nameOf(task.assignee_person_id),
            created_by_name: nameOf(task.created_by)},
        blockers: await Promise.all(blockers.map(enrich)), blocks: await Promise.all(blocks.map(enrich)),
        subtasks, watchers, watching: watchers.some(watcher => watcher.person_id == request.actor_person_id),
        comments, events, assignee_names: Object.fromEntries(names.map(p => [p.person_id, p.display_name])), time_log: timeLog,
        logged_seconds: _currentLoggedSeconds(timeLog, _now())};
}

/**
 * The "blocked drag" a person is carrying (M1): the share of their currently
 * open task-time spent blocked. Reuses the same blocked_seconds calculation
 * `_withBlockedOnAsync` already does per task, aggregated across the person's
 * open work instead of shown per row. No capability check of its own — this
 * is a plain read helper for another module's already-gated caller, the same
 * layering `windows.js`/`leave.js` already use for each other.
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @returns {object} {blocked_seconds, open_seconds, ratio} — ratio is null with no open work
 */
exports.blockedLoadForPersonAsync = async function(org_id, person_id, access) {
    const now = _now();
    const openTasks = (await dblayer.getQueryOrThrow(
        `SELECT * FROM task WHERE org_id=? AND assignee_person_id=? AND archived_at IS NULL AND status != 'done'`,
        [org_id, person_id])).filter(t => !access || !t.project_id || access.includes(t));
    if (!openTasks.length) return {blocked_seconds: 0, open_seconds: 0, ratio: null};

    const blockedIds = openTasks.filter(task => task.status == STATUS.BLOCKED).map(task => task.task_id);
    let blockedSeconds = 0;
    if (blockedIds.length) {
        const relations = await dblayer.getQueryOrThrow(
            `SELECT to_task_id, MIN(created_at) AS since FROM task_relation
                WHERE org_id=? AND to_task_id IN (${blockedIds.map(_ => "?").join(",")})
                    AND relation_type='blocks' AND resolved_at IS NULL GROUP BY to_task_id`,
            [org_id, ...blockedIds]);
        blockedSeconds = relations.reduce((sum, relation) => sum + Math.max(0, now - relation.since), 0);
    }
    const openSeconds = openTasks.reduce((sum, task) => sum + Math.max(0, now - task.created_at), 0);
    return {blocked_seconds: blockedSeconds, open_seconds: openSeconds,
        ratio: openSeconds ? blockedSeconds/openSeconds : null};
}

// ---------------------------------------------------------------------------
// updating
// ---------------------------------------------------------------------------

/**
 * Updates task fields. A status change appends a task_event with the before and
 * after; the blocked status is refused without an active block relation, because
 * blocked without a blocker is just a colour (D1).
 *
 * @param {object} request {org_id, actor_person_id, task_ref, changes}
 * @returns The updated task
 */
exports.updateTaskAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    await _requireAsync(request.org_id, request.actor_person_id, "task.edit");
    const unknown = Object.keys(request.changes).filter(key => !EDITABLE.includes(key));
    if (unknown.length) throw new Error(`Unknown task fields: ${unknown.join(", ")}.`);

    return await dblayer.runInTransactionAsync(async exec => {
        const task = await _taskByRefViaAsync(exec, request.org_id, request.task_ref, scope);
        if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
        const changes = {...request.changes};
        if (changes.due_date === null && changes.due_time_minutes === undefined) changes.due_time_minutes = null;
        _validateFields(changes, task);
        // A reviewed link never overwrites the original label. Moving work
        // between access boundaries is reserved for organization admins.
        if (changes.project !== undefined && changes.project !== task.project) {
            if (task.project_id || changes.project_id || scope.denied.includes(changes.project)) throw _denied();
            if (task.assignee_person_id) await _checkAssigneeViaAsync(exec, task.org_id, task.assignee_person_id, changes.project);
        }
        const moving = changes.project_id !== undefined && changes.project_id !== task.project_id;
        if (moving && !scope.admin) throw _denied();
        const destination = moving ? changes.project_id : task.project_id;
        if (destination && (moving || (task.status == STATUS.DONE && changes.status && changes.status != STATUS.DONE))) {
            const project = await projects.requireAccessViaAsync(exec, task.org_id, destination, request.actor_person_id);
            if (!project.active) throw new Error("This project is inactive. Choose an active project.");
            if (task.assignee_person_id) await projects.requireActiveViaAsync(exec, task.org_id, destination, task.assignee_person_id);
        }
        if (changes.status !== undefined && (changes.status == STATUS.BLOCKED || task.status == STATUS.BLOCKED)) {
            const active = await exec.getQuery(
                `SELECT reason FROM task_relation WHERE org_id=? AND to_task_id=? AND relation_type='blocks' AND resolved_at IS NULL`,
                [request.org_id, task.task_id]);
            if (changes.status == STATUS.BLOCKED && !active.some(row => row.reason?.trim())) throw new Error(
                "Blocked without a blocker is just a colour (D1). Create the block relation first.");
            if (changes.status != STATUS.BLOCKED && active.length)
                throw new Error("Resolve the active blockers before changing status.");
        }

        const keys = Object.keys(changes).filter(key => task[key] !== changes[key]);
        if (!keys.length) return task;
        await exec.runCmd(`UPDATE task SET updated_at=?, ${keys.map(key => key + "=?").join(", ")} WHERE task_id=?`,
            [_now(), ...keys.map(key => changes[key]), task.task_id]);

        if (changes.status !== undefined && changes.status != task.status)
            await _appendEventViaAsync(exec, request.org_id, task.task_id, request.actor_person_id,
                "task.status_changed", {from: task.status, to: changes.status});
        const fieldChanges = keys.filter(key => key != "status");
        if (fieldChanges.length)
            await _appendEventViaAsync(exec, request.org_id, task.task_id, request.actor_person_id,
                "task.updated", {changed: fieldChanges, from: Object.fromEntries(fieldChanges.map(k => [k, task[k]])),
                    to: Object.fromEntries(fieldChanges.map(k => [k, changes[k]]))});
        return await _taskByIdViaAsync(exec, task.task_id);
    });
}

/**
 * Assigns or reassigns a task. Always audited — assignment changes are the ones
 * people dispute — and the audit write failing rolls the assignment back.
 * @param {object} request {org_id, actor_person_id, task_ref, assignee_person_id}
 */
exports.assignTaskAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    let previousAssignee = null, taskId = null;
    const result = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "task.assign",
        audit: {action: "task.assigned", object_type: "task", object_ref: request.task_ref,
            subject_person_id: request.assignee_person_id, detail: {to: request.assignee_person_id}},
        action: async exec => {
            const task = await _taskByRefViaAsync(exec, request.org_id, request.task_ref, scope);
            if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
            previousAssignee = task.assignee_person_id; taskId = task.task_id;
            if (request.assignee_person_id != null)
                await _checkAssigneeViaAsync(exec, request.org_id, request.assignee_person_id, task.project);
            if (task.project_id && request.assignee_person_id != null)
                await projects.requireActiveViaAsync(exec, request.org_id, task.project_id, request.assignee_person_id, {allowInactive: true});
            await exec.runCmd("UPDATE task SET assignee_person_id=?, updated_at=? WHERE task_id=?",
                [request.assignee_person_id, _now(), task.task_id]);
            await _appendEventViaAsync(exec, request.org_id, task.task_id, request.actor_person_id,
                "task.assigned", {from: task.assignee_person_id, to: request.assignee_person_id});
            return "assigned";
        }});

    if (request.assignee_person_id && request.assignee_person_id != previousAssignee &&
        request.assignee_person_id != request.actor_person_id) try {
        await notifications.notifyAsync({org_id: request.org_id, category: "task_assigned",
            recipient_person_id: request.assignee_person_id, actor_person_id: request.actor_person_id,
            payload: {task_ref: request.task_ref}, object_ref: taskId});
    } catch (err) {LOG.error(`Could not raise task_assigned for ${request.task_ref}: ${err}`);}

    return result;
}

// ---------------------------------------------------------------------------
// relations
// ---------------------------------------------------------------------------

/**
 * Blocks one task on another, with a reason. The blocked task moves to the
 * blocked status automatically — a block that changes nothing is invisible.
 * @param {object} request {org_id, actor_person_id, blocker_task_ref,
 *      blocked_task_ref, reason}
 * @returns The relation
 */
exports.addBlockAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    await _requireAsync(request.org_id, request.actor_person_id, "task.edit");
    if (typeof request.reason != "string" || !request.reason.trim()) throw new Error(
        "A block needs a reason. Blocked without a reason is just a colour (D1).");
    let blockedTask = null, newlyBlockedTaskId = null, blockerAssigneeId = null, blockerTaskId = null;
    const relation = await dblayer.runInTransactionAsync(async exec => {
        const blocker = await _taskByRefViaAsync(exec, request.org_id, request.blocker_task_ref, scope);
        const blocked = await _taskByRefViaAsync(exec, request.org_id, request.blocked_task_ref, scope);
        if (!blocker || !blocked) throw new Error("Both tasks of a block must exist.");
        if (blocked.project_id && blocked.status == STATUS.DONE) {
            const project = await projects.requireAccessViaAsync(exec, blocked.org_id, blocked.project_id, request.actor_person_id);
            if (!project.active) throw new Error("This project is inactive.");
            if (blocked.assignee_person_id) await projects.requireActiveViaAsync(exec, blocked.org_id, blocked.project_id, blocked.assignee_person_id);
        }
        if (blocker.task_id == blocked.task_id) throw new Error("A task cannot block itself.");

        const existing = await exec.getQuery(
            `SELECT * FROM task_relation WHERE org_id=? AND from_task_id=? AND to_task_id=? AND relation_type='blocks' AND resolved_at IS NULL`,
            [request.org_id, blocker.task_id, blocked.task_id]);
        if (existing.length) return existing[0];     // idempotent

        const relation = await _insertRelationViaAsync(exec, {org_id: request.org_id,
            from_task_id: blocker.task_id, to_task_id: blocked.task_id,
            relation_type: RELATIONS.BLOCKS, reason: request.reason.trim(),
            created_by: request.actor_person_id});
        if (blocked.status != STATUS.BLOCKED) {
            await exec.runCmd("UPDATE task SET status='blocked', updated_at=? WHERE task_id=?",
                [_now(), blocked.task_id]);
            await _appendEventViaAsync(exec, request.org_id, blocked.task_id, request.actor_person_id,
                "task.status_changed", {from: blocked.status, to: STATUS.BLOCKED, relation_id: relation.task_relation_id, reason: relation.reason});
            blockedTask = blocked;
            newlyBlockedTaskId = blocked.task_id;
            blockerAssigneeId = blocker.assignee_person_id; blockerTaskId = blocker.task_id;
        }
        return relation;
    });

    if (newlyBlockedTaskId) try {await events.emitAsync({org_id: request.org_id, action: "task.blocked",
        person_id: request.actor_person_id, source: "web", detail: {task_id: newlyBlockedTaskId}});}
    catch (err) {LOG.error(`Could not record a task.blocked event: ${err}`);}

    if (newlyBlockedTaskId && blockerAssigneeId) try {
        await notifications.notifyAsync({org_id: request.org_id, category: "became_blocker",
            recipient_person_id: blockerAssigneeId, actor_person_id: request.actor_person_id,
            payload: {blocker_task_ref: request.blocker_task_ref,
                ...((await visibility.scopeAsync(request.org_id, blockerAssigneeId)).includes(blockedTask) ?
                    {blocked_task_ref: request.blocked_task_ref} : {})},
            object_ref: blockerTaskId});
    } catch (err) {LOG.error(`Could not raise became_blocker for ${request.blocker_task_ref}: ${err}`);}

    return relation;
}

/**
 * Lifts a block. The relation keeps its timestamps — "blocked 6 days" stays
 * answerable — and the task's status is left for a person to move, because
 * unblocking is not the same as knowing what the task should be now.
 * @param {object} request {org_id, actor_person_id, blocker_task_ref, blocked_task_ref}
 */
exports.resolveBlockAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    await _requireAsync(request.org_id, request.actor_person_id, "task.edit");
    const next = request.next_status;
    if (next !== undefined && (!Object.values(STATUS).includes(next) || next == STATUS.BLOCKED))
        throw new Error("Choose a non-blocked next status.");
    let blockedTaskId = null;
    const result = await dblayer.runInTransactionAsync(async exec => {
        const blocker = await _taskByRefViaAsync(exec, request.org_id, request.blocker_task_ref, scope);
        const blocked = await _taskByRefViaAsync(exec, request.org_id, request.blocked_task_ref, scope);
        if (!blocker || !blocked) throw new Error("Both tasks of a block must exist.");
        const active = await exec.getQuery(
            `SELECT task_relation_id, from_task_id FROM task_relation WHERE org_id=? AND to_task_id=?
                AND relation_type='blocks' AND resolved_at IS NULL`, [request.org_id, blocked.task_id]);
        const link = active.find(row => row.from_task_id == blocker.task_id);
        if (!link) throw new Error("This blocker is no longer active. Refresh the task.");
        if (next !== undefined && (active.length != 1 || blocked.status != STATUS.BLOCKED))
            throw new Error("The blockers or status changed. Refresh the task before continuing.");
        await exec.runCmd("UPDATE task_relation SET resolved_at=? WHERE task_relation_id=?", [_now(), link.task_relation_id]);
        await _appendEventViaAsync(exec, request.org_id, blocked.task_id, request.actor_person_id,
            "task.unblocked", {blocker: blocker.task_ref});
        // Older clients choose a status in a separate update. Never infer Done.
        if (next !== undefined) {
            await exec.runCmd("UPDATE task SET status=?, updated_at=? WHERE task_id=?", [next, _now(), blocked.task_id]);
            await _appendEventViaAsync(exec, request.org_id, blocked.task_id, request.actor_person_id,
                "task.status_changed", {from: blocked.status, to: next});
        }
        blockedTaskId = blocked.task_id;
        return "unblocked";
    });

    if (blockedTaskId) try {await events.emitAsync({org_id: request.org_id, action: "task.unblocked",
        person_id: request.actor_person_id, source: "web", detail: {task_id: blockedTaskId}});}
    catch (err) {LOG.error(`Could not record a task.unblocked event: ${err}`);}

    return result;
}

// ---------------------------------------------------------------------------
// watchers, comments, deletion
// ---------------------------------------------------------------------------

/**
 * @param {object} request {org_id, actor_person_id, task_ref}
 * @returns The watcher edge
 */
exports.addWatcherAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    const task = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
    const row = {task_watcher_id: serverutils.generateUUID(false), org_id: request.org_id,
        task_id: task.task_id, person_id: request.actor_person_id, created_at: _now()};
    await dblayer.runCmdOrThrow(
        `INSERT INTO task_watcher (task_watcher_id, org_id, task_id, person_id, created_at) VALUES (?,?,?,?,?)`,
        [row.task_watcher_id, row.org_id, row.task_id, row.person_id, row.created_at]);
    return row;
}

/** @param {object} request {org_id, actor_person_id, task_ref} */
exports.removeWatcherAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    const task = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
    await dblayer.runCmdOrThrow("DELETE FROM task_watcher WHERE task_id=? AND person_id=?",
        [task.task_id, request.actor_person_id]);
    return "unwatched";
}

/**
 * Comments are append-only: there is no edit path. A correction is a new comment.
 * @param {object} request {org_id, actor_person_id, task_ref, body}
 * @returns The comment
 */
exports.addCommentAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    if (!request.body?.trim()) throw new Error("A comment needs a body.");
    const task = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
    const row = {task_comment_id: serverutils.generateUUID(false), org_id: request.org_id,
        task_id: task.task_id, person_id: request.actor_person_id, body: request.body, created_at: _now()};
    await dblayer.runCmdOrThrow(
        `INSERT INTO task_comment (task_comment_id, org_id, task_id, person_id, body, created_at) VALUES (?,?,?,?,?,?)`,
        [row.task_comment_id, row.org_id, row.task_id, row.person_id, row.body, row.created_at]);

    try {await notifications.taskCommentAsync(task, row);}
    catch (err) {LOG.error(`Could not raise task comment for ${task.task_ref}: ${err}`);}

    return row;
}

/**
 * Deletes a task and everything attached to it, audited — H4 logs deletions
 * always, and the audit write failing rolls the deletion back.
 * @param {object} request {org_id, actor_person_id, task_ref}
 */
exports.deleteTaskAsync = async function(request) {
    const scope = await _readScopeAsync(request);
    // The audit row is prepared before its transaction. Retain only the
    // access boundary needed to protect links once the task row is gone.
    const before = await _taskByRefViaAsync(null, request.org_id, request.task_ref, scope);
    if (!before) throw new Error(`Task ${request.task_ref} was not found.`);
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "task.delete",
        audit: {action: "task.deleted", object_type: "task", object_ref: request.task_ref,
            detail: {task_ref: request.task_ref, managed: before.project_id != null}},
        action: async exec => {
            const task = await _taskByRefViaAsync(exec, request.org_id, request.task_ref, scope);
            if (!task) throw new Error(`Task ${request.task_ref} was not found.`);
            if (task.task_id !== before.task_id || task.project_id !== before.project_id)
                throw new Error("The task changed. Refresh it before deleting.");
            const active = await exec.getQuery(`SELECT 1 FROM task_relation
                WHERE org_id=? AND from_task_id=? AND relation_type='blocks' AND resolved_at IS NULL LIMIT 1`,
                [task.org_id, task.task_id]);
            if (active.length) throw new Error("Resolve the tasks this one blocks before deleting it.");
            for (const table of ["task_relation", "task_watcher", "task_comment", "task_event"])
                await exec.runCmd(`DELETE FROM ${table} WHERE ${table == "task_relation" ?
                    "(from_task_id=? OR to_task_id=?)" : "task_id=?"}`,
                    table == "task_relation" ? [task.task_id, task.task_id] : [task.task_id]);
            await exec.runCmd("DELETE FROM task WHERE task_id=?", [task.task_id]);
            return "deleted";
        }});
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function _validateDate(date) {
    const ms = typeof date == "string" && ISO_DATE.test(date) && Date.parse(date);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date || date.startsWith("0000"))
        throw new Error("due_date must be a valid calendar date (YYYY-MM-DD).");
}

// Validate only the fields being written so unrelated legacy values do not
// prevent corrections. Explicit null clears optional fields.
function _validateFields(fields, existing={}) {
    if (Object.hasOwn(fields, "title")) {
        if (typeof fields.title != "string" || !fields.title.trim()) throw new Error("A task needs a title.");
        fields.title = fields.title.trim();
    }
    for (const key of ["description", "project", "project_id", "recurring_rule"])
        if (fields[key] != null && typeof fields[key] != "string") throw new Error(`${key} must be text.`);
    if (fields.project_id === "") throw new Error("Choose a valid project.");
    if (fields.status !== undefined && !Object.values(STATUS).includes(fields.status))
        throw new Error(`Unknown status ${JSON.stringify(fields.status)}.`);
    if (fields.priority !== undefined && !Object.values(PRIORITIES).includes(fields.priority))
        throw new Error(`Unknown priority ${JSON.stringify(fields.priority)}.`);
    const minutes = fields.estimate_minutes;
    if (minutes != null && (!Number.isSafeInteger(minutes) || minutes < 0))
        throw new Error("Task estimates must be whole, non-negative minutes.");
    if (fields.due_date != null) _validateDate(fields.due_date);
    const due = fields.due_time_minutes;
    if (due != null && (!Number.isInteger(due) || due < 0 || due >= 1440 ||
        !(fields.due_date === undefined ? existing.due_date : fields.due_date)))
        throw new Error("A due time needs a date and a whole minute between 0 and 1439.");
}

function _prepareTask(task, overrides) {
    const row = {task_id: serverutils.generateUUID(false), org_id: task.org_id,
        title: task.title, description: task.description || null, project: task.project || null, project_id: task.project_id ?? null,
        status: task.status ?? STATUS.TO_DO, priority: task.priority ?? PRIORITIES.MEDIUM,
        assignee_person_id: overrides.assignee_person_id ?? task.assignee_person_id ?? null,
        created_by: overrides.created_by, created_at: _now(), updated_at: _now(),
        due_date: task.due_date ?? null, due_time_minutes: task.due_time_minutes ?? null,
        estimate_minutes: task.estimate_minutes ?? null,
        recurring_rule: task.recurring_rule || null, archived_at: null};

    _validateFields(row);
    if (row.status == STATUS.BLOCKED) throw new Error("Create the task first, then add a blocker with a reason.");
    return row;
}

async function _insertTaskViaAsync(exec, row) {
    await exec.runCmd(`INSERT INTO task (task_id, org_id, task_ref, title, description, project, project_id, status,
        priority, assignee_person_id, created_by, created_at, updated_at, due_date, due_time_minutes,
        estimate_minutes, recurring_rule, archived_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.task_id, row.org_id, row.task_ref, row.title, row.description, row.project, row.project_id, row.status,
            row.priority, row.assignee_person_id, row.created_by, row.created_at, row.updated_at,
            row.due_date, row.due_time_minutes, row.estimate_minutes, row.recurring_rule, row.archived_at]);
}

async function _insertRelationViaAsync(exec, relation) {
    const row = {task_relation_id: serverutils.generateUUID(false), org_id: relation.org_id,
        from_task_id: relation.from_task_id, to_task_id: relation.to_task_id,
        relation_type: relation.relation_type, reason: relation.reason || null,
        created_at: _now(), created_by: relation.created_by || null, resolved_at: null};
    await exec.runCmd(`INSERT INTO task_relation (task_relation_id, org_id, from_task_id, to_task_id,
        relation_type, reason, created_at, created_by, resolved_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        [row.task_relation_id, row.org_id, row.from_task_id, row.to_task_id, row.relation_type,
            row.reason, row.created_at, row.created_by, row.resolved_at]);
    return row;
}

async function _appendEventViaAsync(exec, org_id, task_id, actor, action, detail) {
    await exec.runCmd(`INSERT INTO task_event (task_event_id, org_id, task_id, actor_person_id, action, detail, created_at)
        VALUES (?,?,?,?,?,?,?)`,
        [serverutils.generateUUID(false), org_id, task_id, actor || null, action,
            detail ? JSON.stringify(detail) : null, _now()]);
}

async function _taskByRefViaAsync(exec, org_id, task_ref, scope) {
    const rows = exec ? await exec.getQuery("SELECT * FROM task WHERE org_id=? AND task_ref=?",
        [org_id, task_ref]) : await dblayer.getQueryOrThrow("SELECT * FROM task WHERE org_id=? AND task_ref=?",
        [org_id, task_ref]);
    if (rows.length && !scope.includes(rows[0])) throw _denied();
    if (rows[0]?.project_id) {
        const id = rows[0].project_id;
        if (exec) await projects.requireAccessViaAsync(exec, org_id, id, scope.person_id);
        rows[0].project_name = scope.projects.get(id).label;
    }
    return rows.length ? rows[0] : null;
}

async function _taskByIdViaAsync(exec, task_id) {
    const rows = exec ? await exec.getQuery("SELECT * FROM task WHERE task_id=?", [task_id]) :
        await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_id=?", [task_id]);
    return rows.length ? rows[0] : null;
}

/** Blocked rows name their blocker, its reason, and how long the block has held. */
async function _withBlockedOnAsync(org_id, rows, scope) {
    const blockedRows = rows.filter(row => row.status == STATUS.BLOCKED);
    if (!blockedRows.length) return rows;
    const placeholders = blockedRows.map(_ => "?").join(",");
    const visible = scope.clause("b");
    const relations = await dblayer.getQueryOrThrow(
        `SELECT r.*, b.task_ref AS blocker_ref, b.title AS blocker_title, b.assignee_person_id AS blocker_assignee
            FROM task_relation r JOIN task b ON b.task_id=r.from_task_id
            WHERE ${visible.sql} AND r.org_id=? AND r.to_task_id IN (${placeholders}) AND r.relation_type='blocks' AND r.resolved_at IS NULL`,
        [...visible.params, org_id, ...blockedRows.map(row => row.task_id)]);
    return rows.map(row => row.status == STATUS.BLOCKED ? {...row,
        blocked_on: relations.filter(relation => relation.to_task_id == row.task_id).map(relation => ({
            blocker: relation.blocker_ref, title: relation.blocker_title,
            reason: relation.reason, since: relation.created_at,
            blocked_seconds: _now() - relation.created_at}))} : row);
}

/** Logged totals by task_ref, counting only the current version of each entry. */
async function _loggedByTaskRefAsync(org_id, rows) {
    const refs = rows.map(row => row.task_ref);
    if (!refs.length) return {};
    const placeholders = refs.map(_ => "?").join(",");
    const sums = await dblayer.getQueryOrThrow(
        `SELECT task_ref, SUM(duration_seconds) AS seconds FROM time_entry_event
            WHERE org_id=? AND task_ref IN (${placeholders})
                AND entry_event_id NOT IN (SELECT supersedes_entry_event_id FROM time_entry_event
                    WHERE org_id=? AND supersedes_entry_event_id IS NOT NULL)
            GROUP BY task_ref`,
        [org_id, ...refs, org_id]);
    return Object.fromEntries(sums.map(row => [row.task_ref, row.seconds]));
}

function _currentLoggedSeconds(events, nowSeconds) {
    const superseded = new Set(events.filter(event => event.supersedes_entry_event_id)
        .map(event => event.supersedes_entry_event_id));
    return events.filter(event => !superseded.has(event.entry_event_id))
        .reduce((sum, event) => sum + event.duration_seconds, 0);
}

exports.STATUS = STATUS;
exports.PRIORITIES = PRIORITIES;
exports.RELATIONS = RELATIONS;

/**
 * Tests D1/D2 — the task domain. Sequential task references, the rule that
 * blocked-without-a-reason is just a colour, relations with their own
 * timestamps, the append-only activity trail and comments, audited reassignment
 * and deletion, and the time log projected from the ledger by task_ref.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests tasks
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const entityshapes = require(`${TELEWORKR_CONSTANTS.LIBDIR}/entityshapes.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const tasksapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/tasks.js`);
const calendarapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/calendar.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Tasks test failed: ${label} ${detail||""}`);}
}

const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success"); return null;}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 80)}`, true); return err;}
}

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "tasks")) {
        LOG.console("Skipping tasks test case, not called.\n"); return true;
    }
    LOG.console("\nD1/D2 tasks\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testCreate(w);
        await _testReadGate(w);
        await _testUpdate(w);
        await _testBlocks(w);
        await _testSubtasks(w);
        await _testAssignAndDelete(w);
        await _testWatchersAndComments(w);
        await _testTimeLog(w);
        await _testAPI(w);
        await _testNotificationWiring(w);
        await _testCalendarDeadlines(w);
        await _testRules(w);
        await _testDiscovery(w);
        await _testVisibility(w);
        await _testAssignment(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  tasks tests threw: ${err}\n`); LOG.error(`Tasks tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nTasks tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

// ---------------------------------------------------------------------------

async function _testCreate(w) {
    LOG.console("\n creating tasks\n");
    const first = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Single-pager web design for APIBot", project: "APIBot", due_date: "2026-08-24"});
    const second = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Charts design-system integration", project: "Dashboard"});
    w.taskRefs = [first.task_ref, second.task_ref];
    _check("task references are sequential per org", first.task_ref == "TASK-1" && second.task_ref == "TASK-2",
        `${first.task_ref}, ${second.task_ref}`);
    _check("the assignee defaults to the creator", first.assignee_person_id == w.alice);
    const createdEvent = await dblayer.getQueryOrThrow(
        "SELECT * FROM task_event WHERE task_id=? AND action='task.created'", [first.task_id]);
    _check("creation lands in the activity trail", createdEvent.length == 1);

    const refused = await _checkThrows("a person with no task.create is refused", _ =>
        tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.erin, title: "Sneak task"}));
    _check("the refusal carries the decision", refused?.decision?.outcome == "no_grant");

    await _checkThrows("a titleless task is refused", _ =>
        tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice, title: "  "}));
    await _checkThrows("an unknown status is refused", _ =>
        tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice, title: "x", status: "vibing"}));
    await _checkThrows("an unknown priority is refused", _ =>
        tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice, title: "x", priority: "critical"}));
    await _checkThrows("a non-ISO due date is refused", _ =>
        tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice, title: "x", due_date: "24/08/2026"}));
}

async function _testReadGate(w) {
    LOG.console("\n reading is gated, counts are exact\n");
    const refused = await _checkThrows("a person with no task.read is refused", _ =>
        tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.erin}));
    _check("the refusal names the capability", Boolean(refused?.decision));

    const list = await tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.alice});
    _check("the list states its exact scope", list.total == 2 && list.rows.length == 2,
        `${list.rows.length} of ${list.total}`);

    const filtered = await tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.alice,
        filters: {project: "APIBot"}});
    _check("filters narrow with an exact count", filtered.total == 1 && filtered.rows.length == 1);
    const byQuery = await tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.alice,
        filters: {q: "Charts"}});
    _check("a text filter finds the row", byQuery.total == 1 && byQuery.rows[0].task_ref == "TASK-2");
}

async function _testUpdate(w) {
    LOG.console("\n updates log their before and after\n");
    const updated = await tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: "TASK-1", changes: {status: "in_progress", project: "APIBot v2"}});
    _check("fields and status update", updated.status == "in_progress" && updated.project == "APIBot v2");

    const events = await dblayer.getQueryOrThrow(
        "SELECT * FROM task_event WHERE task_id=? ORDER BY created_at ASC", [updated.task_id]);
    const statusEvent = events.find(event => event.action == "task.status_changed");
    const fieldEvent = events.find(event => event.action == "task.updated");
    _check("the status transition is logged with the before and after",
        statusEvent && JSON.parse(statusEvent.detail).from == "to_do" &&
        JSON.parse(statusEvent.detail).to == "in_progress");
    _check("field changes are logged separately", fieldEvent &&
        JSON.parse(fieldEvent.detail).changed.includes("project"));

    await _checkThrows("an unknown change field is refused", _ =>
        tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
            task_ref: "TASK-1", changes: {colour: "red"}}));
    const blockedRefusal = await _checkThrows("a blocked status without a blocker is refused", _ =>
        tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
            task_ref: "TASK-1", changes: {status: "blocked"}}));
    _check("the refusal names the D1 rule", /just a colour/.test(blockedRefusal.message));
    await _checkThrows("a person with no task.edit is refused", _ =>
        tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.erin,
            task_ref: "TASK-1", changes: {title: "x"}}));
}

async function _testBlocks(w) {
    LOG.console("\n blocked means blocked on something, with a reason\n");
    await _checkThrows("a block without a reason is refused", _ =>
        tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
            blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-2"}));
    await _checkThrows("a task cannot block itself", _ =>
        tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
            blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-1", reason: "x"}));
    await _checkThrows("both ends of a block must exist", _ =>
        tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
            blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-999", reason: "x"}));

    const relation = await tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
        blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-2", reason: "waiting on brand assets"});
    _check("a block with a reason is recorded with its timestamps",
        relation.reason == "waiting on brand assets" && relation.created_at > 0);

    const blocked = (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-2'", []))[0];
    _check("the blocked task moves to blocked automatically", blocked.status == "blocked");

    const again = await tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
        blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-2", reason: "same again"});
    _check("a second block on the same pair is idempotent", again.task_relation_id == relation.task_relation_id);

    const list = await tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.alice});
    const blockedRow = list.rows.find(row => row.task_ref == "TASK-2");
    _check("blocked rows name their blocker, its reason and how long",
        blockedRow.blocked_on?.length == 1 && blockedRow.blocked_on[0].blocker == "TASK-1" &&
        blockedRow.blocked_on[0].reason == "waiting on brand assets" &&
        blockedRow.blocked_on[0].blocked_seconds >= 0,
        JSON.stringify(blockedRow.blocked_on));

    // "blocked 6 days" stays answerable after the block is lifted
    await new Promise(resolve => setTimeout(resolve, 1100));   // so blocked_seconds moves off zero
    await tasks.resolveBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
        blocker_task_ref: "TASK-1", blocked_task_ref: "TASK-2"});
    const relationAfter = await dblayer.getQueryOrThrow(
        "SELECT * FROM task_relation WHERE task_relation_id=?", [relation.task_relation_id]);
    _check("lifting the block keeps the relation and its timestamps",
        relationAfter.length == 1 && relationAfter[0].resolved_at !== null && relationAfter[0].created_at > 0);
    const stillBlocked = (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-2'", []))[0];
    _check("unblocking leaves the status for a person to move", stillBlocked.status == "blocked");

    await tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: "TASK-2", changes: {status: "in_progress"}});
    _check("moving a task out of blocked is a normal status change",
        (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-2'", []))[0].status == "in_progress");
}

async function _testSubtasks(w) {
    LOG.console("\n subtasks, watchers, comments\n");
    const added = await tasks.addSubtaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        parent_task_ref: "TASK-1", title: "Wireframe the hero"});
    _check("a subtask is a real task with its own reference",
        added.child.task_ref == "TASK-3" && added.relation.relation_type == "subtask");

    const detail = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-1"});
    _check("the parent lists its subtasks", detail.subtasks.length == 1 && detail.subtasks[0].task_ref == "TASK-3");
    _check("the parent activity records the subtask", detail.events.some(event => event.action == "task.subtask_added"));
}

async function _testWatchersAndComments(w) {
    await tasks.addWatcherAsync({org_id: w.org_id, actor_person_id: w.bob, task_ref: "TASK-1"});
    const watched = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-1"});
    _check("watching is a relation with the watcher's name",
        watched.watchers.some(watcher => watcher.person_id == w.bob && watcher.display_name == "bob"));
    const bob = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.bob, task_ref: "TASK-1"});
    _check("the drawer's watch action reflects the signed-in person", bob.watching === true && watched.watching === false);
    await tasks.removeWatcherAsync({org_id: w.org_id, actor_person_id: w.bob, task_ref: "TASK-1"});
    const unwatched = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-1"});
    _check("unwatching removes the relation", !unwatched.watchers.some(watcher => watcher.person_id == w.bob));

    await tasks.addCommentAsync({org_id: w.org_id, actor_person_id: w.bob, task_ref: "TASK-1",
        body: "Pricing copy is locked."});
    const commented = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-1"});
    _check("comments are appended with their author",
        commented.comments.length == 1 && commented.comments[0].body == "Pricing copy is locked.");
    _check("comments have no in-place update path",
        (_ => {try {entityshapes.assertUpdatable("task_comment"); return false;} catch (err) {return true;}})());
    await _checkThrows("an empty comment is refused", _ =>
        tasks.addCommentAsync({org_id: w.org_id, actor_person_id: w.bob, task_ref: "TASK-1", body: " "}));
}

async function _testAssignAndDelete(w) {
    LOG.console("\n reassignment and deletion are audited\n");
    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: "TASK-1", assignee_person_id: w.bob});
    const assigned = (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-1'", []))[0];
    _check("reassignment changes the assignee", assigned.assignee_person_id == w.bob);
    const auditRow = (await dblayer.getQueryOrThrow(
        "SELECT * FROM audit_event WHERE org_id=? AND action='task.assigned' AND object_ref='TASK-1'",
        [w.org_id]))[0];
    _check("reassignment is always audited with the new assignee as subject",
        auditRow.subject_person_id == w.bob && JSON.parse(auditRow.detail).to == w.bob);
    const assignEvents = await dblayer.getQueryOrThrow(
        "SELECT * FROM task_event WHERE task_id=? AND action='task.assigned'", [assigned.task_id]);
    _check("the activity trail records the from and to",
        assignEvents.length == 1 && JSON.parse(assignEvents[0].detail).from == w.alice);

    await _checkThrows("a person with no task.assign is refused", _ =>
        tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.erin,
            task_ref: "TASK-1", assignee_person_id: w.alice}));
    await _checkThrows("an employee cannot delete tasks", _ =>
        tasks.deleteTaskAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-2"}));

    const task2 = (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-2'", []))[0];
    await tasks.deleteTaskAsync({org_id: w.org_id, actor_person_id: w.dave, task_ref: "TASK-2"});
    _check("deletion removes the task",
        (await dblayer.getQueryOrThrow("SELECT * FROM task WHERE task_ref='TASK-2'", [])).length == 0);
    _check("deletion removes everything attached",
        (await dblayer.getQueryOrThrow(
            "SELECT * FROM task_relation WHERE from_task_id=? OR to_task_id=?",
            [task2.task_id, task2.task_id])).length == 0 &&
        (await dblayer.getQueryOrThrow("SELECT * FROM task_event WHERE task_id=?",
            [task2.task_id])).length == 0);
    _check("deletion is always audited",
        (await dblayer.getQueryOrThrow(
            "SELECT * FROM audit_event WHERE org_id=? AND action='task.deleted' AND object_ref='TASK-2'",
            [w.org_id])).length == 1);
}

async function _testTimeLog(w) {
    LOG.console("\n the time log is a projection from the ledger\n");
    const original = await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: "2026-08-10",
        client_event_id: "tasklog-1", task_ref: "TASK-1", duration_seconds: 5400, source: "timer"});
    await time.editOwnAsync({org_id: w.org_id, person_id: w.alice,
        entry_event_id: original.entry_event_id, reason: "forgot the fold",
        changes: {duration_seconds: 6000}});

    const detail = await tasks.taskDetailAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: "TASK-1"});
    _check("the drawer time log shows every entry with its source and the trail",
        detail.time_log.length == 2 && detail.time_log.every(event => event.source) &&
        detail.time_log.some(event => event.supersedes_entry_event_id == original.entry_event_id));
    _check("logged time counts only the current version",
        detail.logged_seconds == 6000, `${detail.logged_seconds}`);

    const list = await tasks.listTasksAsync({org_id: w.org_id, actor_person_id: w.alice});
    _check("the list projects logged time per task",
        list.logged_seconds["TASK-1"] == 6000, JSON.stringify(list.logged_seconds));
}

async function _testAPI(w) {
    LOG.console("\n the tasks API\n");
    const created = await tasksapi.doService({op: "create", id: w.aliceEmail, org: w.org_id,
        title: "API-created task", project: "Platform"});
    _check("op create answers true with the reference", created.result === true && /^TASK-\d+$/.test(created.task?.task_ref),
        created.task?.task_ref);

    const got = await tasksapi.doService({op: "get", id: w.aliceEmail, org: w.org_id,
        task_ref: created.task.task_ref});
    _check("op get returns the drawer shape", got.result === true && "events" in got && "time_log" in got);
    _check("the drawer identifies its assignee and activity with the actor's display name",
        got.task.assignee_name == "alice" && got.watching === false &&
        got.events.some(event => event.action == "task.created" && event.display_name == "alice"));
    const missing = await tasksapi.doService({op: "get", id: w.aliceEmail, org: w.org_id, task_ref: "TASK-99999"});
    _check("the drawer can distinguish a missing task", !missing.result && missing.code == "not_found" && !missing.task);
    for (const task_ref of [created.task.task_ref, "TASK-99999"]) {
        const denied = await tasksapi.doService({op: "get", id: w.erinEmail, org: w.org_id, task_ref});
        _check("a denied drawer reveals neither task data nor existence",
            !denied.result && denied.decision == "no_grant" && denied.code == "forbidden" && !denied.task);
    }

    const blocked = await tasksapi.doService({op: "block", id: w.aliceEmail, org: w.org_id,
        blocker_task_ref: "TASK-1", blocked_task_ref: created.task.task_ref});
    _check("op block without a reason is refused with the reason",
        blocked.result === false && /reason/.test(blocked.reason||""), blocked.reason);

    const unknown = await tasksapi.doService({op: "list", id: "nobody@example.invalid", org: w.org_id});
    _check("an unknown actor is refused", unknown.result === false && /No person/.test(unknown.reason||""));
}

async function _testNotificationWiring(w) {
    LOG.console("\n notifications — task_assigned, became_blocker, comment_mention\n");

    const assignedTask = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Notify me", assignee_person_id: w.bob});
    const selfTask = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "No notify, self-assigned"});
    const assignedNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.bob, assignedTask.task_id]);
    _check("creating a task with an explicit assignee raises task_assigned", assignedNotif.length == 1, JSON.stringify(assignedNotif));
    const selfNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND object_ref=?",
        [w.org_id, selfTask.task_id]);
    _check("creating a task with no assignee (self-assigned) does not notify", selfNotif.length == 0);

    const subtask = await tasks.addSubtaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        parent_task_ref: assignedTask.task_ref, title: "Sub, assigned to carol", assignee_person_id: w.carol});
    const subtaskNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, subtask.child.task_id]);
    _check("an assigned subtask raises task_assigned", subtaskNotif.length == 1);

    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: selfTask.task_ref, assignee_person_id: w.bob});
    const reassignNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.bob, selfTask.task_id]);
    _check("reassigning to someone new raises task_assigned", reassignNotif.length == 1);

    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: selfTask.task_ref, assignee_person_id: w.bob});
    const reassignSameNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.bob, selfTask.task_id]);
    _check("reassigning to the same person again does not raise a second notification", reassignSameNotif.length == 1);

    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.bob,
        task_ref: selfTask.task_ref, assignee_person_id: w.bob});
    const selfReassignNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='task_assigned' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.bob, selfTask.task_id]);
    _check("self-reassigning never notifies", selfReassignNotif.length == 1);

    const blockerTask = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Blocker task", assignee_person_id: w.carol});
    const blockedTask = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Blocked task", assignee_person_id: w.dave});
    await tasks.addBlockAsync({org_id: w.org_id, actor_person_id: w.alice,
        blocker_task_ref: blockerTask.task_ref, blocked_task_ref: blockedTask.task_ref, reason: "waiting"});
    const becameBlockerNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='became_blocker' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, blockerTask.task_id]);
    _check("blocking another task notifies the blocker task's assignee", becameBlockerNotif.length == 1);

    await tasks.addWatcherAsync({org_id: w.org_id, actor_person_id: w.dave, task_ref: blockerTask.task_ref});
    await tasks.addCommentAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: blockerTask.task_ref, body: "status update"});
    const commentNotifs = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='comment_mention' AND object_ref=?",
        [w.org_id, blockerTask.task_id]);
    const recipients = commentNotifs.map(n => n.recipient_person_id).sort();
    _check("commenting notifies the watcher and the task's assignee, never the commenter",
        recipients.length == 2 && recipients.includes(w.carol) && recipients.includes(w.dave) && !recipients.includes(w.alice),
        JSON.stringify(recipients));
}

async function _testCalendarDeadlines(w) {
    const first = "2027-01-25", last = "2027-03-07"; // six weeks inclusive
    const due = (from_date, to_date, extra={}) => calendarapi.doService({op: "tasks_due",
        id: w.aliceEmail, org: w.org_id, from_date, to_date, ...extra});
    const create = (title, due_date, extra={}) => tasks.createTaskAsync({org_id: w.org_id,
        actor_person_id: w.dave, assignee_person_id: w.alice, title, due_date, ...extra});
    const end = await create("Finished", last, {status: "done"});
    const start = await create("Report", first, {due_time_minutes: 0});
    await create("Not mine", first, {assignee_person_id: w.bob});
    await create("No deadline", null);
    await create("Next day", "2027-03-08");
    const archived = await create("Archived", first);
    await dblayer.runCmdOrThrow("UPDATE task SET archived_at=? WHERE task_id=?", [1, archived.task_id]);

    const range = await due(first, last, {person_id: w.bob, assignee_person_id: w.bob});
    _check("calendar only shows the caller's current assignments in date order, including both edges",
        range.result && range.tasks.length == 2 && range.tasks[0].task_ref == start.task_ref &&
        range.tasks[1].task_ref == end.task_ref && range.tasks[1].status == "done");
    const day = await due(first, first);
    _check("a single day preserves the title, date and midnight deadline",
        day.result && day.tasks.length == 1 && day.tasks[0].title == start.title &&
        day.tasks[0].due_date == first && day.tasks[0].due_time_minutes === 0);
    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        task_ref: start.task_ref, assignee_person_id: w.bob});
    _check("reassigned deadlines disappear from the previous assignee's day", !(await due(first, first)).tasks.length);
    _check("the calendar rejects reversed ranges", !(await due(last, first)).result);
    _check("the calendar rejects ranges beyond six weeks", !(await due(first, "2027-03-08")).result);
    _check("the calendar rejects invalid dates", !(await due("2027-02-29", last)).result);
    const denied = await due(first, last, {id: w.erinEmail});
    _check("calendar deadlines require task.read", !denied.result && denied.decision == "no_grant" && !denied.tasks);
}

// ---------------------------------------------------------------------------
// world and cleanup
// ---------------------------------------------------------------------------

async function _testDiscovery(w) {
    const base = {org_id: w.org_id, actor_person_id: w.alice};
    const find = (filters, extra={}) => tasksapi.doService({op: "list", id: w.aliceEmail, org: w.org_id, filters, ...extra});
    const shared = {project: "Release", due_date: "2028-02-25", assignee_person_id: w.bob};
    const expected = new Set();
    let special;
    for (let i=0; i<55; i++) {
        const row = await tasks.createTaskAsync({...base, ...shared, title: "Release " + i,
            priority: i == 0 ? "urgent" : ["low", "medium", "high"][i%3],
            description: i == 0 ? "Only in the body, 50%_off" : "Checklist"});
        if (i == 0) special = row;
        expected.add(row.task_ref);
    }
    const six = {...shared, status: "to_do", priority: "urgent", created_by: w.alice};
    for (const q of [special.task_ref, special.task_ref.toLowerCase().replace("-", ""), special.task_ref.slice(5),
        "release 0", "only in the BODY", "%_"]) {
        const page = await find({...six, q});
        _check("all six filters combine with " + q, page.total == 1 && page.rows[0].task_ref == special.task_ref);
    }
    for (const [field, wrong] of Object.entries({project: "Missing", status: "done", priority: "low",
        due_date: "2028-02-26", created_by: w.bob, assignee_person_id: w.alice}))
        _check("filter is required: " + field, (await find({...six, [field]: wrong, q: "only in the body"})).total === 0);
    for (const sort of ["created", "updated", "priority", "due_date"]) {
        const fetch = page => find(shared, {sort, page, direction: "desc", options: page == 1});
        const first = await fetch(1), second = await fetch(2);
        const seen = new Set([...first.rows, ...second.rows].map(row => row.task_ref));
        _check(sort + " pages reach 50 then 5 distinct tasks with exact totals", first.total == 55 &&
            second.total == 55 && first.rows.length == 50 && second.rows.length == 5 && [...expected].every(ref => seen.has(ref)));
        if (sort == "priority") _check("urgent sorts first, low last",
            first.rows[0].priority == "urgent" && second.rows.at(-1).priority == "low");
    }
    _check("ascending priority reverses the rank", (await find(shared, {direction: "asc", sort: "priority"})).rows[0].priority == "low");
    const limited = await find({}, {id: (await spine.getPersonAsync(w.carol)).email, options: true});
    _check("filter options exclude other people's projects", !limited.options.projects.some(p => p.id == shared.project));
    for (const bad of [{sort: "constructor"}, {direction: "sideways"}, {page_size: -1}, {page: 0}, {page_size: 201}])
        _check("invalid paging or sort is refused", !(await find({}, bad)).result);
}

async function _testRules(w) {
    const base = {org_id: w.org_id, actor_person_id: w.alice};
    const create = title => tasks.createTaskAsync({...base, title});
    const task = await tasks.createTaskAsync({...base, title: "  Handover  ", due_date: "2028-02-29", due_time_minutes: 0});
    const target = {...base, task_ref: task.task_ref};
    const update = changes => tasks.updateTaskAsync({...target, changes});
    _check("creation trims the title and accepts leap day", task.title == "Handover" && task.due_date == "2028-02-29");
    for (const invalid of [{due_date: "2027-02-29"}, {due_date: "2026-04-31"}, {title: "  "},
        {due_time_minutes: 1440}, {status: "blocked"}]) {
        await _checkThrows("invalid create", () => tasks.createTaskAsync({...base, title: "Invalid", ...invalid}));
        await _checkThrows("invalid update", () => update(invalid));
    }
    await _checkThrows("a subtask cannot be created blocked", () => tasks.addSubtaskAsync({...base,
        parent_task_ref: task.task_ref, title: "Invalid", status: "blocked"}));
    const before = await tasks.taskDetailAsync(target);
    _check("failed writes leave no activity or child", before.events.length == 1 && !before.subtasks.length &&
        before.task.title === task.title && before.task.due_date === task.due_date);
    const cleared = await update({due_date: null, title: "  Ready "});
    _check("clearing a date clears the time, edits trim the title",
        cleared.due_date === null && cleared.due_time_minutes === null && cleared.title == "Ready");

    const link = blocker => ({...base, blocker_task_ref: blocker.task_ref, blocked_task_ref: task.task_ref});
    const one = link(await create("One")), two = link(await create("Two"));
    await _checkThrows("a blank block reason is refused", () => tasks.addBlockAsync({...one, reason: "  "}));
    for (const pair of [one, two]) await tasks.addBlockAsync({...pair, reason: "  Waiting  "});
    await _checkThrows("cannot finish over active blockers", () => update({status: "done"}));
    await _checkThrows("deleting an active blocker cannot bypass resolution", () =>
        tasks.deleteTaskAsync({org_id: w.org_id, actor_person_id: w.dave, task_ref: one.blocker_task_ref}));
    await _checkThrows("a stale choice cannot clear two blockers", () => tasks.resolveBlockAsync({...one, next_status: "done"}));
    _check("failed unblock rolls back", (await tasks.taskDetailAsync(target)).blockers.length == 2);
    await tasks.resolveBlockAsync(one);
    await _checkThrows("a repeated unblock cannot add history", () => tasks.resolveBlockAsync(one));
    const last = await tasksapi.doService({op: "unblock", org: w.org_id, id: w.aliceEmail, ...two, next_status: "done"});
    _check("last unblock and deliberate completion are atomic", last.result && (await tasks.taskDetailAsync(target)).task.status == "done");
    await tasks.deleteTaskAsync({org_id: w.org_id, actor_person_id: w.dave, task_ref: one.blocker_task_ref});
    _check("removing a resolved blocker leaves the chosen status intact", (await tasks.taskDetailAsync(target)).task.status == "done");
    await update({status: "in_review"});
    const reopened = await tasks.taskDetailAsync(target);
    _check("reopening records who changed the state", reopened.events.some(e => e.action == "task.status_changed" &&
        e.actor_person_id == w.alice && JSON.parse(e.detail).from == "done" && JSON.parse(e.detail).to == "in_review"));
}

async function _testVisibility(w) {
    const create = (title, assignee_person_id) => tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title, assignee_person_id, project: "Scope"});
    const assigned = await create("Shared handoff", w.bob);
    const hidden = await create("Private handoff", w.carol);
    const call = (op, extra={}) => tasksapi.doService({op, org: w.org_id, id: w.bobEmail, task_ref: hidden.task_ref, ...extra});
    const list = (view, extra={}) => call("list", {filters: {view, project: "Scope"}, ...extra});
    const mine = await list("assigned");
    _check("only current assignments are in the assigned view", mine.total == 1 && mine.rows[0].task_ref == assigned.task_ref);
    _check("the created view is independent of assignment", (await list("created")).total == 0 &&
        (await list("created", {id: w.aliceEmail})).total == 2);
    _check("the administrator sees other people's work before pagination", (await list("all", {id: w.daveEmail, page_size: 1})).total == 2 &&
        (await call("get", {id: w.daveEmail})).task?.task_ref == hidden.task_ref);
    const filtered = await call("list", {actor_person_id: w.dave, filters: {assignee_person_id: w.carol, q: hidden.title}});
    _check("filters cannot widen the scope or leak totals", filtered.total === 0 && !filtered.rows.length &&
        !Object.hasOwn(filtered.logged_seconds, hidden.task_ref));
    for (const [op, extra] of [["get", {}], ["watch", {}], ["comment", {body: "Restricted"}],
        ["assign", {assignee_person_id: w.bob}], ["update", {changes: {title: "Restricted"}}],
        ["subtask", {parent_task_ref: hidden.task_ref, title: "Restricted"}],
        ["block", {blocker_task_ref: hidden.task_ref, blocked_task_ref: assigned.task_ref, reason: "Restricted"}]]) {
        const denied = await call(op, extra);
        _check("unrelated task refuses " + op, !denied.result && denied.code == "forbidden" &&
            !denied.task && !JSON.stringify(denied).includes(hidden.title), denied.reason);
    }
    await call("watch", {task_ref: assigned.task_ref});
    _check("watching shows a visible subscription", (await list("watching")).total == 1);
    await tasks.assignTaskAsync({org_id: w.org_id, actor_person_id: w.alice, task_ref: assigned.task_ref, assignee_person_id: w.carol});
    _check("a prior subscription cannot retain access after transfer", (await list("watching")).total == 0 &&
        (await call("get", {task_ref: assigned.task_ref})).code == "forbidden");
    await permissions.grantAsync({org_id: w.org_id, person_id: w.alice, capability: "task.read",
        scope_type: "project", scope_ref: "Scope", effect: "deny", granted_by: w.dave});
    _check("an explicit project denial also applies to the creator",
        (await list("created", {id: w.aliceEmail})).total === 0 &&
        (await call("get", {id: w.aliceEmail})).code == "forbidden");
}

async function _testAssignment(w) {
    const call = (op, extra={}) => tasksapi.doService({op, id: w.aliceEmail, org: w.org_id, ...extra});
    const {assignees} = await call("assignees");
    _check("the picker excludes self and people without task access",
        assignees.map(p => p.display_name).join(",") == "bob,carol,dave");
    await dblayer.runCmdOrThrow("UPDATE person SET pseudonymised_at=1 WHERE person_id=?", [w.carol]);
    _check("a retained pseudonym cannot receive work even with an old employment and grant",
        !(await call("assignees")).assignees.some(p => p.person_id == w.carol) &&
        !(await call("create", {title: "Bad assignment", assignee_person_id: w.carol})).result);
    await dblayer.runCmdOrThrow("UPDATE person SET pseudonymised_at=NULL WHERE person_id=?", [w.carol]);
    const created = await call("create", {title: "Assigned at creation", assignee_person_id: w.bob});
    const audit = await dblayer.getQueryOrThrow(
        "SELECT * FROM audit_event WHERE org_id=? AND action='task.assigned' AND object_ref=?",
        [w.org_id, created.task.task_ref]);
    _check("assignment at creation is stored and audited", created.task.assignee_person_id == w.bob &&
        audit.length == 1 && audit[0].subject_person_id == w.bob && audit[0].actor_person_id == w.alice);
    await dblayer.runCmdOrThrow("UPDATE employment SET status='suspended' WHERE org_id=? AND person_id=?", [w.org_id, w.bob]);
    _check("a suspended teammate disappears from the picker", !(await call("assignees")).assignees.some(p => p.person_id == w.bob));
    for (const op of ["create", "assignees", "list", "get", "comment", "assign"]) {
        const result = await call(op, {id: w.bobEmail, title: "Stale session", task_ref: created.task.task_ref,
            body: "Stale session", assignee_person_id: w.alice});
        _check("suspension immediately denies " + op, !result.result && result.code == "forbidden");
    }
    await permissions.grantAsync({org_id: w.org_id, person_id: w.dave, capability: "task.create",
        scope_type: "org", effect: "deny", granted_by: w.dave});
    const review = () => call("handover", {id: w.daveEmail});
    const owner = (await review()).owners?.find(p => p.person_id == w.bob);
    const unfinished = await call("list", {id: w.daveEmail, filters: {assignee_person_id: w.bob, unfinished: true}});
    _check("only administrators can review employment and open assignments", (await call("handover")).code == "forbidden" &&
        owner?.status == "suspended" && owner.source == "manual" && owner.open_count == unfinished.total);
    const handover = {id: w.daveEmail, task_ref: created.task.task_ref};
    const pick = await call("assignees", handover);
    _check("assign without create includes eligible self", pick.assignees?.some(p => p.person_id == w.dave) &&
        !(await call("assignees", {id: w.daveEmail})).result);
    const transfer = await call("assign", {...handover, assignee_person_id: w.dave});
    const after = await call("get", handover);
    _check("handover from a suspended owner preserves reporter and initial assignee evidence",
        transfer.result && after.task.created_by == w.alice && after.task.assignee_person_id == w.dave &&
        after.assignee_names[w.bob] == "bob" && JSON.parse(after.events[0].detail).assignee_person_id == w.bob);
    const remaining = (await review()).owners?.find(p => p.person_id == w.bob);
    _check("transfers immediately reduce the former owner's outstanding work",
        (remaining?.open_count || 0) == unfinished.total - 1);
    for (const target of [w.bob, w.erin, "outside-org"]) {
        const refused = await call("create", {title: "Bad assignment", assignee_person_id: target});
        _check("an ineligible assignee is refused on the write", refused.result === false && /unavailable/.test(refused.reason));
    }
    const reassigned = await call("assign", {task_ref: created.task.task_ref, assignee_person_id: w.erin});
    _check("ineligible reassignments are refused", reassigned.result === false);
    await permissions.grantAsync({org_id: w.org_id, person_id: w.alice, capability: "task.assign",
        scope_type: "org", effect: "deny", granted_by: w.dave});
    _check("an explicit deny hides the team", (await call("assignees")).assignees.length == 0);
    const denied = await call("create", {title: "Bad assignment", assignee_person_id: w.dave});
    _check("a forged assignee cannot bypass task.assign", denied.result === false && !!denied.decision);
    const self = await call("create", {title: "For me"});
    _check("self assignment still works without task.assign", self.task?.assignee_person_id == w.alice);
    const bad = await dblayer.getQueryOrThrow("SELECT task_id FROM task WHERE org_id=? AND title=?", [w.org_id, "Bad assignment"]);
    _check("rejected assignments do not create tasks", !bad.length);
    await dblayer.runCmdOrThrow("UPDATE employment SET status='active' WHERE org_id=? AND person_id=?", [w.org_id, w.bob]);
    const restored = await call("assignees", handover);
    _check("restoring an owner restores eligibility without undoing the handover",
        restored.assignees.some(p => p.person_id == w.bob) && !(await call("get", {...handover, id: w.bobEmail})).result &&
        (await call("get", handover)).task.assignee_person_id == w.dave);
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Tasks test ${stamp}`, home_jurisdiction: "GB"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        people[who] = await spine.createPersonAsync(
            {display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "GB",
        contract_type: "employee", valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    await permissions.assignRoleAsync(org.org_id, people.alice.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "lead", from);
    await permissions.assignRoleAsync(org.org_id, people.carol.person_id, "hr", from);
    await permissions.assignRoleAsync(org.org_id, people.dave.person_id, "admin", from);

    return {org_id: org.org_id, aliceEmail: people.alice.email, bobEmail: people.bob.email, daveEmail: people.dave.email, erinEmail: people.erin.email,
        ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["task_relation", "task_watcher", "task_comment", "task_event", "task", "notification"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM time_entry_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

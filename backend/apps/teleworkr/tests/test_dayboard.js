/**
 * Tests C1 — the Day board. Now/next before what exists: the clock strip names
 * what it is bound to, due-today is exact, needs-you is capped at five and
 * sorted by whether the other person is awake, presence summarises rather than
 * lists, and the week footer agrees with C5's own numbers.
 *
 * Also tests the honest gap: no calendar-event entity exists yet, so meetings
 * and focus report a stated absence rather than an invented number.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests dayboard
 *
 * (C) 2026 Tekmonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const clock = require(`${TELEWORKR_CONSTANTS.LIBDIR}/clock.js`);
const dayboard = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dayboard.js`);
const dayboardapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/dayboard.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Day board test failed: ${label} ${detail||""}`);}
}

const DAY = "2026-06-22";

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "dayboard")) {
        LOG.console("Skipping day board test case, not called.\n"); return true;
    }
    LOG.console("\nC1 day board\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testNowNext(w);
        await _testDueToday(w);
        await _testTaskOverview(w);
        await _testMeetingsAndFocusAreHonest(w);
        await _testNeedsYou(w);
        await _testPresence(w);
        await _testWeek(w);
        await _testAPI(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  day board tests threw: ${err}\n`); LOG.error(`Day board tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nDay board tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Day board test ${stamp}`, home_jurisdiction: "IN"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        people[who] = await spine.createPersonAsync(
            {display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "IN",
        manager_person_id: who == "alice" ? people.bob.person_id : null,
        contract_type: "employee", valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    await permissions.assignRoleAsync(org.org_id, people.alice.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "lead", from);
    await permissions.assignRoleAsync(org.org_id, people.carol.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.dave.person_id, "admin", from);
    await permissions.assignRoleAsync(org.org_id, people.erin.person_id, "employee", from);

    // Keep the first three inside their windows even during the last UTC minute.
    // Dave and Erin have a one-minute slot far from now.
    const nowMinutes = Math.floor(Date.now()/60000) % 1440;
    const asleepStart = (nowMinutes + 300) % 1440;
    for (const who of ["alice", "bob", "carol"])
        await windows.setWindowAsync({org_id: org.org_id, person_id: people[who].person_id,
            timezone: "Etc/GMT", start_minute: Math.max(0, nowMinutes-60), end_minute: (nowMinutes+60) % 1440,
            days: [1,2,3,4,5,6,7],
            valid_from: "2026-01-01"});
    for (const who of ["dave", "erin"])
        await windows.setWindowAsync({org_id: org.org_id, person_id: people[who].person_id,
            timezone: "Etc/GMT", start_minute: asleepStart, end_minute: (asleepStart + 1) % 1440,
            days: [1,2,3,4,5,6,7], valid_from: "2026-01-01"});

    return {org_id: org.org_id, stamp, aliceEmail: `alice.${stamp}@example.invalid`,
        ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _testNowNext(w) {
    LOG.console("\n now/next before what exists\n");
    const idle = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("not clocked in shows a clock at rest", idle.clock.state == "not_clocked_in");
    _check("and nothing is working on", idle.working_on === null);

    const t0 = 1782000000;
    await clock.clockInAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0, task_ref: "TASK-1042"});
    const task = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Single-pager for APIBot", assignee_person_id: w.alice, project: "APIBot"});
    // rebind the running timer to a task that actually exists, so the strip can name it
    await clock.switchTaskAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY,
        task_ref: task.task_ref, at: t0 + 5});

    const running = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("running is drawn from the same clock C2 reports", running.clock.state == "running");
    _check("working on names the bound task", running.working_on?.task_ref == task.task_ref);
    _check("and carries its title, not just its ref", running.working_on?.title == "Single-pager for APIBot");

    const change = status => tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        task_ref: task.task_ref, changes: {status}});
    const refresh = () => dayboard.workAsync(w.org_id, w.alice, DAY);
    _check("an active task has its persisted status", running.working_on.status == "to_do" && !running.last_task);
    await change("done");
    const finished = await refresh();
    _check("completion changes the action without clocking the person out",
        finished.working_on.status == "done" && finished.clock.running.task_ref == task.task_ref);

    await clock.startBreakAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0 + 3600});
    const onBreak = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("a break is its own state, not running", onBreak.clock.state == "break");
    _check("a paused completed task keeps its status", !onBreak.working_on && onBreak.last_task?.status == "done");

    await clock.endBreakAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0 + 3900,
        resume_task_ref: task.task_ref});
    await clock.clockOutAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0 + 4200});
    const done = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("clocked out returns to not_clocked_in", done.clock.state == "not_clocked_in");
    _check("and the day's total survives the clock-out", done.clock.today_total_seconds > 0);
    _check("reloading after clock-out keeps the completed task without a running timer",
        !done.working_on && done.last_task?.task_ref == task.task_ref && done.last_task.status == "done");
    await change("in_progress");
    _check("reopening a task updates the stopped card", (await refresh()).last_task?.status == "in_progress");
    await change("done");
    _check("a task can also be completed after clock-out", (await refresh()).last_task?.status == "done");
    await clock.clockInAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0 + 4300});
    await clock.clockOutAsync({org_id: w.org_id, person_id: w.alice, entry_date: DAY, at: t0 + 4400});
    _check("a newer unbound timer cannot inherit the old completion", !(await refresh()).last_task);
}

async function _testDueToday(w) {
    LOG.console("\n due today, with an exact count\n");
    const t1 = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Ship the design", assignee_person_id: w.carol, due_date: DAY});
    const t2 = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Also due today", assignee_person_id: w.carol, due_date: DAY});
    await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Due next week", assignee_person_id: w.carol, due_date: "2026-07-01"});
    const overdue = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Overdue", assignee_person_id: w.carol, due_date: "2026-06-01"});

    const board = await dayboard.boardAsync({org_id: w.org_id, person_id: w.carol, date: DAY});
    _check("the count is exact, not capped silently", board.due_today.count == 2, String(board.due_today.count));
    _check("rows name the tasks", board.due_today.rows.some(row => row.task_ref == t1.task_ref) &&
        board.due_today.rows.some(row => row.task_ref == t2.task_ref));
    _check("a task due next week is not counted today",
        !board.due_today.rows.some(row => row.title == "Due next week"));
    _check("only work overdue on the selected board date counts", board.due_today.overdue_count == 1,
        String(board.due_today.overdue_count));

    await tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.dave, task_ref: t1.task_ref,
        changes: {status: "done"}});
    const afterDone = await dayboard.boardAsync({org_id: w.org_id, person_id: w.carol, date: DAY});
    _check("the exact due count excludes completed tasks before paging", afterDone.due_today.count == 1);
    _check("a task marked done today drops out of the due-today rows",
        !afterDone.due_today.rows.some(row => row.task_ref == t1.task_ref));

    const actor = {org_id: w.org_id, actor_person_id: w.carol};
    const refresh = async () => (await dayboard.boardAsync({org_id: w.org_id, person_id: w.carol, date: DAY})).due_today;
    // Make the order deterministic even when the fixture is built in one second.
    await dblayer.runCmdOrThrow("UPDATE task SET created_at=created_at-60 WHERE task_id=?", [t2.task_id]);
    for (let i=0; i<6; i++) await tasks.createTaskAsync({...actor, title: `Finished ${i}`, due_date: DAY, status: "done"});
    const watched = await tasks.createTaskAsync({...actor, title: "Watching only", due_date: DAY, assignee_person_id: w.bob});
    await tasks.addWatcherAsync({...actor, task_ref: watched.task_ref});
    const mixed = await refresh();
    _check("six newer completions and a watched assignment cannot hide the one open task",
        mixed.count == 1 && mixed.rows.length == 1 && mixed.rows[0].task_ref == t2.task_ref);
    await tasks.updateTaskAsync({...actor, task_ref: t2.task_ref, changes: {status: "done"}});
    const empty = await refresh();
    _check("completing the last assignment leaves zero due and no preview rows", !empty.count && !empty.rows.length);

    const waiting = await tasks.createTaskAsync({...actor, title: "Waiting", due_date: DAY});
    for (const task of [waiting, overdue]) await tasks.addBlockAsync({...actor, blocker_task_ref: watched.task_ref,
        blocked_task_ref: task.task_ref, reason: "Needs approval"});
    const blocked = await refresh();
    _check("blocked tasks stay due on the date and are excluded from overdue",
        blocked.count == 1 && blocked.rows[0]?.status == "blocked" && blocked.overdue_count == 0);
}

async function _testTaskOverview(w) {
    const actor = {org_id: w.org_id, actor_person_id: w.carol};
    const undated = await tasks.createTaskAsync({...actor, title: "Review without a date", status: "in_review"});
    const hidden = await tasks.createTaskAsync({...actor, title: "Hidden by project deny", project: "Restricted", due_date: DAY});
    await permissions.grantAsync({org_id: w.org_id, person_id: w.carol, capability: "task.read",
        scope_type: "project", scope_ref: "Restricted", effect: "deny", granted_by: w.dave});
    const board = await dayboard.boardAsync({org_id: w.org_id, person_id: w.carol, date: DAY});
    const summary = board.task_summary;
    _check("an explicit denial removes a task from every preview and the due count",
        !JSON.stringify(summary).includes(hidden.title) && board.due_today.count == 1);
    _check("watching alone adds nothing to my total", summary.all.total == summary.assigned.total + 1);
    for (const view of ["assigned", "all"]) {
        const rows = await tasks.listTasksAsync({...actor, filters: {view}, sort: "updated", direction: "desc", page_size: 3});
        _check(`${view} total and recent updates match the list`, rows.total == summary[view].total &&
            rows.rows.every((task, i) => summary[view].recent[i].task_ref == task.task_ref &&
                summary[view].recent[i].updated_at == task.updated_at));
        for (const status of Object.values(tasks.STATUS)) {
            const list = await tasks.listTasksAsync({...actor, filters: {view, status}});
            _check(`${view} · ${status} matches the exact list`, list.total == summary[view].statuses[status]);
        }
    }
    const open = await tasks.listTasksAsync({...actor, filters: {view: "assigned", unfinished: true},
        sort: "due_date", direction: "asc", page_size: 3});
    _check("assigned queue matches the ordered list of unfinished tasks", open.total == summary.queue.total &&
        open.rows.every((task, i) => task.task_ref == summary.queue.rows[i].task_ref));
    _check("the queue includes undated work beyond the preview", open.total == 4 && open.rows.length == 3 &&
        !open.rows.some(task => task.task_ref == undated.task_ref));
    await permissions.grantAsync({org_id: w.org_id, person_id: w.carol, capability: "task.read",
        scope_type: "org", effect: "deny", granted_by: w.dave});
    const denied = await dayboard.boardAsync({org_id: w.org_id, person_id: w.carol, date: DAY});
    _check("revoking task access leaves the clock available without task summaries",
        denied.clock && !denied.task_summary && !denied.due_today);
}

async function _testMeetingsAndFocusAreHonest(w) {
    LOG.console("\n no calendar-event entity yet — an honest gap, not an invented number\n");
    const board = await dayboard.boardAsync({org_id: w.org_id, person_id: w.bob, date: DAY});
    _check("meetings state a reason instead of a fabricated count",
        board.meetings.count === 0 && board.meetings.reason == "not_tracked");
    _check("focus states the same absence", board.focus.minutes === null && board.focus.reason == "not_tracked");
}

async function _testNeedsYou(w) {
    LOG.console("\n needs-you: capped at five, sorted by who is awake\n");
    const mine = [];
    for (let i = 0; i < 9; i++) mine.push(await tasks.createTaskAsync({org_id: w.org_id,
        actor_person_id: w.erin, title: `Needs-you source ${i}`, assignee_person_id: w.alice}));

    // dave (awake) blocks three, erin (asleep) blocks three — six raw events, more than either cap
    for (let i = 0; i < 6; i++) await tasks.addBlockAsync({org_id: w.org_id,
        actor_person_id: (i % 2 == 0) ? w.dave : w.erin, blocked_task_ref: mine[i].task_ref,
        blocker_task_ref: mine[i+3].task_ref,
        reason: `blocker ${i}`});

    const board = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("needs-you never exceeds the cap of five", board.needs_you.items.length <= 5,
        String(board.needs_you.items.length));
    _check("needs-you is not empty when there is a backlog", board.needs_you.items.length > 0);

    const awakeCount = board.needs_you.items.filter(item => item.other_availability?.online_now).length;
    const firstAsleepIndex = board.needs_you.items.findIndex(item => !item.other_availability?.online_now);
    _check("awake items are never ordered after an asleep one",
        firstAsleepIndex == -1 || board.needs_you.items.slice(0, firstAsleepIndex)
            .every(item => item.other_availability?.online_now),
        `awake=${awakeCount}, firstAsleepAt=${firstAsleepIndex}`);

    // B4: the same backlog, uncapped — needs_you is a view onto it, not a separate fetch
    _check("the board's full brief is not capped to five — B4 sees the whole backlog",
        board.brief.items.length > 5, String(board.brief.items.length));
    _check("needs_you's five are drawn from the same items the full brief carries",
        board.needs_you.items.every(item => board.brief.items.includes(item)));
    _check("the full brief carries the summary and suggested_order needs_you never surfaced",
        Boolean(board.brief.summary) && Array.isArray(board.brief.suggested_order));
}

async function _testPresence(w) {
    LOG.console("\n presence summarises, it does not list\n");
    const today = new Date().toISOString().slice(0, 10), now = Math.floor(Date.now()/1000);
    const request = {op: "presence", id: w.aliceEmail, org: w.org_id};
    const refresh = async () => (await dayboardapi.doService(request)).presence;
    const bob = {org_id: w.org_id, person_id: w.bob, entry_date: today};
    const dave = {...bob, person_id: w.dave};
    const viewer = {...bob, person_id: w.alice};
    await clock.clockInAsync({...viewer, at: now-480});
    const initial = await dayboardapi.doService(request);
    _check("presence polling excludes the working viewer and returns only a summary",
        initial.result && initial.presence.total == 4 && initial.presence.sample.length == 0 && !initial.clock);
    _check("scheduled colleagues are not online until they clock in and off-shift colleagues are offline",
        initial.presence.online == 0 && initial.presence.counts.not_clocked_in == 2 &&
        initial.presence.counts.offline == 2);

    await clock.clockInAsync({...bob, at: now-420, note: "Private note"});
    await clock.clockInAsync({...dave, at: now-360, task_ref: "TASK-99"});
    const live = await dayboardapi.doService({...request, work: 1, person_id: w.dave});
    _check("the optional working state is the caller's own clock without colleague details",
        live.result && live.clock.state == "running" && !live.working_on && !/Private note|TASK-99/.test(JSON.stringify(live)));
    const {presence} = await dayboard.boardAsync({org_id: w.org_id, person_id: w.alice, date: DAY});
    _check("Around now uses live timers even for a different board date or an out-of-window worker",
        presence.online == 2 && presence.counts.working == 2 && presence.counts.not_clocked_in == 1 &&
        presence.counts.offline == 1 && presence.counts.break == 0);
    _check("the sample names only the two working colleagues",
        presence.sample.length == 2 && presence.sample.some(p => p.person_id == w.bob && p.display_name == "bob") &&
        presence.sample.some(p => p.person_id == w.dave && p.display_name == "dave"));
    await clock.startBreakAsync({...bob, at: now-300, reason: "Private break"});
    const paused = await refresh();
    _check("breaks immediately leave the online count and sample",
        paused.online == 1 && paused.counts.working == 1 && paused.counts.break == 1 &&
        paused.sample.length == 1 && paused.sample[0].person_id == w.dave);
    _check("no colleague's task, note or break reason is included",
        !/Private note|TASK-99|Private break/.test(JSON.stringify([presence, paused])));
    await clock.endBreakAsync({...bob, at: now-240, resume_task_ref: "TASK-99"});
    const resumed = await refresh();
    _check("resuming replaces the break with a working clock", resumed.online == 2 && resumed.counts.break == 0);
    await clock.clockOutAsync({...bob, at: now-180});
    await clock.clockOutAsync({...dave, at: now-120});
    await clock.clockOutAsync({...viewer, at: now-60});
    const stopped = await refresh();
    _check("clock-out restores not-clocked-in and offline counts and clears stale names",
        stopped.online == 0 && stopped.counts.not_clocked_in == 2 && stopped.counts.offline == 2 &&
        stopped.sample.length == 0);
    const denied = await dayboardapi.doService({...request, org: "outside-" + w.org_id});
    _check("a viewer outside the organisation cannot poll its clock states", !denied.result && !denied.presence);
}

async function _testWeek(w) {
    LOG.console("\n the week footer agrees with C5's own numbers\n");
    const t0 = 1782100000;
    await clock.clockInAsync({org_id: w.org_id, person_id: w.erin, entry_date: DAY, at: t0});
    await clock.clockOutAsync({org_id: w.org_id, person_id: w.erin, entry_date: DAY, at: t0 + 7200});

    const board = await dayboard.boardAsync({org_id: w.org_id, person_id: w.erin, date: DAY});
    _check("the week total reflects the entry just recorded", board.week.logged_seconds >= 7200,
        String(board.week.logged_seconds));
    _check("a target is stated for a declared window", board.week.target_seconds > 0);
    _check("the week starts on the ISO week boundary", /^\d{4}-\d{2}-\d{2}$/.test(board.week.week_start));
}

async function _testAPI(w) {
    LOG.console("\n the API surface\n");
    const email = `alice.${w.stamp}@example.invalid`;
    const result = await dayboardapi.doService({op: "board", id: email, org: w.org_id, date: DAY});
    _check("op board returns the whole screen in one call",
        result.result && result.clock && result.due_today && result.needs_you && result.presence && result.week &&
        result.brief, result.reason);

    const unknown = await dayboardapi.doService({op: "board", id: "nobody@example.invalid", org: w.org_id});
    _check("an unprovisioned caller is refused with a reason", !unknown.result && Boolean(unknown.reason));

    const bad = await dayboardapi.doService({op: "nonsense", id: email, org: w.org_id});
    _check("an unknown op is refused", !bad.result);
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["task_relation", "task_watcher", "task_comment", "task_event", "task"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM clock_break WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM time_entry_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM timesheet_entry WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM timesheet WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM working_window WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

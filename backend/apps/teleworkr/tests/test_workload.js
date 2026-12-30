/**
 * Tests H1/H2 — the lead's team capacity board and its aggregate reports.
 * Capacity is declared hours minus leave; committed is the sum of open
 * tasks' estimates; a ramping new hire is excluded from flagging; an
 * undeclared window never fabricates a zero.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests workload
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const workload = require(`${TELEWORKR_CONSTANTS.LIBDIR}/workload.js`);
const workloadapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/workload.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Workload test failed: ${label} ${detail||""}`);}
}
const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 100)}`, true);}
}

const _today = () => new Date().toISOString().substring(0, 10);
const _addDays = (iso, days) => {const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate()+days); return d.toISOString().substring(0,10);}
const FROM = "2026-06-01", TO = "2026-06-07";   // Mon–Sun, a fixed past week

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "workload")) {
        LOG.console("Skipping workload test case, not called.\n"); return true;
    }
    LOG.console("\nH1/H2 team workload & reports\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testGate(w);
        await _testCapacity(w);
        await _testRamping(w);
        await _testReports(w);
        await _testAPI(w);
        await _testBoardVisibility(w);
        await _testEstimateScale(w);
        await _testSprint(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  workload tests threw: ${err}\n`); LOG.error(`Workload tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nWorkload tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

// ---------------------------------------------------------------------------
// the capability gate
// ---------------------------------------------------------------------------

async function _testGate(w) {
    LOG.console("\n the workload.read gate\n");
    await _checkThrows("an actor with no workload.read grant is refused outright", _ =>
        workload.teamCapacityAsync(w.org_id, w.erin, FROM, TO));
}

// ---------------------------------------------------------------------------
// capacity and committed hours
// ---------------------------------------------------------------------------

async function _testCapacity(w) {
    LOG.console("\n capacity, committed hours, and the flags they produce\n");
    const board = await workload.teamCapacityAsync(w.org_id, w.bob, FROM, TO);
    const alice = board.people.find(p => p.person_id == w.alice);
    const carol = board.people.find(p => p.person_id == w.carol);

    _check("alice's capacity is declared hours minus her one leave day",
        alice.capacity_seconds == 4*8*3600, `${alice.capacity_seconds}`);
    _check("alice's leave day is counted", alice.leave_days == 1);
    _check("alice's committed hours sum her open tasks' estimates, over her capacity",
        alice.committed_seconds == 35*3600, `${alice.committed_seconds}`);
    _check("over-committed alice is flagged over_capacity", alice.flag == "over_capacity");

    _check("carol has no declared window, so capacity is null, never a fabricated zero",
        carol.capacity_seconds === null);
    _check("carol's committed hours are still real, from her one open task",
        carol.committed_seconds == 5*3600);
    _check("with no capacity to compare against, carol gets no flag", carol.flag === null);

    _check("only bob's real direct reports appear on the board",
        !board.people.some(p => p.person_id == w.erin));
    _check("the header count matches the one over-capacity person", board.over_capacity_count == 1);
}

// ---------------------------------------------------------------------------
// a ramping new hire is excluded from flagging
// ---------------------------------------------------------------------------

async function _testRamping(w) {
    LOG.console("\n a ramping new hire is excluded from capacity flags\n");
    const recentFrom = _addDays(_today(), -3), recentTo = _today();
    const board = await workload.teamCapacityAsync(w.org_id, w.bob, recentFrom, recentTo);
    const dave = board.people.find(p => p.person_id == w.dave);
    _check("dave is marked ramping", dave.ramping === true);
    _check("despite being wildly over-committed, ramping suppresses the flag", dave.flag === null,
        JSON.stringify(dave));
}

// ---------------------------------------------------------------------------
// the H2 reports
// ---------------------------------------------------------------------------

async function _testReports(w) {
    LOG.console("\n the aggregate reports\n");
    const reports = await workload.teamReportsAsync(w.org_id, w.bob, FROM, TO);

    _check("blocked time is a real percentage of the team's open work, correctly derived",
        reports.blocked.open_seconds > 0 && reports.blocked.blocked_seconds >= 0 &&
        reports.blocked.percent === Math.round((reports.blocked.blocked_seconds/reports.blocked.open_seconds)*100),
        JSON.stringify(reports.blocked));

    _check("estimate accuracy is the weighted ratio of logged to estimated, over tasks with both",
        reports.estimate_accuracy.tasks_counted == 1 &&
        Math.abs(reports.estimate_accuracy.ratio - (9*3600)/(6*3600)) < 0.001, JSON.stringify(reports.estimate_accuracy));

    _check("utilisation carries billable, total and an honestly-reported unaccounted figure",
        reports.utilisation.billable_seconds == 9*3600 && reports.utilisation.total_seconds == 11*3600 &&
        reports.utilisation.capacity_seconds > reports.utilisation.total_seconds &&
        reports.utilisation.unaccounted_seconds == reports.utilisation.capacity_seconds - reports.utilisation.total_seconds,
        JSON.stringify(reports.utilisation));

    _check("no per-person data appears anywhere in the reports shape",
        !JSON.stringify(reports).includes(w.alice) && !JSON.stringify(reports).includes(w.carol));
}

// ---------------------------------------------------------------------------
// the API surface
// ---------------------------------------------------------------------------

async function _testAPI(w) {
    LOG.console("\n the workload API\n");
    const boardApi = await workloadapi.doService({op: "board", id: w.bobEmail, org: w.org_id,
        from_date: FROM, to_date: TO});
    _check("op board answers true with the people array", boardApi.result === true && Array.isArray(boardApi.people));

    const reportsApi = await workloadapi.doService({op: "reports", id: w.bobEmail, org: w.org_id,
        from_date: FROM, to_date: TO});
    _check("op reports answers true with all three reports",
        reportsApi.result === true && reportsApi.blocked && reportsApi.estimate_accuracy && reportsApi.utilisation);

    const refused = await workloadapi.doService({op: "board", id: w.erinEmail, org: w.org_id,
        from_date: FROM, to_date: TO});
    _check("an actor with no grant is refused with a reason through the API too",
        refused.result === false && /workload.read/.test(refused.reason||""));

    const invalid = await workloadapi.doService({op: "nonsense", id: w.bobEmail, org: w.org_id,
        from_date: FROM, to_date: TO});
    _check("an unknown op is refused", invalid.result === false);
}

// ---------------------------------------------------------------------------
// world and cleanup
// ---------------------------------------------------------------------------

async function _testBoardVisibility(w) {
    const board = id => workloadapi.doService({op: "board", org: w.org_id, id, from_date: FROM, to_date: TO,
        scope: "org", role: "admin", actor_person_id: w.erin});
    await permissions.assignRoleAsync(w.org_id, w.erin, "admin", {granted_by: "system"});
    const personal = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.dave,
        title: "Personal review", assignee_person_id: w.dave, due_date: FROM});
    const admin = await board(w.erinEmail);
    _check("H1 includes all current employees for an admin without reports", admin.scope == "org" &&
        admin.people.length == 5 && [w.bob, w.alice, w.carol, w.dave, w.erin].every(id =>
            admin.people.some(p => p.person_id == id && p.display_name)));
    const lead = await board(w.bobEmail);
    _check("client scope and role hints cannot widen the lead's team", lead.scope == "direct_reports" &&
        lead.people.length == 3 && !lead.people.some(p => p.person_id == w.erin));
    const dave = lead.people.find(p => p.person_id == w.dave);
    _check("H1 keeps aggregate commitments without disclosing a report's private task",
        dave.unestimated_count == 1 && dave.committed_seconds == 200*3600 && dave.unestimated.length == 0 &&
        admin.people.find(p => p.person_id == w.dave).unestimated.some(t => t.task_ref == personal.task_ref));
    const reports = await workload.teamReportsAsync(w.org_id, w.erin, FROM, TO);
    _check("H2 keeps its direct-report scope", reports.utilisation.capacity_seconds === 0);
    await _testProjectVisibility(w);
    await permissions.grantAsync({org_id: w.org_id, person_id: w.erin, capability: "capability.grant",
        scope_type: "org", effect: "deny", granted_by: "system"});
    const restricted = await board(w.erinEmail);
    _check("an admin deny restores direct-report scope", restricted.scope == "direct_reports" && !restricted.people.length);
}

async function _testProjectVisibility(w) {
    const admin = {org_id: w.org_id, actor_person_id: w.erin};
    const {project_id} = await projects.mutateAsync({...admin, action: "create", name: "Private planning"});
    for (const person_id of [w.alice, w.bob])
        await projects.mutateAsync({...admin, action: "add_member", project_id, person_id});
    const actor = {org_id: w.org_id, actor_person_id: w.bob};
    const assignment = {...actor, project_id, assignee_person_id: w.alice};
    const estimated = await tasks.createTaskAsync({...assignment, title: "Plan launch", estimate_minutes: 45});
    const missing = await tasks.createTaskAsync({...assignment, title: "Review plans"});
    await tasks.addBlockAsync({...actor, blocker_task_ref: missing.task_ref, blocked_task_ref: estimated.task_ref,
        reason: "Needs feedback"});
    const since = Math.floor(Date.now()/1000) - 72000;
    await dblayer.runCmdOrThrow("UPDATE task SET created_at=? WHERE task_id=?", [since, estimated.task_id]);
    await dblayer.runCmdOrThrow("UPDATE task_relation SET created_at=? WHERE to_task_id=?", [since, estimated.task_id]);
    await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: FROM,
        task_ref: estimated.task_ref, duration_seconds: 900, source: "manual"});
    const read = async () => {
        const board = await workload.teamCapacityAsync(w.org_id, w.bob, FROM, TO);
        const reports = await workload.teamReportsAsync(w.org_id, w.bob, FROM, TO);
        return {board, reports, alice: board.people.find(p => p.person_id == w.alice)};
    };
    const member = await read();
    _check("readable project work counts in commitments, missing estimates and reports",
        member.alice.committed_seconds == 35*3600+45*60 && member.alice.unestimated_count == 2 &&
        member.alice.unestimated.some(t => t.task_ref == missing.task_ref) &&
        member.reports.estimate_accuracy.tasks_counted == 2 && member.reports.blocked.blocked_seconds >= 72000);
    await projects.mutateAsync({...admin, action: "remove_member", project_id, person_id: w.bob});
    const removed = await read();
    _check("removing the lead hides managed work without removing a direct report's personal load",
        removed.alice.committed_seconds == 35*3600 && removed.alice.unestimated_count == 1 &&
        !JSON.stringify(removed.board).includes(missing.title));
    _check("managed work no longer affects blocked load or estimate accuracy after removal",
        removed.board.blocked_percent < member.board.blocked_percent && removed.reports.blocked.blocked_seconds < 72000 &&
        removed.reports.estimate_accuracy.tasks_counted == 1 && removed.reports.estimate_accuracy.ratio == 1.5);
}

async function _testEstimateScale(w) {
    // Alice's original six-hour estimate and nine logged hours are the first pair.
    let estimated = 6*3600, logged = 9*3600;
    for (let count=2; count<=201; count++) {
        const estimate_minutes = 1 + count%4, duration_seconds = 60 + count;
        const task = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
            title: `Measured ${count}`, estimate_minutes, status: "done"});
        const entry = await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: FROM,
            task_ref: task.task_ref, duration_seconds: count == 2 ? 600 : duration_seconds, source: "manual"});
        if (count == 2) await time.editOwnAsync({org_id: w.org_id, person_id: w.alice, entry_event_id: entry.entry_event_id,
            changes: {duration_seconds}, reason: "Correct duration"});
        estimated += estimate_minutes*60;
        logged += duration_seconds;
        if (count < 199) continue;
        // Another entry contributes time but must never duplicate the estimate,
        // including when the number of ledger rows crosses the old page limit.
        const extra = 17 + count;
        await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: TO,
            task_ref: task.task_ref, duration_seconds: extra, source: "manual"});
        logged += extra;
        const {result, estimate_accuracy} = await workloadapi.doService({op: "reports", id: w.bobEmail,
            org: w.org_id, from_date: FROM, to_date: TO});
        _check(`weighted accuracy covers all ${count} assignments and only current ledger entries`,
            result && estimate_accuracy.tasks_counted == count && Math.abs(estimate_accuracy.ratio - logged/estimated) < 1e-9,
            JSON.stringify(estimate_accuracy));
    }
}

async function _testSprint(w) {
    const board = (from=FROM, to=TO) => workload.teamCapacityAsync(w.org_id, w.bob, from, to);
    const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
    for (const [date, start, end] of [[FROM,8,10], [FROM,9,11], [FROM,19,20], ["2026-06-03",9,15]]) {
        const epoch = Date.parse(date)/1000;
        await meetings.createAsync({org_id: w.org_id, owner_person_id: w.bob, title: "Planning",
            starts_at: epoch+start*3600, ends_at: epoch+end*3600, attendee_person_ids: [w.alice]});
    }
    const alice = (await board()).people.find(p => p.person_id == w.alice);
    _check("meetings are clipped to work hours, merged and excluded on leave days",
        alice.meeting_seconds == 7200 && alice.declared_seconds == 40*3600 && alice.capacity_seconds == 30*3600);
    _check("the board labels approved leave dates and unknown estimates",
        alice.leave_dates.join() == "2026-06-03" && alice.unestimated_count == 1 && alice.remaining_seconds === null);
    const away = (await board("2026-06-03","2026-06-03")).people.find(p => p.person_id == w.alice);
    _check("full leave has zero capacity rather than missing hours", away.capacity_seconds === 0 && away.flag == "over_capacity");
    await _checkThrows("a reversed sprint is refused", () => board(TO, FROM));
    await _checkThrows("an invalid calendar date is refused", () => board("2026-02-30", FROM));
    await _checkThrows("unbounded periods are refused", () => board(FROM, "2027-01-01"));

    await windows.setWindowAsync({org_id: w.org_id, person_id: w.carol, timezone: "Etc/UTC",
        start_minute: 540, end_minute: 1020, days: [1,2,3,4,5], valid_from: "2026-01-01"});
    await dblayer.runCmdOrThrow("UPDATE task SET due_date=? WHERE org_id=? AND assignee_person_id=?",
        ["2026-07-01", w.org_id, w.carol]);
    const carol = async () => (await board()).people.find(p => p.person_id == w.carol);
    const free = await carol();
    _check("out-of-period tasks do not consume capacity", free.flag == "nothing_scheduled" &&
        free.committed_seconds === 0 && free.remaining_seconds == 40*3600);
    const task = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.bob,
        title: "Review", assignee_person_id: w.carol, due_date: TO});
    const unknown = await carol();
    await _checkThrows("a negative estimate is refused", () => tasks.updateTaskAsync({org_id: w.org_id,
        actor_person_id: w.bob, task_ref: task.task_ref, changes: {estimate_minutes: -1}}));
    _check("unestimated work is distinct from an empty schedule",
        unknown.no_estimates && unknown.committed_seconds === null && !unknown.flag);
    await tasks.updateTaskAsync({org_id: w.org_id, actor_person_id: w.bob,
        task_ref: task.task_ref, changes: {estimate_minutes: 90}});
    const estimated = await carol();
    _check("remaining hours subtract commitments in the period",
        estimated.remaining_seconds == 38.5*3600 && estimated.flag == "room_for_more");
    await permissions.grantAsync({org_id: w.org_id, person_id: w.bob, effect: "deny",
        capability: "workload.read", scope_type: "direct_reports", granted_by: "system"});
    await _checkThrows("a deny overrides the role's grant", () => board());
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Workload test ${stamp}`, home_jurisdiction: "GB"});
    const people = {};
    for (const who of ["bob", "alice", "carol", "dave", "erin"])
        people[who] = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});

    const line = {alice: people.bob.person_id, carol: people.bob.person_id, dave: people.bob.person_id,
        bob: null, erin: null};
    for (const who of Object.keys(people)) {
        const isDave = who == "dave";
        await spine.recordEmploymentAsync({org_id: org.org_id, person_id: people[who].person_id,
            status: "active", jurisdiction: "GB", manager_person_id: line[who], contract_type: "employee",
            valid_from: isDave ? _addDays(_today(), -3) : "2026-01-01", source: "manual"});
    }

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "lead", from);
    for (const who of ["alice", "carol", "dave", "erin"])
        await permissions.assignRoleAsync(org.org_id, people[who].person_id, "employee", from);

    // alice: a declared 8h/day window, Mon–Fri
    await windows.setWindowAsync({org_id: org.org_id, person_id: people.alice.person_id, timezone: "Etc/UTC",
        start_minute: 540, end_minute: 1020, days: [1,2,3,4,5], valid_from: "2026-01-01"});
    // dave: same, so his committed-vs-capacity ratio would read as over_capacity if not for ramping
    await windows.setWindowAsync({org_id: org.org_id, person_id: people.dave.person_id, timezone: "Etc/UTC",
        start_minute: 540, end_minute: 1020, days: [1,2,3,4,5], valid_from: "2026-01-01"});
    // carol: no window declared at all — undeclared

    // alice's one leave day inside the range, inserted directly (the projection only reads status='approved')
    await dblayer.runCmdOrThrow(
        `INSERT INTO leave_request (leave_request_id, org_id, person_id, leave_type, from_date, to_date,
            days_requested, days_deducted, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [`${stamp}-leave`, org.org_id, people.alice.person_id, "EL", "2026-06-03", "2026-06-03", 1, 1,
            "approved", Math.floor(Date.now()/1000)]);

    // alice: two open tasks totalling 35h estimated (over her 32h capacity), one with real logged time too
    // A report's own work still counts in the team's aggregate estimate accuracy.
    const task1 = await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.alice.person_id,
        title: "estimate task", assignee_person_id: people.alice.person_id, estimate_minutes: 6*60});
    await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        title: "second task", assignee_person_id: people.alice.person_id, estimate_minutes: 29*60});
    // 9h logged against the 6h-estimate task — the pair the estimate-accuracy report counts
    await time.recordEventAsync({org_id: org.org_id, person_id: people.alice.person_id, entry_date: FROM,
        client_event_id: `${stamp}-est`, task_ref: task1.task_ref, duration_seconds: 9*3600,
        billable: true, source: "manual"});
    // 2h more logged, non-billable, no task — utilisation's own non-billable half
    await time.recordEventAsync({org_id: org.org_id, person_id: people.alice.person_id, entry_date: FROM,
        client_event_id: `${stamp}-nonbill`, duration_seconds: 2*3600, billable: false, source: "manual"});

    // carol: no window, one open task with a real estimate
    await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        title: "carol's task", assignee_person_id: people.carol.person_id, estimate_minutes: 5*60});

    // dave: a huge estimate, so ramping is the only thing suppressing over_capacity
    await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        title: "dave's pile", assignee_person_id: people.dave.person_id, estimate_minutes: 200*60});

    // someone on the team is genuinely blocked, for the blocked-time report — backdated
    // deterministically, since blockedLoadForPersonAsync measures real elapsed time and
    // a task created moments ago floors to zero seconds old, same class of timing
    // fragility this session already hit once in A9's own notification tests.
    const now = Math.floor(Date.now()/1000);
    const blocker = await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        title: "blocker", assignee_person_id: people.alice.person_id});
    const blocked = await tasks.createTaskAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        title: "blocked", assignee_person_id: people.carol.person_id});
    await dblayer.runCmdOrThrow("UPDATE task SET created_at=? WHERE task_id IN (?,?)",
        [now - 7200, blocker.task_id, blocked.task_id]);
    await tasks.addBlockAsync({org_id: org.org_id, actor_person_id: people.bob.person_id,
        blocked_task_ref: blocked.task_ref, blocker_task_ref: blocker.task_ref, reason: "waiting"});
    await dblayer.runCmdOrThrow(
        "UPDATE task_relation SET created_at=? WHERE org_id=? AND to_task_id=? AND relation_type='blocks'",
        [now - 3600, org.org_id, blocked.task_id]);

    return {org_id: org.org_id, stamp, bobEmail: `bob.${stamp}@example.invalid`, erinEmail: `erin.${stamp}@example.invalid`,
        ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["meeting", "notification", "task_relation", "task_event", "task", "task_project_member", "task_project",
        "task_ref_reservation", "leave_request", "timesheet_entry",
        "time_entry_event", "timesheet", "working_window", "role_capability", "role", "capability_grant",
        "employment"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["bob", "alice", "carol", "dave", "erin"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

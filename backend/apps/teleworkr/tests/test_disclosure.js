/**
 * Tests H5 — the disclosure surface. The personal access log grouped by actor
 * and action, the live mirror whose sees list is produced by the same permission
 * checks the API enforces and whose does-not-see list quotes the ceiling, the
 * retention table from the entity register, and the self-service export bundle.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests disclosure
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const disclosure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/disclosure.js`);
const disclosureapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/disclosure.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Disclosure test failed: ${label} ${detail||""}`);}
}

const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success"); return null;}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 80)}`, true); return err;}
}

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "disclosure")) {
        LOG.console("Skipping disclosure test case, not called.\n"); return true;
    }
    LOG.console("\nH5 disclosure\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _seed(w);
        await _testAccessLog(w);
        await _testViewers(w);
        await _testMirror(w);
        await _testRetention(w);
        await _testExport(w);
        await _testExportOther(w);
        await _testAPI(w);
        await _testManagedTime(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  disclosure tests threw: ${err}\n`); LOG.error(`Disclosure tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nDisclosure tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

async function _seed(w) {
    const today = new Date().toISOString().substring(0, 10);
    w.task = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice,
        title: "Single-pager", project: "APIBot", due_date: "2026-08-24"});
    await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: today,
        client_event_id: "disc-1", task_ref: w.task.task_ref, duration_seconds: 3600, source: "timer"});
    await time.recordEventAsync({org_id: w.org_id, person_id: w.alice, entry_date: today,
        client_event_id: "disc-2", task_ref: w.task.task_ref, duration_seconds: 1800, source: "reconstructed",
        reconstructed: true, signal: JSON.stringify({type: "calendar", name: "1:1 Mary"})});
    await windows.setWindowAsync({org_id: w.org_id, person_id: w.alice,
        timezone: "Etc/GMT+5", start_minute: 540, end_minute: 1020, days: [1,2,3,4,5],
        valid_from: "2026-01-01"});

    const now = Math.floor(Date.now()/1000);
    for (const action of ["timesheet.approved", "timesheet.approved"])
        await audit.writeAsync({org_id: w.org_id, action, object_type: "timesheet", object_ref: "W33",
            actor_person_id: w.bob, subject_person_id: w.alice, occurred_at: now});
    await audit.writeAsync({org_id: w.org_id, action: "time_entry.edited", object_type: "time_entry",
        object_ref: "e-1", actor_person_id: w.carol, subject_person_id: w.alice, occurred_at: now});
    await audit.writeAsync({org_id: w.org_id, action: "time_entry.edited", object_type: "time_entry",
        object_ref: "e-2", actor_person_id: w.alice, subject_person_id: w.alice, occurred_at: now});
    await audit.writeAsync({org_id: w.org_id, action: "timesheet.approved", object_type: "timesheet",
        object_ref: "W20", actor_person_id: w.bob, subject_person_id: w.alice,
        occurred_at: now - 100*86400});
}

async function _testAccessLog(w) {
    LOG.console("\n the personal access log\n");
    const log = await disclosure.accessLogAsync({org_id: w.org_id, person_id: w.alice, days: 90});
    _check("the log groups by actor and action with counts",
        log.accesses.length == 2, JSON.stringify(log.accesses));
    const byBob = log.accesses.find(entry => entry.actor_person_id == w.bob);
    const byCarol = log.accesses.find(entry => entry.actor_person_id == w.carol);
    _check("approvals are counted", byBob?.action == "timesheet.approved" && byBob.count == 2,
        JSON.stringify(byBob));
    _check("corrections are counted", byCarol?.action == "time_entry.edited" && byCarol.count == 1);
    _check("the log names the people", byBob?.display_name == "bob" && byCarol?.display_name == "carol");
    _check("the person's own actions are counted separately", log.self_count == 1, `${log.self_count}`);
    _check("actions older than the window fall out", !log.accesses.some(entry => entry.action == "timesheet.approved" && entry.count == 3));
}

async function _testViewers(w) {
    LOG.console("\n the switcher's perspectives are resolved, not hand-wired\n");
    const {viewers} = await disclosure.viewersAsync({org_id: w.org_id, person_id: w.alice});
    _check("self is always first", viewers[0].person_id == w.alice && viewers[0].role == "self");
    _check("the manager on record is offered",
        viewers.some(v => v.person_id == w.bob && v.role == "manager" && v.display_name == "bob"),
        JSON.stringify(viewers));
    _check("whoever holds leave_policy.publish stands in for HR",
        viewers.some(v => v.person_id == w.carol && v.role == "hr"));
    _check("whoever holds audit.read_all stands in for admin",
        viewers.some(v => v.person_id == w.dave && v.role == "admin"));
    _check("a role already matched by the manager is not offered twice",
        viewers.filter(v => v.person_id == w.bob).length == 1);

    const {viewers: forErin} = await disclosure.viewersAsync({org_id: w.org_id, person_id: w.erin});
    _check("someone with no manager and no HR/admin coincidence just sees themselves plus real roles",
        forErin[0].role == "self" && forErin.some(v => v.role == "hr") && forErin.some(v => v.role == "admin") &&
        !forErin.some(v => v.role == "manager"));
}

async function _testMirror(w) {
    LOG.console("\n the mirror is generated from the engine\n");
    const shared = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.bob, assignee_person_id: w.alice,
        title: "Team task", project: "APIBot", due_date: "2026-08-24"});
    const asBob = await disclosure.mirrorAsync({org_id: w.org_id, person_id: w.alice, viewer_person_id: w.bob});
    _check("a lead sees the weekly totals with the billable split",
        asBob.sees.weekly_totals?.total_seconds == 5400 &&
        asBob.sees.weekly_totals.by_task.some(row => row.task_ref == w.task.task_ref),
        JSON.stringify(asBob.sees.weekly_totals));
    _check("the reconstructed count is part of the totals",
        asBob.sees.weekly_totals.reconstructed_count == 1);
    _check("the totals carry no per-entry times",
        JSON.stringify(asBob.sees.weekly_totals).includes("started_at") == false);
    _check("the lead sees task status and due dates only for readable tasks",
        asBob.sees.task_status_and_due_dates.length == 1 &&
        asBob.sees.task_status_and_due_dates.some(row => row.task_ref == shared.task_ref && row.due_date == "2026-08-24"));
    _check("the declared working window is visible to the team",
        asBob.sees.working_window?.timezone == "Etc/GMT+5");
    _check("leave dates answer honestly until the J-section exists",
        Array.isArray(asBob.sees.leave_dates) && asBob.sees.leave_dates.length == 0);

    _check("the does-not-see list quotes the never-measured ceiling",
        asBob.does_not_see.some(item => item.item == "keystrokes.read") &&
        asBob.does_not_see.some(item => item.item == "idle minutes"));

    const asErin = await disclosure.mirrorAsync({org_id: w.org_id, person_id: w.alice, viewer_person_id: w.erin});
    _check("a viewer with no grants sees no gated view",
        !("weekly_totals" in asErin.sees) && !("task_status_and_due_dates" in asErin.sees));
    _check("and the mirror says why for each",
        asErin.does_not_see.some(item => item.item.startsWith("Weekly total")) &&
        asErin.does_not_see.some(item => item.item.startsWith("Task status")));

    const asCarol = await disclosure.mirrorAsync({org_id: w.org_id, person_id: w.alice, viewer_person_id: w.carol});
    _check("HR sees the totals through its org-wide read",
        asCarol.sees.weekly_totals?.total_seconds == 5400);
}

async function _testRetention(w) {
    LOG.console("\n retention in concrete numbers\n");
    const entities = await disclosure.retentionAsync();
    const auditEvent = entities.find(entry => entry.entity == "audit_event");
    const timeEvent = entities.find(entry => entry.entity == "time_entry_event");
    const comment = entities.find(entry => entry.entity == "task_comment");
    _check("audit entries keep seven years, anchored to the event",
        auditEvent?.keep == "7y" && auditEvent?.anchor == "occurred_at");
    _check("time entries keep seven years",
        timeEvent?.keep == "7y" && timeEvent?.anchor == "period_closed");
    _check("comments keep as long as their task",
        comment && comment.keep === null);
}

async function _testExport(w) {
    LOG.console("\n the self-service export\n");
    const bundle = await disclosure.exportMyDataAsync({org_id: w.org_id, person_id: w.alice});
    _check("the bundle carries the person", bundle.person?.email == w.aliceEmail);
    _check("employment history is included", bundle.employments.length == 1);
    _check("time entries are included", bundle.time_entries.length == 2);
    _check("the audit entries about them are included",
        bundle.audit_entries_about_me.some(entry => entry.action == "timesheet.approved"));
    _check("their tasks and the window are included",
        bundle.tasks.some(row => row.task_ref == w.task.task_ref) && bundle.working_windows.length == 1);
    _check("the bundle serialises", Boolean(JSON.stringify(bundle).length));

    await _checkThrows("an unknown person is refused", _ =>
        disclosure.exportMyDataAsync({org_id: w.org_id, person_id: "ghost-person"}));
}

async function _testExportOther(w) {
    LOG.console("\n exporting another person's data (person_data.export)\n");

    await _checkThrows("an actor with no person_data.export grant is refused", _ =>
        disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.erin,
            person_id: w.alice, reason: "test", step_up_verified: true}));

    await _checkThrows("a lead's scope does not cover someone outside their direct reports", _ =>
        disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.bob,
            person_id: w.carol, reason: "test", step_up_verified: true}));

    const bundle = await disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.bob,
        person_id: w.alice, reason: "DSAR fulfilment", step_up_verified: true});
    _check("a lead exporting their report's data gets the same bundle shape self-export produces",
        bundle.person?.email == w.aliceEmail && bundle.time_entries.length == 2 &&
        bundle.tasks.some(row => row.task_ref == w.task.task_ref), JSON.stringify(Object.keys(bundle)));

    await _checkThrows("no reason is refused, naming the capability", _ =>
        disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.bob,
            person_id: w.alice, step_up_verified: true}));

    await _checkThrows("no step-up is refused even with the right capability and a reason", _ =>
        disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.bob,
            person_id: w.alice, reason: "test"}));

    const signature = await dblayer.getQueryOrThrow(
        "SELECT * FROM audit_event WHERE org_id=? AND action='person_data.exported' AND subject_person_id=?",
        [w.org_id, w.alice]);
    _check("the export is a signature in the audit log, with its reason",
        signature.length == 1 && signature[0].actor_person_id == w.bob &&
        signature[0].reason == "DSAR fulfilment", JSON.stringify(signature));
    _check("the action name lands in H4's own export category (ends in .exported)",
        signature[0].action.endsWith(".exported"));

    const carolExport = await disclosure.exportPersonDataAsync({org_id: w.org_id, actor_person_id: w.carol,
        person_id: w.erin, reason: "org-wide DSAR", step_up_verified: true});
    _check("HR's org-wide scope covers anyone, not just direct reports", carolExport.person?.person_id == w.erin);
}

async function _testAPI(w) {
    LOG.console("\n the disclosure API\n");
    const log = await disclosureapi.doService({op: "access_log", id: w.aliceEmail, org: w.org_id});
    _check("op access_log answers true with the grouped accesses",
        log.result === true && Array.isArray(log.accesses));

    const viewers = await disclosureapi.doService({op: "viewers", id: w.aliceEmail, org: w.org_id});
    _check("op viewers answers with the resolved switcher options",
        viewers.result === true && viewers.viewers.some(v => v.role == "manager" && v.person_id == w.bob));

    const mirror = await disclosureapi.doService({op: "mirror", id: w.aliceEmail, org: w.org_id,
        viewer_person_id: w.bob});
    _check("op mirror renders the chosen viewer's view",
        mirror.result === true && mirror.sees?.weekly_totals?.total_seconds == 5400);

    const retention = await disclosureapi.doService({op: "retention", id: w.aliceEmail, org: w.org_id});
    _check("op retention answers with the register", retention.result === true &&
        retention.entities.some(entry => entry.entity == "audit_event"));

    const exported = await disclosureapi.doService({op: "export", id: w.aliceEmail, org: w.org_id});
    _check("op export answers with the bundle", exported.result === true && Boolean(exported.person));

    const exportedOther = await disclosureapi.doService({op: "export_other", id: w.bobEmail, org: w.org_id,
        person_id: w.alice, reason: "DSAR fulfilment", step_up_verified: true});
    _check("op export_other answers with the named person's bundle",
        exportedOther.result === true && exportedOther.person?.email == w.aliceEmail);

    const refusedOther = await disclosureapi.doService({op: "export_other", id: w.erinEmail, org: w.org_id,
        person_id: w.alice, reason: "test", step_up_verified: true});
    _check("op export_other is refused through the API too, for an actor with no grant",
        refusedOther.result === false && /person_data.export/.test(refusedOther.reason||""));

    const unknown = await disclosureapi.doService({op: "retention", id: "nobody@example.invalid", org: w.org_id});
    _check("an unknown actor is refused", unknown.result === false && /No person/.test(unknown.reason||""));
}

async function _testManagedTime(w) {
    const {org_id} = w, admin = {org_id, actor_person_id: w.dave};
    const {project_id} = await projects.mutateAsync({...admin, action: "create", name: "Limited access"});
    const membership = (action, person_id) => projects.mutateAsync({...admin, action, project_id, person_id});
    for (const person of [w.alice, w.bob]) await membership("add_member", person);
    const task = await tasks.createTaskAsync({org_id, project_id, actor_person_id: w.bob,
        assignee_person_id: w.alice, title: "Restricted budget"});
    const owner = {org_id, person_id: w.alice};
    const entry_date = new Date().toISOString().slice(0, 10), week_start = time.weekStartOf(entry_date);
    const entry = await time.recordEventAsync({...owner, entry_date, task_ref: task.task_ref, duration_seconds: 900,
        project: "Sensitive project", client_code: "Sensitive client", note: "Sensitive note",
        source: "reconstructed", reconstructed: true, signal: JSON.stringify({name: "Sensitive source"})});
    const edited = await time.editOwnAsync({...owner, entry_event_id: entry.entry_event_id, reason: "Sensitive edit",
        changes: {duration_seconds: 1200}});
    await time.recordEventAsync({...owner, entry_date, duration_seconds: 60, billable: false});
    await time.submitTimesheetAsync({...owner, week_start});
    await time.approveTimesheetAsync({org_id, actor_person_id: w.bob, subject_person_id: w.alice, week_start});
    const other = () => disclosure.exportPersonDataAsync({...owner, actor_person_id: w.bob, reason: "Test", step_up_verified: true});
    const visible = await other();
    _check("the exporting member can read task-linked notes and the approved reference",
        visible.timesheet_entries.some(t => t.task_ref == task.task_ref && t.note == entry.note) &&
        visible.audit_entries_about_me.some(a => a.action == "timesheet.approved" && a.detail.includes(task.task_ref)));
    await membership("remove_member", w.bob);
    const redacted = await other();
    const clean = object => ![task.task_ref, task.title, "Sensitive", project_id].some(value =>
        JSON.stringify(object).includes(value));
    _check("removed manager cannot export a managed task through notes, pins or prior audit details", clean(redacted));
    _check("masked exports retain ledger revisions, submission pins, dates and durations",
        redacted.time_entries.some(t => t.entry_event_id == entry.entry_event_id && t.duration_seconds == 900) &&
        redacted.timesheet_entries.some(t => t.entry_event_id == edited.entry_event_id &&
            t.entry_date == entry_date && t.duration_seconds == 1200 && !t.task_ref));
    const view = await time.timesheetForApproverAsync(org_id, w.bob, w.alice, week_start);
    const unbound = view.totals.by_task.filter(t => !t.task_ref);
    _check("the approver's totals combine hidden work with unbound time without losing the billable split",
        clean(view) && view.totals.total_seconds == 6660 && view.totals.reconstructed_count == 2 &&
        unbound.length == 1 && unbound[0].seconds == 1260 && unbound[0].billable_seconds == 1200 &&
        unbound[0].entries == 2 && unbound[0].reconstructed);
    const mirror = () => disclosure.mirrorAsync({...owner, viewer_person_id: w.bob});
    const asManager = await mirror();
    _check("the weekly mirror agrees with the masked approver read",
        clean(asManager) && asManager.sees.weekly_totals.total_seconds == 6660);
    await membership("add_member", w.bob);
    await tasks.updateTaskAsync({org_id, actor_person_id: w.bob, task_ref: task.task_ref, changes: {status: "done"}});
    await membership("remove_member", w.alice);
    _check("a removed subject cannot regain the task through another viewer or their own export",
        clean(await mirror()) && clean(await disclosure.exportMyDataAsync(owner)) && clean(await other()));
    const ownWeek = await time.timesheetForOwnerAsync(org_id, w.alice, week_start);
    _check("the independent owner ledger retains its original records", ownWeek.events.some(t =>
        t.entry_event_id == entry.entry_event_id && t.note == entry.note && t.task_ref == task.task_ref));
    await membership("add_member", w.alice);
    const restored = await other();
    _check("restoring membership reveals the original pin and unchanged approval snapshot",
        restored.timesheet_entries.some(t => t.task_ref == task.task_ref && t.note == entry.note) &&
        restored.audit_entries_about_me.some(a => a.action == "timesheet.approved" && a.detail.includes(task.task_ref)));
}

// ---------------------------------------------------------------------------
// world and cleanup
// ---------------------------------------------------------------------------

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Disclosure test ${stamp}`, home_jurisdiction: "GB"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        people[who] = await spine.createPersonAsync(
            {display_name: who, email: `${who}.${stamp}@example.invalid`});
    const line = {alice: people.bob.person_id, bob: null, carol: null, dave: null, erin: null};
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "GB",
        manager_person_id: line[who], contract_type: "employee", valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    await permissions.assignRoleAsync(org.org_id, people.alice.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "lead", from);
    await permissions.assignRoleAsync(org.org_id, people.carol.person_id, "hr", from);
    await permissions.assignRoleAsync(org.org_id, people.dave.person_id, "admin", from);

    return {org_id: org.org_id, aliceEmail: `alice.${stamp}@example.invalid`,
        bobEmail: `bob.${stamp}@example.invalid`, erinEmail: `erin.${stamp}@example.invalid`,
        ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["task_relation", "task_watcher", "task_comment", "task_event", "task", "task_project_member",
        "task_project", "task_ref_reservation", "timesheet_entry"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM working_window WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM time_entry_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM timesheet WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

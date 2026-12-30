/**
 * TM-005/007. Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests taskprojects
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/tasks.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const search = require(`${TELEWORKR_CONSTANTS.LIBDIR}/search.js`);
const disclosure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/disclosure.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "taskprojects") return true;
    const {org_id} = await spine.createOrgAsync({name: "Project tests " + Date.now()});
    const other = await spine.createOrgAsync({name: "Second organization " + Date.now()});
    const people = {};
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        await permissions.ensureBuiltinRolesAsync(other.org_id);
        for (const [name, role] of Object.entries({admin: "admin", member: "employee", lead: "lead",
            hr: "hr", guest: "guest", suspended: "employee", outsider: "admin"})) {
            const tenant = name == "outsider" ? other.org_id : org_id;
            const {person_id} = await spine.createPersonAsync({display_name: name, email: `${name}.${org_id}@example.invalid`});
            people[name] = person_id;
            await spine.recordEmploymentAsync({org_id: tenant, person_id,
                status: name == "suspended" ? "suspended" : "active", jurisdiction: "GB",
                contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
            await permissions.assignRoleAsync(tenant, person_id, role, {granted_by: "system", valid_from: "2026-01-01"});
        }
        await _exercise(org_id, other.org_id, people);
        await _linkedWork(org_id, other.org_id, people);
        LOG.console("Task projects: label review, access, handover, retention and audit passed.\n");
        return true;
    } finally {
        for (const table of ["task_comment", "task_watcher", "task_relation", "task_event", "task", "notification", "task_ref_reservation", "task_project_member",
            "task_project", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id IN (?,?)`, [org_id, other.org_id]);
        for (const id of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [id]);
    }
}

async function _exercise(org_id, other_org, people) {
    const admin = {org_id, actor_person_id: people.admin};
    const list = actor_person_id => projects.listAsync({org_id, actor_person_id});
    const forbidden = promise => assert.rejects(promise, {code: "forbidden"});
    const change = (action, fields={}) => projects.mutateAsync({...admin, action, ...fields});
    const create = name => change("create", {name, description: "  Original scope  "});
    const deny = (person_id, scope_ref, extra={}) => permissions.grantAsync({org_id, person_id,
        capability: "task.read", scope_type: "project", effect: "deny", scope_ref, ...extra});

    await assert.rejects(create("   "), /name/);
    const first = await create("  Delta  ");
    const {project_id} = first;
    const update = fields => change("update", {project_id, ...fields});
    const add = person_id => change("add_member", {project_id, person_id});
    const remove = person_id => change("remove_member", {project_id, person_id});
    const check = (person_id, options) => db.runInTransactionAsync(exec =>
        projects.requireActiveViaAsync(exec, org_id, project_id, person_id, options));
    assert.equal(first.projects[0].name, "Delta");
    assert.equal(first.projects[0].description, "Original scope");
    assert.deepEqual(first.projects[0].eligible.map(p => p.display_name), ["admin", "hr", "lead", "member"]);
    await assert.rejects(create("delta"), /unavailable/);
    await assert.rejects(update({active: "false"}), /active/);
    await forbidden(projects.mutateAsync({...admin, action: "create", actor_person_id: people.lead, name: "No"}));
    await forbidden(projects.mutateAsync({org_id: other_org, actor_person_id: people.outsider,
        action: "update", project_id, name: "No"}));
    for (const person of [people.suspended, people.outsider, people.guest]) {
        await forbidden(add(person));
        await forbidden(list(person));
    }
    await forbidden(check(people.admin)); // Admin visibility does not make them eligible for assignment.
    assert.deepEqual((await list(people.hr)).projects, []);
    await add(people.member);
    assert.equal((await add(people.member)).projects[0].members.length, 1);
    const memberView = await list(people.member);
    assert.equal(memberView.can_manage, false);
    assert.equal(memberView.projects[0].members, undefined);
    assert.deepEqual(memberView.eligible, []);
    await forbidden(change("remove_member", {project_id, person_id: people.member, actor_person_id: people.member}));

    // A matching label is never silently mapped. Simulate a reviewed link on
    // just one row and verify that renaming cannot rewrite the original text.
    const task = await tasks.createTaskAsync({...admin, title: "Assigned", project: "Delta",
        assignee_person_id: people.member});
    const second = await tasks.createTaskAsync({...admin, title: "Another", project: "delta"});
    const review = await db.getQueryOrThrow("SELECT * FROM task_project_review WHERE org_id=? AND candidate='delta'", [org_id]);
    assert.equal(review[0].spelling_count, 2);
    assert.deepEqual(JSON.parse(review[0].original_labels).sort(), ["Delta", "delta"]);
    const link = "UPDATE task SET project_id=? WHERE org_id=? AND task_id=?";
    const original = await db.getQueryOrThrow("SELECT * FROM task WHERE org_id=? ORDER BY task_id", [org_id]);
    await assert.rejects(db.runInTransactionAsync(async exec => {
        await exec.runCmd(link, [project_id, org_id, task.task_id]);
        assert.equal((await exec.getQuery("SELECT task_count FROM task_project_review WHERE org_id=?", [org_id]))[0].task_count, 1);
        throw new Error("Rollback rehearsal");
    }), /Rollback rehearsal/);
    assert.deepEqual(await db.getQueryOrThrow("SELECT * FROM task WHERE org_id=? ORDER BY task_id", [org_id]), original);
    await db.runCmdOrThrow(link, [project_id, org_id, task.task_id]);
    const changed = (await update({name: "Renamed", description: null, active: false})).projects[0];
    assert.equal(changed.active, 0);
    assert.equal(changed.description, null);
    assert.equal(changed.open_count, 1);
    assert.equal(changed.members[0].open_count, 1);
    assert.equal((await list(people.member)).projects[0].open_count, 1);
    await assert.rejects(check(people.member), /inactive/);
    assert.equal((await check(people.member, {allowInactive: true})).name, "Renamed");
    await assert.rejects(remove(people.member), /open tasks/);
    const labels = await db.getQueryOrThrow("SELECT project_id,project FROM task WHERE org_id=? ORDER BY task_ref", [org_id]);
    assert.deepEqual(labels, [{project_id, project: "Delta"}, {project_id: null, project: second.project}]);
    await update({active: true});
    assert.equal((await check(people.member)).active, 1);
    await tasks.updateTaskAsync({...admin, task_ref: task.task_ref, changes: {status: "done"}});
    await remove(people.member);
    await forbidden(check(people.member));
    assert.deepEqual((await list(people.member)).projects, []);
    await add(people.member);
    const history = await db.getQueryOrThrow("SELECT ended_at FROM task_project_member WHERE org_id=? AND person_id=?",
        [org_id, people.member]);
    assert.equal(history.length, 2);
    assert.equal(history.filter(m => m.ended_at != null).length, 1);

    await deny(people.hr, project_id, {valid_from: "2025-01-01", valid_to: "2025-02-01"});
    await add(people.hr);
    await deny(people.member, project_id);
    await deny(people.hr, "Renamed");
    await deny(people.lead, project_id);
    await forbidden(add(people.lead));
    await forbidden(check(people.hr));
    assert.deepEqual((await list(people.hr)).projects, []);
    assert.deepEqual((await list(people.member)).projects, []);
    assert.deepEqual((await list(people.admin)).projects[0].eligible.map(p => p.display_name), ["admin"]);
    await deny(people.admin, project_id);
    assert.deepEqual((await list(people.admin)).projects, []);
    await forbidden(update({name: "Should fail"}));
    const audit = await db.getQueryOrThrow(`SELECT action,detail FROM audit_event WHERE org_id=?
        AND object_type='task_project' AND object_ref=? ORDER BY rowid`, [org_id, project_id]);
    assert.deepEqual(audit.map(r => r.action), ["created","member_added","updated","updated",
        "member_removed","member_added","member_added"].map(a => "task_project." + a));
    assert.doesNotMatch(JSON.stringify(audit), /Delta|Renamed|Original scope/);
}

async function _linkedWork(org_id, otherOrg, people) {
    const call = (user, op, extra={}) => api.doService({op, org: user == "outsider" ? otherOrg : org_id,
        id: user + "." + org_id + "@example.invalid", ...extra});
    const {project_id} = await call("admin", "project", {action: "create", name: "Handover"});
    assert.ok(project_id);
    const change = (action, extra) => call("admin", "project", {project_id, action, ...extra});
    for (const person_id of [people.member, people.hr]) assert.ok((await change("add_member", {person_id})).result);
    const work = {project_id, title: "Mailbox migration", due_date: "2027-04-21"};
    const {task} = await call("member", "create", work);
    assert.equal(task.project_id, project_id);
    const target = {task_ref: task.task_ref};
    const list = user => call(user, "list", {filters: {project_id}, options: true});
    const picker = await call("member", "assignees", target);
    assert.deepEqual(picker.assignees.map(p => p.display_name), ["hr", "member"]);
    assert.equal((await list("hr")).total, 0); // membership is not a read grant
    assert.equal((await list("admin")).total, 1);
    assert.equal((await call("lead", "create", {...work, assignee_person_id: people.hr})).code, "forbidden");
    assert.equal((await call("member", "assign", {...target, assignee_person_id: people.lead})).code, "forbidden");
    assert.equal((await call("member", "update", {...target, changes: {project_id: null}})).code, "forbidden");
    await call("member", "comment", {...target, body: "Access test"});
    await call("member", "watch", target);
    assert.ok((await call("member", "assign", {...target, assignee_person_id: people.hr})).result);
    assert.equal((await list("hr")).total, 1);
    const child = await call("hr", "subtask", {parent_task_ref: task.task_ref, title: "Linked child"});
    assert.equal(child.child.project_id, project_id);
    assert.ok((await change("update", {name: "Moved", active: false})).result);
    assert.equal((await list("hr")).rows[0].project_name, "Moved");
    assert.equal((await call("hr", "create", work)).result, false);
    assert.ok((await change("update", {active: true})).result);
    assert.ok((await change("remove_member", {person_id: people.member})).result);
    // The removed person is still creator and watcher. Neither maintains access.
    for (const user of ["member", "outsider"]) {
        const result = await list(user);
        assert.equal(result.total, 0);
        assert.ok(!JSON.stringify(result).includes("Moved"));
        for (const op of ["get", "comment", "update", "assign", "watch", "assignees"]) {
            const attempt = await call(user, op, {...target, body: "Denied", changes: {title: "Denied"}, assignee_person_id: people.hr});
            assert.equal(attempt.result, false);
            assert.ok(!JSON.stringify(attempt).includes(work.title));
        }
    }
    assert.deepEqual((await search.searchAsync({org_id, actor_person_id: people.member, query: work.title})).items, []);
    const bundle = await disclosure.exportMyDataAsync({org_id, person_id: people.member});
    assert.ok(!bundle.tasks.some(t => t.task_id == task.task_id) && !bundle.comments.some(t => t.task_id == task.task_id));
    const dates = () => calendar.tasksDueAsync(org_id, people.hr, work.due_date, work.due_date);
    assert.equal((await dates()).length, 1);
    await permissions.grantAsync({org_id, person_id: people.hr, capability: "task.read", scope_type: "project",
        effect: "deny", scope_ref: project_id});
    assert.equal((await dates()).length, 0);
    assert.equal((await list("hr")).total, 0);
}

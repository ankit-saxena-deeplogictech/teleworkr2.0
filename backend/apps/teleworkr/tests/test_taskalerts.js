/**
 * TM-017. Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests taskalerts
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const notices = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "taskalerts") return true;
    const {org_id} = await spine.createOrgAsync({name: "Task alerts " + Date.now()});
    const people = {};
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        for (const [key, display_name] of Object.entries({admin: "Pat Jones", reporter: "Pat", owner: "Sam", other: "Casey"})) {
            const {person_id} = await spine.createPersonAsync({display_name, email: `${key}.${org_id}@example.invalid`});
            people[key] = person_id;
            await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: "GB",
                contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
            await permissions.assignRoleAsync(org_id, person_id, key == "admin" ? "admin" : "employee", {granted_by: "system"});
        }
        await _exercise(org_id, people);
        LOG.console("Task alerts: subscriptions, mentions, replay, audience changes and feed counts passed.\n");
        return true;
    } finally {
        for (const table of ["notification", "notification_read", "notification_setting", "task_watcher",
            "task_comment", "task_event", "task", "task_ref_reservation", "task_project_member",
            "task_project", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [id]);
    }
}

async function _exercise(org_id, {admin, reporter, owner, other}) {
    const manage = (action, data) => projects.mutateAsync({org_id, actor_person_id: admin, action, ...data});
    const queue = person => notices.briefQueueAsync(org_id, person, "en");
    const {project_id} = await manage("create", {name: "Private project"});
    for (const person_id of [owner, reporter]) await manage("add_member", {project_id, person_id});
    const task = await tasks.createTaskAsync({org_id, actor_person_id: reporter, assignee_person_id: owner,
        project_id, title: "Private task"});
    const {task_ref} = task;
    const comment = (actor_person_id, body) => tasks.addCommentAsync({org_id, actor_person_id, task_ref, body});
    await tasks.addWatcherAsync({org_id, actor_person_id: owner, task_ref});
    const first = await comment(reporter, "@Sam, @SAM, @Pat, @Pat Jones, @Casey");
    await Promise.all([notices.taskCommentAsync(task, first), notices.taskCommentAsync(task, first)]);
    assert.deepEqual((await queue(owner)).map(n => n.category), ["task_assigned", "comment_mention"]);
    assert.equal((await queue(owner))[1].label, "You were mentioned in a task comment");
    assert.equal((await queue(admin))[0].task_ref, task_ref);
    assert.deepEqual(await queue(reporter), []); // Author.
    assert.deepEqual(await queue(other), []); // Mention without access.
    await comment(reporter, "Please check mail@Sam and @Sammy.");
    assert.equal((await queue(owner))[2].label, "New comment on a task you follow");
    assert.equal((await queue(admin)).length, 1);
    await notices.setVolumeAsync(org_id, owner, "comment_mention", "off");
    await comment(reporter, "@Sam muted");
    assert.equal((await queue(owner)).length, 3);

    // A direct mention can reach an authorized non-watcher. Removing their
    // membership hides queued and delivered rows, even for the task creator.
    await notices.notifyAsync({org_id, category: "security_incident", recipient_person_id: reporter});
    await comment(owner, "@Pat Jones and @Pat");
    assert.equal((await queue(reporter)).length, 1);
    await notices.ackBriefAsync(org_id, reporter);
    const seen = await notices.feedAsync(org_id, reporter);
    assert.equal(seen.unread_count, 2);
    await comment(owner, "@Pat, another question");
    await manage("remove_member", {project_id, person_id: reporter});
    assert.deepEqual(await queue(reporter), []);
    const feed = await notices.feedAsync(org_id, reporter, {limit: 1});
    assert.deepEqual(feed.notifications.map(n => n.category), ["security_incident"]);
    assert.equal(feed.unread_count, 1);
    assert.equal((await notices.summaryAsync(org_id, reporter)).unread_count, 1);
    await assert.rejects(notices.markAndSummarizeAsync(org_id, reporter, {read_cursor: seen.read_cursor}), /watermark/);

    // No stale assignment notice when the former owner can still read as an admin.
    await manage("add_member", {project_id, person_id: admin});
    await tasks.assignTaskAsync({org_id, actor_person_id: owner, task_ref, assignee_person_id: admin});
    assert.equal((await queue(admin)).some(n => n.category == "task_assigned"), true);
    await tasks.assignTaskAsync({org_id, actor_person_id: admin, task_ref, assignee_person_id: owner});
    assert.equal((await queue(admin)).some(n => n.category == "task_assigned"), false);
    assert.equal((await queue(owner)).filter(n => n.category == "task_assigned").length, 1);
    await notices.ackBriefAsync(org_id, owner);
    await tasks.deleteTaskAsync({org_id, actor_person_id: admin, task_ref});
    assert.deepEqual(await queue(admin), []);
    assert.equal((await notices.summaryAsync(org_id, owner)).unread_count, 0);
    assert.deepEqual((await notices.feedAsync(org_id, owner)).notifications, []);
}

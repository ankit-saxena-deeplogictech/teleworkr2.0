/**
 * Managed project references in independently shared content.
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests tasklinks
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const tasklinks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasklinks.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const chat = require(`${TELEWORKR_CONSTANTS.LIBDIR}/chat.js`);
const wiki = require(`${TELEWORKR_CONSTANTS.LIBDIR}/wiki.js`);
const wikiapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/wiki.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const telemeet = require(`${TELEWORKR_CONSTANTS.LIBDIR}/telemeet.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "tasklinks") return true;
    const {org_id} = await spine.createOrgAsync({name: "Task link tests " + Date.now()});
    const people = {};
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        for (const role of ["admin", "employee", "lead"]) {
            const {person_id} = await spine.createPersonAsync({display_name: role, email: `${role}.${org_id}@example.invalid`});
            people[role] = person_id;
            await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: "GB",
                contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
            await permissions.assignRoleAsync(org_id, person_id, role, {granted_by: "system", valid_from: "2026-01-01"});
        }
        await _exercise(org_id, people);
        LOG.console("Managed task links in chat, wiki and Telemeet passed.\n");
        return true;
    } finally {
        for (const table of ["room_note_line", "room_participant", "room_invitee", "meeting_room", "meeting", "time_entry_event",
            "wiki_page_task_link", "wiki_page", "wiki_space_member", "wiki_space", "wiki_creation", "chat_member", "chat_conversation",
            "task_comment", "task_watcher", "task_relation", "task_event", "task", "notification", "task_ref_reservation",
            "task_project_member", "task_project", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [id]);
    }
}

async function _exercise(org_id, people) {
    const admin = {org_id, actor_person_id: people.admin}, lead = {org_id, actor_person_id: people.lead};
    const {project_id} = await projects.mutateAsync({...admin, action: "create", name: "Client"});
    await projects.mutateAsync({...admin, action: "add_member", project_id, person_id: people.employee});
    const {task_ref} = await tasks.createTaskAsync({...admin, project_id, title: "Restricted", assignee_person_id: people.employee});
    const plain = (await tasks.createTaskAsync({...admin, title: "Plain"})).task_ref;
    const alias = " " + task_ref.toLowerCase() + " ";
    const refs = [task_ref, alias, null, plain, "TASK-9000", "other"];
    const hidden = person_id => tasklinks.hiddenRefsAsync(org_id, person_id, refs);
    assert.deepEqual(await hidden(people.lead), new Set([task_ref, alias]));
    assert.deepEqual(await hidden(people.employee), new Set());
    assert.deepEqual(await hidden(people.admin), new Set());
    assert.deepEqual(await tasklinks.hiddenRefsAsync("elsewhere", null, refs), new Set());

    await assert.rejects(chat.createChannelAsync({...lead, title: "hidden", task_ref: alias}), /unavailable/);
    const {conversation} = await chat.createChannelAsync({...admin, title: "team", task_ref});
    const channelRef = async id => (await chat.channelsAsync(org_id, id)).channels.find(row => row.title == "team").task_ref;
    assert.equal(await channelRef(people.lead), null);
    assert.equal(await channelRef(people.employee), task_ref);
    await chat.joinChannelAsync({...lead, conversation_id: conversation.conversation_id});
    assert.equal((await chat.conversationsAsync(org_id, people.lead)).conversations[0].task_ref, null);
    assert.equal((await chat.createChannelAsync({...lead, title: "other", task_ref: "other"})).conversation.task_ref, "other");

    const {space_id} = await wiki.createSpaceAsync({...admin, name: "Team", slug: "team", default_visibility: "org"});
    const {page_id} = await wiki.createPageDraftAsync({...admin, space_id, title: "Call", slug: "call"});
    const call = (role, op, ref = task_ref) => wikiapi.doService({org: org_id, id: `${role}.${org_id}@example.invalid`,
        op, page_id, task_ref: ref});
    assert.equal((await call("lead", "link_task")).result, false);
    for (const ref of [task_ref, plain, "other"]) assert.equal((await call("admin", "link_task", ref)).result, "linked");
    assert.equal((await call("lead", "unlink_task")).result, false);
    assert.deepEqual((await call("lead", "pages_for_task")).pages, []);
    assert.equal((await call("employee", "pages_for_task")).pages[0].page_id, page_id);
    assert.deepEqual(new Set((await call("lead", "tasks_for_page")).task_refs), new Set([plain, "other"]));
    assert.ok((await call("employee", "tasks_for_page")).task_refs.includes(task_ref));

    const starts_at = Math.floor(Date.now()/1000) + 3600;
    const {meeting_id} = await meetings.createAsync({org_id, owner_person_id: people.admin, title: "Weekly", starts_at,
        ends_at: starts_at + 1800, attendee_person_ids: [people.lead, people.employee]});
    const {room} = await telemeet.createRoomAsync({...admin, meeting_id, task_ref});
    const room_id = room.room_id;
    assert.equal((await telemeet.createRoomAsync({...lead, meeting_id})).room.task_ref, null);
    assert.equal((await telemeet.myRoomsAsync(org_id, people.lead)).rooms[0].task_ref, null);
    assert.equal((await telemeet.myRoomsAsync(org_id, people.employee)).rooms[0].task_ref, task_ref);
    assert.equal((await telemeet.joinAsync({...lead, room_id})).room.task_ref, null);
    await telemeet.noteAddAsync({...lead, room_id, kind: "action", text: "Follow up", assignee_person_id: people.employee});
    await db.runCmdOrThrow("UPDATE room_participant SET joined_at=joined_at-90 WHERE room_id=?", [room_id]);
    await telemeet.endAsync({...admin, room_id});
    const [entry] = await db.getQueryOrThrow("SELECT * FROM time_entry_event WHERE org_id=? AND person_id=?", [org_id, people.lead]);
    assert.equal(entry.task_ref, null);
    assert.ok(entry.duration_seconds >= 90);
    const [action] = await db.getQueryOrThrow("SELECT * FROM task WHERE org_id=? AND title='Follow up'", [org_id]);
    assert.ok(!action.description.includes(task_ref));
    await tasks.updateTaskAsync({...admin, task_ref: action.task_ref, changes: {project_id}});
    assert.equal((await telemeet.roomAsync({...lead, room_id})).notes[0].task_ref_created, null);
    assert.equal((await telemeet.roomAsync({...admin, room_id})).notes[0].task_ref_created, action.task_ref);

    await tasks.deleteTaskAsync({...admin, task_ref: action.task_ref});
    assert.equal((await telemeet.roomAsync({...admin, room_id})).notes[0].task_ref_created, null);
    await tasks.deleteTaskAsync({...admin, task_ref: plain});
    assert.ok((await call("lead", "tasks_for_page")).task_refs.includes(plain));

    await permissions.grantAsync({org_id, person_id: people.admin, capability: "task.read",
        scope_type: "project", effect: "deny", scope_ref: project_id});
    assert.equal(await channelRef(people.admin), null);
    assert.equal((await telemeet.roomAsync({...admin, room_id})).room.task_ref, null);
    assert.deepEqual((await call("admin", "pages_for_task")).pages, []);
    await db.runCmdOrThrow("UPDATE task SET archived_at=1 WHERE org_id=? AND task_ref=?", [org_id, task_ref]);
    assert.equal(await channelRef(people.employee), null);
}

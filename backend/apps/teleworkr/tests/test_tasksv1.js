/**
 * TM-022. Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests tasksv1
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/tasksv1.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "tasksv1") return true;
    const {org_id} = await spine.createOrgAsync({name: "Task contract " + Date.now()});
    const people = {};
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        for (const name of ["admin", "owner", "peer", "other"]) {
            const person = await spine.createPersonAsync({display_name: name, email: `${name}.${org_id}@example.invalid`});
            people[name] = person;
            await spine.recordEmploymentAsync({org_id, person_id: person.person_id, status: "active",
                jurisdiction: "GB", contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
            await permissions.assignRoleAsync(org_id, person.person_id, name == "admin" ? "admin" : "employee",
                {granted_by: "system", valid_from: "2026-01-01"});
        }
        await transport(org_id, people.owner);
        await exercise(org_id, people);
        LOG.console("Task v1 contract passed. Signed requests, scope, paging, retries and rollback verified.\n");
        return true;
    } finally {
        for (const table of ["task_creation", "task_event", "task", "notification", "task_ref_reservation",
            "task_project_member", "task_project", "session", "audit_event", "capability_grant", "role_capability",
            "role", "employment", "org"]) await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const {person_id} of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [person_id]);
    }
};

async function transport(org, {person_id, email: id}) {
    const {doService} = require(`${CONSTANTS.LIBDIR}/../server.js`);
    const url = "http://localhost/apps/teleworkr/v1/tasks";
    const config = APIREGISTRY.getAPIConf(url);
    assert.equal(config.checkClaims, "id,org");
    assert.equal(config.checksec_immediate, "false");
    assert.notEqual(config.get, "true");
    const {session_id} = await sessions.recordSignInAsync({org_id: org, person_id});
    const manager = APIREGISTRY.getExtension("jwttokenmanager");
    const token = manager.createSignedJWTToken({id, org, sub: "access", session_id});
    await new Promise(resolve => setImmediate(resolve));
    try {
        const send = (extra={}, headers={}, method="POST") =>
            doService(JSON.stringify({id, org, op: "list", ...extra}), {req: {method}, env: {}},
                {"x-api-key": config.keys, "content-type": "application/json", authorization: "Bearer " + token, ...headers}, url);
        assert.equal((await send()).respObj.total, 0);
        for (const response of [await send({}, {authorization: ""}), await send({}, {"x-api-key": ""}),
            await send({id: "different@example.invalid"}), await send({org: "other"})]) assert.equal(response.code, 403);
        assert.equal((await send({}, {}, "GET")).respObj.code, "invalid_request");
        await sessions.signOutSessionAsync({org_id: org, actor_person_id: person_id, session_id});
        assert.equal((await send()).code, 403);
        const stale = await send({op: "create", idempotency_key: "stale", task: {title: "Old session"}});
        assert.equal(stale.code, 403);
        assert.equal((await db.getQueryOrThrow("SELECT * FROM task_creation WHERE org_id=?", [org])).length, 0);
    } finally {manager.releaseToken(token);}
}

async function exercise(org_id, {admin, owner, peer, other}) {
    const who = {org: org_id, id: owner.email};
    const call = extra => api.doService({...who, ...extra});
    const list = extra => call({op: "list", ...extra});
    const create = (key, task, extra) => call({op: "create", idempotency_key: key, task, ...extra});
    const manager = {org_id, actor_person_id: admin.person_id};
    const task = {title: "  Quarterly review  ", priority: "high", assignee_person_id: peer.person_id,
        due_date: "2028-02-29", description: "Do not expose in summaries"};
    const retry = () => create("request-1", task);
    const replies = await Promise.all(Array.from({length: 5}, retry));
    assert.equal(replies.filter(row => row.result && !row.replayed).length, 1);
    assert.equal(replies.filter(row => row.replayed).length, 4);
    const {task_ref} = replies[0].task;
    assert.ok(replies.every(row => row.task.task_ref == task_ref));
    for (const table of ["task", "task_event", "task_ref_reservation", "task_creation", "notification"])
        assert.equal((await db.getQueryOrThrow(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id=?`, [org_id]))[0].n, 1);
    assert.equal((await db.getQueryOrThrow("SELECT * FROM audit_event WHERE org_id=? AND action='task.assigned'", [org_id])).length, 1);

    await tasks.updateTaskAsync({...manager, task_ref, changes: {title: "Amended"}});
    assert.equal((await create("request-1", {...task, title: task.title.trim()})).task.task_ref, task_ref);
    assert.equal((await create("request-1", {...task, priority: "medium"})).code, "idempotency_conflict");
    assert.equal((await list()).rows[0].title, "Amended");
    assert.equal((await list({id: other.email})).total, 0);
    const independent = await create("request-1", {title: "Private"}, {id: other.email});
    assert.notEqual(independent.task.task_ref, task_ref);
    for (const invalid of [{page: 0}, {page_size: 201}, {filters: {view: "other"}},
        {filters: {status: "bogus"}}, {actor_person_id: admin.person_id}, {options: true}])
        assert.equal((await list(invalid)).code, "invalid_request");
    for (const invalid of [{title: ""}, {...task, status: "blocked"}, {...task, due_date: "2027-02-29"},
        {...task, created_by: admin.person_id}]) assert.equal((await create("bad", invalid)).code, "invalid_request");
    assert.equal((await create(undefined, task)).code, "invalid_request");
    assert.equal((await call({op: "delete", task_ref})).code, "invalid_request");
    assert.equal((await list({org: "other"})).code, "forbidden");

    const expected = [task_ref];
    for (let i=0; i<4; i++) expected.push((await create("item-"+i, {title: "Work "+i})).task.task_ref);
    const refs = [];
    for (let page=1; page<=3; page++) {
        const result = await list({page, page_size: 2, filters: {view: "created", status: "to_do"}});
        assert.equal(result.total, 5);
        assert.equal(result.next_page, page == 3 ? null : page+1);
        for (const row of result.rows) {
            assert.deepEqual(Object.keys(row).sort(), ["due_date", "priority", "project_id", "status", "task_ref", "title"]);
            refs.push(row.task_ref);
        }
    }
    assert.deepEqual(refs, expected);
    assert.equal((await list({filters: {q: task_ref}})).total, 1);
    assert.equal((await list({filters: {view: "assigned"}})).total, 4);
    assert.equal((await list({page: 99})).rows.length, 0);

    const {project_id} = await projects.mutateAsync({...manager, action: "create", name: "Launch"});
    const assigned = () => create("project", {...task, project_id});
    assert.equal((await assigned()).code, "forbidden");
    for (const person of [owner, peer])
        await projects.mutateAsync({...manager, project_id, action: "add_member", person_id: person.person_id});
    const created = await assigned();
    assert.equal(created.replayed, false); // Failed creates roll back the key.
    assert.equal((await list({filters: {project_id}})).total, 1);
    await projects.mutateAsync({...manager, project_id, action: "remove_member", person_id: owner.person_id});
    assert.equal((await list({filters: {project_id}})).total, 0);
    const removed = await assigned();
    assert.equal(removed.code, "forbidden");
    assert.equal(removed.task, undefined);

    await tasks.deleteTaskAsync({...manager, task_ref});
    assert.equal((await retry()).code, "not_found");
    assert.equal((await list()).total, 4);
    await permissions.grantAsync({org_id, person_id: owner.person_id, capability: "task.assign",
        scope_type: "org", effect: "deny", granted_by: admin.person_id});
    assert.equal((await create("denied", task)).code, "forbidden");
    await permissions.grantAsync({org_id, person_id: owner.person_id, capability: "task.create",
        scope_type: "org", effect: "deny", granted_by: admin.person_id});
    assert.equal((await create("item-1", {title: "Work 1"})).code, "forbidden");
    await db.runCmdOrThrow("UPDATE employment SET status='suspended' WHERE org_id=? AND person_id=?", [org_id, owner.person_id]);
    assert.equal((await list()).code, "forbidden");
}

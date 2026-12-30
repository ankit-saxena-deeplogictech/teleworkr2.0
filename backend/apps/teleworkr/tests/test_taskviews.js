/**
 * TM-019. Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests taskviews
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const erasure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/erasure.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/taskviews.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "taskviews") return true;
    const {org_id} = await spine.createOrgAsync({name: "Views " + Date.now()});
    const other = await spine.createOrgAsync({name: "Outside " + Date.now()});
    const people = {};
    try {
        for (const org of [org_id, other.org_id]) await permissions.ensureBuiltinRolesAsync(org);
        for (const [name, role] of Object.entries({member: "employee", admin: "admin"})) {
            const person = people[name] = await spine.createPersonAsync({display_name: name, email: `${name}.${org_id}@example.invalid`});
            for (const org of [org_id, other.org_id]) {
                await spine.recordEmploymentAsync({org_id: org, person_id: person.person_id, status: "active",
                    jurisdiction: "GB", contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
                await permissions.assignRoleAsync(org, person.person_id, role, {granted_by: "system", valid_from: "2026-01-01"});
            }
        }

        const admin = {org_id, actor_person_id: people.admin.person_id};
        const person_id = people.member.person_id;
        const call = (op, data={}) => api.doService({op, id: people.member.email, org: org_id, ...data});
        const {project_id} = await projects.mutateAsync({...admin, action: "create", name: "Private project"});
        const membership = action => projects.mutateAsync({...admin, action, project_id, person_id});
        await membership("add_member");
        const create = (title, id) => tasks.createTaskAsync({...admin, project_id: id, title, status: "done",
            priority: "high", assignee_person_id: person_id, due_date: "2028-02-29"});
        const first = await create("First record", project_id);
        const filters = {view: "assigned", status: "done", project_id, priority: "high", due_date: "2028-02-29",
            q: "record", assignee_person_id: person_id, created_by: people.admin.person_id};
        const query = {filters, sort: "created", direction: "desc"};
        const save = (extra={}) => call("save", {...query, name: "  My work ", ...extra});
        const {view_id, views} = await save({rows: [first], actor_person_id: admin.actor_person_id});
        assert.ok(view_id);
        assert.deepEqual(views, [{name: "My work", view_id}]);
        for (const invalid of [{name: "  "}, {name: "MY WORK"}, {direction: "other"}, {sort: "constructor"},
            {filters: {...filters, rows: [first]}}, {filters: {q: {}}}, {filters: {due_date: "2026-02-29"}},
            {filters: {project_id, ungrouped: true}}, {filters: {view: "global"}}, {filters: {status: "resolved"}}])
            assert.equal((await save(invalid)).result, false);
        const [stored] = await db.getQueryOrThrow("SELECT query_json FROM task_saved_view WHERE org_id=?", [org_id]);
        assert.deepEqual(JSON.parse(stored.query_json), query);
        for (const outsider of [{id: people.admin.email}, {org: other.org_id}]) {
            assert.deepEqual((await call("list", outsider)).views, []);
            assert.equal((await call("open", {...outsider, view_id})).result, false);
            await call("delete", {...outsider, view_id});
        }
        const open = () => call("open", {view_id});
        assert.deepEqual((await open()).rows.map(t => t.task_ref), [first.task_ref]);
        const second = await create("Next record", project_id);
        await create("Unrelated record", null);
        assert.deepEqual((await open()).rows.map(t => t.task_ref), [second.task_ref, first.task_ref]);
        await membership("remove_member");
        const removed = await open();
        assert.equal(removed.total, 0);
        assert.deepEqual(removed.rows, []);
        assert.deepEqual(removed.options.managed, []);
        assert.doesNotMatch(JSON.stringify(removed), /Private project|First record/);
        assert.equal((await save({name: "No access"})).result, false);
        await membership("add_member");
        assert.equal((await open()).total, 2);
        await db.runCmdOrThrow("UPDATE employment SET status='suspended' WHERE org_id=? AND person_id=?", [org_id, person_id]);
        for (const op of ["open", "list", "delete", "save"]) assert.equal((await call(op, {view_id})).code, "forbidden");
        await db.runCmdOrThrow("UPDATE employment SET status='active' WHERE org_id=? AND person_id=?", [org_id, person_id]);
        assert.deepEqual((await call("delete", {view_id})).views, []);
        assert.equal((await open()).result, false);

        const fresh = await save({filters: {q: "Private"}, name: "Owned"});
        const entity = "task_saved_view";
        const preview = () => erasure.previewErasureAsync(org_id, admin.actor_person_id, person_id);
        assert.ok((await preview()).erased.some(e => e.entity == entity));
        const {hold_id} = await erasure.placeLegalHoldAsync({...admin, person_id, entity, reason: "Hold"});
        assert.equal((await call("delete", {view_id: fresh.view_id})).result, false);
        assert.ok((await preview()).blocked.some(e => e.entity == entity));
        await erasure.releaseLegalHoldAsync({...admin, hold_id});
        await erasure.executeErasureAsync({...admin, person_id, reason: "Erasure", step_up_verified: true});
        assert.deepEqual(await db.getQueryOrThrow("SELECT * FROM task_saved_view WHERE org_id=?", [org_id]), []);
        LOG.console("Task views: private queries, live results, membership, suspension and erasure passed.\n");
        return true;
    } finally {
        for (const table of ["task_saved_view", "legal_hold", "erasure_run", "task_event", "task", "task_ref_reservation",
            "task_project_member", "task_project", "notification", "audit_event", "capability_grant", "role_capability",
            "role", "employment", "org"])
            await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id IN (?,?)`, [org_id, other.org_id]);
        for (const p of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [p.person_id]);
    }
};

/**
 * TM-001. Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests taskrefs
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {promisify} = require("node:util");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const migrations = require(`${TELEWORKR_CONSTANTS.LIBDIR}/migrations.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const taskrefs = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskrefs.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "taskrefs") return true;
    await _testUpgradeAndWriters();
    await _testDeleteAndCreate();
    LOG.console("Task references: upgrade, concurrent writers, rollback and ledger isolation passed.\n");
    return true;
}

// Build a pre-062 database and exercise two independent SQLite connections.
async function _testUpgradeAndWriters() {
    const sqlite = require("sqlite3");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-taskrefs-"));
    const writers = [1, 2].map(() => {
        const handle = new sqlite.Database(path.join(dir, "legacy.db"));
        return {getQuery: promisify(handle.all.bind(handle)), run: promisify(handle.run.bind(handle)),
            close: promisify(handle.close.bind(handle))};
    });
    const [first, second] = writers;
    const migrate = async file => {
        const sql = fs.readFileSync(path.join(TELEWORKR_CONSTANTS.MIGRATIONSDIR, file), "utf8");
        for (const cmd of migrations.splitStatements(sql)) await first.run(cmd);
    };
    try {
        for (const file of fs.readdirSync(TELEWORKR_CONSTANTS.MIGRATIONSDIR).sort())
            if (file.endsWith(".sql") && file < "062") await migrate(file);
        await first.run("INSERT INTO org(org_id,name,created_at) VALUES ('a','A',1),('b','B',1)");
        await first.run("INSERT INTO person(person_id,created_at) VALUES ('who',1)");
        await first.run(`INSERT INTO task(task_id,org_id,task_ref,title,created_by,created_at,updated_at)
            VALUES ('current','a','TASK-2','Current','who',50,50),('other','b','TASK-2','Other','who',50,50)`);
        await first.run(`INSERT INTO audit_event(audit_id,org_id,occurred_at,actor_kind,action,
            object_type,object_ref,effective_permissions,retention_until) VALUES
            ('deleted','a',40,'person','task.deleted','task','TASK-2','[]','2033-01-01'),
            ('retired','a',42,'person','task.deleted','task','TASK-7','[]','2033-01-01')`);
        await first.run(`INSERT INTO time_entry_event(entry_event_id,org_id,person_id,entry_date,
            task_ref,duration_seconds,recorded_at) VALUES ('time','a','who','2026-01-01','TASK-9',1200,30)`);
        await first.run(`INSERT INTO wiki_page_task_link(org_id,page_id,task_ref,created_at)
            VALUES ('a','page','TASK-12',45),('a','page','TASK-999-extra',45)`);
        await migrate("062_task_references.sql");
        assert.deepEqual(await first.getQuery("SELECT * FROM task_ref_review"),
            [{org_id: "a", task_ref: "TASK-2", task_id_at_migration: "current"}]);
        assert.deepEqual((await first.getQuery("SELECT number FROM task_ref_reservation WHERE org_id='a' ORDER BY number"))
            .map(r => r.number), [2, 7, 9, 12]);
        assert.equal((await first.getQuery("SELECT duration_seconds FROM time_entry_event"))[0].duration_seconds, 1200);
        assert.equal(await taskrefs.reserveViaAsync(first, "b", "independent"), "TASK-3");
        await first.run("BEGIN");
        assert.equal(await taskrefs.reserveViaAsync(first, "a", "rolled-back"), "TASK-13");
        await first.run("ROLLBACK");
        const refs = await Promise.all([taskrefs.reserveViaAsync(first, "a", "writer1"),
            taskrefs.reserveViaAsync(second, "a", "writer2")]);
        assert.deepEqual(refs.sort(), ["TASK-13", "TASK-14"]);
    } finally {
        await Promise.all(writers.map(writer => writer.close()));
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

async function _testDeleteAndCreate() {
    const {org_id} = await spine.createOrgAsync({name: "Reference test " + Date.now(), home_jurisdiction: "GB"});
    const {person_id} = await spine.createPersonAsync({display_name: "Reference test",
        email: `refs.${org_id}@example.invalid`});
    const actor = {org_id, actor_person_id: person_id};
    try {
        await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: "GB",
            contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
        await permissions.ensureBuiltinRolesAsync(org_id);
        await permissions.assignRoleAsync(org_id, person_id, "admin", {granted_by: "system", valid_from: "2026-01-01"});
        const original = await tasks.createTaskAsync({...actor, title: "Original"});
        const log = task_ref => time.recordEventAsync({org_id, person_id, entry_date: "2026-01-01",
            task_ref, duration_seconds: 1200, source: "manual"});
        await log(original.task_ref);
        await tasks.deleteTaskAsync({...actor, task_ref: original.task_ref});
        const replacement = await tasks.createTaskAsync({...actor, title: "Replacement"});
        assert.equal(replacement.task_ref, "TASK-2");
        assert.equal((await tasks.taskDetailAsync({...actor, task_ref: replacement.task_ref})).logged_seconds, 0);
        assert.equal((await time.eventsForTaskAsync(org_id, original.task_ref))[0].duration_seconds, 1200);
        assert.equal((await db.getQueryOrThrow("SELECT task_id FROM task_ref_reservation WHERE org_id=? AND number=1",
            [org_id]))[0].task_id, original.task_id);
        await log("TASK-3"); // A manual reference can also arrive after migration.
        const child = await tasks.addSubtaskAsync({...actor, parent_task_ref: replacement.task_ref, title: "Child"});
        assert.equal(child.child.task_ref, "TASK-4");
        await tasks.deleteTaskAsync({...actor, task_ref: child.child.task_ref});
        const batch = await Promise.all(Array.from({length: 8}, (_, i) => tasks.createTaskAsync({...actor, title: "Batch " + i})));
        assert.deepEqual(new Set(batch.map(t => t.task_ref)), new Set(Array.from({length: 8}, (_, i) => "TASK-" + (i+5))));
    } finally {
        for (const table of ["task_relation", "task_event", "task", "task_ref_reservation", "time_entry_event",
            "product_event", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [person_id]);
    }
}

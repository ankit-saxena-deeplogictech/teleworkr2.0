/**
 * TM-015. Run against an isolated app database with selector taskfiles.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const {randomBytes} = require("node:crypto");
const {EventEmitter} = require("node:events");
const net = require("node:net");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);
const files = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskfiles.js`);
const erasure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/erasure.js`);
const disclosure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/disclosure.js`);
const encode = text => Buffer.from(text).toString("base64");

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "taskfiles") return true;
    const {org_id} = await spine.createOrgAsync({name: "Private uploads " + Date.now()});
    const people = {}, saved = {TELEWORKR_TASK_FILE_KEY: process.env.TELEWORKR_TASK_FILE_KEY,
        TELEWORKR_CLAMD_SOCKET: process.env.TELEWORKR_CLAMD_SOCKET};
    saved.NODE_ENV = process.env.NODE_ENV;
    saved.TELEWORKR_REQUIRE_CLAMD = process.env.TELEWORKR_REQUIRE_CLAMD;
    const originalConnect = net.createConnection;
    try {
        process.env.TELEWORKR_TASK_FILE_KEY = randomBytes(32).toString("hex");
        delete process.env.TELEWORKR_CLAMD_SOCKET;
        delete process.env.TELEWORKR_REQUIRE_CLAMD;
        process.env.NODE_ENV = "test";
        await permissions.ensureBuiltinRolesAsync(org_id);
        for (const [name, role] of Object.entries({member: "employee", admin: "admin", peer: "employee"})) {
            const person = people[name] = await spine.createPersonAsync({display_name: name, email: `${name}.${org_id}@example.invalid`});
            await spine.recordEmploymentAsync({org_id, person_id: person.person_id, status: "active", jurisdiction: "GB",
                contract_type: "employee", valid_from: "2026-01-01", source: "manual"});
            await permissions.assignRoleAsync(org_id, person.person_id, role, {granted_by: "system", valid_from: "2026-01-01"});
        }
        const person_id = people.member.person_id, admin = {org_id, actor_person_id: people.admin.person_id};
        const member = {org_id, actor_person_id: person_id}, peer = {org_id, actor_person_id: people.peer.person_id};
        const {project_id} = await projects.mutateAsync({...admin, action: "create", name: "Deliverables"});
        const membership = action => projects.mutateAsync({...admin, action, project_id, person_id});
        await membership("add_member");
        const {task_ref} = await tasks.createTaskAsync({...admin, project_id, title: "Launch", status: "done",
            assignee_person_id: person_id});
        const call = (op, args={}, actor=member) => files.runAsync(actor, {op, task_ref, ...args});
        const data = encode("Confidential notes for the next release");
        const draft = {name: "Private launch.txt", data};
        process.env.NODE_ENV = "production";
        await assert.rejects(call("upload", draft), {code: "scanner_unavailable"});
        process.env.NODE_ENV = "test";
        const events = async () => (await tasks.taskDetailAsync({...admin, task_ref})).events.filter(e => e.action.startsWith("task.file"));
        for (const invalid of [{name: "run.exe"}, {name: "x.exe.txt"}, {name: "../x.txt"}, {name: "bad\u202e.txt"},
            {data: "%%%"}, {data: encode("<script>alert(1)</script>")}, {data: encode("abc\0def")},
            {data: "YQ==".repeat(800000)}]) await assert.rejects(call("upload", {...draft, ...invalid}));
        await assert.rejects(call("upload", draft, peer));
        assert.equal((await events()).length, 0);
        const {file_id} = await call("upload", draft);
        const [stored] = await db.getQueryOrThrow("SELECT * FROM task_file WHERE file_id=?", [file_id]);
        assert.ok(!JSON.stringify(stored).includes(data) && !JSON.stringify(stored).includes(draft.name));
        const [list] = (await call("list", {}, admin)).files;
        assert.equal(list.name, draft.name);
        assert.equal(list.uploader, "member");
        assert.equal(list.media_type, "text/plain");
        assert.equal(list.size_bytes, Buffer.from(data, "base64").length);
        assert.equal(list.sealed_data, undefined);
        const authorize = async () => ({file_id, ...await call("authorize", {file_id})});
        const ticket = await authorize();
        assert.equal((await call("download", ticket)).data, data);
        await assert.rejects(call("download", ticket, admin));
        const session = async () => ({...member, session_id: (await sessions.recordSignInAsync({org_id, person_id})).session_id});
        const one = await session(), two = await session();
        const proof = {file_id, ...await call("authorize", {file_id}, one)};
        assert.equal((await call("download", proof, one)).data, data);
        await assert.rejects(call("download", proof, two));
        await sessions.signOutSessionAsync({...member, session_id: one.session_id});
        await assert.rejects(call("download", proof, one));
        await assert.rejects(call("download", ticket, {...member, org_id: "another"}));
        await assert.rejects(call("download", {...ticket, ticket: "forged"}));
        const realNow = Date.now;
        try {
            Date.now = () => realNow()+62000;
            await assert.rejects(call("download", ticket), {code: "expired"});
        } finally {Date.now = realNow;}
        const bundle = () => disclosure.exportMyDataAsync({org_id, person_id});
        assert.equal((await bundle()).task_files[0].data, data);
        const oldAccess = await require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`).scopeAsync(org_id, person_id);
        assert.ok(oldAccess.projects.has(project_id));
        await membership("remove_member");
        for (const op of ["authorize", "list", "download", "upload", "remove"])
            await assert.rejects(call(op, {...draft, ...ticket}));
        assert.deepEqual((await bundle()).task_files, []);
        await membership("add_member");
        const {hold_id} = await erasure.placeLegalHoldAsync({...admin, person_id, entity: "task_file", reason: "Review"});
        const preview = () => erasure.previewErasureAsync(org_id, admin.actor_person_id, person_id);
        assert.ok((await preview()).blocked.some(e => e.entity == "task_file"));
        await assert.rejects(call("remove", {file_id}, admin), {code: "held"});
        await assert.rejects(tasks.deleteTaskAsync({...admin, task_ref}), /hold/);
        await erasure.releaseLegalHoldAsync({...admin, hold_id});
        await call("remove", {file_id}, admin);
        const logged = await db.getQueryOrThrow("SELECT detail FROM audit_event WHERE org_id=? AND action='task.file_removed'", [org_id]);
        assert.deepEqual(logged.map(e => JSON.parse(e.detail)), [{file_id}]);
        await assert.rejects(call("download", ticket));
        assert.deepEqual((await events()).map(e => e.action), ["task.file_added", "task.file_removed"]);
        assert.ok(!JSON.stringify(await events()).includes(draft.name));

        // Exercise the local scanner protocol without a live scanner or test malware.
        process.env.TELEWORKR_CLAMD_SOCKET = "/test/scanner";
        const png = {name: "Pixel.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="};
        let reply = "stream: test FOUND\0", onScan, version, scans = 0;
        net.createConnection = () => {
            const socket = new EventEmitter(), chunks = [];
            socket.write = chunk => {
                if (chunk === "zVERSION\0") return socket.emit("data", Buffer.from(version + "\0"));
                if (chunk === "zINSTREAM\0") scans++;
                chunks.push(Buffer.from(chunk));
                if (chunk.length == 4 && chunk.readUInt32BE() === 0) {
                    assert.equal(chunks[0].toString(), "zINSTREAM\0");
                    assert.equal(chunks[1].readUInt32BE(), chunks[2].length);
                    assert.equal(chunks[2].toString("base64"), png.data);
                    if (onScan) onScan().then(() => socket.emit("data", Buffer.from(reply)), err => socket.emit("error", err));
                    else socket.emit("data", Buffer.from(reply));
                }
            };
            socket.destroy = () => {};
            queueMicrotask(() => socket.emit("connect"));
            return socket;
        };
        process.env.NODE_ENV = "production";
        const dated = delta => "ClamAV 1.5.5/28225/" + new Date(Date.now() + delta).toISOString();
        for (version of ["ClamAV 1.5.5", "ClamAV 1.5.5/1/unknown", dated(-73*3600000), dated(6*60000)])
            await assert.rejects(call("upload", png), {code: "scanner_unavailable"});
        assert.equal(scans, 0);
        version = dated(-3600000);
        await assert.rejects(call("upload", png), {code: "unsafe_file"});
        assert.equal(scans, 1);
        process.env.NODE_ENV = "test";
        reply = "stream: ERROR\0";
        await assert.rejects(call("upload", png), {code: "scanner_unavailable"});
        assert.equal((await call("list")).files.length, 0);
        reply = "stream: OK\0";
        onScan = () => membership("remove_member");
        await assert.rejects(call("upload", png), {code: "forbidden"});
        onScan = null;
        await membership("add_member");
        assert.deepEqual((await call("list")).files, []);
        const upload = await call("upload", png);
        net.createConnection = originalConnect;
        assert.equal((await call("list")).files[0].media_type, "image/png");
        const pngTicket = await call("authorize", upload);
        await db.runCmdOrThrow("UPDATE task_file SET sealed_data=sealed_name WHERE file_id=?", [upload.file_id]);
        await assert.rejects(call("download", {...upload, ...pngTicket}));
        await tasks.deleteTaskAsync({...admin, task_ref});
        assert.equal((await db.getQueryOrThrow("SELECT 1 FROM task_file WHERE org_id=?", [org_id])).length, 0);
        delete process.env.TELEWORKR_CLAMD_SOCKET;
        const shared = await tasks.createTaskAsync({...admin, title: "Shared", assignee_person_id: person_id});
        await call("upload", {...draft, task_ref: shared.task_ref});
        assert.ok((await preview()).erased.some(e => e.entity == "task_file"));
        const outstanding = await erasure.placeLegalHoldAsync({...admin, person_id, entity: "task_file", reason: "Hold pending review"});
        await erasure.executeErasureAsync({...admin, person_id, reason: "Erasure", step_up_verified: true});
        assert.equal((await db.getQueryOrThrow("SELECT 1 FROM task_file WHERE org_id=?", [org_id])).length, 1);
        assert.deepEqual((await call("list", {task_ref: shared.task_ref}, admin)).files, []);
        await erasure.releaseLegalHoldAsync({...admin, hold_id: outstanding.hold_id});
        assert.equal((await db.getQueryOrThrow("SELECT 1 FROM task_file WHERE org_id=?", [org_id])).length, 0);
        LOG.console("Task files: validation, scan, encryption, access, expiry, holds, deletion and erasure passed.\n");
        return true;
    } finally {
        net.createConnection = originalConnect;
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        for (const table of ["task_file", "session", "legal_hold", "erasure_run", "task_event", "task", "task_ref_reservation",
            "task_project_member", "task_project", "notification", "audit_event", "capability_grant", "role_capability",
            "role", "employment", "org"]) await db.runCmdOrThrow(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const p of Object.values(people)) await db.runCmdOrThrow("DELETE FROM person WHERE person_id=?", [p.person_id]);
    }
};

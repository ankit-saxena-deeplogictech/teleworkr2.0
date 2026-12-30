/**
 * Opt-in TM-015 check. Use run-clamd.cjs for an isolated rejection test.
 * For an existing local scanner with current official definitions, use
 * node backend/apps/teleworkr/tests/taskfiles-clamd.cjs --official /path/to/clamd.sock
 * Official mode sends clean samples only and never changes daemon settings.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {randomBytes} = require("node:crypto");

const app = path.resolve(__dirname, "..");
const monkshu = path.resolve(process.env.MONKSHU_ROOT || path.join(app, "../../../../monkshu"));

// Load the normal request dispatcher without starting listeners, scheduled
// jobs or other apps. Keep both the session cache and the key in this process.
async function setup(directory, socket) {
    process.env.___TESTING_ = "1";
    process.env.NODE_ENV = "test";
    process.env.TELEWORKR_CLAMD_SOCKET = socket;
    process.env.TELEWORKR_TASK_FILE_KEY = randomBytes(32).toString("hex");
    const {doService} = require(path.join(monkshu, "backend/server/server.js"));
    CONSTANTS.SERVER_CONF = {debug_mode: false};
    CONSTANTS.APPROOTDIRS = [path.dirname(app)];
    global.LOG = {debug() {}, info() {}, warn() {}, error() {}, console() {}};
    class TestMemory extends Map {
        get(key, fallback) {
            if (!this.has(key) && fallback !== undefined) this.set(key, fallback);
            return super.get(key);
        }
    }
    global.CLUSTER_MEMORY = new TestMemory();
    global.DISTRIBUTED_MEMORY = new TestMemory();
    const constants = require("../lib/teleworkrconstants.js");
    fs.copyFileSync(path.join(constants.DBDIR, "bootstrap_dbschema.json"), path.join(directory, "bootstrap_dbschema.json"));
    global.TELEWORKR_CONSTANTS = {...constants, DBDIR: directory, CONF: {}};
    require(`${CONSTANTS.LIBDIR}/app.js`).initSync();
    global.APIREGISTRY = require(`${CONSTANTS.LIBDIR}/apiregistry.js`);
    APIREGISTRY.initSync(true);
    const db = require("../lib/dblayer.js");
    await db.initDBAsync();
    const [main] = await db.getQueryOrThrow("PRAGMA database_list");
    assert.equal(fs.realpathSync(main.file), fs.realpathSync(path.join(directory, "teleworkr.db")));
    return {doService, db};
}

async function exercise({doService, db}, official) {
    const spine = require("../lib/spine.js");
    const sessions = require("../lib/sessions.js");
    const permissions = require("../lib/permissions.js");
    const tasks = require("../lib/tasks.js");
    const {org_id} = await spine.createOrgAsync({name: "Disposable task file scanner check"});
    const {person_id, email} = await spine.createPersonAsync({display_name: "Scanner tester", email: "test@example.invalid"});
    const valid_from = new Date().toISOString().slice(0, 10);
    await spine.recordEmploymentAsync({org_id, person_id, valid_from, status: "active",
        jurisdiction: "GB", contract_type: "employee", source: "manual"});
    await permissions.ensureBuiltinRolesAsync(org_id);
    await permissions.assignRoleAsync(org_id, person_id, "employee", {granted_by: "system", valid_from});
    const actor = {org_id, actor_person_id: person_id};
    const {task_ref} = await tasks.createTaskAsync({...actor, title: "Check attachment scanning"});
    const {session_id} = await sessions.recordSignInAsync({org_id, person_id});
    const url = "http://localhost/apps/teleworkr/taskfiles";
    const config = APIREGISTRY.getAPIConf(url);
    assert.equal(config.checkClaims, "id,org");
    assert.equal(config.checksec_immediate, "false");
    const manager = APIREGISTRY.getExtension("jwttokenmanager");
    const token = manager.createSignedJWTToken({id: email, org: org_id, sub: "access", session_id});
    await new Promise(resolve => setImmediate(resolve));
    const send = (op, fields={}) => doService(JSON.stringify({id: email, org: org_id, task_ref, op, ...fields}),
        {req: {method: "POST"}, env: {}}, {"x-api-key": config.keys, "content-type": "application/json",
            authorization: "Bearer " + token}, url);
    const post = async (op, fields) => {
        const {code, respObj} = await send(op, fields);
        assert.equal(code, 200);
        assert.equal(respObj.result, true, `${op} failed with ${respObj.code}`);
        return respObj;
    };
    try {
        // A complete 1 x 1 PNG exercises a format that requires clamd.
        const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const {file_id} = await post("upload", {name: "pixel.png", data});
        assert.ok(file_id);
        const {ticket} = await post("authorize", {file_id});
        const downloaded = await post("download", {file_id, ticket});
        assert.equal(downloaded.file.name, "pixel.png");
        assert.deepEqual(Buffer.from(downloaded.data, "base64"), Buffer.from(data, "base64"));
        // Exercise stream framing and the exact upload limit on real clamd.
        const text = Buffer.alloc(2 * 1024 * 1024, "A");
        const large = await post("upload", {name: "large.txt", data: text.toString("base64")});
        const auth = await post("authorize", {file_id: large.file_id});
        const received = await post("download", {file_id: large.file_id, ticket: auth.ticket});
        assert.ok(Buffer.from(received.data, "base64").equals(text));
        console.log("Signed upload and authorized download returned the original PNG and 2 MiB text bytes.");

        if (!official) {
            const marker = Buffer.from("TeleworkrTestMarker2026", "utf8").toString("base64");
            const rejected = await send("upload", {name: "fixture.txt", data: marker});
            assert.equal(rejected.code, 200);
            assert.equal(rejected.respObj.result, false, "Expected rejection by the isolated test signature.");
            assert.equal(rejected.respObj.code, "unsafe_file");
            console.log("The isolated scanner rejected the harmless marker.");
        }
        // Simulate an outage in this process only. The target daemon keeps running.
        const socket = process.env.TELEWORKR_CLAMD_SOCKET;
        try {
            process.env.TELEWORKR_CLAMD_SOCKET = path.join(TELEWORKR_CONSTANTS.DBDIR, "absent.sock");
            const offline = await send("upload", {name: "offline.png", data});
            assert.equal(offline.respObj.code, "scanner_unavailable");
        } finally {process.env.TELEWORKR_CLAMD_SOCKET = socket;}
        const saved = [file_id, large.file_id].sort();
        assert.deepEqual((await post("list")).files.map(row => row.file_id).sort(), saved);
        assert.deepEqual(await db.getQueryOrThrow("SELECT file_id, verification FROM task_file ORDER BY file_id"),
            saved.map(file_id => ({file_id, verification: "clamd"})));
        const [event] = await db.getQueryOrThrow("SELECT COUNT(*) AS n FROM task_event WHERE action='task.file_added'");
        assert.equal(event.n, 2);
        console.log("The scanner outage blocked uploads. Only verified files and their activity were saved.");

        await sessions.signOutSessionAsync({...actor, session_id});
        assert.equal((await send("download", {file_id, ticket})).code, 403);
        assert.equal((await send("upload", {name: "second.png", data})).code, 403);
        assert.equal((await db.getQueryOrThrow("PRAGMA integrity_check"))[0].integrity_check, "ok");
        console.log("Revocation blocked the previous ticket and further uploads. SQLite integrity passed.");
    } finally {manager.releaseToken(token);}
}

async function runAsync(socket, official=false) {
    if (!socket || !path.isAbsolute(socket) || !fs.statSync(socket).isSocket())
        throw new Error("Pass the absolute path to a local clamd socket.");
    if (official) {
        const {engine, revision, updated_at} = await require("../lib/clamd.js").versionAsync(socket);
        assert.ok(revision > 0 && Number.isFinite(updated_at), "Expected dated official signatures.");
        console.log(`ClamAV ${engine} reports signature revision ${revision} dated ${new Date(updated_at).toISOString()}.`);
    }
    // The disposable fixture has no official revision. Official mode verifies
    // the daemon at each upload as well as once before creating the test DB.
    process.env.TELEWORKR_REQUIRE_CLAMD = official ? "1" : "0";
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "teleworkr-clamd-"));
    try {await exercise(await setup(directory, socket), official);}
    finally {fs.rmSync(directory, {recursive: true, force: true});}
}

exports.runAsync = runAsync;

async function main(args) {
    const official = args.includes("--official");
    const paths = args.filter(arg => arg != "--official");
    if (paths.length != 1 || args.length != (official ? 2 : 1))
        throw new Error("Usage: node taskfiles-clamd.cjs [--official] /path/to/clamd.sock");
    await runAsync(paths[0], official);
}

// Monkshu's token housekeeping interval would otherwise keep the test alive.
if (require.main === module) main(process.argv.slice(2)).then(() => process.exit(0), err => {
    console.error(err);
    process.exit(1);
});

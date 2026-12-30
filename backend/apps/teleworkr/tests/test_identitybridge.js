/**
 * Run with node backend/apps/teleworkr/tests/test_identitybridge.js or the
 * identitybridge selector. Requires OpenSSL and a linked Monkshu checkout.
 * All HTTPS endpoints, identities, secrets and data are local to this test.
 * Optional --official /absolute/clamd.sock exercises private files as well.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const http2 = require("node:http2");
const {once} = require("node:events");
const {promisify} = require("node:util");
const execFile = promisify(require("node:child_process").execFile);

const app = path.resolve(__dirname, "..");
const host = "127.0.0.1";
const secret = () => crypto.randomBytes(32).toString("hex");

async function run(socket) {
    if (socket !== undefined) await require("../ops/check-production.cjs").probeScanner(socket);
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tw-idp-")));
    // Whitelist the child environment. No inherited provider, proxy, TLS
    // overrides, startup hooks, or application credentials reach the test.
    const env = {PATH: process.env.PATH, HOME: work, TMPDIR: work, ___TESTING_: "1"};
    const server = global.CONSTANTS?.ROOTDIR || path.resolve(app, "../../../../monkshu/backend/server");
    try {
        for (const name of ["loopback", "untrusted"]) {
            await execFile("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-subj", "/CN=Teleworkr " + name, "-addext", "subjectAltName=IP:" + host,
                "-keyout", name + ".key", "-out", name + ".crt"], {cwd: work, env});
        }
        // Node reads this additional trust anchor once, at process start.
        env.NODE_EXTRA_CA_CERTS = path.join(work, "loopback.crt");
        if (socket) Object.assign(env, {NODE_ENV: "production", TELEWORKR_CLAMD_SOCKET: socket,
            TELEWORKR_TASK_FILE_KEY: secret()});
        await execFile(process.execPath, [__filename, "--fixture", server], {env, cwd: work, timeout: 45000});
    } finally {
        fs.rmSync(work, {recursive: true, force: true});
    }
}

exports.runTestsAsync = async args => {
    if (args[0] != "identitybridge") return true;
    await run();
    LOG.console("Identity bridge HTTPS round trip, retry, restoration and session denial passed.");
    return true;
};

async function fixture(server) {
    assert.equal(process.env.___TESTING_, "1");
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, path.resolve("loopback.crt"));
    const {doService} = require(path.join(server, "server.js"));
    CONSTANTS.SERVER_CONF = {debug_mode: false};
    global.LOG = {info() {}, warn() {}, error() {}, debug() {}, console() {}};
    class Memory extends Map {
        get(key, fallback) {
            if (!this.has(key) && fallback !== undefined) this.set(key, fallback);
            return super.get(key);
        }
    }
    global.CLUSTER_MEMORY = new Memory();
    global.DISTRIBUTED_MEMORY = new Memory();
    const apps = require(path.join(server, "lib/app.js"));
    apps.initSync();
    assert.equal(fs.realpathSync(apps.getAppPath("teleworkr")), fs.realpathSync(app));
    global.TELEWORKR_CONSTANTS = require(app + "/lib/teleworkrconstants.js");
    fs.copyFileSync(path.join(TELEWORKR_CONSTANTS.DBDIR, "bootstrap_dbschema.json"), "bootstrap_dbschema.json");
    TELEWORKR_CONSTANTS.DBDIR = process.cwd();
    TELEWORKR_CONSTANTS.CONF = {};
    const registry = require(path.join(server, "lib/apiregistry.js"));
    registry.initSync(true);
    const db = require(app + "/lib/dblayer.js");
    await db.initDBAsync();
    require(app + "/lib/loginhandler.js").initSync();

    const org = "fixture", id = "admin@example.invalid", user = "owner@example.invalid";
    const clientKey = secret(), outbound = secret(), inbound = secret();
    const identity = require(app + "/lib/identity.js"), setup = require(app + "/lib/setup.js");
    const fields = {start_date: "2025-01-01", jurisdiction: "GB", contract_type: "employee", employment_status: "active"};
    const first = await identity.bootstrapOrgAsync({org: {org_id: org, name: "Fixture", home_jurisdiction: "GB"},
        admin: {...fields, email: id, display_name: "Administrator"}});
    const batch = await setup.importPeopleAsync({org_id: org, actor_person_id: first.person.person_id,
        rows: [{...fields, email: user, display_name: "Owner"}], commit: true});
    assert.equal(batch.ok_rows, 1);
    const subject = await require(app + "/lib/spine.js").getPersonByEmailAsync(user);
    const person_id = subject.person_id;

    const tls = {key: fs.readFileSync("loopback.key"), cert: fs.readFileSync("loopback.crt"), allowHTTP1: true};
    const providerSessions = new Map(), completed = new Set(), attempts = [];
    const encode = object => Buffer.from(JSON.stringify(object)).toString("base64url");
    const signingKey = secret();
    function assertion(email) {
        const payload = {org, id: email, role: email == id ? "admin" : "user",
            jti: crypto.randomUUID(), iat: Math.floor(Date.now()/1000)};
        const data = encode({alg: "HS256", typ: "JWT"}) + "." + encode(payload);
        const jwt = data + "." + crypto.createHmac("sha256", signingKey).update(data).digest("base64url");
        providerSessions.set(jwt, email);
        return jwt;
    }

    const reply = (res, status, body, headers={}) => {
        res.writeHead(status, {"content-type": "application/json", ...headers});
        res.end(JSON.stringify(body));
    };
    const receive = async req => {
        let body = "";
        for await (const chunk of req) body += chunk;
        return body;
    };
    // Both provider calls must authenticate the ephemeral certificate.
    const provider = http2.createSecureServer(tls, async (req, res) => {
        const url = new URL(req.url, providerURL);
        if (url.pathname == "/redirect") return reply(res, 302, {}, {location: "/validatejwt"});
        if (url.pathname == "/validatejwt" && req.method == "GET") {
            const jwt = url.searchParams.get("jwt");
            return reply(res, 200, {jwt, result: providerSessions.has(jwt)});
        }
        if (url.pathname != "/revoke" || req.method != "POST" || req.headers.authorization !== "Bearer " + outbound)
            return reply(res, 403, {});
        const message = JSON.parse(await receive(req));
        const {event_id} = message;
        assert.deepEqual(message, {op: "revoke_sessions", org, person_id, event_id});
        assert.ok(event_id);
        assert.equal(req.headers["idempotency-key"], event_id);
        attempts.push(event_id);
        if (!completed.has(event_id)) {
            completed.add(event_id);
            for (const [jwt, email] of providerSessions) if (email == user) providerSessions.delete(jwt);
            // The upstream operation completed, but its first acknowledgement
            // was lost. Local enforcement must not depend on this response.
            if (completed.size === 1) return reply(res, 503, {result: false});
        }
        return reply(res, 200, {org, person_id, event_id, revoked: true});
    });
    provider.listen(0, host);
    await once(provider, "listening");
    const providerURL = "https://" + host + ":" + provider.address().port;
    // Even this trusted test certificate must fail for a different name.
    // Only the TLS name changes. The TCP connection is still loopback.
    await assert.rejects(new Promise((resolve, reject) => {
        https.get(providerURL + "/validatejwt", {servername: "wrong-name.invalid", agent: false}, resolve)
            .once("error", reject);
    }), {code: "ERR_TLS_CERT_ALTNAME_INVALID"});
    const transport = require(app + "/lib/identitytransport.js");
    const untrusted = https.createServer({key: fs.readFileSync("untrusted.key"), cert: fs.readFileSync("untrusted.crt")},
        () => assert.fail("No HTTP request should cross an untrusted TLS connection."));
    untrusted.listen(0, host);
    await once(untrusted, "listening");
    try {
        await assert.rejects(transport.fetch("https://" + host + ":" + untrusted.address().port + "/revoke"),
            error => error.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT" || error.cause?.code === "CERT_SIGNATURE_FAILURE");
    } finally {untrusted.close();}
    await assert.rejects(transport.fetch("http://127.0.0.1/login"), /HTTPS/);
    await assert.rejects(transport.fetch(providerURL + "/redirect"));
    const check = await transport.fetch(providerURL + "/validatejwt");
    assert.deepEqual(await check.json(), {result: false, jwt: null});
    TELEWORKR_CONSTANTS.CONF.tkmlogin_api = providerURL + "/validatejwt";
    Object.assign(process.env, {TELEWORKR_IDP_ORG: org, TELEWORKR_IDP_REVOKE_URL: providerURL + "/revoke",
        TELEWORKR_IDP_REVOKE_TOKEN: outbound, TELEWORKR_IDP_EVENTS_TOKEN: inbound});

    // Use the real API registry, claim checks, body decoders, login listener,
    // JWT issuer and service handlers. Replace only the client key in memory.
    const api = https.createServer(tls, async (req, res) => {
        const url = new URL(req.url, base).href;
        const service = {req, env: {remoteHost: host, remoteAgent: "HTTPS fixture"}};
        const result = await doService(await receive(req), service, req.headers, url);
        const headers = {};
        if (result.code == 200) registry.injectResponseHeaders(url, result.respObj, req.headers, headers, service, result.reqObj);
        reply(res, result.code, result.respObj, headers);
    });
    api.listen(0, host);
    await once(api, "listening");
    const base = "https://" + host + ":" + api.address().port + "/apps/teleworkr/";
    for (const route of ["login", "loginpost", "tasks", "taskfiles", "identitypost"]) {
        const endpoint = new URL(route, base);
        const config = {...registry.getAPIConf(endpoint), keys: clientKey};
        const handler = path.relative(app, registry.getAPI(endpoint));
        await registry.editAPI(endpoint.pathname, handler + "?" + new URLSearchParams(config), "teleworkr", true);
    }
    const request = async (route, token, body, post=false) => {
        const headers = {"x-api-key": clientKey, "content-type": "application/json"};
        if (token) headers.authorization = "Bearer " + token;
        const target = new URL(route, base);
        if (!post) target.search = new URLSearchParams(body);
        const response = await fetch(target, {method: post ? "POST" : "GET", headers,
            body: post ? JSON.stringify(body) : undefined, redirect: "error", signal: AbortSignal.timeout(10000)});
        return {status: response.status, data: await response.json(), token: response.headers.get("access_token")};
    };
    const otk = await request("login", null, {op: "getotk"});
    assert.ok(otk.data.otk);
    assert.equal(otk.token, null);
    const login = jwt => request("loginpost", null, {op: "verify", jwt}, true);
    const list = token => request("tasks", token, {op: "list", id: user, org});
    const control = (op, extra={}) => request("identitypost", administrator.token, {org, id, op, ...extra}, true);
    const administrator = await login(assertion(id));
    assert.ok(administrator.token);
    const oldAssertion = assertion(user), account = await login(oldAssertion);
    assert.ok(account.token);
    assert.equal((await list(account.token)).data.result, true);
    const directory = await control("directory");
    const owner = directory.data.people.find(p => p.person_id == person_id);
    assert.equal(directory.data.provider_configured, true);
    const requestFields = {person_id, employment_id: owner.employment_id, reason: "Fixture review"};
    const failed = await control("manage", {...requestFields, action: "suspend"});
    assert.equal(failed.data.provider_state, "failed");
    assert.equal(failed.data.revoked_count, 1);
    assert.equal((await list(account.token)).status, 403);
    const rejected = await login(oldAssertion);
    assert.equal(rejected.data.degraded, "idp_rejected");
    assert.equal(rejected.token, null);
    const event_id = failed.data.event_id;
    const retry = await control("manage", {...requestFields, action: "retry", event_id});
    assert.equal(retry.data.provider_state, "confirmed");
    assert.deepEqual(attempts, [event_id, event_id]);
    assert.equal(completed.size, 1);

    const restricted = (await control("directory")).data.people.find(p => p.person_id == person_id);
    assert.equal(restricted.status, "suspended");
    assert.equal(restricted.provider_state, "confirmed");
    const review = await control("review", {person_id});
    const restored = await control("manage", {...requestFields, action: "restore", employment_id: restricted.employment_id,
        reviewed: true, grant_ids: review.data.grant_ids});
    assert.equal(restored.data.result, true);
    assert.equal((await list(account.token)).status, 403);
    // iat is in seconds. Wait until the assertion is newer than the cutoff.
    const nextSecond = () => new Promise(resolve => setTimeout(resolve, 1010 - Date.now()%1000));
    await nextSecond();
    const firstJWT = assertion(user), secondJWT = assertion(user);
    const firstSession = await login(firstJWT), secondSession = await login(secondJWT);
    assert.ok(firstSession.token && secondSession.token);
    assert.notEqual(firstSession.token, secondSession.token);
    let download;
    if (process.env.TELEWORKR_CLAMD_SOCKET) {
        const created = await request("tasks", firstSession.token, {op: "create", id: user, org, title: "Scanner check"});
        const task_ref = created.data.task.task_ref;
        const file = (op, args) => request("taskfiles", firstSession.token, {op, id: user, org, task_ref, ...args}, true);
        const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const uploaded = await file("upload", {name: "sample.png", data});
        const file_id = uploaded.data.file_id;
        assert.ok(file_id, uploaded.data.code);
        assert.equal((await db.getQueryOrThrow("SELECT verification FROM task_file WHERE file_id=?", [file_id]))[0].verification, "clamd");
        const {ticket} = (await file("authorize", {file_id})).data;
        download = () => file("download", {file_id, ticket});
        assert.equal((await download()).data.data, data);
    }
    // Standard account sign-out ends both sessions without suspending the user.
    const restoredOwner = (await control("directory")).data.people.find(p => p.person_id == person_id);
    const revoked = await control("manage", {...requestFields, action: "revoke", employment_id: restoredOwner.employment_id});
    assert.equal(revoked.data.provider_state, "confirmed");
    assert.equal(revoked.data.revoked_count, 2);
    assert.equal(completed.size, 2);
    assert.deepEqual(attempts, [event_id, event_id, revoked.data.event_id]);
    for (const session of [firstSession, secondSession]) assert.equal((await list(session.token)).status, 403);
    for (const jwt of [firstJWT, secondJWT]) assert.equal((await login(jwt)).data.degraded, "idp_rejected");
    if (download) assert.equal((await download()).status, 403);
    await nextSecond();
    const fresh = await login(assertion(user));
    assert.ok(fresh.token);
    assert.equal((await list(fresh.token)).data.result, true);
    const notice = {org, person_id, action: "revoke", event_id: crypto.randomUUID(), issued_at: Math.floor(Date.now()/1000)};
    const incoming = token => request("identityevents", token, notice, true);
    assert.equal((await incoming(outbound)).data.result, false);
    assert.equal((await list(fresh.token)).data.result, true);
    assert.equal((await incoming(inbound)).data.revoked_count, 1);
    assert.equal((await incoming(inbound)).data.duplicate, true);
    assert.equal((await list(fresh.token)).status, 403);
    assert.equal((await control("directory")).data.result, true);
    assert.equal((await db.getQueryOrThrow("PRAGMA integrity_check"))[0].integrity_check, "ok");
    api.close();
    provider.close();
}

if (require.main === module) {
    const child = process.argv[2] == "--fixture";
    const official = process.argv[2] === "--official" && process.argv.length === 4;
    if (!child && process.argv.length !== 2 && !official) throw new Error("Expected --official /path/to/clamd.sock");
    (child ? fixture(process.argv[3]) : run(official ? process.argv[3] : undefined)).then(() => {
        if (!child) console.log("Identity bridge HTTPS checks passed.");
        if (official) console.log("A scanned private download succeeded before sign-out and returned 403 afterwards.");
        process.exit(0);
    }, err => {
        console.error(err);
        process.exit(1);
    });
}

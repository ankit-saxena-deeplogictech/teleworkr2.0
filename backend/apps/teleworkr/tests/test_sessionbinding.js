/**
 * End-to-end sign-in and revocation tests with a stubbed provider verifier.
 * Run in a disposable workspace using the sessionbinding selector.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const http = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identitytransport.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);
const login = require(`${TELEWORKR_CONSTANTS.APIDIR}/login.js`);
const orgAPI = require(`${TELEWORKR_CONSTANTS.APIDIR}/org.js`);
const sse = require(`${TELEWORKR_CONSTANTS.APIDIR}/sseevents.js`);

exports.runTestsAsync = async function(args) {
    if (args[0] != "sessionbinding") return true;
    const memoryKey = "__org_monkshu_teleworkr_login_listeners";
    const listeners = CLUSTER_MEMORY.get(memoryKey, []), fetch = http.fetch;
    const org = "binding" + Date.now(), id = org + "@example.invalid";
    const url = route => "http://localhost:9090/apps/teleworkr/" + route;
    const key = APIREGISTRY.getAPIConf(url("tasks")).keys;
    const service = {env: {remoteAgent: "Session check"}};
    const manager = APIREGISTRY.getExtension("jwttokenmanager");
    const headers = token => ({"x-api-key": key, authorization: "Bearer " + token});
    const issue = async req => {
        const result = await login.doService(req, service);
        const generated = {};
        APIREGISTRY.injectResponseHeaders(url("login"), result, {}, generated, service, req);
        await new Promise(resolve => setImmediate(resolve));
        return {result, token: generated.access_token};
    };
    const auth = async (route, token, extra={}, query="") =>
        APIREGISTRY.checkSecurity(url(route) + query, {org, id, ...extra}, headers(token), service, {});
    const tokenRequest = fields => ({op: "verify", jwt: "header." +
        Buffer.from(JSON.stringify({id, org, role: "admin", session_id: "from_provider", ...fields})).toString("base64url") +
        ".verified"});
    const tokens = [];
    try {
        CLUSTER_MEMORY.set(memoryKey, []);
        require(`${TELEWORKR_CONSTANTS.LIBDIR}/loginhandler.js`).initSync();
        http.fetch = async request => ({ok: true, json: async () => ({result: true, jwt: new URL(request).searchParams.get("jwt")})});
        assert.equal((await issue({op: "getotk", id, org, tokenflag: true})).token, undefined);
        const first = await issue(tokenRequest({}));
        assert.equal(first.result.provisioning_status, "no_org");
        assert.ok(first.token);
        tokens.push(first.token);
        assert.notEqual(first.result.session_id, "from_provider");
        assert.equal(manager.getClaims(first.token).session_id, first.result.session_id);
        assert.equal(await auth("tasks", first.token), false);
        assert.equal(await auth("org", first.token), true);
        const created = await orgAPI.doService({op: "create", name: "Session check", org, id, employment_status: "active",
            home_jurisdiction: "GB", jurisdiction: "GB", start_date: "2025-01-01", contract_type: "employee"},
            service, headers(first.token), url("org"));
        assert.ok(created.result, created.reason);
        assert.equal(await auth("tasks", first.token), true);
        const {token, result} = await issue(tokenRequest({}));
        tokens.push(token);
        assert.ok(result.result);
        assert.notEqual(result.session_id, first.result.session_id);
        assert.equal(await auth("tasks", token), true);
        const unbound = manager.createSignedJWTToken({id, org, sub: "admin"});
        tokens.push(unbound);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(await auth("tasks", unbound, {session_id: result.session_id}), false);
        await sessions.signOutSessionAsync({org_id: org, actor_person_id: created.person_id, session_id: first.result.session_id});
        assert.equal(await auth("tasks", first.token, {session_id: result.session_id}), false);
        assert.equal(await auth("shell", first.token), false);
        assert.equal(await auth("tasks", token), true);
        const query = "?authorization=" + encodeURIComponent("Bearer " + first.token);
        assert.equal(await auth("tasks", token, {}, query), false);
        assert.equal(await auth("peopleimport", first.token, {}, "?authorization=" + encodeURIComponent("Bearer " + token)), false);
        let received = false;
        await sse.doSSE({id, org}, () => {received = true;}, service, headers(first.token), url("sseevents"));
        assert.equal(received, false);
        const revoked = await sessions.revokeSessionsForAsync({org_id: org, actor_person_id: created.person_id,
            person_id: created.person_id, reason: "Administrative containment"});
        assert.equal(revoked.revoked_count, 1);
        assert.equal(await auth("tasks", token), false);
        const replay = await issue(tokenRequest({iat: 1}));
        assert.equal(replay.token, undefined);
        assert.equal(replay.result.result, false);
        const fresh = await issue(tokenRequest({iat: Math.floor(Date.now()/1000)+1}));
        tokens.push(fresh.token);
        assert.equal(await auth("tasks", fresh.token), true);
        const issued = Math.floor(Date.now()/1000)+2;
        const restricted = await issue(tokenRequest({iat: issued, employment_status: "suspended", start_date: "2021-01-01"}));
        assert.equal(restricted.token, undefined);
        assert.equal(await auth("tasks", fresh.token), false);
        assert.equal(await auth("shell", fresh.token), false);
        // A verified active assertion cannot supersede the suspended record
        // or use the administrator's original grants to sign back in.
        const active = await issue(tokenRequest({iat: issued+1, employment_status: "active"}));
        assert.equal(active.token, undefined);
        assert.equal(active.result.result, false);
        LOG.console("Session binding and revocation checks passed.");
        return true;
    } finally {
        http.fetch = fetch;
        CLUSTER_MEMORY.set(memoryKey, listeners);
        for (const token of tokens) if (token) manager.releaseToken(token);
        for (const table of ["session", "identity_event", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org]);
        await db.runCmdBestEffortAsync("DELETE FROM person WHERE email=?", [id]);
    }
}

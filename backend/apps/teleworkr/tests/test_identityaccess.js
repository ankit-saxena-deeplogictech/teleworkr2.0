/**
 * TM-008. Exercise account controls on real imported and provider-provisioned
 * records with an isolated provider transport. Use the identityaccess selector.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const identity = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identity.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);
const setup = require(`${TELEWORKR_CONSTANTS.LIBDIR}/setup.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const {doService} = require(`${CONSTANTS.ROOTDIR}/server.js`);
const control = require(`${TELEWORKR_CONSTANTS.APIDIR}/identitypost.js`);

exports.runTestsAsync = async function(args) {
    if (args[0] != "identityaccess") return true;
    const org = "control" + Date.now(), id = "admin." + org + "@example.invalid", admin = {org, id};
    const account = n => ({display_name: n, email: n + "." + org + "@example.invalid",
        jurisdiction: "GB", contract_type: "employee", start_date: "2026-01-01", employment_status: "probation"});
    const actor = await identity.bootstrapOrgAsync({org: {org_id: org, name: org, home_jurisdiction: "GB"},
        admin: {...account("admin"), email: id}});
    const org_id = org, actor_person_id = actor.person.person_id, who = {org_id, actor_person_id};
    const api = (op, fields={}) => control.doService({...admin, op, ...fields});
    const fields = {TELEWORKR_IDP_ORG: org, TELEWORKR_IDP_REVOKE_URL: "https://provider.invalid/revoke",
        TELEWORKR_IDP_REVOKE_TOKEN: "outbound-only", TELEWORKR_IDP_EVENTS_TOKEN: "isolated-incoming-credential-for-test"};
    const verifier = TELEWORKR_CONSTANTS.CONF.tkmlogin_api;
    const original = Object.fromEntries(Object.keys(fields).map(k => [k, process.env[k]]));
    const transport = require("../lib/identitytransport.js"), originalFetch = transport.fetch, calls = [];
    const manager = APIREGISTRY.getExtension("jwttokenmanager"), tokens = [];
    const url = "http://localhost:9090/apps/teleworkr/tasks";
    const k = APIREGISTRY.getAPIConf(url).keys;
    try {
        TELEWORKR_CONSTANTS.CONF.tkmlogin_api = "https://provider.invalid/validatejwt";
        delete process.env.TELEWORKR_IDP_ORG;
        transport.fetch = async (url, options) => {
            assert.equal(url.href, fields.TELEWORKR_IDP_REVOKE_URL);
            assert.equal(options.headers.Authorization, "Bearer " + fields.TELEWORKR_IDP_REVOKE_TOKEN);
            const payload = JSON.parse(options.body);
            assert.equal(options.headers["Idempotency-Key"], payload.event_id);
            calls.push(payload);
            return {ok: true, json: async () => ({...payload, revoked: true,
                event_id: calls.length == 1 ? "incorrect-ack" : payload.event_id})};
        };
        const imported = account("imported"), asserted = account("asserted");
        const batch = await setup.importPeopleAsync({...who, rows: [imported], commit: true, source: "csv"});
        assert.equal(batch.ok_rows, 1, JSON.stringify(batch.failures));
        const viaIdp = {tokenflag: true, id: asserted.email, org, ...asserted};
        await identity.provisionFromAssertionAsync(viaIdp);
        await permissions.assignRoleAsync(org, viaIdp.person_id, "employee",
            {granted_by: actor_person_id, valid_from: asserted.start_date});
        assert.equal((await api("directory", {id: imported.email})).result, false);
        const self = {action: "suspend", person_id: actor_person_id, employment_id: actor.employment.employment_id, reason: "Test"};
        assert.equal((await api("manage", self)).result, false);
        assert.equal((await api("manage", {...self, person_id: "other-org"})).result, false);
        for (const who of [imported, asserted]) {
            const {person_id} = await spine.getPersonByEmailAsync(who.email);
            const user = {org_id, actor_person_id: person_id};
            const row = async () => (await api("directory")).people.find(p => p.person_id == person_id);
            const current = await row();
            assert.equal(current.source, who == imported ? "csv" : "idp");
            const sid = await sessions.recordSignInAsync({org_id, person_id});
            const token = manager.createSignedJWTToken({id: who.email, org, sub: "access", session_id: sid.session_id});
            tokens.push(token);
            await new Promise(resolve => setImmediate(resolve));
            const authorised = () => APIREGISTRY.checkSecurity(url, {id: who.email, org},
                {"x-api-key": k, authorization: "Bearer " + token}, {}, {});
            assert.equal(await authorised(), true);
            const created = await tasks.createTaskAsync({...user, title: "Retain authorship"});
            const target = {person_id, employment_id: current.employment_id, reason: "Planned access review"};
            assert.equal((await api("manage", {...target, action: "suspend", reason: " "})).result, false);
            if (who == asserted) Object.assign(process.env, fields);
            const suspended = await api("manage", {...target, action: "suspend"});
            assert.equal(suspended.revoked_count, 1, JSON.stringify(suspended));
            assert.equal(suspended.provider_state, who == imported ? "local" : "failed");
            if (who == asserted) {
                const retry = {...target, action: "retry", event_id: suspended.event_id};
                assert.equal((await api("manage", retry)).provider_state, "confirmed");
                assert.deepEqual(calls[0], calls[1]);
                assert.equal((await api("manage", retry)).result, false);
            }
            assert.equal(await authorised(), false);
            await assert.rejects(tasks.listTasksAsync(user));
            assert.equal((await tasks.assigneesAsync(org_id, actor_person_id)).some(p => p.person_id == person_id), false);
            await identity.syncEmploymentFromAssertionAsync(org, person_id, who);
            assert.equal((await row()).status, "suspended");
            await tasks.assignTaskAsync({org_id, actor_person_id, task_ref: created.task_ref, assignee_person_id: actor_person_id});
            const restore = {...target, action: "restore", employment_id: (await row()).employment_id};
            assert.equal((await api("manage", restore)).result, false);
            const review = await api("review", {person_id});
            assert.ok(review.roles.includes("employee"));
            assert.equal((await api("manage", {...restore, reviewed: true, grant_ids: []})).result, false);
            assert.ok((await api("manage", {...restore, reviewed: true, grant_ids: review.grant_ids})).result);
            assert.equal((await row()).status, "probation");
            assert.equal(await authorised(), false);
            assert.equal((await tasks.assigneesAsync(org, actor_person_id)).some(p => p.person_id == person_id), true);
            const detail = await tasks.taskDetailAsync({...user, task_ref: created.task_ref});
            assert.equal(detail.task.assignee_person_id, actor_person_id);
            assert.equal(detail.task.created_by, person_id);
            assert.equal((await api("manage", {...target, action: "suspend"})).result, false);
        }
        const person_id = viaIdp.person_id;
        const incoming = {org, person_id, event_id: "provider-event-1", issued_at: Math.floor(Date.now()/1000), action: "suspend"};
        const send = async (fields={}, key=process.env.TELEWORKR_IDP_EVENTS_TOKEN, method="POST") => {
            const endpoint = "http://localhost:9090/apps/teleworkr/identityevents";
            const {respObj} = await doService(JSON.stringify({...incoming, ...fields}), {env: {}, req: {method}},
                {"content-type": "application/json", authorization: "Bearer " + key}, endpoint);
            return respObj;
        };
        assert.equal((await send({}, undefined, "GET")).result, false);
        assert.equal((await send({}, "untrusted")).result, false);
        assert.equal((await send({org: "foreign"})).result, false);
        assert.equal((await send({issued_at: 1})).result, false);
        assert.equal((await send({action: "restore"})).result, false);
        await sessions.recordSignInAsync({org_id, person_id});
        assert.equal((await send()).revoked_count, 1);
        assert.equal((await send()).duplicate, true);
        assert.equal((await send({action: "revoke"})).result, false);
        const restricted = await spine.getOpenEmploymentAsync(org, person_id);
        assert.equal(restricted.status, "suspended");
        const reviewed = await api("review", {person_id});
        assert.equal((await api("manage", {action: "restore", reason: "Reviewed", employment_id: restricted.employment_id,
            person_id, reviewed: true, grant_ids: reviewed.grant_ids})).result, true);
        assert.equal((await send()).duplicate, true);
        assert.equal((await spine.getOpenEmploymentAsync(org, person_id)).status, "probation");
        await sessions.recordSignInAsync({org_id, person_id});
        const ended = await identity.syncEmploymentFromAssertionAsync(org, person_id,
            {employment_status: "ended", start_date: "2020-01-01"});
        assert.equal(ended.status, "ended");
        assert.equal((await db.getQueryOrThrow("SELECT * FROM session WHERE org_id=? AND person_id=? AND revoked_at IS NULL",
            [org, person_id])).length, 0);
        assert.equal(await identity.syncEmploymentFromAssertionAsync(org, person_id, asserted), null);
        assert.equal((await db.getQueryOrThrow("SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND action='identity.suspended'",
            [org]))[0].c, 3);
        LOG.console("Identity access, session revocation, provider delivery and restoration passed.");
        return true;
    } finally {
        TELEWORKR_CONSTANTS.CONF.tkmlogin_api = verifier;
        transport.fetch = originalFetch;
        for (const [key, value] of Object.entries(original)) {
            if (value == null) delete process.env[key]; else process.env[key] = value;
        }
        for (const token of tokens) manager.releaseToken(token);
        for (const table of ["session", "identity_event", "audit_event", "notification", "task_event", "task",
            "task_ref_reservation", "capability_grant", "role_capability", "role", "employment", "import_batch", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org]);
        await db.runCmdBestEffortAsync("DELETE FROM person WHERE email LIKE ?", ["%." + org + "@example.invalid"]);
    }
}

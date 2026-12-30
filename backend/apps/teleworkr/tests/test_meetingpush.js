/**
 * Browser subscription lifecycle and delivery gating. All sends use an
 * in-memory transport. No credentials or endpoints are logged.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const push = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingpush.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/meetingpush.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "meetingpush") return true;
    let passed = 0;
    const check = (label, ok) => {
        if (!ok) throw new Error(label);
        passed++;
    };
    const {generateVAPIDKeys} = require(require.resolve("web-push", {
        paths: [require("fs").realpathSync(TELEWORKR_CONSTANTS.APPROOT)]}));
    const keys = generateVAPIDKeys(), env = {
        TELEWORKR_VAPID_PUBLIC_KEY: keys.publicKey, TELEWORKR_VAPID_PRIVATE_KEY: keys.privateKey,
        TELEWORKR_VAPID_SUBJECT: "mailto:test@example.invalid"};
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    const stamp = Date.now(), org = (await spine.createOrgAsync({name: "Meeting push tests"})).org_id;
    const people = [];
    try {
        for (const name of ["Alice","Bob"]) {
            const person = await spine.createPersonAsync({email: `${name.toLowerCase()}.${stamp}@example.invalid`, display_name: name});
            people.push(person);
            await spine.recordEmploymentAsync({org_id: org, person_id: person.person_id, status: "active", jurisdiction: "GB",
                contract_type: "employee", valid_from: "2024-01-01", source: "manual"});
        }
        const [alice, bob] = people;
        const subscription = {endpoint: `https://fcm.googleapis.com/fcm/send/test-${stamp}`,
            keys: {p256dh: generateVAPIDKeys().publicKey, auth: require("crypto").randomBytes(16).toString("base64url")}};
        const call = (op, target=alice, sub=subscription) => api.doService({id: target.email, org, op, subscription: sub});
        for (const k of Object.keys(env)) delete process.env[k];
        check("unconfigured deployments expose no key", (await call("config")).public_key === null);
        check("subscriptions require configuration", !(await call("subscribe")).result);
        Object.assign(process.env, env);
        const config = await call("config");
        check("only the public key is returned", config.public_key == keys.publicKey && !JSON.stringify(config).includes(keys.privateKey));
        check("a different org cannot subscribe", !(await api.doService({org:"other", id:alice.email, op:"subscribe", subscription})).result);
        for (const endpoint of ["http://fcm.googleapis.com/fcm/send/test", "https://fcm.googleapis.com.example.invalid/fcm/send/test",
            "https://untrusted@fcm.googleapis.com/fcm/send/test", "https://fcm.googleapis.com:1234/fcm/send/test"])
            check("reject untrusted push destinations", !(await call("subscribe", alice, {...subscription, endpoint})).result);
        check("require valid keys", !(await call("subscribe", alice, {...subscription, keys:{}})).result);
        check("browser can subscribe repeatedly", (await call("subscribe")).result && (await call("subscribe")).result);
        check("another person cannot take the endpoint", !(await call("subscribe", bob)).result);
        await call("unsubscribe", bob);
        const row = {org_id: org, recipient_person_id: alice.person_id, notification_id: "n1", category: "meeting_starting",
            object_ref: "m1", status: "delivered", payload: JSON.stringify({title:"Standup", starts_at: Math.floor(Date.now()/1000)+120})};
        const sent = [], sender = {sendNotification: async (_, body) => sent.push(JSON.parse(body))};
        for (const change of [{status:"muted"}, {status:"digest"}, {status:"brief"}, {category:"task_assigned"},
            {recipient_person_id:bob.person_id}, {payload:{starts_at:1}}]) await push.sendAsync({...row, ...change}, sender);
        check("filter muted, expired, unrelated and other recipients", !sent.length);
        await languages.setOwnAsync(org, alice.person_id, "ja");
        await spine.updateOwnProfileAsync(alice.person_id, {home_timezone: "Asia/Kolkata"});
        await push.sendAsync(row, sender);
        check("only the recipient can remove a subscription", sent.length == 1 && sent[0].payload.title == "Standup");
        check("push labels follow the recipient and meeting names are unchanged",
            sent[0].language == "ja" && sent[0].label.includes("会議") && sent[0].body == "Standup");
        check("recipient timezone accompanies the original scheduled instant",
            sent[0].timezone == "Asia/Kolkata" && sent[0].payload.starts_at == JSON.parse(row.payload).starts_at);
        await spine.updateOwnProfileAsync(alice.person_id, {home_timezone: "America/New_York"});
        const changed = [];
        await push.sendAsync(row, {sendNotification: async (_, body) => changed.push(JSON.parse(body))});
        check("a timezone change applies to the next alert without resubscribing", changed[0].timezone == "America/New_York");
        await push.sendAsync(row, {sendNotification: async () => {throw {statusCode:410};}});
        await push.sendAsync(row, sender);
        check("expired endpoint removed", sent.length == 1);
        await call("subscribe");
        await call("unsubscribe");
        await push.sendAsync(row, sender);
        check("unsubscribe stops delivery", sent.length == 1);
        LOG.console(`Meeting push tests: ${passed} passed, 0 failed.\n`);
        return true;
    } catch (err) {
        LOG.console(`FAIL meeting push test: ${err.message}\n`);
        return false;
    } finally {
        for (const [k, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[k];
            else process.env[k] = value;
        }
        for (const table of ["language_preference", "meeting_push_subscription", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org]);
        for (const p of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [p.person_id]);
    }
}

/**
 * B5 invitation lifecycle. The sender is in memory and scoped to this test org.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const identity = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identity.js`);
const setup = require(`${TELEWORKR_CONSTANTS.LIBDIR}/setup.js`);
const invitations = require(`${TELEWORKR_CONSTANTS.LIBDIR}/invitations.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "invitations") return true;
    let passed = 0;
    const check = (label, ok) => {
        if (!ok) throw new Error(label);
        passed++;
    };
    const refused = async (label, promise) => {
        try {await promise;} catch (_) {passed++; return;}
        throw new Error(label);
    };
    const stamp = Date.now();
    const config = {};
    const base = {start_date: "2024-01-01", employment_status: "active", jurisdiction: "GB", contract_type: "employee"};
    const row = name => ({...base, display_name: name, email: `${name}.${stamp}@example.invalid`, home_timezone: "Asia/Kolkata"});
    const {org, person} = await identity.bootstrapOrgAsync({org: {name: "Invitation tests"}, admin: row("admin")});
    const actor = {org_id: org.org_id, actor_person_id: person.person_id};
    try {
        const batch = await setup.importPeopleAsync({...actor, source: "manual", commit: true,
            rows: [row("mail"), {...row("manual"), home_timezone: null}, row("retry"), row("signed")]});
        const request = {...actor, import_batch_id: batch.batch_id};
        const board = async () => (await invitations.onboardingAsync(request)).people;
        const people = Object.fromEntries((await board()).map(p => [p.display_name, p.person_id]));
        const statusOf = async id => (await board()).find(p => p.person_id == id).invite_status;
        const invite = (person_ids, channel="email") => invitations.inviteAsync({...request, person_ids, channel}, config);

        check("only committed imports appear", (await board()).length == 4 && !Object.values(people).includes(person.person_id));
        await refused("ordinary employees cannot see onboarding", invitations.onboardingAsync({...request, actor_person_id: people.mail}));
        await refused("email requires configuration", invite([people.mail]));
        await refused("mixed invalid selections fail atomically", invite([people.mail, person.person_id], "link"));
        check("rejection wrote no invitation", await statusOf(people.mail) == "not_invited");
        await invite([people.manual], "link");
        check("a shareable link is not email delivery", await statusOf(people.manual) == "link_ready");
        await refused("invited imports cannot roll back", setup.rollbackImportAsync(request));

        const login_url = "https://example.invalid/apps/teleworkr/index.html";
        Object.assign(config, {login_url, from: "test@example.invalid", smtp: {host: "example.invalid"}});
        await refused("email requires a timezone", invite([people.manual]));
        await invite([people.mail, people.retry, people.signed]);
        await languages.setOwnAsync(org.org_id, person.person_id, "ja");
        await languages.setOwnAsync(org.org_id, people.mail, "hi");
        await refused("already queued recipients cannot be duplicated", invite([people.mail]));
        await sessions.recordSignInAsync({org_id: org.org_id, person_id: people.signed, user_agent: "Test"});
        await windows.setWindowAsync({org_id: org.org_id, person_id: people.signed, timezone: "Asia/Kolkata",
            start_minute: 540, end_minute: 1020, days: [1,2,3,4,5], valid_from: "2024-01-01"});
        const progress = (await board()).find(p => p.person_id == people.signed);
        check("progress is derived from sign-in and declared hours", progress.signed_in && progress.window_declared);

        const sent = [], attempted = [];
        const sender = {sendMail: async message => {
            attempted.push(message);
            if (message.to.address == row("retry").email) throw new Error("Mailbox unavailable.");
            sent.push(message);
            return {accepted: [message.to.address]};
        }};
        const dispatch = time => invitations.dispatchAsync(sender, org.org_id, () => Date.parse(time)/1000, config);
        await dispatch("2026-08-03T21:30Z");
        check("03:00 local deliveries stay queued", !sent.length && await statusOf(people.mail) == "queued");
        check("a sign-in cancels pending email", await statusOf(people.signed) == "cancelled");
        await Promise.all([dispatch("2026-08-04T04:30Z"), dispatch("2026-08-04T04:30Z")]);
        check("competing workers deliver once with the configured login URL",
            sent.length == 1 && sent[0].text.includes(login_url) && await statusOf(people.mail) == "sent");
        check("the recipient's language at delivery overrides the sender's language",
            sent[0].subject.includes("आमंत्रण") && sent[0].text.includes("साइन इन"));
        check("an unset recipient choice stays English",
            attempted.find(mail => mail.to.address == row("retry").email)?.subject == "Your Teleworkr invitation");
        check("failed deliveries are visible", await statusOf(people.retry) == "failed");
        await invite([people.retry], "link");
        check("a failed delivery can be handled manually", await statusOf(people.retry) == "link_ready");
        check("requests are audited", (await db.getQueryOrThrow(
            "SELECT 1 FROM audit_event WHERE org_id=? AND action='people.invited'", [org.org_id])).length == 3);
        LOG.console(`Invitation tests: ${passed} passed, 0 failed.\n`);
        return true;
    } catch (err) {
        LOG.console(`  FAIL  invitation tests: ${err.stack}\n`);
        return false;
    } finally {
        for (const table of ["language_preference", "people_invite", "audit_event", "session", "working_window", "capability_grant",
            "role_capability", "role", "employment", "import_batch", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org.org_id]);
        for (const name of ["admin","mail","manual","retry","signed"])
            await db.runCmdBestEffortAsync("DELETE FROM person WHERE email=?", [row(name).email]);
    }
}

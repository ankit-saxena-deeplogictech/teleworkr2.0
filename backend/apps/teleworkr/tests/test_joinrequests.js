/**
 * Workspace access requests, from incomplete sign-in through administrator review.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const identity = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identity.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const shell = require(`${TELEWORKR_CONSTANTS.LIBDIR}/shell.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/joinrequests.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "joinrequests") return true;
    await db.readyAsync();
    let passed = 0;
    const check = (label, ok) => {
        if (!ok) throw new Error(label);
        passed++;
    };
    const stamp = Date.now(), orgs = [], emails = [];
    const address = name => {
        const email = `join.${name}.${stamp}@example.invalid`;
        emails.push(email);
        return email;
    };
    const workspace = async name => {
        const created = await identity.bootstrapOrgAsync({org: {name, home_jurisdiction: "GB"},
            admin: {email: address(name), display_name: name, start_date: "2024-01-01", employment_status: "active",
                jurisdiction: "GB", contract_type: "employee", home_timezone: "Europe/London"}});
        orgs.push(created.org.org_id);
        return created;
    };
    try {
        const {org, person: admin} = await workspace("first"), other = await workspace("second");
        const signIn = id => identity.provisionFromAssertionAsync({tokenflag: true, id, org: org.org_id});
        const register = async name => {
            const email = address(name);
            await signIn(email);
            return spine.getPersonByEmailAsync(email);
        };
        const applicant = await register("new"), rejected = await register("declined");
        const call = (user, op, data={}) => api.doService({id: user.email, org: org.org_id, op, ...data});
        const project = person => shell.projectAsync({org_id: org.org_id, person_id: person.person_id});
        const grants = person => permissions.activeGrantsAsync(org.org_id, person.person_id);
        const notifiedOnce = async (person, category) => (await db.getQueryOrThrow(
            "SELECT 1 FROM notification WHERE org_id=? AND recipient_person_id=? AND category=?",
            [org.org_id, person.person_id, category])).length == 1;
        const details = {display_name: "Sam Rivera", confirmed: true};
        const initial = await call(applicant, "status");
        check("the signed-in account confirms its workspace", initial.result && initial.eligible && !initial.request &&
            initial.account.email == applicant.email && initial.account.org_id == org.org_id && initial.account.org_name == org.name);
        check("a new account starts in the request flow", (await project(applicant)).access_required);
        check("confirmation is required", !(await call(applicant, "submit", {...details, confirmed: false})).result);
        check("an existing administrator cannot request access", !(await call(admin, "submit", details)).result);
        const sent = await call(applicant, "submit", {...details, person_id: admin.person_id, role: "admin"});
        check("submission leaves access pending", sent.result && sent.request?.status == "pending" && !(await grants(applicant)).length);
        await call(applicant, "submit", details);
        check("a replayed submission alerts the administrator only once", await notifiedOnce(admin, "access_requested"));
        const pending = await call(admin, "pending");
        check("retries yield a single entry with verified email and submitted name", pending.result &&
            pending.requests.length == 1 && pending.requests[0].email == applicant.email &&
            pending.requests[0].display_name == details.display_name && pending.requests[0].created_at);
        const approve = {request_id: pending.requests[0].request_id, decision: "approved", role: "lead"};
        check("applicants cannot inspect the queue or approve themselves", !(await call(applicant, "pending")).result &&
            !(await call(applicant, "decide", approve)).result);
        check("another workspace's administrator cannot review or decide the request",
            !(await call(other.person, "pending", {org: other.org.org_id})).requests.length &&
            !(await call(other.person, "decide", {...approve, org: other.org.org_id})).result);
        check("unsupported roles are refused", !(await call(admin, "decide", {...approve, role: "unknown"})).result);
        check("the administrator approves the original account", (await call(admin, "decide", approve)).result &&
            (await call(applicant, "status")).request?.status == "approved");
        check("sign-in reuses the activated identity", await signIn(applicant.email) &&
            (await spine.getPersonByEmailAsync(applicant.email)).person_id == applicant.person_id);
        const active = await project(applicant), before = await grants(applicant);
        check("only the chosen role is active", active.employment?.status == "active" && !active.access_required &&
            active.capabilities.includes("workload.read") && !active.capabilities.includes("role.assign"));
        await call(admin, "decide", approve);
        check("retries cannot double-grant", (await grants(applicant)).length == before.length &&
            !(await call(admin, "pending")).requests.length);
        check("the applicant receives one approval notification", await notifiedOnce(applicant, "access_approved"));

        await call(rejected, "submit", {...details, display_name: "Alex Lee"});
        const [entry] = (await call(admin, "pending")).requests;
        check("the administrator rejects the request", (await call(admin, "decide",
            {request_id: entry.request_id, decision: "rejected"})).result);
        await signIn(rejected.email);
        const status = await call(rejected, "status");
        check("rejection remains visible after another sign-in", status.result && status.request?.status == "rejected" &&
            (await spine.getPersonByEmailAsync(rejected.email)).person_id == rejected.person_id);
        check("the rejected account remains outside the workspace", !(await grants(rejected)).length &&
            !(await spine.getOpenEmploymentAsync(org.org_id, rejected.person_id)) && !(await project(rejected)).home);
        check("the rejected applicant is also notified", await notifiedOnce(rejected, "access_rejected"));
        LOG.console(`Join request tests: ${passed} passed, 0 failed.\n`);
        return true;
    } catch (err) {
        LOG.console(`  FAIL  join request tests: ${err.stack}\n`);
        return false;
    } finally {
        for (const org_id of orgs)
            for (const table of ["join_request", "notification", "audit_event", "capability_grant", "role_capability",
                "role", "employment", "org"]) await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const email of emails) await db.runCmdBestEffortAsync("DELETE FROM person WHERE email=?", [email]);
    }
}

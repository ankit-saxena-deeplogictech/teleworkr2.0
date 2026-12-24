/**
 * J3 — request, decision and team-calendar privacy on an isolated reporting line.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const get = require(`${TELEWORKR_CONSTANTS.APIDIR}/leave.js`);
const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/leavepost.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "myleave") return true;
    await db.readyAsync();
    const stamp = Date.now(), people = [];
    const {org_id} = await spine.createOrgAsync({name: `My leave ${stamp}`, home_jurisdiction: "GB"});
    let passed = 0;
    const check = (label, ok) => {if (!ok) throw new Error(label); passed++;};
    const add = async (name, role, manager) => {
        const user = await spine.createPersonAsync({display_name: name, email: `leave.${stamp}.${people.length}@example.invalid`});
        people.push(user.person_id);
        await spine.recordEmploymentAsync({org_id, person_id: user.person_id, manager_person_id: manager?.person_id,
            status: "active", jurisdiction: "GB", valid_from: "2024-01-01", source: "manual", contract_type: "employee"});
        await permissions.assignRoleAsync(org_id, user.person_id, role, {granted_by: "system", valid_from: "2024-01-01"});
        return user;
    };
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        const lead = await add("Manager", "lead"), hr = await add("HR", "hr");
        const employee = await add("Requester", "employee", lead), peer = await add("Colleague", "employee", lead);
        const call = (api, who, op, args={}) => api.doService({org: org_id, id: who.email, op, ...args});
        const read = (op, args) => call(get, employee, op, args);
        const before = await read("policy");
        check("unconfigured is a valid state", before.result && before.policy === null);
        const monday = new Date(stamp + (15 - new Date(stamp).getUTCDay()) * 86400000);
        const offset = n => new Date(+monday + n*86400000).toISOString().slice(0, 10);
        await require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`).setWindowAsync({org_id, person_id: employee.person_id,
            timezone: "Europe/London", start_minute: 540, end_minute: 1020, days: [1,2,3,4,5], valid_from: "2024-01-01"});
        await leave.publishPolicyAsync({org_id, actor_person_id: hr.person_id, effective_from: "2024-01-01",
            step_up_verified: true, policy: {scope: {jurisdiction: "GB", status: ["active"]},
                holidays: [offset(-1), offset(0)],
                leave_types: [{code: "PL", clubbing: {mode: "always"}, label: "Personal leave", allow_half_days: true, approval_route: ["manager"]}]},
            resolutions: {half_day_rule: "confirm_not_deduct", leave_during_probation: "per_type_eligibility"}});
        const sample = {leave_type: "PL", from_date: offset(-3), to_date: offset(1)};
        const breakdown = await call(post, employee, "evaluate", sample);
        check("weekend holiday counted only once", breakdown.working_days == 2 && breakdown.clubbed_days == 3 &&
            breakdown.days_deducted == 5 && breakdown.holidays.join() == offset(0));
        check("a holiday alone needs no leave", (await call(post, employee, "evaluate",
            {...sample, from_date: offset(0), to_date: offset(0)})).rule_fired == "no_working_days");
        const policy = await read("policy");
        check("the employee sees their scope", policy.policy_version_id && policy.employment_status == "active");
        const date = new Date(stamp + (10 - new Date(stamp).getUTCDay()) * 86400000).toISOString().slice(0,10);
        const range = {from_date: date, to_date: date};
        const calendar = who => call(get, who, "team_calendar", range);
        const draft = {...range, leave_type: "PL", duration: "am", reason: "Personal reason"};
        const ask = args => call(post, employee, "request", args);
        check("POST requires a preview", !(await ask(draft)).result);
        const preview = await call(post, employee, "evaluate", draft);
        check("preview returns a half day", preview.allowed && preview.days_deducted == 0.5);
        const checked = {...draft, policy_version_id: preview.policy_version_id, days_deducted: preview.days_deducted};
        check("stale preview cannot submit", !(await ask({...checked, days_deducted: 1})).result);
        const request = await ask(checked);
        check("created after preview", request.request?.status == "pending");
        check("pending rows stay private", !(await calendar(peer)).entries.length);
        check("pending approver shown", (await read("requests")).requests[0].next_approver == "Manager");
        const action = {leave_request_id: request.request.leave_request_id};
        check("peer cannot approve", !(await call(post, peer, "approve", action)).result);
        check("manager approves", (await call(post, lead, "approve", action)).final);
        const row = (await read("requests")).requests[0];
        check("decision details visible to requester", row.status == "approved" && row.decided_by_name == "Manager" && row.decided_at);
        const entries = (await calendar(peer)).entries;
        check("peer sees the absence only", entries.length == 1 && entries[0].duration == "am" && !entries[0].is_mine &&
            Object.keys(entries[0]).sort().join() == "display_name,duration,from_date,is_mine,to_date");
        check("outside the reporting line", !(await calendar(hr)).entries.length);
        check("calendar rejects invalid dates", !(await read("team_calendar", {...range, from_date: "2026-02-30"})).result);
        check("calendar rejects large ranges", !(await read("team_calendar", {...range, from_date: "2000-01-01"})).result);
        check("cancelling removes approved absence", (await call(post, employee, "cancel", action)).result &&
            !(await calendar(peer)).entries.length);
        await permissions.grantAsync({org_id, person_id: employee.person_id, capability: "leave.request",
            effect: "deny", scope_type: "self", granted_by: hr.person_id});
        check("revoked access enforced on history and calendar", !(await read("requests")).result && !(await calendar(employee)).result);
        LOG.console(`My leave tests: ${passed} passed, 0 failed.\n`);
        return true;
    } finally {
        for (const table of ["working_window", "leave_ledger_entry", "leave_request", "leave_policy_pointer", "leave_policy_version",
            "notification", "product_event", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
}

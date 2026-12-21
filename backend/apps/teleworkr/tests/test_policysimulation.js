/**
 * J2 — simulation is read-only, future revisions do not replace today's
 * policy and existing decisions retain their original version.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "policysimulation") return true;
    await db.readyAsync();
    let passed = 0;
    const check = (label, condition) => {if (!condition) throw new Error(label); passed++;};
    const stamp = Date.now(), today = new Date(stamp).toISOString().slice(0, 10);
    const year = Number(today.slice(0, 4)), start = `${year-1}-01-01`, effective_from = `${year+1}-01-01`;
    const day = n => `${year+1}-01-${String(n).padStart(2, "0")}`;
    const {org_id} = await spine.createOrgAsync({name: `Policy simulation ${stamp}`, home_jurisdiction: "GB"});
    const people = [];
    const add = async (name, status="active", contract_type="employee") => {
        const {person_id} = await spine.createPersonAsync({display_name: name,
            email: `policy.sim.${stamp}.${people.length}@example.invalid`});
        people.push(person_id);
        await spine.recordEmploymentAsync({org_id, person_id, status, contract_type, jurisdiction: "GB",
            valid_from: start, source: "manual"});
        return person_id;
    };
    try {
        const hr = await add("Author"), employee = await add("Employee"), departing = await add("Notice", "notice");
        const contractor = await add("Contractor", "active", "contractor");
        await permissions.ensureBuiltinRolesAsync(org_id);
        await permissions.assignRoleAsync(org_id, hr, "hr", {valid_from: start, granted_by: "system"});
        const policy = {scope: {jurisdiction: "GB", contract_type: "employee"}, leave_types: [
            {code: "EL", label: "Earned", quantum: {annual_days: 12},
                max_per_period: {period: "quarter", days: 4}, approval_route: ["hr"]},
            {code: "SL", label: "Sick", quantum: {annual_days: 3}, approval_route: ["hr"]},
            {code: "ML", label: "Family", lifetime_max: 1, approval_route: ["hr"]},
            {code: "AC", label: "Accruing", accrual: {per_month: 1, pro_rata: true}, approval_route: ["hr"]}
        ]};
        const actor = {org_id, actor_person_id: hr, step_up_verified: true};
        const first = await leave.publishPolicyAsync({...actor, effective_from: start, policy});
        const initial = first.version.policy_version_id;
        for (const person_id of [employee, departing]) for (const [code, days] of [["EL",12],["SL",3]])
            await leave.recordEntryAsync({org_id, person_id, leave_type: code, kind: "opening",
                days, entry_date: start, policy_version_id: initial, recorded_by: hr});
        const ask = (leave_type, from, to) => leave.requestLeaveAsync({org_id, person_id: employee, leave_type,
            from_date: day(from), to_date: day(to), reason: "Private request text"});
        const approved = await ask("EL", 1, 2);
        await leave.approveLeaveRequestAsync({...actor, leave_request_id: approved.request.leave_request_id});
        const pending = await ask("EL", 9, 10);
        await ask("ML", 15, 15);
        const count = async table => (await db.getQueryOrThrow(`SELECT count(*) AS n FROM ${table} WHERE org_id=?`, [org_id]))[0].n;
        const simulate = draft => db.runInTransactionAsync(exec =>
            leave.simulatePolicyAsync({...actor, effective_from, policy: draft}, {getQuery: exec.getQuery}));
        const priorCount = await count("leave_ledger_entry");
        const unchanged = await simulate(policy);
        check("simulates only the affected employment scope", unchanged.people_count == 3 && unchanged.includes_author);
        check("reads pending and future approved records", unchanged.approved_count == 1 && unchanged.pending_count == 2);
        check("a request cannot conflict with its own overlap, allowance or usage",
            !unchanged.conflicts.length && !unchanged.increases.length && !unchanged.reductions.length);
        const changed = structuredClone(policy);
        changed.leave_types[0].quantum.annual_days = 6;
        changed.leave_types[0].max_per_request = 1;
        changed.leave_types[0].eligibility = {states: ["active"]};
        changed.leave_types[1].quantum.annual_days = 5;
        changed.leave_types[1].notice = {floor_days: 2, short_notice_approvable: false};
        changed.leave_types[3].accrual.per_month = 2;
        const impact = await simulate(changed);
        check("the annual allowance is distinct from already posted balances", impact.reductions.some(r =>
            r.person_id == employee && r.leave_type == "EL" && r.basis == "annual_entitlement" && r.before == 12 && r.after == 6) &&
            impact.increases.some(r => r.person_id == employee && r.leave_type == "SL" &&
                r.basis == "annual_entitlement" && r.before == 3 && r.after == 5));
        check("lost eligibility affects the actual granted balance", impact.reductions.some(r =>
            r.person_id == departing && r.leave_type == "EL" && !r.basis && r.before == 12 && r.after == 0));
        check("only the first effective month changes in a projected rate increase", impact.increases.some(r =>
            r.person_id == employee && r.leave_type == "AC" && !r.basis && r.before == 25 && r.after == 26));
        check("reports lost eligibility without unrelated employees", impact.lost_eligibility.length == 1 &&
            impact.lost_eligibility[0].person_id == departing && !JSON.stringify(impact).includes(contractor));
        check("flags both requests individually with the affected rule", impact.conflicts.length == 2 &&
            [approved, pending].every(r => impact.conflicts.some(c => c.leave_request_id == r.request.leave_request_id &&
                c.status == (r == pending ? "pending" : "approved") && /at most/.test(c.reason))));
        check("no private request text in the simulation", !JSON.stringify(impact).includes("Private request text"));
        check("simulation leaves the ledger and version history alone",
            priorCount == await count("leave_ledger_entry") && await count("leave_policy_version") == 1);
        check("an unchanged recheck has the same fingerprint", impact.fingerprint == (await simulate(changed)).fingerprint);
        await db.runCmdOrThrow("UPDATE leave_request SET notice_days=notice_days+1 WHERE leave_request_id=?",
            [pending.request.leave_request_id]);
        const revised = await simulate(changed);
        check("a request change invalidates an otherwise identical report",
            revised.fingerprint != impact.fingerprint && revised.pending_count == impact.pending_count);
        await db.runCmdOrThrow("UPDATE person SET display_name=? WHERE person_id=?", ["Updated name", employee]);
        check("an employee change invalidates the simulation", revised.fingerprint != (await simulate(changed)).fingerprint);

        const schedule = {...actor, policy: changed, effective_from, base_version_id: initial};
        let blocked = false;
        try {
            await leave.publishPolicyAsync({...schedule, beforePublish: async exec => {
                const live = await leave.simulatePolicyAsync(schedule, exec);
                if (live.fingerprint != impact.fingerprint) throw new Error("stale simulation");
            }});
        } catch (err) {blocked = /stale simulation/.test(err.message);}
        check("the guard runs before publication and rolls back", blocked && await count("leave_policy_version") == 1);
        const second = await leave.publishPolicyAsync({...schedule, audit_detail: {affected: impact.people_count}});
        const versionOn = async (person, date) => (await leave.policyForPersonAsync(org_id, person, date)).version?.policy_version_id;
        check("no version before the first effective date", !(await versionOn(employee, `${year-2}-12-31`)));
        check("superseded policy remains effective until the scheduled date", await versionOn(employee, today) == initial &&
            await versionOn(employee, effective_from) == second.version.policy_version_id);
        const credits = await leave.missingAccrualEntriesAsync(org_id, employee, effective_from);
        check("scheduled accruals retain the historical rate and original policy reference",
            credits.length == 25 && credits.slice(0,24).every(row => row.days == 1 && row.policy_version_id == initial) &&
            credits[24].days == 2 && credits[24].policy_version_id == second.version.policy_version_id);
        const asOfBalance = await leave.balanceAsync({org_id, person_id: employee, leave_type: "AC", asOf: effective_from});
        check("posted credit agrees with the simulation and cannot be posted twice", asOfBalance.available == 26 &&
            !(await leave.missingAccrualEntriesAsync(org_id, employee, effective_from)).length);
        const short = await leave.evaluateAsync({org_id, person_id: employee, leave_type: "SL",
            from_date: day(20), to_date: day(20), notice_days: 0});
        check("a non-waivable minimum notice is enforced on a future request",
            !short.allowed && short.rule_fired == "notice" && short.policy_version_id == second.version.policy_version_id);
        const joiner = await add("Mid-month");
        await spine.recordEmploymentAsync({org_id, person_id: joiner, contract_type: "employee", jurisdiction: "GB",
            status: "active", valid_from: `${year}-01-16`, source: "manual"});
        const firstMonth = await leave.missingAccrualEntriesAsync(org_id, joiner, `${year}-01-31`);
        check("a pro-rata starter receives 16 of 31 days of the first month's credit", firstMonth.length == 1 &&
            firstMonth[0].days == 0.52);
        check("the earlier approved leave and pending request remain pinned",
            (await leave.requestsForPersonAsync(org_id, employee)).every(r => r.policy_version_id == initial) &&
            (await leave.approvedLeaveForAsync(org_id, [employee], day(1), day(2))).length == 1);
        const audit = await db.getQueryOrThrow("SELECT detail FROM audit_event WHERE org_id=? AND action='leave_policy.published'", [org_id]);
        check("includes the trusted audit facts", audit.length == 2 && audit.some(row => JSON.parse(row.detail).affected == 3));

        const broader = await leave.publishPolicyAsync({...actor, effective_from: day(3),
            policy: {...policy, scope: {jurisdiction: "GB", status: ["active", "notice", "probation"]}}});
        check("a later general policy leaves a narrower contract rule in force",
            await versionOn(employee, day(4)) == second.version.policy_version_id &&
            await versionOn(contractor, day(4)) == broader.version.policy_version_id);
        LOG.console(`Policy simulation: ${passed} passed, 0 failed.\n`);
        return true;
    } finally {
        for (const table of ["leave_ledger_entry", "leave_request", "leave_policy_pointer", "leave_policy_version",
            "notification", "product_event", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
};

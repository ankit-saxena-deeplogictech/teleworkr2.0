/**
 * J2 — full draft and second-reviewer publication contract on an isolated org.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const editor = require(`${TELEWORKR_CONSTANTS.APIDIR}/leavepolicy.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "policyeditor") return true;
    await db.readyAsync();
    const stamp = Date.now(), people = [];
    const {org_id} = await spine.createOrgAsync({name: `J2 ${stamp}`, home_jurisdiction: "GB"});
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
        const hr = await add("Author", "hr"), reviewer = await add("Reviewer", "hr");
        const admin = await add("Admin", "admin"), manager = await add("Manager", "lead");
        const employee = await add("Requester", "employee", manager);
        const call = (who, op, args={}) => editor.doService({org: org_id, id: who.email, op, ...args});
        const asAuthor = (op, args) => call(hr, op, args);
        const login = async (person, seconds=0) => (await sessions.recordSignInAsync({org_id, person_id: person.person_id,
            signed_in_at: Math.floor(Date.now()/1000)-seconds})).session_id;
        const session_id = await login(reviewer), own = await login(hr), expired = await login(reviewer, 720);
        const effective_from = new Date().toISOString().slice(0,10);
        const scope = {jurisdiction: "GB", contract_type: "employee", status: ["active"]};
        const type = {code: "AL", label: "Annual", allow_half_days: true, quantum: {annual_days: 24},
            accrual: {per_month: 2}, approval_route: ["manager"]};
        const resolutions = {half_day_rule: "confirm_not_deduct", leave_during_probation: "per_type_eligibility"};
        const {version} = await leave.publishPolicyAsync({org_id, actor_person_id: hr.person_id, effective_from: "2024-01-01",
            step_up_verified: true, policy: {scope, leave_types: [type]}, resolutions});
        const proposed = {...type, quantum: {annual_days: 12}, accrual: {per_month: 1}, max_per_request: 1};
        const draft = {policy: {scope, holidays: [effective_from], leave_types: [proposed]}, effective_from,
            base_version_id: version.policy_version_id};
        const pick = ({draft_id, revision}) => ({draft_id, revision});
        check("employee cannot read the editor", !(await call(employee, "list")).result);
        check("organization membership is required", !(await asAuthor("list", {org: org_id+"x"})).result);
        check("admin cannot write", !(await call(admin, "save", draft)).result);
        check("read-only administrator", (await call(admin, "list")).can_edit === false);
        check("holiday draft entries must be strings", !(await asAuthor("save", {...draft,
            policy: {...draft.policy, holidays: [123]}})).result);
        check("invalid draft lists cannot break the editor", !(await asAuthor("save", {...draft,
            policy: {scope, leave_types: [{...proposed, approval_route: "manager"}]}})).result);
        const invalid = {...draft, policy: {scope, leave_types: [{...proposed, carry_forward: {cap_days: 13}}]}};
        check("blocking structural conflict", !(await asAuthor("validate", invalid)).result);
        const incomplete = (await asAuthor("save", invalid)).draft;
        check("a saved contradiction cannot be simulated or published by bypassing validation",
            !(await asAuthor("dry_run", {...pick(incomplete), resolutions})).result &&
            !(await asAuthor("publish", {...pick(incomplete), session_id: own})).result);
        await asAuthor("discard", pick(incomplete));
        check("validation returns choices", (await asAuthor("validate", draft)).conflicts.some(c => c.id == "half_day_rule"));
        const saved = (await asAuthor("save", draft)).draft;
        check("author can resume", saved.is_owner && (await asAuthor("list")).drafts[0].revision == 1);
        check("unreviewed draft is private", !(await call(reviewer, "list")).drafts.length);
        check("a different author cannot save", !(await call(reviewer, "save", {...draft, ...pick(saved)})).result);
        check("step-up flag alone cannot skip review", !(await asAuthor("publish", {...pick(saved), step_up_verified: true})).result);
        check("unresolved choices block simulation", !(await asAuthor("dry_run", pick(saved))).result);
        const run = async d => {
            const result = await asAuthor("dry_run", {...pick(d), resolutions});
            if (!result.result) throw new Error(result.reason);
            return result.draft;
        };
        const first = await run(saved);
        check("simulation ignores caller counts", first.simulation.people_count == 5 && !first.simulation.fingerprint);
        check("stale edit rejected", !(await asAuthor("save", {...draft, ...pick(saved)})).result);
        const edited = (await asAuthor("save", {...draft, ...pick(first)})).draft;
        check("fresh edit invalidates review", !edited.simulation && !(await call(reviewer, "list")).drafts.length);
        const second = await run(edited);
        const publish = (d, args={}) => call(reviewer, "publish", {...pick(d), session_id,
            confirm_reductions: d.simulation.reductions.length, honour_request_ids: d.simulation.conflicts.map(c => c.leave_request_id),
            ...args});
        check("self approval refused", /second/.test((await asAuthor("publish", {...pick(second), session_id: own})).reason));
        for (const bad of [null, own, expired])
            check("missing, other or expired login fails", /sign-in/.test((await publish(second, {session_id: bad})).reason));
        const date = days => new Date(stamp + (9-new Date(stamp).getUTCDay()+days)*86400000).toISOString().slice(0,10);
        const {request} = await leave.requestLeaveAsync({org_id, person_id: employee.person_id,
            leave_type: "AL", from_date: date(0), to_date: date(1)});
        check("new pending request requires a new run", /repeat/.test((await publish(second)).reason));
        const third = await run(second);
        check("pending and reductions visible", third.simulation.pending_count == 1 && third.simulation.reductions.length &&
            third.simulation.conflicts[0].leave_request_id == request.leave_request_id);
        check("reviewers see simulated drafts only", !(await call(reviewer, "list")).drafts[0].is_owner &&
            !(await call(admin, "list")).drafts.length);
        check("wrong count blocked", /reductions/.test((await publish(third, {confirm_reductions: 0})).reason));
        check("missing acknowledgement blocked", /honour/.test((await publish(third, {honour_request_ids: []})).reason));
        const published = await publish(third, {policy: {scope, leave_types: []}});
        check("second HR publishes stored version", published.version?.version == 2);
        check("no replay", !(await publish(third)).result);
        const history = await call(admin, "list");
        check("new version and superseded retained", history.versions.length == 2 &&
            history.versions[0].policy.leave_types[0].max_per_request == 1 && history.versions[1].status == "superseded");
        check("history retains the original author, effective date and previous entitlement",
            history.versions[0].author_name == hr.display_name && history.versions[0].effective_from == effective_from &&
            history.versions[1].policy.leave_types[0].quantum.annual_days == 24);
        const [pinned] = await db.getQueryOrThrow("SELECT status, policy_version_id FROM leave_request WHERE leave_request_id=?",
            [request.leave_request_id]);
        check("no retroactive change", pinned.status == "pending" && pinned.policy_version_id == version.policy_version_id);
        const [entry] = await db.getQueryOrThrow("SELECT detail FROM audit_event WHERE org_id=? AND actor_person_id=? AND action=?",
            [org_id, reviewer.person_id, "leave_policy.published"]);
        const detail = JSON.parse(entry.detail);
        check("holiday dates survive review and publication with an audited change",
            history.versions[0].policy.holidays?.[0] == effective_from && !history.versions[1].policy.holidays &&
            detail.diff.some(row => row.key == "calendar.holidays" && !row.before.length && row.after[0] == effective_from));
        check("independent reviewer audited with changes", detail.author == hr.person_id && detail.approval_by == reviewer.person_id &&
            detail.diff.some(row => row.key == "AL" && row.after.max_per_request == 1) && detail.pending == 1);
        check("the audit links this release to the validated draft, prior version and effective date",
            detail.draft_revision == third.revision && detail.base_version_id == version.policy_version_id &&
            detail.effective_from == effective_from && detail.dry_run === true && detail.simulation_fingerprint);
        check("the audit records the actual simulation and acknowledged request",
            detail.employees === third.simulation.people_count && detail.pending === third.simulation.pending_count &&
            detail.approved === third.simulation.approved_count && detail.reductions === third.simulation.reductions.length &&
            detail.increases === third.simulation.increases.length && detail.lost_eligibility === third.simulation.lost_eligibility.length &&
            detail.honoured_request_ids.length == 1 && detail.honoured_request_ids[0] == request.leave_request_id);
        const separate = {effective_from, policy: {scope: {...scope, jurisdiction: "IE"}, leave_types: [type]}};
        const foreign = await run((await asAuthor("save", separate)).draft);
        check("only owner publishes outside own coverage", !foreign.simulation.includes_author && !(await publish(foreign)).result &&
            (await asAuthor("publish", {...pick(foreign), session_id: own})).result);
        const copy = (await asAuthor("save", draft)).draft;
        check("discard is limited to author", !(await call(reviewer, "discard", pick(copy))).result &&
            (await asAuthor("discard", pick(copy))).result && !(await asAuthor("list")).drafts.length);
        LOG.console(`Policy editor tests: ${passed} passed, 0 failed.\n`);
        return true;
    } finally {
        for (const table of ["session", "leave_policy_draft", "leave_ledger_entry", "leave_request", "leave_policy_pointer", "leave_policy_version",
            "notification", "product_event", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
}

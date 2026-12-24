/**
 * Tests J2 validation. Run with the "policyvalidation" selector.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const validator = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policyvalidation.js`);

const DATE = "2028-02-29";
const policy = () => ({
    scope: {jurisdiction: "GB", contract_type: "employee", status: ["active", "probation"]},
    escalation_after_days: 3,
    leave_types: [
        {code: "EL", label: "Earned leave", quantum: {annual_days: 12},
            accrual: {per_month: 1, pro_rata: true, freezes_on: ["LWP"]},
            eligibility: {states: ["active"]}, notice: {multiplier: 2, floor_days: 1},
            max_per_request: 5, max_per_period: {period: "quarter", days: 6},
            carry_forward: {cap_days: 3}, expiry: {months: 12}, approval_route: ["manager", "hr_informed"]},
        {code: "LWP", label: "Unpaid", requires_exhausted: ["EL"], approval_route: ["manager", "management_review"]}
    ]
});

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "policyvalidation") return true;
    let passed = 0, failed = 0, org_id;
    async function check(label, run, refusal) {
        try {
            await run();
            if (!refusal) {passed++; return;}
            failed++; LOG.console(`  FAIL  ${label} should have been refused\n`);
        } catch (err) {
            if (refusal && refusal.test(err.message)) {passed++; return;}
            failed++; LOG.console(`  FAIL  ${label} — ${err.message}\n`);
        }
    }
    const test = (label, edit, refusal, choices={}) => check(label, () => {
        const doc = policy();
        edit(doc, ...doc.leave_types);
        validator.validate(doc, DATE, choices, true);
    }, refusal);
    try {
        await check("valid policy and leap day", () => validator.validate(policy(), DATE, {}, true));
        await check("invalid day", () => validator.validate(policy(), "2027-02-29"), /effective date/);
        await test("optional public holidays include leap dates", p => p.holidays = [DATE, "2028-12-25"]);
        await test("invalid holiday", p => p.holidays = ["2027-02-29"], /public holiday/);
        await test("duplicate holiday", p => p.holidays = [DATE, DATE], /duplicates/);
        await test("holiday list only", p => p.holidays = DATE, /Public holidays/);
        await test("unknown top-level rule", p => p.ignored = true, /Unsupported/);
        await test("invalid jurisdiction", p => p.scope.jurisdiction = "GB|contractor", /jurisdiction/);
        await test("unsupported scope", p => p.scope.project = "project", /scope/);
        await test("status array", p => p.scope.status = "active", /Employment status/);
        await test("status values", p => p.scope.status = ["suspended"], /Employment status/);
        await test("escalation", p => p.escalation_after_days = -2, /escalation/);
        await test("case-insensitive duplicate codes", (p,t) => t.code = "lwp", /more than once/);
        await test("missing label", (p,t) => t.label = "", /name/);
        await test("malformed rule", (p,t) => t.accrual = [], /accrual/);
        await test("non-boolean flags", (p,t) => t.allow_half_days = "true", /yes or no/);
        await test("invalid entitlement", (p,t) => t.quantum.annual_days = "12", /entitlement/);
        await test("monthly credit too high", (p,t) => t.accrual.per_month = 1.5, /annual entitlement/);
        await test("negative monthly rate", (p,t) => t.accrual.per_month = -1, /monthly accrual/);
        await test("invalid accrual start", (p,t) => t.accrual.from = ["employment"], /starts with employment/);
        await test("freeze without accrual", (p,t) => t.accrual.per_month = 0, /positive monthly/);
        await test("missing freeze type", (p,t) => t.accrual.freezes_on = ["UNKNOWN"], /UNKNOWN/);
        await test("no eligible staff", (p,t) => t.eligibility.states = ["notice"], /eligible/);
        await test("negative notice", (p,t) => t.notice.multiplier = -1, /notice/);
        await test("fractional notice", (p,t) => t.notice.floor_days = 0.4, /notice/);
        await test("carry exceeds quota", (p,t) => t.carry_forward.cap_days = 13, /carry-forward/);
        await test("expiry duration", (p,t) => t.expiry.months = 0, /expiry/);
        await test("expiry overflow", (p,t) => t.expiry.months = Number.MAX_SAFE_INTEGER, /calendar range/);
        await test("no balance to expire", (p,t,u) => u.expiry = {months: 2}, /Expiry/);
        await test("unknown period", (p,t) => t.max_per_period.period = "decade", /quarter/);
        await test("request limit too high", (p,t) => t.max_per_request = 8, /period limit/);
        await test("no half days", (p,t) => t.max_per_request = 0.5, /request limit/);
        await test("half days unresolved", (p,t) => t.allow_half_days = true, /half_day_rule/);
        await test("resolved half days", (p,t) => {t.allow_half_days = true; t.max_per_request = 0.5;},
            null, {half_day_rule: "confirm_not_deduct"});
        await test("proof threshold", (p,t) => t.proof_after_consecutive_days = -1, /proof/);
        await test("lifetime count", (p,t) => t.lifetime_max = 1.1, /lifetime/);
        await test("circular exhaustion", (p,t,u) => {u.accrual = {per_month: 0}; t.requires_exhausted = ["LWP"];}, /circular/);
        await test("self-reference", (p,t) => t.requires_exhausted = ["EL"], /different/);
        await test("unmetered exhaustion", (p,t) => t.requires_exhausted = ["LWP"], /balance/);
        await test("asymmetric combination", (p,t) => t.combinable_with = ["LWP"], /both/);
        await test("inform-only route", (p,t) => t.approval_route = ["hr_informed"], /approver/);
        await test("unknown approver", (p,t) => t.approval_route = ["owner"], /approval steps/);
        await test("duplicate approver", (p,t) => t.approval_route = ["manager","manager"], /duplicates/);
        await test("missing window", (p,t) => t.clubbing = {mode: "exempt_first"}, /window/);
        const window = (p,t) => t.clubbing = {mode: "exempt_first", window: "per_quarter"};
        await test("incompatible windows", (p,t,u) => {
            window(p,t);
            u.clubbing = {mode: "exempt_first", window: "rolling_12m"};
        }, /same clubbing window/);
        await test("wrong window", window, /must agree/, {clubbing_window: "rolling_12m"});
        await test("resolved window", window, null, {clubbing_window: "per_quarter"});
        await test("explicit probation eligibility", (p,t) => t.eligibility.states.push("probation"), /leave_during_probation/);
        await test("implicit probation eligibility", () => {}, /probation/, {leave_during_probation: "no_leave_during_probation"});
        const backdated = (p,t) => t.backdating = {allowed_days: 1, for_types: ["EL"]};
        await test("default backdating exception", backdated, /backdating/);
        await test("explicit backdating exception", backdated, null, {backdating_exception: "any_type"});

        org_id = (await spine.createOrgAsync({name: `J2 validation ${Date.now()}`, home_jurisdiction: "GB"})).org_id;
        const scope = policy().scope, version = "v-" + org_id;
        await db.runCmdOrThrow(`INSERT INTO leave_policy_version
            (policy_version_id, org_id, version, scope, status, effective_from, policy, created_at)
            VALUES (?,?,1,?,'published',?,?,0)`, [version, org_id, JSON.stringify(scope), DATE, JSON.stringify(policy())]);
        await db.runCmdOrThrow("INSERT INTO leave_policy_pointer (org_id, scope_key, policy_version_id, updated_at) VALUES (?,?,?,0)",
            [org_id, "GB|employee|active+probation", version]);
        const dates = (tags, base_version_id=null, effective_from=DATE) => db.runInTransactionAsync(exec =>
            validator.validateDatesAsync({org_id, policy: {scope: tags}, effective_from, base_version_id}, exec));
        await check("same-day corrected revision", () => dates({...scope, status: ["probation", "active"]}, version));
        await check("backwards revision", () => dates(scope, version, "2028-02-28"), /effective date/);
        await check("stale draft", () => dates(scope, "old"), /latest version/);
        await check("existing scope needs a base", () => dates(scope), /latest version/);
        await check("new scope cannot edit previous scope", () => dates({jurisdiction: "IN"}, version), /latest version/);
        await check("broader policy", () => dates({jurisdiction: "GB"}));
        await check("narrower policy", () => dates({...scope, status: ["active"]}));
        await check("contract disjoint", () => dates({...scope, contract_type: "contractor"}));
        await check("status disjoint", () => dates({...scope, status: ["notice"]}));
        await check("overlap on one status", () => dates({...scope, status: ["active", "notice"]}), /overlaps/);
        await check("cross-cutting contract", () => dates({jurisdiction: "GB", status: ["active"]}), /overlaps/);
    } catch (err) {failed++; LOG.console(`  FAIL  policy validation tests threw ${err.stack}\n`);}
    finally {
        if (org_id) for (const name of ["leave_policy_pointer", "leave_policy_version", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${name} WHERE org_id=?`, [org_id]);
    }
    LOG.console(`Policy validation tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

/**
 * J2 — leave type controls and a field-by-field comparison of policy versions.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI, statusLabel, englishSuffix} from "../messages.mjs";
import {states} from "../states.mjs";
const {esc} = states;
const STATUSES = {active: trUI("Active"), probation: trUI("Probation"), notice: trUI("Notice period")};
const APPROVERS = {manager: trUI("Manager"), hr: trUI("HR"), manager_or_hr: trUI("Manager or HR"), management_review: trUI("Management")};
const CLUBBING = {never: trUI("Never count"), exempt_first: trUI("Exempt first, then count"), always: trUI("Always count")};
const WINDOWS = {per_financial_year: trUI("Financial year"), per_quarter: trUI("Quarter"), rolling_12m: trUI("Rolling 12 months")};
const _check = (name, label, checked, value="yes") => `<label class="sm lp-check"><input type="checkbox"
    name="${name}" value="${esc(value)}"${checked ? " checked" : ""}>${esc(label)}</label>`;
const _options = (choices, current) => Object.entries(choices).map(([key, label]) =>
    `<option value="${esc(key)}"${key == current ? " selected" : ""}>${esc(label)}</option>`).join("");
const _number = (name, label, value, min=0, step="any") => `<label>${label}
    <input class="inp" data-optional type="number" name="${name}" value="${esc(value)}" min="${min}" step="${step}"></label>`;
const _codes = (name, label, codes) => `<label>${label}<input class="inp" data-optional name="${name}"
    value="${esc(codes?.join?.(", "))}" placeholder="${trUI("Leave codes, comma separated")}"></label>`;

export const statusFields = (name, values=[]) => Object.entries(STATUSES).map(([key, label]) =>
    _check(name, label, values?.includes?.(key), key)).join("");
export const statuses = (root, name) => [...root.querySelectorAll(`[name="${name}"]:checked`)].map(e => e.value);
export const countLabel = (count, unit) => `${esc(count)} ${statusLabel(unit)}${englishSuffix(Number(count))}`;

export function typeRow(type, lockCode) {
    const row = document.createElement("details");
    row.className = "lp-type lv-card";
    const route = Array.isArray(type.approval_route) ? type.approval_route.filter(step => step != "hr_informed") : ["manager"];
    row.innerHTML = `<summary></summary>
        <div class="lv-fields">
            <label>${trUI("Code")}<input class="inp" name="code" value="${esc(type.code)}" required ${lockCode ? "readonly" : ""}></label>
            <label>${trUI("Name")}<input class="inp" name="label" value="${esc(type.label ?? type.code)}" required></label>
            ${_number("annual", trUI("Days per year"), type.quantum?.annual_days)}
            ${_number("monthly", trUI("Accrual per month"), type.accrual?.per_month)}
            ${_number("carry", trUI("Carry-forward cap (days)"), type.carry_forward?.cap_days)}
            ${_number("expiry", trUI("Expiry (months)"), type.expiry?.months, 1, 1)}
        </div>
        <div class="row wrap lp-checks">
            ${_check("half", trUI("Allow half days"), type.allow_half_days)}
            ${_check("prorata", trUI("Pro-rate accrual"), type.accrual?.pro_rata)}
            <span class="sm">${trUI("Eligible statuses · blank includes all")}</span>
            ${statusFields("eligible", type.eligibility?.states)}
        </div>
        <div class="lv-fields">
            ${_number("multiplier", trUI("Notice multiplier"), type.notice?.multiplier)}
            ${_number("notice", trUI("Minimum notice (days)"), type.notice?.floor_days, 0, 1)}
            ${_number("backdate", trUI("Backdating (days)"), type.backdating?.allowed_days, 0, 1)}
            ${_number("maximum", trUI("Max per request (days)"), type.max_per_request, 0.5, 0.5)}
            ${_number("cap", trUI("Max per period (days)"), type.max_per_period?.days, 0.5, 0.5)}
            <label>${trUI("Period")}<select class="inp" data-optional name="period">
                ${_options({quarter:trUI("Quarter"), year:trUI("Year")}, type.max_per_period?.period)}</select></label>
        </div>
        <div class="row wrap lp-checks">${_check("exception", trUI("Allow a short-notice exception"), type.notice?.short_notice_approvable)}</div>
        <div class="lv-fields">
            <label>${trUI("Weekends and holidays")}<select class="inp" data-optional name="clubbing">
                ${_options(CLUBBING, type.clubbing?.mode)}</select></label>
            <label>${trUI("Clubbing window")}<select class="inp" name="window">
                <option value="">${trUI("Choose a window")}</option>${_options(WINDOWS, type.clubbing?.window)}</select></label>
            ${_number("lifetime", trUI("Lifetime request limit"), type.lifetime_max, 1, 1)}
            ${_number("proof", trUI("Proof from day"), type.proof_after_consecutive_days, 1, 1)}
        </div>
        <div class="lv-fields">
            ${_codes("combine", trUI("Combine with"), type.combinable_with)}
            ${_codes("exhaust", trUI("Exhaust first"), type.requires_exhausted)}
            ${_codes("freeze", trUI("Freeze accrual during"), type.accrual?.freezes_on)}
        </div>
        <div class="lv-fields">
            ${Array.from({length: 4}, (_, i) => `<label>${i ? trUI`Approval step ${i+1}` : trUI("Approval route")}
                <select class="inp" name="${i ? "step" : "route"}" ${i ? "data-optional" : "required"}>
                    <option value="">${i ? trUI("No further step") : trUI("Choose an approver")}</option>
                    ${_options(APPROVERS, route[i])}</select></label>`).join("")}
        </div>
        <div class="row wrap lp-checks">
            ${_check("notify", trUI("Notify HR"), type.approval_route?.includes?.("hr_informed"))}
            <button class="btn sm push" type="button" data-remove>${trUI("Remove leave type")}</button>
        </div>`;
    const input = name => row.querySelector(`[name="${name}"]`);
    const update = () => {
        const needsWindow = input("clubbing").value == "exempt_first";
        input("window").disabled = !needsWindow;
        input("window").required = needsWindow;
        for (const limit of [input("maximum"), input("cap")]) {
            limit.min = limit.step = input("half").checked ? "0.5" : "1";
        }
        const eligibility = statuses(row, "eligible").map(key => STATUSES[key]);
        const annual = input("annual").value, monthly = input("monthly").value;
        const period = [input("carry").value && trUI`Carry ${input("carry").value}d`,
            input("expiry").value && trUI`Expiry ${input("expiry").value}mo`].filter(Boolean).join(" · ");
        const approvers = [...row.querySelectorAll("select[name=route],select[name=step]")]
            .map(control => APPROVERS[control.value]).filter(Boolean);
        row.querySelector("summary").innerHTML = `<b>${esc(input("label").value || trUI("New leave type"))}
            <span class="lv-code">${esc(input("code").value)}</span></b>
            <span>${annual ? countLabel(annual, "day") + trUI("/year") : trUI("No annual quota")}</span>
            <span>${monthly ? countLabel(monthly, "day") + trUI("/month") : trUI("No monthly accrual")}</span>
            <span>${eligibility.join(", ") || trUI("All statuses")}</span><span>${esc(period || trUI("No carry or expiry rule"))}</span>
            <span>${approvers.join(" → ") || trUI("No approver")}${input("notify").checked ? trUI(" · HR informed") : ""}</span>`;
    };
    row.oninput = update;
    update();
    return row;
}

export function readType(row, original) {
    const control = name => row.querySelector(`[name="${name}"]`);
    const text = name => control(name).value.trim();
    const days = name => text(name) ? control(name).valueAsNumber : undefined;
    const codes = name => text(name).split(",").map(s => s.trim()).filter(Boolean);
    const flag = (name, old) => control(name).checked || (old === undefined ? undefined : false);
    const type = {...original, code: text("code"), label: text("label"),
        approval_route: [...row.querySelectorAll("select[name=route],select[name=step]")].map(e => e.value).filter(Boolean),
        allow_half_days: flag("half", original.allow_half_days), max_per_request: days("maximum"),
        proof_after_consecutive_days: days("proof"), lifetime_max: days("lifetime")};
    if (control("notify").checked) type.approval_route.push("hr_informed");
    const eligible = statuses(row, "eligible"), freezes = codes("freeze");
    type.eligibility = eligible.length ? {states: eligible} : undefined;
    type.quantum = text("annual") ? {annual_days: days("annual")} : undefined;
    type.accrual = text("monthly") || freezes.length || control("prorata").checked ?
        {per_month: days("monthly"), pro_rata: flag("prorata", original.accrual?.pro_rata),
            freezes_on: freezes.length ? freezes : undefined} : undefined;
    type.notice = text("multiplier") || text("notice") || control("exception").checked ?
        {multiplier: days("multiplier"), floor_days: days("notice"),
            short_notice_approvable: flag("exception", original.notice?.short_notice_approvable)} : undefined;
    type.backdating = text("backdate") ? {allowed_days: days("backdate"),
        for_types: days("backdate") ? [type.code] : []} : undefined;
    type.max_per_period = text("cap") ? {days: days("cap"), period: text("period")} : undefined;
    type.carry_forward = text("carry") ? {cap_days: days("carry")} : undefined;
    type.expiry = text("expiry") ? {months: days("expiry")} : undefined;
    type.clubbing = text("clubbing") != "never" || original.clubbing ?
        {mode: text("clubbing"), window: text("clubbing") == "exempt_first" ? text("window") : undefined} : undefined;
    type.combinable_with = text("combine") || original.combinable_with ? codes("combine") : undefined;
    type.requires_exhausted = text("exhaust") ? codes("exhaust") : undefined;
    return type;
}

const READINGS = {...WINDOWS,
    "2d_snl_only": trUI("Up to two days for short notice leave only"),
    "2d_foreseeable_4h_floor": trUI("Two days when foreseeable, four hours in emergencies"),
    "26w_as_written": trUI("26 weeks as written"), "12w_statutory": trUI("12 weeks"),
    exit_cap_covers_old_bucket: trUI("Include older balances in the exit cap"),
    exit_cap_new_bucket_only: trUI("Apply the exit cap to new balances only"),
    auto_deduct_with_confirm: trUI("Deduct after confirmation"), confirm_not_deduct: trUI("Confirm without a deduction")
};
export const readable = key => Object.hasOwn(READINGS, key) ? READINGS[key] :
    String(key).replaceAll("_", " ").replace(/\bhr\b/gi, "HR");

// Compare by code so reordering leave types never appears as a change of rules.
function _fields(record) {
    const rows = new Map();
    function add(key, value) {
        if (value == null) return;
        if (Array.isArray(value)) rows.set(key, value.map(readable).join(", ") || trUI("None"));
        else if (typeof value == "object") {
            for (const [field, nested] of Object.entries(value)) add(`${key} · ${readable(field)}`, nested);
        } else rows.set(key, typeof value == "boolean" ? value ? trUI("Yes") : trUI("No") : readable(value));
    }
    add(trUI("Effective date"), record.effective_from);
    const {leave_types, ...settings} = record.policy;
    add(trUI("Policy"), settings);
    for (const {code, ...fields} of leave_types) add(code, fields);
    for (const [name, value] of Object.entries(record.resolutions || {}))
        add(trUI`Resolution · ${readable(name)}`, value.choice || value);
    return rows;
}

export function compare(previous, current) {
    const a = _fields(previous), b = _fields(current);
    const keys = [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key));
    if (!keys.length) return `<p class="sm t2">${trUI("No changes to the policy or effective date.")}</p>`;
    return `<table class="lp-diff"><thead><tr><th>${trUI`${keys.length} change${englishSuffix(keys.length)}`}</th>
        <th>${trUI`Version ${esc(previous.version)}`}</th><th>${current.version ? trUI("Version ") + esc(current.version) : trUI("Draft")}</th>
        </tr></thead><tbody>${keys.map(key => `<tr><td>${esc(key)}</td><td>${esc(a.get(key) ?? "—")}</td>
            <td>${esc(b.get(key) ?? "—")}</td></tr>`).join("")}</tbody></table>`;
}

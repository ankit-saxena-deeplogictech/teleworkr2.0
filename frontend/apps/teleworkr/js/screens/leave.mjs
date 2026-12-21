/**
 * J3/J4 — My leave. The server owns eligibility, balances and deductions.
 * Only a checked request can be submitted, and changing any field invalidates it.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const STATUS = {draft: "Draft", pending: "Pending", approved: "Approved", declined: "Declined",
    rejected: "Rejected", cancelled: "Cancelled"};
const DURATION = {full: "Full day", am: "Morning", pm: "Afternoon"};
const TABS = [["balances", "Balances"], ["requests", "Requests"], ["calendar", "Team calendar"], ["request", "Request leave"]];
const {esc} = states;
const _days = n => `${Number(n).toLocaleString()} day${n == 1 ? "" : "s"}`;
const _date = iso => new Date(iso + "T00:00:00Z").toLocaleDateString(undefined, {timeZone: "UTC", dateStyle: "medium"});
const _today = () => {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString().slice(0, 10);
};

// Each visit owns its form draft. History and the team calendar do not depend
// on whether a policy covers the person today.
export async function render(root, item) {
    const request = item?.type == "command" && item.action == "leave";
    const date = request ? item.date : "";
    const state = {tab: request ? "request" : "balances", month: _today().slice(0, 7),
        form: {leave_type: "", from_date: date || "", to_date: date || "", duration: "full", reason: ""}};
    root.innerHTML = `<div class="page lv lv-self">
        <h2 class="disp">My leave</h2>
        <div class="tr-tabs">${TABS.map(([id, label]) =>
            `<button class="tr-tab" data-lv="tab" data-tab="${id}">${label}</button>`).join("")}
        </div>
        <div class="lv-view" id="lv-view"></div>
    </div>`;
    const host = root.querySelector("#lv-view");
    const tabs = root.querySelectorAll("[data-lv=tab]");
    for (const button of tabs) button.onclick = () => show(button.dataset.tab);
    await show(state.tab);

    async function show(tab) {
        if (!host.isConnected || state.saving) return;
        state.tab = tab;
        for (const button of tabs) {
            button.classList.toggle("on", tab == button.dataset.tab);
            button.setAttribute("aria-pressed", String(tab == button.dataset.tab));
        }
        const view = document.createElement("div");
        view.className = "lv-view";
        host.replaceChildren(view);
        view.innerHTML = states.loading({rows: 4});
        try {
            if (tab == "requests") return await _requests(view, show);
            if (tab == "calendar") return await _calendar(view, state, show);
            const {policy, version, employment_status, scope_mismatch} = await _rest("policy");
            if (!view.isConnected) return;
            if (policy !== null && !Array.isArray(policy?.leave_types))
                throw new Error("The published leave types could not be loaded.");
            const types = policy?.leave_types.filter(t => !t.eligibility?.states?.length ||
                t.eligibility.states.includes(employment_status)) || [];
            if (!types.length) {
                view.innerHTML = states.empty({
                    title: policy ? "No leave types are available for your employment status." :
                        "No published leave policy covers you yet.",
                    body: scope_mismatch ? "Ask HR to check your contract and employment status against the published policy." :
                        "Contact HR about eligibility. Your requests and team calendar are still available.",
                    actions: [{id: "retry", label: "Check again"}]});
                states.bind(view, {retry: () => show(tab)});
                return;
            }
            if (tab == "balances") return await _balances(view, state, types, version, show);
            _requestForm(view, state, types, show);
        } catch (err) {
            if (view.isConnected) _error(view, "Couldn’t load leave", err, () => show(tab));
        }
    }
}

async function _balances(view, state, types, version, show) {
    const balances = await Promise.allSettled(types.map(type => type.quantum || type.accrual ?
        _rest("balance", {leave_type: JSON.stringify(type.code)}) : null));
    if (!view.isConnected) return;
    view.innerHTML = `<div class="t2 sm">Available to request · ${esc(_date(_today()))}${version ? ` · Policy v${esc(version)}` : ""}</div>
        <div class="lv-cards">${types.map((type, i) => {
            const {value: balance, status} = balances[i];
            const limit = type.max_per_period;
            return `<section class="lv-card">
                <div class="lv-card-top"><span class="lv-code">${esc(type.code)}</span>
                    <b class="grow">${esc(type.label || type.code)}</b></div>
                ${status == "rejected" ? `<div data-balance-error="${i}"></div>` :
                    balance ? _balanceHTML(balance) : '<span class="sm t2">Eligibility based on policy rules</span>'}
                ${limit ? `<div class="sm t2">Limit of ${_days(limit.days)} per ${esc(limit.period || "quarter")}</div>` : ""}
                ${type.combinable_with?.length === 0 ? '<div class="sm t2">Cannot be combined with other leave types.</div>' : ""}
                <button class="btn sm" data-lv="new" data-code="${esc(type.code)}">Request ${esc(type.label || type.code)}</button>
            </section>`;
        }).join("")}</div>`;
    for (const host of view.querySelectorAll("[data-balance-error]"))
        _error(host, "Balance unavailable", balances[host.dataset.balanceError].reason, () => show("balances"));
    for (const button of view.querySelectorAll("[data-lv=new]")) button.onclick = () => {
        state.form.leave_type = button.dataset.code;
        show("request");
    };
}

function _balanceHTML(b) {
    return `<strong class="mono lv-avail">${_days(b.requestable ?? b.available)}</strong>
        <div class="sm t2">${esc(b.accrued)} accrued · ${esc(b.deducted)} deducted${b.opening ? ` · ${esc(b.opening)} opening` : ""}</div>
        ${b.reserved ? `<div class="sm t2">${_days(b.available)} in balance · ${_days(b.reserved)} reserved</div>` : ""}
        ${b.expiring?.length ? `<div class="lv-expiring">${b.expiring.map(entry =>
            `${_days(entry.days)} expiring ${esc(_date(entry.expires_on))}`).join(" · ")}</div>` : ""}`;
}

async function _requests(view, show) {
    const {requests} = await _rest("requests");
    if (!view.isConnected) return;
    view.innerHTML = requests.length ? requests.map(row => {
        const dates = row.from_date == row.to_date ? _date(row.from_date) : `${_date(row.from_date)} – ${_date(row.to_date)}`;
        const status = STATUS[row.status] || row.status;
        const when = row.decided_at ? new Date(row.decided_at*1000).toLocaleDateString(undefined, {dateStyle: "medium"}) : "";
        const by = row.decided_by_name && row.status != "cancelled" ? ` by ${row.decided_by_name}` : "";
        return `<div class="lv-card">
            <div class="lv-card-top">
                <span class="lv-code">${esc(row.leave_type)}</span>
                <b class="grow">${esc(dates)}${row.duration && row.duration != "full" ? ` · ${esc(DURATION[row.duration])}` : ""}</b>
                <span class="sm">${_days(row.days_deducted)}</span>
                <span class="lv-status s-${esc(row.status)}">${esc(status)}</span>
            </div>
            ${row.reason ? `<div class="sm t2">Reason · ${esc(row.reason)}</div>` : ""}
            ${row.status == "pending" ? `<div class="sm">Awaiting ${esc(row.next_approver || "approval")}</div>` : ""}
            ${by || when ? `<div class="sm">${esc(status + by)}${when ? ` · ${esc(when)}` : ""}</div>` : ""}
            ${row.decision_reason ? `<div class="sm">Decision · ${esc(row.decision_reason)}</div>` : ""}
            ${["pending","approved"].includes(row.status) ?
                `<button class="btn sm" data-lv="cancel" data-id="${esc(row.leave_request_id)}">Cancel request</button>` : ""}
        </div>`;
    }).join("") : '<div class="tr-empty">No requests yet. Your leave history will appear here.</div>';
    for (const button of view.querySelectorAll("[data-lv=cancel]")) button.onclick = async () => {
        button.disabled = true;
        const confirmed = await states.confirmDestructive({title: "Cancel this leave request?",
            body: "If this leave was approved, the deducted days will be returned to your balance.",
            cancelLabel: "Keep request", confirmLabel: "Cancel request"});
        if (!confirmed || !button.isConnected) {button.disabled = false; return;}
        try {
            await _rest("cancel", {leave_request_id: button.dataset.id});
            if (!button.isConnected) return;
            states.toast({message: "Request cancelled."});
            await show("requests");
        } catch (err) {
            if (button.isConnected) _error(view, "Couldn’t confirm cancellation", err, () => show("requests"));
        }
    };
}

function _requestForm(view, state, types, show) {
    const draft = state.form;
    view.innerHTML = `<form class="lv-card">
        <fieldset class="lv-editor">
            <div class="lv-fields">
                <label>Leave type<select class="inp" id="lv-type">${types.map(type =>
                    `<option value="${esc(type.code)}"${draft.leave_type == type.code ? " selected" : ""}>${esc(type.label || type.code)}</option>`).join("")}</select></label>
                <label>From<input class="inp" type="date" id="lv-from" value="${esc(draft.from_date)}" required></label>
                <label>To<input class="inp" type="date" id="lv-to" value="${esc(draft.to_date)}" required></label>
                <label>Duration<select class="inp" id="lv-duration">
                    <option value="full">Full days</option><option value="am">Morning only</option>
                    <option value="pm">Afternoon only</option></select></label>
            </div>
            <p class="sm t3" id="lv-duration-hint"></p>
            <label>Reason for your approver (optional)
                <textarea class="inp" id="lv-reason" rows="2" maxlength="4000">${esc(draft.reason)}</textarea></label>
            <button class="btn" data-lv="evaluate" type="submit">Check deduction</button>
        </fieldset>
        <div id="lv-preview" aria-live="polite"></div>
    </form>`;
    const form = view.querySelector("form"), fields = form.querySelector("fieldset");
    const type = form.querySelector("#lv-type"), duration = form.querySelector("#lv-duration");
    const from = form.querySelector("#lv-from"), to = form.querySelector("#lv-to"), reason = form.querySelector("#lv-reason");
    const check = form.querySelector("[data-lv=evaluate]"), preview = form.querySelector("#lv-preview");
    const values = () => ({leave_type: type.value, from_date: from.value, to_date: to.value,
        duration: duration.value, reason: reason.value});
    let revision = 0;
    function change(event) {
        revision++;
        preview.replaceChildren();
        check.disabled = false;
        if (event?.target == from && (!to.value || to.value == state.form.from_date)) to.value = from.value;
        to.min = from.value;
        const half = types[type.selectedIndex]?.allow_half_days === true;
        duration.disabled = !half || !from.value || from.value != to.value;
        if (duration.disabled) duration.value = "full";
        form.querySelector("#lv-duration-hint").textContent = half ?
            "Choose a single date to request a morning or afternoon." : "This leave type covers full days only.";
        state.form = values();
    }
    duration.value = draft.duration;
    change();
    form.oninput = form.onchange = change;
    form.onsubmit = async event => {
        event.preventDefault();
        if (check.disabled || state.saving) return;
        const ticket = ++revision, snapshot = values();
        const current = () => form.isConnected && revision == ticket &&
            JSON.stringify(snapshot) == JSON.stringify(values());
        check.disabled = true;
        preview.innerHTML = states.loading({rows: 2});
        try {
            const result = await _rest("evaluate", snapshot);
            if (!current()) return;
            preview.innerHTML = _previewHTML(result);
            const submit = preview.querySelector("[data-lv=submit]");
            if (submit) submit.onclick = async () => {
                if (!current() || state.saving || !submit.isConnected) return;
                fields.disabled = submit.disabled = state.saving = true;
                submit.textContent = "Submitting…";
                try {
                    const {request} = await _rest("request", {...snapshot, reason: snapshot.reason.trim(),
                        policy_version_id: result.policy_version_id, days_deducted: result.days_deducted});
                    if (!form.isConnected) return;
                    states.toast({message: `${request.leave_type} request submitted.`});
                    state.form = {leave_type: "", from_date: "", to_date: "", duration: "full", reason: ""};
                    state.saving = false;
                    await show("requests");
                } catch (err) {
                    if (form.isConnected) _error(preview, "Couldn’t confirm submission", err, () => form.requestSubmit(),
                        "Check Requests before trying again. Your draft is still here.");
                } finally {fields.disabled = state.saving = false;}
            };
        } catch (err) {
            if (current()) _error(preview, "Couldn’t check your deduction", err, () => form.requestSubmit());
        } finally {
            if (revision == ticket) check.disabled = false;
        }
    };
}

function _previewHTML(p) {
    const route = {manager: "Manager", manager_or_hr: "Manager or HR", hr: "HR", hr_informed: "HR informed",
        management_review: "Management review"};
    const arithmetic = p.working_days || p.clubbed_days ? `<p class="sm">
        ${esc(p.working_days)} working day${p.working_days == 1 ? "" : "s"}${p.clubbed_days ? ` + ${_days(p.clubbed_days)} under the clubbing rule` : ""}
        · <b>${_days(p.days_deducted)} to deduct</b></p>` : "";
    return `<div class="lv-preview ${p.allowed ? "ok" : "no"}">
        <b>${p.allowed ? "Leave calculation" : "This request is outside your policy"}</b>
        ${arithmetic}
        ${p.allowed && p.balance_available != null ? `<p class="sm">${_days(p.balance_available)} available ·
            ${_days(p.balance_available - p.days_deducted)} remaining after approval</p>` : ""}
        ${!p.allowed ? `<p class="sm">${esc(p.reason || "This request is not allowed.")} ${esc(p.route)}</p>` : ""}
        ${(p.warnings || []).map(w => `<p class="lv-expiring">${esc(w.reason || w)}</p>`).join("")}
        ${p.proof_required ? `<p class="sm">${esc(p.proof_required)}</p>` : ""}
        ${p.approval_route?.length ? `<p class="sm">Approval · ${p.approval_route.map(step =>
            esc(route[step] || step)).join(" → ")}</p>` : ""}
        ${p.steps?.length ? `<details class="sm"><summary>Policy checks</summary>
            ${p.steps.map(step => `<p>${esc(step.reason)}</p>`).join("")}</details>` : ""}
        ${p.allowed ? '<button class="btn pri" type="button" data-lv="submit">Submit request</button>' : ""}
    </div>`;
}

async function _calendar(view, state, show) {
    const first = new Date(state.month + "-01T00:00:00Z");
    const date = day => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), day)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    const {entries} = await _rest("team_calendar", {from_date: date(1), to_date: date(last)});
    if (!view.isConnected) return;
    const heading = first.toLocaleDateString(undefined, {month: "long", year: "numeric", timeZone: "UTC"});
    const today = _today();
    const days = Array.from({length: last}, (_, index) => {
        const iso = date(index + 1);
        const away = entries.filter(row => row.from_date <= iso && row.to_date >= iso);
        return `<div class="lv-day" data-date="${iso}" ${iso == today ? 'aria-current="date"' : ""}>
            <time datetime="${iso}">${index + 1}</time>
            ${away.map(row => `<div class="lv-away${row.is_mine ? " mine" : ""}">${row.is_mine ? "You" : esc(row.display_name)}${
                row.duration == "am" || row.duration == "pm" ? ` · ${row.duration.toUpperCase()}` : ""}</div>`).join("")}
        </div>`;
    });
    view.innerHTML = `<section class="lv-card">
        <div class="lv-card-top">
            <h3 class="grow">${esc(heading)}</h3>
            <button class="btn sm" data-month="-1" aria-label="Previous month">‹</button>
            <button class="btn sm" data-month="0">This month</button>
            <button class="btn sm" data-month="1" aria-label="Next month">›</button>
        </div>
        <p class="sm t2">${entries.length ? "Approved time off for you and your team." : "No approved team leave this month."}</p>
        <div class="lv-month-wrap"><div class="lv-month">
            ${["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(label => `<b class="sm t2">${label}</b>`).join("")}
            ${(first.getUTCDay()+6)%7 ? `<div style="grid-column: span ${(first.getUTCDay()+6)%7}"></div>` : ""}
            ${days.join("")}
        </div></div>
    </section>`;
    for (const button of view.querySelectorAll("[data-month]")) button.onclick = () => {
        const offset = Number(button.dataset.month);
        first.setUTCMonth(first.getUTCMonth() + offset);
        state.month = (offset ? first.toISOString() : today).slice(0, 7);
        show("calendar");
    };
}

function _error(view, title, err, retry, safe) {
    const actions = [{id: "retry", label: "Retry"}];
    view.innerHTML = err.denied ? states.denied({title: "Leave access unavailable", who_can: err.message, actions}) :
        states.error({title, what: err.message, safe, actions});
    states.bind(view, {retry});
}

async function _rest(op, extra={}) {
    const post = ["evaluate", "request", "cancel"].includes(op);
    const id = session.get(APP_CONSTANTS.USERID)?.toString(), org = session.get(APP_CONSTANTS.USERORG)?.toString();
    if (!id || !org) throw Object.assign(new Error("Sign in again to view your leave."), {denied: true});
    let response;
    try {
        response = await apiman.rest({url: APP_CONSTANTS.API_PATH + (post ? "/leavepost" : "/leave"),
            type: post ? "POST" : "GET", req: {op, id, org, ...extra}, sendToken: true,
            sendErrResp: true, timeout: 20000});
    } catch (err) {LOG.error(`Leave operation ${op} failed.`);}
    if (!response?.result) {
        const status = response?.respErr?.status;
        const denied = Boolean(response?.decision) || status == 401 || status == 403;
        const reason = status == 401 ? "Sign in again to view your leave." :
            response?.reason || (denied ? "Ask your administrator to check your leave permissions." :
            "Couldn’t reach the leave service. Check your connection and retry.");
        throw Object.assign(new Error(reason), {denied});
    }
    return response;
}

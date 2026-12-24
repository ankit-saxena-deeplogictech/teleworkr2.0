/**
 * J3/J4 — My leave. The server owns eligibility, balances and deductions.
 * Only a checked request can be submitted, and changing any field invalidates it.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const STATUS = {draft: trUI("Draft"), pending: trUI("Pending"), approved: trUI("Approved"), declined: trUI("Declined"),
    rejected: trUI("Rejected"), cancelled: trUI("Cancelled")};
const DURATION = {full: trUI("Full day"), am: trUI("Morning"), pm: trUI("Afternoon")};
const TABS = [["balances", trUI("Balances")], ["requests", trUI("Requests")], ["calendar", trUI("Team calendar")], ["request", trUI("Request leave")]];
const {esc} = states;
const _days = n => trUI`${Number(n).toLocaleString(uiLanguage)} day${englishSuffix(n)}`;
const _date = iso => new Date(iso + "T00:00:00Z").toLocaleDateString(uiLanguage, {timeZone: "UTC", dateStyle: "medium"});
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
        <h2 class="disp">${trUI("My leave")}</h2>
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
                throw new Error(trUI("The published leave types could not be loaded."));
            const types = policy?.leave_types.filter(t => !t.eligibility?.states?.length ||
                t.eligibility.states.includes(employment_status)) || [];
            if (!types.length) {
                view.innerHTML = states.empty({
                    title: policy ? trUI("No leave types are available for your employment status.") :
                        trUI("No published leave policy covers you yet."),
                    body: scope_mismatch ? trUI("Ask HR to check your contract and employment status against the published policy.") :
                        trUI("Contact HR about eligibility. Your requests and team calendar are still available."),
                    actions: [{id: "retry", label: trUI("Check again")}]});
                states.bind(view, {retry: () => show(tab)});
                return;
            }
            if (tab == "balances") return await _balances(view, state, types, version, show);
            _requestForm(view, state, types, show);
        } catch (err) {
            if (view.isConnected) _error(view, trUI("Couldn’t load leave"), err, () => show(tab));
        }
    }
}

async function _balances(view, state, types, version, show) {
    const balances = await Promise.allSettled(types.map(type => type.quantum || type.accrual ?
        _rest("balance", {leave_type: JSON.stringify(type.code)}) : null));
    if (!view.isConnected) return;
    view.innerHTML = `<div class="t2 sm">${trUI`Available to request · ${esc(_date(_today()))}${version ? trUI` · Policy v${esc(version)}` : ""}`}</div>
        <div class="lv-cards">${types.map((type, i) => {
            const {value: balance, status} = balances[i];
            const limit = type.max_per_period;
            return `<section class="lv-card">
                <div class="lv-card-top"><span class="lv-code">${esc(type.code)}</span>
                    <b class="grow">${esc(type.label || type.code)}</b></div>
                ${status == "rejected" ? `<div data-balance-error="${i}"></div>` :
                    balance ? _balanceHTML(balance) : `<span class="sm t2">${trUI("Eligibility based on policy rules")}</span>`}
                ${limit ? `<div class="sm t2">${trUI`Limit of ${_days(limit.days)} per ${esc(limit.period || "quarter")}`}</div>` : ""}
                ${type.combinable_with?.length === 0 ? `<div class="sm t2">${trUI("Cannot be combined with other leave types.")}</div>` : ""}
                <button class="btn sm" data-lv="new" data-code="${esc(type.code)}">${trUI`Request ${esc(type.label || type.code)}`}</button>
            </section>`;
        }).join("")}</div>`;
    for (const host of view.querySelectorAll("[data-balance-error]"))
        _error(host, trUI("Balance unavailable"), balances[host.dataset.balanceError].reason, () => show("balances"));
    for (const button of view.querySelectorAll("[data-lv=new]")) button.onclick = () => {
        state.form.leave_type = button.dataset.code;
        show("request");
    };
}

function _balanceHTML(b) {
    return `<strong class="mono lv-avail">${_days(b.requestable ?? b.available)}</strong>
        <div class="sm t2">${trUI`${esc(b.accrued)} accrued · ${esc(b.deducted)} deducted${b.opening ? trUI` · ${esc(b.opening)} opening` : ""}`}</div>
        ${b.reserved ? `<div class="sm t2">${trUI`${_days(b.available)} in balance · ${_days(b.reserved)} reserved`}</div>` : ""}
        ${b.expiring?.length ? `<div class="lv-expiring">${b.expiring.map(entry =>
            trUI`${_days(entry.days)} expiring ${esc(_date(entry.expires_on))}`).join(" · ")}</div>` : ""}`;
}

async function _requests(view, show) {
    let {requests} = await _rest("requests");
    if (!view.isConnected) return;
    _renderRequests(view, show, requests);

    // Watch only an open history with pending requests. Keep the last good
    // response on a transient error and never replace an active cancellation.
    async function refresh() {
        if (!view.isConnected) return;
        if (!document.hidden && !view.querySelector("[data-lv=cancel]:disabled")) {
            try {
                const updated = await _rest("requests");
                if (!view.isConnected) return;
                if (Array.isArray(updated.requests) && JSON.stringify(updated.requests) != JSON.stringify(requests)
                        && !view.querySelector("[data-lv=cancel]:disabled")) {
                    requests = updated.requests;
                    _renderRequests(view, show, requests);
                }
            } catch (err) {LOG.error(`Leave history refresh failed: ${err}`);}
        }
        if (requests.some(row => row.status == "pending")) setTimeout(refresh, 10000);
    }
    if (requests.some(row => row.status == "pending")) setTimeout(refresh, 10000);
}

function _renderRequests(view, show, requests) {
    view.innerHTML = requests.length ? requests.map(row => {
        const dates = row.from_date == row.to_date ? _date(row.from_date) : `${_date(row.from_date)} – ${_date(row.to_date)}`;
        const status = STATUS[row.status] || row.status;
        const when = row.decided_at ? new Date(row.decided_at*1000).toLocaleDateString(uiLanguage, {dateStyle: "medium"}) : "";
        const by = row.decided_by_name && row.status != "cancelled" ? trUI` by ${row.decided_by_name}` : "";
        return `<div class="lv-card">
            <div class="lv-card-top">
                <span class="lv-code">${esc(row.leave_type)}</span>
                <b class="grow">${esc(dates)}${row.duration && row.duration != "full" ? ` · ${esc(DURATION[row.duration])}` : ""}</b>
                <span class="sm">${_days(row.days_deducted)}</span>
                <span class="lv-status s-${esc(row.status)}">${esc(statusLabel(status))}</span>
            </div>
            ${row.reason ? `<div class="sm t2">${trUI`Reason · ${esc(row.reason)}`}</div>` : ""}
            ${row.status == "pending" ? `<div class="sm">${trUI`Awaiting ${esc(trUI(row.next_approver || "approval"))}`}</div>` : ""}
            ${by || when ? `<div class="sm">${esc(status + by)}${when ? ` · ${esc(when)}` : ""}</div>` : ""}
            ${row.decision_reason ? `<div class="sm">${trUI`Decision · ${esc(row.decision_reason)}`}</div>` : ""}
            ${["pending","approved"].includes(row.status) ?
                `<button class="btn sm" data-lv="cancel" data-id="${esc(row.leave_request_id)}">${trUI("Cancel request")}</button>` : ""}
        </div>`;
    }).join("") : `<div class="tr-empty">${trUI("No requests yet. Your leave history will appear here.")}</div>`;
    for (const button of view.querySelectorAll("[data-lv=cancel]")) button.onclick = async () => {
        button.disabled = true;
        const confirmed = await states.confirmDestructive({title: trUI("Cancel this leave request?"),
            body: trUI("If this leave was approved, the deducted days will be returned to your balance."),
            cancelLabel: trUI("Keep request"), confirmLabel: trUI("Cancel request")});
        if (!confirmed || !button.isConnected) {button.disabled = false; return;}
        try {
            await _rest("cancel", {leave_request_id: button.dataset.id});
            if (!button.isConnected) return;
            states.toast({message: trUI("Request cancelled.")});
            await show("requests");
        } catch (err) {
            if (button.isConnected) _error(view, trUI("Couldn’t confirm cancellation"), err, () => show("requests"));
        }
    };
}

function _requestForm(view, state, types, show) {
    const draft = state.form;
    view.innerHTML = `<form class="lv-card">
        <fieldset class="lv-editor">
            <div class="lv-fields">
                <label>${trUI("Leave type")}<select class="inp" aria-required="true" id="lv-type">${types.map(type =>
                    `<option value="${esc(type.code)}"${draft.leave_type == type.code ? " selected" : ""}>${esc(type.label || type.code)}</option>`).join("")}</select></label>
                <label>${trUI("From")}<input class="inp" type="date" id="lv-from" value="${esc(draft.from_date)}" required></label>
                <label>${trUI("To")}<input class="inp" type="date" id="lv-to" value="${esc(draft.to_date)}" required></label>
                <label>${trUI("Duration")}<select class="inp" aria-required="true" id="lv-duration">
                    <option value="full">${trUI("Full days")}</option><option value="am">${trUI("Morning only")}</option>
                    <option value="pm">${trUI("Afternoon only")}</option></select></label>
            </div>
            <p class="sm t3" id="lv-duration-hint"></p>
            <label>${trUI("Reason for your approver")}
                <textarea class="inp" data-optional id="lv-reason" rows="2" maxlength="4000">${esc(draft.reason)}</textarea></label>
            <button class="btn" data-lv="evaluate" type="submit">${trUI("Check deduction")}</button>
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
            trUI("Choose a single date to request a morning or afternoon.") : trUI("This leave type covers full days only.");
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
                submit.textContent = trUI("Submitting…");
                try {
                    const {request} = await _rest("request", {...snapshot, reason: snapshot.reason.trim(),
                        policy_version_id: result.policy_version_id, days_deducted: result.days_deducted});
                    if (!form.isConnected) return;
                    states.toast({message: trUI`${request.leave_type} request submitted.`});
                    state.form = {leave_type: "", from_date: "", to_date: "", duration: "full", reason: ""};
                    state.saving = false;
                    await show("requests");
                } catch (err) {
                    if (form.isConnected) _error(preview, trUI("Couldn’t confirm submission"), err, () => form.requestSubmit(),
                        trUI("Check Requests before trying again. Your draft is still here."));
                } finally {fields.disabled = state.saving = false;}
            };
        } catch (err) {
            if (current()) _error(preview, trUI("Couldn’t check your deduction"), err, () => form.requestSubmit());
        } finally {
            if (revision == ticket) check.disabled = false;
        }
    };
}

function _previewHTML(p) {
    const route = {manager: trUI("Manager"), manager_or_hr: trUI("Manager or HR"), hr: "HR", hr_informed: trUI("HR informed"),
        management_review: trUI("Management review")};
    const clubbing = {always: trUI("Always count"), never: trUI("Never count"), exempt_first: trUI("Exempt first, then count")};
    const arithmetic = p.working_days || p.clubbed_days ? `<p class="sm">
        ${trUI`${esc(p.working_days)} working day${englishSuffix(p.working_days)}${p.clubbed_days ? trUI` + ${_days(p.clubbed_days)} under the clubbing rule` : ""}
        ·`} <b>${trUI`${_days(p.days_deducted)} to deduct`}</b></p>` : "";
    return `<div class="lv-preview ${p.allowed ? "ok" : "no"}">
        <b>${p.allowed ? trUI("Leave calculation") : trUI("This request is outside your policy")}</b>
        ${arithmetic}
        ${p.non_working_days ? `<p class="sm">${trUI("Weekends and holidays")} · ${esc(clubbing[p.clubbing_mode])}
            · ${_days(p.non_working_days)} · ${trUI("Counted")} ${_days(p.clubbed_days)}</p>` : ""}
        ${p.holidays?.length ? `<p class="sm">${trUI("Public holiday")} · ${p.holidays.map(_date).join(", ")}</p>` : ""}
        ${p.allowed && p.balance_available != null ? `<p class="sm">${trUI`${_days(p.balance_available)} available ·
            ${_days(p.balance_available - p.days_deducted)} remaining after approval`}</p>` : ""}
        ${!p.allowed ? `<p class="sm">${esc(p.reason || trUI("This request is not allowed."))} ${esc(p.route || trUI("Review the dates or leave type, or contact HR for help."))}</p>` : ""}
        ${(p.warnings || []).map(w => `<p class="lv-expiring">${esc(w.reason || w)}</p>`).join("")}
        ${p.proof_required ? `<p class="sm">${esc(p.proof_required)}</p>` : ""}
        ${p.approval_route?.length ? `<p class="sm">${trUI`Approval · ${p.approval_route.map(step =>
            esc(route[step] || step)).join(" → ")}`}</p>` : ""}
        ${p.steps?.length ? `<details class="sm"><summary>${trUI("Policy checks")}</summary>
            ${p.steps.map(step => `<p>${esc(step.reason)}</p>`).join("")}</details>` : ""}
        ${p.allowed ? `<button class="btn pri" type="button" data-lv="submit">${trUI("Submit request")}</button>` : ""}
    </div>`;
}

async function _calendar(view, state, show) {
    const first = new Date(state.month + "-01T00:00:00Z");
    const date = day => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), day)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    const {entries} = await _rest("team_calendar", {from_date: date(1), to_date: date(last)});
    if (!view.isConnected) return;
    const heading = first.toLocaleDateString(uiLanguage, {month: "long", year: "numeric", timeZone: "UTC"});
    const today = _today();
    const days = Array.from({length: last}, (_, index) => {
        const iso = date(index + 1);
        const away = entries.filter(row => row.from_date <= iso && row.to_date >= iso);
        return `<div class="lv-day" data-date="${iso}" ${iso == today ? 'aria-current="date"' : ""}>
            <time datetime="${iso}">${index + 1}</time>
            ${away.map(row => `<div class="lv-away${row.is_mine ? " mine" : ""}">${row.is_mine ? trUI("You") : esc(row.display_name)}${
                row.duration == "am" || row.duration == "pm" ? ` · ${row.duration.toUpperCase()}` : ""}</div>`).join("")}
        </div>`;
    });
    view.innerHTML = `<section class="lv-card">
        <div class="lv-card-top">
            <h3 class="grow">${esc(heading)}</h3>
            <button class="btn sm" data-month="-1" aria-label="${trUI("Previous month")}">‹</button>
            <button class="btn sm" data-month="0">${trUI("This month")}</button>
            <button class="btn sm" data-month="1" aria-label="${trUI("Next month")}">›</button>
        </div>
        <p class="sm t2">${entries.length ? trUI("Approved time off for you and your team.") : trUI("No approved team leave this month.")}</p>
        <div class="lv-month-wrap"><div class="lv-month">
            ${[trUI("Mon"),trUI("Tue"),trUI("Wed"),trUI("Thu"),trUI("Fri"),trUI("Sat"),trUI("Sun")].map(label => `<b class="sm t2">${label}</b>`).join("")}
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
    const actions = [{id: "retry", label: trUI("Retry")}];
    view.innerHTML = err.denied ? states.denied({title: trUI("Leave access unavailable"), who_can: err.message, actions}) :
        states.error({title, what: err.message, safe, actions});
    states.bind(view, {retry});
}

async function _rest(op, extra={}) {
    const post = ["evaluate", "request", "cancel"].includes(op);
    const id = session.get(APP_CONSTANTS.USERID)?.toString(), org = session.get(APP_CONSTANTS.USERORG)?.toString();
    if (!id || !org) throw Object.assign(new Error(trUI("Sign in again to view your leave.")), {denied: true});
    let response;
    try {
        response = await apiman.rest({url: APP_CONSTANTS.API_PATH + (post ? "/leavepost" : "/leave"),
            type: post ? "POST" : "GET", req: {op, id, org, ...extra}, sendToken: true,
            sendErrResp: true, timeout: 20000});
    } catch (err) {LOG.error(`Leave operation ${op} failed.`);}
    if (!response?.result) {
        const status = response?.respErr?.status;
        const denied = Boolean(response?.decision) || status == 401 || status == 403;
        const reason = status == 401 ? trUI("Sign in again to view your leave.") :
            response?.reason || (denied ? trUI("Ask your administrator to check your leave permissions.") :
            trUI("Couldn’t reach the leave service. Check your connection and retry."));
        throw Object.assign(new Error(reason), {denied});
    }
    return response;
}

/**
 * J7 — preview, execute and reverse leave runs.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {userZone} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {session} from "/framework/js/session.mjs";
import {apiman} from "../apiclient.mjs";
import {states} from "../states.mjs";
import {localDate} from "../../components/omni-bar/commands.mjs";

const {esc} = states;
const KINDS = {
    accrual: {label: trUI("Monthly accrual"), schedule: trUI("Monthly"), scope: trUI("Employees eligible for leave credits"),
        hint: trUI("Post missing leave credits through the selected month."),
        reverse: trUI("Remove this batch of credits. A later accrual run can post them again.")},
    comp_off_expiry: {label: trUI("Comp-off expiry"), schedule: trUI("Daily"), scope: trUI("Employees with expiring comp-off credits"),
        hint: trUI("Expire unused comp-off credits due by the selected date."),
        reverse: trUI("Restore the comp-off credits that expired in this batch.")},
    lapse: {label: trUI("Year-end carry-forward and lapse"), schedule: trUI("Year end"), scope: trUI("Employees with leave balances"),
        hint: trUI("Apply carry limits and deduct days that expire at year end."),
        reverse: trUI("Restore the expired days with compensating leave entries.")},
    absence_sweep: {label: trUI("Unauthorized absence detection"), schedule: trUI("Daily"), scope: trUI("Employees with scheduled workdays"),
        hint: trUI("Flag two or more consecutive working days without a clock-in or active leave request for HR review."),
        reverse: trUI("Mark this sweep as reversed in the history. Leave balances are unaffected.")},
    attendance_review: {label: trUI("Quarterly attendance review"), schedule: trUI("Quarterly"), scope: trUI("Employees at quarter end"),
        hint: trUI("Review working days, attendance, leave and absences for each employee."),
        reverse: trUI("Mark this attendance review as reversed in the history. Leave balances are unaffected.")}
};

export async function render(root) {
    root.innerHTML = `<div class="page lv">
        <h2>${trUI("Scheduled runs")}</h2>
        <div class="lv-card"><div class="pe-review" data-schedule></div></div>
        <form class="lv-card">
            <div class="row wrap" style="align-items:flex-end">
                <label class="col sm t2">${trUI("Run type")}
                    <select class="inp" name="kind" aria-required="true">${Object.entries(KINDS).map(([kind, item]) =>
                        `<option value="${kind}">${esc(item.label)}</option>`).join("")}</select>
                </label>
                <div class="row wrap" data-period></div>
                <button class="btn pri" type="submit">${trUI("Preview run")}</button>
            </div>
            <div class="sm t2" data-hint></div>
        </form>
        <div data-preview aria-live="polite" hidden></div>
        <div class="row"><h3>${trUI("Run history")}</h3><button class="btn push" data-refresh>${trUI("Refresh")}</button></div>
        <div class="lv-view" data-history></div>
    </div>`;
    const page = root.querySelector(".page"), form = page.querySelector("form");
    const schedule = page.querySelector("[data-schedule]");
    const preview = page.querySelector("[data-preview]"), history = page.querySelector("[data-history]");
    const roster = _call("roster").catch(() => null);
    const names = new Map();
    let runs;

    function showSchedule() {
        schedule.innerHTML = `<table class="sm" aria-label="${trUI("Scheduled leave jobs")}">
            <thead><tr><th>${trUI("Job")}</th><th>${trUI("Schedule")}</th><th>${trUI("Execution scope")}</th><th>${trUI("Latest period")}</th><th>${trUI("Status")}</th></tr></thead>
            <tbody>${Object.entries(KINDS).map(([kind, job]) => {
                const last = runs?.find(run => run.kind == kind);
                const selected = kind == form.elements.kind.value;
                return `<tr>
                    <td><button class="btn sm${selected ? " pri" : ""}" aria-pressed="${selected}" data-job="${kind}">${esc(job.label)}</button></td>
                    <td>${esc(job.schedule)}</td><td>${esc(job.scope)}${last ? trUI` · ${esc(last.scope_count)} checked` : ""}</td>
                    <td>${last ? esc(_period(last)) : "—"}</td>
                    <td>${last ? _status(last) : runs ? trUI("Not run yet") : "—"}</td>
                </tr>`;
            }).join("")}</tbody>
        </table>`;
    }

    function showPeriod() {
        const kind = form.elements.kind.value;
        const today = localDate();
        const lastQuarter = new Date(localDate()+"T00:00:00Z");
        lastQuarter.setUTCMonth(lastQuarter.getUTCMonth() - 3, 1);
        const quarter = `${lastQuarter.getUTCFullYear()}-Q${Math.floor(lastQuarter.getUTCMonth() / 3) + 1}`;
        const fields = {
            accrual: `<label class="col sm t2">${trUI("Through month")}
                <input class="inp" name="period" type="month" required value="${today.slice(0, 7)}"
                    pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="YYYY-MM"></label>`,
            comp_off_expiry: `<label class="col sm t2">${trUI("Expiry date")}<input class="inp" name="period" type="date" required value="${today}"></label>`,
            lapse: `<label class="col sm t2">${trUI("Year-end date")}<input class="inp" name="period" type="date" required></label>`,
            absence_sweep: `<label class="col sm t2">${trUI("From")}<input class="inp" name="period" type="date" required value="${localDate(-7)}"></label>
                <label class="col sm t2">${trUI("Through")}<input class="inp" name="to_date" type="date" required value="${localDate(-1)}"></label>`,
            attendance_review: `<label class="col sm t2">${trUI("Quarter (YYYY-Q1 to YYYY-Q4)")}
                <input class="inp" name="period" required pattern="[0-9]{4}-Q[1-4]" value="${quarter}" title="${trUI("Use a year and quarter such as 2026-Q1")}"></label>`
        };
        form.querySelector("[data-period]").innerHTML = fields[kind];
        form.querySelector("[data-hint]").textContent = KINDS[kind].hint;
        showSchedule();
    }

    function clearPreview() {
        preview.hidden = true;
        preview.replaceChildren();
    }

    // Keep the selected period and its preview together until the request finishes.
    async function busy(action) {
        if (page.hasAttribute("aria-busy")) return;
        page.setAttribute("aria-busy", "true");
        for (const control of page.querySelectorAll("button, input, select")) control.disabled = true;
        try {await action();}
        finally {
            page.removeAttribute("aria-busy");
            for (const control of page.querySelectorAll("button, input, select")) control.disabled = false;
        }
    }

    async function loadHistory() {
        history.innerHTML = states.loading({rows: 3});
        try {
            const [result, people] = await Promise.all([_call("list"), roster]);
            for (const person of people?.roster || []) names.set(person.person_id, person.display_name);
            runs = result.runs.map(run => ({...run,
                detail: typeof run.detail == "string" ? JSON.parse(run.detail) : run.detail || {}}));
            showSchedule();
            history.innerHTML = runs.map((run, index) => _historyCard(run, index, names)).join("") ||
                `<div class="tr-empty">${trUI("No runs recorded yet.")}</div>`;
            // A monthly run can contain many entries per person. Only draw rows for opened batches.
            for (const details of history.querySelectorAll("[data-details]")) {
                const run = runs[details.dataset.details];
                details.addEventListener("toggle", () => {
                    details.insertAdjacentHTML("beforeend", _impact(run, names));
                }, {once: true});
            }
            for (const button of history.querySelectorAll("[data-reverse]")) {
                const run = runs[button.dataset.reverse];
                button.addEventListener("click", () => busy(() => changeRun("reverse", {run_id: run.run_id}, {
                    title: trUI`Reverse ${KINDS[run.kind].label} for ${_period(run)}?`,
                    body: KINDS[run.kind].reverse, collateral: [_count(run), trUI`Batch ${run.batch_id}`],
                    danger: true, confirmLabel: trUI("Reverse run")
                })));
            }
        } catch (err) {
            runs = null;
            showSchedule();
            history.innerHTML = states.error({title: trUI("Couldn’t load run history"), what: err.message});
            states.bind(history, {retry: refresh});
        }
    }

    async function changeRun(op, params, confirmation) {
        if (!await states.confirmAction(confirmation) || !page.isConnected) return;
        clearPreview();
        try {
            const result = await _call(op, params);
            states.toast({message: op == "execute" ? trUI`Run completed. ${_count(result)}.` : trUI("Run reversed.")});
        } catch (err) {
            states.toast({message: trUI`${err.message} Check the run history before retrying.`, ms: 8000});
        }
        await loadHistory();
    }

    async function showPreview(params) {
        preview.hidden = false;
        preview.innerHTML = states.loading({rows: 2});
        try {
            const run = await _call("preview", params);
            const summary = _summary(run);
            const duplicate = runs?.some(previous => previous.status == "executed" &&
                previous.kind == run.kind && _period(previous) == _period(run));
            if (!duplicate && !run.preview_id) throw new Error(trUI("The preview is incomplete. Preview the run again."));
            const validity = run.expires_at ? trUI`Preview expires at ${new Date(run.expires_at * 1000).toLocaleTimeString(uiLanguage, {timeZone: userZone()})}.` : "";
            preview.innerHTML = `<div class="lv-card">
                <h3>${trUI`${esc(KINDS[run.kind].label)} preview · ${esc(_period(run))}`}</h3>
                <div>${esc(summary)}</div>
                ${_impact(run, names)}
                ${duplicate ? `<div class="lv-expiring">${trUI("This period has already run. Reverse the previous run before repeating it.")}</div>` :
                    `<div class="row wrap"><button class="btn pri" data-execute>${trUI("Execute run")}</button>
                        <span class="sm t2">${trUI`${esc(validity)} Changes to the impact require a fresh preview.`}</span></div>`}
            </div>`;
            preview.querySelector("[data-execute]")?.addEventListener("click", () => busy(() =>
                changeRun("execute", {...params, preview_id: run.preview_id}, {
                    title: trUI`Execute ${KINDS[run.kind].label} for ${_period(run)}?`,
                    body: summary, danger: ["lapse", "comp_off_expiry"].includes(run.kind), confirmLabel: trUI("Execute run")
                })));
        } catch (err) {
            preview.innerHTML = states.error({title: trUI("Couldn’t preview the run"), what: err.message, actions: []});
        }
    }

    function refresh() {
        clearPreview();
        return busy(loadHistory);
    }

    showPeriod();
    schedule.addEventListener("click", event => {
        const button = event.target.closest("[data-job]");
        if (!button) return;
        form.elements.kind.value = button.dataset.job;
        clearPreview();
        showPeriod();
        form.elements.period.focus();
    });
    form.elements.kind.addEventListener("change", showPeriod);
    form.addEventListener("input", clearPreview);
    form.addEventListener("change", clearPreview);
    form.addEventListener("submit", event => {
        event.preventDefault();
        const params = Object.fromEntries(new FormData(form));
        if (params.to_date && params.to_date < params.period) {
            states.toast({message: trUI("Choose an end date on or after the start date.")});
            return;
        }
        busy(() => showPreview(params));
    });
    page.querySelector("[data-refresh]").addEventListener("click", refresh);
    await busy(loadHistory);
}

function _period(run) {
    const end = run.to_date || run.detail?.to_date;
    return end && end != run.period ? `${run.period} – ${end}` : run.period;
}

const _days = days => `${days.toLocaleString(uiLanguage)} ${Math.abs(days) == 1 ? trUI("day") : trUI("days")}`;
const _status = run => `<span class="lv-status ${run.status == "executed" ? "s-approved" : "s-cancelled"}">${esc(statusLabel(run.status))}</span>`;

function _count(run) {
    if (run.kind == "absence_sweep") return trUI`${run.affected_count} flagged for review`;
    if (run.kind == "attendance_review") return trUI`${run.affected_count} reviewed`;
    return trUI`${run.affected_count} ledger ${run.affected_count == 1 ? trUI("entry") : trUI("entries")}`;
}

function _summary(run) {
    if (["absence_sweep", "attendance_review"].includes(run.kind))
        return trUI`${run.scope_count} in scope · ${_count(run)}. Leave balances are unaffected.`;
    const rows = run.detail.rows || run.detail.lapses;
    const people = new Set(rows.map(row => row.person_id)).size;
    const days = Math.abs(rows.reduce((total, row) => total + Number(row.days), 0));
    return trUI`${people} of ${run.scope_count} affected · ${_days(days)} ${run.kind == "accrual" ? trUI("credited") : trUI("expiring")} · ${_count(run)}`;
}

function _table(title, headers, rows) {
    return `<div class="pe-review"><table class="sm" aria-label="${esc(title)}">
        <thead><tr>${headers.map(label => `<th>${esc(label)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(row => `<tr>${row.map(value => `<td>${esc(value)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>`;
}

function _impact(run, names) {
    const {flags, reviews, balances, rows, lapses} = run.detail;
    const name = row => names.get(row.person_id) || row.person_id;
    let impact = "";
    if (flags?.length) impact = _table(trUI("Absence flags"), [trUI("Employee"), trUI("Days flagged"), trUI("Dates")],
        flags.map(row => [name(row), row.days.length, row.days.join(", ")]));
    if (reviews?.length) impact = _table(trUI("Attendance review"),
        [trUI("Employee"), trUI("Working days"), trUI("Attended"), trUI("On leave"), trUI("Pending leave"), trUI("Absent")],
        reviews.map(row => [name(row), row.working_days, row.attended_days, row.leave_days, row.pending_days ?? "—", row.absent_days]));
    if (balances?.length) impact += `<div data-balances>${_table(trUI("Balance changes"),
        [trUI("Employee"), trUI("Leave type"), trUI("Before"), trUI("After")],
        balances.map(row => [name(row), row.leave_type, _days(row.before), _days(row.after)]))}</div>`;
    if (balances?.length && run.kind == "comp_off_expiry")
        impact += `<div class="sm t2">${trUI("Available balances already exclude expired days. Recording them in the ledger will not deduct them twice.")}</div>`;
    const entries = rows || lapses;
    if (entries?.length) {
        const ledger = _table(trUI("Leave ledger"), [trUI("Employee"), trUI("Leave type"), trUI("Date"), trUI("Change")],
            entries.map(row => [name(row), row.leave_type, row.entry_date, _days(row.days)]));
        impact += balances?.length ? `<details><summary style="cursor:pointer">${trUI("Ledger entries")}</summary>${ledger}</details>` : ledger;
    }
    const versions = run.policy_version_ids || run.detail.policy_version_ids || [run.policy_version_id].filter(Boolean);
    return `<div class="lv-view" data-impact>
        ${impact || `<span class="sm t2">${trUI("No employees affected.")}</span>`}
        ${versions.length ? `<div class="xs t3" style="overflow-wrap:anywhere">${trUI`Policy versions · ${esc(versions.join(", "))}`}</div>` : ""}
    </div>`;
}

function _historyCard(run, index, names) {
    const executed = run.status == "executed";
    const date = seconds => new Date(seconds * 1000).toLocaleString(uiLanguage, {timeZone: userZone()});
    return `<div class="lv-card" style="overflow-wrap:anywhere">
        <div class="row wrap">
            <strong>${esc(KINDS[run.kind].label)}</strong>
            <span class="t2">${esc(_period(run))}</span>
            ${_status(run)}
            ${executed ? `<button class="btn sm push" data-reverse="${index}">${trUI("Reverse run")}</button>` : ""}
        </div>
        <div class="sm">${trUI`${esc(_count(run))} · ${esc(run.scope_count)} in scope`}</div>
        <div class="sm t2">${trUI`Executed ${date(run.executed_at)} by ${esc(names.get(run.operator_person_id) || run.operator_person_id)}
            ${run.reversed_at ? trUI` · Reversed ${date(run.reversed_at)}` : ""}`}</div>
        <span class="xs t3">${trUI`Batch ${esc(run.batch_id)}`}</span>
        <details data-details="${index}"><summary style="cursor:pointer">${trUI("View details")}</summary></details>
    </div>`;
}

async function _call(op, extra = {}) {
    const id = session.get(APP_CONSTANTS.USERID)?.toString(), org = session.get(APP_CONSTANTS.USERORG)?.toString();
    const post = ["preview", "execute", "reverse"].includes(op);
    const api = post ? "runspost" : op == "roster" ? "calendar" : "runs";
    const response = await apiman.rest({url: `${APP_CONSTANTS.API_PATH}/${api}`, type: post ? "POST" : "GET",
        req: {op, id, org, ...extra}, sendToken: true, sendErrResp: true});
    if (!response?.result) throw new Error(response?.reason || ([401,403].includes(response?.respErr?.status) ?
        trUI("Sign in with an authorized account to access scheduled runs.") : trUI("The service did not respond.")));
    return response;
}

/**
 * J7 — preview, execute and reverse leave runs.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {session} from "/framework/js/session.mjs";
import {apiman} from "../apiclient.mjs";
import {states} from "../states.mjs";
import {localDate} from "../../components/omni-bar/commands.mjs";

const {esc} = states;
const KINDS = {
    accrual: {label: "Monthly accrual", schedule: "Monthly", scope: "Employees eligible for leave credits",
        hint: "Post missing leave credits through the selected month.",
        reverse: "Remove this batch of credits. A later accrual run can post them again."},
    comp_off_expiry: {label: "Comp-off expiry", schedule: "Daily", scope: "Employees with expiring comp-off credits",
        hint: "Expire unused comp-off credits due by the selected date.",
        reverse: "Restore the comp-off credits that expired in this batch."},
    lapse: {label: "Year-end carry-forward and lapse", schedule: "Year end", scope: "Employees with leave balances",
        hint: "Apply carry limits and deduct days that expire at year end.",
        reverse: "Restore the expired days with compensating leave entries."},
    absence_sweep: {label: "Unauthorized absence detection", schedule: "Daily", scope: "Employees with scheduled workdays",
        hint: "Flag two or more consecutive working days without a clock-in or active leave request for HR review.",
        reverse: "Mark this sweep as reversed in the history. Leave balances are unaffected."},
    attendance_review: {label: "Quarterly attendance review", schedule: "Quarterly", scope: "Employees at quarter end",
        hint: "Review working days, attendance, leave and absences for each employee.",
        reverse: "Mark this attendance review as reversed in the history. Leave balances are unaffected."}
};

export async function render(root) {
    root.innerHTML = `<div class="page lv">
        <h2>Scheduled runs</h2>
        <div class="lv-card"><div class="pe-review" data-schedule></div></div>
        <form class="lv-card">
            <div class="row wrap" style="align-items:flex-end">
                <label class="col sm t2">Run type
                    <select class="inp" name="kind">${Object.entries(KINDS).map(([kind, item]) =>
                        `<option value="${kind}">${esc(item.label)}</option>`).join("")}</select>
                </label>
                <div class="row wrap" data-period></div>
                <button class="btn pri" type="submit">Preview run</button>
            </div>
            <div class="sm t2" data-hint></div>
        </form>
        <div data-preview aria-live="polite" hidden></div>
        <div class="row"><h3>Run history</h3><button class="btn push" data-refresh>Refresh</button></div>
        <div class="lv-view" data-history></div>
    </div>`;
    const page = root.querySelector(".page"), form = page.querySelector("form");
    const schedule = page.querySelector("[data-schedule]");
    const preview = page.querySelector("[data-preview]"), history = page.querySelector("[data-history]");
    const roster = _call("roster").catch(() => null);
    const names = new Map();
    let runs;

    function showSchedule() {
        schedule.innerHTML = `<table class="sm" aria-label="Scheduled leave jobs">
            <thead><tr><th>Job</th><th>Schedule</th><th>Execution scope</th><th>Latest period</th><th>Status</th></tr></thead>
            <tbody>${Object.entries(KINDS).map(([kind, job]) => {
                const last = runs?.find(run => run.kind == kind);
                const selected = kind == form.elements.kind.value;
                return `<tr>
                    <td><button class="btn sm${selected ? " pri" : ""}" aria-pressed="${selected}" data-job="${kind}">${esc(job.label)}</button></td>
                    <td>${esc(job.schedule)}</td><td>${esc(job.scope)}${last ? ` · ${esc(last.scope_count)} checked` : ""}</td>
                    <td>${last ? esc(_period(last)) : "—"}</td>
                    <td>${last ? _status(last) : runs ? "Not run yet" : "—"}</td>
                </tr>`;
            }).join("")}</tbody>
        </table>`;
    }

    function showPeriod() {
        const kind = form.elements.kind.value;
        const today = localDate();
        const lastQuarter = new Date();
        lastQuarter.setMonth(lastQuarter.getMonth() - 3, 1);
        const quarter = `${lastQuarter.getFullYear()}-Q${Math.floor(lastQuarter.getMonth() / 3) + 1}`;
        const fields = {
            accrual: `<label class="col sm t2">Through month
                <input class="inp" name="period" type="month" required value="${today.slice(0, 7)}"
                    pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="YYYY-MM"></label>`,
            comp_off_expiry: `<label class="col sm t2">Expiry date<input class="inp" name="period" type="date" required value="${today}"></label>`,
            lapse: `<label class="col sm t2">Year-end date<input class="inp" name="period" type="date" required></label>`,
            absence_sweep: `<label class="col sm t2">From<input class="inp" name="period" type="date" required value="${localDate(-7)}"></label>
                <label class="col sm t2">Through<input class="inp" name="to_date" type="date" required value="${localDate(-1)}"></label>`,
            attendance_review: `<label class="col sm t2">Quarter (YYYY-Q1 to YYYY-Q4)
                <input class="inp" name="period" required pattern="[0-9]{4}-Q[1-4]" value="${quarter}" title="Use a year and quarter such as 2026-Q1"></label>`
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
                `<div class="tr-empty">No runs recorded yet.</div>`;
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
                    title: `Reverse ${KINDS[run.kind].label} for ${_period(run)}?`,
                    body: KINDS[run.kind].reverse, collateral: [_count(run), `Batch ${run.batch_id}`],
                    danger: true, confirmLabel: "Reverse run"
                })));
            }
        } catch (err) {
            runs = null;
            showSchedule();
            history.innerHTML = states.error({title: "Couldn’t load run history", what: err.message});
            states.bind(history, {retry: refresh});
        }
    }

    async function changeRun(op, params, confirmation) {
        if (!await states.confirmAction(confirmation) || !page.isConnected) return;
        clearPreview();
        try {
            const result = await _call(op, params);
            states.toast({message: op == "execute" ? `Run completed. ${_count(result)}.` : "Run reversed."});
        } catch (err) {
            states.toast({message: `${err.message} Check the run history before retrying.`, ms: 8000});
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
            if (!duplicate && !run.preview_id) throw new Error("The preview is incomplete. Preview the run again.");
            const validity = run.expires_at ? `Preview expires at ${new Date(run.expires_at * 1000).toLocaleTimeString()}.` : "";
            preview.innerHTML = `<div class="lv-card">
                <h3>${esc(KINDS[run.kind].label)} preview · ${esc(_period(run))}</h3>
                <div>${esc(summary)}</div>
                ${_impact(run, names)}
                ${duplicate ? `<div class="lv-expiring">This period has already run. Reverse the previous run before repeating it.</div>` :
                    `<div class="row wrap"><button class="btn pri" data-execute>Execute run</button>
                        <span class="sm t2">${esc(validity)} Changes to the impact require a fresh preview.</span></div>`}
            </div>`;
            preview.querySelector("[data-execute]")?.addEventListener("click", () => busy(() =>
                changeRun("execute", {...params, preview_id: run.preview_id}, {
                    title: `Execute ${KINDS[run.kind].label} for ${_period(run)}?`,
                    body: summary, danger: ["lapse", "comp_off_expiry"].includes(run.kind), confirmLabel: "Execute run"
                })));
        } catch (err) {
            preview.innerHTML = states.error({title: "Couldn’t preview the run", what: err.message, actions: []});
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
            states.toast({message: "Choose an end date on or after the start date."});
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

const _days = days => `${days.toLocaleString()} ${Math.abs(days) == 1 ? "day" : "days"}`;
const _status = run => `<span class="lv-status ${run.status == "executed" ? "s-approved" : "s-cancelled"}">${esc(run.status)}</span>`;

function _count(run) {
    if (run.kind == "absence_sweep") return `${run.affected_count} flagged for review`;
    if (run.kind == "attendance_review") return `${run.affected_count} reviewed`;
    return `${run.affected_count} ledger ${run.affected_count == 1 ? "entry" : "entries"}`;
}

function _summary(run) {
    if (["absence_sweep", "attendance_review"].includes(run.kind))
        return `${run.scope_count} in scope · ${_count(run)}. Leave balances are unaffected.`;
    const rows = run.detail.rows || run.detail.lapses;
    const people = new Set(rows.map(row => row.person_id)).size;
    const days = Math.abs(rows.reduce((total, row) => total + Number(row.days), 0));
    return `${people} of ${run.scope_count} affected · ${_days(days)} ${run.kind == "accrual" ? "credited" : "expiring"} · ${_count(run)}`;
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
    if (flags?.length) impact = _table("Absence flags", ["Employee", "Days flagged", "Dates"],
        flags.map(row => [name(row), row.days.length, row.days.join(", ")]));
    if (reviews?.length) impact = _table("Attendance review",
        ["Employee", "Working days", "Attended", "On leave", "Pending leave", "Absent"],
        reviews.map(row => [name(row), row.working_days, row.attended_days, row.leave_days, row.pending_days ?? "—", row.absent_days]));
    if (balances?.length) impact += `<div data-balances>${_table("Balance changes",
        ["Employee", "Leave type", "Before", "After"],
        balances.map(row => [name(row), row.leave_type, _days(row.before), _days(row.after)]))}</div>`;
    if (balances?.length && run.kind == "comp_off_expiry")
        impact += '<div class="sm t2">Available balances already exclude expired days. Recording them in the ledger will not deduct them twice.</div>';
    const entries = rows || lapses;
    if (entries?.length) {
        const ledger = _table("Leave ledger", ["Employee", "Leave type", "Date", "Change"],
            entries.map(row => [name(row), row.leave_type, row.entry_date, _days(row.days)]));
        impact += balances?.length ? `<details><summary style="cursor:pointer">Ledger entries</summary>${ledger}</details>` : ledger;
    }
    const versions = run.policy_version_ids || run.detail.policy_version_ids || [run.policy_version_id].filter(Boolean);
    return `<div class="lv-view" data-impact>
        ${impact || '<span class="sm t2">No employees affected.</span>'}
        ${versions.length ? `<div class="xs t3" style="overflow-wrap:anywhere">Policy versions · ${esc(versions.join(", "))}</div>` : ""}
    </div>`;
}

function _historyCard(run, index, names) {
    const executed = run.status == "executed";
    const date = seconds => new Date(seconds * 1000).toLocaleString();
    return `<div class="lv-card" style="overflow-wrap:anywhere">
        <div class="row wrap">
            <strong>${esc(KINDS[run.kind].label)}</strong>
            <span class="t2">${esc(_period(run))}</span>
            ${_status(run)}
            ${executed ? `<button class="btn sm push" data-reverse="${index}">Reverse run</button>` : ""}
        </div>
        <div class="sm">${esc(_count(run))} · ${esc(run.scope_count)} in scope</div>
        <div class="sm t2">Executed ${date(run.executed_at)} by ${esc(names.get(run.operator_person_id) || run.operator_person_id)}
            ${run.reversed_at ? ` · Reversed ${date(run.reversed_at)}` : ""}</div>
        <span class="xs t3">Batch ${esc(run.batch_id)}</span>
        <details data-details="${index}"><summary style="cursor:pointer">View details</summary></details>
    </div>`;
}

async function _call(op, extra = {}) {
    const id = session.get(APP_CONSTANTS.USERID)?.toString(), org = session.get(APP_CONSTANTS.USERORG)?.toString();
    const post = ["preview", "execute", "reverse"].includes(op);
    const api = post ? "runspost" : op == "roster" ? "calendar" : "runs";
    const response = await apiman.rest({url: `${APP_CONSTANTS.API_PATH}/${api}`, type: post ? "POST" : "GET",
        req: {op, id, org, ...extra}, sendToken: true, sendErrResp: true});
    if (!response?.result) throw new Error(response?.reason || ([401,403].includes(response?.respErr?.status) ?
        "Sign in with an authorized account to access scheduled runs." : "The service did not respond."));
    return response;
}

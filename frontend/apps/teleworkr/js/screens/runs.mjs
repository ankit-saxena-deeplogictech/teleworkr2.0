/**
 * J7 — preview, execute and reverse leave runs.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {session} from "/framework/js/session.mjs";
import {apiman} from "../apiclient.mjs";
import {states} from "../states.mjs";

const KINDS = {
    accrual: {label: "Monthly accrual", hint: "Post missing leave credits through the selected month.",
        reverse: "Remove this batch of credits. A later accrual run can post them again."},
    lapse: {label: "Year-end carry & lapse", hint: "Apply carry limits and deduct days that expire at year end.",
        reverse: "Restore the expired days with compensating leave entries."},
    absence_sweep: {label: "Absence sweep", hint: "Flag two or more consecutive working days without a clock-in or active leave request for HR review.",
        reverse: "Mark this sweep as reversed in the history. Leave balances are unaffected."}
};

export async function render(root) {
    root.innerHTML = `<div class="page lv">
        <h2>Scheduled runs</h2>
        <form class="lv-card">
            <div class="row wrap" style="align-items:flex-end">
                <label class="col sm t2">Run type
                    <select class="inp" name="kind">${Object.entries(KINDS).map(([kind, item]) =>
                        `<option value="${kind}">${states.esc(item.label)}</option>`).join("")}</select>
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
    const preview = page.querySelector("[data-preview]"), history = page.querySelector("[data-history]");
    const roster = _call("roster", {}, "calendar").catch(() => null);
    const names = new Map();
    let runs = [];

    function showPeriod() {
        const kind = form.elements.kind.value;
        const month = new Date().toISOString().slice(0, 7);
        const fields = {
            accrual: `<label class="col sm t2">Through month
                <input class="inp" name="period" type="month" required value="${month}"
                    pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="YYYY-MM"></label>`,
            lapse: `<label class="col sm t2">Year-end date<input class="inp" name="period" type="date" required></label>`,
            absence_sweep: `<label class="col sm t2">From<input class="inp" name="period" type="date" required></label>
                <label class="col sm t2">Through<input class="inp" name="to_date" type="date" required></label>`
        };
        form.querySelector("[data-period]").innerHTML = fields[kind];
        form.querySelector("[data-hint]").textContent = KINDS[kind].hint;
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
            history.innerHTML = runs.map((run, index) => _historyCard(run, index, names)).join("") ||
                `<div class="tr-empty">No runs recorded yet.</div>`;
            // A monthly run can contain many entries per person. Only draw rows for opened batches.
            for (const details of history.querySelectorAll("[data-details]")) {
                const run = runs[details.dataset.details];
                details.addEventListener("toggle", () => {
                    details.insertAdjacentHTML("beforeend", _rows(run, names));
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
            history.innerHTML = states.error({title: "Couldn’t load run history", what: err.message});
            states.bind(history, {retry: refresh});
        }
    }

    async function changeRun(op, params, confirmation) {
        if (!await states.confirmAction(confirmation) || !root.contains(page)) return;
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
            // The server keys sweeps by their start date, even when the end date changes.
            const duplicate = runs.some(previous => previous.status == "executed" &&
                previous.kind == run.kind && previous.period == run.period);
            preview.innerHTML = `<div class="lv-card">
                <h3>Preview · ${states.esc(_period(run))}</h3>
                <div>${states.esc(summary)}</div>
                ${run.affected_count ? `<details><summary style="cursor:pointer">View details</summary>${_rows(run, names)}</details>` : ""}
                ${duplicate ? `<div class="lv-expiring">This period has already run. Reverse the previous run before repeating it.</div>` :
                    `<div><button class="btn pri" data-execute>Execute run</button></div>`}
            </div>`;
            preview.querySelector("[data-execute]")?.addEventListener("click", () => busy(() =>
                changeRun("execute", params, {
                    title: `Execute ${KINDS[run.kind].label} for ${_period(run)}?`,
                    body: summary, danger: run.kind == "lapse", confirmLabel: "Execute run"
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
    return end ? `${run.period} – ${end}` : run.period;
}

const _days = days => `${days.toLocaleString()} ${Math.abs(days) == 1 ? "day" : "days"}`;
const _count = run => run.kind == "absence_sweep" ? `${run.affected_count} flagged for review` :
    `${run.affected_count} ledger ${run.affected_count == 1 ? "entry" : "entries"}`;

function _summary(run) {
    if (run.kind == "absence_sweep") return `${run.scope_count} checked · ${_count(run)}. Leave balances are unaffected.`;
    const rows = run.detail.rows || run.detail.lapses;
    const people = new Set(rows.map(row => row.person_id)).size;
    const days = Math.abs(rows.reduce((total, row) => total + Number(row.days), 0));
    return `${people} of ${run.scope_count} affected · ${_days(days)} ${run.kind == "lapse" ? "expiring" : "credited"} · ${_count(run)}`;
}

function _rows(run, names) {
    const rows = run.detail.rows || run.detail.lapses || run.detail.flags;
    if (!rows?.length) return "";
    return `<div style="max-height:280px;overflow:auto;overflow-wrap:anywhere">${rows.map(row => `
            <div class="tr-track-row wrap sm">
                <strong>${states.esc(names.get(row.person_id) || row.person_id)}</strong>
                ${run.kind == "absence_sweep" ? `<span class="t2">${states.esc(row.days.join(", "))}</span>` :
                    `<span class="lv-code">${states.esc(row.leave_type)}</span>
                    <span class="t2">${states.esc(row.entry_date)}</span>
                    <span class="mono push">${states.esc(_days(row.days))}</span>`}
            </div>`).join("")}</div>`;
}

function _historyCard(run, index, names) {
    const executed = run.status == "executed";
    const date = seconds => new Date(seconds * 1000).toLocaleString();
    return `<div class="lv-card" style="overflow-wrap:anywhere">
        <div class="row wrap">
            <strong>${states.esc(KINDS[run.kind].label)}</strong>
            <span class="t2">${states.esc(_period(run))}</span>
            <span class="lv-status ${executed ? "s-approved" : "s-cancelled"}">${states.esc(run.status)}</span>
            ${executed ? `<button class="btn sm push" data-reverse="${index}">Reverse run</button>` : ""}
        </div>
        <div class="sm">${states.esc(_count(run))} · ${states.esc(run.scope_count)} in scope</div>
        <div class="sm t2">Executed ${date(run.executed_at)} by ${states.esc(names.get(run.operator_person_id) || run.operator_person_id)}
            ${run.reversed_at ? ` · Reversed ${date(run.reversed_at)}` : ""}</div>
        <span class="xs t3">Batch ${states.esc(run.batch_id)}</span>
        ${run.affected_count ? `<details data-details="${index}"><summary style="cursor:pointer">View details</summary></details>` : ""}
    </div>`;
}

async function _call(op, extra = {}, api = "runs") {
    const id = session.get(APP_CONSTANTS.USERID)?.toString(), org = session.get(APP_CONSTANTS.USERORG)?.toString();
    const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET", {op, id, org, ...extra}, true);
    if (!response?.result) throw new Error(response?.reason || "The service did not respond.");
    return response;
}

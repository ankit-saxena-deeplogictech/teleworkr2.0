/** Team reports and CSV export. The date range applies to utilisation.
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate} from "../timezone.mjs";
import {trUI, englishSuffix} from "../messages.mjs";
import {locale} from "../locale.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API = "workload";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();
const _addDays = (iso, days) => {
    const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().substring(0, 10);
};
const _hm = locale.formatDuration;

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    state = {root, from: _addDays(_today(), -30), to: _today()};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const reports = await _rest("reports", {from_date: state.from, to_date: state.to});
    if (!reports) return;
    state.reports = reports;
    _render(root);
}

function _render(root) {
    const r = state.reports, {blocked, estimate_accuracy: estimates, utilisation} = r;
    root.innerHTML = `<div class="page reports">
        <header class="rp-head">
            <p class="t2">${trUI("Reports show team totals only.")}</p>
            <button class="btn" data-rp="export">${trUI("Export CSV")}</button>
        </header>
        <section class="tr-card">
            <h2>${trUI("Blocked time")}</h2>
            <p>${blocked.percent === null ? trUI("No open work to measure.") :
                trUI`${blocked.percent}% of the team's currently open work is blocked (${_hm(blocked.blocked_seconds)} of ${_hm(blocked.open_seconds)}).`}</p>
        </section>
        <section class="tr-card">
            <h2>${trUI("Estimate accuracy")}</h2>
            <p>${estimates.ratio === null ? trUI("No tasks with both an estimate and logged time yet.") :
                trUI`Logged time was ${estimates.ratio.toFixed(1)}× the estimate across ${estimates.tasks_counted} task${englishSuffix(estimates.tasks_counted)}.`}</p>
        </section>
        <section class="tr-card rp-utilisation">
            <h2>${trUI("Utilisation")}</h2>
            <div class="rp-dates">
                <label class="tw-field">${trUI("From")}<input required class="inp" type="date" id="rp-from" value="${states.esc(state.from)}"></label>
                <label class="tw-field">${trUI("To")}<input required class="inp" type="date" id="rp-to" value="${states.esc(state.to)}"></label>
            </div>
            <dl>
                <div><dt>${trUI("Billable")}</dt><dd>${_hm(utilisation.billable_seconds)}</dd></div>
                <div><dt>${trUI("Non-billable")}</dt><dd>${_hm(utilisation.total_seconds - utilisation.billable_seconds)}</dd></div>
                <div><dt>${trUI("Unlogged capacity")}</dt><dd>${_hm(utilisation.unaccounted_seconds)}</dd></div>
            </dl>
        </section>
    </div>`;

    root.querySelector("#rp-from").addEventListener("change", event => {state.from = event.target.value; _view();});
    root.querySelector("#rp-to").addEventListener("change", event => {state.to = event.target.value; _view();});
    root.querySelector('[data-rp="export"]').addEventListener("click", _ => _exportCsv(r));
}

/** No server-side export pipeline exists — a client-side download, same precedent as H4's audit log. */
function _exportCsv(r) {
    const rows = [
        ["report", "metric", "value"],
        ["blocked_time", "percent", r.blocked.percent ?? ""],
        ["blocked_time", "blocked_seconds", r.blocked.blocked_seconds],
        ["blocked_time", "open_seconds", r.blocked.open_seconds],
        ["estimate_accuracy", "ratio", r.estimate_accuracy.ratio ?? ""],
        ["estimate_accuracy", "tasks_counted", r.estimate_accuracy.tasks_counted],
        ["utilisation", "billable_seconds", r.utilisation.billable_seconds],
        ["utilisation", "total_seconds", r.utilisation.total_seconds],
        ["utilisation", "unaccounted_seconds", r.utilisation.unaccounted_seconds]];
    const csv = rows.map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], {type: "text/csv"});
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `teleworkr-reports-${state.from}-to-${state.to}.csv`; link.click();
    URL.revokeObjectURL(link.href);
}

const _rest = (op, extra = {}) => _call(API, op, extra);

async function _call(api, op, extra = {}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        states.toast({message: response?.reason || trUI`The ${api} service did not respond.`, ms: 8000});
        return null;
    }
    return response;
}

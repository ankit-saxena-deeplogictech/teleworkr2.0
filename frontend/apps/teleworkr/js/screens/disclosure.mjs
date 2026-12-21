/**
 * H5 — what your manager sees. A live mirror of your own record, rendered from
 * the same permission checks and reads the rest of the product uses, so the
 * sees/does-not-see lists can never drift from what the API actually returns.
 *
 * The perspective switcher offers only people the engine can actually name —
 * your manager on record, whoever currently holds the HR bundle, whoever
 * currently holds the admin bundle (op "viewers") — never a role with nobody
 * in it. Retention, the access log and the export are about the caller's own
 * record regardless of which perspective is selected, so switching perspective
 * only ever re-fetches the mirror.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, englishSuffix} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API = "disclosure";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

const VIEW_LABELS = {weekly_totals: "Weekly total, per-task totals and the billable split",
    task_status_and_due_dates: "Task status and due dates", leave_dates: "Leave dates"};
const ROLE_LABELS = {self: trUI("Your full record"), manager: name => trUI`As ${name} sees it`,
    hr: trUI("As HR sees it"), admin: trUI("As admin sees it")};
const DOW = ["", trUI("Mon"), trUI("Tue"), trUI("Wed"), trUI("Thu"), trUI("Fri"), trUI("Sat"), trUI("Sun")];
const ANCHOR_LABELS = {occurred_at: trUI("from when it happened"), employment_ended: trUI("from when employment ends"),
    requisition_closed: trUI("from when the role closes"), period_closed: trUI("from when the period closes"),
    signal_evaluated: trUI("from when it was evaluated")};
const ACTION_LABELS = {"timesheet.approved": trUI("weekly approvals"), "time_entry.edited": trUI("corrections"),
    "leave.approved": trUI("leave approvals"), "leave.declined": trUI("leave declines")};

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    state = {root, viewers: [], viewerId: null, mirror: null, accessLog: null, retention: null};
    root.innerHTML = `<div class="page ds">${states.loading({rows: 6})}</div>`;

    const [viewersResp, accessLogResp, retentionResp] = await Promise.all([
        _rest("viewers", {}), _rest("access_log", {days: 90}), _rest("retention", {})]);
    if (!viewersResp || !accessLogResp || !retentionResp) return;

    state.viewers = viewersResp.viewers;
    state.viewerId = state.viewers[0]?.person_id;
    state.accessLog = accessLogResp;
    state.retention = retentionResp.entities;

    await _loadMirror();
}

async function _loadMirror() {
    const mirror = await _rest("mirror", {viewer_person_id: state.viewerId});
    if (!mirror) return;
    state.mirror = mirror;
    _view();
}

function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page ds">
        <div class="ds-head">
            <div><div class="up t3">${trUI("Your record")}</div>
                <div class="sm t2" style="margin-top:2px">${trUI("Exactly what each role can see about you, rendered live from your real data.")}</div></div>
            <div class="ds-switcher" id="ds-switcher">${state.viewers.map(viewer => {
                const label = typeof ROLE_LABELS[viewer.role] == "function" ?
                    ROLE_LABELS[viewer.role](viewer.display_name) : (ROLE_LABELS[viewer.role] || viewer.display_name);
                return `<button class="ds-persp${viewer.person_id == state.viewerId ? " on" : ""}"
                    data-viewer="${states.esc(viewer.person_id)}" title="${states.esc(viewer.role === "self" ? trUI("Yourself") : viewer.display_name)}">${states.esc(label)}</button>`;
            }).join("")}</div>
        </div>

        <div class="ds-grid">
            <div class="ds-card ds-sees">
                <div class="up t3">${trUI("What this view shows")}</div>
                ${_seesRowsHTML()}
            </div>
            <div class="col" style="gap:12px">
                <div class="ds-card">
                    <div class="up t3">${trUI("Never shown, on any view")}</div>
                    <div class="ds-chips">${state.mirror.does_not_see.map(item =>
                        `<span class="ds-chip" title="${states.esc(_why(item))}">${states.esc(trUI(item.item))}</span>`).join("")}</div>
                    <div class="sm t3 mt2">${trUI("This list is generated from the same permission rules the API enforces —\n                        it cannot drift from reality.")}</div>
                </div>
                <div class="ds-card">
                    <div class="up t3">${trUI("Your data")}</div>
                    <div class="row" style="gap:8px;margin-top:2px">
                        <button class="btn sm pri" data-ds="export">${trUI("Download everything")}</button>
                    </div>
                    <div class="sm t2 mt2">${_accessLogSummary()}</div>
                </div>
                <div class="ds-card">
                    <div class="up t3">${trUI("Retention, in concrete numbers")}</div>
                    <div class="ds-retention">${state.retention
                        .filter(entity => entity.keep)
                        .map(entity => `<div class="ds-ret-row">
                            <span class="grow">${states.esc(trUI(_pretty(entity.entity)))}</span>
                            <span class="mono xs t2">${states.esc(_keepLabel(entity.keep))}${
                                entity.anchor ? ` · ${states.esc(ANCHOR_LABELS[entity.anchor] || trUI(entity.anchor))}` : ""}</span>
                        </div>`).join("")}</div>
                </div>
            </div>
        </div>

        <div class="ds-note">${trUI("If something here is surprising, the product has a problem — better to find that out here.")}</div>
    </div>`;

    for (const button of root.querySelectorAll("[data-viewer]"))
        button.addEventListener("click", async _ => {
            state.viewerId = button.getAttribute("data-viewer");
            root.querySelector(".ds-sees").innerHTML = `<div class="up t3">${trUI("What this view shows")}</div>${states.loading({rows: 4})}`;
            await _loadMirror();
        });
    root.querySelector('[data-ds="export"]').addEventListener("click", _exportData);
}

function _seesRowsHTML() {
    const sees = state.mirror.sees;
    const rows = [];

    if (sees.weekly_totals) {
        const totals = sees.weekly_totals;
        const nonBillable = Math.max(0, totals.total_seconds - totals.billable_seconds);
        rows.push([trUI("Weekly total"), _hm(totals.total_seconds)]);
        rows.push([trUI("Per-task totals"), trUI`${totals.by_task.length} task${englishSuffix(totals.by_task.length)}`]);
        rows.push([trUI("Billable split"), totals.total_seconds ?
            trUI`${_hm(totals.billable_seconds)} billable / ${_hm(nonBillable)} other` : trUI("No time logged yet")]);
        rows.push([trUI("Entries you reconstructed"), totals.reconstructed_count ?
            trUI`${totals.reconstructed_count} flagged` : trUI("None")]);
    } else rows.push([trUI("Weekly total, per-task totals & billable split"), _notVisible("weekly_totals")]);

    if (sees.task_status_and_due_dates) {
        const list = sees.task_status_and_due_dates;
        rows.push([trUI("Task status and due dates"), list.length ? trUI`${list.length} task${englishSuffix(list.length)}` : trUI("No tasks yet")]);
    } else rows.push([trUI("Task status and due dates"), _notVisible("task_status_and_due_dates")]);

    if (sees.leave_dates) rows.push([trUI("Your leave dates"),
        sees.leave_dates.length ? sees.leave_dates.join(", ") : trUI("None yet")]);
    else rows.push([trUI("Your leave dates"), _notVisible("leave_dates")]);

    if (sees.working_window) {
        const window = sees.working_window;
        rows.push([trUI("Your declared working window"),
            `${window.days.map(d => DOW[d]).join(", ")} · ${_hhmm(window.start_minute)}–${_hhmm(window.end_minute)} ${window.timezone}`]);
    } else rows.push([trUI("Your declared working window"), trUI("Not visible to this viewer")]);

    return rows.map(([label, value]) => `<div class="ds-row">
        <span class="grow">${states.esc(label)}</span><span class="t2 sm">${states.esc(value)}</span></div>`).join("");
}

function _why(entry) {
    if (entry.outcome === "no_grant")
        return trUI`No grant of ${entry.capability} is in force for this person on ${entry.as_of}.`;
    if (entry.outcome === "out_of_scope")
        return trUI`This person holds ${entry.capability}, but not at a scope covering that person.`;
    return trUI(entry.why);
}

const _notVisible = key => {
    const entry = state.mirror.does_not_see.find(item => item.key ? item.key === key : item.item === VIEW_LABELS[key]);
    return entry ? trUI`Not visible to this viewer — ${_why(entry)}` : trUI("Not visible to this viewer");
};

function _accessLogSummary() {
    const log = state.accessLog;
    const total = log.accesses.reduce((sum, entry) => sum + entry.count, 0) + log.self_count;
    if (!total) return trUI`Nobody has accessed your record in the last ${log.days} days.`;
    const parts = log.accesses.map(entry =>
        `${states.esc(entry.display_name || entry.actor_kind)} (${states.esc(ACTION_LABELS[entry.action] || entry.action.replace(".", " "))} ×${entry.count})`);
    if (log.self_count) parts.push(trUI`you (×${log.self_count})`);
    return trUI`${total} access${englishSuffix(total, "", "es")} in the last ${log.days} days: ${parts.join(", ")}.`;
}

async function _exportData() {
    const bundle = await _rest("export", {});
    if (!bundle) return;
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {type: "application/json"});
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `teleworkr-my-data-${new Date().toISOString().substring(0, 10)}.json`;
    link.click(); URL.revokeObjectURL(link.href);
    states.toast({message: trUI("Your record was exported — it leaves with you, which is the point.")});
}

const _keepLabel = value => {
    const span = /^(\d+)([dmy])$/.exec(value);
    if (!span) return trUI(value);
    return span[1] + trUI({d: "d", m: "m", y: "y"}[span[2]]);
};
const _pretty = key => {const s = key.replace(/_/g, " "); return s.charAt(0).toUpperCase() + s.slice(1);};
const _hhmm = minute => `${String(Math.floor(minute/60)).padStart(2, "0")}:${String(minute%60).padStart(2, "0")}`;
const _hm = totalSeconds => `${Math.floor(totalSeconds/3600)}h ${String(Math.floor((totalSeconds%3600)/60)).padStart(2, "0")}m`;

async function _rest(op, extra={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API}`, "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Disclosure op ${op} failed: ${err}`);}
    if (!response?.result) {states.toast({message: response?.reason || trUI("The disclosure service did not respond."), ms: 8000}); return null;}
    return response;
}

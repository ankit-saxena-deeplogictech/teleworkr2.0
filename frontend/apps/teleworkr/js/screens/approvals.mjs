/**
 * C7 — the approvals queue. Bulk-approve the unremarkable, open the flagged
 * ones, and name the reason on a return. Its two sections are independently
 * capability-gated — timesheet.approve and leave.approve are held by
 * different roles at different scopes, so a lead sees both, HR may see only
 * leave, and neither section assumes the other is present.
 *
 * Bulk-select is restricted to unflagged weeks (the wireframe's own rule):
 * anything reconstructed or over target must be opened and returned with a
 * named reason, one at a time. "Nudge" writes a real, durable notification
 * row via the existing generic notify op — there is no bell/feed UI reading
 * it yet, so this is recorded evidence, not a live push.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate} from "../timezone.mjs";
import {trUI, englishSuffix} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API_TIME = "time", API_LEAVE = "leave", API_CALENDAR = "calendar", API_NOTIF = "notifications";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();
const _hm = seconds => `${Math.floor(seconds/3600)}:${String(Math.floor((seconds%3600)/60)).padStart(2, "0")}`;
const _daysBetween = (fromISO, toISO) =>
    Math.round((Date.parse(`${toISO}T00:00:00Z`) - Date.parse(`${fromISO}T00:00:00Z`)) / 86400000);
const _weekDates = weekStart => {
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(`${weekStart}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
        dates.push(d.toISOString().substring(0, 10));
    }
    return dates;
};

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const caps = (await import("../shell.mjs")).shell.projection?.capabilities || [];
    const timesheets = caps.includes("timesheet.approve"), leave = caps.includes("leave.approve");
    state = {selected: new Set(), openRow: null, openDetail: null};
    root.innerHTML = `<div class="page tr">
        ${leave ? '<section class="tr-card" data-c7-leave></section>' : ""}
        ${timesheets ? '<section data-c7-timesheets></section>' : ""}
        ${!timesheets && !leave ? states.empty({title: trUI("Nothing to approve here"),
            body: trUI("You don't currently hold an approval capability.")}) : ""}
    </div>`;
    // Leave should be usable even while individual timesheet totals are loading.
    if (leave) _mountLeave(root.querySelector("[data-c7-leave]"));
    if (timesheets) await _view(root.querySelector("[data-c7-timesheets]"));
}

async function _view(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 5})}</div>`;
    try {
        const roster = await _call(API_CALENDAR, "roster", {date: _today()});
        if (!root.isConnected) return;
        state.roster = roster?.roster || [];
        await _reloadTimesheets(root, true);
    } catch (err) {
        root.innerHTML = states.error({title: trUI("Couldn't load the approvals queue"), what: err.message,
            safe: trUI("Nothing was changed."), reference: `C7-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(root, {retry: _ => _view(root)});
    }
}

/** Loads only the timesheet-derived state, independently of the leave panel. */
async function _reloadTimesheets(root, initial=false) {
    const [pending, missing] = await Promise.all([
        _rest("pending", {}), _rest("missing", {})]);
    if (!root.isConnected || (!initial && (!pending || !missing))) return;
    state.queue = pending?.queue || []; state.missing = missing?.missing || [];
    await Promise.all(state.queue.map(async row => {
        const target = await _call(API_CALENDAR, "week_target", {person_id: row.person_id, week_start: row.week_start});
        row.target_seconds = target?.target_seconds ?? null;
    }));
    if (!root.isConnected) return;
    state.openRow = null; state.openDetail = null;
    _render(root);
}

const _nameOf = person_id => state.roster.find(p => p.person_id == person_id)?.display_name || person_id;

function _render(root) {
    root.innerHTML = _timesheetSectionHtml() + _missingSectionHtml();
    _wire(root);
}

// ---------------------------------------------------------------------------
// Timesheets awaiting approval
// ---------------------------------------------------------------------------

function _flagsFor(row) {
    const flags = [];
    if (row.reconstructed_count > 0) flags.push(trUI`${row.reconstructed_count} reconstructed`);
    if (row.target_seconds != null && row.total_seconds > row.target_seconds)
        flags.push(trUI`over by ${_hm(row.total_seconds - row.target_seconds)}`);
    return flags;
}

function _timesheetSectionHtml() {
    const cleanSelected = [...state.selected].some(key => state.queue.some(row =>
        `${row.person_id}|${row.week_start}` == key));
    return `<div class="tr-card">
        <div class="up t3">${trUI("Timesheets awaiting approval")}</div>
        ${state.queue.length ? state.queue.map(row => _timesheetRowHtml(row)).join("") :
            `<div class="tr-empty">${trUI("Nothing waiting.")}</div>`}
        ${cleanSelected ? _bulkBarHtml() : ""}
    </div>`;
}

function _timesheetRowHtml(row) {
    const flags = _flagsFor(row);
    const clean = flags.length == 0;
    const key = `${row.person_id}|${row.week_start}`;
    const open = state.openRow == key;
    return `<div class="tr-track-row" data-c7-row="${states.esc(key)}">
        ${clean ? `<label class="sm"><input type="checkbox" data-c7="select" data-key="${states.esc(key)}"
            aria-label="${trUI("Select")} · ${states.esc(_nameOf(row.person_id))} · ${states.esc(row.week_start)}"${state.selected.has(key) ? " checked" : ""}>
            ${trUI("Select")}</label>` :
            `<span style="display:inline-block;width:16px"></span>`}
        <span class="grow"><b>${states.esc(_nameOf(row.person_id))}</b> · ${states.esc(row.week_start)} – ${states.esc(row.week_end)}
            <br><span class="sm t3">${_hm(row.total_seconds)}${flags.length ?
                " · " + flags.map(f => `<span class="chip warn">${states.esc(f)}</span>`).join(" ") :
                ` · <span class="chip">${trUI("Clean")}</span>`}</span></span>
        ${clean ? `<button class="btn sm pri" data-c7="approve" data-key="${states.esc(key)}">${trUI("Approve")}</button>` :
            `<button class="btn sm" data-c7="open" data-key="${states.esc(key)}">${open ? trUI("Close") : trUI("Open")}</button>`}
    </div>
    ${open ? _returnFormHtml(row) : ""}`;
}

function _returnFormHtml(row) {
    const detail = state.openDetail;
    const byTask = detail?.totals?.by_task || [];
    const days = _weekDates(row.week_start);
    return `<div class="tr-panel" style="margin-top:4px">
        ${byTask.length ? `<div class="up t3">${trUI("Per-task totals")}</div>` +
            byTask.map(t => `<div class="sm">${states.esc(t.task_ref || trUI("(no task)"))} — ${_hm(t.seconds)}${
                t.reconstructed ? ` · <span class="chip warn">${trUI("reconstructed")}</span>` : ""}</div>`).join("") : ""}
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field grow">${trUI("Reason, shown to them")}
                <input class="inp" required id="c7-return-reason" placeholder="${trUI("Reason, shown to them")}"></label>
        </div>
        <div class="row wrap" style="gap:4px;margin-top:6px">
            <label class="sm"><input type="checkbox" id="c7-return-all"> ${trUI("Unlock the whole week")}</label>
            ${days.map(d => `<label class="sm"><input type="checkbox" data-c7-unlock="${d}"> ${d.slice(5)}</label>`).join("")}
        </div>
        <div class="sm t3" style="margin-top:4px">${trUI("Only the unlocked dates become editable again — select the whole week, or just the ones that need fixing.")}</div>
        <button class="btn sm danger" data-c7="do-return" data-person="${states.esc(row.person_id)}"
            data-week="${states.esc(row.week_start)}" style="margin-top:6px">${trUI("Return")}</button>
    </div>`;
}

function _bulkBarHtml() {
    const n = state.selected.size;
    if (!n) return "";
    return `<div class="tr-panel" style="margin-top:6px">
        <span class="sm">${trUI`${n} selected`}</span>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <button class="btn sm pri" data-c7="bulk-approve">${trUI("Approve selected")}</button>
            <label class="tw-field grow">${trUI("Reason for a bulk return")}
                <input class="inp" required id="c7-bulk-reason" placeholder="${trUI("Reason for a bulk return")}"></label>
            <button class="btn sm danger" data-c7="bulk-return">${trUI("Return selected with a note")}</button>
        </div>
        <div class="sm t3" style="margin-top:4px">${trUI("Approving is a signature — each lands in the audit log with your name and the totals as they stood. A bulk return reopens each selected week whole.")}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Not yet submitted
// ---------------------------------------------------------------------------

function _missingSectionHtml() {
    return `<div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("Not yet submitted")}</div>
        ${state.missing.length ? `<div class="row wrap"><span class="push"></span>
            <button class="btn sm" data-c7="remind-all">${trUI("Remind all missing")}</button></div>
            ${state.missing.map(m => _missingRowHtml(m)).join("")}` :
            `<div class="tr-empty">${trUI("Everyone's caught up.")}</div>`}
    </div>`;
}

function _missingRowHtml(missing) {
    const today = _today(), late = missing.week_end < today;
    const daysLate = late ? _daysBetween(missing.week_end, today) : null;
    return `<div class="tr-track-row">
        <span class="grow"><b>${states.esc(_nameOf(missing.person_id))}</b> · ${states.esc(missing.week_start)} – ${states.esc(missing.week_end)}
            <br><span class="sm t3">${late ? `<span class="chip warn">${trUI`${daysLate} day${englishSuffix(daysLate)} late`}</span>` : trUI("not yet due")}</span></span>
        <button class="btn sm" data-c7="nudge" data-person="${states.esc(missing.person_id)}"
            data-week="${states.esc(missing.week_start)}">${trUI("Nudge")}</button>
    </div>`;
}

// ---------------------------------------------------------------------------
// Leave requests awaiting approval
// ---------------------------------------------------------------------------

function _mountLeave(panel) {
    panel.innerHTML = `<div class="row">
        <h2 class="grow">${trUI("Leave requests awaiting approval")}</h2>
        <button class="btn sm" data-c7="leave-refresh">${trUI("Refresh")}</button>
    </div><div data-requests aria-live="polite">${states.loading({rows: 2})}</div>`;
    const list = panel.querySelector("[data-requests]"), refresh = panel.querySelector("[data-c7=leave-refresh]");
    let queue = null, editing = null, deciding = false, revision = 0;

    function draw() {
        refresh.disabled = !!editing;
        list.innerHTML = queue.length ? queue.map(row => _leaveRowHtml(row, editing)).join("") :
            `<div class="tr-empty">${trUI("Nothing waiting.")}</div>`;
    }

    async function reload() {
        if (!panel.isConnected || deciding || editing) return;
        const current = ++revision;
        refresh.disabled = true;
        const response = await _call(API_LEAVE, "pending");
        if (!panel.isConnected || current != revision) return;
        refresh.disabled = false;
        if (!Array.isArray(response?.queue)) {
            queue = null;
            list.innerHTML = states.error({title: trUI("Could not load leave requests"),
                what: trUI("Refresh to try again.")});
            states.bind(list, {retry: reload});
        } else if (JSON.stringify(response.queue) != JSON.stringify(queue)) {
            queue = response.queue;
            draw();
        }
    }

    refresh.onclick = reload;
    list.onclick = async event => {
        const button = event.target.closest("button[data-c7]");
        if (!button || deciding) return;
        const row = queue?.find(r => r.leave_request_id == button.dataset.id);
        if (!row) return;
        // Discard a poll started before an edit or decision. Keep the original
        // step and text on screen until a decision is confirmed or cancelled.
        ++revision;
        if (button.dataset.c7 == "leave-open") {
            editing = editing ? null : row.leave_request_id;
            draw();
            if (editing) list.querySelector("#c7-decline-reason").focus();
            else await reload();
            return;
        }
        const decline = button.dataset.c7 == "do-decline";
        const reason = decline ? list.querySelector("#c7-decline-reason").value.trim() : null;
        if (decline && !reason) {states.toast({message: trUI("A reason is required.")}); return;}
        deciding = panel.inert = true;
        const response = await _call(API_LEAVE, decline ? "decline" : "approve", {
            leave_request_id: row.leave_request_id, expected_step: row.step_index,
            ...(decline ? {reason} : {approve_as_exception: !!row.short_notice})});
        if (!panel.isConnected) return;
        deciding = panel.inert = false;
        refresh.disabled = !!editing;
        if (!response) return;
        states.toast({message: decline ? trUI("Declined.") : response.final ? trUI("Approved.") :
            trUI("Step approved. Waiting for the next approver.")});
        queue = editing = null;
        list.innerHTML = states.loading({rows: 1});
        await reload();
    };
    const timer = setInterval(() => {
        if (!panel.isConnected) return clearInterval(timer);
        if (!document.hidden && !refresh.disabled) reload();
    }, 10000);
    return reload();
}

function _leaveRowHtml(request, editing) {
    const key = request.leave_request_id, open = editing == key;
    const waitingDays = request.submitted_at ? Math.floor((Date.now()/1000 - request.submitted_at) / 86400) : null;
    const type = request.leave_type_label && request.leave_type_label != request.leave_type ?
        `${request.leave_type_label} (${request.leave_type})` : request.leave_type;
    const step = {manager: trUI("Manager"), hr: trUI("HR"), manager_or_hr: trUI("Manager or HR"),
        management_review: trUI("Management")}[request.step] || request.step;
    return `<div class="tr-track-row wrap">
        <span class="grow" style="overflow-wrap:anywhere"><b>${states.esc(request.display_name || request.person_id)}</b> · ${states.esc(type)} ·
            ${states.esc(request.from_date)} – ${states.esc(request.to_date)} (${states.esc(request.days_deducted)}d${request.duration == "am" ? trUI(" · first half") : request.duration == "pm" ? trUI(" · second half") : ""})
            <br><span class="sm t2" style="white-space:pre-wrap">${request.reason ? trUI`Reason · ${states.esc(request.reason)}` : trUI("No reason provided")}</span>
            <br><span class="sm t3">${trUI`step ${states.esc(request.manager_unavailable ? trUI("HR review · manager unavailable") : step)}${
                request.short_notice ? ` · <span class="chip warn">${trUI("short notice")}</span>` : ""}${
                request.proof_provided ? ` · <span class="chip">${trUI("proof provided")}</span>` : ""}${
                waitingDays != null ? trUI` · waiting ${waitingDays}d` : ""}`}</span></span>
        <button class="btn sm pri" data-c7="leave-approve" data-id="${states.esc(key)}" ${editing ? "disabled" : ""}>${request.short_notice ? trUI("Approve as exception") : trUI("Approve")}</button>
        <button class="btn sm" data-c7="leave-open" data-id="${states.esc(key)}" ${editing && !open ? "disabled" : ""}>${open ? trUI("Close") : trUI("Decline")}</button>
    </div>
    ${open ? _leaveDeclineFormHtml(key) : ""}`;
}

function _leaveDeclineFormHtml(leaveRequestId) {
    return `<div class="tr-panel" style="margin-top:4px">
        <div class="row wrap" style="gap:6px">
            <label class="tw-field grow">${trUI("Reason for declining")}
                <input class="inp" required id="c7-decline-reason" placeholder="${trUI("Reason, required")}"></label>
            <button class="btn sm danger" data-c7="do-decline" data-id="${states.esc(leaveRequestId)}">${trUI("Decline")}</button>
        </div>
    </div>`;
}

// ---------------------------------------------------------------------------

function _wire(root) {
    for (const box of root.querySelectorAll("[data-c7=\"select\"]")) box.addEventListener("change", _ => {
        const key = box.getAttribute("data-key");
        if (box.checked) state.selected.add(key); else state.selected.delete(key);
        _render(root);
    });

    for (const button of root.querySelectorAll("[data-c7=\"approve\"]")) button.addEventListener("click", async _ => {
        const [subject_person_id, week_start] = button.getAttribute("data-key").split("|");
        const result = await _rest("approve", {subject_person_id, week_start});
        if (result) {states.toast({message: trUI("Approved.")}); state.selected.delete(button.getAttribute("data-key"));
            await _reloadTimesheets(root);}
    });

    for (const button of root.querySelectorAll("[data-c7=\"open\"]")) button.addEventListener("click", async _ => {
        const key = button.getAttribute("data-key");
        if (state.openRow == key) {state.openRow = null; state.openDetail = null; _render(root); return;}
        const [subject_person_id, week_start] = key.split("|");
        const detail = await _rest("read_other", {subject_person_id, week_start});
        if (!detail) return;
        state.openRow = key; state.openDetail = detail; _render(root);
    });

    root.querySelector("[data-c7=\"do-return\"]")?.addEventListener("click", async _ => {
        const button = root.querySelector("[data-c7=\"do-return\"]");
        const subject_person_id = button.getAttribute("data-person"), week_start = button.getAttribute("data-week");
        const reason = root.querySelector("#c7-return-reason").value.trim();
        if (!reason) {states.toast({message: trUI("A reason is required.")}); return;}
        const whole = root.querySelector("#c7-return-all")?.checked;
        const picked = [...root.querySelectorAll("[data-c7-unlock]:checked")].map(box => box.getAttribute("data-c7-unlock"));
        const unlock_dates = whole ? _weekDates(week_start) : picked;
        if (!unlock_dates.length) {states.toast({message: trUI("Select at least one date to unlock, or the whole week.")}); return;}
        const result = await _rest("return", {subject_person_id, week_start, reason, unlock_dates});
        if (result) {states.toast({message: trUI("Returned.")}); await _reloadTimesheets(root);}
    });

    root.querySelector("[data-c7=\"bulk-approve\"]")?.addEventListener("click", async _ => {
        const items = [...state.selected].map(key => {
            const [subject_person_id, week_start] = key.split("|"); return {subject_person_id, week_start};});
        const confirmed = await states.confirmAction({title: trUI`Approve ${items.length} timesheet(s)?`,
            body: trUI("Each approval is its own signature in the audit log with the totals as they stood."),
            confirmLabel: trUI("Approve")});
        if (!confirmed) return;
        const result = await _rest("approve_many", {items});
        if (!result) return;
        states.toast({message: trUI`Approved ${result.succeeded.length}.${result.failed.length ? trUI` ${result.failed.length} failed.` : ""}`});
        state.selected.clear(); await _reloadTimesheets(root);
    });

    root.querySelector("[data-c7=\"bulk-return\"]")?.addEventListener("click", async _ => {
        const reason = root.querySelector("#c7-bulk-reason").value.trim();
        if (!reason) {states.toast({message: trUI("A reason is required.")}); return;}
        const items = [...state.selected].map(key => {
            const [subject_person_id, week_start] = key.split("|"); return {subject_person_id, week_start};});
        const result = await _rest("return_many", {items, reason});
        if (!result) return;
        states.toast({message: trUI`Returned ${result.succeeded.length}.${result.failed.length ? trUI` ${result.failed.length} failed.` : ""}`});
        state.selected.clear(); await _reloadTimesheets(root);
    });

    root.querySelector("[data-c7=\"remind-all\"]")?.addEventListener("click", async _ => {
        for (const missing of state.missing) await _call(API_NOTIF, "notify", {category: "timesheet_reminder",
            recipient_person_id: missing.person_id, payload: {week_start: missing.week_start}, object_ref: missing.week_start});
        states.toast({message: trUI("Recorded.")});
    });
    for (const button of root.querySelectorAll("[data-c7=\"nudge\"]")) button.addEventListener("click", async _ => {
        const result = await _call(API_NOTIF, "notify", {category: "timesheet_reminder",
            recipient_person_id: button.getAttribute("data-person"),
            payload: {week_start: button.getAttribute("data-week")}, object_ref: button.getAttribute("data-week")});
        if (result) states.toast({message: trUI("Recorded.")});
    });
}

const _rest = (op, extra = {}) => _call(API_TIME, op, extra);

async function _call(api, op, extra = {}) {
    let response;
    try {
        const decision = api == API_LEAVE && ["approve", "decline"].includes(op);
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${decision ? "leavepost" : api}`, decision ? "POST" : "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (api != API_LEAVE || op != "pending") states.toast({message: response?.reason || trUI`The ${api} service did not respond.`, ms: 8000});
        return null;
    }
    return response;
}

/**
 * L3 — data governance: export, retention & erasure. Admin-facing throughout
 * (data.manage_requests/data.erase/person_data.export, matching the surface's
 * own gate in shell.js). H5 (disclosure.mjs) stays every person's own
 * "download everything" / "what your manager sees" screen, self only — this
 * screen is the other half: the DPO's request queue, legal holds, executing
 * an erasure, and now exporting *someone else's* record for whoever holds
 * person_data.export (a manager/HR/admin DSAR fulfilment action — no
 * wireframe ever mocked this specific screen, designed from the capability's
 * own label plus this screen's existing erasure-tab pattern).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {userZone, localDate} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API = "data", API_CALENDAR = "calendar", API_DISCLOSURE = "disclosure";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();
const _when = ts => ts ? new Date(ts*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()}) : "—";

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    state = {root, tab: "requests", roster: null, requestFormOpen: false, holdFormOpen: false,
        erasePersonId: "", preview: null, exportPersonId: ""};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page tr">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "requests" ? " on" : ""}" data-dg="tab" data-tab="requests">${trUI("Requests")}</button>
            <button class="tr-tab${state.tab == "erasure" ? " on" : ""}" data-dg="tab" data-tab="erasure">${trUI("Erasure")}</button>
            <button class="tr-tab${state.tab == "holds" ? " on" : ""}" data-dg="tab" data-tab="holds">${trUI("Legal holds")}</button>
            <button class="tr-tab${state.tab == "export" ? " on" : ""}" data-dg="tab" data-tab="export">${trUI("Export")}</button>
        </div>
        <div class="tr-view" id="dg-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-dg=\"tab\"]"))
        button.addEventListener("click", _ => {state.tab = button.getAttribute("data-tab"); _view();});

    const view = root.querySelector("#dg-view");
    try {
        if (!state.roster) state.roster = (await _call(API_CALENDAR, "roster", {date: _today()}))?.roster || [];
        if (state.tab == "erasure") return await _erasure(view);
        if (state.tab == "holds") return await _holds(view);
        if (state.tab == "export") return await _export(view);
        return await _requests(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load data governance"), what: err.message,
            safe: trUI("Nothing was changed."), reference: `L3-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

const _nameOf = person_id => state.roster.find(p => p.person_id == person_id)?.display_name || person_id;

// ---------------------------------------------------------------------------
// Requests — the DPO queue
// ---------------------------------------------------------------------------

const STATUS_COLOR = {open: "var(--dawn)", completed: "var(--mint)", blocked: "var(--ember)"};

async function _requests(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("requests");
    if (!result) return;
    _renderRequests(root, result.requests);
}

function _renderRequests(root, requests) {
    root.innerHTML = `
        <div class="row wrap"><span class="push"></span>
            <button class="btn pri" data-dg="new-request">${state.requestFormOpen ? trUI("Close") : trUI("+ New request")}</button>
        </div>
        ${state.requestFormOpen ? _newRequestHtml() : ""}

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("The queue — sorted by due date")}</div>
            ${requests.length ? requests.map(r => `<div class="tr-track-row" style="align-items:flex-start">
                <span class="grow"><b>${states.esc(r.request_type)}</b> — ${states.esc(_nameOf(r.subject_person_id))}
                    <br><span class="sm t3">${trUI`due ${states.esc(r.due_date)} · requested by ${states.esc(r.requested_by || "—")}${
                        r.notes ? ` · ${states.esc(r.notes)}` : ""}`}</span></span>
                <span class="sm" style="color:${STATUS_COLOR[r.status]||"var(--t3)"}">${states.esc(statusLabel(r.status))}</span>
                ${r.status == "open" ? `<button class="btn" data-dg="complete" data-id="${states.esc(r.request_id)}" style="padding:3px 7px">${trUI("Complete")}</button>
                <button class="btn" data-dg="block" data-id="${states.esc(r.request_id)}" style="padding:3px 7px">${trUI("Block")}</button>` : ""}
            </div>`).join("") : `<div class="tr-empty">${trUI("Nothing on the queue.")}</div>`}
        </div>`;

    root.querySelector("[data-dg=\"new-request\"]").addEventListener("click", _ => {
        state.requestFormOpen = !state.requestFormOpen; _renderRequests(root, requests);});
    if (state.requestFormOpen) _wireNewRequest(root, requests);

    for (const button of root.querySelectorAll("[data-dg=\"complete\"]")) button.addEventListener("click", async _ => {
        const notes = prompt(trUI("Notes (optional):")) || undefined;
        const result = await _rest("complete_request", {request_id: button.getAttribute("data-id"), status: "completed", notes});
        if (result) {states.toast({message: trUI("Marked complete.")}); await _requests(root);}
    });
    for (const button of root.querySelectorAll("[data-dg=\"block\"]")) button.addEventListener("click", async _ => {
        const notes = prompt(trUI("Why is this request blocked?"));
        if (!notes) return;
        const result = await _rest("complete_request", {request_id: button.getAttribute("data-id"), status: "blocked", notes});
        if (result) {states.toast({message: trUI("Marked blocked.")}); await _requests(root);}
    });
}

function _newRequestHtml() {
    return `<div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("New request")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Request type")}
                <select required class="inp" id="dg-req-type">
                    <option value="access">${trUI("Access")}</option>
                    <option value="erasure">${trUI("Erasure")}</option>
                    <option value="rectification">${trUI("Rectification")}</option>
                </select></label>
            <label class="tw-field">${trUI("Data subject")}
                <select required class="inp" id="dg-req-subject">${state.roster.map(p =>
                    `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
            <label class="tw-field">${trUI("Due date")}<input required class="inp" id="dg-req-due" type="date"></label>
        </div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Requested by (name)")}<input data-optional class="inp" id="dg-req-requested-by"></label>
            <label class="tw-field grow">${trUI("Notes")}<input data-optional class="inp" id="dg-req-notes"></label>
            <button class="btn pri" data-dg="do-new-request">${trUI("Open request")}</button>
        </div>
    </div>`;
}

function _wireNewRequest(root, requests) {
    root.querySelector("[data-dg=\"do-new-request\"]").addEventListener("click", async _ => {
        const request_type = root.querySelector("#dg-req-type").value;
        const subject_person_id = root.querySelector("#dg-req-subject").value;
        const due_date = root.querySelector("#dg-req-due").value;
        const requested_by = root.querySelector("#dg-req-requested-by").value.trim() || undefined;
        const notes = root.querySelector("#dg-req-notes").value.trim() || undefined;
        if (!due_date) {states.toast({message: trUI("A due date is required.")}); return;}
        const result = await _rest("create_request", {request_type, subject_person_id, due_date, requested_by, notes});
        if (result) {states.toast({message: trUI("Request opened.")}); state.requestFormOpen = false; await _requests(root);}
    });
}

// ---------------------------------------------------------------------------
// Erasure — preview the three-way split, then execute
// ---------------------------------------------------------------------------

async function _erasure(root) {
    root.innerHTML = `
        <div class="row wrap" style="gap:6px">
            <label class="tw-field">${trUI("Person")}
                <select required class="inp" id="dg-erase-person">
                    <option value="">${trUI("Select a person…")}</option>
                    ${state.roster.map(p => `<option value="${states.esc(p.person_id)}"${
                        p.person_id == state.erasePersonId ? " selected" : ""}>${states.esc(p.display_name)}</option>`).join("")}
                </select></label>
            <button class="btn pri" data-dg="preview">${trUI("Preview")}</button>
        </div>
        <div id="dg-erase-result" style="margin-top:10px"></div>`;

    root.querySelector("[data-dg=\"preview\"]").addEventListener("click", async _ => {
        const person_id = root.querySelector("#dg-erase-person").value;
        if (!person_id) {states.toast({message: trUI("Select a person first.")}); return;}
        state.erasePersonId = person_id;
        const result = await _rest("preview_erasure", {person_id});
        if (!result) return;
        state.preview = result.preview;
        _renderPreview(root);
    });

    if (state.preview && state.erasePersonId) _renderPreview(root);
}

function _renderPreview(root) {
    const container = root.querySelector("#dg-erase-result");
    const preview = state.preview;
    const personName = _nameOf(state.erasePersonId);
    if (preview.already_pseudonymised) {
        container.innerHTML = `<div class="tr-empty">${trUI`${states.esc(personName)} was already erased.`}</div>`;
        return;
    }

    const bucket = (title, color, rows, renderRow) => `<div class="tr-card" style="margin-top:10px${color ? `;border-color:${color}` : ""}">
        <div class="up t3"${color ? ` style="color:${color}"` : ""}>${states.esc(title)}</div>
        ${rows.length ? rows.map(renderRow).join("") : `<div class="tr-empty">${trUI("None.")}</div>`}
    </div>`;

    container.innerHTML = `
        ${bucket(trUI("Erased"), "var(--mint)", preview.erased, e => `<div class="tr-track-row">
            <span class="grow">${states.esc(e.entity)}</span><span class="sm t3">${e.count}</span></div>`)}
        ${bucket(trUI("Pseudonymised (informational — the person row alone is what pseudonymises these)"), null, preview.pseudonymised,
            e => `<div class="tr-track-row"><span class="grow">${states.esc(e.entity)}</span><span class="sm t3">${e.count}</span></div>`)}
        ${bucket(trUI("Blocked"), "var(--ember)", preview.blocked, b => `<div class="tr-track-row">
            <span class="grow">${states.esc(b.entity)}</span><span class="sm t3">${states.esc(b.reason)} · ${b.count}</span></div>`)}

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Execute")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field grow">${trUI("Reason")}<input required class="inp" id="dg-erase-reason"></label>
            </div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="sm t3"><input type="checkbox" id="dg-erase-stepup" required> ${trUI("I have re-authenticated for this action")}</label>
                <button class="btn danger" data-dg="execute">${trUI("Execute erasure")}</button>
            </div>
        </div>`;

    container.querySelector("[data-dg=\"execute\"]").addEventListener("click", async _ => {
        const reason = container.querySelector("#dg-erase-reason").value.trim();
        const step_up_verified = container.querySelector("#dg-erase-stepup").checked;
        if (!reason) {states.toast({message: trUI("A reason is required.")}); return;}
        if (!step_up_verified) {states.toast({message: trUI("Confirm re-authentication before executing — this is irreversible.")}); return;}

        const confirmed = await states.confirmDestructive({title: trUI`Erase ${personName}?`,
            body: trUI("Their name, email and timezone are cleared. The rows below are deleted outright. This cannot be undone."),
            collateral: preview.erased.map(e => `${e.entity}: ${e.count}`),
            confirmLabel: trUI("Erase")});
        if (!confirmed) return;

        const result = await _rest("execute_erasure", {person_id: state.erasePersonId, reason, step_up_verified: true});
        if (result) {
            states.toast({message: trUI`${personName} erased.`});
            state.preview = null; state.erasePersonId = "";
            await _erasure(root);
        }
    });
}

// ---------------------------------------------------------------------------
// Legal holds
// ---------------------------------------------------------------------------

async function _holds(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("legal_holds");
    if (!result) return;
    _renderHolds(root, result.holds);
}

function _renderHolds(root, holds) {
    root.innerHTML = `
        <div class="row wrap"><span class="push"></span>
            <button class="btn pri" data-dg="new-hold">${state.holdFormOpen ? trUI("Close") : trUI("+ Place hold")}</button>
        </div>
        ${state.holdFormOpen ? _newHoldHtml() : ""}

        <div class="tr-card" style="margin-top:10px">
            ${holds.length ? holds.map(h => `<div class="tr-track-row" style="align-items:flex-start">
                <span class="grow"><b>${states.esc(_nameOf(h.person_id))}</b> — ${states.esc(h.entity || trUI("all entities"))}
                    <br><span class="sm t3">${trUI`${states.esc(h.reason)} · placed by ${states.esc(_nameOf(h.placed_by))} on ${_when(h.placed_at)}${
                        h.released_at ? trUI` · released ${_when(h.released_at)}` : ""}`}</span></span>
                ${!h.released_at ? `<button class="btn" data-dg="release" data-id="${states.esc(h.hold_id)}" style="padding:3px 7px">${trUI("Release")}</button>` : ""}
            </div>`).join("") : `<div class="tr-empty">${trUI("No legal holds.")}</div>`}
        </div>`;

    root.querySelector("[data-dg=\"new-hold\"]").addEventListener("click", _ => {
        state.holdFormOpen = !state.holdFormOpen; _renderHolds(root, holds);});
    if (state.holdFormOpen) _wireNewHold(root, holds);

    for (const button of root.querySelectorAll("[data-dg=\"release\"]")) button.addEventListener("click", async _ => {
        const result = await _rest("release_hold", {hold_id: button.getAttribute("data-id")});
        if (result) {states.toast({message: trUI("Released.")}); await _holds(root);}
    });
}

function _newHoldHtml() {
    return `<div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("Place a legal hold")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Person")}
                <select required class="inp" id="dg-hold-person">${state.roster.map(p =>
                    `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
            <label class="tw-field">${trUI("Entity")}<input data-optional class="inp" id="dg-hold-entity" placeholder="${trUI("Entity (blank = everything)")}" style="width:220px"></label>
        </div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field grow">${trUI("Reason")}<input required class="inp" id="dg-hold-reason"></label>
            <button class="btn pri" data-dg="do-hold">${trUI("Place hold")}</button>
        </div>
    </div>`;
}

function _wireNewHold(root, holds) {
    root.querySelector("[data-dg=\"do-hold\"]").addEventListener("click", async _ => {
        const person_id = root.querySelector("#dg-hold-person").value;
        const entity = root.querySelector("#dg-hold-entity").value.trim() || undefined;
        const reason = root.querySelector("#dg-hold-reason").value.trim();
        if (!reason) {states.toast({message: trUI("A reason is required.")}); return;}
        const result = await _rest("place_hold", {person_id, entity, reason});
        if (result) {states.toast({message: trUI("Hold placed.")}); state.holdFormOpen = false; await _holds(root);}
    });
}

// ---------------------------------------------------------------------------
// Export — another person's data, for whoever holds person_data.export
// ---------------------------------------------------------------------------

function _export(root) {
    root.innerHTML = `
        <div class="row wrap" style="gap:6px">
            <label class="tw-field">${trUI("Person")}
                <select required class="inp" id="dg-export-person">
                    <option value="">${trUI("Select a person…")}</option>
                    ${state.roster.map(p => `<option value="${states.esc(p.person_id)}"${
                        p.person_id == state.exportPersonId ? " selected" : ""}>${states.esc(p.display_name)}</option>`).join("")}
                </select></label>
        </div>
        <div class="tr-card" style="margin-top:10px">
            <div class="row wrap" style="gap:6px">
                <label class="tw-field grow">${trUI("Reason")}<input required class="inp" id="dg-export-reason"></label>
            </div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="sm t3"><input type="checkbox" id="dg-export-stepup" required> ${trUI("I have re-authenticated for this action")}</label>
                <button class="btn pri" data-dg="do-export">${trUI("Export")}</button>
            </div>
            <div class="sm t3" style="margin-top:6px">${trUI("Downloads their full record as a JSON file — the same\n                bundle they can download themselves from their own \"What your manager sees\" screen. Always\n                logged as a signature, with the reason.")}</div>
        </div>`;

    root.querySelector("[data-dg=\"do-export\"]").addEventListener("click", async _ => {
        const person_id = root.querySelector("#dg-export-person").value;
        const reason = root.querySelector("#dg-export-reason").value.trim();
        const step_up_verified = root.querySelector("#dg-export-stepup").checked;
        if (!person_id) {states.toast({message: trUI("Select a person first.")}); return;}
        if (!reason) {states.toast({message: trUI("A reason is required.")}); return;}
        if (!step_up_verified) {states.toast({message: trUI("Confirm re-authentication before exporting.")}); return;}

        const personName = _nameOf(person_id);
        const confirmed = await states.confirmAction({title: trUI`Export ${personName}'s data?`,
            body: trUI("Their full record downloads as a JSON file, and this is recorded in the audit log with your name and the reason."),
            confirmLabel: trUI("Export")});
        if (!confirmed) return;

        state.exportPersonId = person_id;
        const response = await _call(API_DISCLOSURE, "export_other", {person_id, reason, step_up_verified: true});
        if (!response) return;
        const {result, ...bundle} = response;   // the raw API envelope never belongs in the downloaded file
        _downloadBundle(bundle, person_id);
        states.toast({message: trUI`${personName}'s data exported.`});
    });
}

function _downloadBundle(bundle, person_id) {
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {type: "application/json"});
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `teleworkr-person-data-${person_id}-${_today()}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
}

// ---------------------------------------------------------------------------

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

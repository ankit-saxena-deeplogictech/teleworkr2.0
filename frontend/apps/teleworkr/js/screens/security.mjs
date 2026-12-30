/**
 * L4 — sessions & devices, and incident mode. My sessions (everyone with
 * session.read_own — every built-in role but guest) is the default tab;
 * Detection and Incidents only appear when the viewer also holds
 * session.manage / incident.manage — same per-capability internal
 * tabbing wellbeing.mjs already established, not a role fork.
 *
 * "Sign out" and bulk revoke mark the session record. Tokens are verified
 * statelessly against an external IdP with no revocation-list check on
 * the per-request auth path, so this is durable evidence of the action,
 * not a live kill switch — stated in the UI, not hidden.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {userZone, localDate} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API = "security", API_CALENDAR = "calendar";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();
const _when = ts => ts ? new Date(ts*1000).toLocaleString(uiLanguage, {timeZone: userZone()}) : "—";

const SIGNAL_LABELS = {new_device: trUI("new device"), outside_declared_window: trUI("outside declared working window")};

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const caps = (await import("../shell.mjs")).shell.projection?.capabilities || [];
    state = {root, tab: "mine", canManageSessions: caps.includes("session.manage"),
        canManageIncidents: caps.includes("incident.manage"), roster: null,
        newIncidentOpen: false, openIncidentId: null};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page tr">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "mine" ? " on" : ""}" data-sc="tab" data-tab="mine">${trUI("My sessions")}</button>
            ${state.canManageSessions ? `<button class="tr-tab${state.tab == "detection" ? " on" : ""}" data-sc="tab" data-tab="detection">${trUI("Detection")}</button>` : ""}
            ${state.canManageIncidents ? `<button class="tr-tab${state.tab == "incidents" ? " on" : ""}" data-sc="tab" data-tab="incidents">${trUI("Incidents")}</button>` : ""}
        </div>
        <div class="tr-view" id="sc-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-sc=\"tab\"]"))
        button.addEventListener("click", _ => {state.tab = button.getAttribute("data-tab"); _view();});

    const view = root.querySelector("#sc-view");
    try {
        if (state.tab == "detection" && state.canManageSessions) return await _detection(view);
        if (state.tab == "incidents" && state.canManageIncidents) {
            if (!state.roster) state.roster = (await _call(API_CALENDAR, "roster", {date: _today()}))?.roster || [];
            return await _incidents(view);
        }
        return await _mine(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load sessions & security"), what: err.message,
            safe: trUI("Nothing was changed."), reference: `L4-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

const _nameOf = person_id => state.roster.find(p => p.person_id == person_id)?.display_name || person_id;
const _signalText = signals => signals.length ? signals.map(s => SIGNAL_LABELS[s] || s).join(", ") : "none";

// ---------------------------------------------------------------------------
// My sessions
// ---------------------------------------------------------------------------

async function _mine(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("my_sessions");
    if (!result) return;
    _renderMine(root, result.sessions);
}

function _renderMine(root, sessionRows) {
    root.innerHTML = `<div class="tr-card">
        <div class="up t3">${trUI("Your sessions")}</div>
        ${sessionRows.length ? sessionRows.map(s => `<div class="tr-track-row">
            <span class="grow"><b>${states.esc(trUI(s.device_label))}</b> — ${states.esc(s.ip || trUI("unknown address"))}
                <br><span class="sm t3">${trUI`signed in ${_when(s.signed_in_at)}${s.revoked_at ? trUI` · signed out ${_when(s.revoked_at)}` : ""}${
                    s.signals.length ? ` · ${states.esc(_signalText(s.signals))}` : ""}`}</span></span>
            ${!s.revoked_at ? `<button class="btn" data-sc="sign-out" data-id="${states.esc(s.session_id)}" style="padding:3px 7px">${trUI("Sign out")}</button>` :
                `<span class="sm t3">${trUI("signed out")}</span>`}
        </div>`).join("") : `<div class="tr-empty">${trUI("No sessions recorded yet.")}</div>`}
        <div class="sm t3" style="margin-top:8px">${trUI("Signing out marks the record — tokens are verified against an external identity provider with no live revocation list, so this is the durable evidence of the action, not an instant kill switch.")}</div>
    </div>`;

    for (const button of root.querySelectorAll("[data-sc=\"sign-out\"]")) button.addEventListener("click", async _ => {
        const result = await _rest("sign_out", {session_id: button.getAttribute("data-id")});
        if (result) {states.toast({message: trUI("Signed out.")}); await _mine(root);}
    });
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const TIER_COLOR = {review: "var(--ember)", quiet: "var(--t3)"};

async function _detection(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    if (!state.roster) state.roster = (await _call(API_CALENDAR, "roster", {date: _today()}))?.roster || [];
    const result = await _rest("detection_feed");
    if (!result) return;
    _renderDetection(root, result.sessions);
}

function _renderDetection(root, sessionRows) {
    root.innerHTML = `<div class="tr-card">
        <div class="up t3">${trUI("Recent sign-ins — last 14 days")}</div>
        ${sessionRows.length ? sessionRows.map(s => `<div class="tr-track-row">
            <span class="grow"><b>${states.esc(s.display_name || s.email)}</b> — ${states.esc(trUI(s.device_label))} · ${states.esc(s.ip || trUI("unknown address"))}
                <br><span class="sm t3">${_when(s.signed_in_at)} · ${states.esc(_signalText(s.signals))}</span></span>
            <span class="sm" style="color:${TIER_COLOR[s.tier]}">${states.esc(s.tier)}</span>
        </div>`).join("") : `<div class="tr-empty">${trUI("No sign-ins in the window.")}</div>`}
    </div>

    <div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("Bulk revoke")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Revoke sessions for")}
                <select required class="inp" id="sc-revoke-target">
                    <option value="person">${trUI("One person")}</option>
                    <option value="role">${trUI("Everyone holding a role")}</option>
                    <option value="org">${trUI("The whole org")}</option>
                </select></label>
            <label class="tw-field">${trUI("Person")}
                <select required class="inp" id="sc-revoke-person" style="width:200px">${state.roster.map(p =>
                    `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
            <label class="tw-field">${trUI("Role name")}<input required class="inp" id="sc-revoke-role" style="width:160px"></label>
        </div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field grow">${trUI("Reason")}<input data-optional class="inp" id="sc-revoke-reason"></label>
            <button class="btn danger" data-sc="do-revoke">${trUI("Revoke")}</button>
        </div>
    </div>`;

    const targetSelect = root.querySelector("#sc-revoke-target");
    const personSelect = root.querySelector("#sc-revoke-person");
    const roleInput = root.querySelector("#sc-revoke-role");
    const refresh = _ => {
        personSelect.closest("label").style.display = targetSelect.value == "person" ? "" : "none";
        roleInput.closest("label").style.display = targetSelect.value == "role" ? "" : "none";
    };
    targetSelect.addEventListener("change", refresh); refresh();

    root.querySelector("[data-sc=\"do-revoke\"]").addEventListener("click", async _ => {
        const target = targetSelect.value;
        const reason = root.querySelector("#sc-revoke-reason").value.trim();
        const label = target == "person" ? _nameOf(personSelect.value) : target == "role" ? trUI`everyone holding ${roleInput.value}` : trUI("the whole org");
        const confirmed = await states.confirmDestructive({title: trUI`Revoke sessions for ${label}?`,
            body: trUI("This marks every one of their active sessions revoked."), confirmLabel: trUI("Revoke")});
        if (!confirmed) return;
        const result = await _rest("revoke_for", {person_id: target == "person" ? personSelect.value : undefined,
            role_name: target == "role" ? roleInput.value.trim() : undefined, whole_org: target == "org" || undefined, reason});
        if (result) {states.toast({message: trUI`Revoked ${result.revoked_count} session(s).`}); await _detection(root);}
    });
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

async function _incidents(root) {
    if (state.openIncidentId) return await _incidentDetail(root);
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("incidents");
    if (!result) return;
    _renderIncidents(root, result.incidents);
}

function _renderIncidents(root, incidentRows) {
    root.innerHTML = `
        <div class="row wrap"><span class="push"></span>
            <button class="btn pri" data-sc="new-incident">${state.newIncidentOpen ? trUI("Close") : trUI("+ New incident")}</button>
        </div>
        ${state.newIncidentOpen ? `<div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("New incident")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field grow">${trUI("Title")}<input required class="inp" id="sc-incident-title"></label>
                <label class="tw-field">${trUI("First aware on")}<input data-optional class="inp" id="sc-incident-aware" type="date" title="${trUI("First aware on (optional, defaults to now)")}"></label>
                <button class="btn pri" data-sc="do-open-incident">${trUI("Open")}</button>
            </div>
        </div>` : ""}

        <div class="tr-card" style="margin-top:10px">
            ${incidentRows.length ? incidentRows.map(i => `<div class="tr-track-row">
                <span class="grow"><b>${states.esc(i.title)}</b>
                    <br><span class="sm t3">${trUI`opened ${_when(i.opened_at)}${i.closed_at ? trUI` · closed ${_when(i.closed_at)}` : ""}`}</span></span>
                <span class="sm" style="color:${i.status == "open" ? "var(--ember)" : "var(--mint)"}">${states.esc(statusLabel(i.status))}</span>
                <button class="btn" data-sc="open-incident" data-id="${states.esc(i.incident_id)}" style="padding:3px 7px">${trUI("Open")}</button>
            </div>`).join("") : `<div class="tr-empty">${trUI("No incidents recorded.")}</div>`}
        </div>`;

    root.querySelector("[data-sc=\"new-incident\"]").addEventListener("click", _ => {
        state.newIncidentOpen = !state.newIncidentOpen; _renderIncidents(root, incidentRows);});
    root.querySelector("[data-sc=\"do-open-incident\"]")?.addEventListener("click", async _ => {
        const title = root.querySelector("#sc-incident-title").value.trim();
        const awareDate = root.querySelector("#sc-incident-aware").value;
        if (!title) {states.toast({message: trUI("A title is required.")}); return;}
        const awareness_at = awareDate ? Math.floor(Date.parse(`${awareDate}T00:00:00Z`)/1000) : undefined;
        const result = await _rest("open_incident", {title, awareness_at});
        if (result) {states.toast({message: trUI("Incident opened.")}); state.newIncidentOpen = false;
            state.openIncidentId = result.incident.incident_id; await _incidents(root);}
    });
    for (const button of root.querySelectorAll("[data-sc=\"open-incident\"]")) button.addEventListener("click", _ => {
        state.openIncidentId = button.getAttribute("data-id"); _incidents(root);});
}

async function _incidentDetail(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("incident_detail", {incident_id: state.openIncidentId});
    if (!result) return;
    _renderIncidentDetail(root, result);
}

function _renderIncidentDetail(root, {incident, actions, regulatory_clock_seconds, regulatory_clock_breached}) {
    const clockHours = Math.floor(regulatory_clock_seconds / 3600);
    root.innerHTML = `
        <div class="row wrap"><button class="btn" data-sc="back">${trUI("← All incidents")}</button></div>

        <div class="tr-card" style="margin-top:10px${regulatory_clock_breached ? ";border-color:var(--ember)" : ""}">
            <div class="up t3">${states.esc(incident.title)} — <span style="color:${incident.status == "open" ? "var(--ember)" : "var(--mint)"}">${states.esc(statusLabel(incident.status))}</span></div>
            <div class="sm t3" style="margin-top:4px">${trUI`Regulatory clock: ${clockHours}h since awareness${
                regulatory_clock_breached ? ` — <b style="color:var(--ember)">${trUI("past 72h")}</b>` : trUI(" (72h limit)")}`}</div>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Timeline")}</div>
            ${actions.length ? actions.map(a => `<div class="tr-track-row">
                <span class="grow"><b>${states.esc(statusLabel(a.kind))}</b> — ${states.esc(JSON.stringify(a.detail))}</span>
                <span class="sm t3">${_when(a.occurred_at)}</span>
            </div>`).join("") : `<div class="tr-empty">${trUI("No actions logged yet.")}</div>`}
        </div>

        ${incident.status == "open" ? `
        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Contain")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field">${trUI("Revoke sessions for")}
                    <select required class="inp" id="sc-contain-target">
                        <option value="person">${trUI("One person")}</option>
                        <option value="role">${trUI("Everyone holding a role")}</option>
                        <option value="org">${trUI("The whole org")}</option>
                    </select></label>
                <label class="tw-field">${trUI("Person")}
                    <select required class="inp" id="sc-contain-person" style="width:200px">${state.roster.map(p =>
                        `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
                <label class="tw-field">${trUI("Role name")}<input required class="inp" id="sc-contain-role" style="width:140px"></label>
                <label class="tw-field grow">${trUI("Reason")}<input data-optional class="inp" id="sc-contain-reason"></label>
                <button class="btn danger" data-sc="do-contain">${trUI("Revoke sessions")}</button>
            </div>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Assess — what did this person touch")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field">${trUI("Person")}
                    <select required class="inp" id="sc-assess-person" style="width:200px">${state.roster.map(p =>
                        `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
                <label class="tw-field">${trUI("From")}<input required class="inp" id="sc-assess-from" type="date"></label>
                <label class="tw-field">${trUI("To")}<input required class="inp" id="sc-assess-to" type="date"></label>
                <button class="btn" data-sc="do-assess">${trUI("Assess")}</button>
            </div>
            <div id="sc-assess-result" class="sm t3" style="margin-top:6px"></div>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Notify")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field">${trUI("Recipients")}
                    <select required class="inp" id="sc-notify-people" multiple style="height:80px;width:220px">${state.roster.map(p =>
                        `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
                <label class="tw-field grow">${trUI("Message")}
                    <textarea required class="inp" id="sc-notify-message" style="min-height:80px"></textarea></label>
            </div>
            <button class="btn" data-sc="do-notify" style="margin-top:6px">${trUI("Record notification")}</button>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Note")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field grow">${trUI("Note")}<input required class="inp" id="sc-note-text" placeholder="${trUI("Add a note to the timeline")}"></label>
                <button class="btn" data-sc="do-note">${trUI("Add")}</button>
            </div>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Close")}</div>
            <div class="row wrap" style="gap:6px;margin-top:6px">
                <label class="tw-field grow">${trUI("Conclusion")}<input required class="inp" id="sc-close-conclusion"></label>
                <button class="btn pri" data-sc="do-close">${trUI("Close incident")}</button>
            </div>
        </div>` : ""}`;

    root.querySelector("[data-sc=\"back\"]").addEventListener("click", _ => {state.openIncidentId = null; _incidents(root);});
    if (incident.status != "open") return;

    const containTarget = root.querySelector("#sc-contain-target");
    const containPerson = root.querySelector("#sc-contain-person");
    const containRole = root.querySelector("#sc-contain-role");
    const refreshContain = _ => {
        containPerson.closest("label").style.display = containTarget.value == "person" ? "" : "none";
        containRole.closest("label").style.display = containTarget.value == "role" ? "" : "none";
    };
    containTarget.addEventListener("change", refreshContain); refreshContain();

    root.querySelector("[data-sc=\"do-contain\"]").addEventListener("click", async _ => {
        const target = containTarget.value;
        const reason = root.querySelector("#sc-contain-reason").value.trim();
        const label = target == "person" ? _nameOf(containPerson.value) : target == "role" ? trUI`everyone holding ${containRole.value}` : trUI("the whole org");
        const confirmed = await states.confirmDestructive({title: trUI`Revoke sessions for ${label}?`, confirmLabel: trUI("Revoke")});
        if (!confirmed) return;
        const result = await _rest("contain_sessions", {incident_id: incident.incident_id,
            person_id: target == "person" ? containPerson.value : undefined,
            role_name: target == "role" ? containRole.value.trim() : undefined, whole_org: target == "org" || undefined, reason});
        if (result) {states.toast({message: trUI`Revoked ${result.revoked_count} session(s).`}); await _incidentDetail(root);}
    });

    root.querySelector("[data-sc=\"do-assess\"]").addEventListener("click", async _ => {
        const person_id = root.querySelector("#sc-assess-person").value;
        const fromDate = root.querySelector("#sc-assess-from").value, toDate = root.querySelector("#sc-assess-to").value;
        if (!fromDate || !toDate) {states.toast({message: trUI("Both dates are required.")}); return;}
        const from = Math.floor(Date.parse(`${fromDate}T00:00:00Z`)/1000), to = Math.floor(Date.parse(`${toDate}T23:59:59Z`)/1000);
        const result = await _rest("assess", {incident_id: incident.incident_id, person_id, from, to});
        if (!result) return;
        root.querySelector("#sc-assess-result").textContent = trUI`${result.events.length} event(s) in that window.`;
        await _incidentDetail(root);
    });

    root.querySelector("[data-sc=\"do-notify\"]").addEventListener("click", async _ => {
        const person_ids = [...root.querySelector("#sc-notify-people").selectedOptions].map(o => o.value);
        const message = root.querySelector("#sc-notify-message").value.trim();
        if (!person_ids.length || !message) {states.toast({message: trUI("Select at least one person and write a message.")}); return;}
        const result = await _rest("notify", {incident_id: incident.incident_id, person_ids, message});
        if (result) {states.toast({message: trUI("Recorded.")}); await _incidentDetail(root);}
    });

    root.querySelector("[data-sc=\"do-note\"]").addEventListener("click", async _ => {
        const text = root.querySelector("#sc-note-text").value.trim();
        if (!text) return;
        const result = await _rest("add_note", {incident_id: incident.incident_id, text});
        if (result) await _incidentDetail(root);
    });

    root.querySelector("[data-sc=\"do-close\"]").addEventListener("click", async _ => {
        const conclusion = root.querySelector("#sc-close-conclusion").value.trim();
        if (!conclusion) {states.toast({message: trUI("A conclusion is required.")}); return;}
        const result = await _rest("close_incident", {incident_id: incident.incident_id, conclusion});
        if (result) {states.toast({message: trUI("Closed.")}); await _incidentDetail(root);}
    });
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

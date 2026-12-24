/**
 * E3 — shared working windows and current clock presence.
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {locale} from "../locale.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {revealResult} from "./findresult.mjs";

import {timeline, updateNow} from "./teamtimeline.mjs";
import {clientEventId} from "../clientevent.mjs";

const API = "calendar";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root, item) {
    state = {root, date: new Date().toISOString().substring(0, 10)};
    await _view(item);
}

async function _view(item) {
    const root = state.root;
    root.innerHTML = `<div class="page tm">${states.loading({rows: 6})}</div>`;
    const loading = root.firstElementChild;

    const rosterResponse = await _rest("roster", {date: state.date});
    if (!loading.isConnected) return;
    if (!rosterResponse) return _error(root);
    const roster = rosterResponse.roster || [];
    const names = Object.fromEntries(roster.map(person => [person.person_id,
        person.display_name || person.person_id]));
    const query = {person_ids: roster.map(p => p.person_id), date: state.date};
    const boardResponse = await _rest("board", query);
    if (!loading.isConnected) return;
    if (!boardResponse) return _error(root);

    const {shell} = await import("../shell.mjs");
    if (!loading.isConnected) return;
    const shared = boardResponse.shared_minutes ? locale.formatDuration(boardResponse.shared_minutes*60) : null;
    const spanLabel = boardResponse.span ? `${_clock(state.date, boardResponse.span.from)} – ${
        _clock(state.date, boardResponse.span.to)}` : null;

    root.innerHTML = `<div class="page tm">
        <div class="tm-head">
            <button class="btn sm" data-tm="prev">‹</button>
            <div class="grow tm-date">
                <div class="up t3">${_longDate(state.date)}</div>
                <div class="sm t2">${trUI`${roster.length} people on the roster`}</div>
            </div>
            <button class="btn sm" data-tm="refresh">${trUI("Refresh")}</button>
            <button class="btn sm" data-tm="next">›</button>
        </div>

        <div class="tm-card tm-headline">
            <div class="up t3">${trUI("Shared working window · UTC")}</div>
            ${shared ? `<p class="tm-big"><span class="mono">${shared}</span> ${trUI`shared${spanLabel ?
                ` · <span class="mono">${states.esc(spanLabel)}</span>` : ""}`}</p>` :
                `<p class="tm-big">${trUI("No shared window on this date.")}</p>`}
            <p class="t2 sm">${trUI`${boardResponse.per_person.filter(p => p.workday).length} scheduled · ${
                boardResponse.on_leave?.length || 0} on leave · ${
                boardResponse.off_day.length} off · ${boardResponse.undeclared.length} undeclared`}</p>
        </div>

        ${timeline(boardResponse, state.date, names)}
        <div class="tm-card" data-tm-actions hidden></div>

        <div class="tm-card">
            <div class="row wrap"><div class="up t3">${trUI("The day, by person")}</div>
                <strong class="push sm" data-tm-count aria-live="polite"></strong></div>
            ${roster.map(person => _personRow(person, boardResponse, names)).join("")}
        </div>

        ${boardResponse.zero_overlap_pairs.length ? `<div class="tm-card">
            <div class="up t3">${trUI("No overlap — the pairs to work around · UTC")}</div>
            ${boardResponse.zero_overlap_pairs.map(pair => `<div class="tm-zero">
                <span><b>${states.esc(names[pair.a] || pair.a)}</b> · ${_clock(state.date, pair.a_span.from)}–${
                    _clock(state.date, pair.a_span.to)}</span>
                <span class="t3">${trUI("shares no common hour with")}</span>
                <span><b>${states.esc(names[pair.b] || pair.b)}</b> · ${_clock(state.date, pair.b_span.from)}–${
                    _clock(state.date, pair.b_span.to)}</span>
            </div>`).join("")}
        </div>` : ""}
    </div>`;

    root.querySelector("[data-tm=\"prev\"]").addEventListener("click", _ => _shift(-1));
    root.querySelector("[data-tm=\"next\"]").addEventListener("click", _ => _shift(1));
    const board = root.firstElementChild;
    _wireActions(board.querySelector("[data-tm-actions]"), boardResponse, names, shell);
    updateNow(board, query.date);
    let poll = 0;
    board.addEventListener("clockrefresh", async () => {
        if (!board.isConnected || state.date != query.date) return;
        updateNow(board, query.date);
        const request = ++poll;
        const current = await _rest("presence", query);
        if (board.isConnected && request == poll) _presence(board, current?.presence, query.date);
    });
    board.querySelector('[data-tm="refresh"]').onclick = () => _view();
    _presence(board, boardResponse.presence, query.date);
    if (item?.type == "person") revealResult(root.querySelector(`[data-person="${CSS.escape(item.id)}"]`),
        trUI("This person is no longer on the roster."));
}

function _error(root) {
    root.innerHTML = states.error({title: trUI("Couldn't load the team board"), what: trUI("Check your connection and try again.")});
    states.bind(root, {retry: () => _view()});
}

function _presence(board, presence, date) {
    const live = date == new Date().toISOString().slice(0,10);
    const summary = board.querySelector("[data-tm-count]");
    const labels = {working: trUI("Working"), break: trUI("Break"), not_clocked_in: trUI("Not Clocked In")};
    const counts = {working: 0, break: 0, not_clocked_in: 0};
    for (const row of board.querySelectorAll("[data-person]")) {
        const chip = row.querySelector("[data-clock-state]");
        chip.hidden = !live;
        const value = live && presence?.[row.dataset.person];
        if (Object.hasOwn(counts, value)) counts[value]++;
        chip.dataset.clockState = value || "unavailable";
        chip.className = "tm-chip " + (value == "working" ? "on" : value == "break" ? "leave" : "off");
        chip.textContent = labels[value] || trUI("Status unavailable");
    }
    summary.textContent = !live ? trUI("Schedule only") : !presence ? trUI("Live status unavailable") :
        trUI`${counts.working} active · ${counts.break} on break · ${counts.not_clocked_in} not clocked in`;
}

function _personRow(person, board, names) {
    const stateRow = board.per_person.find(row => row.person_id == person.person_id);
    const onLeave = (board.on_leave || []).find(fact => fact.person_id == person.person_id);
    let chip, detail = "";
    if (stateRow?.workday) {
        const {span, timezone} = stateRow;
        const local = minutes => new Date(minutes * 60000).toLocaleTimeString(uiLanguage,
            {timeZone: timezone || "UTC", hourCycle: "h23", hour: "2-digit", minute: "2-digit"});
        detail = `${stateRow.kind == "travel" ? trUI("Travel") : trUI("Scheduled")} · ${local(span.from)}–${local(span.to)} · ${states.esc(timezone || "UTC")}`;
    }
    if (onLeave) {
        chip = `<span class="tm-chip leave">${trUI("On leave")}</span>`;
        detail += ` ${states.esc(onLeave.leave_type)} · ${states.esc(onLeave.from_date)}–${states.esc(onLeave.to_date)}`;
    } else if (stateRow?.unavailable_half) chip = `<span class="tm-chip leave">${trUI("On leave")} · ${stateRow.unavailable_half == "am" ? trUI("Morning") : trUI("Afternoon")}</span>`;
    else if (stateRow?.workday) chip = "";
    else if (stateRow?.reason == "off_day") {chip = `<span class="tm-chip off">${trUI("off day")}</span>`; detail = trUI("not a working day for them");}
    else if (stateRow?.reason == "undeclared") {chip = `<span class="tm-chip undeclared">${trUI("undeclared")}</span>`; detail = trUI("no window declared — named, not guessed");}
    else {chip = `<span class="tm-chip undeclared">${trUI("unavailable")}</span>`; detail = states.esc(statusLabel(stateRow?.reason) || "");}
    return `<div class="tm-row" data-person="${states.esc(person.person_id)}">
        <span class="grow"><b>${states.esc(names[person.person_id] || person.person_id)}</b></span>
        <span class="t2 sm">${detail}</span>
        ${chip}<span data-clock-state></span>
    </div>`;
}


function _wireActions(host, board, names, shell) {
    const me = shell.projection.person.person_id;
    const others = board.per_person.filter(p => p.person_id != me);
    const attendees = board.per_person.filter(p => p.workday);
    const canChat = others.length && shell.projection.capabilities.includes("chat.use");
    const start = () => Math.max(board.span.from, Math.ceil((Date.now()/60000 + 1)/5)*5);
    const canSchedule = board.span && attendees.length > 1 && attendees.some(p => p.person_id == me) &&
        board.span.to - start() >= 15 && shell.projection.tabs.some(tab => tab.id == "calendar");
    if (!canSchedule && !canChat) return;
    host.hidden = false;
    host.innerHTML = `<div class="row wrap">
        ${canSchedule ? `<button class="btn pri" data-tm="schedule">${trUI("Schedule in the overlap")}</button>` : ""}
        ${canChat ? `<button class="btn" data-tm="queue">${trUI("Queue for their morning")}</button>
            <button class="btn" data-tm="propose">${trUI("Propose new core hours")}</button>` : ""}
        </div><div data-tm-form></div>`;
    host.querySelector("[data-tm=schedule]")?.addEventListener("click", () => {
        const minute = start(), remaining = board.span.to - minute;
        if (remaining < 15) return _view();
        shell.setSurface("calendar", {type: "overlap", starts_at: minute*60, duration: remaining >= 30 ? 30 : 15,
            attendeeIds: attendees.map(p => p.person_id)});
    });
    const panel = host.querySelector("[data-tm-form]");
    function compose(queue) {
        const label = queue ? trUI("Queue message") : trUI("Send proposal");
        panel.innerHTML = `<form class="lv-editor">
            <label>${trUI("Recipient")}<select class="inp" name="other_person_id" required>
                <option value="">${trUI("Pick someone to message.")}</option>
                ${others.map(p => `<option value="${states.esc(p.person_id)}">${states.esc(names[p.person_id])}</option>`).join("")}
            </select></label>
            ${queue ? `<label>${trUI("Message")}<textarea name="body" class="inp" rows="2" required maxlength="4000"></textarea></label>
                <p class="sm t2">${trUI("Sent in chat when their next working window opens.")}</p>` :
                `<div class="row wrap">
                    <label>${trUI("From")} · UTC<input class="inp" type="time" name="from" required value="${board.span ? _clock(state.date, board.span.from) : ""}"></label>
                    <label>${trUI("To")} · UTC<input class="inp" type="time" name="to" required value="${board.span ? _clock(state.date, board.span.to) : ""}"></label>
                </div><p class="sm t2">${trUI("Send a suggestion in chat. Schedules stay unchanged.")}</p>`}
            <div class="row"><button class="btn pri" type="submit">${label}</button>
                <button class="btn" type="button">${trUI("Cancel")}</button></div>
            <div role="status" class="sm"></div></form>`;
        const form = panel.querySelector("form");
        form.querySelector("[type=button]").onclick = () => panel.replaceChildren();
        form.querySelector("select").focus();
        let eventId;
        form.oninput = () => {eventId = null; form.querySelector("[role=status]").textContent = "";};
        form.onsubmit = async event => {
            event.preventDefault();
            if (host.inert) return;
            const fields = Object.fromEntries(new FormData(form));
            host.inert = true;
            try {
                eventId ||= clientEventId();
                const response = await apiman.rest(APP_CONSTANTS.API_PATH + "/chatpost", "POST",
                    {..._me(), ...fields, op: queue ? "queue_morning" : "propose_hours", event_id: eventId},
                    true, false, false, false, false, 15000);
                if (!response?.result) throw new Error(response?.reason || trUI("The service did not respond."));
                panel.textContent = queue ? trUI("Queued for") + " " +
                    new Date(response.deliver_at*1000).toLocaleString(uiLanguage, {timeZone: "UTC"}) + " UTC" : trUI("Proposal sent.");
            } catch (err) {form.querySelector("[role=status]").textContent = err.message || trUI("The service did not respond.");}
            finally {host.inert = false;}
        };
    }
    host.querySelector("[data-tm=queue]")?.addEventListener("click", () => compose(true));
    host.querySelector("[data-tm=propose]")?.addEventListener("click", () => compose(false));
}

function _shift(days) {
    const d = new Date(`${state.date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    state.date = d.toISOString().substring(0, 10);
    _view();
}

async function _rest(op, extra={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Calendar op ${op} failed: ${err}`);}
    if (!response?.result) {states.toast({message: response?.reason || trUI("The team board did not respond."), ms: 8000}); return null;}
    return response;
}

/** Span values are epoch minutes — subtract the day's UTC midnight for clock time. */
const _clock = (date, epochMinutes) => {
    const midnight = Date.parse(`${date}T00:00:00Z`)/60000;
    const minutes = ((epochMinutes - midnight) % 1440 + 1440) % 1440;
    return `${String(Math.floor(minutes/60)).padStart(2, "0")}:${String(Math.round(minutes%60)).padStart(2, "0")}`;
};
const _longDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(uiLanguage,
    {timeZone: "UTC", weekday: "long", day: "numeric", month: "long"});

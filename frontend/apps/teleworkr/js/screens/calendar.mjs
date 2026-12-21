/**
 * E1 — the Calendar screen: the week as the working-window projection asks
 * for it, per day, with approved leave days excluded and labelled. The same
 * projection E3 and C5 use, so the three screens can never disagree about
 * what a day was worth.
 *
 * E2 (event composer & meeting cost) is now built on top of the minimal
 * meeting entity — reusing E3's own overlap machinery (`windows.js`'s
 * `team_overlap` op) entirely, no new backend. The composer shows team-hour
 * cost (with a recurring-weekly *projection*, not an actual recurring
 * series — this entity has no recurrence concept), each checked attendee's
 * local time and whether the proposed start falls outside their declared
 * hours, and up to 3 suggested times ranked by how many of them are free.
 * Deliberately not built: the async-alternative/"decision thread" offer
 * (D6 doesn't exist — wiki.js's own header names it as deferred, so a
 * button with nothing behind it would be dishonest), and the post-meeting
 * writeback to tasks/notes/recording (needs a task link this entity
 * deliberately doesn't have, plus recording/notes that don't exist either
 * — F1/F5's job, not this screen's). Day facts stay as they were: leave is
 * labelled, and the public holiday field stays null until an org holiday
 * calendar exists.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {locale} from "../locale.mjs";

const API = "calendar", API_MEETINGS = "meetings", API_WINDOWS = "windows";
const MEETING_POLL_MS = 15000;
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

let state = null;

const _localDate = d => new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0, 10);

export async function render(root) {
    const {shell} = await import("../shell.mjs");
    state = {root, view: "week", selected: _localDate(new Date()), canRead: shell.projection.capabilities.includes("task.read"),
        canJoin: shell.projection.capabilities.includes("telemeet.join")};
    await _view();
}

function _period() {
    const {view, selected, weekStart} = state;
    if (view == "day") return {from_date: selected, to_date: selected, label: _longDate(selected)};
    if (view == "week") return {from_date: weekStart, to_date: _dateFor(weekStart, 6), label: _weekLabel(weekStart)};
    const first = selected.slice(0, 7) + "-01";
    const next = new Date(first);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const last = _dateFor(next.toISOString().slice(0, 10), -1);
    return {from_date: _mondayOf(first), to_date: _dateFor(_mondayOf(last), 6),
        label: new Date(first).toLocaleDateString(undefined, {month: "long", year: "numeric", timeZone: "UTC"})};
}

async function _view() {
    const {root, view, selected} = state;
    state.weekStart = _mondayOf(selected);
    const {from_date, to_date, label} = _period();
    root.innerHTML = `<div class="page cal">${states.loading({rows: 5})}</div>`;
    const page = root.querySelector(".cal");

    // Deadlines are calendar dates. Meetings are instants, queried in UTC
    // and grouped on the viewer's local day, including near midnight.
    const [target, due] = await Promise.all([
        view == "week" ? _rest("week_target", {week_start: from_date}) : null,
        state.canRead ? _rest("tasks_due", {from_date, to_date}) : null,
        _loadMeetings(page, from_date, to_date)]);
    if (!page.isConnected) return;
    state.tasks = due?.tasks;
    const days = [];
    for (let date = from_date; date <= to_date; date = _dateFor(date, 1)) days.push(date);
    page.innerHTML = `
        <div class="cal-head">
            <button class="btn sm" data-cal="prev" aria-label="Previous ${view}">‹</button>
            <div class="grow cal-week">
                <div class="up t3">${states.esc(label)}</div>
                ${view == "week" ? `<div class="sm t2">${_dateRange(from_date)} · ${target ?
                    "target " + locale.formatDuration(target.target_seconds) : "target unavailable"}</div>` : ""}
            </div>
            <button class="btn sm" data-cal="next" aria-label="Next ${view}">›</button>
            <button class="btn sm" data-cal="today">Today</button>
            <div class="row" role="group" aria-label="Calendar view">
                ${["day", "week", "month"].map(mode => `<button class="btn sm${mode == view ? " pri" : ""}"
                    data-view="${mode}" aria-pressed="${mode == view}">${mode[0].toUpperCase() + mode.slice(1)}</button>`).join("")}
            </div>
        </div>
        ${state.canRead && !due ? '<div class="cal-note" role="alert">Task deadlines unavailable. <button class="btn sm" data-cal="retry">Retry</button></div>' : ""}
        ${view == "day" ? "" : `<div class="cal-grid">${days.map((date,i) => _dayCard(date, target?.per_day[i])).join("")}</div>`}
        <div class="cal-card" id="cal-day"></div>`;

    page.querySelector('[data-cal="prev"]').onclick = () => _shift(-1);
    page.querySelector('[data-cal="next"]').onclick = () => _shift(1);
    page.querySelector('[data-cal="today"]').onclick = () => {state.selected = _localDate(new Date()); _view();};
    page.querySelector('[data-cal="retry"]')?.addEventListener("click", _view);
    for (const button of page.querySelectorAll("[data-view]"))
        button.onclick = () => {state.view = button.dataset.view; _view();};
    for (const card of page.querySelectorAll("[data-date]"))
        card.onclick = () => {
            state.selected = card.dataset.date;
            state.weekStart = _mondayOf(state.selected);
            _paintDay(root);
        };
    // Poll just the event lists. Leave an in-progress meeting draft and the selected date alone.
    const refresh = () => _loadMeetings(page, from_date, to_date);
    page.addEventListener("click", event => {
        const button = event.target.closest("[data-meet]");
        if (!button) return;
        if (button.dataset.meet == "refresh") refresh();
        if (button.dataset.meet == "cancel") _cancelMeeting(root, button.dataset.id);
        if (button.dataset.meet == "join") _joinCall(button);
    });
    const timer = setInterval(() => {
        if (!page.isConnected) clearInterval(timer);
        else if (!document.hidden) refresh();
    }, MEETING_POLL_MS);
    await _paintDay(root);
}

async function _loadMeetings(page, from_date, to_date) {
    if (page.getAttribute("aria-busy") == "true") return;
    page.setAttribute("aria-busy", "true");
    const today = _localDate(new Date());
    const includeRooms = state.canJoin && from_date <= today && today <= to_date;
    const [events, calls] = await Promise.all([
        _restMeetings("for_range", {from_date: _dateFor(from_date, -1), to_date: _dateFor(to_date, 1)}, true),
        includeRooms ? apiman.rest(`${APP_CONSTANTS.API_PATH}/telemeet`, "GET", {op: "my_rooms", ..._me()}, true)
            .catch(err => {LOG.error(`Open calls failed: ${err}`); return null;}) : null]);
    if (!page.isConnected) return;
    page.removeAttribute("aria-busy");

    const rooms = calls?.rooms || [];
    const previous = state.meetings;
    const byMeeting = new Map(rooms.filter(room => room.meeting_id).map(room => [room.meeting_id, room]));
    state.meetings = (events?.meetings || []).map(m => ({...m, date: _localDate(new Date(m.starts_at*1000)),
        room: byMeeting.get(m.meeting_id)}));
    // Show calls without a visible calendar event on today's agenda.
    for (const room of rooms) {
        if (room.meeting_id && state.meetings.some(m => m.meeting_id == room.meeting_id && m.date >= from_date && m.date <= to_date)) continue;
        state.meetings.push({title: room.title, date: today, starts_at: room.created_at, room});
    }
    const error = !events ? "Scheduled meetings unavailable." : includeRooms && !calls?.result ? "Open calls unavailable." : "";
    if (error == state.meetingError && JSON.stringify(previous) == JSON.stringify(state.meetings)) return;
    state.meetingError = error;
    for (const slot of page.querySelectorAll("[data-events]")) slot.innerHTML = _meetingChips(slot.dataset.events);
    const list = page.querySelector("#cal-meetings");
    if (list) list.innerHTML = _meetingRows(state.selected);
}

function _meetingChips(date) {
    const meetings = state.meetings.filter(m => m.date == date).sort((a, b) => Number(!!b.room) - Number(!!a.room));
    return meetings.slice(0, 2).map(m => `<span class="cal-chip${m.room ? " cal-live" : ""}">${m.room ? "Open" :
        locale.formatTime(m.starts_at)} · ${states.esc(m.title)}</span>`).join("") +
        (meetings.length > 2 ? `<span class="sm">+${meetings.length-2} meetings</span>` : "");
}

function _meetingRows(date) {
    const error = state.meetingError ? `<div class="sm t3" role="alert">${state.meetingError} Try Refresh.</div>` : "";
    const rows = state.meetings.filter(m => m.date == date).map(m => {
        const time = m.ends_at ? `${locale.formatTime(m.starts_at)}–${locale.formatTime(m.ends_at)} ·
            ${m.attendees.length} ${m.attendees.length == 1 ? "person" : "people"}` :
            `Started by ${states.esc(m.room.owner_name)} · ${locale.formatTime(m.starts_at)}`;
        const canJoin = state.canJoin && (m.room || (m.attendees.length >= 2 && m.attendees.length <= 6));
        return `<div class="cal-meet-row">
            <div class="sm grow"><b>${states.esc(m.title)}</b> · ${time}
                ${m.room ? `<span class="cal-chip cal-live">Open · ${m.room.live_count} in the call now</span>` : ""}</div>
            ${canJoin ? `<button class="btn sm" data-meet="join" ${m.room ? `data-room="${states.esc(m.room.room_id)}"` :
                `data-id="${states.esc(m.meeting_id)}"`}>Join call</button>` : ""}
            ${m.is_owner ? `<button class="btn sm" data-meet="cancel" data-id="${states.esc(m.meeting_id)}">Cancel</button>` : ""}
        </div>`;
    }).join("");
    return error + rows || '<div class="sm t3">No meetings scheduled.</div>';
}

function _dueChip(task) {
    const minutes = task.due_time_minutes;
    const time = minutes == null ? "" : ` ${String(Math.floor(minutes/60)).padStart(2,"0")}:${String(minutes%60).padStart(2,"0")}`;
    const done = task.status == "done";
    const text = states.esc(`${done ? "Done" : "Due"}${time} · ${task.title} (${task.task_ref})`);
    return `<span class="cal-chip cal-due${done ? " done" : ""}" title="${text}">${text}</span>`;
}

function _dayCard(date, day) {
    const excluded = day?.excluded;
    const tasks = state.tasks?.filter(t => t.due_date == date) || [];
    const otherMonth = state.view == "month" && date.slice(0, 7) != state.selected.slice(0, 7);
    return `<button class="cal-day${otherMonth ? " adjacent" : ""}" data-cal="day" data-date="${date}">
        <span class="up t3">${_shortDate(date)}</span>
        ${day ? `<span class="mono cal-day-target">${excluded ? states.esc(excluded.leave_type || excluded.reason) :
            locale.formatDuration(day.target_seconds)}</span>` : ""}
        ${tasks.slice(0, 2).map(_dueChip).join("")}
        <span class="cal-events" data-events="${date}">${_meetingChips(date)}</span>
        ${tasks.length > 2 ? `<span class="sm">+${tasks.length-2} tasks</span>` : ""}
    </button>`;
}

async function _paintDay(root) {
    const panel = root.querySelector("#cal-day");
    if (!panel) return;
    const date = state.selected;
    for (const card of root.querySelectorAll('[data-cal="day"]')) {
        card.classList.toggle("on", card.dataset.date == date);
        card.setAttribute("aria-pressed", card.dataset.date == date);
    }
    panel.innerHTML = states.loading({rows: 2});
    const [facts, roster] = await Promise.all([_rest("day_facts", {date}), _rest("roster", {date})]);
    if (!panel.isConnected || state.selected != date) return;
    state.roster = roster?.roster || [];
    const tasks = state.tasks?.filter(t => t.due_date == date);
    panel.innerHTML = `
        <div class="up t3">${_longDate(date)}</div>
        ${!facts ? '<p class="sm">Day information unavailable.</p>' : facts.leave ? `<p class="sm"><span class="tm-chip leave">on leave</span>
            ${states.esc(facts.leave[0].leave_type)} · ${states.esc(facts.leave[0].from_date)}–${states.esc(facts.leave[0].to_date)}</p>` : ""}
        ${facts?.public_holiday ? `<p class="sm">Public holiday · ${states.esc(facts.public_holiday)}</p>` : ""}
        ${tasks ? `<div class="up t3">Tasks due</div>${tasks.map(_dueChip).join("") || '<div class="sm t3">No tasks due.</div>'}` : ""}
        <div class="row"><div class="up t3 grow">Meetings</div><button class="btn sm" data-meet="refresh">Refresh</button></div>
        <div id="cal-meetings">${_meetingRows(date)}</div>
        <div class="up t3">New meeting</div>
        <div class="row wrap">
            <input class="inp" id="meet-title" placeholder="Title" style="width:200px">
            <input class="inp" id="meet-start" type="time" style="width:110px" value="10:00">
            <select class="inp" id="meet-duration" style="width:100px">
                <option value="15">15 min</option>
                <option value="30">30 min</option>
                <option value="45">45 min</option>
                <option value="60" selected>60 min</option>
                <option value="90">90 min</option>
                <option value="120">120 min</option>
            </select>
            <label class="build-check"><input type="checkbox" id="meet-recurring"> Recurring weekly</label>
        </div>
        <div class="row wrap">${state.roster.map(p => `<label class="build-check">
            <input type="checkbox" data-meet-person="${states.esc(p.person_id)}"> ${states.esc(p.display_name || p.person_id)}</label>`).join("") ||
            `<span class="sm t3">No one else is in this org yet.</span>`}</div>
        <div class="row wrap">
            <button class="btn sm pri" data-meet="create">Create</button>
            <button class="btn sm" data-meet="cut30">Cut to 30 min</button>
            <button class="btn sm" data-meet="suggest">Suggest times</button>
        </div>
        <div id="meet-suggest"></div>
        <div id="meet-preview"></div>`;

    panel.querySelector("[data-meet=\"create\"]").addEventListener("click", _ => _createMeeting(root));
    panel.querySelector("[data-meet=\"cut30\"]").addEventListener("click", _ => {
        panel.querySelector("#meet-duration").value = "30"; _refreshPreview(root);});
    panel.querySelector("[data-meet=\"suggest\"]").addEventListener("click", _ => _suggestTimes(root));
    panel.querySelector("#meet-start").addEventListener("change", _ => _refreshPreview(root));
    panel.querySelector("#meet-duration").addEventListener("change", _ => _refreshPreview(root));
    panel.querySelector("#meet-recurring").addEventListener("change", _ => _refreshPreview(root));
    for (const box of panel.querySelectorAll("[data-meet-person]"))
        box.addEventListener("change", _ => _refreshPreview(root));
    await _refreshPreview(root);
}

async function _createMeeting(root) {
    const panel = root.querySelector("#cal-day");
    const title = panel.querySelector("#meet-title").value.trim();
    const startTime = panel.querySelector("#meet-start").value;
    const duration = Number(panel.querySelector("#meet-duration").value);
    if (!title || !startTime) {states.toast({message: "A meeting needs a title and a start time.", ms: 6000}); return;}
    const attendee_person_ids = Array.from(panel.querySelectorAll("[data-meet-person]:checked"))
        .map(box => box.getAttribute("data-meet-person"));

    // No trailing Z: the viewer typed their own local wall-clock time, and locale.formatTime
    // converts back to local for display — both ends must agree on that, unlike this file's
    // other date math (week-grid dates), which is deliberately UTC-anchored throughout.
    const starts_at = Math.floor(new Date(`${state.selected}T${startTime}:00`).getTime()/1000);
    const ends_at = starts_at + duration*60;
    const response = await _restMeetings("create", {title, starts_at, ends_at, attendee_person_ids});
    if (response && panel.isConnected) await _view();
}

/** The cost + per-attendee preview — its own container so it never clobbers the form's own inputs. */
async function _refreshPreview(root) {
    const panel = root.querySelector("#cal-day");
    const preview = panel?.querySelector("#meet-preview");
    if (!preview) return;
    const startTime = panel.querySelector("#meet-start").value;
    const duration = Number(panel.querySelector("#meet-duration").value);
    const recurring = panel.querySelector("#meet-recurring").checked;
    const attendeeIds = Array.from(panel.querySelectorAll("[data-meet-person]:checked"))
        .map(box => box.getAttribute("data-meet-person"));

    const costHtml = _costLines(attendeeIds.length, duration, recurring);
    if (!attendeeIds.length || !startTime) {preview.innerHTML = costHtml; return;}

    const starts_at = Math.floor(new Date(`${state.selected}T${startTime}:00`).getTime()/1000);
    const overlap = await _restWindows("team_overlap", {person_ids: attendeeIds, date: state.selected});
    if (!overlap) {preview.innerHTML = costHtml; return;}

    const names = Object.fromEntries(state.roster.map(p => [p.person_id, p.display_name || p.person_id]));
    const byPerson = new Map(overlap.per_person.map(p => [p.person_id, p]));
    const rowsHtml = attendeeIds.map(id => {
        const row = byPerson.get(id);
        if (!row?.workday) return `<div class="sm">${states.esc(names[id] || id)} · <span class="t3">${
            row?.reason == "off_day" ? "off that day" : "no declared hours"}</span></div>`;
        const inWindow = starts_at >= row.span.from*60 && starts_at < row.span.to*60;
        return `<div class="sm">${states.esc(names[id] || id)} · ${_attendeeLocalTime(starts_at, row.timezone)}${
            inWindow ? "" : ` <span class="t3 xs">· outside their hours</span>`}</div>`;
    }).join("");
    preview.innerHTML = costHtml + rowsHtml;
}

const _costLines = (attendeeCount, durationMinutes, recurring) => {
    if (!attendeeCount) return `<div class="sm t3">Check someone to see the cost.</div>`;
    const hoursNow = attendeeCount * durationMinutes / 60;
    const recurringLine = recurring ? `<div class="sm t3">Recurring weekly, projected — not an actual series ·
        ${(hoursNow*4.345).toFixed(1)}h per month · ${Math.round(hoursNow*52)}h per year</div>` : "";
    return `<div class="sm"><b>${hoursNow.toFixed(2)}h</b> of team time · ${attendeeCount}
        ${attendeeCount == 1 ? "person" : "people"} × ${durationMinutes} min</div>${recurringLine}`;
}

/** Up to 3 slots this week ranked by how many of the currently-checked attendees are free. */
async function _suggestTimes(root) {
    const panel = root.querySelector("#cal-day");
    const attendeeIds = Array.from(panel.querySelectorAll("[data-meet-person]:checked"))
        .map(box => box.getAttribute("data-meet-person"));
    const duration = Number(panel.querySelector("#meet-duration").value);
    const suggestBox = panel.querySelector("#meet-suggest");
    if (!attendeeIds.length) {states.toast({message: "Check at least one person first.", ms: 5000}); return;}

    suggestBox.innerHTML = states.loading({rows: 1});
    const candidates = [];
    for (let i = 0; i < 7; i++) {
        const date = _dateFor(state.weekStart, i);
        const overlap = await _restWindows("team_overlap", {person_ids: attendeeIds, date});
        const available = overlap?.per_person.filter(p => p.workday) || [];
        if (!available.length) continue;

        const from = Math.min(...available.map(p => p.span.from)), to = Math.max(...available.map(p => p.span.to));
        let best = null;
        for (let slot = from; slot + duration <= to; slot += 30) {
            const count = available.filter(p => slot >= p.span.from && slot + duration <= p.span.to).length;
            if (count > 0 && (!best || count > best.count)) best = {slot, count};
        }
        if (best) candidates.push({date, epochMinutes: best.slot, count: best.count});
    }
    candidates.sort((a, b) => b.count - a.count || a.epochMinutes - b.epochMinutes);
    const top = candidates.slice(0, 3);

    suggestBox.innerHTML = top.length ?
        `<div class="row wrap">${top.map(c => `<button class="btn sm" data-meet="pick"
            data-date="${states.esc(c.date)}" data-minutes="${c.epochMinutes}">${_weekdayShort(c.epochMinutes)}
            ${locale.formatTime(c.epochMinutes*60)} · ${c.count} of ${attendeeIds.length}</button>`).join("")}</div>` :
        `<div class="sm t3">No shared time found this week for who's checked.</div>`;

    for (const button of suggestBox.querySelectorAll("[data-meet=\"pick\"]"))
        button.addEventListener("click", _ => _pickSuggestion(root,
            button.getAttribute("data-date"), Number(button.getAttribute("data-minutes"))));
}

/** Picking a suggestion can switch the selected day, so the in-progress composer fields are preserved across the repaint. */
async function _pickSuggestion(root, date, epochMinutes) {
    const draft = _captureDraft(root.querySelector("#cal-day"));
    state.selected = date;
    state.weekStart = _mondayOf(date);
    if (state.view == "day" || !root.querySelector(`[data-date="${date}"]`)) await _view();
    else await _paintDay(root);
    const panel = root.querySelector("#cal-day");
    if (!panel?.querySelector('#meet-title') || state.selected != date) return;
    _applyDraft(panel, draft);
    const d = new Date(epochMinutes*60*1000);
    panel.querySelector("#meet-start").value = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    await _refreshPreview(root);
}

const _captureDraft = panel => ({title: panel.querySelector("#meet-title").value,
    duration: panel.querySelector("#meet-duration").value, recurring: panel.querySelector("#meet-recurring").checked,
    attendeeIds: Array.from(panel.querySelectorAll("[data-meet-person]:checked")).map(box => box.getAttribute("data-meet-person"))});

function _applyDraft(panel, draft) {
    panel.querySelector("#meet-title").value = draft.title;
    panel.querySelector("#meet-duration").value = draft.duration;
    panel.querySelector("#meet-recurring").checked = draft.recurring;
    for (const box of panel.querySelectorAll("[data-meet-person]"))
        if (draft.attendeeIds.includes(box.getAttribute("data-meet-person"))) box.checked = true;
}

const _weekdayShort = epochMinutes => new Date(epochMinutes*60*1000).toLocaleDateString(undefined, {weekday: "short"});
const _attendeeLocalTime = (epochSeconds, timezone) => new Date(epochSeconds*1000)
    .toLocaleTimeString(undefined, {hour: "2-digit", minute: "2-digit", timeZone: timezone});

async function _cancelMeeting(root, meeting_id) {
    const page = root.querySelector(".cal");
    const response = await _restMeetings("cancel", {meeting_id});
    if (response && page.isConnected) await _view();
}

function _shift(direction) {
    if (state.view == "month") {
        const d = new Date(state.selected.slice(0, 7) + "-01");
        d.setUTCMonth(d.getUTCMonth() + direction);
        state.selected = d.toISOString().slice(0, 10);
    } else state.selected = _dateFor(state.selected, direction * (state.view == "week" ? 7 : 1));
    _view();
}

async function _rest(op, extra={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Calendar op ${op} failed: ${err}`);}
    if (!response?.result) {states.toast({message: response?.reason || "The calendar did not respond.", ms: 8000}); return null;}
    return response;
}

async function _restMeetings(op, extra={}, silent=false) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_MEETINGS}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Meetings op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (!silent) states.toast({message: response?.reason || "The meeting did not save.", ms: 8000});
        return null;
    }
    return response;
}

/** Opens (or reuses) the Telemeet room for a meeting and hands it to the Telemeet screen. */
async function _joinCall(button) {
    if (button.disabled) return;
    let room_id = button.dataset.room;
    if (!room_id) {
        button.disabled = true;
        let response;
        try {
            response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/telemeet`, "GET",
                {op: "create_room", ..._me(), meeting_id: button.dataset.id}, true);
        } catch (err) {LOG.error(`Telemeet create_room failed: ${err}`);}
        button.disabled = false;
        if (!response?.result) {states.toast({message: response?.reason || "The call could not be opened.", ms: 8000}); return;}
        room_id = response.room.room_id;
    }
    const {shell} = await import("../shell.mjs");
    if (!button.isConnected) return;
    window.__tw_join_room = room_id;
    shell.setSurface("telemeet");
}

/** Silent on failure — this is the composer's background enrichment, not the save path (same idiom shell.mjs's own notif poll uses). */
async function _restWindows(op, extra={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_WINDOWS}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Windows op ${op} failed: ${err}`);}
    return response?.result ? response : null;
}

const _mondayOf = iso => {
    const d = new Date(`${iso}T00:00:00Z`);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() - day + 1);
    return d.toISOString().substring(0, 10);
};
const _dateFor = (weekStart, i) => {
    const d = new Date(`${weekStart}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().substring(0, 10);
};
const _weekLabel = weekStart => {
    const d = new Date(`${weekStart}T00:00:00Z`);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return `Week ${Math.ceil((((d - yearStart)/86400000) + yearStart.getUTCDay() + 1) / 7)}`;
};
const _dateRange = weekStart => {
    const fmt = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, {day: "numeric", month: "short", timeZone: "UTC"});
    return `${fmt(weekStart)} – ${fmt(_dateFor(weekStart, 6))}`;
};
const _shortDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined,
    {weekday: "short", day: "numeric", timeZone: "UTC"});
const _longDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined,
    {weekday: "long", day: "numeric", month: "long", timeZone: "UTC"});

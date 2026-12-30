/**
 * E1 — the Calendar screen: the week as the working-window projection asks
 * for it, per day, with approved leave days excluded and labelled. The same
 * projection E3 and C5 use, so the three screens can never disagree about
 * what a day was worth.
 *
 * Calendar and Telemeet share the availability and team-cost preview.
 * Calendar still creates a single event, with a weekly cost projection.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {locale} from "../locale.mjs";
import {taskDue} from "../taskdue.mjs";
import {fullDate, shortDate, weekdayDate, weekRange} from "../displaydate.mjs";
import {localDate, localClock, localEpoch, shiftDate as _dateFor, userZone} from "../timezone.mjs";
import {runMeetingAction} from "./meetingactions.mjs";
import {wireMeetingPlan, meetingStart, selectMeetingStart} from "./meetingplan.mjs";

const API = "calendar", API_MEETINGS = "meetings";
const MEETING_POLL_MS = 15000;
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

let state = null;

export async function render(root, item) {
    const {shell} = await import("../shell.mjs");
    const focus = item?.type == "command" && item.action == "focus" ? item : null;
    const today = localDate();
    const meeting = item?.type == "meeting" ? item : null;
    const slot = item?.type == "overlap" ? item : meeting;
    state = {root, view: focus || slot ? "day" : "week", meetingId: meeting?.id,
        selected: slot ? localDate(slot.starts_at) : focus ? focus.date || _dateFor(today, 1) : today,
        // tasks_due is scoped to deadlines assigned to the signed-in person.
        owner: shell.projection.person?.display_name || trUI("You"),
        canRead: shell.projection.capabilities.includes("task.read"),
        canJoin: shell.projection.capabilities.includes("telemeet.join")};
    await _view(focus);
    if (slot?.type == "overlap" && state.root == root && root.querySelector("#meet-title")) {
        const panel = root.querySelector("#cal-day");
        _toggleSchedule(panel, true);
        _applyDraft(panel, {...slot, title: "", recurring: false});
        selectMeetingStart(panel.querySelector("#meet-start"), slot.starts_at);
        panel.querySelector("#meet-start").dispatchEvent(new Event("change"));
        panel.querySelector("#meet-title").focus();
    }
    if (meeting) root.querySelector('.cal-meet-row[aria-current="true"]')?.focus();
}

function _period() {
    const {view, selected, weekStart} = state;
    if (view == "day") return {from_date: selected, to_date: selected, label: weekdayDate(selected)};
    if (view == "week") return {from_date: weekStart, to_date: _dateFor(weekStart, 6), label: _weekLabel(weekStart)};
    const first = selected.slice(0, 7) + "-01";
    const next = new Date(first);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const last = _dateFor(next.toISOString().slice(0, 10), -1);
    return {from_date: _mondayOf(first), to_date: _dateFor(_mondayOf(last), 6),
        label: new Date(first).toLocaleDateString(uiLanguage, {month: "long", year: "numeric", timeZone: "UTC"})};
}

async function _view(focus) {
    const {root, view, selected} = state;
    const previous = root.querySelector(".cal-head :focus")?.dataset;
    const restore = previous?.cal ? `[data-cal="${previous.cal}"]` : previous?.view ? `[data-view="${previous.view}"]` : null;
    state.weekStart = _mondayOf(selected);
    const {from_date, to_date, label} = _period();
    state.month = selected.slice(0, 7);
    root.innerHTML = `<div class="page cal" data-period="${view}">${states.loading({rows: 5})}</div>`;
    const page = root.querySelector(".cal");

    // Deadlines are calendar dates. Meetings are instants, queried in UTC
    // and grouped on the viewer's local day, including near midnight.
    const [target, due] = await Promise.all([
        view == "week" ? _rest("week_target", {week_start: from_date}) : null,
        state.canRead ? _rest("tasks_due", {from_date, to_date}) : null,
        _loadMeetings(page, from_date, to_date)]);
    if (!page.isConnected) return;
    state.tasks = due?.tasks;
    state.targets = target?.per_day || [];
    const days = [];
    for (let date = from_date; date <= to_date; date = _dateFor(date, 1)) days.push(date);
    const weekdays = days.slice(0, 7).map(day => new Date(day).toLocaleDateString(uiLanguage,
        {weekday: "short", timeZone: "UTC"}));
    page.innerHTML = `
        <div class="cal-head">
            <button class="btn cal-arrow" data-cal="prev" aria-label="${trUI`Previous ${statusLabel(view)}`}">‹</button>
            <div class="grow cal-week">
                <h2>${states.esc(view == "week" ? weekRange(from_date) : label)}</h2>
                ${view == "week" ? `<div class="sm t2"><span>${states.esc(label)} · </span>${target ?
                    trUI("Target") + " " + locale.formatDuration(target.target_seconds) : trUI("target unavailable")}</div>` : ""}
            </div>
            <button class="btn cal-arrow" data-cal="next" aria-label="${trUI`Next ${statusLabel(view)}`}">›</button>
            <button class="btn" data-cal="today">${trUI("Today")}</button>
            <div class="cal-views" role="group" aria-label="${trUI("Calendar view")}">
                ${["day", "week", "month"].map(mode => `<button type="button"
                    data-view="${mode}" aria-pressed="${mode == view}">${trUI(mode[0].toUpperCase() + mode.slice(1))}</button>`).join("")}
            </div>
        </div>
        <div class="cal-note" role="alert" ${state.canRead && !due ? "" : "hidden"}>${trUI("Task deadlines unavailable.")}
            <button class="btn sm" data-cal="retry">${trUI("Retry")}</button></div>
        <div class="cal-body">
            ${view == "day" ? "" : `<div class="cal-grid" role="group" aria-label="${states.esc(label)}">
                ${weekdays.map(name => `<span class="cal-weekday" aria-hidden="true">${name}</span>`).join("")}
                ${days.map((date,i) => _dayCard(date, state.targets[i])).join("")}
            </div>`}
            <section class="cal-card" id="cal-day" aria-labelledby="cal-heading"></section>
        </div>`;
    _updateMarkers(page);
    if (restore) page.querySelector(restore)?.focus({preventScroll: true});

    page.querySelector('[data-cal="prev"]').onclick = () => _shift(-1);
    page.querySelector('[data-cal="next"]').onclick = () => _shift(1);
    page.querySelector('[data-cal="today"]').onclick = () => {state.selected = localDate(); _view();};
    page.querySelector('[data-cal="retry"]').onclick = () => _refreshDeadlines(page, {from_date, to_date});
    for (const button of page.querySelectorAll("[data-view]"))
        button.onclick = () => {state.view = button.dataset.view; _view();};
    const dates = [...page.querySelectorAll(".cal-day")];
    dates.forEach((card, index) => {
        card.onclick = () => {
            if (card.dataset.date === state.selected) return _revealAgenda(card);
            state.selected = card.dataset.date;
            state.weekStart = _mondayOf(state.selected);
            _paintDay(root).then(() => _revealAgenda(card));
        };
        // One Tab stop for the date picker. Arrows move by day or week.
        card.onkeydown = event => {
            const step = {ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7}[event.key];
            if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            const next = dates[index + step];
            if (next) {next.focus(); next.click();}
        };
    });
    // Poll just the event lists. Leave an in-progress meeting draft and the selected date alone.
    const refresh = () => _loadMeetings(page, from_date, to_date);
    page.addEventListener("click", event => {
        const deadline = event.target.closest("[data-deadline]");
        if (deadline) return _openDeadline(page, deadline, {from_date, to_date});
        const button = event.target.closest("[data-meet]");
        if (!button) return;
        if (button.dataset.meet == "refresh") refresh();
        if (button.dataset.meet == "cancel") _cancelMeeting(page, button);
        if (button.dataset.meet == "join") _joinCall(button);
    });
    const timer = setInterval(() => {
        if (!page.isConnected) clearInterval(timer);
        else if (!document.hidden) refresh();
    }, MEETING_POLL_MS);
    await _paintDay(root, focus);
}

// On short phones, bring the first item into view after a date is picked.
// Limit the scroll so the selected day and keyboard focus stay visible.
function _revealAgenda(card) {
    if (!card.isConnected || card.getAttribute("aria-pressed") !== "true") return;
    const panel = state.root.querySelector("#cal-day");
    if (!panel.querySelector("#cal-compose[hidden]")) return;
    const first = panel.querySelector(".cal-due, .cal-meet-row") || panel.querySelector(".cal-agenda-head");
    const scroll = card.closest(".scroll");
    if (!scroll) return;
    const bounds = scroll.getBoundingClientRect();
    const delta = Math.min(card.getBoundingClientRect().top - bounds.top - 4, first.getBoundingClientRect().bottom - bounds.bottom + 4);
    if (delta > 0) scroll.scrollTop += delta;
}

async function _loadMeetings(page, from_date, to_date, force=false) {
    if (!force && page.getAttribute("aria-busy") == "true") return;
    // A confirmed cancellation supersedes any poll started before the change.
    const request = state.meetingLoad = Symbol();
    page.setAttribute("aria-busy", "true");
    const today = localDate();
    const includeRooms = state.canJoin && from_date <= today && today <= to_date;
    const [events, calls] = await Promise.all([
        _restMeetings("for_range", {from_date: _dateFor(from_date, -1), to_date: _dateFor(to_date, 1)}, {silent: true}),
        includeRooms ? apiman.rest(`${APP_CONSTANTS.API_PATH}/telemeet`, "GET", {op: "my_rooms", ..._me()}, true)
            .catch(err => {LOG.error(`Open calls failed: ${err}`); return null;}) : null]);
    if (!page.isConnected || request !== state.meetingLoad) return;
    page.removeAttribute("aria-busy");

    const rooms = calls?.rooms || [];
    const previous = state.meetings;
    const byMeeting = new Map(rooms.filter(room => room.meeting_id).map(room => [room.meeting_id, room]));
    state.meetings = (events?.meetings || []).map(m => ({...m, date: localDate(m.starts_at),
        room: byMeeting.get(m.meeting_id)}));
    // Show calls without a visible calendar event on today's agenda.
    for (const room of rooms) {
        if (room.meeting_id && state.meetings.some(m => m.meeting_id == room.meeting_id && m.date >= from_date && m.date <= to_date)) continue;
        state.meetings.push({title: room.title, date: today, starts_at: room.created_at, room});
    }
    const error = !events ? trUI("Scheduled meetings unavailable.") : includeRooms && !calls?.result ? trUI("Open calls unavailable.") : "";
    if (error == state.meetingError && JSON.stringify(previous) == JSON.stringify(state.meetings)) return;
    state.meetingError = error;
    _updateMarkers(page);
    const list = page.querySelector("#cal-meetings");
    if (list) list.innerHTML = _meetingRows(state.selected);
}

// Refresh the date summaries in place so polling never steals focus or disturbs a draft.
function _updateMarkers(page) {
    const today = localDate();
    for (const card of page.querySelectorAll(".cal-day")) {
        const date = card.dataset.date;
        const tasks = state.tasks?.filter(t => t.due_date == date) || [];
        const overdue = tasks.some(task => taskDue(task, today).overdue);
        const meetings = state.meetings.filter(m => m.date == date).length;
        const markers = card.querySelector(".cal-markers");
        markers.innerHTML = (tasks.length ? `<i class="cal-dot${overdue ? " overdue" : ""}"></i>` : "") +
            (meetings ? '<i class="cal-dot meeting"></i>' : "");
        const summary = [_longDate(date), card.querySelector(".cal-day-target")?.textContent,
            tasks.length && `${trUI("Tasks due")} · ${tasks.length}`, overdue && trUI("Overdue"),
            meetings && `${trUI("Meetings")} · ${meetings}`].filter(Boolean).join(", ");
        card.title = summary;
        card.setAttribute("aria-label", summary);
    }
}

function _meetingRows(date) {
    const error = state.meetingError ? `<div class="sm t3" role="alert">${trUI`${state.meetingError} Try Refresh.`}</div>` : "";
    const rows = state.meetings.filter(m => m.date == date).map(m => {
        const endDate = m.ends_at && localDate(m.ends_at);
        const owner = m.is_owner ? state.owner : state.roster.find(p => p.person_id == m.owner_person_id)?.display_name;
        const time = m.ends_at ? `${locale.formatTime(m.starts_at)}–${endDate == date ? "" : shortDate(endDate) + " "}${locale.formatTime(m.ends_at)} ·
            ${m.attendees.length} ${m.attendees.length == 1 ? trUI("Person") : trUI("People")}` :
            trUI`Started by ${states.esc(m.room.owner_name)} · ${locale.formatTime(m.starts_at)}`;
        const canJoin = state.canJoin && (m.room || (m.attendees.length >= 2 && m.attendees.length <= 6));
        return `<div class="cal-meet-row"${m.meeting_id && m.meeting_id == state.meetingId ? ' aria-current="true" tabindex="-1"' : ""}>
            <div class="cal-meet-info grow"><strong>${states.esc(m.title)}</strong>
                <div class="cal-meta">${time}${owner ? ` · ${states.esc(owner)}` : ""}</div>
                ${m.agenda ? `<div class="sm t2 meet-agenda">${trUI`Agenda · ${states.esc(m.agenda)}`}</div>` : ""}
                ${m.room ? `<span class="cal-chip cal-live">${trUI`Open · ${m.room.live_count} in the call now`}</span>` : ""}</div>
            ${m.meeting_url ? `<a class="btn sm" href="${states.esc(m.meeting_url)}" target="_blank" rel="noopener noreferrer">${trUI("Join interview")}</a>` :
                canJoin ? `<button class="btn sm" data-meet="join" ${m.room ? `data-room="${states.esc(m.room.room_id)}"` :
                `data-id="${states.esc(m.meeting_id)}"`}>${trUI("Join call")}</button>` : ""}
            ${m.is_owner && !m.meeting_url ? `<button type="button" class="btn sm" data-meet="cancel" aria-haspopup="dialog" data-id="${states.esc(m.meeting_id)}">${trUI("Cancel meeting")}</button>` : ""}
        </div>`;
    }).join("");
    return error + rows || `<div class="sm t3">${trUI("No meetings scheduled.")}</div>`;
}

function _dueChip(task) {
    const minutes = task.due_time_minutes;
    const time = minutes == null ? "" : ` ${String(Math.floor(minutes/60)).padStart(2,"0")}:${String(minutes%60).padStart(2,"0")}`;
    const due = taskDue(task, localDate());
    const label = task.status == "done" ? trUI("Done") : task.status == "blocked" ? trUI("Blocked") : due.label;
    return `<button type="button" class="cal-due" aria-haspopup="dialog" data-deadline="${states.esc(task.task_ref)}">
        <span class="cal-task-title">${states.esc(task.title)}</span>
        <span class="cal-meta">${states.esc(state.owner)} · ${states.esc(task.task_ref)}</span>
        <span class="cal-tag${due.overdue ? " overdue" : task.due_date == localDate() && task.status != "done" ? " today" : ""}"
            title="${states.esc(due.date)}">${states.esc(label)}${time}</span>
    </button>`;
}

// Leave the selected date, scroll position and meeting draft in place. The
// shared task drawer does a fresh authorized lookup, including for Done tasks.
async function _openDeadline(page, marker, range) {
    const {renderTaskDrawer} = await import("./tasks.mjs");
    if (!marker.isConnected || page.inert) return;
    const overlay = document.createElement("div");
    overlay.className = "cal-task-overlay tk";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", marker.dataset.deadline);
    page.after(overlay);
    page.inert = true;
    const close = () => {
        if (!overlay.isConnected) return;
        overlay.remove();
        page.inert = false;
        marker.focus({preventScroll: true});
        _refreshDeadlines(page, range);
    };
    overlay.addEventListener("keydown", event => {
        if (event.defaultPrevented) return;
        if (event.key == "Escape") return overlay.querySelector('[data-tk="close"], [data-action="close"]')?.click();
        if (event.key != "Tab") return;
        const targets = [...overlay.querySelectorAll("button, input, select, textarea, a[href], summary")]
            .filter(element => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length);
        if (targets.length && event.target == (event.shiftKey ? targets[0] : targets.at(-1))) {
            event.preventDefault();
            (event.shiftKey ? targets.at(-1) : targets[0]).focus();
        }
    });
    await renderTaskDrawer(overlay, marker.dataset.deadline, close);
}

// A task may have moved dates, changed owners, been deleted or become
// inaccessible. Replace only deadline markers, even when the refresh fails.
async function _refreshDeadlines(page, range) {
    const request = state.deadlineRequest = Symbol();
    const due = await _rest("tasks_due", range);
    if (!page.isConnected || request !== state.deadlineRequest) return;
    state.tasks = due?.tasks;
    const active = document.activeElement;
    const slot = active?.closest("[data-deadlines]");
    page.querySelector(".cal-note").hidden = !!due;
    _updateMarkers(page);
    for (const group of page.querySelectorAll("[data-deadlines]"))
        group.innerHTML = _deadlines(group.dataset.deadlines);
    if (slot && page.contains(slot)) {
        const marker = [...slot.querySelectorAll("[data-deadline]")].find(el => el.dataset.deadline == active.dataset.deadline);
        (marker || page.querySelector('.cal-day[aria-pressed="true"]') ||
            page.querySelector('[data-view][aria-pressed="true"]')).focus({preventScroll: true});
    }
}

function _deadlines(date) {
    if (!state.tasks) return "";
    const tasks = state.tasks.filter(t => t.due_date == date);
    return `<h3><i class="cal-dot" aria-hidden="true"></i>${trUI("Tasks due")}</h3>${tasks.map(_dueChip).join("") ||
        `<div class="sm t3">${trUI("No tasks due.")}</div>`}`;
}

function _target(day) {
    if (!day) return "";
    if (!day.excluded) return locale.formatDuration(day.target_seconds);
    if (day.excluded.reason == "off_day") return trUI("Day off");
    if (day.excluded.reason == "undeclared") return trUI("Working hours not declared");
    return day.excluded.leave_type || trUI("On leave");
}

function _dayCard(date, day) {
    const otherMonth = state.view == "month" && date.slice(0, 7) != state.selected.slice(0, 7);
    return `<button type="button" class="cal-day${otherMonth ? " adjacent" : ""}" data-cal="day" data-date="${date}"
        ${date == localDate() ? 'aria-current="date"' : ""} aria-controls="cal-day">
        <span class="cal-number">${Number(date.slice(-2))}</span>
        ${day ? `<span class="cal-day-target">${states.esc(_target(day))}</span>` : ""}
        <span class="cal-markers" aria-hidden="true"></span>
    </button>`;
}

async function _paintDay(root, focus) {
    const panel = root.querySelector("#cal-day");
    if (!panel) return;
    const date = state.selected;
    for (const card of root.querySelectorAll(".cal-day")) {
        const selected = card.dataset.date == date;
        card.tabIndex = selected ? 0 : -1;
        card.setAttribute("aria-pressed", String(selected));
    }
    panel.innerHTML = states.loading({rows: 2});
    const [facts, roster] = await Promise.all([_rest("day_facts", {date}), focus ? null : _rest("roster", {date})]);
    if (!panel.isConnected || state.selected != date) return;
    state.roster = roster?.roster || [];
    const target = _target(state.targets.find(day => day.date == date));
    panel.innerHTML = `
        <div class="cal-agenda-head">
            <div class="grow">
                <h2 id="cal-heading" aria-live="polite" title="${_longDate(date)}"><span>${weekdayDate(date)}</span><span class="cal-brief">${shortDate(date)}</span></h2>
                <div class="cal-meta">${states.esc(userZone())}${target ? ` · ${states.esc(target)}` : ""}</div>
            </div>
            ${focus ? "" : `<button class="btn pri" data-meet="schedule" aria-controls="cal-compose" aria-expanded="false">${trUI("Schedule")}</button>`}
        </div>
        ${!facts ? `<p class="sm">${trUI("Day information unavailable.")}</p>` : facts.leave ? `<p class="sm"><span class="tm-chip leave">${trUI("on leave")}</span>
            ${states.esc(facts.leave[0].leave_type)} · ${shortDate(facts.leave[0].from_date)}–${shortDate(facts.leave[0].to_date)}</p>` : ""}
        ${facts?.public_holiday ? `<p class="sm">${trUI`Public holiday · ${states.esc(facts.public_holiday)}`}</p>` : ""}
        <div id="cal-compose" ${focus ? "" : "hidden"}></div>
        <div class="cal-agenda">
            <div data-deadlines="${date}">${_deadlines(date)}</div>
            <div>
                <div class="row"><h3 class="grow"><i class="cal-dot meeting" aria-hidden="true"></i>${trUI("Meetings")}</h3>
                    <button class="btn sm" data-meet="refresh">${trUI("Refresh")}</button></div>
                <div id="cal-meetings">${_meetingRows(date)}</div>
            </div>
        </div>`;
    const composer = panel.querySelector("#cal-compose");
    if (focus) return _focusForm(composer, focus);
    panel.querySelector('[data-meet="schedule"]').onclick = () => _toggleSchedule(panel, composer.hidden);
    composer.onkeydown = event => {
        if (event.key == "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            _toggleSchedule(panel, false);
        }
    };
    composer.innerHTML = `<form id="cal-meeting"><fieldset>
        <h3>${trUI("New meeting")}</h3>
        <div class="row wrap">
            <label class="tw-field">${trUI("Meeting title")}<input aria-required="true" class="inp" id="meet-title" placeholder="${trUI("Title")}"></label>
            <label class="tw-field">${trUI`Start · ${states.esc(userZone())}`}<input aria-required="true" class="inp" id="meet-start" type="time" value="10:00"></label>
            <label class="tw-field">${trUI("Duration")}<select aria-required="true" class="inp" id="meet-duration">
                <option value="15">${trUI("15 min")}</option>
                <option value="30">${trUI("30 min")}</option>
                <option value="45">${trUI("45 min")}</option>
                <option value="60" selected>${trUI("60 min")}</option>
                <option value="90">${trUI("90 min")}</option>
                <option value="120">${trUI("120 min")}</option>
            </select></label>
            <label class="build-check"><input type="checkbox" id="meet-recurring"> ${trUI("Project weekly cost")}</label>
        </div>
        <div class="row wrap">${state.roster.map(p => `<label class="build-check">
            <input type="checkbox" data-meet-person="${states.esc(p.person_id)}"> ${states.esc(p.display_name || p.person_id)}</label>`).join("") ||
            `<span class="sm t3">${trUI("No one else is in this org yet.")}</span>`}</div>
        <div class="row wrap">
            <button type="submit" class="btn sm pri" data-meet="create" aria-live="polite">${trUI("Create")}</button>
            <button type="button" class="btn sm" data-meet="cut30">${trUI("Cut to 30 min")}</button>
            <button type="button" class="btn sm" data-meet="suggest">${trUI("Suggest times")}</button>
        </div>
        <div id="meet-error" class="meet-warning" role="alert"></div>
        <div id="meet-suggest"></div>
        <div id="meet-preview" role="status"></div>
    </fieldset></form>`;

    const form = composer.querySelector("#cal-meeting");
    form.onsubmit = event => {
        event.preventDefault();
        _createMeeting(form);
    };
    form.oninput = () => {form.querySelector("#meet-error").textContent = "";};
    wireMeetingPlan(panel, date, (day, minutes) => _pickSuggestion(root, day, minutes));
}

// Hiding the inline editor keeps the draft intact while reviewing this date's agenda.
function _toggleSchedule(panel, open) {
    const editor = panel.querySelector("#cal-compose");
    const trigger = panel.querySelector('[data-meet="schedule"]');
    editor.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    trigger.classList.toggle("pri", !open);
    trigger.textContent = open ? trUI("Close") : trUI("Schedule");
    (open ? editor.querySelector("#meet-title") : trigger).focus();
}

/** Focus is a personal Calendar event. No invitations, meeting room or time entry. */
function _focusForm(panel, draft) {
    const title = draft.task_ref ? trUI`Focus time · ${draft.task_ref}` : trUI("Focus time");
    panel.insertAdjacentHTML("beforeend", `<form class="col">
        <div class="up t3">${trUI`${states.esc(title)} · Only you`}</div>
        <div class="row wrap">
            <label class="col sm">${trUI("Date")}<input class="inp" type="date" id="focus-date" required
                min="${localDate()}" value="${state.selected}"></label>
            <label class="col sm">${trUI`Start · ${states.esc(userZone())}`}
                <input class="inp" type="time" id="focus-start" required value="10:00"></label>
            <label class="col sm">${trUI("Minutes")}<input class="inp" type="number" min="1" max="1440" required
                id="focus-duration" value="${states.esc(draft.minutes ?? 120)}"></label>
        </div>
        <div class="row wrap">
            <button class="btn pri" type="submit">${trUI("Block focus time")}</button>
            <button class="btn" type="button">${trUI("Cancel")}</button>
            <span class="sm meet-warning" role="alert"></span>
        </div>
    </form>`);
    const form = panel.querySelector("form"), error = form.querySelector('[role="alert"]');
    const start = form.querySelector("#focus-start");
    if (state.selected == localDate()) {
        const next = (Math.floor(Date.now()/900000) + 1)*900;
        start.value = localDate(next) == state.selected ? localClock(next) : "";
    }
    form.querySelector('[type="button"]').onclick = () => _view();
    form.oninput = () => {error.textContent = "";};
    form.onsubmit = async event => {
        event.preventDefault();
        if (form.inert) return;
        const date = form.querySelector("#focus-date").value;
        const starts_at = localEpoch(date, start.value);
        if (starts_at == null || starts_at <= Date.now()/1000) {
            error.textContent = trUI("Choose a future date and time in your time zone."); return;
        }
        const ends_at = starts_at + Number(form.querySelector("#focus-duration").value)*60;
        form.inert = true;
        try {
            const check = await apiman.rest(`${APP_CONSTANTS.API_PATH}/meetingpost`, "POST",
                {op: "preview", ..._me(), starts_at, ends_at}, true);
            if (!form.isConnected) return;
            const self = check?.participants?.[0];
            if (!check?.result || !self) {error.textContent = check?.reason || trUI("Couldn’t check availability. Try again."); return;}
            if (self.busy || self.on_leave) {error.textContent = trUI("Choose a time without meetings or approved leave."); return;}
            const saved = await _restMeetings("create", {title, starts_at, ends_at});
            if (!saved) {error.textContent = trUI("Couldn’t save the focus block. Try again."); return;}
            if (form.isConnected) {state.selected = date; return _view();}
        } catch (err) {error.textContent = trUI("Couldn’t check availability. Try again.");}
        finally {form.inert = false;}
    };
    start.focus();
}

async function _createMeeting(panel) {
    const button = panel.querySelector('[data-meet="create"]');
    const error = panel.querySelector("#meet-error");
    if (button.disabled) return;
    error.textContent = "";
    const title = panel.querySelector("#meet-title").value.trim();
    const start = panel.querySelector("#meet-start");
    const duration = Number(panel.querySelector("#meet-duration").value);
    if (!title || !start.value) {
        error.textContent = trUI("A meeting needs a title and a start time.");
        (title ? start : panel.querySelector("#meet-title")).focus();
        return;
    }
    const attendee_person_ids = Array.from(panel.querySelectorAll("[data-meet-person]:checked"))
        .map(box => box.getAttribute("data-meet-person"));

    const starts_at = meetingStart(state.selected, start);
    if (starts_at == null) {
        error.textContent = trUI("Choose a valid date and start time in your time zone.");
        start.focus();
        return;
    }
    const ends_at = starts_at + duration*60;
    const response = await runMeetingAction(button, trUI("Creating…"), () =>
        _restMeetings("create", {title, starts_at, ends_at, attendee_person_ids}, {error}));
    // A date change replaces the form but can leave the surrounding day panel connected.
    if (!panel.isConnected) return;
    const restoreFocus = document.activeElement === document.body && !panel.closest("[hidden]");
    if (!response) {
        if (restoreFocus) button.focus({preventScroll: true});
        return;
    }
    const calendar = state;
    states.toast({message: trUI("Meeting scheduled."), ms: 2500});
    await _view();
    if (restoreFocus && state === calendar)
        calendar.root.querySelector('[data-meet="schedule"]')?.focus({preventScroll: true});
}

/** Picking a suggestion can switch the selected day, so the in-progress composer fields are preserved across the repaint. */
async function _pickSuggestion(root, date, epochMinutes) {
    const draft = _captureDraft(root.querySelector("#cal-day"));
    state.selected = date;
    state.weekStart = _mondayOf(date);
    if (state.view == "day" || !root.querySelector(`.cal-day[data-date="${date}"]`)) await _view();
    else await _paintDay(root);
    const panel = root.querySelector("#cal-day");
    if (!panel?.querySelector('#meet-title') || state.selected != date) return;
    _toggleSchedule(panel, true);
    _applyDraft(panel, draft);
    selectMeetingStart(panel.querySelector("#meet-start"), epochMinutes*60);
    panel.querySelector("#meet-start").dispatchEvent(new Event("change"));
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

async function _cancelMeeting(page, button) {
    const meeting_id = button.dataset.id;
    const meeting = state.meetings.find(item => item.meeting_id === meeting_id);
    if (!meeting?.is_owner || meeting.meeting_url || button.disabled) return;
    const confirmed = await states.confirmDestructive({
        title: trUI`Cancel “${meeting.title}”?`,
        body: `${fullDate(meeting.date)} · ${locale.formatTime(meeting.starts_at)} · ${userZone()}`,
        cancelLabel: trUI("Keep meeting"), confirmLabel: trUI("Cancel meeting")
    });
    if (!confirmed || !button.isConnected) return;
    await runMeetingAction(button, trUI("Cancelling…"), async () => {
        const response = await _restMeetings("cancel", {meeting_id});
        if (!response || !page.isConnected) return;
        states.toast({message: trUI("Meeting cancelled."), ms: 2500});
        // Keep any open scheduler and its unsent changes intact.
        const {from_date, to_date} = _period();
        await _loadMeetings(page, from_date, to_date, true);
    });
    if (page.isConnected && document.activeElement === document.body)
        (button.isConnected ? button : page.querySelector('[data-meet="refresh"]'))?.focus({preventScroll: true});
}

function _shift(direction) {
    if (state.view == "month") {
        const d = new Date(state.month + "-01");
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
    if (!response?.result) {states.toast({message: response?.reason || trUI("The calendar did not respond."), ms: 8000}); return null;}
    return response;
}

async function _restMeetings(op, extra={}, {silent=false, error}={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_MEETINGS}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Meetings op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (error) error.textContent = response?.reason || trUI("Save not confirmed. Refresh meetings before trying again.");
        else if (!silent) states.toast({message: response?.reason || (op == "cancel" ?
            trUI("Cancellation not confirmed. Refresh meetings to check.") : trUI("The meeting did not save.")), ms: 8000});
        return null;
    }
    return response;
}

/** Opens (or reuses) the Telemeet room for a meeting and hands it to the Telemeet screen. */
async function _joinCall(button) {
    if (button.disabled) return;
    const {shell} = await import("../shell.mjs");
    if (document.querySelector(".tmt-room")) {
        shell.setSurface("telemeet");
        return;
    }
    let room_id = button.dataset.room;
    if (!room_id) {
        button.disabled = true;
        let response;
        try {
            response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/telemeet`, "GET",
                {op: "create_room", ..._me(), meeting_id: button.dataset.id}, true);
        } catch (err) {LOG.error(`Telemeet create_room failed: ${err}`);}
        button.disabled = false;
        if (!response?.result) {states.toast({message: response?.reason || trUI("The call could not be opened."), ms: 8000}); return;}
        room_id = response.room.room_id;
    }
    if (!button.isConnected) return;
    window.__tw_join_room = room_id;
    shell.setSurface("telemeet");
}

const _mondayOf = iso => {
    const d = new Date(`${iso}T00:00:00Z`);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() - day + 1);
    return d.toISOString().substring(0, 10);
};
const _weekLabel = weekStart => {
    const d = new Date(`${weekStart}T00:00:00Z`);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return trUI`Week ${Math.ceil((((d - yearStart)/86400000) + yearStart.getUTCDay() + 1) / 7)}`;
};
const _longDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(uiLanguage,
    {weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC"});

/**
 * Calendar and Telemeet use the same availability checks and team-time estimates.
 * Telemeet also reviews a new call with the organizer before inviting anyone.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {trUI, uiLanguage} from "../messages.mjs";
import {apimanager} from "/framework/js/apimanager.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {locale} from "../locale.mjs";
import {localDate, localClock, localEpoch, localTime, shiftDate, userZone} from "../timezone.mjs";

const slotLabel = epoch => new Date(epoch*1000).toLocaleDateString(uiLanguage,
    {timeZone: userZone(), weekday: "short", day: "numeric", month: "short"}) + " · " + locale.formatTime(epoch) + " " + localTime(epoch).offset;

// Keep a selected slot's exact instant, including during a repeated DST hour.
export function selectMeetingStart(start, seconds) {
    start.value = localClock(seconds);
    start.dataset.selectedEpoch = String(seconds);
}

export function meetingStart(day, start) {
    const seconds = Number(start.dataset.selectedEpoch);
    if (Number.isFinite(seconds) && localDate(seconds) == day && localClock(seconds) == start.value) return seconds;
    return localEpoch(day, start.value);
}

// POST preserves attendee arrays and keeps the agenda out of request URLs.
async function request(op, fields={}) {
    const response = await apimanager.rest({url: APP_CONSTANTS.API_PATH + "/meetingpost", type: "POST",
        req: {op, id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(), ...fields},
        sendToken: true, sendErrResp: true, timeout: 20000});
    if ([401, 403].includes(response?.respErr?.status)) throw new Error(trUI("Sign in again to check meeting access."));
    if (!response || response.respErr) throw Object.assign(new Error(op == "schedule" ?
        trUI("Scheduling could not be confirmed. Retry to check and complete this meeting.") :
        trUI("Could not reach the meeting service. Try again.")), {retry: true});
    if (!response.result) throw new Error(trUI(response.reason || "Could not reach the meeting service. Try again."));
    return response;
}

function describe(person, starts_at) {
    const details = [person.display_name || trUI("Participant")];
    if (person.timezone) details.push(new Date(starts_at*1000).toLocaleString(uiLanguage,
        {timeZone: person.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short"}) + " " + person.timezone);
    if (person.on_leave) details.push(trUI("On leave"));
    if (person.busy) details.push(trUI("Meeting conflict"));
    if (person.reason == "undeclared") details.push(trUI("Working hours not declared"));
    else if (person.reason == "off_day") details.push(trUI("Day off"));
    else if (person.outside_hours) details.push(trUI("Outside working hours"));
    return details.join(" · ");
}

/** Keep the form intact while suggestions and attendee checks are in flight. */
export function wireMeetingPlan(panel, date, pick) {
    const find = selector => panel.querySelector(selector);
    const preview = find("#meet-preview"), suggestions = find("#meet-suggest");
    const boxes = Array.from(panel.querySelectorAll("[data-meet-person]"));
    const start = find("#meet-start"), duration = find("#meet-duration"), dateInput = find("#meet-date");
    let version = 0;
    for (const field of [dateInput, start]) field?.addEventListener("input", () => {delete start.dataset.selectedEpoch;});
    function selection() {
        const day = dateInput?.value || date;
        const starts_at = meetingStart(day, start);
        if (starts_at == null)
            throw new Error(trUI("Choose a valid date and start time in your time zone."));
        const attendee_person_ids = boxes.filter(box => box.checked).map(box => box.dataset.meetPerson);
        if (!attendee_person_ids.length) throw new Error(trUI("Select participants to check availability and meeting cost."));
        if (dateInput && attendee_person_ids.length > 5) throw new Error(trUI("Choose up to five other participants."));
        return {starts_at, ends_at: starts_at + Number(duration.value)*60, attendee_person_ids};
    }

    async function check() {
        const current = ++version;
        suggestions.replaceChildren();
        preview.textContent = trUI("Checking availability…");
        try {
            const choice = selection();
            const result = await request("preview", choice);
            if (current != version || !preview.isConnected) return;
            const {participants, team_minutes, duration_minutes} = result;
            const cost = trUI`${locale.formatDuration(team_minutes*60)} of team time · ${participants.length} ${participants.length == 1 ? trUI("person") : trUI("people")} × ${duration_minutes} min`;
            const projection = find("#meet-recurring")?.checked ?
                `<div class="sm t3">${trUI`Weekly estimate · ${(team_minutes*4.345/60).toFixed(1)}h per month · ${Math.round(team_minutes*52/60)}h per year`}</div>` : "";
            const rows = participants.map(p => describe(p, choice.starts_at));
            preview.innerHTML = `<b class="sm">${states.esc(cost)}</b>${projection}` + participants.map((p,i) =>
                `<div class="sm ${p.on_leave || p.busy || p.outside_hours || p.reason ? "meet-warning" : "t2"}">${states.esc(rows[i])}</div>`).join("");
            return {choice, participants, rows, cost};
        } catch (err) {
            if (current == version) preview.textContent = err.message;
        }
    }

    for (const input of [dateInput, start, duration, find("#meet-recurring"), ...boxes])
        if (input) input.onchange = check;
    find('[data-meet="cut30"]').onclick = () => {
        duration.value = "30";
        duration.dispatchEvent(new Event("input", {bubbles: true}));
        check();
    };
    find('[data-meet="suggest"]').onclick = async () => {
        const current = version;
        suggestions.textContent = trUI("Checking the next seven days…");
        try {
            const {slots} = await request("suggest", selection());
            if (current != version || !suggestions.isConnected) return;
            suggestions.innerHTML = slots.length ? `<div class="row wrap">${slots.map(slot =>
                `<button type="button" class="btn sm" data-meet="pick" data-start="${slot.starts_at}">${slotLabel(slot.starts_at)}</button>`).join("")}</div>` :
                trUI("No common time in the next seven days. Try another date or a shorter meeting.");
            for (const b of suggestions.querySelectorAll("[data-start]")) b.onclick = () => {
                const seconds = Number(b.dataset.start);
                if (pick) return pick(localDate(seconds), seconds/60);
                dateInput.value = localDate(seconds);
                dateInput.dispatchEvent(new Event("input", {bubbles: true}));
                selectMeetingStart(start, seconds);
                check();
            };
        } catch (err) {
            if (current == version) suggestions.textContent = err.message;
        }
    };
    check();
    return check;
}

export async function renderMeetingScheduler(host, saved) {
    host.innerHTML = states.loading({rows: 2});
    let roster;
    try {roster = (await request("roster")).roster.filter(p => !p.is_self);}
    catch (err) {
        host.innerHTML = `<div role="alert">${states.esc(err.message)} <button class="btn sm">${trUI("Retry")}</button></div>`;
        host.querySelector("button").onclick = () => renderMeetingScheduler(host, saved);
        return;
    }
    if (!host.isConnected) return;
    const today = localDate(), tomorrow = shiftDate(today, 1);
    host.innerHTML = `<form class="tmt-schedule col">
        <div class="row wrap">
            <label class="col sm grow">${trUI("Meeting title")}<input class="inp" id="meet-title" required maxlength="120" placeholder="${trUI("Meeting title")}"></label>
            <label class="col sm">${trUI("Date")}<input class="inp" id="meet-date" type="date" required min="${today}" value="${tomorrow}"></label>
            <label class="col sm">${trUI`Start · ${states.esc(userZone())}`}
                <input class="inp" id="meet-start" type="time" required value="10:00"></label>
            <label class="col sm">${trUI("Duration")}<select class="inp" id="meet-duration" aria-required="true">
                ${[15,30,45,60,90,120].map(n => `<option value="${n}"${n == 60 ? " selected" : ""}>${trUI`${n} min`}</option>`).join("")}
            </select></label>
        </div>
        <label class="col sm">${trUI("Agenda · Required for meetings over 30 min")}<textarea class="inp" id="meet-agenda" rows="2" maxlength="2000" placeholder="${trUI("What should everyone prepare?")}"></textarea></label>
        <div class="up t3">${trUI("Participants · Choose up to five others")}</div>
        <div class="tmt-pick">${roster.map(p => `<label><input type="checkbox" data-meet-person="${states.esc(p.person_id)}">
            ${states.esc(p.display_name)}</label>`).join("") || `<span class="sm t3">${trUI("No other eligible participants.")}</span>`}</div>
        <div class="row wrap">
            <button type="button" class="btn sm" data-meet="suggest">${trUI("Suggest times")}</button>
            <button type="button" class="btn sm" data-meet="cut30">${trUI("Cut to 30 min")}</button>
            <div class="sm t3" id="meet-suggest" role="status"></div>
        </div>
        <div id="meet-preview" class="sm t2" role="status"></div>
        <div class="row wrap"><button type="submit" class="btn pri" data-meet="create">${trUI("Review meeting")}</button>
            <span class="sm meet-warning" role="alert"></span></div>
    </form>`;
    const form = host.querySelector("form"), error = form.querySelector('[role="alert"]');
    const check = wireMeetingPlan(form);
    const submit = form.querySelector('[data-meet="create"]');
    let pending;
    form.oninput = () => {
        pending = null;
        error.textContent = "";
        submit.textContent = trUI("Review meeting");
    };
    async function schedule() {
        try {await request("schedule", pending);}
        catch (err) {
            if (err.retry) submit.textContent = trUI("Retry");
            else {pending = null; submit.textContent = trUI("Review meeting");}
            throw err;
        }
        pending = null;
        if (form.isConnected) await saved();
    }
    form.onsubmit = async event => {
        event.preventDefault();
        if (form.inert) return;
        const title = form.querySelector("#meet-title").value.trim();
        if (!title) {error.textContent = trUI("Enter a meeting title."); return;}
        const agenda = form.querySelector("#meet-agenda").value.trim();
        if (!agenda && Number(form.querySelector("#meet-duration").value) > 30) {
            error.textContent = trUI("Include an agenda for meetings longer than 30 minutes.");
            return;
        }
        form.inert = true;
        error.textContent = "";
        try {
            // A lost acknowledgement can make our own booking look like a
            // conflict. Replay only the exact, already reviewed request.
            if (pending) return await schedule();
            const reviewed = await check();
            if (!reviewed || !form.isConnected || host.hidden) return;
            const {choice, participants, rows, cost} = reviewed;
            if (choice.starts_at <= Date.now()/1000) throw new Error(trUI("Choose a future date and time."));
            if (participants.some(p => p.busy || p.on_leave))
                throw new Error(trUI("Choose a time without overlapping meetings or approved leave."));
            const confirmed = await states.confirmAction({title: trUI`Schedule “${title}”?`,
                body: `${slotLabel(choice.starts_at)} · ${cost}`, collateral: rows, confirmLabel: trUI("Schedule meeting")});
            if (!confirmed || !form.isConnected) return;
            const client_request_id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
                n => n.toString(16).padStart(2, "0")).join("");
            pending = {...choice, title, agenda, client_request_id};
            await schedule();
        } catch (err) {error.textContent = err.message;}
        finally {form.inert = false;}
    };
    form.querySelector("#meet-title").focus();
}

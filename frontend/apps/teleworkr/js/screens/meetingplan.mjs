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

const localDate = d => new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0, 10);
const localTime = d => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const slotLabel = epoch => new Date(epoch*1000).toLocaleDateString(uiLanguage,
    {weekday: "short", day: "numeric", month: "short"}) + " · " + locale.formatTime(epoch);

// POST preserves attendee arrays and keeps the agenda out of request URLs.
async function request(op, fields={}) {
    const response = await apimanager.rest(APP_CONSTANTS.API_PATH + "/meetingpost", "POST",
        {op, id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(), ...fields}, true);
    if (!response?.result) throw new Error(response?.reason || trUI("Could not reach the meeting service. Try again."));
    return response;
}

function describe(person, starts_at) {
    const details = [person.display_name || trUI("Participant")];
    if (person.timezone) details.push(new Date(starts_at*1000).toLocaleString(uiLanguage,
        {timeZone: person.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short"}));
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
    function selection() {
        const day = dateInput?.value || date;
        const instant = new Date(`${day}T${start.value}:00`);
        if (!Number.isFinite(instant.getTime()) || localDate(instant) != day || localTime(instant) != start.value)
            throw new Error(trUI("Choose a valid date and start time in your time zone."));
        const attendee_person_ids = boxes.filter(box => box.checked).map(box => box.dataset.meetPerson);
        if (!attendee_person_ids.length) throw new Error(trUI("Select participants to check availability and meeting cost."));
        if (dateInput && attendee_person_ids.length > 5) throw new Error(trUI("Choose up to five other participants."));
        const starts_at = instant.getTime()/1000;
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
                const seconds = Number(b.dataset.start), d = new Date(seconds*1000);
                if (pick) return pick(localDate(d), seconds/60);
                dateInput.value = localDate(d);
                start.value = localTime(d);
                start.dispatchEvent(new Event("input", {bubbles: true}));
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
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate()+1);
    host.innerHTML = `<form class="tmt-schedule col">
        <div class="row wrap">
            <label class="col sm grow">${trUI("Meeting title")}<input class="inp" id="meet-title" required maxlength="120" placeholder="${trUI("Meeting title")}"></label>
            <label class="col sm">${trUI("Date")}<input class="inp" id="meet-date" type="date" required min="${localDate(new Date())}" value="${localDate(tomorrow)}"></label>
            <label class="col sm">${trUI`Start · ${states.esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}`}
                <input class="inp" id="meet-start" type="time" required value="10:00"></label>
            <label class="col sm">${trUI("Duration")}<select class="inp" id="meet-duration">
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
    form.oninput = () => {error.textContent = "";};
    form.onsubmit = async event => {
        event.preventDefault();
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
            const reviewed = await check();
            if (!reviewed || !form.isConnected || host.hidden) return;
            const {choice, participants, rows, cost} = reviewed;
            if (choice.starts_at <= Date.now()/1000) throw new Error(trUI("Choose a future date and time."));
            if (participants.some(p => p.busy || p.on_leave))
                throw new Error(trUI("Choose a time without overlapping meetings or approved leave."));
            const confirmed = await states.confirmAction({title: trUI`Schedule “${title}”?`,
                body: `${slotLabel(choice.starts_at)} · ${cost}`, collateral: rows, confirmLabel: trUI("Schedule meeting")});
            if (!confirmed || !form.isConnected) return;
            await request("schedule", {...choice, title, agenda});
            if (form.isConnected) await saved();
        } catch (err) {error.textContent = err.message;}
        finally {form.inert = false;}
    };
    form.querySelector("#meet-title").focus();
}

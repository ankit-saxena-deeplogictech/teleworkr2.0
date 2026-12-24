/**
 * K6 — panel scheduling for a single pipeline application and round. The
 * service searches working windows, leave, capacity and calendar conflicts,
 * then rechecks the selected instants at offer and booking time.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {states} from "../states.mjs";
import {clientEventId} from "../clientevent.mjs";
import {joinLink, localTime, localZone, meetingUrl, safeZone, slotEpoch, slotText} from "../interview.mjs";

const {esc} = states;
const zoneOf = record => safeZone(record.candidate.timezone) || localZone();
const byRound = (rows, roundId) => (rows || []).filter(row => row.round_id == roundId);
const today = zone => localTime(Date.now()/1000, zone).date;
const slotCount = count => trUI`${count} slot${englishSuffix(count)}`;

export function panelsHtml(round, record, state) {
    const panels = byRound(record.panels, round.round_id);
    const offers = byRound(record.slot_offers, round.round_id);
    const moving = panels.find(row => row.status == "scheduled" && row.panel_assignment_id == state.reschedulingPanelId);
    const zone = zoneOf(record);
    return `<section class="rc-interviews">
        <h3>${trUI`Interviews · ${esc(round.title)}`}</h3>
        ${panels.map(panel => `<div class="tr-card" data-panel="${esc(panel.panel_assignment_id)}">
            <div class="row wrap"><b class="sm">${esc(slotText(panel, zone))}</b>
                <span class="chip">${esc(statusLabel(panel.status.replaceAll("_"," ")))}</span>
                ${panel.status == "scheduled" ? joinLink(panel.meeting_url) : ""}
            </div>
            <div class="sm t2">${panel.interviewers.map(person => esc(person.name)).join(", ")}
                ${panel.reason ? " · " + esc(panel.reason) : ""}</div>
            ${panel.status == "scheduled" && state.canSchedule ? `<fieldset class="row wrap rc-interview-actions">
                <button class="btn sm" data-rc="panel-move">${trUI("Reschedule")}</button>
                <button class="btn sm pri" data-rc="panel-held">${trUI("Held · log time")}</button>
                <label class="tw-field grow">${trUI("Reason for cancellation or no-show")}<input class="inp" required data-panel-reason maxlength="2000" aria-label="${trUI("Reason for cancellation or no-show")}"></label>
                <button class="btn sm" data-rc="panel-cancel">${trUI("Cancel interview")}</button>
                <button class="btn sm" data-rc="panel-noshow">${trUI("Panel no-show")}</button>
            </fieldset>` : ""}
        </div>`).join("")}
        ${offers.map(offer => `<div class="tr-card">
            <div class="row wrap"><b class="sm grow">${offer.slots.length ? trUI("Awaiting the candidate’s choice") :
                trUI("All offered times have passed. Withdraw them to choose new slots.")}</b>
                ${state.canSchedule && state.canManagePortal ?
                    `<button class="btn sm" data-cancel-offer="${esc(offer.offer_id)}">${trUI("Withdraw slots")}</button>` : ""}</div>
            ${offer.slots.map(s => `<div class="sm t2">${esc(slotText(s, zone))}</div>`).join("")}
        </div>`).join("")}
        ${!panels.length && !offers.length ? `<p class="sm t2">${trUI("No interview scheduled yet.")}</p>` : ""}
        ${state.canSchedule && (moving || !offers.length) ? composerHtml(record, state, moving) : ""}
    </section>`;
}

function composerHtml(record, state, moving) {
    const {candidate} = record;
    const base = safeZone(candidate.timezone);
    const hours = candidate.availability_hours;
    const clock = m => [Math.floor(m/60), m%60].map(v => String(v).padStart(2, "0")).join(":");
    const weekday = new Intl.DateTimeFormat(uiLanguage, {weekday: "short", timeZone: "UTC"});
    const availability = [hours && base && [
        hours.days.map(day => weekday.format(Date.UTC(2024, 0, day))).join(", "),
        clock(hours.start_minute) + "–" + clock(hours.end_minute), base
    ].join(" "), candidate.availability_notes].filter(Boolean).join(" · ");
    const zones = [...new Set([base, localZone(), "UTC"].filter(Boolean))];
    const current = moving && localTime(moving.scheduled_start, zones[0]);
    const selected = moving?.interviewer_person_ids || [];
    const minutes = moving ? (moving.scheduled_end - moving.scheduled_start)/60 : 60;
    const canOffer = state.canManagePortal && !moving;
    const label = zone => zone == base ? trUI`Candidate’s time (${zone})` : zone == "UTC" ? zone : trUI`My time (${zone})`;
    return `<fieldset class="tr-card" data-panel-composer>
        <div class="row wrap">
            <strong class="grow">${moving ? trUI("Reschedule interview") : trUI("Schedule interview")} · ${esc(candidate.full_name)}</strong>
            ${moving ? `<button class="btn sm" data-rc="panel-move-cancel">${trUI("Keep original time")}</button>` : ""}
        </div>
        <div class="sm t2">${base ? "" : trUI("Candidate timezone missing. Showing your timezone. ")}
            ${availability ? trUI("Candidate availability · ") + esc(availability) :
                trUI("The candidate hasn’t shared availability yet.")}</div>
        <div class="up t3">${trUI("Interviewers")} · ${trUI("Required")}</div>
        <div class="row wrap rc-roster">${(state.roster || []).map(person => `<label class="sm">
            <input type="checkbox" data-pc-person="${esc(person.person_id)}"${selected.includes(person.person_id) ? " checked" : ""}${
                moving ? " disabled" : ""}>${esc(person.display_name || person.person_id)}</label>`).join("") ||
            `<p class="sm t2">${trUI("No interviewers are available. Reopen the candidate to refresh the roster.")}</p>`}</div>
        <div class="row wrap rc-interview-actions">
            <label class="sm">${trUI("From date")}<input class="inp" type="date" data-pc-date required
                value="${current?.date || today(zones[0])}"></label>
            <label class="sm">${trUI("Timezone")}<select class="inp" required data-pc-zone>${zones.map(z =>
                `<option value="${esc(z)}">${esc(label(z))}</option>`).join("")}</select></label>
            <label class="sm">${trUI("Duration (min)")}<input class="inp" type="number" min="15" max="240" step="1" required
                data-pc-minutes value="${minutes}"></label>
            <button class="btn pri" data-rc="panel-check">${trUI("Find available slots")}</button>
        </div>
        <div class="sm t2">${trUI("Checks seven days of working hours, meetings, leave and capacity.")}</div>
        <div data-pc-results aria-live="polite"></div>
        <label class="sm">${trUI`Meeting link the candidate can open${moving?.meeting_url ? trUI(" (leave unchanged to reuse)") : ""}`}
            <input type="url" class="inp" placeholder="https://…" maxlength="2048" data-pc-meeting ${moving?.meeting_url ? "data-optional" : "required"}
                value="${esc(moving?.meeting_url || "")}"></label>
        ${moving ? `<label class="tw-field">${trUI("Reason for this change")}<input class="inp" data-optional data-pc-reason maxlength="2000"></label>` : ""}
        <div class="row wrap rc-interview-actions">
            <label class="sm">${trUI("Manual start on first date")}<input class="inp" data-optional type="time" data-pc-start value="${current?.time || ""}"></label>
            <button class="btn" data-rc="panel-submit">${moving ? trUI("Move interview") : trUI("Schedule now")}</button>
            ${canOffer ? `<button class="btn pri" data-rc="panel-offer" disabled>${trUI("Offer slots to candidate")}</button>` : ""}
        </div>
        <div data-pc-status class="sm t2" role="status"></div>
    </fieldset>`;
}

function resultsHtml(result, zone, roster, multiple) {
    const {load, slots, next_date} = result;
    const days = new Map();
    for (const slot of slots) {
        const {date} = localTime(slot.scheduled_start, zone);
        if (!days.has(date)) days.set(date, []);
        days.get(date).push(slot);
    }
    const names = new Map(roster.map(p => [p.person_id, p.display_name]));
    return `<div class="up t3">${trUI("Interviewer load · week of the start date")}</div>
        ${load.map(row => `<p class="sm">${trUI`${esc(names.get(row.person_id) || row.person_id)}
            ${row.timezone ? " · " + esc(row.timezone) : ""} · ${esc(row.panels)} panel${englishSuffix(row.panels)}
            · ${Math.floor(row.seconds/3600)}h ${Math.floor(row.seconds%3600/60)}m`}</p>`).join("")}
        ${!slots.length ? `<div class="tr-note">${trUI`No common slot in these seven days. ${esc([
            next_date ? trUI`Next common date is ${next_date}.` : trUI("No common slot in the next five weeks."),
            load.length > 1 ? trUI("Split the panel or choose another interviewer.") :
                trUI("Choose another interviewer or adjust the search dates.")
        ].join(" "))}
            ${next_date ? `<button class="btn sm" data-pc-next>${trUI`Check from ${esc(next_date)}`}</button>` : ""}`}</div>` :
        `<p class="sm"><b>${trUI`Everyone free · ${esc(zone)}`}</b> ${trUI`· Select one slot to book${multiple ? trUI(" or up to 10 to offer.") : "."}`}</p>
        ${[...days.entries()].map(([date, day], i) => `<details${!i ? " open" : ""}>
            <summary>${date} · ${slotCount(day.length)}</summary>
            <div class="row wrap rc-slots">${day.map(slot => {
                const start = localTime(slot.scheduled_start, zone), end = localTime(slot.scheduled_end, zone);
                return `<label class="chip"><input type="checkbox" data-slot="${slot.scheduled_start}">
                    ${start.time}–${end.time}${date != end.date ? trUI(" +1 day") : ""} ${esc(start.offset)}</label>`;
            }).join("")}</div></details>`).join("")}`}`;
}

export function wirePanels(block, record, state, {post, move, refresh}) {
    const round_id = block.getAttribute("data-round-actions");
    const application_id = record.application.application_id;
    const active = () => block.isConnected && state.selectedApplicationId == application_id;
    const scheduled = byRound(record.panels, round_id);
    const moving = scheduled.find(p => p.status == "scheduled" && p.panel_assignment_id == state.reschedulingPanelId);
    const composer = block.querySelector("[data-panel-composer]");
    const field = name => composer.querySelector(`[data-pc-${name}]`);

    async function submit(control, op, request, message) {
        if (!active() || control.disabled) return;
        control.disabled = true;
        try {
            const result = await post(op, request);
            if (!result || !active()) return;
            await refresh(result, message);
        } finally {control.disabled = false;}
    }

    for (const button of block.querySelectorAll("[data-cancel-offer]")) button.onclick = async () => {
        if (await states.confirmAction({title: trUI("Withdraw these interview slots?"),
            body: trUI("The candidate will no longer be able to choose one."), confirmLabel: trUI("Withdraw slots")}))
            await submit(button, "cancel_slots", {offer_id: button.dataset.cancelOffer}, trUI("Slot offer withdrawn."));
    };
    for (const row of block.querySelectorAll("[data-panel]")) {
        const actions = row.querySelector("fieldset");
        if (!actions) continue;
        const panel_assignment_id = row.dataset.panel;
        const outcome = async kind => {
            const reason = row.querySelector("[data-panel-reason]").value.trim();
            if (!reason && kind != "completed") {
                states.toast({message: trUI("Add a reason for the cancellation or panel no-show.")});
                return;
            }
            if (kind == "completed" && !await states.confirmAction({title: trUI("Mark this interview as held?"),
                body: trUI("Interview time will be added to each interviewer’s timesheet."), confirmLabel: trUI("Log time")})) return;
            if (kind == "cancelled" && !await states.confirmAction({title: trUI("Cancel this interview?"),
                body: trUI("The candidate’s application and round will stay open."), confirmLabel: trUI("Cancel interview")})) return;
            await submit(actions, "panel_outcome", {panel_assignment_id, outcome: kind, reason: reason || undefined},
                {completed:trUI("Interview time logged."), cancelled:trUI("Interview cancelled."), no_show:trUI("Panel no-show recorded.")}[kind]);
        };
        actions.querySelector('[data-rc="panel-move"]').onclick = () => move(panel_assignment_id);
        actions.querySelector('[data-rc="panel-held"]').onclick = () => outcome("completed");
        actions.querySelector('[data-rc="panel-cancel"]').onclick = () => outcome("cancelled");
        actions.querySelector('[data-rc="panel-noshow"]').onclick = () => outcome("no_show");
    }
    if (!composer) return;
    const results = field("results"), info = field("status");
    const action = name => composer.querySelector(`[data-rc="panel-${name}"]`);
    const offer = action("offer"), book = action("submit");
    let zone = field("zone").value, searchId = 0, found = [];
    const selected = () => {
        const starts = new Set([...results.querySelectorAll("[data-slot]:checked")].map(s => Number(s.dataset.slot)));
        return found.filter(s => starts.has(s.scheduled_start));
    };
    function update() {
        const slots = selected();
        field("start").disabled = slots.length > 0;
        book.disabled = slots.length > 1;
        if (offer) {
            offer.disabled = !slots.length;
            offer.textContent = slots.length ? trUI`Offer ${slotCount(slots.length)} to candidate` : trUI("Offer slots to candidate");
        }
        info.textContent = slots.length ? trUI("Selected · ") + slots.map(s => slotText(s, zone)).join(" / ") :
            trUI("Select an available time or enter a manual start time to schedule directly.");
    }
    function clear() {
        searchId++;
        action("check").disabled = false;
        results.replaceChildren();
        found = [];
        update();
    }
    for (const input of composer.querySelectorAll("[data-pc-person], [data-pc-date], [data-pc-minutes]"))
        input.oninput = clear;
    field("zone").onchange = () => {
        const start = field("start"), date = field("date");
        const instant = date.value && start.value ? slotEpoch(date.value, start.value, zone) : null;
        zone = field("zone").value;
        if (instant != null) {
            const current = localTime(instant, zone);
            date.value = current.date;
            start.value = current.time;
        } else start.value = "";
        clear();
    };
    if (moving) action("move-cancel").onclick = () => move(null);

    function request() {
        if (!field("date").reportValidity() || !field("minutes").reportValidity()) return;
        const people = moving ? moving.interviewer_person_ids :
            [...composer.querySelectorAll("[data-pc-person]:checked")].map(p => p.dataset.pcPerson);
        if (!people.length) {info.textContent = trUI("Pick at least one interviewer."); return;}
        return {application_id, round_id, interviewer_person_ids: people, timezone_base: zone,
            from_date: field("date").value, duration_minutes: field("minutes").valueAsNumber,
            ...(moving ? {panel_assignment_id: moving.panel_assignment_id} : {})};
    }
    action("check").onclick = async () => {
        clear();
        const params = request();
        if (!params) return;
        const pending = searchId;
        action("check").disabled = true;
        results.innerHTML = states.loading({rows: 2});
        const result = await post("panel_slots", params);
        if (pending != searchId || !active()) return;
        action("check").disabled = false;
        if (!result) {
            results.innerHTML = `<span role="alert">${trUI("Availability unavailable. Try again.")}</span>
                <button type="button" class="btn sm">${trUI("Retry")}</button>`;
            results.querySelector("button").onclick = () => action("check").click();
            return;
        }
        found = result.slots;
        results.innerHTML = resultsHtml(result, zone, state.roster || [], !!offer);
        if (field("next")) field("next").onclick = () => {
            field("date").value = result.next_date;
            action("check").click();
        };
    };
    results.onchange = event => {
        if (event.target.checked && !offer)
            for (const input of results.querySelectorAll("[data-slot]")) input.checked = input == event.target;
        if (selected().length > 10) {
            event.target.checked = false;
            states.toast({message: trUI("Offer up to 10 slots at a time.")});
        }
        update();
    };
    async function schedule(asOffer) {
        const params = request();
        if (!params || !field("meeting").reportValidity()) return;
        const meeting_url = field("meeting").value.trim() || undefined;
        if (meeting_url && !meetingUrl(meeting_url)) {
            info.textContent = trUI("Use an HTTPS meeting link that the candidate can open.");
            field("meeting").focus();
            return;
        }
        const slots = selected();
        if (asOffer) {
            if (slots.length && slots.length <= 10)
                await submit(composer, "offer_slots", {...params, slots, meeting_url}, trUI`Offered ${slotCount(slots.length)}.`);
            return;
        }
        if (slots.length > 1) return;
        const scheduled_start = slots[0]?.scheduled_start ?? slotEpoch(params.from_date, field("start").value, zone);
        if (!scheduled_start || scheduled_start <= Date.now()/1000) {
            info.textContent = trUI("Choose a future time. For a daylight-saving change, select an available slot.");
            return;
        }
        const when = {scheduled_start, scheduled_end: scheduled_start + params.duration_minutes*60};
        const booked = slotText(when, zoneOf(record));
        if (moving) await submit(composer, "reschedule_panel", {...when, meeting_url, panel_assignment_id: moving.panel_assignment_id,
            reason: field("reason").value.trim() || undefined}, trUI`Rescheduled · ${booked}.`);
        else await submit(composer, "schedule_panel", {application_id, round_id, meeting_url, ...when,
            interviewer_person_ids: params.interviewer_person_ids, timezone_base: zone, client_event_id: clientEventId()},
            trUI`Scheduled · ${booked}.`);
    }
    book.onclick = () => schedule(false);
    if (offer) offer.onclick = () => schedule(true);
    update();
}

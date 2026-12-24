/**
 * K9 — the candidate portal. Reached by a magic link; no sign-in, no
 * employee identity. Same `.tr-*`/tokens.css component classes every
 * other screen uses, since this page sits outside the login-gated shell
 * entirely and loads them standalone (see portal.html).
 *
 * Scheduling uses only the application bound to the portal token. The
 * employee roster and internal availability details stay in the pipeline.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, uiLanguage, statusLabel} from "./messages.mjs";
import {APP_CONSTANTS} from "./constants.mjs";
import {states} from "./states.mjs";
import {joinLink, localZone, meetingUrl, safeZone, slotEpoch, slotText} from "./interview.mjs";

const API = "portalpost";
const token = new URL(window.location.href).searchParams.get("token");

let state = null;

/** Renders the portal. @param {HTMLElement} root */
export async function render(root) {
    document.documentElement.lang = uiLanguage;
    document.title = trUI("Your application");
    state = {root, editingRecord: false, requestingDeletion: false, diversityOpen: false};
    if (!token) {
        root.innerHTML = states.error({title: trUI("This link is incomplete"), what: trUI("No token was found in the URL."),
            safe: trUI("Check the link you were sent, or ask your recruiter for a new one."), actions: []});
        return;
    }
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = states.loading({rows: 4});
    const [status, myRecord, accessLog, diversityData] = await Promise.all(
        [_rest("status"), _rest("my_record"), _rest("access_log"), _rest("diversity")]);
    if (!status || !myRecord || !accessLog || !diversityData) {
        root.innerHTML = states.error({title: trUI("Couldn’t open this application"),
            what: trUI("Check your connection and try again. If the link has been revoked, ask your recruiter for a new one.")});
        states.bind(root, {retry: _view});
        return;
    }
    _render(root, status, myRecord, accessLog, diversityData);
}

function _render(root, status, myRecord, accessLog, diversityData) {
    const {candidate, requisition, pipeline, slot_offers, terminal, consent_retain, deletion_status} = status;
    root.innerHTML = `
        <div class="portal-hero">
            <h1>${states.esc(requisition?.title || trUI("Your application"))}</h1>
            <p class="sm t3">${trUI`Applicant · ${states.esc(candidate.full_name)}`}</p>
        </div>

        <div class="tr-card">
            <div class="up t3">${trUI("Status")}</div>
            <div class="row wrap" style="gap:5px">
                ${pipeline.map(round => {
                    const color = round.status == "passed" ? "var(--mint)" : round.status == "rejected" ? "var(--ember)" :
                        round.status == "held" ? "var(--dawn)" : "var(--t3)";
                    return `<span class="mono sm" style="padding:3px 8px;border-radius:6px;background:var(--raise);color:${color}">
                        ${states.esc(round.title)}</span>`;
                }).join("<span class=\"sm t3\">→</span>")}
            </div>
        </div>

        ${terminal ? _terminalHtml(terminal, consent_retain) : ""}
        ${!terminal ? (slot_offers || []).map(offer => _offerHtml(offer, candidate)).join("") : ""}
        ${!terminal ? _interviews(status).map(round => _nextRoundHtml(round, candidate)).join("") : ""}
        ${!terminal ? _availabilityHtml(candidate) : ""}
        ${!terminal ? `<div class="tr-card">
            <div class="up t3">${trUI("Withdraw")}</div>
            <p class="sm t3">${trUI("One click. No justification needed.")}</p>
            <button class="btn danger sm" data-pt="withdraw">${trUI("Withdraw my application")}</button>
        </div>` : ""}

        ${_myRecordHtml(myRecord)}
        ${_accessLogHtml(accessLog)}
        ${_deletionHtml(deletion_status)}
        ${_diversityHtml(diversityData)}

        <p class="sm t3" style="margin-top:10px">${trUI("This link is yours alone — don't forward it. Your recruiter can\n            revoke it at any time.")}</p>`;
    _wire(root, status, myRecord, accessLog, diversityData);
}

function _terminalHtml(terminal, consent_retain) {
    if (terminal.kind == "completed") return `<div class="tr-card">
        <div class="up t3" style="color:var(--mint)">${trUI("Completed")}</div>
        <p class="sm">${trUI("You've completed every stage of this process. Your recruiter will be in touch about next steps.")}</p>
    </div>`;
    if (terminal.kind == "withdrawn") return `<div class="tr-card">
        <div class="up t3">${trUI("Withdrawn")}</div>
        <p class="sm">${trUI`You withdrew this application${terminal.reason ? ` — ${states.esc(terminal.reason)}` : ""}.`}</p>
    </div>`;
    if (terminal.kind == "deletion_pending") return `<div class="tr-card">
        <div class="up t3">${trUI("Deletion requested")}</div>
        <p class="sm">${trUI("Your application is paused while your deletion request is reviewed. Nobody can act on it\n            until that's decided.")}</p>
    </div>`;
    return `<div class="tr-card" style="border-color:var(--ember)">
        <div class="up t3" style="color:var(--ember)">${trUI("Not moving forward this time")}</div>
        <p class="sm">${states.esc(terminal.reason || "")}</p>
        <p class="sm t3">${trUI("This isn't a judgement about your ability generally — we'd genuinely welcome an application\n            for a different role.")}</p>
        <label class="sm" style="display:flex;gap:6px;align-items:flex-start;margin-top:6px">
            <input type="checkbox" id="pt-consent" ${consent_retain ? "checked" : ""}>
            <span>${trUI("Keep my details for future roles — we'll delete everything otherwise, per our retention policy.")}</span>
        </label>
        <button class="btn sm" data-pt="save-consent" style="margin-top:6px">${trUI("Save")}</button>
    </div>`;
}

function _zone(candidate, row) {
    return safeZone(candidate.timezone) || safeZone(row.timezone_base) || localZone();
}

function _offerHtml(offer, candidate) {
    const zone = _zone(candidate, offer);
    const slots = offer.slots.filter(slot => slot.scheduled_start > Date.now()/1000);
    return `<fieldset class="tr-card" data-offer="${states.esc(offer.offer_id)}">
        <h3>${trUI`Choose an interview time · ${states.esc(offer.round_title)}`}</h3>
        ${slots.length ? `<p class="sm t2">${trUI`Times in ${states.esc(zone)}. Choose one to confirm your interview.`}</p>
            ${slots.map(s => `<label class="sm row"><input type="radio" required name="${states.esc(offer.offer_id)}"
                value="${s.scheduled_start}">${states.esc(slotText(s, zone))}</label>`).join("")}
            <div><button class="btn pri" data-pt="choose-slot" disabled>${trUI("Confirm interview")}</button></div>` :
            `<p class="sm t2">${trUI("These times have passed. Ask your recruiter for new options.")}</p>`}
        <div class="sm" data-pt-status role="status"></div>
    </fieldset>`;
}

function _interviews(status) {
    return status.scheduled_rounds || (status.next_round ? [status.next_round] : []);
}

function _nextRoundHtml(round, candidate) {
    const zone = _zone(candidate, round);
    const future = round.scheduled_start > Date.now()/1000;
    const minutes = (round.scheduled_end - round.scheduled_start)/60;
    return `<fieldset class="tr-card" data-interview="${states.esc(round.panel_assignment_id)}">
        <h3>${states.esc(round.round_title)}</h3>
        <b class="sm">${states.esc(slotText(round, zone))}</b>
        <p class="sm t2">${trUI`With ${round.interviewers.map(i => states.esc(i.name)).join(", ") || trUI("the panel")}`}</p>
        <div class="row wrap">
            ${joinLink(round.meeting_url)}
            <button class="btn sm" data-pt="ics">${trUI("Add to calendar")}</button>
        </div>
        ${future ? `<div class="row wrap">
            ${!round.meeting_url ? `<span class="sm t2">${trUI("Contact your recruiter for a meeting link or a new time.")}</span>` :
                round.candidate_reschedule_count < 2 ? `<button class="btn sm" data-pt="reschedule-open">${trUI("Reschedule")}</button>` :
                `<span class="sm t2">${trUI("Already rescheduled twice. Contact your recruiter to move it again.")}</span>`}
            <button class="btn sm" data-pt="cancel-open">${trUI("Cancel interview")}</button>
        </div>
        <div data-pt-reschedule hidden>
            <label class="sm">${trUI`New start · ${states.esc(zone)} · ${minutes} min`}
                <input class="inp" type="datetime-local" data-pt-start required></label>
            <button class="btn sm pri" data-pt="do-reschedule">${trUI("Confirm new time")}</button>
        </div>
        <div data-pt-cancel hidden>
            <label class="sm">${trUI("Reason for cancellation")}<input class="inp" data-pt-reason required></label>
            <button class="btn sm danger" data-pt="cancel-panel">${trUI("Cancel this interview")}</button>
        </div>` : ""}
        <div class="sm" data-pt-status role="status"></div>
    </fieldset>`;
}

function _wireInterviews(root, status) {
    async function send(card, op, payload, message) {
        if (!card.isConnected || card.disabled) return;
        card.disabled = true;
        const info = card.querySelector("[data-pt-status]");
        info.textContent = trUI("Checking…");
        const result = await _rest(op, payload);
        if (!card.isConnected) return;
        if (!result) {
            card.disabled = false;
            info.innerHTML = `${trUI("The change could not be confirmed.")} <button class="btn sm">${trUI("Refresh interviews")}</button>`;
            info.querySelector("button").onclick = _view;
            return;
        }
        states.toast({message});
        await _view();
    }
    for (const card of root.querySelectorAll("[data-offer]")) {
        const button = card.querySelector('[data-pt="choose-slot"]');
        if (!button) continue;
        card.onchange = () => {button.disabled = !card.querySelector("input:checked");};
        button.onclick = () => {
            const scheduled_start = Number(card.querySelector("input:checked")?.value);
            if (scheduled_start) send(card, "choose_slot", {offer_id: card.dataset.offer, scheduled_start},
                trUI("Interview confirmed. Add it to your calendar below."));
        };
    }
    const rounds = _interviews(status);
    for (const card of root.querySelectorAll("[data-interview]")) {
        const panel_assignment_id = card.dataset.interview;
        const round = rounds.find(r => r.panel_assignment_id == panel_assignment_id);
        const $ = selector => card.querySelector(selector);
        $('[data-pt="ics"]').onclick = () => _downloadIcs(round);
        if (!$("[data-pt-reschedule]")) continue;
        const move = $("[data-pt-reschedule]"), cancel = $("[data-pt-cancel]");
        $('[data-pt="reschedule-open"]')?.addEventListener("click", () => {
            move.hidden = !move.hidden;
            cancel.hidden = true;
        });
        $('[data-pt="cancel-open"]').onclick = () => {
            cancel.hidden = !cancel.hidden;
            move.hidden = true;
        };
        $('[data-pt="do-reschedule"]').onclick = () => {
            const field = $("[data-pt-start]");
            if (!field.reportValidity()) return;
            const [date, time] = field.value.split("T");
            const scheduled_start = slotEpoch(date, time, _zone(status.candidate, round));
            if (!scheduled_start || scheduled_start <= Date.now()/1000 || scheduled_start == round.scheduled_start) {
                $("[data-pt-status]").textContent = trUI("Choose a different future time outside the daylight-saving change.");
                return;
            }
            const scheduled_end = scheduled_start + (round.scheduled_end - round.scheduled_start);
            send(card, "reschedule", {panel_assignment_id, scheduled_start, scheduled_end}, trUI("Interview rescheduled."));
        };
        $('[data-pt="cancel-panel"]').onclick = async () => {
            const field = $("[data-pt-reason]"), reason = field.value.trim();
            if (!reason) {field.value = ""; field.reportValidity(); return;}
            if (await states.confirmAction({title: trUI("Cancel this interview?"), body: trUI("Your application will stay active."),
                cancelLabel: trUI("Keep interview"), confirmLabel: trUI("Cancel interview")}))
                await send(card, "cancel_panel", {panel_assignment_id, reason}, trUI("Interview cancelled. Your application is still active."));
        };
    }
}

function _availabilityHtml(candidate) {
    const hours = candidate.availability_hours;
    const days = hours?.days || [1,2,3,4,5];
    const weekday = new Intl.DateTimeFormat(uiLanguage, {weekday: "short", timeZone: "UTC"});
    const time = minute => new Date(minute*60000).toISOString().slice(11, 16);
    return `<div class="tr-card">
        <div class="up t3">${trUI("Your availability")}</div>
        <div class="row wrap" style="gap:6px">
            <label class="tw-field">${trUI("Time zone")}<input class="inp" ${hours ? "required" : "data-optional"} id="pt-tz" aria-label="${trUI("Time zone")}" placeholder="${trUI("Timezone, e.g. Asia/Kolkata")}" value="${states.esc(candidate.timezone || "")}"></label>
            <label class="tw-field grow">${trUI("Availability")}<input class="inp" data-optional id="pt-avail" aria-label="${trUI("Availability")}" placeholder="${trUI("When you're generally free")}" value="${states.esc(candidate.availability_notes || "")}"></label>
        </div>
        <label class="sm"><input type="checkbox" id="pt-hours"${hours ? " checked" : ""}>
            ${trUI("Limit interview suggestions to my weekly availability")}</label>
        <div id="pt-schedule"${hours ? "" : " hidden"}>
            <div class="row wrap" style="gap:10px">
                ${[1,2,3,4,5,6,7].map(day => `<label class="sm">
                    <input type="checkbox" name="pt-day" value="${day}"${days.includes(day) ? " checked" : ""}>
                    ${weekday.format(Date.UTC(2024, 0, day))}</label>`).join("")}
            </div>
            <div class="row wrap" style="gap:10px;margin-top:6px">
                <label class="sm">${trUI("Start time")} <input class="inp" required type="time" id="pt-start" value="${time(hours?.start_minute ?? 540)}"></label>
                <label class="sm">${trUI("End time")} <input class="inp" required type="time" id="pt-end" value="${time(hours?.end_minute ?? 1020)}"></label>
            </div>
        </div>
        <div class="row wrap" style="gap:6px">
            <button class="btn sm" data-pt="save-availability">${trUI("Save")}</button>
            <span id="pt-availability-error" class="sm" role="alert"></span>
        </div>
    </div>`;
}

/** K12 slice 2: what you submitted — never scorecards or evaluations, those stay with the hiring team. */
function _myRecordHtml(record) {
    if (!state.editingRecord) return `<div class="tr-card">
        <div class="up t3">${trUI("Your record")}</div>
        <p class="sm">${states.esc(record.full_name)} · ${states.esc(record.email)}${record.phone ? ` · ${states.esc(record.phone)}` : ""}</p>
        <p class="sm t3">${trUI`Source: ${states.esc(statusLabel(record.source))}${record.resume_ref ? trUI` · Résumé: ${states.esc(record.resume_ref)}` : ""}
            · Applied ${new Date(record.applied_at*1000).toLocaleDateString(uiLanguage)}`}</p>
        <button class="btn sm" data-pt="edit-record-open" style="margin-top:6px">${trUI("Correct this")}</button>
    </div>`;
    return `<div class="tr-card">
        <div class="up t3">${trUI("Your record")}</div>
        <div class="row wrap" style="gap:6px">
            <label class="tw-field">${trUI("Full name")}<input class="inp" required id="pt-rec-name" value="${states.esc(record.full_name)}"></label>
            <label class="tw-field">${trUI("Email")}<input class="inp" required id="pt-rec-email" placeholder="name@example.com" value="${states.esc(record.email)}"></label>
            <label class="tw-field">${trUI("Phone")}<input class="inp" data-optional id="pt-rec-phone" value="${states.esc(record.phone || "")}"></label>
            <label class="tw-field grow">${trUI("Résumé link")}<input class="inp" data-optional id="pt-rec-resume" placeholder="https://…" value="${states.esc(record.resume_ref || "")}"></label>
        </div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <button class="btn sm pri" data-pt="save-record">${trUI("Save")}</button>
            <button class="btn sm" data-pt="edit-record-cancel">${trUI("Cancel")}</button>
        </div>
    </div>`;
}

/** K12 slice 2: "see who viewed it." */
function _accessLogHtml(log) {
    return `<div class="tr-card">
        <div class="up t3">${trUI("Who's viewed this")}</div>
        ${log.accesses.length ? log.accesses.map(a => `<div class="sm t3" style="padding:3px 0">
            ${trUI`${states.esc(a.actor_name)} — ${a.count}× · last ${new Date(a.last_at*1000).toLocaleDateString(uiLanguage)}`}</div>`).join("") :
            `<p class="sm t3">${trUI("Nobody has viewed your record yet.")}</p>`}
    </div>`;
}

/** K12 slice 2: pauses the application rather than silently rejecting the candidate. */
function _deletionHtml(status) {
    if (status.pending) return `<div class="tr-card">
        <div class="up t3">${trUI("Deletion request")}</div>
        <p class="sm">${trUI`Pending review since ${new Date(status.requested_at*1000).toLocaleDateString(uiLanguage)}.`}</p>
    </div>`;
    if (status.decision == "declined") return `<div class="tr-card">
        <div class="up t3">${trUI("Deletion request")}</div>
        <p class="sm">${trUI`Declined: ${states.esc(status.decision_reason || "")}`}</p>
        <button class="btn sm" data-pt="delete-request-open" style="margin-top:6px">${trUI("Request again")}</button>
    </div>`;
    if (!state.requestingDeletion) return `<div class="tr-card">
        <div class="up t3">${trUI("Delete my data")}</div>
        <p class="sm t3">${trUI("Pauses this application while HR reviews your request — never a silent rejection.")}</p>
        <button class="btn danger sm" data-pt="delete-request-open" style="margin-top:6px">${trUI("Request deletion")}</button>
    </div>`;
    return `<div class="tr-card">
        <div class="up t3">${trUI("Delete my data")}</div>
        <div class="row wrap" style="gap:6px">
            <label class="tw-field grow">${trUI("Reason")}<input class="inp" data-optional id="pt-delete-reason"></label>
            <button class="btn sm danger" data-pt="do-delete-request">${trUI("Send request")}</button>
            <button class="btn sm" data-pt="delete-request-cancel">${trUI("Cancel")}</button>
        </div>
    </div>`;
}

const GENDER_OPTIONS = [["", trUI("— Not answered —")], ["woman", trUI("Woman")], ["man", trUI("Man")],
    ["non_binary", trUI("Non-binary")], ["prefer_not_to_say", trUI("Prefer not to say")]];
const DISABILITY_OPTIONS = [["", trUI("— Not answered —")], ["yes", trUI("Yes")], ["no", trUI("No")], ["prefer_not_to_say", trUI("Prefer not to say")]];

/** K12 slice 3: collected optionally, collapsed by default — not the first thing a candidate sees. */
function _diversityHtml(data) {
    if (!state.diversityOpen) return `<div class="tr-card">
        <div class="up t3">${trUI("Diversity monitoring (optional)")}</div>
        <p class="sm t3">${trUI("Used only in anonymous, aggregate fairness reporting — never seen by anyone making a\n            decision about you, and never shown below a minimum group size.")}</p>
        <button class="btn sm" data-pt="diversity-open" style="margin-top:6px">${trUI("Tell us about yourself")}</button>
    </div>`;
    const selectHtml = (id, options, current) => `<select class="inp" data-optional id="${id}">
        ${options.map(([value, label]) => `<option value="${states.esc(value)}"${value == (current || "") ? " selected" : ""}>${states.esc(label)}</option>`).join("")}
    </select>`;
    return `<div class="tr-card">
        <div class="up t3">${trUI("Diversity monitoring (optional)")}</div>
        <p class="sm t3">${trUI("Used only in anonymous, aggregate fairness reporting — never seen by anyone making a\n            decision about you. Answer as much or as little as you like.")}</p>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="sm t3">${trUI("Gender")}<br>${selectHtml("pt-div-gender", GENDER_OPTIONS, data.gender)}</label>
            <label class="sm t3">${trUI("Disability status")}<br>${selectHtml("pt-div-disability", DISABILITY_OPTIONS, data.disability_status)}</label>
            <label class="sm t3">${trUI("Ethnicity")}<br><input class="inp" data-optional id="pt-div-ethnicity" placeholder="${trUI("Optional, free text")}" value="${states.esc(data.ethnicity || "")}"></label>
        </div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <button class="btn sm pri" data-pt="save-diversity">${trUI("Save")}</button>
            <button class="btn sm" data-pt="diversity-cancel">${trUI("Close")}</button>
        </div>
    </div>`;
}

function _wire(root, status, myRecord, accessLog, diversityData) {
    const hours = root.querySelector("#pt-hours"), error = root.querySelector("#pt-availability-error");
    hours?.addEventListener("change", () => {
        root.querySelector("#pt-schedule").hidden = !hours.checked;
        error.textContent = "";
        const zone = root.querySelector("#pt-tz");
        zone.required = hours.checked;
        zone.toggleAttribute("data-optional", !hours.checked);
        if (hours.checked && !zone.value.trim()) zone.value = localZone();
    });
    root.querySelector("[data-pt=\"save-availability\"]")?.addEventListener("click", async event => {
        const timezone = root.querySelector("#pt-tz").value.trim() || null;
        error.textContent = "";
        if ((timezone || hours.checked) && (!safeZone(timezone) || (timezone != "UTC" && !timezone.includes("/")))) {
            error.textContent = trUI("Choose a valid time zone.");
            root.querySelector("#pt-tz").focus();
            return;
        }
        let availability_hours = null;
        if (hours.checked) {
            const days = [...root.querySelectorAll("[name=pt-day]:checked")].map(input => Number(input.value));
            const start_minute = root.querySelector("#pt-start").valueAsNumber / 60000;
            const end_minute = root.querySelector("#pt-end").valueAsNumber / 60000;
            if (!days.length || !Number.isInteger(start_minute) || !Number.isInteger(end_minute) || start_minute >= end_minute) {
                error.textContent = trUI("Choose at least one day and an end time after the start time.");
                return;
            }
            availability_hours = {days, start_minute, end_minute};
        }
        const save = event.currentTarget;
        save.disabled = true;
        const result = await _rest("update_availability", {timezone, availability_hours,
            availability_notes: root.querySelector("#pt-avail").value.trim() || undefined});
        save.disabled = false;
        if (result) {states.toast({message: trUI("Saved.")}); await _view();}
    });
    root.querySelector("[data-pt=\"save-consent\"]")?.addEventListener("click", async _ => {
        const result = await _rest("set_consent", {consent_retain: root.querySelector("#pt-consent").checked});
        if (result) states.toast({message: trUI("Saved.")});
    });
    root.querySelector("[data-pt=\"withdraw\"]")?.addEventListener("click", async _ => {
        const confirmed = await states.confirmDestructive({title: trUI("Withdraw your application?"),
            body: trUI("This can't be undone. No justification is needed."), confirmLabel: trUI("Withdraw")});
        if (!confirmed) return;
        const result = await _rest("withdraw", {});
        if (result) {states.toast({message: trUI("Withdrawn.")}); await _view();}
    });
    _wireInterviews(root, status);

    root.querySelector("[data-pt=\"edit-record-open\"]")?.addEventListener("click", _ => {
        state.editingRecord = true; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"edit-record-cancel\"]")?.addEventListener("click", _ => {
        state.editingRecord = false; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"save-record\"]")?.addEventListener("click", async _ => {
        const full_name = root.querySelector("#pt-rec-name").value.trim(), email = root.querySelector("#pt-rec-email").value.trim();
        if (!full_name || !email) {states.toast({message: trUI("A name and an email are both required.")}); return;}
        const result = await _rest("update_record", {full_name, email,
            phone: root.querySelector("#pt-rec-phone").value.trim() || undefined,
            resume_ref: root.querySelector("#pt-rec-resume").value.trim() || undefined});
        if (result) {states.toast({message: trUI("Saved.")}); state.editingRecord = false; await _view();}
    });

    root.querySelector("[data-pt=\"delete-request-open\"]")?.addEventListener("click", _ => {
        state.requestingDeletion = true; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"delete-request-cancel\"]")?.addEventListener("click", _ => {
        state.requestingDeletion = false; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"do-delete-request\"]")?.addEventListener("click", async _ => {
        const confirmed = await states.confirmDestructive({title: trUI("Request deletion of your data?"),
            body: trUI("Your application is paused while this is reviewed. This isn't reversible once approved."),
            confirmLabel: trUI("Request deletion")});
        if (!confirmed) return;
        const result = await _rest("request_deletion", {reason: root.querySelector("#pt-delete-reason")?.value.trim() || undefined});
        if (result) {states.toast({message: trUI("Request sent.")}); state.requestingDeletion = false; await _view();}
    });

    root.querySelector("[data-pt=\"diversity-open\"]")?.addEventListener("click", _ => {
        state.diversityOpen = true; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"diversity-cancel\"]")?.addEventListener("click", _ => {
        state.diversityOpen = false; _render(root, status, myRecord, accessLog, diversityData);
    });
    root.querySelector("[data-pt=\"save-diversity\"]")?.addEventListener("click", async _ => {
        const result = await _rest("set_diversity", {
            gender: root.querySelector("#pt-div-gender").value || undefined,
            disability_status: root.querySelector("#pt-div-disability").value || undefined,
            ethnicity: root.querySelector("#pt-div-ethnicity").value.trim() || undefined});
        if (result) {states.toast({message: trUI("Saved. Thank you.")}); await _view();}
    });
}

/** Build a local calendar event. Never put the private portal URL in the file. */
function _downloadIcs(round) {
    const fmt = seconds => new Date(seconds*1000).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
    const escape = text => String(text).replace(/([\\;,])/g, "\\$1").replace(/\r\n?|\n/g, "\\n");
    const encoder = new TextEncoder();
    const fold = line => {
        let text = "", bytes = 0;
        for (const char of line) {
            const size = encoder.encode(char).length;
            if (bytes + size > 75) {text += "\r\n "; bytes = 1;}
            text += char;
            bytes += size;
        }
        return text;
    };
    const url = meetingUrl(round.meeting_url);
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//TeleWorkr//Candidate Portal//EN", "BEGIN:VEVENT",
        `UID:${escape(round.panel_assignment_id)}`, `DTSTAMP:${fmt(Date.now()/1000)}`,
        `DTSTART:${fmt(round.scheduled_start)}`, `DTEND:${fmt(round.scheduled_end)}`,
        `SEQUENCE:${Number(round.calendar_sequence || 0)}`, `SUMMARY:${escape(round.round_title)}`,
        ...(url ? [`URL:${url}`, `LOCATION:${escape(url)}`] : []),
        "BEGIN:VALARM", "TRIGGER:-PT10M", "ACTION:DISPLAY", "DESCRIPTION:Interview reminder", "END:VALARM",
        "END:VEVENT", "END:VCALENDAR", ""].map(fold).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([ics], {type: "text/calendar"}));
    link.download = "interview.ics"; link.click();
    URL.revokeObjectURL(link.href);
}

const _rest = (op, extra = {}) => _call(op, extra);

async function _call(op, extra = {}) {
    let response;
    try {
        // Public magic links have no employee boot, session, router or error logger.
        const result = await fetch(`${APP_CONSTANTS.API_PATH}/${API}`, {method: "POST", credentials: "omit",
            referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(30000),
            headers: {"Content-Type": "application/json", [APP_CONSTANTS.KEY_HEADER]: APP_CONSTANTS.API_KEYS["*"]},
            body: JSON.stringify({op, token, ...extra})});
        if (result.ok) response = await result.json();
    } catch {response = null;}
    if (!response?.result) {
        states.toast({message: response?.reason || trUI("The portal service did not respond."), ms: 8000});
        return null;
    }
    return response;
}

/**
 * B5 — invitations for committed imports and the two first-run milestones.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";

const LABELS = {not_invited: trUI("Not invited"), link_ready: trUI("Link ready"), queued: trUI("Email queued"),
    sending: trUI("Sending"), sent: trUI("Email sent"), failed: trUI("Delivery failed"), cancelled: trUI("Cancelled")};
const _eligible = p => !p.signed_in && ["active", "probation", "notice"].includes(p.status);
const _canLink = p => _eligible(p) && ["not_invited", "failed", "cancelled"].includes(p.invite_status);
const _canEmail = p => p.home_timezone && (_canLink(p) || (_eligible(p) && p.invite_status == "link_ready"));

export async function render(root, call, batchId) {
    const view = document.createElement("div");
    view.className = "pe-view";
    view.innerHTML = states.loading({rows: 4});
    root.replaceChildren(view);
    const refresh = () => render(root, call, batchId);
    try {
        const data = await call("onboarding", batchId ? {import_batch_id: batchId} : {});
        if (!view.isConnected) return;
        view.innerHTML = `<div class="pe-card">
            <div class="row wrap"><h3 class="grow">${trUI("Invitations &amp; onboarding")}</h3>
                <button class="btn sm" data-invite="refresh">${trUI("Refresh")}</button></div>
            <p class="sm t2">${trUI("Share the sign-in link with each person at their imported address. At first sign-in,\n                they confirm their time zone and declare their working hours. Refresh to check their progress.")}</p>
            <p class="sm t3">${data.smtp_configured ?
                trUI("Email invitations require a time zone. Delivery starts on or after the start date, from 09:00 to 17:00 local time.") :
                trUI("Email delivery is unavailable. Prepare a sign-in link to share directly.")}</p>
        </div>`;
        view.querySelector('[data-invite="refresh"]').onclick = refresh;
        if (!data.people.length) {
            view.insertAdjacentHTML("beforeend", states.empty({title: trUI("No imported people"),
                body: trUI("Commit a people import to start inviting new team members.")}));
            return;
        }
        const groups = new Map();
        for (const person of data.people) {
            if (!groups.has(person.import_batch_id)) groups.set(person.import_batch_id, []);
            groups.get(person.import_batch_id).push(person);
        }
        for (const [id, people] of groups) {
            const card = document.createElement("section");
            card.className = "pe-card";
            card.dataset.invite = "batch";
            view.appendChild(card);
            _batch(card, call, id, people, data, refresh);
        }
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn’t load onboarding"), what: err.message});
        states.bind(view, {retry: refresh});
    }
}

function _batch(card, call, id, people, data, refresh) {
    const smtp = data.smtp_configured;
    const ready = people.some(p => p.invite_status == "link_ready" && _eligible(p));
    card.innerHTML = `
        <div class="row wrap">
            <h4 class="grow">${trUI`Batch ${states.esc(id.slice(0, 8))}`}</h4>
            <span class="sm t2">${trUI`${people.filter(p => p.signed_in && p.window_declared).length} of ${people.length} onboarded`}</span>
        </div>
        <div class="row wrap sm">
            <label><input type="checkbox" data-invite="all"> ${trUI("Select eligible people")}</label>
            <button class="btn sm pri" data-invite="link">${trUI("Prepare sign-in link")}</button>
            <button class="btn sm" data-invite="email">${trUI("Queue email")}</button>
        </div>
        <div class="pe-steps">${people.map((p, i) => `
            <label class="pe-step wrap">
                <input type="checkbox" data-invite="person" value="${i}"
                    ${_canLink(p) || (smtp && _canEmail(p)) ? "" : "disabled"}>
                <span class="grow sm" style="overflow-wrap:anywhere">
                    <b>${states.esc(p.display_name)}</b> · ${states.esc(p.email)}<br>
                    <span class="xs t3">${trUI`${states.esc(p.status)} · starts ${states.esc(p.start_date)} ·
                        ${states.esc(p.home_timezone || trUI("No time zone"))}`}</span>
                </span>
                <span class="chip">${states.esc(LABELS[p.invite_status] || trUI("Unknown"))}</span>
                <span class="sm t2">${p.signed_in ? trUI("Signed in") : trUI("Awaiting first sign-in")} ·
                    ${p.window_declared ? trUI("Hours declared") : trUI("Hours pending")}</span>
            </label>`).join("")}</div>
        ${ready ? `<div class="pe-batch">
            <label class="tw-field grow">${trUI("Sign-in link")}<input class="inp" data-invite="url" aria-label="${trUI("Sign-in link")}" readonly></label>
            <button class="btn sm" data-invite="copy">${trUI("Copy sign-in link")}</button>
            <span class="sm t2">${trUI("Everyone uses the same sign-in page. Share the link directly.")}</span>
        </div>` : ""}
        <div class="sm t2" role="status"></div>`;

    const find = name => card.querySelector(`[data-invite="${name}"]`);
    const all = find("all"), link = find("link"), email = find("email");
    const boxes = [...card.querySelectorAll('[data-invite="person"]:enabled')];
    const selected = () => boxes.filter(box => box.checked).map(box => people[box.value]);
    const status = card.querySelector('[role="status"]');
    function sync() {
        const chosen = selected();
        all.disabled = !boxes.length;
        all.checked = !!chosen.length && chosen.length == boxes.length;
        all.indeterminate = !!chosen.length && !all.checked;
        link.disabled = !chosen.length || !chosen.every(_canLink);
        email.disabled = !smtp || !chosen.length || !chosen.every(_canEmail);
        status.textContent = !chosen.length ? "" : link.disabled && email.disabled ?
            trUI("Select people with a time zone for email, or deselect people whose link is ready.") :
            trUI`${chosen.length} selected`;
    }
    all.onchange = () => {for (const box of boxes) box.checked = all.checked; sync();};
    for (const box of boxes) box.onchange = sync;
    sync();

    async function invite(channel) {
        const chosen = selected(), send = channel == "email";
        const confirmed = await states.confirmAction({
            title: trUI`${send ? trUI("Queue email") : trUI("Prepare a sign-in link")} for ${chosen.length} ${chosen.length == 1 ? trUI("person") : trUI("people")}?`,
            body: (send ? trUI("Messages will go out during local daytime hours.") : trUI("You will share the link yourself. No email will be sent.")) +
                trUI(" This closes the rollback window for the entire import."),
            collateral: chosen.length <= 5 ? chosen.map(p => p.email) : [],
            confirmLabel: send ? trUI("Queue email") : trUI("Prepare link")});
        if (!confirmed || !card.isConnected) return;
        for (const control of card.querySelectorAll("input,button")) control.disabled = true;
        status.textContent = send ? trUI("Queueing invitations…") : trUI("Preparing link…");
        try {
            const result = await call("invite", {import_batch_id: id, person_ids: chosen.map(p => p.person_id), channel});
            if (card.isConnected) _batch(card, call, id, result.people.filter(p => p.import_batch_id == id), result, refresh);
        } catch (err) {
            status.innerHTML = states.error({title: trUI("Couldn’t confirm invitation status"), what: err.message,
                actions: [{id: "refresh", label: trUI("Refresh status")}]});
            states.bind(status, {refresh});
        }
    }
    email.onclick = () => invite("email");
    link.onclick = () => invite("link");
    if (ready) {
        const input = find("url");
        // A fresh browser needs the app entry point to render the login template.
        input.value = new URL(data.login_url || APP_CONSTANTS.INDEX_HTML || "./index.html", location.href).href;
        find("copy").onclick = async () => {
            try {await navigator.clipboard.writeText(input.value); states.toast({message: trUI("Sign-in link copied.")});}
            catch {input.select(); status.textContent = trUI("Copy the selected sign-in link manually.");}
        };
    }
}

/**
 * Review and change workspace access without changing task ownership.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {postPrivate} from "../apiclient.mjs";
import {trUI, statusLabel} from "../messages.mjs";
import {states} from "../states.mjs";

const {esc} = states;
const labels = {suspend: trUI("Suspend"), restore: trUI("Restore"), revoke: trUI("Revoke sessions"),
    retry: trUI("Retry provider")};
const delivery = {confirmed: trUI("Revocation confirmed by provider"), pending: trUI("Awaiting provider confirmation"),
    failed: trUI("Provider revocation failed"), local: trUI("Workspace only"), received: trUI("Provider event received")};

export async function renderAccounts(root, me, shell, caps) {
    root.innerHTML = states.loading({rows: 4});
    const call = (op, body={}) => postPrivate(`${APP_CONSTANTS.API_PATH}/identitypost`, {...me, op, ...body});
    const directory = await call("directory");
    if (!directory?.result) throw new Error(directory?.reason || trUI("Could not load account access."));
    const {people, actor_person_id, provider_configured} = directory;
    const handover = ["task.read", "task.assign", "capability.grant", "people.import"].every(cap => caps.includes(cap));
    root.innerHTML = `<div class="tr-card">
        <div class="row wrap">
            <h3 class="grow">${trUI("Account access")}</h3>
            ${handover ? `<button class="btn sm" data-link="people">${trUI("Task handover")}</button>` : ""}
            ${caps.includes("capability.grant") || caps.includes("role.assign") ?
                `<button class="btn sm" data-link="permissions">${trUI("Permissions")}</button>` : ""}
        </div>
        <p class="sm t2">${trUI("Employment controls workspace access. Suspension ends sessions and keeps task history.")}</p>
        <p class="sm t2">${provider_configured ? trUI("Revocation requests also go to the identity provider.") :
            trUI("Provider revocation is not configured. End provider sessions separately.")}</p>
        <label class="tw-field">${trUI("Find a person")}<input data-search class="inp" type="search"></label>
        <div id="id-accounts"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-link]"))
        button.onclick = () => shell.setSurface(button.dataset.link, button.dataset.link == "people" ? {type: "handover"} : undefined);
    const search = root.querySelector("[data-search]"), list = root.querySelector("#id-accounts");
    const actionButton = (person, action) => `<button class="btn sm" data-person="${esc(person.person_id)}"
        data-action="${action}">${labels[action]}</button>`;
    function paint() {
        const query = search.value.toLowerCase().trim();
        const rows = people.filter(p => [p.display_name, p.email].some(value => value?.toLowerCase().includes(query)));
        list.innerHTML = rows.map(p => `<div class="tr-track-row wrap" style="overflow-wrap:anywhere">
            <div class="grow" style="min-width:0">
                <b>${esc(p.display_name || p.email)}</b>
                <div class="sm t3">${esc(p.email || "")}</div>
                <div class="sm">${esc(statusLabel(p.status))} · ${esc(statusLabel(p.source))} · ${esc(p.valid_from)}</div>
                ${p.provider_state && p.action != "restore" ? `<div class="sm t2">${esc(delivery[p.provider_state])}</div>` : ""}
            </div>
            ${p.person_id == actor_person_id || p.status == "ended" ? "" : `<div class="row wrap">
                ${p.status == "suspended" ? actionButton(p, "restore") : actionButton(p, "revoke") + actionButton(p, "suspend")}
                ${provider_configured && p.action != "restore" && ["pending", "failed", "local"].includes(p.provider_state) ?
                    actionButton(p, "retry") : ""}
            </div>`}
        </div>`).join("") || `<p class="sm">${trUI("No matches")}</p>`;
        for (const button of list.querySelectorAll("[data-action]")) button.onclick = async () => {
            const {action, person} = button.dataset;
            const p = people.find(personRow => personRow.person_id == person);
            list.inert = search.disabled = true;
            try {
                const review = action == "restore" ? await call("review", {person_id: person}) : null;
                if (action == "restore" && !review?.result)
                    return states.toast({message: review?.reason || trUI("Could not load account access.")});
                const row = button.closest(".tr-track-row");
                list.querySelector("#id-action")?.remove();
                row.insertAdjacentHTML("afterend", actionForm(action, p, review));
                const form = list.querySelector("#id-action");
                form.elements.reason.focus();
                form.querySelector("[data-cancel]").onclick = () => {form.remove(); button.focus();};
                form.onsubmit = async event => {
                    event.preventDefault();
                    const reason = form.elements.reason.value.trim();
                    if (!reason) return form.elements.reason.focus();
                    list.inert = search.disabled = true;
                    try {
                        const result = await call("manage", {person_id: person, action, reason,
                            employment_id: p.employment_id, event_id: p.event_id, grant_ids: review?.grant_ids,
                            reviewed: form.elements.reviewed?.checked});
                        if (!result?.result) {
                            form.querySelector("[role=alert]").textContent = result?.reason ||
                                trUI("No confirmation. Refresh before retrying.");
                            return;
                        }
                        states.toast({message: action == "restore" ? trUI("Access restored. A new sign-in is required.") :
                            delivery[result.provider_state]});
                        if (root.isConnected) await renderAccounts(root, me, shell, caps);
                    } catch (err) {
                        states.toast({message: err.message || trUI("No confirmation. Refresh before retrying.")});
                    } finally {list.inert = search.disabled = false;}
                };
            } finally {
                list.inert = search.disabled = false;
                list.querySelector("#id-action [name=reason]")?.focus();
            }
        };
    }
    paint();
    search.oninput = paint;
}

function actionForm(action, person, review) {
    return `<form class="tr-card" id="id-action">
        <b>${labels[action]} · ${esc(person.display_name || person.email)}</b>
        ${review ? `<div class="sm">
            <p>${trUI("Roles")} · ${esc(review.roles.map(statusLabel).join(", ") || "—")}</p>
            ${review.direct.map(g => `<div>${esc(statusLabel(g.effect))} · ${esc(g.capability)} · ${esc(g.scope_type)}
                ${esc(g.scope_ref || "")}</div>`).join("")}
        </div><label class="row sm"><input type="checkbox" required name="reviewed">
            ${trUI("I reviewed these grants and confirmed the account can return.")}</label>` :
            `<p class="sm t2">${trUI("Existing assignments stay with this person until you transfer them.")}</p>`}
        <label class="tw-field">${trUI("Reason")}<input required name="reason" class="inp" maxlength="500"></label>
        <p role="alert" class="sm"></p>
        <div class="row wrap">
            <button class="btn ${review ? "pri" : "danger"}" type="submit">${labels[action]}</button>
            <button class="btn" type="button" data-cancel>${trUI("Cancel")}</button>
        </div>
    </form>`;
}

/** Workspace membership starts with the identity and organisation in the signed session. */
import {userZone} from "../timezone.mjs";
import {trUI, uiLanguage} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

async function _call(op, fields={}) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/joinrequests`, "POST", {op, ...fields,
            id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString()}, true);
    } catch { /* Preserve the form and offer a retry. */ }
    if (!response?.result) throw new Error(response?.reason || trUI("Check your connection and try again."));
    return response;
}

let timer, current;
export function stopJoinRequest() {
    clearTimeout(timer);
    current = null;
}

/** Pending users do not have an organisation feed yet. Show their own decision here. */
export async function renderJoinRequest(root) {
    stopJoinRequest();
    root.innerHTML = `<div class="page"><div class="orgboot join-request">
        <div class="up t3">${trUI("TeleWorkr · first sign-in")}</div>
        <section class="col" aria-live="polite">${states.loading({rows: 3})}</section>
        <div class="sm" role="alert"></div>
        <div class="row"><button class="btn" data-refresh>${trUI("Refresh")}</button>
            <button class="btn" data-signout>${trUI("Sign out")}</button></div>
    </div></div>`;
    const panel = current = root.querySelector("section");
    const error = root.querySelector("[role=alert]"), refresh = root.querySelector("[data-refresh]");
    const active = () => panel.isConnected && panel === current;
    root.querySelector("[data-signout]").onclick = () => window.monkshu_env.apps[APP_CONSTANTS.APP_NAME].main.logoutClicked();
    let pending = false;
    const load = async (fields) => {
        clearTimeout(timer);
        refresh.disabled = true;
        error.textContent = "";
        try {
            const {account, request, eligible} = await _call(fields ? "submit" : "status", fields);
            if (!active()) return;
            // A historic approval alone must not refresh forever if the grants later expired.
            const approved = pending && request?.status == "approved", rejected = request?.status == "rejected";
            pending = request?.status == "pending";
            const details = `<p class="sm t2">${states.esc(account.email)}</p>
                <p>${trUI("Organisation")} · <b>${states.esc(account.org_name || account.org_id)}</b> (${states.esc(account.org_id)})</p>`;
            if (pending || rejected || approved || !eligible) {
                refresh.hidden = !pending;
                const title = approved ? trUI("Your access request was approved.") :
                    rejected ? trUI("Your access request was rejected.") : pending ? trUI("Pending approval") : trUI("No access");
                panel.innerHTML = `<h2>${title}</h2>${details}
                    <p class="sm t2">${pending ? trUI("An administrator will review your request.") :
                        approved ? "" : trUI("Contact your administrator about access to this organisation.")}</p>`;
                if (approved) timer = setTimeout(() => window.location.reload(), 1200);
                return;
            }
            refresh.hidden = true;
            panel.innerHTML = `<h2>${trUI("Request access")}</h2>${details}
                <form class="col">
                    <label class="col sm">${trUI("Full name")}
                        <input class="inp" required name="display_name" maxlength="120" autocomplete="name"
                            value="${states.esc(account.display_name)}"></label>
                    <label class="sm"><input type="checkbox" name="confirmed" required>
                        ${trUI("I confirm my account details and organisation.")}</label>
                    <button class="btn pri" type="submit">${trUI("Request access")}</button>
                </form>`;
            const form = panel.querySelector("form");
            form.onsubmit = async event => {
                event.preventDefault();
                if (refresh.disabled) return;
                const button = form.querySelector("button");
                button.disabled = true;
                await load({display_name: form.elements.display_name.value.trim(), confirmed: form.elements.confirmed.checked});
                button.disabled = false;
            };
        } catch (err) {
            if (!active()) return;
            panel.querySelector(".skel")?.remove();
            error.textContent = err.message;
        } finally {
            refresh.disabled = false;
            if (pending && active()) timer = setTimeout(() => load(), 10000);
        }
    };
    refresh.onclick = () => load();
    await load();
}

export async function renderPendingRequests(root, refresh) {
    root.innerHTML = states.loading({rows: 3});
    const {requests} = await _call("pending");
    if (!root.isConnected) return;
    root.innerHTML = `<div class="tr-card join-request">
        <div class="row"><h2 class="grow">${trUI("Access requests")}</h2><button class="btn" data-refresh>${trUI("Refresh")}</button></div>
        ${requests.map(row => `<form class="tr-track-row row">
            <div class="col grow"><b>${states.esc(row.display_name)}</b><span class="sm">${states.esc(row.email)}</span>
                <span class="sm t3">${states.esc(row.org_id)} · ${new Date(row.created_at*1000).toLocaleString(uiLanguage, {timeZone: userZone()})}</span>
                <span class="sm" role="alert"></span></div>
            <label class="col sm">${trUI("Jurisdiction")}<input class="inp" name="jurisdiction" required maxlength="80"
                value="${states.esc(row.jurisdiction)}"></label>
            <label class="col sm">${trUI("Role")}<select class="inp" name="role" aria-required="true">
                <option value="employee">${trUI("Employee")}</option><option value="lead">${trUI("Lead")}</option>
                <option value="hr">${trUI("HR")}</option><option value="guest">${trUI("Guest")}</option></select></label>
            <button class="btn pri" value="approved">${trUI("Approve")}</button>
            <button class="btn" value="rejected" formnovalidate>${trUI("Reject")}</button>
        </form>`).join("")}
        <p class="sm t2" role="status" ${requests.length ? "hidden" : ""}>${trUI("No pending requests.")}</p></div>`;
    root.querySelector("[data-refresh]").onclick = refresh;
    root.querySelectorAll("form").forEach((form, index) => {
        form.onsubmit = async event => {
            event.preventDefault();
            const decision = event.submitter?.value;
            if (!decision || event.submitter.disabled) return;
            const buttons = form.querySelectorAll("button");
            buttons.forEach(button => button.disabled = true);
            try {
                await _call("decide", {request_id: requests[index].request_id, decision,
                    ...(decision == "approved" ? {role: form.elements.role.value, jurisdiction: form.elements.jurisdiction.value.trim()} : {})});
                if (!form.isConnected) return;
                form.remove();
                root.querySelector("[role=status]").hidden = Boolean(root.querySelector("form"));
                states.toast({message: decision == "approved" ? trUI("Approved") : trUI("Rejected")});
            } catch (err) {
                form.querySelector("[role=alert]").textContent = err.message;
                buttons.forEach(button => button.disabled = false);
            }
        };
    });
}

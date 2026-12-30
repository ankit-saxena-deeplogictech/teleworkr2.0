/** Opt-in per browser. The server decides delivery times and honours muted categories. */
import {trUI} from "./messages.mjs";
import {apimanager} from "/framework/js/apimanager.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "./states.mjs";
import {meetingAlert} from "../push/meeting.mjs";
import {userZone} from "./timezone.mjs";

const DEVICE = "teleworkr.meetingAlerts";
const scope = () => APP_CONSTANTS.APP_PATH + "/push/";
const actor = () => ({id: String(session.get(APP_CONSTANTS.USERID)), org: String(session.get(APP_CONSTANTS.USERORG))});
const account = () => JSON.stringify(actor());
const supported = () => window.isSecureContext && "Notification" in window && "serviceWorker" in navigator;
const enabled = () => supported() && Notification.permission == "granted" && localStorage.getItem(DEVICE) == account();

async function _request(op, subscription) {
    const response = await apimanager.rest(APP_CONSTANTS.API_PATH + "/meetingpush", "POST",
        {op, ...actor(), ...(subscription ? {subscription: subscription.toJSON()} : {})}, true);
    if (!response?.result) throw new Error(trUI("Meeting notification settings could not be saved."));
    return response;
}

async function _registration() {
    const registration = await navigator.serviceWorker.register(scope() + "worker.mjs", {type: "module", scope: scope()});
    const worker = registration.installing || registration.waiting;
    if (!registration.active && worker) await new Promise((resolve, reject) => {
        worker.onstatechange = () => {
            if (worker.state == "activated") resolve();
            if (worker.state == "redundant") reject(new Error(trUI("Could not activate meeting notifications.")));
        };
    });
    return registration;
}

async function _enable() {
    if (await Notification.requestPermission() != "granted" || Notification.permission != "granted")
        throw new Error(trUI("Allow notifications for this site in your browser settings."));
    const {public_key} = await _request("config");
    const registration = await _registration();
    if (public_key) {
        const subscription = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: public_key});
        try {await _request("subscribe", subscription);}
        catch (err) {await subscription.unsubscribe(); throw err;}
    }
    localStorage.setItem(DEVICE, account());
    localStorage.setItem(DEVICE + ".mode", public_key ? "push" : "open");
}

export async function disableMeetingAlerts() {
    if (!localStorage.getItem(DEVICE)) return;
    const own = localStorage.getItem(DEVICE) == account();
    localStorage.removeItem(DEVICE);
    localStorage.removeItem(DEVICE + ".mode");
    if (!supported()) return;
    const registration = await navigator.serviceWorker.getRegistration(scope());
    if (registration?.scope != scope()) return;
    const subscription = await registration.pushManager?.getSubscription();
    if (subscription) {
        try {if (own) await _request("unsubscribe", subscription);}
        finally {await subscription.unsubscribe();}
    }
    for (const n of await registration.getNotifications()) n.close();
}

export function wireMeetingAlerts(root) {
    const host = root.querySelector("[data-meeting-alerts]");
    if (!host) return;
    if (!supported()) {
        host.textContent = trUI("Browser alerts require a secure connection and a supported browser.");
        return;
    }
    const render = () => {
        const on = enabled();
        const label = on && localStorage.getItem(DEVICE + ".mode") == "open" ?
            trUI("Meeting alerts while Teleworkr is open") : trUI("Meeting alerts on this device");
        host.innerHTML = `<span class="grow sm">${label}</span><button class="btn sm">${on ? trUI("Disable") : trUI("Enable")}</button>`;
        const button = host.querySelector("button");
        button.onclick = async () => {
            button.disabled = true;
            try {
                if (enabled()) await disableMeetingAlerts();
                else await _enable();
            } catch (err) {states.toast({message: err.message || trUI("Could not change browser notifications.")});}
            finally {render();}
        };
    };
    render();
}

const seen = new Set();
let started = 0, openMeetings;
function _clicked(event) {
    if (event.data?.type == "teleworkr-open-meetings" && event.source?.scriptURL == scope() + "worker.mjs")
        openMeetings?.();
}

export function watchMeetings(open) {
    navigator.serviceWorker?.removeEventListener("message", _clicked);
    seen.clear();
    openMeetings = open;
    if (!open) return;
    started = Math.floor(Date.now()/1000);
    navigator.serviceWorker?.addEventListener("message", _clicked);
    if (localStorage.getItem(DEVICE) && !enabled()) disableMeetingAlerts().catch(() => {});
}

/** The feed provides live alerts in open tabs even on deployments without a push service. */
export async function alertMeetings(feed) {
    if (!openMeetings) return;
    for (const row of [...feed.notifications].reverse()) {
        if (row.status != "delivered" || row.raised_at < started || !(row.unread ?? row.raised_at > feed.read_until) ||
            seen.has(row.notification_id)) continue;
        const alert = meetingAlert(row, userZone());
        if (!alert || alert.expired) continue;
        seen.add(row.notification_id);
        if (seen.size > 200) seen.delete(seen.values().next().value);
        if (!document.hidden) states.toast({message: alert.heading + " · " + alert.body, ms: 9000});
        if (!enabled() || localStorage.getItem(DEVICE + ".mode") == "push") continue;
        try {
            const registration = await _registration();
            if (enabled()) await registration.showNotification(alert.heading, {body: alert.body, tag: alert.tag});
        } catch {LOG.warn("Meeting alert is available in the bell.");}
    }
}

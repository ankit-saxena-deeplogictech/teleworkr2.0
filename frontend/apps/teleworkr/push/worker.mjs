/** Scoped to /push/ so the application cache worker keeps control of the app. */
import {meetingAlert} from "./meeting.mjs";

if (typeof ServiceWorkerGlobalScope != "undefined" && self instanceof ServiceWorkerGlobalScope) {
    self.addEventListener("push", event => {
        const alert = meetingAlert(event.data.json());
        if (!alert || alert.expired) return;
        event.waitUntil(self.registration.showNotification(alert.heading, {body: alert.body, tag: alert.tag}));
    });

    self.addEventListener("notificationclick", event => {
        event.notification.close();
        event.waitUntil((async () => {
            const entry = new URL("../index.html#telemeet", self.location.href);
            const pages = await self.clients.matchAll({type: "window", includeUncontrolled: true});
            const page = pages.find(p => new URL(p.url).pathname == entry.pathname);
            if (!page) return self.clients.openWindow(entry.href);
            page.postMessage({type: "teleworkr-open-meetings"});
            return page.focus();
        })());
    });
}

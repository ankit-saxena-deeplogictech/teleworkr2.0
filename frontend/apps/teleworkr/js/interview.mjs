/**
 * K6/K9 — local interview times shared by the recruiter and candidate.
 * Suggested slots always keep their original epoch, including through a DST fold.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "./messages.mjs";
import {states} from "./states.mjs";

import {localTime, userZone} from "./timezone.mjs";
export {localTime, safeZone, localEpoch as slotEpoch} from "./timezone.mjs";
export const localZone = userZone;

export function slotText(slot, zone) {
    const start = localTime(slot.scheduled_start, zone), end = localTime(slot.scheduled_end, zone);
    return `${start.date} · ${start.time} – ${start.date != end.date ? end.date + " " : ""}${end.time} ${zone} (${start.offset})`;
}

export function meetingUrl(value) {
    if (!value || /[\r\n]/.test(value)) return "";
    try {
        const url = new URL(value);
        return url.protocol == "https:" && !url.username && !url.password ? url.href : "";
    } catch {return "";}
}

export function joinLink(url) {
    const href = meetingUrl(url);
    return href ? `<a class="btn sm" href="${states.esc(href)}" target="_blank" rel="noopener noreferrer"
        referrerpolicy="no-referrer">${trUI("Join interview")}</a>` : "";
}

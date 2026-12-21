/**
 * K6/K9 — local interview times shared by the recruiter and candidate.
 * Suggested slots always keep their original epoch, including through a DST fold.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "./messages.mjs";
import {states} from "./states.mjs";

const formats = new Map();
export function safeZone(zone) {
    if (!zone) return "";
    try {
        if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat("en-GB", {
            timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset"
        }));
        return zone;
    } catch {return "";}
}
export const localZone = () => safeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";

export function localTime(epoch, zone) {
    const formatter = formats.get(safeZone(zone) || safeZone("UTC"));
    const p = Object.fromEntries(formatter.formatToParts(epoch*1000).map(part => [part.type, part.value]));
    return {date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, offset: p.timeZoneName};
}

// Resolve manual input with the offset at the requested instant, not at noon.
// A missing or repeated wall time requires an explicit slot instead of guessing.
export function slotEpoch(date, time, zone) {
    const wall = Date.parse(`${date}T${time}:00Z`)/1000;
    if (!Number.isFinite(wall) || !safeZone(zone)) return null;
    const candidates = new Set();
    for (const probe of [wall - 86400, wall + 86400]) {
        const local = localTime(probe, zone);
        const instant = wall - (Date.parse(`${local.date}T${local.time}:00Z`)/1000 - probe);
        const check = localTime(instant, zone);
        if (check.date == date && check.time == time) candidates.add(instant);
    }
    return candidates.size == 1 ? [...candidates][0] : null;
}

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

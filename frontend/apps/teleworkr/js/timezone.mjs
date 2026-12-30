/** IANA wall-clock conversions. Instants use Unix seconds. Plain calendar
 * dates stay YYYY-MM-DD and are never interpreted as browser-local instants.
 * Reset from the authenticated profile on every bootstrap and profile change.
 * (C) 2026 TekMonks. All rights reserved.
 */
const formats = new Map();
export function safeZone(zone) {
    if (!zone || typeof zone != "string") return "";
    try {
        if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat("en-GB", {
            timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset"
        }));
        return zone;
    } catch {return "";}
}
const browserZone = safeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";
let preferred;
export function setUserZone(zone) { preferred = safeZone(zone); }
export const userZone = () => preferred || browserZone;

export function localTime(epoch, zone=userZone()) {
    const formatter = formats.get(safeZone(zone) || safeZone("UTC"));
    const p = Object.fromEntries(formatter.formatToParts(epoch*1000).map(part => [part.type, part.value]));
    return {date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, offset: p.timeZoneName};
}

// Resolve manual input with the offset at the requested instant, not at noon.
// A missing or repeated wall time requires an explicit slot instead of guessing.
export function localEpoch(date, time, zone=userZone()) {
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

export const localDate = (seconds=Date.now()/1000, zone=userZone()) => localTime(seconds, zone).date;
export const localClock = (seconds, zone=userZone()) => localTime(seconds, zone).time;
export const shiftDate = (date, days) => new Date(Date.parse(date+"T00:00:00Z") + days*86400000).toISOString().slice(0,10);

// A zone may skip or repeat midnight. Find the first instant on or after the
// requested date for day boundaries, while manual input requires a unique time.
export function dayStart(date, zone=userZone()) {
    const midnight = localEpoch(date, "00:00", zone);
    if (midnight != null) return midnight;
    const wall = Date.parse(date+"T00:00:00Z")/1000;
    if (!Number.isFinite(wall) || !safeZone(zone)) return null;
    let lo = wall - 86400, hi = wall + 86400;
    while (lo < hi) {
        const mid = Math.floor((lo + hi)/2);
        if (localDate(mid, zone) < date) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

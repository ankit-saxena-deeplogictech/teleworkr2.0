/** Format plain calendar dates without moving them across time zones.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {uiLanguage} from "./messages.mjs";
import {localDate, shiftDate} from "./timezone.mjs";

const format = options => new Intl.DateTimeFormat(uiLanguage,
    {timeZone: "UTC", month: "short", day: "numeric", ...options});
const brief = format({}), dated = format({year: "numeric"});
const weekday = format({weekday: "short"}), weekdayYear = format({weekday: "short", year: "numeric"});

function display(iso, formatter) {
    if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
    const date = new Date(iso + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return "";
    return formatter.format(date);
}

const sameYear = (iso, today) => typeof iso === "string" && iso.slice(0, 4) === today.slice(0, 4);
export const fullDate = iso => display(iso, dated);
export const shortDate = (iso, today=localDate()) =>
    display(iso, sameYear(iso, today) ? brief : dated);
export const weekdayDate = (iso, today=localDate()) =>
    display(iso, sameYear(iso, today) ? weekday : weekdayYear);

export function weekRange(weekStart, today=localDate()) {
    const first = display(weekStart, brief);
    if (!first) return "";
    const last = shiftDate(weekStart, 6);
    if (!sameYear(weekStart, last)) return fullDate(weekStart) + " – " + fullDate(last);
    return first + " – " + shortDate(last, today);
}

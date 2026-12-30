/** Deadline labels use plain calendar dates in the user's working zone.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI, uiLanguage} from "./messages.mjs";
import {localDate, shiftDate} from "./timezone.mjs";

const format = options => new Intl.DateTimeFormat(uiLanguage, {timeZone: "UTC", day: "numeric", month: "short", ...options});
const shortDate = format({}), fullDate = format({year: "numeric"});

export function taskDue({due_date: due, status}, today=localDate()) {
    const value = Date.parse(due + "T00:00:00Z");
    if (!Number.isFinite(value)) return {label: trUI("No due date"), date: "", short: "", overdue: false};
    const overdue = due < today && status !== "blocked" && status !== "done";
    const date = fullDate.format(value);
    const short = due.slice(0, 4) === today.slice(0, 4) ? shortDate.format(value) : date;
    const label = overdue ? trUI("Overdue") : due === today ? trUI("Today") :
        due === shiftDate(today, 1) ? trUI("Tomorrow") : short;
    return {label, date, short, overdue};
}

/** Deadline labels use plain calendar dates in the user's working zone.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "./messages.mjs";
import {localDate, shiftDate} from "./timezone.mjs";
import {shortDate, fullDate} from "./displaydate.mjs";

export function taskDue({due_date: due, status}, today=localDate()) {
    const date = fullDate(due);
    if (!date) return {label: trUI("No due date"), date: "", short: "", overdue: false};
    const overdue = due < today && status !== "blocked" && status !== "done";
    const short = shortDate(due, today);
    const label = overdue ? trUI("Overdue") : due === today ? trUI("Today") :
        due === shiftDate(today, 1) ? trUI("Tomorrow") : short;
    return {label, date, short, overdue};
}

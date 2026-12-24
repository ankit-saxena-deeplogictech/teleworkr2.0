/** E3 — render the calendar's leave-adjusted epoch-minute spans on one UTC axis. */
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";

const DAY = 1440;
const percent = minutes => minutes / DAY * 100 + "%";
const midnight = date => Date.parse(date + "T00:00:00Z") / 60000;
const clock = minutes => new Date(minutes * 60000).toISOString().slice(11, 16);

// Work in absolute minutes until clipping. Folding a night shift at midnight
// would suggest a shared window with people working the previous morning.
function periods(people, start) {
    const changes = new Map();
    for (const {span} of people) {
        const from = Math.max(start, span.from), to = Math.min(start + DAY, span.to);
        if (from >= to) continue;
        changes.set(from, (changes.get(from) || 0) + 1);
        changes.set(to, (changes.get(to) || 0) - 1);
    }
    const parts = [];
    let count = 0, from = start;
    for (const to of [...changes.keys()].sort((a,b) => a-b)) {
        if (count && to > from) parts.push({from, to, count});
        count += changes.get(to);
        from = to;
    }
    return parts;
}

function detail(person) {
    if (person.reason == "on_leave") return trUI("On leave");
    if (person.reason == "off_day") return trUI("Off day");
    if (!person.workday) return trUI("Working hours not declared");
    return [person.kind == "travel" && trUI("Travel"), person.unavailable_half && trUI("On leave") + " · " +
        (person.unavailable_half == "am" ? trUI("Morning") : trUI("Afternoon"))].filter(Boolean).join(" · ");
}

export function timeline(board, date, names) {
    const start = midnight(date);
    const scheduled = board.per_person.filter(p => p.workday && p.span);
    const parts = periods(scheduled, start);
    const time = minutes => minutes >= start && minutes < start + DAY ? clock(minutes) :
        new Date(minutes * 60000).toISOString().slice(0, 16).replace("T", " ");
    const range = span => time(span.from) + "–" + time(span.to);
    const band = span => parts.filter(p => p.from >= span.from && p.to <= span.to).map(p => {
        const kind = p.count == scheduled.length ? "tm-full" : p.count > 1 ? "tm-part" : "tm-solo";
        return `<span class="tm-band ${kind}" title="${range(p)} UTC · ${trUI("Available")} ${p.count}"
            style="left:${percent(p.from-start)};width:${percent(p.to-p.from)}"></span>`;
    }).join("");
    const row = (name, span, state, all=false) => `<div class="tm-lane${all ? " tm-all" : ""}">
        <div><b>${states.esc(name)}</b>
            <div class="xs t2">${[span && range(span), state].filter(Boolean).join(" · ")}</div></div>
        <div class="tm-track" aria-hidden="true">
            ${span ? band(span) : ""}
            ${span?.from < start ? '<b class="tm-before">‹</b>' : ""}
            ${span?.to > start + DAY ? '<b class="tm-after">›</b>' : ""}
        </div></div>`;
    const available = board.span ? scheduled.length : 0;
    return `<section class="tm-card tm-timeline sm">
        <div class="row wrap tm-key"><b>${trUI("Working hours")} · UTC</b>
            <span><i class="tm-solo"></i>${trUI("Scheduled")}</span>
            <span><i class="tm-part"></i>${trUI("Partial overlap")}</span>
            <span><i class="tm-full"></i>${trUI("All-hands")}</span>
            <span class="push" data-tm-time hidden></span></div>
        <div class="tm-chart">
            <div class="tm-axis mono xs t2" aria-hidden="true">
                ${["00","03","06","09","12","15","18","21","24"].map(h => `<span>${h}</span>`).join("")}
            </div>
            <div class="tm-lanes">
                ${board.per_person.map(p => row(names[p.person_id] || p.person_id,
                    p.workday && p.span, detail(p))).join("")}
                ${row(trUI("All-hands"), board.span, `${trUI("Available")} ${available}/${board.per_person.length}${
                    board.span ? "" : " · " + trUI("No shared window on this date.")}`, true)}
                <div class="tm-marker" aria-hidden="true"><i data-tm-now hidden></i></div>
            </div>
        </div></section>`;
}

export function updateNow(root, date) {
    const mark = root.querySelector("[data-tm-now]"), text = root.querySelector("[data-tm-time]");
    if (!mark || !text) return;
    const now = Math.floor(Date.now()/60000), minute = now - midnight(date);
    mark.hidden = text.hidden = minute < 0 || minute >= DAY;
    if (mark.hidden) return;
    mark.style.left = percent(minute);
    text.textContent = trUI("Now") + " " + clock(now) + " UTC";
}

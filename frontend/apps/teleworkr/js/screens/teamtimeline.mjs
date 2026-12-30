/** E3 — render the calendar's leave-adjusted epoch-minute spans on the viewer's local day. */
import {trUI, uiLanguage} from "../messages.mjs";
import {states} from "../states.mjs";
import {userZone, localTime, localClock, localEpoch, dayStart, shiftDate} from "../timezone.mjs";

// Use elapsed minutes between local midnights. A clock change can add or
// remove time, so a fixed 1,440-minute axis would misplace both bars and now.
function dayAxis(date, zone) {
    const start = dayStart(date, zone)/60, end = dayStart(shiftDate(date, 1), zone)/60;
    return {start, end, percent: minutes => minutes / Math.max(1, end - start) * 100 + "%"};
}

export function clockRange(span, date, zone=userZone()) {
    const time = minutes => {
        const local = localTime(minutes*60, zone);
        return local.date == date ? local.time : local.date + " " + local.time;
    };
    return time(span.from) + "–" + time(span.to);
}

// The chat API expects core hours as UTC clock values, not epoch seconds.
export function utcProposal(date, from, to, zone=userZone()) {
    const first = localEpoch(date, from, zone);
    const last = localEpoch(to < from ? shiftDate(date, 1) : date, to, zone);
    if (first == null || last == null || first >= last) return null;
    const start = localClock(first, "UTC"), end = localClock(last, "UTC");
    return start == end ? null : {from: start, to: end};
}

// Work in absolute minutes until clipping. Folding a night shift at midnight
// would suggest a shared window with people working the previous morning.
function periods(people, start, end) {
    const changes = new Map();
    for (const {span} of people) {
        const from = Math.max(start, span.from), to = Math.min(end, span.to);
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

// E3 uses one ordered projection for both the overlap chart and the daily roster.
export function roleGroups(roster) {
    const labels = {admin: trUI("Org Admin"), hr: trUI("HR"), lead: trUI("Team Lead"),
        employee: trUI("Employee"), guest: trUI("Guest / Contractor")};
    const groups = Object.keys(labels).map(role => ({role, label: labels[role], people: []}));
    const byRole = new Map(groups.map(group => [group.role, group.people]));
    const collator = new Intl.Collator(uiLanguage, {sensitivity: "base", numeric: true});
    const name = p => p.display_name?.trim() || p.person_id;
    for (const person of roster) (byRole.get(person.role) || byRole.get("employee")).push(person);
    for (const group of groups) group.people.sort((a,b) =>
        collator.compare(name(a), name(b)) || a.person_id.localeCompare(b.person_id));
    return groups.filter(group => group.people.length);
}

export const groupedRows = (groups, render) => groups.map(({role, label, people}) =>
    `<section data-tm-role="${role}"><h3 class="tm-role">${states.esc(label)}</h3>${people.map(render).join("")}</section>`
).join("");

export function timeline(board, date, names, zone=userZone(), groups=roleGroups(board.per_person)) {
    const facts = new Map(board.per_person.map(p => [p.person_id, p]));
    const {start, end, percent} = dayAxis(date, zone);
    const scheduled = board.per_person.filter(p => p.workday && p.span);
    const range = span => clockRange(span, date, zone);
    const parts = periods(scheduled, start, end).map(part => ({...part, label: range(part)}));
    const ticks = [];
    for (let t = start; t < end - 90; t += 180)
        ticks.push(`<span style="left:${percent(t - start)}">${localClock(t*60, zone).replace(/:00$/, "")}</span>`);
    const band = span => parts.filter(p => p.from >= span.from && p.to <= span.to).map(p => {
        const kind = p.count == scheduled.length ? "tm-full" : p.count > 1 ? "tm-part" : "tm-solo";
        return `<span class="tm-band ${kind}" title="${p.label} ${states.esc(zone)} · ${trUI("Available")} ${p.count}"
            style="left:${percent(p.from-start)};width:${percent(p.to-p.from)}"></span>`;
    }).join("");
    const row = (name, span, state, all=false) => `<div class="tm-lane${all ? " tm-all" : ""}">
        <div><b>${states.esc(name)}</b>
            <div class="xs t2">${[span && range(span), state].filter(Boolean).join(" · ")}</div></div>
        <div class="tm-track" aria-hidden="true">
            ${span ? band(span) : ""}
            ${span?.from < start ? '<b class="tm-before">‹</b>' : ""}
            ${span?.to > end ? '<b class="tm-after">›</b>' : ""}
        </div></div>`;
    const available = board.span ? scheduled.length : 0;
    return `<section class="tm-card tm-timeline sm">
        <div class="row wrap tm-key"><b>${trUI("Working hours")} · ${states.esc(zone)}</b>
            <span><i class="tm-solo"></i>${trUI("Scheduled")}</span>
            <span><i class="tm-part"></i>${trUI("Partial overlap")}</span>
            <span><i class="tm-full"></i>${trUI("All-hands")}</span>
            <span class="push" data-tm-time hidden></span></div>
        <div class="tm-chart" style="--tm-step:${percent(180)}">
            <div class="tm-axis mono xs t2" aria-hidden="true">
                ${ticks.join("")}<span style="left:100%">24</span>
            </div>
            <div class="tm-lanes">
                ${groupedRows(groups, person => {
                    const p = facts.get(person.person_id) || person;
                    return row(names[p.person_id] || p.person_id, p.workday && p.span, detail(p));
                })}
                ${row(trUI("All-hands"), board.span, `${trUI("Available")} ${available}/${board.per_person.length}${
                    board.span ? "" : " · " + trUI("No shared window on this date.")}`, true)}
                <div class="tm-marker" aria-hidden="true"><i data-tm-now hidden></i></div>
            </div>
        </div></section>`;
}

export function updateNow(root, date, zone=userZone()) {
    const mark = root.querySelector("[data-tm-now]"), text = root.querySelector("[data-tm-time]");
    if (!mark || !text) return;
    const {start, end, percent} = dayAxis(date, zone);
    const now = Math.floor(Date.now()/60000);
    mark.hidden = text.hidden = now < start || now >= end;
    if (mark.hidden) return;
    mark.style.left = percent(now - start);
    text.textContent = trUI("Now") + " " + localClock(now*60, zone) + " " + zone;
}

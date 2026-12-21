/**
 * H1 — the team board. The service determines the people and capacity.
 * Grouping and the leave overlay never change the underlying figures.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {locale} from "../locale.mjs";

const DAY = 86400000, SPRINT_DAYS = 14;
const FLAG_LABELS = {over_capacity: "Over capacity", room_for_more: "Room for more", nothing_scheduled: "Nothing scheduled"};
const _iso = ms => new Date(ms).toISOString().slice(0, 10);

// There is no sprint catalogue. Anchor consecutive fortnights to the first
// Monday of the Unix epoch so they stay stable across weeks and year boundaries.
function _sprintStart() {
    const now = new Date(), today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const monday = Date.UTC(1970, 0, 5), length = SPRINT_DAYS * DAY;
    return monday + Math.floor((today - monday) / length) * length;
}

export async function render(root) {
    root.innerHTML = `<div class="page tr">
        <h2>Team board &amp; workload</h2>
        <form class="row wrap sm">
            <label>Sprint <select id="wl-sprint" class="inp">
                <option value="previous">Previous sprint</option>
                <option value="current" selected>Current sprint</option>
                <option value="next">Next sprint</option>
                <option value="custom">Custom dates</option>
            </select></label>
            <label>From <input class="inp" type="date" id="wl-from" required></label>
            <label>To <input class="inp" type="date" id="wl-to" required></label>
            <button type="submit" class="btn sm">Apply</button>
            <label class="push">Group by <select id="wl-group" class="inp">
                <option value="person">Person</option>
                <option value="indicator">Workload indicator</option>
            </select></label>
            <label><input id="wl-leave" type="checkbox" checked> Show leave</label>
        </form>
        <div id="wl-board" class="tr-band" aria-live="polite"></div>
    </div>`;

    const form = root.querySelector("form"), panel = root.querySelector("#wl-board");
    const sprint = form.querySelector("#wl-sprint"), group = form.querySelector("#wl-group");
    const from = form.querySelector("#wl-from"), to = form.querySelector("#wl-to"), leave = form.querySelector("#wl-leave");
    let board, request = 0;
    function paint() {
        if (board) panel.innerHTML = _boardHtml(board, group.value, leave.checked);
    }
    async function load() {
        const current = ++request;
        board = null;
        const days = (to.valueAsNumber - from.valueAsNumber) / DAY + 1;
        if (!Number.isFinite(days) || days < 1 || days > 93) {
            panel.innerHTML = '<div class="tr-note" role="alert">Choose a date range of 1 to 93 days, with the end on or after the start.</div>';
            return;
        }
        const from_date = from.value, to_date = to.value;
        panel.innerHTML = states.loading({rows: 4});
        try {
            const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/workload`, "GET", {op: "board",
                id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(),
                from_date, to_date}, true);
            if (!panel.isConnected || current != request) return;
            if (!response?.result) throw new Error(response?.reason || "The workload service did not respond.");
            board = {...response, from_date, to_date};
            paint();
        } catch (err) {
            if (!panel.isConnected || current != request) return;
            board = null;
            panel.innerHTML = states.error({title: "Couldn’t load the team board", what: err.message});
            states.bind(panel, {retry: load});
        }
    }
    function selectSprint() {
        if (sprint.value == "custom") {from.focus(); return;}
        const start = _sprintStart() + {previous: -1, current: 0, next: 1}[sprint.value] * SPRINT_DAYS * DAY;
        from.value = _iso(start);
        to.value = _iso(start + (SPRINT_DAYS - 1) * DAY);
        return load();
    }

    sprint.onchange = selectSprint;
    from.oninput = to.oninput = () => {sprint.value = "custom";};
    form.onsubmit = event => {event.preventDefault(); load();};
    group.onchange = leave.onchange = paint;
    panel.addEventListener("submit", async event => {
        event.preventDefault();
        const editor = event.target, button = editor.querySelector("button");
        if (button.disabled) return;
        button.disabled = true;
        try {
            const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/tasks`, "GET", {op: "update",
                id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(),
                task_ref: editor.dataset.task, changes: {estimate_minutes: editor.elements.minutes.valueAsNumber}}, true);
            if (!response?.result) throw new Error(response?.reason || "Couldn’t save the estimate.");
            if (panel.isConnected) await load();
        } catch (err) {
            button.disabled = false;
            states.toast({message: err.message});
        }
    });
    await selectSprint();
}

function _indicator(person) {
    if (person.ramping) return "Ramping";
    if (person.capacity_seconds == null) return "Hours not declared";
    if (person.no_estimates) return "No estimates set";
    if (person.unestimated_count && !person.flag) return "Partial estimates";
    return FLAG_LABELS[person.flag] || (person.capacity_seconds ? "Within capacity" : "No capacity");
}

function _boardHtml(board, group, showLeave) {
    const people = [...board.people].sort((a, b) => (a.display_name || "").localeCompare(b.display_name || ""));
    const groups = new Map();
    for (const person of people) {
        const key = group == "person" ? "Committed vs capacity" : _indicator(person);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(person);
    }
    const org = board.scope == "org";
    return `<div class="tr-card">
        <div class="row wrap">
            <b>${org ? "Organization" : "Direct reports"} · ${board.from_date} – ${board.to_date}</b>
            <span class="push sm">${people.length} ${people.length == 1 ? "person" : "people"} · ${board.over_capacity_count} over capacity ·
                ${board.nothing_scheduled_count} with nothing scheduled</span>
        </div>
        <p class="sm t2">Committed hours include estimates for open tasks due in this period and undated work.
            Capacity excludes meetings and approved leave, even when leave is hidden.</p>
        ${people.length ? [...groups].map(([name, members]) => `<section>
            <h3 class="up t3">${name}</h3>
            ${members.map(p => _personRowHtml(p, showLeave)).join("")}
        </section>`).join("") : states.empty(org ?
            {title: "No team members", body: "Check employment dates and status for the selected period."} :
            {title: "No direct reports", body: "Check the dates or ask an administrator to verify the manager on each team member’s employment record."})}
    </div>
    <div class="tr-card">
        <div class="up t3">Where things stand</div>
        <p class="sm">${board.blocked_percent == null ? "No open work to measure." :
            `${board.blocked_percent}% of the team’s open work is currently blocked.`}</p>
        <div class="up t3">Not shown here</div>
        <p class="sm t3">Clock-in times · idle minutes · app sessions · focus-block completion · hours worked outside declared windows.</p>
    </div>`;
}

function _personRowHtml(person, showLeave) {
    const {capacity_seconds: capacity, committed_seconds: committed, remaining_seconds: remaining} = person;
    const known = committed != null && capacity != null;
    const partial = person.unestimated_count > 0 && !person.no_estimates;
    const fill = capacity > 0 ? Math.min(100, 100 * committed / capacity) : committed > 0 ? 100 : 0;
    const leave = showLeave && person.leave_days ? `<div class="sm t2">${person.leave_days} day${person.leave_days == 1 ? "" : "s"} leave
        · ${states.esc(person.leave_dates.join(", "))}</div>` : "";
    return `<div class="tr-track-row wrap">
        <b style="flex:0 1 160px;overflow-wrap:anywhere">${states.esc(person.display_name || "Unnamed team member")}</b>
        <div class="tr-band" style="flex:1 1 240px">
            ${known ? `<div class="tr-bar" aria-hidden="true" style="height:10px"><span style="width:${fill}%;
                background:var(${remaining < 0 ? "--ember" : "--brand"})"></span></div>` : ""}
            ${person.declared_seconds != null ? `<div class="sm t3">${locale.formatDuration(person.declared_seconds)} declared ·
                ${locale.formatDuration(person.meeting_seconds)} meetings</div>` : ""}
            ${leave}
            ${person.unestimated?.length ? `<details class="sm"><summary>Add missing estimates</summary>
                ${person.unestimated.map(task => `<form class="row wrap" data-task="${states.esc(task.task_ref)}">
                    <label>${states.esc(task.task_ref)} · ${states.esc(task.title)}
                        <input class="inp" style="width:95px" name="minutes" type="number" min="0" step="1" required> min</label>
                    <button class="btn sm">Save</button>
                </form>`).join("")}</details>` : ""}
        </div>
        <div class="sm" style="flex:0 1 190px">
            <div>${committed == null ? "No estimates set" : `${locale.formatDuration(committed)} committed`}</div>
            <div>${capacity == null ? "Hours not declared" : `${locale.formatDuration(capacity)} capacity`}</div>
            ${partial ? `<div class="t2">${person.unestimated_count} without estimates</div>` : ""}
        </div>
        <div class="tr-band" style="flex:0 1 168px">
            <span class="chip${person.flag == "over_capacity" ? " warn" : ""}">${_indicator(person)}</span>
            ${person.ramping ? '<span class="sm t3">Excluded from flags</span>' : ""}
            ${remaining != null ? `<span class="sm mono">${locale.formatDuration(Math.abs(remaining))} ${remaining < 0 ? "over" : "available"}</span>` : ""}
        </div>
    </div>`;
}

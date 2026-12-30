/**
 * task-row — one row of the D1 task list.
 *
 * The row states what the wireframe cares about: the ref, the status, who it
 * is with, when it is due, how much time has been logged against it, and — for
 * blocked rows — WHOM it is blocked on, with the reason and how long ago. A
 * blocked row that hides its blocker is a dead end, so the list carries it
 * inline rather than behind a click.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate} from "../../js/timezone.mjs";
import {trUI} from "../../js/messages.mjs";
import {states} from "../../js/states.mjs";

const _esc = states.esc;
const _hm = total => total ? `${Math.floor(total/3600)}h ${String(Math.floor((total%3600)/60)).padStart(2,"0")}m` : "";

const priorities = {low: trUI("Low"), medium: trUI("Normal"), high: trUI("High"), urgent: trUI("Urgent")};
const priorityLabel = key => Object.hasOwn(priorities, key) ? priorities[key] : trUI("Unknown");

const STATUS_LABELS = {to_do: trUI("To do"), in_progress: trUI("In progress"), in_review: trUI("In review"),
    blocked: trUI("Blocked"), done: trUI("Done")};

/**
 * Renders one task row.
 * @param {object} row The task from the list API (with assignee_name)
 * @param {object} context {loggedSeconds}
 */
function render(row, context={}) {
    const logged = context.loggedSeconds?.[row.task_ref] || 0;
    const overdue = row.due_date && row.due_date < localDate() &&
        !["done", "blocked"].includes(row.status);
    return `<div class="tk-row" data-task="${_esc(row.task_ref)}">
        <span class="tk-status s-${_esc(row.status)}"></span>
        <div class="grow">
            <div class="tk-row-top">
                <span class="mono tk-ref">${_esc(row.task_ref)}</span>
                <span class="tk-status-chip s-${_esc(row.status)}">${_esc(STATUS_LABELS[row.status] || row.status)}</span>
                <span class="tk-priority p-${_esc(row.priority)}">${_esc(priorityLabel(row.priority))}</span>
                ${overdue ? `<span class="tk-due late">${trUI`due ${_esc(row.due_date)}`}</span>` :
                    row.due_date ? `<span class="tk-due">${trUI`due ${_esc(row.due_date)}`}</span>` : ""}
            </div>
            <div class="tk-title">${_esc(row.title)}</div>
            <div class="tk-meta t3 sm">${row.assignee_name ? `${_esc(row.assignee_name)} · ` : ""}${
                logged ? trUI`${_hm(logged)} logged` : trUI("no time logged")}${
                row.project_name || row.project ? ` · ${_esc(row.project_name || row.project)}` : ""}</div>
            ${(row.blocked_on || []).map(link => `<div class="tk-blocked">
                ${trUI("Blocked on")} <span class="mono">${_esc(link.blocker)}</span> — ${_esc(link.reason)} ·
                ${_esc(_ago(link.since))}</div>`).join("")}
        </div>
        <button class="btn sm" data-tk="timer" data-task="${_esc(row.task_ref)}">${trUI("Start timer")}</button>
        <button class="btn pri sm" data-tk="open" data-task="${_esc(row.task_ref)}">${trUI("Open")}</button>
    </div>`;
}

/** Wires a rendered list. @param {object} handlers {open, timer} */
function wire(root, handlers={}) {
    for (const row of root.querySelectorAll(".tk-row"))
        row.addEventListener("click", event => {
            if (!event.target.closest('[data-tk="timer"]')) handlers.open?.(row.dataset.task);
        });
    for (const button of root.querySelectorAll("[data-tk=\"timer\"]"))
        button.addEventListener("click", _ => handlers.timer?.(button.getAttribute("data-task")));
}

const _ago = epochSeconds => {
    if (!epochSeconds) return "";
    const minutes = Math.max(0, Math.round((Date.now()/1000 - epochSeconds) / 60));
    if (minutes < 60) return trUI`${minutes}m ago`;
    const hours = Math.round(minutes/60);
    return hours < 24 ? trUI`${hours}h ago` : trUI`${Math.round(hours/24)}d ago`;
};

export const taskRow = {render, wire, priorities, priorityLabel};

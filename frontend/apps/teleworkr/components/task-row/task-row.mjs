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

import {taskDue} from "../../js/taskdue.mjs";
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
    const ref = _esc(row.task_ref), project = row.project_name || row.project;
    const due = taskDue(row, context.today);
    const deadline = due.date ? `<time datetime="${_esc(row.due_date)}" title="${_esc(due.date)}"
        class="tk-due${due.overdue ? " late" : ""}" aria-label="${_esc(due.label)} · ${_esc(due.date)}">${_esc(due.label)}${
            due.label === due.short ? "" : ` · ${_esc(due.short)}`}</time>` : `<span class="tk-due">${due.label}</span>`;
    return `<article class="tk-row" data-task="${ref}">
        <div class="tk-row-main">
            <button class="tk-title" data-tk="open" data-task="${ref}">${_esc(row.title)}</button>
            <div class="tk-meta">
                <span>${_esc(row.assignee_name || trUI("Unassigned"))}</span>${deadline}
            </div>
            ${(row.blocked_on || []).map(link => `<div class="tk-blocked">
                ${trUI("Blocked on")} <span class="mono">${_esc(link.blocker)}</span> — ${_esc(link.reason)} ·
                ${_esc(_ago(link.since))}</div>`).join("")}
        </div>
        <div class="tk-row-info">
            <span class="tk-status-chip s-${_esc(row.status)}">${_esc(STATUS_LABELS[row.status] || row.status)}</span>
            <span class="mono tk-ref">${ref}</span>
            <span class="tk-priority p-${_esc(row.priority)}">${_esc(priorityLabel(row.priority))}</span>
            ${project ? `<span>${_esc(project)}</span>` : ""}
            ${logged ? `<span>${trUI`${_hm(logged)} logged`}</span>` : ""}
        </div>
        <button class="tk-timer" data-tk="timer" data-task="${ref}"
            aria-label="${trUI("Start timer")} · ${ref}" title="${trUI("Start timer")}">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <circle cx="12" cy="14" r="8"/><path d="M10 2h4m-2 0v4m6 2 2-2m-8 8 3-3"/>
            </svg>
            <span>${trUI("Start timer")}</span>
        </button>
    </article>`;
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

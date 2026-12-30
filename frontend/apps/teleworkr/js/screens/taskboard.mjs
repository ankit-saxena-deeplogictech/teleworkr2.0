/** A second rendering of the task list page. All writes go through the same
 * status action or blocker controls as the drawer.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {localDate} from "../timezone.mjs";
import {taskDue} from "../taskdue.mjs";
import {states} from "../states.mjs";
import {taskRow} from "../../components/task-row/task-row.mjs";

const {esc} = states;
const lanes = ["to_do", "in_progress", "in_review", "blocked", "done"];

function card(row, labels, edit, today) {
    const ref = esc(row.task_ref), project = row.project_name || row.project;
    const blocked = row.status == "blocked";
    const due = taskDue(row, today);
    const move = !edit ? "" : blocked ?
        `<button class="btn sm" data-review-blocks>${trUI("Review blockers")}</button>` :
        `<select class="inp" data-move aria-label="${esc(trUI`Move ${row.task_ref}`)}">
            <option value="">${trUI("Move to…")}</option>
            ${lanes.filter(key => key != row.status).map(key =>
                `<option value="${key}">${labels[key]}${key == "blocked" ? "…" : ""}</option>`).join("")}
        </select>`;
    return `<article class="tk-card" data-card="${ref}" ${edit && !blocked ? 'draggable="true"' : ""}>
        <button class="tk-card-open" data-tk="open" data-task="${ref}">
            <span class="tk-row-top">
                <span class="mono tk-ref">${ref}</span>
                <span class="tk-priority p-${esc(row.priority)}">${esc(taskRow.priorityLabel(row.priority))}</span>
            </span>
            <span class="tk-title">${esc(row.title)}</span>
            <span class="t2 sm">${esc(row.assignee_name || trUI("Unassigned"))}</span>
            ${project ? `<span class="t3 sm">${esc(project)}</span>` : ""}
            <span class="tk-due${due.overdue ? " late" : ""}" title="${esc(due.date)}">${esc(due.label)}${
                due.date && due.label !== due.short ? ` · ${esc(due.short)}` : ""}</span>
            ${(row.blocked_on || []).map(link => `<span class="tk-blocked">${esc(link.blocker)} · ${esc(link.reason)}</span>`).join("")}
        </button>
        ${move}
    </article>`;
}

export function board(rows, labels, edit) {
    const today = localDate();
    return `<div class="sm t2">${trUI("Columns show the current page.")} ${edit ? trUI("Drag cards or use Move to…") : ""}</div>
        <div class="tk-board" role="region" aria-label="${trUI("Task board")}" tabindex="0">
            ${lanes.map(key => {
                const cards = rows.filter(row => row.status == key);
                return `<section class="tk-lane" data-lane="${key}" aria-label="${labels[key]}">
                    <h3 class="row"><span class="tk-status s-${key}"></span>
                        <span class="grow">${labels[key]}</span><span class="mono t3">${cards.length}</span>
                    </h3>
                    ${cards.map(row => card(row, labels, edit, today)).join("")}
                </section>`;
            }).join("")}
        </div>`;
}

export function bindBoard(list, {open, edit, update}) {
    let dragging;
    const move = (card, status) => {
        if (!edit || !card || list.hasAttribute("aria-busy") || !lanes.includes(status) ||
            card.closest("[data-lane]").dataset.lane == status) return;
        const ref = card.dataset.card;
        if (status == "blocked") return open(ref, "block");
        update(ref, status);
    };
    for (const card of list.querySelectorAll("[data-card]")) {
        const ref = card.dataset.card;
        card.querySelector('[data-tk="open"]').onclick = () => open(ref);
        if (!edit) continue;
        const select = card.querySelector("[data-move]");
        if (!select) {
            card.querySelector("[data-review-blocks]").onclick = () => open(ref, "unblock");
            continue;
        }
        select.onchange = () => {move(card, select.value); select.value = "";};
        card.ondragstart = event => {
            dragging = card;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", ref);
            card.classList.add("moving");
        };
        card.ondragend = () => {
            dragging = null;
            card.classList.remove("moving");
            for (const lane of list.querySelectorAll(".tk-lane.target")) lane.classList.remove("target");
        };
    }
    if (edit) for (const lane of list.querySelectorAll("[data-lane]")) {
        lane.ondragover = event => {
            if (!dragging || lane.contains(dragging)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            lane.classList.add("target");
        };
        lane.ondragleave = event => {if (!lane.contains(event.relatedTarget)) lane.classList.remove("target");};
        lane.ondrop = event => {
            // Accept only a card that began dragging inside this board.
            if (!dragging) return;
            event.preventDefault();
            lane.classList.remove("target");
            move(dragging, lane.dataset.lane);
        };
    }
}

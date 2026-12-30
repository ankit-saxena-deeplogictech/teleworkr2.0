/**
 * D1/D2 — the Tasks screen: the list with its filters, creation, and the
 * detail drawer.
 *
 * The list answers "what is open, blocked on whom, due when". The drawer is
 * D2's whole point: subtasks, blockers with their reasons, watchers, comments,
 * the activity trail and the time log projected from the ledger — never
 * duplicated, always carrying each entry's source.
 *
 * Blocking is never a silent colour: the screen asks for the blocker and the
 * reason, because the backend refuses a blocked status without an active block
 * relation (D1). The drawer's status control therefore cannot paint "blocked"
 * on a task that isn't — it routes through the block action instead.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate, userZone} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {locale} from "../locale.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {taskRow} from "../../components/task-row/task-row.mjs";
import {taskPicker} from "../../components/task-picker/task-picker.mjs";

const API_TASKS = "tasks", API_CLOCK = "clock";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

const STATUSES = ["all", "to_do", "in_progress", "in_review", "blocked", "done"];
const VIEWS = {all: trUI("All accessible"), assigned: trUI("Assigned to me"),
    created: trUI("Created by me"), watching: trUI("Watching")};
const STATUS_LABELS = {all: trUI("All"), to_do: trUI("To do"), in_progress: trUI("In progress"),
    in_review: trUI("In review"), blocked: trUI("Blocked"), done: trUI("Done")};
const NON_TERMINAL = ["to_do", "in_progress", "in_review"];

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root, item) {
    state = {root, filter: {view: "all", status: "all", q: ""}, detail: item?.type == "task" ? item.id : null, detailData: null};
    await _view(item);
}

async function _view(item) {
    const root = state.root;
    root.innerHTML = `<div class="page tk">
        <div class="tk-chips" role="group" aria-label="${trUI("View")}">${Object.entries(VIEWS).map(([view, label]) =>
            `<button class="tk-chip${state.filter.view == view ? " on" : ""}" data-tk="view" data-view="${view}"
                aria-pressed="${state.filter.view == view}">${label}</button>`).join("")}</div>
        <div class="tk-head">
            <label class="tw-field grow tk-q">${trUI("Search tasks")}<input class="inp" id="tk-q" placeholder="${trUI("Filter by title")}" value="${states.esc(state.filter.q)}"></label>
            <div class="tk-chips" role="group" aria-label="${trUI("Status")}">${STATUSES.map(status =>
                `<button class="tk-chip${state.filter.status == status ? " on" : ""}" data-tk="filter" data-status="${status}"
                    aria-pressed="${state.filter.status == status}">${
                    STATUS_LABELS[status]}</button>`).join("")}</div>
            <button class="btn pri" data-tk="create-toggle">${trUI("+ New task")}</button>
        </div>
        <div class="tk-create" id="tk-create" style="display:none">
            <label class="tw-field grow">${trUI("Task title")}<input aria-required="true" class="inp" id="tk-c-title" placeholder="${trUI("What needs doing?")}" style="min-width:160px"></label>
            <label class="tw-field">${trUI("Project")}<input data-optional class="inp" id="tk-c-project" style="width:160px"></label>
            <label class="tw-field">${trUI("Due date")}<input data-optional class="inp" id="tk-c-due" type="date" style="width:140px"></label>
            <label class="tw-field">${trUI("Assignee")}
                <select class="inp" id="tk-c-assignee" data-optional data-default style="width:170px" disabled>
                    <option value="">${trUI("Me")}</option>
                </select>
            </label>
            <button class="btn pri" data-tk="create">${trUI("Create")}</button>
        </div>
        <div class="tk-grid">
            <div class="tk-col" id="tk-list">${states.loading({rows: 5})}</div>
            <div class="tk-drawer" id="tk-drawer" style="display:none"></div>
        </div>
    </div>`;

    let assigneesLoaded = false;
    root.querySelector("[data-tk=\"create-toggle\"]").addEventListener("click", async () => {
        const form = root.querySelector("#tk-create");
        form.style.display = form.style.display == "none" ? "flex" : "none";
        if (form.style.display == "none" || assigneesLoaded) return;
        assigneesLoaded = true;
        const select = form.querySelector("#tk-c-assignee");
        select.options[0].text = trUI("Me · loading team…");
        const response = await _rest("assignees");
        if (!Array.isArray(response?.assignees)) {
            select.options[0].text = trUI("Me · team unavailable");
            assigneesLoaded = false;
            return;
        }
        select.options[0].text = trUI("Me");
        for (const person of response.assignees)
            select.add(new Option(person.display_name, person.person_id));
        select.disabled = !response.assignees.length;
    });
    const drawer = root.querySelector("#tk-drawer");
    const search = root.querySelector("#tk-q");
    const applyFilters = () => {
        _closeDetail(drawer);
        state.filter.q = search.value.trim();
        _loadList(root);
    };
    for (const chip of root.querySelectorAll(".tk-chip"))
        chip.addEventListener("click", () => {
            const key = chip.dataset.view ? "view" : "status";
            state.filter[key] = chip.dataset[key];
            for (const option of chip.parentElement.querySelectorAll(".tk-chip")) {
                option.classList.toggle("on", option == chip);
                option.setAttribute("aria-pressed", String(option == chip));
            }
            applyFilters();
        });
    search.addEventListener("keydown", event => {
        if (event.key == "Enter") applyFilters();
    });
    root.querySelector("[data-tk=\"create\"]").addEventListener("click", _ => _create(root));

    if (item?.type == "draft") {
        root.querySelector('[data-tk="create-toggle"]').click();
        const title = root.querySelector("#tk-c-title");
        title.value = item.label;
        title.focus();
    }
    await _loadList(root);
    if (drawer.isConnected && state.detail) {
        await _openDetail(root, state.detail);
        if (drawer.isConnected && item?.type == "task" && state.detail == item.id)
            drawer.scrollIntoView({block: "start"});
    }
}

async function _loadList(root) {
    const list = root.querySelector("#tk-list");
    const request = state.listRequest = Symbol();
    const {view, status, q} = state.filter;
    const filters = {...(view == "all" ? {} : {view}), ...(status == "all" ? {} : {status}), ...(q ? {q} : {})};
    list.innerHTML = states.loading({rows: 5});
    const response = await _request(API_TASKS, "list", {filters});
    if (!list.isConnected || state.listRequest !== request) return;
    if (!response?.result && _denied(response)) {
        _closeDetail(root.querySelector("#tk-drawer"));
        list.innerHTML = _permissionError([]);
        return;
    }
    if (!response?.result) {
        list.innerHTML = states.error({title: trUI("Couldn’t load tasks"), what: trUI("Check your connection and try again."),
            actions: [{id: "retry", label: trUI("Retry"), primary: true}]});
        states.bind(list, {retry: () => _loadList(root)});
        return;
    }
    list.innerHTML = response.rows.length ?
        response.rows.map(row => taskRow.render(row, {loggedSeconds: response.logged_seconds})).join("") :
        `<div class="tr-empty">${q || status != "all" || view != "all" ?
            trUI("No tasks match these filters.") : trUI("No tasks yet")}</div>`;
    taskRow.wire(list, {
        open: ref => _openDetail(root, ref),
        timer: ref => _bindTimer(ref)});
}

async function _create(root) {
    const title = root.querySelector("#tk-c-title").value.trim();
    if (!title) {states.toast({message: trUI("A task needs a title.")}); return;}
    const assignee = root.querySelector("#tk-c-assignee");
    const selected = assignee.value, name = assignee.selectedOptions[0].text;
    const button = root.querySelector("[data-tk=\"create\"]");
    button.disabled = true;
    const created = await _rest("create", {title,
        ...(selected ? {assignee_person_id: selected} : {}),
        project: root.querySelector("#tk-c-project").value.trim() || null,
        due_date: root.querySelector("#tk-c-due").value || null});
    button.disabled = false;
    if (!created) return;
    states.toast({message: selected ? trUI`${created.task.task_ref} assigned to ${name}.` : trUI`${created.task.task_ref} created.`});
    if (!button.isConnected) return;
    state.filter = {view: "all", status: "all", q: ""};
    await _view();
}

function _closeDetail(drawer) {
    state.detail = state.detailData = null;
    drawer.replaceChildren();
    drawer.style.display = "none";
}

async function _openDetail(root, taskRef) {
    const drawer = root.querySelector("#tk-drawer");
    if (!drawer) return;
    const request = Symbol();
    state.request = request;
    state.detail = taskRef;
    state.detailData = null;
    const active = () => drawer.isConnected && state.request === request && state.detail == taskRef;
    drawer.style.display = "flex";
    drawer.innerHTML = `<button class="btn sm" data-tk="close">${trUI("Close")}</button>${states.loading({rows: 4})}`;
    drawer.querySelector("button").onclick = () => _closeDetail(drawer);
    drawer.scrollTop = 0;
    let timer;
    try {
        const [detail, {shell}] = await Promise.race([
            Promise.all([apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_TASKS}`, "GET",
                {op: "get", ..._me(), task_ref: taskRef}, true), import("../shell.mjs")]),
            new Promise((_, reject) => {timer = setTimeout(() => reject(new Error(trUI("Task request timed out"))), 15000);})
        ]);
        if (!active()) return;
        if (!detail?.result || detail.task?.task_ref !== taskRef) return _detailError(drawer, taskRef, detail);
        _renderDetail(root, drawer, detail, shell.projection?.capabilities || []);
        state.detailData = detail;
    } catch (err) {
        LOG.error(`Task detail failed: ${err}`);
        if (active()) _detailError(drawer, taskRef);
    } finally {clearTimeout(timer);}
}

const _denied = response => response?.code == "forbidden" || response?.decision;
const _permissionError = actions => states.denied({title: trUI("Permission denied"),
    who_can: trUI("Ask your administrator for permission to read tasks."), actions});

function _detailError(drawer, taskRef, response) {
    const close = {id: "close", label: trUI("Close")};
    if (_denied(response)) drawer.innerHTML = _permissionError([close]);
    else if (response?.code == "not_found") drawer.innerHTML = states.error({title: trUI("Task not found"),
        what: trUI`${taskRef} is no longer available. Refresh the task list.`, actions: [{id: "refresh", label: trUI("Refresh list")}, close]});
    else drawer.innerHTML = states.error({title: trUI("Couldn’t load task"), what: trUI("Check your connection and try again."),
        actions: [{id: "retry", label: trUI("Retry"), primary: true}, close]});
    states.bind(drawer, {retry: () => _openDetail(state.root, taskRef), close: () => _closeDetail(drawer),
        refresh: () => {_closeDetail(drawer); _loadList(state.root);}});
}

function _renderDetail(root, drawer, detail, caps) {
    const {task, watching} = detail;
    const editable = caps.includes("task.edit");
    const activeBlockers = (detail.blockers || []).filter(blocker => !blocker.resolved_at);

    drawer.innerHTML = `
        <div class="tk-drawer-head">
            <div class="grow">
                <div class="mono tk-ref">${states.esc(task.task_ref)}</div>
                <h2>${states.esc(task.title)}</h2>
                <p class="t3 sm">${task.assignee_name ? trUI`with ${states.esc(task.assignee_name)}` : trUI("unassigned")}${
                    task.created_by_name ? trUI` · created by ${states.esc(task.created_by_name)}` : ""}${
                    task.project ? ` · ${states.esc(task.project)}` : ""}${
                    task.due_date ? trUI` · due ${states.esc(task.due_date)}` : ""}</p>
            </div>
            <button class="btn sm" data-tk="close">${trUI("Close")}</button>
        </div>
        ${task.description ? `<p class="t2 sm">${states.esc(task.description)}</p>` : ""}
        <div class="tk-drawer-actions">
            <label class="tw-field">${trUI("Status")}<select aria-required="true" class="inp" aria-label="${trUI("Status")}" data-tk="status" ${editable ? "" : "disabled"}>
                ${task.status == "blocked" ? `<option value="blocked" selected disabled>${trUI("Blocked")}</option>` : ""}
                ${NON_TERMINAL.map(status => `<option value="${status}"${task.status == status ? " selected" : ""}>${
                    STATUS_LABELS[status]}</option>`).join("")}
                <option value="done"${task.status == "done" ? " selected" : ""}>${trUI("Done")}</option>
            </select></label>
            <button class="btn pri sm" data-tk="timer">${trUI("Start timer")}</button>
            <button class="btn sm" data-tk="comment-btn">${trUI("Comment")}</button>
            <button class="btn sm" data-tk="watch">${watching ? trUI("Unwatch") : trUI("Watch")}</button>
            ${caps.includes("task.create") ? `<button class="btn sm" data-tk="subtask-toggle">${trUI("+ Subtask")}</button>` : ""}
            ${caps.includes("task.delete") ? `<button class="btn danger sm" data-tk="delete">${trUI("Delete")}</button>` : ""}
        </div>

        ${activeBlockers.length ? `<div class="tk-block-panel">
            <div class="up t3">${trUI("Blocked on")}</div>
            ${activeBlockers.map(blocker => `<div class="row">
                <span class="mono sm">${states.esc(blocker.task?.task_ref || "")}</span>
                <span class="grow t2 sm">${states.esc(blocker.task?.title || "")} — ${states.esc(blocker.reason || "")}</span>
                <button class="btn sm" data-tk="unblock" ${editable ? "" : "disabled"} data-blocker="${states.esc(blocker.task?.task_ref || "")}">${trUI("Unblock")}</button>
            </div>`).join("")}
        </div>` : ""}

        <div class="tk-drawer-section">
            <div class="up t3">${trUI("Time on this task —")} <span class="mono">${locale.formatDuration(detail.logged_seconds)}</span></div>
            ${_timeLog(detail.time_log)}
        </div>

        <div class="tk-drawer-section">
            <div class="up t3">${trUI("Subtasks")}</div>
            ${(detail.subtasks || []).length ? detail.subtasks.map(sub => `
                <div class="row"><span class="mono sm">${states.esc(sub.task_ref)}</span>
                <span class="grow sm">${states.esc(sub.title)}</span>
                <span class="tk-status-chip s-${states.esc(sub.status)} sm">${states.esc(STATUS_LABELS[sub.status] || sub.status)}</span></div>`).join("") :
                `<p class="t3 sm">${trUI("No subtasks yet.")}</p>`}
            <div class="row" style="margin-top:6px; display:none" id="tk-subtask-form">
                <label class="tw-field grow">${trUI("Subtask title")}<input aria-required="true" class="inp" id="tk-subtask-title" placeholder="${trUI("Subtask title")}"></label>
                <button class="btn sm" data-tk="subtask-add">${trUI("Add")}</button>
            </div>
        </div>

        <div class="tk-drawer-section">
            <div class="up t3">${trUI("Comments")}</div>
            ${(detail.comments || []).length ? detail.comments.map(comment => `
                <div class="tk-comment sm">${states.esc(comment.body)}
                    <span class="t3 xs"> · ${states.esc(comment.display_name || trUI("someone"))} · ${_ago(comment.created_at)}</span></div>`).join("") :
                `<p class="t3 sm">${trUI("No comments yet.")}</p>`}
            <div class="row" style="margin-top:8px">
                <label class="tw-field grow">${trUI("Comment")}<input aria-required="true" class="inp" id="tk-comment" placeholder="${trUI("Add a comment")}"></label>
                <button class="btn sm" data-tk="comment-send">${trUI("Send")}</button>
            </div>
        </div>

        <div class="tk-drawer-section">
            <div class="up t3">${trUI("Watchers")}</div>
            <p class="sm">${(detail.watchers || []).map(watcher => states.esc(watcher.display_name || watcher.person_id)).join(" · ") || trUI("No watchers.")}</p>
        </div>

        <div class="tk-drawer-section">
            <div class="up t3">${trUI("Activity")}</div>
            ${(detail.events || []).slice().reverse().map(event => `
                <div class="tk-event sm">${states.esc(event.action ? statusLabel(event.action.replace(/^task\./, "").replaceAll("_", " ")) : trUI("Task activity"))}
                    <span class="t3 xs">${event.display_name ? " · " + states.esc(event.display_name) : ""} · ${_ago(event.created_at)}</span></div>`).join("") || trUI("No activity yet.")}
        </div>

        <div class="tk-drawer-section" ${editable ? "" : "hidden"}>
            <div class="up t3">${trUI("Block this task on another")}</div>
            <div class="row" style="margin-top:6px">
                <label class="tw-field">${trUI("Blocking task ID")}<input aria-required="true" class="inp" id="tk-blocker" placeholder="${trUI("TASK- that blocks this one")}" style="width:210px"></label>
                <label class="tw-field grow">${trUI("Reason")}<input aria-required="true" class="inp" id="tk-block-reason"></label>
                <button class="btn sm" data-tk="block">${trUI("Block")}</button>
            </div>
        </div>
    `;

    drawer.querySelector("[data-tk=\"close\"]").addEventListener("click", () => _closeDetail(drawer));
    drawer.querySelector("[data-tk=\"status\"]").addEventListener("change", event => _updateStatus(event.target.value));
    drawer.querySelector("[data-tk=\"timer\"]").addEventListener("click", _ => _bindTimer(task.task_ref));
    drawer.querySelector("[data-tk=\"comment-btn\"]").addEventListener("click",
        _ => drawer.querySelector("#tk-comment").focus());
    drawer.querySelector("[data-tk=\"comment-send\"]").addEventListener("click", async _ => {
        const body = drawer.querySelector("#tk-comment").value.trim();
        if (!body) return;
        if (await _rest("comment", {task_ref: task.task_ref, body})) _reopenDetail(root, task.task_ref);
    });
    drawer.querySelector("[data-tk=\"watch\"]").addEventListener("click", async _ => {
        if (!await _rest("watch", {task_ref: task.task_ref, watch: !watching}) || !drawer.isConnected) return;
        if (watching && state.filter.view == "watching" && state.detail == task.task_ref) _closeDetail(drawer);
        _reopenDetail(root, task.task_ref);
    });
    drawer.querySelector("[data-tk=\"subtask-toggle\"]")?.addEventListener("click", _ => {
        const form = drawer.querySelector("#tk-subtask-form");
        form.style.display = form.style.display == "none" ? "flex" : "none";
        form.querySelector("input").focus();
    });
    drawer.querySelector("[data-tk=\"subtask-add\"]").addEventListener("click", async _ => {
        const title = drawer.querySelector("#tk-subtask-title").value.trim();
        if (!title) return;
        if (await _rest("subtask", {parent_task_ref: task.task_ref, title})) {
            states.toast({message: trUI("Subtask added.")}); _reopenDetail(root, task.task_ref);
        }
    });
    drawer.querySelector("[data-tk=\"delete\"]")?.addEventListener("click", async _ => {
        const confirmed = await states.confirmDestructive({title: trUI`Delete ${task.task_ref}?`,
            body: trUI("This deletes the task, its comments, activity, watchers and links.")});
        if (!confirmed) return;
        if (await _rest("delete", {task_ref: task.task_ref})) {
            if (state.detail == task.task_ref) _closeDetail(drawer);
            if (drawer.isConnected) await _loadList(root);
        }
    });
    for (const button of drawer.querySelectorAll("[data-tk=\"unblock\"]"))
        button.addEventListener("click", async _ => {
            if (await _rest("unblock", {blocker_task_ref: button.getAttribute("data-blocker"),
                blocked_task_ref: task.task_ref})) _reopenDetail(root, task.task_ref);
        });
    drawer.querySelector("[data-tk=\"block\"]").addEventListener("click", async _ => {
        const blocker = drawer.querySelector("#tk-blocker").value.trim().toUpperCase();
        const reason = drawer.querySelector("#tk-block-reason").value.trim();
        if (!blocker || !reason) {states.toast({message: trUI("The blocker's TASK-id and a reason are both required.")}); return;}
        if (await _rest("block", {blocker_task_ref: blocker, blocked_task_ref: task.task_ref, reason}))
            _reopenDetail(root, task.task_ref);
    });
}

async function _reopenDetail(root, taskRef) {
    if (!root.querySelector("#tk-list")) return;
    await _loadList(root);
    if (state.detail == taskRef) await _openDetail(root, taskRef);
}

async function _updateStatus(status) {
    const taskRef = state.detailData?.task?.task_ref;
    if (!taskRef) return;
    const updated = await _rest("update", {task_ref: taskRef, changes: {status}});
    if (updated) states.toast({message: `${taskRef} → ${STATUS_LABELS[status]}.`});
    await _reopenDetail(state.root, taskRef);
}

async function _bindTimer(taskRef) {
    const started = await _clock("in", {task_ref: taskRef});
    if (started) {
        states.toast({message: trUI`Clock started on ${taskRef}.`});
        const {shell} = await import("../shell.mjs");
        await shell.refreshClock();
    }
}

function _timeLog(entries) {
    const superseded = new Set((entries || []).filter(e => e.supersedes_entry_event_id)
        .map(e => e.supersedes_entry_event_id));
    const current = (entries || []).filter(e => !superseded.has(e.entry_event_id)).slice().reverse();
    if (!current.length) return `<p class="t3 sm">${trUI("No time logged on this task yet.")}</p>`;
    return current.map(entry => `<div class="row sm">
        <span class="mono">${_hms(entry.duration_seconds ?? 0)}</span>
        <span class="grow t2">${states.esc(statusLabel(entry.source))}${entry.note ? " · " + states.esc(entry.note) : ""}${entry.category ? ` · ${states.esc(entry.category)}` : ""}</span>
        <span class="t3 xs">${states.esc(entry.started_at ? localDate(entry.started_at) : entry.entry_date)} ${entry.started_at ? new Date(entry.started_at*1000).toLocaleString(uiLanguage, {timeZone: userZone(), hour:"2-digit", minute:"2-digit"}) : ""}</span>
    </div>`).join("");
}

async function _rest(op, extra={}) {
    return await _call(API_TASKS, op, extra);
}

async function _clock(op, extra={}) {
    return await _call(API_CLOCK, op, extra);
}

async function _request(api, op, extra) {
    try {
        return await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET",
            {op, ..._me(), ...extra}, true);
    } catch (err) {LOG.error(`${api} op ${op} failed: ${err}`); return null;}
}

async function _call(api, op, extra={}) {
    const response = await _request(api, op, extra);
    if (!response?.result) {states.toast({message: response?.reason || trUI("The service did not respond."), ms: 8000}); return null;}
    return response;
}

const _hms = total => {
    const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = Math.floor(total%60);
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
};
const _ago = epochSeconds => {
    if (!epochSeconds) return "";
    const minutes = Math.max(0, Math.round((Date.now()/1000 - epochSeconds) / 60));
    if (minutes < 60) return trUI`${minutes}m ago`;
    const hours = Math.round(minutes/60);
    return hours < 24 ? trUI`${hours}h ago` : trUI`${Math.round(hours/24)}d ago`;
};

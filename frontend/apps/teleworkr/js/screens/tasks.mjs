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
import {taskActivity, timestamp} from "./taskactivity.mjs";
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

const _priorityLabel = taskRow.priorityLabel;
const _priorityOptions = selected => Object.entries(taskRow.priorities).map(([value, label]) =>
    `<option value="${value}"${selected == value ? " selected" : ""}>${label}</option>`).join("");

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

/** Calendar provides its own container and return path. Keep its requests
 * independent of the list and of any previous drawer in that container. */
export async function renderTaskDrawer(root, taskRef, onClose) {
    root.innerHTML = '<div class="tk-drawer" id="tk-drawer"></div>';
    await _openDetail(root, taskRef, {root, onClose});
}

function _closeDetail(drawer, view=state, restoreFocus=false) {
    const ref = view.detail;
    view.request = view.detail = view.detailData = null;
    drawer.onkeydown = null;
    drawer.replaceChildren();
    drawer.style.display = "none";
    if (view.onClose) view.onClose();
    else if (restoreFocus) {
        const row = view.root.querySelector(`[data-tk="open"][data-task="${CSS.escape(ref)}"]`);
        (row || view.root.querySelector("#tk-q"))?.focus();
    }
}

async function _openDetail(root, taskRef, view=state, {focus='[data-tk="close"]', transferred=false}={}) {
    const drawer = root.querySelector("#tk-drawer");
    if (!drawer) return;
    const request = view.request = Symbol();
    view.detail = taskRef;
    view.detailData = null;
    const active = () => drawer.isConnected && view.request === request;
    const close = () => {if (active()) _closeDetail(drawer, view, true);};
    const refresh = async (options={}) => {
        if (!active()) return;
        if (!view.onClose) await _loadList(root);
        if (!active()) return;
        if (options.dismiss) close();
        else await _openDetail(root, taskRef, view, options);
    };
    drawer.style.display = "flex";
    drawer.setAttribute("role", "region");
    drawer.setAttribute("aria-label", trUI("Task details"));
    drawer.innerHTML = `<button class="btn sm" data-tk="close">${trUI("Close drawer")}</button>${states.loading({rows: 4})}`;
    drawer.querySelector("button").onclick = close;
    drawer.onkeydown = event => {
        if (event.key != "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        const cancel = drawer.querySelector("#tk-editor [data-tk=cancel]");
        if (cancel) cancel.click();
        else close();
    };
    drawer.scrollTop = 0;
    drawer.querySelector("button").focus();
    let timer;
    try {
        const [detail, {shell}] = await Promise.race([
            Promise.all([apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_TASKS}`, "GET",
                {op: "get", ..._me(), task_ref: taskRef}, true), import("../shell.mjs")]),
            new Promise((_, reject) => {timer = setTimeout(() => reject(new Error(trUI("Task request timed out"))), 15000);})
        ]);
        if (!active()) return;
        if (!detail?.result || detail.task?.task_ref !== taskRef) {
            // A transfer can remove the previous assignee's own access.
            if (transferred && (_denied(detail) || detail?.code == "not_found")) return close();
            return _detailError(drawer, view, close, detail);
        }
        const hadFocus = drawer.contains(document.activeElement);
        _renderDetail(drawer, detail, shell.projection?.capabilities || [], {view, close, refresh, active});
        view.detailData = detail;
        if (hadFocus) (drawer.querySelector(focus) || drawer.querySelector('[data-tk="close"]')).focus();
    } catch (err) {
        LOG.error(`Task detail failed: ${err}`);
        if (active()) _detailError(drawer, view, close);
    } finally {clearTimeout(timer);}
}

const _denied = response => response?.code == "forbidden" || response?.decision;
const _permissionError = actions => states.denied({title: trUI("Permission denied"),
    who_can: trUI("Ask your administrator for permission to read tasks."), actions});

function _detailError(drawer, view, close, response) {
    const dismiss = {id: "close", label: trUI("Close drawer")};
    if (_denied(response)) drawer.innerHTML = _permissionError([dismiss]);
    else if (response?.code == "not_found") drawer.innerHTML = states.error({title: trUI("Task not found"),
        what: trUI`${view.detail} is no longer available. Refresh the task list.`,
        actions: view.onClose ? [dismiss] : [{id: "refresh", label: trUI("Refresh list")}, dismiss]});
    else drawer.innerHTML = states.error({title: trUI("Couldn’t load task"), what: trUI("Check your connection and try again."),
        actions: [{id: "retry", label: trUI("Retry"), primary: true}, dismiss]});
    states.bind(drawer, {retry: () => _openDetail(view.root, view.detail, view), close,
        refresh: () => {close(); _loadList(view.root);}});
    drawer.querySelector("button")?.focus();
}

function _editTask(task) {
    return `<form class="tk-form">
        <label class="tw-field">${trUI("Task title")}<input required class="inp" name="title" value="${states.esc(task.title)}"></label>
        <label class="tw-field">${trUI("Description")}<textarea data-optional class="inp" name="description" rows="4">${states.esc(task.description)}</textarea></label>
        <label class="tw-field">${trUI("Project")}<input data-optional class="inp" name="project" value="${states.esc(task.project)}"></label>
        <label class="tw-field">${trUI("Priority")}<select class="inp" name="priority" required>${_priorityOptions(task.priority)}</select></label>
        <label class="tw-field">${trUI("Due date")}<input data-optional class="inp" type="date" name="due_date" value="${states.esc(task.due_date)}"></label>
        <label class="tw-field">${trUI("Estimate (minutes)")}<input data-optional class="inp" type="number" min="0" step="1" name="estimate_minutes" value="${states.esc(task.estimate_minutes)}"></label>
        <div class="row wrap">
            <button class="btn pri sm" data-tk="edit-save">${trUI("Save changes")}</button>
            <button type="button" class="btn sm" data-tk="cancel">${trUI("Cancel")}</button>
        </div>
    </form>`;
}

function _transferTask() {
    return `<form class="tk-form">
        <label class="tw-field">${trUI("New assignee")}<select class="inp" name="assignee_person_id" required disabled>
            <option value="">${trUI("Loading teammates…")}</option></select></label>
        <p class="sm t2">${trUI("You may lose access to this task after the transfer.")}</p>
        <div class="row wrap">
            <button class="btn pri sm" data-tk="assign" disabled>${trUI("Confirm transfer")}</button>
            <button type="button" class="btn sm" data-tk="cancel">${trUI("Cancel")}</button>
        </div>
    </form>`;
}

function _statusOptions(current) {
    return [...NON_TERMINAL, "done"].map(status =>
        `<option value="${status}"${current == status ? " selected" : ""}>${STATUS_LABELS[status]}</option>`).join("");
}

function _blockPanel(blockers, editable) {
    if (!blockers.length) return "";
    return `<div class="tk-block-panel">
        <div class="up">${trUI("Blocked on")} · ${blockers.length}</div>
        ${blockers.map(({task, reason}) => `<div class="row">
            <span class="grow sm"><b class="mono">${states.esc(task.task_ref)}</b> ${states.esc(task.title)}
                <span class="tk-text t2">${states.esc(reason)}</span></span>
            ${editable ? `<button class="btn sm" data-tk="unblock" data-blocker="${states.esc(task.task_ref)}">${trUI("Unblock")}</button>` : ""}
        </div>`).join("")}
        ${editable && blockers.length == 1 ? `<form id="tk-next" class="tk-form" hidden>
            <label class="tw-field">${trUI("Next status")}<select class="inp" required name="next_status">
                <option value="">${trUI("Choose a status")}</option>${_statusOptions()}</select></label>
            <div class="row wrap">
                <button class="btn sm pri">${trUI("Unblock and update")}</button>
                <button class="btn sm" type="button" data-tk="cancel-unblock">${trUI("Cancel")}</button>
            </div>
        </form>` : ""}
    </div>`;
}

function _renderDetail(drawer, detail, caps, {view, close, refresh, active}) {
    const {task, watching, watchers=[], subtasks=[]} = detail, ref = task.task_ref;
    const editable = caps.includes("task.edit"), assignable = caps.includes("task.assign");
    const blockers = (detail.blockers || []).filter(blocker => !blocker.resolved_at);
    const fact = (label, value) => `<div><dt class="xs t3">${label}</dt><dd>${states.esc(value)}</dd></div>`;
    drawer.innerHTML = `
        <div class="tk-drawer-head">
            <div class="grow">
                <div class="mono tk-ref">${states.esc(ref)}</div>
                <h2>${states.esc(task.title)}</h2>
            </div>
            <button class="btn sm" data-tk="close">${trUI("Close drawer")}</button>
        </div>
        <div id="tk-editor" hidden></div>
        <div id="tk-main">
            <dl class="tk-facts sm">
                ${fact(trUI("Assignee"), task.assignee_name || (task.assignee_person_id ? trUI("Unknown") : trUI("Unassigned")))}
                ${fact(trUI("Reporter"), task.created_by_name || trUI("Unknown"))}
                ${fact(trUI("Priority"), _priorityLabel(task.priority))}
                ${fact(trUI("Due date"), task.due_date || trUI("Not set"))}
                ${task.project ? fact(trUI("Project"), task.project) : ""}
                ${task.estimate_minutes != null ? fact(trUI("Estimate (minutes)"), task.estimate_minutes) : ""}
            </dl>
            <details class="xs t2"><summary>${trUI("Dates")}</summary>
                <div>${trUI("Created")} · ${timestamp(task.created_at)}</div>
                <div>${trUI("Last updated")} · ${timestamp(task.updated_at)}</div>
            </details>
            <div class="tk-drawer-actions">
                <label class="tw-field grow">${trUI("Status")}<select class="inp" aria-label="${trUI("Status")}" aria-describedby="tk-status-hint"
                    data-tk="status" ${editable && !blockers.length ? "" : "disabled"}>
                    ${task.status == "blocked" ? `<option value="blocked" selected disabled>${trUI("Blocked")}</option>` : ""}
                    ${_statusOptions(task.status)}
                </select></label>
                ${editable ? `<button class="btn sm" data-tk="edit">${trUI("Edit")}</button>` : ""}
                ${assignable ? `<button class="btn sm" data-tk="reassign">${trUI("Reassign")}</button>` : ""}
            </div>
            <p id="tk-status-hint" class="xs t2">${blockers.length ? trUI("Clear all blockers before changing status.") :
                task.status == "blocked" ? trUI("Choose the next status to continue.") :
                trUI("Done completes the task. Change its status to reopen it.")}</p>
            ${_blockPanel(blockers, editable)}
            <div class="tk-drawer-actions">
                <button class="btn pri sm" data-tk="timer">${trUI("Start timer")}</button>
                <button class="btn sm" data-tk="comment-btn">${trUI("Comment")}</button>
                <button class="btn sm" data-tk="watch">${watching ? trUI("Unwatch") : trUI("Watch")}</button>
                ${caps.includes("task.create") ? `<button class="btn sm" data-tk="subtask-toggle">${trUI("+ Subtask")}</button>` : ""}
            </div>
            ${editable ? `<details class="sm t2"><summary>${trUI("Block this task on another")}</summary>
                <form class="tk-form" id="tk-block-form">
                    <label class="tw-field">${trUI("Blocking task ID")}<input required class="inp" name="blocker" id="tk-blocker" placeholder="${trUI("TASK- that blocks this one")}"></label>
                    <label class="tw-field">${trUI("Reason")}<input required class="inp" name="reason" id="tk-block-reason"></label>
                    <button class="btn sm" data-tk="block">${trUI("Block")}</button>
                </form></details>` : ""}
            ${task.description ? `<p class="tk-text t2 sm">${states.esc(task.description)}</p>` : ""}
            <details class="tk-drawer-section sm"><summary>${trUI("Time on this task —")} <span class="mono">${locale.formatDuration(detail.logged_seconds)}</span></summary>
                ${_timeLog(detail.time_log)}
            </details>
            <details class="tk-drawer-section sm" id="tk-subtasks"><summary>${trUI("Subtasks")} · ${subtasks.length}</summary>
                ${subtasks.map(sub => `<div class="row"><span class="mono sm">${states.esc(sub.task_ref)}</span>
                    <span class="grow sm">${states.esc(sub.title)}</span>
                    <span class="tk-status-chip s-${states.esc(sub.status)} sm">${states.esc(STATUS_LABELS[sub.status] || sub.status)}</span></div>`).join("")}
                ${caps.includes("task.create") ? `<form class="row wrap" id="tk-subtask-form">
                    <label class="tw-field grow">${trUI("Subtask title")}<input required class="inp" id="tk-subtask-title"></label>
                    <button class="btn sm" data-tk="subtask-add">${trUI("Add")}</button>
                </form>` : !subtasks.length ? trUI("No subtasks yet.") : ""}
            </details>
            <details class="tk-drawer-section sm"><summary>${trUI("Watchers")} · ${watchers.length}</summary>
                <p>${watchers.map(watcher => states.esc(watcher.display_name || trUI("Unknown"))).join(" · ") || trUI("No watchers.")}</p>
            </details>
            <div class="tk-drawer-section tk-activity">
                <div class="row wrap"><h3>${trUI("Activity")}</h3>
                    ${detail.comments?.length ? `<label class="push sm"><input type="checkbox"> ${trUI("Comments only")}</label>` : ""}
                </div>
                <form class="row wrap" id="tk-comment-form">
                    <label class="tw-field grow">${trUI("Comment")}<input required class="inp" id="tk-comment" placeholder="${trUI("Add a comment")}"></label>
                    <button class="btn sm" data-tk="comment-send">${trUI("Send")}</button>
                </form>
                ${taskActivity(detail, STATUS_LABELS, _priorityLabel)}
            </div>
            ${caps.includes("task.delete") ? `<div class="tk-drawer-section"><button class="btn danger sm" data-tk="delete">${trUI("Delete")}</button></div>` : ""}
        </div>
    `;

    const action = name => drawer.querySelector(`[data-tk="${name}"]`);
    const on = (name, handler) => action(name)?.addEventListener("click", handler);
    const submit = (form, handler) => form?.addEventListener("submit", event => {
        event.preventDefault();
        handler(form);
    });
    let busy = false;
    async function save(op, params, options={}) {
        if (busy || !active()) return;
        busy = true;
        const content = drawer.querySelector("#tk-editor").hidden ? drawer.querySelector("#tk-main") : drawer.querySelector("#tk-editor");
        content.inert = true;
        try {
            if (!await _rest(op, params)) return;
            if (options.message) states.toast({message: options.message});
            await refresh(options);
        } finally {
            content.inert = false;
            busy = false;
        }
    }

    on("close", close);
    on("timer", () => _bindTimer(ref));
    on("comment-btn", () => drawer.querySelector("#tk-comment").focus());
    on("watch", () => save("watch", {task_ref: ref, watch: !watching},
        {dismiss: watching && view.filter?.view == "watching", focus: '[data-tk="watch"]'}));
    on("subtask-toggle", () => {
        drawer.querySelector("#tk-subtasks").open = true;
        drawer.querySelector("#tk-subtask-title").focus();
    });
    on("delete", async () => {
        if (await states.confirmDestructive({title: trUI`Delete ${ref}?`,
            body: trUI("This deletes the task, its comments, activity, watchers and links.")}))
            await save("delete", {task_ref: ref}, {dismiss: true});
    });
    submit(drawer.querySelector("#tk-comment-form"), () => {
        const body = drawer.querySelector("#tk-comment").value.trim();
        if (body) save("comment", {task_ref: ref, body}, {focus: "#tk-comment"});
    });
    submit(drawer.querySelector("#tk-subtask-form"), () => {
        const title = drawer.querySelector("#tk-subtask-title").value.trim();
        if (title) save("subtask", {parent_task_ref: ref, title}, {message: trUI("Subtask added."), focus: "#tk-subtasks summary"});
    });

    function editor(opener, html) {
        const panel = drawer.querySelector("#tk-editor"), main = drawer.querySelector("#tk-main");
        main.hidden = true;
        panel.innerHTML = html;
        panel.hidden = false;
        on("cancel", () => {
            if (busy) return;
            panel.replaceChildren();
            panel.hidden = true;
            main.hidden = false;
            action(opener).focus();
        });
        return panel.querySelector("form");
    }

    on("edit", () => {
        const form = editor("edit", _editTask(task));
        const initial = new FormData(form);
        form.elements.title.focus();
        submit(form, () => {
            if (!form.elements.title.value.trim()) {
                states.toast({message: trUI("A task needs a title.")});
                return form.elements.title.focus();
            }
            // Write only changed fields so an edit never sends stale copies of other values.
            const changes = {};
            for (const [name, value] of new FormData(form)) {
                if (value == initial.get(name)) continue;
                changes[name] = name == "estimate_minutes" && value ? Number(value) : value.trim() || null;
            }
            if (!Object.keys(changes).length) return action("cancel").click();
            save("update", {task_ref: ref, changes}, {message: trUI("Task updated."), focus: '[data-tk="edit"]'});
        });
    });
    on("reassign", async () => {
        const form = editor("reassign", _transferTask());
        const select = form.elements.assignee_person_id;
        action("cancel").focus();
        const response = await _rest("assignees", {task_ref: ref});
        if (!form.isConnected || !active()) return;
        const people = response?.assignees?.filter(person => person.person_id != task.assignee_person_id);
        if (!people?.length) {
            select.options[0].text = people ? trUI("No eligible teammates") : trUI("Team unavailable");
            return;
        }
        select.options[0].text = trUI("Select");
        for (const person of people) select.add(new Option(person.display_name, person.person_id));
        select.disabled = action("assign").disabled = false;
        select.focus();
        submit(form, () => {
            const name = select.selectedOptions[0].text;
            save("assign", {task_ref: ref, assignee_person_id: select.value},
                {message: trUI`${ref} assigned to ${name}.`, transferred: true, focus: '[data-tk="reassign"]'});
        });
    });

    action("status").onchange = async event => {
        const status = event.target.value;
        await save("update", {task_ref: ref, changes: {status}},
            {message: `${ref} → ${STATUS_LABELS[status]}.`, focus: '[data-tk="status"]'});
        if (active()) event.target.value = task.status;
    };
    submit(drawer.querySelector("#tk-block-form"), form => {
        const blocker = form.elements.blocker.value.trim().toUpperCase(), reason = form.elements.reason.value.trim();
        if (!blocker || !reason) return states.toast({message: trUI("The blocker's TASK-id and a reason are both required.")});
        save("block", {blocker_task_ref: blocker, blocked_task_ref: ref, reason}, {focus: '[data-tk="unblock"]'});
    });
    const next = drawer.querySelector("#tk-next");
    for (const button of drawer.querySelectorAll('[data-tk="unblock"]')) button.onclick = () => {
        if (!next) return save("unblock", {blocker_task_ref: button.dataset.blocker, blocked_task_ref: ref},
            {focus: '[data-tk="unblock"]'});
        next.hidden = false;
        next.elements.next_status.focus();
    };
    on("cancel-unblock", () => {next.hidden = true; action("unblock").focus();});
    submit(next, form => save("unblock", {blocker_task_ref: action("unblock").dataset.blocker,
        blocked_task_ref: ref, next_status: form.elements.next_status.value}, {focus: '[data-tk="status"]'}));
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

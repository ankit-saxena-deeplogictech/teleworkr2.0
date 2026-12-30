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

import {localDate} from "../timezone.mjs";
import {shortDate} from "../displaydate.mjs";
import {trUI, statusLabel} from "../messages.mjs";
import {locale} from "../locale.mjs";
import {bindTaskFiles} from "./taskfiles.mjs";
import {taskActivity, timestamp} from "./taskactivity.mjs";
import {commentDraft} from "./taskcomments.mjs";
import {taskDue} from "../taskdue.mjs";
import {apiman, postPrivate} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {taskRow} from "../../components/task-row/task-row.mjs";
import {board, bindBoard} from "./taskboard.mjs";
import {bindSavedViews} from "./taskviews.mjs";
import {renderProjects} from "./taskprojects.mjs";
import {draftAssignees, taskSubmitter} from "./taskcreate.mjs";
import {initialQuery, listRequest, controls, bindControls, refreshChoices, pager} from "./taskfilters.mjs";

const API_TASKS = "tasks", API_CLOCK = "clock";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

const STATUS_LABELS = {all: trUI("All"), to_do: trUI("To do"), in_progress: trUI("In progress"),
    in_review: trUI("In review"), blocked: trUI("Blocked"), done: trUI("Done")};
const NON_TERMINAL = ["to_do", "in_progress", "in_review"];

const _priorityLabel = taskRow.priorityLabel;
const _priorityOptions = selected => Object.entries(taskRow.priorities).map(([value, label]) =>
    `<option value="${value}"${selected == value ? " selected" : ""}>${label}</option>`).join("");

let state = null;

export async function render(root, item) {
    state = {root, ...initialQuery(item), detail: item?.type == "task" ? item.id : null};
    await _view(item);
}

async function _view(item, firstPage) {
    const view = state, {root} = view;
    root.innerHTML = `<div class="page tk">
        ${controls(view, STATUS_LABELS)}
        <form class="tk-create" id="tk-create" hidden>
            <label class="tw-field grow">${trUI("Task title")}<input required class="inp" id="tk-c-title" placeholder="${trUI("What needs doing?")}"></label>
            <label class="tw-field">${trUI("Project")}<select data-optional class="inp" id="tk-c-project"></select></label>
            <label class="tw-field">${trUI("Due date")}<input data-optional class="inp" id="tk-c-due" type="date"></label>
            <label class="tw-field">${trUI("Assignee")}<select class="inp" id="tk-c-assignee" aria-describedby="tk-c-note" disabled></select></label>
            <button class="btn" type="button" data-tk="retry-team" hidden>${trUI("Retry")}</button>
            <button class="btn" type="button" data-tk="more" aria-expanded="false" aria-controls="tk-more">${trUI("More")}</button>
            <button class="btn pri" data-tk="create">${trUI("Create")}</button>
            <div id="tk-c-note" class="sm" style="width:100%" role="status" hidden></div>
            <div id="tk-more" class="row wrap" hidden>
                <label class="tw-field">${trUI("Priority")}<select class="inp" id="tk-c-priority">${_priorityOptions("medium")}</select></label>
                <label class="tw-field grow">${trUI("Description")}<textarea data-optional class="inp" id="tk-c-description" rows="2"></textarea></label>
            </div>
        </form>
        <div class="tk-grid">
            <div class="tk-col" id="tk-list">${states.loading({rows: 5})}</div>
            <div class="tk-drawer" id="tk-drawer" style="display:none"></div>
        </div>
    </div>`;
    const drawer = root.querySelector("#tk-drawer");
    bindControls(view, () => {
        _closeDetail(drawer);
        _loadList(root);
    });
    bindSavedViews(view, fields => postPrivate(`${APP_CONSTANTS.API_PATH}/taskviews`, {..._me(), ...fields}), page => {
        Object.assign(view, initialQuery({type: "filters", ...page.query}), {detail: null});
        _view(null, page);
    });
    root.querySelector('[data-tk="projects"]').onclick = async event => {
        const opener = event.currentTarget;
        opener.disabled = true;
        const data = await _rest("projects");
        opener.disabled = false;
        if (!data || !opener.isConnected) return;
        view.detail = null;
        renderProjects(root.querySelector(".tk"), data, {
            save: fields => _rest("project", fields),
            close: () => _view(),
            showTasks: filters => render(root, {type: "filters", filters})
        });
    };
    const form = root.querySelector("#tk-create");
    _bindCreation(form, view);
    const {shell} = await import("../shell.mjs");
    if (!form.isConnected) return;
    const create = root.querySelector('[data-tk="create-toggle"]');
    create.hidden = !shell.projection?.capabilities?.includes("task.create");
    view.edit = shell.projection?.capabilities?.includes("task.edit");
    await _loadList(root, !!firstPage, firstPage);
    if (!drawer.isConnected) return;
    if (item?.type == "draft" && !create.hidden) {
        create.click();
        form.querySelector("#tk-c-title").value = item.label;
    }
    if (view.detail) await _openDetail(root, view.detail, view);
}

async function _loadList(root, paging=false, firstPage) {
    const list = root.querySelector("#tk-list");
    if (!list) return;
    const view = state, request = view.listRequest = Symbol();
    const params = listRequest(view);
    if (!list.querySelector(".tk-row, .tk-board")) list.innerHTML = states.loading({rows: 5});
    list.setAttribute("aria-busy", "true");
    const response = firstPage || await _request(API_TASKS, "list", params);
    if (!list.isConnected || view.listRequest !== request) return;
    list.removeAttribute("aria-busy");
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
    // A deletion, status change or transfer can empty the last page.
    if (view.page > 1 && !response.rows.length) {
        view.page = Math.max(1, Math.ceil(response.total / response.page_size));
        return _loadList(root, true);
    }
    view.options = response.options;
    refreshChoices(view, response.options, () => {
        _closeDetail(root.querySelector("#tk-drawer"));
        view.page = 1;
        _loadList(root);
    });
    const nav = pager(response), asBoard = view.layout == "board";
    const rowContext = {loggedSeconds: response.logged_seconds, today: localDate()};
    const scroll = list.querySelector(".tk-board")?.scrollLeft;
    list.innerHTML = nav + (asBoard && response.rows.length ? board(response.rows, STATUS_LABELS, view.edit) : response.rows.length ?
        response.rows.map(row => taskRow.render(row, rowContext)).join("") :
        `<div class="tr-empty">${Object.keys(params.filters).length ?
            trUI("No tasks match these filters.") : trUI("No tasks yet")}</div>`) +
        (response.total > response.page_size ? nav : "");
    for (const button of list.querySelectorAll("[data-page]")) button.onclick = () => {
        if (list.hasAttribute("aria-busy")) return;
        _closeDetail(root.querySelector("#tk-drawer"));
        view.page += Number(button.dataset.page);
        _loadList(root, true);
    };
    if (paging) {
        list.querySelector(".tk-pager").focus();
        list.scrollIntoView({block: "start"});
    }
    if (!asBoard) return taskRow.wire(list, {open: ref => _openDetail(root, ref), timer: ref => _bindTimer(ref)});
    if (scroll && !paging && response.rows.length) list.querySelector(".tk-board").scrollLeft = scroll;
    bindBoard(list, {
        edit: view.edit,
        open: (ref, action) => _openDetail(root, ref, view, action == "block" ? {focus: "#tk-blocker"} :
            action == "unblock" ? {focus: '[data-tk="unblock"], [data-tk="status"]:enabled'} : {}),
        update: async (ref, status) => {
            _closeDetail(root.querySelector("#tk-drawer"));
            list.setAttribute("aria-busy", "true");
            const changed = await _rest("update", {task_ref: ref, changes: {status}});
            if (!list.isConnected || view.listRequest !== request) return;
            if (changed) states.toast({message: `${ref} → ${STATUS_LABELS[status]}.`});
            // Refresh on a rejected move too. A handover or new blocker may
            // have changed this card's visibility or available actions.
            await _loadList(root);
            if (!list.isConnected || view.layout != "board" || list.hasAttribute("aria-busy")) return;
            (list.querySelector(`[data-card="${CSS.escape(ref)}"] [data-move]`) || list.querySelector(".tk-pager"))?.focus();
        }
    });
}

function _bindCreation(form, view) {
    const submit = taskSubmitter(request => form.isConnected ?
        postPrivate(`${APP_CONSTANTS.API_PATH}/v1/tasks`, {..._me(), ...request}) : null);
    const find = id => form.querySelector("#tk-c-" + id);
    const toggle = view.root.querySelector('[data-tk="create-toggle"]');
    const more = form.querySelector('[data-tk="more"]');
    const project = find("project"), assignee = find("assignee"), title = find("title");
    const button = form.querySelector('[data-tk="create"]');
    const retry = form.querySelector('[data-tk="retry-team"]');
    const note = find("note");
    const explain = (message="") => {
        note.hidden = !message;
        note.textContent = message;
    };
    let pending, preferred = "";
    const loadTeam = async () => {
        const request = pending = Symbol();
        const group = view.options?.managed.find(p => p.active && p.id == project.value);
        explain();
        retry.hidden = true;
        assignee.disabled = true;
        button.disabled = true;
        if (project.value && !group) {
            assignee.removeAttribute("aria-busy");
            assignee.replaceChildren(new Option(trUI("Unavailable")));
            explain(trUI("Choose an available project."));
            return;
        }
        if (!preferred || assignee.value !== preferred)
            assignee.replaceChildren(new Option(trUI("Loading teammates…")));
        assignee.setAttribute("aria-busy", "true");
        const response = await _request(API_TASKS, "assignees", group ? {project_id: group.id} : {});
        if (!form.isConnected || pending !== request) return;
        assignee.removeAttribute("aria-busy");
        if (!response?.result) {
            const self = !preferred && (!group || group.member);
            assignee.replaceChildren(new Option(self ? trUI("Me · team unavailable") : trUI("Team unavailable"), ""));
            explain(response?.reason || trUI("The service did not respond."));
            button.disabled = !self;
            retry.hidden = false;
            return;
        }
        const {options, index} = draftAssignees(group, response.assignees, preferred);
        assignee.replaceChildren(...options.map(({id, label}) => new Option(label, id)));
        if (index < 0) {
            const prompt = new Option(options.length ? trUI("Select") : trUI("No eligible teammates"));
            prompt.disabled = true;
            assignee.prepend(prompt);
            if (preferred) explain(trUI("That assignee is unavailable. Choose a current team member with task access."));
        }
        assignee.selectedIndex = Math.max(index, 0);
        assignee.disabled = !options.length || (!response.assignees.length && index >= 0);
        button.disabled = index < 0;
    };
    assignee.onchange = () => {preferred = assignee.value; button.disabled = false; explain();};
    retry.onclick = loadTeam;
    project.onchange = loadTeam;
    more.onclick = () => {
        const fields = form.querySelector("#tk-more");
        fields.hidden = !fields.hidden;
        more.setAttribute("aria-expanded", !fields.hidden);
    };
    toggle.onclick = () => {
        form.hidden = !form.hidden;
        toggle.setAttribute("aria-expanded", !form.hidden);
        if (form.hidden) return;
        const chosen = project.options.length ? project.value : view.filter.project_id;
        project.replaceChildren(new Option(trUI("Ungrouped"), ""));
        for (const entry of view.options?.managed || []) if (entry.active) {
            project.add(new Option(entry.label, entry.id));
            if (entry.id == chosen) project.value = entry.id;
        }
        if (chosen && !project.value) {
            const unavailable = new Option(trUI("Unavailable project"), chosen);
            unavailable.disabled = true;
            project.add(unavailable);
            project.value = chosen;
        }
        title.focus();
        loadTeam();
    };
    form.onsubmit = async event => {
        event.preventDefault();
        if (button.disabled) return;
        if (!title.value.trim()) {title.focus(); states.toast({message: trUI("A task needs a title.")}); return;}
        const selected = assignee.value, name = assignee.selectedOptions[0].text;
        button.disabled = true;
        toggle.disabled = true;
        form.inert = true;
        const created = await submit({title: title.value.trim(),
            ...(selected ? {assignee_person_id: selected} : {}), project_id: project.value || null,
            description: find("description").value.trim() || null, priority: find("priority").value,
            due_date: find("due").value || null});
        form.inert = false;
        toggle.disabled = false;
        button.disabled = false;
        if (!form.isConnected) return;
        if (!created?.result) return states.toast({message: created?.reason || trUI("The service did not respond."), ms: 8000});
        const ref = created.task.task_ref;
        states.toast({message: selected ? trUI`${ref} assigned to ${name}.` : trUI`${ref} created.`});
        form.reset();
        preferred = "";
        project.replaceChildren();
        assignee.replaceChildren();
        if (more.getAttribute("aria-expanded") == "true") more.click();
        toggle.click();
        await Promise.all([_loadList(view.root), _openDetail(view.root, ref, view)]);
    };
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
    drawer.removeAttribute("role");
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
        if (focus == "#tk-blocker") drawer.querySelector("#tk-blocker")?.closest("details")?.setAttribute("open", "");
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

function _editTask({task, managed=[], can_manage}) {
    const group = can_manage && managed.length ? `<label class="tw-field">${trUI("Project")}
        <select class="inp" name="project_id" data-optional>
            <option value="">${states.esc(task.project || trUI("Ungrouped"))}</option>
            ${managed.filter(p => p.active || p.id == task.project_id).map(p =>
                `<option value="${states.esc(p.id)}" ${p.id == task.project_id ? "selected" : ""}>${states.esc(p.label)}</option>`).join("")}
        </select></label>` : "";
    return `<form class="tk-form">
        <label class="tw-field">${trUI("Task title")}<input required class="inp" name="title" value="${states.esc(task.title)}"></label>
        <label class="tw-field">${trUI("Description")}<textarea data-optional class="inp" name="description" rows="4">${states.esc(task.description)}</textarea></label>
        ${group}
        ${!task.project_id && task.project ? `<label class="tw-field">${trUI("Legacy label")}
            <input data-optional class="inp" name="project" value="${states.esc(task.project)}"></label>` : ""}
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
    const blocks = (detail.blocks || []).filter(link => !link.resolved_at);
    const fact = (label, value) => `<div><dt class="xs t3">${label}</dt><dd>${states.esc(value)}</dd></div>`;
    const due = taskDue(task);
    drawer.innerHTML = `
        <header class="tk-drawer-head">
            <div class="tk-drawer-bar">
                <span class="mono tk-ref">${states.esc(ref)}</span>
                <button type="button" class="tk-close" data-tk="close" aria-label="${trUI("Close drawer")}" title="${trUI("Close drawer")}">
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2">
                        <path d="m6 6 12 12M6 18 18 6"/>
                    </svg>
                </button>
            </div>
            <h2>${states.esc(task.title)}</h2>
        </header>
        <div id="tk-editor" hidden></div>
        <div id="tk-main">
            ${task.description ? `<p class="tk-description tk-text t2">${states.esc(task.description)}</p>` : ""}
            <div class="tk-progress">
                <label class="tw-field"><span>${trUI("Status")}</span><select class="inp" aria-describedby="tk-status-hint"
                    data-tk="status" ${editable && !blockers.length ? "" : "disabled"}>
                    ${task.status == "blocked" ? `<option value="blocked" selected disabled>${trUI("Blocked")}</option>` : ""}
                    ${_statusOptions(task.status)}
                </select></label>
                <dl class="tk-owner">
                    ${fact(trUI("Assignee"), task.assignee_name || (task.assignee_person_id ? trUI("Unknown") : trUI("Unassigned")))}
                </dl>
                <p id="tk-status-hint" class="xs t2">${blockers.length ? trUI("Clear all blockers before changing status.") :
                    task.status == "blocked" ? trUI("Choose the next status to continue.") :
                    trUI("Done completes the task. Change its status to reopen it.")}</p>
                <details class="tk-time"><summary>${trUI("Time on this task —")} <span class="mono">${locale.formatDuration(detail.logged_seconds)}</span></summary>
                    ${_timeLog(detail.time_log)}
                </details>
            </div>
            <div class="tk-drawer-actions">
                <button class="btn pri" data-tk="timer">${trUI("Start timer")}</button>
                <button class="btn" data-tk="comment-btn">${trUI("Comment")}</button>
                <button class="btn" data-tk="actions" aria-expanded="false" aria-controls="tk-actions">
                    ${trUI("Actions")}<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2"><path d="m5 8 5 5 5-5"/></svg>
                </button>
                <div id="tk-actions" role="group" aria-label="${trUI("Actions")}" hidden>
                    ${editable ? `<button data-tk="edit">${trUI("Edit")}</button>` : ""}
                    <button data-tk="watch">${watching ? trUI("Unwatch") : trUI("Watch")}</button>
                    ${assignable ? `<button data-tk="reassign">${trUI("Reassign")}</button>` : ""}
                    ${caps.includes("task.create") ? `<button data-tk="subtask-toggle">${trUI("Add subtask")}</button>` : ""}
                </div>
            </div>
            ${_blockPanel(blockers, editable)}
            ${blocks.length ? `<div class="tk-block-panel">
                <div class="up">${trUI("Blocking")} · ${blocks.length}</div>
                ${blocks.map(({task}) => `<div class="row">
                    <span class="grow sm"><b class="mono">${states.esc(task.task_ref)}</b> ${states.esc(task.title)}</span>
                    <button class="btn sm" data-blocked-task="${states.esc(task.task_ref)}">${trUI("Open")}</button>
                </div>`).join("")}
            </div>` : ""}
            <dl class="tk-facts">
                ${fact(trUI("Due date"), due.date || due.label)}
                ${fact(trUI("Priority"), _priorityLabel(task.priority))}
                ${task.project_name || task.project ? fact(trUI("Project"), task.project_name || task.project) : ""}
                ${fact(trUI("Reporter"), task.created_by_name || trUI("Unknown"))}
                ${task.estimate_minutes != null ? fact(trUI("Estimate (minutes)"), task.estimate_minutes) : ""}
            </dl>
            <details class="tk-drawer-section t2"><summary>${trUI("Dates")}</summary>
                <div>${trUI("Created")} · ${timestamp(task.created_at)}</div>
                <div>${trUI("Last updated")} · ${timestamp(task.updated_at)}</div>
            </details>
            ${editable ? `<details class="sm t2"><summary>${trUI("Block this task on another")}</summary>
                <form class="tk-form" id="tk-block-form">
                    <label class="tw-field">${trUI("Blocking task ID")}<input required class="inp" name="blocker" id="tk-blocker" placeholder="${trUI("TASK- that blocks this one")}"></label>
                    <label class="tw-field">${trUI("Reason")}<input required class="inp" name="reason" id="tk-block-reason"></label>
                    <button class="btn sm" data-tk="block">${trUI("Block")}</button>
                </form></details>` : ""}
            <div class="tk-drawer-section" id="tk-files"></div>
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
                    <button type="button" data-tk="comment-discard" hidden>${trUI("Discard draft")}</button>
                </form>
                ${taskActivity(detail, STATUS_LABELS, _priorityLabel)}
            </div>
            ${caps.includes("task.delete") ? `<div class="tk-drawer-section">${blocks.length ?
                `<p class="sm t2">${trUI("Resolve the tasks this one blocks before deleting it.")}</p>` :
                `<button class="btn danger sm" data-tk="delete">${trUI("Delete")}</button>`}</div>` : ""}
        </div>
    `;

    bindTaskFiles(drawer.querySelector("#tk-files"), {task, caps, refresh, active});
    const action = name => drawer.querySelector(`[data-tk="${name}"]`);
    const on = (name, handler) => action(name)?.addEventListener("click", handler);
    const submit = (form, handler) => form?.addEventListener("submit", event => {
        event.preventDefault();
        handler(form);
    });
    const draft = commentDraft(drawer.closest("#workspace-app"), _me(), ref);
    let busy = false;
    async function save(op, params, options={}) {
        if (busy || !active()) return;
        busy = true;
        const content = drawer.querySelector("#tk-editor").hidden ? drawer.querySelector("#tk-main") : drawer.querySelector("#tk-editor");
        content.inert = true;
        try {
            const result = op == "comment" ? await draft.send(body => _rest(op, {...params, body})) : await _rest(op, params);
            if (!result) return;
            if (op == "delete") draft.text = "";
            if (options.message) states.toast({message: options.message});
            await refresh(options);
        } finally {
            content.inert = false;
            busy = false;
        }
    }

    on("close", close);
    on("timer", () => _bindTimer(ref));
    // An inline disclosure keeps actions in the tab order even in very short drawers.
    const trigger = action("actions"), secondary = drawer.querySelector("#tk-actions");
    const expandActions = open => {
        secondary.hidden = !open;
        trigger.setAttribute("aria-expanded", String(open));
    };
    on("actions", () => expandActions(secondary.hidden));
    trigger.parentElement.addEventListener("keydown", event => {
        if (event.key !== "Escape" || secondary.hidden) return;
        event.preventDefault();
        expandActions(false);
        trigger.focus();
    });
    trigger.parentElement.addEventListener("focusout", event => {
        if (event.relatedTarget && event.relatedTarget !== trigger && !secondary.contains(event.relatedTarget))
            expandActions(false);
    });
    secondary.addEventListener("click", event => {
        if (event.target.closest("button")) expandActions(false);
    }, true);
    on("watch", () => save("watch", {task_ref: ref, watch: !watching},
        {dismiss: watching && view.filter?.view == "watching", focus: '[data-tk="actions"]',
            message: watching ? trUI("Stopped watching") : trUI("Watching")}));
    on("subtask-toggle", () => {
        drawer.querySelector("#tk-subtasks").open = true;
        drawer.querySelector("#tk-subtask-title").focus();
    });
    for (const button of drawer.querySelectorAll("[data-blocked-task]"))
        button.onclick = () => _openDetail(view.root, button.dataset.blockedTask, view);
    on("delete", async () => {
        if (await states.confirmDestructive({title: trUI`Delete ${ref}?`,
            body: trUI("This deletes the task, its comments, activity, watchers and links.")}))
            await save("delete", {task_ref: ref}, {dismiss: true});
    });
    const comment = drawer.querySelector("#tk-comment");
    on("comment-btn", () => {
        comment.focus({preventScroll: true});
        comment.scrollIntoView({block: "center", inline: "nearest"});
    });
    comment.value = draft.text;
    const discard = action("comment-discard");
    discard.hidden = !comment.value;
    comment.oninput = () => {
        draft.text = comment.value;
        discard.hidden = !comment.value;
    };
    on("comment-discard", async () => {
        if (!await states.confirmDestructive({title: trUI("Discard this draft?"),
            body: `${ref} · ${task.title}`, confirmLabel: trUI("Discard draft")}) || !active()) return;
        comment.value = draft.text = "";
        discard.hidden = true;
        comment.focus();
    });
    // Reopening during a send must not offer to submit the same text twice.
    if (draft.pending) {
        comment.form.inert = true;
        draft.pending.then(saved => {
            if (!active()) return;
            comment.form.inert = false;
            if (saved) refresh();
        });
    }
    submit(comment.form, () => save("comment", {task_ref: ref}, {focus: "#tk-comment"}));
    submit(drawer.querySelector("#tk-subtask-form"), () => {
        const title = drawer.querySelector("#tk-subtask-title").value.trim();
        if (title) save("subtask", {parent_task_ref: ref, title}, {message: trUI("Subtask added."), focus: "#tk-subtasks summary"});
    });

    function editor(html) {
        const panel = drawer.querySelector("#tk-editor"), main = drawer.querySelector("#tk-main");
        main.hidden = true;
        panel.innerHTML = html;
        panel.hidden = false;
        on("cancel", () => {
            if (busy) return;
            panel.replaceChildren();
            panel.hidden = true;
            main.hidden = false;
            trigger.focus();
        });
        return panel.querySelector("form");
    }

    on("edit", () => {
        const form = editor(_editTask(detail));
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
            save("update", {task_ref: ref, changes}, {message: trUI("Task updated."), focus: '[data-tk="actions"]'});
        });
    });
    on("reassign", async () => {
        const form = editor(_transferTask());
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
                {message: trUI`${ref} assigned to ${name}.`, transferred: true, focus: '[data-tk="actions"]'});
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
        <span class="t3 xs">${shortDate(entry.started_at ? localDate(entry.started_at) : entry.entry_date)} ${entry.started_at ? locale.formatTime(entry.started_at) : ""}</span>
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

/** D1 list controls. All changes share one query, including Day and Project links.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";
import {taskRow} from "../../components/task-row/task-row.mjs";

const {esc} = states;
const views = {all: trUI("All accessible"), assigned: trUI("Assigned to me"),
    created: trUI("Created by me"), watching: trUI("Watching")};
const sorts = {created: trUI("Created"), updated: trUI("Updated"), priority: trUI("Priority"), due_date: trUI("Due date")};
const labels = {priority: trUI("Priority"), assignee_person_id: trUI("Assignee"), created_by: trUI("Reporter"),
    due_date: trUI("Due date"), overdue: trUI("Overdue"), unfinished: trUI("Unfinished")};

export const initialQuery = item => ({
    filter: {view: "all", status: "all", q: "", ...(item?.type == "filters" ? item.filters : {})},
    sort: item?.sort || "created", direction: item?.direction || "desc", page: 1
});

export function listRequest({filter, sort, direction, page}) {
    const filters = Object.fromEntries(Object.entries(filter).filter(([key, value]) =>
        value && !(["view", "status"].includes(key) && value == "all")));
    return {filters, sort, direction, page, options: true};
}

const option = (value, label, chosen) =>
    `<option value="${esc(value)}"${chosen === value ? " selected" : ""}>${esc(label)}</option>`;
const choices = (items, selected) => Object.entries(items).map(([key, label]) => option(key, label, selected)).join("");
const chips = (key, group, values, selected) =>
    `<div class="tk-chips" role="group" aria-label="${group}">${Object.entries(values).map(([value, label]) =>
        `<button class="tk-chip" data-${key}="${value}" aria-pressed="${value == selected}">${label}</button>`).join("")}</div>`;

export function controls(view, statuses) {
    const {filter, sort, direction} = view;
    return `<div class="row wrap tk-top">
        ${chips("view", trUI("View"), views, filter.view)}
        <div class="row tk-tools">
            <button class="btn" data-tk="saved" aria-expanded="false" aria-controls="tk-saved">${trUI("Saved views")}</button>
            <button class="btn" data-tk="projects">${trUI("Projects")}</button>
            <button class="btn pri" data-tk="create-toggle" aria-expanded="false" aria-controls="tk-create" hidden>${trUI("+ New task")}</button>
        </div>
    </div>
    <section id="tk-saved" aria-label="${trUI("Saved views")}" hidden></section>
    <div class="tk-head">
        <form class="tk-search" role="search">
            <input class="inp" id="tk-q" type="search" maxlength="200" aria-label="${trUI("Search tasks")}"
                placeholder="${trUI("Task ID, title or description")}" value="${esc(filter.q)}">
            <button class="btn">${trUI("Search")}</button>
        </form>
        <select class="inp" id="tk-project" aria-label="${trUI("Project")}"><option>${trUI("All projects")}</option></select>
        <button class="btn" data-tk="filters" aria-expanded="false" aria-controls="tk-filters">${trUI("Filters")}</button>
    </div>
    <div id="tk-filters" class="tk-filters" hidden>
        ${["assignee_person_id", "created_by", "priority"].map(key => `<label class="tw-field">${labels[key]}
            <select class="inp" data-field="${key}"></select></label>`).join("")}
        <label class="tw-field">${labels.due_date}<input class="inp" type="date" data-field="due_date" value="${esc(filter.due_date)}"></label>
        ${["unfinished", "overdue"].map(key => `<label class="row sm"><input type="checkbox" data-field="${key}" ${filter[key] ? "checked" : ""}>
            ${key == "overdue" ? trUI("Overdue (excludes Blocked and Done)") : labels[key]}</label>`).join("")}
    </div>
    <div class="tk-chips" id="tk-active" hidden></div>
    <div class="row wrap tk-bar">
        ${chips("status", trUI("Status"), statuses, filter.status)}
        <div class="row tk-tools">
            ${chips("layout", trUI("Layout"), {list: trUI("List"), board: trUI("Board")}, view.layout || "list")}
            <select class="inp" id="tk-sort" aria-label="${trUI("Sort by")}">${choices(sorts, sort)}</select>
            <select class="inp" id="tk-direction" aria-label="${trUI("Sort direction")}">
                ${choices({desc: trUI("Descending"), asc: trUI("Ascending")}, direction)}
            </select>
        </div>
    </div>`;
}

export function bindControls(view, run) {
    const {root, filter} = view;
    const search = root.querySelector("#tk-q");
    const apply = () => {
        filter.q = search.value.trim();
        view.page = 1;
        run();
    };
    search.form.onsubmit = event => {event.preventDefault(); apply();};
    search.oninput = () => {if (!search.value && filter.q) apply();};
    for (const key of ["view", "status"]) for (const chip of root.querySelectorAll(`.tk-chip[data-${key}]`))
        chip.onclick = () => {
            filter[key] = chip.dataset[key];
            for (const option of chip.parentElement.children) option.setAttribute("aria-pressed", option === chip);
            apply();
        };
    for (const button of root.querySelectorAll("[data-layout]")) button.onclick = () => {
        if (view.layout == button.dataset.layout) return;
        view.layout = button.dataset.layout;
        for (const option of button.parentElement.children) option.setAttribute("aria-pressed", option === button);
        run();
    };
    const toggle = root.querySelector('[data-tk="filters"]'), panel = root.querySelector("#tk-filters");
    toggle.onclick = () => {
        panel.hidden = !panel.hidden;
        toggle.setAttribute("aria-expanded", !panel.hidden);
    };
    root.querySelector("#tk-project").onchange = event => {
        const selected = event.target.selectedOptions[0];
        delete filter.project_id; delete filter.project; delete filter.ungrouped;
        if (selected.value) filter[selected.dataset.kind] = selected.dataset.kind == "ungrouped" || selected.value;
        apply();
    };
    for (const field of panel.querySelectorAll("[data-field]")) field.onchange = () => {
        filter[field.dataset.field] = field.type == "checkbox" ? field.checked : field.value;
        if (field.dataset.field == "due_date" && field.value) {
            filter.overdue = false;
            panel.querySelector('[data-field="overdue"]').checked = false;
        } else if (field.dataset.field == "overdue" && field.checked) {
            filter.due_date = "";
            panel.querySelector('[data-field="due_date"]').value = "";
        }
        apply();
    };
    for (const key of ["sort", "direction"]) {
        const select = root.querySelector("#tk-" + key);
        select.onchange = () => {view[key] = select.value; apply();};
    }
}

export function refreshChoices({root, filter}, {owners, reporters, projects, managed}, run) {
    const project = root.querySelector("#tk-project");
    project.replaceChildren(new Option(trUI("All projects"), ""));
    const add = (kind, label, value) => {
        const item = new Option(label, value);
        item.dataset.kind = kind;
        project.add(item);
        item.selected = filter[kind] === value || (kind == "ungrouped" && !!filter.ungrouped);
    };
    add("ungrouped", trUI("Ungrouped"), "none");
    for (const {id, label, active} of managed) add("project_id", active ? label : label + " · " + trUI("Inactive"), id);
    for (const {id, label} of projects) add("project", label + " · " + trUI("Legacy label"), id);
    if (project.selectedIndex < 0) project.selectedIndex = 0;
    const active = root.querySelector("#tk-active");
    active.replaceChildren();
    function remove(key, label) {
        const button = document.createElement("button");
        button.className = "tk-chip";
        button.textContent = label + " ×";
        button.setAttribute("aria-label", trUI`Remove ${label}`);
        button.onclick = () => {
            delete filter[key];
            const field = root.querySelector(`[data-field="${key}"]`);
            if (field) {
                if (field.type == "checkbox") field.checked = false;
                else field.value = "";
            }
            root.querySelector('[data-tk="filters"]').focus();
            run();
        };
        active.append(button);
    }
    for (const key of ["project_id", "project", "ungrouped"]) if (filter[key])
        remove(key, project.selectedIndex ? project.selectedOptions[0].text : trUI("Unavailable project"));
    const fields = {assignee_person_id: owners, created_by: reporters,
        priority: Object.entries(taskRow.priorities).map(([id, label]) => ({id, label}))};
    for (const [key, values] of Object.entries(fields)) {
        const select = root.querySelector(`[data-field="${key}"]`);
        select.replaceChildren(new Option(trUI("All"), ""));
        for (const {id, label} of values) select.add(new Option(label, id));
        select.value = filter[key] || "";
        if (filter[key]) remove(key, labels[key] + " · " + (select.selectedOptions[0]?.text || trUI("Unavailable")));
    }
    for (const key of ["due_date", "overdue", "unfinished"]) if (filter[key])
        remove(key, labels[key] + (key == "due_date" ? " · " + filter[key] : ""));
    active.hidden = !active.children.length;
}

export function pager({page, page_size, total, rows}) {
    const start = (page - 1) * page_size, end = start + rows.length;
    return `<div class="row tk-pager" tabindex="-1">
        <span class="grow t2 sm" role="status">${trUI`${total ? start + 1 : 0}–${end} of ${total}`}</span>
        ${total > page_size ? `<button class="btn sm" data-page="-1" ${page <= 1 ? "disabled" : ""}>${trUI("Previous")}</button>
        <button class="btn sm" data-page="1" ${end >= total ? "disabled" : ""}>${trUI("Next")}</button>` : ""}
    </div>`;
}

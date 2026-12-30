/** D1 list controls. All changes share one query, including Day and Project links.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {shortDate} from "../displaydate.mjs";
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
const icon = path => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

export function controls(view, statuses) {
    const {filter, sort, direction, layout="list"} = view;
    const layouts = [["list", trUI("List"), "M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11"],
        ["board", trUI("Board"), "M3 4h18v16H3zM9 4v16m6-16v16"]];
    return `<div class="tk-toolbar">
        <select class="inp" id="tk-view" aria-label="${trUI("View")}">${choices(views, filter.view)}</select>
        <div class="tk-layout" role="group" aria-label="${trUI("Layout")}">
            ${layouts.map(([id, label, path]) => `<button data-layout="${id}" aria-pressed="${layout === id}"
                aria-label="${label}" title="${label}">${icon(path)}<span>${label}</span></button>`).join("")}
        </div>
        <form class="tk-search" role="search">
            <input class="inp" id="tk-q" type="search" maxlength="200" aria-label="${trUI("Search tasks")}"
                placeholder="${trUI("Search tasks")}" value="${esc(filter.q)}">
            <button aria-label="${trUI("Search")}" title="${trUI("Search")}">
                ${icon("M18 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 5 6")}
            </button>
        </form>
        <button class="btn" data-tk="filters" aria-expanded="false" aria-controls="tk-filters">
            ${icon("M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0")}
            ${trUI("Filters")}
        </button>
        <button class="btn pri" data-tk="create-toggle" aria-expanded="false" aria-controls="tk-create" hidden>${trUI("+ New task")}</button>
    </div>
    <section id="tk-filters" class="tk-filters" aria-label="${trUI("Filters")}" hidden>
        <div class="tk-fields">
            <label class="tw-field">${trUI("Project")}<select class="inp" id="tk-project"><option value="">${trUI("All projects")}</option></select></label>
            <label class="tw-field">${trUI("Status")}<select class="inp" data-field="status">${choices(statuses, filter.status)}</select></label>
            ${["assignee_person_id", "created_by", "priority"].map(key => `<label class="tw-field">${labels[key]}
                <select class="inp" data-field="${key}"></select></label>`).join("")}
            <label class="tw-field">${labels.due_date}<input class="inp" type="date" data-field="due_date" value="${esc(filter.due_date)}"></label>
            <label class="tw-field">${trUI("Sort by")}<select class="inp" id="tk-sort">${choices(sorts, sort)}</select></label>
            <label class="tw-field">${trUI("Sort direction")}<select class="inp" id="tk-direction">
                ${choices({desc: trUI("Descending"), asc: trUI("Ascending")}, direction)}
            </select></label>
        </div>
        <div class="row wrap">
            ${["unfinished", "overdue"].map(key => `<label class="row"><input type="checkbox" data-field="${key}" ${filter[key] ? "checked" : ""}>
                ${key == "overdue" ? trUI("Overdue (excludes Blocked and Done)") : labels[key]}</label>`).join("")}
        </div>
        <div class="row wrap">
            <button class="btn" data-tk="saved" aria-expanded="false" aria-controls="tk-saved">${trUI("Saved views")}</button>
            <button class="btn" data-tk="projects">${trUI("Projects")}</button>
            <button class="btn pri push" data-tk="filter-done">${trUI("Done")}</button>
        </div>
        <section id="tk-saved" aria-label="${trUI("Saved views")}" hidden></section>
    </section>
    <div class="tk-chips" id="tk-active" role="group" aria-label="${trUI("Filters")}" hidden></div>`;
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
    root.querySelector("#tk-view").onchange = event => {filter.view = event.target.value; apply();};
    for (const button of root.querySelectorAll("[data-layout]")) button.onclick = () => {
        if (view.layout == button.dataset.layout) return;
        view.layout = button.dataset.layout;
        for (const option of button.parentElement.children) option.setAttribute("aria-pressed", option === button);
        run();
    };
    const toggle = root.querySelector('[data-tk="filters"]'), panel = root.querySelector("#tk-filters");
    const close = () => {
        panel.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        toggle.focus();
    };
    toggle.onclick = () => {
        if (!panel.hidden) return close();
        panel.hidden = false;
        toggle.setAttribute("aria-expanded", "true");
        panel.querySelector("select").focus({preventScroll: true});
    };
    panel.querySelector('[data-tk="filter-done"]').onclick = close;
    panel.onkeydown = event => {if (event.key === "Escape" && !event.defaultPrevented) close();};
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
            if (key === "view" || key === "status") filter[key] = "all";
            else delete filter[key];
            if (key === "view") root.querySelector("#tk-view").value = "all";
            if (key === "q") root.querySelector("#tk-q").value = "";
            const field = root.querySelector(`[data-field="${key}"]`);
            if (field) {
                if (field.type == "checkbox") field.checked = false;
                else field.value = filter[key] || "";
            }
            root.querySelector('[data-tk="filters"]').focus();
            run();
        };
        active.append(button);
    }
    if (filter.view !== "all") remove("view", views[filter.view]);
    if (filter.status !== "all") remove("status", root.querySelector('[data-field="status"]').selectedOptions[0].text);
    if (filter.q) remove("q", filter.q);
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
        remove(key, labels[key] + (key == "due_date" ? " · " + shortDate(filter[key]) : ""));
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

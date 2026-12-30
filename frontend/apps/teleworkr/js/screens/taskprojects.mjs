/** Project and membership administration inside Tasks.
 * Only the service supplies the accessible projects, people and counts.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";

const {esc} = states;
const status = project => project.active ? trUI("Active") : trUI("Inactive");
const personName = person => person.display_name || trUI("Unknown");

function projectForm(project) {
    return `<form class="tk-project-form">
        <h3>${project ? trUI("Edit project") : trUI("New project")}</h3>
        <label class="tw-field">${trUI("Project name")}
            <input class="inp" name="name" required value="${esc(project?.name)}"></label>
        <label class="tw-field">${trUI("Description")}
            <textarea class="inp" name="description" data-optional rows="4">${esc(project?.description)}</textarea></label>
        <div class="row wrap">
            <button class="btn pri">${project ? trUI("Save changes") : trUI("Create project")}</button>
            <button class="btn" type="button" data-p="cancel">${trUI("Cancel")}</button>
        </div>
    </form>`;
}

function memberList({members=[], eligible=[]}) {
    const handoff = trUI("Reassign or finish this member's open tasks before removing them.");
    return `<section class="tk-project-members">
        <h4>${trUI("Members")} · ${members.length}</h4>
        ${eligible.length ? `<form class="row wrap">
            <label class="tw-field grow">${trUI("Team member")}
                <select required class="inp" name="person_id">
                    <option value="">${trUI("Select")}</option>
                    ${eligible.map(person => `<option value="${esc(person.person_id)}">${esc(personName(person))}</option>`).join("")}
                </select>
            </label>
            <button class="btn pri">${trUI("Add member")}</button>
        </form>` : `<p class="t2 sm">${trUI("No eligible teammates")}</p>`}
        ${!members.length ? `<p class="t2 sm">${trUI("Add members before assigning tasks in this project.")}</p>` : ""}
        ${members.some(m => m.open_count) ? `<p class="t2 sm">${trUI("Open a member’s tasks to reassign or finish them before removal.")}</p>` : ""}
        ${members.map((member, index) => `<div class="row wrap tk-project-member">
            <span class="grow">${esc(personName(member))}</span>
            ${member.open_count ? `<button class="btn sm" data-p-tasks="${index}"
                aria-label="${esc(trUI`${personName(member)} · Open tasks · ${member.open_count}`)}">${trUI("Open tasks")} · ${member.open_count}</button>` : ""}
            <button class="btn sm" data-p-remove="${index}" aria-label="${esc(trUI`Remove ${personName(member)}`)}"
                ${member.open_count ? `disabled title="${esc(handoff)}"` : ""}>${trUI("Remove")}</button>
        </div>`).join("")}
    </section>`;
}

function projectDetail(project, manage) {
    if (!project) return states.empty({title: trUI("No projects available"),
        body: manage ? trUI("Create a project to group tasks and manage members.") : trUI("Projects you join will appear here.")});
    return `<div class="row wrap">
        <h3 class="grow" tabindex="-1">${esc(project.name)}</h3>
        <span class="chip ${project.active ? "tk-project-active" : ""}">${status(project)}</span>
    </div>
    ${project.description ? `<p class="tk-text t2">${esc(project.description)}</p>` : ""}
    ${project.active ? "" : `<p class="t2 sm">${trUI("Existing tasks remain available. New tasks require an active project.")}</p>`}
    <div class="row wrap">
        <button class="btn" data-p="tasks">${trUI("Open tasks")} · ${project.open_count}</button>
        ${manage ? `<button class="btn" data-p="edit">${trUI("Edit project")}</button>
            <button class="btn" data-p="active">${project.active ? trUI("Deactivate") : trUI("Reactivate")}</button>` : ""}
    </div>
    ${manage ? memberList(project) : ""}`;
}

/** save(fields) returns a fresh list and the changed project_id, or null.
 * A failed write leaves both the draft and the current selection intact. */
export function renderProjects(root, data, {save, showTasks, close}) {
    let current = data.projects.find(p => p.project_id == data.project_id) || data.projects[0];
    const panel = document.createElement("section");
    panel.className = "tk-projects";
    root.replaceChildren(panel);
    const find = key => panel.querySelector(`[data-p="${key}"]`);

    async function mutate(fields) {
        if (!panel.isConnected || panel.inert || !data.can_manage) return;
        const focused = document.activeElement;
        panel.inert = true;
        panel.setAttribute("aria-busy", "true");
        let fresh;
        try {fresh = await save(fields);}
        finally {
            panel.inert = false;
            panel.removeAttribute("aria-busy");
            if (!fresh && panel.contains(focused)) focused.focus();
        }
        if (!fresh || !panel.isConnected) return;
        data = fresh;
        current = data.projects.find(p => p.project_id == (fresh.project_id || fields.project_id)) || data.projects[0];
        draw();
        const target = fields.action == "add_member" || fields.action == "remove_member" ?
            panel.querySelector("select") : null;
        (target || panel.querySelector(".tk-project-detail h3"))?.focus();
        states.toast({message: trUI("Saved.")});
    }

    function edit(project) {
        panel.innerHTML = projectForm(project);
        const form = panel.querySelector("form");
        const cancel = () => {
            draw();
            find(project ? "edit" : "new").focus();
        };
        find("cancel").onclick = cancel;
        form.onkeydown = event => {if (event.key == "Escape") {event.preventDefault(); cancel();}};
        form.onsubmit = event => {
            event.preventDefault();
            const name = form.elements.name.value.trim(), description = form.elements.description.value.trim() || null;
            if (!name) {
                states.toast({message: trUI("Enter a project name.")});
                return form.elements.name.focus();
            }
            if (!project) return mutate({action: "create", name, description});
            const changes = {};
            if (name !== project.name) changes.name = name;
            if (description !== project.description) changes.description = description;
            if (!Object.keys(changes).length) return cancel();
            mutate({action: "update", project_id: project.project_id, ...changes});
        };
        form.elements.name.focus();
    }

    function draw() {
        const manage = data.can_manage === true;
        panel.innerHTML = `<div class="row wrap">
            <button class="btn sm" data-p="back">${trUI("Back to tasks")}</button>
            <h2 class="grow">${trUI("Projects")}</h2>
            ${manage ? `<button class="btn pri" data-p="new">${trUI("New project")}</button>` : ""}
        </div>
        <div class="tk-project-layout">
            ${current ? `<div class="tk-project-list" role="group" aria-label="${trUI("Projects")}">
                ${data.projects.map((project, index) => `<button class="row" data-p-index="${index}" aria-pressed="${project == current}">
                    <span class="grow">${esc(project.name)}</span>
                    <span class="t2 xs">${status(project)}</span>
                </button>`).join("")}
            </div>` : ""}
            <div class="tk-project-detail">${projectDetail(current, manage)}</div>
        </div>`;
        find("back").onclick = () => close();
        if (manage) find("new").onclick = () => edit();
        if (!current) return;
        const project = current, project_id = project.project_id;
        for (const button of panel.querySelectorAll("[data-p-index]")) button.onclick = () => {
            current = data.projects[button.dataset.pIndex];
            draw();
            panel.querySelector(".tk-project-detail h3").focus();
        };
        const selected = panel.querySelector('[aria-pressed="true"]');
        if (selected.offsetTop + selected.offsetHeight > selected.parentElement.clientHeight)
            selected.parentElement.scrollTop = selected.offsetTop;
        find("tasks").onclick = () => showTasks({project_id, unfinished: true});
        if (!manage) return;
        find("edit").onclick = () => edit(project);
        find("active").onclick = async () => {
            if (project.active && !await states.confirmAction({title: trUI`Deactivate ${project.name}?`,
                body: trUI("Existing tasks remain available. New tasks require an active project."),
                confirmLabel: trUI("Deactivate")})) return find("active")?.focus();
            mutate({action: "update", project_id, active: !project.active});
        };
        const form = panel.querySelector(".tk-project-members form");
        if (form) form.onsubmit = event => {
            event.preventDefault();
            mutate({action: "add_member", project_id, person_id: form.elements.person_id.value});
        };
        for (const button of panel.querySelectorAll("[data-p-tasks]")) button.onclick = () => {
            showTasks({project_id, unfinished: true, assignee_person_id: project.members[button.dataset.pTasks].person_id});
        };
        for (const button of panel.querySelectorAll("[data-p-remove]")) button.onclick = async () => {
            const member = project.members[button.dataset.pRemove];
            if (!await states.confirmAction({title: trUI`Remove ${personName(member)} from ${project.name}?`,
                body: trUI("Access through this membership ends immediately."), confirmLabel: trUI("Remove")})) return button.focus();
            mutate({action: "remove_member", project_id, person_id: member.person_id});
        };
    }
    draw();
    find("back").focus();
}

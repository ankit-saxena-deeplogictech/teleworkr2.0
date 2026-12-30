/**
 * N — wiki & documentation. Browse (spaces, search, the page drawer — view
 * and, for the owner, edit/review/publish/visibility) is everyone's tab
 * (wiki.read/wiki.write, every built-in role); Public requests and
 * Standing review only appear with wiki.publish_public — same
 * per-capability internal tabbing every other multi-tab screen this
 * session already established.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {userZone, localDate, shiftDate} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {clientEventId} from "../clientevent.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {revealResult} from "./findresult.mjs";

const API = "wiki";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _myId = _ => state.personId;

function _remember() {
    try {
        sessionStorage.setItem(state.key, JSON.stringify({space: state.selectedSpaceId, page: state.selectedPageId}));
    } catch { /* Session storage can be disabled. The page is saved on the server. */ }
}

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root, item) {
    const {person, capabilities: caps = []} = (await import("../shell.mjs")).shell.projection;
    const key = "wiki:" + JSON.stringify([_me().org, person.person_id]);
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { /* Start with the first available space. */ }
    const file = item?.type == "file" ? item : null;
    state = {root, key, personId: person.person_id, tab: "browse", canPublishPublic: caps.includes("wiki.publish_public"),
        spaces: null, selectedSpaceId: file?.space_id || saved?.space, selectedPageId: file ? file.id : saved?.page, file,
        editMode: false, editors: new Map(), searchQuery: "", newSpaceOpen: false, newPageOpen: false,
        shareOpen: false, publicRequestOpen: false};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page tr">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "browse" ? " on" : ""}" data-wk="tab" data-tab="browse">${trUI("Browse")}</button>
            ${state.canPublishPublic ? `<button class="tr-tab${state.tab == "requests" ? " on" : ""}" data-wk="tab" data-tab="requests">${trUI("Public requests")}</button>` : ""}
            ${state.canPublishPublic ? `<button class="tr-tab${state.tab == "review" ? " on" : ""}" data-wk="tab" data-tab="review">${trUI("Standing review")}</button>` : ""}
        </div>
        <div class="tr-view" id="wk-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-wk=\"tab\"]"))
        button.addEventListener("click", _ => {state.tab = button.getAttribute("data-tab"); _view();});

    const view = root.querySelector("#wk-view");
    try {
        if (state.tab == "requests" && state.canPublishPublic) return await _requests(view);
        if (state.tab == "review" && state.canPublishPublic) return await _standingReview(view);
        return await _browse(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load the wiki"), what: err.message,
            safe: trUI("Nothing you have written is affected."), reference: `N-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

// ---------------------------------------------------------------------------
// Browse — spaces, search, page list, the page drawer
// ---------------------------------------------------------------------------

async function _browse(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const spacesResponse = await _rest("spaces");
    if (!root.isConnected) return;
    if (!spacesResponse) return _loadFailed(root);
    state.candidates = spacesResponse.candidates || [];
    state.canWrite = spacesResponse.can_write;
    state.spaces = spacesResponse.spaces; state.templates = spacesResponse.templates;
    if (!state.spaces.some(space => space.space_id == state.selectedSpaceId)) {
        state.selectedSpaceId = state.spaces[0]?.space_id;
        state.selectedPageId = null;
    }
    if (!_space()?.can_write) state.newPageOpen = false;
    if (!state.canWrite) state.newSpaceOpen = false;
    const search = await _rest("search", {space_id: state.selectedSpaceId, q: state.searchQuery});
    if (!root.isConnected) return;
    if (!search) return _loadFailed(root);
    if (!state.searchQuery && !search.pages.some(p => p.page_id == state.selectedPageId)) state.selectedPageId = null;
    _remember();
    _renderBrowse(root, search.pages);
}

function _loadFailed(root) {
    root.innerHTML = states.error({title: trUI("Couldn't load the wiki"), what: trUI("Check your connection and try again."),
        safe: trUI("Your saved pages are unchanged.")});
    states.bind(root, {retry: () => _view()});
}

function _renderBrowse(root, pages) {
    root.innerHTML = `
        <div class="row wrap">
            <label class="tw-field">${trUI("Wiki space")}
                <select class="inp" required id="wk-space-select">
                    ${state.spaces.map(s => `<option value="${states.esc(s.space_id)}"${
                        s.space_id == state.selectedSpaceId ? " selected" : ""}>${states.esc(s.name)}</option>`).join("")}
                </select></label>
            <label class="tw-field">${trUI("Search this space")}
                <input class="inp" data-optional id="wk-search" placeholder="${trUI("Search this space…")}" value="${states.esc(state.searchQuery)}" style="width:220px"></label>
            <button class="btn pri push" data-wk="new-space" ${state.canWrite ? "" : "disabled"}>${state.newSpaceOpen ? trUI("Close") : trUI("+ New space")}</button>
            <button class="btn" data-wk="new-page" ${_space()?.can_write ? "" : "disabled"}>${state.newPageOpen ? trUI("Close") : trUI("+ New page")}</button>
        </div>
        ${state.newSpaceOpen || state.newPageOpen ? _creationHtml(state.newSpaceOpen) : ""}

        <div class="tr-card" style="margin-top:10px">
            ${pages.length ? pages.map(page => `<div class="tr-track-row" data-wk="open-page" data-page="${states.esc(page.page_id)}" style="cursor:pointer">
                <span class="grow"><b>${states.esc(page.title)}</b>
                    ${page.status == "deprecated" ? ` <span class="sm t3">${trUI("— deprecated")}</span>` : ""}
                    <br><span class="sm t3">${states.esc(page.owner_person_id ? "" : trUI("no owner · "))}${
                        states.esc(_audience(page.visibility) || trUI("inherits space"))} · ${states.esc(_status(page.status))}</span></span>
            </div>`).join("") : `<div class="tr-empty">${trUI("No pages here yet.")}</div>`}
        </div>
        <div id="wk-drawer"></div>`;

    root.querySelector("#wk-space-select").addEventListener("change", event => {
        state.selectedSpaceId = event.target.value; _selectPage(null); _browse(root);});
    root.querySelector("#wk-search").addEventListener("change", event => {
        state.searchQuery = event.target.value; _browse(root);});
    root.querySelector("[data-wk=\"new-space\"]").addEventListener("click", _ => {
        state.newSpaceOpen = !state.newSpaceOpen; state.newPageOpen = false; _renderBrowse(root, pages);});
    root.querySelector("[data-wk=\"new-page\"]").addEventListener("click", _ => {
        state.newPageOpen = !state.newPageOpen; state.newSpaceOpen = false; _renderBrowse(root, pages);});
    _wireCreation(root);
    for (const row of root.querySelectorAll("[data-wk=\"open-page\"]")) row.addEventListener("click", _ => {
        _selectPage(row.getAttribute("data-page")); _renderDrawer(root);
    });
    if (state.selectedPageId) _renderDrawer(root);
}

function _selectPage(id, edit = false) {
    state.selectedPageId = id;
    state.editMode = edit;
    state.shareOpen = state.publicRequestOpen = false;
    _remember();
}

const _space = () => state.spaces.find(s => s.space_id == state.selectedSpaceId);
const _audience = value => ({space: trUI("space members"), private: trUI("private"), org: trUI("whole org")}[value] || statusLabel(value));
const _owner = id => state.candidates.find(p => p.person_id == id)?.display_name || (id == _myId() ? trUI("You") : "—");
const _reviewDate = months => shiftDate(localDate(), months*30);

function _creationHtml(space) {
    const kind = space ? "space" : "page";
    const candidates = state.candidates.map(p => `<option value="${states.esc(p.person_id)}"${
        p.person_id == _myId() ? " selected" : ""}>${states.esc(p.display_name)}</option>`).join("");
    return `<form id="wk-create" class="tr-card" style="margin-top:10px">
        <div class="up t3">${space ? trUI("New space") : trUI("New page")}</div>
        <fieldset class="row wrap" style="gap:12px;border:0;padding:0;margin-top:8px">
            <label class="sm">${space ? trUI("Name") : trUI("Title")}
                <input class="inp" id="wk-${space ? "space-name" : "page-title"}" name="label" required pattern=".*\\S.*"></label>
            <label class="sm">${trUI("URL slug")}
                <input class="inp" id="wk-${kind}-slug" name="slug" required pattern="[a-z0-9\\-]{2,${space ? 64 : 80}}" placeholder="slug-like-this"></label>
            ${space ? `<label class="sm">${trUI("Owner")}
                    <select name="owner" id="wk-owner" class="inp" required>${candidates}</select></label>
                <label class="sm">${trUI("Default visibility")}
                    <select class="inp" aria-required="true" name="visibility" id="wk-space-visibility">
                        ${["space","private","org"].map(v => `<option value="${v}">${_audience(v)}</option>`).join("")}
                    </select></label>
                <details style="width:100%"><summary class="sm">${trUI("Members")}</summary>
                    <div class="row wrap sm" style="gap:12px;max-height:160px;overflow:auto">
                        ${state.candidates.map(p => `<label><input type="checkbox" name="member" value="${states.esc(p.person_id)}">
                            ${states.esc(p.display_name)}</label>`).join("")}
                    </div>
                </details>` : `<div class="sm">${trUI("Owner")} · ${states.esc(_owner(_myId()))}<br>
                    ${trUI("Audience")} · ${states.esc(_audience(_space().default_visibility))}</div>
                <label class="sm">${trUI("Review cadence")}
                    <select class="inp" aria-required="true" id="wk-review-cadence" name="cadence">
                        ${[3,6,12].map(m => `<option value="${m}">${trUI`Review every ${m} months`}</option>`).join("")}
                    </select></label>
                <label class="sm">${trUI("Review date")}
                    <input class="inp" id="wk-review-date" type="date" name="review" required min="${_reviewDate(0)}" value="${_reviewDate(3)}"></label>`}
            <button type="submit" class="btn pri" data-wk="do-new-${kind}">${space ? trUI("Create") : trUI("Create draft")}</button>
        </fieldset>
        <div class="sm" role="alert"></div>
        ${space ? "" : `<div class="sm t3" style="margin-top:6px">${trUI`Templates: ${(state.templates||[]).map(t => states.esc(trUI(t))).join(" · ")}`}</div>`}
    </form>`;
}

function _wireCreation(root) {
    const form = root.querySelector("#wk-create");
    if (!form) return;
    const space = state.newSpaceOpen, fields = form.elements, screen = state;
    const submit = form.querySelector("button"), alert = form.querySelector("[role=alert]");
    const initial = submit.textContent;
    let editedSlug = false, previous, key;
    fields.slug.oninput = () => editedSlug = !!fields.slug.value;
    fields.label.oninput = () => {
        if (!editedSlug) fields.slug.value = fields.label.value.toLowerCase().replace(/[^a-z0-9]+/g, "-")
            .slice(0, space ? 64 : 80).replace(/^-|-$/g, "");
    };
    if (space) {
        const members = form.querySelectorAll("[name=member]");
        const sync = () => {
            for (const input of members) {
                input.disabled = input.value == _myId() || input.value == fields.owner.value;
                input.checked = input.disabled || input.dataset.selected == "true";
                input.onchange = () => input.dataset.selected = String(input.checked);
            }
        };
        fields.owner.onchange = sync;
        sync();
    } else fields.cadence.onchange = () => fields.review.value = _reviewDate(Number(fields.cadence.value));
    form.oninput = () => {alert.textContent = ""; submit.textContent = initial;};
    form.onsubmit = async event => {
        event.preventDefault();
        const group = form.querySelector("fieldset");
        if (group.disabled) return;
        const args = space ? {name: fields.label.value.trim(), default_visibility: fields.visibility.value,
            owner_person_id: fields.owner.value, member_person_ids: [...form.querySelectorAll("[name=member]:checked")].map(m => m.value)} :
            {space_id: screen.selectedSpaceId, title: fields.label.value.trim(),
                review_cadence_months: Number(fields.cadence.value), review_date: fields.review.value};
        args.slug = fields.slug.value.trim();
        // Lost acknowledgement: retry the identical request, even after the server committed it.
        const payload = JSON.stringify(args);
        if (previous !== payload) {previous = payload; key = clientEventId();}
        group.disabled = true;
        alert.textContent = "";
        const result = await _call(API, space ? "create_space" : "create_page", {...args, client_event_id: key},
            error => alert.textContent = error);
        group.disabled = false;
        if (!form.isConnected || screen !== state) return;
        if (!result) {submit.textContent = trUI("Retry"); return;}
        states.toast({message: space ? trUI("Space created.") : trUI("Draft created.")});
        state.newSpaceOpen = state.newPageOpen = false;
        state.searchQuery = "";
        if (space) state.selectedSpaceId = result.space_id;
        _selectPage(space ? null : result.page_id, !space);
        await _browse(root);
    };
}

// ---------------------------------------------------------------------------
// the page drawer — view, and for the owner, edit/review/publish/visibility
// ---------------------------------------------------------------------------

async function _renderDrawer(root) {
    const drawer = root.querySelector("#wk-drawer");
    drawer.innerHTML = states.loading({rows: 3});
    const page_id = state.selectedPageId, file = state.file;
    state.file = null;
    const data = await _rest("page", {page_id});
    if (!drawer.isConnected || page_id != state.selectedPageId) return;
    if (!data) return _loadFailed(drawer);
    data.viewSections = file ? data.sections : data.draft_sections || data.sections;
    const [tasks, shares] = await Promise.all([
        _rest("tasks_for_page", {page_id}),
        data.page.owner_person_id == _myId() ? _rest("share_links", {page_id}) : null]);
    if (!drawer.isConnected || page_id != state.selectedPageId) return;
    _paintDrawer(drawer, data, tasks?.task_refs || [], shares?.links || []);
    if (file?.id == page_id) {
        if (Number.isInteger(file.file_index)) {
            const target = data.embedded_file_names?.[file.file_index] === file.label ?
                drawer.querySelector(`[data-file-index="${file.file_index}"]`) : null;
            revealResult(target, trUI("This file reference has changed or is no longer available."));
        } else revealResult(drawer);
    }
}

function _paintDrawer(drawer, data, taskRefs, shares) {
    const page = data.page, space = data.space, isOwner = page.owner_person_id == _myId();
    drawer.innerHTML = `<div class="tr-card" style="margin-top:10px">
        <div class="row wrap">
            <div><div class="up t3">${states.esc(page.title)}</div>
                <span class="sm t3">${states.esc(space.name)} · ${states.esc(_status(page.status))} · ${
                    states.esc(_audience(page.visibility) || trUI`inherits ${_audience(space.default_visibility)}`)}${
                    page.owner_person_id ? "" : trUI(" · no owner")}</span></div>
            <div class="push row wrap" style="gap:6px">
                <button class="btn" data-wk="toggle-watch">${data.watching ? trUI("Watching") : trUI("Watch")}</button>
                ${isOwner && !page.source_type && page.status != "archived" && page.status != "deprecated" ?
                    `<button class="btn" data-wk="toggle-edit">${state.editMode ? trUI("View") : trUI("Edit")}</button>` : ""}
                ${isOwner ? `<button class="btn" data-wk="still-correct" style="padding:3px 7px">${trUI("Still correct")}</button>` : ""}
            </div>
        </div>

        ${page.review_date && !page.last_reviewed_at ? `<div class="sm t2" style="margin:8px 0">
            ${trUI("Owner")} · ${states.esc(_owner(page.owner_person_id))} · ${trUI("Audience")} · ${states.esc(_audience(page.visibility || space.default_visibility))}
            ${page.review_cadence_months ? " · " + trUI`Review every ${page.review_cadence_months} months` : ""}
            · ${trUI("Review date")} · ${states.esc(page.review_date)}</div>` : ""}
        ${state.editMode ? _editorHtml(data) : _viewerHtml({...data, sections: data.viewSections})}
        ${_reviewHtml(data, isOwner)}

        <div class="sm t3" style="margin-top:8px">${trUI`Reviewed ${page.last_reviewed_at ?
            new Date(page.last_reviewed_at*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()}) : trUI("never")} by ${states.esc(page.last_reviewed_by || "—")}
            · review every ${page.review_cadence_months || "—"} month(s)`}</div>

        ${taskRefs.length ? `<div class="sm t3" style="margin-top:6px">${trUI`Linked tasks: ${taskRefs.map(t => states.esc(t)).join(", ")}`}</div>` : ""}

        ${isOwner ? _ownerControlsHtml(page, shares) : ""}
    </div>`;

    drawer.querySelector("[data-wk=\"toggle-watch\"]").addEventListener("click", async _ => {
        const result = await _rest("watch_page", {page_id: page.page_id, watch: !data.watching});
        if (result) await _renderDrawer(drawer.closest(".tr-view") || drawer.parentElement);
    });
    drawer.querySelector("[data-wk=\"toggle-edit\"]")?.addEventListener("click", _ => {
        state.editMode = !state.editMode; _paintDrawer(drawer, data, taskRefs, shares);});
    drawer.querySelector("[data-wk=\"still-correct\"]")?.addEventListener("click", async _ => {
        const result = await _rest("mark_still_correct", {page_id: page.page_id});
        if (result) {states.toast({message: trUI("Marked still correct.")}); await _renderDrawer(drawer.closest(".tr-view") || drawer.parentElement);}
    });
    if (state.editMode) _wireEditor(drawer, data);
    _wireReview(drawer, data);
    if (isOwner) _wireOwnerControls(drawer, page, shares);
}

const _viewerHtml = data => `<div style="margin-top:8px">
    ${data.sections.map(s => `<div class="up t3" style="margin-top:8px">${states.esc(s.heading)}</div>
        <div class="sm" style="white-space:pre-wrap">${states.esc(s.body)}</div>`).join("")}
    ${data.embedded_file_names?.length ? `<div class="up t3" style="margin-top:8px">${trUI("Referenced files")}</div>
        ${data.embedded_file_names.map((name, index) => `<div class="sm" data-file-index="${index}">${states.esc(name)}</div>`).join("")}` :
        !data.sections.length ? `<div class="tr-empty">${trUI("No content yet.")}</div>` : ""}
</div>`;

function _editorHtml(data) {
    // An editor retains its original revision even when the drawer reloads or switches pages.
    const id = data.page.page_id;
    if (!state.editors.has(id)) state.editors.set(id, {base: data.latest_version_id, reason: "",
        sections: (data.draft_sections || data.sections).length ? (data.draft_sections || data.sections).map(s => ({...s})) : [{heading: "", body: ""}]});
    const editor = state.editors.get(id);
    return `<div style="margin-top:8px" id="wk-sections">
        ${editor.sections.map((s, i) => `<div class="row wrap" style="margin-top:6px;align-items:flex-start">
            <label class="tw-field">${trUI("Heading")}
                <input class="inp" required data-wk-heading="${i}" placeholder="${trUI("Heading")}" value="${states.esc(s.heading)}" style="width:200px"></label>
            <label class="tw-field grow">${trUI("Body")}
                <textarea class="inp" data-optional data-wk-body="${i}" placeholder="${trUI("Body")}" rows="3">${states.esc(s.body)}</textarea></label>
            <button class="btn" data-wk="remove-section" data-i="${i}" style="padding:3px 7px">${trUI("Remove")}</button>
        </div>`).join("")}
        <button class="btn" data-wk="add-section" style="margin-top:6px">${trUI("+ Section")}</button>
        <div class="row wrap" style="margin-top:8px;gap:6px">
            <label class="tw-field grow">${trUI("Reason for this change")}
                <input class="inp" data-optional id="wk-save-reason" value="${states.esc(editor.reason)}" placeholder="${trUI("Reason for this change")}"></label>
            <button class="btn pri" data-wk="save-draft">${trUI("Save draft")}</button>
            <span role="alert" class="sm" style="color:var(--ember)"></span>
        </div>
    </div>`;
}

function _wireEditor(drawer, data) {
    const container = drawer.querySelector("#wk-sections");
    const editor = state.editors.get(data.page.page_id);
    container.querySelector("#wk-save-reason").addEventListener("input", e => editor.reason = e.target.value);
    for (const input of container.querySelectorAll("[data-wk-heading]"))
        input.addEventListener("input", e => editor.sections[Number(e.target.getAttribute("data-wk-heading"))].heading = e.target.value);
    for (const textarea of container.querySelectorAll("[data-wk-body]"))
        textarea.addEventListener("input", e => editor.sections[Number(e.target.getAttribute("data-wk-body"))].body = e.target.value);
    for (const button of container.querySelectorAll("[data-wk=\"remove-section\"]"))
        button.addEventListener("click", _ => {editor.sections.splice(Number(button.getAttribute("data-i")), 1); _renderDrawer(drawer.closest(".tr-view") || drawer.parentElement);});
    container.querySelector("[data-wk=\"add-section\"]").addEventListener("click", _ => {
        editor.sections.push({heading: "", body: ""}); _renderDrawer(drawer.closest(".tr-view") || drawer.parentElement);});
    container.querySelector("[data-wk=\"save-draft\"]").addEventListener("click", async _ => {
        const reason = drawer.querySelector("#wk-save-reason")?.value;
        const controls = container.querySelectorAll("input,textarea,button");
        controls.forEach(control => control.disabled = true);
        const result = await _rest("save_draft", {page_id: data.page.page_id, sections: editor.sections, reason,
            base_version_id: editor.base});
        if (!container.isConnected) return;
        controls.forEach(control => control.disabled = false);
        if (!result) {
            container.querySelector("[role=alert]").textContent = trUI("Draft not saved. Your changes are still in the editor.");
            return;
        }
        states.toast({message: trUI`Draft v${result.version} saved.`}); state.editors.delete(data.page.page_id); state.editMode = false;
        await _browse(drawer.closest(".tr-view") || drawer.parentElement);
    });
}

const _status = value => ({draft: trUI("Draft"), in_review: trUI("In review"), published: trUI("Published")}[value] || statusLabel(value));

function _reviewHtml(data, isOwner) {
    const {page, reviews = [], reviewers = [], version_history = []} = data;
    if (page.source_type || state.editMode) return "";
    const history = isOwner && version_history.length ? `
        <details style="margin-top:10px" id="wk-history"><summary>${trUI`Version history (${version_history.length})`}</summary>
            ${version_history.map(v => `<details style="margin:6px 16px">
                <summary>v${v.version} · ${v.published ? trUI("Published") : trUI("Draft")} · ${new Date(v.created_at*1000).toLocaleString(uiLanguage, {timeZone: userZone()})}
                    ${states.esc(v.reason || "")}</summary>${_viewerHtml(v)}</details>`).join("")}
        </details>` : "";
    if (!["draft", "in_review"].includes(page.status)) return history;
    const mine = reviews.find(r => r.reviewer_person_id == _myId());
    if (!isOwner && !mine) return "";
    if (!data.latest_version_id) return `<p class="sm">${trUI("Save a draft before requesting review.")}</p>`;
    const pending = reviews.filter(r => r.status == "pending");
    const eligible = reviewers.filter(p => !reviews.some(r => r.reviewer_person_id == p.person_id));
    const ready = page.status == "in_review" && reviews.length && reviews.every(r => r.status == "approved");
    return `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--stroke)">
        <div class="row wrap"><b>${trUI`Review · v${data.latest_version_number}`}</b>
            <span class="sm">${ready ? trUI("All reviews approved") : reviews.length ?
                pending.length + " outstanding" : trUI("At least one reviewer must approve before publishing.")}</span>
            <button class="btn push" data-wk="refresh">${trUI("Refresh reviews")}</button></div>
        ${reviews.map(r => `<div class="row wrap sm" style="margin-top:5px">
            <b>${states.esc(r.display_name)}</b> · ${r.status == "approved" ? trUI("Approved") : trUI("Pending")}
            ${mine == r && r.status == "pending" ? `<button class="btn pri" data-wk="approve">${trUI("Approve this version")}</button>` : ""}
            </div>`).join("")}
        ${isOwner ? `<div class="row wrap" style="margin-top:8px">
            ${eligible.length ? `<label class="tw-field">${trUI("Reviewer")}<select class="inp" required id="wk-reviewer" aria-label="${trUI("Reviewer")}">
                ${eligible.map(p => `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
                <button class="btn" data-wk="request-review">${trUI("Request review")}</button>` :
                !reviews.length ? `<span class="sm">${trUI("No other eligible readers have access to this page.")}</span>` : ""}
            <label class="tw-field push">${trUI("Review cadence")}
                <select class="inp" required id="wk-cadence" aria-label="${trUI("Review cadence")}">
                    ${[3,6,12].map(m => `<option value="${m}" ${page.review_cadence_months == m ? "selected" : ""}>${trUI`Review every ${m} months`}</option>`).join("")}
                </select></label><button class="btn pri" data-wk="publish" ${ready ? "" : "disabled"}>${trUI("Publish")}</button>
        </div>` : ""}
        ${isOwner && data.space_candidates?.length ? `<details style="margin-top:10px">
            <summary>${trUI("Add a reviewer to the space")}</summary>
            <p class="sm">${trUI("Space members can read and contribute to this space. Add a member only if they should have that access.")}</p>
            <label class="tw-field">${trUI("New space member")}
                <select class="inp" required id="wk-member" aria-label="${trUI("New space member")}">
                    ${data.space_candidates.map(p => `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}
                </select></label><button class="btn" data-wk="add-member">${trUI("Add space member")}</button>
        </details>` : ""}
        ${data.published_version_id ? `<details style="margin-top:10px" id="wk-compare">
            <summary>${trUI("Compare with published version")}</summary>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:12px;overflow-wrap:anywhere">
                <div class="tr-card"><b>${trUI`Published · v${data.version}`}</b>${_viewerHtml({sections:data.sections})}</div>
                <div class="tr-card"><b>${trUI`Draft · v${data.latest_version_number}`}</b>${_viewerHtml({sections:data.draft_sections || []})}</div>
            </div></details>` : `<p class="sm t3">${trUI("No previous publication to compare.")}</p>`}
        ${history}</div>`;
}

function _wireReview(drawer, data) {
    const reload = () => _browse(drawer.closest(".tr-view"));
    drawer.querySelector('[data-wk="refresh"]')?.addEventListener("click", reload);
    const action = (button, op, payload, message) => {
        drawer.querySelector(`[data-wk="${button}"]`)?.addEventListener("click", async event => {
            const control = event.currentTarget;
            control.disabled = true;
            const result = await _rest(op, payload());
            if (!control.isConnected) return;
            control.disabled = false;
            if (result) {states.toast({message}); await reload();}
        });
    };
    const target = {page_id: data.page.page_id, wiki_page_version_id: data.latest_version_id};
    action("add-member", "add_space_member", () => ({space_id: data.page.space_id,
        person_id: drawer.querySelector("#wk-member").value}), trUI("Space member added. You can request their review."));
    action("request-review", "request_review", () => ({...target,
        reviewer_person_id: drawer.querySelector("#wk-reviewer").value}), trUI("Review requested."));
    action("approve", "approve_review", () => ({
        review_id: data.reviews.find(r => r.reviewer_person_id == _myId()).review_id}), trUI("Review approved."));
    action("publish", "publish_page", () => ({...target,
        review_cadence_months: Number(drawer.querySelector("#wk-cadence").value)}), trUI("Published."));
}

function _ownerControlsHtml(page, shares) {
    return `<div class="row wrap" style="margin-top:10px;gap:6px;border-top:1px solid var(--stroke);padding-top:8px">
        ${page.status == "published" ? `<button class="btn" data-wk="change-vis">${trUI("Change visibility")}</button>` : ""}
        ${page.status == "published" && page.visibility != "public" ? `<button class="btn" data-wk="request-public">${trUI("Request public…")}</button>` : ""}
        ${page.visibility == "public" ? `<button class="btn danger" data-wk="unpublish-public">${trUI("Unpublish (irreversible copies may remain)")}</button>` : ""}
        <button class="btn" data-wk="share">${trUI("Share a link…")}</button>
        <button class="btn" data-wk="archive">${trUI("Archive")}</button>
    </div>
    ${state.shareOpen ? _shareHtml(shares) : ""}
    ${state.publicRequestOpen ? _publicRequestHtml() : ""}`;
}

function _shareHtml(shares) {
    return `<div class="tr-card" style="margin-top:8px">
        <div class="up t3">${trUI("Share a link")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Recipient name")}
                <input class="inp" required id="wk-share-name" placeholder="${trUI("Recipient name")}"></label>
            <button class="btn pri" data-wk="do-share">${trUI("Create link")}</button>
        </div>
        ${shares.map(s => `<div class="tr-track-row"><span class="grow">${states.esc(s.recipient_name)}${
            s.revoked_at ? trUI(" (revoked)") : ""}</span>
            <span class="sm t3">${trUI`expires ${new Date(s.expires_at*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()})}`}</span>
            ${!s.revoked_at ? `<button class="btn" data-wk="revoke-share" data-id="${states.esc(s.share_link_id)}" style="padding:3px 7px">${trUI("Revoke")}</button>` : ""}
        </div>`).join("")}
    </div>`;
}

function _publicRequestHtml() {
    return `<div class="tr-card" style="margin-top:8px">
        <div class="up t3">${trUI("Request public visibility")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("URL slug")}
                <input class="inp" required id="wk-public-slug" placeholder="public-url-slug"></label>
            <label class="tw-field grow">${trUI("Reason")}
                <input class="inp" required id="wk-public-reason" placeholder="${trUI("Reason")}"></label>
            <label class="sm t3"><input type="checkbox" id="wk-public-indexing"> ${trUI("allow search engines")}</label>
            <button class="btn pri" data-wk="do-request-public">${trUI("Submit")}</button>
        </div>
        <div class="sm t3" style="margin-top:6px">${trUI("The scan runs on submit — a link to a non-public page or any embedded file reference blocks it.")}</div>
    </div>`;
}

function _wireOwnerControls(drawer, page, shares) {
    const rerender = _ => _renderDrawer(drawer.closest(".tr-view") || drawer.parentElement);
    drawer.querySelector("[data-wk=\"change-vis\"]")?.addEventListener("click", async _ => {
        const level = prompt(trUI("Set visibility to private, space or org:"));
        if (!level) return;
        const result = await _rest("change_visibility", {page_id: page.page_id, visibility: level});
        if (result) {states.toast({message: trUI("Visibility changed.")}); await rerender();}
    });
    drawer.querySelector("[data-wk=\"request-public\"]")?.addEventListener("click", _ => {
        state.publicRequestOpen = !state.publicRequestOpen; state.shareOpen = false; rerender();});
    drawer.querySelector("[data-wk=\"do-request-public\"]")?.addEventListener("click", async _ => {
        const slug = drawer.querySelector("#wk-public-slug")?.value.trim();
        const reason = drawer.querySelector("#wk-public-reason")?.value.trim();
        const allow_indexing = drawer.querySelector("#wk-public-indexing")?.checked;
        if (!slug || !reason) return;
        const result = await _rest("request_public_publish", {page_id: page.page_id, slug, reason, allow_indexing});
        if (result) {states.toast({message: trUI("Request submitted for approval.")}); state.publicRequestOpen = false; await rerender();}
    });
    drawer.querySelector("[data-wk=\"unpublish-public\"]")?.addEventListener("click", async _ => {
        if (!confirm(trUI("This page will stop being served publicly. Copies already made (search caches, archives) are not removed. Continue?"))) return;
        const result = await _rest("unpublish_public", {page_id: page.page_id});
        if (result) {states.toast({message: trUI("Unpublished.")}); await rerender();}
    });
    drawer.querySelector("[data-wk=\"share\"]")?.addEventListener("click", _ => {
        state.shareOpen = !state.shareOpen; state.publicRequestOpen = false; rerender();});
    drawer.querySelector("[data-wk=\"do-share\"]")?.addEventListener("click", async _ => {
        const recipient_name = drawer.querySelector("#wk-share-name")?.value.trim();
        if (!recipient_name) return;
        const result = await _rest("create_share_link", {page_id: page.page_id, recipient_name});
        if (result) {states.toast({message: trUI("Link created.")}); await rerender();}
    });
    for (const button of drawer.querySelectorAll("[data-wk=\"revoke-share\"]")) button.addEventListener("click", async _ => {
        const result = await _rest("revoke_share_link", {share_link_id: button.getAttribute("data-id")});
        if (result) {states.toast({message: trUI("Revoked.")}); await rerender();}
    });
    drawer.querySelector("[data-wk=\"archive\"]")?.addEventListener("click", async _ => {
        const reason = prompt(trUI("Reason for archiving:"));
        if (!reason) return;
        const result = await _rest("archive_page", {page_id: page.page_id, reason});
        if (result) {states.toast({message: trUI("Archived.")}); state.selectedPageId = null; await _view();}
    });
}

// ---------------------------------------------------------------------------
// Public requests (hr/admin) and Standing review
// ---------------------------------------------------------------------------

async function _requests(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const result = await _rest("pending_public_requests");
    if (!result) return;
    _renderRequests(root, result.requests);
}

function _renderRequests(root, requests) {
    root.innerHTML = `<div class="tr-card">
        <div class="up t3">${trUI("Pending public-publish requests")}</div>
        ${requests.length ? requests.map(r => `<div class="tr-track-row" style="align-items:flex-start;flex-direction:column;gap:4px">
            <div class="row wrap" style="width:100%">
                <span class="grow"><b>${states.esc(r.page_title || r.page_id)}</b> — ${states.esc(r.space_name || "")}
                    <br><span class="sm t3">${trUI`Requested: ${states.esc(r.reason)} · slug: ${states.esc(r.slug)}`}</span></span>
                ${!r.is_approver ? `<span class="sm t3">${trUI("not this space's approver")}</span>` : ""}
            </div>
            <div class="sm t3">${trUI`Scan — blocks: ${r.scan_result.blocks.length ? r.scan_result.blocks.join("; ") : "none"}${
                r.scan_result.warnings.length ? trUI` · warns: ${r.scan_result.warnings.join("; ")}` : ""}`}</div>
            ${r.is_approver ? `<div class="row wrap" style="gap:6px">
                <label class="sm t3"><input type="checkbox" data-wk="step-up" data-id="${states.esc(r.request_id)}"> ${trUI("I have re-authenticated for this approval")}</label>
                <button class="btn pri" data-wk="approve" data-id="${states.esc(r.request_id)}" style="padding:3px 7px">${trUI("Approve")}</button>
                <button class="btn" data-wk="decline" data-id="${states.esc(r.request_id)}" style="padding:3px 7px">${trUI("Decline")}</button>
            </div>` : ""}
        </div>`).join("") : `<div class="tr-empty">${trUI("No pending requests.")}</div>`}
    </div>`;

    for (const button of root.querySelectorAll("[data-wk=\"approve\"]")) button.addEventListener("click", async _ => {
        const id = button.getAttribute("data-id");
        const step_up_verified = root.querySelector(`[data-wk="step-up"][data-id="${id}"]`)?.checked;
        if (!step_up_verified) {states.toast({message: trUI("Confirm re-authentication before approving — this is irreversible.")}); return;}
        const result = await _rest("decide_public_request", {request_id: id, decision: "approved", step_up_verified: true});
        if (result) {states.toast({message: trUI`Published — ${result.public_slug}.`}); await _requests(root);}
    });
    for (const button of root.querySelectorAll("[data-wk=\"decline\"]")) button.addEventListener("click", async _ => {
        const decision_reason = prompt(trUI("Reason for declining:"));
        if (!decision_reason) return;
        const result = await _rest("decide_public_request", {request_id: button.getAttribute("data-id"), decision: "declined", decision_reason});
        if (result) {states.toast({message: trUI("Declined.")}); await _requests(root);}
    });
}

async function _standingReview(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const report = await _rest("standing_review");
    if (!report) return;
    root.innerHTML = `<div class="tr-card">
        <div class="up t3">${trUI("Standing review — external exposure")}</div>
        <div class="tr-track-row"><span class="grow">${trUI("Public pages")}</span><span class="sm t3">${report.public_pages}</span></div>
        <div class="tr-track-row"><span class="grow">${trUI("Shared links live")}</span><span class="sm t3">${report.share_links_live}</span></div>
        <div class="tr-track-row"><span class="grow">${trUI("Links past expiry, still enabled")}</span>
            <span class="sm" style="color:${report.links_past_expiry_still_enabled ? "var(--ember)" : "var(--mint)"}">${report.links_past_expiry_still_enabled}</span></div>
        <div class="tr-track-row"><span class="grow">${trUI("Public pages not reviewed in 12 months")}</span>
            <span class="sm" style="color:${report.public_pages_not_reviewed_12m ? "var(--ember)" : "var(--mint)"}">${report.public_pages_not_reviewed_12m}</span></div>
        <div class="sm t3" style="margin-top:6px">${trUI("External exposure needs a standing report or it accumulates silently.")}</div>
    </div>`;
}

// ---------------------------------------------------------------------------

const _rest = (op, extra = {}) => _call(API, op, extra);

async function _call(api, op, extra = {}, onError) {
    let response;
    try {
        const req = Object.fromEntries(Object.entries({op, ..._me(), ...extra}).filter(([, value]) => value !== undefined));
        response = ["create_space", "create_page", "save_draft", "add_space_member", "request_review", "approve_review", "publish_page"].includes(op) ?
            await apiman.rest({url: APP_CONSTANTS.API_PATH + "/wikipost", type: "POST", req, sendToken: true, sendErrResp: true, timeout: 20000}) :
            await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET", req, true);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (onError) {
            onError(response?.reason || trUI("The Wiki service did not respond. Your entries are still here. Retry to check the save."));
            return null;
        }
        states.toast({message: response?.reason || trUI`The ${api} service did not respond.`, ms: 8000});
        return null;
    }
    return response;
}

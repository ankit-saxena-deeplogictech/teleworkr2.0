/**
 * Digital Gratitude screen.
 *
 * One screen module serving both `gratitude` (Board, Send, My submissions)
 * and `gratitudemanage` (HR/Admin review queue & publication windows), matching
 * the same pattern as screens/surveys.mjs.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, statusLabel, uiLanguage} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {locale} from "../locale.mjs";

const API_READ = "gratitude";
const API_WRITE = "gratitudepost";
const MAX_DESC = 1000;

const _me = () => ({
    id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()
});

const _formatDateTime = epochSeconds => {
    if (!epochSeconds) return "—";
    const d = new Date(epochSeconds * 1000);
    const date = d.toLocaleDateString(uiLanguage, {day: "numeric", month: "short", year: "numeric"});
    return `${date} · ${locale.formatTime(epochSeconds)}`;
};

const _todayIso = () => new Date().toISOString().substring(0, 10);

const _formatDate = isoDate => {
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return "—";
    const [y, m, d] = isoDate.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(
        uiLanguage, {day: "numeric", month: "short", year: "numeric", timeZone: "UTC"});
};

const _formatDateRange = (startsOn, endsOn) => {
    if (!startsOn && !endsOn) return "—";
    if (startsOn && endsOn) return `${_formatDate(startsOn)} – ${_formatDate(endsOn)}`;
    return startsOn ? _formatDate(startsOn) : _formatDate(endsOn);
};

const _windowBadgeClass = w => {
    if (!w || w.status !== "open") return "gr-b-closed";
    if (w.active_state === "scheduled") return "gr-b-scheduled";
    if (w.active_state === "expired") return "gr-b-expired";
    return "gr-b-open";
};

const _windowBadgeLabel = w => {
    if (!w || w.status !== "open") return statusLabel("closed");
    if (w.active_state === "scheduled") return trUI("Scheduled");
    if (w.active_state === "expired") return trUI("Ended");
    return trUI("Open");
};

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const {shell} = await import("../shell.mjs");
    const caps = shell.projection?.capabilities || [];
    const canManage = caps.includes("gratitude.manage");
    const initialTab = canManage && window.location.hash == "#gratitudemanage" ? "manage" : "board";
    state = {root, tab: initialTab, canManage, filter: "all", selected: new Set()};
    await _renderView();
}

async function _renderView() {
    const root = state.root;
    root.innerHTML = `<div class="page gr">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "board" ? " on" : ""}" data-gr-tab="board">${trUI("Gratitude board")}</button>
            <button class="tr-tab${state.tab == "submit" ? " on" : ""}" data-gr-tab="submit">${trUI("Send gratitude")}</button>
            <button class="tr-tab${state.tab == "mine" ? " on" : ""}" data-gr-tab="mine">${trUI("My submissions")}</button>
            ${state.canManage ? `<button class="tr-tab${state.tab == "manage" ? " on" : ""}" data-gr-tab="manage">${trUI("Manage & publish")}</button>` : ""}
        </div>
        <div id="gr-body"></div>
    </div>`;

    for (const btn of root.querySelectorAll("[data-gr-tab]")) {
        btn.addEventListener("click", async () => {
            const next = btn.dataset.grTab;
            if (next == "manage") {
                const {shell} = await import("../shell.mjs");
                if (btn.isConnected) shell.setSurface("gratitudemanage");
                return;
            }
            if (window.location.hash == "#gratitudemanage") {
                state.tab = next;
                const {shell} = await import("../shell.mjs");
                if (btn.isConnected) {
                    window.history.replaceState(null, "", "#gratitude");
                    for (const link of document.querySelectorAll("[data-surface]"))
                        link.classList.toggle("on", link.getAttribute("data-surface") == "gratitude");
                }
            }
            state.tab = next;
            await _renderView();
        });
    }

    const body = root.querySelector("#gr-body");
    try {
        if (state.tab == "submit") return await _renderSubmit(body);
        if (state.tab == "mine") return await _renderMine(body);
        if (state.tab == "manage" && state.canManage) return await _renderManage(body);
        return await _renderBoard(body);
    } catch (err) {
        if (!body.isConnected) return;
        body.innerHTML = states.error({
            title: trUI("Could not load Digital Gratitude"),
            what: err.message,
            safe: trUI("Your submitted appreciations are safe."),
            reference: `GR-${Date.now().toString(36).toUpperCase().slice(-4)}`
        });
        states.bind(body, {retry: () => _renderView()});
    }
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

async function _get(op, extra = {}) {
    const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_READ}`, "GET", {op, ..._me(), ...extra}, true);
    if (!response?.result) throw new Error(response?.reason || trUI("The gratitude service did not respond."));
    return response;
}

async function _post(op, extra = {}) {
    const response = await apiman.rest({
        url: `${APP_CONSTANTS.API_PATH}/${API_WRITE}`,
        type: "POST",
        req: {op, ..._me(), ...extra},
        sendToken: true,
        sendErrResp: true
    });
    if (!response?.result) throw new Error(response?.reason || trUI("Could not complete the gratitude action."));
    return response;
}

// ---------------------------------------------------------------------------
// Employee: Published Board
// ---------------------------------------------------------------------------

async function _renderBoard(body) {
    body.innerHTML = states.loading({rows: 4});
    const data = await _get("board");
    if (!body.isConnected) return;

    const entries = data.entries || [];
    const activeWin = data.active_window;
    let windowBanner = "";
    if (data.window_open && activeWin) {
        const range = activeWin.starts_on || activeWin.ends_on ? ` · ${states.esc(_formatDateRange(activeWin.starts_on, activeWin.ends_on))}` : "";
        windowBanner = `<div class="gr-note">${trUI("A gratitude publication window is currently open.")}${activeWin.title ? ` <strong>${states.esc(activeWin.title)}</strong>` : ""}${range}</div>`;
    } else if (activeWin?.active_state === "scheduled") {
        windowBanner = `<div class="gr-note">${trUI("Upcoming gratitude window")}: ${activeWin.title ? `<strong>${states.esc(activeWin.title)}</strong> · ` : ""}${states.esc(_formatDateRange(activeWin.starts_on, activeWin.ends_on))}</div>`;
    } else if (activeWin?.active_state === "expired") {
        windowBanner = `<div class="gr-note">${trUI("The current gratitude window has ended.")} (${states.esc(_formatDateRange(activeWin.starts_on, activeWin.ends_on))})</div>`;
    }

    if (!entries.length) {
        body.innerHTML = `${windowBanner}<div class="gr-empty-wrap">${states.empty({
            title: trUI("No published gratitude yet"),
            body: trUI("When HR approves and publishes appreciations, they appear here for everyone."),
            actions: data.window_open ? [{id: "send", label: trUI("Send gratitude"), primary: true}] : []
        })}</div>`;
        if (data.window_open) states.bind(body, {send: () => {state.tab = "submit"; _renderView();}});
        return;
    }

    body.innerHTML = `${windowBanner}
        <div class="gr-grid">
            ${entries.map(entry => `
                <article class="gr-card">
                    <div class="gr-card-head">
                        <span class="gr-recipient">${states.esc(entry.recipient_name)}</span>
                        <span class="push"></span>
                        <span class="gr-badge ${entry.is_anonymous ? "gr-b-anon" : "gr-b-public"}">${
                            entry.is_anonymous ? trUI("Anonymous") : trUI("Public")
                        }</span>
                    </div>
                    <p class="gr-message">${states.esc(entry.description)}</p>
                    <div class="gr-meta">
                        <span>${trUI("From")}: <strong>${states.esc(entry.is_anonymous ? trUI("Anonymous") : entry.sender_label)}</strong></span>
                        <span>·</span>
                        <span>${states.esc(_formatDateTime(entry.published_at))}</span>
                        ${entry.window_title ? `<span>· ${states.esc(entry.window_title)}</span>` : ""}
                    </div>
                </article>
            `).join("")}
        </div>`;
}

// ---------------------------------------------------------------------------
// Employee: Submit Gratitude
// ---------------------------------------------------------------------------

async function _renderSubmit(body) {
    body.innerHTML = states.loading({rows: 4});
    const data = await _get("recipients");
    if (!body.isConnected) return;

    const activeWin = data.active_window;
    if (!data.window_open) {
        let title = trUI("Gratitude window is currently closed");
        let desc = trUI("You can only submit gratitude while HR or an Admin has an open window within its start and end dates.");
        if (activeWin?.active_state === "scheduled") {
            title = trUI("Gratitude window has not started yet");
            desc = `${trUI("Submissions open on")} ${_formatDate(activeWin.starts_on)} (${_formatDateRange(activeWin.starts_on, activeWin.ends_on)}).`;
        } else if (activeWin?.active_state === "expired") {
            title = trUI("Gratitude window has ended");
            desc = `${trUI("The submission window ended on")} ${_formatDate(activeWin.ends_on)}. ${trUI("Wait for HR or an Admin to open a new window.")}`;
        }
        body.innerHTML = states.empty({title, body: desc});
        return;
    }

    const recipients = data.recipients || [];
    if (!recipients.length) {
        body.innerHTML = states.empty({
            title: trUI("No colleagues available"),
            body: trUI("There are no other active employees available to receive gratitude right now.")
        });
        return;
    }

    const rangeNote = activeWin?.starts_on || activeWin?.ends_on
        ? ` <strong>${states.esc(_formatDateRange(activeWin.starts_on, activeWin.ends_on))}</strong>.`
        : "";
    body.innerHTML = `
        <div class="gr-note">${trUI("Submitted gratitude goes to HR for review. HR and Admin can publish approved gratitude later.")}${rangeNote ? ` ${trUI("Current window")}:${rangeNote}` : ""}</div>
        <form class="gr-form" id="gr-submit-form" novalidate>
            <label class="gr-field">
                <span>${trUI("Recipient")}</span>
                <select class="inp" id="gr-recipient" required>
                    <option value="">${trUI("Select a colleague")}</option>
                    ${recipients.map(r => `<option value="${states.esc(r.person_id)}">${states.esc(r.display_name)}</option>`).join("")}
                </select>
            </label>
            <label class="gr-field">
                <span>${trUI("Why are you appreciating them?")}</span>
                <textarea class="inp" id="gr-description" rows="5" maxlength="${MAX_DESC}" required
                    placeholder="${trUI("Share what your colleague did and why it mattered...")}"></textarea>
                <span class="gr-counter" id="gr-counter">0 / ${MAX_DESC}</span>
            </label>
            <div class="gr-field">
                <span>${trUI("Sender visibility")}</span>
                <div class="gr-radio-row">
                    <label class="gr-radio">
                        <input type="radio" name="gr-visibility" value="public" checked>
                        <span>
                            <strong>${trUI("Show my name")}</strong><br>
                            <span class="sm t2">${trUI("Your name will be shown alongside this message once published.")}</span>
                        </span>
                    </label>
                    <label class="gr-radio">
                        <input type="radio" name="gr-visibility" value="anonymous">
                        <span>
                            <strong>${trUI("Submit anonymously")}</strong><br>
                            <span class="sm t2">${trUI("Your name will be shown as Anonymous on the public board and hidden from HR reviewers.")}</span>
                        </span>
                    </label>
                </div>
            </div>
            <div class="gr-actions">
                <button class="btn pri" type="submit" id="gr-send-btn">${trUI("Submit gratitude")}</button>
            </div>
            <div class="sm" id="gr-form-error" style="color:var(--ember)"></div>
        </form>`;

    const desc = body.querySelector("#gr-description");
    const counter = body.querySelector("#gr-counter");
    desc.addEventListener("input", () => {counter.textContent = `${desc.value.length} / ${MAX_DESC}`;});

    const form = body.querySelector("#gr-submit-form");
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const errBox = body.querySelector("#gr-form-error");
        errBox.textContent = "";
        const recipient_person_id = body.querySelector("#gr-recipient").value;
        const description = desc.value.trim();
        const is_anonymous = body.querySelector('input[name="gr-visibility"]:checked')?.value === "anonymous";

        if (!recipient_person_id) {errBox.textContent = trUI("Select a recipient."); return;}
        if (!description) {errBox.textContent = trUI("Gratitude message is required."); return;}

        const btn = body.querySelector("#gr-send-btn");
        btn.disabled = true;
        try {
            await _post("submit", {recipient_person_id, description, is_anonymous});
            states.toast({message: trUI("Gratitude submitted for HR review.")});
            form.reset();
            counter.textContent = `0 / ${MAX_DESC}`;
            state.tab = "mine";
            await _renderView();
        } catch (err) {
            btn.disabled = false;
            errBox.textContent = err.message;
        }
    });
}

// ---------------------------------------------------------------------------
// Employee: My Submissions
// ---------------------------------------------------------------------------

async function _renderMine(body) {
    body.innerHTML = states.loading({rows: 4});
    const data = await _get("my_submissions");
    if (!body.isConnected) return;

    const submissions = data.submissions || [];
    if (!submissions.length) {
        body.innerHTML = states.empty({
            title: trUI("You have not submitted any gratitude yet"),
            body: trUI("Appreciate a colleague and track its review status here."),
            actions: [{id: "send", label: trUI("Send gratitude"), primary: true}]
        });
        states.bind(body, {send: () => {state.tab = "submit"; _renderView();}});
        return;
    }

    body.innerHTML = `<div class="gr-stack">
        ${submissions.map(item => `
            <article class="gr-card">
                <div class="gr-card-head">
                    <span class="gr-recipient">${states.esc(item.recipient_name)}</span>
                    <span class="gr-badge ${item.is_anonymous ? "gr-b-anon" : "gr-b-public"}">${
                        item.is_anonymous ? trUI("Anonymous") : trUI("Public")
                    }</span>
                    <span class="push"></span>
                    <span class="gr-badge gr-b-${states.esc(item.status)}">${states.esc(statusLabel(item.status))}</span>
                </div>
                <p class="gr-message">${states.esc(item.description)}</p>
                <div class="gr-meta">
                    <span>${trUI("Submitted")}: ${states.esc(_formatDateTime(item.submitted_at))}</span>
                    ${item.reviewed_at ? `<span>· ${trUI("Reviewed")}: ${states.esc(_formatDateTime(item.reviewed_at))}</span>` : ""}
                    ${item.published_at ? `<span>· ${trUI("Published")}: ${states.esc(_formatDateTime(item.published_at))}</span>` : ""}
                </div>
                ${item.review_note ? `<div class="gr-note">${trUI("Review note")}: ${states.esc(item.review_note)}</div>` : ""}
            </article>
        `).join("")}
    </div>`;
}

// ---------------------------------------------------------------------------
// HR / Admin: Review Queue & Publication Windows
// ---------------------------------------------------------------------------

async function _renderManage(body) {
    body.innerHTML = states.loading({rows: 5});
    const [queueData, windowsData] = await Promise.all([
        _get("manage_queue", {status: state.filter}),
        _get("windows")
    ]);
    if (!body.isConnected) return;

    const openWindow = windowsData.open_window;
    const windows = windowsData.windows || [];
    const submissions = queueData.submissions || [];

    // Keep selected IDs aligned with currently visible approved items.
    const approvedIds = new Set(submissions.filter(s => s.status == "approved").map(s => s.submission_id));
    for (const id of [...state.selected]) if (!approvedIds.has(id)) state.selected.delete(id);
    const allApprovedSelected = approvedIds.size > 0 && state.selected.size === approvedIds.size;

    const today = _todayIso();
    const windowHtml = openWindow
        ? `<div class="gr-window${openWindow.active_state === "active" ? " is-open" : ""}">
            <div class="gr-card-head">
                <strong>${trUI("Publication window")}</strong>
                <span class="gr-badge ${_windowBadgeClass(openWindow)}">${states.esc(_windowBadgeLabel(openWindow))}</span>
                <span class="push"></span>
                <button class="btn danger sm" id="gr-close-window">${trUI("Close window")}</button>
            </div>
            <div class="gr-meta">
                ${openWindow.title ? `<strong>${states.esc(openWindow.title)}</strong> · ` : ""}
                <span>${trUI("Dates")}: <strong>${states.esc(_formatDateRange(openWindow.starts_on, openWindow.ends_on))}</strong></span>
                <span>· ${trUI("Opened")}: ${states.esc(_formatDateTime(openWindow.opened_at))}</span>
                ${openWindow.opened_by_name ? `<span>· ${states.esc(openWindow.opened_by_name)}</span>` : ""}
                <span>· ${trUI("Submissions received")}: ${openWindow.submission_count}</span>
                <span>· ${trUI("Published in this window")}: ${openWindow.published_count}</span>
            </div>
            ${openWindow.notes ? `<div class="sm t2">${states.esc(openWindow.notes)}</div>` : ""}
            <div class="sm t3">${trUI("Employees can submit gratitude only while the window is open and today falls within its start and end dates. You can publish approved items anytime, including after closing.")}</div>
        </div>`
        : `<div class="gr-window">
            <div class="gr-card-head">
                <strong>${trUI("Publication window")}</strong>
                <span class="gr-badge gr-b-closed">${trUI("Closed")}</span>
            </div>
            <div class="sm t2">${trUI("Employees can only submit gratitude while a window is open and today falls within its start and end dates. You can review and publish approved gratitude anytime, including after a window closes.")}</div>
            <div class="row wrap" style="gap:8px;align-items:flex-end">
                <label class="gr-field" style="min-width:160px">
                    <span>${trUI("Start date")}</span>
                    <input class="inp" type="date" id="gr-win-start" value="${today}" required>
                </label>
                <label class="gr-field" style="min-width:160px">
                    <span>${trUI("End date")}</span>
                    <input class="inp" type="date" id="gr-win-end" value="${today}" min="${today}" required>
                </label>
                <label class="gr-field" style="flex:1;min-width:180px">
                    <span>${trUI("Window title (optional)")}</span>
                    <input class="inp" id="gr-win-title" maxlength="120" placeholder="${trUI("e.g. December Appreciation")}">
                </label>
                <label class="gr-field" style="flex:1;min-width:200px">
                    <span>${trUI("Notes (optional)")}</span>
                    <input class="inp" id="gr-win-notes" maxlength="500" placeholder="${trUI("Internal note for HR")}">
                </label>
                <button class="btn pri" id="gr-open-window">${trUI("Open publication window")}</button>
            </div>
        </div>`;

    const filters = [
        {id: "all", label: trUI("All")},
        {id: "submitted", label: trUI("Submitted")},
        {id: "approved", label: trUI("Approved")},
        {id: "held", label: trUI("Held")},
        {id: "rejected", label: trUI("Rejected")},
        {id: "published", label: trUI("Published")}
    ];

    const publishBar = `<div class="gr-pubbar">
        ${approvedIds.size ? `<label class="gr-select-all">
            <input type="checkbox" id="gr-select-all"${allApprovedSelected ? " checked" : ""}>
            <span>${trUI("Select all approved")}</span>
        </label>` : ""}
        <span class="sm t2" id="gr-selected-count">${trUI`${state.selected.size} of ${approvedIds.size} approved selected`}</span>
        <span class="push"></span>
        <span class="sm t3" id="gr-publish-hint"${!approvedIds.size || state.selected.size ? " hidden" : ""}>${trUI("Select approved submissions to publish.")}</span>
        <button class="btn pri" id="gr-publish-btn"${!state.selected.size ? " disabled" : ""}>${trUI("Publish selected")}</button>
    </div>`;

    const queueHtml = submissions.length
        ? `<div class="gr-stack">
            ${submissions.map(item => _renderQueueCard(item)).join("")}
        </div>`
        : states.empty({
            title: trUI("No gratitude submissions in this view"),
            body: state.filter == "all"
                ? trUI("Submitted colleague appreciations will appear here for HR review.")
                : trUI("Try another status filter to see more submissions.")
        });

    const historyHtml = windows.length
        ? `<div class="gr-window">
            <strong>${trUI("Window history")}</strong>
            <table class="gr-table">
                <thead>
                    <tr>
                        <th>${trUI("Title")}</th>
                        <th>${trUI("Dates")}</th>
                        <th>${trUI("Status")}</th>
                        <th>${trUI("Submissions")}</th>
                        <th>${trUI("Published")}</th>
                        <th>${trUI("Closed")}</th>
                    </tr>
                </thead>
                <tbody>
                    ${windows.map(w => `<tr>
                        <td>${states.esc(w.title || trUI("Untitled window"))}</td>
                        <td>${states.esc(_formatDateRange(w.starts_on, w.ends_on))}</td>
                        <td><span class="gr-badge ${_windowBadgeClass(w)}">${states.esc(_windowBadgeLabel(w))}</span></td>
                        <td>${w.submission_count}</td>
                        <td>${w.published_count}</td>
                        <td>${states.esc(w.closed_at ? _formatDateTime(w.closed_at) : "—")}</td>
                    </tr>`).join("")}
                </tbody>
            </table>
        </div>`
        : "";

    body.innerHTML = `<div class="gr-stack">
        ${windowHtml}
        <div class="gr-filters">
            ${filters.map(f => `<button class="gr-filter${state.filter == f.id ? " on" : ""}" data-gr-filter="${f.id}">${f.label}</button>`).join("")}
        </div>
        ${publishBar}
        ${queueHtml}
        ${historyHtml}
    </div>`;

    // Wire window open / close
    const openBtn = body.querySelector("#gr-open-window");
    if (openBtn) openBtn.addEventListener("click", async () => {
        const starts_on = body.querySelector("#gr-win-start")?.value || "";
        const ends_on = body.querySelector("#gr-win-end")?.value || "";
        if (!starts_on || !ends_on) {
            states.toast({message: trUI("Start date and end date are required."), ms: 6000});
            return;
        }
        if (ends_on < starts_on) {
            states.toast({message: trUI("End date must be on or after the start date."), ms: 6000});
            return;
        }
        openBtn.disabled = true;
        try {
            await _post("open_window", {
                starts_on,
                ends_on,
                title: body.querySelector("#gr-win-title")?.value.trim() || null,
                notes: body.querySelector("#gr-win-notes")?.value.trim() || null
            });
            states.toast({message: trUI("Publication window opened.")});
            await _renderManage(body);
        } catch (err) {
            openBtn.disabled = false;
            states.toast({message: err.message, ms: 8000});
        }
    });

    const closeBtn = body.querySelector("#gr-close-window");
    if (closeBtn) closeBtn.addEventListener("click", async () => {
        const ok = await states.confirmAction({
            title: trUI("Close this publication window?"),
            body: trUI("Employees will no longer be able to submit gratitude until a new window is opened. You can still review and publish approved submissions later."),
            confirmLabel: trUI("Close window")
        });
        if (!ok) return;
        closeBtn.disabled = true;
        try {
            await _post("close_window", {window_id: openWindow.window_id});
            states.toast({message: trUI("Publication window closed.")});
            await _renderManage(body);
        } catch (err) {
            closeBtn.disabled = false;
            states.toast({message: err.message, ms: 8000});
        }
    });

    // Wire filter chips
    for (const chip of body.querySelectorAll("[data-gr-filter]")) {
        chip.addEventListener("click", () => {
            state.filter = chip.dataset.grFilter;
            _renderManage(body);
        });
    }

    // Wire publish selection checkboxes
    const selectAllBox = body.querySelector("#gr-select-all");
    const syncPublishState = () => {
        const countEl = body.querySelector("#gr-selected-count");
        const hintEl = body.querySelector("#gr-publish-hint");
        const pubBtn = body.querySelector("#gr-publish-btn");
        if (countEl) countEl.textContent = trUI`${state.selected.size} of ${approvedIds.size} approved selected`;
        if (pubBtn) pubBtn.disabled = !state.selected.size;
        if (hintEl) hintEl.hidden = !approvedIds.size || state.selected.size > 0;
        if (selectAllBox) {
            selectAllBox.checked = approvedIds.size > 0 && state.selected.size === approvedIds.size;
            selectAllBox.indeterminate = state.selected.size > 0 && state.selected.size < approvedIds.size;
        }
    };
    if (selectAllBox) {
        selectAllBox.indeterminate = state.selected.size > 0 && state.selected.size < approvedIds.size;
        selectAllBox.addEventListener("change", () => {
            for (const box of body.querySelectorAll("[data-gr-select]")) {
                box.checked = selectAllBox.checked;
                if (selectAllBox.checked) state.selected.add(box.dataset.grSelect);
                else state.selected.delete(box.dataset.grSelect);
            }
            syncPublishState();
        });
    }
    for (const box of body.querySelectorAll("[data-gr-select]")) {
        box.addEventListener("change", () => {
            if (box.checked) state.selected.add(box.dataset.grSelect);
            else state.selected.delete(box.dataset.grSelect);
            syncPublishState();
        });
    }

    const pubBtn = body.querySelector("#gr-publish-btn");
    if (pubBtn) pubBtn.addEventListener("click", async () => {
        const ids = [...state.selected];
        if (!ids.length) return;
        const ok = await states.confirmAction({
            title: trUI`Publish ${ids.length} approved gratitude submission(s)?`,
            body: trUI("Published gratitude becomes immediately visible to all employees on the company-wide board."),
            confirmLabel: trUI("Publish")
        });
        if (!ok) return;
        pubBtn.disabled = true;
        try {
            const res = await _post("publish", {submission_ids: ids});
            state.selected.clear();
            states.toast({message: trUI`Published ${res.published_count} gratitude submission(s).`});
            await _renderManage(body);
        } catch (err) {
            pubBtn.disabled = false;
            states.toast({message: err.message, ms: 8000});
        }
    });

    // Wire review action buttons
    for (const btn of body.querySelectorAll("[data-gr-review]")) {
        btn.addEventListener("click", async () => {
            const submission_id = btn.dataset.id;
            const decision = btn.dataset.grReview;
            const noteInput = body.querySelector(`[data-gr-note="${CSS.escape(submission_id)}"]`);
            const note = noteInput?.value.trim() || null;
            btn.disabled = true;
            try {
                await _post("review", {submission_id, decision, note});
                if (decision == "approve") {
                    state.selected.add(submission_id);
                    const msg = ["all", "approved"].includes(state.filter)
                        ? trUI("Review saved.")
                        : trUI("Approved. Open the Approved or All filter to publish.");
                    states.toast({message: msg});
                } else {
                    state.selected.delete(submission_id);
                    states.toast({message: trUI("Review saved.")});
                }
                await _renderManage(body);
            } catch (err) {
                btn.disabled = false;
                states.toast({message: err.message, ms: 8000});
            }
        });
    }
}

function _renderQueueCard(item) {
    const canApprove = ["submitted", "held"].includes(item.status);
    const canHold = ["submitted", "held", "approved"].includes(item.status);
    const canReject = ["submitted", "held", "approved"].includes(item.status);

    return `<article class="gr-card">
        <div class="gr-card-head">
            ${item.status == "approved"
                ? `<label class="gr-select"><input type="checkbox" data-gr-select="${states.esc(item.submission_id)}"${state.selected.has(item.submission_id) ? " checked" : ""}><span>${trUI("Select to publish")}</span></label>`
                : ""}
            <span class="gr-recipient">${states.esc(item.recipient_name)}</span>
            <span class="gr-badge ${item.is_anonymous ? "gr-b-anon" : "gr-b-public"}">${
                item.is_anonymous ? trUI("Anonymous") : trUI("Public")
            }</span>
            <span class="push"></span>
            <span class="gr-badge gr-b-${states.esc(item.status)}">${states.esc(statusLabel(item.status))}</span>
        </div>
        <p class="gr-message">${states.esc(item.description)}</p>
        <div class="gr-meta">
            <span>${trUI("From")}: <strong>${states.esc(item.is_anonymous ? trUI("Anonymous") : item.sender_label)}</strong></span>
            <span>· ${trUI("Submitted")}: ${states.esc(_formatDateTime(item.submitted_at))}</span>
            ${item.reviewed_at ? `<span>· ${trUI("Reviewed")}: ${states.esc(_formatDateTime(item.reviewed_at))}</span>` : ""}
            ${item.published_at ? `<span>· ${trUI("Published")}: ${states.esc(_formatDateTime(item.published_at))}</span>` : ""}
            ${item.window_title ? `<span>· ${states.esc(item.window_title)}</span>` : ""}
        </div>
        ${(canApprove || canHold || canReject) ? `
            <input class="inp" data-gr-note="${states.esc(item.submission_id)}" maxlength="500"
                value="${states.esc(item.review_note || "")}"
                placeholder="${trUI("Optional review note")}">
            <div class="gr-actions">
                ${canApprove ? `<button class="btn pri sm" data-gr-review="approve" data-id="${states.esc(item.submission_id)}">${trUI("Approve")}</button>` : ""}
                ${canHold ? `<button class="btn sm" data-gr-review="hold" data-id="${states.esc(item.submission_id)}">${trUI("Hold")}</button>` : ""}
                ${canReject ? `<button class="btn danger sm" data-gr-review="reject" data-id="${states.esc(item.submission_id)}">${trUI("Reject")}</button>` : ""}
            </div>
        ` : (item.review_note ? `<div class="gr-note">${trUI("Review note")}: ${states.esc(item.review_note)}</div>` : "")}
    </article>`;
}

/**
 * Q — the surveys screen: the list with the brief (Q2), the questionnaire
 * (Q3), the results (Q4), and — for holders of survey.publish — build &
 * publish (Q5).
 *
 * The anonymity contract is the screen's spine. The mode is stated in the
 * list, restated in the footer of every questionnaire page, and its
 * consequences are not softened: in anonymous mode nobody can remind you and
 * you cannot withdraw an answer; in confidential mode there is no link back
 * to your response, which is the whole guarantee. Q5 keeps that contract
 * structural on the authoring side too: mode copy is read off the API
 * (mode_contracts), never hardcoded here, and the mode radio is disabled
 * nowhere near a live survey — it simply cannot be resent after publish.
 *
 * Confirm each edit on the server and reuse the event ID only on retry.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate} from "../timezone.mjs";
import {trUI, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {questionCard} from "../../components/question-card/question-card.mjs";
import {distribution} from "../../components/distribution/distribution.mjs";
import {resultParams, submitSurvey} from "../surveyrequests.mjs";

const API = "surveys";
const TOKEN_REGISTRY = "__tw_survey_tokens";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const caps = (await import("../shell.mjs")).shell.projection?.capabilities || [];
    const canManage = caps.includes("survey.publish");
    const tab = canManage && window.location.hash == "#surveybuild" ? "manage" : "surveys";
    state = {root, tab, view: "list", code: null, token: null,
        canManage, composerOpen: false, previewOpen: false, draft: null};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page sv">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "surveys" ? " on" : ""}" data-sv="tab" data-tab="surveys">${trUI("Surveys")}</button>
            <button class="tr-tab${state.tab == "results" ? " on" : ""}" data-sv="tab" data-tab="results">${trUI("Results")}</button>
            ${state.canManage ? `<button class="tr-tab${state.tab == "manage" ? " on" : ""}" data-sv="tab" data-tab="manage">${trUI("Build &amp; publish")}</button>` : ""}
        </div>
        <div id="sv-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-sv=\"tab\"]"))
        button.addEventListener("click", async () => {
            if (button.dataset.tab == "results") {
                state.tab = "results"; state.view = "list"; return _view();
            }
            const {shell} = await import("../shell.mjs");
            if (button.isConnected) shell.setSurface(button.dataset.tab == "manage" ? "surveybuild" : "surveys");
        });

    const view = root.querySelector("#sv-view");
    try {
        if (state.view == "results") return await _results(view);
        if (state.tab == "results") return await _resultsList(view);
        if (state.tab == "manage") return await _manage(view);
        if (state.view == "take") return await _questionnaire(view);
        return await _list(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load surveys"),
            what: err.message, safe: trUI("Only confirmed saves are kept."),
            reference: `Q-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

// ---------------------------------------------------------------------------
// Q2 — the list, and the brief
// ---------------------------------------------------------------------------

async function _list(root) {
    root.innerHTML = `<div class="sv-band">${states.loading({rows: 4})}</div>`;
    const response = await _rest("list", {tokens: Object.fromEntries(Object.entries(_tokens()).map(([code, entry]) => [code, entry.token]))});
    if (!root.isConnected) return;
    if (!Array.isArray(response.open) || !Array.isArray(response.closed))
        throw new Error(trUI("The survey service did not respond."));

    root.innerHTML = `
        <div class="sv-note">${trUI("Read the brief before you start. To resume a confidential or anonymous survey, use the same browser and account.")}</div>
        <div class="sv-band">
            <div class="tr-band-title"><span class="code">${trUI("Open to you")}</span></div>
            ${response.open.length ? response.open.map(_openCard).join("") :
                `<div class="tr-empty">${trUI("Nothing open right now.")}</div>`}
        </div>
        <div class="sv-band">
            <div class="tr-band-title"><span class="code">${trUI("Closed")}</span></div>
            ${response.closed.length ? response.closed.map(_closedCard).join("") :
                `<div class="tr-empty">${trUI("No past surveys yet.")}</div>`}
        </div>`;

    for (const button of root.querySelectorAll("[data-sv=\"take\"]"))
        button.addEventListener("click", _ => _open(response.open.find(item => item.survey_code == button.dataset.code)));
    for (const button of root.querySelectorAll("[data-sv=\"results\"]"))
        button.addEventListener("click", _ => {state.view = "results";
            state.code = button.getAttribute("data-code"); state.resultVersion = Number(button.dataset.version); state.token = null; _view();});
}

const _openCard = survey => `
    <div class="sv-card">
        <div class="sv-card-top">
            <span class="sv-mode m-${survey.mode}">${states.esc(trUI(survey.mode_contract.label))}</span>
            <span class="t2 sm">${trUI`${survey.questions} questions · ~${survey.minutes} min`}</span>
            <span class="push"></span>
            <span class="t2 sm">${trUI`Closes ${states.esc(survey.closes_on)}`}</span>
        </div>
        <h3>${states.esc(survey.title)}</h3>
        <div class="sv-brief">
            <p class="sm"><b>${trUI("Who sees it")}</b> — ${states.esc(survey.brief.who_sees)}</p>
            <p class="sm"><b>${trUI("How long")}</b> ${trUI`— about ${survey.brief.minutes} minutes. You can save and come back.`}</p>
            <p class="sm"><b>${trUI("Is it optional")}</b> — ${states.esc(survey.brief.optional)}</p>
            <p class="sm"><b>${trUI("What happens next")}</b> — ${states.esc(survey.brief.what_happens_next)}</p>
            <p class="sm"><b>${trUI("Reminders")}</b> — ${states.esc(survey.brief.reminders)}</p>
        </div>
        <div class="row">
            ${survey.progress.submitted ? `<span class="sm">${trUI("Submitted")}</span>` : survey.progress.completed_count ?
                `<span class="t2 sm">${trUI`${survey.progress.completed_count} of ${survey.progress.question_total} complete`}</span>` : ""}
            ${survey.progress.submitted && survey.mode != "attributed" ? "" :
                `<button class="btn pri push" data-sv="take" data-code="${states.esc(survey.survey_code)}">${survey.progress.submitted ?
                    trUI("Edit answers") : survey.progress.completed_count ? trUI("Resume") : trUI("Start")}</button>`}
        </div>
    </div>`;

const _closedCard = survey => `
    <div class="sv-card closed">
        <div class="sv-card-top">
            <span class="sv-mode m-${survey.mode}">${states.esc(trUI(survey.mode_contract.label))}</span>
            <span class="t2 sm">${trUI`Closed ${states.esc(survey.closes_on)}`}</span>
            <span class="push"></span>
            <span class="t2 sm">${survey.progress.submitted ? trUI("you responded") : trUI("you didn't respond")}</span>
        </div>
        <h3>${states.esc(survey.title)}</h3>
        <div class="row">
            <span class="t2 sm">${trUI`Results audience · ${states.esc(survey.results_visibility)}`}</span>
            ${survey.can_view_results ?
                `<button class="btn push" data-sv="results" data-version="${survey.version}" data-code="${states.esc(survey.survey_code)}">${trUI("See results")}</button>` :
                `<span class="t3 sm push">${survey.status == "results_published" ? trUI("Restricted results") : trUI("Results not published")}</span>`}
        </div>
    </div>`;

// ---------------------------------------------------------------------------
// Q3 — the questionnaire: save as you go, skip is deliberate
// ---------------------------------------------------------------------------

async function _open(survey) {
    try {
        const token = survey.mode == "attributed" ? null : _token(survey);
        state.view = "take"; state.code = survey.survey_code; state.token = token;
        state.version = survey.version;
        await _view();
    } catch (err) {
        states.toast({message: err.message || trUI("Could not open this questionnaire. Try again."), ms: 8000});
    }
}

function _receipt(root, result) {
    root.innerHTML = `<div class="sv-card" role="status">
        <h3>${trUI("Survey submitted")}</h3><p>${trUI("Thank you. Your response has been recorded.")}</p>
        <div>${trUI`Results expected by ${states.esc(result.results_publish_on)}`}</div>
        <div>${trUI`Who can see the results · ${states.esc(result.results_visibility)}`}</div>
        <div><button class="btn pri" data-sv="done">${trUI("Back to surveys")}</button></div></div>`;
    root.querySelector("[data-sv=done]").onclick = () => {state.view = "list"; _view();};
}

async function _questionnaire(root) {
    const {code, token, version} = state;
    const params = {survey_code: code, token, survey_version: version};
    root.innerHTML = states.loading({rows: 4});
    const response = await _rest("survey", params);
    if (!root.isConnected) return;
    const {sections, survey, progress, answers} = response;
    if (survey.version != version) throw new Error(trUI("This survey has changed. Open it again from the survey list."));
    if (progress.submitted && survey.mode != "attributed") return _receipt(root, response);

    const questions = new Map(sections.flatMap(section => section.questions.map(q => [q.id, q])));
    const done = new Set([...progress.answered, ...progress.skipped]);
    let section = sections.findIndex(group => group.questions.some(q => !done.has(q.id)));
    if (section < 0) section = sections.length - 1;
    let index = 0;
    root.innerHTML = `<div class="sv-take">
        <div class="sv-take-head"><div class="grow"><h2>${states.esc(survey.title)}</h2>
            <span class="sm" data-section-count></span></div>
            <span class="t2 sm">${trUI`Closes ${states.esc(survey.closes_on)}`}</span>
            <button class="btn" data-sv="exit">${trUI("Save and exit")}</button></div>
        <div class="tr-bar"><span id="sv-bar-fill"></span></div>
        <div class="sv-footer"><span class="sm">${states.esc(trUI(response.footer))}</span>
            ${response.note ? `<span class="sm">${states.esc(trUI(response.note))}</span>` : ""}</div>
        ${sections.map(group => `<div class="sv-section" hidden>
            <h3>${states.esc(group.title)}</h3>
            ${group.questions.map(q => `<div style="margin:12px 0">${questionCard.render(q, {
                index: ++index, answer: answers[q.id], skipped: progress.skipped.includes(q.id),
                skipAllowed: !q.required, freeTextWarning: trUI(response.free_text_warning || "")})}
                <span class="sv-saved" role="status">${done.has(q.id) ? trUI("Saved") : ""}</span>
                <button class="btn sm" data-retry hidden>${trUI("Retry save")}</button></div>`).join("")}
        </div>`).join("")}
        <div class="sv-submit row wrap"><span class="grow sm" data-progress></span>
            <button class="btn" data-sv="previous">${trUI("Previous")}</button>
            <button class="btn pri" data-sv="next">${trUI("Next section")}</button>
            <button class="btn pri" data-sv="submit">${progress.submitted ? trUI("Finish editing") : trUI("Submit")}</button>
        </div></div>`;
    const byAction = key => root.querySelector(`[data-sv="${key}"]`);
    const pending = new Map();
    const groups = [...root.querySelectorAll(".sv-section")];
    function paint() {
        groups.forEach((group, i) => group.hidden = section != i);
        root.querySelector("[data-section-count]").textContent = trUI`Section ${section + 1} of ${sections.length}`;
        root.querySelector("#sv-bar-fill").style.width = Math.round(done.size / questions.size * 100) + "%";
        const missing = [...questions.values()].filter(q => q.required && !done.has(q.id)).length;
        root.querySelector("[data-progress]").textContent = trUI`${done.size} of ${questions.size} complete` +
            (missing ? trUI` · ${missing} required remaining` : "");
        byAction("previous").hidden = !section;
        byAction("next").hidden = section == sections.length - 1;
        byAction("submit").hidden = !byAction("next").hidden;
        byAction("submit").disabled = !!missing || pending.size > 0;
    }

    // Serialize edits per question. An older response cannot mark newer input
    // saved. Retry reuses only the failed event's ID, never another edit's ID.
    const saves = new Map();
    function send(id) {
        const edit = pending.get(id);
        if (!edit || edit.sending) return saves.get(id);
        clearTimeout(edit.timer);
        edit.sending = true;
        edit.retry.hidden = true;
        edit.label.textContent = trUI("Saving…");
        const task = (saves.get(id) || Promise.resolve()).then(async () => {
            if (edit != pending.get(id)) return;
            try {
                await _rest("save_answer", edit.payload);
                if (edit != pending.get(id)) return;
                pending.delete(id);
                if (edit.payload.cleared) done.delete(id);
                else done.add(id);
                edit.label.textContent = edit.payload.cleared ? trUI("Cleared") : trUI("Saved");
            } catch (err) {
                if (edit != pending.get(id)) return;
                edit.label.textContent = trUI("Not saved. ") + err.message;
                edit.retry.hidden = false;
                edit.sending = false;
            }
            paint();
        });
        saves.set(id, task);
        return task;
    }

    for (const card of root.querySelectorAll("[data-question]")) {
        const id = card.dataset.question, question = questions.get(id);
        const label = card.parentElement.querySelector(".sv-saved");
        const retry = card.parentElement.querySelector("[data-retry]");
        retry.onclick = () => send(id);
        questionCard.setSkipped(card, progress.skipped.includes(id));
        questionCard.wire(card, {change: change => {
            const answer = change?.skipped ? {skipped: true} : change?.value == null ? {cleared: true} :
                {value: question.type == "scale" ? Number(change.value) : change.value};
            const payload = {...params, question_id: id, client_event_id: _uniqueId(), ...answer};
            clearTimeout(pending.get(id)?.timer);
            const edit = {label, retry, payload};
            pending.set(id, edit);
            label.textContent = trUI("Saving…"); retry.hidden = true;
            if (question.type == "text" && !answer.skipped) edit.timer = setTimeout(() => send(id), 300);
            else send(id);
            paint();
        }});
    }
    async function move(delta) {
        const panel = root.querySelector(".sv-take");
        panel.inert = true;
        await Promise.all([...pending.keys()].map(send));
        if (!root.isConnected) return;
        panel.inert = false;
        if (pending.size) return;
        if (!delta) {state.view = "list"; return _view();}
        section += delta;
        paint();
        panel.scrollIntoView({block: "start"});
    }
    byAction("previous").onclick = () => move(-1);
    byAction("next").onclick = () => move(1);
    byAction("exit").onclick = () => move(0);
    byAction("submit").onclick = async () => {
        if (progress.submitted) return move(0);
        const confirmed = await states.confirmAction({title: trUI("Submit the survey?"),
            body: survey.mode == "attributed" ? trUI("Your name is attached. You can edit your answers until close.") :
                trUI("You cannot change or withdraw your answers after submission."),
            collateral: [...questions.values()].some(q => q.type == "text") ? [response.free_text_warning] : [],
            confirmLabel: trUI("Submit")});
        if (!confirmed || !root.isConnected || pending.size) return;
        const panel = root.querySelector(".sv-take");
        panel.inert = true;
        try {
            const submitted = await submitSurvey(params, (op, data) => _rest(op, data, true));
            if (root.isConnected) _receipt(root, submitted);
        } catch (err) {
            panel.inert = false;
            if (root.isConnected) states.toast({message: err.message, ms: 8000});
        }
    };
    paint();
}

// ---------------------------------------------------------------------------
// Q4 — results, aggregate by construction
// ---------------------------------------------------------------------------

// Poll only a mounted, visible view. Wait for each request before scheduling
// the next, and discard replies if the user navigated away in the meantime.
function _followResults(panel, op, params, update) {
    const poll = async () => {
        if (!panel.isConnected) return;
        if (!document.hidden) {
            const next = await _rest(op, params).catch(() => null);
            if (!panel.isConnected || !await update(next)) return;
        }
        setTimeout(poll, 10000);
    };
    setTimeout(poll, 10000);
}

function _progressLabel(run) {
    if (run?.participation) return distribution.progressLabel(run.participation, run.status == "published");
    if (run?.responded != null) return trUI("Respondents") + " · " + run.responded;
    if (run?.has_submissions === true) return trUI("Responses received");
    if (run?.has_submissions === false) return trUI("Waiting for responses");
    return trUI("Response count hidden");
}

function _showResultsFailure(root) {
    root.innerHTML = states.error({title: trUI("Couldn't load surveys"), what: trUI("Results are not available."),
        safe: trUI("Checking again automatically in 10 seconds.")});
    states.bind(root, {retry: () => _view()});
    return true;
}

async function _resultsList(root) {
    root.innerHTML = states.loading({rows: 3});
    const first = await _rest("results_list").catch(() => null);
    if (!root.isConnected) return;
    let previous;
    const update = next => {
        if (!next) {
            previous = undefined;
            return _showResultsFailure(root);
        }
        const current = JSON.stringify(next.surveys);
        if (current != previous) _renderResultsList(root, next.surveys);
        previous = current;
        // HR may already be here when another publisher opens a survey.
        return state.canManage || next.surveys.some(s => s.status == "published");
    };
    if (update(first)) _followResults(root, "results_list", {}, update);
}

function _renderResultsList(root, surveys) {
    root.innerHTML = `<div class="sv-band">
        <div class="tr-band-title"><h2>${trUI("Survey results")}</h2></div>
        ${surveys.map((survey, i) => `<div class="sv-card">
            <div class="sv-card-top">
                <span class="sv-mode m-${states.esc(survey.mode)}">${states.esc(statusLabel(survey.mode))}</span>
                <span class="t2 sm">${survey.status == "published" ? trUI`Closes ${states.esc(survey.closes_on)}` :
                    _stage(survey.status) + " · " + states.esc(survey.closes_on)}</span>
                ${survey.status == "published" || survey.participation || survey.responded != null ?
                    `<span class="sm push" role="status">${states.esc(_progressLabel(survey))}</span>` : ""}
            </div>
            <div class="row wrap"><h3 class="grow">${states.esc(survey.title)} · v${survey.version}</h3>
                <button class="btn" data-result-index="${i}">${trUI("See results")}</button></div>
        </div>`).join("") || `<div class="tr-empty">${trUI("No closed surveys are available to you yet.")}</div>`}
        </div>`;
    for (const button of root.querySelectorAll("[data-result-index]")) button.onclick = () => {
        const survey = surveys[button.dataset.resultIndex];
        state.view = "results"; state.code = survey.survey_code; state.resultVersion = survey.version;
        _view();
    };
}

async function _results(root) {
    const params = resultParams(state.code, state.resultVersion);
    root.innerHTML = `<div class="sv-band">${states.loading({rows: 4})}</div>`;
    const response = await _rest("results", params);
    if (!root.isConnected) return;
    root.innerHTML = `<button class="tr-back" data-sv="exit">← ${state.tab == "manage" ? trUI("Build &amp; publish") :
        state.tab == "results" ? trUI("Results") : trUI("Surveys")}</button><div data-sv-detail></div>`;
    root.querySelector("[data-sv=exit]").onclick = () => {state.view = "list"; _view();};
    const panel = root.querySelector("[data-sv-detail]");
    const update = result => {
        if (!result) {
            previous = undefined;
            return _showResultsFailure(panel);
        }
        const html = _resultsHtml(result);
        if (html != previous) panel.innerHTML = html;
        previous = html;
        return result.survey?.status == "published";
    };
    let previous;
    if (update(response)) _followResults(panel, "results", params, update);
}

function _resultsHtml(response) {
    const live = response.survey?.status == "published";
    if (!response.survey) return distribution.participation(response);
    return `
        <div class="sv-card">
            <div class="sv-card-top">
                <span class="sv-mode m-${response.survey.mode}">${states.esc(
                    statusLabel(response.survey.mode))}</span>
                <span class="t2 sm">${live ? trUI`Closes ${states.esc(response.survey.closes_on)}` :
                    trUI`Closed ${states.esc(response.survey.closes_on)}`}</span>
                <span class="push"></span>
                ${response.floor_met ? distribution.responseRate(response.response_rate) : ""}
            </div>
            <h2 style="margin-top:8px">${states.esc(response.survey.title)} · v${response.survey.version}</h2>
            ${!response.floor_met ? distribution.participation(response) : ""}
            ${live ? `<p class="sm t2">${trUI("Updates automatically every 10 seconds.")} ${response.survey.mode == "attributed" ?
                trUI("Written responses are available to the owner after closing.") : response.grouped_preview ?
                trUI("Live charts keep five answers in reserve for privacy. Final charts include questions with at least five answers.") : ""}</p>` : ""}
            ${response.owner_response ? `
                <div class="sv-owner">
                    <div class="up t3">${trUI("What we're doing about it")}</div>
                    <p class="sm" style="margin-top:6px">${states.esc(response.owner_response)}</p>
                </div>` : response.owner_response_missing ? `
                <div class="sv-owner missing">
                    <p class="sm">${trUI("No owner response has been added.")}</p>
                </div>` : ""}
        </div>` + (!response.floor_met ? "" : `
        <div class="sv-band">
            <div class="tr-band-title"><span class="code">${trUI("Answers by question")}</span></div>
            ${response.distributions.length ? response.distributions.map(q =>
                distribution.question({...q, grouped_preview: response.grouped_preview})).join("") :
                `<div class="tr-empty">${trUI("Results are not available.")}</div>`}
        </div>
        ${response.survey.mode == "attributed" && response.free_text?.length ? `
        <div class="sv-band">
            <div class="tr-band-title"><span class="code">${trUI("Written responses")}</span>
                <span class="t2 sm">${trUI("Only the survey owner may read these comments. Each view is logged.")}</span></div>
            ${response.free_text.map(item => `<div class="sv-freetext sm"><b>${states.esc(response.distributions.find(q => q.question_id == item.question_id)?.text)}</b><br>${states.esc(item.value)}</div>`).join("")}
        </div>` : ""}`);
}

// ---------------------------------------------------------------------------
// Q5 — build & publish: the owner's tools, gated on survey.publish
// ---------------------------------------------------------------------------

async function _manage(root) {
    root.innerHTML = states.loading({rows: 3});
    try {
        const board = await _rest("manage_list");
        if (root.isConnected) _renderManage(root, board);
    } catch (error) {
        if (!root.isConnected) return;
        root.innerHTML = states.error({title: trUI("Couldn't load the survey builder"), what: error.message});
        states.bind(root, {retry: () => _manage(root)});
    }
}

const _stage = status => ({draft: trUI("Draft"), in_review: trUI("In review"), published: trUI("Published"), closed: trUI("Closed"),
    results_published: trUI("Results published"), withdrawn: trUI("Withdrawn")}[status] || status);
const _visibility = value => value == "owner" ? trUI("Survey owner") : trUI("HR and everyone invited");
const _button = (action, label, style = "") =>
    `<button type="button" class="btn sm ${style}" data-sv="${action}">${states.esc(label)}</button>`;

function _renderManage(root, board) {
    const {drafts, surveys, versions} = board;
    const hasDraft = code => drafts.some(row => row.survey_code == code);
    root.innerHTML = `<div class="sv-band sv-builder">
        <div class="row wrap"><h2>${trUI("Survey builder")}</h2>${_button("new", trUI("+ New survey"), "pri push")}</div>
        <div class="tr-card">
            <div class="up t3">${trUI("Drafts and reviews")}</div>
            ${drafts.map(draft => `<div class="tr-track-row sv-manage-row" data-manage-row="${states.esc(draft.survey_code)}">
                <span class="grow"><b>${states.esc(draft.title)}</b> · ${states.esc(draft.survey_code)}</span>
                <span class="sm t2">${states.esc(_stage(draft.status))}</span>
                ${_button("edit-draft", draft.status == "in_review" ? trUI("Open review") : trUI("Edit draft"))}</div>`).join("") ||
                `<span class="t2 sm">${trUI("No drafts yet.")}</span>`}
        </div>
        <div class="tr-card">
            <div class="up t3">${trUI("Published surveys")}</div>
            ${surveys.map(survey => _manageRow(survey, hasDraft(survey.survey_code))).join("") ||
                `<span class="t2 sm">${trUI("No surveys published yet.")}</span>`}
        </div>
    </div>`;
    // Refresh progress in place without replacing dates, reasons or owner drafts.
    const panel = root.querySelector(".sv-builder");
    const counters = [...panel.querySelectorAll("[data-sv-progress]")];
    if (counters.length) _followResults(panel, "results_list", {}, async next => {
        let refreshed;
        for (const counter of counters) {
            if (!counter.isConnected) continue;
            const row = counter.closest("[data-manage-row]");
            const run = next?.surveys.find(s => s.survey_code == row.dataset.manageRow && s.version == counter.dataset.svProgress);
            if (next && run?.status != "published") {
                // Another publisher may have closed or withdrawn this version.
                refreshed ||= await _rest("manage_list").catch(() => null);
                if (!panel.isConnected) return false;
                if (!refreshed) {
                    counter.textContent = trUI("Checking again automatically in 10 seconds.");
                    return true;
                }
                const latest = refreshed.surveys.find(s => s.survey_code == row.dataset.manageRow && s.version == counter.dataset.svProgress);
                if (latest) {
                    Object.assign(surveys.find(s => s.survey_code == latest.survey_code), latest);
                    row.outerHTML = _manageRow(latest, hasDraft(latest.survey_code));
                } else row.remove();
            } else counter.textContent = next ? _progressLabel(run) : trUI("Checking again automatically in 10 seconds.");
        }
        return counters.some(counter => counter.isConnected);
    });
    _bindBuilder(root, async (action, button) => {
        if (action == "new") return _composer(root, board, _blankDraft());
        const row = button.closest("[data-manage-row]");
        const survey_code = row.dataset.manageRow;
        const current = surveys.find(s => s.survey_code == survey_code);
        if (action == "edit-draft") {
            const draft = drafts.find(d => d.survey_code == survey_code);
            return _composer(root, board, _copyDraft(draft), draft.status == "in_review" ? draft : null);
        }
        if (action == "new-version") {
            const published = versions.find(v => v.survey_code == survey_code && v.version == current.version);
            if (!published) throw new Error(trUI("This version is unavailable. Refresh the survey list."));
            const draft = _copyDraft(published);
            draft.status = "draft"; draft.basedOn = current.version;
            draft.opens_on = _today(); draft.closes_on = "";
            return _composer(root, board, draft);
        }
        if (action == "results") {
            state.view = "results"; state.code = survey_code; state.resultVersion = current.version;
            return _view();
        }
        const target = {survey_code, version: current.version};
        if (action == "extend") {
            const new_closes_on = row.querySelector("[data-sv-extend]").value;
            if (!new_closes_on || new_closes_on <= current.closes_on) throw new Error(trUI("Choose a later closing date."));
            await _rest("extend_close", {...target, new_closes_on});
        } else if (action == "close") {
            if (!await states.confirmAction({title: trUI("Close this survey?"), body: trUI("People will no longer be able to answer."),
                confirmLabel: trUI("Close survey")})) return;
            await _rest("close", target);
        } else if (action == "publish-results") {
            const owner_response = row.querySelector("[data-sv-response]").value.trim();
            if (!await states.confirmAction({title: trUI("Publish results?"), body: _visibility(current.results_visible_to) +
                trUI(" will be able to view the results."), collateral: owner_response ? [] : [trUI("No owner response has been added.")],
                confirmLabel: trUI("Publish results")})) return;
            await _rest("publish_results", {...target, owner_response});
        } else if (action == "withdraw") {
            const reason = row.querySelector("[data-sv-reason]").value.trim();
            if (!reason) throw new Error(trUI("Enter a reason for withdrawing this survey."));
            if (!await states.confirmDestructive({title: trUI("Withdraw this survey?"),
                body: trUI("Responses will be destroyed immediately."), confirmLabel: trUI("Withdraw")})) return;
            await _rest("withdraw", {...target, reason});
        } else return;
        if (root.isConnected) await _manage(root);
    });
}

function _bindBuilder(root, handler) {
    const panel = root.querySelector(".sv-builder");
    panel.onclick = async event => {
        const button = event.target.closest("[data-sv]");
        if (!button || panel.inert) return;
        panel.inert = true;
        try {await handler(button.dataset.sv, button);}
        catch (error) {
            if (!error.handled) states.toast({message: error.message, ms: 8000});
        } finally {panel.inert = false;}
    };
}

const _manageRow = (survey, hasDraft) => `
    <div class="tr-track-row sv-manage-row" data-manage-row="${states.esc(survey.survey_code)}">
        <div class="grow"><b>${states.esc(survey.title)}</b> · v${states.esc(survey.version)}
            <span class="sv-mode m-${states.esc(survey.mode)}">${states.esc(statusLabel(survey.mode))}</span>
            <div class="sm t2">${states.esc(_stage(survey.status))} · ${states.esc(survey.opens_on)} – ${states.esc(survey.closes_on)}
            · ${survey.can_view_results && survey.status == "published" ?
                `<span data-sv-progress="${survey.version}" role="status">${states.esc(_progressLabel(survey))}</span>` :
                states.esc(_progressLabel(survey))}
            ${survey.invited != null ? " · " + trUI("Invited") + " " + survey.invited : ""}
            ${survey.withdrawn_reason ? " · " + states.esc(survey.withdrawn_reason) : ""}</div></div>
        <div class="sv-manage-actions">
            ${!hasDraft && survey.status != "withdrawn" ? _button("new-version", trUI("New version")) : ""}
            ${survey.status == "published" ? `
                <label class="tw-field">${trUI("New close date")}
                    <input class="inp" required type="date" data-sv-extend aria-label="${trUI("New close date")}"></label>
                ${_button("extend", trUI("Extend"))}${_button("close", trUI("Close survey"))}` : ""}
            ${survey.can_view_results ? _button("results", trUI("Results")) : ""}
            ${survey.is_owner && survey.status == "closed" ? `
                <label class="tw-field">${trUI("What we're doing about it")}
                    <input class="inp" data-optional data-sv-response placeholder="${trUI("What we're doing about it")}"></label>
                ${_button("publish-results", trUI("Publish results"), "pri")}` : ""}
            ${survey.status != "withdrawn" ? `<details><summary>${trUI("Withdraw")}</summary>
                <label class="tw-field">${trUI("Reason")}
                    <input class="inp" required data-sv-reason placeholder="${trUI("Reason")}"></label>${_button("withdraw", trUI("Withdraw"), "danger")}</details>` : ""}
        </div>
    </div>`;

// Keep the editor's local controls separate from the server's versioned question schema.
const _blankQuestion = () => ({type: "scale", text: "", required: false,
    low: trUI("1 disagree"), high: trUI("5 agree"), choices: ["", ""]});
const _blankSection = () => ({title: "", questions: [_blankQuestion()]});
const _blankDraft = () => ({title: "", code: "", mode: "confidential", opens_on: _today(), closes_on: "",
    jurisdictions: "", roles: {employee: false, lead: false, hr: false, admin: false},
    include_contractors: false, results_visible_to: "invited", status: "draft", sections: [_blankSection()]});

function _copyQuestion(question) {
    const item = {..._blankQuestion(), text: question.text, type: question.type, required: !!question.required};
    if (question.type == "choice") {
        item.choices = question.options.map(option => option.text ?? option.label ?? option.code);
        while (item.choices.length < 2) item.choices.push("");
    }
    if (question.type == "scale") {
        if (question.options?.length >= 2) {
            item.scale = question.options;
            item.low = item.scale[0].label ?? String(item.scale[0].value);
            item.high = item.scale.at(-1).label ?? String(item.scale.at(-1).value);
        }
    }
    return item;
}

function _copyDraft(survey) {
    const draft = _blankDraft();
    for (const role of survey.audience.roles || []) draft.roles[role] = true;
    return {...draft, code: survey.survey_code, title: survey.title, mode: survey.mode, revision: survey.revision,
        status: survey.status, opens_on: survey.opens_on, closes_on: survey.closes_on,
        results_visible_to: survey.results_visible_to, jurisdictions: (survey.audience.jurisdictions || []).join(", "),
        include_contractors: !!survey.audience.include_contractors, contract_types: survey.audience.contract_types,
        sections: survey.sections.map(s => ({title: s.title, questions: s.questions.map(_copyQuestion)}))};
}

function _questionData(q, id) {
    const question = {id, text: q.text.trim(), type: q.type, required: !!q.required};
    if (q.type == "scale") {
        const options = q.scale || [1, 2, 3, 4, 5].map(value => ({value}));
        question.options = options.map(({value, label}, i) => ({value,
            label: (i == 0 ? q.low.trim() : i == options.length - 1 ? q.high.trim() : label) || String(value)}));
    }
    if (q.type == "choice") question.options = q.choices.map((choice, i) => ({code: "c" + (i+1), text: choice.trim()}));
    return question;
}

function _surveyData(draft) {
    const audience = {include_contractors: draft.include_contractors,
        jurisdictions: draft.jurisdictions.split(",").map(j => j.trim().toUpperCase()).filter(Boolean),
        roles: Object.keys(draft.roles).filter(role => draft.roles[role])};
    if (draft.contract_types && !draft.include_contractors) audience.contract_types = draft.contract_types;
    return {title: draft.title.trim(), survey_code: draft.code, mode: draft.mode, revision: draft.revision,
        audience, opens_on: draft.opens_on, closes_on: draft.closes_on, results_visible_to: draft.results_visible_to,
        sections: draft.sections.map((section, si) => ({id: `s${si + 1}`, title: section.title.trim() || trUI`Section ${si + 1}`,
            questions: section.questions.map((q, qi) => _questionData(q, `s${si + 1}q${qi + 1}`))}))};
}

const _presets = [
    {name: trUI("Agreement"), question: {type: "scale", text: trUI("I have the resources I need to do my work."),
        options: [1, 2, 3, 4, 5].map(value => ({value,
            label: value == 1 ? trUI("Strongly disagree") : value == 5 ? trUI("Strongly agree") : String(value)}))}},
    {name: trUI("Working arrangements"), question: {type: "choice", text: trUI("Where do you work most often?"),
        options: [{text: trUI("Home")}, {text: trUI("Office")}, {text: trUI("Elsewhere")}]}},
    {name: trUI("Open feedback"), question: {type: "text", text: trUI("What would you like to see change?")}}
];

function _composer(root, board, draft, review = null) {
    const versions = draft.basedOn || draft.revision ? board.versions.filter(v => v.survey_code == draft.code) : [];
    const templates = [..._presets, ...board.templates];
    const checks = review?.checks || [];
    const warned = checks.some(c => c.severity == "warn");
    const ready = draft.status == "in_review";
    const priorOpen = board.surveys.some(s => s.survey_code == draft.code && s.status == "published");
    root.innerHTML = `<div class="tr-card sv-builder">
        <div class="row wrap"><h2>${draft.revision ? states.esc(draft.title) : versions.length ? trUI("New version") : trUI("New survey")}</h2>
            <span class="chip" data-stage>${states.esc(_stage(draft.status))}</span>
            ${_button("composer-close", trUI("Back to surveys"), "push")}</div>
        <div class="row wrap">
            <label class="grow sm">${trUI("Title")}<input class="inp" required id="sv-b-title" placeholder="${trUI("Title")}" value="${states.esc(draft.title)}"></label>
            <label class="sm">${trUI("Survey code")}<input class="inp" required id="sv-b-code" placeholder="${trUI("survey-code")}"
                value="${states.esc(draft.code)}" ${draft.revision || versions.length ? "readonly" : ""}></label>
            <label class="sm">${trUI("Opens")}<input class="inp" required type="date" id="sv-b-opens" value="${states.esc(draft.opens_on)}"></label>
            <label class="sm">${trUI("Closes")}<input class="inp" required type="date" id="sv-b-closes" value="${states.esc(draft.closes_on)}"></label>
        </div>
        <div class="up t3">${trUI("Confidentiality · fixed at publication")}</div>
        <div class="sv-mode-pick">
            ${Object.entries(board.mode_contracts).map(([key, contract]) => `
                <label class="sv-mode-opt${draft.mode == key ? " on" : ""}">
                    <input type="radio" name="sv-b-mode" value="${states.esc(key)}"${draft.mode == key ? " checked" : ""}>
                    <span><b>${states.esc(trUI(contract.label))}</b><br><span class="sm t2">${states.esc(trUI(contract.promise))}</span></span>
                </label>`).join("")}
        </div>
        <div class="row wrap">
            <label class="grow sm">${trUI("Audience by jurisdiction")}<input class="inp" data-optional id="sv-b-juris"
                placeholder="${trUI("Comma-separated codes, blank for all")}" value="${states.esc(draft.jurisdictions)}"></label>
            <label class="sm">${trUI("Results visible to")}<select class="inp" required id="sv-b-visibility">
                ${["invited", "owner"].map(value => `<option value="${value}" ${draft.results_visible_to == value ?
                    "selected" : ""}>${_visibility(value)}</option>`).join("")}</select></label>
        </div>
        <div class="row wrap">
            <span class="sm t2">${trUI("Roles · leave blank for all")}</span>
            ${Object.keys(draft.roles).map(role => `<label class="build-check">
                <input type="checkbox" id="sv-b-role-${states.esc(role)}"${draft.roles[role] ? " checked" : ""}> ${states.esc(statusLabel(role))}</label>`).join("")}
            <label class="build-check"><input type="checkbox" id="sv-b-contractors"${draft.include_contractors ? " checked" : ""}> ${trUI("Include contractors")}</label>
        </div>
        <div class="row wrap"><div class="up t3">${trUI("Questions")}</div>
            ${draft.mode != "attributed" ? `<span class="sm t2">${trUI("Only attributed surveys can require answers.")}</span>` : ""}</div>
        ${draft.sections.map((section, si) => _sectionHtml(section, si, draft.mode, templates)).join("")}
        <div class="row wrap">${_button("add-section", trUI("+ Section"))}</div>
        <div class="row wrap">
            ${_button("preview", trUI("Preview as respondent"))}
            ${versions.length ? `<label class="tw-field">${trUI("Published version")}<select class="inp" data-optional id="sv-b-version" aria-label="${trUI("Published version")}">${versions.map((v, i) =>
                `<option value="${i}">${trUI`Published v${states.esc(v.version)}`}</option>`).join("")}</select></label>${_button("compare", trUI("Compare"))}` : ""}
            ${_button("save-draft", trUI("Save draft"), "push")}${_button("review", ready ? trUI("Recheck") : trUI("Request review"), "pri")}
        </div>
        <div data-inspection></div>
        <div data-validation role="alert"></div>
        ${review ? `<div class="sv-band sv-brief" data-checks>
            <b>${trUI`${states.esc(_stage(draft.status))} · ${states.esc(review.audience_count)} people in scope`}</b>
            ${checks.map(c => `<p class="sm"><b>${c.severity == "block" ? trUI("Blocked") : trUI("Warning")}</b> · ${states.esc(c.message)}</p>`).join("") ||
                `<p class="sm">${trUI("Audience and privacy checks passed.")}</p>`}
            ${ready && priorOpen ? `<p class="sm">${trUI("Close the previous survey before publishing this version.")}</p>` : ""}
            ${ready && !priorOpen ? `<div class="row wrap">
                ${warned ? `<label class="build-check"><input type="checkbox" id="sv-b-ack"> ${trUI("I have reviewed and accept the warnings.")}</label>` : ""}
                ${_button("publish", trUI("Publish"), "pri push")}</div>` : ""}
        </div>` : ""}
    </div>`;
    _wireComposer(root, board, draft, versions, templates);
}

function _sectionHtml(section, si, mode, templates) {
    return `<div class="build-section" data-section="${si}">
        <div class="row wrap"><span class="up t3">${trUI`Section ${si + 1}`}</span>
            <label class="tw-field grow">${trUI("Section title")}
                <input class="inp" data-optional placeholder="${trUI("Section title")}" data-sec-title value="${states.esc(section.title)}"></label>
            ${_button("remove-section", trUI("Remove section"))}</div>
        ${section.questions.map((q, qi) => _questionHtml(q, qi, mode)).join("")}
        <div class="row wrap">${_button("add-question", trUI("+ Question"))}
            <label class="tw-field">${trUI("Question template")}
                <select class="inp" data-optional data-sv-template aria-label="${trUI("Question template")}">
                    ${templates.map(({name}, i) => `<option value="${i}">${states.esc(name)}</option>`).join("")}
                </select></label>${_button("use-template", trUI("Use template"))}</div>
    </div>`;
}

function _questionHtml(q, qi, mode) {
    return `<div class="build-q" data-qi="${qi}">
        <div class="row wrap">
            <label class="tw-field grow">${trUI("Question text")}
                <input class="inp" required placeholder="${trUI("Question text")}" data-q-text value="${states.esc(q.text)}"></label>
            <label class="tw-field">${trUI("Question type")}
                <select class="inp" required data-q-type aria-label="${trUI("Question type")}">
                    <option value="scale"${q.type == "scale" ? " selected" : ""}>${trUI`Scale ${q.scale ? states.esc(q.scale[0].value + "–" + q.scale.at(-1).value) : "1–5"}`}</option>
                    <option value="choice"${q.type == "choice" ? " selected" : ""}>${trUI("Choice")}</option>
                    <option value="text"${q.type == "text" ? " selected" : ""}>${trUI("Free text")}</option>
                </select></label>
            <label class="build-check"><input type="checkbox" data-q-required${q.required ? " checked" : ""}${mode != "attributed" ?
                " disabled" : ""}> ${trUI("Required")}</label>
            ${_button("remove-question", trUI("Remove"))}
        </div>
        ${q.type == "scale" ? `<div class="row wrap">
            <label class="tw-field grow">${trUI("Low label")}
                <input class="inp" data-optional aria-label="${trUI("Low label")}" placeholder="${trUI("Low label")}" data-q-low value="${states.esc(q.low)}"></label>
            <label class="tw-field grow">${trUI("High label")}
                <input class="inp" data-optional aria-label="${trUI("High label")}" placeholder="${trUI("High label")}" data-q-high value="${states.esc(q.high)}"></label>
        </div>` : ""}
        ${q.type == "choice" ? `<div class="build-opts">
            ${q.choices.map((choice, ci) => `<div class="row" data-oi="${ci}">
                <label class="tw-field grow">${trUI`Option ${ci + 1}`}
                    <input class="inp" required placeholder="${trUI`Option ${ci + 1}`}" data-q-opt value="${states.esc(choice)}"></label>
                ${q.choices.length > 2 ? _button("remove-option", trUI("Remove option")) : ""}
            </div>`).join("")}
            ${_button("add-option", trUI("+ Option"))}
        </div>` : ""}
        ${q.type == "text" ? `<span class="sm t3">${trUI("Respondents will see a warning about identifying details.")}</span>` : ""}
        <div class="row wrap"><label class="tw-field">${trUI("Template name")}<input class="inp" data-optional placeholder="${trUI("Template name")}" data-template-name value="${states.esc(q.templateName)}"></label>
            ${_button("save-template", trUI("Save as template"))}</div>
    </div>`;
}

function _previewHtml(survey, contract) {
    let index = 0;
    return `<div class="sv-band">
        <div class="up t3">${trUI("Respondent preview · answers here will not be saved")}</div>
        <h3>${states.esc(survey.title)}</h3>
        <div class="sv-footer sm">${states.esc(trUI(contract.promise))}
            <span>${trUI`Closes ${states.esc(survey.closes_on)} · Results visible to ${_visibility(survey.results_visible_to)}`}</span></div>
        ${survey.sections.map(section => `<div class="sv-section">
            <div class="up t3">${states.esc(section.title)}</div>
            ${section.questions.map(q => questionCard.render(q, {index: ++index, skipAllowed: !q.required})).join("")}
        </div>`).join("")}</div>`;
}

function _compareHtml(older, draft) {
    function rows(version) {
        const {audience} = version;
        return [version.title, version.mode, version.opens_on + " – " + version.closes_on,
            (audience.jurisdictions?.join(", ") || trUI("All jurisdictions")) + " · " +
            (audience.roles?.join(", ") || trUI("All roles")) + (audience.include_contractors ? trUI(" · Contractors included") : ""),
            trUI("Results · ") + _visibility(version.results_visible_to),
            ...version.sections.flatMap((section, i) => [trUI`Section ${i + 1} · ${section.title}`,
                ...section.questions.map(q => [q.text, q.type, q.required ? trUI("Required") : trUI("Optional"),
                    ...(q.options || []).map(o => o.label || o.text || o.code || o.value)].join(" · "))])];
    }
    const a = rows(older), b = rows(draft);
    return `<div class="sv-compare sm">
        <b>${trUI`Published v${states.esc(older.version)}`}</b><b>${trUI("Current draft")}</b>
        ${Array.from({length: Math.max(a.length,b.length)}, (_,i) =>
            `<div>${states.esc(a[i] ?? "—")}</div><div class="${a[i] != b[i] ? "changed" : ""}">${states.esc(b[i] ?? "—")}</div>`).join("")}
    </div>`;
}

function _wireComposer(root, board, draft, versions, templates) {
    const editor = root.querySelector(".sv-builder");
    const inspect = root.querySelector("[data-inspection]");
    const validation = root.querySelector("[data-validation]");
    const publish = root.querySelector("[data-sv=publish]");
    const ack = root.querySelector("#sv-b-ack");
    if (ack) {
        publish.disabled = true;
        ack.onchange = () => {publish.disabled = !ack.checked;};
    }
    const redraw = () => _composer(root, board, draft);
    editor.oninput = event => {
        if (event.target.closest("[data-inspection], [data-checks], [data-sv-template], [data-template-name], #sv-b-version")) return;
        draft.dirty = true;
        draft.status = "draft";
        editor.querySelector("[data-stage]").textContent = trUI("Unsaved changes");
        editor.querySelector("[data-checks]")?.remove();
        inspect.replaceChildren();
        validation.textContent = "";
    };
    editor.onchange = event => {
        if (!event.target.matches("[name=sv-b-mode], [data-q-type]")) return;
        _syncDraft(root, draft);
        redraw();
    };
    root.querySelector("#sv-b-version")?.addEventListener("change", () => inspect.replaceChildren());

    _bindBuilder(root, async (action, button) => {
        _syncDraft(root, draft);
        const section = draft.sections[button.closest("[data-section]")?.dataset.section];
        const qi = button.closest("[data-qi]")?.dataset.qi;
        const question = section?.questions[qi];
        const data = _surveyData(draft);
        const target = {survey_code: draft.code, revision: draft.revision};
        const fail = message => {validation.textContent = message; validation.scrollIntoView({block: "nearest"});};
        if (action == "composer-close") {
            if (draft.dirty && !await states.confirmAction({title: trUI("Discard unsaved changes?"), confirmLabel: trUI("Discard")})) return;
            return _manage(root);
        }
        if (action == "preview" || action == "compare") {
            inspect.innerHTML = action == "preview" ? _previewHtml(data, board.mode_contracts[draft.mode]) :
                _compareHtml(versions[root.querySelector("#sv-b-version").value], data);
            for (const card of inspect.querySelectorAll("[data-question]")) questionCard.wire(card);
            inspect.scrollIntoView({block: "start"});
            return;
        }
        if (action == "publish") {
            if (!await states.confirmAction({title: trUI("Publish this survey?"), body: trUI("The confidentiality setting will be fixed for this version."),
                collateral: [draft.title, draft.opens_on + " – " + draft.closes_on, _visibility(draft.results_visible_to)],
                confirmLabel: trUI("Publish")})) return;
            await _rest("publish", {...target, acknowledge_warnings: !!ack?.checked});
            states.toast({message: trUI("Survey published.")});
            if (root.isConnected) await _manage(root);
            return;
        }
        if (action == "save-template") {
            if (!question.templateName || !question.text.trim()) return fail(trUI("Enter a template name and a question."));
            await _rest("save_template", {name: question.templateName, question: _questionData(question, "q1")});
            const fresh = await _rest("manage_list");
            if (!root.isConnected) return;
            question.templateName = "";
            _composer(root, fresh, draft, draft.status == "in_review" ? fresh.drafts.find(d => d.survey_code == draft.code) : null);
            states.toast({message: trUI("Template saved.")});
            return;
        }
        if (action == "review" || action == "save-draft") {
            if (!data.title || !/^[a-z0-9-]{2,64}$/.test(data.survey_code))
                return fail(trUI("Enter a title and a code of 2–64 lowercase letters, digits or dashes."));
            if (!draft.revision && !versions.length && [...board.drafts, ...board.surveys].some(s => s.survey_code == draft.code))
                return fail(trUI("That code already exists. Open its draft or create a new version."));
            if (action == "review") {
                if (!data.opens_on || data.closes_on <= data.opens_on) return fail(trUI("Set a closing date after the opening date."));
                if (data.closes_on < _today()) return fail(trUI("Choose a closing date that has not passed."));
                if (!data.sections.length || data.sections.some(s => !s.questions.length || s.questions.some(q => !q.text ||
                    (q.type == "choice" && (q.options.length < 2 || q.options.some(o => !o.text))))))
                    return fail(trUI("Each section needs a question. Complete all questions and choice options."));
            }
            if (!draft.revision || draft.dirty) {
                const saved = await _rest("save_draft", data);
                draft.revision = target.revision = saved.draft.revision;
                draft.status = saved.draft.status;
                draft.dirty = false;
            }
            if (action == "save-draft") {
                states.toast({message: trUI("Draft saved.")});
                if (root.isConnected) await _manage(root);
            } else {
                const review = await _rest("request_review", target);
                if (!root.isConnected) return;
                _composer(root, board, _copyDraft(review.draft), review);
                root.querySelector("[data-checks]").scrollIntoView({block: "nearest"});
            }
            return;
        }
        if (action == "add-section") draft.sections.push(_blankSection());
        else if (action == "remove-section") draft.sections.splice(draft.sections.indexOf(section), 1);
        else if (action == "add-question") section.questions.push(_blankQuestion());
        else if (action == "remove-question") section.questions.splice(qi, 1);
        else if (action == "add-option") question.choices.push("");
        else if (action == "remove-option") question.choices.splice(button.closest("[data-oi]").dataset.oi, 1);
        else if (action == "use-template") {
            const select = button.closest("[data-section]").querySelector("[data-sv-template]");
            const item = _copyQuestion(templates[select.value].question);
            if (draft.mode != "attributed") item.required = false;
            if (section.questions.length == 1 && !section.questions[0].text.trim()) section.questions[0] = item;
            else section.questions.push(item);
        } else return;
        draft.dirty = true;
        draft.status = "draft";
        redraw();
    });
}

function _syncDraft(root, d) {
    const field = id => root.querySelector(`#${CSS.escape(id)}`);
    if (field("sv-b-title")) d.title = field("sv-b-title").value;
    if (field("sv-b-code")) d.code = field("sv-b-code").value.trim().toLowerCase();
    if (field("sv-b-opens")) d.opens_on = field("sv-b-opens").value;
    if (field("sv-b-closes")) d.closes_on = field("sv-b-closes").value;
    if (field("sv-b-juris")) d.jurisdictions = field("sv-b-juris").value;
    d.results_visible_to = field("sv-b-visibility").value;
    const modeInput = root.querySelector("input[name=\"sv-b-mode\"]:checked");
    if (modeInput) d.mode = modeInput.value;
    for (const role of Object.keys(d.roles)) if (field(`sv-b-role-${role}`)) d.roles[role] = field(`sv-b-role-${role}`).checked;
    if (field("sv-b-contractors")) d.include_contractors = field("sv-b-contractors").checked;

    for (const secEl of root.querySelectorAll(".build-section")) {
        const section = d.sections[Number(secEl.getAttribute("data-section"))];
        if (!section) continue;
        const title = secEl.querySelector("[data-sec-title]");
        if (title) section.title = title.value;
        for (const qEl of secEl.querySelectorAll(".build-q")) {
            const q = section.questions[Number(qEl.getAttribute("data-qi"))];
            if (!q) continue;
            q.text = qEl.querySelector("[data-q-text]")?.value ?? q.text;
            q.type = qEl.querySelector("[data-q-type]")?.value ?? q.type;
            q.required = d.mode == "attributed" && qEl.querySelector("[data-q-required]").checked;
            q.templateName = qEl.querySelector("[data-template-name]").value.trim();
            const low = qEl.querySelector("[data-q-low]"); if (low) q.low = low.value;
            const high = qEl.querySelector("[data-q-high]"); if (high) q.high = high.value;
            for (const optEl of qEl.querySelectorAll("[data-oi]")) {
                const opt = optEl.querySelector("[data-q-opt]");
                if (opt) q.choices[Number(optEl.getAttribute("data-oi"))] = opt.value;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// tokens: the client-held resume keys, kept out of the server's hands
// ---------------------------------------------------------------------------

const _registry = () => TOKEN_REGISTRY + JSON.stringify([_me().org, _me().id]);
const _tokens = () => {
    try {return JSON.parse(localStorage.getItem(_registry()) || "{}") || {};}
    catch {return {};}
};

function _uniqueId() {
    // getRandomValues also works on intranet origins where randomUUID is unavailable.
    return Array.from(crypto.getRandomValues(new Uint8Array(20)), b => b.toString(16).padStart(2, "0")).join("");
}

function _token({survey_code, version}) {
    const registry = _tokens();
    if (registry[survey_code]?.version == version) return registry[survey_code].token;
    const token = _uniqueId();
    const next = {...registry, [survey_code]: {version, token}};
    try {localStorage.setItem(_registry(), JSON.stringify(next));}
    catch {throw new Error(trUI("Allow browser storage to keep your private resume key and start this survey."));}
    return token;
}

async function _rest(op, extra={}, quiet=false) {
    let response;
    try {
        const post = !["manage_list", "results_list", "results"].includes(op);
        response = await apiman.rest({url: APP_CONSTANTS.API_PATH + "/" + API + (post ? "post" : ""),
            type: post ? "POST" : "GET", req: {op, ..._me(), ...extra}, sendToken: true, sendErrResp: true, timeout: 20000});
    } catch (err) {response = null; LOG.error(`Survey op ${op} failed: ${err}`);}
    if (op == "results" && response?.floor_met === false) return response;
    if (!response?.result) {
        const error = new Error(response?.reason || trUI("The survey service did not respond."));
        error.handled = op !== "manage_list";
        if (!quiet && !["save_answer", "list", "manage_list", "results", "results_list"].includes(op))
            states.toast({message: error.message, ms: 8000});
        throw error;
    }
    return response;
}

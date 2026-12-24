/**
 * P — the training screen: catalogue (P2), course detail (P3), the player
 * (P4), certificates (P5), and the assign & track board (P6, for the
 * capability's holders).
 *
 * The screen owns the flow; the components own the UI. The player keeps the
 * chrome — the shell clock keeps running and re-categorises rather than
 * stopping, because a person part-way through a course is still at work (P4).
 *
 * Failure policy is stated before the first question, not in a help article.
 * Feedback after a failed attempt names the topic, never which question was
 * wrong — the same rule the backend enforces for what a lead can see (P6).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {clientEventId} from "../clientevent.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {courseCard} from "../../components/course-card/course-card.mjs";
import {certificateRow} from "../../components/certificate-row/certificate-row.mjs";
import {questionCard} from "../../components/question-card/question-card.mjs";

const API_TRAINING = "training", API_VERIFY = "certverify";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

// the screen's own navigation state — one screen, several views
let state = null;

/**
 * Renders the screen. The hash decides the entry view, so the shell's
 * `#trainingtrack` surface opens the first permitted assignment or tracking view.
 * @param {HTMLElement} root
 */
export async function render(root) {
    const caps = (await import("../shell.mjs")).shell.projection?.capabilities || [];
    const canAssign = caps.includes("training.assign"), canTrack = caps.includes("training.track");
    const board = canAssign ? "assign" : canTrack ? "track" : "catalogue";
    state = {root, filter: "all", search: "", tab: window.location.hash == "#trainingtrack" ? board : "catalogue",
        canAssign, canTrack, canPublish: caps.includes("training.publish"),
        course: null, player: null, ticker: null, draft: null};
    await _view();
}

async function _view() {
    clearInterval(state.ticker);
    const root = state.root;
    const tabs = [["catalogue", trUI("Courses")], ["certificates", trUI("My certificates")],
        ...(state.canAssign ? [["assign", trUI("Assign courses")]] : []),
        ...(state.canTrack ? [["track", trUI("Track progress")]] : []),
        ...(state.canPublish ? [["courses", trUI("Manage courses")]] : [])];
    root.innerHTML = `<div class="page tr">
        <div class="tr-tabs">${tabs.map(([id, label]) =>
            `<button class="tr-tab${state.tab == id ? " on" : ""}" data-tr="tab" data-tab="${id}" aria-pressed="${state.tab == id}">${label}</button>`).join("")}
        </div>
        <div class="tr-view" id="tr-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-tr=\"tab\"]"))
        button.addEventListener("click", _ => {state.tab = button.getAttribute("data-tab");
            state.course = null; state.player = null; _view();});

    const view = root.querySelector("#tr-view");
    try {
        if (state.course && state.player) return await _player(view);
        if (state.course) return await _courseDetail(view, state.course);
        if (state.tab == "certificates") return await _certificates(view);
        if (state.tab == "assign") return await _assign(view);
        if (state.tab == "track") return await _track(view);
        if (state.tab == "courses") return await _courses(view);
        return await _catalogue(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load training"),
            what: err.message, safe: trUI("Nothing you have recorded is affected."),
            reference: `P-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

// ---------------------------------------------------------------------------
// P2 — the catalogue: what you must do, then what you could
// ---------------------------------------------------------------------------

async function _catalogue(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 4})}</div>`;
    const response = await _rest("catalogue");
    if (!root.isConnected) return;
    if (!Array.isArray(response?.required) || !Array.isArray(response?.recommended))
        throw new Error(trUI("The course catalogue is unavailable. Try again."));

    root.innerHTML = `
        <div class="row wrap" style="gap:8px">
            <h2 class="grow">${trUI("Training catalogue")}</h2>
            <div role="group" aria-label="${trUI("Course filter")}" class="row wrap">
                ${["All", "Required", "Recommended"].map(label =>
                    `<button class="btn sm" data-filter="${label.toLowerCase()}">${trUI(label)}</button>`).join("")}
            </div>
            <label class="tw-field">${trUI("Search courses")}
                <input type="search" class="inp" data-optional aria-label="${trUI("Search courses")}" placeholder="${trUI("Search courses")}"
                    value="${states.esc(state.search)}"></label>
            <button class="btn sm" data-tr="clear-filters">${trUI("Clear filters")}</button>
            <button class="btn sm" data-tr="refresh">${trUI("Refresh")}</button>
        </div>
        <div class="tr-note">${trUI("Training counts as paid working time and appears on your timesheet.")}</div>
        <div class="tr-band" data-catalogue aria-live="polite"></div>`;
    const results = root.querySelector("[data-catalogue]");
    const filters = root.querySelectorAll("[data-filter]");
    const search = root.querySelector("input[type=search]");
    const clear = root.querySelector('[data-tr="clear-filters"]');
    const normalize = text => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase(uiLanguage);
    function update() {
        for (const button of filters) {
            const selected = button.dataset.filter == state.filter;
            button.setAttribute("aria-pressed", String(selected));
            button.classList.toggle("pri", selected);
        }
        const query = normalize(state.search);
        clear.hidden = !query && state.filter == "all";
        const band = (key, title, empty) => {
            if (state.filter != "all" && state.filter != key) return "";
            const items = response[key].filter(course => normalize(course.title).includes(query) || normalize(course.course_code || "").includes(query));
            return `<section class="tr-band" data-band="${key}">
                <div class="tr-band-title"><span class="code">${title}</span>
                    <span class="sm t2">${items.length}</span></div>
                ${items.length ? items.map(courseCard[key]).join("") :
                    `<div class="tr-empty">${query ? trUI("No matching courses.") : empty}</div>`}
            </section>`;
        };
        results.innerHTML = band("required", trUI("Required of you"), trUI("No required courses are assigned to you.")) +
            band("recommended", trUI("Recommended for you"), trUI("No recommendations are available right now."));
        courseCard.wire(results, (code, launch) => {
            if (launch) return _begin(code, root);
            state.course = code; state.player = null; _view();
        });
    }
    for (const button of filters) button.onclick = () => {state.filter = button.dataset.filter; update();};
    search.oninput = event => {state.search = event.target.value; update();};
    clear.onclick = () => {state.filter = "all"; state.search = search.value = ""; update();};
    root.querySelector('[data-tr="refresh"]').onclick = () => _view();
    update();
}

// ---------------------------------------------------------------------------
// P3 — course detail: the commitment, before it begins
// ---------------------------------------------------------------------------

async function _courseDetail(root, code) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 4})}</div>`;
    const response = await _rest("course", {course_code: code});
    if (!response) throw new Error(trUI("The selected course could not be loaded."));
    const course = response.course, policy = response.policy;
    const finished = response.modules.every(m => m.state == "passed");
    const startedSomething = response.modules.some(module => module.state != "not_started");

    root.innerHTML = `
        <button class="tr-back" data-tr="back">${trUI("← Courses")}</button>
        <div class="tr-card">
            <div class="tr-card-top">
                <div class="grow"><h2>${states.esc(course.title)}</h2>
                    <p class="t2 sm">${trUI`v${course.version} · ${response.modules.length} modules · ~${course.minutes}m${
                        course.validity_years ? trUI` · certificate valid ${course.validity_years}y` : ""}`}</p></div>
                ${course.state == "passed" ? `<span class="cc-pass">${trUI("Passed")}</span>` :
                    `<button class="btn pri" data-tr="begin">${finished ? trUI("Finish course") : startedSomething ? trUI("Resume") : trUI("Start")}</button>`}
            </div>
            <div class="tr-panels">
                <div class="tr-panel">
                    <div class="up t3">${trUI("Modules")}</div>
                    ${response.modules.map(module => `<div class="tr-module s-${module.state}">
                        <span class="tr-module-dot"></span>
                        <span class="grow">${states.esc(module.title)}</span>
                        <span class="sm t3">${module.questions?.length ? trUI`${module.questions.length} questions · ` : ""}~${module.minutes}m</span>
                        ${module.state == "passed" ? `<span class="cc-pass">${trUI("Passed")}</span>` :
                            `<button class="btn sm" data-tr-module="${states.esc(module.id)}">${module.state == "not_started" ? trUI("Start") : trUI("Resume")}</button>`}
                    </div>`).join("")}
                </div>
                <div class="tr-panel">
                    <div class="up t3">${trUI("Before you begin")}</div>
                    <p class="t2 sm">${states.esc(trUI(response.time_policy))}</p>
                    ${policy.pass_mark ? `<p class="sm"><b>${trUI`Pass mark ${states.esc(policy.pass_mark)}%.`}</b> ${states.esc(trUI(policy.attempts))}</p>` :
                        `<p class="sm">${trUI("Read-and-acknowledge — completing each module is the pass.")}</p>`}
                    ${policy.failure ? `<p class="sm" style="margin-top:6px">${states.esc(trUI(policy.failure))}</p>` : ""}
                </div>
                <div class="tr-panel">
                    <div class="up t3">${trUI("What your lead sees")}</div>
                    ${response.lead_sees.map(item => `<p class="sm" style="margin-top:4px">✓ ${states.esc(trUI(item))}</p>`).join("")}
                    ${response.lead_never_sees.map(item => `<p class="sm t3" style="margin-top:4px">✕ ${states.esc(trUI(item))}</p>`).join("")}
                </div>
            </div>
        </div>`;
    root.querySelector("[data-tr=\"back\"]").addEventListener("click", _ => {state.course = null; state.player = null; _view();});
    root.querySelector("[data-tr=\"begin\"]")?.addEventListener("click", _ => _begin(code, root));
    for (const button of root.querySelectorAll("[data-tr-module]"))
        button.onclick = () => _begin(code, root, button.dataset.trModule);
}

// ---------------------------------------------------------------------------
// P4 — the player: the portal does not disappear
// ---------------------------------------------------------------------------

async function _begin(code, root, selected) {
    if (root.inert) return;
    root.inert = true;
    try {
        const detail = await _rest("course", {course_code: code});
        if (!detail || !root.isConnected) return;
        const remaining = detail.modules.filter(m => m.state != "passed");
        if (!remaining.length) return await _finishCourse(code, root);
        const next = selected ? remaining.find(m => m.id == selected) :
            remaining.find(m => m.state != "not_started") || remaining[0];
        if (!next) return await _view();
        const started = await _rest("start_module", {course_code: code, module_id: next.id});
        if (!started || !root.isConnected) return;
        state.course = code;
        state.player = {module_id: next.id};
        await _view();
    } finally {root.inert = false;}
}

async function _finishCourse(code, root) {
    const certificate = await _rest("pass_course", {course_code: code});
    if (!root.isConnected) return;
    state.course = code;
    state.player = null;
    if (certificate) states.toast({message: trUI`Passed — certificate ${certificate.verification_code} issued.`});
    return _view();
}

async function _player(root) {
    const code = state.course, moduleId = state.player.module_id;
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const detail = await _rest("course", {course_code: code});
    if (!root.isConnected) return;
    if (!detail) throw new Error(trUI("The selected course could not be loaded."));
    const course = detail.course;
    const modules = detail.modules;
    const currentIndex = modules.findIndex(module => module.id == moduleId);
    const current = modules[currentIndex];
    if (!current || current.state == "passed") {state.player = null; return _view();}
    const questions = current.quiz_passed ? [] : current.questions || [];

    root.innerHTML = `
        <div class="tr-player">
            <div class="tr-player-head">
                <button class="tr-back" data-tr="exit">${trUI("Save & exit")}</button>
                <div class="grow"><div class="up t3">${states.esc(course.title)}</div>
                    <div class="sm">${trUI`Module ${currentIndex+1} of ${modules.length} · ${states.esc(current.title)}`}</div></div>
                <span class="mono" data-tr="elapsed">00:00</span>
            </div>
            <div class="tr-bar"><span id="tr-bar-fill"></span></div>
            <div class="tr-play-body">
                ${questions.length ? questions.map((question, i) =>
                    `<div style="margin-bottom:14px">${questionCard.render({id: question.id, text: question.text,
                        type: question.type, options: question.options, required: true, free_text: false},
                        {index: i+1, answer: current.saved_answers?.[question.id], skipAllowed: false})}</div>`).join("")
                    : `<div class="tr-empty">${current.quiz_passed ? trUI("Quiz passed. Complete this module to log your time.") : trUI("This module has no questions — reading it completes it.")}</div>`}
                ${questions.length ? `<button class="btn pri" data-tr="check">${trUI("Check answers")}</button>` :
                    `<button class="btn pri" data-tr="complete-module">${trUI("Complete module & log time")}</button>`}
                <div class="tr-feedback" id="tr-feedback"></div>
            </div>
        </div>`;

    function collectAnswers() {
        const answers = Object.create(null);
        for (const card of root.querySelectorAll("[data-question]")) {
            const value = questionCard.collect(card)?.value;
            if (value !== undefined) answers[card.dataset.question] = value;
        }
        return answers;
    }
    root.querySelector('[data-tr="exit"]').onclick = async () => {
        if (root.inert) return;
        root.inert = true;
        try {
            player.saveId ||= clientEventId();
            const saved = await _rest("save_progress", {course_code: code, module_id: moduleId,
                elapsed_seconds: Math.floor((performance.now() - player.started_at)/1000),
                answers: collectAnswers(), client_event_id: player.saveId});
            if (!saved || !root.isConnected) return;
            states.toast({message: trUI("Saved.")});
            state.player = null;
            await _view();
        } finally {root.inert = false;}
    };
    const elapsed = root.querySelector("[data-tr=\"elapsed\"]");
    const player = state.player;
    player.started_at = performance.now();
    const timer = setInterval(() => {
        if (!elapsed.isConnected || state.player !== player) return clearInterval(timer);
        elapsed.textContent = _ms((current.logged_seconds || 0) + Math.floor((performance.now() - player.started_at)/1000));
    }, 1000);
    state.ticker = timer;

    if (questions.length) {
        for (const card of root.querySelectorAll("[data-question]"))
            questionCard.wire(card, _ => {});
        root.querySelector("[data-tr=\"check\"]").addEventListener("click", async _ => {
            if (root.inert) return;
            const answers = collectAnswers();
            if (Object.keys(answers).length != questions.length) {
                states.toast({message: trUI("Answer every question before checking.")});
                return;
            }
            root.inert = true;
            const feedback = root.querySelector("#tr-feedback");
            const elapsedSeconds = Math.max(1, Math.floor((performance.now() - state.player.started_at)/1000));
            const signature = JSON.stringify(answers);
            if (player.attempt?.signature != signature) player.attempt = {signature, id: clientEventId()};
            const attempt = await _rest("save_attempt", {course_code: code, module_id: moduleId,
                answers, elapsed_seconds: elapsedSeconds, client_event_id: player.attempt.id});
            root.inert = false;
            if (!root.isConnected || !attempt) return;
            player.attempt = null;
            if (attempt.passed) {
                root.querySelector('[data-tr="check"]').hidden = true;
                for (const card of root.querySelectorAll("[data-question]")) card.inert = true;
                feedback.innerHTML = `<div class="tr-pass">${trUI`Passed — ${attempt.score}%.
                    Complete the module to log the time on your timesheet.`}</div>
                    <button class="btn pri" data-tr="complete-module">${trUI("Complete module & log time")}</button>`;
                feedback.querySelector("[data-tr=\"complete-module\"]").addEventListener("click",
                    _ => _completeModule(code, moduleId, root));
            } else feedback.innerHTML = `<div class="tr-fail">${trUI("Not passed.")}
                <b>${trUI`Revisit the topic — ${states.esc(current.title)}.`}</b> ${trUI("Retry as often as you like;\n                only your passing attempt is recorded.")}</div>`;
        });
    } else root.querySelector("[data-tr=\"complete-module\"]").addEventListener("click",
        _ => _completeModule(code, moduleId, root));
}

async function _completeModule(code, moduleId, root) {
    if (root.inert) return;
    root.inert = true;
    try {
        const player = state.player;
        player.completion ||= {elapsed_seconds: Math.max(1, Math.floor((performance.now() - player.started_at)/1000)),
            client_event_id: clientEventId()};
        const done = await _rest("complete_module", {course_code: code, module_id: moduleId, ...player.completion});
        if (!done || !root.isConnected) return;
        states.toast({message: trUI`Module complete — ${_ms(player.completion.elapsed_seconds)} logged under training.`});
        root.inert = false;
        state.player = null;
        await _begin(code, root);
        if (root.isConnected) await _view();
    } finally {root.inert = false;}
}

// ---------------------------------------------------------------------------
// P5 — certificates: records with countdowns, portable and provable
// ---------------------------------------------------------------------------

async function _certificates(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 4})}</div>`;
    const response = await _rest("certificates");
    if (!response) return;
    const rows = response.certificates || [];

    root.innerHTML = `
        <div class="tr-card">
            <div class="tr-card-top">
                <div class="grow"><div class="up t3">${trUI("Certificates")}</div>
                    <p class="sm">${trUI("A certificate is a record — the PDF is rendered from it on demand.\n                    Expiry is warned at 90, 30 and 7 days; expired records stay in history.")}</p></div>
                <button class="btn" data-tr="export">${trUI("Export my record")}</button>
            </div>
            ${rows.length ? rows.map(certificateRow.render).join("") :
                `<div class="tr-empty">${trUI("No certificates yet. Passing a course issues the first one.")}</div>`}
        </div>`;
    certificateRow.wire(root, {
        view: id => _printCertificate(rows.find(row => row.certificate_id == id)),
        verify: id => _verify(rows.find(row => row.certificate_id == id))});
    root.querySelector("[data-tr=\"export\"]").addEventListener("click", _ => _export());
}

async function _verify(row) {
    if (!row) return;
    let response;
    try {response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_VERIFY}`, "GET",
        {op: "verify", code: row.verification_code}, true);}
    catch {response = null;}
    states.toast({message: response?.result && response.exists ?
        trUI`Code verifies: ${row.title} v${row.version}, ${statusLabel(response.state)}.` :
        trUI("That code does not verify."), ms: 8000});
}

function _printCertificate(row) {
    if (!row) return;
    const win = window.open("", "_blank");
    if (!win) return;
    win.document.write(`<!doctype html><html><head><title>${trUI`Certificate — ${row.title}`}</title>
        <style>body{font-family:Georgia,serif;max-width:720px;margin:40px auto;padding:0 20px;color:#111}
        h1{font-size:26px}.rule{border-top:1px solid #ccc;margin:24px 0}.mono{font-family:monospace}
        .muted{color:#555}</style></head><body>
        <h1>${trUI("TeleWorkr — Certificate")}</h1>
        <p class="muted">${trUI("This certificate is rendered from the training record, not stored as a file.")}</p>
        <div class="rule"></div>
        <p><b>${trUI("Course:")}</b> ${row.title} (v${row.version})</p>
        <p><b>${trUI("Issued:")}</b> ${new Date(row.issued_at*1000).toLocaleDateString(uiLanguage,
            {year:"numeric", month:"long", day:"numeric"})}</p>
        <p><b>${trUI("Expires:")}</b> ${row.expires_on || trUI("does not expire")}</p>
        <div class="rule"></div>
        <p class="mono">${trUI`Verification code: ${row.verification_code}`}</p>
        <script>window.print()</script></body></html>`);
    win.document.close();
}

async function _export() {
    const record = await _rest("export_record");
    if (!record) return;
    const blob = new Blob([JSON.stringify(record, null, 2)], {type: "application/json"});
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `teleworkr-training-record-${new Date().toISOString().substring(0, 10)}.json`;
    link.click(); URL.revokeObjectURL(link.href);
    states.toast({message: trUI("Training record exported — it leaves with you, which is the point.")});
}

// ---------------------------------------------------------------------------
// P6 — assign & track: completion status only, by name, and only that
// ---------------------------------------------------------------------------

async function _assign(root) {
    root.innerHTML = states.loading({rows: 3});
    const data = await _rest("assignment_options");
    if (!root.isConnected) return;
    if (!Array.isArray(data?.courses) || !Array.isArray(data.people) || !Array.isArray(data.groups))
        throw new Error(trUI("Could not load course assignments. Try again."));
    const {courses, people, groups} = data;
    if (!courses.length || !people.length) {
        root.innerHTML = `<div class="tr-empty">${!courses.length ? trUI("No courses published yet.") :
            trUI("No employees are available in your assignment scope.")}</div>`;
        return;
    }
    const roleLabels = new Map([["admin", trUI("Org admin")], ["hr", trUI("HR")], ["lead", trUI("Team lead")],
        ["employee", trUI("Employee")], ["guest", trUI("Guest")]]);
    const groupLabel = group => group.key == "all" ? trUI("All employees") : group.key == "managers" ?
        trUI("Managers") : roleLabels.get(group.label) || group.label;
    const option = (value, label) => `<option value="${states.esc(value)}">${states.esc(label)}</option>`;
    root.innerHTML = `<form class="tr-card tr-assignment">
        <h2>${trUI("Assign courses")}</h2>
        <div class="sm t2">${trUI("Employees will see the course under Required of you, with the due date and your reason.")}</div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Course")}
                <select class="inp" required id="tr-assign-course">
                    ${option("", trUI("Select a course"))}
                    ${courses.map(c => option(c.course_code, `${c.title} · ${c.course_code}`)).join("")}
                </select></label>
            <label class="tw-field">${trUI("Due date")}
                <input class="inp" required id="tr-assign-due" type="date" min="${new Date().toISOString().slice(0, 10)}"></label>
        </div>
        <div class="row wrap">
            <label class="tw-field" ${groups.length ? "" : "hidden"}>${trUI("Assign to")}
                <select class="inp" required id="tr-assign-audience">
                    ${option("person", trUI("One employee"))}
                    ${groups.length ? option("group", trUI("Employee group")) : ""}
                </select></label>
            <label class="tw-field">${trUI("Employee")}
                <select class="inp" required id="tr-assign-person">
                    ${option("", trUI("Select an employee"))}
                    ${people.map(p => option(p.person_id, [p.display_name, p.email].filter(Boolean).join(" · "))).join("")}
                </select></label>
            <label class="tw-field" hidden>${trUI("Employee group")}
                <select class="inp" required disabled id="tr-assign-group">
                    ${option("", trUI("Select a group"))}
                    ${groups.map(g => option(g.key, `${groupLabel(g)} · ${g.count}`)).join("")}
                </select></label>
        </div>
        <label class="tw-field">${trUI("Reason, shown to them")}
            <input class="inp" required maxlength="500" pattern=".*\\S.*" id="tr-assign-reason"></label>
        <div class="row wrap">
            <button class="btn pri" type="submit" data-tr="assign">${trUI("Assign")}</button>
            <span class="sm" data-tr-result role="status"></span>
        </div>
    </form>`;

    const form = root.querySelector("form"), result = root.querySelector("[data-tr-result]");
    const input = key => form.querySelector("#tr-assign-" + key);
    const audience = input("audience"), person = input("person"), group = input("group");
    audience.onchange = () => {
        person.closest("label").hidden = person.disabled = audience.value == "group";
        group.closest("label").hidden = group.disabled = audience.value != "group";
    };
    form.oninput = () => {result.textContent = "";};
    form.onsubmit = async event => {
        event.preventDefault();
        if (form.inert) return;
        const course = input("course"), due = input("due").value;
        const request = {course_code: course.value, due_date: due, reason: input("reason").value.trim()};
        form.inert = true;
        try {
            if (audience.value == "group") {
                const target = groups.find(g => g.key == group.value);
                if (!target || !await states.confirmAction({title: trUI("Assign this course to the group?"),
                    body: course.selectedOptions[0].text, collateral: [`${groupLabel(target)} · ${target.count}`,
                        `${trUI("Due date")} · ${due}`, trUI("Existing assignments and completed courses will be skipped.")],
                    confirmLabel: trUI("Assign")}) || !form.isConnected) return;
                request.group = target.key;
                request.expected_count = target.count;
            } else request.subject_person_id = person.value;
            result.textContent = trUI("Assigning course…");
            const response = await _rest("assign_audience", request);
            if (!form.isConnected) return;
            if (!response?.result || !Number.isInteger(response.assigned) || !Number.isInteger(response.skipped)) {
                result.textContent = trUI(response?.reason) || trUI("Could not confirm the assignment. Try again.");
                return;
            }
            result.textContent = trUI`New assignments · ${response.assigned} | Already assigned or completed · ${response.skipped}`;
        } finally {
            form.inert = false;
        }
    };
}

async function _track(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 4})}</div>`;
    const board = await _rest("track");
    if (!board) return;

    root.innerHTML = `
        <div class="tr-summary">
            <span class="chip">${trUI`${board.summary.assigned} assigned`}</span>
            <span class="chip">${trUI`${board.summary.complete} complete`}</span>
            <span class="chip warn">${trUI`${board.summary.overdue} overdue`}</span>
            <span class="chip">${trUI`${board.summary.certificates_expiring} certificates expiring`}</span>
        </div>
        <div class="tr-card">
            <div class="up t3">${trUI("Overdue — by name, and only this")}</div>
            ${board.overdue.length ? board.overdue.map(row => `
                <div class="tr-track-row">
                    <span class="grow"><b>${states.esc(row.name)}</b> · ${states.esc(row.course_code)}</span>
                    <span class="sm t3">${states.esc(row.reason)}${row.source_rule ? ` · ${states.esc(row.source_rule)}` : ""}</span>
                    <span class="sm ${row.state == "overdue" ? "late" : ""}">${trUI`due ${states.esc(row.effective_due)}${
                        row.leave_days ? trUI` · ${row.leave_days}d leave` : ""}`}</span>
                </div>`).join("") :
                `<div class="tr-empty">${trUI("Fully compliant. Said plainly, not as an empty table.")}</div>`}
        </div>
        <div class="tr-card">
            <div class="up t3">${trUI("Certificates expiring")}</div>
            ${board.expiring.length ? board.expiring.map(row => `
                <div class="tr-track-row"><span class="grow"><b>${states.esc(row.name)}</b> · ${states.esc(row.course_code)}</span>
                    <span class="sm warn">${trUI`in ${row.days_left} days`}</span></div>`).join("") :
                `<div class="tr-empty">${trUI("Nothing expiring soon.")}</div>`}
        </div>`;
}

// ---------------------------------------------------------------------------
// P1/P6 — courses: publish a course or a new version, gated on training.publish
// ---------------------------------------------------------------------------

async function _courses(root) {
    const screen = state;
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const board = await _rest("manage_list");
    if (!root.isConnected || state !== screen) return;
    if (!board) throw new Error(trUI("The course list is unavailable."));
    state.draft = null;
    _renderCourses(root, board);
}

function _renderCourses(root, board) {
    // Creation and revision are exclusive. A pending list or edit request
    // must never repopulate a blank course with the previous selection.
    if (state.draft) {
        root.innerHTML = _courseComposerHtml(state.draft, board);
        _wireCourseComposer(root, board);
        return;
    }
    root.innerHTML = `
        <div class="row wrap"><h2 class="grow">${trUI("Courses you manage")}</h2>
            <button class="btn pri" data-tr="new">${trUI("Create New Course")}</button></div>
        <div class="tr-card" style="padding:0">
            ${board.courses.length ? board.courses.map(_courseRow).join("") :
                `<div class="tr-empty">${trUI("No courses published yet.")}</div>`}
        </div>`;

    root.querySelector('[data-tr="new"]').onclick = () => {
        state.draft = _blankCourseDraft();
        _renderCourses(root, board);
        root.querySelector("#tc-title").focus();
    };
    let editRequest = 0;
    for (const row of root.querySelectorAll("[data-course-row]")) {
        const button = row.querySelector('[data-tr="new-version"]');
        button.onclick = async () => {
            const request = ++editRequest;
            button.disabled = true;
            const data = await _rest("edit_course", {course_code: row.dataset.courseRow});
            button.disabled = false;
            if (request !== editRequest || !button.isConnected || !data) return;
            const course = data.course, draft = _blankCourseDraft();
            for (const role of course.recommended_roles) draft.roles[role] = true;
            state.draft = {...draft, base: course, code: course.course_code, title: course.title,
                kind: course.kind, history: data.history, validity_years: course.validity_years ?? "",
                jurisdictions: course.jurisdictions.join(", "), pass_mark: course.pass_mark ?? draft.pass_mark,
                modules: course.modules.map(module => ({title: module.title, minutes: module.minutes,
                    questions: (module.questions || []).map(q => q.type === "text" ?
                        {type: q.type, text: q.text, answer: q.answer} : ({text: q.text, type: q.type,
                        options: q.options.map(option => option.text),
                        answer: q.options.findIndex(option => option.code === q.answer)}))}))};
            _renderCourses(root, board);
            root.querySelector("#tc-title").focus();
        };
    }
}

const _courseRow = course => `
    <div class="tr-track-row sv-manage-row" data-course-row="${states.esc(course.course_code)}">
        <span class="grow"><b>${states.esc(course.title)}</b> ·
            <span class="chip">${states.esc(statusLabel(course.kind))}</span> · v${course.version}</span>
        <span class="sm t3">${trUI`${states.esc(course.course_code)} · ${course.modules} module${englishSuffix(course.modules)} ·
            ~${course.minutes}m · ${course.validity_years ? trUI`certificate valid ${course.validity_years}y` : trUI("no certificate expiry")} ·
            ${course.assigned} assigned`}</span>
        <span class="sv-manage-actions">
            <button class="btn sm" data-tr="new-version">${trUI("New version")}</button>
        </span>
    </div>`;

// -- the composer: a fresh course version, in memory until Publish --

function _blankCourseDraft() {
    return {title: "", code: "", kind: "statutory", validity_years: "", pass_mark: 80,
        jurisdictions: "", roles: {employee: false, lead: false, hr: false, admin: false},
        invalidates: "none", reissue_days: 30, modules: [_blankModule()]};
}
const _blankModule = _ => ({title: "", minutes: 10, questions: []});
const _blankCourseQuestion = _ => ({text: "", options: ["", ""], answer: 0});

function _courseComposerHtml(draft, board) {
    const existing = draft.base;
    return `<div class="tr-card">
        <div class="tr-card-top">
            <div class="grow"><h2>${existing ? trUI`New version of ${states.esc(existing.title)}` : trUI("Create New Course")}</h2>
                <p class="sm t2">${existing ? trUI("The current version stays published until you publish your changes.") :
                    trUI("Choose a unique code. Your course will be published as version 1.")}</p></div>
            <button class="btn" data-tr="composer-close">${trUI("Back to courses")}</button>
        </div>
        ${existing ? `<details><summary>${trUI`Version history (${draft.history.length})`}</summary>
            ${draft.history.map(row => `<p class="sm">v${row.version} · ${states.esc(row.title)} ·
                ${new Date(row.published_at * 1000).toISOString().slice(0, 10)}${row.version === existing.version ? trUI(" · Published") : ""}</p>`).join("")}
            </details>` : ""}
        <div class="tc-fields">
            <label>${trUI("Course title")}<input class="inp" required id="tc-title" value="${states.esc(draft.title)}"></label>
            <label>${trUI("Course code")}<input class="inp" required id="tc-code" placeholder="${trUI("course-code")}" ${existing ? "readonly" : ""}
                value="${states.esc(draft.code)}"></label>
            <label>${trUI("Course type")}<select class="inp" required id="tc-kind">${board.kinds.map(kind =>
                `<option value="${kind}"${draft.kind == kind ? " selected" : ""}>${states.esc(statusLabel(kind))}</option>`).join("")}</select></label>
            <label>${trUI("Validity in years")}<input class="inp" data-optional id="tc-validity" type="number" min="1" placeholder="${trUI("No expiry")}"
                value="${states.esc(draft.validity_years)}"></label>
            <label>${trUI("Pass mark (%)")}<input class="inp" ${draft.modules.some(module => module.questions.length) ? "required" : "data-optional"} id="tc-passmark" type="number" min="1" max="100"
                value="${draft.pass_mark}"></label>
        </div>
        <span class="sm t3">${trUI("The pass mark applies to modules with questions. Reading completes other modules.")}</span>
        <label class="tr-band">${trUI("Applicable jurisdictions")}
            <input class="inp" data-optional id="tc-juris" placeholder="${trUI("Comma-separated codes, for example IN, GB")}"
                value="${states.esc(draft.jurisdictions)}"></label>
        <div class="row wrap"><span class="t2 sm">${trUI("Recommended roles")}</span>
            ${Object.keys(draft.roles).map(role => `<label class="build-check">
                <input type="checkbox" data-tc-role="${states.esc(role)}"${draft.roles[role] ? " checked" : ""}> ${states.esc(statusLabel(role))}</label>`).join("")}
        </div>
        <span class="sm t3" id="tc-audience"></span>

        ${existing ? `
        <div class="up t3">${trUI`Changes to v${existing.version}`}</div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Change impact")}
                <select class="inp" required id="tc-invalidates">${board.invalidations.map(inv =>
                    `<option value="${inv}"${draft.invalidates == inv ? " selected" : ""}>${states.esc(statusLabel(inv))}</option>`).join("")}</select></label>
            ${draft.invalidates == "major" ? `<label class="tw-field">${trUI("Reissue in (days)")}<input class="inp" required id="tc-reissue" type="number" min="1" placeholder="${trUI("reissue in (days)")}" style="width:170px" value="${draft.reissue_days}"></label>` : ""}
        </div>
        <span class="sm t3">${draft.invalidates == "none" ?
            trUI("Typo fix — nobody retakes, certificates stay valid.") : draft.invalidates == "minor" ?
            trUI("Existing certificates stay valid to expiry; new enrolments get this version.") :
            trUI("Every live assignment is superseded and reissued with a fresh due date — everyone told why.")}</span>` : ""}

        <div class="up t3">${trUI("Modules")}</div>
        ${draft.modules.map((module, mi) => _courseModuleHtml(module, mi)).join("")}
        <button class="btn sm" data-tr="add-module">${trUI("+ Module")}</button>

        <div class="row">
            <button class="btn pri push" data-tr="publish">${existing ? trUI("Publish new version") : trUI("Publish course")}</button>
        </div>
    </div>`;
}

function _courseModuleHtml(module, mi) {
    return `<div class="build-section" data-section="${mi}">
        <div class="row wrap">
            <span class="t2 sm">${trUI`Module ${mi + 1}`}</span>
            <label class="tw-field grow">${trUI("Module title")}
                <input class="inp" required placeholder="${trUI("Module title")}" data-mod-title value="${states.esc(module.title)}"></label>
            <label class="row">${trUI("Minutes")} <input class="inp" required type="number" min="0" data-mod-minutes value="${module.minutes}" style="width:90px"></label>
            <button class="btn sm" data-move="-1" ${mi ? "" : "disabled"}>${trUI("Move up")}</button>
            <button class="btn sm" data-move="1" ${mi + 1 < state.draft.modules.length ? "" : "disabled"}>${trUI("Move down")}</button>
            <button class="btn sm" data-tr="remove-module">${trUI("Remove module")}</button>
        </div>
        ${module.questions.map((q, qi) => _courseQuestionHtml(q, mi, qi)).join("")}
        <button class="btn sm" data-tr="add-question">${trUI("+ Question")}</button>
    </div>`;
}

function _courseQuestionHtml(q, mi, qi) {
    return `<div class="build-q" data-qi="${qi}">
        <div class="row wrap">
            <label class="tw-field grow">${trUI("Question text")}
                <input class="inp" required placeholder="${trUI("Question text")}" data-q-text value="${states.esc(q.text)}"></label>
            <button class="btn sm" data-tr="remove-question">${trUI("Remove")}</button>
        </div>
        ${q.type === "text" ? `<label>${trUI("Correct answer")} <input class="inp" required data-text-answer value="${states.esc(q.answer)}"></label>` :
        `<div class="build-opts">
            ${q.options.map((option, oi) => `<div class="row" data-oi="${oi}">
                <label class="build-check"><input type="radio" name="tc-answer-${mi}-${qi}" data-q-answer${q.answer == oi ? " checked" : ""}> ${trUI("correct")}</label>
                <label class="tw-field grow">${trUI`Option ${String.fromCharCode(97 + oi)}`}
                    <input class="inp" required placeholder="${trUI`Option ${String.fromCharCode(97 + oi)}`}" data-q-opt value="${states.esc(option)}"></label>
                ${q.options.length > 2 ? `<button class="btn sm" data-tr="remove-option">×</button>` : ""}
            </div>`).join("")}
            <button class="btn sm" data-tr="add-option">${trUI("+ Option")}</button>
        </div>`}
    </div>`;
}

function _wireCourseComposer(root, board) {
    const kind = root.querySelector("#tc-kind");
    const audience = () => root.querySelector("#tc-audience").textContent = kind.value == "statutory" ?
        trUI("Statutory courses appear under Required only after assignment. Use Optional for catalogue recommendations.") :
        trUI("Leave both fields empty to recommend an optional course to everyone.");
    kind.onchange = audience;
    audience();
    root.querySelector("[data-tr=\"composer-close\"]").addEventListener("click", _ => {
        state.draft = null; _renderCourses(root, board);});
    root.querySelector("#tc-invalidates")?.addEventListener("change", _ => {
        _syncCourseDraft(root); _renderCourses(root, board);});

    for (const button of root.querySelectorAll("[data-move]")) button.onclick = () => {
        _syncCourseDraft(root);
        const index = Number(button.closest("[data-section]").dataset.section);
        const target = index + Number(button.dataset.move), modules = state.draft.modules;
        if (target < 0 || target >= modules.length) return;
        modules.splice(target, 0, modules.splice(index, 1)[0]);
        _renderCourses(root, board);
        root.querySelectorAll("[data-mod-title]")[target].focus();
    };
    root.querySelector("[data-tr=\"add-module\"]")?.addEventListener("click", _ => {
        _syncCourseDraft(root); state.draft.modules.push(_blankModule()); _renderCourses(root, board);});
    for (const button of root.querySelectorAll("[data-tr=\"remove-module\"]"))
        button.addEventListener("click", _ => {
            const mi = Number(button.closest(".build-section").getAttribute("data-section"));
            _syncCourseDraft(root); state.draft.modules.splice(mi, 1); _renderCourses(root, board);});
    for (const button of root.querySelectorAll("[data-tr=\"add-question\"]"))
        button.addEventListener("click", _ => {
            const mi = Number(button.closest(".build-section").getAttribute("data-section"));
            _syncCourseDraft(root); state.draft.modules[mi].questions.push(_blankCourseQuestion()); _renderCourses(root, board);});
    for (const button of root.querySelectorAll("[data-tr=\"remove-question\"]"))
        button.addEventListener("click", _ => {
            const mi = Number(button.closest(".build-section").getAttribute("data-section"));
            const qi = Number(button.closest(".build-q").getAttribute("data-qi"));
            _syncCourseDraft(root); state.draft.modules[mi].questions.splice(qi, 1); _renderCourses(root, board);});
    for (const button of root.querySelectorAll("[data-tr=\"add-option\"]"))
        button.addEventListener("click", _ => {
            const mi = Number(button.closest(".build-section").getAttribute("data-section"));
            const qi = Number(button.closest(".build-q").getAttribute("data-qi"));
            _syncCourseDraft(root); state.draft.modules[mi].questions[qi].options.push(""); _renderCourses(root, board);});
    for (const button of root.querySelectorAll("[data-tr=\"remove-option\"]"))
        button.addEventListener("click", _ => {
            const mi = Number(button.closest(".build-section").getAttribute("data-section"));
            const qi = Number(button.closest(".build-q").getAttribute("data-qi"));
            const oi = Number(button.closest("[data-oi]").getAttribute("data-oi"));
            _syncCourseDraft(root);
            const q = state.draft.modules[mi].questions[qi];
            if (oi === q.answer) q.answer = 0;         // the removed option was correct — fall back
            else if (oi < q.answer) q.answer -= 1;      // options after it shift down by one
            q.options.splice(oi, 1);
            _renderCourses(root, board);});

    root.querySelector("[data-tr=\"publish\"]")?.addEventListener("click", _ => _doCoursePublish(root, board));
}

// reads the composer's plain DOM inputs back into state.draft — same
// read-on-demand shape the assign form above uses, for a nested structure
function _syncCourseDraft(root) {
    const d = state.draft;
    const field = id => root.querySelector(`#${id}`);
    if (field("tc-title")) d.title = field("tc-title").value;
    if (!d.base && field("tc-code")) d.code = field("tc-code").value.trim().toLowerCase();
    if (field("tc-kind")) d.kind = field("tc-kind").value;
    if (field("tc-validity")) d.validity_years = field("tc-validity").value;
    if (field("tc-passmark")) d.pass_mark = field("tc-passmark").value;
    if (field("tc-juris")) d.jurisdictions = field("tc-juris").value;
    for (const input of root.querySelectorAll("[data-tc-role]")) d.roles[input.dataset.tcRole] = input.checked;
    if (field("tc-invalidates")) d.invalidates = field("tc-invalidates").value;
    if (field("tc-reissue")) d.reissue_days = field("tc-reissue").value;

    for (const modEl of root.querySelectorAll(".build-section")) {
        const module = d.modules[Number(modEl.getAttribute("data-section"))];
        if (!module) continue;
        const title = modEl.querySelector("[data-mod-title]"); if (title) module.title = title.value;
        const minutes = modEl.querySelector("[data-mod-minutes]"); if (minutes) module.minutes = minutes.value;
        for (const qEl of modEl.querySelectorAll(".build-q")) {
            const q = module.questions[Number(qEl.getAttribute("data-qi"))];
            if (!q) continue;
            q.text = qEl.querySelector("[data-q-text]")?.value ?? q.text;
            if (q.type === "text") q.answer = qEl.querySelector("[data-text-answer]").value;
            for (const optEl of qEl.querySelectorAll("[data-oi]")) {
                const oi = Number(optEl.getAttribute("data-oi"));
                const input = optEl.querySelector("[data-q-opt]");
                if (input) q.options[oi] = input.value;
                if (optEl.querySelector("[data-q-answer]")?.checked) q.answer = oi;
            }
        }
    }
}

async function _doCoursePublish(root, board) {
    _syncCourseDraft(root);
    const d = state.draft;
    if (!d.title.trim()) {states.toast({message: trUI("A course needs a title.")}); return;}
    if (!/^[a-z0-9-]{2,64}$/.test(d.code)) {
        states.toast({message: trUI("The code must be lowercase letters, digits and dashes (2-64).")}); return;}
    if (!d.modules.length) {states.toast({message: trUI("A course needs at least one module.")}); return;}

    const fail = message => states.toast({message});
    if (!d.base && board.courses.some(course => course.course_code === d.code))
        return fail(trUI("That course code is already in use. Choose a different code or select New version."));
    const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
    if (d.validity_years && !positive(d.validity_years)) return fail(trUI("Validity must be a whole number of years."));
    if (d.invalidates === "major" && !positive(d.reissue_days)) return fail(trUI("Enter a positive number of days."));
    const modules = [];
    for (const module of d.modules) {
        const id = `m${modules.length + 1}`, minutes = Number(module.minutes);
        if (!module.title.trim()) return fail(trUI("Enter a title for each module."));
        if (module.minutes === "" || !Number.isSafeInteger(minutes) || minutes < 0)
            return fail(trUI("Enter a whole number of minutes for each module."));
        const questions = [];
        for (const q of module.questions) {
            if (q.type === "text") {
                if (!q.text.trim() || !q.answer.trim()) return fail(trUI("Complete the question and correct answer."));
                questions.push({id: `${id}q${questions.length + 1}`, type: q.type, text: q.text.trim(), answer: q.answer.trim()});
                continue;
            }
            if (!q.text.trim() || q.options.length < 2 || q.options.some(text => !text.trim()) || !q.options[q.answer])
                return fail(trUI("Complete each question, its options and its correct answer."));
            const options = q.options.map((text, index) => ({code: String.fromCharCode(97 + index), text: text.trim()}));
            questions.push({id: `${id}q${questions.length + 1}`, text: q.text.trim(), type: q.type || "choice",
                options, answer: options[q.answer].code});
        }
        modules.push({id, title: module.title.trim(), minutes, questions});
    }
    const hasQuestions = modules.some(module => module.questions.length);
    const passMark = Number(d.pass_mark);
    if (hasQuestions && (!positive(passMark) || passMark > 100))
        return fail(trUI("A course with questions needs a pass mark between 1 and 100."));
    const request = {mode: d.base ? "version" : "create", course_code: d.code, title: d.title.trim(), kind: d.kind, modules,
        jurisdictions: [...new Set(d.jurisdictions.split(",").map(j => j.trim()).filter(Boolean))],
        recommended_roles: Object.entries(d.roles).filter(([, on]) => on).map(([role]) => role)};
    if (d.validity_years) request.validity_years = Number(d.validity_years);
    if (hasQuestions) request.pass_mark = passMark;
    if (d.base) {
        request.base_version_id = d.base.course_version_id;
        request.invalidates = d.invalidates;
        if (d.invalidates == "major") request.reissue_days = Number(d.reissue_days);
    }

    if (root.inert) return;
    root.inert = true;
    let response;
    try {response = await _rest("publish", request);}
    finally {root.inert = false;}
    if (!response || !root.isConnected || state.draft !== d) return;
    states.toast({message: trUI`Published — v${response.version}.${response.reassigned ?
        trUI` ${response.reassigned} live assignment${englishSuffix(response.reassigned)} reissued.` : ""}`, ms: 9000});
    state.draft = null;
    await _courses(root);
}

// ---------------------------------------------------------------------------

async function _rest(op, extra={}) {
    let response;
    try {
        const url = `${APP_CONSTANTS.API_PATH}/${API_TRAINING}`, req = {op, ..._me(), ...extra};
        if (["assign_audience", "publish", "start_module", "save_attempt", "save_progress", "complete_module", "pass_course"].includes(op))
            response = await apiman.rest({url: url + "post", type: "POST", req,
                sendToken: true, sendErrResp: true, timeout: 30000});
        else if (["assignment_options", "catalogue", "edit_course", "manage_list"].includes(op))
            response = await apiman.rest({url, type: "GET", req, sendToken: true, sendErrResp: true, timeout: 20000});
        else response = await apiman.rest(url, "GET", req, true);
    } catch (err) {response = null; LOG.error(`Training op ${op} failed: ${err}`);}
    // These views render inline errors so a stale toast cannot survive a successful retry.
    if (op == "assign_audience") return response;
    if (["assignment_options", "catalogue"].includes(op) && !response?.result) return null;
    if (!response?.result) {states.toast({message: response?.reason || trUI("The training service did not respond."), ms: 8000}); return null;}
    return response;
}

const _ms = total => `${String(Math.floor(total/60)).padStart(2,"0")}:${String(total%60).padStart(2,"0")}`;

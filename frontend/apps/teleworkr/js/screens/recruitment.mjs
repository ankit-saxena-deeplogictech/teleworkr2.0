/**
 * K — recruitment, Phase 1: the pipeline core. Requisitions (K3), workflows
 * (K1/K2), and the pipeline board with the candidate drawer and scorecards
 * (K4/K5/K7). HR/admin only in this phase — see lib/recruitment.js's header
 * for the full list of what Phase 1 deliberately narrows.
 *
 * The engine is the source of truth for what can happen next: every action
 * button here is built from `legal_actions`, not guessed at by this screen,
 * so a disabled control always carries the engine's own reason (K4/K7's
 * "never a greyed control with no explanation").
 *
 * K6 scheduling is scoped to the open round of the selected application.
 * See panels.mjs for the availability search, offers and booking controls.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {userZone, localDate, shiftDate} from "../timezone.mjs";
import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {locale} from "../locale.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {clientEventId} from "../clientevent.mjs";
import {safeZone} from "../interview.mjs";
import {panelsHtml, wirePanels} from "./panels.mjs";

const API = "recruitment", API_CALENDAR = "calendar";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _draftId = _ => Math.random().toString(36).slice(2, 10);

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const caps = (await import("../shell.mjs")).shell.projection?.capabilities || [];
    state = {root, tab: "requisitions",
        canPublishWorkflow: caps.includes("workflow.publish"), canCreate: caps.includes("requisition.create"),
        canApprove: caps.includes("requisition.approve"), canRecord: caps.includes("stage_transition.record"),
        canScore: caps.includes("scorecard.submit"), canSchedule: caps.includes("panel.schedule"),
        canOffer: caps.includes("offer.approve"), canManagePortal: caps.includes("candidate_portal.manage"),
        canPublishRetention: caps.includes("candidate_retention.publish"),
        canOperateRetention: caps.includes("candidate_retention.operate"),
        canManageDataRequests: caps.includes("data.manage_requests"),
        canReadDiversityAggregate: caps.includes("diversity.read_aggregate"),
        composerOpen: false, workflowDraft: null, requisitionDraft: null,
        selectedRequisitionId: null, selectedApplicationId: null, addCandidateOpen: false,
        reschedulingPanelId: null, roster: null, offerComposerOpen: false, analyticsWorkflowCode: null,
        retentionPreview: null, fairnessWorkflowCode: null, fairnessDimension: "gender"};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page tr">
        <div class="tr-tabs">
            <button class="tr-tab${state.tab == "requisitions" ? " on" : ""}" data-rc="tab" data-tab="requisitions">${trUI("Requisitions")}</button>
            <button class="tr-tab${state.tab == "workflows" ? " on" : ""}" data-rc="tab" data-tab="workflows">${trUI("Workflows")}</button>
            <button class="tr-tab${state.tab == "pipeline" ? " on" : ""}" data-rc="tab" data-tab="pipeline">${trUI("Pipeline")}</button>
            <button class="tr-tab${state.tab == "analytics" ? " on" : ""}" data-rc="tab" data-tab="analytics">${trUI("Analytics")}</button>
            ${state.canPublishRetention || state.canOperateRetention || state.canManageDataRequests ?
                `<button class="tr-tab${state.tab == "retention" ? " on" : ""}" data-rc="tab" data-tab="retention">${trUI("Retention")}</button>` : ""}
            ${state.canReadDiversityAggregate ?
                `<button class="tr-tab${state.tab == "fairness" ? " on" : ""}" data-rc="tab" data-tab="fairness">${trUI("Fairness")}</button>` : ""}
        </div>
        <div class="tr-view" id="rc-view"></div>
    </div>`;
    for (const button of root.querySelectorAll("[data-rc=\"tab\"]"))
        button.addEventListener("click", _ => {state.tab = button.getAttribute("data-tab"); _view();});

    const view = root.querySelector("#rc-view");
    try {
        if (state.tab == "workflows") return await _workflows(view);
        if (state.tab == "pipeline") return await _pipeline(view);
        if (state.tab == "analytics") return await _analytics(view);
        if (state.tab == "retention") return await _retention(view);
        if (state.tab == "fairness") return await _fairness(view);
        return await _requisitions(view);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn't load recruitment"),
            what: err.message, safe: trUI("Nothing you have recorded is affected."),
            reference: `K-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(view, {retry: _ => _view()});
    }
}

// ---------------------------------------------------------------------------
// K3 — requisitions
// ---------------------------------------------------------------------------

async function _requisitions(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const response = await _rest("requisitions");
    if (!response) return;
    const workflows = state.canCreate ? await _rest("workflows") : null;
    _renderRequisitions(root, response, workflows);
}

function _renderRequisitions(root, response, workflows) {
    root.innerHTML = `
        <div class="row"><span class="tr-band-title"><span class="code">${trUI("Requisitions")}</span></span>
            ${state.canCreate ? `<button class="btn pri push" data-rc="new-req">${
                state.composerOpen ? trUI("Close") : trUI("+ New requisition")}</button>` : ""}</div>
        <div class="tr-card" style="padding:0">
            ${response.requisitions.length ? response.requisitions.map(_requisitionRow).join("") :
                `<div class="tr-empty">${trUI("No requisitions raised yet.")}</div>`}
        </div>
        ${state.composerOpen && state.canCreate ? _requisitionComposerHtml(state.requisitionDraft, response, workflows) : ""}`;

    root.querySelector("[data-rc=\"new-req\"]")?.addEventListener("click", _ => {
        if (!state.composerOpen) state.requisitionDraft = _blankRequisitionDraft();
        state.composerOpen = !state.composerOpen; _renderRequisitions(root, response, workflows);
    });

    for (const row of root.querySelectorAll("[data-req-row]")) {
        const requisitionId = row.getAttribute("data-req-row");
        row.querySelector("[data-rc=\"approve\"]")?.addEventListener("click", async _ => {
            const result = await _rest("approve_requisition", {requisition_id: requisitionId});
            if (!result) return;
            states.toast({message: trUI("Requisition approved.")}); await _requisitions(root);
        });
        row.querySelector("[data-rc=\"open-pipeline\"]")?.addEventListener("click", _ => {
            state.tab = "pipeline"; state.selectedRequisitionId = requisitionId;
            state.selectedApplicationId = null; _view();
        });
    }

    if (state.composerOpen && state.canCreate) _wireRequisitionComposer(root, response, workflows);
}

const _requisitionRow = requisition => `
    <div class="tr-track-row sv-manage-row" data-req-row="${states.esc(requisition.requisition_id)}">
        <span class="grow"><b>${states.esc(requisition.title)}</b> ·
            <span class="chip">${states.esc(statusLabel(requisition.status.replace(/_/g, " ")))}</span>${
                requisition.blind_review ? ` <span class="chip">${trUI("Blind review")}</span>` : ""}</span>
        <span class="sm t3">${trUI`${states.esc(requisition.team || "—")} · ${requisition.positions} position${
            englishSuffix(requisition.positions)} · ${states.esc(requisition.band || trUI("no band"))} ·
            target start ${states.esc(requisition.target_start)} · ${requisition.applicants} applicant${
                englishSuffix(requisition.applicants)}`}</span>
        <span class="sv-manage-actions">
            ${requisition.status == "pending_approval" && state.canApprove ?
                `<button class="btn sm pri" data-rc="approve">${trUI("Approve")}</button>` : ""}
            ${requisition.status == "approved" ? `<button class="btn sm" data-rc="open-pipeline">${trUI("Open pipeline")}</button>` : ""}
        </span>
    </div>`;

function _blankRequisitionDraft() {
    return {title: "", team: "", positions: 1, req_type: "new", location: "", employment_type: "", band: "",
        band_min: "", band_max: "", target_start: "", workflow_code: "", blind_review: false};
}

function _requisitionComposerHtml(draft, response, workflows) {
    return `<div class="tr-card">
        <div class="tr-card-top">
            <div class="grow"><h2 style="font-size:16px">${trUI("New requisition")}</h2>
                <p class="sm t2">${trUI("Headcount, band and the workflow chosen up front.")}</p></div>
        </div>
        <div class="row wrap">
            <label class="tw-field grow">${trUI("Role title")}<input class="inp" required id="rq-title" value="${states.esc(draft.title)}"></label>
            <label class="tw-field">${trUI("Team")}<input class="inp" data-optional id="rq-team" style="width:150px" value="${states.esc(draft.team)}"></label>
            <label class="tw-field">${trUI("Positions")}<input class="inp" data-optional id="rq-positions" type="number" min="1" style="width:100px" value="${draft.positions}"></label>
            <label class="tw-field">${trUI("Requisition type")}<select class="inp" data-optional id="rq-type">
                ${response.req_types.map(t => `<option value="${t}"${draft.req_type == t ? " selected" : ""}>${t}</option>`).join("")}
            </select></label>
        </div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Location")}<input class="inp" data-optional id="rq-location" style="width:170px" value="${states.esc(draft.location)}"></label>
            <label class="tw-field">${trUI("Employment type")}<input class="inp" data-optional id="rq-employment" style="width:170px" value="${states.esc(draft.employment_type)}"></label>
            <label class="tw-field">${trUI("Band")}<input class="inp" data-optional id="rq-band" style="width:110px" value="${states.esc(draft.band)}"></label>
            <label class="tw-field">${trUI("Target start date")}<input class="inp" required id="rq-start" type="date" style="width:160px" value="${draft.target_start}"></label>
        </div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Band minimum")}<input class="inp" data-optional id="rq-band-min" type="number" min="0" style="width:150px" value="${states.esc(draft.band_min)}"></label>
            <label class="tw-field">${trUI("Band maximum")}<input class="inp" data-optional id="rq-band-max" type="number" min="0" style="width:150px" value="${states.esc(draft.band_max)}"></label>
            <span class="sm t3">${trUI("Optional — an offer against this requisition can only compute its band position (K8) when both are set.")}</span>
        </div>
        <div class="row wrap">
            <label class="sm"><input type="checkbox" id="rq-blind-review"${draft.blind_review ? " checked" : ""}>
                ${trUI("Blind review — hide name, email, phone and résumé link until resume review is resolved")}</label>
        </div>
        <div class="row">
            <label class="tw-field grow">${trUI("Workflow")}<select class="inp" required id="rq-workflow">
                <option value="">${trUI("Select a workflow…")}</option>
                ${(workflows?.workflows || []).map(wf => `<option value="${states.esc(wf.workflow_code)}"${
                    draft.workflow_code == wf.workflow_code ? " selected" : ""}>${states.esc(wf.title)} (v${wf.version})</option>`).join("")}
            </select></label>
            <button class="btn pri" data-rc="raise">${trUI("Raise requisition")}</button>
        </div>
        ${!workflows?.workflows?.length ? `<span class="sm t3">${trUI("No workflows published yet — publish one on the Workflows tab first.")}</span>` : ""}
    </div>`;
}

function _wireRequisitionComposer(root, response, workflows) {
    root.querySelector("[data-rc=\"raise\"]")?.addEventListener("click", async _ => {
        const d = state.requisitionDraft;
        d.title = root.querySelector("#rq-title").value;
        d.team = root.querySelector("#rq-team").value;
        d.positions = Number(root.querySelector("#rq-positions").value) || 1;
        d.req_type = root.querySelector("#rq-type").value;
        d.location = root.querySelector("#rq-location").value;
        d.employment_type = root.querySelector("#rq-employment").value;
        d.band = root.querySelector("#rq-band").value;
        d.band_min = root.querySelector("#rq-band-min").value;
        d.band_max = root.querySelector("#rq-band-max").value;
        d.target_start = root.querySelector("#rq-start").value;
        d.workflow_code = root.querySelector("#rq-workflow").value;
        d.blind_review = root.querySelector("#rq-blind-review").checked;
        if (!d.title.trim()) {states.toast({message: trUI("A requisition needs a title.")}); return;}
        if (!d.workflow_code) {states.toast({message: trUI("Pick a workflow.")}); return;}
        if (!d.target_start) {states.toast({message: trUI("A requisition needs a target start date.")}); return;}
        if ((d.band_min || d.band_max) && !(d.band_min && d.band_max)) {
            states.toast({message: trUI("Set both a band minimum and maximum, or neither.")}); return;}

        const result = await _rest("raise_requisition", {...d,
            band_min: d.band_min ? Number(d.band_min) : undefined, band_max: d.band_max ? Number(d.band_max) : undefined});
        if (!result) return;
        states.toast({message: trUI("Requisition raised — pending approval.")});
        state.requisitionDraft = _blankRequisitionDraft(); state.composerOpen = false;
        await _requisitions(root);
    });
}

// ---------------------------------------------------------------------------
// K1/K2 — workflows
// ---------------------------------------------------------------------------

async function _workflows(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const response = await _rest("workflows");
    if (!response) return;
    if (!state.workflowDraft) state.workflowDraft = _blankWorkflowDraft();
    _renderWorkflows(root, response);
}

function _renderWorkflows(root, response) {
    root.innerHTML = `
        <div class="row"><span class="tr-band-title"><span class="code">${trUI("Workflows")}</span></span>
            ${state.canPublishWorkflow ? `<button class="btn pri push" data-rc="new-wf">${
                state.composerOpen ? trUI("Close") : trUI("+ New workflow")}</button></div>` : `</div>`}
        <div class="tr-card" style="padding:0">
            ${response.workflows.length ? response.workflows.map(_workflowRow).join("") :
                `<div class="tr-empty">${trUI("No workflows published yet.")}</div>`}
        </div>
        ${state.composerOpen && state.canPublishWorkflow ? _workflowComposerHtml(state.workflowDraft) : ""}`;

    root.querySelector("[data-rc=\"new-wf\"]")?.addEventListener("click", _ => {
        state.composerOpen = !state.composerOpen; _renderWorkflows(root, response);});

    for (const row of root.querySelectorAll("[data-wf-row]"))
        row.querySelector("[data-rc=\"new-version\"]")?.addEventListener("click", _ => {
            const code = row.getAttribute("data-wf-row");
            const existing = response.workflows.find(wf => wf.workflow_code == code);
            state.workflowDraft = _blankWorkflowDraft();
            if (existing) {
                state.workflowDraft.workflow_code = existing.workflow_code;
                state.workflowDraft.title = existing.title;
                state.workflowDraft.job_family = existing.job_family || "";
            }
            state.composerOpen = true; _renderWorkflows(root, response);
        });

    if (state.composerOpen && state.canPublishWorkflow) _wireWorkflowComposer(root, response);
}

const _workflowRow = workflow => `
    <div class="tr-track-row sv-manage-row" data-wf-row="${states.esc(workflow.workflow_code)}">
        <span class="grow"><b>${states.esc(workflow.title)}</b> · v${workflow.version}${
            workflow.job_family ? ` · <span class="chip">${states.esc(workflow.job_family)}</span>` : ""}</span>
        <span class="sm t3">${trUI`${states.esc(workflow.workflow_code)} · ${workflow.rounds.length} round${
            englishSuffix(workflow.rounds.length)}`}</span>
        <span class="sv-manage-actions">
            ${state.canPublishWorkflow ? `<button class="btn sm" data-rc="new-version">${trUI("New version")}</button>` : ""}
        </span>
    </div>`;

function _blankWorkflowDraft() {
    return {title: "", workflow_code: "", job_family: "", rounds: [_blankRound(1)]};
}
const _blankRound = sequence => ({draftId: _draftId(), title: "", round_type: "", sequence, parallel_group: "",
    owner_role: "", sla_days: 2, optional: false, skip_role: "", criteria: [""],
    conditional: false, condition_round_draft_id: "", condition_operator: "<", condition_value: 3});

function _workflowComposerHtml(draft) {
    return `<div class="tr-card">
        <div class="tr-card-top">
            <div class="grow"><h2 style="font-size:16px">${trUI("New workflow version")}</h2>
                <p class="sm t2">${trUI("Rounds, sequence, and — for a scored round — its criteria.")}</p></div>
        </div>
        <div class="row wrap">
            <label class="tw-field grow">${trUI("Title")}<input class="inp" required id="wf-title" value="${states.esc(draft.title)}"></label>
            <label class="tw-field">${trUI("Workflow code")}<input class="inp" required id="wf-code" placeholder="engineering-01" style="width:180px" value="${states.esc(draft.workflow_code)}"></label>
            <label class="tw-field">${trUI("Job family")}<input class="inp" data-optional id="wf-family" placeholder="${trUI("Job family (e.g. Engineering)")}" style="width:220px" value="${states.esc(draft.job_family)}"></label>
        </div>
        <div class="up t3">${trUI("Rounds")}</div>
        ${draft.rounds.map(round => _roundHtml(round, draft.rounds)).join("")}
        <button class="btn sm" data-rc="add-round">${trUI("+ Round")}</button>
        <div class="row"><button class="btn pri push" data-rc="publish-wf">${trUI("Publish…")}</button></div>
    </div>`;
}

function _roundHtml(round, allRounds) {
    const earlier = allRounds.filter(r => r.draftId != round.draftId && Number(r.sequence) < Number(round.sequence));
    return `<div class="build-section" data-round="${round.draftId}">
        <div class="row wrap">
            <label class="tw-field grow">${trUI("Round title")}<input class="inp" required data-r-title value="${states.esc(round.title)}"></label>
            <label class="tw-field">${trUI("Round type")}<input class="inp" data-optional style="width:150px" data-r-type value="${states.esc(round.round_type)}"></label>
            <label class="tw-field">${trUI("Sequence")}<input class="inp" required type="number" min="1" step="1" style="width:100px" data-r-sequence value="${round.sequence}"></label>
            <label class="tw-field">${trUI("Parallel group")}<input class="inp" data-optional style="width:170px" data-r-parallel value="${states.esc(round.parallel_group)}"></label>
            <button class="btn sm" data-rc="remove-round">${trUI("Remove round")}</button>
        </div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Owner role")}<input class="inp" required style="width:150px" data-r-owner value="${states.esc(round.owner_role)}"></label>
            <label class="tw-field">${trUI("SLA (days)")}<input class="inp" data-optional type="number" min="0" style="width:120px" data-r-sla value="${round.sla_days}"></label>
            <label class="build-check"><input type="checkbox" data-r-optional${round.optional ? " checked" : ""}> ${trUI("optional")}</label>
            ${round.optional ? `<label class="tw-field grow">${trUI("Skip authoriser role")}<input class="inp" required data-r-skip value="${states.esc(round.skip_role)}"></label>` : ""}
        </div>

        <div class="build-q">
            <div class="sm t3">${trUI("Scorecard criteria — leave empty for a read-and-acknowledge round")}</div>
            ${round.criteria.map((label, ci) => `<div class="row" data-c="${ci}">
                <label class="tw-field grow">${trUI("Criterion")}<input class="inp" data-optional data-r-criterion value="${states.esc(label)}"></label>
                ${round.criteria.length > 1 ? `<button class="btn sm" data-rc="remove-criterion">×</button>` : ""}
            </div>`).join("")}
            <button class="btn sm" data-rc="add-criterion">${trUI("+ Criterion")}</button>
        </div>

        <div class="build-q">
            <label class="build-check"><input type="checkbox" data-r-conditional${round.conditional ? " checked" : ""}>
                ${trUI("conditional on an earlier round's score")}</label>
            ${round.conditional ? `<div class="row wrap">
                <label class="tw-field">${trUI("Earlier round")}<select class="inp" required data-r-cond-round>
                    <option value="">${trUI("— earlier round —")}</option>
                    ${earlier.map(r => `<option value="${r.draftId}"${round.condition_round_draft_id == r.draftId ? " selected" : ""}>${
                        states.esc(r.title || trUI("(untitled)"))}</option>`).join("")}
                </select></label>
                <label class="tw-field">${trUI("Operator")}<select class="inp" required data-r-cond-op style="width:80px">
                    ${["<", "<=", ">", ">=", "=="].map(op => `<option value="${op}"${round.condition_operator == op ? " selected" : ""}>${op}</option>`).join("")}
                </select></label>
                <label class="tw-field">${trUI("Score threshold")}<input class="inp" required type="number" step="0.1" style="width:100px" data-r-cond-value value="${round.condition_value}"></label>
                <span class="sm t3">${earlier.length ? "" : trUI("No earlier round to condition on yet.")}</span>
            </div>` : ""}
        </div>
    </div>`;
}

function _wireWorkflowComposer(root, response) {
    root.querySelector("[data-rc=\"add-round\"]")?.addEventListener("click", _ => {
        _syncWorkflowDraft(root);
        const nextSeq = Math.max(0, ...state.workflowDraft.rounds.map(r => Number(r.sequence))) + 1;
        state.workflowDraft.rounds.push(_blankRound(nextSeq)); _renderWorkflows(root, response);
    });
    for (const button of root.querySelectorAll("[data-rc=\"remove-round\"]"))
        button.addEventListener("click", _ => {
            const draftId = button.closest(".build-section").getAttribute("data-round");
            _syncWorkflowDraft(root);
            state.workflowDraft.rounds = state.workflowDraft.rounds.filter(r => r.draftId != draftId);
            // any round conditioned on the removed one loses that condition — it no longer exists to reference
            for (const round of state.workflowDraft.rounds)
                if (round.condition_round_draft_id == draftId) {round.conditional = false; round.condition_round_draft_id = "";}
            _renderWorkflows(root, response);
        });
    for (const section of root.querySelectorAll(".build-section")) {
        section.querySelector("[data-r-optional]")?.addEventListener("change", _ => {
            _syncWorkflowDraft(root); _renderWorkflows(root, response);});
        section.querySelector("[data-r-conditional]")?.addEventListener("change", _ => {
            _syncWorkflowDraft(root); _renderWorkflows(root, response);});
        section.querySelector("[data-r-sequence]")?.addEventListener("change", _ => {
            _syncWorkflowDraft(root); _renderWorkflows(root, response);});
    }
    for (const button of root.querySelectorAll("[data-rc=\"add-criterion\"]"))
        button.addEventListener("click", _ => {
            const draftId = button.closest(".build-section").getAttribute("data-round");
            _syncWorkflowDraft(root);
            state.workflowDraft.rounds.find(r => r.draftId == draftId).criteria.push("");
            _renderWorkflows(root, response);
        });
    for (const button of root.querySelectorAll("[data-rc=\"remove-criterion\"]"))
        button.addEventListener("click", _ => {
            const draftId = button.closest(".build-section").getAttribute("data-round");
            const ci = Number(button.closest("[data-c]").getAttribute("data-c"));
            _syncWorkflowDraft(root);
            const round = state.workflowDraft.rounds.find(r => r.draftId == draftId);
            round.criteria.splice(ci, 1);
            _renderWorkflows(root, response);
        });
    root.querySelector("[data-rc=\"publish-wf\"]")?.addEventListener("click", _ => _doPublishWorkflow(root));
}

function _syncWorkflowDraft(root) {
    const d = state.workflowDraft;
    if (root.querySelector("#wf-title")) d.title = root.querySelector("#wf-title").value;
    if (root.querySelector("#wf-code")) d.workflow_code = root.querySelector("#wf-code").value.trim().toLowerCase();
    if (root.querySelector("#wf-family")) d.job_family = root.querySelector("#wf-family").value;

    for (const section of root.querySelectorAll(".build-section")) {
        const round = d.rounds.find(r => r.draftId == section.getAttribute("data-round"));
        if (!round) continue;
        round.title = section.querySelector("[data-r-title]")?.value ?? round.title;
        round.round_type = section.querySelector("[data-r-type]")?.value ?? round.round_type;
        round.sequence = Math.round(Number(section.querySelector("[data-r-sequence]")?.value)) || round.sequence;
        round.parallel_group = section.querySelector("[data-r-parallel]")?.value ?? round.parallel_group;
        round.owner_role = section.querySelector("[data-r-owner]")?.value ?? round.owner_role;
        round.sla_days = Number(section.querySelector("[data-r-sla]")?.value) || 0;
        round.optional = section.querySelector("[data-r-optional]")?.checked ?? round.optional;
        const skip = section.querySelector("[data-r-skip]"); if (skip) round.skip_role = skip.value;
        for (const criterionRow of section.querySelectorAll("[data-c]")) {
            const ci = Number(criterionRow.getAttribute("data-c"));
            const input = criterionRow.querySelector("[data-r-criterion]");
            if (input) round.criteria[ci] = input.value;
        }
        round.conditional = section.querySelector("[data-r-conditional]")?.checked ?? round.conditional;
        const condRound = section.querySelector("[data-r-cond-round]"); if (condRound) round.condition_round_draft_id = condRound.value;
        const condOp = section.querySelector("[data-r-cond-op]"); if (condOp) round.condition_operator = condOp.value;
        const condValue = section.querySelector("[data-r-cond-value]"); if (condValue) round.condition_value = Number(condValue.value);
    }
}

async function _doPublishWorkflow(root) {
    _syncWorkflowDraft(root);
    const d = state.workflowDraft;
    if (!d.title.trim()) {states.toast({message: trUI("A workflow needs a title.")}); return;}
    if (!/^[a-z0-9-]{2,64}$/.test(d.workflow_code)) {
        states.toast({message: trUI("The code must be lowercase letters, digits and dashes (2-64).")}); return;}
    if (!d.rounds.length) {states.toast({message: trUI("A workflow needs at least one round.")}); return;}
    for (const round of d.rounds) {
        if (!round.title.trim()) {states.toast({message: trUI("Every round needs a title.")}); return;}
        if (!round.owner_role.trim()) {states.toast({message: trUI`${round.title} needs an owner role.`}); return;}
        if (round.optional && !round.skip_role.trim()) {
            states.toast({message: trUI`${round.title} is optional and needs a skip authoriser role.`}); return;}
        if (round.conditional && !round.condition_round_draft_id) {
            states.toast({message: trUI`${round.title} is marked conditional but no earlier round is selected.`}); return;}
    }

    const idByDraftId = Object.fromEntries(d.rounds.map((round, i) => [round.draftId, `r${i + 1}`]));
    const rounds = d.rounds.map((round, i) => {
        const built = {id: `r${i + 1}`, title: round.title.trim(), round_type: round.round_type.trim() || "custom",
            sequence: round.sequence, owner_role: round.owner_role.trim(), sla_days: round.sla_days,
            optional: Boolean(round.optional)};
        if (round.parallel_group.trim()) built.parallel_group = round.parallel_group.trim();
        if (round.optional) built.skip_role = round.skip_role.trim();
        const criteria = round.criteria.filter(c => c.trim());
        built.scorecard_criteria = criteria.map((label, ci) => ({id: `c${ci + 1}`, label: label.trim()}));
        if (round.conditional && round.condition_round_draft_id) built.condition = {
            round_id: idByDraftId[round.condition_round_draft_id], operator: round.condition_operator,
            value: round.condition_value};
        return built;
    });

    const response = await _rest("publish_workflow", {workflow_code: d.workflow_code, title: d.title.trim(),
        job_family: d.job_family.trim() || undefined, rounds});
    if (!response) return;
    states.toast({message: trUI`Published — v${response.version}.`});
    state.workflowDraft = null; state.composerOpen = false;
    await _workflows(root);
}

// ---------------------------------------------------------------------------
// K4/K5/K7 — pipeline board, candidate drawer, scorecards
// ---------------------------------------------------------------------------

async function _pipeline(root) {
    const current = state.pipelineRequest = {};
    const requisitions = await _rest("requisitions");
    if (!requisitions || !root.isConnected || state.pipelineRequest != current) return;
    const approved = requisitions.requisitions.filter(r => r.status == "approved");
    if (!state.selectedRequisitionId && approved.length) state.selectedRequisitionId = approved[0].requisition_id;

    if (!state.selectedRequisitionId) {
        root.innerHTML = `<div class="tr-empty">${trUI("No approved requisitions yet — approve one on the Requisitions tab first.")}</div>`;
        return;
    }

    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const [from_date, to_date] = _thisWeek();
    const [board, load] = await Promise.all([_rest("board", {requisition_id: state.selectedRequisitionId}),
        _rest("interviewer_load", {from_date, to_date})]);
    if (!root.isConnected || state.pipelineRequest != current) return;
    if (!board) {
        root.innerHTML = states.error({title: trUI("Couldn’t load the pipeline"), what: trUI("Refresh to try again.")});
        states.bind(root, {retry: () => _pipeline(root)});
        return;
    }
    _renderPipeline(root, board, approved, load);
}

function _renderPipeline(root, board, approved, load) {
    root.innerHTML = `
        <div class="row wrap">
            <label class="tw-field">${trUI("Requisition")}<select class="inp" id="rc-req-select">
                ${approved.map(r => `<option value="${states.esc(r.requisition_id)}"${
                    r.requisition_id == state.selectedRequisitionId ? " selected" : ""}>${states.esc(r.title)}</option>`).join("")}
            </select></label>
            ${state.canRecord ? `<button class="btn pri push" data-rc="add-candidate">${
                state.addCandidateOpen ? trUI("Close") : trUI("+ Add candidate")}</button>` : ""}
        </div>
        ${state.addCandidateOpen && state.canRecord ? _addCandidateHtml() : ""}

        <div class="row wrap" style="align-items:flex-start;gap:10px;margin-top:10px">
            ${board.columns.map(column => `<div class="tr-panel" style="flex:1;min-width:150px">
                <div class="sm"><b>${states.esc(column.title)}</b></div>
                <div class="sm t3">${column.cards.length}</div>
                ${column.cards.map(card => `<button class="sm rc-candidate" data-card="${states.esc(card.application_id)}">
                    ${states.esc(card.candidate_name)}
                    ${state.canSchedule ? `<span>${trUI("Schedule interview")}</span>` : ""}</button>`).join("")}
            </div>`).join("")}
        </div>

        <div class="tr-card mt2" style="${board.held.length ? "" : "display:none"}">
            <div class="up t3">${trUI("Held — by name, and only this")}</div>
            ${board.held.map(card => `<div class="tr-track-row" data-card="${states.esc(card.application_id)}" style="cursor:pointer">
                <span class="grow"><b>${states.esc(card.candidate_name)}</b> · ${states.esc(card.round_title)}</span>
                <span class="sm" style="color:var(--dawn)">${trUI`review ${states.esc(card.review_date)}`}</span></div>`).join("")}
        </div>
        <div class="tr-card mt2" style="${board.deletion_pending.length ? "" : "display:none"}">
            <div class="up t3">${trUI("Pending deletion — paused, decided under Retention")}</div>
            ${board.deletion_pending.map(card => `<div class="tr-track-row">
                <span class="grow"><b>${states.esc(card.candidate_name)}</b>${card.reason ? ` — ${states.esc(card.reason)}` : ""}</span>
                <span class="sm t3">${trUI`requested ${new Date(card.requested_at*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()})}`}</span></div>`).join("")}
        </div>
        <div class="row wrap mt2" style="gap:16px">
            <details data-rejected><summary class="sm">${trUI`Rejected: ${board.rejected.length}`}</summary>
                ${board.rejected.map(card => `<button class="btn sm" data-card="${states.esc(card.application_id)}">
                    ${states.esc(card.candidate_name)} · ${states.esc(_reasonLabel(card.reason))}</button>`).join("")}
            </details>
            <div class="sm t3">${trUI`Completed: ${board.completed.length}`}</div>
        </div>
        ${load ? _loadHtml(load) : ""}
        <div id="rc-drawer"></div>`;

    root.querySelector("#rc-req-select").addEventListener("change", event => {
        state.selectedRequisitionId = event.target.value; state.selectedApplicationId = null; _pipeline(root);});
    root.querySelector("[data-rc=\"add-candidate\"]")?.addEventListener("click", _ => {
        state.addCandidateOpen = !state.addCandidateOpen; _renderPipeline(root, board, approved, load);});
    if (state.addCandidateOpen && state.canRecord) _wireAddCandidate(root);

    for (const card of root.querySelectorAll("[data-card]"))
        card.addEventListener("click", _ => {
            state.selectedApplicationId = card.getAttribute("data-card"); state.reschedulingPanelId = null;
            state.offerComposerOpen = false; _renderDrawer(root, true);
        });

    if (state.selectedApplicationId) _renderDrawer(root);
}

// interviewing is work, shown as work — listed by name, never ranked by load (K11)
const _loadHtml = load => `<div class="tr-card">
    <div class="up t3">${trUI("Interviewer load · this week")}</div>
    ${load.interviewers.length ? load.interviewers.map(row => `<div class="tr-track-row">
        <span class="grow"><b>${states.esc(row.name)}</b></span>
        <span class="sm t3">${trUI`${row.panels} panel${englishSuffix(row.panels)}${row.completed ?
            trUI` · ${row.completed} held` : ""} · ${locale.formatDuration(row.seconds)}`}</span></div>`).join("") :
        `<div class="tr-empty">${trUI("No panels scheduled this week.")}</div>`}
</div>`;

// Some browsers list aliases such as Asia/Calcutta. Preserve a saved name when editing notes.
function _candidateZoneOptions(current) {
    const zones = Intl.supportedValuesOf?.("timeZone") || [
        "Africa/Johannesburg", "America/Chicago", "America/Los_Angeles", "America/New_York",
        "America/Sao_Paulo", "Asia/Dubai", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney",
        "Europe/Berlin", "Europe/London", "Pacific/Auckland"
    ];
    const choices = new Set(zones);
    for (const zone of ["Asia/Kolkata", "Europe/Kyiv", current])
        if (zone?.includes("/") && safeZone(zone)) choices.add(zone);
    choices.delete("UTC");
    return `<option value="">${trUI("Not specified")}</option>` + ["UTC", ...[...choices].sort()].map(zone =>
        `<option value="${states.esc(zone)}"${zone == current ? " selected" : ""}>${states.esc(zone)}</option>`).join("");
}

const _addCandidateHtml = _ => `<div class="tr-card">
    <div class="row wrap">
        <label class="tw-field grow">${trUI("Full name")}<input class="inp" required id="rc-cand-name"></label>
        <label class="tw-field grow">${trUI("Email")}<input class="inp" required id="rc-cand-email" placeholder="name@example.com"></label>
        <label class="tw-field">${trUI("Phone")}<input class="inp" data-optional id="rc-cand-phone" style="width:150px"></label>
        <label class="tw-field">${trUI("Source")}<select class="inp" data-optional id="rc-cand-source">
            <option value="referral">${trUI("referral")}</option><option value="job_board">${trUI("job board")}</option>
            <option value="careers_page">${trUI("careers page")}</option><option value="internal">${trUI("internal")}</option>
            <option value="other" selected>${trUI("other")}</option>
        </select></label>
    </div>
    <div class="row wrap">
        <label class="tw-field">${trUI("Timezone")}<select class="inp" data-optional id="rc-cand-tz"
            style="width:220px">${_candidateZoneOptions()}</select></label>
        <label class="tw-field grow">${trUI("Availability")}<input class="inp" data-optional id="rc-cand-avail" placeholder="${trUI("When they said they can talk")}"></label>
        <button class="btn pri" data-rc="submit-candidate">${trUI("Add")}</button>
    </div>
</div>`;

function _wireAddCandidate(root) {
    root.querySelector("[data-rc=\"submit-candidate\"]").addEventListener("click", async _ => {
        const full_name = root.querySelector("#rc-cand-name").value.trim();
        const email = root.querySelector("#rc-cand-email").value.trim();
        if (!full_name || !email) {states.toast({message: trUI("A candidate needs a name and an email.")}); return;}
        const result = await _call("recruitmentpost", "apply", {requisition_id: state.selectedRequisitionId, full_name, email,
            phone: root.querySelector("#rc-cand-phone").value.trim(), source: root.querySelector("#rc-cand-source").value,
            timezone: root.querySelector("#rc-cand-tz").value || null,
            availability_notes: root.querySelector("#rc-cand-avail").value.trim() || null});
        if (!result) return;
        states.toast({message: trUI`${full_name} added to the pipeline.`});
        state.addCandidateOpen = false; await _pipeline(root);
    });
}

async function _renderDrawer(root, focus=false) {
    const holder = root.querySelector("#rc-drawer");
    if (!holder) return;
    const application_id = state.selectedApplicationId;
    holder.innerHTML = `<div class="tr-card mt2">${states.loading({rows: 3})}</div>`;
    // Ignore late responses when the recruiter has already selected someone else.
    const pending = holder.firstElementChild;
    const [record, legal, portalLinks, staff] = await Promise.all([
        _rest("candidate", {application_id}), _rest("legal_actions", {application_id}),
        state.canManagePortal ? _rest("portal_links", {application_id}) : null,
        state.canSchedule && !state.roster ? _call(API_CALENDAR, "roster", {date: _today()}) : null]);
    if (!pending.isConnected || state.selectedApplicationId != application_id) return;
    if (!record || !legal || record.application.application_id != application_id) {
        holder.innerHTML = states.error({title: trUI("Couldn’t load this application"), what: trUI("Reopen the candidate to try again.")});
        states.bind(holder, {retry: () => _renderDrawer(root, focus)});
        return;
    }
    if (staff) state.roster = staff.roster;
    const notice = state.panelNotice?.application_id == application_id ? state.panelNotice : null;
    state.panelNotice = null;
    const candidate = record.candidate;
    holder.innerHTML = `<div class="tr-card mt2">
        <div class="tr-card-top">
            <div class="grow"><h2 style="font-size:16px">${states.esc(candidate.full_name)}</h2>
                <p class="sm t2">${trUI`${states.esc(candidate.email)}${candidate.phone ? ` · ${states.esc(candidate.phone)}` : ""} ·
                    source: ${states.esc(statusLabel(candidate.source))}${candidate.referrer_person_id ?
                        trUI` · referred` : ""}`}</p></div>
            <button class="btn" data-rc="close-drawer">${trUI("Close")}</button>
        </div>
        ${record.blind_review_active ? `<div class="sm t3" style="color:var(--dawn)">${trUI("Blind review in effect —\n            name, email, phone and résumé are hidden until resume review is resolved.")}</div>` : ""}

        <div class="sm t2">${candidate.timezone ? `${trUI("Timezone")} <b>${states.esc(candidate.timezone)}</b>` :
            trUI("No timezone recorded — panel times show in yours until one is")}${candidate.availability_notes ?
            trUI` · they said “${states.esc(candidate.availability_notes)}”` : ""}</div>
        ${state.canSchedule ? `<div class="row wrap">
            <label class="tw-field">${trUI("Timezone")}<select class="inp" data-optional data-rc-tz
                style="width:220px">${_candidateZoneOptions(candidate.timezone)}</select></label>
            <label class="tw-field grow">${trUI("Availability")}<input class="inp" data-optional data-rc-avail placeholder="${trUI("When they said they can talk")}"
                value="${states.esc(candidate.availability_notes || "")}"></label>
            <button class="btn sm" data-rc="save-availability">${trUI("Save")}</button>
        </div>` : ""}

        <div class="row wrap" style="gap:5px">
            ${record.workflow.map(round => {
                const color = round.status == "passed" ? "var(--mint)" : round.status == "rejected" ? "var(--ember)" :
                    round.status == "held" ? "var(--dawn)" : "var(--t3)";
                return `<span class="mono sm" style="padding:3px 8px;border-radius:6px;background:var(--raise);color:${color}">
                    ${states.esc(round.title)} · ${states.esc(statusLabel(round.status.replace(/_/g, " ")))}</span>`;
            }).join("<span class=\"sm t3\">→</span>")}
        </div>
        ${record.terminal ? `<div class="tr-note">${record.terminal.kind == "completed" ?
            trUI("Completed the whole pipeline.") : record.terminal.kind == "withdrawn" ?
            trUI`Withdrew${record.terminal.reason ? ` — ${states.esc(record.terminal.reason)}` : ""}` :
            trUI`Rejected at ${states.esc(record.workflow.find(r => r.id == record.terminal.round_id)?.title || record.terminal.round_id)} — ${states.esc(_reasonLabel(record.terminal.reason))}`}</div>` : ""}
        ${_offerSectionHtml(record)}
        ${notice ? `<p class="tr-note" role="status">${states.esc(notice.message)}</p>` : ""}
        ${state.canManagePortal ? _portalLinkHtml(portalLinks?.links || [], notice?.token) : ""}

        ${legal.current_rounds.map(round => _currentRoundHtml(round, record)).join("")}

        <div class="up t3">${trUI("Evaluations")}</div>
        ${record.evaluations.map(evaluation => `<div class="tr-panel">
            <div class="sm"><b>${states.esc(evaluation.title)}</b> ${trUI`· ${evaluation.scorecard_count} scorecard${englishSuffix(evaluation.scorecard_count)}`}</div>
            ${evaluation.visible ? evaluation.scorecards.map(card => `<div class="sm">
                <b>${states.esc(statusLabel(card.recommendation))}</b>${card.score != null ? ` · ${card.score}` : ""} — ${states.esc(card.evidence || "")}</div>`).join("") :
                `<div class="sm t3">${trUI("Not visible until you submit your own for this round.")}</div>`}
        </div>`).join("")}

        <div class="up t3">${trUI("Activity")}</div>
        <div class="tr-panel">
            ${record.activity.map(item => `<div class="sm" data-rc-event="${states.esc(item.kind)}">
                <b>${states.esc(statusLabel(item.kind))}</b> · ${states.esc(record.workflow.find(r => r.id == item.round_id)?.title || item.round_id)}
                · ${states.esc(item.actor_name || item.actor_person_id)} · ${new Date(item.occurred_at*1000).toLocaleString(uiLanguage, {timeZone: userZone()})}
                · ${trUI("Workflow")} v${states.esc(item.workflow_version)}
                ${item.reason ? " · " + states.esc(_reasonLabel(item.reason)) : ""}
                ${item.reason_detail ? " · " + states.esc(item.reason_detail) : ""}</div>`).join("") || `<div class="sm t3">${trUI("Nothing yet.")}</div>`}
        </div>
    </div>`;

    if (focus || notice) (state.reschedulingPanelId && holder.querySelector('[data-rc="panel-move-cancel"]') ||
        holder).scrollIntoView({block: "start"});
    holder.querySelector("[data-rc=\"close-drawer\"]").addEventListener("click", _ => {
        state.selectedApplicationId = null; state.reschedulingPanelId = null;
        state.offerComposerOpen = false; holder.innerHTML = "";});
    holder.querySelector("[data-rc=\"save-availability\"]")?.addEventListener("click", async _ => {
        const result = await _call("recruitmentpost", "update_candidate", {candidate_id: candidate.candidate_id,
            timezone: holder.querySelector("[data-rc-tz]").value || null,
            availability_notes: holder.querySelector("[data-rc-avail]").value.trim() || null});
        if (!result) return;
        states.toast({message: trUI("Availability saved.")}); _renderDrawer(root);
    });

    for (const roundBlock of holder.querySelectorAll("[data-round-actions]")) _wireCurrentRound(roundBlock, root, record);
    _wireOfferSection(holder, root, record);

    holder.querySelector("[data-rc=\"generate-portal-link\"]")?.addEventListener("click", async _ => {
        const result = await _rest("generate_portal_link", {application_id: state.selectedApplicationId});
        if (result) {states.toast({message: trUI("Link generated — copy it and send it to the candidate yourself.")}); _renderDrawer(root);}
    });
    holder.querySelector("[data-rc=\"revoke-portal-link\"]")?.addEventListener("click", async _ => {
        const result = await _rest("revoke_portal_link", {link_id: holder.querySelector("[data-rc=\"revoke-portal-link\"]").getAttribute("data-id")});
        if (result) {state.panelNotice = null; states.toast({message: trUI("Revoked.")}); _renderDrawer(root);}
    });
}

function _reasonLabel(reason) {
    const labels = {skills_gap: trUI("Skills gap"), experience_level: trUI("Experience level"),
        role_fit: trUI("Role fit"), compensation: trUI("Compensation"), withdrew: trUI("Candidate withdrew"),
        position_closed: trUI("Position closed")};
    return Object.hasOwn(labels, reason) ? labels[reason] : reason;
}

function _currentRoundHtml(round, record) {
    const advance = round.actions.find(a => a.action == "advance");
    const skip = round.actions.find(a => a.action == "skip");
    return `<div class="tr-panel" data-round-actions="${states.esc(round.round_id)}">
        <div class="sm"><b>${states.esc(round.title)}</b>${round.state == "held" ?
            trUI` · held, review ${states.esc(round.review_date)}` : ""}</div>
        ${round.submitted_by_me ? `<p class="sm">${trUI("Scorecard submitted.")}</p>` : ""}
        ${state.canScore && !round.submitted_by_me && round.scorecard_criteria.length ? `
            <div class="up t3">${trUI("Submit scorecard")}</div>
            ${round.scorecard_criteria.map(criterion => `<label class="row" data-crit="${states.esc(criterion.id)}">
                <span class="sm" style="flex:1">${states.esc(criterion.label)}</span>
                <select class="inp" required data-sc-rating style="width:70px">
                    <option value="1">1</option><option value="2">2</option><option value="3" selected>3</option>
                    <option value="4">4</option><option value="5">5</option>
                </select></label>`).join("")}
            <label>${trUI("Evidence (80+ chars for a rating below 3 or above 4)")}<textarea class="inp" data-optional data-sc-evidence style="width:100%;min-height:50px"></textarea></label>
            <div class="row wrap">
                <label>${trUI("Recommendation")} <select class="inp" required data-sc-recommendation style="width:140px">
                    <option value="strong_no">${trUI("Strong no")}</option><option value="no">${trUI("No")}</option>
                    <option value="lean_yes">${trUI("Lean yes")}</option><option value="yes" selected>${trUI("Yes")}</option>
                    <option value="strong_yes">${trUI("Strong yes")}</option>
                </select></label>
                <button class="btn" data-rc="submit-score">${trUI("Submit scorecard")}</button>
                ${state.canRecord ? `<button class="btn pri" data-rc="score-advance">${trUI("Submit & advance")}</button>` : ""}
            </div>` : ""}
        ${state.canRecord ? `
        <div class="row wrap">
            <button class="btn pri" data-rc="advance" data-ready="${advance.legal}">${trUI("Advance")}</button>
            ${advance.legal ? "" : `<span class="sm t2">${states.esc(trUI(advance.why_not))}</span>`}
            <button class="btn danger" data-rc="reject">${trUI("Reject")}</button>
        </div>
        <form data-rejection hidden>
            <div class="lv-fields"><label>${trUI("Rejection reason")}
                <select class="inp" required name="reason"><option value="">${trUI("Select a reason")}</option>
                    ${record.rejection_reasons.map(key => `<option value="${states.esc(key)}">${states.esc(_reasonLabel(key))}</option>`).join("")}
                </select></label>
            <label>${trUI("Supporting details")}<textarea data-optional class="inp" name="detail" maxlength="2000"></textarea></label></div>
            <div class="row"><button class="btn danger" type="submit">${trUI("Confirm rejection")}</button>
                <button class="btn" type="button">${trUI("Cancel")}</button></div>
        </form>
        <div class="row wrap">
            <label>${trUI("Hold or cancellation reason")} <input class="inp" required data-tr-reason style="width:140px"></label>
            <label>${trUI("Review date for holds")} <input class="inp" required type="date" data-tr-review style="width:150px"></label>
            <button class="btn" data-rc="hold">${trUI("Hold")}</button>
            <button class="btn" data-rc="skip"${skip.legal ? "" : " disabled"} title="${states.esc(skip.why_not || "")}">${trUI`Skip${
                skip.legal ? "" : ` — ${states.esc(skip.why_not)}`}`}</button>
            <button class="btn" data-rc="reschedule" title="${trUI("Keep this round open and restart its deadline without moving an interview")}">${trUI("Restart round SLA")}</button>
            <button class="btn" data-rc="cancel" title="${trUI("Removes this round from the candidate's process")}">${trUI("Cancel round")}</button>
        </div>` : `<p class="sm t2">${trUI("You do not have permission to change this stage.")}</p>`}
        <div class="sm" data-round-status role="status"></div>
        ${panelsHtml(round, record, state)}
    </div>`;
}

function _wireCurrentRound(block, root, record) {
    const roundId = block.getAttribute("data-round-actions");
    const target = {application_id: record.application.application_id, round_id: roundId};
    const feedback = block.querySelector("[data-round-status]");
    const ids = new Map();
    const post = async (op, fields) => {
        const key = JSON.stringify(fields);
        if (!ids.has(key)) ids.set(key, clientEventId());
        return _call("recruitmentpost", op, {...target, ...fields, client_event_id: ids.get(key)},
            message => {feedback.textContent = message;});
    };
    const perform = async task => {
        if (block.inert) return;
        block.inert = true;
        feedback.textContent = "";
        try {
            const message = await task();
            if (!message || !block.isConnected) return;
            state.panelNotice = {application_id: target.application_id, message};
            states.toast({message});
            await _pipeline(root);
        } catch (error) {feedback.textContent = error.message;}
        finally {
            block.inert = false;
            if (feedback.isConnected && feedback.textContent) feedback.scrollIntoView({block: "nearest"});
        }
    };
    const ratings = [...block.querySelectorAll("[data-sc-rating]")];
    const evidence = block.querySelector("[data-sc-evidence]");
    for (const rating of ratings) rating.addEventListener("change", () => {
        evidence.required = ratings.some(field => Number(field.value) < 3 || Number(field.value) > 4);
        evidence.toggleAttribute("data-optional", !evidence.required);
    });
    const score = advance => perform(async () => {
        const criteria_ratings = [...block.querySelectorAll("[data-crit]")].map(row => ({
            criterion_id: row.dataset.crit, rating: Number(row.querySelector("[data-sc-rating]").value)}));
        if (!await post("scorecard", {criteria_ratings, evidence: evidence.value,
            recommendation: block.querySelector("[data-sc-recommendation]").value})) return;
        if (!advance || !block.isConnected) return trUI("Scorecard submitted.");
        if (!await post("transition", {kind: "advanced"}))
            return trUI("Scorecard submitted.") + " " + feedback.textContent;
        return trUI("Scorecard submitted and stage advanced.");
    });
    const action = name => block.querySelector(`[data-rc="${name}"]`);
    action("submit-score")?.addEventListener("click", () => score(false));
    action("score-advance")?.addEventListener("click", () => score(true));
    const rejection = block.querySelector("[data-rejection]");
    if (rejection) {
        action("reject").onclick = () => {rejection.hidden = false; rejection.elements.reason.focus();};
        rejection.querySelector("[type=button]").onclick = () => {rejection.hidden = true;};
        rejection.onsubmit = event => {
            event.preventDefault();
            perform(async () => {
                if (await post("transition", {kind: "rejected", reason: rejection.elements.reason.value,
                    reason_detail: rejection.elements.detail.value.trim() || undefined})) return trUI("Candidate rejected.");
            });
        };
    }
    for (const [name, kind] of Object.entries({advance: "advanced", hold: "held", skip: "skipped",
        reschedule: "rescheduled", cancel: "cancelled"})) {
        action(name)?.addEventListener("click", () => perform(async () => {
            const reason = ["held", "cancelled"].includes(kind) ? block.querySelector("[data-tr-reason]").value.trim() : undefined;
            const review_date = kind == "held" ? block.querySelector("[data-tr-review]").value : undefined;
            if (reason === "") throw new Error(trUI`${statusLabel(kind)} needs a reason.`);
            if (kind == "held" && !review_date) throw new Error(trUI("A hold needs a review date."));
            if (await post("transition", {kind, reason, review_date})) return trUI`Recorded — ${statusLabel(kind)}.`;
        }));
    }

    wirePanels(block, record, state, {
        post: (op, request) => _call("recruitmentpost", op, request),
        move: id => {state.reschedulingPanelId = id; _renderDrawer(root, !!id);},
        refresh: async (result, message) => {
            const delivery = result.delivery == "queued" ? trUI(" Candidate email queued.") :
                result.delivery == "portal_only" ? (state.canManagePortal ? trUI(" Email unavailable. Share the candidate portal link.") :
                    trUI(" Email unavailable. Contact the recruiter to notify the candidate.")) : "";
            state.panelNotice = {application_id: record.application.application_id, message: message + delivery,
                token: state.canManagePortal ? result.portal_token : null};
            states.toast({message: message + delivery});
            state.reschedulingPanelId = null;
            await _pipeline(root);
        }
    });
}

// -- K8: the offer, once the candidate has passed every round --

/** K9: a private portal link for the candidate, also used when email is unavailable. */
function _portalLinkHtml(links, suppliedToken) {
    const active = links.find(link => !link.revoked_at);
    return `<div class="up t3">${trUI("Candidate portal")}</div>
        <div class="tr-panel">
            ${active || suppliedToken ? `<div class="sm">${trUI`Active${active?.last_used_at ?
                    trUI` · last opened ${new Date(active.last_used_at*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()})}` : trUI(" · not opened yet")}`}</div>
                <div class="row wrap" style="gap:6px">
                    <label class="tw-field grow">${trUI("Candidate portal link")}<input class="inp" aria-label="${trUI("Candidate portal link")}" readonly value="${states.esc(_portalUrl(active?.token || suppliedToken))}" onclick="this.select()"></label>
                    ${active ? `<button class="btn sm" data-rc="revoke-portal-link" data-id="${states.esc(active.link_id)}">${trUI("Revoke")}</button>` : ""}
                </div>` :
                `<div class="sm t3">${trUI("No active link. Generate a link to share with the candidate.")}</div>
                <button class="btn sm" data-rc="generate-portal-link">${trUI("Generate link")}</button>`}
        </div>`;
}

const _portalUrl = token => `${APP_CONSTANTS.PORTAL_HTML}?token=${encodeURIComponent(token)}`;

function _offerSectionHtml(record) {
    if (record.terminal?.kind != "completed") return "";
    const offers = record.offers || [];
    const current = offers[0] || null;
    const history = offers.slice(1);
    return `<div class="up t3">${trUI("Offer")}</div>
        <div class="tr-panel" data-offer-section>
            ${current ? _offerCardHtml(current) : `<div class="sm t3">${trUI("No offer built yet.")}</div>`}
            ${state.canOffer ? _offerActionsHtml(current, record.recommendations, record.decline_reasons) : ""}
        </div>
        ${state.offerComposerOpen ? _offerComposerHtml(current) : ""}
        ${history.length ? `<div class="tr-panel">
            <div class="up t3">${trUI("Earlier versions")}</div>
            ${history.map(o => `<div class="sm t3">v${o.version} · ${states.esc(statusLabel(o.status.replace(/_/g, " ")))} ·
                ${_money(o.fixed_amount)}${o.decline_reason ? ` · ${states.esc(statusLabel(o.decline_reason.replace(/_/g, " ")))}` : ""}</div>`).join("")}
        </div>` : ""}`;
}

function _offerCardHtml(offer) {
    const pct = offer.percentile;
    return `<div class="sm"><b>v${offer.version} · ${states.esc(statusLabel(offer.status.replace(/_/g, " ")))}</b> ·
            ${_money(offer.fixed_amount)}${offer.variable_amount ? trUI` + ${_money(offer.variable_amount)} variable` : ""}${
            offer.joining_bonus ? trUI` + ${_money(offer.joining_bonus)} joining bonus` : ""}</div>
        <div class="sm t3">${trUI`Start ${states.esc(offer.start_date)} · expires ${states.esc(offer.expires_on)}`}</div>
        ${pct != null ? `<div style="position:relative;height:8px;background:var(--raise);border-radius:4px;margin:6px 0">
                <span style="position:absolute;left:${Math.min(100, Math.max(0, pct))}%;top:-3px;width:2px;height:14px;background:var(--brand)"></span>
            </div>
            <div class="sm t3">${trUI`${pct}th percentile of the band (${_money(offer.band_min)}–${_money(offer.band_max)})`}</div>` :
            `<div class="sm t3">${trUI("No band declared on the requisition — percentile not computed.")}</div>`}
        ${offer.rationale ? `<div class="sm t3">${trUI`Rationale: ${states.esc(offer.rationale)}`}</div>` : ""}
        ${offer.status == "pending_approval" ? `<div class="sm t3">${trUI`${offer.approvals_received} of ${
            offer.required_approvals} approval${englishSuffix(offer.required_approvals)}${
            offer.approvers?.length ? ` — ${offer.approvers.map(name => states.esc(name)).join(", ")}` : ""}${
            offer.approved_by_actor ? trUI(" · you've approved this") : ""}`}</div>` : ""}
        ${offer.status == "declined" && offer.decline_reason ? `<div class="sm t3">${trUI`Declined — ${
            states.esc(statusLabel(offer.decline_reason.replace(/_/g, " ")))}${
            offer.decline_detail ? `: ${states.esc(offer.decline_detail)}` : ""}`}</div>` : ""}
        ${offer.status == "withdrawn" && offer.withdrawn_reason ? `<div class="sm t3">${trUI`Withdrawn — ${
            states.esc(offer.withdrawn_reason)}`}</div>` : ""}`;
}

function _offerActionsHtml(current, recommendations, declineReasons) {
    if (!current) return `<div class="row wrap"><button class="btn pri" data-rc="offer-build">${trUI("Build offer")}</button></div>`;
    const buttons = [];
    if (current.status == "pending_approval") buttons.push(current.approved_by_actor ?
        `<button class="btn" disabled title="${trUI("You've already approved this offer")}">${trUI("Approved")}</button>` :
        `<button class="btn pri" data-rc="offer-approve">${trUI("Approve")}</button>`);
    if (current.status == "approved") buttons.push(`<button class="btn pri" data-rc="offer-send">${trUI("Send")}</button>`);
    if (current.status == "sent") buttons.push(`<button class="btn" data-rc="offer-viewed">${trUI("Mark viewed")}</button>`);
    if (["sent", "viewed"].includes(current.status)) {
        buttons.push(`<button class="btn" data-rc="offer-negotiate">${trUI("Negotiate")}</button>`,
            `<button class="btn pri" data-rc="offer-accept">${trUI("Accept")}</button>`,
            `<label class="tw-field">${trUI("Reason for declining:")}<select class="inp" required data-offer-decline-reason style="width:160px"><option value="">${trUI("decline reason…")}</option>${
                (declineReasons || []).map(reason => `<option value="${reason}">${states.esc(statusLabel(reason.replace(/_/g, " ")))}</option>`).join("")}</select></label>`,
            `<button class="btn danger" data-rc="offer-decline">${trUI("Decline")}</button>`,
            `<label class="tw-field">${trUI("Withdrawal reason")}<input class="inp" required data-offer-withdraw-reason style="width:160px"></label>`,
            `<button class="btn danger" data-rc="offer-withdraw">${trUI("Withdraw")}</button>`);
    }
    return buttons.length ? `<div class="row wrap">${buttons.join("")}</div>` : "";
}

function _offerComposerHtml(negotiating) {
    return `<div class="build-q">
        <div class="sm"><b>${negotiating ? trUI`Negotiate — revises v${negotiating.version}` : trUI("Build offer")}</b></div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Fixed amount")}<input class="inp" required type="number" min="1" data-of-fixed style="width:150px"
                value="${negotiating ? negotiating.fixed_amount : ""}"></label>
            <label class="tw-field">${trUI("Variable amount")}<input class="inp" data-optional type="number" min="0" data-of-variable style="width:150px"
                value="${negotiating?.variable_amount ?? ""}"></label>
            <label class="tw-field">${trUI("Joining bonus")}<input class="inp" data-optional type="number" min="0" data-of-bonus style="width:170px"
                value="${negotiating?.joining_bonus ?? ""}"></label>
        </div>
        <div class="row wrap">
            <label class="tw-field">${trUI("Start date")}<input class="inp" required type="date" data-of-start style="width:160px" value="${negotiating?.start_date || _tomorrow()}"></label>
            <label class="tw-field">${trUI("Expiry date")}<input class="inp" required type="date" data-of-expires style="width:160px" value="${negotiating?.expires_on || ""}"></label>
        </div>
        <label class="tw-field grow">${trUI("Deviation rationale — required above the 75th percentile or above the band")}<input class="inp" data-of-rationale
            value="${states.esc(negotiating?.rationale || "")}"></label>
        <label class="tw-field">${trUI("Letter note")}<textarea class="inp" data-optional data-of-letter style="min-height:44px">${
            states.esc(negotiating?.letter_note || "")}</textarea></label>
        <div class="row wrap">
            <button class="btn" data-rc="offer-composer-cancel">${trUI("Cancel")}</button>
            <button class="btn pri push" data-rc="offer-submit">${negotiating ? trUI("Send revision") : trUI("Build offer")}</button>
        </div>
    </div>`;
}

function _wireOfferSection(holder, root, record) {
    const section = holder.querySelector("[data-offer-section]");
    if (!section) return;
    const current = (record.offers || [])[0] || null;

    holder.querySelector("[data-rc=\"offer-build\"]")?.addEventListener("click", _ => {
        state.offerComposerOpen = true; _renderDrawer(root);});
    holder.querySelector("[data-rc=\"offer-negotiate\"]")?.addEventListener("click", _ => {
        state.offerComposerOpen = true; _renderDrawer(root);});
    holder.querySelector("[data-rc=\"offer-composer-cancel\"]")?.addEventListener("click", _ => {
        state.offerComposerOpen = false; _renderDrawer(root);});

    holder.querySelector("[data-rc=\"offer-approve\"]")?.addEventListener("click", async _ => {
        const result = await _rest("approve_offer", {offer_version_id: current.offer_version_id});
        if (!result) return;
        states.toast({message: result.approved ? trUI("Approved — the offer is now fully approved.") :
            trUI`Approved — ${result.approvals_received} of ${result.required_approvals} so far.`});
        await _pipeline(root);
    });
    holder.querySelector("[data-rc=\"offer-send\"]")?.addEventListener("click", async _ => {
        const result = await _rest("send_offer", {offer_version_id: current.offer_version_id});
        if (!result) return;
        states.toast({message: trUI("Offer sent.")}); await _pipeline(root);
    });
    holder.querySelector("[data-rc=\"offer-viewed\"]")?.addEventListener("click", async _ => {
        const result = await _rest("offer_viewed", {offer_version_id: current.offer_version_id});
        if (!result) return;
        states.toast({message: trUI("Marked as viewed.")}); await _pipeline(root);
    });
    holder.querySelector("[data-rc=\"offer-accept\"]")?.addEventListener("click", async _ => {
        const confirmed = await states.confirmAction({title: trUI("Accept this offer?"),
            body: trUI("This is the candidate's final answer, recorded on their behalf."), confirmLabel: trUI("Accept")});
        if (!confirmed) return;
        const result = await _rest("offer_outcome", {offer_version_id: current.offer_version_id, outcome: "accepted"});
        if (!result) return;
        states.toast({message: trUI("Offer accepted.")}); await _pipeline(root);
    });
    holder.querySelector("[data-rc=\"offer-decline\"]")?.addEventListener("click", async _ => {
        const decline_reason = holder.querySelector("[data-offer-decline-reason]").value;
        if (!decline_reason) {states.toast({message: trUI("Pick why the offer was declined.")}); return;}
        const result = await _rest("offer_outcome", {offer_version_id: current.offer_version_id,
            outcome: "declined", decline_reason});
        if (!result) return;
        states.toast({message: trUI("Recorded as declined.")}); await _pipeline(root);
    });
    holder.querySelector("[data-rc=\"offer-withdraw\"]")?.addEventListener("click", async _ => {
        const reason = holder.querySelector("[data-offer-withdraw-reason]").value.trim();
        if (!reason) {states.toast({message: trUI("A withdrawal needs a reason — it's a legal event.")}); return;}
        const confirmed = await states.confirmDestructive({title: trUI("Withdraw this offer?"),
            body: trUI("This is recorded as a legal event and cannot be undone."), confirmLabel: trUI("Withdraw")});
        if (!confirmed) return;
        const result = await _rest("offer_outcome", {offer_version_id: current.offer_version_id,
            outcome: "withdrawn", reason});
        if (!result) return;
        states.toast({message: trUI("Offer withdrawn.")}); await _pipeline(root);
    });

    holder.querySelector("[data-rc=\"offer-submit\"]")?.addEventListener("click", async _ => {
        const fixed_amount = Number(holder.querySelector("[data-of-fixed]").value);
        const start_date = holder.querySelector("[data-of-start]").value;
        const expires_on = holder.querySelector("[data-of-expires]").value;
        if (!(fixed_amount > 0)) {states.toast({message: trUI("Enter a fixed amount.")}); return;}
        if (!start_date || !expires_on) {states.toast({message: trUI("Set both a start date and an expiry.")}); return;}
        const payload = {fixed_amount, start_date, expires_on,
            variable_amount: holder.querySelector("[data-of-variable]").value ?
                Number(holder.querySelector("[data-of-variable]").value) : undefined,
            joining_bonus: holder.querySelector("[data-of-bonus]").value ?
                Number(holder.querySelector("[data-of-bonus]").value) : undefined,
            rationale: holder.querySelector("[data-of-rationale]").value.trim() || undefined,
            letter_note: holder.querySelector("[data-of-letter]").value.trim() || undefined};

        const result = current && ["sent", "viewed"].includes(current.status) ?
            await _rest("negotiate_offer", {offer_version_id: current.offer_version_id, ...payload}) :
            await _rest("build_offer", {application_id: state.selectedApplicationId,
                client_event_id: crypto.randomUUID(), ...payload});
        if (!result) return;
        states.toast({message: trUI`Offer v${result.version} — ${result.required_approvals} approval${
            englishSuffix(result.required_approvals)} needed.`});
        state.offerComposerOpen = false; await _pipeline(root);
    });
}

const _money = amount => amount == null ? "—" : Number(amount).toLocaleString(uiLanguage);

// ---------------------------------------------------------------------------
// K11 — recruitment analytics & SLA: pure reporting, gated the same as
// everything else on this screen. Funnel/time-in-stage/SLA are scoped to
// one workflow template at a time — a round graph only means something
// within one; sources, declines and interviewer load are org-wide.
// ---------------------------------------------------------------------------

async function _analytics(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const workflowsResponse = await _rest("workflows");
    if (!workflowsResponse) return;
    const workflows = workflowsResponse.workflows || [];
    if (!workflows.length) {
        root.innerHTML = `<div class="tr-empty">${trUI("No workflows published yet — publish one on the Workflows tab first.")}</div>`;
        return;
    }
    if (!state.analyticsWorkflowCode || !workflows.some(w => w.workflow_code == state.analyticsWorkflowCode))
        state.analyticsWorkflowCode = workflows[0].workflow_code;

    const [from_date, to_date] = _last12Months();
    const [funnel, overview, load] = await Promise.all([
        _rest("funnel", {workflow_code: state.analyticsWorkflowCode}),
        _rest("analytics_overview", {}),
        _rest("interviewer_load", {from_date, to_date})]);
    if (!funnel || !overview || !load) return;
    _renderAnalytics(root, workflows, funnel, overview, load);
}

function _renderAnalytics(root, workflows, funnel, overview, load) {
    const maxReached = Math.max(1, ...funnel.funnel.map(r => r.reached));
    const currentTitle = workflows.find(w => w.workflow_code == state.analyticsWorkflowCode)?.title || "";
    const totalSeconds = load.interviewers.reduce((sum, row) => sum + row.seconds, 0);

    root.innerHTML = `
        <div class="row wrap">
            <label class="tw-field">${trUI("Workflow")}<select class="inp" id="rc-analytics-workflow">
                ${workflows.map(w => `<option value="${states.esc(w.workflow_code)}"${
                    w.workflow_code == state.analyticsWorkflowCode ? " selected" : ""}>${states.esc(w.title)}</option>`).join("")}
            </select></label>
            <span class="sm t3">${states.esc(funnel.from_date)} – ${states.esc(funnel.to_date)}</span>
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI`Funnel · ${states.esc(currentTitle)}`}</div>
            ${funnel.funnel.map(row => `
                <div class="tr-track-row">
                    <span style="width:130px">${states.esc(row.title)}</span>
                    <div class="tr-bar grow"><span style="width:${Math.round((row.reached/maxReached)*100)}%"></span></div>
                    <span class="sm t3" style="width:120px;text-align:right">${row.reached}${
                        row.pct_of_previous != null ? ` · ${row.pct_of_previous}%${row.is_acceptance ? " acceptance" : ""}` : ""}</span>
                </div>`).join("")}
            ${funnel.applied == 0 ? `<div class="sm t3" style="margin-top:8px">${trUI("No applications in this window yet.")}</div>` : ""}
        </div>

        <div class="row wrap" style="align-items:flex-start;gap:14px;margin-top:10px">
            <div class="tr-card grow">
                <div class="up t3">${trUI("Time in stage")}</div>
                ${funnel.time_in_stage.map(stage => {
                    const breached = stage.sla_days != null && stage.median_days != null && stage.median_days > stage.sla_days;
                    const color = stage.median_days == null ? "" : breached ? "var(--ember)" : "var(--mint)";
                    return `<div class="tr-track-row">
                        <span class="grow">${states.esc(stage.title)}</span>
                        <span class="sm" style="color:${color}">${stage.median_days != null ? `${stage.median_days}d` : "—"}${
                            stage.sla_days != null ? ` <span class="t3">${trUI`(SLA ${stage.sla_days}d${
                                stage.sla_met_pct != null ? trUI`, met ${stage.sla_met_pct}%` : ""})`}</span>` : ""}</span></div>`;
                }).join("")}
                <div class="sm t3" style="margin-top:8px">${funnel.median_time_to_hire_days != null ?
                    trUI`Median time to hire: ${funnel.median_time_to_hire_days} days.` : trUI("No completed hires in this window yet.")}</div>
            </div>

            <div class="tr-card grow">
                <div class="up t3">${trUI("Interviewer load · last 12 months")}</div>
                <div class="sm t3">${trUI`${locale.formatDuration(totalSeconds)} across ${load.interviewers.length} interviewer${
                    englishSuffix(load.interviewers.length)}.${load.concentration_pct != null ?
                        trUI` ${load.concentration_pct}% sat with the busiest ${load.concentration_headcount}.` : ""}`}</div>
                <div class="sm t3" style="margin-top:4px">${trUI("Reported as distribution, never as a ranking.")}</div>
                ${load.interviewers.length ? load.interviewers.map(row => `<div class="tr-track-row">
                    <span class="grow">${states.esc(row.name)}</span>
                    <span class="sm t3">${trUI`${row.panels} panel${englishSuffix(row.panels)} · ${locale.formatDuration(row.seconds)}`}</span></div>`).join("") :
                    `<div class="tr-empty">${trUI("No panels in this window.")}</div>`}
            </div>
        </div>

        <div class="row wrap" style="align-items:flex-start;gap:14px;margin-top:10px">
            <div class="tr-card grow">
                <div class="up t3">${trUI("Sources")}</div>
                ${overview.sources.length ? overview.sources.map(s => `<div class="tr-track-row">
                    <span class="grow">${states.esc(statusLabel(s.source))}</span>
                    <span class="sm t3">${trUI`${s.applicant_pct}% of applicants · ${s.hire_pct}% of hires`}</span></div>`).join("") :
                    `<div class="tr-empty">${trUI("No applications in this window.")}</div>`}
                <div class="sm t3" style="margin-top:8px">${trUI("Compared on hires, not on raw applicant counts.")}</div>
            </div>
            <div class="tr-card grow">
                <div class="up t3">${trUI("Why offers fail")}</div>
                ${overview.declines.length ? overview.declines.map(d => `<div class="tr-track-row">
                    <span class="grow">${states.esc(statusLabel(d.decline_reason))}</span>
                    <span class="sm t3">${d.count}</span></div>`).join("") :
                    `<div class="tr-empty">${trUI("No declines in this window.")}</div>`}
                <div class="sm t3" style="margin-top:8px">${trUI`${overview.offers_total} offer${
                    englishSuffix(overview.offers_total)} built in this window.`}</div>
            </div>
        </div>`;

    root.querySelector("#rc-analytics-workflow").addEventListener("change", event => {
        state.analyticsWorkflowCode = event.target.value; _analytics(root);
    });
}

/** Trailing 12 calendar months, as ISO dates — the analytics window's default. */
function _last12Months() {
    const to = _today();
    const from = new Date(`${to}T00:00:00Z`);
    from.setUTCMonth(from.getUTCMonth() - 12);
    return [from.toISOString().substring(0, 10), to];
}

// ---------------------------------------------------------------------------
// K12 (slice 1) — the retention policy and the J7-shaped preview/execute run
// ---------------------------------------------------------------------------

async function _retention(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const policy = state.canPublishRetention || state.canOperateRetention ? await _rest("retention_policy") : null;
    if ((state.canPublishRetention || state.canOperateRetention) && !policy) return;
    const deletionRequests = state.canManageDataRequests ? await _rest("pending_deletion_requests") : null;
    if (state.canManageDataRequests && !deletionRequests) return;
    _renderRetention(root, policy, deletionRequests);
}

function _renderRetention(root, policy, deletionRequests) {
    root.innerHTML = `
        ${state.canPublishRetention ? _retentionPolicyCardHtml(policy) : ""}
        ${state.canOperateRetention ? _retentionRunCardHtml(policy) : ""}
        ${state.canManageDataRequests ? _deletionRequestsCardHtml(deletionRequests) : ""}`;
    _wireRetention(root, policy, deletionRequests);
}

function _retentionPolicyCardHtml(policy) {
    return `<div class="tr-card">
        <div class="up t3">${trUI`Retention policy${policy.published ? ` · v${policy.version}` : trUI(" · unpublished default")}`}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="sm t3">${trUI("Rejected, no consent to retain")}<br>
                <input class="inp" required id="rc-ret-noconsent" type="number" min="0" value="${policy.no_consent_days}" style="width:100px"> ${trUI("days")}</label>
            <label class="sm t3">${trUI("Rejected, consented")}<br>
                <input class="inp" required id="rc-ret-consent" type="number" min="0" value="${policy.consent_days}" style="width:100px"> ${trUI("days")}</label>
            <label class="sm t3">${trUI("Withdrew")}<br>
                <input class="inp" required id="rc-ret-withdrawn" type="number" min="0" value="${policy.withdrawn_days}" style="width:100px"> ${trUI("days")}</label>
        </div>
        <p class="sm t3" style="margin-top:6px">${trUI("Hired candidates move to the employee record — never deleted by this\n            run. Rejected-and-consented candidates re-anchor their window on their own last \"keep my details\"\n            action, so consenting again in the portal extends it.")}</p>
        <div class="row wrap" style="gap:6px;margin-top:8px">
            <label class="sm t3"><input type="checkbox" id="rc-ret-stepup" required> ${trUI("I have re-authenticated for this action")}</label>
            <button class="btn pri" data-rc="publish-retention">${trUI("Publish")}</button>
        </div>
    </div>`;
}

function _retentionRunCardHtml(policy) {
    const preview = state.retentionPreview;
    return `<div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("Retention run")}</div>
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <button class="btn" data-rc="preview-retention">${trUI("Preview")}</button>
            ${preview ? `<button class="btn danger" data-rc="execute-retention">${trUI("Execute")}</button>` : ""}
        </div>
        ${preview ? (preview.eligible.length ? `<div style="margin-top:8px">
                ${preview.eligible.map(c => `<div class="tr-track-row">
                    <span class="grow">${states.esc(c.full_name)}</span>
                    <span class="sm t3">${trUI`eligible since ${new Date(c.eligible_since*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()})}`}</span>
                </div>`).join("")}
            </div>` : `<div class="tr-empty" style="margin-top:8px">${trUI("Nobody is due — nothing for this run to do.")}</div>`) : ""}
        ${state.retentionResult ? `<p class="sm t3" style="margin-top:8px">${trUI`Last run erased ${state.retentionResult.erased_count} candidate(s).`}</p>` : ""}
    </div>`;
}

function _deletionRequestsCardHtml(deletionRequests) {
    const requests = deletionRequests.requests;
    return `<div class="tr-card" style="margin-top:10px">
        <div class="up t3">${trUI("Deletion requests")}</div>
        ${requests.length ? requests.map(r => _deletionRequestRowHtml(r)).join("") :
            `<div class="tr-empty">${trUI("Nothing waiting.")}</div>`}
    </div>`;
}

function _deletionRequestRowHtml(r) {
    const open = state.openDeletionDecision == r.application_id;
    return `<div class="tr-track-row">
        <span class="grow"><b>${states.esc(r.full_name)}</b> · ${states.esc(r.requisition_title)}
            <br><span class="sm t3">${trUI`${r.reason ? states.esc(r.reason) : trUI("no reason given")} ·
                requested ${new Date(r.requested_at*1000).toLocaleDateString(uiLanguage, {timeZone: userZone()})}`}</span></span>
        <button class="btn sm danger" data-rc="approve-deletion" data-id="${states.esc(r.application_id)}">${trUI("Approve")}</button>
        <button class="btn sm" data-rc="decline-deletion-open" data-id="${states.esc(r.application_id)}">${open ? trUI("Close") : trUI("Decline")}</button>
    </div>
    ${open ? `<div class="tr-panel" style="margin-top:4px">
        <div class="row wrap" style="gap:6px">
            <label class="tw-field grow">${trUI("Reason for declining:")}<input class="inp" required id="rc-decline-deletion-reason"></label>
            <button class="btn sm danger" data-rc="do-decline-deletion" data-id="${states.esc(r.application_id)}">${trUI("Decline")}</button>
        </div>
    </div>` : ""}`;
}

function _wireRetention(root, policy, deletionRequests) {
    root.querySelector("[data-rc=\"publish-retention\"]")?.addEventListener("click", async _ => {
        const no_consent_days = Number(root.querySelector("#rc-ret-noconsent").value);
        const consent_days = Number(root.querySelector("#rc-ret-consent").value);
        const withdrawn_days = Number(root.querySelector("#rc-ret-withdrawn").value);
        const step_up_verified = root.querySelector("#rc-ret-stepup").checked;
        if (!step_up_verified) {states.toast({message: trUI("Confirm re-authentication before publishing.")}); return;}
        const result = await _rest("publish_retention_policy",
            {no_consent_days, consent_days, withdrawn_days, step_up_verified: true});
        if (result) {states.toast({message: trUI`Published v${result.version.version}.`}); await _view();}
    });

    root.querySelector("[data-rc=\"preview-retention\"]")?.addEventListener("click", async _ => {
        const result = await _rest("preview_retention_run");
        if (!result) return;
        state.retentionPreview = result; state.retentionResult = null;
        _renderRetention(root, policy, deletionRequests);
    });

    root.querySelector("[data-rc=\"execute-retention\"]")?.addEventListener("click", async _ => {
        const eligible = state.retentionPreview?.eligible || [];
        const confirmed = await states.confirmDestructive({title: trUI`Erase ${eligible.length} candidate(s)?`,
            body: trUI("Each candidate's record, applications, scorecards, panels and offers are deleted outright. This cannot be undone."),
            collateral: eligible.map(c => c.full_name),
            confirmLabel: trUI("Execute")});
        if (!confirmed) return;
        const result = await _rest("execute_retention_run");
        if (!result) return;
        states.toast({message: trUI`Erased ${result.erased_count} candidate(s).`});
        state.retentionResult = result; state.retentionPreview = null;
        _renderRetention(root, policy, deletionRequests);
    });

    for (const button of root.querySelectorAll("[data-rc=\"approve-deletion\"]")) button.addEventListener("click", async _ => {
        const applicationId = button.getAttribute("data-id");
        const name = deletionRequests.requests.find(r => r.application_id == applicationId)?.full_name || trUI("this candidate");
        const confirmed = await states.confirmDestructive({title: trUI`Erase ${name}?`,
            body: trUI("Their candidate record, applications, scorecards, panels and offers are deleted outright. This cannot be undone."),
            confirmLabel: trUI("Erase")});
        if (!confirmed) return;
        const result = await _rest("decide_deletion_request", {application_id: applicationId, decision: "approved"});
        if (result) {states.toast({message: trUI("Erased.")}); await _retention(root);}
    });
    for (const button of root.querySelectorAll("[data-rc=\"decline-deletion-open\"]")) button.addEventListener("click", _ => {
        const id = button.getAttribute("data-id");
        state.openDeletionDecision = state.openDeletionDecision == id ? null : id;
        _renderRetention(root, policy, deletionRequests);
    });
    root.querySelector("[data-rc=\"do-decline-deletion\"]")?.addEventListener("click", async _ => {
        const button = root.querySelector("[data-rc=\"do-decline-deletion\"]");
        const decision_reason = root.querySelector("#rc-decline-deletion-reason").value.trim();
        if (!decision_reason) {states.toast({message: trUI("A reason is required.")}); return;}
        const result = await _rest("decide_deletion_request",
            {application_id: button.getAttribute("data-id"), decision: "declined", decision_reason});
        if (result) {states.toast({message: trUI("Declined.")}); state.openDeletionDecision = null; await _retention(root);}
    });
}

// ---------------------------------------------------------------------------
// K12 slice 3 — adverse-impact reporting, HR only, in aggregate
// ---------------------------------------------------------------------------

async function _fairness(root) {
    root.innerHTML = `<div class="tr-band">${states.loading({rows: 3})}</div>`;
    const workflowsResponse = await _rest("workflows");
    if (!workflowsResponse) return;
    const workflows = workflowsResponse.workflows || [];
    if (!workflows.length) {
        root.innerHTML = `<div class="tr-empty">${trUI("No workflows published yet — publish one on the Workflows tab first.")}</div>`;
        return;
    }
    if (!state.fairnessWorkflowCode || !workflows.some(w => w.workflow_code == state.fairnessWorkflowCode))
        state.fairnessWorkflowCode = workflows[0].workflow_code;

    const report = await _rest("adverse_impact",
        {workflow_code: state.fairnessWorkflowCode, dimension: state.fairnessDimension});
    if (!report) return;
    _renderFairness(root, workflows, report);
}

function _renderFairness(root, workflows, report) {
    root.innerHTML = `
        <div class="row wrap" style="gap:6px">
            <label class="tw-field">${trUI("Workflow")}<select class="inp" id="rc-fair-workflow">
                ${workflows.map(w => `<option value="${states.esc(w.workflow_code)}"${
                    w.workflow_code == state.fairnessWorkflowCode ? " selected" : ""}>${states.esc(w.title)}</option>`).join("")}
            </select></label>
            <label class="tw-field">${trUI("Group by")}<select class="inp" id="rc-fair-dimension">
                ${["gender", "ethnicity", "disability_status"].map(d => `<option value="${d}"${
                    d == state.fairnessDimension ? " selected" : ""}>${states.esc(statusLabel(d.replace(/_/g, " ")))}</option>`).join("")}
            </select></label>
        </div>
        <p class="sm t3" style="margin-top:6px">${trUI`Self-reported, optional, and shown only above a minimum group size.
            ${report.suppressed_group_count ? trUI`${report.suppressed_group_count} group(s) too small to report are omitted.` : ""}`}</p>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Selection rate — applied to hired")}</div>
            ${report.overall.length ? report.overall.map(o => `<div class="tr-track-row">
                <span class="grow">${states.esc(o.group)}</span>
                <span class="sm t3">${trUI`${o.hired}/${o.applied} · rate ${(o.selection_rate*100).toFixed(1)}%
                    · ratio ${o.impact_ratio != null ? o.impact_ratio.toFixed(2) : "—"}`}</span>
                ${o.adverse_impact ? `<span class="chip warn">${trUI("Below 4/5ths")}</span>` : ""}
            </div>`).join("") : `<div class="tr-empty">${trUI("No group has enough applicants yet to report.")}</div>`}
        </div>

        <div class="tr-card" style="margin-top:10px">
            <div class="up t3">${trUI("Pass rate by round")}</div>
            ${report.rounds.map(round => `<div class="tr-track-row" style="flex-direction:column;align-items:stretch">
                <b class="sm">${states.esc(round.title)}</b>
                ${round.groups.length ? round.groups.map(g => `<div class="row" style="padding:2px 0">
                    <span class="grow sm t3">${states.esc(g.group)}</span>
                    <span class="sm t3">${g.passed}/${g.evaluated}${g.pass_rate != null ? ` · ${(g.pass_rate*100).toFixed(0)}%` : ""}</span>
                </div>`).join("") : `<span class="sm t3">${trUI("No group has enough applicants yet.")}</span>`}
            </div>`).join("")}
        </div>`;
    _wireFairness(root, workflows);
}

function _wireFairness(root, workflows) {
    root.querySelector("#rc-fair-workflow").addEventListener("change", event => {
        state.fairnessWorkflowCode = event.target.value; _fairness(root);
    });
    root.querySelector("#rc-fair-dimension").addEventListener("change", event => {
        state.fairnessDimension = event.target.value; _fairness(root);
    });
}

// ---------------------------------------------------------------------------
const _today = _ => localDate();
const _tomorrow = _ => shiftDate(localDate(), 1);

/** Monday to Sunday of the current week, as ISO dates. */
function _thisWeek() {
    const monday = new Date(`${_today()}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const sunday = new Date(monday); sunday.setUTCDate(sunday.getUTCDate() + 6);
    return [monday, sunday].map(date => date.toISOString().substring(0, 10));
}

// ---------------------------------------------------------------------------

const _rest = (op, extra = {}) => _call(API, op, extra);

async function _call(api, op, extra = {}, onError) {
    let response;
    try {
        const url = `${APP_CONSTANTS.API_PATH}/${api}`, req = {op, ..._me(), ...extra};
        response = api == "recruitmentpost" ?
            await apiman.rest({url, type: "POST", req, sendToken: true, sendErrResp: true, timeout: 20000}) :
            await apiman.rest(url, "GET", req, true);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        const message = response?.reason || trUI`The ${api} service did not respond.`;
        if (onError) onError(message);
        else states.toast({message, ms: 8000});
        return null;
    }
    return response;
}

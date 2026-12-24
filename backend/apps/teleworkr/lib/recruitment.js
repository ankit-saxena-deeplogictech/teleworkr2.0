/**
 * K — the recruitment domain, Phase 1: the pipeline core.
 *
 * Same architecture as leave, deliberately (K1): a versioned workflow
 * definition with a published pointer, one engine that decides legal
 * transitions, and an append-only candidate event log — status is
 * PROJECTED over that log on every read, never stored as a column. That is
 * a materially bigger claim than leave makes (leave_request.status is a
 * plain mutable column; only its balance is event-sourced) — this module's
 * projector is closer in shape to training's course-progress projector or
 * survey's response distributions, except it walks a graph with parallel
 * rounds and score-conditioned rounds, not a line.
 *
 * A candidate is pinned to the workflow version they applied under (K1
 * item 4). The pin lives on `application`, not `requisition` — a
 * requisition can outlive several workflow republishes; a candidate never
 * silently moves from four rounds to seven mid-pipeline.
 *
 * Phase 1, deliberately (see the wireframe's K1–K12 for the fuller
 * ambition; each of these is a real simplification, not an oversight):
 *   - One approval step for a requisition, not a band/headcount/cost matrix.
 *   - No job-description drafting or posting-channel tracking (K3 items 5-6).
 *   - Round type is a plain string tag, not its own versioned shared library
 *     (K2 item 4).
 *   - No drag-to-reorder; a round's position is an explicit sequence number.
 *   - No resume/document storage — a plain text/URL reference.
 *   - Scorecards submit directly; no draft/autosave state (K7's "draft"
 *     state is deferred).
 *   - No re-entry / reuse-results-for-reapplication (K1's `reuse_results_for`).
 *   - Still deferred: hire→onboarding handoff (K10 — depends on D5/B3/G1,
 *     none of which exist yet), retention & fairness runs (K12, which
 *     explicitly builds on K9's portal existing first).
 *
 * K9 (the candidate portal) is a magic link — `candidate_portal_link`,
 * `wiki_share_link`'s own shape reused, long-lived rather than expiring —
 * reaching five public, no-actor functions (`portalStatusAsync` and
 * friends, at the bottom of this file) that mirror `training.js`'s own
 * `op=="verify"` precedent for a route nothing signs in to reach.
 * Withdrawal is an application decision outside the round transition log.
 * K6 uses interviews.js for live reservations, the interviewer's calendar
 * and outbound invitations. A completed panel logs non-billable time.
 *
 * K11 (analytics) is pure reporting over everything above — no new
 * capability, no new table. `round.sla_days` (declared since K1's own
 * migration, captured by the K2 designer, never read until now) drives
 * per-round SLA adherence; the wireframe's "feedback within 2 days /
 * scheduling within 3 days" split isn't reproduced as two org-wide buckets
 * since nothing tags which of those a round is — adherence is reported per
 * round against its own declared `sla_days` instead. Funnel "non-completion
 * vs failure" is the three states the data actually supports (passed /
 * rejected / still open), not a guess at who ghosted from free-text reasons.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const interviews = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviews.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);

const TRANSITION_KINDS = Object.freeze(["advanced", "rejected", "held", "skipped", "rescheduled", "cancelled"]);
const REJECTION_REASONS = Object.freeze(["skills_gap", "experience_level", "role_fit", "compensation", "withdrew", "position_closed"]);
const RECOMMENDATIONS = Object.freeze(["strong_no", "no", "lean_yes", "yes", "strong_yes"]);
const REQ_TYPES = Object.freeze(["new", "backfill"]);
const CANDIDATE_SOURCES = Object.freeze(["referral", "job_board", "careers_page", "internal", "other"]);
const CONDITION_OPERATORS = Object.freeze(["<", "<=", ">", ">=", "=="]);
const PANEL_OUTCOMES = Object.freeze(["completed", "cancelled", "no_show"]);
const INTERVIEW_CATEGORY = "interview_panel";   // the time ledger's category, as training's is "training"
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);
const _uuid = _ => serverutils.generateUUID(false);

// ---------------------------------------------------------------------------
// K1/K2 — the workflow: versioned definition, validated publish
// ---------------------------------------------------------------------------

/**
 * Publishes a workflow version and moves the pointer. Versions are
 * immutable; supersession moves the pointer and never edits a published
 * version — identical discipline to `publishCourseAsync`/`publishSurveyAsync`.
 *
 * @param {object} request {org_id, actor_person_id, workflow_code, title,
 *      job_family, rounds}
 * @returns {object} {workflow_version_id, version}
 */
exports.publishWorkflowAsync = async function(request) {
    const workflow = _validateWorkflow(request);

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "workflow.publish",
        audit: {action: "recruitment.workflow_published", object_type: "workflow",
            object_ref: request.workflow_code,
            detail: {title: workflow.title, rounds: workflow.rounds.length}},

        action: async exec => {
            const current = await exec.getQuery(
                "SELECT * FROM workflow_pointer WHERE org_id=? AND workflow_code=?",
                [request.org_id, request.workflow_code]);
            const versions = await exec.getQuery(
                "SELECT MAX(version) AS max FROM workflow_version WHERE org_id=? AND workflow_code=?",
                [request.org_id, request.workflow_code]);
            const versionNumber = (versions[0].max || 0) + 1;

            const version = {workflow_version_id: _uuid(), org_id: request.org_id,
                workflow_code: request.workflow_code, version: versionNumber, status: "published",
                title: workflow.title, job_family: workflow.job_family || null,
                rounds: JSON.stringify(workflow.rounds), published_at: _now(),
                published_by: request.actor_person_id, created_at: _now(), created_by: request.actor_person_id};
            await exec.runCmd(`INSERT INTO workflow_version (workflow_version_id, org_id, workflow_code, version,
                    status, title, job_family, rounds, published_at, published_by, created_at, created_by)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [version.workflow_version_id, version.org_id, version.workflow_code, version.version,
                    version.status, version.title, version.job_family, version.rounds, version.published_at,
                    version.published_by, version.created_at, version.created_by]);
            if (current.length) await exec.runCmd(
                "UPDATE workflow_version SET status='superseded' WHERE workflow_version_id=?",
                [current[0].workflow_version_id]);
            await exec.runCmd(
                `INSERT INTO workflow_pointer (org_id, workflow_code, workflow_version_id, updated_at)
                    VALUES (?,?,?,?)
                    ON CONFLICT (org_id, workflow_code) DO UPDATE SET workflow_version_id=excluded.workflow_version_id,
                        updated_at=excluded.updated_at`,
                [request.org_id, request.workflow_code, version.workflow_version_id, _now()]);

            return {workflow_version_id: version.workflow_version_id, version: versionNumber};
        }});
}

/**
 * Every published workflow, current version only (K2's template library).
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @returns {object} {workflows: [...]}
 */
exports.workflowsAsync = async function(org_id, actor_person_id) {
    await _requireReadAsync(org_id, actor_person_id, "read workflows");
    const versions = await dblayer.getQueryOrThrow(
        `SELECT v.* FROM workflow_pointer p JOIN workflow_version v ON v.workflow_version_id = p.workflow_version_id
            WHERE p.org_id=? ORDER BY v.published_at DESC`, [org_id]);
    return {workflows: versions.map(v => ({workflow_code: v.workflow_code, version: v.version, title: v.title,
        job_family: v.job_family, rounds: JSON.parse(v.rounds), published_at: v.published_at}))};
}

// ---------------------------------------------------------------------------
// K3 — requisition & approval (simplified: one approval step)
// ---------------------------------------------------------------------------

/**
 * Raises a requisition, pinning the workflow's current published version —
 * a later republish of the workflow does not change what this requisition
 * hands new applicants (K1 item 4's pin lives on `application`, but the
 * requisition's own pin is what makes that possible: it's the version every
 * applicant to THIS requisition will inherit).
 *
 * @param {object} request {org_id, actor_person_id, title, team, positions,
 *      req_type, location, employment_type, band, band_min, band_max,
 *      target_start, workflow_code} — band_min/band_max are optional, but an
 *      offer built against this requisition can only compute a percentile
 *      when they're set (K8)
 * @returns The requisition row
 */
exports.raiseRequisitionAsync = async function(request) {
    if (!request?.title) throw new Error("A requisition needs a title.");
    if (!request.workflow_code) throw new Error("A requisition needs a workflow.");
    if (!request.target_start) throw new Error("A requisition needs a target start date.");
    _assertISODate(request.target_start, "target_start");
    if (request.req_type && !REQ_TYPES.includes(request.req_type)) throw new Error(
        `req_type must be one of ${REQ_TYPES.join(", ")}.`);
    if ((request.band_min != null || request.band_max != null) &&
        !(Number.isInteger(request.band_min) && Number.isInteger(request.band_max) && request.band_max > request.band_min))
        throw new Error("band_min and band_max, when either is set, must both be integers with band_max greater than band_min.");
    const pointer = await dblayer.getQueryOrThrow(
        "SELECT workflow_version_id FROM workflow_pointer WHERE org_id=? AND workflow_code=?",
        [request.org_id, request.workflow_code]);
    if (!pointer.length) throw new Error(`No published workflow ${request.workflow_code}. Publish it first.`);

    const requisitionId = _uuid();
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "requisition.create",
        audit: {action: "recruitment.requisition_raised", object_type: "requisition", object_ref: requisitionId,
            detail: {title: request.title, positions: request.positions || 1}},

        action: async exec => {
            const row = {requisition_id: requisitionId, org_id: request.org_id, title: request.title,
                team: request.team || null, positions: Number.isInteger(request.positions) ? request.positions : 1,
                req_type: request.req_type || "new", location: request.location || null,
                employment_type: request.employment_type || null, band: request.band || null,
                band_min: request.band_min ?? null, band_max: request.band_max ?? null,
                target_start: request.target_start, workflow_code: request.workflow_code,
                workflow_version_id: pointer[0].workflow_version_id, status: "pending_approval",
                raised_by: request.actor_person_id, created_at: _now(), created_by: request.actor_person_id,
                blind_review: request.blind_review ? 1 : 0};
            await exec.runCmd(`INSERT INTO requisition (requisition_id, org_id, title, team, positions, req_type,
                    location, employment_type, band, band_min, band_max, target_start, workflow_code,
                    workflow_version_id, status, raised_by, created_at, created_by, blind_review)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [row.requisition_id, row.org_id, row.title, row.team, row.positions, row.req_type, row.location,
                    row.employment_type, row.band, row.band_min, row.band_max, row.target_start, row.workflow_code,
                    row.workflow_version_id, row.status, row.raised_by, row.created_at, row.created_by,
                    row.blind_review]);
            return row;
        }});
}

/**
 * Approves a requisition — the one approval step Phase 1 has. Self-approval
 * is already blocked by `sod.self_approval`, which already lists
 * `requisition.approve` (found already wired, unused, before this module
 * existed).
 * @param {object} request {org_id, actor_person_id, requisition_id}
 */
exports.approveRequisitionAsync = async function(request) {
    const requisition = await _requisitionAsync(request.org_id, request.requisition_id);
    if (!requisition) throw new Error(`No requisition ${request.requisition_id}.`);
    if (requisition.status != "pending_approval") throw new Error(
        `This requisition is ${requisition.status}, not pending approval.`);

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "requisition.approve", subject_person_id: requisition.raised_by,
        audit: {action: "recruitment.requisition_approved", object_type: "requisition",
            object_ref: request.requisition_id, detail: {}},

        action: async exec => {
            await exec.runCmd(
                "UPDATE requisition SET status='approved', approved_at=?, approved_by=? WHERE requisition_id=?",
                [_now(), request.actor_person_id, request.requisition_id]);
            return {requisition_id: request.requisition_id, status: "approved"};
        }});
}

/**
 * Every requisition in the org, with an applicant count.
 * @returns {object} {requisitions: [...], req_types}
 */
exports.requisitionsAsync = async function(org_id, actor_person_id) {
    await _requireReadAsync(org_id, actor_person_id, "read requisitions");
    const requisitions = await dblayer.getQueryOrThrow(
        "SELECT * FROM requisition WHERE org_id=? ORDER BY created_at DESC", [org_id]);
    const counts = await dblayer.getQueryOrThrow(
        "SELECT requisition_id, COUNT(*) AS c FROM application WHERE org_id=? GROUP BY requisition_id", [org_id]);
    const countByReq = Object.fromEntries(counts.map(row => [row.requisition_id, row.c]));
    return {requisitions: requisitions.map(r => ({...r, applicants: countByReq[r.requisition_id] || 0})),
        req_types: REQ_TYPES, candidate_sources: CANDIDATE_SOURCES};
}

// ---------------------------------------------------------------------------
// candidates & applications
// ---------------------------------------------------------------------------

/**
 * Adds a candidate to a requisition's pipeline. Duplicate detection is by
 * email only for Phase 1 (K5 item 4's full "seen before, scorecards outside
 * the 6-month reuse window" nuance is deferred) — a second application from
 * the same email reuses the existing `candidate` row rather than creating a
 * second one, per `application`'s own register note.
 *
 * @param {object} request {org_id, actor_person_id, requisition_id,
 *      full_name, email, phone, source, referrer_person_id, resume_ref,
 *      timezone, availability_notes}
 * @returns {object} {application_id, candidate_id}
 */
exports.applyAsync = async function(request) {
    if (!request?.full_name || !request?.email) throw new Error("A candidate needs a name and an email.");
    if (request.source && !CANDIDATE_SOURCES.includes(request.source)) throw new Error(
        `source must be one of ${CANDIDATE_SOURCES.join(", ")}.`);
    if (request.timezone) _assertTimezone(request.timezone);
    const requisition = await _requisitionAsync(request.org_id, request.requisition_id);
    if (!requisition) throw new Error(`No requisition ${request.requisition_id}.`);
    if (requisition.status != "approved") throw new Error(
        "Candidates can only be added to an approved requisition.");

    const applicationId = _uuid();
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "stage_transition.record",
        audit: {action: "recruitment.application_created", object_type: "application", object_ref: applicationId,
            detail: {requisition_id: request.requisition_id}},

        action: async exec => {
            const email = request.email.trim().toLowerCase();
            let candidate = (await exec.getQuery(
                "SELECT * FROM candidate WHERE org_id=? AND email=?", [request.org_id, email]))[0];
            if (!candidate) {
                candidate = {candidate_id: _uuid(), org_id: request.org_id, full_name: request.full_name.trim(),
                    email, phone: request.phone || null, source: request.source || "other",
                    referrer_person_id: request.referrer_person_id || null, resume_ref: request.resume_ref || null,
                    timezone: request.timezone || null, availability_notes: request.availability_notes || null,
                    created_at: _now(), created_by: request.actor_person_id};
                await exec.runCmd(`INSERT INTO candidate (candidate_id, org_id, full_name, email, phone, source,
                        referrer_person_id, resume_ref, timezone, availability_notes, created_at, created_by)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                    [candidate.candidate_id, candidate.org_id, candidate.full_name, candidate.email,
                        candidate.phone, candidate.source, candidate.referrer_person_id, candidate.resume_ref,
                        candidate.timezone, candidate.availability_notes, candidate.created_at, candidate.created_by]);
            }
            const application = {application_id: applicationId, org_id: request.org_id,
                candidate_id: candidate.candidate_id, requisition_id: request.requisition_id,
                workflow_version_id: requisition.workflow_version_id, applied_at: _now(),
                applied_via: request.source || candidate.source, created_at: _now(),
                created_by: request.actor_person_id};
            await exec.runCmd(`INSERT INTO application (application_id, org_id, candidate_id, requisition_id,
                    workflow_version_id, applied_at, applied_via, created_at, created_by)
                    VALUES (?,?,?,?,?,?,?,?,?)`,
                [application.application_id, application.org_id, application.candidate_id,
                    application.requisition_id, application.workflow_version_id, application.applied_at,
                    application.applied_via, application.created_at, application.created_by]);
            return {application_id: applicationId, candidate_id: candidate.candidate_id};
        }});
}

// ---------------------------------------------------------------------------
// the engine — legal actions, and recording a transition
// ---------------------------------------------------------------------------

/**
 * The engine's read side (K4's "available transitions — returned by the
 * engine, not listed by this screen"). Projects the application's current
 * state and states, for each currently-active round, which of the six
 * actions are legal and why not for the rest — so a disabled control always
 * has a reason attached (K7 item 5).
 *
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @param {string} application_id The application
 * @returns {object} {terminal, current_rounds: [{round_id, title, state,
 *      review_date, scorecard_criteria, actions: [{action, legal, why_not}]}]}
 */
exports.legalActionsAsync = async function(org_id, actor_person_id, application_id) {
    await _requireReadAsync(org_id, actor_person_id, "read the engine's legal actions");
    const application = await _applicationAsync(org_id, application_id);
    if (!application) throw new Error(`No application ${application_id}.`);
    const projected = await _projectAsync(org_id, application);
    if (projected.terminal) return {terminal: projected.terminal, current_rounds: []};

    const scorecards = await dblayer.getQueryOrThrow(
        "SELECT * FROM scorecard WHERE org_id=? AND application_id=?", [org_id, application_id]);

    const canRecord = (await permissions.checkAsync({org_id, actor_person_id, capability: "stage_transition.record"})).allowed;
    const current_rounds = projected.current_rounds.map(({round, state, transition}) => {
        const hasScorecard = scorecards.some(s => s.round_id == round.id);
        const needsScorecard = (round.scorecard_criteria || []).length > 0;
        const actions = [
            {action: "advance", legal: !needsScorecard || hasScorecard,
                why_not: (needsScorecard && !hasScorecard) ? "Requires a submitted scorecard." : null},
            {action: "reject", legal: true, why_not: null},
            {action: "hold", legal: true, why_not: null},
            {action: "skip", legal: Boolean(round.optional),
                why_not: round.optional ? null : "Round is mandatory."},
            {action: "reschedule", legal: true, why_not: null},
            {action: "cancel", legal: true, why_not: null}
        ];
        if (!canRecord) for (const action of actions) {
            action.legal = false;
            action.why_not = "You do not have permission to change a candidate's stage.";
        }
        return {round_id: round.id, title: round.title, state, review_date: transition?.review_date || null,
            has_scorecard: hasScorecard,
            submitted_by_me: scorecards.some(s => s.round_id == round.id && s.interviewer_person_id == actor_person_id),
            scorecard_criteria: round.scorecard_criteria || [], actions};
    });
    return {terminal: null, current_rounds};
}

const ACTION_TO_KIND = Object.freeze({advance: "advanced", reject: "rejected", hold: "held",
    skip: "skipped", reschedule: "rescheduled", cancel: "cancelled"});

function _transitionReplay(existing, request) {
    if (existing.actor_person_id != request.actor_person_id || existing.application_id != request.application_id ||
        existing.round_id != request.round_id || existing.kind != request.kind || existing.reason != (request.reason || null) ||
        existing.review_date != (request.review_date || null) ||
        (JSON.parse(existing.detail || "{}").reason_detail || "") != (request.reason_detail?.trim() || ""))
        throw new Error("This action ID was already used for a different decision.");
    return existing;
}

/**
 * Records one of the six transitions, having first checked it against
 * `legalActionsAsync`'s own current view — the engine is one function, not
 * duplicated per-screen logic re-deriving legality (K1's central claim).
 *
 * @param {object} request {org_id, actor_person_id, application_id,
 *      round_id, kind, reason, review_date, detail, client_event_id}
 * @returns The stage_transition row
 */
exports.recordTransitionAsync = async function(request) {
    await _requireReadAsync(request.org_id, request.actor_person_id, "change a candidate's stage");
    if (!TRANSITION_KINDS.includes(request.kind)) throw new Error(
        `kind must be one of ${TRANSITION_KINDS.join(", ")}.`);
    if (request.reason != null && (typeof request.reason != "string" || request.reason.length > 2000))
        throw new Error("Enter a reason up to 2,000 characters.");
    if (request.kind == "rejected" && !REJECTION_REASONS.includes(request.reason))
        throw new Error("Choose a rejection reason from the list.");
    if (request.reason_detail != null && (request.kind != "rejected" || typeof request.reason_detail != "string" ||
        request.reason_detail.length > 2000)) throw new Error("Enter rejection details up to 2,000 characters.");
    if (["held", "cancelled"].includes(request.kind) && !request.reason?.trim()) throw new Error(
        `${request.kind} needs a reason.`);
    if (request.kind == "held" && !request.review_date) throw new Error(
        "A hold needs a review date — a hold without one is how pipelines rot.");
    if (request.review_date) _assertISODate(request.review_date, "review_date");

    const application = await _applicationAsync(request.org_id, request.application_id);
    if (!application) throw new Error(`No application ${request.application_id}.`);

    // Idempotency is checked before legality, deliberately: a replay arrives
    // after the transition it is replaying already moved the round on, so by
    // then the engine would (correctly) no longer see that round as current
    // and would refuse it — which must not turn an idempotent retry into a
    // spurious failure. A genuinely duplicate client_event_id short-circuits
    // here, before anything is re-validated.
    if (request.client_event_id) {
        const existing = await dblayer.getQueryOrThrow(
            "SELECT * FROM stage_transition WHERE org_id=? AND client_event_id=?",
            [request.org_id, request.client_event_id]);
        if (existing.length) {
            await permissions.requireAsync({org_id: request.org_id, actor_person_id: request.actor_person_id,
                capability: "stage_transition.record"});
            return _transitionReplay(existing[0], request);
        }
    }

    const legal = await exports.legalActionsAsync(request.org_id, request.actor_person_id, request.application_id);
    const roundEntry = legal.current_rounds.find(r => r.round_id == request.round_id);
    if (!roundEntry) throw new Error(
        `Round ${request.round_id} is not currently active for this application — the engine refuses transitions on a round that isn't open.`);
    const actionName = Object.keys(ACTION_TO_KIND).find(key => ACTION_TO_KIND[key] == request.kind);
    const action = roundEntry.actions.find(a => a.action == actionName);
    if (!action?.legal) throw new Error(action?.why_not || `${actionName} is not a legal action here.`);

    const version = await _versionByIdAsync(request.org_id, application.workflow_version_id);
    const detail = {workflow_version_id: application.workflow_version_id, workflow_version: version.version};
    if (request.reason_detail?.trim()) detail.reason_detail = request.reason_detail.trim();
    let released = [];
    const recorded = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "stage_transition.record", reason: request.reason,   // typed text goes in the reason column, never detail
        audit: {action: `recruitment.candidate_${request.kind}`, object_type: "application",
            object_ref: request.application_id,
            detail: {round_id: request.round_id, candidate_id: application.candidate_id,
                workflow_version_id: application.workflow_version_id, workflow_version: version.version}},

        action: async exec => {
            // re-check inside the transaction too, closing the race between
            // the pre-check above and this write actually landing
            if (request.client_event_id) {
                const existing = await exec.getQuery(
                    "SELECT * FROM stage_transition WHERE org_id=? AND client_event_id=?",
                    [request.org_id, request.client_event_id]);
                if (existing.length) return _transitionReplay(existing[0], request);
            }
            // Reject stale decisions after another reviewer has closed this round or ended the application.
            await exports.openRoundViaAsync(exec, request);
            const row = await _insertTransitionViaAsync(exec, {...request, detail});
            if (["advanced","skipped","cancelled","rejected"].includes(request.kind))
                released = await interviews.releaseViaAsync(exec, request, request.kind == "rejected" ? null : request.round_id);
            return row;
        }});
    for (const panel of released) await interviews.notifyAsync(panel, true);
    return recorded;
}

/** The one place a stage_transition row is written — the engine and K6's reschedule share it. */
async function _insertTransitionViaAsync(exec, spec) {
    const row = {stage_transition_id: _uuid(), org_id: spec.org_id,
        application_id: spec.application_id, round_id: spec.round_id, kind: spec.kind,
        reason: spec.reason || null, review_date: spec.review_date || null,
        detail: JSON.stringify(spec.detail || {}), actor_person_id: spec.actor_person_id,
        occurred_at: _now(), client_event_id: spec.client_event_id || null};
    await exec.runCmd(`INSERT INTO stage_transition (stage_transition_id, org_id, application_id,
            round_id, kind, reason, review_date, detail, actor_person_id, occurred_at, client_event_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [row.stage_transition_id, row.org_id, row.application_id, row.round_id, row.kind, row.reason,
            row.review_date, row.detail, row.actor_person_id, row.occurred_at, row.client_event_id]);
    return row;
}

// ---------------------------------------------------------------------------
// K7 — scorecard & decision: independent submission, locked once in
// ---------------------------------------------------------------------------

/**
 * Submits one interviewer's scorecard. Locked once submitted — there is no
 * draft state in Phase 1, so submit is the only write. An extreme rating
 * (below 3 or above 4) needs at least 80 characters of evidence (K7 item 1):
 * "good candidate" isn't a record, evidence is.
 *
 * @param {object} request {org_id, actor_person_id, application_id,
 *      round_id, criteria_ratings, evidence, recommendation, client_event_id}
 */
exports.submitScorecardAsync = async function(request) {
    await _requireReadAsync(request.org_id, request.actor_person_id, "submit a scorecard");
    const application = await _applicationAsync(request.org_id, request.application_id);
    if (!application) throw new Error(`No application ${request.application_id}.`);
    const version = await _versionByIdAsync(request.org_id, application.workflow_version_id);
    const round = JSON.parse(version.rounds).find(r => r.id == request.round_id);
    if (!round) throw new Error(`No round ${request.round_id} in this workflow.`);
    if (!Array.isArray(request.criteria_ratings) || !request.criteria_ratings.length) throw new Error(
        "A scorecard needs at least one rating.");
    const expected = new Set((round.scorecard_criteria || []).map(c => c.id));
    if (request.criteria_ratings.length != expected.size || !request.criteria_ratings.every(r => expected.delete(r?.criterion_id)))
        throw new Error("Rate each criterion in this round exactly once.");
    if (request.evidence != null && typeof request.evidence != "string") throw new Error("Enter evidence as text.");
    if (!RECOMMENDATIONS.includes(request.recommendation)) throw new Error(
        `recommendation must be one of ${RECOMMENDATIONS.join(", ")}.`);
    for (const rating of request.criteria_ratings) {
        if (!Number.isInteger(rating.rating) || rating.rating < 1 || rating.rating > 5) throw new Error(
            `The rating for ${rating.criterion_id} must be an integer from 1 to 5.`);
        if ((rating.rating < 3 || rating.rating > 4) && (!request.evidence || request.evidence.trim().length < 80))
            throw new Error(
                "A rating below 3 or above 4 needs at least 80 characters of evidence — \"good candidate\" isn't a record, evidence is.");
    }

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "scorecard.submit",
        audit: {action: "recruitment.scorecard_submitted", object_type: "application",
            object_ref: request.application_id, detail: {round_id: request.round_id}},

        action: async exec => {
            const [existing] = await exec.getQuery(
                "SELECT * FROM scorecard WHERE org_id=? AND application_id=? AND round_id=? AND interviewer_person_id=?",
                [request.org_id, request.application_id, request.round_id, request.actor_person_id]);
            if (existing) {
                if (request.client_event_id && existing.recommendation == request.recommendation &&
                    existing.criteria_ratings == JSON.stringify(request.criteria_ratings) && existing.evidence == (request.evidence || null))
                    return existing;
                throw new Error("You have already submitted your scorecard for this round.");
            }
            await exports.openRoundViaAsync(exec, request);
            const row = {scorecard_id: _uuid(), org_id: request.org_id, application_id: request.application_id,
                round_id: request.round_id, interviewer_person_id: request.actor_person_id,
                criteria_ratings: JSON.stringify(request.criteria_ratings), evidence: request.evidence || null,
                recommendation: request.recommendation, submitted_at: _now()};
            await exec.runCmd(`INSERT INTO scorecard (scorecard_id, org_id, application_id, round_id,
                    interviewer_person_id, criteria_ratings, evidence, recommendation, submitted_at)
                    VALUES (?,?,?,?,?,?,?,?,?)`,
                [row.scorecard_id, row.org_id, row.application_id, row.round_id, row.interviewer_person_id,
                    row.criteria_ratings, row.evidence, row.recommendation, row.submitted_at]);
            return row;
        }});
}

// ---------------------------------------------------------------------------
// K4 — pipeline board
// ---------------------------------------------------------------------------

/**
 * The board: live applications grouped by their projected current round.
 * Held candidates are surfaced separately (K4 item 2 — a visible column
 * with review dates, never a hiding place), same for terminal outcomes.
 *
 * @returns {object} {requisition, columns: [{round_id, title, cards}],
 *      held, rejected, completed}
 */
exports.pipelineBoardAsync = async function(org_id, actor_person_id, requisition_id) {
    await _requireReadAsync(org_id, actor_person_id, "read the pipeline board");
    const requisition = await _requisitionAsync(org_id, requisition_id);
    if (!requisition) throw new Error(`No requisition ${requisition_id}.`);
    const version = await _versionByIdAsync(org_id, requisition.workflow_version_id);
    const rounds = JSON.parse(version.rounds).sort((a, b) => a.sequence - b.sequence);

    const applications = await dblayer.getQueryOrThrow(
        "SELECT * FROM application WHERE org_id=? AND requisition_id=?", [org_id, requisition_id]);
    const candidateIds = [...new Set(applications.map(a => a.candidate_id))];
    const candidates = candidateIds.length ? await dblayer.getQueryOrThrow(
        `SELECT * FROM candidate WHERE org_id=? AND candidate_id IN (${candidateIds.map(_ => "?").join(",")})`,
        [org_id, ...candidateIds]) : [];
    const candidateById = Object.fromEntries(candidates.map(c => [c.candidate_id, c]));

    const columns = Object.fromEntries(rounds.map(r => [r.id, {round_id: r.id, title: r.title, cards: []}]));
    const held = [], rejected = [], completed = [], deletionPending = [];
    for (const application of applications) {
        const projected = await _projectAsync(org_id, application);
        const candidate = candidateById[application.candidate_id];
        // Blind review would be trivially bypassed by reading the board instead
        // of opening the drawer, so the same redaction applies here too.
        const candidate_name = _blindReviewActive(requisition, projected.rounds) ?
            _redactCandidate(candidate || {candidate_id: application.candidate_id}).full_name :
            (candidate?.full_name || "—");
        if (projected.terminal?.kind == "rejected") {
            rejected.push({application_id: application.application_id, candidate_name,
                reason: projected.terminal.reason}); continue;
        }
        if (projected.terminal?.kind == "completed") {
            completed.push({application_id: application.application_id, candidate_name}); continue;
        }
        if (projected.terminal?.kind == "deletion_pending") {
            deletionPending.push({application_id: application.application_id, candidate_name,
                reason: projected.terminal.reason, requested_at: projected.terminal.occurred_at}); continue;
        }
        for (const current of projected.current_rounds) {
            const card = {application_id: application.application_id, candidate_name, state: current.state,
                review_date: current.transition?.review_date || null,
                entered_at: current.transition?.occurred_at || application.applied_at,
                round_id: current.round.id, round_title: current.round.title};
            if (current.state == "held") held.push(card);
            else columns[current.round.id]?.cards.push(card);
        }
    }
    return {requisition, columns: Object.values(columns), held, rejected, completed,
        deletion_pending: deletionPending};
}

// ---------------------------------------------------------------------------
// K5 — candidate record
// ---------------------------------------------------------------------------

/**
 * The K5 drawer payload. Evaluations follow the "invisible until submitted"
 * rule (K7 item 3): while a round is still open, a caller sees only their
 * own scorecard (plus how many total exist, not who or what they said);
 * once the round is resolved, or once the caller has submitted their own
 * for it, the full set is visible — same shape as training's "what a lead
 * sees vs never sees" split.
 */
exports.candidateRecordAsync = async function(org_id, actor_person_id, application_id) {
    await _requireReadAsync(org_id, actor_person_id, "read a candidate record");
    const application = await _applicationAsync(org_id, application_id);
    if (!application) throw new Error(`No application ${application_id}.`);
    const candidate = await _candidateAsync(org_id, application.candidate_id);
    // K12: every access to a candidate record is audited — awaited, so a failed
    // audit write fails the read too, the same A8 discipline audit.js's header
    // states for writes, applied here to this one PII-bearing read path.
    await audit.writeAsync({org_id, actor_person_id, actor_kind: "person",
        action: "candidate.accessed", object_type: "candidate", object_ref: candidate.candidate_id,
        detail: {application_id}});
    const requisition = await _requisitionAsync(org_id, application.requisition_id);
    const version = await _versionByIdAsync(org_id, application.workflow_version_id);
    const projected = await _projectAsync(org_id, application);

    const scorecards = await dblayer.getQueryOrThrow(
        "SELECT * FROM scorecard WHERE org_id=? AND application_id=?", [org_id, application_id]);
    const evaluations = projected.rounds.filter(round => round.status != "pending").map(round => {
        const roundCards = scorecards.filter(s => s.round_id == round.id);
        const closed = !["not_started", "held"].includes(round.status);
        const actorSubmitted = roundCards.some(s => s.interviewer_person_id == actor_person_id);
        const reveal = closed || actorSubmitted;
        return {round_id: round.id, title: round.title, status: round.status, scorecard_count: roundCards.length,
            visible: reveal, scorecards: reveal ? roundCards.map(s => ({
                interviewer_person_id: s.interviewer_person_id, recommendation: s.recommendation,
                score: _cardScore(s), evidence: s.evidence, submitted_at: s.submitted_at})) : []};
    });

    const activity = await dblayer.getQueryOrThrow(
        "SELECT * FROM stage_transition WHERE org_id=? AND application_id=? ORDER BY occurred_at DESC, rowid DESC",
        [org_id, application_id]);
    const names = await _namesAsync(org_id);
    for (const row of activity) {
        const detail = JSON.parse(row.detail || "{}");
        row.workflow_version = detail.workflow_version ?? version.version;
        row.reason_detail = detail.reason_detail || null;
        row.actor_name = names[row.actor_person_id] || row.actor_person_id;
    }
    const panels = (await dblayer.getQueryOrThrow(
        "SELECT * FROM panel_assignment WHERE org_id=? AND application_id=? ORDER BY scheduled_start ASC",
        [org_id, application_id])).map(row => _panelRow(row, names));
    const canManage = (await permissions.checkAsync({org_id, actor_person_id, capability: "panel.schedule"})).allowed;
    for (const panel of panels)
        if (panel.status != "scheduled" || (!canManage && !panel.interviewer_person_ids.includes(actor_person_id)))
            delete panel.meeting_url;
    const offers = await _offersWithApprovalsAsync(org_id, application_id, actor_person_id);

    const blindActive = _blindReviewActive(requisition, projected.rounds);
    return {candidate: blindActive ? _redactCandidate(candidate) : candidate, blind_review_active: blindActive,
        requisition: requisition ? {requisition_id: requisition.requisition_id,
            title: requisition.title, band: requisition.band, band_min: requisition.band_min,
            band_max: requisition.band_max} : null,
        application: {application_id, applied_at: application.applied_at, applied_via: application.applied_via,
            workflow_version: version.version},
        workflow: projected.rounds, terminal: projected.terminal, evaluations, activity, panels, offers,
        slot_offers: canManage ? await interviews.openOffersAsync(org_id, application_id, projected) : [],
        recommendations: RECOMMENDATIONS, rejection_reasons: REJECTION_REASONS, decline_reasons: DECLINE_REASONS};
}

// ---------------------------------------------------------------------------
// K6 — panel scheduling: the product's own availability model, read not rebuilt
// ---------------------------------------------------------------------------

/**
 * Records the candidate's timezone and what they said about when they can
 * talk. The hiring team's own path — `portalUpdateAvailabilityAsync` is
 * K9's candidate-triggered twin, writing the same two columns via a
 * portal token instead of a capability.
 *
 * @param {object} request {org_id, actor_person_id, candidate_id, timezone,
 *      availability_notes}
 */
exports.updateCandidateAsync = async function(request) {
    const candidate = await _candidateAsync(request.org_id, request.candidate_id);
    if (!candidate) throw new Error(`No candidate ${request.candidate_id}.`);
    if (request.timezone) _assertTimezone(request.timezone);

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "panel.schedule",
        audit: {action: "recruitment.candidate_availability_set", object_type: "candidate",
            object_ref: request.candidate_id, detail: {timezone: request.timezone || null}},

        action: async exec => {
            await exec.runCmd(`UPDATE candidate SET timezone=?, availability_notes=?,
                availability_hours=CASE WHEN ? THEN availability_hours ELSE NULL END WHERE org_id=? AND candidate_id=?`,
                [request.timezone || null, request.availability_notes || null, request.timezone ? 1 : 0,
                    request.org_id, request.candidate_id]);
            return {candidate_id: request.candidate_id, timezone: request.timezone || null,
                availability_notes: request.availability_notes || null};
        }});
}

/**
 * Schedules a panel for a round the candidate is in right now. Nothing is
 * refused on availability grounds — a scheduler may knowingly book someone
 * outside their hours, with their agreement — but every interviewer the slot
 * does not fit is named in `warnings`, with the reason, checked against the
 * same E3 board (J6 leave wired in) the team screen draws. The browser's
 * drawing of that board is a guide; this check is the record.
 *
 * @param {object} request {org_id, actor_person_id, application_id, round_id,
 *      interviewer_person_ids, scheduled_start, scheduled_end, timezone_base,
 *      client_event_id}
 * @returns {object} {panel, warnings: [{person_id, reason}]}
 */
exports.schedulePanelAsync = async function(request) {
    // Idempotency first, for the same reason recordTransitionAsync checks it
    // first: a replay must answer with the stored panel, not be re-validated.
    if (request.client_event_id) {
        const existing = await dblayer.getQueryOrThrow(
            "SELECT * FROM panel_assignment WHERE org_id=? AND client_event_id=?",
            [request.org_id, request.client_event_id]);
        if (existing.length) {
            const panel = _panelRow(existing[0], await _namesAsync(request.org_id));
            return {panel, warnings: await _panelFitAsync(request.org_id, panel.interviewer_person_ids,
                panel.scheduled_start, panel.scheduled_end)};
        }
    }

    _assertSlot(request.scheduled_start, request.scheduled_end);
    if (request.timezone_base) _assertTimezone(request.timezone_base);
    const interviewers = await _assertInterviewersAsync(request.org_id, request.interviewer_person_ids);
    await _assertRoundOpenAsync(request.org_id, request.application_id, request.round_id);
    const warnings = await _panelFitAsync(request.org_id, interviewers,
        request.scheduled_start, request.scheduled_end);

    const panelId = _uuid();
    const stored = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "panel.schedule",
        audit: {action: "recruitment.panel_scheduled", object_type: "application",
            object_ref: request.application_id,
            detail: {panel_assignment_id: panelId, round_id: request.round_id, interviewers: interviewers.length,
                scheduled_start: request.scheduled_start, scheduled_end: request.scheduled_end,
                warnings: warnings.length}},

        action: async exec => {
            if (request.client_event_id) {
                const existing = await exec.getQuery(
                    "SELECT * FROM panel_assignment WHERE org_id=? AND client_event_id=?",
                    [request.org_id, request.client_event_id]);
                if (existing.length) return existing[0];
            }
            return exports.insertPanelViaAsync(exec, request, panelId, interviewers);
        }});
    return {panel: _panelRow(stored, await _namesAsync(request.org_id)), warnings};
}

/** Called by both imported panels and the live calendar booking transaction. */
exports.insertPanelViaAsync = async function(exec, request, panelId, interviewers) {
    const row = {panel_assignment_id: panelId, org_id: request.org_id,
        application_id: request.application_id, round_id: request.round_id,
        interviewer_person_ids: JSON.stringify(interviewers), scheduled_start: request.scheduled_start,
        scheduled_end: request.scheduled_end, timezone_base: request.timezone_base || null,
        status: "scheduled", reason: null, scheduled_by: request.actor_person_id, created_at: _now(),
        completed_at: null, client_event_id: request.client_event_id || null};
    await exec.runCmd(`INSERT INTO panel_assignment (panel_assignment_id, org_id, application_id,
            round_id, interviewer_person_ids, scheduled_start, scheduled_end, timezone_base, status,
            reason, scheduled_by, created_at, completed_at, client_event_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.panel_assignment_id, row.org_id, row.application_id, row.round_id,
            row.interviewer_person_ids, row.scheduled_start, row.scheduled_end, row.timezone_base,
            row.status, row.reason, row.scheduled_by, row.created_at, row.completed_at,
            row.client_event_id]);
    return row;
}

exports.recordPanelMoveViaAsync = (exec, panel, actor, reason) => _insertTransitionViaAsync(exec, {
    org_id: panel.org_id, application_id: panel.application_id, round_id: panel.round_id,
    kind: "rescheduled", actor_person_id: actor || "system", reason,
    detail: {panel_assignment_id: panel.panel_assignment_id, via: actor ? "pipeline" : "candidate_portal"}
});

/**
 * Moves a scheduled panel. K1 and K6 describe the same event — a reschedule
 * keeps the round and resets its SLA — so the engine's own `rescheduled`
 * transition is written in the same transaction, rather than asking the
 * scheduler for two actions that could drift apart. That transition resolves
 * nothing in the projector (it never has), so writing it under
 * panel.schedule cannot advance or end a candidate.
 *
 * @param {object} request {org_id, actor_person_id, panel_assignment_id,
 *      scheduled_start, scheduled_end, reason}
 * @returns {object} {panel, warnings}
 */
exports.reschedulePanelAsync = async function(request) {
    const panel = await _panelAsync(request.org_id, request.panel_assignment_id);
    if (panel?.meeting_id) return interviews.staffAsync(request.org_id, request.actor_person_id,
        {...request, op: "reschedule_panel"});
    if (!panel) throw new Error(`No panel ${request.panel_assignment_id}.`);
    if (panel.status != "scheduled") throw new Error(`This panel is ${panel.status} — only a scheduled panel can move.`);
    _assertSlot(request.scheduled_start, request.scheduled_end);
    await _assertRoundOpenAsync(request.org_id, panel.application_id, panel.round_id);
    const interviewers = JSON.parse(panel.interviewer_person_ids);
    const warnings = await _panelFitAsync(request.org_id, interviewers,
        request.scheduled_start, request.scheduled_end);

    const updated = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "panel.schedule", reason: request.reason,
        audit: {action: "recruitment.panel_rescheduled", object_type: "application",
            object_ref: panel.application_id,
            detail: {panel_assignment_id: panel.panel_assignment_id, round_id: panel.round_id,
                from_start: panel.scheduled_start, to_start: request.scheduled_start}},

        action: async exec => {
            await exec.runCmd(
                "UPDATE panel_assignment SET scheduled_start=?, scheduled_end=?, reason=? WHERE panel_assignment_id=?",
                [request.scheduled_start, request.scheduled_end, request.reason || null, panel.panel_assignment_id]);
            await _insertTransitionViaAsync(exec, {org_id: request.org_id, application_id: panel.application_id,
                round_id: panel.round_id, kind: "rescheduled", reason: request.reason,
                detail: {panel_assignment_id: panel.panel_assignment_id}, actor_person_id: request.actor_person_id});
            return {...panel, scheduled_start: request.scheduled_start, scheduled_end: request.scheduled_end,
                reason: request.reason || null};
        }});
    return {panel: _panelRow(updated, await _namesAsync(request.org_id)), warnings};
}

/**
 * Records how a panel went. `completed` writes one non-billable time entry per
 * interviewer in the same transaction as the status change — interviewing is
 * work, and like a completed training module neither record may exist without
 * the other. The entry's note names the round, never the candidate: it is the
 * interviewer's record and outlives the candidate's erasure.
 *
 * Cancelling a panel meeting is not the engine's `cancelled` transition, which
 * removes the round itself from the candidate's process. The round stays open
 * here; the meeting just isn't happening. A no-show is recorded against the
 * panel, never the candidate (K6).
 *
 * @param {object} request {org_id, actor_person_id, panel_assignment_id,
 *      outcome: completed | cancelled | no_show, reason}
 * @returns {object} {panel, time_entries}
 */
exports.recordPanelOutcomeAsync = async function(request) {
    if (!PANEL_OUTCOMES.includes(request.outcome)) throw new Error(
        `outcome must be one of ${PANEL_OUTCOMES.join(", ")}.`);
    const panel = await _panelAsync(request.org_id, request.panel_assignment_id);
    if (!panel) throw new Error(`No panel ${request.panel_assignment_id}.`);
    const names = await _namesAsync(request.org_id);
    if (panel.status == request.outcome) return {panel: _panelRow(panel, names),   // a replay, not a second outcome
        time_entries: await _panelTimeEntriesAsync(panel)};
    if (panel.status != "scheduled") throw new Error(`This panel is already ${panel.status}.`);
    if (request.outcome != "completed" && !request.reason) throw new Error(`${request.outcome} needs a reason.`);
    if (request.outcome == "completed" && panel.scheduled_start > _now()) throw new Error(
        "A panel that hasn't started can't be completed — its hours would be logged for time not yet worked.");

    const version = await _versionByIdAsync(request.org_id,
        (await _applicationAsync(request.org_id, panel.application_id)).workflow_version_id);
    const roundTitle = JSON.parse(version.rounds).find(r => r.id == panel.round_id)?.title || panel.round_id;
    const interviewers = JSON.parse(panel.interviewer_person_ids);

    const result = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "panel.schedule", reason: request.reason,
        audit: {action: `recruitment.panel_${request.outcome}`, object_type: "application",
            object_ref: panel.application_id,
            detail: {panel_assignment_id: panel.panel_assignment_id, round_id: panel.round_id,
                interviewers: interviewers.length}},

        action: async exec => {
            const delivery = await interviews.closeViaAsync(exec, panel, request.outcome);
            const completedAt = request.outcome == "completed" ? _now() : null;
            await exec.runCmd(
                "UPDATE panel_assignment SET status=?, reason=?, completed_at=? WHERE panel_assignment_id=?",
                [request.outcome, request.reason || panel.reason || null, completedAt, panel.panel_assignment_id]);
            const time_entries = [];
            if (request.outcome == "completed") for (const person_id of interviewers)
                time_entries.push(await time.insertEventViaAsync(exec, {org_id: request.org_id, person_id,
                    client_event_id: _panelEntryClientId(panel, person_id),
                    entry_date: new Date(panel.scheduled_start*1000).toISOString().substring(0, 10),
                    source: "manual", category: INTERVIEW_CATEGORY, note: `Interview panel — ${roundTitle}`,
                    duration_seconds: panel.scheduled_end - panel.scheduled_start, billable: 0}));
            return {delivery, panel: _panelRow({...panel, status: request.outcome,
                reason: request.reason || panel.reason || null, completed_at: completedAt}, names), time_entries};
        }});
    if (request.outcome == "cancelled") await interviews.notifyAsync(panel, true);
    return result;
}

// ---------------------------------------------------------------------------
// K9 — the candidate portal: a magic link, and everything reachable through it
//
// The link is wiki_share_link's own shape, reused deliberately: {token,
// created_at/by, revoked_at/by} — long-lived rather than 14-day-expiring,
// since a hiring process runs for weeks. The portalXAsync functions
// below take that token in place of an actor entirely; there is no employee
// identity here, so each writes its own audit entry directly with
// actor_kind: "system" (identity.js's own precedent for an IdP-driven write
// nobody signed in to make) rather than going through audit.performAsync,
// which assumes a capability-holding person exists to check.
// ---------------------------------------------------------------------------

/** @param {object} request {org_id, actor_person_id, application_id} */
exports.generatePortalLinkAsync = async function(request) {
    const application = await _applicationAsync(request.org_id, request.application_id);
    if (!application) throw new Error(`No application ${request.application_id}.`);

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id, capability: "candidate_portal.manage",
        audit: {action: "recruitment.portal_link_generated", object_type: "application",
            object_ref: request.application_id, detail: {}},
        action: async exec => {
            // one active link at a time — same supersession discipline as leave_policy_pointer
            await exec.runCmd(
                "UPDATE candidate_portal_link SET revoked_at=?, revoked_by=? WHERE org_id=? AND application_id=? AND revoked_at IS NULL",
                [_now(), request.actor_person_id, request.org_id, request.application_id]);
            const row = {link_id: _uuid(), org_id: request.org_id, application_id: request.application_id,
                token: _uuid(), created_at: _now(), created_by: request.actor_person_id};
            await exec.runCmd(
                `INSERT INTO candidate_portal_link (link_id, org_id, application_id, token, created_at, created_by)
                    VALUES (?,?,?,?,?,?)`,
                [row.link_id, row.org_id, row.application_id, row.token, row.created_at, row.created_by]);
            return row;
        }});
}

/** @param {object} request {org_id, actor_person_id, link_id} */
exports.revokePortalLinkAsync = async function(request) {
    const link = (await dblayer.getQueryOrThrow("SELECT * FROM candidate_portal_link WHERE org_id=? AND link_id=?",
        [request.org_id, request.link_id]))[0];
    if (!link) throw new Error(`No portal link ${request.link_id}.`);
    if (link.revoked_at) throw new Error("This link was already revoked.");
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id, capability: "candidate_portal.manage",
        audit: {action: "recruitment.portal_link_revoked", object_type: "application",
            object_ref: link.application_id, detail: {link_id: request.link_id}},
        action: async exec => {
            await exec.runCmd("UPDATE candidate_portal_link SET revoked_at=?, revoked_by=? WHERE link_id=?",
                [_now(), request.actor_person_id, request.link_id]);
            return "revoked";
        }});
}

exports.portalLinksForApplicationAsync = async function(org_id, actor_person_id, application_id) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "candidate_portal.manage"});
    return {links: await dblayer.getQueryOrThrow(
        "SELECT * FROM candidate_portal_link WHERE org_id=? AND application_id=? ORDER BY created_at DESC",
        [org_id, application_id])};
}

/** Validates a token and touches last_used_at. @returns The link row @throws If the token is unknown or revoked */
async function _portalTokenRowAsync(token) {
    if (!token) throw new Error("This link is not valid.");
    const rows = await dblayer.getQueryOrThrow("SELECT * FROM candidate_portal_link WHERE token=?", [token]);
    const link = rows[0];
    if (!link) throw new Error("This link is not valid.");
    if (link.revoked_at) throw new Error("This link has been revoked.");
    await dblayer.runCmdOrThrow("UPDATE candidate_portal_link SET last_used_at=? WHERE link_id=?", [_now(), link.link_id]);
    return link;
}

/**
 * The candidate sees their own slot options and confirmed meeting links,
 * interviewer names and progress. Scores and internal evidence stay private.
 * @param {string} token The portal link's token
 */
exports.portalStatusAsync = async function(token) {
    const link = await _portalTokenRowAsync(token);
    const application = await _applicationAsync(link.org_id, link.application_id);
    const candidate = await _candidateAsync(link.org_id, application.candidate_id);
    const requisition = await _requisitionAsync(link.org_id, application.requisition_id);
    const projected = await _projectAsync(link.org_id, application);

    const openRoundIds = new Set(projected.current_rounds.map(entry => entry.round.id));
    const panels = await dblayer.getQueryOrThrow(
        `SELECT * FROM panel_assignment WHERE org_id=? AND application_id=? AND status='scheduled'
            ORDER BY scheduled_start ASC`, [link.org_id, link.application_id]);
    const scheduled = panels.filter(panel => openRoundIds.has(panel.round_id) && panel.scheduled_end > _now());
    const names = scheduled.length ? await _namesAsync(link.org_id) : {};
    const scheduled_rounds = scheduled.map(panel => ({panel_assignment_id: panel.panel_assignment_id,
        round_title: projected.rounds.find(r => r.id == panel.round_id)?.title || panel.round_id,
        scheduled_start: panel.scheduled_start, scheduled_end: panel.scheduled_end,
        timezone_base: candidate.timezone || panel.timezone_base, meeting_url: panel.meeting_url,
        calendar_sequence: panel.calendar_sequence, candidate_reschedule_count: panel.candidate_reschedule_count,
        interviewers: JSON.parse(panel.interviewer_person_ids).map(id => ({name: names[id] || "Interviewer"}))}));

    return {
        candidate: {full_name: candidate.full_name, timezone: candidate.timezone, availability_notes: candidate.availability_notes,
            availability_hours: candidate.availability_hours},
        requisition: requisition ? {title: requisition.title} : null,
        pipeline: projected.rounds.map(round => ({title: round.title, status: round.status})),
        next_round: scheduled_rounds[0] || null, scheduled_rounds,
        slot_offers: await interviews.openOffersAsync(link.org_id, link.application_id, projected),
        terminal: projected.terminal ? {kind: projected.terminal.kind, reason: projected.terminal.reason || null} : null,
        consent_retain: Boolean(candidate.consent_retain),
        deletion_status: {pending: Boolean(application.deletion_requested_at && !application.deletion_decided_at),
            requested_at: application.deletion_requested_at || null, reason: application.deletion_requested_reason || null,
            decided_at: application.deletion_decided_at || null, decision: application.deletion_decision || null,
            decision_reason: application.deletion_decision_reason || null}};
}

/** @param {object} request {token, reason} */
exports.portalWithdrawAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    const application = await _applicationAsync(link.org_id, link.application_id);
    const projected = await _projectAsync(link.org_id, application);
    if (projected.terminal) throw new Error(`This application is already ${projected.terminal.kind}.`);

    const released = await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd("UPDATE application SET withdrawn_at=?, withdrawn_reason=? WHERE org_id=? AND application_id=?",
            [_now(), request.reason || null, link.org_id, link.application_id]);
        await audit.insertEntryViaAsync(exec, {org_id: link.org_id, action: "recruitment.candidate_withdrawn",
            object_type: "application", object_ref: link.application_id, actor_kind: "system",
            detail: {via: "candidate_portal", application_id: link.application_id}});
        return interviews.releaseViaAsync(exec, link);
    });
    for (const panel of released) await interviews.notifyAsync(panel, true);
    return "withdrawn";
}

/** Candidate-local weekly hours are explicit. Never infer them from a note. */
function _candidateHours(hours, timezone) {
    if (hours == null) return null;
    const {days, start_minute, end_minute} = hours;
    if (!timezone || !Array.isArray(days) || !days.length || days.length > 7 ||
        days.some(day => !Number.isInteger(day) || day < 1 || day > 7) ||
        !Number.isInteger(start_minute) || !Number.isInteger(end_minute) ||
        start_minute < 0 || end_minute >= 1440 || start_minute >= end_minute)
        throw new Error("Choose your time zone, available days and a valid time range.");
    return JSON.stringify({days: [...new Set(days)].sort(), start_minute, end_minute});
}

exports.portalUpdateAvailabilityAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    if (request.timezone) _assertTimezone(request.timezone);
    const candidate_id = (await _applicationAsync(link.org_id, link.application_id)).candidate_id;

    const hours = _candidateHours(request.availability_hours, request.timezone);
    const keepHours = request.availability_hours === undefined && request.timezone !== null && request.timezone !== "";
    await dblayer.runCmdOrThrow(`UPDATE candidate SET timezone=CASE WHEN ? THEN timezone ELSE ? END, availability_notes=?,
        availability_hours=CASE WHEN ? THEN availability_hours ELSE ? END WHERE org_id=? AND candidate_id=?`,
        [request.timezone === undefined ? 1 : 0, request.timezone || null, request.availability_notes || null,
            keepHours ? 1 : 0, hours, link.org_id, candidate_id]);
    await audit.writeAsync({org_id: link.org_id, action: "recruitment.candidate_availability_set", object_type: "candidate",
        object_ref: candidate_id, actor_kind: "system", detail: {via: "candidate_portal", timezone: request.timezone || null}});
    return "updated";
}

/**
 * Self-service reschedule, twice, before it needs a conversation — the
 * wireframe's own rule, counted per panel. Reuses reschedulePanelAsync's
 * own validation (_assertSlot, _assertRoundOpenAsync, _panelFitAsync)
 * rather than re-deriving it.
 * @param {object} request {token, panel_assignment_id, scheduled_start, scheduled_end}
 */
exports.portalRescheduleAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    const panel = await _panelAsync(link.org_id, request.panel_assignment_id);
    if (panel?.meeting_id) return interviews.portalAsync({...request, op: "reschedule"});
    if (!panel || panel.application_id != link.application_id) throw new Error(`No panel ${request.panel_assignment_id}.`);
    if (panel.status != "scheduled") throw new Error(`This panel is ${panel.status} — only a scheduled panel can move.`);
    if (panel.candidate_reschedule_count >= 2) throw new Error(
        "This interview has already been rescheduled twice through the portal — please contact your recruiter to move it again.");
    _assertSlot(request.scheduled_start, request.scheduled_end);
    await _assertRoundOpenAsync(link.org_id, panel.application_id, panel.round_id);
    const interviewers = JSON.parse(panel.interviewer_person_ids);
    const warnings = await _panelFitAsync(link.org_id, interviewers, request.scheduled_start, request.scheduled_end);

    await dblayer.runCmdOrThrow(
        `UPDATE panel_assignment SET scheduled_start=?, scheduled_end=?, candidate_reschedule_count=candidate_reschedule_count+1
            WHERE panel_assignment_id=?`,
        [request.scheduled_start, request.scheduled_end, panel.panel_assignment_id]);
    // Not a stage_transition row: that ledger's actor_person_id is not-null
    // (every existing kind is recorded by a real employee), and "rescheduled"
    // resolves nothing in _project's own walk anyway (see its comment) — purely
    // informational either way, and the audit entry below is that record.
    await audit.writeAsync({org_id: link.org_id, action: "recruitment.panel_rescheduled", object_type: "application",
        object_ref: panel.application_id, actor_kind: "system",
        detail: {via: "candidate_portal", panel_assignment_id: panel.panel_assignment_id,
            from_start: panel.scheduled_start, to_start: request.scheduled_start}});
    return {panel: _panelRow({...panel, scheduled_start: request.scheduled_start, scheduled_end: request.scheduled_end,
        candidate_reschedule_count: panel.candidate_reschedule_count+1}, await _namesAsync(link.org_id)), warnings};
}

/** @param {object} request {token, consent_retain} — the one real hook K12's own retention differentiation builds on */
exports.portalSetConsentAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    const candidate_id = (await _applicationAsync(link.org_id, link.application_id)).candidate_id;
    await dblayer.runCmdOrThrow("UPDATE candidate SET consent_retain=?, consent_retain_at=? WHERE candidate_id=?",
        [request.consent_retain ? 1 : 0, _now(), candidate_id]);
    await audit.writeAsync({org_id: link.org_id, action: "recruitment.candidate_consent_set", object_type: "application",
        object_ref: link.application_id, actor_kind: "system", detail: {via: "candidate_portal", consent_retain: Boolean(request.consent_retain)}});
    return "recorded";
}

/**
 * K12 slice 2: the candidate's own submitted fields — what they typed in
 * themselves, not what the process has concluded about them. Deliberately
 * not a trimmed candidateRecordAsync: that payload also carries scorecards/
 * evaluations/activity, which stay K5-only (employee-facing, candidate.read-
 * gated) and are never reachable through the portal.
 * @param {string} token The portal link's token
 */
exports.portalMyRecordAsync = async function(token) {
    const link = await _portalTokenRowAsync(token);
    const application = await _applicationAsync(link.org_id, link.application_id);
    const candidate = await _candidateAsync(link.org_id, application.candidate_id);
    return {full_name: candidate.full_name, email: candidate.email, phone: candidate.phone,
        source: candidate.source, resume_ref: candidate.resume_ref, applied_at: application.applied_at};
}

/** @param {object} request {token, full_name, email, phone, resume_ref} — corrects what they themselves supplied */
exports.portalUpdateRecordAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    if (!request.full_name?.trim() || !request.email?.trim()) throw new Error("A name and an email are both required.");
    const candidate_id = (await _applicationAsync(link.org_id, link.application_id)).candidate_id;

    await dblayer.runCmdOrThrow(
        "UPDATE candidate SET full_name=?, email=?, phone=?, resume_ref=? WHERE candidate_id=?",
        [request.full_name.trim(), request.email.trim().toLowerCase(), request.phone || null,
            request.resume_ref || null, candidate_id]);
    await audit.writeAsync({org_id: link.org_id, action: "recruitment.candidate_corrected", object_type: "candidate",
        object_ref: candidate_id, actor_kind: "system", detail: {via: "candidate_portal"}});
    return "updated";
}

/**
 * K12 slice 2: pauses the application rather than silently rejecting the
 * candidate — the exact override withdrawal already established
 * (_projectAsync), with its own column pair since a request is reviewed and
 * can be declined, where a withdrawal is simply final.
 * @param {object} request {token, reason}
 */
exports.portalRequestDeletionAsync = async function(request) {
    const link = await _portalTokenRowAsync(request.token);
    const application = await _applicationAsync(link.org_id, link.application_id);
    if (application.deletion_requested_at && !application.deletion_decided_at)
        throw new Error("A deletion request for this application is already pending review.");

    await dblayer.runCmdOrThrow(
        "UPDATE application SET deletion_requested_at=?, deletion_requested_reason=?, deletion_decided_at=NULL, deletion_decided_by=NULL, deletion_decision=NULL, deletion_decision_reason=NULL WHERE application_id=?",
        [_now(), request.reason || null, link.application_id]);
    await audit.writeAsync({org_id: link.org_id, action: "recruitment.candidate_deletion_requested",
        object_type: "application", object_ref: link.application_id, actor_kind: "system",
        detail: {via: "candidate_portal", reason: request.reason || null}});
    return "requested";
}

/**
 * K12 slice 2: "see who viewed it." Simpler than disclosure.js's own
 * accessLogAsync — a candidate has no audit actor identity at all (every
 * portal write here is actor_kind:"system", never attributed to the
 * candidate), so there is no "own access" noise to exclude, unlike a
 * person viewing their own employee record.
 * @param {string} token The portal link's token
 */
exports.portalAccessLogAsync = async function(token) {
    const link = await _portalTokenRowAsync(token);
    const candidate_id = (await _applicationAsync(link.org_id, link.application_id)).candidate_id;
    const rows = await dblayer.getQueryOrThrow(
        `SELECT actor_person_id, action, COUNT(*) AS count, MAX(occurred_at) AS last_at FROM audit_event
            WHERE org_id=? AND object_type='candidate' AND object_ref=? AND actor_person_id IS NOT NULL
            GROUP BY actor_person_id, action ORDER BY last_at DESC`,
        [link.org_id, candidate_id]);
    const names = await _namesAsync(link.org_id);
    return {accesses: rows.map(row => ({actor_name: names[row.actor_person_id] || row.actor_person_id,
        action: row.action, count: row.count, last_at: row.last_at}))};
}

/**
 * Interview load per interviewer over a date range — panels scheduled or
 * completed, counted and summed. No "overloaded" flag: the wireframe draws
 * one but never states the rule, so none is invented. Sorted by name, not by
 * load, because interviewer load is a distribution and never a ranking (K11).
 *
 * @returns {object} {from_date, to_date, interviewers: [{person_id, name,
 *      panels, completed, seconds}]}
 */
exports.interviewerLoadAsync = async function(org_id, actor_person_id, from_date, to_date) {
    await _requireReadAsync(org_id, actor_person_id, "read interviewer load");
    _assertISODate(from_date, "from_date"); _assertISODate(to_date, "to_date");
    if (to_date < from_date) throw new Error("to_date cannot be before from_date.");
    const from = Date.parse(`${from_date}T00:00:00Z`)/1000;
    const to = Date.parse(`${to_date}T00:00:00Z`)/1000 + 86400;

    const panels = await dblayer.getQueryOrThrow(
        `SELECT * FROM panel_assignment WHERE org_id=? AND status IN ('scheduled','completed')
            AND scheduled_start >= ? AND scheduled_start < ?`, [org_id, from, to]);
    const names = await _namesAsync(org_id);
    const byPerson = new Map();
    for (const panel of panels) for (const person_id of JSON.parse(panel.interviewer_person_ids)) {
        const row = byPerson.get(person_id) ||
            {person_id, name: names[person_id] || person_id, panels: 0, completed: 0, seconds: 0};
        row.panels++; row.seconds += panel.scheduled_end - panel.scheduled_start;
        if (panel.status == "completed") row.completed++;
        byPerson.set(person_id, row);
    }

    // K11: the shape of the load, never a leaderboard — the list below stays
    // name-sorted; these two numbers are the only ranking-derived output,
    // and they characterise concentration, not any one person.
    const interviewers = [...byPerson.values()];
    const totalSeconds = interviewers.reduce((sum, row) => sum + row.seconds, 0);
    const concentration_headcount = interviewers.length ? Math.ceil(interviewers.length/4) : 0;
    const topSeconds = [...interviewers].sort((a, b) => b.seconds - a.seconds)
        .slice(0, concentration_headcount).reduce((sum, row) => sum + row.seconds, 0);
    return {from_date, to_date,
        interviewers: interviewers.sort((a, b) => String(a.name).localeCompare(String(b.name))),
        concentration_headcount,
        concentration_pct: totalSeconds ? Math.round((topSeconds/totalSeconds)*100) : null};
}

// ---------------------------------------------------------------------------
// K8 — offer, approval matrix & acceptance
//
// The wireframe's matrix names specific approver roles (hiring manager, HR,
// Finance); this app's permission model has none of those as a role. What
// survives here is the mechanism, not the names: the offer computes a
// REQUIRED-APPROVAL-COUNT from its own band position and bonus size, and
// each approval must come from a distinct person (offer_approval's own
// unique index enforces that — not application logic that could drift).
// ---------------------------------------------------------------------------

const DECLINE_REASONS = Object.freeze(["compensation", "counter_offer", "another_offer", "location",
    "role_scope", "timing", "personal", "other"]);
const OFFER_TERMINAL = Object.freeze(["accepted", "declined", "expired", "withdrawn"]);

/**
 * Computes the percentile of `fixed_amount` within [band_min, band_max]
 * (clamped 0-100; null when the requisition declared no band, in which case
 * the offer is simply routed as within-band-low, since there is nothing to
 * be a deviation from), and the required-approval count from it: 1 within
 * band at or below the 75th percentile; 2 above the 75th percentile, or
 * when joining_bonus exceeds 10% of fixed_amount (a relative stand-in for
 * the wireframe's currency-specific "over ₹1L" example); 3 above the band
 * entirely.
 */
function _offerRoute(fixed_amount, joining_bonus, band_min, band_max) {
    let percentile = null, aboveBand = false;
    if (Number.isInteger(band_min) && Number.isInteger(band_max) && band_max > band_min) {
        aboveBand = fixed_amount > band_max;
        percentile = Math.round(Math.max(0, Math.min(1, (fixed_amount - band_min)/(band_max - band_min))) * 100);
    }
    const bigBonus = Number.isInteger(joining_bonus) && joining_bonus > fixed_amount*0.1;
    const required_approvals = aboveBand ? 3 : ((percentile != null && percentile > 75) || bigBonus) ? 2 : 1;
    return {percentile, required_approvals};
}

/**
 * Builds the first version of an offer. Only legal once the candidate has
 * passed every round — reuses the engine's own projection rather than
 * re-deciding "is this application ready for an offer" here.
 *
 * @param {object} request {org_id, actor_person_id, application_id,
 *      fixed_amount, variable_amount, joining_bonus, start_date, expires_on,
 *      rationale, letter_note, client_event_id}
 * @returns The offer_version row
 */
exports.buildOfferAsync = async function(request) {
    const application = await _applicationAsync(request.org_id, request.application_id);
    if (!application) throw new Error(`No application ${request.application_id}.`);
    // Idempotency is checked before any state-dependent validation, for the
    // same reason recordTransitionAsync checks it first: a replay arrives
    // after the build it is replaying already landed, so by then "does this
    // application already have an offer" would (correctly) be true and
    // would refuse it — which must not turn an idempotent retry into a
    // spurious failure.
    if (request.client_event_id) {
        const replay = await dblayer.getQueryOrThrow(
            "SELECT * FROM offer_version WHERE org_id=? AND client_event_id=?",
            [request.org_id, request.client_event_id]);
        if (replay.length) return replay[0];
    }

    const projected = await _projectAsync(request.org_id, application);
    if (projected.terminal?.kind != "completed") throw new Error(
        "An offer can only be built once the candidate has passed every round.");
    const existing = await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM offer_version WHERE org_id=? AND application_id=?",
        [request.org_id, request.application_id]);
    if (existing[0].c) throw new Error(
        "This application already has an offer — negotiate the existing one instead of building a second.");

    const offer = _validateOfferTerms(request);
    const requisition = await _requisitionAsync(request.org_id, application.requisition_id);
    const {percentile, required_approvals} = _offerRoute(offer.fixed_amount, offer.joining_bonus,
        requisition?.band_min, requisition?.band_max);
    if (required_approvals > 1 && !offer.rationale) throw new Error(
        "This offer is above the 75th percentile of the band (or above it, or carries a large joining bonus) — not blocked, but it needs the deviation rationale.");

    const offerVersionId = _uuid();
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "offer.approve",
        audit: {action: "recruitment.offer_built", object_type: "application", object_ref: request.application_id,
            detail: {offer_version_id: offerVersionId, version: 1, required_approvals, percentile}},

        action: async exec => {
            if (request.client_event_id) {
                const found = await exec.getQuery(
                    "SELECT * FROM offer_version WHERE org_id=? AND client_event_id=?",
                    [request.org_id, request.client_event_id]);
                if (found.length) return found[0];
            }
            const row = {offer_version_id: offerVersionId, org_id: request.org_id,
                application_id: request.application_id, version: 1, status: "pending_approval",
                fixed_amount: offer.fixed_amount, variable_amount: offer.variable_amount,
                joining_bonus: offer.joining_bonus, start_date: offer.start_date, expires_on: offer.expires_on,
                band_min: requisition?.band_min ?? null, band_max: requisition?.band_max ?? null,
                percentile, rationale: offer.rationale, required_approvals, decline_reason: null,
                decline_detail: null, superseded_by_version_id: null, letter_note: offer.letter_note,
                offered_by: request.actor_person_id, created_at: _now(), sent_at: null, responded_at: null,
                withdrawn_at: null, withdrawn_reason: null, client_event_id: request.client_event_id || null};
            await exec.runCmd(`INSERT INTO offer_version (offer_version_id, org_id, application_id, version,
                    status, fixed_amount, variable_amount, joining_bonus, start_date, expires_on, band_min,
                    band_max, percentile, rationale, required_approvals, decline_reason, decline_detail,
                    superseded_by_version_id, letter_note, offered_by, created_at, sent_at, responded_at,
                    withdrawn_at, withdrawn_reason, client_event_id)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [row.offer_version_id, row.org_id, row.application_id, row.version, row.status,
                    row.fixed_amount, row.variable_amount, row.joining_bonus, row.start_date, row.expires_on,
                    row.band_min, row.band_max, row.percentile, row.rationale, row.required_approvals,
                    row.decline_reason, row.decline_detail, row.superseded_by_version_id, row.letter_note,
                    row.offered_by, row.created_at, row.sent_at, row.responded_at, row.withdrawn_at,
                    row.withdrawn_reason, row.client_event_id]);
            return row;
        }});
}

/**
 * Records one approval. Self-approval is blocked by the same SOD rule that
 * already guards `requisition.approve` (`offer.approve` was added to
 * `sod.self_approval.applies_to`). A second approval from the same person
 * is refused by `offer_approval`'s own unique index — that refusal is what
 * makes "distinct" a fact of the data, not a promise from this function.
 */
exports.approveOfferAsync = async function(request) {
    const offer = await _offerAsync(request.org_id, request.offer_version_id);
    if (!offer) throw new Error(`No offer ${request.offer_version_id}.`);
    if (offer.status != "pending_approval") throw new Error(
        `This offer is ${offer.status}, not pending approval.`);

    const result = await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "offer.approve", subject_person_id: offer.offered_by,
        audit: {action: "recruitment.offer_approval_recorded", object_type: "application",
            object_ref: offer.application_id, detail: {offer_version_id: offer.offer_version_id}},

        action: async exec => {
            const already = await exec.getQuery(
                "SELECT * FROM offer_approval WHERE org_id=? AND offer_version_id=? AND approver_person_id=?",
                [request.org_id, offer.offer_version_id, request.actor_person_id]);
            if (already.length) throw new Error("You have already approved this offer.");
            await exec.runCmd(`INSERT INTO offer_approval (offer_approval_id, org_id, offer_version_id,
                    approver_person_id, approved_at) VALUES (?,?,?,?,?)`,
                [_uuid(), request.org_id, offer.offer_version_id, request.actor_person_id, _now()]);
            const count = (await exec.getQuery(
                "SELECT COUNT(*) AS c FROM offer_approval WHERE org_id=? AND offer_version_id=?",
                [request.org_id, offer.offer_version_id]))[0].c;
            const approved = count >= offer.required_approvals;
            if (approved) await exec.runCmd("UPDATE offer_version SET status='approved' WHERE offer_version_id=?",
                [offer.offer_version_id]);
            return {approvals_received: count, required_approvals: offer.required_approvals, approved};
        }});
    return {...result, offer: await _offerAsync(request.org_id, request.offer_version_id)};
}

/** approved → sent. No e-signature integration — this is a status the sender sets. */
exports.sendOfferAsync = async function(request) {
    return await _transitionOfferAsync(request, "approved", "sent",
        "recruitment.offer_sent", exec => exec.runCmd(
            "UPDATE offer_version SET status='sent', sent_at=? WHERE offer_version_id=?", [_now(), request.offer_version_id]));
}

/** sent → viewed. */
exports.recordOfferViewedAsync = async function(request) {
    return await _transitionOfferAsync(request, "sent", "viewed",
        "recruitment.offer_viewed", exec => exec.runCmd(
            "UPDATE offer_version SET status='viewed' WHERE offer_version_id=?", [request.offer_version_id]));
}

async function _transitionOfferAsync(request, fromStatus, toStatus, action, write) {
    const offer = await _offerAsync(request.org_id, request.offer_version_id);
    if (!offer) throw new Error(`No offer ${request.offer_version_id}.`);
    if (offer.status != fromStatus) throw new Error(`This offer is ${offer.status}, not ${fromStatus}.`);
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id, capability: "offer.approve",
        audit: {action, object_type: "application", object_ref: offer.application_id,
            detail: {offer_version_id: offer.offer_version_id}},
        action: async exec => {await write(exec); return {offer_version_id: offer.offer_version_id, status: toStatus};}});
}

/**
 * A negotiation supersedes the current version and inserts the next — same
 * versioned-with-supersession shape as everywhere else in this schema.
 * Version 1 is retained, exactly as the wireframe asks. Re-routes: the new
 * terms get their own percentile and required_approvals, computed fresh —
 * a revision that crosses a tier is not quietly waved through on the old
 * route.
 *
 * @param {object} request {org_id, actor_person_id, offer_version_id,
 *      fixed_amount, variable_amount, joining_bonus, start_date, expires_on,
 *      rationale, letter_note}
 */
exports.negotiateOfferAsync = async function(request) {
    const current = await _offerAsync(request.org_id, request.offer_version_id);
    if (!current) throw new Error(`No offer ${request.offer_version_id}.`);
    if (!["sent", "viewed", "negotiating"].includes(current.status)) throw new Error(
        `This offer is ${current.status} — only a sent offer can be negotiated.`);
    const offer = _validateOfferTerms(request);
    const {percentile, required_approvals} = _offerRoute(offer.fixed_amount, offer.joining_bonus,
        current.band_min, current.band_max);
    if (required_approvals > 1 && !offer.rationale) throw new Error(
        "This revision is above the 75th percentile of the band (or above it, or carries a large joining bonus) — it needs the deviation rationale.");

    const nextVersionId = _uuid();
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "offer.approve",
        audit: {action: "recruitment.offer_negotiated", object_type: "application",
            object_ref: current.application_id,
            detail: {from_version: current.version, to_version: current.version + 1,
                re_routed: required_approvals != current.required_approvals}},

        action: async exec => {
            await exec.runCmd(
                "UPDATE offer_version SET status='negotiating', superseded_by_version_id=? WHERE offer_version_id=?",
                [nextVersionId, current.offer_version_id]);
            const row = {offer_version_id: nextVersionId, org_id: request.org_id,
                application_id: current.application_id, version: current.version + 1, status: "pending_approval",
                fixed_amount: offer.fixed_amount, variable_amount: offer.variable_amount,
                joining_bonus: offer.joining_bonus, start_date: offer.start_date, expires_on: offer.expires_on,
                band_min: current.band_min, band_max: current.band_max, percentile, rationale: offer.rationale,
                required_approvals, decline_reason: null, decline_detail: null, superseded_by_version_id: null,
                letter_note: offer.letter_note, offered_by: request.actor_person_id, created_at: _now(),
                sent_at: null, responded_at: null, withdrawn_at: null, withdrawn_reason: null, client_event_id: null};
            await exec.runCmd(`INSERT INTO offer_version (offer_version_id, org_id, application_id, version,
                    status, fixed_amount, variable_amount, joining_bonus, start_date, expires_on, band_min,
                    band_max, percentile, rationale, required_approvals, decline_reason, decline_detail,
                    superseded_by_version_id, letter_note, offered_by, created_at, sent_at, responded_at,
                    withdrawn_at, withdrawn_reason, client_event_id)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [row.offer_version_id, row.org_id, row.application_id, row.version, row.status,
                    row.fixed_amount, row.variable_amount, row.joining_bonus, row.start_date, row.expires_on,
                    row.band_min, row.band_max, row.percentile, row.rationale, row.required_approvals,
                    row.decline_reason, row.decline_detail, row.superseded_by_version_id, row.letter_note,
                    row.offered_by, row.created_at, row.sent_at, row.responded_at, row.withdrawn_at,
                    row.withdrawn_reason, row.client_event_id]);
            return row;
        }});
}

/**
 * Records how the offer ended. `withdrawn` is a legal event (the wireframe's
 * own words) and always carries a reason; `declined` carries a taxonomy
 * reason so the funnel can be analysed without free text standing in for
 * data (K11).
 *
 * @param {object} request {org_id, actor_person_id, offer_version_id,
 *      outcome: accepted|declined|expired|withdrawn, decline_reason,
 *      decline_detail, reason}
 */
exports.recordOfferOutcomeAsync = async function(request) {
    if (!OFFER_TERMINAL.includes(request.outcome)) throw new Error(
        `outcome must be one of ${OFFER_TERMINAL.join(", ")}.`);
    const offer = await _offerAsync(request.org_id, request.offer_version_id);
    if (!offer) throw new Error(`No offer ${request.offer_version_id}.`);
    if (OFFER_TERMINAL.includes(offer.status)) throw new Error(`This offer is already ${offer.status}.`);
    if (request.outcome == "declined" && !DECLINE_REASONS.includes(request.decline_reason)) throw new Error(
        `decline_reason must be one of ${DECLINE_REASONS.join(", ")}.`);
    if (request.outcome == "withdrawn" && !request.reason) throw new Error(
        "A withdrawal is a legal event and needs a reason.");

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "offer.approve", reason: request.outcome == "withdrawn" ? request.reason : undefined,
        audit: {action: `recruitment.offer_${request.outcome}`, object_type: "application",
            object_ref: offer.application_id, detail: {offer_version_id: offer.offer_version_id}},

        action: async exec => {
            await exec.runCmd(`UPDATE offer_version SET status=?, responded_at=?, decline_reason=?,
                    decline_detail=?, withdrawn_at=?, withdrawn_reason=? WHERE offer_version_id=?`,
                [request.outcome, ["accepted", "declined"].includes(request.outcome) ? _now() : null,
                    request.outcome == "declined" ? request.decline_reason : null,
                    request.outcome == "declined" ? (request.decline_detail || null) : null,
                    request.outcome == "withdrawn" ? _now() : null,
                    request.outcome == "withdrawn" ? request.reason : null, offer.offer_version_id]);
            return {offer_version_id: offer.offer_version_id, status: request.outcome};
        }});
}

/** Every version of an application's offer, current first — the K5 drawer's history list. */
exports.offersForApplicationAsync = async function(org_id, actor_person_id, application_id) {
    await _requireReadAsync(org_id, actor_person_id, "read an application's offer");
    return {offers: await _offersWithApprovalsAsync(org_id, application_id, actor_person_id)};
}

/** Every offer version for an application, current first, each carrying who has approved it so far. */
async function _offersWithApprovalsAsync(org_id, application_id, actor_person_id) {
    const offers = await dblayer.getQueryOrThrow(
        "SELECT * FROM offer_version WHERE org_id=? AND application_id=? ORDER BY version DESC",
        [org_id, application_id]);
    if (!offers.length) return offers;
    const ids = offers.map(o => o.offer_version_id);
    const approvals = await dblayer.getQueryOrThrow(
        `SELECT offer_version_id, approver_person_id FROM offer_approval
            WHERE org_id=? AND offer_version_id IN (${ids.map(_ => "?").join(",")})`, [org_id, ...ids]);
    const names = await _namesAsync(org_id);
    return offers.map(offer => {
        const forThis = approvals.filter(a => a.offer_version_id == offer.offer_version_id);
        return {...offer, approvals_received: forThis.length,
            approved_by_actor: forThis.some(a => a.approver_person_id == actor_person_id),
            approvers: forThis.map(a => names[a.approver_person_id] || a.approver_person_id)};
    });
}

function _validateOfferTerms(request) {
    if (!Number.isInteger(request.fixed_amount) || request.fixed_amount <= 0) throw new Error(
        "fixed_amount must be a positive integer.");
    if (request.variable_amount !== undefined && request.variable_amount !== null &&
        (!Number.isInteger(request.variable_amount) || request.variable_amount < 0)) throw new Error(
        "variable_amount, when set, must be a non-negative integer.");
    if (request.joining_bonus !== undefined && request.joining_bonus !== null &&
        (!Number.isInteger(request.joining_bonus) || request.joining_bonus < 0)) throw new Error(
        "joining_bonus, when set, must be a non-negative integer.");
    _assertISODate(request.start_date, "start_date");
    _assertISODate(request.expires_on, "expires_on");
    if (request.expires_on < _today()) throw new Error("expires_on cannot be in the past.");
    return {fixed_amount: request.fixed_amount, variable_amount: request.variable_amount ?? null,
        joining_bonus: request.joining_bonus ?? null, start_date: request.start_date,
        expires_on: request.expires_on, rationale: request.rationale || null,
        letter_note: request.letter_note || null};
}

async function _offerAsync(org_id, offer_version_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM offer_version WHERE org_id=? AND offer_version_id=?", [org_id, offer_version_id]);
    return rows[0] || null;
}

// ---------------------------------------------------------------------------
// K11 — recruitment analytics & SLA: aggregates that lead to a decision.
//
// Pure reporting over data K1-K8 already write — no new capability, no new
// table, no write path. The wireframe is explicit about what this omits:
// per-interviewer pass rates, recruiter league tables, candidate quality
// scores. "Each of these changes behaviour faster than it measures it."
// `interviewerLoadAsync` above already carries K11's other panel — the
// distribution never a ranking.
// ---------------------------------------------------------------------------

/**
 * Pass-through funnel, time-in-stage and SLA adherence for one workflow
 * template, aggregated across every requisition/version that has used
 * `workflow_code` — a round graph only means something within one template.
 * Rounds are labelled from the CURRENT published version; an application
 * pinned to an older, since-edited version is folded in by matching
 * round_id — a round renamed or removed since won't line up perfectly,
 * the honest cost of reporting against a definition that keeps moving.
 *
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @param {object} request {workflow_code, from_date, to_date}
 * @returns {object} {workflow_code, from_date, to_date, applied, funnel,
 *      time_in_stage, median_time_to_hire_days}
 */
exports.recruitmentFunnelAsync = async function(org_id, actor_person_id, request) {
    await _requireReadAsync(org_id, actor_person_id, "read recruitment analytics");
    if (!request?.workflow_code) throw new Error("workflow_code is required.");
    const {from_date, to_date} = _defaultRange(request.from_date, request.to_date);
    const from = Date.parse(`${from_date}T00:00:00Z`)/1000, to = Date.parse(`${to_date}T00:00:00Z`)/1000 + 86400;

    const pointer = await dblayer.getQueryOrThrow(
        "SELECT * FROM workflow_pointer WHERE org_id=? AND workflow_code=?", [org_id, request.workflow_code]);
    if (!pointer.length) throw new Error(`No workflow ${request.workflow_code}.`);
    const current = await _versionByIdAsync(org_id, pointer[0].workflow_version_id);
    const displayRounds = JSON.parse(current.rounds).sort((a, b) => a.sequence - b.sequence);

    const applications = await dblayer.getQueryOrThrow(
        `SELECT a.* FROM application a JOIN requisition r ON r.requisition_id = a.requisition_id
            WHERE a.org_id=? AND r.workflow_code=? AND a.applied_at >= ? AND a.applied_at < ?`,
        [org_id, request.workflow_code, from, to]);

    const reachedByRound = new Map(), dwellByRound = new Map();
    let hires = 0, offersBuilt = 0; const hireDurations = [];
    for (const application of applications) {
        const version = await _versionByIdAsync(org_id, application.workflow_version_id);
        const rounds = JSON.parse(version.rounds);
        const transitions = await dblayer.getQueryOrThrow(
            "SELECT * FROM stage_transition WHERE org_id=? AND application_id=? ORDER BY occurred_at ASC, rowid ASC",
            [org_id, application.application_id]);
        const scorecards = await dblayer.getQueryOrThrow(
            "SELECT * FROM scorecard WHERE org_id=? AND application_id=?", [org_id, application.application_id]);
        const projected = _project(rounds, transitions, scorecards);
        for (const round of projected.rounds) if (round.status != "pending")
            reachedByRound.set(round.id, (reachedByRound.get(round.id) || 0) + 1);
        for (const {round_id, sla_days, dwell_seconds} of _dwellDays(rounds, transitions, application.applied_at)) {
            const bucket = dwellByRound.get(round_id) || {sla_days, dwells: []};
            bucket.dwells.push(dwell_seconds); dwellByRound.set(round_id, bucket);
        }

        const offers = await dblayer.getQueryOrThrow(
            `SELECT * FROM offer_version WHERE org_id=? AND application_id=? ORDER BY version DESC`,
            [org_id, application.application_id]);
        if (offers.length) {
            offersBuilt++;
            if (offers[0].status == "accepted") {
                hires++;
                if (offers[0].responded_at) hireDurations.push((offers[0].responded_at - application.applied_at)/86400);
            }
        }
    }

    const funnel = [{round_id: null, title: "Applied", sla_days: null, reached: applications.length, pct_of_previous: null}];
    let previousReached = applications.length;
    for (const round of displayRounds) {
        const reached = reachedByRound.get(round.id) || 0;
        funnel.push({round_id: round.id, title: round.title, sla_days: round.sla_days ?? null, reached,
            pct_of_previous: previousReached ? Math.round((reached/previousReached)*100) : null});
        previousReached = reached;
    }
    funnel.push({round_id: null, title: "Hired", sla_days: null, reached: hires, is_acceptance: true,
        pct_of_previous: offersBuilt ? Math.round((hires/offersBuilt)*100) : null});

    const time_in_stage = displayRounds.map(round => {
        const bucket = dwellByRound.get(round.id);
        const sla = Number.isInteger(round.sla_days) && round.sla_days > 0 ? round.sla_days : null;
        if (!bucket || !bucket.dwells.length) return {round_id: round.id, title: round.title,
            sla_days: sla, median_days: null, sla_met_pct: null};
        const days = bucket.dwells.map(s => s/86400);
        return {round_id: round.id, title: round.title, sla_days: sla,
            median_days: Math.round(_median(days)*10)/10,
            sla_met_pct: sla != null ? Math.round((days.filter(d => d <= sla).length/days.length)*100) : null};
    });

    return {workflow_code: request.workflow_code, from_date, to_date, applied: applications.length,
        funnel, time_in_stage,
        median_time_to_hire_days: hireDurations.length ? Math.round(_median(hireDurations)*10)/10 : null};
}

/**
 * Source attribution (applicants vs hires) and decline reasons — org-wide,
 * or narrowed to one requisition. Neither depends on any one workflow's
 * round structure, unlike the funnel above.
 *
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @param {object} request {requisition_id, from_date, to_date}
 * @returns {object} {from_date, to_date, sources, declines, offers_total}
 */
exports.recruitmentOverviewAsync = async function(org_id, actor_person_id, request) {
    await _requireReadAsync(org_id, actor_person_id, "read recruitment analytics");
    const {from_date, to_date} = _defaultRange(request?.from_date, request?.to_date);
    const from = Date.parse(`${from_date}T00:00:00Z`)/1000, to = Date.parse(`${to_date}T00:00:00Z`)/1000 + 86400;

    const reqFilter = request?.requisition_id ? "AND a.requisition_id=?" : "";
    const params = [org_id, from, to, ...(request?.requisition_id ? [request.requisition_id] : [])];
    const applications = await dblayer.getQueryOrThrow(
        `SELECT a.application_id, a.candidate_id FROM application a
            WHERE a.org_id=? AND a.applied_at >= ? AND a.applied_at < ? ${reqFilter}`, params);
    if (!applications.length) return {from_date, to_date, sources: [], declines: [], offers_total: 0};

    const appIds = applications.map(a => a.application_id);
    const candIds = [...new Set(applications.map(a => a.candidate_id))];
    const candidates = await dblayer.getQueryOrThrow(
        `SELECT candidate_id, source FROM candidate WHERE org_id=? AND candidate_id IN (${candIds.map(_ => "?").join(",")})`,
        [org_id, ...candIds]);
    const sourceByCandidate = Object.fromEntries(candidates.map(c => [c.candidate_id, c.source]));

    const offers = await dblayer.getQueryOrThrow(
        `SELECT * FROM offer_version WHERE org_id=? AND application_id IN (${appIds.map(_ => "?").join(",")})
            ORDER BY version DESC`, [org_id, ...appIds]);
    const latestOfferByApp = new Map();
    for (const offer of offers) if (!latestOfferByApp.has(offer.application_id))
        latestOfferByApp.set(offer.application_id, offer);   // version DESC — first seen per app is the latest

    const sourceCounts = {};
    for (const application of applications) {
        const source = sourceByCandidate[application.candidate_id] || "other";
        const bucket = sourceCounts[source] || (sourceCounts[source] = {applicants: 0, hires: 0});
        bucket.applicants++;
        if (latestOfferByApp.get(application.application_id)?.status == "accepted") bucket.hires++;
    }
    const totalApplicants = applications.length;
    const totalHires = [...latestOfferByApp.values()].filter(o => o.status == "accepted").length;
    const sources = CANDIDATE_SOURCES.map(source => {
        const bucket = sourceCounts[source] || {applicants: 0, hires: 0};
        return {source, applicants: bucket.applicants,
            applicant_pct: totalApplicants ? Math.round((bucket.applicants/totalApplicants)*100) : 0,
            hires: bucket.hires, hire_pct: totalHires ? Math.round((bucket.hires/totalHires)*100) : 0};
    }).filter(s => s.applicants > 0 || s.hires > 0);

    const declineCounts = {};
    for (const offer of latestOfferByApp.values()) if (offer.status == "declined")
        declineCounts[offer.decline_reason || "other"] = (declineCounts[offer.decline_reason || "other"] || 0) + 1;
    const declines = Object.entries(declineCounts).map(([decline_reason, count]) => ({decline_reason, count}));

    return {from_date, to_date, sources, declines, offers_total: latestOfferByApp.size};
}

// ---------------------------------------------------------------------------
// the engine's core — pure, so its graph-walk can be reasoned about (and
// tested) without a database
// ---------------------------------------------------------------------------

/**
 * Projects an application's state by replaying `stage_transition` rows
 * against the workflow's round graph — status is never stored, only this.
 * Rounds sharing a sequence run in parallel; a stage-group only clears once
 * every round in it is passed, skipped or cancelled. A rejection at any
 * round, in any group, ends the whole application immediately. A
 * conditional round is auto-skipped when its referenced (earlier) round's
 * scorecard-derived average score does not satisfy the condition.
 *
 * @param {array} rounds The workflow version's round definitions
 * @param {array} transitions This application's stage_transition rows, in
 *      occurred_at order
 * @param {array} scorecards This application's scorecard rows
 * @returns {object} {rounds: [...with .status], current_rounds:
 *      [{round, state, transition}], terminal: null|{kind, round_id?, reason?}}
 */
function _project(rounds, transitions, scorecards) {
    const sorted = [...rounds].sort((a, b) => a.sequence - b.sequence);
    const sequences = [...new Set(sorted.map(r => r.sequence))].sort((a, b) => a - b);
    const latestByRound = {};
    for (const t of transitions) latestByRound[t.round_id] = t;   // later rows overwrite — last write wins

    const roundScore = round => {
        const cards = scorecards.filter(s => s.round_id == round.id);
        const averages = cards.map(_cardScore).filter(v => v != null);
        return averages.length ? averages.reduce((a, b) => a + b, 0) / averages.length : null;
    };
    const conditionMet = round => {
        if (!round.condition) return true;
        const referenced = sorted.find(r => r.id == round.condition.round_id);
        const score = referenced ? roundScore(referenced) : null;
        if (score == null) return false;   // no score yet — the safe default is not to open a conditional round
        const {operator, value} = round.condition;
        if (operator == "<") return score < value;
        if (operator == "<=") return score <= value;
        if (operator == ">") return score > value;
        if (operator == ">=") return score >= value;
        return score == value;
    };

    const roundStatus = {};
    let terminal = null;
    const currentRounds = [];

    walk:
    for (const sequence of sequences) {
        const group = sorted.filter(r => r.sequence == sequence);
        for (const round of group) {
            if (!conditionMet(round)) {roundStatus[round.id] = {state: "skipped_by_condition"}; continue;}
            const transition = latestByRound[round.id];
            if (!transition) {roundStatus[round.id] = {state: "not_started"}; continue;}
            const state = {advanced: "passed", rejected: "rejected", held: "held", skipped: "skipped",
                cancelled: "cancelled"}[transition.kind] || "not_started";   // rescheduled resolves nothing
            roundStatus[round.id] = {state, transition};
        }

        const rejectedRound = group.find(r => roundStatus[r.id]?.state == "rejected");
        if (rejectedRound) {
            terminal = {kind: "rejected", round_id: rejectedRound.id,
                reason: roundStatus[rejectedRound.id].transition.reason};
            break walk;
        }

        const unresolved = group.filter(r =>
            !["passed", "skipped", "skipped_by_condition", "cancelled"].includes(roundStatus[r.id]?.state));
        if (unresolved.length) {
            for (const round of unresolved) currentRounds.push({round, state: roundStatus[round.id]?.state || "not_started",
                transition: roundStatus[round.id]?.transition || null});
            break walk;   // this stage-group has not cleared; nothing later has been reached
        }
    }
    if (!terminal && !currentRounds.length) terminal = {kind: "completed"};

    return {rounds: sorted.map(r => ({...r, status: roundStatus[r.id]?.state || "pending"})),
        current_rounds: currentRounds, terminal};
}

function _cardScore(card) {
    const ratings = JSON.parse(card.criteria_ratings || "[]").map(r => r.rating).filter(Number.isInteger);
    return ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null;
}

/**
 * K12 slice 4 — true only while the requisition's resume_review round
 * hasn't resolved yet (round.status not_started/pending, _project's own
 * vocabulary). Round objects already carry round_type via the {...r,
 * status} spread _project returns, so no extra lookup is needed.
 */
const BLIND_ACTIVE_STATUSES = Object.freeze(["not_started", "pending"]);
function _blindReviewActive(requisition, projectedRounds) {
    if (!requisition?.blind_review) return false;
    const resumeReviewRound = (projectedRounds || []).find(r => r.round_type == "resume_review");
    return Boolean(resumeReviewRound && BLIND_ACTIVE_STATUSES.includes(resumeReviewRound.status));
}

/**
 * Of the five fields the wireframe names, only full_name exists in this
 * schema (no photo/age/address/institution anywhere) — redacting it alone
 * would be theatrical, since email/phone/resume_ref are equally identity-
 * revealing (a clicked résumé link or a named email handle defeats it), so
 * all four are redacted together. Everything else on the row (timezone,
 * source, availability_notes, referrer_person_id — none of them named by
 * the spec) passes through unchanged.
 */
function _redactCandidate(candidate) {
    return {...candidate, full_name: `Candidate ${candidate.candidate_id.slice(-4).toUpperCase()}`,
        email: "(hidden during blind review)", phone: null, resume_ref: null};
}

/** Verify round eligibility on the same snapshot as the reservation. */
exports.openRoundViaAsync = async function(exec, {org_id, application_id, round_id}, {optional=false}={}) {
    const [app] = await exec.getQuery("SELECT * FROM application WHERE org_id=? AND application_id=?", [org_id, application_id]);
    if (!app && optional) return null;
    if (!app) throw new Error("This application is unavailable.");
    const projected = await _projectAsync(org_id, app, exec.getQuery);
    const current = projected.current_rounds.find(item => item.round.id == round_id);
    if (optional && (projected.terminal || !current)) return null;
    if (projected.terminal || !current) throw new Error("This round is no longer open for this candidate.");
    return current.round;
}

async function _projectAsync(org_id, application, query=dblayer.getQueryOrThrow) {
    const [version] = await query("SELECT * FROM workflow_version WHERE org_id=? AND workflow_version_id=?",
        [org_id, application.workflow_version_id]);
    const rounds = JSON.parse(version.rounds);
    const transitions = await query(
        "SELECT * FROM stage_transition WHERE org_id=? AND application_id=? ORDER BY occurred_at ASC, rowid ASC",
        [org_id, application.application_id]);
    const scorecards = await query(
        "SELECT * FROM scorecard WHERE org_id=? AND application_id=?", [org_id, application.application_id]);
    const projected = _project(rounds, transitions, scorecards);

    // K9: withdrawal is an out-of-band candidate decision, not a workflow-round
    // one, so it is deliberately not a stage_transition kind — it overrides
    // whatever _project concluded, here, once, rather than teaching the walk
    // itself a kind that never advances a round. legalActionsAsync already
    // refuses every further transition once `terminal` is set, so this one
    // override is what makes withdrawal correct everywhere this is consulted.
    // K12 slice 2: a pending deletion request is the identical shape — an
    // out-of-band candidate action with no actor_person_id for a
    // stage_transition row — checked first, since a request is the more
    // specific, more recent action when both happen to be set.
    if (application.deletion_requested_at && !application.deletion_decided_at) return {...projected, current_rounds: [],
        terminal: {kind: "deletion_pending", reason: application.deletion_requested_reason,
            occurred_at: application.deletion_requested_at}};
    if (application.withdrawn_at) return {...projected, current_rounds: [],
        terminal: {kind: "withdrawn", reason: application.withdrawn_reason, occurred_at: application.withdrawn_at}};
    return projected;
}

/**
 * K11: per-round dwell time, for every round with a resolving transition
 * (advanced/rejected/skipped — the kinds that close a round). A round's
 * stage-group opens the moment every earlier-sequence round has resolved;
 * `_project`'s walk never allows a transition before that, so the latest
 * occurred_at among strictly-earlier-sequence resolving transitions *is*
 * that opening moment. This reads the timestamps that invariant already
 * guarantees rather than re-deriving `_project`'s parallel/condition logic.
 *
 * @param {array} rounds The workflow version's round definitions
 * @param {array} transitions This application's stage_transition rows
 * @param {number} applied_at Unix seconds the application was created
 * @returns {array} [{round_id, sla_days, dwell_seconds}]
 */
function _dwellDays(rounds, transitions, applied_at) {
    const RESOLVING = ["advanced", "rejected", "skipped"];
    const sequenceOf = Object.fromEntries(rounds.map(r => [r.id, r.sequence]));
    const slaOf = Object.fromEntries(rounds.map(r => [r.id, r.sla_days]));
    const resolved = transitions.filter(t => RESOLVING.includes(t.kind) && sequenceOf[t.round_id] != null);
    return resolved.map(t => {
        const sequence = sequenceOf[t.round_id];
        const earlier = resolved.filter(t2 => sequenceOf[t2.round_id] < sequence);
        const moves = transitions.filter(row => row.kind == "rescheduled" && row.round_id == t.round_id &&
            row.occurred_at <= t.occurred_at);
        const openedAt = Math.max(applied_at, ...earlier.map(row => row.occurred_at), ...moves.map(row => row.occurred_at));
        return {round_id: t.round_id, sla_days: slaOf[t.round_id] ?? null, dwell_seconds: t.occurred_at - openedAt};
    });
}

/** K11: median of a numeric array; null for an empty one — no fabricated midpoint for no data. */
function _median(numbers) {
    if (!numbers.length) return null;
    const sorted = [...numbers].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length/2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid])/2;
}

/** K11: the default reporting window — a trailing 12 calendar months. */
function _defaultRange(from_date, to_date) {
    const to = to_date || _today();
    _assertISODate(to, "to_date");
    if (from_date) {_assertISODate(from_date, "from_date"); return {from_date, to_date: to};}
    const start = new Date(`${to}T00:00:00Z`);
    start.setUTCMonth(start.getUTCMonth() - 12);
    return {from_date: start.toISOString().substring(0, 10), to_date: to};
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function _validateWorkflow(request) {
    if (!request?.title || typeof request.title != "string") throw new Error("A workflow needs a title.");
    if (!request.workflow_code || !/^[a-z0-9-]{2,64}$/.test(request.workflow_code)) throw new Error(
        "workflow_code must be lowercase letters, digits and dashes (2-64).");
    const rounds = request.rounds;
    if (!Array.isArray(rounds) || !rounds.length) throw new Error("A workflow needs at least one round.");
    const ids = new Set();
    for (const round of rounds) {
        if (!round?.id || !round?.title) throw new Error("Every round needs an id and a title.");
        if (ids.has(round.id)) throw new Error(`Duplicate round id ${round.id}.`);
        ids.add(round.id);
        if (!Number.isInteger(round.sequence) || round.sequence < 1) throw new Error(
            `Round ${round.id} needs a sequence number of 1 or more.`);
        if (!round.owner_role) throw new Error(
            `Round ${round.id} needs an owner role — an unowned round is a defect, not a preference.`);
        if (round.optional && !round.skip_role) throw new Error(
            `Round ${round.id} is optional and needs a skip_role — otherwise skip has no authoriser.`);
    }
    for (const round of rounds) {
        if (!round.condition) continue;
        const referenced = rounds.find(r => r.id == round.condition.round_id);
        if (!referenced) throw new Error(
            `Round ${round.id}'s condition references an unknown round ${round.condition.round_id}.`);
        if (referenced.sequence >= round.sequence) throw new Error(
            `Round ${round.id}'s condition references round ${round.condition.round_id}, which does not come before it — a round cannot depend on one that comes after it.`);
        if (!CONDITION_OPERATORS.includes(round.condition.operator)) throw new Error(
            `Round ${round.id}'s condition operator must be one of ${CONDITION_OPERATORS.join(", ")}.`);
    }
    return request;
}

function _assertISODate(date, label = "date") {
    if (typeof date != "string" || !ISO_DATE.test(date)) throw new Error(
        `${label} must be an ISO calendar date (YYYY-MM-DD), got ${JSON.stringify(date)}.`);
    return date;
}

async function _requireReadAsync(org_id, actor_person_id, what) {
    const decision = await permissions.checkAsync({org_id, actor_person_id, capability: "candidate.read"});
    if (!decision.allowed) throw Object.assign(new Error(`candidate.read is required to ${what}.`), {decision});
}

async function _requisitionAsync(org_id, requisition_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM requisition WHERE org_id=? AND requisition_id=?", [org_id, requisition_id]);
    return rows[0] || null;
}

async function _candidateAsync(org_id, candidate_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM candidate WHERE org_id=? AND candidate_id=?", [org_id, candidate_id]);
    if (rows[0]?.availability_hours) rows[0].availability_hours = JSON.parse(rows[0].availability_hours);
    return rows[0] || null;
}

async function _applicationAsync(org_id, application_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM application WHERE org_id=? AND application_id=?", [org_id, application_id]);
    return rows[0] || null;
}

async function _versionByIdAsync(org_id, workflow_version_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM workflow_version WHERE org_id=? AND workflow_version_id=?",
        [org_id, workflow_version_id]);
    return rows[0] || null;
}

// -- K6 internals --

/**
 * An Area/Location IANA name, or UTC. ICU also accepts legacy abbreviations
 * like "IST", but "IST" is India, Israel and Irish Standard Time at once — a
 * 3.5-hour spread that would put a panel at the wrong hour for someone — so
 * abbreviations are refused rather than silently resolved to one of them.
 */
function _assertTimezone(timeZone) {
    const refuse = _ => {throw new Error(
        `${JSON.stringify(timeZone)} is not an unambiguous IANA timezone — use a name like Asia/Kolkata or Europe/London.`);};
    if (typeof timeZone != "string" || (timeZone != "UTC" && !timeZone.includes("/"))) refuse();
    try {new Intl.DateTimeFormat("en-US", {timeZone});} catch {refuse();}
    return timeZone;
}

function _assertSlot(start, end) {
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error(
        "scheduled_start and scheduled_end must be unix seconds.");
    if (end <= start) throw new Error("A panel has to end after it starts.");
    // A validity guard, not a business rule: a panel longer than a day is a
    // data-entry error, and completing it would log that whole span as every
    // interviewer's work.
    if (end - start > 86400) throw new Error("A panel longer than a day is almost certainly a typo in the times.");
}

/** Interviewers must be people in force in this org, named once each. */
async function _assertInterviewersAsync(org_id, person_ids) {
    if (!Array.isArray(person_ids) || !person_ids.length) throw new Error("A panel needs at least one interviewer.");
    if (new Set(person_ids).size != person_ids.length) throw new Error("An interviewer is listed twice.");
    const inForce = new Set((await spine.rosterAsOfAsync(org_id)).map(row => row.person_id));
    const strangers = person_ids.filter(id => !inForce.has(id));
    if (strangers.length) throw new Error(
        `${strangers.length == 1 ? "One interviewer has" : `${strangers.length} interviewers have`} no employment in force in this organisation.`);
    return person_ids;
}

/** A panel belongs to a round the candidate is in now — the engine's own projection decides that. */
async function _assertRoundOpenAsync(org_id, application_id, round_id) {
    const application = await _applicationAsync(org_id, application_id);
    if (!application) throw new Error(`No application ${application_id}.`);
    const projected = await _projectAsync(org_id, application);
    if (projected.terminal) throw new Error(
        `This application is ${projected.terminal.kind} — there is no round left to hold a panel for.`);
    if (!projected.current_rounds.some(entry => entry.round.id == round_id)) throw new Error(
        `Round ${round_id} is not open for this candidate. A panel is scheduled for the round they are in.`);
}

/**
 * Which interviewers the slot does not fit, and why — read from the E3 board
 * with J6 leave wired in (calendar.teamBoardAsync), the same projection the
 * team screen draws. A person's local working day can straddle UTC midnight,
 * so the boards either side of the slot's UTC date are read too: the slot fits
 * if it sits wholly inside any one of that person's spans.
 */
async function _panelFitAsync(org_id, person_ids, start, end) {
    const day = new Date(start*1000).toISOString().substring(0, 10);
    const dates = [-1, 0, 1].map(delta => {
        const date = new Date(`${day}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + delta);
        return date.toISOString().substring(0, 10);
    });
    const boards = [];
    for (const date of dates) boards.push(await calendar.teamBoardAsync(org_id, person_ids, date));

    const fromMinute = start/60, toMinute = end/60, warnings = [];
    for (const person_id of person_ids) {
        const fits = boards.some(board => board.per_person.some(entry => entry.person_id == person_id &&
            entry.workday && entry.span && entry.span.from <= fromMinute && toMinute <= entry.span.to));
        if (fits) continue;
        const onTheDay = boards[1].per_person.find(entry => entry.person_id == person_id);
        warnings.push({person_id, reason: onTheDay && !onTheDay.workday ? onTheDay.reason : "outside_window"});
    }
    return warnings;
}

async function _panelAsync(org_id, panel_assignment_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM panel_assignment WHERE org_id=? AND panel_assignment_id=?", [org_id, panel_assignment_id]);
    return rows[0] || null;
}

function _panelRow(row, names = {}) {
    const ids = typeof row.interviewer_person_ids == "string" ?
        JSON.parse(row.interviewer_person_ids) : row.interviewer_person_ids;
    return {...row, interviewer_person_ids: ids,
        interviewers: ids.map(person_id => ({person_id, name: names[person_id] || person_id}))};
}

async function _namesAsync(org_id) {
    return Object.fromEntries((await spine.rosterAsOfAsync(org_id))
        .map(row => [row.person_id, row.display_name || row.person_id]));
}

/** Deterministic per interviewer, so a completed panel can never log the same hours twice. */
const _panelEntryClientId = (panel, person_id) => `panel-${panel.panel_assignment_id}-${person_id}`;

async function _panelTimeEntriesAsync(panel) {
    if (panel.status != "completed") return [];
    const entries = [];
    for (const person_id of JSON.parse(panel.interviewer_person_ids)) entries.push(...await dblayer.getQueryOrThrow(
        "SELECT * FROM time_entry_event WHERE org_id=? AND person_id=? AND client_event_id=?",
        [panel.org_id, person_id, _panelEntryClientId(panel, person_id)]));
    return entries;
}

exports.TRANSITION_KINDS = TRANSITION_KINDS;
exports.RECOMMENDATIONS = RECOMMENDATIONS;
exports.REQ_TYPES = REQ_TYPES;
exports.CANDIDATE_SOURCES = CANDIDATE_SOURCES;
exports.PANEL_OUTCOMES = PANEL_OUTCOMES;
exports.INTERVIEW_CATEGORY = INTERVIEW_CATEGORY;
exports.DECLINE_REASONS = DECLINE_REASONS;
exports.OFFER_TERMINAL = OFFER_TERMINAL;

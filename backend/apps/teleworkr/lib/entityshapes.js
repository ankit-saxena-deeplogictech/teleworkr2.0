/**
 * The A6 entity register — shape and erasure behaviour, declared at design time.
 *
 * Two things are fixed here rather than decided later:
 *
 *   Shape decides how the entity may be written. An append-only entity has no
 *   update path. An effective-dated one is never edited in place, it is
 *   superseded. A versioned entity moves a pointer instead of rewriting.
 *
 *   Erasure decides what happens when L3 receives a request. A6 is explicit that
 *   this cannot be a judgement call per request — each entity declares up front
 *   whether it erases, pseudonymises or is holdable, and the retention clock is
 *   anchored to an event rather than to a calendar date.
 *
 * Entities appear here before their tables exist. That is deliberate: the register
 * is the design record, and a module that adds a table without adding its row has
 * skipped the decision rather than made it.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

/** How an entity may be written. */
const SHAPES = Object.freeze({
    MUTABLE: "mutable",                     // ordinary row, updated in place
    APPEND_ONLY: "append_only",             // insert only; no update, no delete
    EFFECTIVE_DATED: "effective_dated",     // superseded by closing a period and opening the next
    VERSIONED_POINTER: "versioned_pointer", // immutable versions plus a published pointer
    EDGE: "edge",                           // a relationship with its own attributes and timestamps
    PERIOD_SNAPSHOT: "period_snapshot"      // covers a period and pins the versions it was built from
});

/** What happens to the entity when a person is erased. */
const ERASURE = Object.freeze({
    ERASE: "erase",                 // the row goes
    PSEUDONYMISE: "pseudonymise",   // the row stays, the person reference is replaced
    RETAIN: "retain"                // neither; the row carries no personal data by construction
});

/**
 * Retention clocks are anchored to an event, never to a calendar date. NONE means
 * the entity is kept for as long as its parent is.
 */
const ANCHORS = Object.freeze({
    NONE: null,
    OCCURRED: "occurred_at",
    EMPLOYMENT_ENDED: "employment_ended",
    REQUISITION_CLOSED: "requisition_closed",
    PERIOD_CLOSED: "period_closed",
    SIGNAL_EVALUATED: "signal_evaluated",
    CANDIDATE_OUTCOME: "candidate_outcome"   // K12: rejection/withdrawal date, consent-extended — lib/candidateretention.js
});

const REGISTER = Object.freeze({
    // --- identity ---
    people_idp_push: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: "24h", anchor: ANCHORS.NONE,
        note: "Temporary mapped directory rows, removed on import, discard or expiry."},
    people_invite: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Delivery status for imported people. Addresses are read from person when needed."},
    org: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "The tenant. Every row in the system carries org_id."},
    person: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Global, with org membership expressed as employment. A human, not an employee."},
    employment: {shape: SHAPES.EFFECTIVE_DATED, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "Read by J1, C6, C7, K3 and L2. Superseded, never edited."},
    capability_grant: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "capability × scope × expiry. The grant erases; the permission set embedded in each audit event does not."},
    audit_event: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "Holdable, hash-chained. Pins the effective permission set, so it survives erasure of the grants that produced it."},
    role: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "A named bundle over capability x scope. Not versioned — H4 pins the evaluated set instead."},
    role_capability: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "The same capability appears in several roles at different scopes; that difference is the model."},
    identity_event: {shape: SHAPES.MUTABLE, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "Session cutoff and provider delivery evidence. Retains the pseudonymous subject after erasure."},
    identity_mfa_policy: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "A declared policy record, not personal data — same treatment as signal_definition. This app doesn't enforce MFA itself (the IdP does); this is the governance record of what's expected per role tier."},

    // --- time ---
    time_entry_event: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.PERIOD_CLOSED,
        note: "The truth. time_entry is its projection — this is what lets C5 keep the original value and a reason."},
    timesheet_entry: {shape: SHAPES.EDGE, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.PERIOD_CLOSED,
        note: "Pins the entry events a submitted week was built from. The snapshot, not the live ledger, is what payroll read."},
    clock_break: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.PERIOD_CLOSED,
        note: "Not worked time, so it cannot live in the ledger it sits between. Ended by supersession."},
    working_window: {shape: SHAPES.EFFECTIVE_DATED, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "People travel and relocate. A current-only window makes E3 retroactively wrong."},
    timesheet: {shape: SHAPES.PERIOD_SNAPSHOT, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.PERIOD_CLOSED,
        note: "Pins entry versions at submission, so a later edit cannot silently change an approved week."},

    // --- leave ---
    opening_balance_entry: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "An imported assertion, never a computed balance (B6). Visible forever as exactly what it is."},
    leave_policy_pointer: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "The published pointer per scope. Supersession moves it; it never rewrites a version."},
    leave_request: {shape: SHAPES.MUTABLE, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "Pins the evaluation that produced it — policy version, rules and the deduction working."},
    leave_policy_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.NONE,
        note: "The reference implementation of the versioned-record-plus-pointer shape."},
    leave_ledger_entry: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "Stamped with the policy version that produced it. Balance is projected over this, never stored."},
    leave_run: {shape: SHAPES.MUTABLE, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.NONE,
        note: "A scheduled run's record — previewable before it executes, batch-tagged and reversible after."},
    notification: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: "90d", anchor: ANCHORS.NONE,
        note: "The A9 spine's history: catalogue-gated, window-routed, with the recipient's volume applied."},
    language_preference: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "The recipient's language for the interface and messages in one organisation."},
    notification_setting: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "The recipient's volume control, per catalogue category — never per module."},
    notification_read: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "The recipient's own read watermark — a cursor, not a per-row flag, since notification itself stays append-only."},

    // --- work and knowledge ---
    task_creation: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "Task import receipts retain the original task ID and request digests to prevent replay after deletion."},
    task_saved_view: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Private task filters and sorting. No task snapshots or access decisions."},
    task_project: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Organization project metadata. Inactivation retains the project and its task links."},
    task_project_member: {shape: SHAPES.EFFECTIVE_DATED, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "Membership periods remain attributable to the person record after removal."},
    task_ref_reservation: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Permanent public numbers per organization. No people or task content."},
    task: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "The row. Edges and events around it answer who, when and why."},
    task_relation: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "blocks · subtask · duplicate, with its own timestamps — that is what makes 'blocked 6 days' answerable."},
    task_watcher: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Watching is a relation, never an array on the task."},
    task_comment: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Comments are never edited in place; a correction is a new comment."},
    task_event: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "The activity trail: status transitions and field changes, with before and after."},
    page_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "Same shape as leave policy. last_reviewed is not updated_at."},
    task_file: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Encrypted task uploads follow the task lifetime and uploader erasure, subject to active holds."},
    attachment: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "One edge for task, page and message. Sharing state lives on the file, never on the edge."},

    // --- hiring and wellbeing ---
    workflow_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.NONE,
        note: "Not personal data. Same reasoning as course_version — you must be able to show what process a candidate was told about."},
    requisition: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Headcount and budget data, not personal data. Retained for planning history regardless of candidate erasure."},
    candidate: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "No employment relationship, so this is deliberately not person/employment — a different retention regime entirely. The differentiated, consent-extended clock lives in lib/candidateretention.js (K12); 'policy' here means the published candidate_retention_policy, not a fixed period."},
    application: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "candidate × requisition. A person can apply twice; the second application is not a duplicate."},
    stage_transition: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "Produced by the workflow engine, never by a drag."},
    scorecard: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "Locked once submitted, same discipline as a certificate — but unlike a certificate the whole record is the candidate's struggle, not just its pass, so it erases with the rest of the application rather than pseudonymising."},
    interview_slot_offer: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "Candidate interview choices are removed with their application."},
    interview_delivery: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "Calendar and reminder delivery state belongs to the application."},
    panel_assignment: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "application × round × interviewers × time. The interviewers' hours survive erasure in the time ledger, where they are the interviewer's work, not the candidate's data."},
    offer_version: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "Compensation data about a candidate, versioned by negotiation. Erases with the rest of the application — an accepted offer's terms move to the employee record at K10, which is a separate write, not a survivor of this one."},
    offer_approval: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "One row per distinct approver — the database's own enforcement that the same person cannot satisfy the route twice."},
    candidate_portal_link: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "K9's magic link — a 1:1 companion to the application it grants access to, same treatment as the application itself."},
    candidate_diversity_data: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: "policy", anchor: ANCHORS.CANDIDATE_OUTCOME,
        note: "K12: collected optionally, stored apart from the record decision-makers see — never joined into candidateRecordAsync/pipelineBoardAsync. Erases with the rest of the candidate's graph, same clock as everything else here."},
    signal_ledger_entry: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: "13m", anchor: ANCHORS.SIGNAL_EVALUATED,
        note: "Reads six tables, writes one. The wellbeing module adds no new collection — that is what makes it defensible."},
    signal_definition: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Policy, not personal data — HR-owned, versioned like a leave policy. Kept indefinitely for the same reason a policy document is: an evaluation months ago must still point at the threshold that produced it."},
    signal_threshold_override: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "A person's own tightened threshold. Erased with the person, not retained past them — it describes a preference, not an event."},
    signal_mute: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "A settings row, same treatment as signal_threshold_override."},
    signal_share: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "6m", anchor: ANCHORS.OCCURRED,
        note: "A deliberate, scoped disclosure the person made about themselves (M2 item 5) — anchored to created_at. Shares themselves expire in about two weeks; six months is runway past that, not a claim the share is still live."},

    // --- wiki (N) ---
    wiki_creation: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Retry records belong to the creating account and can be erased independently of the content."},
    wiki_space: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "The permission and publishing boundary, not personal data about any one person."},
    wiki_space_member: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "Same treatment as capability_grant's own edge — membership is meaningful only while the employment is."},
    wiki_page: {shape: SHAPES.MUTABLE, erasure: ERASURE.PSEUDONYMISE, keep: null, anchor: ANCHORS.NONE,
        note: "Organisational knowledge outlives the person who wrote it (N1 item 5's own point — an unowned page is worse than a missing one, so the row survives; the owner reference is pseudonymised)."},
    wiki_page_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.NONE,
        note: "Not personal data. Same reasoning as course_version: you must be able to show what a runbook said when someone followed it."},
    wiki_review: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Review history stays with the page it approved."},
    wiki_public_request: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "A compliance record of who approved what going public, and when — kept the way audit_event is."},
    wiki_share_link: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "6m", anchor: ANCHORS.OCCURRED,
        note: "Same treatment as signal_share — expires in days/weeks; six months is runway, not a claim it's still live."},
    wiki_acknowledgement: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "\"Exportable for an audit\" (N4 item 5) is the stated purpose — same treatment as audit_event."},
    wiki_page_task_link: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "A structural relation between two organisational objects, not personal data."},

    // --- data governance (L3) ---
    legal_hold: {shape: SHAPES.EDGE, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "The hold record itself is the compliance evidence — it does not erase with the person it names."},
    data_request: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.NONE,
        note: "A DSAR record. Kept regardless of the subject's own erasure — the record that a request was made and how it was handled outlives the request."},
    erasure_run: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "The erasure audit trail — same treatment as audit_event, for the same reason: this is the record of an irreversible action, not personal data about the person it acted on."},

    // --- team chat ---
    chat_conversation: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: "2y", anchor: ANCHORS.NONE,
        note: "The container. Carries no personal data of its own; a DM is titled by the other participant at read time."},
    chat_member: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: null, anchor: ANCHORS.NONE,
        note: "Membership and the read watermark. Erased with the person."},
    chat_message: {shape: SHAPES.MUTABLE, erasure: ERASURE.PSEUDONYMISE, keep: "2y", anchor: ANCHORS.OCCURRED,
        note: "Stays so other people's threads still read; the sender reference resolves to a pseudonymised person. Content is member-readable only (message.read_content is in the CEILING)."},

    // --- security (L4) ---
    session: {shape: SHAPES.MUTABLE, erasure: ERASURE.ERASE, keep: "90d", anchor: ANCHORS.NONE,
        note: "The device list L3's own erasure preview already names as erased outright."},
    security_incident: {shape: SHAPES.MUTABLE, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "A security record, not personal data about the people it names."},
    security_incident_action: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.OCCURRED,
        note: "The incident's timeline — same treatment as audit_event, for the same reason: exportable evidence, not personal data."},

    // --- training (P1 item 8: erasure declared here, not decided in L3's queue) ---
    course_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: "7y", anchor: ANCHORS.NONE,
        note: "Not personal data. You must be able to show what the course said when someone passed it."},
    course_assignment: {shape: SHAPES.EDGE, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "person × course × due × reason. The obligation's tone travels with the assignment."},
    course_progress_event: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.ERASE, keep: "13m", anchor: ANCHORS.OCCURRED,
        note: "Which module you replayed four times has no retention basis. The pass survives via the certificate; the struggle doesn't."},
    course_draft: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "13m", anchor: ANCHORS.OCCURRED,
        note: "Private learner answers are replaced on save and deleted on completion or major reissue."},
    certificate: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.PSEUDONYMISE, keep: "7y", anchor: ANCHORS.EMPLOYMENT_ENDED,
        note: "Statutory compliance evidence outlives employment. A record, not a file — the PDF is rendered from it."},

    // --- surveys (Q1: the anonymity contract is structural) ---
    survey_version: {shape: SHAPES.VERSIONED_POINTER, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Not personal data. The anonymity mode is fixed at publish and can never change afterwards."},
    survey_invitation: {shape: SHAPES.EDGE, erasure: ERASURE.ERASE, keep: "13m", anchor: ANCHORS.OCCURRED,
        note: "That you were asked, and whether you responded — never what you answered. Not written at all in anonymous mode."},
    survey_response_event: {shape: SHAPES.APPEND_ONLY, erasure: ERASURE.RETAIN, keep: null, anchor: ANCHORS.NONE,
        note: "Already anonymous in confidential and anonymous modes — the point, and it means an erasure request cannot damage a result. Attributed responses carry person_id by design."}
});

/**
 * Values that are projected on read and must never become a column. Each is cheap
 * to compute and expensive to be wrong about. Caching one is fine; storing one is not.
 */
const PROJECTED_NEVER_STORED = Object.freeze({
    overlap: "Recomputed from working windows and leave. Stored, it is wrong the moment someone changes a window.",
    leave_balance: "Projected over leave_ledger_entry under the policy version in force.",
    load_signal: "Evaluated nightly, thresholds read from the current signal definition.",
    capacity: "Allocation minus approved leave minus holidays.",
    timesheet_total: "Summed from time entries. The snapshot pins versions, not numbers."
});

exports.SHAPES = SHAPES;
exports.ERASURE = ERASURE;
exports.ANCHORS = ANCHORS;
exports.REGISTER = REGISTER;
exports.PROJECTED_NEVER_STORED = PROJECTED_NEVER_STORED;

/**
 * @param {string} entity The entity name
 * @returns The register entry, or undefined if the entity has not declared one
 */
exports.shapeOf = entity => REGISTER[entity];

/**
 * Guard for the write path. An append-only or effective-dated entity has no update
 * path, and calling one is a coding error rather than a runtime condition.
 * @param {string} entity The entity name
 * @throws If the entity may not be updated in place
 */
exports.assertUpdatable = function(entity) {
    const declared = REGISTER[entity];
    if (!declared) throw new Error(`Entity ${entity} has no row in the A6 register. Declare its shape and erasure behaviour before writing to it.`);
    if (declared.shape == SHAPES.APPEND_ONLY) throw new Error(
        `${entity} is append-only. Insert a new entry instead of updating one.`);
    if (declared.shape == SHAPES.EFFECTIVE_DATED) throw new Error(
        `${entity} is effective-dated. Close the current period and open a new one instead of updating in place.`);
    if (declared.shape == SHAPES.VERSIONED_POINTER) throw new Error(
        `${entity} is versioned. Publish a new version and move the pointer instead of editing.`);
}

/**
 * @param {string} name A value name
 * @returns true if the value must be projected on read rather than stored
 */
exports.isProjectedOnly = name => Object.keys(PROJECTED_NEVER_STORED).includes(name);

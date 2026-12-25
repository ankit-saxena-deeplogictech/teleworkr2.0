/**
 * Q — the survey domain, and the anonymity contract it refuses to break.
 *
 * Q is the riskiest module in the wireframe set: a survey module that reported
 * engagement by name would undo everything M1–M4 refused, while looking
 * helpful. So the anonymity contract is structural rather than procedural (Q1):
 *
 *   - The mode is a property of the survey, fixed at publish, and it cannot
 *     change afterwards — the promise was made to people who have already
 *     answered.
 *   - attributed    the response links to the person and the invitation
 *   - confidential  the invitation is marked responded; responses carry only a
 *                   client-held token — no link back (the honest default)
 *   - anonymous     no invitation rows exist at all; a response count is the
 *                   only progress signal, and nobody can be reminded
 *
 * The results side inherits M3's mechanisms rather than re-deciding them (Q4):
 * a cohort floor enforced at query level except for attributed results read
 * by the owner or authorized HR, filters that would breach it refused
 * with an explanation, distributions and counts rather than averages, free text
 * from attributed surveys readable by the named owner only with every read logged, and no comparison
 * between teams — it does not exist as a feature.
 *
 * Deferred honestly: digest reminders (they ride the A9 catalogue and land
 * with the reminder run), and close-mid-flow handling of partial answers (the
 * survey's stated setting is honoured by the runs module).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

const MODES = Object.freeze(["attributed", "confidential", "anonymous"]);
const QUESTION_TYPES = Object.freeze(["scale", "choice", "text"]);
const COHORT_FLOOR = 5;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RESULTS_AFTER_DAYS = 10;

// The anonymity contract, in the respondent's words, on every screen (Q1 item 4).
const MODE_CONTRACT = Object.freeze({
    attributed: {label: "Attributed", promise:
        "Your name is attached to your answers. HR can see what you answered, linked to you."},
    confidential: {label: "Confidential", promise:
        "Confidential — Participation is recorded separately. Results show only grouped answers and counts of written comments."},
    anonymous: {label: "Anonymous", promise:
        "Anonymous — Participation is not tracked by name. Results show only grouped answers and counts of written comments. You cannot withdraw a submitted response."}
});
const GROUPED_WARNING = "Only the number of written comments appears in results. Avoid identifying details.";
const FREE_TEXT_WARNING = "The survey owner can read your comment. Avoid details that identify you or other people.";

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);
// The respondent API treats closes_on as inclusive. Use the same boundary
// for Q4 even when nobody has manually closed the run.
const _status = v => v?.status == "published" && v.closes_on < _today() ? "closed" : v?.status;
const _uuid = _ => serverutils.generateUUID(false);

// ---------------------------------------------------------------------------
// publishing (Q5) — the event that fixes the anonymity mode
// ---------------------------------------------------------------------------

// Keep draft edits outside the published pointer. Any edit invalidates the
// submitted revision, including edits made from a second browser tab.
const _requirePublisher = (org_id, actor_person_id) =>
    permissions.requireAsync({org_id, actor_person_id, capability: "survey.publish"});

function _draft(row) {
    return {...JSON.parse(row.definition), status: row.status, version: row.version, revision: row.revision,
        checks: JSON.parse(row.checks), audience_count: row.audience_count};
}

async function _currentDraft(request, query=dblayer.getQueryOrThrow) {
    const [row] = await query("SELECT * FROM survey_draft WHERE org_id=? AND survey_code=?",
        [request.org_id, request.survey_code]);
    if (!row || !request.revision || row.revision !== request.revision)
        throw new Error("The draft has changed. Reopen the current draft before continuing.");
    return _draft(row);
}

exports.saveDraftAsync = async function(request) {
    const {org_id, actor_person_id, survey_code, title, mode, sections, audience, opens_on, closes_on,
        results_visible_to = "invited"} = request;
    const definition = {survey_code, title, mode, sections, audience, opens_on, closes_on, results_visible_to};
    _validateSurvey(definition, true);
    return audit.performAsync({org_id, actor_person_id, capability: "survey.publish",
        audit: {action: "survey.draft_saved", object_type: "survey", object_ref: survey_code},
        action: async exec => {
            const [prior] = await exec.getQuery("SELECT revision FROM survey_draft WHERE org_id=? AND survey_code=?",
                [org_id, survey_code]);
            if ((request.revision ?? null) !== (prior?.revision ?? null))
                throw new Error("This survey draft has changed. Open the current draft to edit it.");
            const [last] = await exec.getQuery("SELECT MAX(version) AS latest FROM survey_version WHERE org_id=? AND survey_code=?",
                [org_id, survey_code]);
            const revision = _uuid(), version = (last.latest || 0) + 1;
            await exec.runCmd(`INSERT INTO survey_draft
                (org_id,survey_code,version,revision,status,definition,updated_by,updated_at) VALUES (?,?,?,?,'draft',?,?,?)
                ON CONFLICT (org_id,survey_code) DO UPDATE SET version=excluded.version,revision=excluded.revision,
                    status='draft',definition=excluded.definition,checks='[]',audience_count=NULL,
                    updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
                [org_id, survey_code, version, revision, JSON.stringify(definition), actor_person_id, _now()]);
            return {draft: {...definition, revision, version, status: "draft", checks: [], audience_count: null}};
        }});
};

exports.requestReviewAsync = async function(request) {
    const {org_id, actor_person_id, survey_code} = request;
    await _requirePublisher(org_id, actor_person_id);
    const draft = await _currentDraft(request);
    const survey = _validateSurvey(draft);
    const {checks, people} = await _prePublishChecksAsync(org_id, survey);
    const audience_count = people.length;
    const status = checks.some(c => c.severity == "block") ? "draft" : "in_review";
    if (draft.status == status && draft.audience_count === audience_count && JSON.stringify(draft.checks) == JSON.stringify(checks))
        return {draft, checks, audience_count};
    return audit.performAsync({org_id, actor_person_id, capability: "survey.publish",
        audit: {action: "survey.review_requested", object_type: "survey", object_ref: survey_code,
            detail: {status, audience_count, checks: checks.map(c => c.code)}},
        action: async exec => {
            await _currentDraft(request, exec.getQuery);
            const revision = _uuid();
            await exec.runCmd(`UPDATE survey_draft SET status=?,revision=?,checks=?,audience_count=?,updated_by=?,updated_at=?
                WHERE org_id=? AND survey_code=?`, [status, revision, JSON.stringify(checks), audience_count, actor_person_id,
                _now(), org_id, survey_code]);
            return {draft: {...draft, status, revision, checks, audience_count}, checks, audience_count};
        }});
};

exports.publishReviewedAsync = async function(request) {
    const {org_id, actor_person_id, acknowledge_warnings} = request;
    await _requirePublisher(org_id, actor_person_id);
    const draft = await _currentDraft(request);
    if (draft.status != "in_review") throw new Error("Review this draft before publishing.");
    if (draft.checks.some(c => c.severity == "warn") && acknowledge_warnings !== true)
        throw new Error("Acknowledge the review warnings before publishing.");
    // Accept only the stored definition, never fields supplied at confirmation.
    return _publishAsync({...draft, org_id, actor_person_id}, draft);
};

exports.closeSurveyAsync = async function(request) {
    const {org_id, actor_person_id, survey_code, version} = request;
    return audit.performAsync({org_id, actor_person_id, capability: "survey.publish",
        audit: {action: "survey.closed", object_type: "survey", object_ref: survey_code, detail: {version}},
        action: async exec => {
            const current = await _pointerVersionAsync(org_id, survey_code, exec.getQuery);
            if (!current || current.status != "published" || current.version !== Number(version))
                throw new Error("Only the current published version can be closed.");
            await exec.runCmd("UPDATE survey_version SET status='closed' WHERE survey_version_id=?", [current.survey_version_id]);
            return {survey_code, version: current.version, status: "closed"};
        }});
};

exports.saveTemplateAsync = async function(request) {
    const {org_id, actor_person_id, question} = request;
    const name = typeof request.name == "string" ? request.name.trim() : "";
    if (!name) throw new Error("Name this question template.");
    _validateQuestion(question, false);
    return audit.performAsync({org_id, actor_person_id, capability: "survey.publish",
        audit: {action: "survey.template_saved", object_type: "survey_question_template", object_ref: name},
        action: async exec => {
            if ((await exec.getQuery("SELECT 1 FROM survey_question_template WHERE org_id=? AND name=?", [org_id, name])).length)
                throw new Error("A template with that name already exists.");
            await exec.runCmd("INSERT INTO survey_question_template (org_id,name,question,created_by,created_at) VALUES (?,?,?,?,?)",
                [org_id, name, JSON.stringify(question), actor_person_id, _now()]);
            return {template: {name, question}};
        }});
};

/**
 * Publishes a survey version, resolves its audience into invitations (never in
 * anonymous mode) and moves the pointer. The pre-publish checks run first and
 * are returned alongside — a cohort below the floor is warned, a free-text
 * question in a small cohort is warned, and a question that asks a respondent
 * to identify another named person blocks the publish outright (Q5): that needs
 * a grievance process, not a form.
 *
 * @param {object} request {org_id, actor_person_id, survey_code, title, mode,
 *      sections, audience, opens_on, closes_on, results_visible_to}
 * @returns {object} {survey_version_id, version, invited, warnings}
 */
exports.publishSurveyAsync = request => _publishAsync(request);

async function _publishAsync(request, reviewed) {
    const survey = _validateSurvey(request);
    const {checks, people} = await _prePublishChecksAsync(request.org_id, survey);
    if (reviewed && (reviewed.audience_count !== people.length || JSON.stringify(reviewed.checks) != JSON.stringify(checks)))
        throw new Error("The audience or risks have changed. Review the draft again.");
    const blocking = checks.filter(check => check.severity == "block");
    if (blocking.length) throw Object.assign(new Error(
        `The survey cannot be published: ${blocking.map(c => c.message).join(" ")}`),
        {warnings: checks});
    const warnings = checks.filter(check => check.severity == "warn");

    // Resolved outside the transaction: a publish is a point-in-time event, and
    // the invitation set is captured as it stood at the decision.
    const invitedPeople = survey.mode == "anonymous" ? [] : people;

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "survey.publish",
        audit: {action: "survey.published", object_type: "survey",
            object_ref: request.survey_code,
            detail: {title: survey.title, mode: survey.mode, questions: survey.questionCount,
                invited: invitedPeople.length, warnings: warnings.map(w => w.code)}},

        action: async exec => {
            const current = await _pointerVersionAsync(request.org_id, request.survey_code, exec.getQuery);
            if (reviewed) {
                await _currentDraft(request, exec.getQuery);
                if (_status(current) == "published") throw new Error("Close the current run before publishing a new version.");
            }
            const versions = await exec.getQuery(
                "SELECT MAX(version) AS max FROM survey_version WHERE org_id=? AND survey_code=?",
                [request.org_id, request.survey_code]);
            const versionNumber = (versions[0].max || 0) + 1;
            if (reviewed && reviewed.version !== versionNumber) throw new Error("The current survey changed. Save and review the draft again.");

            const version = {survey_version_id: _uuid(), org_id: request.org_id,
                survey_code: request.survey_code, version: versionNumber, status: "published",
                title: survey.title, mode: survey.mode, sections: JSON.stringify(survey.sections),
                audience: JSON.stringify(survey.audience), opens_on: survey.opens_on,
                closes_on: survey.closes_on, owner_person_id: request.actor_person_id,
                results_visible_to: request.results_visible_to || "invited",
                owner_response: null, published_at: _now(), published_by: request.actor_person_id,
                results_published_at: null, withdrawn_at: null, withdrawn_reason: null,
                created_at: _now(), created_by: request.actor_person_id};
            await exec.runCmd(`INSERT INTO survey_version (survey_version_id, org_id, survey_code,
                    version, status, title, mode, sections, audience, opens_on, closes_on,
                    owner_person_id, results_visible_to, owner_response, published_at, published_by,
                    results_published_at, withdrawn_at, withdrawn_reason, created_at, created_by, audience_count)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [version.survey_version_id, version.org_id, version.survey_code, version.version,
                    version.status, version.title, version.mode, version.sections, version.audience,
                    version.opens_on, version.closes_on, version.owner_person_id,
                    version.results_visible_to, version.owner_response, version.published_at,
                    version.published_by, version.results_published_at, version.withdrawn_at,
                    version.withdrawn_reason, version.created_at, version.created_by, people.length]);
            if (current) await exec.runCmd(
                "UPDATE survey_version SET status='closed' WHERE survey_version_id=? AND status='published'",
                [current.survey_version_id]);
            await exec.runCmd(
                `INSERT INTO survey_pointer (org_id, survey_code, survey_version_id, updated_at)
                    VALUES (?,?,?,?)
                    ON CONFLICT (org_id, survey_code) DO UPDATE SET survey_version_id=excluded.survey_version_id,
                        updated_at=excluded.updated_at`,
                [request.org_id, request.survey_code, version.survey_version_id, _now()]);

            for (const person of invitedPeople)
                await exec.runCmd(`INSERT INTO survey_invitation (invitation_id, org_id, person_id,
                        survey_code, survey_version_id, status, responded_at)
                        VALUES (?,?,?,?,?,?,?)`,
                    [_uuid(), request.org_id, person.person_id, request.survey_code,
                        version.survey_version_id, "invited", null]);

            if (reviewed) await exec.runCmd("DELETE FROM survey_draft WHERE org_id=? AND survey_code=? AND revision=?",
                [request.org_id, request.survey_code, reviewed.revision]);
            return {survey_version_id: version.survey_version_id, version: versionNumber,
                invited: invitedPeople.length, warnings};
        }});
}

// A follow-up on an earlier publication must never affect a newer run.
async function _verifyTarget(exec, request, version) {
    const current = await _pointerVersionAsync(request.org_id, request.survey_code, exec.getQuery);
    if (current?.survey_version_id != version.survey_version_id || current.status != version.status ||
            current.closes_on != version.closes_on ||
            (request.version !== undefined && Number(request.version) !== current.version))
        throw new Error("The survey has changed. Refresh the list and try again.");
}

/**
 * Extends the close date — the ONLY field that may change after publish, and
 * the extension is announced rather than silent (Q5).
 */
exports.extendCloseAsync = async function(request) {
    const version = await _pointerVersionAsync(request.org_id, request.survey_code);
    if (version?.status != "published") throw new Error(`No published survey ${request.survey_code}.`);
    _assertISODate(request.new_closes_on, "new_closes_on");
    if (request.new_closes_on <= version.closes_on) throw new Error(
        "The close date may only be extended, never brought forward.");
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "survey.publish",
        audit: {action: "survey.close_extended", object_type: "survey",
            object_ref: request.survey_code,
            detail: {closes_on: request.new_closes_on, from: version.closes_on}},
        action: async exec => {
            await _verifyTarget(exec, request, version);
            if (_status(version) != "published") throw new Error("A closed survey cannot be reopened.");
            await exec.runCmd("UPDATE survey_version SET closes_on=? WHERE survey_version_id=?",
                [request.new_closes_on, version.survey_version_id]);
            return {survey_code: request.survey_code, closes_on: request.new_closes_on};
        }});
}

/**
 * Withdraws a survey: responses are destroyed, respondents are told (the audit
 * entry and the withdrawn record are how), and the withdrawal itself is logged
 * (Q5).
 */
exports.withdrawSurveyAsync = async function(request) {
    const version = await _pointerVersionAsync(request.org_id, request.survey_code);
    if (!version || version.status == "withdrawn") throw new Error(`No live survey ${request.survey_code}.`);
    if (!request.reason) throw new Error("A withdrawal needs a reason. It is announced, not silent.");
    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "survey.publish", reason: request.reason,
        audit: {action: "survey.withdrawn", object_type: "survey",
            object_ref: request.survey_code, detail: {reason: request.reason}},
        action: async exec => {
            await _verifyTarget(exec, request, version);
            await exec.runCmd(
                "DELETE FROM survey_response_event WHERE org_id=? AND survey_version_id=?",
                [request.org_id, version.survey_version_id]);
            await exec.runCmd(
                "DELETE FROM survey_invitation WHERE org_id=? AND survey_version_id=?",
                [request.org_id, version.survey_version_id]);
            await exec.runCmd(
                "UPDATE survey_version SET status='withdrawn', withdrawn_at=?, withdrawn_reason=? WHERE survey_version_id=?",
                [_now(), request.reason, version.survey_version_id]);
            return {survey_code: request.survey_code, withdrawn: true};
        }});
}

/**
 * The management list (Q5) — every survey the org has published, current
 * version only, with the counts an owner needs to decide what to do next.
 * Read-gated the same way `training.js`'s `trackingAsync` gates P6: a caller
 * with no `survey.publish` grant is refused rather than shown an empty list.
 *
 * Returns the mode contract and cohort floor alongside the rows so the
 * builder's copy stays server-authored — the respondent side never hardcodes
 * this text either (it reads `mode_contract.label`, `footer`, etc. off the
 * API response), and the builder should not be the exception.
 *
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @returns {object} {surveys: [...], mode_contracts, cohort_floor}
 */
exports.manageListAsync = async function(org_id, actor_person_id) {
    await _requirePublisher(org_id, actor_person_id);
    const drafts = (await dblayer.getQueryOrThrow(
        "SELECT * FROM survey_draft WHERE org_id=? ORDER BY updated_at DESC, survey_code", [org_id])).map(_draft);
    const templates = (await dblayer.getQueryOrThrow(
        "SELECT name,question FROM survey_question_template WHERE org_id=? ORDER BY name", [org_id]))
        .map(row => ({name: row.name, question: JSON.parse(row.question)}));
    const versions = (await dblayer.getQueryOrThrow(
        `SELECT survey_code,version,title,mode,sections,audience,opens_on,closes_on,results_visible_to,status
            FROM survey_version WHERE org_id=? AND published_at IS NOT NULL ORDER BY survey_code, version DESC`, [org_id]))
        .map(row => ({...row, sections: _json(row.sections), audience: _json(row.audience)}));
    const current = await dblayer.getQueryOrThrow(
        `SELECT v.* FROM survey_pointer p JOIN survey_version v ON v.survey_version_id = p.survey_version_id
            WHERE p.org_id=? ORDER BY v.published_at DESC`, [org_id]);

    const viewer = await _resultsViewerAsync(org_id, actor_person_id);
    const surveys = [];
    for (const version of current) {
        const responded = await _respondedCountAsync(org_id, version);
        const invited = await _invitedCountAsync(org_id, version);
        const can_view_results = await _canViewResultsAsync(org_id, actor_person_id, version, viewer);
        const policy = _resultPolicy(version, actor_person_id, viewer);
        surveys.push({survey_code: version.survey_code, version: version.version, title: version.title,
            mode: version.mode, status: _status(version), opens_on: version.opens_on,
            closes_on: version.closes_on, owner_person_id: version.owner_person_id,
            is_owner: version.owner_person_id == actor_person_id, invited,
            owner_response: can_view_results && _floorMet(version, responded, policy) ? version.owner_response : null,
            ..._resultProgress(version, can_view_results ? responded : null, policy),
            results_visible_to: version.results_visible_to, can_view_results,
            published_at: version.published_at, withdrawn_reason: version.withdrawn_reason || null});
    }
    return {surveys, drafts, templates, versions, mode_contracts: MODE_CONTRACT, cohort_floor: COHORT_FLOOR};
}

// ---------------------------------------------------------------------------
// the respondent side (Q2 list, Q3 questionnaire)
// ---------------------------------------------------------------------------

/**
 * The list, and the brief (Q2). The brief answers the four questions people
 * actually have before starting one — who sees it, how long, is it optional,
 * what happens next. The anonymity mode is stated in the list, not only inside
 * the survey.
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @param {object} tokens Client-held respondent tokens keyed by survey_code,
 *      so confidential/anonymous progress can be reported without a server link
 * @returns {object} {open: [...], closed: [...]}
 */
exports.listForPersonAsync = async function(org_id, person_id, tokens={}) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT v.* FROM survey_pointer p JOIN survey_version v ON v.survey_version_id = p.survey_version_id
            WHERE p.org_id=? AND v.status IN ('published','closed','results_published','withdrawn')
            ORDER BY v.published_at DESC`, [org_id]);
    const today = _today();
    const open = [], closed = [];
    const viewer = await _resultsViewerAsync(org_id, person_id);
    for (const version of rows) {
        if (version.status == "published" && version.opens_on > today) continue;
        const matches = await _personMatchesAsync(org_id, person_id, _json(version.audience));
        const invitation = await _invitationForAsync(org_id, person_id, version);
        // Withdrawal deletes invitation rows, but the notice still belongs on the closed list.
        if (version.mode == "anonymous" || version.status == "withdrawn" ? !matches : !invitation) continue;

        const token = Object.hasOwn(tokens, version.survey_code) ? tokens[version.survey_code] : null;
        const {progress} = await _responseStateAsync(org_id, person_id, version, token, invitation);
        const card = {survey_code: version.survey_code, title: version.title,
            version: version.version, mode: version.mode, mode_contract: MODE_CONTRACT[version.mode],
            opens_on: version.opens_on, closes_on: version.closes_on,
            questions: version.sections ? _questionCount(_json(version.sections)) : 0,
            minutes: version.sections ? Math.ceil(_questionCount(_json(version.sections)) * 0.5) : 0,
            progress, brief: _brief(version), ..._resultsPromise(version),
            results_visible_to: version.results_visible_to,
            can_view_results: await _canViewResultsAsync(org_id, person_id, version, viewer),
            status: _status(version), results_published_at: version.results_published_at};

        const isOpen = version.status == "published" && version.opens_on <= today && version.closes_on >= today;
        (isOpen ? open : closed).push(card);
    }
    return {open, closed};
}

/**
 * The questionnaire (Q3). The anonymity mode is restated in the footer of every
 * page — that is the thing a person is deciding to trust with each answer, not
 * once at the start. Required questions exist only when the survey is
 * attributed and operational.
 *
 * @returns {object} {survey, sections, progress, footer, required_remaining}
 */
exports.surveyForPersonAsync = async function(org_id, person_id, survey_code, token=null) {
    const version = await _pointerVersionAsync(org_id, survey_code);
    if (!version || version.status != "published") throw new Error(
        `Survey ${survey_code} is not open.`);
    const today = _today();
    if (version.opens_on > today) throw new Error(`Survey ${survey_code} opens on ${version.opens_on}.`);
    if (version.closes_on < today) throw new Error(`Survey ${survey_code} closed on ${version.closes_on}.`);
    const invitation = await _assertAskedAsync(org_id, person_id, version);

    const sections = _json(version.sections).map(section => ({
        id: section.id, title: section.title,
        questions: section.questions.map(question => ({
            id: question.id, text: question.text, type: question.type,
            options: question.options || null, required: Boolean(question.required),
            free_text: Boolean(question.free_text)}))}));
    const {progress, answers} = await _responseStateAsync(org_id, person_id, version, token, invitation);
    const required = _requiredQuestions(sections);
    const requiredRemaining = required.filter(q => !progress.answered.includes(q.id)).length;

    return {survey: {survey_code: version.survey_code, title: version.title,
            mode: version.mode, closes_on: version.closes_on, version: version.version},
        sections, progress, answers, required_remaining: requiredRemaining, ..._resultsPromise(version),
        footer: MODE_CONTRACT[version.mode].promise,
        free_text_warning: version.mode == "attributed" ? FREE_TEXT_WARNING : GROUPED_WARNING,
        note: version.mode == "anonymous" ? "Nobody can be reminded, and the response rate is the only progress signal." : null};
}

/**
 * Saves one answer — save as you go (Q3 item 2). Skipping is a first-class
 * answer, recorded distinctly from not reaching the question. A question may be
 * required only when the survey is attributed; a required question cannot be
 * skipped. Idempotent on client_event_id.
 *
 * @returns The stored response event
 */
exports.saveAnswerAsync = async function(org_id, person_id, request) {
    const {survey_code, token, question_id, skipped, cleared, client_event_id} = request;
    let {value} = request;
    const version = await _pointerVersionAsync(org_id, survey_code);
    if (!version || version.status != "published") throw new Error(`Survey ${survey_code} is not open.`);
    _assertOpen(version);
    await _assertAskedAsync(org_id, person_id, version);

    const question = _questionOf(version, question_id);
    if (skipped && cleared) throw new Error("Choose either skip or clear.");
    if (skipped && question.required) throw new Error("This question is required.");
    if (!skipped && !cleared) {
        // HTML radio values arrive as strings in JSON requests.
        if (question.type == "scale" && typeof value == "string" && /^-?\d+$/.test(value)) value = Number(value);
        _validateValue(question, value);
    }
    return _writeResponseAsync(org_id, person_id, version, request, async (exec, progress) => {
        if (progress.submitted && cleared && question.required)
            throw new Error("A submitted response needs an answer to this required question.");
        return _insertResponseViaAsync(exec, org_id, person_id, version, {
            kind: cleared ? "cleared" : skipped ? "skipped" : "answer", section_id: null, question_id,
            value: skipped || cleared ? null : value, client_event_id, respondent_token: token});
    });
};

/**
 * Submits. Every required question must be answered — the count of what is
 * missing is named, never a bare refusal. After submission, editability follows
 * from the mode and is stated: attributed answers may change until close;
 * confidential and anonymous answers cannot, because there is no link back,
 * which is the whole guarantee (Q3 item 5).
 *
 * @returns {object} {submitted, results_publish_on, editable}
 */
exports.submitSurveyAsync = async function(org_id, person_id, request) {
    const {survey_code, token} = request;
    const version = await _pointerVersionAsync(org_id, survey_code);
    if (!version || version.status != "published") throw new Error(`Survey ${survey_code} is not open.`);
    _assertOpen(version);
    await _assertAskedAsync(org_id, person_id, version);
    return _writeResponseAsync(org_id, person_id, version, request, async (exec, progress, invitation) => {
        if (progress.submitted) throw new Error("This survey has already been submitted.");
        const missing = _requiredQuestions(_json(version.sections)).filter(q => !progress.answered.includes(q.id));
        if (missing.length) throw new Error(
            `${missing.length} required question${missing.length == 1 ? "" : "s"} unanswered. Answer them before submitting.`);
        await _insertResponseViaAsync(exec, org_id, person_id, version, {
            kind: "submitted", section_id: null, question_id: null, value: null,
            client_event_id: null, respondent_token: token});
        if (invitation) await exec.runCmd(
            "UPDATE survey_invitation SET status='responded', responded_at=? WHERE invitation_id=?",
            [_now(), invitation.invitation_id]);
        return {submitted: true, ..._resultsPromise(version), editable: version.mode == "attributed"};
    });
};

// ---------------------------------------------------------------------------
// the results side (Q4) — aggregate by construction
// ---------------------------------------------------------------------------

/** Historical runs have their own visibility policy. Never substitute the
 * audience, title or permission of the current survey pointer. */
exports.resultsListAsync = async function(org_id, person_id, code=null) {
    const viewer = await _resultsViewerAsync(org_id, person_id);
    if (!viewer.active) return [];
    const versions = await dblayer.getQueryOrThrow(
        `SELECT survey_version_id, survey_code, version, title, mode, status, owner_person_id,
            opens_on, closes_on, results_visible_to, results_published_at, audience, audience_count
            FROM survey_version WHERE org_id=? AND published_at IS NOT NULL
            AND (status IN ('closed','results_published') OR (status='published' AND opens_on<=?))
            AND (? IS NULL OR survey_code=?)
            AND (owner_person_id=? OR ((?=1 OR status='results_published') AND results_visible_to='invited'))
            ORDER BY closes_on DESC, published_at DESC, version DESC`, [org_id, _today(), code, code, person_id, Number(viewer.hr)]);
    const visible = [];
    for (const run of versions) {
        if (!await _canViewResultsAsync(org_id, person_id, run, viewer)) continue;
        const {survey_code, version, title, mode, closes_on, results_published_at, results_visible_to} = run;
        const policy = _resultPolicy(run, person_id, viewer);
        const progress = policy.monitor && !code ?
            _resultProgress(run, await _respondedCountAsync(org_id, run), policy) : {};
        visible.push({survey_code, version, title, mode, closes_on, results_published_at, results_visible_to,
            status: _status(run), is_owner: person_id == run.owner_person_id, can_view_results: true, ...progress});
    }
    return visible;
};

/** Open runs are aggregate previews. Comments are only released on close. */
exports.resultsAsync = async function(request) {
    const version = request.version === undefined ? await _pointerVersionAsync(request.org_id, request.survey_code) :
        (await dblayer.getQueryOrThrow(
            "SELECT * FROM survey_version WHERE org_id=? AND survey_code=? AND version=? AND published_at IS NOT NULL",
            [request.org_id, request.survey_code, Number(request.version)]))[0];
    const viewer = await _resultsViewerAsync(request.org_id, request.actor_person_id);
    if (!version || !await _canViewResultsAsync(request.org_id, request.actor_person_id, version, viewer))
        throw new Error("These results are not available to you.");

    const policy = _resultPolicy(version, request.actor_person_id, viewer);
    const survey = {survey_code: version.survey_code, title: version.title, version: version.version,
        mode: version.mode, closes_on: version.closes_on, status: _status(version),
        results_published_at: version.results_published_at};
    const live = survey.status == "published";
    const {responded, events} = await _submittedSnapshotAsync(request.org_id, version, policy);
    if (!_floorMet(version, responded, policy)) {
        const restricted = {floor_met: false, floor: policy.floor, survey};
        if (!policy.monitor) throw Object.assign(
            new Error(`Results are hidden below the floor of ${policy.floor} respondents.`), restricted);
        const {participation, has_submissions} = _resultProgress(version, responded, policy);
        return {...restricted, participation, has_submissions};
    }
    // Only confidential invitations form a fixed set with immutable final answers.
    const groupedPreview = live && (version.mode == "anonymous" ||
        (version.mode == "confidential" && responded !== version.audience_count));
    const distributions = _distributions(_json(version.sections), events, groupedPreview, policy.floor);

    let freeText = null;
    if (!live && version.mode == "attributed" && version.owner_person_id == request.actor_person_id) {
        const permitted = new Set(distributions.filter(q => q.text_only && !q.suppressed).map(q => q.question_id));
        freeText = events.filter(e => permitted.has(e.question_id))
            .map(e => ({question_id: e.question_id, value: _json(e.value)}));
        await audit.writeAsync({org_id: request.org_id, action: "survey.free_text_read",
            object_type: "survey", object_ref: request.survey_code,
            actor_person_id: request.actor_person_id,
            detail: {count: freeText.length}});    // owner-only, logged every time (Q4 item 4)
    }

    const invitations = await _invitedCountAsync(request.org_id, version);
    const runs = (await exports.resultsListAsync(request.org_id, request.actor_person_id, request.survey_code)).length;

    return {survey, grouped_preview: groupedPreview,
        owner_response: version.owner_response || null,
        owner_response_missing: version.status == "results_published" && !version.owner_response,
        distributions, free_text: freeText, floor_met: true,
        response_rate: {invited: invitations, responded,
            rate: invitations && responded <= invitations ? Math.round(responded / invitations * 100) : null},
        runs};
};

/**
 * Publishes the results (Q5 item 3, Q4 item 6). The owner writes a short
 * response BEFORE results publish — publishing without one is possible and is
 * flagged here as the most reliable way to reduce the next response rate.
 *
 * @param {object} request {org_id, actor_person_id, survey_code, owner_response}
 * @returns {object} {results_published, owner_response_missing}
 */
exports.publishResultsAsync = async function(request) {
    const version = await _pointerVersionAsync(request.org_id, request.survey_code);
    if (_status(version) != "closed") throw new Error("Close the current survey before publishing results.");
    if (version.owner_person_id != request.actor_person_id) throw new Error("Only the survey owner may publish results.");

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "survey.publish",
        audit: {action: "survey.results_published", object_type: "survey",
            object_ref: request.survey_code, detail: {}},

        action: async exec => {
            await _verifyTarget(exec, request, version);
            const ownerResponse = (request.owner_response || "").trim();
            if (ownerResponse) await exec.runCmd(
                "UPDATE survey_version SET owner_response=? WHERE survey_version_id=?",
                [ownerResponse, version.survey_version_id]);
            await exec.runCmd(
                "UPDATE survey_version SET status='results_published', results_published_at=? WHERE survey_version_id=?",
                [_now(), version.survey_version_id]);
            return {results_published: true,
                owner_response_missing: !ownerResponse && !version.owner_response};
        }});
};

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

const _text = value => typeof value == "string" && Boolean(value.trim());

function _validateQuestion(question, draft) {
    if (!QUESTION_TYPES.includes(question?.type)) throw new Error("Choose a question type.");
    if (typeof question.text != "string" || (!draft && !_text(question.text))) throw new Error("Enter the question text.");
    if (question.required !== undefined && typeof question.required != "boolean") throw new Error("Invalid required setting.");
    if (question.type == "text") {question.free_text = true; return;}
    if (!Array.isArray(question.options) || (!draft && question.options.length < 2))
        throw new Error("Each choice or scale needs at least two options.");
    const keys = new Set(), labels = new Set();
    for (const option of question.options) {
        const scale = question.type == "scale";
        const key = scale ? option?.value : option?.code;
        const label = scale ? (option?.label ?? String(key)) : (option?.text ?? option?.label);
        if (scale ? !Number.isInteger(key) : !_text(key)) throw new Error("Check the question's option values.");
        if (typeof label != "string" || (!draft && !_text(label))) throw new Error("Enter the option labels.");
        const normal = label.trim().toLowerCase();
        if (!draft && (keys.has(key) || labels.has(normal))) throw new Error("Question options must be distinct.");
        keys.add(key); labels.add(normal);
    }
}

function _validateSurvey(request, draft=false) {
    if (!_text(request?.title)) throw new Error("A survey needs a title.");
    if (!_text(request.survey_code) || !/^[a-z0-9-]{2,64}$/.test(request.survey_code)) throw new Error(
        "Use lowercase letters, digits and dashes for the survey code (2-64 characters).");
    if (!MODES.includes(request.mode)) throw new Error("Choose how responses are identified.");
    if (!["invited", "owner"].includes(request.results_visible_to ?? "invited")) throw new Error("Choose who can see the results.");
    const sections = request.sections;
    if (!Array.isArray(sections) || (!draft && !sections.length)) throw new Error("Add at least one section.");
    const ids = new Set(), sectionIds = new Set();
    for (const section of sections) {
        if (!_text(section?.id) || sectionIds.has(section.id) || typeof section.title != "string" || (!draft && !_text(section.title)))
            throw new Error("Each section needs a unique ID and a title.");
        sectionIds.add(section.id);
        if (!Array.isArray(section.questions) || (!draft && !section.questions.length))
            throw new Error("Each section needs at least one question.");
        for (const question of section.questions) {
            if (!_text(question?.id) || ids.has(question.id)) throw new Error("Each question needs a unique ID.");
            ids.add(question.id);
            _validateQuestion(question, draft);
            if (!draft && request.mode != "attributed" && question.required)
                throw new Error("Only attributed surveys can require answers.");
        }
    }
    for (const key of ["opens_on", "closes_on"]) if (!draft || request[key]) _assertISODate(request[key], key);
    if (!draft && request.closes_on <= request.opens_on) throw new Error("The survey must close after it opens.");
    if (!draft && request.closes_on < _today()) throw new Error("Choose a closing date that has not passed.");
    const {audience} = request;
    if (!audience || typeof audience != "object" || Array.isArray(audience)) throw new Error("Choose an audience.");
    for (const [key, value] of Object.entries(audience)) {
        if (key == "include_contractors" && typeof value == "boolean") continue;
        if (!["jurisdictions","roles","contract_types"].includes(key) || !Array.isArray(value) || !value.every(_text))
            throw new Error("Check the selected audience filters.");
    }
    return {...request, questionCount: ids.size};
}

// Check the effective cohort at review and again immediately before publishing.
async function _prePublishChecksAsync(org_id, survey) {
    const checks = [];
    const questions = survey.sections.flatMap(section => section.questions);
    const asksForName = /\b(?:which of your|who (?:is|was|should|would|did|has)|(?:name|identify|nominate|list|select)\b.{0,36}\b(?:people|person|employee|manager|colleagues?|co-?workers?|teammates?|team members?|individuals?)|(?:colleague|manager|employee|person|co-?worker|teammate)(?:'s|’s)? (?:name|email|id))\b/i;
    // Prompts can also appear in the choice text or scale labels. Check the
    // supported interface languages before review and again before publishing.
    const identifiesPerson = text => asksForName.test(text) ||
        /\b(?:which (?:employee|manager|colleague|team ?mate|team member|co-?worker|person)|who (?:helped|supported|led|made|deserves)|whom (?:did|do|would|should))\b/i.test(text) ||
        /(?:सहकर्मी|कर्मचारी|प्रबंधक|मैनेजर|सदस्य)\s+(?:का|की|के)\s+(?:नाम|ईमेल|आईडी)|किस(?:ने| (?:सहकर्मी|कर्मचारी|सदस्य))\s+(?:आपकी|मदद|सहायता)/u.test(text) ||
        /(?:同僚|上司|社員|担当者|メンバー)の(?:氏名|名前|メールアドレス|社員番号)|(?:誰|だれ)を(?:推薦|指名)|(?:誰|だれ)が(?:あなたを)?助け/u.test(text);
    for (const question of questions) {
        const options = question.type == "text" ? [] : question.options.flatMap(o => [o.text, o.label]);
        if ([question.text, ...options].some(t => typeof t == "string" && identifiesPerson(t)))
            checks.push({severity: "block", code: "names_people",
                message: `Remove the request to identify another person in “${question.text}”.`});
    }
    const people = await _resolveAudienceAsync(org_id, survey.audience);
    if (!people.length) checks.push({severity: "block", code: "empty_audience",
        message: "No active employees match this audience. Adjust the audience before publishing."});
    else if (people.length < COHORT_FLOOR && survey.mode != "attributed")
        checks.push({severity: "warn", code: "cohort_below_floor",
            message: `Only ${people.length} people match. Include at least ${COHORT_FLOOR} people to make results possible.`});
    if (questions.some(q => q.type == "text" || q.free_text)) checks.push({severity: "warn",
        code: people.length <= 8 ? "free_text_small_cohort" : "free_text",
        message: survey.mode == "attributed" ? FREE_TEXT_WARNING : GROUPED_WARNING});
    return {checks, people};
}

async function _resolveAudienceAsync(org_id, audience) {
    const roster = await spine.rosterAsOfAsync(org_id);
    const invited = [];
    for (const person of roster) {
        const employment = await spine.employmentAsOfAsync(org_id, person.person_id);
        if (!employment) continue;
        const roles = new Set((await permissions.activeGrantsAsync(org_id, person.person_id))
            .map(grant => grant.source_role).filter(Boolean));
        if (_matchesAudience(employment, roles, audience)) invited.push(person);
    }
    return invited;
}

function _matchesAudience(employment, roles, audience) {
    if (!employment || !["active", "probation", "notice"].includes(employment.status)) return false;
    if (audience.jurisdictions?.length && !audience.jurisdictions.includes(employment.jurisdiction)) return false;
    if (audience.contract_types?.length && !audience.contract_types.includes(employment.contract_type)) return false;
    if (!audience.include_contractors && employment.contract_type != "employee") return false;
    if (audience.roles?.length && !audience.roles.some(role => roles.has(role))) return false;
    return true;
}

async function _personMatchesAsync(org_id, person_id, audience) {
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    const roles = new Set((await permissions.activeGrantsAsync(org_id, person_id))
        .map(grant => grant.source_role).filter(Boolean));
    return _matchesAudience(employment, roles, audience);
}

async function _assertAskedAsync(org_id, person_id, version) {
    // Only anonymous surveys resolve the audience at response time. The other
    // modes capture their invitations at publication.
    if (version.mode == "anonymous") {
        if (await _personMatchesAsync(org_id, person_id, _json(version.audience))) return null;
    } else {
        const invitation = await _invitationForAsync(org_id, person_id, version);
        if (invitation) return invitation;
    }
    throw new Error("This survey was not addressed to you.");
}

async function _invitationForAsync(org_id, person_id, version) {
    return await _invitationForViaAsync(null, org_id, person_id, version);
}

async function _invitationForViaAsync(exec, org_id, person_id, version) {
    const sql = `SELECT * FROM survey_invitation WHERE org_id=? AND person_id=? AND survey_version_id=?
        ORDER BY invitation_id ASC LIMIT 1`;
    const rows = exec ? await exec.getQuery(sql, [org_id, person_id, version.survey_version_id]) :
        await dblayer.getQueryOrThrow(sql, [org_id, person_id, version.survey_version_id]);
    return rows.length ? rows[0] : null;
}

// Project the latest event per question. Several edits can share one second,
// so use the append order to break ties. Never put answer values in list cards.
async function _responseStateAsync(org_id, person_id, version, token, invitation, query=dblayer.getQueryOrThrow) {
    const attributed = version.mode == "attributed";
    const key = attributed ? person_id : token;
    const events = typeof key != "string" || !key ? [] : await query(
        `SELECT kind, question_id, value FROM survey_response_event WHERE org_id=? AND survey_version_id=?
            AND ${attributed ? "person_id" : "respondent_token"}=? ORDER BY rowid`,
        [org_id, version.survey_version_id, key]);
    let submitted = invitation?.status == "responded";
    const latest = new Map();
    for (const event of events) {
        if (event.kind == "submitted") submitted = true;
        else latest.set(event.question_id, event);
    }
    const answered = [], skipped = [], values = [];
    for (const [id, event] of latest) {
        if (event.kind == "answer") {
            answered.push(id);
            if (attributed || !submitted) values.push([id, _json(event.value)]);
        } else if (event.kind == "skipped") skipped.push(id);
    }
    return {answers: Object.fromEntries(values), progress: {answered, skipped, answered_count: answered.length,
        completed_count: answered.length + skipped.length, question_total: _questionCount(_json(version.sections)), submitted}};
}

// Check the publication pointer, finality and required answers inside the
// response transaction so an overlapping save and submit cannot bypass them.
async function _writeResponseAsync(org_id, person_id, version, request, write) {
    const {token, survey_version} = request;
    if (version.mode != "attributed" && (typeof token != "string" || !token.trim()))
        throw new Error("Use the browser that holds your survey resume token.");
    return dblayer.runInTransactionAsync(async exec => {
        const current = await _pointerVersionAsync(org_id, version.survey_code, exec.getQuery);
        if (current?.survey_version_id != version.survey_version_id || current.status != "published" ||
                (survey_version !== undefined && Number(survey_version) !== current.version))
            throw new Error("The survey has changed. Reopen it before answering.");
        _assertOpen(current);
        const invitation = version.mode == "anonymous" ? null : await _invitationForViaAsync(exec, org_id, person_id, version);
        if (!invitation && version.mode != "anonymous") throw new Error("This survey was not addressed to you.");
        const {progress} = await _responseStateAsync(org_id, person_id, version, token, invitation, exec.getQuery);
        if (progress.submitted && version.mode != "attributed") throw new Error("This survey has already been submitted.");
        return write(exec, progress, invitation);
    });
}

// Apply only after the run's visibility check. A published invitation never
// confers the owner's small-cohort access, even for attributed surveys.
function _resultPolicy(version, person_id, viewer) {
    const monitor = version.owner_person_id == person_id || (viewer.hr && version.results_visible_to == "invited");
    return {monitor, floor: monitor && version.mode == "attributed" ? 0 : COHORT_FLOOR};
}

const _floorMet = (version, responded, {floor}) => responded >= floor &&
    (version.audience_count == null || version.audience_count >= floor);

function _resultProgress(version, responded, policy) {
    if (responded == null || !policy.monitor) return {has_submissions: null, responded: null};
    if (_floorMet(version, responded, policy)) return {has_submissions: responded > 0, responded};
    const audience_too_small = version.audience_count != null && version.audience_count < policy.floor;
    // In a tiny anonymous audience even a single receipt may identify a participant.
    const hide = audience_too_small && version.mode == "anonymous";
    return {has_submissions: version.mode == "anonymous" ? null : responded > 0, responded: null,
        participation: {required: policy.floor, audience_too_small, responded: hide ? null : responded,
            remaining: hide ? null : Math.max(0, policy.floor - responded)}};
}

// Invitations can expire or be erased independently of answers. Only older
// non-anonymous runs need to fall back to counting their invitation rows.
async function _invitedCountAsync(org_id, version) {
    if (version.audience_count != null || version.mode == "anonymous") return version.audience_count;
    const [row] = await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM survey_invitation WHERE org_id=? AND survey_code=? AND survey_version_id=?",
        [org_id, version.survey_code, version.survey_version_id]);
    return row.c;
}

async function _respondedCountAsync(org_id, version, query=dblayer.getQueryOrThrow) {
    const key = version.mode == "attributed" ? "person_id" : "respondent_token";
    const rows = await query(
        `SELECT COUNT(DISTINCT ${key}) AS c FROM survey_response_event WHERE org_id=?
            AND survey_code=? AND survey_version_id=? AND kind='submitted'`,
        [org_id, version.survey_code, version.survey_version_id]);
    return rows[0].c;
}

// Use one snapshot so a simultaneous submission cannot change the distribution
// between reading the total and selecting each submitted respondent's last edit.
function _submittedSnapshotAsync(org_id, version, policy) {
    return dblayer.runInTransactionAsync(async exec => {
        const responded = await _respondedCountAsync(org_id, version, exec.getQuery);
        if (!responded || !_floorMet(version, responded, policy)) return {responded, events: []};
        const events = await exec.getQuery(
            `SELECT question_id, value FROM (
                SELECT kind, question_id, value,
                    MAX(CASE WHEN kind='submitted' THEN rowid END) OVER (PARTITION BY person_id, respondent_token) AS submitted,
                    ROW_NUMBER() OVER (PARTITION BY person_id, respondent_token, question_id ORDER BY rowid DESC) AS latest
                FROM survey_response_event WHERE org_id=? AND survey_code=? AND survey_version_id=?
            ) WHERE submitted IS NOT NULL AND latest=1 AND kind='answer' ORDER BY submitted`,
            [org_id, version.survey_code, version.survey_version_id]);
        return {responded, events};
    });
}

async function _insertResponseViaAsync(exec, org_id, person_id, version, spec) {
    const attributed = version.mode == "attributed";
    const invitation = attributed ? await _invitationForViaAsync(exec, org_id, person_id, version) : null;
    const event = {response_event_id: _uuid(), org_id, person_id: attributed ? person_id : null,
        survey_code: version.survey_code, survey_version_id: version.survey_version_id,
        invitation_id: invitation?.invitation_id || null,
        respondent_token: attributed ? null : spec.respondent_token,
        kind: spec.kind, section_id: spec.section_id, question_id: spec.question_id,
        value: spec.value === undefined || spec.value === null ? null : JSON.stringify(spec.value),
        client_event_id: spec.client_event_id || null, recorded_at: _now()};
    if (event.client_event_id) {
        const [existing] = await exec.getQuery(
            "SELECT * FROM survey_response_event WHERE org_id=? AND client_event_id=?",
            [org_id, event.client_event_id]);
        if (existing) {
            // The unique key is org-wide. A collision must never return someone
            // else's event or silently discard a different edit.
            for (const key of ["survey_version_id", "person_id", "respondent_token", "question_id", "kind", "value"])
                if (existing[key] !== event[key]) throw new Error("Use a new event ID for a different edit.");
            return existing;
        }
    }
    await exec.runCmd(`INSERT INTO survey_response_event (response_event_id, org_id, person_id,
            survey_code, survey_version_id, invitation_id, respondent_token, kind, section_id,
            question_id, value, client_event_id, recorded_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [event.response_event_id, event.org_id, event.person_id, event.survey_code,
            event.survey_version_id, event.invitation_id, event.respondent_token, event.kind,
            event.section_id, event.question_id, event.value, event.client_event_id, event.recorded_at]);
    return event;
}

function _questionOf(version, question_id) {
    const question = _json(version.sections).flatMap(s => s.questions).find(q => q.id == question_id);
    if (!question) throw new Error(`Question ${question_id} is not part of ${version.survey_code}.`);
    return question;
}

function _validateValue(question, value) {
    if (question.type == "text") {
        if (typeof value != "string" || !value.trim()) throw new Error(`Question ${question.id} needs an answer.`);
        return;
    }
    const options = question.options || [];
    if (question.type == "scale") {
        if (!Number.isInteger(value) || !options.some(option => option.value === value)) throw new Error(
            `Question ${question.id}: the answer must be one of the scale points.`);
    } else if (!options.some(option => option.code === value)) throw new Error(
        `Question ${question.id}: the answer must be one of the offered options.`);
}

function _requiredQuestions(sections) {
    return sections.flatMap(section => section.questions).filter(q => q.required);
}

// Apply the floor to each optional question too. Skips, drafts and cleared
// answers cannot turn one person's answer into a five-person distribution.
function _distributions(sections, events, groupedPreview, floor) {
    const distributions = [];
    for (const section of sections) for (const question of section.questions) {
        const answers = events.filter(e => e.question_id == question.id);
        // Do not expose a single confidential/anonymous answer by comparing consecutive previews.
        // Hold back a full group per question so the final release cannot isolate
        // a last answer either. Respondents may have skipped individual questions.
        if (groupedPreview) answers.length = Math.max(0, answers.length - answers.length % COHORT_FLOOR - COHORT_FLOOR);
        const suppressed = answers.length < floor;
        const text_only = question.type == "text";
        const counts = [];
        if (!suppressed && !text_only) {
            const totals = new Map();
            for (const answer of answers) {
                const key = _json(answer.value);
                totals.set(key, (totals.get(key) || 0) + 1);
            }
            for (const option of question.options) {
                const value = question.type == "scale" ? option.value : option.code;
                counts.push({value, label: option.label || option.text || String(value), count: totals.get(value) || 0});
            }
        }
        distributions.push({question_id: question.id, text: question.text, text_only, suppressed,
            counts, responded: suppressed ? null : answers.length});
    }
    return distributions;
}

async function _resultsViewerAsync(org_id, person_id) {
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    if (!["active", "probation", "notice"].includes(employment?.status)) return {active: false};
    // Publishing alone (e.g. an admin or a custom role) does not confer HR access.
    const capability = "survey.publish";
    const grants = await permissions.activeGrantsAsync(org_id, person_id, {capability});
    const hr = grants.some(g => g.source_role == "hr" && g.scope_type == "org" && g.effect == "allow") &&
        (await permissions.checkAsync({org_id, actor_person_id: person_id, capability})).allowed;
    return {active: true, hr};
}

async function _canViewResultsAsync(org_id, person_id, version, viewer) {
    const status = _status(version);
    if (!["published", "closed", "results_published"].includes(status) ||
            (status == "published" && version.opens_on > _today())) return false;
    viewer = viewer || await _resultsViewerAsync(org_id, person_id);
    if (!viewer.active) return false;
    if (version.owner_person_id == person_id) return true;
    if (version.results_visible_to != "invited") return false;
    if (viewer.hr) return true;
    if (status != "results_published") return false;
    return version.mode == "anonymous" ? _personMatchesAsync(org_id, person_id, _json(version.audience)) :
        Boolean(await _invitationForAsync(org_id, person_id, version));
}

function _resultsPromise(version) {
    return {results_publish_on: _promisedResultsOn(version),
        results_visibility: version.results_visible_to == "owner" ? "Survey owner only" :
            "The owner and HR see grouped results. Everyone invited can view results after publication."};
}

function _brief(version) {
    const sections = _json(version.sections);
    return {
        who_sees: MODE_CONTRACT[version.mode].promise,
        minutes: Math.ceil(_questionCount(_json(version.sections)) * 0.5),
        optional: _requiredQuestions(sections).length ? "Questions marked required must be answered before submission. Others can be skipped." :
            "All questions are optional. You can skip any question.",
        what_happens_next: (version.results_visible_to == "owner" ? "Only the owner can see results. " :
            "The owner and HR can see grouped results while the survey is open. ") +
            `Results are published to ${version.results_visible_to == "owner" ? "the survey owner only" : "everyone invited"} by ${_promisedResultsOn(version)}.`,
        reminders: version.mode == "anonymous" ? "None. In anonymous mode nobody knows who to remind." :
            "At most two, both quiet digest rows, never an interrupt."};
}

function _promisedResultsOn(version) {
    const d = new Date(`${version.closes_on}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + RESULTS_AFTER_DAYS);
    return d.toISOString().substring(0, 10);
}

function _assertOpen(version) {
    const today = _today();
    if (version.opens_on > today) throw new Error(`The survey opens on ${version.opens_on}.`);
    if (version.closes_on < today) throw new Error(`The survey closed on ${version.closes_on}.`);
}

function _assertISODate(date, label="date") {
    if (typeof date != "string" || !ISO_DATE.test(date) || !Number.isFinite(Date.parse(date)) ||
            new Date(date).toISOString().slice(0,10) != date) throw new Error(
        `${label} must be an ISO calendar date (YYYY-MM-DD), got ${JSON.stringify(date)}.`);
    return date;
}

async function _pointerVersionAsync(org_id, survey_code, query=dblayer.getQueryOrThrow) {
    const rows = await query(
        `SELECT v.* FROM survey_pointer p JOIN survey_version v ON v.survey_version_id = p.survey_version_id
            WHERE p.org_id=? AND p.survey_code=?`, [org_id, survey_code]);
    return rows.length ? rows[0] : null;
}

const _questionCount = sections => sections.reduce((sum, section) => sum + section.questions.length, 0);
const _json = value => {if (!value) return null; try {return JSON.parse(value);} catch {return null;}};

exports.MODES = MODES;
exports.MODE_CONTRACT = MODE_CONTRACT;
exports.COHORT_FLOOR = COHORT_FLOOR;
exports.FREE_TEXT_WARNING = FREE_TEXT_WARNING;

/**
 * P — the training & certificates domain.
 *
 * Nothing here is new machinery (P1): a versioned course definition with a
 * published pointer, an assignment edge that carries the obligation's reason,
 * an append-only progress ledger, and a certificate that pins the version
 * passed. "Resume where I left off" and "prove what they completed in March"
 * are the same mechanism.
 *
 * The decisions this module enforces, so a screen cannot skip them:
 *   - Training time is time. A completed module writes a time_entry_event with
 *     category 'training' in the SAME transaction as its progress event, so it
 *     lands on the timesheet (C5) and counts toward contracted hours.
 *   - Only the passing attempt is visible. Attempts are stored (the ledger is
 *     the resume mechanism) but every read path for another person — tracking,
 *     certificates, export of others — returns completion status only. Scores,
 *     attempt counts and which questions were missed are the person's own.
 *   - What a version change does is the publisher's stated choice at publish,
 *     with the consequence shown (P1 item 7) — the same discipline as J2.
 *   - Deadlines pause during approved leave. Chasing someone on annual leave
 *     for a training deadline is the fastest way to make a compliance tool
 *     resented; the data to prevent it is already in the product (J3).
 *
 * Deferred honestly: rule-based automatic assignment on join/move (manual
 * assignment with a visible reason is the path for now), and the public
 * verification PAGE (the API op exists; the page is an N3-visibility surface
 * that lands with the wiki module).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const capabilities = require(`${TELEWORKR_CONSTANTS.LIBDIR}/capabilities.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const time = require(`${TELEWORKR_CONSTANTS.LIBDIR}/time.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);

const COURSE_KINDS = Object.freeze(["statutory", "optional"]);
const INVALIDATIONS = Object.freeze(["none", "minor", "major"]);
const REASONS = Object.freeze(["statutory", "policy", "lead_suggested", "manual",
    "self_enrolled", "course_reissued"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TRAINING_CATEGORY = "training";
const ASSIGNMENT_PRIORITY = `CASE WHEN a.reason='self_enrolled' THEN 1 ELSE 0 END,
    a.assigned_at DESC, a.assignment_id DESC`;

const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date().toISOString().substring(0, 10);
const _uuid = _ => serverutils.generateUUID(false);

// ---------------------------------------------------------------------------
// publishing (P1 item 7, P6 assign)
// ---------------------------------------------------------------------------

/**
 * Publishes a course version and moves the pointer. Versions are immutable;
 * supersession moves the pointer and never edits a published version.
 *
 * The publisher states, at publish, what the change does to what already
 * exists: 'none' (typo fix — nobody retakes), 'minor' (existing certificates
 * stay valid to expiry; new enrolments get the new version), or 'major' (the
 * publisher declares it invalidates — every live assignment is superseded and
 * reissued with a fresh due date and a reason the person can see).
 *
 * @param {object} request {org_id, actor_person_id, course_code, title, kind,
 *      modules, pass_mark, validity_years, jurisdictions, recommended_roles,
 *      mode ("create" or "version"), base_version_id, invalidates, reissue_days}
 * @returns {object} {course_version_id, version, reassigned, invalidates}
 */
exports.publishCourseAsync = async function(request) {
    const course = _validateCourse(request);
    const {mode = "create", base_version_id, invalidates = "none", reissue_days: reissueDays = 30} = request;
    if (!["create", "version"].includes(mode)) throw new Error("Choose create or version to publish a course.");
    if (!INVALIDATIONS.includes(invalidates)) throw new Error("Choose a valid course invalidation policy.");
    if (mode == "create" && (base_version_id != null || invalidates != "none"))
        throw new Error("Only a new version can replace an existing course.");
    if (!Number.isInteger(reissueDays) || reissueDays < 1 || Date.now() + reissueDays*86400000 >= Date.UTC(10000, 0))
        throw new Error("Reissue days must be a positive whole number with a valid due date.");

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "training.publish",
        audit: {action: "training.course_published", object_type: "course",
            object_ref: request.course_code,
            detail: {mode, base_version_id, title: course.title, kind: course.kind, modules: course.modules.length,
                invalidates}},

        action: async exec => {
            // Check intent on the same transaction as publication. A stale
            // editor or a second create must never silently advance the pointer.
            const current = await _pointerAsync(exec, request.org_id, request.course_code);
            const versions = await exec.getQuery(
                "SELECT MAX(version) AS max FROM course_version WHERE org_id=? AND course_code=?",
                [request.org_id, request.course_code]);
            if (mode == "create" && (current || versions[0].max != null))
                throw new Error("This course code is already in use. Choose another code or open the existing course.");
            if (mode == "version" && (!current || !base_version_id || current.course_version_id !== base_version_id))
                throw new Error("The original course version is missing or has changed. Reopen the latest version.");
            const versionNumber = (versions[0].max || 0) + 1;

            const version = {course_version_id: _uuid(), org_id: request.org_id,
                course_code: request.course_code, version: versionNumber, status: "published",
                title: course.title, kind: course.kind, modules: JSON.stringify(course.modules),
                pass_mark: course.pass_mark ?? null, validity_years: course.validity_years ?? null,
                jurisdictions: JSON.stringify(course.jurisdictions || []),
                recommended_roles: JSON.stringify(course.recommended_roles || []),
                invalidates, published_at: _now(), published_by: request.actor_person_id,
                created_at: _now(), created_by: request.actor_person_id};

            await exec.runCmd(`INSERT INTO course_version (course_version_id, org_id, course_code,
                    version, status, title, kind, modules, pass_mark, validity_years, jurisdictions,
                    recommended_roles, invalidates, published_at, published_by, created_at, created_by)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [version.course_version_id, version.org_id, version.course_code, version.version,
                    version.status, version.title, version.kind, version.modules, version.pass_mark,
                    version.validity_years, version.jurisdictions, version.recommended_roles,
                    version.invalidates, version.published_at, version.published_by,
                    version.created_at, version.created_by]);
            if (current) await exec.runCmd(
                "UPDATE course_version SET status='superseded' WHERE course_version_id=?",
                [current.course_version_id]);
            await exec.runCmd(
                `INSERT INTO course_pointer (org_id, course_code, course_version_id, updated_at)
                    VALUES (?,?,?,?)
                    ON CONFLICT (org_id, course_code) DO UPDATE SET course_version_id=excluded.course_version_id,
                        updated_at=excluded.updated_at`,
                [request.org_id, request.course_code, version.course_version_id, _now()]);

            // A major change reissues every live assignment with a fresh due
            // date and a reason the person can see — silently reassigning 34
            // people is a bad Monday (P1 item 7).
            let reassigned = 0;
            if (invalidates == "major") {
                await exec.runCmd(`DELETE FROM course_draft WHERE org_id=? AND course_version_id IN
                    (SELECT course_version_id FROM course_version WHERE org_id=? AND course_code=?)`,
                    [request.org_id, request.org_id, request.course_code]);
                const live = await exec.getQuery(
                    "SELECT * FROM course_assignment WHERE org_id=? AND course_code=? AND status='assigned'",
                    [request.org_id, request.course_code]);
                for (const old of live) {
                    await exec.runCmd(
                        "UPDATE course_assignment SET status='superseded' WHERE assignment_id=?",
                        [old.assignment_id]);
                    const due = new Date(Date.now() + reissueDays*86400000).toISOString().substring(0, 10);
                    await exec.runCmd(`INSERT INTO course_assignment (assignment_id, org_id, person_id,
                            course_code, course_version_id, due_date, reason, source_rule, assigned_by,
                            assigned_at, status)
                            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
                        [_uuid(), request.org_id, old.person_id, request.course_code,
                            version.course_version_id, due, "course_reissued",
                            `Course reissued — v${versionNumber} is a material change.`, request.actor_person_id,
                            _now(), "assigned"]);
                    reassigned++;
                }
            }

            return {course_version_id: version.course_version_id, version: versionNumber,
                reassigned, invalidates};
        }});
}

/**
 * Manual assignment — the exception, not the rule (P6). A reason is required by
 * the capability and is visible to the recipient; rule-based assignment on join
 * and move lands with the day-one checklist (B3).
 *
 * @param {object} request {org_id, actor_person_id, subject_person_id,
 *      course_code, due_date, reason, source_rule}
 * @returns The assignment
 */
exports.assignCourseAsync = async function(request) {
    if (!request.due_date) throw new Error("A manual assignment needs a due date — it is an obligation.");
    _assertISODate(request.due_date, "due_date");
    const employment = await spine.employmentAsOfAsync(request.org_id, request.subject_person_id);
    if (!employment) throw new Error("The person has no employment in force in this organisation.");

    return await audit.performAsync({
        org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "training.assign", subject_person_id: request.subject_person_id,
        reason: request.reason,
        audit: {action: "training.assigned", object_type: "course_assignment",
            object_ref: request.course_code, subject_person_id: request.subject_person_id,
            detail: {due_date: request.due_date, source_rule: request.source_rule || null}},

        action: async exec => {
            const pointer = await _pointerAsync(exec, request.org_id, request.course_code);
            if (!pointer) throw new Error(`No published course ${request.course_code}. Publish it first.`);
            const assignment = {assignment_id: _uuid(), org_id: request.org_id,
                person_id: request.subject_person_id, course_code: request.course_code,
                course_version_id: null, due_date: request.due_date, reason: request.reason,
                source_rule: request.source_rule || null, assigned_by: request.actor_person_id,
                assigned_at: _now(), completed_at: null, status: "assigned"};
            await exec.runCmd(`INSERT INTO course_assignment (assignment_id, org_id, person_id,
                    course_code, course_version_id, due_date, reason, source_rule, assigned_by,
                    assigned_at, completed_at, status)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [assignment.assignment_id, assignment.org_id, assignment.person_id,
                    assignment.course_code, assignment.course_version_id, assignment.due_date,
                    assignment.reason, assignment.source_rule, assignment.assigned_by,
                    assignment.assigned_at, assignment.completed_at, assignment.status]);
            return assignment;
        }});
}

// Resolve recipients again inside the write transaction. The client only chooses
// a person or a group key, never the list of people to receive a bulk assignment.
async function _audience(org_id, actor_person_id, exec) {
    const asOf = _today();
    const grants = await permissions.activeGrantsAsync(org_id, actor_person_id, {capability: "training.assign", asOf}, exec);
    const has = (scope, effect) => grants.some(g => g.scope_type == scope && g.effect == effect);
    const orgWide = has("org", "allow");
    const reports = !has("direct_reports", "deny") && (orgWide || has("direct_reports", "allow"));
    if (has("org", "deny") || (!orgWide && !reports)) throw new Error("You cannot assign courses.");

    const roster = await exec.getQuery(`SELECT p.person_id, p.display_name, p.email, e.manager_person_id
        FROM employment e JOIN person p ON p.person_id=e.person_id
        WHERE e.org_id=? AND e.status IN ('active','probation','notice') AND e.valid_from<=?
            AND (e.valid_to IS NULL OR e.valid_to>?) ORDER BY p.display_name, p.email`, [org_id, asOf, asOf]);
    if (!roster.some(p => p.person_id == actor_person_id)) throw new Error("Current employment is required.");
    const people = new Map();
    for (const {manager_person_id, ...person} of roster)
        if (manager_person_id == actor_person_id ? reports : orgWide) people.set(person.person_id, person);
    const groups = new Map();
    if (orgWide) {
        const add = (key, label, id) => {
            if (!people.has(id)) return;
            if (!groups.has(key)) groups.set(key, {key, label, ids: new Set()});
            groups.get(key).ids.add(id);
        };
        for (const person of roster) add("all", "All employees", person.person_id);
        for (const person of roster) add("managers", "Managers", person.manager_person_id);
        const roles = await exec.getQuery(`SELECT DISTINCT g.person_id, g.source_role FROM capability_grant g
            WHERE g.org_id=? AND g.source_role IS NOT NULL AND g.effect='allow' AND g.revoked_at IS NULL
            AND g.valid_from<=? AND (g.valid_to IS NULL OR g.valid_to>?)
            AND NOT EXISTS (SELECT 1 FROM capability_grant d WHERE d.org_id=g.org_id AND d.person_id=g.person_id
                AND d.capability=g.capability AND d.scope_type='org' AND d.effect='deny' AND d.revoked_at IS NULL
                AND d.valid_from<=? AND (d.valid_to IS NULL OR d.valid_to>?))
            ORDER BY g.source_role`, [org_id, asOf, asOf, asOf, asOf]);
        for (const row of roles) add("role:" + row.source_role, row.source_role, row.person_id);
    }
    return {people, groups};
}

exports.assignmentOptionsAsync = async function(org_id, actor_person_id) {
    return dblayer.runInTransactionAsync(async exec => {
        const {people, groups} = await _audience(org_id, actor_person_id, exec);
        const courses = await exec.getQuery(`SELECT v.course_code, v.title, v.kind FROM course_pointer p
            JOIN course_version v ON v.org_id=p.org_id AND v.course_version_id=p.course_version_id
            WHERE p.org_id=? AND v.status='published' ORDER BY v.title`, [org_id]);
        return {courses, people: [...people.values()],
            groups: [...groups.values()].map(({key, label, ids}) => ({key, label, count: ids.size}))};
    });
};

exports.assignAudienceAsync = async function(request) {
    const {org_id, actor_person_id, subject_person_id, group, course_code, due_date, expected_count} = request;
    const reason = typeof request.reason == "string" && request.reason.trim();
    if (!reason || reason.length > 500) throw new Error("Enter a reason of up to 500 characters.");
    _assertISODate(due_date, "due_date");
    if (!Number.isFinite(Date.parse(due_date)) || new Date(due_date).toISOString().slice(0, 10) != due_date || due_date < await profiletime.dateAsync(org_id, actor_person_id))
        throw new Error("Choose a valid due date today or later.");
    if (Boolean(subject_person_id) == Boolean(group) || typeof (group || subject_person_id) != "string")
        throw new Error("Select one employee or one group.");
    if (typeof course_code != "string" || !course_code) throw new Error("Select a published course.");

    return audit.performAsync({org_id, actor_person_id, capability: "training.assign", subject_person_id, reason,
        audit: {action: "training.assignment_requested", object_type: "course_assignment", object_ref: course_code,
            detail: {group, due_date}},
        action: async exec => {
            const {people, groups} = await _audience(org_id, actor_person_id, exec);
            const ids = group ? groups.get(group)?.ids : people.has(subject_person_id) ? new Set([subject_person_id]) : null;
            if (!ids?.size) throw new Error("This audience is unavailable or outside your scope.");
            if (group && ids.size !== expected_count) throw new Error("The audience changed. Refresh and review the recipients.");
            const pointer = await _pointerAsync(exec, org_id, course_code);
            if (!pointer) throw new Error("Select a published course.");
            const effective = await permissions.effectivePermissionsAsync(org_id, actor_person_id, _today(), exec);
            const completed = new Set((await exec.getQuery(`SELECT person_id FROM course_assignment WHERE org_id=?
                AND course_version_id=? AND status='completed'`, [org_id, pointer.course_version_id])).map(r => r.person_id));
            let assigned = 0;
            for (const person_id of ids) {
                const live = await _liveAssignmentViaAsync(exec, org_id, person_id, course_code);
                if (completed.has(person_id) || (live && live.reason != "self_enrolled")) continue;
                // Promote an optional enrolment in place so the pinned version and draft survive.
                if (live) await exec.runCmd(`UPDATE course_assignment SET reason='manual', source_rule=?, due_date=?,
                    assigned_by=?, assigned_at=? WHERE assignment_id=?`, [reason, due_date, actor_person_id, _now(), live.assignment_id]);
                else await exec.runCmd(`INSERT INTO course_assignment (assignment_id, org_id, person_id, course_code,
                    due_date, reason, source_rule, assigned_by, assigned_at, status) VALUES (?,?,?,?,?,'manual',?,?,?,'assigned')`,
                    [_uuid(), org_id, person_id, course_code, due_date, reason, actor_person_id, _now()]);
                await audit.insertEntryViaAsync(exec, {org_id, actor_person_id, subject_person_id: person_id, reason,
                    action: "training.assigned", object_type: "course_assignment", object_ref: course_code,
                    detail: {due_date, group}}, effective);
                assigned++;
            }
            return {assigned, skipped: ids.size - assigned};
        }});
};

/**
 * The management list — every course the org has published, current version
 * only, with the count of live assignments an owner needs before deciding to
 * publish a change. Read-gated the same way `surveys.js`'s `manageListAsync`
 * gates Q5: a caller with no `training.publish` grant is refused rather than
 * shown an empty list.
 *
 * Returns the two publish-time enums alongside the rows so the builder's
 * dropdowns are never a hand-copied list.
 *
 * @param {string} org_id The org
 * @param {string} actor_person_id The caller
 * @returns {object} {courses: [...], kinds, invalidations}
 */
exports.courseManageListAsync = async function(org_id, actor_person_id) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "training.publish"});

    const versions = await dblayer.getQueryOrThrow(
        `SELECT v.* FROM course_pointer p JOIN course_version v ON v.course_version_id = p.course_version_id
            WHERE p.org_id=? ORDER BY v.published_at DESC`, [org_id]);
    const assignedCounts = await dblayer.getQueryOrThrow(
        `SELECT course_code, COUNT(*) AS c FROM course_assignment
            WHERE org_id=? AND status='assigned' GROUP BY course_code`, [org_id]);
    const assignedByCode = Object.fromEntries(assignedCounts.map(row => [row.course_code, row.c]));

    const courses = versions.map(version => ({..._versionCard(version),
        invalidates: version.invalidates, assigned: assignedByCode[version.course_code] || 0}));
    return {courses, kinds: COURSE_KINDS, invalidations: INVALIDATIONS};
}

/** Only a publisher can read the original question keys for editing. */
exports.editCourseAsync = async function(org_id, actor_person_id, course_code) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "training.publish"});
    _assertCourseCode(course_code);
    const [version] = await dblayer.getQueryOrThrow(
        `SELECT v.* FROM course_pointer p JOIN course_version v ON v.course_version_id=p.course_version_id
            AND v.org_id=p.org_id AND v.course_code=p.course_code
            WHERE p.org_id=? AND p.course_code=? AND v.status='published'`, [org_id, course_code]);
    if (!version) throw new Error("No published course with that code was found.");
    const history = await dblayer.getQueryOrThrow(
        `SELECT version, title, published_at FROM course_version
            WHERE org_id=? AND course_code=? AND version<=? AND status IN ('published', 'superseded')
            ORDER BY version DESC`, [org_id, course_code, version.version]);
    return {course: {..._versionCard(version), course_version_id: version.course_version_id,
        modules: JSON.parse(version.modules)}, history};
}

// ---------------------------------------------------------------------------
// the learner side (P2 catalogue, P3 detail, P4 player)
// ---------------------------------------------------------------------------

/**
 * The catalogue, as the ordering is the whole design (P2): what you must do,
 * then what you could. Required rows name the rule behind them — "because HR
 * said so" is not a reason a person can act on.
 *
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @returns {object} {required: [...], recommended: [...]}
 */
exports.catalogueForPersonAsync = async function(org_id, person_id) {
    const learner = await _learnerAsync(org_id, person_id);
    // A live obligation takes precedence over self-enrolment. Both follow the
    // pinned version once started, even after a minor update to the pointer.
    const versions = await dblayer.getQueryOrThrow(
        `SELECT v.*, a.assignment_id, a.person_id, a.reason, a.source_rule, a.due_date, a.assigned_at
            FROM course_pointer p LEFT JOIN course_assignment a ON a.org_id=p.org_id
                AND a.course_code=p.course_code AND a.person_id=? AND a.status='assigned'
            JOIN course_version v ON v.org_id=p.org_id AND v.course_code=p.course_code
                AND v.course_version_id=COALESCE(a.course_version_id, p.course_version_id)
            WHERE p.org_id=? AND v.status IN ('published', 'superseded')
            ORDER BY ${ASSIGNMENT_PRIORITY}, v.title ASC`, [person_id, org_id]);
    const events = await dblayer.getQueryOrThrow(
        `SELECT course_version_id, module_id, kind, payload, recorded_at FROM course_progress_event
            WHERE org_id=? AND person_id=? ORDER BY recorded_at ASC`, [org_id, person_id]);
    const byVersion = new Map();
    for (const event of events) {
        if (!byVersion.has(event.course_version_id)) byVersion.set(event.course_version_id, []);
        byVersion.get(event.course_version_id).push(event);
    }
    const required = [], recommended = [], seen = new Set();
    for (const version of versions) {
        if (seen.has(version.course_code)) continue;
        seen.add(version.course_code);
        const progress = byVersion.get(version.course_version_id) || [];
        if (version.assignment_id && version.reason != "self_enrolled") {
            required.push({..._catalogueCard(version, progress), assignment_id: version.assignment_id,
                reason: version.reason, source_rule: version.source_rule, due_date: version.due_date,
                ...await _effectiveDue(version)});
        } else {
            const reason = version.reason == "self_enrolled" ? "You enrolled in this course" :
                _recommendationReason(version, learner);
            if (reason) recommended.push({..._catalogueCard(version, progress), recommendation_reason: reason});
        }
    }
    return {required, recommended};
}

/**
 * Course detail (P3) — the screen that answers "what am I agreeing to": the
 * time cost, the module list, what happens on completion, and what happens if
 * the person fails. Failure policy is stated before the first question, not in
 * a help article.
 *
 * @returns {object} {course, modules, assignment, policy, lead_sees, time_policy}
 */
exports.courseDetailAsync = async function(org_id, person_id, course_code) {
    const assignment = await _liveAssignmentAsync(org_id, person_id, course_code);
    const version = await _learnerVersionAsync(org_id, person_id, course_code, assignment);
    const events = await _eventsForAsync(org_id, person_id, version);
    const progress = _project(version, events);

    const drafts = new Map((await dblayer.getQueryOrThrow(
        "SELECT module_id, answers FROM course_draft WHERE org_id=? AND person_id=? AND course_version_id=?",
        [org_id, person_id, version.course_version_id])).map(row => [row.module_id, JSON.parse(row.answers)]));
    const modules = JSON.parse(version.modules).map(module => ({
        id: module.id, title: module.title, minutes: module.minutes || 0,
        saved_answers: drafts.get(module.id) || {}, quiz_passed: progress.quizPassed.has(module.id),
        logged_seconds: progress.seconds.get(module.id) || 0,
        // questions are sent WITHOUT their answer keys — grading happens here,
        // and a client that held the answers would make "only your passing
        // attempt is recorded" a story rather than a guarantee
        questions: (module.questions || []).map(question => ({
            id: question.id, text: question.text, type: question.type || "choice",
            options: question.options?.map(option => ({code: option.code, text: option.text})) || null})),
        state: progress.modules[module.id] || "not_started"}));

    return {course: _catalogueCard(version, events, progress), modules,
        assignment: assignment ? {
            assignment_id: assignment.assignment_id, due_date: assignment.due_date,
            reason: assignment.reason, source_rule: assignment.source_rule,
            ...await _effectiveDue(assignment)} : null,
        policy: {
            pass_mark: version.pass_mark,
            validity_years: version.validity_years,
            attempts: version.pass_mark ? "Unlimited attempts, no waiting period, and only your passing attempt is recorded." : null,
            failure: version.pass_mark ?
                "Failed attempts are erased after 13 months and are never visible to your manager, never exported, and never reachable in a performance context." : null},
        lead_sees: ["Assigned · due date · complete or not",
            "Certificate and its expiry",
            "Time you spent on it — only as a timesheet total"],
        lead_never_sees: ["Your score", "Attempts, or which questions you missed"],
        time_policy: "This is paid working time. Log it as you go — the timer starts when you open a module and the entry lands on your timesheet under training."};
}

/**
 * Starts a module: appends module_started and pins the version onto a
 * self-enrolled optional course. Required courses are pre-enrolled — there is
 * no "accept" step for a statutory obligation (P3 item 4).
 *
 * @returns {object} {progress_event, assignment}
 */
exports.startModuleAsync = async function(org_id, person_id, course_code, module_id) {
    const version = await _learnerVersionAsync(org_id, person_id, course_code);
    _moduleOf(version, module_id);      // refuses an unknown module

    return await dblayer.runInTransactionAsync(async exec => {
        let assignment = await _liveAssignmentViaAsync(exec, org_id, person_id, course_code);
        if (assignment?.course_version_id && assignment.course_version_id != version.course_version_id)
            throw new Error("This course has changed. Reopen it before starting.");
        const prior = await exec.getQuery(`SELECT * FROM course_progress_event
            WHERE org_id=? AND person_id=? AND course_version_id=? AND (module_id=? OR kind='course_passed')`,
            [org_id, person_id, version.course_version_id, module_id]);
        if (_project(version, prior).modules[module_id] == "passed") throw new Error("This module is already complete.");
        if (!assignment) {
            if (version.kind == "statutory") throw new Error(
                `${course_code} is statutory and is assigned by policy. It cannot be self-enrolled.`);
            assignment = {assignment_id: _uuid(), org_id, person_id, course_code,
                course_version_id: version.course_version_id, due_date: null,
                reason: "self_enrolled", source_rule: null, assigned_by: person_id,
                assigned_at: _now(), completed_at: null, status: "assigned"};
            await exec.runCmd(`INSERT INTO course_assignment (assignment_id, org_id, person_id,
                    course_code, course_version_id, due_date, reason, source_rule, assigned_by,
                    assigned_at, completed_at, status)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [assignment.assignment_id, assignment.org_id, assignment.person_id,
                    assignment.course_code, assignment.course_version_id, assignment.due_date,
                    assignment.reason, assignment.source_rule, assignment.assigned_by,
                    assignment.assigned_at, assignment.completed_at, assignment.status]);
        } else if (!assignment.course_version_id) {
            await exec.runCmd("UPDATE course_assignment SET course_version_id=? WHERE assignment_id=?",
                [version.course_version_id, assignment.assignment_id]);
            assignment.course_version_id = version.course_version_id;
        }

        const event = {progress_event_id: _uuid(), org_id, person_id, course_code,
            course_version_id: assignment.course_version_id || version.course_version_id,
            assignment_id: assignment.assignment_id, module_id, kind: "module_started",
            payload: null, client_event_id: null, recorded_at: _now()};
        await exec.runCmd(`INSERT INTO course_progress_event (progress_event_id, org_id, person_id,
                course_code, course_version_id, assignment_id, module_id, kind, payload,
                client_event_id, recorded_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [event.progress_event_id, event.org_id, event.person_id, event.course_code,
                event.course_version_id, event.assignment_id, event.module_id, event.kind,
                event.payload, event.client_event_id, event.recorded_at]);
        return {progress_event: event, assignment};
    });
}

/**
 * Grades and stores an attempt. Idempotent on client_event_id — a retry returns
 * the attempt the first call stored, never a duplicate and never a rejection.
 * Only the passing attempt is ever shown; the ledger keeps the rest for resume
 * and erase-13m (P1 item 8, P3 item 2).
 *
 * @returns {object} {progress_event, score, passed}
 */
exports.saveAttemptAsync = async function(org_id, person_id, request) {
    const {course_code, module_id, answers, elapsed_seconds, client_event_id} = request;
    const version = await _learnerVersionAsync(org_id, person_id, course_code);
    const module = _moduleOf(version, module_id);
    if (!version.pass_mark || !(module.questions || []).length) throw new Error(
        `Module ${module_id} has no scored questions — completing it is the pass.`);

    const score = _grade(module, answers);
    const passed = score >= version.pass_mark;
    return dblayer.runInTransactionAsync(async exec => {
        const assignment = await _liveAssignmentViaAsync(exec, org_id, person_id, course_code);
        if (assignment?.course_version_id !== version.course_version_id) throw new Error("Start the course before answering.");
        const event = await _insertProgressEventViaAsync(exec, org_id, person_id, {
            course_code, course_version_id: version.course_version_id, module_id,
            kind: "attempt_scored", payload: {score, passed, elapsed_seconds: elapsed_seconds || null},
            client_event_id});
        if (event.kind != "attempt_scored" || event.course_version_id != version.course_version_id || event.module_id != module_id)
            throw new Error("The training event ID is already in use.");
        const stored = _json(event.payload) || {};
        if (stored.passed) await exec.runCmd(
            "DELETE FROM course_draft WHERE org_id=? AND person_id=? AND course_version_id=? AND module_id=?",
            [org_id, person_id, version.course_version_id, module_id]);
        return {progress_event: event, score: stored.score, passed: Boolean(stored.passed)};
    });
}

/** Checkpoint and completion each record only this session's time. A repeated
 * client event returns its original entry, and a second tab cannot log a
 * completed module twice. All three writes share a single transaction. */
exports.saveProgressAsync = (org_id, person_id, request) => _recordSessionAsync(org_id, person_id, request, "module_saved");
exports.completeModuleAsync = (org_id, person_id, request) => _recordSessionAsync(org_id, person_id, request, "module_completed");

async function _recordSessionAsync(org_id, person_id, request, kind) {
    const {course_code, module_id, elapsed_seconds, client_event_id, answers = {}} = request;
    const version = await _learnerVersionAsync(org_id, person_id, course_code);
    const module = _moduleOf(version, module_id);
    const saving = kind == "module_saved";
    if (!Number.isSafeInteger(elapsed_seconds) || elapsed_seconds < 0 || elapsed_seconds > 86400)
        throw new Error("Enter the elapsed seconds for this training session.");
    if (saving) {
        if (typeof client_event_id != "string" || !client_event_id.trim()) throw new Error("A checkpoint ID is required.");
        if (!answers || typeof answers != "object" || Array.isArray(answers)) throw new Error("Check your answers.");
        for (const [id, value] of Object.entries(answers)) {
            const question = module.questions?.find(q => q.id === id);
            if (!question || typeof value != "string" || value.length > 4000 ||
                (question.type != "text" && !question.options?.some(o => o.code === value)))
                throw new Error("Check your answers against the current module.");
        }
    }
    const {course_version_id} = version;
    const key = [org_id, person_id, course_version_id, module_id];
    return await dblayer.runInTransactionAsync(async exec => {
        const replay = async event => ({progress_event: event, time_entry: await _entryForEventViaAsync(exec, event)});
        if (client_event_id) {
            const [event] = await exec.getQuery(
                "SELECT * FROM course_progress_event WHERE org_id=? AND person_id=? AND client_event_id=?",
                [org_id, person_id, client_event_id]);
            if (event) {
                if (event.kind != kind || event.course_version_id != course_version_id || event.module_id != module_id)
                    throw new Error("The training event ID is already in use.");
                return replay(event);
            }
        }
        const history = await exec.getQuery(`SELECT * FROM course_progress_event
            WHERE org_id=? AND person_id=? AND course_version_id=? AND module_id=?`, key);
        const completed = history.find(event => event.kind == "module_completed");
        const graded = history.some(event => event.kind == "attempt_scored" && _json(event.payload)?.passed);
        if (!saving && module.questions?.length && !graded)
            throw new Error("Pass the module questions before completing it.");
        if (completed && (!module.questions?.length || graded)) {
            if (saving) throw new Error("This module is already complete.");
            return replay(completed);
        }
        const assignment = await _liveAssignmentViaAsync(exec, org_id, person_id, course_code);
        if (assignment?.course_version_id !== course_version_id) throw new Error("Start the course before logging time.");
        if (!history.some(event => event.kind == "module_started" || event.kind == "attempt_scored"))
            throw new Error("Start the module before logging time.");

        const entry = elapsed_seconds ? await time.insertEventViaAsync(exec, {org_id, person_id,
            client_event_id: client_event_id ? `training-${client_event_id}` : null,
            entry_date: _today(), source: "manual", category: TRAINING_CATEGORY,
            note: `Training: ${course_code} · ${module_id}`, duration_seconds: elapsed_seconds, billable: 1}) : null;
        const event = await _insertProgressEventViaAsync(exec, org_id, person_id, {
            course_code, course_version_id, module_id, kind, client_event_id,
            payload: {elapsed_seconds, entry_event_id: entry?.entry_event_id}});
        if (saving && !graded && Object.keys(answers).length)
            await exec.runCmd(`INSERT INTO course_draft (org_id, person_id, course_version_id, module_id, answers, updated_at)
                VALUES (?,?,?,?,?,?) ON CONFLICT (org_id, person_id, course_version_id, module_id)
                DO UPDATE SET answers=excluded.answers, updated_at=excluded.updated_at`, [...key, JSON.stringify(answers), _now()]);
        else await exec.runCmd(`DELETE FROM course_draft WHERE org_id=? AND person_id=? AND course_version_id=? AND module_id=?`, key);
        return {progress_event: event, time_entry: entry};
    });
}

/**
 * Passes the course: every module passed (an attempt at or above the pass mark,
 * or completion of a question-free module). Issues the certificate pinned to
 * the version passed and closes the assignment — one transaction.
 *
 * @returns The certificate
 */
exports.passCourseAsync = async function(org_id, person_id, course_code) {
    const version = await _learnerVersionAsync(org_id, person_id, course_code);
    const events = await _eventsForAsync(org_id, person_id, version);
    const progress = _project(version, events);
    const remaining = Object.entries(progress.modules)
        .filter(([, state]) => !["passed", "completed"].includes(state))
        .map(([id]) => id);
    if (remaining.length) throw new Error(
        `Not all modules are passed yet: ${remaining.join(", ")}.`);

    return await dblayer.runInTransactionAsync(async exec => {
        const existing = await exec.getQuery(
            "SELECT * FROM certificate WHERE org_id=? AND person_id=? AND course_code=? AND status='valid'",
            [org_id, person_id, course_code]);
        if (existing.length) return existing[0];     // re-passing is not a second certificate

        const event = await _insertProgressEventViaAsync(exec, org_id, person_id, {
            course_code, course_version_id: version.course_version_id, module_id: null,
            kind: "course_passed", payload: {score: progress.best_score}, client_event_id: null});

        const certificate = {certificate_id: _uuid(), org_id, person_id, course_code,
            course_version_id: version.course_version_id, issued_at: _now(),
            expires_on: version.validity_years ?
                new Date(Date.now() + version.validity_years*365*86400000).toISOString().substring(0, 10) : null,
            verification_code: await _uniqueVerificationCodeAsync(exec),
            external: 0, verified_by: null, verified_at: null, status: "valid"};
        await exec.runCmd(`INSERT INTO certificate (certificate_id, org_id, person_id, course_code,
                course_version_id, issued_at, expires_on, verification_code, external, verified_by,
                verified_at, status)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            [certificate.certificate_id, certificate.org_id, certificate.person_id,
                certificate.course_code, certificate.course_version_id, certificate.issued_at,
                certificate.expires_on, certificate.verification_code, certificate.external,
                certificate.verified_by, certificate.verified_at, certificate.status]);
        const assignment = await _liveAssignmentViaAsync(exec, org_id, person_id, course_code);
        if (assignment) await exec.runCmd(
            "UPDATE course_assignment SET status='completed', completed_at=? WHERE assignment_id=?",
            [_now(), assignment.assignment_id]);
        return certificate;
    });
}

/**
 * The person's certificates, with the expiry countdown the wireframe borrows
 * from identity (L1): a certificate nobody is warned about is a compliance gap
 * discovered during an audit. Expired and superseded records stay — "was she
 * certified in March" is the question an audit actually asks (P5).
 *
 * @returns {array} Certificates newest first, with state and days_left computed
 */
exports.certificatesForPersonAsync = async function(org_id, person_id) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT c.*, v.title, v.version, v.validity_years FROM certificate c
            JOIN course_version v ON v.course_version_id = c.course_version_id
            WHERE c.org_id=? AND c.person_id=?
            ORDER BY c.issued_at DESC`, [org_id, person_id]);
    const states = [];
    for (const row of rows) {
        const pointer = await dblayer.getQueryOrThrow(
            "SELECT course_version_id FROM course_pointer WHERE org_id=? AND course_code=?",
            [org_id, row.course_code]);
        const superseded = pointer.length && pointer[0].course_version_id != row.course_version_id;
        const expired = row.expires_on && row.expires_on < _today();
        const daysLeft = row.expires_on ?
            Math.round((Date.parse(`${row.expires_on}T00:00:00Z`) - Date.now())/86400000) : null;
        states.push({certificate_id: row.certificate_id, course_code: row.course_code,
            title: row.title, version: row.version, issued_at: row.issued_at, expires_on: row.expires_on,
            verification_code: row.verification_code, external: Boolean(row.external),
            verified_by: row.verified_by, state: expired ? "expired" : (superseded ? "superseded" : "valid"),
            days_left: daysLeft, warning: (daysLeft !== null && daysLeft <= 90 && !expired) ?
                (daysLeft <= 7 ? 7 : daysLeft <= 30 ? 30 : 90) : null});
    }
    return states;
}

/**
 * The self-serve training record (P5 item 4): the person takes it with them,
 * which is the entire point of a certificate. Includes only what the owner may
 * see — their own attempts are theirs; nobody else's read reaches them.
 */
exports.exportRecordAsync = async function(org_id, person_id) {
    const person = await spine.getPersonAsync(person_id);
    const certificates = await exports.certificatesForPersonAsync(org_id, person_id);
    const events = await dblayer.getQueryOrThrow(
        `SELECT e.* FROM course_progress_event e
            JOIN course_version v ON v.course_version_id = e.course_version_id
            WHERE e.org_id=? AND e.person_id=? ORDER BY e.recorded_at ASC`, [org_id, person_id]);
    const byCourse = {};
    for (const event of events) {
        const row = byCourse[event.course_code] || (byCourse[event.course_code] = {
            course_code: event.course_code, events: []});
        row.events.push({kind: event.kind, module_id: event.module_id,
            payload: _json(event.payload), recorded_at: event.recorded_at});
    }
    return {exported_at: _today(), person: {person_id, display_name: person?.display_name || null,
        email: person?.email || null}, certificates, courses: Object.values(byCourse)};
}

/**
 * Public verification (P5 item 2): a code proves a certificate exists and
 * discloses nothing else about the person. The public PAGE is an N3-ladder
 * surface and lands with the wiki module; this op is what it will render.
 *
 * @param {string} code The verification code
 * @returns {object} {exists, course_title, issued_at, expires_on, state}
 */
exports.verifyCertificateAsync = async function(code) {
    if (!code) throw new Error("A verification code is required.");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT c.*, v.title, v.version FROM certificate c
            JOIN course_version v ON v.course_version_id = c.course_version_id
            WHERE c.verification_code=?`, [code]);
    if (!rows.length) return {exists: false};
    const row = rows[0];
    return {exists: true, course_title: row.title, course_version: row.version,
        issued_at: row.issued_at, expires_on: row.expires_on,
        state: row.expires_on && row.expires_on < _today() ? "expired" : row.status};
}

// ---------------------------------------------------------------------------
// the HR/lead side (P6) — completion status only, by name, and only that
// ---------------------------------------------------------------------------

/**
 * The tracking board. The asymmetry this module states out loud: completion is
 * per-person visible, and everything past it is not (P6). Scores, attempts and
 * time-per-module never appear in this read. Overdue rows name the person
 * because statutory obligation is the reason — and deadlines pause during
 * approved leave, read from J3 rather than re-decided.
 *
 * @param {object} request {org_id, actor_person_id}
 * @returns {object} {summary, overdue, expiring, rows}
 */
exports.trackingAsync = async function(request) {
    const grants = await permissions.activeGrantsAsync(request.org_id, request.actor_person_id,
        {capability: "training.track"});
    if (!grants.length) throw Object.assign(
        new Error("training.track is required to read the training tracking board."),
        {decision: {reason: "training.track is required to read the training tracking board."}});
    const orgScoped = grants.some(grant => grant.scope_type == capabilities.SCOPES.ORG);

    const people = orgScoped ? await spine.rosterAsOfAsync(request.org_id) :
        await spine.directReportsAsOfAsync(request.org_id, request.actor_person_id);
    const personIds = people.map(row => row.person_id);
    if (!personIds.length) return {summary: _emptySummary(), overdue: [], expiring: [], rows: []};

    const placeholders = personIds.map(_ => "?").join(",");
    const assignments = await dblayer.getQueryOrThrow(
        `SELECT a.*, v.title, v.kind FROM course_assignment a
            LEFT JOIN course_version v ON v.course_version_id =
                COALESCE(a.course_version_id,
                    (SELECT course_version_id FROM course_pointer p
                        WHERE p.org_id=a.org_id AND p.course_code=a.course_code))
            WHERE a.org_id=? AND a.status='assigned' AND a.person_id IN (${placeholders})
            ORDER BY a.due_date ASC, a.assigned_at ASC`,
        [request.org_id, ...personIds]);
    const certs = await dblayer.getQueryOrThrow(
        `SELECT c.* FROM certificate c WHERE c.org_id=? AND c.status='valid'
            AND c.expires_on IS NOT NULL AND c.person_id IN (${placeholders})`,
        [request.org_id, ...personIds]);

    const names = Object.fromEntries(people.map(row => [row.person_id,
        row.display_name || row.person_id]));
    const today = _today();
    const rows = [];
    for (const assignment of assignments) {
        const id = assignment.course_version_id || (await _pointerAsync(null, assignment.org_id, assignment.course_code)).course_version_id;
        const version = await _versionByIdAsync(assignment.org_id, id);
        const events = await _eventsForAsync(assignment.org_id, assignment.person_id, version);
        const projected = _project(version, events);
        const due = await _effectiveDue(assignment);
        rows.push({person_id: assignment.person_id, name: names[assignment.person_id],
            course_code: assignment.course_code, title: assignment.title, kind: assignment.kind,
            reason: assignment.reason, source_rule: assignment.source_rule,
            due_date: assignment.due_date, effective_due: due.effective_due,
            leave_days: due.leave_days, modules: projected.modules,
            state: projected.course_passed ? "complete" : (due.effective_due < today ? "overdue" : "open"),
            overdue_by_days: due.effective_due < today ?
                Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due.effective_due}T00:00:00Z`))/86400000) : 0});
    }
    const expiring = certs.map(cert => {
        const daysLeft = Math.round((Date.parse(`${cert.expires_on}T00:00:00Z`) - Date.now())/86400000);
        return {person_id: cert.person_id, name: names[cert.person_id], course_code: cert.course_code,
            expires_on: cert.expires_on, days_left: daysLeft};
    }).filter(row => row.days_left >= 0).sort((a, b) => a.days_left - b.days_left);

    return {summary: {assigned: rows.length, complete: rows.filter(r => r.state == "complete").length,
            open: rows.filter(r => r.state == "open").length,
            overdue: rows.filter(r => r.state == "overdue").length,
            certificates_expiring: expiring.length},
        overdue: rows.filter(r => r.state == "overdue"),
        expiring, rows};
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function _assertCourseCode(code) {
    if (typeof code != "string" || !/^[a-z0-9-]{2,64}$/.test(code)) throw new Error(
        "course_code must be lowercase letters, digits and dashes (2-64).");
}

function _requiredText(value, label) {
    if (typeof value != "string" || !value.trim()) throw new Error(`${label} is required.`);
    return value.trim();
}

function _courseTargets(values = [], label) {
    if (!Array.isArray(values)) throw new Error(`${label} must be an array of names.`);
    return [...new Set(values.map(value => _requiredText(value, label)))];
}

function _courseQuestion(question, ids) {
    const id = _requiredText(question?.id, "Question id");
    if (ids.has(id)) throw new Error(`Duplicate question id ${id}.`);
    ids.add(id);
    const text = _requiredText(question.text, "Question text");
    const answer = _requiredText(question.answer, "Correct answer");
    const type = question.type ?? "choice";
    if (type == "text") return {id, type, text, answer};
    if (!["choice", "scale"].includes(type)) throw new Error(`Unknown question type for ${id}.`);
    if (!Array.isArray(question.options) || question.options.length < 2)
        throw new Error(`Question ${id} needs at least two options.`);
    const codes = new Set();
    const options = question.options.map(option => {
        const code = _requiredText(option?.code, "Option code");
        if (codes.has(code)) throw new Error(`Duplicate option code in question ${id}.`);
        codes.add(code);
        return {code, text: _requiredText(option.text, "Option text")};
    });
    if (!codes.has(answer)) throw new Error(`Question ${id} has no option matching its answer.`);
    return {id, type, text, options, answer};
}

function _validateCourse(request) {
    const title = _requiredText(request?.title, "Course title");
    _assertCourseCode(request.course_code);
    if (!COURSE_KINDS.includes(request.kind)) throw new Error(
        `kind must be one of ${COURSE_KINDS.join(", ")}.`);
    if (!Array.isArray(request.modules) || !request.modules.length) throw new Error("A course needs at least one module.");
    const ids = new Set();
    const modules = request.modules.map(module => {
        const id = _requiredText(module?.id, "Module id");
        if (ids.has(id)) throw new Error(`Duplicate module id ${id}.`);
        ids.add(id);
        if (!Number.isInteger(module.minutes) || module.minutes < 0) throw new Error(
            `Module ${module.id} needs a non-negative integer minutes estimate.`);
        const questions = module.questions === undefined ? [] : module.questions;
        if (!Array.isArray(questions)) throw new Error(`Module ${id} needs a list of questions.`);
        const questionIds = new Set();
        return {...module, id, title: _requiredText(module.title, "Module title"),
            questions: questions.map(question => _courseQuestion(question, questionIds))};
    });
    const hasQuestions = modules.some(module => module.questions.length);
    if (hasQuestions && (!Number.isInteger(request.pass_mark) || request.pass_mark < 1 || request.pass_mark > 100))
        throw new Error("A course with questions needs a pass_mark between 1 and 100.");
    if (request.validity_years !== undefined && request.validity_years !== null &&
        (!Number.isInteger(request.validity_years) || request.validity_years < 1 ||
            Date.now() + request.validity_years*365*86400000 >= Date.UTC(10000, 0)))
        throw new Error("validity_years, when set, must be a positive integer.");
    return {title, modules, kind: request.kind, validity_years: request.validity_years,
        pass_mark: hasQuestions ? request.pass_mark : null,
        jurisdictions: [...new Set(_courseTargets(request.jurisdictions, "Jurisdictions").map(code => code.toUpperCase()))],
        recommended_roles: _courseTargets(request.recommended_roles, "Recommended roles")};
}

function _assertISODate(date, label="date") {
    if ((typeof date != "string") || (!ISO_DATE.test(date))) throw new Error(
        `${label} must be an ISO calendar date (YYYY-MM-DD), got ${JSON.stringify(date)}.`);
    return date;
}

async function _pointerAsync(exec, org_id, course_code) {
    const rows = exec ? await exec.getQuery(
        "SELECT * FROM course_pointer WHERE org_id=? AND course_code=?", [org_id, course_code]) :
        await dblayer.getQueryOrThrow(
        "SELECT * FROM course_pointer WHERE org_id=? AND course_code=?", [org_id, course_code]);
    return rows.length ? rows[0] : null;
}

async function _learnerAsync(org_id, person_id) {
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    if (!employment) throw new Error("You have no current employment in this organisation.");
    const grants = await permissions.activeGrantsAsync(org_id, person_id);
    return {jurisdiction: employment.jurisdiction,
        roles: new Set(grants.map(grant => grant.source_role).filter(Boolean))};
}

function _recommendationReason(version, learner) {
    if (version.kind != "optional") return null;
    const roles = JSON.parse(version.recommended_roles || "[]");
    const jurisdictions = JSON.parse(version.jurisdictions || "[]");
    if (!roles.length && !jurisdictions.length) return "Open to everyone in your organisation";
    if (roles.some(role => learner.roles.has(role))) return "Recommended for your role";
    // Legacy publishers stored codes as entered. Match those the same way
    // in the catalogue, course details and enrolment without altering history.
    if (learner.jurisdiction && jurisdictions.some(code => typeof code == "string" &&
        code.trim().toUpperCase() === learner.jurisdiction.trim().toUpperCase()))
        return "Recommended for your jurisdiction";
    return null;
}

async function _learnerVersionAsync(org_id, person_id, course_code, assignment) {
    const learner = await _learnerAsync(org_id, person_id);
    if (assignment === undefined) assignment = await _liveAssignmentAsync(org_id, person_id, course_code);
    const id = assignment?.course_version_id || (await _pointerAsync(null, org_id, course_code))?.course_version_id;
    const version = id && await _versionByIdAsync(org_id, id);
    if (!version || version.course_code != course_code || !["published", "superseded"].includes(version.status))
        throw new Error(`No published course ${course_code}.`);
    if (!assignment && !_recommendationReason(version, learner)) {
        // Passing closes the assignment. The player still returns to the
        // learner's completed detail, and a retried pass must remain idempotent.
        const completed = await dblayer.getQueryOrThrow(
            `SELECT v.* FROM course_assignment a JOIN course_version v ON v.org_id=a.org_id
                AND v.course_code=a.course_code AND v.course_version_id=a.course_version_id
                WHERE a.org_id=? AND a.person_id=? AND a.course_code=? AND a.status='completed'
                AND v.status IN ('published', 'superseded') ORDER BY a.completed_at DESC LIMIT 1`,
            [org_id, person_id, course_code]);
        if (!completed.length) throw new Error("This course is not available to you.");
        return completed[0];
    }
    return version;
}

async function _versionByIdAsync(org_id, course_version_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM course_version WHERE org_id=? AND course_version_id=?",
        [org_id, course_version_id]);
    return rows.length ? rows[0] : null;
}

function _moduleOf(version, module_id) {
    const module = (JSON.parse(version.modules)).find(m => m.id == module_id);
    if (!module) throw new Error(`Module ${module_id} is not part of ${version.course_code}.`);
    return module;
}

async function _liveAssignmentAsync(org_id, person_id, course_code) {
    return await _liveAssignmentViaAsync(null, org_id, person_id, course_code);
}

async function _liveAssignmentViaAsync(exec, org_id, person_id, course_code) {
    const sql = `SELECT * FROM course_assignment a WHERE org_id=? AND person_id=? AND course_code=?
        AND status='assigned' ORDER BY ${ASSIGNMENT_PRIORITY} LIMIT 1`;
    const rows = exec ? await exec.getQuery(sql, [org_id, person_id, course_code]) :
        await dblayer.getQueryOrThrow(sql, [org_id, person_id, course_code]);
    return rows.length ? rows[0] : null;
}

async function _eventsForAsync(org_id, person_id, version) {
    return await dblayer.getQueryOrThrow(
        `SELECT * FROM course_progress_event WHERE org_id=? AND person_id=? AND course_code=?
            AND course_version_id=? ORDER BY recorded_at ASC`,
        [org_id, person_id, version.course_code, version.course_version_id]);
}

async function _insertProgressEventViaAsync(exec, org_id, person_id, eventSpec) {
    if (eventSpec.client_event_id) {
        const existing = await exec.getQuery(
            "SELECT * FROM course_progress_event WHERE org_id=? AND person_id=? AND client_event_id=?",
            [org_id, person_id, eventSpec.client_event_id]);
        if (existing.length) return existing[0];      // the offline replay contract (A8)
    }
    const event = {progress_event_id: _uuid(), org_id, person_id,
        course_code: eventSpec.course_code, course_version_id: eventSpec.course_version_id,
        assignment_id: null, module_id: eventSpec.module_id || null, kind: eventSpec.kind,
        payload: JSON.stringify(eventSpec.payload ?? null), client_event_id: eventSpec.client_event_id || null,
        recorded_at: _now()};
    if (eventSpec.kind == "module_started") {
        const assignment = await _liveAssignmentViaAsync(exec, org_id, person_id, eventSpec.course_code);
        event.assignment_id = assignment?.assignment_id || null;
    }
    try {
        await exec.runCmd(`INSERT INTO course_progress_event (progress_event_id, org_id, person_id,
                course_code, course_version_id, assignment_id, module_id, kind, payload,
                client_event_id, recorded_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [event.progress_event_id, event.org_id, event.person_id, event.course_code,
                event.course_version_id, event.assignment_id, event.module_id, event.kind,
                event.payload, event.client_event_id, event.recorded_at]);
    } catch (err) {
        // the unique client index lost a cross-process race — the winner answers
        if (eventSpec.client_event_id) {
            const raced = await exec.getQuery(
                "SELECT * FROM course_progress_event WHERE org_id=? AND person_id=? AND client_event_id=?",
                [org_id, person_id, eventSpec.client_event_id]);
            if (raced.length) return raced[0];
        }
        throw err;
    }
    return event;
}

async function _entryForEventViaAsync(exec, progressEvent) {
    const payload = _json(progressEvent.payload) || {};
    if (!payload.entry_event_id) return null;
    const rows = await exec.getQuery(
        "SELECT * FROM time_entry_event WHERE entry_event_id=?", [payload.entry_event_id]);
    return rows.length ? rows[0] : null;
}

/** Grades one attempt: score as a percentage of the module's questions. */
function _grade(module, answers) {
    const questions = module.questions || [];
    let correct = 0;
    for (const question of questions) if (answers?.[question.id] === question.answer) correct++;
    return Math.round(correct / questions.length * 100);
}

async function _uniqueVerificationCodeAsync(exec) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = serverutils.generateUUID(false).replace(/-/g, "").substring(0, 12).toUpperCase();
        const rows = await exec.getQuery("SELECT certificate_id FROM certificate WHERE verification_code=?", [code]);
        if (!rows.length) return code;
    }
    throw new Error("Could not allocate a unique verification code.");
}

/** A passing quiz unlocks completion. Keep the module resumable until its
 * completion event and training time have committed together. */
function _project(version, events) {
    const definitions = JSON.parse(version.modules);
    const modules = Object.fromEntries(definitions.map(module => [module.id, "not_started"]));
    const quizPassed = new Set(), completed = new Set(), seconds = new Map();
    let bestScore = null, passedAt = null;
    for (const event of events) {
        const payload = _json(event.payload) || {}, id = event.module_id;
        switch (event.kind) {
            case "module_saved":
            case "module_completed":
                seconds.set(id, (seconds.get(id) || 0) + (payload.elapsed_seconds || 0));
                if (event.kind == "module_completed") completed.add(id);
                if (modules[id] == "not_started") modules[id] = "started";
                break;
            case "module_started":
                if (modules[id] == "not_started") modules[id] = "started";
                break;
            case "attempt_scored":
                if (payload.passed) quizPassed.add(id);
                modules[id] = quizPassed.has(id) ? "started" : "failed";
                break;
            case "course_passed":
                bestScore = payload.score ?? bestScore; passedAt = event.recorded_at;
                break;
        }
    }
    // A legacy course pass is final. Before certification, neither a grade
    // alone nor a historical ungraded completion of a quiz is sufficient.
    for (const {id, questions} of definitions)
        if (passedAt || (completed.has(id) && (!questions?.length || quizPassed.has(id)))) modules[id] = "passed";
    return {modules, best_score: bestScore, course_passed: Boolean(passedAt), passed_at: passedAt,
        seconds, quizPassed, logged_seconds: [...seconds.values()].reduce((total, value) => total + value, 0)};
}

/** P6: deadlines pause during approved leave — projected, never stored. */
async function _effectiveDue(assignment) {
    if (!assignment.due_date) return {effective_due: assignment.due_date, leave_days: 0};
    const assignedOn = assignment.assigned_at ? new Date(assignment.assigned_at*1000)
        .toISOString().substring(0, 10) : assignment.due_date;
    const approved = await leave.approvedLeaveForAsync(assignment.org_id,
        [assignment.person_id], assignedOn, assignment.due_date);
    let leaveDays = 0;
    for (const row of approved) {
        const from = Math.max(Date.parse(`${assignedOn}T00:00:00Z`),
            Date.parse(`${row.from_date}T00:00:00Z`));
        const to = Math.min(Date.parse(`${assignment.due_date}T00:00:00Z`),
            Date.parse(`${row.to_date}T00:00:00Z`));
        if (to >= from) leaveDays += Math.round((to - from)/86400000) + 1;
    }
    const effective = leaveDays ? new Date(Date.parse(`${assignment.due_date}T00:00:00Z`)
        + leaveDays*86400000).toISOString().substring(0, 10) : assignment.due_date;
    return {effective_due: effective, leave_days: leaveDays};
}

function _catalogueCard(version, events, projected = _project(version, events)) {
    const modules = JSON.parse(version.modules);
    const remaining = modules.filter(module => !["passed", "completed"].includes(projected.modules[module.id]));
    const next = remaining.find(module => ["started", "failed"].includes(projected.modules[module.id])) || remaining[0];
    return {..._versionCard(version),
        modules_total: modules.length, modules_done: modules.length - remaining.length,
        next_module: next?.id || null, next_module_title: next?.title || null,
        logged_seconds: projected.logged_seconds,
        state: projected.course_passed ? "passed" : (events.length ? "in_progress" : "not_started")};
}

function _versionCard(version) {
    return {course_code: version.course_code, version: version.version, title: version.title,
        kind: version.kind, pass_mark: version.pass_mark, validity_years: version.validity_years,
        modules: JSON.parse(version.modules).length,
        minutes: JSON.parse(version.modules).reduce((sum, m) => sum + (m.minutes || 0), 0),
        jurisdictions: JSON.parse(version.jurisdictions || "[]"),
        recommended_roles: JSON.parse(version.recommended_roles || "[]"),
        published_at: version.published_at};
}

const _json = value => {if (!value) return null; try {return JSON.parse(value);} catch {return null;}};

const _emptySummary = _ => ({assigned: 0, complete: 0, open: 0, overdue: 0, certificates_expiring: 0});

exports.TRAINING_CATEGORY = TRAINING_CATEGORY;
exports.COURSE_KINDS = COURSE_KINDS;
exports.INVALIDATIONS = INVALIDATIONS;

/**
 * Tests P — the training & certificates backend: versioned course publish with
 * the publisher's stated invalidation choice, assignment with a visible reason,
 * the append-only progress ledger (save & resume IS the ledger), training time
 * landing on the timesheet as a training-category entry, certificates as
 * records with a verification code, and the P6 tracking board where completion
 * status is visible by name and everything past it is not.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests training
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const training = require(`${TELEWORKR_CONSTANTS.LIBDIR}/training.js`);
const trainingapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/training.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Training test failed: ${label} ${detail||""}`);}
}

const _today = () => new Date().toISOString().substring(0, 10);
const _inDays = days => new Date(Date.now() + days*86400000).toISOString().substring(0, 10);

const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 80)}`, true);}
}

const _modules = () => [
    {id: "m1", title: "What counts as client data", minutes: 9,
        questions: [{id: "m1q1", text: "Is a client list client data?", type: "choice",
            options: [{code: "a", text: "Yes"}, {code: "b", text: "No"}], answer: "a"}]},
    {id: "m2", title: "Storing and sharing it", minutes: 15,
        questions: [{id: "m2q1", text: "Encrypt at rest?", type: "choice",
            options: [{code: "a", text: "Always"}, {code: "b", text: "Never"}], answer: "a"},
            {id: "m2q2", text: "Share links expire?", type: "choice",
                options: [{code: "a", text: "Yes"}, {code: "b", text: "No"}], answer: "a"}]}
];

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "training")) {
        LOG.console("Skipping training test case, not called.\n"); return true;
    }
    LOG.console("\nP training\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testPublishAndVersioning(w);
        await _testAssignment(w);
        await _testCatalogue(w);
        await _testPlayer(w);
        await _testCertificates(w);
        await _testTracking(w);
        await _testReissue(w);
        await _testManageList(w);
        await _testCatalogueProgress(w);
        await _testCheckpoint(w);
        await _testCourseEditor(w);
        await _testAssignmentAudience(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  training tests threw: ${err}\n`); LOG.error(`Training tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
        LOG.console(`\nTraining tests: ${passed} passed, ${failed} failed.\n`);
        return failed == 0;
    }
}

/** Publish, version immutability, and the publisher's invalidation choice. */
async function _testPublishAndVersioning(w) {
    LOG.console("\n publishing courses\n");
    await _checkThrows("a course without a title is refused",
        _ => training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
            course_code: "no-title", kind: "statutory", modules: _modules()}));
    await _checkThrows("a course with questions needs a pass mark",
        _ => training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
            course_code: "no-pass", title: "No pass", kind: "statutory", modules: _modules()}));
    await _checkThrows("an employee cannot publish",
        _ => training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.alice,
            course_code: "hcd", title: "Handling client data", kind: "statutory",
            modules: _modules(), pass_mark: 80, validity_years: 1}));

    const v1 = await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        course_code: "hcd", title: "Handling client data", kind: "statutory",
        modules: _modules(), pass_mark: 80, validity_years: 1,
        jurisdictions: ["IN"], recommended_roles: []});
    _check("publishing v1 returns version 1", v1.version == 1 && v1.reassigned == 0, JSON.stringify(v1));

    const v2 = await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        mode: "version", base_version_id: v1.course_version_id,
        course_code: "hcd", title: "Handling client data", kind: "statutory",
        modules: _modules(), pass_mark: 80, validity_years: 1, invalidates: "minor"});
    _check("a minor republish supersedes without reassigning",
        v2.version == 2 && v2.reassigned == 0 && v2.invalidates == "minor", JSON.stringify(v2));

    const rows = await dblayer.getQueryOrThrow(
        "SELECT status FROM course_version WHERE org_id=? AND course_code='hcd' ORDER BY version", [w.org_id]);
    _check("v1 is superseded, v2 is the pointer",
        rows[0].status == "superseded" && rows[1].status == "published",
        JSON.stringify(rows));
}

/** Manual assignment: reason required and visible, employment required. */
async function _testAssignment(w) {
    LOG.console("\n assigning courses\n");
    await _checkThrows("an assignment without a reason is refused (L2)",
        _ => training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.bob,
            subject_person_id: w.alice, course_code: "hcd", due_date: _inDays(10)}));
    await _checkThrows("an unknown course cannot be assigned",
        _ => training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.bob,
            subject_person_id: w.alice, course_code: "nope", due_date: _inDays(10),
            reason: "lead_suggested"}));
    await _checkThrows("an employee cannot assign",
        _ => training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.alice,
            subject_person_id: w.erin, course_code: "hcd", due_date: _inDays(10),
            reason: "lead_suggested"}));

    const assignment = await training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.bob,
        subject_person_id: w.alice, course_code: "hcd", due_date: _inDays(10),
        reason: "lead_suggested", source_rule: "Lead suggestion — onboarding"});
    _check("a lead can assign with a visible reason",
        assignment.reason == "lead_suggested" && assignment.due_date == _inDays(10),
        JSON.stringify(assignment));
    const auditRow = (await dblayer.getQueryOrThrow(
        "SELECT action, reason FROM audit_event WHERE org_id=? AND object_type='course_assignment'",
        [w.org_id]))[0];
    _check("the assignment is audited with its reason",
        auditRow?.action == "training.assigned" && auditRow.reason == "lead_suggested");
}

/** P2: assigned training and targeted recommendations. */
async function _testCatalogue(w) {
    LOG.console("\n the catalogue separates obligation from opportunity\n");
    await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        course_code: "facilitation", title: "Facilitating a remote workshop", kind: "optional",
        modules: [{id: "f1", title: "Room and rails", minutes: 20, questions: []}],
        recommended_roles: ["employee"]});
    await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        course_code: "other-jurisdiction", title: "Something for Japan", kind: "optional",
        modules: [{id: "o1", title: "Japanese data rules", minutes: 10, questions: []}],
        jurisdictions: ["JP"]});

    const alice = await training.catalogueForPersonAsync(w.org_id, w.alice);
    _check("the required band carries the rule behind it",
        alice.required.length == 1 && alice.required[0].course_code == "hcd" &&
        alice.required[0].source_rule == "Lead suggestion — onboarding" &&
        alice.required[0].state == "not_started" && alice.required[0].minutes == 24 &&
        alice.required[0].modules_total == 2 && alice.required[0].modules_done == 0,
        JSON.stringify(alice.required));
    _check("targeted recommendations match the learner's role or jurisdiction",
        alice.recommended.some(row => row.course_code == "facilitation" && /role/.test(row.recommendation_reason)) &&
        !alice.recommended.some(row => row.course_code == "other-jurisdiction"),
        JSON.stringify(alice.recommended));
    await _checkThrows("a restricted recommendation cannot be opened directly",
        _ => training.courseDetailAsync(w.org_id, w.alice, "other-jurisdiction"));
    await _checkThrows("a restricted recommendation cannot be self-enrolled",
        _ => training.startModuleAsync(w.org_id, w.alice, "other-jurisdiction", "o1"));
    await _checkThrows("the catalogue requires employment in the requested organisation",
        _ => training.catalogueForPersonAsync(w.org_id, "unaffiliated"));

    const local = await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        course_code: "local", title: "Local workshop", kind: "optional", jurisdictions: ["in", " IN "],
        modules: [{id: "l1", title: "Setup", minutes: 5, questions: []}]});
    const editor = await training.editCourseAsync(w.org_id, w.carol, "local");
    _check("new jurisdiction codes are normalized and deduplicated", editor.course.jurisdictions.join() === "IN");
    await dblayer.runCmdOrThrow("UPDATE course_version SET jurisdictions=? WHERE org_id=? AND course_version_id=?",
        [JSON.stringify([" in "]), w.org_id, local.course_version_id]);
    const unassigned = await training.catalogueForPersonAsync(w.org_id, w.erin);
    _check("a learner without assignments sees eligible legacy courses only",
        !unassigned.required.length && unassigned.recommended.some(row => row.course_code == "local") &&
        !unassigned.recommended.some(row => ["other-jurisdiction", "hcd"].includes(row.course_code)));
    _check("opening a recommendation uses the same eligibility rule",
        (await training.courseDetailAsync(w.org_id, w.erin, "local")).course.title == "Local workshop");

    const detail = await training.courseDetailAsync(w.org_id, w.alice, "hcd");
    _check("detail includes the module list and effective due date without grading keys",
        detail.modules.length == 2 && !("answer" in detail.modules[0].questions[0]) &&
        detail.assignment.effective_due == _inDays(10));
    _check("the detail states the failure policy before the first question",
        detail.course.pass_mark == 80 && /never visible to your manager/.test(detail.policy.failure) &&
        /paid working time/.test(detail.time_policy) &&
        detail.lead_sees.includes("Certificate and its expiry"),
        JSON.stringify(detail.policy));
}

async function _testCatalogueProgress(w) {
    LOG.console("\n catalogue progress and version pinning\n");
    const course = {org_id: w.org_id, actor_person_id: w.carol, course_code: "open",
        title: "Open workshop", kind: "optional", modules: [
            {id: "first", title: "First", minutes: 3}, {id: "last", title: "Last", minutes: 7}]};
    const original = await training.publishCourseAsync(course);
    const catalogue = person_id => training.catalogueForPersonAsync(w.org_id, person_id);
    const open = response => response.recommended.find(row => row.course_code == "open");
    let row = open(await catalogue(w.alice));
    _check("an untargeted optional course is open to everyone in the organisation",
        row?.modules_total == 2 && row.minutes == 10 && row.modules_done == 0 &&
        row.state == "not_started" && row.recommendation_reason && !("payload" in row));

    await training.startModuleAsync(w.org_id, w.alice, "open", "first");
    let alice = await catalogue(w.alice);
    _check("starting an optional course keeps it in recommendations only",
        open(alice)?.state == "in_progress" && !alice.required.some(item => item.course_code == "open"));
    await training.completeModuleAsync(w.org_id, w.alice,
        {course_code: "open", module_id: "first", elapsed_seconds: 35, client_event_id: "open-1"});
    row = open(await catalogue(w.alice));
    _check("optional progress and the next module are personal",
        row.modules_done == 1 && row.next_module == "last" && row.logged_seconds == 35 &&
        open(await catalogue(w.erin)).state == "not_started");
    await training.startModuleAsync(w.org_id, w.alice, "open", "last");
    await training.completeModuleAsync(w.org_id, w.alice,
        {course_code: "open", module_id: "last", elapsed_seconds: 65, client_event_id: "open-2"});
    await training.passCourseAsync(w.org_id, w.alice, "open");
    row = open(await catalogue(w.alice));
    _check("completed eligible courses retain their progress without scores or answers",
        row?.state == "passed" && row.modules_done == 2 && !row.next_module && row.logged_seconds == 100 &&
        !("score" in row) && !("answers" in row));

    await training.startModuleAsync(w.org_id, w.erin, "open", "first");
    await training.publishCourseAsync({...course, mode: "version", base_version_id: original.course_version_id,
        invalidates: "minor", title: "Updated workshop",
        jurisdictions: ["IN"], modules: [{id: "first", title: "New first", minutes: 6}]});
    const pinned = open(await catalogue(w.erin));
    const detail = await training.courseDetailAsync(w.org_id, w.erin, "open");
    _check("a minor revision preserves the in-progress course and its detail",
        pinned.version == 1 && pinned.modules_total == 2 && pinned.minutes == 10 &&
        detail.course.version == 1 && detail.modules.length == 2 && detail.modules[0].state == "started");
    row = open(await catalogue(w.alice));
    _check("a new eligible version never inherits old module or completion events",
        row.version == 2 && row.modules_done == 0 && row.state == "not_started" &&
        row.logged_seconds == 0 && /jurisdiction/.test(row.recommendation_reason));
    await training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.bob,
        subject_person_id: w.erin, course_code: "open", due_date: _inDays(4), reason: "manual"});
    const erin = await catalogue(w.erin);
    _check("manual assignment takes precedence without duplicate recommendations",
        erin.required.filter(item => item.course_code == "open" && item.version == 2).length == 1 && !open(erin));
}

async function _testCheckpoint(w) {
    const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/trainingpost.js`);
    const course_code = "checkpoints", module_id = "m2";
    const version = await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol, course_code,
        title: "Save and resume", kind: "optional", pass_mark: 100, modules: _modules()});
    const save = args => post.doService({org: w.org_id, id: `alice.${w.stamp}@example.invalid`, op: "save_progress",
        course_code, module_id, elapsed_seconds: 40, answers: {m2q2: "a"}, client_event_id: "checkpoint", ...args});
    const read = person => training.courseDetailAsync(w.org_id, person, course_code);
    const finish = id => training.completeModuleAsync(w.org_id, w.alice, {course_code, module_id,
        elapsed_seconds: 25, client_event_id: id});
    _check("cannot save a course before enrolment", !(await save()).result);
    await training.startModuleAsync(w.org_id, w.alice, course_code, module_id);
    _check("checkpoint rejects other modules' answers and invalid options",
        !(await save({answers: {m1q1: "a"}})).result && !(await save({answers: {m2q2: "c"}})).result);
    _check("saved checkpoint can be safely retried", (await save()).result && (await save()).result);
    const draft = await read(w.alice);
    _check("launching the second module first resumes it with saved answers and time",
        draft.course.next_module == module_id && draft.modules[1].state == "started" &&
        draft.modules[1].saved_answers.m2q2 == "a" && draft.modules[1].logged_seconds == 40);
    _check("another learner cannot see the checkpoint",
        !Object.keys((await read(w.erin)).modules[1].saved_answers).length);
    _check("an unsubmitted answer never enters the immutable ledger",
        !(await dblayer.getQueryOrThrow(`SELECT * FROM course_progress_event
            WHERE org_id=? AND course_code=? AND payload LIKE '%m2q2%'`, [w.org_id, course_code])).length);
    await _checkThrows("a quiz must pass before logging completion", _ => finish("skip-quiz"));
    await training.saveAttemptAsync(w.org_id, w.alice, {course_code, module_id,
        answers: {m2q1: "a", m2q2: "a"}, elapsed_seconds: 10, client_event_id: "grade"});
    const quiz = (await read(w.alice)).modules[1];
    _check("leaving after grading still offers the completion action", quiz.quiz_passed && quiz.state == "started");
    await _checkThrows("a checkpoint ID cannot be reused for completion", _ => finish("checkpoint"));
    await Promise.all([finish("done-1"), finish("done-2")]);
    const completed = await read(w.alice);
    _check("completion clears private answers and books only incremental time",
        completed.modules[1].state == "passed" && completed.course.logged_seconds == 65 &&
        !Object.keys(completed.modules[1].saved_answers).length &&
        (await dblayer.getQueryOrThrow(`SELECT SUM(duration_seconds) AS total FROM time_entry_event
            WHERE org_id=? AND person_id=? AND category='training' AND note LIKE '%checkpoints%'`,
            [w.org_id, w.alice]))[0].total == 65);
    _check("a late checkpoint cannot reopen completed work", !(await save({client_event_id: "late"})).result);

    const legacy = async (kind, id) => dblayer.runCmdOrThrow(`INSERT INTO course_progress_event
        (progress_event_id, org_id, person_id, course_code, course_version_id, module_id, kind, recorded_at)
        VALUES (?,?,?,?,?,?,?,?)`, [kind + w.stamp, w.org_id, w.alice, course_code,
            version.course_version_id,
            id, kind, Math.floor(Date.now()/1000)]);
    await legacy("module_completed", "m1");
    _check("legacy completions without a grade can be reopened", (await read(w.alice)).modules[0].state == "started" &&
        (await training.startModuleAsync(w.org_id, w.alice, course_code, "m1")).assignment);
    await _checkThrows("legacy ungraded completion cannot issue a certificate",
        _ => training.passCourseAsync(w.org_id, w.alice, course_code));
    await legacy("course_passed", null);
    _check("a previously certified course stays complete", (await read(w.alice)).modules.every(m => m.state == "passed"));
}

/** P4: the player — attempts, completion writing training time, the pass. */
async function _testPlayer(w) {
    LOG.console("\n the player\n");
    await _checkThrows("a statutory course cannot be self-enrolled",
        _ => training.startModuleAsync(w.org_id, w.erin, "hcd", "m1"));

    const started = await training.startModuleAsync(w.org_id, w.alice, "hcd", "m1");
    _check("starting pins the version onto the assignment",
        started.assignment.course_version_id && started.progress_event.kind == "module_started");

    await _checkThrows("an unknown module is refused",
        _ => training.saveAttemptAsync(w.org_id, w.alice, {course_code: "hcd", module_id: "m9",
            answers: {}, elapsed_seconds: 60, client_event_id: "a-unknown"}));

    const fail = await training.saveAttemptAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m1", answers: {m1q1: "b"}, elapsed_seconds: 60, client_event_id: "a-fail"});
    _check("a wrong answer fails below the pass mark", fail.score == 0 && fail.passed === false);

    const retry = await training.saveAttemptAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m1", answers: {m1q1: "b"}, elapsed_seconds: 60, client_event_id: "a-fail"});
    _check("an attempt replay returns the stored attempt, not a duplicate",
        retry.progress_event.progress_event_id == fail.progress_event.progress_event_id &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM course_progress_event WHERE org_id=? AND client_event_id='a-fail'",
            [w.org_id]))[0].c == 1);

    const pass = await training.saveAttemptAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m1", answers: {m1q1: "a"}, elapsed_seconds: 90, client_event_id: "a-pass"});
    _check("a passing attempt is at or above the pass mark", pass.score == 100 && pass.passed === true);

    const done = await training.completeModuleAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m1", elapsed_seconds: 420, client_event_id: "a-m1-done"});
    const entry = (await dblayer.getQueryOrThrow(
        "SELECT * FROM time_entry_event WHERE org_id=? AND person_id=? AND category='training'",
        [w.org_id, w.alice]))[0];
    _check("completing a module writes a training-category time entry",
        entry && entry.duration_seconds == 420 && /hcd/.test(entry.note),
        JSON.stringify(entry));
    const replay = await training.completeModuleAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m1", elapsed_seconds: 420, client_event_id: "a-m1-done"});
    _check("a completion replay returns the stored pair without a second time entry",
        replay.progress_event.progress_event_id == done.progress_event.progress_event_id &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM time_entry_event WHERE org_id=? AND category='training' AND note LIKE '%hcd%'",
            [w.org_id]))[0].c == 1);

    await _checkThrows("passing before all modules are passed is refused",
        _ => training.passCourseAsync(w.org_id, w.alice, "hcd"));

    await training.saveAttemptAsync(w.org_id, w.alice, {course_code: "hcd", module_id: "m2",
        answers: {m2q1: "a", m2q2: "a"}, elapsed_seconds: 300, client_event_id: "a-m2-pass"});
    await training.completeModuleAsync(w.org_id, w.alice, {course_code: "hcd",
        module_id: "m2", elapsed_seconds: 600, client_event_id: "a-m2-done"});

    const certificate = await training.passCourseAsync(w.org_id, w.alice, "hcd");
    _check("passing issues a certificate pinned to the version passed",
        certificate.verification_code && certificate.course_version_id,
        JSON.stringify(certificate));
    _check("the assignment is closed by the pass",
        (await dblayer.getQueryOrThrow(
            "SELECT status FROM course_assignment WHERE org_id=? AND person_id=? AND course_code='hcd'",
            [w.org_id, w.alice]))[0].status == "completed");
    const completed = await training.courseDetailAsync(w.org_id, w.alice, "hcd");
    const retried = await training.passCourseAsync(w.org_id, w.alice, "hcd");
    _check("the player can return to completed statutory detail and retry the pass",
        completed.course.state == "passed" && completed.modules.length == 2 &&
        retried.certificate_id == certificate.certificate_id);

    const verified = await training.verifyCertificateAsync(certificate.verification_code);
    _check("verification proves existence and discloses nothing else",
        verified.exists === true && verified.course_title == "Handling client data" &&
        !verified.person_id && !verified.person_name, JSON.stringify(verified));
}

/** P5: certificates as records, with the expiry countdown state. */
async function _testCertificates(w) {
    LOG.console("\n certificates\n");
    const certificates = await training.certificatesForPersonAsync(w.org_id, w.alice);
    _check("the certificate list carries the countdown state",
        certificates.length == 1 && certificates[0].course_code == "hcd" &&
        certificates[0].state == "valid" && certificates[0].days_left > 300 &&
        certificates[0].warning === null,   // a full year out: warned at 90/30/7, not yet
        JSON.stringify(certificates));

    const exported = await training.exportRecordAsync(w.org_id, w.alice);
    _check("the export is the portable record — person, certificates and the ledger",
        exported.certificates.length == 1 &&
        exported.courses.some(course => course.course_code == "hcd") &&
        exported.courses.find(course => course.course_code == "hcd").events.some(e =>
            e.kind == "course_passed"), JSON.stringify(exported.courses));
}

/** P6: tracking is completion status only, and leave pauses deadlines. */
async function _testTracking(w) {
    LOG.console("\n the tracking board\n");
    await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        course_code: "infosec", title: "Information security basics", kind: "statutory",
        modules: [{id: "i1", title: "Basics", minutes: 10, questions: []}], validity_years: 1});
    await training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        subject_person_id: w.alice, course_code: "infosec", due_date: _inDays(6),
        reason: "statutory", source_rule: "Statutory, India, refreshed annually"});
    // alice takes approved leave inside her training window — the deadline pauses
    await dblayer.runCmdOrThrow(`INSERT INTO leave_request (leave_request_id, org_id, person_id,
            leave_type, from_date, to_date, days_requested, days_deducted, status, created_at, submitted_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [`lv-${w.stamp}`, w.org_id, w.alice, "EL", _inDays(2), _inDays(3), 2, 2, "approved",
            Math.floor(Date.now()/1000), Math.floor(Date.now()/1000)]);

    await _checkThrows("an employee cannot read the tracking board",
        _ => training.trackingAsync({org_id: w.org_id, actor_person_id: w.alice}));

    const board = await training.trackingAsync({org_id: w.org_id, actor_person_id: w.carol});
    const row = board.rows.find(r => r.person_id == w.alice && r.course_code == "infosec");
    _check("the deadline pauses during approved leave, projected never stored",
        row.leave_days == 2 && row.effective_due == _inDays(8) &&
        row.due_date == _inDays(6), JSON.stringify(row));
    _check("completion status is visible, scores never are",
        row.state == "open" && !("score" in row) && !("attempts" in row),
        JSON.stringify(row));

    const leadBoard = await training.trackingAsync({org_id: w.org_id, actor_person_id: w.bob});
    _check("a lead sees only their direct reports",
        leadBoard.rows.every(r => [w.alice, w.erin].includes(r.person_id)),
        JSON.stringify(leadBoard.rows.map(r => r.name)));
}

/** A major version change reissues live assignments with a visible reason. */
async function _testReissue(w) {
    LOG.console("\n a material change reissues, silently it does not\n");
    await training.assignCourseAsync({org_id: w.org_id, actor_person_id: w.bob,
        subject_person_id: w.erin, course_code: "hcd", due_date: _inDays(20),
        reason: "statutory", source_rule: "Statutory, India, refreshed annually"});
    const {course} = await training.editCourseAsync(w.org_id, w.carol, "hcd");
    const result = await training.publishCourseAsync({org_id: w.org_id, actor_person_id: w.carol,
        mode: "version", base_version_id: course.course_version_id,
        course_code: "hcd", title: "Handling client data", kind: "statutory",
        modules: _modules(), pass_mark: 80, validity_years: 1, invalidates: "major"});
    _check("the major republish reissued the live assignment with a fresh due date and a reason",
        result.reassigned == 1 && result.invalidates == "major", JSON.stringify(result));
    const rows = await dblayer.getQueryOrThrow(
        "SELECT status, reason FROM course_assignment WHERE org_id=? AND course_code='hcd' AND status='assigned'",
        [w.org_id]);
    _check("the reissued assignment names the rule",
        rows.length == 1 && rows[0].reason == "course_reissued", JSON.stringify(rows));
}

/** The management list — an owner sees every published course's current state; nobody else can. */
async function _testManageList(w) {
    LOG.console("\n the management list\n");
    await _checkThrows("an employee with no training.publish grant cannot list courses to manage",
        _ => training.courseManageListAsync(w.org_id, w.alice));

    const board = await training.courseManageListAsync(w.org_id, w.carol);
    _check("the publish-time enums ride along, single-sourced",
        board.kinds.includes("statutory") && board.invalidations.includes("major"),
        JSON.stringify(board.kinds));

    const hcd = board.courses.find(c => c.course_code == "hcd");
    _check("a reissued course reports its current version, kind and the major invalidation",
        hcd?.version == 3 && hcd.kind == "statutory" && hcd.invalidates == "major" && hcd.assigned == 1,
        JSON.stringify(hcd));

    const infosec = board.courses.find(c => c.course_code == "infosec");
    _check("assigned counts reflect live assignments only",
        infosec?.assigned == 1, JSON.stringify(infosec));

    const optional = board.courses.find(c => c.course_code == "facilitation");
    _check("an unassigned optional course reports zero, not a missing field",
        optional?.assigned === 0, JSON.stringify(optional));
}

/** Creation and revision are separate operations, even on a stale editor. */
async function _testCourseEditor(w) {
    LOG.console("\n course editor and publication guards\n");
    const call = (op, data, who = "carol") => trainingapi.doService({
        op, org: w.org_id, id: `${who}.${w.stamp}@example.invalid`, ...data});
    const draft = {mode: "create", course_code: "editor-test", title: "  Client records  ",
        kind: "optional", modules: _modules().reverse(), pass_mark: 85, validity_years: 2,
        jurisdictions: [" IN ", "GB"], recommended_roles: ["employee"]};
    const first = await call("publish", draft);
    _check("the create operation publishes an independent first version",
        first.result && first.version == 1 && first.course_version_id && first.reassigned == 0, JSON.stringify(first));
    const code = {course_code: draft.course_code};
    const denied = await call("edit_course", code, "alice");
    _check("a learner cannot read the publisher definition or keys", !denied.result && !denied.course);
    const learner = await call("course", code, "alice");
    _check("learner detail still withholds the grading key",
        learner.result && !("answer" in learner.modules[0].questions[0]));
    const edit = await call("edit_course", code);
    const course = edit.course;
    _check("the editor loads the original order, keys, course settings and history",
        edit.result && course.course_version_id == first.course_version_id && course.version == 1 &&
        course.title == "Client records" && course.modules.map(item => item.id).join() == "m2,m1" &&
        course.modules[0].questions[1].answer == "a" && course.pass_mark == 85 && course.validity_years == 2 &&
        course.jurisdictions.join() == "IN,GB" && course.recommended_roles.join() == "employee" &&
        edit.history.length == 1 && edit.history[0].published_at);

    const duplicate = await call("publish", draft);
    const legacy = await call("publish", {...draft, mode: undefined});
    _check("a duplicate code never turns a new course into a revision",
        !duplicate.result && !legacy.result && /already in use/.test(duplicate.reason));
    const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/trainingpost.js`);
    const separate = await post.doService({...draft, op: "publish", org: w.org_id, id: `carol.${w.stamp}@example.invalid`,
        course_code: "second-editor-test", title: "Independent course"});
    const original = await call("edit_course", code);
    _check("publishing another course through POST leaves the first course and its history intact",
        separate.result && separate.version === 1 && separate.course_version_id !== first.course_version_id &&
        original.course.course_version_id === first.course_version_id && original.history.length === 1);
    const revision = {...draft, mode: "version", base_version_id: first.course_version_id,
        title: "Updated client records", modules: _modules(), invalidates: "minor"};
    const missing = await call("publish", {...revision, base_version_id: undefined});
    const mismatched = await call("publish", {...revision, course_code: "hcd"});
    const unknown = await call("publish", {...revision, course_code: "absent"});
    _check("a revision requires the matching published course and base version",
        !missing.result && !mismatched.result && !unknown.result);
    const second = await call("publish", revision);
    const stale = await call("publish", {...revision, title: "Stale draft"});
    _check("only the first concurrent editor can publish from a shared base",
        second.result && second.version == 2 && !stale.result && /changed/.test(stale.reason));
    const updated = await call("edit_course", code);
    const [previous] = await dblayer.getQueryOrThrow(
        "SELECT title, modules, status FROM course_version WHERE org_id=? AND course_version_id=?",
        [w.org_id, first.course_version_id]);
    _check("publishing preserves the prior contents and exposes a newest-first history",
        updated.course.course_version_id == second.course_version_id && updated.course.modules[0].id == "m1" &&
        updated.history.map(row => row.version).join() == "2,1" && updated.history[1].title == course.title &&
        previous.status == "superseded" && previous.title == course.title &&
        previous.modules == JSON.stringify(course.modules));
    const independent = await call("edit_course", {course_code: "hcd"});
    _check("other published content and history are unaffected",
        independent.course.version == 3 && independent.history.length == 3 &&
        independent.course.title == "Handling client data");

    const badQuestion = changes => [{...draft.modules[0],
        questions: [{...draft.modules[0].questions[0], ...changes}]}];
    for (const [label, changes] of [
        ["blank course title", {title: " "}], ["blank module title", {modules: [{id: "m1", title: " ", minutes: 2}]}],
        ["missing question text", {modules: badQuestion({text: " "})}],
        ["empty choice", {modules: badQuestion({options: [{code: "a", text: " "}, {code: "b", text: "B"}]})}],
        ["unknown answer", {modules: badQuestion({answer: "z"})}],
        ["invalid pass mark", {pass_mark: 101}], ["invalid validity", {validity_years: 0}],
        ["invalid jurisdictions", {jurisdictions: "IN"}], ["empty role", {recommended_roles: [" "]}],
        ["invalid reissue days", {reissue_days: 0}], ["invalid mode", {mode: "replace"}]
    ]) await _checkThrows(label, _ => training.publishCourseAsync({...draft, org_id: w.org_id,
        actor_person_id: w.carol, course_code: "invalid-course", ...changes}));
}

/** P6 resolves each audience on the server, including on retries. */
async function _testAssignmentAudience(w) {
    const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/trainingpost.js`);
    const actor = who => ({org: w.org_id, id: `${who}.${w.stamp}@example.invalid`});
    const options = who => trainingapi.doService({...actor(who), op: "assignment_options"});
    const course_code = "onboarding", reason = "Complete before handling customer records", due_date = _inDays(7);
    const assign = (who, target) => post.doService({...actor(who), op: "assign_audience",
        course_code, reason, due_date, ...target});
    const course = {org_id: w.org_id, actor_person_id: w.carol, course_code, kind: "optional",
        title: "Onboarding", modules: [{id: "intro", title: "Introduction", minutes: 5}]};
    const first = await training.publishCourseAsync(course);
    const lead = await options("bob"), admin = await options("dave"), hr = await options("carol");
    const employees = {group: "role:employee", expected_count: 2};
    _check("assignment options expose published titles and current group sizes to HR and admins",
        [hr, admin].every(board => board.result && board.courses.some(c => c.course_code == course_code &&
            c.title == course.title && !("modules" in c)) && board.people.length == 5 &&
            board.groups.some(g => g.key == "managers" && g.count == 1) &&
            board.groups.some(g => g.key == employees.group && g.count == 2)));
    _check("a lead's picker contains only direct reports and no groups",
        lead.result && !lead.groups.length && lead.people.map(p => p.person_id).sort().join() == [w.alice, w.erin].sort().join());
    _check("employees cannot enumerate or assign, and leads cannot expand their scope",
        !(await options("alice")).result && !(await assign("alice", {subject_person_id: w.erin})).result &&
        !(await assign("bob", {subject_person_id: w.carol})).result && !(await assign("bob", employees)).result);
    _check("invalid recipients, stale groups and invalid reasons or dates fail before writing",
        !(await assign("carol", {subject_person_id: "outside"})).result &&
        !(await assign("carol", {...employees, expected_count: 1})).result &&
        !(await assign("carol", {...employees, reason: " "})).result &&
        !(await assign("carol", {...employees, due_date: "2099-02-30"})).result &&
        !(await assign("carol", {...employees, due_date: _inDays(-1)})).result &&
        !(await dblayer.getQueryOrThrow("SELECT 1 FROM course_assignment WHERE org_id=? AND course_code=?",
            [w.org_id, course_code])).length);

    await training.startModuleAsync(w.org_id, w.alice, course_code, "intro");
    await training.publishCourseAsync({...course, mode: "version", invalidates: "minor",
        base_version_id: first.course_version_id, title: "Revised onboarding"});
    const result = await assign("carol", employees), replay = await assign("carol", employees);
    _check("role assignment is deduplicated by recipient and safe to retry",
        result.result && result.assigned == 2 && replay.result && replay.assigned == 0 && replay.skipped == 2);
    const alice = await training.catalogueForPersonAsync(w.org_id, w.alice);
    const assigned = alice.required.find(c => c.course_code == course_code);
    _check("promoting self-enrolment preserves the started version and displays the assignment reason",
        assigned?.version == 1 && assigned.state == "in_progress" && assigned.source_rule == reason &&
        assigned.due_date == due_date && !alice.recommended.some(c => c.course_code == course_code));
    const audit = await dblayer.getQueryOrThrow(`SELECT subject_person_id FROM audit_event WHERE org_id=?
        AND actor_person_id=? AND action='training.assigned' AND object_ref=? AND subject_person_id IS NOT NULL`,
        [w.org_id, w.carol, course_code]);
    _check("HR assignment writes one audit entry per recipient", audit.map(r => r.subject_person_id).sort().join() ==
        [w.alice, w.erin].sort().join());
    const managers = await assign("dave", {group: "managers", expected_count: 1});
    _check("the admin can target employees who manage current reports",
        managers.assigned == 1 && (await training.catalogueForPersonAsync(w.org_id, w.bob)).required
            .some(c => c.course_code == course_code));
    _check("a lead can assign another course to one report",
        (await assign("bob", {subject_person_id: w.erin, course_code: "facilitation"})).assigned == 1);
    await training.startModuleAsync(w.org_id, w.erin, course_code, "intro");
    await training.completeModuleAsync(w.org_id, w.erin, {course_code, module_id: "intro",
        elapsed_seconds: 15, client_event_id: "onboarding-complete"});
    await training.passCourseAsync(w.org_id, w.erin, course_code);
    const all = await assign("dave", {group: "all", expected_count: 5});
    _check("assigning to everyone skips existing obligations and the completed current version",
        all.assigned == 2 && all.skipped == 3 && !(await training.catalogueForPersonAsync(w.org_id, w.erin))
            .required.some(c => c.course_code == course_code));
    await permissions.grantAsync({org_id: w.org_id, person_id: w.dave, capability: "training.assign",
        scope_type: "org", effect: "deny", granted_by: w.carol});
    _check("an explicit deny still overrides admin role grants after the form was opened",
        !(await options("dave")).result && !(await assign("dave", {...employees, course_code: "editor-test"})).result);
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Training test ${stamp}`, home_jurisdiction: "IN"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        people[who] = await spine.createPersonAsync(
            {display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "IN",
        contract_type: "employee", valid_from: "2026-01-01", source: "manual",
        manager_person_id: who == "alice" || who == "erin" ? people.bob.person_id : null});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    for (const [who, role] of [["alice", "employee"], ["bob", "lead"], ["carol", "hr"],
        ["dave", "admin"], ["erin", "employee"]])
        await permissions.assignRoleAsync(org.org_id, people[who].person_id, role, from);

    return {org_id: org.org_id, stamp, ...Object.fromEntries(
        Object.entries(people).map(([name, person]) => [name, person.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["course_draft", "course_progress_event", "certificate", "course_assignment", "course_pointer",
        "course_version", "survey_response_event", "survey_invitation", "survey_pointer", "survey_version"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM time_entry_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM leave_request WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM task WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM working_window WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave", "erin"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

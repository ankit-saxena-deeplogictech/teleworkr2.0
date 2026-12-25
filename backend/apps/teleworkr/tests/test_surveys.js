/**
 * Tests Q — the survey domain's backend, and the anonymity contract it refuses
 * to break: the mode is fixed at publish, confidential responses carry no link
 * back to the person, anonymous mode writes no invitation at all, the cohort
 * floor is enforced at query level, distributions are counts never averages,
 * and only attributed text can be read by the owner, with reads logged.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests surveys
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const surveys = require(`${TELEWORKR_CONSTANTS.LIBDIR}/surveys.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/surveys.js`);
const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/surveyspost.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Survey test failed: ${label} ${detail||""}`);}
}

const _today = () => new Date().toISOString().substring(0, 10);
const _inDays = days => new Date(Date.now() + days*86400000).toISOString().substring(0, 10);
const _write = (w, op, fields, who="carol") => post.doService({
    op, org: w.org_id, id: `${who}.${w.stamp}@example.invalid`, ...fields});

const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 90)}`, true);}
}

const _sections = () => [
    {id: "s1", title: "Working patterns",
        questions: [
            {id: "q1", text: "My working hours suit the way my team works.", type: "scale",
                options: [{value: 1, label: "1 disagree"}, {value: 2, label: "2"},
                    {value: 3, label: "3 neutral"}, {value: 4, label: "4"}, {value: 5, label: "5 agree"}]},
            {id: "q2", text: "Which of these blocks you most often?", type: "choice",
                options: [{code: "a", text: "Meetings"}, {code: "b", text: "Approvals"},
                    {code: "c", text: "Tooling"}], free_text: false},
            {id: "q3", text: "Anything you'd change about how the team overlaps?", type: "text"}]},
    {id: "s2", title: "Load",
        questions: [{id: "q4", text: "I know what I'm meant to be working on.", type: "scale",
            options: [{value: 1, label: "1 disagree"}, {value: 2, label: "2"},
                {value: 3, label: "3 neutral"}, {value: 4, label: "4"}, {value: 5, label: "5 agree"}]}]}
];

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "surveys")) {
        LOG.console("Skipping surveys test case, not called.\n"); return true;
    }
    LOG.console("\nQ surveys\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testPublish(w);
        await _testModes(w);
        await _testResume(w);
        await _testQuestionnaire(w);
        await _testResults(w);
        await _testOwnerActions(w);
        await _testManageList(w);
        await _testBuilder(w);
        await _testClosedRuns(w);
        await _testRetainedResults(w);
        await _testSmallRuns(w);
        await _testLiveResults(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  survey tests threw: ${err}\n`); LOG.error(`Survey tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
        LOG.console(`\nSurvey tests: ${passed} passed, ${failed} failed.\n`);
        return failed == 0;
    }
}

/** Q5: publish, pre-publish checks, the anonymity mode is fixed by the event. */
async function _testPublish(w) {
    LOG.console("\n publishing surveys\n");
    await _checkThrows("a question naming another person blocks publish",
        _ => surveys.publishSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
            survey_code: "who-is", title: "Who is it", mode: "confidential",
            sections: [{id: "s", title: "S", questions: [{id: "q", text: "Which of your colleagues should be promoted?",
                type: "text"}]}], audience: {contract_types: ["employee"]},
            opens_on: _today(), closes_on: _inDays(5)}));

    const published = await surveys.publishSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "checkin", title: "Quarterly team check-in", mode: "confidential",
        sections: _sections(), audience: {contract_types: ["employee"]},
        opens_on: _today(), closes_on: _inDays(5)});
    _check("a confidential publish resolves invitations for everyone asked",
        published.invited == 6 && published.version == 1, JSON.stringify(published));
    _check("no warning for a cohort above the floor",
        !published.warnings.some(warning => warning.code == "cohort_below_floor"),
        JSON.stringify(published.warnings));

    const tiny = await surveys.publishSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "tiny", title: "Lead pulse", mode: "confidential",
        sections: _sections(), audience: {roles: ["lead"]},
        opens_on: _today(), closes_on: _inDays(5)});
    _check("a cohort below the floor is warned, not silently made",
        tiny.invited == 1 && tiny.warnings.some(warning => warning.code == "cohort_below_floor"),
        JSON.stringify(tiny.warnings));

    const anon = await surveys.publishSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "culture", title: "Culture, honestly", mode: "anonymous",
        sections: _sections(), audience: {contract_types: ["employee"]},
        opens_on: _today(), closes_on: _inDays(5)});
    _check("an anonymous publish writes no invitation rows at all",
        anon.invited == 0 &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM survey_invitation WHERE org_id=? AND survey_code='culture'",
            [w.org_id]))[0].c == 0);
}

/** Q1: what each mode actually promises — structurally, not procedurally. */
async function _testModes(w) {
    LOG.console("\n the anonymity modes\n");
    const confidential = await surveys.surveyForPersonAsync(w.org_id, w.alice, "checkin", "alice-token");
    _check("the questionnaire restates the mode on every page",
        /only grouped answers/.test(confidential.footer) && /Only the number/.test(confidential.free_text_warning) &&
        confidential.survey.mode == "confidential", JSON.stringify(confidential.footer));

    await _checkThrows("confidential answers need the client-held token",
        _ => surveys.saveAnswerAsync(w.org_id, w.alice, {survey_code: "checkin",
            question_id: "q1", value: 4, client_event_id: "no-token"}));

    await surveys.saveAnswerAsync(w.org_id, w.alice, {survey_code: "checkin", token: "alice-token",
        question_id: "q1", value: 4, client_event_id: "alice-q1"});
    const stored = (await dblayer.getQueryOrThrow(
        "SELECT * FROM survey_response_event WHERE org_id=? AND client_event_id='alice-q1'",
        [w.org_id]))[0];
    _check("a confidential answer carries no link back to the person",
        stored.person_id === null && stored.invitation_id === null &&
        stored.respondent_token == "alice-token", JSON.stringify(stored));

    const replay = await surveys.saveAnswerAsync(w.org_id, w.alice, {survey_code: "checkin",
        token: "alice-token", question_id: "q1", value: 4, client_event_id: "alice-q1"});
    _check("an answer replay returns the stored event, not a duplicate",
        replay.response_event_id == stored.response_event_id &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM survey_response_event WHERE org_id=? AND client_event_id='alice-q1'",
            [w.org_id]))[0].c == 1);

    await _checkThrows("a survey addressed only to leads refuses everyone else",
        _ => surveys.surveyForPersonAsync(w.org_id, w.alice, "tiny", "alice-token"));
}

async function _testResume(w) {
    const call = (op, extra={}) => api.doService({op, org: w.org_id, id: `alice.${w.stamp}@example.invalid`,
        survey_code: "checkin", survey_version: 1, token: "alice-token", ...extra});
    const save = (question_id, client_event_id, changes) => call("save_answer", {question_id, client_event_id, ...changes});
    const first = await call("survey");
    _check("resume includes the respondent's saved answer and survey version",
        first.result && first.answers.q1 === 4 && first.survey.version === 1);
    _check("the browser's scale input is validated and recorded as a number",
        (await save("q1", "scale-edit", {value: "3"})).result && (await call("survey")).answers.q1 === 3);
    _check("a retry key cannot return another answer or another token's event",
        !(await save("q1", "scale-edit", {value: 2})).result &&
        !(await save("q1", "scale-edit", {value: 3, token: "different-token"})).result);
    _check("invalid scale points, choices and empty text are refused",
        !(await save("q1", "wrong-scale", {value: "99"})).result &&
        !(await save("q2", "wrong-choice", {value: "x"})).result &&
        !(await save("q3", "wrong-text", {value: " "})).result);
    _check("stale versions cannot save or submit",
        !(await save("q1", "stale", {value: 2, survey_version: 2})).result &&
        !(await call("submit", {survey_version: 2})).result);
    await save("q2", "choice", {value: "a"});
    await save("q2", "choice-skip", {skipped: true});
    await save("q3", "text", {value: "Discard this edit"});
    await save("q3", "text-clear", {cleared: true});
    const resumed = await call("survey");
    _check("edits, skips and clears resolve to a single latest state per question",
        resumed.progress.answered_count == 1 && resumed.progress.completed_count == 2 &&
        resumed.progress.skipped.join() == "q2" && Object.keys(resumed.answers).join() == "q1");
    const other = await call("survey", {token: "different-token"});
    _check("another token sees neither draft answers nor progress",
        other.result && !other.progress.completed_count && !Object.keys(other.answers).length);
    await save("q2", "choice-replace", {value: "b"});
    const list = await call("list", {tokens: {checkin: "alice-token"}});
    const card = list.open.find(row => row.survey_code == "checkin");
    _check("a resumed card reports completion without exposing answer values",
        card.progress.answered_count == 2 && !card.progress.skipped.length && !card.answers && !card.progress.answers);
}

/** Q3: save as you go, skip is a first-class answer, editability follows the mode. */
async function _testQuestionnaire(w) {
    LOG.console("\n the questionnaire\n");
    const attributed = await surveys.publishSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "office", title: "Office days — Q3", mode: "attributed",
        sections: [{id: "s", title: "S", questions: [
            {id: "day", text: "Which days would you come in?", type: "choice", required: true,
                options: [{code: "mon", text: "Monday"}, {code: "tue", text: "Tuesday"}]},
            {id: "note", text: "Anything else?", type: "text"}]}],
        audience: {contract_types: ["employee"]},
        opens_on: _today(), closes_on: _inDays(5)});
    _check("attributed mode resolved invitations", attributed.invited == 6, JSON.stringify(attributed));

    await _checkThrows("a required question cannot be skipped in an attributed survey",
        _ => surveys.saveAnswerAsync(w.org_id, w.erin, {survey_code: "office",
            question_id: "day", skipped: true, client_event_id: "skip-required"}));

    await surveys.saveAnswerAsync(w.org_id, w.erin, {survey_code: "office",
        question_id: "note", skipped: true, client_event_id: "skip-note"});
    await surveys.saveAnswerAsync(w.org_id, w.erin, {survey_code: "office",
        question_id: "day", value: "tue", client_event_id: "answer-day"});
    _check("skip is recorded distinctly from not reaching the question",
        (await dblayer.getQueryOrThrow(
            "SELECT kind, question_id FROM survey_response_event WHERE org_id=? AND client_event_id='skip-note'",
            [w.org_id]))[0].kind == "skipped");

    await _checkThrows("submitting with a required question unanswered names the count",
        _ => surveys.submitSurveyAsync(w.org_id, w.alice, {survey_code: "office"}));

    const alice = await surveys.surveyForPersonAsync(w.org_id, w.alice, "office");
    const erin = await surveys.surveyForPersonAsync(w.org_id, w.erin, "office");
    _check("attributed answers and required state are scoped to the caller",
        alice.required_remaining == 1 && !alice.answers.day && erin.required_remaining == 0 && erin.answers.day == "tue");
    const concurrent = await Promise.allSettled([1,2].map(() =>
        surveys.submitSurveyAsync(w.org_id, w.erin, {survey_code: "office"})));
    _check("a double submit records one submission", concurrent.filter(result => result.status == "fulfilled").length == 1);
    const submitted = concurrent.find(result => result.status == "fulfilled").value;
    _check("confirmation states who sees results and when",
        submitted.results_visibility.includes("invited") && submitted.results_publish_on == _inDays(15));
    await _checkThrows("required answers cannot be cleared after submitting", _ =>
        surveys.saveAnswerAsync(w.org_id, w.erin, {survey_code: "office", question_id: "day", cleared: true}));
    _check("submission states editability follows from the mode",
        submitted.submitted === true && submitted.editable === true, JSON.stringify(submitted));
    const erinLink = (await dblayer.getQueryOrThrow(
        `SELECT e.* FROM survey_response_event e WHERE e.org_id=? AND e.client_event_id='answer-day'`,
        [w.org_id]))[0];
    _check("an attributed answer links the person and the invitation",
        erinLink.person_id == w.erin && erinLink.invitation_id, JSON.stringify(erinLink));

    const confidentialSubmit = await surveys.submitSurveyAsync(w.org_id, w.alice,
        {survey_code: "checkin", token: "alice-token"});
    await _checkThrows("a final confidential answer cannot be changed", _ =>
        surveys.saveAnswerAsync(w.org_id, w.alice, {survey_code: "checkin", token: "alice-token",
            question_id: "q1", value: 1, client_event_id: "late"}));
    await _checkThrows("a second token cannot resubmit a confidential invitation", _ =>
        surveys.submitSurveyAsync(w.org_id, w.alice, {survey_code: "checkin", token: "different-token"}));
    _check("a confidential submission is final — no link back, no editing",
        confidentialSubmit.editable === false &&
        (await dblayer.getQueryOrThrow(
            "SELECT status FROM survey_invitation WHERE org_id=? AND person_id=? AND survey_code='checkin'",
            [w.org_id, w.alice]))[0].status == "responded");
}

/** Q4: aggregate by construction — the floor, counts, and owner-only free text. */
async function _testResults(w) {
    LOG.console("\n results\n");
    await _checkThrows("results stay hidden while the survey is open",
        _ => surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.alice, survey_code: "checkin"}));

    await _write(w, "close", {survey_code: "tiny", version: 1});
    const low = await api.doService({org: w.org_id, id: `carol.${w.stamp}@example.invalid`,
        op: "results", survey_code: "tiny", version: 1});
    _check("a closed confidential run below the floor explains the shortfall without releasing answers",
        low.result && low.floor_met === false && low.floor == 5 && low.survey.status == "closed" &&
        low.participation?.required == 5 && low.participation.responded === 0 &&
        low.participation.remaining == 5 && low.participation.audience_too_small &&
        !("responded" in low) && !("distributions" in low) && !("response_rate" in low));

    // four more people answer and submit confidentially, on their own tokens
    for (const [who, token] of [["bob", "bob-token"], ["erin", "erin-token"],
        ["frank", "frank-token"], ["dave", "dave-token"]]) {
        await surveys.saveAnswerAsync(w.org_id, w[who], {survey_code: "checkin", token,
            question_id: "q1", value: 4, client_event_id: `${token}-q1`});
        await surveys.saveAnswerAsync(w.org_id, w[who], {survey_code: "checkin", token,
            question_id: "q3", value: "Private detail", client_event_id: `${token}-q3`});
        await surveys.submitSurveyAsync(w.org_id, w[who], {survey_code: "checkin", token});
    }
    await surveys.saveAnswerAsync(w.org_id, w.carol, {survey_code: "checkin", token: "unfinished",
        question_id: "q1", value: 1, client_event_id: "unsent-answer"});

    const checkin = {survey_code: "checkin", version: 1};
    const preview = await surveys.resultsAsync({...checkin, org_id: w.org_id, actor_person_id: w.carol});
    _check("a confidential preview leaves a full group for the final release",
        preview.response_rate.responded == 5 && preview.grouped_preview &&
        preview.distributions.every(d => d.suppressed && !d.counts.length));
    _check("results publication requires closing the survey", !(await _write(w, "publish_results", checkin)).result);
    _check("an employee cannot close a survey", !(await _write(w, "close", checkin, "alice")).result);
    _check("the owner can close the current publication", (await _write(w, "close", checkin)).result);
    await _checkThrows("closing does not release results to invitees", () =>
        surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.alice, survey_code: "checkin"}));
    _check("other publishers cannot publish a response in the owner's name",
        !(await _write(w, "publish_results", checkin, "dave")).result);
    const published = await _write(w, "publish_results", {...checkin,
        owner_response: "The 08:30 sync lands outside two people's windows. Rotating from next month."});
    _check("results publish with the owner response",
        published.result && published.results_published === true && published.owner_response_missing === false,
        JSON.stringify(published));

    const results = await surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.alice,
        survey_code: "checkin"});
    _check("five responses meet the floor and render",
        results.floor_met === true && results.response_rate.responded == 5,
        JSON.stringify(results.response_rate));
    const q1 = results.distributions.find(dist => dist.question_id == "q1");
    _check("distributions are counts, never averages",
        q1 && q1.counts.every(c => Number.isInteger(c.count)) && !("average" in results),
        JSON.stringify(q1));
    _check("free text is never handed to a non-owner",
        results.free_text === null);

    const owner = await surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "checkin"});
    _check("only submitted final answers count and drafts and edits stay out",
        q1.responded == 5 && q1.counts.map(c => c.count).join() == "0,0,1,4,0" && results.response_rate.rate == 83);
    _check("optional questions below five stay suppressed for the owner",
        owner.distributions.filter(d => d.question_id != "q1").every(d =>
            d.suppressed && d.responded === null && !d.counts.length));
    _check("confidential results never include private text or respondent keys",
        owner.free_text === null && !/Private detail|alice-token|person_id|invitation_id/.test(JSON.stringify(owner)));

    // five anonymous respondents: tokens only, nobody knows who to remind
    for (const token of ["t1", "t2", "t3", "t4", "t5"]) {
        await surveys.saveAnswerAsync(w.org_id, w.frank, {survey_code: "culture", token,
            question_id: "q1", value: 3, client_event_id: `cult-${token}-q1`});
        await surveys.saveAnswerAsync(w.org_id, w.frank, {survey_code: "culture", token,
            question_id: "q3", value: "Private comment", client_event_id: `cult-${token}-q3`});
        await surveys.submitSurveyAsync(w.org_id, w.frank, {survey_code: "culture", token});
        if (token == "t4") {
            const progress = (await surveys.resultsListAsync(w.org_id, w.carol)).find(s => s.survey_code == "culture");
            const preview = await surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.carol, survey_code: "culture"});
            _check("anonymous progress shows the shortfall without receipts, answers or respondent keys",
                progress.has_submissions === null && progress.responded === null && preview.floor_met === false &&
                [progress, preview].every(r => r.participation?.responded == 4 && r.participation.remaining == 1) &&
                !("distributions" in preview) && !/Private comment|respondent_token|person_id/.test(JSON.stringify(preview)));
        }
    }
    await _write(w, "close", {survey_code: "culture", version: 1});
    const anonResults = await surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "culture"});
    _check("separate anonymous responses count separately", anonResults.distributions[0].responded == 5);
    _check("anonymous rates use the audience size frozen at publication without invitations",
        anonResults.floor_met && anonResults.response_rate.responded == 5 &&
        anonResults.response_rate.invited == 6 && anonResults.response_rate.rate == 83);
    const comments = anonResults.distributions.find(d => d.question_id == "q3");
    _check("five anonymous comments are count only even for the survey owner",
        comments.text_only && comments.responded == 5 && !comments.counts.length && anonResults.free_text === null &&
        !/Private comment|respondent_token|person_id/.test(JSON.stringify(anonResults)));
}

/** Q5: the owner's tools — extension, results publish with the response, withdrawal. */
async function _testOwnerActions(w) {
    LOG.console("\n the owner's tools\n");
    await _checkThrows("the close date can only be extended",
        _ => surveys.extendCloseAsync({org_id: w.org_id, actor_person_id: w.carol,
            survey_code: "office", new_closes_on: _inDays(1)}));
    const extended = await surveys.extendCloseAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "office", new_closes_on: _inDays(7)});
    _check("an extension is the one post-publish edit, and it is announced",
        extended.closes_on == _inDays(7) &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND action='survey.close_extended'",
            [w.org_id]))[0].c >= 1);

    const version = (await dblayer.getQueryOrThrow(
        "SELECT status, owner_response FROM survey_version WHERE org_id=? AND survey_code='checkin'",
        [w.org_id]))[0];
    _check("the owner response is part of the published record",
        version.status == "results_published" && /08:30/.test(version.owner_response));

    const withdrawn = await surveys.withdrawSurveyAsync({org_id: w.org_id, actor_person_id: w.carol,
        survey_code: "office", reason: "The question set was wrong."});
    _check("withdrawal destroys responses and is logged",
        withdrawn.withdrawn === true &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM survey_response_event WHERE org_id=? AND survey_code='office'",
            [w.org_id]))[0].c == 0 &&
        (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND action='survey.withdrawn'",
            [w.org_id]))[0].c >= 1);

    const list = await surveys.listForPersonAsync(w.org_id, w.alice, {checkin: "alice-token"});
    _check("the list carries the brief and states the mode",
        list.closed.some(survey => survey.survey_code == "checkin" &&
            survey.mode == "confidential" &&
            /Results are published/.test(survey.brief.what_happens_next)),
        JSON.stringify(list.closed.map(s => s.survey_code)));
}

/** Q5: the management list — an owner sees every survey's current state; nobody else can. */
async function _testManageList(w) {
    LOG.console("\n the management list\n");
    await _checkThrows("an employee with no survey.publish grant cannot list surveys to manage",
        _ => surveys.manageListAsync(w.org_id, w.alice));

    const board = await surveys.manageListAsync(w.org_id, w.carol);
    _check("mode contracts and the cohort floor ride along, server-authored",
        board.mode_contracts?.confidential?.label == "Confidential" && board.cohort_floor == 5,
        JSON.stringify(board.mode_contracts));

    const checkin = board.surveys.find(s => s.survey_code == "checkin");
    _check("a results-published survey reports its status and response count",
        checkin?.status == "results_published" && checkin.responded == 5,
        JSON.stringify(checkin));

    const office = board.surveys.find(s => s.survey_code == "office");
    _check("a withdrawn survey stays listed, with its status and reason",
        office?.status == "withdrawn" && office.withdrawn_reason == "The question set was wrong.",
        JSON.stringify(office));

    const culture = board.surveys.find(s => s.survey_code == "culture");
    _check("the management list includes the original anonymous audience size without named invitations",
        culture?.invited == 6 && culture.responded == 5, JSON.stringify(culture));
}

/** Q5: follow a real draft through the same POST calls the builder makes. */
async function _testBuilder(w) {
    LOG.console("\n survey builder and version history\n");
    const board = who => api.doService({op: "manage_list", org: w.org_id, id: `${who}.${w.stamp}@example.invalid`});
    const survey_code = "workplace";
    const create = {survey_code, title: "Workplace pulse", mode: "confidential",
        audience: {contract_types: ["employee"]}, sections: _sections(), results_visible_to: "owner",
        opens_on: _today(), closes_on: _inDays(5)};
    const target = draft => ({survey_code: draft.survey_code, revision: draft.revision});
    const review = draft => _write(w, "request_review", target(draft));
    const publish = draft => _write(w, "publish", {...target(draft), acknowledge_warnings: true});

    const template = {name: "Daily blockers", question: create.sections[0].questions[1]};
    for (const [i, prompt] of ["Which team member helped you?", "अपने सहकर्मी का नाम लिखें।",
        "同僚の名前を入力してください。", "Name the manager"].entries()) {
        const sections = _sections();
        if (i === 3) sections[0].questions[1].options[0].text = prompt;
        else sections[0].questions[2].text = prompt;
        const trial = (await _write(w, "save_draft", {...create, survey_code: `privacy-${i}`, sections})).draft;
        const result = await review(trial);
        _check("review blocks identifying prompts in questions and answer choices", result.draft.status == "draft" &&
            result.checks.some(check => check.code == "names_people") && !(await publish(result.draft)).result);
    }
    _check("employees cannot access or write builder data", !(await board("alice")).result &&
        !(await _write(w, "save_template", template, "alice")).result &&
        !(await _write(w, "save_draft", create, "alice")).result);
    const saved = await _write(w, "save_template", template, "dave");
    const reusable = (await board("carol")).templates.find(t => t.name == template.name);
    _check("an admin's question template is available to HR with its options",
        saved.result && reusable?.question.options[1].text == "Approvals");
    for (const [code, invalid] of [
        ["empty-audience", {audience: {jurisdictions: ["GB"]}}],
        ["reversed-dates", {opens_on: _inDays(6), closes_on: _inDays(5)}],
        ["duplicate-options", {sections: [{id: "s", title: "Summary", questions: [
            {...template.question, options: [{code: "a", text: "One"}, {code: "a", text: "Two"}]}]}]}]
    ]) {
        const attempt = await _write(w, "save_draft", {...create, survey_code: code, ...invalid});
        const reviewAttempt = attempt.result && await _write(w, "request_review",
            {survey_code: code, revision: attempt.draft.revision});
        _check(`${code} cannot clear the pre-publication checks`,
            !reviewAttempt.result || (reviewAttempt.draft.status == "draft" && reviewAttempt.checks.some(c => c.severity == "block")));
    }
    const draft = (await _write(w, "save_draft", create)).draft;
    const stored = (await board("carol")).drafts.find(item => item.survey_code == survey_code);
    _check("a saved draft retains sections, audience, dates, mode and visibility",
        stored?.status == "draft" && stored.revision == draft.revision && stored.sections.length == 2 &&
        stored.sections[0].questions.length == 3 && stored.mode == create.mode &&
        stored.audience.contract_types[0] == "employee" && stored.opens_on == create.opens_on &&
        stored.closes_on == create.closes_on && stored.results_visible_to == "owner");
    _check("draft content is unavailable to respondents and cannot bypass review",
        !(await _write(w, "survey", {survey_code}, "alice")).result && !(await publish(draft)).result &&
        !(await _write(w, "publish", create)).result);
    const named = _sections();
    named[0].questions[2].text = "Which of your colleagues should we promote?";
    const unsafe = (await _write(w, "save_draft", {...create, ...target(draft), sections: named})).draft;
    _check("a stale builder cannot overwrite a newer revision",
        !(await _write(w, "save_draft", {...create, ...target(draft)})).result);
    const blocked = await review(unsafe);
    _check("a question identifying someone blocks review and publication", blocked.draft.status == "draft" &&
        blocked.checks.some(c => c.severity == "block") && !(await publish(blocked.draft)).result);
    const small = (await _write(w, "save_draft", {...create, ...target(blocked.draft), audience: {roles: ["lead"]}})).draft;
    const warned = await review(small);
    _check("review resolves the audience and presents both cohort and free-text risks",
        warned.draft.status == "in_review" && warned.audience_count == 1 &&
        warned.checks.some(c => c.code == "cohort_below_floor") &&
        warned.checks.some(c => c.code == "free_text_small_cohort"));
    _check("a warning needs explicit acknowledgement", !(await _write(w, "publish", target(warned.draft))).result);
    const revised = (await _write(w, "save_draft", {...create, ...target(warned.draft)})).draft;
    _check("edits invalidate the review", revised.status == "draft" &&
        !(await publish(warned.draft)).result && !(await publish(revised)).result);
    const ready = await review(revised);
    _check("an employee cannot publish a reviewed draft", !(await _write(w, "publish",
        {...target(ready.draft), acknowledge_warnings: true}, "alice")).result);
    const live = await publish(ready.draft);
    _check("publishing once creates only the reviewed invitations", live.result && live.version == 1 &&
        live.invited == 6 && !(await publish(ready.draft)).result);

    const draft2 = (await _write(w, "save_draft", {...create, title: "Workplace pulse revised"})).draft;
    const comparison = await board("carol");
    const v1 = comparison.versions.find(v => v.survey_code == survey_code && v.version == 1);
    _check("the builder can compare a new draft with the current publication",
        draft2.title != v1.title && v1.title == create.title && v1.sections[1].questions[0].id == "q4" &&
        v1.status == "published" && draft2.version == 2);
    const next = await review(draft2);
    _check("reviewing the next version does not replace an active survey", !(await publish(next.draft)).result);
    const receipts = await Promise.all(["alice", "bob", "erin", "frank", "dave"].map(who =>
        _write(w, "submit", {survey_code, survey_version: 1, token: `workplace-${who}`}, who)));
    _check("each receipt states that only the owner sees results",
        receipts.every(receipt => receipt.result && /owner/i.test(receipt.results_visibility)));
    _check("a stale close request is rejected", !(await _write(w, "close", {survey_code, version: 2})).result);
    await _write(w, "close", {survey_code, version: 1});
    const released = await _write(w, "publish_results", {survey_code, owner_response: "We will review feedback this week."});
    const results = actor_person_id => surveys.resultsAsync({org_id: w.org_id, actor_person_id, survey_code});
    _check("the owner can access results above the floor", released.result && (await results(w.carol)).floor_met);
    await _checkThrows("owner-only results stay private even after publication", () => results(w.alice));
    const updated = await publish(next.draft);
    const history = (await board("carol")).versions.filter(v => v.survey_code == survey_code);
    _check("republishing keeps both immutable versions available for comparison", updated.result && updated.version == 2 &&
        history.length == 2 && history.some(v => v.version == 1 && v.status == "results_published" && v.title == create.title) &&
        history.some(v => v.version == 2 && v.status == "published" && v.title == draft2.title));
}

async function _testClosedRuns(w) {
    const survey_code = "archive";
    const read = (who, version) => api.doService({op: "results", survey_code, version, org: w.org_id,
        id: `${who}.${w.stamp}@example.invalid`, actor_person_id: w.carol});
    const visible = async who => (await api.doService({op: "results_list", org: w.org_id,
        id: `${who}.${w.stamp}@example.invalid`})).surveys.filter(v => v.survey_code == survey_code);
    const draft = {org_id: w.org_id, actor_person_id: w.carol, survey_code,
        title: "Archived responses", mode: "attributed", sections: _sections(),
        audience: {roles: ["employee", "lead", "admin"]}, opens_on: _today(), closes_on: _inDays(5)};
    await surveys.publishSurveyAsync(draft);
    for (const who of ["alice", "bob", "dave", "erin", "frank"]) {
        await surveys.saveAnswerAsync(w.org_id, w[who], {survey_code, question_id: "q3",
            value: "Attributed note", client_event_id: "archive-" + who});
        await surveys.submitSurveyAsync(w.org_id, w[who], {survey_code});
    }
    const live = await read("carol", 1);
    _check("the owner sees live summaries without opening attributed comments",
        (await visible("carol"))[0]?.status == "published" && live.response_rate?.responded == 5 &&
        live.free_text === null && !JSON.stringify(live).includes("Attributed note"));
    _check("invited employees and non-owner admins cannot preview results",
        !(await visible("alice")).length && !(await visible("dave")).length &&
        !(await read("alice", 1)).result && !(await read("dave", 1)).result);
    await dblayer.runCmdOrThrow("UPDATE survey_version SET opens_on=?,closes_on=? WHERE org_id=? AND survey_code=?",
        [_inDays(-5), _inDays(-1), w.org_id, survey_code]);
    _check("an owner outside the audience sees expired runs while invitees wait",
        (await visible("carol"))[0]?.status == "closed" && !(await visible("alice")).length &&
        !(await read("alice", 1)).result);
    const owner = await read("carol", 1);
    _check("attributed comments remain audited and owner-only", owner.free_text?.length == 5 &&
        (await dblayer.getQueryOrThrow("SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND action='survey.free_text_read' AND actor_person_id=?",
            [w.org_id, w.carol]))[0].c == 1);
    _check("an expired survey cannot be reopened after results were visible",
        !(await _write(w, "extend_close", {survey_code, version: 1, new_closes_on: _inDays(3)})).result);
    await _write(w, "publish_results", {survey_code, version: 1});
    await surveys.publishSurveyAsync({...draft, title: "Current survey", results_visible_to: "owner"});
    const historical = await read("alice", 1);
    const list = await visible("alice");
    _check("the old invitee can find published history but cannot read open runs or owner text",
        list.length == 1 && list[0].version == 1 && list[0].title == draft.title &&
        historical.result && historical.free_text === null && historical.response_rate.rate == 100 &&
        !(await read("alice", 2)).result && !(await read("alice", 99)).result);
    _check("legacy anonymous results do not infer past audience size from the current roster",
        await (async () => {
            await dblayer.runCmdOrThrow("UPDATE survey_version SET audience_count=NULL WHERE org_id=? AND survey_code='culture'", [w.org_id]);
            const {response_rate} = await surveys.resultsAsync({org_id: w.org_id, actor_person_id: w.carol, survey_code: "culture"});
            return response_rate.invited === null && response_rate.rate === null;
        })());
}

async function _testRetainedResults(w) {
    const read = (who, survey_code) => api.doService({op: "results", survey_code, version: 1,
        org: w.org_id, id: `${who}.${w.stamp}@example.invalid`});
    // Invitations expire independently of the retained submission events.
    await dblayer.runCmdOrThrow("DELETE FROM survey_invitation WHERE org_id=? AND survey_code='checkin' AND person_id=?",
        [w.org_id, w.carol]);
    _check("removing an unanswered invitation does not inflate completion",
        (await read("carol", "checkin")).response_rate?.rate == 83);
    await dblayer.runCmdOrThrow("DELETE FROM survey_invitation WHERE org_id=? AND survey_code IN ('checkin','archive') AND person_id=?",
        [w.org_id, w.alice]);
    const closed = await read("carol", "checkin");
    const board = (await surveys.manageListAsync(w.org_id, w.carol)).surveys.find(s => s.survey_code == "checkin");
    _check("five confidential submissions remain visible after invitation erasure",
        closed.response_rate?.rate == 83 && closed.distributions[0].responded == 5 && board.responded == 5 && board.invited == 6);
    _check("retained attributed submissions count only toward the original version",
        (await read("carol", "archive")).response_rate?.responded == 5);
    _check("retaining results does not restore a former invitee's access",
        !(await read("alice", "checkin")).result && !(await read("alice", "archive")).result);
}

/** An attributed result is available to the owner and HR even for a single respondent. */
async function _testSmallRuns(w) {
    const survey_code = "lead-review", target = {survey_code, version: 1};
    const draft = {org_id: w.org_id, actor_person_id: w.dave, survey_code, title: "Lead review",
        mode: "attributed", sections: _sections(), audience: {roles: ["lead"]}, results_visible_to: "invited",
        opens_on: _today(), closes_on: _inDays(5)};
    const read = (who, version=1) => api.doService({op: "results", org: w.org_id, survey_code, version,
        id: `${who}.${w.stamp}@example.invalid`, actor_person_id: w.dave});
    const published = await surveys.publishSurveyAsync(draft);
    const empty = await read("carol");
    _check("a one-person attributed run has no cohort warning and reports zero before submission",
        published.invited == 1 && !published.warnings.some(c => c.code == "cohort_below_floor") &&
        empty.floor_met && empty.response_rate.responded === 0 && empty.response_rate.rate === 0);
    for (const [question_id, value] of [["q1", 4], ["q3", "Owner note"]])
        await _write(w, "save_answer", {survey_code, survey_version: 1, question_id, value,
            client_event_id: "lead-review-" + question_id}, "bob");
    _check("a single attributed response is accepted", (await _write(w, "submit", {survey_code, survey_version: 1}, "bob")).submitted);
    for (const who of ["dave", "carol"]) {
        const live = await read(who);
        _check(`${who} sees the single submitted rating, but no live comment`,
            live.result && live.floor_met && live.response_rate.responded == 1 && live.response_rate.rate == 100 &&
            live.distributions[0].counts[3]?.count == 1 && live.distributions[1].responded === 0 &&
            live.distributions.every(q => !q.suppressed) && live.free_text === null && !JSON.stringify(live).includes("Owner note"));
    }
    const hrRow = (await surveys.manageListAsync(w.org_id, w.carol)).surveys.find(s => s.survey_code == survey_code);
    const ownerRow = (await surveys.resultsListAsync(w.org_id, w.dave)).find(s => s.survey_code == survey_code);
    _check("the builder and Results agree on the attributed count", hrRow.responded == 1 && ownerRow.responded == 1);
    await _write(w, "close", target, "dave");
    const owner = await read("dave"), hr = await read("carol");
    const [audit] = await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM audit_event WHERE org_id=? AND action='survey.free_text_read' AND object_ref=? AND actor_person_id=?",
        [w.org_id, survey_code, w.dave]);
    _check("only the owner can read the single comment after close and the read is logged",
        owner.free_text?.[0]?.value == "Owner note" && audit.c == 1 && hr.floor_met && hr.free_text === null &&
        !JSON.stringify(hr).includes("Owner note"));
    _check("the owner can publish the small run", (await _write(w, "publish_results", target, "dave")).result);
    const invitee = await read("bob");
    _check("publication does not give an ordinary invitee the attributed exemption",
        invitee.floor_met === false && !invitee.participation && !invitee.distributions && !invitee.response_rate);
    await surveys.publishSurveyAsync({...draft, results_visible_to: "owner"});
    const restricted = await read("carol", 2);
    _check("the attributed exemption never overrides owner-only visibility", !restricted.result && !restricted.participation);
    await _write(w, "close", {survey_code, version: 2}, "dave");
    await surveys.publishSurveyAsync({...draft, mode: "anonymous"});
    const submitted = await _write(w, "submit", {survey_code, survey_version: 3, token: "private-token"}, "bob");
    const tiny = await read("carol", 3);
    _check("an undersized anonymous audience reveals neither participation nor the exact shortfall",
        submitted.submitted && tiny.result && tiny.floor_met === false && tiny.participation?.audience_too_small &&
        tiny.participation.responded === null && tiny.participation.remaining === null &&
        tiny.has_submissions === null && !tiny.distributions && !JSON.stringify(tiny).includes("private-token"));
}

/** HR can follow another publisher's shared run without joining the audience. */
async function _testLiveResults(w) {
    const survey_code = "hr-live";
    const draft = {org_id: w.org_id, actor_person_id: w.dave, survey_code, title: "Live pulse",
        mode: "confidential", sections: _sections(), audience: {roles: ["employee", "lead", "admin"]},
        opens_on: _today(), closes_on: _inDays(5), results_visible_to: "invited"};
    const hr = (op, version=1) => api.doService({op, survey_code, version, org: w.org_id,
        id: `carol.${w.stamp}@example.invalid`, actor_person_id: w.dave});
    const row = async (op, version=1) => (await hr(op)).surveys.find(s =>
        s.survey_code == survey_code && s.version == version);
    await surveys.publishSurveyAsync(draft);
    for (const who of ["alice", "bob", "erin", "frank", "dave"]) {
        const params = {survey_code, survey_version: 1, token: "live-token-" + who};
        const saved = await _write(w, "save_answer", {...params, question_id: "q1", value: 4,
            client_event_id: "live-q1-" + who}, who);
        if (who == "alice") _check("autosaves alone do not signal a submitted response",
            (await row("results_list"))?.has_submissions === false);
        if (who == "dave") {
            const small = await hr("results");
            const list = await row("results_list"), board = await row("manage_list");
            _check("HR sees the same shortfall in the builder, list and details without any answers",
                [list, board].every(s => s?.status == "published" && s.has_submissions && s.responded === null) &&
                [list, board, small].every(s => s.participation?.required == 5 && s.participation.responded == 4 &&
                    s.participation.remaining == 1 && s.participation.audience_too_small === false) &&
                small.result && small.floor_met === false && small.has_submissions && !("response_rate" in small) &&
                !("responded" in small) && !("distributions" in small) && !JSON.stringify(small).includes("live-token"));
        }
        _check(`${who}'s answer and submission are accepted for the open version`,
            saved.result && (await _write(w, "submit", params, who)).submitted);
    }
    const live = await hr("results");
    _check("the fifth submission updates HR results and the management list for this version",
        (await row("results_list")).responded == 5 && (await row("manage_list")).responded == 5 &&
        live.survey?.survey_code == survey_code && live.survey.version == 1 && live.response_rate.responded == 5 &&
        live.distributions[0].counts[3].count == 5 && live.distributions[1].suppressed &&
        live.free_text === null && !/live-token|person_id|invitation_id/.test(JSON.stringify(live)));
    _check("when everyone invited has submitted, confidential results are final", live.grouped_preview === false);
    await _write(w, "close", {survey_code, version: 1}, "dave");
    await surveys.publishSurveyAsync({...draft, results_visible_to: "owner"});
    const privateRun = await hr("results", 2);
    _check("HR can still read the closed run but cannot inspect a new owner-only run",
        (await hr("results")).response_rate?.responded == 5 && !await row("results_list", 2) &&
        !privateRun.result && !("has_submissions" in privateRun) && !(await row("manage_list", 2)).can_view_results);
    await _write(w, "close", {survey_code, version: 2}, "dave");
    await surveys.publishSurveyAsync({...draft, opens_on: _inDays(1)});
    const scheduled = await hr("results", 3);
    _check("scheduled runs have no live results", !await row("results_list", 3) &&
        !scheduled.result && !("floor_met" in scheduled));
    await _write(w, "withdraw", {survey_code, version: 3, reason: "Review audience"}, "dave");
    const withdrawn = await hr("results", 3);
    _check("withdrawn runs have no live results", (await row("manage_list", 3)).status == "withdrawn" &&
        !await row("results_list", 3) && !withdrawn.result && !("floor_met" in withdrawn));
    await permissions.grantAsync({org_id: w.org_id, person_id: w.carol, capability: "survey.publish",
        scope_type: "org", effect: "deny", granted_by: w.dave});
    _check("an explicit permission denial revokes HR access to another owner's survey",
        !await row("results_list") && !(await hr("results")).result);
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Survey test ${stamp}`, home_jurisdiction: "IN"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave", "erin", "frank"])
        people[who] = await spine.createPersonAsync(
            {display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "IN",
        contract_type: "employee", valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    for (const [who, role] of [["alice", "employee"], ["bob", "lead"], ["carol", "hr"],
        ["dave", "admin"], ["erin", "employee"], ["frank", "employee"]])
        await permissions.assignRoleAsync(org.org_id, people[who].person_id, role, from);

    return {org_id: org.org_id, stamp, ...Object.fromEntries(
        Object.entries(people).map(([name, person]) => [name, person.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["survey_draft", "survey_question_template",
        "survey_response_event", "survey_invitation", "survey_pointer", "survey_version",
        "course_progress_event", "certificate", "course_assignment", "course_pointer", "course_version"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM time_entry_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM task WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM working_window WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM audit_event WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave", "erin", "frank"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

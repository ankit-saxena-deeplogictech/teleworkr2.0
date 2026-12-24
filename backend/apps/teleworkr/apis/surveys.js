/**
 * The surveys API — Q. The actor is the token's id (their email).
 *
 * Operations:
 *  op - list            - Q2: open surveys with the brief, and the closed list
 *  op - survey          - Q3: the questionnaire, mode restated on every page
 *  op - save_answer     - Q3: save as you go; skip is a first-class answer
 *  op - submit          - Q3: named missing count, editability follows the mode
 *  op - results_list    - Q4: live and closed runs visible to this caller
 *  op - results         - Q4: aggregate by construction, floor enforced
 *  op - save_draft, request_review, publish, close - Q5 lifecycle
 *  op - save_template   - Q5 reusable questions
 *  op - extend_close    - Q5: the only field that may change after publish
 *  op - publish_results - Q5/Q4: results, with the owner response
 *  op - withdraw        - Q5: responses destroyed, withdrawal logged
 *  op - manage_list     - Q5: every survey the org has published, for the owner
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const surveys = require(`${TELEWORKR_CONSTANTS.LIBDIR}/surveys.js`);

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        const target = {org_id: jsonReq.org, actor_person_id: actor.person_id,
            survey_code: jsonReq.survey_code, revision: jsonReq.revision};
        switch (jsonReq.op) {
            case "list": {
                const result = await surveys.listForPersonAsync(jsonReq.org, actor.person_id, jsonReq.tokens || {});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "survey": {
                const result = await surveys.surveyForPersonAsync(jsonReq.org, actor.person_id,
                    jsonReq.survey_code, jsonReq.token || null);
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "save_answer": {
                const result = await surveys.saveAnswerAsync(jsonReq.org, actor.person_id, {
                    survey_code: jsonReq.survey_code, survey_version: jsonReq.survey_version, token: jsonReq.token || null,
                    question_id: jsonReq.question_id, value: jsonReq.value,
                    skipped: jsonReq.skipped === true, cleared: jsonReq.cleared === true, client_event_id: jsonReq.client_event_id});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "submit": {
                const result = await surveys.submitSurveyAsync(jsonReq.org, actor.person_id, {
                    survey_code: jsonReq.survey_code, survey_version: jsonReq.survey_version, token: jsonReq.token || null});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "results_list":
                return {...CONSTANTS.TRUE_RESULT, surveys: await surveys.resultsListAsync(jsonReq.org, actor.person_id)};
            case "results": {
                const result = await surveys.resultsAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, survey_code: jsonReq.survey_code, version: jsonReq.version});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "save_draft": {
                const result = await surveys.saveDraftAsync({...target, title: jsonReq.title, mode: jsonReq.mode,
                    sections: jsonReq.sections, audience: jsonReq.audience,
                    opens_on: jsonReq.opens_on, closes_on: jsonReq.closes_on,
                    results_visible_to: jsonReq.results_visible_to});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "request_review":
                return {...CONSTANTS.TRUE_RESULT, ...await surveys.requestReviewAsync(target)};
            case "publish":
                return {...CONSTANTS.TRUE_RESULT, ...await surveys.publishReviewedAsync({...target,
                    acknowledge_warnings: jsonReq.acknowledge_warnings === true})};
            case "close":
                return {...CONSTANTS.TRUE_RESULT, ...await surveys.closeSurveyAsync({...target, version: jsonReq.version})};
            case "save_template":
                return {...CONSTANTS.TRUE_RESULT, ...await surveys.saveTemplateAsync({...target,
                    name: jsonReq.name, question: jsonReq.question})};
            case "extend_close": {
                const result = await surveys.extendCloseAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, survey_code: jsonReq.survey_code,
                    version: jsonReq.version, new_closes_on: jsonReq.new_closes_on});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "publish_results": {
                const result = await surveys.publishResultsAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, survey_code: jsonReq.survey_code,
                    version: jsonReq.version, owner_response: jsonReq.owner_response});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "withdraw": {
                const result = await surveys.withdrawSurveyAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, survey_code: jsonReq.survey_code,
                    version: jsonReq.version, reason: jsonReq.reason});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "manage_list": {
                const result = await surveys.manageListAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        if (err.floor_met === false) return {...CONSTANTS.FALSE_RESULT, reason: err.message,
            floor_met: false, floor: err.floor, survey: err.survey, has_submissions: err.has_submissions};
        LOG.error(`Survey operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
}

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id||"").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
}

const OPS = ["list", "survey", "save_answer", "submit", "results_list", "results", "publish",
    "save_draft", "request_review", "close", "save_template", "extend_close", "publish_results", "withdraw", "manage_list"];

const validateRequest = jsonReq => jsonReq && OPS.includes(jsonReq.op) && jsonReq.id && jsonReq.org;

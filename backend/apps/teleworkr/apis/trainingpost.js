/** Send course definitions, learner answers and progress in the authenticated request body. */
const training = require("./training.js");
const learner = require(`${TELEWORKR_CONSTANTS.LIBDIR}/training.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

exports.doService = async request => {
    if (["publish", "start_module", "save_attempt", "complete_module", "pass_course"].includes(request?.op))
        return training.doService(request);
    if (!["save_progress", "assign_audience"].includes(request?.op) || !request.id || !request.org) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) return CONSTANTS.FALSE_RESULT;
        if (request.op == "assign_audience") {
            const {course_code, subject_person_id, group, expected_count, due_date, reason} = request;
            const counts = await learner.assignAudienceAsync({org_id: request.org, actor_person_id: actor.person_id,
                course_code, subject_person_id, group, expected_count, due_date, reason});
            return {...CONSTANTS.TRUE_RESULT, ...counts};
        }
        const {course_code, module_id, elapsed_seconds, answers, client_event_id} = request;
        await learner.saveProgressAsync(request.org, actor.person_id, {course_code, module_id, elapsed_seconds, answers, client_event_id});
        return CONSTANTS.TRUE_RESULT;
    } catch (err) {return {...CONSTANTS.FALSE_RESULT, reason: err.message};}
}

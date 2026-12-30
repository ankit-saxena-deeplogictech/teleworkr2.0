/** Signed account operations. Reasons and grant IDs stay out of URLs.
 * (C) 2026 TekMonks. All rights reserved. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const access = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identityaccess.js`);

exports.doService = async (request, service) => {
    if (service?.req?.method && service.req.method != "POST") return CONSTANTS.FALSE_RESULT;
    if (!request?.org || !request.id) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) return CONSTANTS.FALSE_RESULT;
        if (request.op == "directory") return {...CONSTANTS.TRUE_RESULT, ...await access.directoryAsync(request.org, actor.person_id)};
        if (request.op == "review") return {...CONSTANTS.TRUE_RESULT,
            ...await access.reviewAsync(request.org, actor.person_id, request.person_id)};
        if (request.op == "manage") return {...CONSTANTS.TRUE_RESULT, ...await access.manageAsync({
            org_id: request.org, actor_person_id: actor.person_id, person_id: request.person_id, action: request.action,
            employment_id: request.employment_id, reason: request.reason, reviewed: request.reviewed,
            grant_ids: request.grant_ids, event_id: request.event_id})};
        return CONSTANTS.FALSE_RESULT;
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
}

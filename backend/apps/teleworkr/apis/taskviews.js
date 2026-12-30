/**
 * Authenticated POST. Only the id and org claims determine ownership.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const views = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskviews.js`);

exports.doService = async request => {
    if (typeof request?.id != "string" || !request.org) return CONSTANTS.FALSE_RESULT;
    try {
        const person = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!person) return CONSTANTS.FALSE_RESULT;
        const actor = {org_id: request.org, actor_person_id: person.person_id};
        return {...CONSTANTS.TRUE_RESULT, ...await views.runAsync(actor, request)};
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, code: err.code == "forbidden" ? err.code : undefined};
    }
};

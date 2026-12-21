/**
 * Authenticated A3 search. Raw text stays out of URLs and logs.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const search = require(`${TELEWORKR_CONSTANTS.LIBDIR}/search.js`);

exports.doService = async request => {
    if (typeof request?.id != "string" || !request.id || typeof request.org != "string" || !request.org)
        return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) return CONSTANTS.FALSE_RESULT;
        const results = await search.searchAsync({org_id: request.org, actor_person_id: actor.person_id, query: request.query});
        return {...CONSTANTS.TRUE_RESULT, ...results};
    } catch (err) {
        LOG.error(`Search failed: ${err.message}`);
        return {...CONSTANTS.FALSE_RESULT, reason: "Couldn’t complete the search. Check your access and try again."};
    }
}

/** E3 actions carry private text in the authenticated POST body only. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const chat = require(`${TELEWORKR_CONSTANTS.LIBDIR}/chat.js`);

exports.doService = async request => {
    if (!request?.id || !request.org || !["queue_morning", "propose_hours"].includes(request.op)) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) return CONSTANTS.FALSE_RESULT;
        const {op, event_id, other_person_id, body, from, to} = request;
        const result = await chat.teamMessageAsync({org_id: request.org, actor_person_id: actor.person_id,
            op, event_id, other_person_id, body, from, to});
        return {...CONSTANTS.TRUE_RESULT, ...result};
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
}

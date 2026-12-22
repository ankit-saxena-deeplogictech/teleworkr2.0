/**
 * Authenticated JSON POST. Agenda text stays out of URLs. The actor comes
 * from the id and org claims checked by the registry.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const planner = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingplanner.js`);

exports.doService = async request => {
    if (!request?.id || !request.org) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) throw new Error("Sign in with a provisioned account.");
        const event = {org_id: request.org, owner_person_id: actor.person_id, starts_at: request.starts_at,
            ends_at: request.ends_at, attendee_person_ids: request.attendee_person_ids};
        switch (request.op) {
            case "roster": return {...CONSTANTS.TRUE_RESULT, roster: await planner.rosterAsync(event)};
            case "preview": return {...CONSTANTS.TRUE_RESULT, ...await planner.previewAsync(event)};
            case "suggest": return {...CONSTANTS.TRUE_RESULT, slots: await planner.suggestAsync(event)};
            case "schedule": return {...CONSTANTS.TRUE_RESULT, meeting: await meetings.scheduleAsync(
                {...event, title: request.title, agenda: request.agenda, client_request_id: request.client_request_id})};
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Meeting planning failed: ${err.message}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
}

/**
 * Authenticated JSON POST. The registry checks both id and org against
 * the token. The browser cannot choose a different recipient.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const meetingpush = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingpush.js`);

exports.doService = async request => {
    if (!request?.id || !request.org) return CONSTANTS.FALSE_RESULT;
    try {
        const person = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!person || !await meetingpush.employedAsync(request.org, person.person_id))
            return {...CONSTANTS.FALSE_RESULT, reason: "An active employment is required."};
        switch (request.op) {
            case "config":
                return {...CONSTANTS.TRUE_RESULT, public_key: meetingpush.publicKey()};
            case "subscribe":
                await meetingpush.subscribeAsync(request.org, person.person_id, request.subscription);
                break;
            case "unsubscribe":
                await meetingpush.unsubscribeAsync(request.org, person.person_id, request.subscription?.endpoint);
                break;
            default: return CONSTANTS.FALSE_RESULT;
        }
        return CONSTANTS.TRUE_RESULT;
    } catch (_) {
        // Provider errors may contain a subscription URL or credentials.
        return {...CONSTANTS.FALSE_RESULT, reason: "Could not update meeting notifications for this browser."};
    }
}

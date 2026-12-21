/** E5 authenticated JSON writes. Identity comes from the checked token claims. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const office = require(`${TELEWORKR_CONSTANTS.LIBDIR}/officedays.js`);

const actions = new Map([
    ["configure_office", office.configureOfficeAsync],
    ["book_desk", office.bookDeskAsync],
    ["cancel_desk", office.cancelDeskAsync],
    ["check_in", office.checkInAsync],
    ["set_status", office.setStatusAsync]
]);

exports.doService = async request => {
    if (!request?.id || !request.org || !actions.has(request.op)) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) throw new Error("Sign in with a provisioned account.");
        const action = actions.get(request.op);
        await action({...request, org_id: request.org, person_id: actor.person_id});
        return CONSTANTS.TRUE_RESULT;
    } catch (err) {
        LOG.error(`Office days operation ${request.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
};

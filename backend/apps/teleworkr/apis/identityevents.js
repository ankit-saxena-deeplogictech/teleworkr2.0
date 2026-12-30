/** Revocation-only IdP bridge. No sign-in or grant path is exposed here.
 * (C) 2026 TekMonks. All rights reserved. */
const provider = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identityprovider.js`);
const access = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identityaccess.js`);

exports.doService = async (request, service, headers) => {
    if (service?.req?.method !== "POST" || headers?.["content-type"]?.toLowerCase() !== "application/json")
        return CONSTANTS.FALSE_RESULT;
    if (!provider.authenticated(request?.org, headers?.authorization)) return CONSTANTS.FALSE_RESULT;
    try {
        return {...CONSTANTS.TRUE_RESULT, ...await access.receiveAsync(request)};
    } catch {
        return CONSTANTS.FALSE_RESULT;
    }
}

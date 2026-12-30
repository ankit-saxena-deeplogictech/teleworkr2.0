/** Calendar dates for a viewer. Use the same preference as shell bootstrap,
 * including legacy setups that only recorded a working window. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);

exports.zoneAsync = async function(org_id, person_id) {
    const person = await spine.getPersonAsync(person_id);
    const zone = person?.home_timezone || (await windows.getOpenWindowAsync(org_id, person_id))?.timezone;
    if (zone) try {
        new Intl.DateTimeFormat("en-GB", {timeZone: zone});
        return zone;
    } catch { /* invalid legacy value */ }
    return "UTC";
};

exports.dateAsync = async function(org_id, person_id, epochSeconds=Date.now()/1000) {
    const timeZone = await exports.zoneAsync(org_id, person_id);
    return new Intl.DateTimeFormat("en-CA", {timeZone, year: "numeric", month: "2-digit", day: "2-digit"})
        .format(epochSeconds * 1000);
};

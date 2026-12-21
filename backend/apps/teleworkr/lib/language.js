/** A recipient's language is private to their account in this organisation. */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

exports.setOwnAsync = async function(org_id, person_id, language) {
    if (!["en", "hi", "ja"].includes(language)) throw new Error("Choose English, Hindi or Japanese.");
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    if (!employment || !["active", "probation", "notice"].includes(employment.status))
        throw new Error("You need a current account in this organisation to change your language.");
    await db.runCmdOrThrow(`INSERT INTO language_preference(org_id, person_id, language) VALUES (?,?,?)
        ON CONFLICT(org_id, person_id) DO UPDATE SET language=excluded.language`, [org_id, person_id, language]);
    return language;
}

// The shell distinguishes an unset preference from an explicit English choice.
exports.preferenceAsync = async function(org_id, person_id, query = db.getQueryOrThrow) {
    const [row] = await query("SELECT language FROM language_preference WHERE org_id=? AND person_id=?",
        [org_id, person_id]);
    return row?.language || null;
}

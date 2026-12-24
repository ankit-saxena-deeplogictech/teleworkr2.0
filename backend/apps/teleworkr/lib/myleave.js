/**
 * J3 employee reads. The team calendar shares absence dates only.
 * (C) 2026 TekMonks. All rights reserved.
 */
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

exports.requireEmployeeAsync = async (org_id, person_id) => {
    await permissions.requireAsync({org_id, actor_person_id: person_id, subject_person_id: person_id, capability: "leave.request"});
    const employment = await spine.employmentAsOfAsync(org_id, person_id);
    if (!["active", "probation", "notice"].includes(employment?.status))
        throw new Error("My leave requires a current employment in this organization.");
    return employment;
};

const STEPS = {manager: "Manager", hr: "HR", manager_or_hr: "Manager or HR", management_review: "Management review"};

exports.historyAsync = async (org_id, person_id) => {
    const rows = await db.getQueryOrThrow(
        `SELECT r.*, p.display_name AS decided_by_name FROM leave_request r
         LEFT JOIN person p ON p.person_id=r.decided_by
         WHERE r.org_id=? AND r.person_id=? ORDER BY r.created_at DESC, r.rowid DESC`, [org_id, person_id]);
    return Promise.all(rows.map(async row => {
        const evaluation = JSON.parse(row.evaluation || "{}");
        const steps = (evaluation.approval_route || []).filter(token => token != "hr_informed");
        let next = steps[row.approval_step];
        if (row.status == "pending" && next == "manager" && !await leave.eligibleManagerAsync(row)) next = "hr";
        return {...row, duration: evaluation.duration || "full",
            next_approver: row.status == "pending" ? STEPS[next] || "Approver" : null};
    }));
};

function _day(value) {
    if (typeof value == "string" && /^\d{4}-\d\d-\d\d$/.test(value)) {
        const instant = Date.parse(value + "T00:00:00Z");
        if (Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) == value) return instant/86400000;
    }
    throw new Error("Choose valid calendar dates.");
}

// Like Team, use the employment reporting line. Two people without a manager
// do not form a team merely because both manager fields are NULL.
exports.calendarAsync = async (org_id, person_id, employment, from_date, to_date) => {
    const days = _day(to_date) - _day(from_date) + 1;
    if (days < 1 || days > 42) throw new Error("Select between 1 and 42 days.");
    const today = new Date().toISOString().slice(0, 10);
    const manager = employment.manager_person_id;
    const rows = await db.getQueryOrThrow(
        `SELECT p.display_name, r.person_id, r.from_date, r.to_date,
             json_extract(r.evaluation,'$.duration') AS duration
         FROM leave_request r JOIN person p ON p.person_id=r.person_id
         WHERE r.org_id=? AND r.status='approved' AND r.from_date<=? AND r.to_date>=?
           AND EXISTS (SELECT 1 FROM employment e WHERE e.org_id=r.org_id AND e.person_id=r.person_id
             AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?) AND e.status IN ('active','notice','probation')
             AND (e.person_id IN (?,?) OR e.manager_person_id IN (?,?)))
         ORDER BY r.from_date, p.display_name`,
        [org_id, to_date, from_date, today, today, person_id, manager, person_id, manager]);
    return rows.map(row => ({display_name: row.display_name, is_mine: row.person_id == person_id,
        from_date: row.from_date, to_date: row.to_date, duration: row.duration || "full"}));
};

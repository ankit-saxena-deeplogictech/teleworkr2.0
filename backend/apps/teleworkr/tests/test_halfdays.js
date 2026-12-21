/**
 * Approved AM/PM requests across C5, E3, H1 and meeting availability.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const workload = require(`${TELEWORKR_CONSTANTS.LIBDIR}/workload.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const planner = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingplanner.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "halfdays") return true;
    const stamp = Date.now(), people = [], valid_from = "2024-01-01";
    const {org_id} = await spine.createOrgAsync({name: `Half days ${stamp}`, home_jurisdiction: "IN"});
    const monday = new Date(stamp + (15 - new Date(stamp).getUTCDay()) * 86400000).toISOString().slice(0,10);
    const midnight = Date.parse(monday)/1000;
    const add = async (role, manager_person_id, timezone, start_minute) => {
        const {person_id} = await spine.createPersonAsync({display_name: role, home_timezone: timezone,
            email: `${role}.half.${stamp}@example.invalid`});
        people.push(person_id);
        await spine.recordEmploymentAsync({org_id, person_id, manager_person_id, status: "active", jurisdiction: "IN",
            valid_from, contract_type: "employee", source: "manual"});
        await permissions.assignRoleAsync(org_id, person_id, role, {granted_by: "system", valid_from});
        await windows.setWindowAsync({org_id, person_id, timezone, valid_from, days: [1,2,3,4,5],
            start_minute, end_minute: start_minute+480});
        return person_id;
    };
    let passed = 0;
    const check = (label, ok) => {if (!ok) throw new Error(label); passed++;};
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        const owner = await add("lead", null, "UTC", 210);
        const member = await add("employee", owner, "Asia/Kolkata", 540);
        const approve = duration => db.runCmdOrThrow(
            `INSERT INTO leave_request (leave_request_id, org_id, person_id, leave_type, from_date, to_date,
                days_requested, days_deducted, status, evaluation, created_at) VALUES (?,?,?,?,?,?,0.5,0.5,'approved',?,?)`,
            [stamp+duration, org_id, member, "PL", monday, monday, JSON.stringify({duration}), Math.floor(stamp/1000)]);
        const capacity = async () => (await workload.teamCapacityAsync(org_id, owner, monday, monday)).people[0];
        const board = () => calendar.teamBoardAsync(org_id, people, monday);
        const slot = minute => ({org_id, owner_person_id: owner, attendee_person_ids: [member], title: "Planning",
            starts_at: midnight + minute*60, ends_at: midnight + (minute+30)*60});
        const absent = async minute => (await planner.previewAsync(slot(minute))).participants.find(p => p.person_id == member).on_leave;
        await approve("am");
        const week = await calendar.weekTargetAsync(org_id, member, monday);
        check("a half day reduces the target by four hours", week.working_days == 4.5 && week.target_seconds == 36*3600 &&
            week.per_day[0].target_seconds == 4*3600 && !week.per_day[0].excluded);
        const afternoon = await board();
        check("the shared span starts at the midpoint, 13:00 in Kolkata", afternoon.shared_minutes == 240 &&
            afternoon.span.from == midnight/60+450 && afternoon.per_person.find(p => p.person_id == member).unavailable_half == "am");
        check("overlap across the midpoint is refused", await absent(435) && !await absent(450));
        check("suggestions start at the available half", (await planner.suggestAsync(slot(210)))[0].starts_at == midnight+450*60);
        let error;
        try {await meetings.scheduleAsync(slot(420));} catch (err) {error = err;}
        check("transaction checks the same leave interval", /approved leave/.test(error?.message));
        check("the other half can be booked", (await meetings.scheduleAsync(slot(450))).status == "scheduled");
        await meetings.createAsync({...slot(435), owner_person_id: member, attendee_person_ids: []});
        const active = await capacity();
        check("only meeting time inside the working half is deducted, once", active.capacity_seconds == 3.5*3600 &&
            active.meeting_seconds == 1800 && active.leave_days == 0.5);
        await approve("pm");
        const away = await capacity();
        check("both halves count once", away.leave_days == 1 && away.capacity_seconds === 0);
        check("both halves remove the person from shared time", (await board()).on_leave.length == 1);
        await db.runCmdOrThrow("UPDATE leave_request SET status='cancelled' WHERE org_id=? AND leave_request_id=?", [org_id, stamp+"am"]);
        check("cancelling AM restores the morning", !await absent(420) && await absent(450) && (await board()).span.to == midnight/60+450);
        await windows.setWindowAsync({org_id, person_id: owner, timezone: "UTC", start_minute: 450,
            end_minute: 930, days: [1,2,3,4,5], valid_from: monday});
        const split = await board();
        check("zero-overlap pairs respect the adjusted span", !split.shared_minutes && split.zero_overlap_pairs.length == 1);
        await windows.setWindowAsync({org_id, person_id: member, timezone: "Asia/Kolkata", start_minute: 1320,
            end_minute: 360, days: [1,2,3,4,5], valid_from: monday});
        check("overnight second halves cover the next local day", !await absent(1200) && await absent(1230) && await absent(1440));
        await db.runCmdOrThrow("DELETE FROM working_window WHERE org_id=? AND person_id=?", [org_id, member]);
        check("undeclared hours use local noon without inventing capacity",
            !await absent(360) && await absent(390) && (await capacity()).capacity_seconds === null);
        LOG.console(`Half-day projections: ${passed} passed, 0 failed.\n`);
        return true;
    } catch (err) {
        LOG.console(`FAIL half-day projections: ${err.stack}\n`);
        return false;
    } finally {
        for (const table of ["meeting", "notification", "working_window", "leave_request", "audit_event",
            "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
}

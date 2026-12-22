/**
 * K6 — interview suggestions and booking rechecks against real calendar,
 * capacity and recruitment records in the same database transaction.
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const slots = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviewslots.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "interviewslots") return true;
    await db.readyAsync();
    const stamp = Date.now(), now = Math.floor(stamp/1000), day = 86400, today = now - now%day;
    const monday = today + (8 - new Date(stamp).getUTCDay())*day;
    const at = (d, h, m=0) => monday + d*day + h*3600 + m*60;
    const iso = epoch => new Date(epoch*1000).toISOString().slice(0,10);
    const date = d => iso(at(d, 0));
    const {org_id} = await spine.createOrgAsync({name: `Interview slots ${stamp}`, home_jurisdiction: "GB"});
    const people = [];
    let passed = 0, failed = 0;
    const check = (label, value) => {assert.ok(value, label); passed++;};
    const rejects = async (fn, reason) => {await assert.rejects(fn, reason); passed++;};
    try {
        const valid_from = iso(today-day);
        for (const who of ["first", "second", "other"]) {
            const {person_id} = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});
            people.push(person_id);
            await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: "GB",
                contract_type: "employee", valid_from, source: "manual"});
            if (who != "other") await windows.setWindowAsync({org_id, person_id, timezone: "UTC", start_minute: 540,
                end_minute: 1020, days: [1,2,3,4,5], valid_from});
        }
        const [a,b,c] = people;
        const app = `app-${stamp}`, alt = `alt-${stamp}`, panel = `panel-${stamp}`, round_id = "screen";
        for (const id of [app, alt]) await db.runCmdOrThrow(
            `INSERT INTO application(application_id,org_id,candidate_id,requisition_id,workflow_version_id,applied_at,created_at)
            VALUES(?,?,?,?,?,?,?)`, [id, org_id, `candidate-${stamp}`, id, "version", now, now]);

        const spec = {org_id, application_id: app, round_id, interviewer_person_ids: [a,b], timezone_base: "UTC"};
        const suggest = extra => db.runInTransactionAsync(exec =>
            slots.suggestAsync({...spec, from_date: date(0), duration_minutes: 60, ...extra}, exec));
        const booking = (start, extra) => ({...spec, scheduled_start: start, scheduled_end: start + 3600, ...extra});
        const book = (start, extra) => db.runInTransactionAsync(exec => slots.assertAvailableAsync(booking(start, extra), exec));
        const busy = /no longer available/;

        let result = await suggest();
        check("three choices per working day, no weekend or fallback", result.slots.length == 15 &&
            result.next_date === null && result.suggestion === null && result.slots.at(-1).scheduled_end == at(4,17));
        check("spread choices from first to last start", result.slots[0].scheduled_start == at(0,9) &&
            result.slots[1].scheduled_start == at(0,12,30) && result.slots[2].scheduled_start == at(0,16));
        await book(at(0,9));
        await book(at(0,16));
        await rejects(() => book(at(0,8,59)), busy);
        await rejects(() => book(at(0,16,1)), busy);
        await rejects(() => book(at(5,10)), busy);
        await rejects(() => book(today), /future/);
        await rejects(() => suggest({duration_minutes: 14}), /duration/);
        await rejects(() => suggest({duration_minutes: 241}), /duration/);
        await rejects(() => suggest({duration_minutes: 59.5}), /duration/);
        await rejects(() => suggest({from_date: "2099-02-30"}), /valid date/);
        await rejects(() => suggest({timezone_base: "bad/zone"}), /time zone/);
        await rejects(() => suggest({interviewer_person_ids: [b,b]}), /distinct/);
        await rejects(() => suggest({interviewer_person_ids: [a,"unknown"]}), /employed/);
        await rejects(() => suggest({org_id: "unknown"}), /application/);
        result = await suggest({interviewer_person_ids: [a,c]});
        check("no assumed shift or fabricated date", !result.slots.length && !result.next_date && /Split/.test(result.suggestion));
        result = await suggest({from_date: date(1), timezone_base: "Pacific/Kiritimati", duration_minutes: 37});
        check("candidate-local Tuesday starts Monday 10 UTC", result.slots[0].scheduled_start == at(0,10) &&
            result.slots[0].scheduled_end == at(0,10,37));

        const candidate = `candidate-${stamp}`;
        await db.runCmdOrThrow(`INSERT INTO candidate(candidate_id,org_id,full_name,email,created_at,availability_notes)
            VALUES(?,?,?,?,?,?)`, [candidate, org_id, "Interviewee", `candidate.${stamp}@example.invalid`, now, "Evenings preferred"]);
        const setHours = (zone, hours) => db.runCmdOrThrow(
            "UPDATE candidate SET timezone=?,availability_hours=? WHERE org_id=? AND candidate_id=?",
            [zone, hours ? JSON.stringify(hours) : null, org_id, candidate]);
        await setHours("Asia/Kolkata", {days: [2], start_minute: 900, end_minute: 1020});
        result = await suggest();
        check("only the candidate's Tuesday afternoon fits", result.slots.length == 3 &&
            result.slots[0].scheduled_start == at(1,9,30) && result.slots.at(-1).scheduled_end == at(1,11,30));
        await book(at(1,9,30));
        await rejects(() => book(at(0,10)), busy);
        await rejects(() => book(at(1,10,31)), busy);
        await setHours("Pacific/Kiritimati", {days: [2], start_minute: 0, end_minute: 60});
        await rejects(() => book(at(1,9,30)), busy);
        result = await suggest();
        check("Tuesday in the candidate's zone falls on Monday UTC", result.slots.length == 1 &&
            result.slots[0].scheduled_start == at(0,10));
        await book(at(0,10));
        await setHours("America/New_York", {days: [1,2,3,4,5], start_minute: 600, end_minute: 660});
        const year = new Date(stamp).getUTCFullYear()+2;
        for (const [month,hour] of [["01",15],["07",14]]) {
            result = await suggest({from_date: `${year}-${month}-01`});
            check("candidate hours follow seasonal offsets", result.slots.length == 5 &&
                result.slots.every(slot => slot.scheduled_start%day == hour*3600));
        }
        await setHours("America/New_York", null);
        check("free-form notes alone do not restrict scheduling", (await suggest()).slots.length == 15);

        const addMeeting = (exec, id, when) => exec.runCmd(
            `INSERT INTO meeting(meeting_id,org_id,owner_person_id,title,starts_at,ends_at,attendees,status,created_at,updated_at)
            VALUES(?,?,?,'Review',?,?,?,'scheduled',?,?)`, [id, org_id, c, when, when+3600, JSON.stringify([c,b]), now, now]);
        await db.runInTransactionAsync(async exec => {
            await addMeeting(exec, app, at(0,9));
            await rejects(() => slots.assertAvailableAsync(booking(at(0,9)), exec), busy);
            await slots.assertAvailableAsync(booking(at(0,10)), exec);
            await addMeeting(exec, panel, at(0,10));
        });
        const addPanel = (id, application, when, person, meeting) => db.runCmdOrThrow(
            `INSERT INTO panel_assignment(panel_assignment_id,org_id,application_id,round_id,interviewer_person_ids,
                scheduled_start,scheduled_end,scheduled_by,created_at,meeting_id) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            [id, org_id, application, round_id, JSON.stringify([person]), when, when+3600, a, now, meeting]);
        await addPanel(panel, app, at(0,10), b, panel);
        await addPanel(alt, alt, at(1,11), c, null);
        await rejects(() => book(at(0,10)), busy);
        await rejects(() => book(at(1,11)), busy);
        await rejects(() => book(at(1,11), {panel_assignment_id: alt}), /no longer scheduled/);
        await rejects(() => book(at(0,10), {panel_assignment_id: panel, round_id: "wrong"}), /no longer scheduled/);
        await book(at(0,10), {panel_assignment_id: panel});
        result = await suggest({panel_assignment_id: panel});
        check("a move can overlap the old meeting without offering the unchanged slot",
            result.slots[0].scheduled_start == at(0,10,15));
        await rejects(() => book(at(0,9), {panel_assignment_id: panel}), busy);
        result = await suggest();
        check("calendar conflict and linked interview block successive slots", result.slots[0].scheduled_start == at(0,11));
        check("only interviewer aggregate load returned", result.load[1].panels == 1 && result.load[1].seconds == 3600 &&
            result.load[0].panels == 0 && !JSON.stringify(result).includes(panel));
        await db.runCmdOrThrow(`INSERT INTO task(task_id,org_id,task_ref,title,assignee_person_id,created_by,
            created_at,updated_at,due_date,estimate_minutes) VALUES(?,?,'TASK-1','Review',?,?,?,?,?,?)`,
            [app, org_id, b, a, now, now, date(4), 37*60]);
        await book(at(0,11));  // 40 hours less 37 hours of tasks and two distinct busy hours.
        await db.runCmdOrThrow("UPDATE task SET estimate_minutes=? WHERE task_id=?", [38*60,app]);
        await rejects(() => book(at(0,11)), busy);
        result = await suggest();
        check("capacity exhausted, first common date next week", !result.slots.length &&
            result.next_date == date(7) && /Split/.test(result.suggestion));
        await db.runCmdOrThrow("UPDATE task SET due_date=NULL,estimate_minutes=? WHERE task_id=?", [40*60,app]);
        check("undated commitments reserve capacity", !(await suggest()).next_date);
        await db.runCmdOrThrow("UPDATE task SET status='done' WHERE task_id=?", [app]);
        await db.runCmdOrThrow("UPDATE panel_assignment SET status='cancelled' WHERE org_id=?", [org_id]);
        await db.runCmdOrThrow("UPDATE meeting SET status='cancelled' WHERE org_id=?", [org_id]);
        await book(at(0,9));
        await book(at(1,11));
        await rejects(() => book(at(0,10), {panel_assignment_id: panel}), /no longer scheduled/);

        const addLeave = (duration, status) => db.runCmdOrThrow(
            `INSERT INTO leave_request(leave_request_id,org_id,person_id,leave_type,from_date,to_date,
             days_requested,status,evaluation,created_at) VALUES(?,?,?,'annual',?,?,0.5,?,?,?)`,
            [app+duration, org_id, a, date(0), date(0), status, JSON.stringify({duration}), now]);
        await addLeave("am","approved");
        await addLeave("pm","pending");
        await rejects(() => book(at(0,12,30)), busy);
        await book(at(0,13));
        check("only approved half-day blocks", (await suggest()).slots[0].scheduled_start == at(0,13));
        await db.runCmdOrThrow("UPDATE leave_request SET status='approved' WHERE org_id=?", [org_id]);
        check("opposite halves block the entire workday", (await suggest()).slots[0].scheduled_start == at(1,9));
        await windows.setTravelAsync({org_id, person_id: b, timezone: "Asia/Kolkata", valid_from: date(1),
            valid_to: date(2), start_minute: 540, end_minute: 1020});
        result = await suggest({from_date: date(1)});
        check("travel changes free hours and interviewer zone", result.load[1].timezone == "Asia/Kolkata" &&
            result.slots[2].scheduled_end == at(1,11,30));
        await rejects(() => book(at(1,11)), busy);
        await book(at(2,15));
        await windows.setWindowAsync({org_id, person_id: c, timezone: "UTC", start_minute: 1320,
            end_minute: 360, days: [1], valid_from});
        await book(at(1,4), {interviewer_person_ids: [c]});
        await rejects(() => book(at(1,5,1), {interviewer_person_ids: [c]}), busy);
        await windows.setWindowAsync({org_id, person_id: c, timezone: "UTC", start_minute: 550,
            end_minute: 610, days: [3], valid_from: date(2)});
        result = await suggest({interviewer_person_ids: [a,b,c]});
        check("an exact common hour between grid points remains bookable",
            result.slots.length == 1 && result.slots[0].scheduled_start == at(2,9,10));
        await book(at(2,9,10), {interviewer_person_ids: [a,b,c]});
    } catch (err) {
        failed++;
        LOG.console(`  FAIL  interview slot tests threw: ${err}\n`);
        LOG.error(`Interview slot tests threw: ${err.stack}`);
    } finally {
        for (const table of ["task","leave_request","panel_assignment","meeting","application","candidate","working_window","employment","org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
    LOG.console(`Interview slots tests: ${passed} passed, ${failed} failed.\n`);
    return !failed;
}

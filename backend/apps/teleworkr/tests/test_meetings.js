/**
 * Tests meeting creation, cancellation, participant visibility and reminders.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests meetings
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Meetings test failed: ${label} ${detail||""}`);}
}
const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 120)}`, true);}
}

const _now = _ => Math.floor(Date.now()/1000);
const TODAY = new Date().toISOString().substring(0, 10);
const TOMORROW = new Date(Date.now() + 86400000).toISOString().substring(0, 10);
const YESTERDAY = new Date(Date.now() - 86400000).toISOString().substring(0, 10);

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "meetings")) {
        LOG.console("Skipping meetings test case, not called.\n"); return true;
    }
    LOG.console("\nMeeting/calendar-event entity\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testValidation(w);
        await _testCreateAndList(w);
        await _testCancel(w);
        await _testStartingSoon(w);
        await _testScheduler(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  meetings tests threw: ${err}\n`); LOG.error(`Meetings tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nMeetings tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

async function _testValidation(w) {
    LOG.console("\n validation\n");
    const start = _now() + 3600;
    await _checkThrows("an empty title is refused", _ =>
        meetings.createAsync({org_id: w.org_id, owner_person_id: w.alice, title: "  ",
            starts_at: start, ends_at: start + 1800}));
    await _checkThrows("starts_at at or after ends_at is refused", _ =>
        meetings.createAsync({org_id: w.org_id, owner_person_id: w.alice, title: "Sync",
            starts_at: start, ends_at: start}));
    await _checkThrows("an attendee not in the org roster is refused", _ =>
        meetings.createAsync({org_id: w.org_id, owner_person_id: w.alice, title: "Sync",
            starts_at: start, ends_at: start + 1800, attendee_person_ids: ["no-such-person"]}));
}

async function _testCreateAndList(w) {
    LOG.console("\n create, and list by range for owner and attendee\n");
    const start = Math.floor(new Date(`${TOMORROW}T10:00:00Z`).getTime()/1000);
    const meeting = await meetings.createAsync({org_id: w.org_id, owner_person_id: w.alice,
        title: "Sprint sync", starts_at: start, ends_at: start + 1800, attendee_person_ids: [w.bob, w.bob, w.alice]});
    _check("the owner is folded into the stored attendee list", meeting.attendees.includes(w.alice), JSON.stringify(meeting.attendees));
    _check("the named attendee is stored too", meeting.attendees.includes(w.bob), JSON.stringify(meeting.attendees));
    const invites = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='meeting_scheduled' AND object_ref=?",
        [w.org_id, meeting.meeting_id]);
    _check("only the invited colleague receives one scheduling alert",
        invites.length == 1 && invites[0].recipient_person_id == w.bob && invites[0].actor_person_id == w.alice);
    const feed = await notifications.feedAsync(w.org_id, w.bob);
    _check("outside a declared window the invitation is still visible in the feed",
        feed.notifications.some(n => n.object_ref == meeting.meeting_id && n.status == "digest" &&
            JSON.parse(n.payload).starts_at == start && JSON.parse(n.payload).title == meeting.title));

    const forOwner = await meetings.forRangeAsync(w.org_id, w.alice, TOMORROW, TOMORROW);
    _check("the owner sees it in their range", forOwner.some(m => m.meeting_id == meeting.meeting_id), JSON.stringify(forOwner));
    _check("is_owner is true for the owner's own view",
        forOwner.find(m => m.meeting_id == meeting.meeting_id)?.is_owner === true);
    const forAttendee = await meetings.forRangeAsync(w.org_id, w.bob, TOMORROW, TOMORROW);
    _check("the attendee sees it too", forAttendee.some(m => m.meeting_id == meeting.meeting_id), JSON.stringify(forAttendee));
    _check("is_owner is false for an attendee who isn't the owner",
        forAttendee.find(m => m.meeting_id == meeting.meeting_id)?.is_owner === false);
    const forOutsider = await meetings.forRangeAsync(w.org_id, w.carol, TOMORROW, TOMORROW);
    _check("someone neither owner nor attendee does not see it", !forOutsider.some(m => m.meeting_id == meeting.meeting_id));
    const forYesterday = await meetings.forRangeAsync(w.org_id, w.alice, YESTERDAY, YESTERDAY);
    _check("it does not appear outside its own date", !forYesterday.some(m => m.meeting_id == meeting.meeting_id));

    w.ownedMeetingId = meeting.meeting_id;
    _check("Telemeet lists the scheduled meeting for its attendee",
        (await meetings.upcomingAsync(w.org_id, w.bob)).some(m => m.meeting_id == meeting.meeting_id && !m.is_owner));
    _check("Telemeet does not list it for an outsider",
        !(await meetings.upcomingAsync(w.org_id, w.carol)).some(m => m.meeting_id == meeting.meeting_id));
}

async function _testCancel(w) {
    LOG.console("\n cancel — owner only\n");
    await _checkThrows("a non-owner cannot cancel", _ =>
        meetings.cancelAsync({org_id: w.org_id, meeting_id: w.ownedMeetingId, actor_person_id: w.bob}));
    await meetings.cancelAsync({org_id: w.org_id, meeting_id: w.ownedMeetingId, actor_person_id: w.alice});
    const after = await meetings.forRangeAsync(w.org_id, w.alice, TOMORROW, TOMORROW);
    _check("a cancellation also removes it from Telemeet",
        !(await meetings.upcomingAsync(w.org_id, w.bob)).some(m => m.meeting_id == w.ownedMeetingId));
    _check("a cancellation withdraws the invitation from the recipient's feed",
        !(await notifications.feedAsync(w.org_id, w.bob)).notifications.some(n => n.object_ref == w.ownedMeetingId));
    _check("a cancelled meeting drops out of the range listing", !after.some(m => m.meeting_id == w.ownedMeetingId), JSON.stringify(after));
}

async function _testStartingSoon(w) {
    LOG.console("\n meeting_starting — timer and feed, 10 minutes out, deduped\n");
    const soon = await meetings.createAsync({org_id: w.org_id, owner_person_id: w.carol,
        title: "Starting soon", starts_at: _now() + 300, ends_at: _now() + 1800, attendee_person_ids: [w.bob]});
    const later = await meetings.createAsync({org_id: w.org_id, owner_person_id: w.carol,
        title: "Not yet", starts_at: _now() + 3600, ends_at: _now() + 5400});

    const cancelled = await meetings.createAsync({org_id: w.org_id, owner_person_id: w.carol,
        title: "Cancelled", starts_at: _now() + 300, ends_at: _now() + 1800, attendee_person_ids: [w.alice]});
    await meetings.cancelAsync({org_id: w.org_id, meeting_id: cancelled.meeting_id, actor_person_id: w.carol});
    await Promise.all([meetings.raiseStartingSoonNotificationsAsync(w.org_id),
        meetings.raiseStartingSoonNotificationsAsync(w.org_id, w.bob)]);
    const reminders = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='meeting_starting'", [w.org_id]);
    _check("competing workers send one reminder per participant and none for cancelled meetings",
        reminders.length == 2 && reminders.every(n => n.object_ref == soon.meeting_id) &&
        reminders.filter(n => n.recipient_person_id == w.bob).length == 1);
    const soonRows = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='meeting_starting' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, soon.meeting_id]);
    _check("a meeting starting in 5 minutes raises meeting_starting", soonRows.length == 1, JSON.stringify(soonRows));
    const laterRows = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='meeting_starting' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, later.meeting_id]);
    _check("a meeting an hour out does not raise yet", laterRows.length == 0, JSON.stringify(laterRows));

    await meetings.raiseStartingSoonNotificationsAsync(w.org_id, w.carol);
    const afterSecondPoll = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='meeting_starting' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, soon.meeting_id]);
    _check("a second poll within the dedup window does not duplicate the notification", afterSecondPoll.length == 1, JSON.stringify(afterSecondPoll));
    await meetings.cancelAsync({org_id: w.org_id, meeting_id: soon.meeting_id, actor_person_id: w.carol});
    _check("a cancelled meeting no longer offers a reminder to join",
        !(await notifications.feedAsync(w.org_id, w.bob)).notifications.some(n => n.object_ref == soon.meeting_id));
    await notifications.setVolumeAsync(w.org_id, w.bob, "meeting_scheduled", "off");
    const quiet = await meetings.createAsync({org_id: w.org_id, owner_person_id: w.alice,
        title: "Quiet", starts_at: _now() + 3600, ends_at: _now() + 5400, attendee_person_ids: [w.bob]});
    _check("muted invitations do not reach the feed",
        !(await notifications.feedAsync(w.org_id, w.bob)).notifications.some(n => n.object_ref == quiet.meeting_id));
}

async function _testScheduler(w) {
    LOG.console("\n Telemeet scheduling, shared availability and calendar visibility\n");
    const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/meetingpost.js`);
    const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
    const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
    await permissions.ensureBuiltinRolesAsync(w.org_id);
    for (const who of ["alice", "bob"]) await permissions.assignRoleAsync(w.org_id, w[who], "employee",
        {granted_by: "system", valid_from: "2026-01-01"});
    const shift = {org_id: w.org_id, valid_from: "2026-01-01", days: [1,2,3,4,5,6,7]};
    await windows.setWindowAsync({...shift, person_id: w.alice, timezone: "UTC", start_minute: 540, end_minute: 1020});
    await windows.setWindowAsync({...shift, person_id: w.bob, timezone: "Asia/Kolkata", start_minute: 870, end_minute: 990});
    const start = (Math.floor(_now()/86400)+5)*86400 + 9*3600;
    const date = new Date(start*1000).toISOString().slice(0, 10);
    const call = (op, fields={}) => api.doService({op, org: w.org_id, id: `alice.${w.stamp}@example.invalid`,
        owner_person_id: w.bob, title: "Planning", starts_at: start, ends_at: start+1800, attendee_person_ids: [w.bob], ...fields});
    const {roster} = await call("roster");
    _check("only colleagues who can join are selectable", roster.length == 2 &&
        roster.find(p => p.is_self)?.person_id == w.alice && roster.some(p => p.person_id == w.bob));
    const cost = await call("preview", {attendee_person_ids: [w.bob, w.alice, w.bob]});
    _check("cost includes each participant once and respects both time zones",
        cost.team_minutes == 60 && cost.duration_minutes == 30 && cost.participants.length == 2 &&
        cost.participants.every(p => !p.outside_hours && !p.busy && !p.on_leave));
    const late = await call("preview", {starts_at: start+6300, ends_at: start+8100});
    _check("the entire duration must fit each shift to avoid a warning",
        late.participants.filter(p => p.outside_hours).length == 1 && late.participants.find(p => p.outside_hours).person_id == w.bob);
    for (const [label, fields, reason] of [
        ["invalid request ID", {client_request_id: " "}, /request ID/],
        ["missing agenda over 30 minutes", {ends_at: start+1860, agenda: "   "}, /agenda is required/],
        ["non-text agenda", {ends_at: start+3600, agenda: {}}, /agenda may contain/],
        ["oversized agenda", {agenda: "a".repeat(2001)}, /agenda may contain/],
        ["past time", {starts_at: start-7*86400, ends_at: start-7*86400+1800}, /future/],
        ["solo call", {attendee_person_ids: []}, /2 to 6/],
        ["more than six participants", {attendee_person_ids: ["a","b","c","d","e","f"]}, /2 to 6/],
        ["participant without call access", {attendee_person_ids: [w.carol]}, /access/],
        ["another organization", {org: "unknown"}, /organization/]
    ]) {
        const refusal = await call("schedule", fields);
        _check(`refuses ${label}`, !refusal.result && reason.test(refusal.reason), refusal.reason);
    }
    const book = () => call("schedule", {agenda: "   Review the plan   "});
    const race = await Promise.all([book(), book()]);
    _check("concurrent bookings cannot double-book attendees", race.filter(r => r.result).length == 1);
    const booked = race.find(r => r.result).meeting;
    const calendar = await meetings.forRangeAsync(w.org_id, w.bob, date, date);
    _check("calendar retains the agenda and the authenticated organizer", calendar.length == 1 &&
        calendar[0].meeting_id == booked.meeting_id && calendar[0].agenda == "Review the plan" && booked.owner_person_id == w.alice);
    _check("preview reveals conflicts without sharing the other meeting's agenda",
        (await call("preview")).participants.every(p => p.busy && !p.agenda));
    const {slots} = await call("suggest");
    _check("suggestions skip the booked slot and fit both shifts", slots.length == 3 &&
        slots[0].starts_at == start+1800 && slots.every(s => s.ends_at <= start+7200 && s.ends_at-s.starts_at == 1800));
    await dblayer.runCmdOrThrow(
        `INSERT INTO leave_request (leave_request_id,org_id,person_id,leave_type,from_date,to_date,days_requested,status,created_at)
            VALUES (?,?,?,?,?,?,?,?,?)`, [`leave-${w.stamp}`, w.org_id, w.bob, "EL", date, date, 1, "approved", _now()]);
    _check("approved leave is visible before booking", (await call("preview", slots[0])).participants.find(p => p.person_id == w.bob).on_leave);
    _check("a previously free slot cannot be booked over newly approved leave",
        /approved leave/.test((await call("schedule", slots[0])).reason));
    _check("suggestions skip approved leave", (await call("suggest")).slots[0].starts_at == start+86400);
    _check("a longer call with an agenda can be reserved", (await call("schedule", {
        starts_at: start+86400, ends_at: start+86400+3600, agenda: "Discuss next steps"})).result);
    const retry = {client_request_id: "retry_1", starts_at: start+2*86400, ends_at: start+2*86400+1800};
    const [first, second] = await Promise.all([call("schedule", retry), call("schedule", retry)]);
    const replay = await call("schedule", retry);
    _check("concurrent and delayed retries receive the original booking", first.result && second.result && replay.result &&
        first.meeting.meeting_id == second.meeting.meeting_id && first.meeting.meeting_id == replay.meeting.meeting_id &&
        Array.isArray(replay.meeting.attendees) && replay.meeting.attendees.includes(w.bob));
    const alerts = await dblayer.getQueryOrThrow(
        "SELECT 1 FROM notification WHERE org_id=? AND category='meeting_scheduled' AND object_ref=?",
        [w.org_id, first.meeting.meeting_id]);
    _check("retries do not raise duplicate invitations", alerts.length == 1);
    const changed = await call("schedule", {...retry, title: "A different booking"});
    _check("a changed booking cannot reuse a request ID", !changed.result && /different meeting/.test(changed.reason));
    await meetings.cancelAsync({org_id: w.org_id, actor_person_id: w.alice, meeting_id: first.meeting.meeting_id});
    _check("a stale retry cannot resurrect a cancelled booking", /cancelled/.test((await call("schedule", retry)).reason));
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Meetings test ${stamp}`, home_jurisdiction: "GB"});
    const people = {};
    for (const who of ["alice", "bob", "carol"])
        people[who] = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people))
        await spine.recordEmploymentAsync({org_id: org.org_id, person_id: people[who].person_id,
            status: "active", jurisdiction: "GB", manager_person_id: null, contract_type: "employee",
            valid_from: "2026-01-01", source: "manual"});

    return {org_id: org.org_id, stamp, ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["meeting", "notification", "notification_setting", "working_window", "leave_request",
        "audit_event", "capability_grant", "role_capability", "role", "employment"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

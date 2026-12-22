/**
 * K6/K9 — schedule through the employee and candidate API handlers. No SMTP,
 * network or local user data is required. Run with selector "interviews".
 * (C) 2026 TekMonks. All rights reserved.
 */
const assert = require("node:assert/strict");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const recruitment = require(`${TELEWORKR_CONSTANTS.APIDIR}/recruitment.js`);
const staff = require(`${TELEWORKR_CONSTANTS.APIDIR}/recruitmentpost.js`);
const portal = require(`${TELEWORKR_CONSTANTS.APIDIR}/portalpost.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.APIDIR}/meetings.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "interviews") return true;
    await db.readyAsync();
    const stamp = Date.now(), today = Math.floor(stamp/86400000)*86400;
    const iso = d => new Date((today + d*86400)*1000).toISOString().slice(0,10);
    const {org_id} = await spine.createOrgAsync({name: `Interviews ${stamp}`, home_jurisdiction: "IN"});
    const invitations = TELEWORKR_CONSTANTS.CONF.invitations;
    const people = {}, email = role => `${role}.interview.${stamp}@example.invalid`;
    let passed = 0, failed = 0;
    const check = (label, value) => {assert.ok(value, label); passed++;};
    const ok = async promise => {
        const response = await promise;
        assert.equal(response.result, true, response.reason || "Expected API success");
        return response;
    };
    const refused = async (label, promise, reason) => {
        const response = await promise;
        check(label, response.result === false && (!reason || reason.test(response.reason)));
    };
    const call = (api, who, op, body) => api.doService({op, org: org_id, id: email(who), ...body});
    const hire = (op, body, who="hr") => ok(call(recruitment, who, op, body));
    const events = async who => (await ok(call(calendar, who, "for_range", {from_date: iso(0), to_date: iso(14)}))).meetings;

    try {
        TELEWORKR_CONSTANTS.CONF.invitations = {};
        assert.ok(!TELEWORKR_CONSTANTS.CONF.invitations?.smtp, "SMTP must be off for interview API tests");
        await permissions.ensureBuiltinRolesAsync(org_id);
        for (const role of ["admin","hr","lead","employee"]) {
            const {person_id} = await spine.createPersonAsync({display_name: role, email: email(role)});
            people[role] = person_id;
            const valid_from = iso(-30);
            await spine.recordEmploymentAsync({org_id, person_id, status: "active", jurisdiction: "IN",
                contract_type: "employee", valid_from, source: "manual"});
            await permissions.assignRoleAsync(org_id, person_id, role, {granted_by: "system", valid_from});
            await windows.setWindowAsync({org_id, person_id, timezone: "UTC", start_minute: 540, end_minute: 1020,
                days: [1,2,3,4,5], valid_from});
        }
        const workflow_code = `interview-${stamp}`, round_id = "screen";
        await hire("publish_workflow", {workflow_code, title: "Developer", job_family: "Engineering",
            rounds: [{id: round_id, title: "Screen", round_type: "screen", sequence: 1,
                owner_role: "recruiter", sla_days: 2, scorecard_criteria: []}]}, "admin");
        const {requisition_id} = await hire("raise_requisition", {title: "Developer", target_start: iso(45), workflow_code});
        await hire("approve_requisition", {requisition_id}, "admin");
        const apply = name => hire("apply", {requisition_id, full_name: name, email: email(name), timezone: "Asia/Kolkata"});
        const {application_id} = await apply("Candidate");
        const other = await apply("Second");
        const alternate = await hire("generate_portal_link", {application_id: other.application_id});
        await db.runCmdOrThrow("UPDATE application SET applied_at=applied_at-864000 WHERE org_id=? AND application_id=?",
            [org_id, application_id]);

        const interviewer_person_ids = [people.lead, people.employee], meeting_url = "https://meet.example.invalid/round";
        const spec = {application_id, round_id, interviewer_person_ids, timezone_base: "UTC", meeting_url};
        const send = (op, body, who="hr") => call(staff, who, op, {...spec, ...body});
        const search = {from_date: iso(2), duration_minutes: 60};
        await refused("employee cannot search other calendars", send("panel_slots", search, "employee"));
        await refused("closed round unavailable", send("panel_slots", {...search, round_id: "closed"}));
        const {slots} = await ok(send("panel_slots", search, "admin"));
        check("HR and admin have the same available times", slots.length == 15 &&
            (await ok(send("panel_slots", search))).slots[0].scheduled_start == slots[0].scheduled_start);
        const offer = {slots: slots.slice(0,3)};
        await refused("employee cannot send an offer", send("offer_slots", offer, "employee"));
        await refused("non-HTTPS links refused", send("offer_slots", {...offer, meeting_url: "http://meet.example.invalid/"}));
        await refused("past slot refused", send("offer_slots", {slots: [{scheduled_start: today-3600, scheduled_end: today}]}));
        const first = await ok(send("offer_slots", offer));
        const token = first.portal_token;
        const candidate = (op, body) => portal.doService({token, op, ...body});
        const status = () => ok(candidate("status"));
        const hours = {days: [1,2,3,4,5], start_minute: 60, end_minute: 120};
        const setHours = availability_hours => candidate("update_availability", {timezone: "Asia/Kolkata", availability_hours});
        await refused("portal rejects a reversed range", setHours({...hours, end_minute: 55}));
        await refused("portal rejects times outside the day", setHours({...hours, end_minute: 1440}));
        await refused("portal rejects invalid weekdays", setHours({...hours, days: [0]}));
        check("portal saves hours", (await setHours(hours)).result === "updated");
        check("portal accepts notes", (await candidate("update_availability", {availability_notes: "Early hours"})).result === "updated");
        check("portal retains candidate hours across notes-only updates",
            (await status()).candidate.availability_hours?.start_minute === 60);
        await refused("candidate cannot book a slot outside updated availability",
            candidate("choose_slot", {offer_id: first.offer.offer_id, scheduled_start: slots[0].scheduled_start}), /available/);
        check("portal accepts an explicit reset", (await setHours(null)).result === "updated");
        check("portal can clear constraints", !(await status()).candidate.availability_hours);
        const choose = (id, slot, key=token) => candidate("choose_slot", {token: key, offer_id: id, scheduled_start: slot.scheduled_start});
        check("portal-only offer has no booking side effects", token && first.delivery == "portal_only" &&
            (await status()).slot_offers.length == 1 && !(await events("lead")).length);
        await ok(send("cancel_slots", {offer_id: first.offer.offer_id}));
        check("withdrawal removes choices", !(await status()).slot_offers.length);
        await refused("withdrawn offer cannot book", choose(first.offer.offer_id, slots[0]));
        const second = await ok(send("offer_slots", offer));
        // Reproduce an offer left open past its first start without moving the system clock.
        const expired = {scheduled_start: today-3600, scheduled_end: today};
        await db.runCmdOrThrow("UPDATE interview_slot_offer SET slots=? WHERE org_id=? AND offer_id=?",
            [JSON.stringify([expired,...offer.slots.slice(1)]), org_id, second.offer.offer_id]);
        check("portal hides expired choices", (await status()).slot_offers[0].slots.length == 2);
        await refused("previously offered time cannot be accepted after it expires",
            choose(second.offer.offer_id, expired), /offered/);
        const latest = await ok(send("offer_slots", offer));
        const {offer_id} = latest.offer;
        const visible = (await status()).slot_offers;
        check("only the replacement is visible and attendee IDs stay private", visible.length == 1 &&
            visible[0].offer_id == offer_id && visible[0].slots.length == 3 && !visible[0].interviewer_person_ids && !visible[0].meeting_url);
        await refused("replaced offer cannot book", choose(second.offer.offer_id, slots[1]));
        await refused("another application cannot book this offer", choose(offer_id, slots[0], alternate.token));
        await refused("cannot book an unoffered time", choose(offer_id, slots[3]), /offered/);
        const {meeting} = await ok(call(calendar, "lead", "create", {title: "Other meeting",
            starts_at: slots[0].scheduled_start, ends_at: slots[0].scheduled_end, attendee_person_ids: [people.employee]}));
        await refused("newly busy interviewer prevents stale choice", choose(offer_id, slots[0]), /available/);
        check("conflict leaves the offer open", (await status()).slot_offers.length == 1);
        check("owner may cancel a regular meeting",
            (await call(calendar, "lead", "cancel", {meeting_id: meeting.meeting_id})).result == "cancelled");
        const choices = await Promise.all([choose(offer_id, slots[1]), choose(offer_id, slots[2])]);
        check("two racing choices yield one success", choices.filter(r => r.result).length == 1);
        const {panel} = choices.find(r => r.result);
        const {panel_assignment_id} = panel;
        const booked = await status();
        check("candidate sees one booked interview, names and meeting link", !booked.slot_offers.length &&
            booked.scheduled_rounds.length == 1 && booked.next_round.meeting_url == meeting_url &&
            booked.next_round.interviewers.length == 2 && !booked.next_round.interviewers[0].person_id);
        const leadEvents = await events("lead"), teammateEvents = await events("employee");
        const [event] = leadEvents;
        check("one shared event owned by first interviewer", leadEvents.length == 1 && teammateEvents.length == 1 &&
            event.meeting_id == teammateEvents[0].meeting_id && event.is_owner && !teammateEvents[0].is_owner &&
            event.attendees.join() == interviewer_person_ids.join() && event.starts_at == panel.scheduled_start &&
            event.meeting_url == meeting_url && teammateEvents[0].meeting_url == meeting_url);
        check("non-attendee cannot read the event", !(await events("hr")).length);
        await languages.setOwnAsync(org_id, people.lead, "ja");
        check("only the system prefix follows the calendar viewer's language",
            (await events("lead"))[0].title == "面接 · Screen" && (await events("employee"))[0].title == "Interview · Screen");
        await refused("owner cannot cancel through calendar", call(calendar, "lead", "cancel", {meeting_id: event.meeting_id}), /Recruitment/);
        const move = (slot, key=token) => candidate("reschedule", {token: key, panel_assignment_id, ...slot});
        await refused("unrelated candidate cannot move the panel", move(slots[3], alternate.token));
        const replacement = meeting_url + "-new";
        const moved = await ok(send("reschedule_panel", {panel_assignment_id, ...slots[3], meeting_url: replacement, reason: "Travel"}));
        check("staff move keeps round without using candidate allowance", moved.panel.round_id == round_id &&
            moved.panel.candidate_reschedule_count == 0 && moved.panel.calendar_sequence == 1 &&
            moved.panel.meeting_id != event.meeting_id && (await events("lead")).length == 1);
        await refused("candidate cannot change duration", move({...slots[4], scheduled_end: slots[4].scheduled_end+60}));
        check("first candidate move counted", (await ok(move(slots[4]))).panel.candidate_reschedule_count == 1);
        check("second candidate move counted", (await ok(move(slots[5]))).panel.candidate_reschedule_count == 2);
        await refused("third move prompts recruiter contact", move(slots[6]), /recruiter/);
        const current = (await status()).next_round;
        check("round, replacement URL and calendar agree after moves", current.calendar_sequence == 3 &&
            current.round_title == "Screen" && current.panel_assignment_id == panel_assignment_id &&
            current.meeting_url == replacement && (await events("employee"))[0].starts_at == slots[5].scheduled_start);
        const cancel = {panel_assignment_id, reason: "Personal conflict"};
        await refused("another token cannot cancel this panel", candidate("cancel_panel", {...cancel, token: alternate.token}));
        await refused("a reason is required", candidate("cancel_panel", {panel_assignment_id}));
        await ok(candidate("cancel_panel", cancel));
        check("cancellation clears both calendars and keeps the application open", !(await events("lead")).length &&
            !(await events("employee")).length && !(await status()).next_round && !(await status()).terminal);
        await refused("duplicate cancellation rejected", candidate("cancel_panel", cancel));
        await hire("transition", {application_id, round_id, kind: "advanced"});
        const funnel = await hire("funnel", {workflow_code});
        check("latest move resets SLA for the ten-day-old application", funnel.time_in_stage[0].sla_met_pct == 100 &&
            funnel.time_in_stage[0].median_days < 1);

        const direct = {...slots[6], application_id: other.application_id, client_event_id: `book-${stamp}`};
        await refused("employee cannot book directly", send("schedule_panel", direct, "employee"));
        const created = await ok(send("schedule_panel", direct));
        const replayed = await ok(send("schedule_panel", direct));
        check("direct booking replay is idempotent", replayed.replay && replayed.panel.meeting_id == created.panel.meeting_id &&
            replayed.panel.panel_assignment_id == created.panel.panel_assignment_id && (await events("lead")).length == 1);
        await refused("reusing a booking reference for another application fails",
            send("schedule_panel", {...direct, application_id}), /reference/);
        await ok(send("panel_outcome", {panel_assignment_id: created.panel.panel_assignment_id, outcome: "cancelled",
            reason: "Interviewer unavailable"}));
        check("staff cancellation retires the linked meeting", !(await events("lead")).length);

        // A terminal action must release outstanding invitations on the same
        // transaction. A stale page cannot book after the workflow has closed.
        const final = await apply("Closing");
        const schedule = app => send("schedule_panel", {...slots[1], application_id: app.application_id});
        const propose = app => send("offer_slots", {application_id: app.application_id, slots: [slots[0]]});
        const bookedAgain = await ok(schedule(other));
        const waiting = await ok(propose(other));
        const notices = await db.getQueryOrThrow(`SELECT DISTINCT recipient_person_id FROM notification
            WHERE org_id=? AND object_ref=? AND category='meeting_scheduled'`, [org_id, bookedAgain.panel.meeting_id]);
        check("both interviewers notified", interviewer_person_ids.every(id => notices.some(n => n.recipient_person_id == id)));
        // Bring the event into the reminder window without changing the scheduled panel.
        await db.runCmdOrThrow("UPDATE meeting SET starts_at=? WHERE org_id=? AND meeting_id=?",
            [Math.floor(Date.now()/1000)+300, org_id, bookedAgain.panel.meeting_id]);
        await meetings.raiseStartingSoonNotificationsAsync(org_id, people.lead);
        const reminder = async () => (await notifications.feedAsync(org_id, people.lead)).notifications.find(
            row => row.category == "meeting_starting" && row.object_ref == bookedAgain.panel.meeting_id);
        check("upcoming interview reminder shows the localized calendar title", (await reminder())?.body == "面接 · Screen");
        await languages.setOwnAsync(org_id, people.lead, "hi");
        check("existing reminders reflect a language change", (await reminder())?.body == "साक्षात्कार · Screen");
        await hire("transition", {application_id: other.application_id, round_id, kind: "rejected", reason: "Closing this round"});
        check("closing the round releases calendar time", !(await events("lead")).length);
        await refused("a closed offer cannot book on a stale page", candidate("choose_slot", {token: waiting.portal_token,
            offer_id: waiting.offer.offer_id, scheduled_start: slots[0].scheduled_start}));
        await ok(schedule(final));
        const pending = await ok(propose(final));
        const withdrawn = await candidate("withdraw", {token: pending.portal_token});
        check("withdrawal releases future panels", withdrawn.result == "withdrawn" && !(await events("employee")).length);
        const remaining = await db.getQueryOrThrow("SELECT offer_id FROM interview_slot_offer WHERE org_id=? AND status='open'", [org_id]);
        check("withdrawal closes the remaining choices", !remaining.length);
    } catch (err) {
        failed++;
        LOG.console(`  FAIL  interviews tests threw: ${err}\n`);
        LOG.error(`Interviews tests threw: ${err.stack}`);
    } finally {
        TELEWORKR_CONSTANTS.CONF.invitations = invitations;
        for (const table of ["interview_delivery","interview_slot_offer","candidate_portal_link","panel_assignment",
            "meeting","notification","language_preference","stage_transition","application","candidate","requisition","workflow_pointer",
            "workflow_version","working_window","audit_event","capability_grant","role_capability","role","employment","org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of Object.values(people)) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
    LOG.console(`Interviews tests: ${passed} passed, ${failed} failed.\n`);
    return !failed;
}

/**
 * E5 — weekly office plans, team totals, desk configuration, reservations
 * and automatic release of unused desks.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests officedays
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const officedays = require(`${TELEWORKR_CONSTANTS.LIBDIR}/officedays.js`);
const post = require(`${TELEWORKR_CONSTANTS.APIDIR}/officedayspost.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Office days test failed: ${label} ${detail||""}`);}
}
const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 120)}`, true);}
}

// 2026-06-01 is a Monday — the same fixed past week test_workload.js already
// established as a known Mon-Sun anchor, reused here for the same determinism.
const MONDAY = "2026-06-01", TUESDAY = "2026-06-02", FRIDAY = "2026-06-05";

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "officedays")) {
        LOG.console("Skipping officedays test case, not called.\n"); return true;
    }
    LOG.console("\nE5 office-day status\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testValidation(w);
        await _testCorrection(w);
        await _testWeekAndCohort(w);
        await _testCohortFallback(w);
        await _testCoLocation(w);
        await _testDesks(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  officedays tests threw: ${err}\n`); LOG.error(`Officedays tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nOffice days tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

async function _testValidation(w) {
    LOG.console("\n validation\n");
    await _checkThrows("an invalid status is refused", _ =>
        officedays.setStatusAsync({org_id: w.org_id, person_id: w.alice, status_date: MONDAY, status: "beach"}));
    await _checkThrows("a malformed date is refused", _ =>
        officedays.setStatusAsync({org_id: w.org_id, person_id: w.alice, status_date: "not-a-date", status: "home"}));
}

async function _testCorrection(w) {
    LOG.console("\n re-setting a date corrects rather than duplicates\n");
    await officedays.setStatusAsync({org_id: w.org_id, person_id: w.alice, status_date: MONDAY, status: "home"});
    await officedays.setStatusAsync({org_id: w.org_id, person_id: w.alice, status_date: MONDAY, status: "office", location: "NYC"});
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM office_day_status WHERE org_id=? AND person_id=? AND status_date=?", [w.org_id, w.alice, MONDAY]);
    _check("exactly one row exists for that person/date", rows.length == 1, JSON.stringify(rows));
    _check("it reflects the latest correction, not the first write",
        rows[0].status == "office" && rows[0].location == "NYC", JSON.stringify(rows[0]));
}

async function _testWeekAndCohort(w) {
    LOG.console("\n the week, for the caller and their cohort\n");
    await officedays.setStatusAsync({org_id: w.org_id, person_id: w.carol, status_date: TUESDAY, status: "elsewhere", location: "SF"});

    const week = await officedays.weekStatusAsync(w.org_id, w.alice, MONDAY);
    _check("exactly the 5 weekdays are returned", week.days.length == 5 &&
        week.days[0] == MONDAY && week.days[4] == FRIDAY, JSON.stringify(week.days));
    _check("the caller is first and marked is_self", week.people[0].person_id == w.alice && week.people[0].is_self === true);
    _check("alice and carol share a manager (bob), so carol is in alice's cohort",
        week.people.some(p => p.person_id == w.carol && !p.is_self), JSON.stringify(week.people.map(p => p.person_id)));
    _check("alice's own Monday correction is reflected",
        week.people[0].statuses[MONDAY]?.status == "office" && week.people[0].statuses[MONDAY]?.location == "NYC");
    _check("carol's Tuesday status is visible to alice too",
        week.people.find(p => p.person_id == w.carol).statuses[TUESDAY]?.location == "SF");
    _check("a day nobody declared is simply absent, not a fabricated default",
        week.people[0].statuses[FRIDAY] === null, JSON.stringify(week.people[0].statuses[FRIDAY]));
    _check("the average includes the caller and counts only office days", week.my_days == 1 && week.team_average == 0.5);
    _check("the schedule works without a configured office", week.office === null && !week.can_configure);
}

async function _testCohortFallback(w) {
    LOG.console("\n no manager — falls back to the org roster minus self\n");
    const week = await officedays.weekStatusAsync(w.org_id, w.bob, MONDAY);
    const others = week.people.filter(p => !p.is_self).map(p => p.person_id);
    _check("bob (no manager) falls back to the whole org roster minus himself, not an empty cohort",
        others.includes(w.alice) && others.includes(w.carol) && others.includes(w.dave) && !others.includes(w.bob),
        JSON.stringify(others));
}

async function _testCoLocation(w) {
    LOG.console("\n co-location — both in the office, the same day\n");
    await officedays.setStatusAsync({org_id: w.org_id, person_id: w.alice, status_date: FRIDAY, status: "office"});
    await officedays.setStatusAsync({org_id: w.org_id, person_id: w.carol, status_date: FRIDAY, status: "office"});
    const week = await officedays.weekStatusAsync(w.org_id, w.alice, MONDAY);
    _check("Friday, both in the office, is flagged as co-location",
        week.co_location.some(c => c.date == FRIDAY && c.with.includes("carol")), JSON.stringify(week.co_location));
    _check("Monday — alice in the office alone (carol has no Monday status) — is not flagged",
        !week.co_location.some(c => c.date == MONDAY), JSON.stringify(week.co_location));
}

async function _testDesks(w) {
    LOG.console("\n office setup, capacity and competing bookings\n");
    const {org_id, alice, bob, carol, dave} = w;
    const config = {org_id, person_id: bob, name: "Waterloo", timezone: "UTC", release_time: "10:30",
        desks: [{label: "A", facilities: "Monitor"}, {label: "B", facilities: "Standing desk"}]};
    await _checkThrows("staff cannot configure the office", () =>
        officedays.configureOfficeAsync({...config, person_id: alice}));
    await _checkThrows("invalid time zones are refused", () =>
        officedays.configureOfficeAsync({...config, timezone: "No/Such_Zone"}));
    await _checkThrows("non-string release times cannot silently disable the deadline", () =>
        officedays.configureOfficeAsync({...config, release_time: false}));
    await _checkThrows("two desks cannot share a label", () =>
        officedays.configureOfficeAsync({...config, desks: [config.desks[0], config.desks[0]]}));
    await officedays.configureOfficeAsync(config);

    // Reserve on a future Monday even if the suite runs on a weekend.
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + 15 - (date.getUTCDay() || 7));
    const monday = date.toISOString().slice(0, 10);
    const week = person => officedays.weekStatusAsync(org_id, person, monday);
    const setup = await week(bob);
    const {desks, capacity} = setup.office;
    const a = desks.find(d => d.label == "A"), b = desks.find(d => d.label == "B");
    _check("only the administrator can manage the configured desks", setup.can_configure && !(await week(alice)).can_configure);
    _check("facilities and availability are returned for each desk",
        a.facilities == "Monitor" && b.facilities == "Standing desk" && a.available.includes(monday));
    _check("capacity is computed from configured desks", capacity[monday].total == 2 && capacity[monday].available == 2);

    const request = person_id => ({org_id, person_id, status_date: monday});
    const book = (person, desk, extra) => officedays.bookDeskAsync({...request(person), desk_id: desk.desk_id, ...extra});
    const results = await Promise.allSettled([book(alice, a), book(carol, a)]);
    _check("two simultaneous bookings yield one reservation", results.filter(r => r.status == "fulfilled").length == 1);
    const [winner, other] = results[0].status == "fulfilled" ? [alice, carol] : [carol, alice];
    // A client can retry after a successful save whose response was lost.
    await officedays.configureOfficeAsync(config);
    const saved = (await week(bob)).office;
    const records = await dblayer.getQueryOrThrow("SELECT COUNT(*) AS count FROM office_config WHERE org_id=?", [org_id]);
    _check("retry keeps one office and its existing desk identities", records[0].count == 1 &&
        saved.desks.length == 2 && saved.desks.every(d => desks.some(original =>
            original.desk_id === d.desk_id && original.label === d.label)));
    const taken = await week(winner), lost = await week(other);
    _check("booking assigns Office and marks the desk taken", taken.office.bookings[monday]?.desk_id == a.desk_id &&
        taken.people[0].statuses[monday]?.status == "office" && taken.my_days == 1 && taken.office.capacity[monday].available == 1);
    _check("a failed booking leaves the caller's plan unchanged and keeps the other booking private",
        !lost.office.bookings[monday] && !lost.people[0].statuses[monday] &&
        !lost.office.desks.find(d => d.desk_id == a.desk_id).available.includes(monday));
    await _checkThrows("cannot remove an occupied desk", () =>
        officedays.configureOfficeAsync({...config, name: "Changed", desks: [config.desks[1]]}));
    const preserved = (await week(winner)).office;
    _check("failed reconfiguration preserves office, desks and reservations", preserved.name == config.name &&
        preserved.desks.length == 2 && preserved.bookings[monday]?.desk_id == a.desk_id);
    await book(other, b);
    const full = await week(dave);
    _check("a full day leaves other weekdays available", !full.office.capacity[monday].available &&
        full.office.capacity[full.days[1]].available == 2);
    await _checkThrows("a full desk cannot be booked again", () => book(dave, b));
    const hold = (await week(other)).office.bookings[monday];
    const cancel = (actor, overrides={}) => post.doService({
        op: "cancel_desk", id: `${actor == alice ? "alice" : "carol"}.${w.stamp}@example.invalid`, org: org_id,
        status_date: monday, booking_id: hold.booking_id, desk_id: hold.desk_id, ...overrides});
    _check("a forged owner cannot cancel another person's booking",
        !(await cancel(winner, {person_id: other})).result &&
        !(await week(other)).office.capacity[monday].available);
    _check("a mismatched desk is refused", !(await cancel(other, {desk_id: a.desk_id})).result);
    _check("owner can cancel and retry after a lost response", hold.booking_id &&
        (await cancel(other)).result && (await cancel(other)).result);
    const cancelled = (await week(other)).office;
    _check("cancelling clears the booking and restores capacity", !cancelled.bookings[monday] &&
        cancelled.capacity[monday].available == 1 && cancelled.desks.find(d => d.desk_id == b.desk_id).available.includes(monday));
    await book(dave, b);
    _check("another employee can immediately reserve the released desk", (await week(dave)).office.bookings[monday].desk_id == b.desk_id);
    await officedays.cancelDeskAsync(request(dave));
    await book(other, b);
    _check("stale cancellation cannot remove a new hold on the same desk", !(await cancel(other)).result &&
        (await week(other)).office.bookings[monday].booking_id != hold.booking_id && !(await week(other)).office.capacity[monday].available);
    await officedays.setStatusAsync({...request(other), status: "home"});
    const home = await week(other);
    _check("switching to Home frees the desk", home.people[0].statuses[monday].status == "home" &&
        home.office.capacity[monday].available == 1);
    await book(other, b);
    await _checkThrows("future reservations cannot be checked in", () => officedays.checkInAsync(request(winner)));

    const originalNow = Date.now;
    try {
        Date.now = () => Date.parse(`${monday}T09:00:00Z`);
        await officedays.checkInAsync(request(winner));
        _check("a reservation is held until the office deadline", (await week(other)).office.bookings[monday]?.status == "reserved");
        Date.now = () => Date.parse(`${monday}T10:31:00Z`);
        const released = (await week(other)).office;
        _check("a missed check-in releases only the unused desk", released.bookings[monday]?.status == "released" &&
            released.capacity[monday].available == 1 && (await week(winner)).office.bookings[monday]?.status == "checked_in");
        await _checkThrows("late bookings need explicit check-in", () => book(dave, b));
        await book(dave, b, {check_in: true});
        _check("the released desk can be reused with immediate check-in",
            (await week(dave)).office.bookings[monday]?.status == "checked_in");
        Date.now = () => Date.parse(`${monday}T23:59:00Z`) + 86400000;
        await _checkThrows("past reservations cannot be cancelled", () => officedays.cancelDeskAsync(request(winner)));
    } finally { Date.now = originalNow; }
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Office days test ${stamp}`, home_jurisdiction: "GB"});
    const people = {};
    for (const who of ["alice", "bob", "carol", "dave"])
        people[who] = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});

    const line = {alice: people.bob.person_id, carol: people.bob.person_id, bob: null, dave: null};
    for (const who of Object.keys(people))
        await spine.recordEmploymentAsync({org_id: org.org_id, person_id: people[who].person_id,
            status: "active", jurisdiction: "GB", manager_person_id: line[who], contract_type: "employee",
            valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    for (const who of Object.keys(people)) await permissions.assignRoleAsync(org.org_id, people[who].person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "admin", from);

    return {org_id: org.org_id, stamp, ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["office_booking", "office_desk", "office_config", "office_day_status",
            "role_capability", "role", "capability_grant", "employment"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dave"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

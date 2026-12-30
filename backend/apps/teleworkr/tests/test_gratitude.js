/**
 * Tests Digital Gratitude — submission, recipient validation, Option B
 * anonymity on public and HR APIs, audit privacy, role-based access control,
 * separation of approval and publication, publication windows, atomic batch
 * publish, and shell projection.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests gratitude
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const shell = require(`${TELEWORKR_CONSTANTS.LIBDIR}/shell.js`);
const gratitude = require(`${TELEWORKR_CONSTANTS.LIBDIR}/gratitude.js`);
const readApi = require(`${TELEWORKR_CONSTANTS.APIDIR}/gratitude.js`);
const writeApi = require(`${TELEWORKR_CONSTANTS.APIDIR}/gratitudepost.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}\n`); LOG.error(`Gratitude test failed: ${label} ${detail || ""}`);}
};

const _email = (w, who) => `${who}.${w.stamp}@example.invalid`;
const _get = (w, op, who, fields = {}) => readApi.doService({op, org: w.org_id, id: _email(w, who), ...fields});
const _post = (w, op, who, fields = {}) => writeApi.doService({op, org: w.org_id, id: _email(w, who), ...fields});
const _dateOffset = days => new Date(Date.now() + days * 86400000).toISOString().substring(0, 10);

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "gratitude")) {
        LOG.console("Skipping gratitude test case, not called.\n"); return true;
    }
    LOG.console("\nDigital Gratitude\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testShellProjection(w);
        await _testRecipientsAndSubmit(w);
        await _testAuthorization(w);
        await _testReviewAndWindows(w);
        await _testPublishAndPublicBoard(w);
        await _testAuditPrivacy(w);
        await _testMigrationAndErasure(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  gratitude tests threw: ${err}\n`); LOG.error(`Gratitude tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nGratitude tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
};

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Gratitude test ${stamp}`, home_jurisdiction: "IN"});
    const otherOrg = await spine.createOrgAsync({name: `Other org ${stamp}`, home_jurisdiction: "IN"});

    const people = {};
    for (const who of ["alice", "bob", "carol", "hr1", "hr2", "admin", "inactive", "outsider"]) {
        people[who] = await spine.createPersonAsync({
            display_name: who.toUpperCase(),
            email: `${who}.${stamp}@example.invalid`,
            home_timezone: "Asia/Kolkata"
        });
    }

    const base = {org_id: org.org_id, jurisdiction: "IN", contract_type: "employee", valid_from: "2026-01-01", source: "manual"};
    for (const who of ["alice", "bob", "carol", "hr1", "hr2", "admin"]) {
        await spine.recordEmploymentAsync({...base, person_id: people[who].person_id, status: "active"});
    }
    await spine.recordEmploymentAsync({...base, person_id: people.inactive.person_id, status: "ended"});
    await spine.recordEmploymentAsync({
        org_id: otherOrg.org_id, person_id: people.outsider.person_id,
        status: "active", jurisdiction: "IN", contract_type: "employee", valid_from: "2026-01-01", source: "manual"
    });

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    await permissions.assignRoleAsync(org.org_id, people.alice.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.bob.person_id, "employee", from);
    await permissions.assignRoleAsync(org.org_id, people.carol.person_id, "lead", from);
    await permissions.assignRoleAsync(org.org_id, people.hr1.person_id, "hr", from);
    await permissions.assignRoleAsync(org.org_id, people.hr2.person_id, "hr", from);
    await permissions.assignRoleAsync(org.org_id, people.admin.person_id, "admin", from);

    return {
        org_id: org.org_id,
        other_org_id: otherOrg.org_id,
        stamp,
        ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.person_id])),
        ids: {}
    };
}

async function _testShellProjection(w) {
    LOG.console("\n shell projection\n");
    const ids = p => p.consoles.flatMap(g => g.surfaces.map(s => s.id));
    const emp = await shell.projectAsync({org_id: w.org_id, person_id: w.alice});
    const hr = await shell.projectAsync({org_id: w.org_id, person_id: w.hr1});
    const admin = await shell.projectAsync({org_id: w.org_id, person_id: w.admin});

    _check("employee sees gratitude inside Gratitude console",
        emp.consoles.some(g => g.console == "Gratitude" && g.surfaces.some(s => s.id == "gratitude")));
    _check("employee does not see gratitudemanage", !ids(emp).includes("gratitudemanage"));
    _check("hr sees both gratitude and gratitudemanage",
        ids(hr).includes("gratitude") && ids(hr).includes("gratitudemanage"));
    _check("admin sees both gratitude and gratitudemanage",
        ids(admin).includes("gratitude") && ids(admin).includes("gratitudemanage"));
}

async function _testRecipientsAndSubmit(w) {
    LOG.console("\n recipients & submission\n");
    const rec = await _get(w, "recipients", "alice");
    _check("recipients succeeds for active employee", rec.result === true, rec.reason);
    _check("recipients reports window_open=false before any window opens", rec.window_open === false);
    const recIds = rec.recipients.map(r => r.person_id);
    _check("recipients includes active colleague bob", recIds.includes(w.bob));
    _check("recipients excludes self", !recIds.includes(w.alice));
    _check("recipients excludes ended employee", !recIds.includes(w.inactive));
    _check("recipients excludes other-org employee", !recIds.includes(w.outsider));
    _check("recipients never exposes email", rec.recipients.every(r => r.email === undefined));

    // Submissions MUST be blocked when no window is open.
    const noWinSub = await _post(w, "submit", "alice", {
        recipient_person_id: w.bob, description: "Should fail without window", is_anonymous: false
    });
    _check("submission is refused when no window is open", noWinSub.result === false);

    // Date validation on window creation.
    const missingDates = await _post(w, "open_window", "hr1", {title: "Missing dates"});
    _check("open_window requires start and end dates", missingDates.result === false);

    const invalidDate = await _post(w, "open_window", "hr1", {
        title: "Bad date", starts_on: "2026-02-30", ends_on: "2026-03-01"
    });
    _check("open_window rejects invalid calendar dates", invalidDate.result === false);

    const reversedDates = await _post(w, "open_window", "hr1", {
        title: "Reversed", starts_on: _dateOffset(5), ends_on: _dateOffset(2)
    });
    _check("open_window rejects end date before start date", reversedDates.result === false);

    const pastEnd = await _post(w, "open_window", "hr1", {
        title: "Past window", starts_on: _dateOffset(-5), ends_on: _dateOffset(-1)
    });
    _check("open_window rejects end date in the past", pastEnd.result === false);

    // Scheduled (future) window blocks submissions until start date.
    const schedWin = await _post(w, "open_window", "hr1", {
        title: "Future window", starts_on: _dateOffset(3), ends_on: _dateOffset(10)
    });
    _check("HR can open a scheduled future window",
        schedWin.result === true && schedWin.window.active_state == "scheduled" && schedWin.window.is_accepting_submissions === false,
        schedWin.reason);

    const schedSub = await _post(w, "submit", "alice", {
        recipient_person_id: w.bob, description: "Too early!", is_anonymous: false
    });
    _check("submission is refused before window start date", schedSub.result === false);

    const schedRec = await _get(w, "recipients", "alice");
    _check("recipients reports window_open=false for scheduled window",
        schedRec.window_open === false && schedRec.active_window?.active_state == "scheduled");

    // Simulate an expired window (ends_on moved into the past).
    await dblayer.runCmdOrThrow(
        "UPDATE gratitude_publication_window SET starts_on=?, ends_on=? WHERE window_id=?",
        [_dateOffset(-5), _dateOffset(-1), schedWin.window.window_id]);
    const expSub = await _post(w, "submit", "alice", {
        recipient_person_id: w.bob, description: "Too late!", is_anonymous: false
    });
    _check("submission is refused after window end date", expSub.result === false);
    const closedSched = await _post(w, "close_window", "hr1", {window_id: schedWin.window.window_id});
    _check("HR can close expired window", closedSched.result === true && closedSched.window.status == "closed");

    // Open an active window covering today.
    const activeWin = await _post(w, "open_window", "hr1", {
        title: "December Gratitude", notes: "Q4 celebration",
        starts_on: _dateOffset(-1), ends_on: _dateOffset(7)
    });
    _check("HR can open an active dated window",
        activeWin.result === true && activeWin.window.active_state == "active" && activeWin.window.is_accepting_submissions === true,
        activeWin.reason);
    w.win1 = activeWin.window.window_id;

    const dupWin = await _post(w, "open_window", "hr2", {
        title: "Duplicate window", starts_on: _dateOffset(0), ends_on: _dateOffset(3)
    });
    _check("cannot open a second concurrent window", dupWin.result === false);

    const recOpen = await _get(w, "recipients", "alice");
    _check("recipients reports window_open=true during active window", recOpen.window_open === true);

    const selfRes = await _post(w, "submit", "alice", {
        recipient_person_id: w.alice, description: "Self praise", is_anonymous: false
    });
    _check("self-gratitude is refused", selfRes.result === false);

    const inactiveRes = await _post(w, "submit", "alice", {
        recipient_person_id: w.inactive, description: "Thanks!", is_anonymous: false
    });
    _check("ended recipient is refused", inactiveRes.result === false);

    const outsiderRes = await _post(w, "submit", "alice", {
        recipient_person_id: w.outsider, description: "Thanks!", is_anonymous: false
    });
    _check("cross-org recipient is refused", outsiderRes.result === false);

    const endedActorRes = await _post(w, "submit", "inactive", {
        recipient_person_id: w.bob, description: "Thanks!", is_anonymous: false
    });
    _check("ended actor cannot submit", endedActorRes.result === false);

    // Attempt to spoof sender_person_id — server MUST ignore it and record alice.
    const pubSub = await _post(w, "submit", "alice", {
        recipient_person_id: w.bob,
        sender_person_id: w.carol,
        description: "Thanks Bob for pairing on the release!",
        is_anonymous: false
    });
    _check("public submission succeeds in submitted state during active window",
        pubSub.result === true && pubSub.submission.status == "submitted" && pubSub.submission.submission_window_id == w.win1,
        pubSub.reason);
    w.ids.pub = pubSub.submission.submission_id;

    const [storedPub] = await dblayer.getQueryOrThrow(
        "SELECT sender_person_id, status, submission_window_id FROM gratitude_submission WHERE submission_id=?", [w.ids.pub]);
    _check("spoofed sender_person_id is ignored (uses authenticated actor)",
        storedPub.sender_person_id == w.alice && storedPub.status == "submitted" && storedPub.submission_window_id == w.win1);

    const anonSub = await _post(w, "submit", "alice", {
        recipient_person_id: w.carol,
        description: "Quietly saved our demo day, thank you Carol!",
        is_anonymous: true
    });
    _check("anonymous submission succeeds", anonSub.result === true && anonSub.submission.is_anonymous === true);
    w.ids.anon = anonSub.submission.submission_id;

    const holdSub = await _post(w, "submit", "bob", {
        recipient_person_id: w.alice,
        description: "Thanks Alice for reviewing the PR!",
        is_anonymous: false
    });
    w.ids.hold = holdSub.submission.submission_id;

    const rejectSub = await _post(w, "submit", "bob", {
        recipient_person_id: w.carol,
        description: "Off-topic test message",
        is_anonymous: false
    });
    w.ids.reject = rejectSub.submission.submission_id;

    const boardBefore = await _get(w, "board", "bob");
    _check("submitted entries never appear on public board",
        boardBefore.result === true && boardBefore.entries.length == 0);

    const hrSelfSub = await _post(w, "submit", "hr1", {
        recipient_person_id: w.bob,
        description: "Great onboarding docs!",
        is_anonymous: true
    });
    w.ids.hrSelf = hrSelfSub.submission.submission_id;

    const mine = await _get(w, "my_submissions", "alice");
    _check("caller sees own submissions in my_submissions",
        mine.result === true && mine.submissions.length == 2);
}

async function _testAuthorization(w) {
    LOG.console("\n authorization\n");
    for (const who of ["alice", "carol"]) {
        _check(`${who} cannot read manage_queue`, (await _get(w, "manage_queue", who)).result === false);
        _check(`${who} cannot read windows`, (await _get(w, "windows", who)).result === false);
        _check(`${who} cannot review`, (await _post(w, "review", who, {submission_id: w.ids.pub, decision: "approve"})).result === false);
        _check(`${who} cannot open_window`, (await _post(w, "open_window", who, {title: "Nope", starts_on: _dateOffset(0), ends_on: _dateOffset(3)})).result === false);
        _check(`${who} cannot publish`, (await _post(w, "publish", who, {submission_ids: [w.ids.pub]})).result === false);
    }
}

async function _testReviewAndWindows(w) {
    LOG.console("\n review & publication windows\n");
    const queue = await _get(w, "manage_queue", "hr1");
    _check("hr sees submissions in manage_queue", queue.result === true && queue.submissions.length >= 4);

    const anonInHr = queue.submissions.find(s => s.submission_id == w.ids.anon);
    _check("Option B: anonymous submission hides sender from HR API",
        anonInHr && anonInHr.sender_label == gratitude.ANONYMOUS_LABEL &&
        anonInHr.sender_person_id === undefined && anonInHr.sender_name === undefined,
        JSON.stringify(anonInHr));

    const selfReview = await _post(w, "review", "hr1", {submission_id: w.ids.hrSelf, decision: "approve"});
    _check("HR cannot review their own submitted gratitude", selfReview.result === false);

    const appPub = await _post(w, "review", "hr1", {submission_id: w.ids.pub, decision: "approve", note: "Lovely note"});
    _check("approving does NOT publish",
        appPub.result === true && appPub.submission.status == "approved" && appPub.submission.published_at === null);

    const boardAfterApprove = await _get(w, "board", "alice");
    _check("approved-but-unpublished item is absent from public board", boardAfterApprove.entries.length == 0);

    const appAnon = await _post(w, "review", "hr1", {submission_id: w.ids.anon, decision: "approve"});
    _check("anonymous item approved without leaking sender",
        appAnon.result === true && appAnon.submission.sender_label == gratitude.ANONYMOUS_LABEL &&
        appAnon.submission.sender_person_id === undefined);

    const appHrSelfByPeer = await _post(w, "review", "hr2", {submission_id: w.ids.hrSelf, decision: "approve"});
    _check("another HR reviewer can approve peer HR submission", appHrSelfByPeer.result === true);

    const held = await _post(w, "review", "hr1", {submission_id: w.ids.hold, decision: "hold", note: "Check tone"});
    _check("hold transition succeeds", held.result === true && held.submission.status == "held");

    const rej = await _post(w, "review", "hr1", {submission_id: w.ids.reject, decision: "reject", note: "Not appropriate"});
    _check("reject transition succeeds", rej.result === true && rej.submission.status == "rejected");

    const reReviewRejected = await _post(w, "review", "hr1", {submission_id: w.ids.reject, decision: "approve"});
    _check("rejected submission cannot be re-approved", reReviewRejected.result === false);
}

async function _testPublishAndPublicBoard(w) {
    LOG.console("\n publish & public board\n");
    const mixedBatch = await _post(w, "publish", "hr1", {submission_ids: [w.ids.pub, w.ids.hold]});
    _check("mixed batch (approved + held) fails atomically", mixedBatch.result === false);

    const [stillApproved] = await dblayer.getQueryOrThrow(
        "SELECT status FROM gratitude_submission WHERE submission_id=?", [w.ids.pub]);
    _check("failed batch did not partially publish approved item", stillApproved.status == "approved");

    const selfPub = await _post(w, "publish", "hr1", {submission_ids: [w.ids.hrSelf]});
    _check("HR cannot publish their own sent gratitude", selfPub.result === false);

    const pubOk = await _post(w, "publish", "admin", {submission_ids: [w.ids.pub, w.ids.anon, w.ids.hrSelf]});
    _check("Org Admin can publish approved items during open window",
        pubOk.result === true && pubOk.published_count == 3, pubOk.reason);

    const rePub = await _post(w, "publish", "admin", {submission_ids: [w.ids.pub]});
    _check("cannot re-publish already published item", rePub.result === false);

    const reviewPublished = await _post(w, "review", "hr1", {submission_id: w.ids.pub, decision: "hold"});
    _check("cannot change status of already published item", reviewPublished.result === false);

    const board = await _get(w, "board", "carol");
    _check("public board returns only published entries", board.result === true && board.entries.length == 3);

    const pubCard = board.entries.find(e => e.submission_id == w.ids.pub);
    const anonCard = board.entries.find(e => e.submission_id == w.ids.anon);
    _check("public entry displays sender name and timestamp",
        pubCard && pubCard.sender_label == "ALICE" && pubCard.recipient_name == "BOB" && Boolean(pubCard.published_at));
    _check("anonymous entry displays Anonymous and leaks no sender fields",
        anonCard && anonCard.sender_label == "Anonymous" &&
        anonCard.sender_person_id === undefined && anonCard.email === undefined &&
        anonCard.reviewed_by === undefined && anonCard.published_by === undefined);

    const closed = await _post(w, "close_window", "hr1", {window_id: w.win1});
    _check("HR can close open window",
        closed.result === true && closed.window.status == "closed" &&
        closed.window.submission_count == 5 && closed.window.published_count == 3);

    const subAfterClose = await _post(w, "submit", "alice", {
        recipient_person_id: w.bob, description: "Should be blocked after close", is_anonymous: false
    });
    _check("submission is refused after window is closed", subAfterClose.result === false);

    const appHold = await _post(w, "review", "hr1", {submission_id: w.ids.hold, decision: "approve"});
    _check("held item can later be approved even when window is closed",
        appHold.result === true && appHold.submission.status == "approved");

    const pubAfterClose = await _post(w, "publish", "hr1", {submission_ids: [w.ids.hold]});
    _check("HR can publish approved item later after window closes",
        pubAfterClose.result === true && pubAfterClose.published_count == 1, pubAfterClose.reason);

    const [heldRow] = await dblayer.getQueryOrThrow(
        "SELECT publication_window_id FROM gratitude_submission WHERE submission_id=?", [w.ids.hold]);
    _check("late-published entry stays linked to its submission window",
        heldRow.publication_window_id == w.win1);

    const boardStill = await _get(w, "board", "alice");
    _check("published items remain visible after window closes (including late-published item)",
        boardStill.entries.length == 4);
}

async function _testAuditPrivacy(w) {
    LOG.console("\n audit privacy\n");
    const rows = await dblayer.getQueryOrThrow(
        "SELECT actor_person_id, actor_kind, action, detail, object_ref FROM audit_event WHERE org_id=? AND action LIKE 'gratitude.%'",
        [w.org_id]);
    _check("audit entries recorded for gratitude lifecycle", rows.length >= 6);
    _check("no audit detail contains gratitude message text",
        rows.every(r => !String(r.detail || "").includes("pairing") && !String(r.detail || "").includes("demo day")));

    const anonSubmitAudit = rows.find(r => r.action == "gratitude.submitted" && r.object_ref == w.ids.anon);
    _check("anonymous submission audit omits actor_person_id",
        anonSubmitAudit && anonSubmitAudit.actor_person_id === null && anonSubmitAudit.actor_kind == "system",
        JSON.stringify(anonSubmitAudit));
}

async function _testMigrationAndErasure(w) {
    LOG.console("\n entity registration & erasure safety\n");
    const erasure = require(`${TELEWORKR_CONSTANTS.LIBDIR}/erasure.js`);
    const preview = await erasure.previewErasureAsync(w.org_id, w.admin, w.alice);
    _check("erasure preview succeeds without crashing on gratitude_submission",
        Array.isArray(preview.pseudonymised));
}

async function _cleanup(w) {
    for (const orgId of [w.org_id, w.other_org_id]) {
        if (!orgId) continue;
        await dblayer.runCmdBestEffortAsync("DELETE FROM gratitude_submission WHERE org_id=?", [orgId]);
        await dblayer.runCmdBestEffortAsync("DELETE FROM gratitude_publication_window WHERE org_id=?", [orgId]);
        for (const table of ["role_capability", "role", "capability_grant", "employment", "audit_event", "org"]) {
            await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [orgId]);
        }
    }
    for (const who of ["alice", "bob", "carol", "hr1", "hr2", "admin", "inactive", "outsider"]) {
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
    }
}

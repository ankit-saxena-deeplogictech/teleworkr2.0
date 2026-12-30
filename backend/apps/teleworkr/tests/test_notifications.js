/**
 * Tests A9 — the notification spine's feed and read watermark, the bits
 * added for the bell: feedAsync's delivered/digest-only filter (brief and
 * muted rows stay out, B4's and the person's own volume choice both
 * respected), timestamp and delivery cursors, the summary and feed APIs,
 * and a cheap shape check over the whole declarative CATALOGUE.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests notifications
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const notificationsapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/notifications.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Notifications test failed: ${label} ${detail||""}`);}
}

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "notifications")) {
        LOG.console("Skipping notifications test case, not called.\n"); return true;
    }
    LOG.console("\nA9 notification spine — feed & read watermark\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        _testCatalogueShape();
        await _testFeedAndRead(w);
        await _testDedup(w);
        await _testAPI(w);
        await _testBellSnapshots(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  notifications tests threw: ${err}\n`); LOG.error(`Notifications tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
    }

    LOG.console(`\nNotifications tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}

// ---------------------------------------------------------------------------
// the catalogue's own shape
// ---------------------------------------------------------------------------

function _testCatalogueShape() {
    LOG.console("\n the catalogue's own shape\n");
    const REQUIRED = ["label", "reaches", "channels", "timing", "breaks_window", "mutable"];
    for (const [name, entry] of Object.entries(notifications.CATALOGUE)) {
        for (const language of ["hi", "ja"]) _check(`${name} has a ${language} label`,
            notifications.presentation({category: name}, language).label !== entry.label);
        _check(`${name} declares every required field`, REQUIRED.every(field => field in entry), JSON.stringify(entry));
        _check(`${name}'s channels is a non-empty array`, Array.isArray(entry.channels) && entry.channels.length > 0);
    }
    _check("timesheet_reminder is declared, for C7's nudge", Boolean(notifications.CATALOGUE.timesheet_reminder));
    _check("leave_decision is declared, for the requester-facing notice", Boolean(notifications.CATALOGUE.leave_decision));
}

// ---------------------------------------------------------------------------
// the feed and its read watermark
// ---------------------------------------------------------------------------

async function _testFeedAndRead(w) {
    LOG.console("\n the feed and its read watermark\n");

    const incident1 = await notifications.notifyAsync({org_id: w.org_id, category: "security_incident",
        recipient_person_id: w.alice, actor_person_id: w.bob, payload: {}, object_ref: "inc-1"});
    _check("a breaks_window category is delivered immediately", incident1.status == "delivered");

    const digestOne = await notifications.notifyAsync({org_id: w.org_id, category: "page_past_review",
        recipient_person_id: w.alice, actor_person_id: w.bob, payload: {}, object_ref: "page-1"});
    _check("a digest-channel category lands as digest with no declared window",
        digestOne.status == "digest", digestOne.status);

    const task = await tasks.createTaskAsync({org_id: w.org_id, actor_person_id: w.alice, title: "Alert fixture"});
    const briefOne = await notifications.notifyAsync({org_id: w.org_id, category: "task_assigned",
        recipient_person_id: w.alice, actor_person_id: w.bob, payload: {task_ref: task.task_ref}, object_ref: task.task_id});
    _check("a brief-only category never reaches delivered or digest — B4's own bucket",
        briefOne.status == "brief", briefOne.status);

    await notifications.setVolumeAsync(w.org_id, w.alice, "page_past_review", "off");
    const mutedOne = await notifications.notifyAsync({org_id: w.org_id, category: "page_past_review",
        recipient_person_id: w.alice, actor_person_id: w.bob, payload: {}, object_ref: "page-2"});
    _check("a category the person turned off is muted, not delivered", mutedOne.status == "muted");

    const feed1 = await notifications.feedAsync(w.org_id, w.alice);
    _check("the default notification label is English",
        feed1.notifications.some(n => n.language == "en" && n.label == "Security incident affecting you"));
    await languages.setOwnAsync(w.org_id, w.alice, "hi");
    const translated = await notifications.feedAsync(w.org_id, w.alice);
    const [brief] = await notifications.briefQueueAsync(w.org_id, w.alice);
    _check("the latest preference changes existing labels and brief text without changing read state",
        translated.unread_count == feed1.unread_count && translated.read_cursor == feed1.read_cursor &&
        translated.notifications.some(n => n.language == "hi" && n.label.includes("सुरक्षा")) &&
        brief.label.includes("काम") && brief.body == "काम " + task.task_ref && brief.task_ref == task.task_ref);
    _check("Japanese interview updates localize the system title",
        notifications.presentation({category: "meeting_scheduled", payload: {interview_event: "moved",
            title: "Interview rescheduled"}}, "ja").body.includes("面接"));
    const title = "Interview · Screen";
    _check("the interview reminder prefix is localized, leaving the round name intact",
        notifications.presentation({category: "meeting_starting", payload: {title, generated_interview: 1}}, "hi").body ==
            "साक्षात्कार · Screen");
    _check("a lookalike user-written meeting title remains unchanged",
        notifications.presentation({category: "meeting_starting", payload: {title}}, "ja").body == title);
    _check("the feed carries delivered and digest rows",
        feed1.notifications.some(n => n.notification_id == incident1.notification_id) &&
        feed1.notifications.some(n => n.notification_id == digestOne.notification_id));
    _check("the feed excludes brief rows — those are B4's, not the bell's",
        !feed1.notifications.some(n => n.notification_id == briefOne.notification_id));
    _check("the feed excludes muted rows — the person opted out",
        !feed1.notifications.some(n => n.notification_id == mutedOne.notification_id));
    _check("everything is unread before any watermark is ever set",
        feed1.read_until == 0 && feed1.unread_count == 2, JSON.stringify(feed1));

    // Exercise the legacy second-based boundary without depending on the test
    // starting and finishing in the same wall-clock second.
    const at = Math.floor(Date.now()/1000);
    await dblayer.runCmdOrThrow("UPDATE notification SET raised_at=? WHERE notification_id=?", [at, digestOne.notification_id]);
    await dblayer.runCmdOrThrow("UPDATE notification SET raised_at=?, delivered_at=? WHERE notification_id=?",
        [at, at, incident1.notification_id]);
    await notifications.markReadAsync(w.org_id, w.alice, at - 10);
    const feedBefore = await notifications.feedAsync(w.org_id, w.alice);
    _check("a watermark strictly before the batch leaves it entirely unread",
        feedBefore.unread_count == 2, JSON.stringify(feedBefore));

    const readUntil = await notifications.markReadAsync(w.org_id, w.alice, at);
    _check("marking read returns the watermark it stored", readUntil == at);

    const feedAfter = await notifications.feedAsync(w.org_id, w.alice);
    _check("a watermark at the batch's own timestamp clears it",
        feedAfter.unread_count == 0 && feedAfter.read_until == at, JSON.stringify(feedAfter));

    _check("the feed respects a limit",
        (await notifications.feedAsync(w.org_id, w.alice, {limit: 1})).notifications.length == 1);

    _check("a stranger's feed is empty, not an error",
        (await notifications.feedAsync(w.org_id, w.bob)).notifications.length == 0);
}

// ---------------------------------------------------------------------------
// the lazy-check dedup helper (page_past_review, approval_sla)
// ---------------------------------------------------------------------------

async function _testDedup(w) {
    LOG.console("\n alreadyRaisedRecentlyAsync — the dedup check lazy, read-time categories use\n");
    const objectRef = `dedup-${w.stamp}`;

    _check("nothing raised yet is not already-raised",
        !(await notifications.alreadyRaisedRecentlyAsync(w.org_id, w.alice, "page_past_review", objectRef, 7*86400)));

    await notifications.notifyAsync({org_id: w.org_id, category: "page_past_review",
        recipient_person_id: w.alice, payload: {}, object_ref: objectRef});
    _check("raising it once makes it already-raised within the window",
        await notifications.alreadyRaisedRecentlyAsync(w.org_id, w.alice, "page_past_review", objectRef, 7*86400));
    _check("a different object_ref is unaffected",
        !(await notifications.alreadyRaisedRecentlyAsync(w.org_id, w.alice, "page_past_review", `other-${w.stamp}`, 7*86400)));
    _check("a different category for the same object_ref is unaffected",
        !(await notifications.alreadyRaisedRecentlyAsync(w.org_id, w.alice, "approval_sla", objectRef, 7*86400)));

    // outside the window: backdate the row directly rather than waiting real time
    await dblayer.runCmdOrThrow(
        "UPDATE notification SET raised_at=? WHERE org_id=? AND recipient_person_id=? AND category=? AND object_ref=?",
        [Math.floor(Date.now()/1000) - 8*86400, w.org_id, w.alice, "page_past_review", objectRef]);
    _check("a row older than the window no longer counts as already-raised",
        !(await notifications.alreadyRaisedRecentlyAsync(w.org_id, w.alice, "page_past_review", objectRef, 7*86400)));
}

// ---------------------------------------------------------------------------
// the API surface
// ---------------------------------------------------------------------------

async function _testAPI(w) {
    LOG.console("\n the notifications API\n");

    const feedApi = await notificationsapi.doService({op: "feed", id: w.aliceEmail, org: w.org_id});
    _check("op feed answers true with notifications, read_until and unread_count",
        feedApi.result === true && Array.isArray(feedApi.notifications) &&
        typeof feedApi.read_until == "number" && typeof feedApi.unread_count == "number");

    const markApi = await notificationsapi.doService({op: "mark_read", id: w.aliceEmail, org: w.org_id});
    _check("op mark_read answers true with the new watermark",
        markApi.result === true && typeof markApi.read_until == "number");

    const feedAfterMark = await notificationsapi.doService({op: "feed", id: w.aliceEmail, org: w.org_id});
    _check("the feed reflects the mark immediately", feedAfterMark.unread_count == 0);

    const invalid = await notificationsapi.doService({op: "frobnicate", id: w.aliceEmail, org: w.org_id});
    _check("an unknown op is refused", invalid.result === false);
    for (const category of ["meeting_scheduled", "meeting_starting", "meeting_started", "task_assigned", "became_blocker", "comment_mention"]) {
        const forged = await notificationsapi.doService({op: "notify", id: w.aliceEmail, org: w.org_id,
            category, recipient_person_id: w.bob, object_ref: "untrusted"});
        _check(`users cannot fabricate ${category} alerts`, forged.result === false);
    }
}

async function _testBellSnapshots(w) {
    LOG.console("\n live notification bell snapshots\n");
    const api = (op, fields={}) => notificationsapi.doService({op, org: w.org_id, id: w.bobEmail, ...fields});
    const mark = read_cursor => api("mark_read", {read_cursor});
    const recipient = {org_id: w.org_id, recipient_person_id: w.bob};
    const empty = await api("summary");
    _check("summary starts empty and omits the payloads", empty.result && empty.unread_count === 0 &&
        empty.read_cursor === 0 && empty.read_until === 0 && !("notifications" in empty));
    const brief = await notifications.notifyAsync({...recipient, category: "comment_mention", payload: {title: "Wiki update"}});
    _check("queued briefs do not move the bell cursor", (await api("summary")).read_cursor === 0);

    const at = Math.floor(Date.now()/1000) - 30;
    const deliver = async () => {
        const row = await notifications.notifyAsync({...recipient, category: "security_incident"});
        await dblayer.runCmdOrThrow("UPDATE notification SET raised_at=?, delivered_at=? WHERE notification_id=?",
            [at, at, row.notification_id]);
        return row.notification_id;
    };
    const first = await deliver();
    const page = await api("feed");
    const second = await deliver();
    _check("marking an empty snapshot leaves later arrivals unread", (await mark(empty.read_cursor)).unread_count === 2);
    const marked = await mark(page.read_cursor);
    _check("mark returns the remaining total for a same-second arrival", marked.result && marked.unread_count === 1 &&
        marked.read_cursor > page.read_cursor && marked.read_until === at);
    const sameSecond = await api("feed");
    _check("same-second arrivals are sorted newest first with exact unread flags",
        sameSecond.notifications[0].notification_id == second && sameSecond.notifications[0].unread === true &&
        sameSecond.notifications[1].notification_id == first && sameSecond.notifications[1].unread === false);
    const foreign = await notifications.summaryAsync(w.org_id, w.alice);
    _check("a cursor cannot be reused by a different recipient", (await mark(foreign.read_cursor)).result === false);
    _check("a cursor cannot be reused in a different organization",
        (await api("mark_read", {org: w.org_id+"-other", read_cursor: marked.read_cursor})).result === false);
    _check("invalid or future cursors cannot preempt the next arrival",
        (await mark(-1)).result === false && (await mark(null)).result === false &&
        (await mark(Number.MAX_SAFE_INTEGER)).result === false && (await api("summary")).unread_count === 1);
    await Promise.all([mark(String(sameSecond.read_cursor)), mark(page.read_cursor)]);
    const stale = await mark(page.read_cursor);
    _check("concurrent and stale marks never rewind the watermark", stale.result && stale.unread_count === 0 &&
        stale.read_cursor === sameSecond.read_cursor && stale.read_until === at);

    await dblayer.runCmdOrThrow("UPDATE notification SET raised_at=? WHERE notification_id=?", [at-500, brief.notification_id]);
    await notifications.ackBriefAsync(w.org_id, w.bob, [brief.notification_id]);
    const late = await api("feed", {limit: 1});
    _check("a late brief delivery gets its own unread sequence", late.read_cursor > sameSecond.read_cursor &&
        late.notifications[0].notification_id == brief.notification_id && late.notifications[0].unread === true);
    _check("replaying a snapshot cannot swallow a late delivery", (await mark(sameSecond.read_cursor)).unread_count === 1);
    for (let i = 0; i < 52; i++) await notifications.notifyAsync({...recipient, category: "page_past_review"});
    const summary = await api("summary"), full = await api("feed"), small = await api("feed", {limit: 2});
    _check("summary counts all unread rows independently of page size", summary.result && summary.unread_count === 53 &&
        full.notifications.length == 50 && small.notifications.length == 2 && full.unread_count === 53 &&
        small.unread_count === 53 && small.read_cursor === summary.read_cursor && full.read_cursor === summary.read_cursor);
    const complete = await mark(full.read_cursor);
    _check("a snapshot covers the entire unread total", complete.result && complete.unread_count === 0 &&
        (await api("feed")).notifications.every(n => n.unread === false));
    const old = await notifications.markReadAsync(w.org_id, w.bob, at-1000);
    _check("a legacy timestamp cannot undo a newer mark", old === complete.read_until && (await api("summary")).unread_count === 0);
}

// ---------------------------------------------------------------------------
// world and cleanup
// ---------------------------------------------------------------------------

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Notifications test ${stamp}`, home_jurisdiction: "GB"});
    const alice = await spine.createPersonAsync({display_name: "alice", email: `alice.${stamp}@example.invalid`});
    const bob = await spine.createPersonAsync({display_name: "bob", email: `bob.${stamp}@example.invalid`});
    await spine.recordEmploymentAsync({org_id: org.org_id, person_id: alice.person_id, status: "active",
        jurisdiction: "GB", contract_type: "employee", valid_from: "2024-01-01", source: "manual"});
    await permissions.ensureBuiltinRolesAsync(org.org_id);
    await permissions.assignRoleAsync(org.org_id, alice.person_id, "employee", {granted_by: "system"});
    return {org_id: org.org_id, stamp, alice: alice.person_id, bob: bob.person_id,
        aliceEmail: `alice.${stamp}@example.invalid`, bobEmail: `bob.${stamp}@example.invalid`};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["task_event","task","task_ref_reservation","capability_grant","role_capability","role"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM notification WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM notification_setting WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM notification_read WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM language_preference WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    if (w.alice) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w.alice]);
    if (w.bob) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w.bob]);
}

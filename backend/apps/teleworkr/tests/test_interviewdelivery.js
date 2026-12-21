/**
 * K6 — candidate mail in an isolated organisation. No SMTP connection is made.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const delivery = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviewdelivery.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "interviewdelivery") return true;
    let passed = 0, now = Date.parse("2027-03-10T08:00:00Z")/1000;
    const check = (label, ok) => {if (!ok) throw new Error(label); passed++;};
    const clock = () => now, start = now + 3600;
    const {org_id} = await spine.createOrgAsync({name: "Interview delivery tests"});
    const other = await spine.createOrgAsync({name: "Separate interview workspace"});
    const recipient = await spine.createPersonAsync({email: `applicant.${org_id}@example.invalid`});
    const application_id = "app-" + org_id, candidate = "candidate-" + org_id, req = "req-" + org_id;
    const panel_assignment_id = "panel-" + org_id, link_id = "link-" + org_id, offer_id = "offer-" + org_id;
    const token = "test/token+&=" + org_id, url = "https://video.example.invalid/room?join=abc&lang=en";
    const config = {login_url: "https://hr.example.invalid/apps/teleworkr/index.html",
        from: "Hiring <jobs@example.invalid>", smtp: {host: "smtp.example.invalid"}};
    const sent = [];
    const sender = {sendMail: async message => {sent.push(message); return {accepted: [message.to.address]};}};
    const queue = (event, extra={}, settings=config) => db.runInTransactionAsync(exec =>
        delivery.queueAsync(exec, {org_id, application_id, panel_assignment_id, event, ...extra}, settings, clock));
    const dispatch = (transport=sender) => delivery.dispatchAsync(transport, org_id, clock, config);
    const rows = () => db.getQueryOrThrow("SELECT * FROM interview_delivery WHERE org_id=?", [org_id]);
    const ics = index => sent[index].icalEvent.content.replace(/\r\n /g, "");
    const query = db.runCmdOrThrow;

    try {
        for (const org of [other.org_id, org_id])
            await spine.recordEmploymentAsync({org_id: org, person_id: recipient.person_id,
                status: "active", jurisdiction: "GB", contract_type: "employee", valid_from: "2024-01-01", source: "manual"});
        await languages.setOwnAsync(other.org_id, recipient.person_id, "hi");
        check("external HTTPS links", delivery.validMeetingURL(url));
        check("reject internal, malformed and unsafe links", [null, {}, "http://video.example.invalid", "https://localhost",
            "https://meet.local", "https://127.1", "https://[::1]", "https://[::ffff:127.0.0.1]", "https://192.168.1.1",
            "https://user:pass@meet.example.invalid", "https://@meet.example.invalid", "https://meet.example.invalid:0",
            url + "\nX", url + "\u0085", url + " foo",
            url + "%0D%0A", url + "x".repeat(2048)].every(link => !delivery.validMeetingURL(link)));
        check("invitations require public configuration", !delivery.configured({}) && delivery.configured(config) &&
            !delivery.configured({...config, login_url: "http://hr.test/"}) &&
            !delivery.configured({...config, from: "jobs@example.invalid\nBcc: other@example.invalid"}));

        await query(`INSERT INTO candidate(candidate_id,org_id,full_name,email,timezone,created_at)
            VALUES (?,?,'Candidate',?,'Asia/Kolkata',?)`, [candidate, org_id, recipient.email, now]);
        const version = "v-" + org_id;
        const rounds = [{id: "r", title: "Interview", sequence: 1}, {id: "r2", title: "Review", sequence: 1}];
        await query(`INSERT INTO workflow_version(workflow_version_id,org_id,workflow_code,version,title,rounds,created_at)
            VALUES (?,?,'technical',1,'Technical',?,?)`, [version, org_id, JSON.stringify(rounds), now]);
        await query(`INSERT INTO requisition(requisition_id,org_id,title,workflow_code,workflow_version_id,status,raised_by,created_at)
            VALUES (?,?,?,'technical',?,'approved','test',?)`,
            [req, org_id, "Design, research; " + "試".repeat(30) + "\r\nATTENDEE:injection", version, now]);
        await query(`INSERT INTO application(application_id,org_id,candidate_id,requisition_id,workflow_version_id,applied_at,created_at)
            VALUES (?,?,?,?,?,?,?)`, [application_id, org_id, candidate, req, version, now, now]);
        await query(`INSERT INTO candidate_portal_link(link_id,org_id,application_id,token,created_at,created_by)
            VALUES(?,?,?,?,?,'test')`, [link_id, org_id, application_id, token, now]);
        const slots = JSON.stringify([{scheduled_start: start, scheduled_end: start+1800}]);
        const offer = id => query(`INSERT INTO interview_slot_offer(offer_id,org_id,application_id,round_id,round_title,
            interviewer_person_ids,timezone_base,slots,meeting_url,created_by,created_at,status)
            VALUES (?,?,?,'r','Technical','[]','UTC',?,?,'test',?,'open')`, [id, org_id, application_id, slots, url, now]);
        await offer(offer_id);
        const choices = {offer_id, link_id};
        check("no SMTP config leaves the portal available", await queue("offer", choices, {}) == "portal_only");
        check("offer requires a matching link", await queue("offer", {offer_id, link_id: "wrong"}) == "portal_only");
        let rollback = false;
        try {
            await db.runInTransactionAsync(async exec => {
                await delivery.queueAsync(exec, {org_id, application_id, event: "offer", ...choices}, config, clock);
                throw new Error("rollback");
            });
        } catch (err) {rollback = err.message == "rollback";}
        check("scheduling rollback leaves no mail", rollback && !(await rows()).length);
        check("offer queued", await queue("offer", choices) == "queued");
        await queue("offer", choices);
        const stored = JSON.stringify(await rows());
        check("mail queue stores references only", !stored.includes(token) && !stored.includes(url) && !stored.includes("@"));
        await delivery.dispatchAsync(sender, "other-" + org_id, clock, config);
        check("delivery is organisation scoped", !sent.length);
        await Promise.all([dispatch(), dispatch()]);
        check("competing workers deliver one offer", sent.length == 1 && sent[0].to.address == recipient.email);
        check("another employer's preference does not affect candidate mail",
            sent[0].subject == "Choose your interview time");
        const portal = new URL(sent[0].text.match(/https:\/\/\S+/)[0]);
        check("private portal link is a sibling of the configured login URL", portal.pathname == "/apps/teleworkr/portal.html" &&
            portal.origin == "https://hr.example.invalid" && portal.searchParams.get("token") == token && !sent[0].text.includes(url));
        check("candidate local time", sent[0].text.includes("Asia/Kolkata") && sent[0].text.includes("14:30"));

        await query("UPDATE interview_slot_offer SET status='withdrawn' WHERE org_id=?", [org_id]);
        await offer(offer_id + "-2");
        await queue("offer", {link_id, offer_id: offer_id + "-2"});
        await query("UPDATE candidate_portal_link SET revoked_at=? WHERE org_id=?", [now, org_id]);
        await dispatch();
        check("revoked links suppress pending invitations", sent.length == 1 && (await rows()).some(r => r.status == "cancelled"));

        await query(`INSERT INTO panel_assignment(panel_assignment_id,org_id,application_id,round_id,interviewer_person_ids,
            scheduled_start,scheduled_end,timezone_base,meeting_url,scheduled_by,created_at)
            VALUES (?,?,?,'r','[]',?,?,'UTC',?,'test',?)`, [panel_assignment_id, org_id, application_id, start, start+1800, url, now]);
        check("a direct booking needs no portal link", await queue("booked", {link_id: null, revision: 0}) == "queued");
        await queue("booked");
        await languages.setOwnAsync(org_id, recipient.person_id, "ja");
        await dispatch();
        check("the saved recipient language is used for confirmation text and calendar alarm",
            sent[1].subject.includes("面接") && sent[1].text.includes("面接に参加") && ics(1).includes("10分後"));
        check("one confirmation includes attendance link and no portal credentials", sent.length == 2 &&
            sent[1].text.includes(url) && !sent[1].text.includes("token=") && sent[1].icalEvent.method == "REQUEST");
        const uid = "UID:" + panel_assignment_id + "\r\n";
        check("UTC calendar event with stable identifier and alarm", [uid, "SEQUENCE:0", "DTSTART:20270310T090000Z",
            "DTEND:20270310T093000Z", "URL:" + url, "TRIGGER:-PT10M", "ORGANIZER:mailto:jobs@example.invalid",
            "ATTENDEE:mailto:" + recipient.email].every(field => ics(1).includes(field)));
        check("calendar text is escaped and UTF-8 lines folded", !ics(1).includes("\r\nATTENDEE:injection") &&
            ics(1).includes("Design\\, research\\;") && sent[1].icalEvent.content.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
        const transport = require("nodemailer").createTransport({streamTransport: true, buffer: true});
        const mime = (await transport.sendMail(sent[1])).message.toString();
        check("calendar attachment survives MIME generation", /text\/calendar;.*method=REQUEST/i.test(mime) && mime.includes("interview.ics"));

        await query("UPDATE candidate SET timezone=NULL WHERE org_id=?", [org_id]);
        const move = (time, revision) => query(`UPDATE panel_assignment SET scheduled_start=?, scheduled_end=?, calendar_sequence=?
            WHERE org_id=?`, [time, time+1800, revision, org_id]);
        await move(start + 3600, 1);
        check("refuse stale revision", await queue("booked", {revision: 0}) == "portal_only");
        await queue("moved");
        await dispatch();
        check("rescheduling revises the same event with a timezone fallback", sent.length == 3 && ics(2).includes(uid) &&
            ics(2).includes("SEQUENCE:1") && ics(2).includes("DTSTART:20270310T100000Z") && sent[2].text.includes("(UTC)"));
        now = start - 600;
        await dispatch();
        now = start + 3600 - 601;
        await dispatch();
        check("neither obsolete nor early reminders sent", sent.length == 3);
        now++;
        await languages.setOwnAsync(org_id, recipient.person_id, "hi");
        await Promise.all([dispatch(), dispatch()]);
        check("reminders reflect language changes after booking", sent[3].subject.includes("साक्षात्कार"));
        check("one ten-minute reminder without a duplicate event", sent.length == 4 && !sent[3].icalEvent && sent[3].text.includes(url));

        await move(now + 1800, 2);
        await queue("moved");
        await move(now + 2400, 3);
        await dispatch();
        check("recheck the panel revision before sending", sent.length == 4);
        await queue("moved");
        await dispatch({sendMail: async () => {throw new Error("Test transport unavailable");}});
        await dispatch();
        check("uncertain delivery is recorded without an automatic retry", sent.length == 4 &&
            (await rows()).some(r => r.status == "failed" && r.event == "moved" && !r.sent_at));
        await query(`UPDATE interview_delivery SET status='sending', attempted_at=?
            WHERE org_id=? AND revision=3 AND event='moved'`, [now-1801, org_id]);
        await dispatch();
        check("a crashed sender cannot trigger a second delivery", sent.length == 4 &&
            (await rows()).some(r => r.revision == 3 && r.event == "moved" && r.status == "failed"));

        await query("UPDATE panel_assignment SET status='cancelled', calendar_sequence=4 WHERE org_id=?", [org_id]);
        await queue("cancelled");
        await dispatch();
        check("cancellation removes the event and omits the link", sent.length == 5 && ics(4).includes(uid) &&
            ics(4).includes("METHOD:CANCEL") && ics(4).includes("SEQUENCE:4") && ics(4).includes("STATUS:CANCELLED") &&
            !ics(4).includes("VALARM") && !JSON.stringify(sent[4]).includes(url));
        now += 1800;
        await dispatch();
        check("cancelled meeting does not remind", sent.length == 5 && !(await rows()).some(r => r.status == "queued"));

        await query("UPDATE panel_assignment SET status='scheduled' WHERE org_id=?", [org_id]);
        await move(now + 1200, 5);
        await queue("moved");
        now += 610;
        await dispatch();
        check("late confirmation replaces the simultaneous reminder", sent.length == 6 && ics(5).includes("SEQUENCE:5"));
        await move(now + 300, 6);
        await queue("moved");
        check("last-minute booking queues no redundant reminder", (await rows()).filter(r => r.status == "queued").length == 1);
        now += 300;
        await dispatch();
        check("expired interview doesn't invite", sent.length == 6);
        await move(now + 300, 7);
        await queue("moved");
        await query("UPDATE application SET deletion_requested_at=? WHERE org_id=?", [now, org_id]);
        await dispatch();
        check("pending deletion stops mail", sent.length == 6);
        await query("UPDATE application SET deletion_requested_at=NULL WHERE org_id=?", [org_id]);
        await move(now + 350, 8);
        await queue("moved");
        await query(`INSERT INTO stage_transition(stage_transition_id,org_id,application_id,round_id,kind,actor_person_id,occurred_at)
            VALUES (?,?,?,'r2','rejected','test',?)`, ["rejected-" + org_id, org_id, application_id, now]);
        await dispatch();
        check("parallel round rejection closes scheduled interview mail", sent.length == 6 &&
            (await rows()).some(r => r.revision == 8 && r.status == "cancelled"));
        await query("UPDATE candidate SET email='bad,email@test.invalid' WHERE org_id=?", [org_id]);
        check("invalid address falls back to portal", await queue("moved") == "portal_only");

        LOG.console(`Interview delivery tests: ${passed} passed, 0 failed.\n`);
        return true;
    } catch (err) {
        LOG.console(`  FAIL  interview delivery tests: ${err.stack}\n`);
        return false;
    } finally {
        for (const table of ["interview_delivery","interview_slot_offer","panel_assignment","candidate_portal_link",
            "stage_transition","application","candidate","requisition","workflow_version","language_preference","employment","org"])
            await query(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const table of ["language_preference", "employment", "org"])
            await query(`DELETE FROM ${table} WHERE org_id=?`, [other.org_id]);
        await query("DELETE FROM person WHERE person_id=?", [recipient.person_id]);
    }
};

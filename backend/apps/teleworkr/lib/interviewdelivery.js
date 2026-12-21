/**
 * K6 — durable candidate scheduling mail. The hiring transaction records a
 * delivery intent. The worker resolves the current recipient and links.
 * (C) 2026 TekMonks. All rights reserved.
 */
const net = require("node:net");
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);

const _now = () => Math.floor(Date.now()/1000);
const _config = () => TELEWORKR_CONSTANTS.CONF.invitations || {};
const ADDRESS = /^[^\s\x00-\x1f\x7f@<>,;:"\\()]+@[a-zA-Z0-9.-]+\.[a-zA-Z0-9-]+$/;
const TEN_MINUTES = 600;

// HTTPS conference links must be usable outside the employee network.
// Validate the address without opening any candidate-provided URL.
const local = new net.BlockList();
for (const [address, prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
    ["169.254.0.0",16],["172.16.0.0",12],["192.168.0.0",16],["224.0.0.0",3]]) local.addSubnet(address, prefix);
for (const [address, prefix] of [["::",128],["::1",128],["fc00::",7],["fe80::",10],["ff00::",8]])
    local.addSubnet(address, prefix, "ipv6");

exports.validMeetingURL = function(value) {
    if (typeof value != "string" || value.length > 2048 || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) ||
        /[\s\\\x00-\x1f\x7f-\x9f]|%0[ad]/i.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password || url.port == "0" || url.href.length > 2048) return false;
    const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
    if (net.isIP(host)) return !local.check(host, net.isIPv6(host) ? "ipv6" : "ipv4");
    return host.includes(".") && !/\.(localhost|internal|local|lan|home)$/i.test(host) &&
        host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
};

function _sender(config) {
    if (typeof config.from != "string" || /[\r\n]/.test(config.from)) return null;
    const from = config.from.trim();
    const address = /^[^<>]*<([^<>]+)>$/.exec(from)?.[1] || from;
    return ADDRESS.test(address) ? address : null;
}

exports.configured = (config=_config()) => Boolean(config?.smtp?.host && _sender(config) &&
    exports.validMeetingURL(config.login_url) && !/[?#]/.test(config.login_url));

/** Enqueue on the caller's executor. All changes roll back with the scheduling action. */
exports.queueAsync = async function(exec, request, config=_config(), clock=_now) {
    const {org_id, application_id, event} = request;
    if (!["offer","booked","moved","cancelled"].includes(event)) throw new Error("Unknown interview delivery event.");
    if (!exports.configured(config)) return "portal_only";
    const offer = event == "offer";
    const panel = offer ? null : request.panel_assignment_id;
    const [recipient] = await exec.getQuery(
        `SELECT c.email FROM application a JOIN candidate c ON c.org_id=a.org_id AND c.candidate_id=a.candidate_id
            WHERE a.org_id=? AND a.application_id=?`, [org_id, application_id]);
    if (!ADDRESS.test(recipient?.email)) return "portal_only";
    const [record] = offer ? await exec.getQuery(
        `SELECT 0 AS calendar_sequence FROM interview_slot_offer o JOIN candidate_portal_link l
            ON l.org_id=o.org_id AND l.application_id=o.application_id AND l.link_id=? AND l.revoked_at IS NULL
            WHERE o.org_id=? AND o.application_id=? AND o.offer_id=? AND o.status='open'`,
        [request.link_id, org_id, application_id, request.offer_id]) : await exec.getQuery(
        `SELECT scheduled_start, calendar_sequence, status, meeting_url FROM panel_assignment
            WHERE org_id=? AND application_id=? AND panel_assignment_id=?`, [org_id, application_id, panel]);
    if (!record || (!offer && ((request.revision != null && request.revision !== record.calendar_sequence) ||
        record.status != (event == "cancelled" ? "cancelled" : "scheduled") ||
        (event != "cancelled" && !exports.validMeetingURL(record.meeting_url))))) return "portal_only";
    const revision = record.calendar_sequence, now = clock();
    if (panel) await exec.runCmd(
        `UPDATE interview_delivery SET status='cancelled' WHERE org_id=? AND application_id=?
            AND panel_assignment_id=? AND status='queued' AND revision<?`, [org_id, application_id, panel, revision]);
    const queue = (kind, due) => exec.runCmd(
        `INSERT INTO interview_delivery (delivery_id, org_id, application_id, panel_assignment_id, offer_id, link_id,
            event, revision, status, due_at, created_at) VALUES (?,?,?,?,?,?,?,?,'queued',?,?) ON CONFLICT DO NOTHING`,
        [utils.generateUUID(false), org_id, application_id, panel, offer ? request.offer_id : null,
            offer ? request.link_id : null, kind, revision, due, now]);
    await queue(event, now);
    if (panel && event != "cancelled" && record.scheduled_start > now + TEN_MINUTES)
        await queue("reminder", record.scheduled_start - TEN_MINUTES);
    return "queued";
};

// The claim and current-record lookup share one transaction. Neither network I/O
// nor candidate mail content is part of that transaction.
async function _claimAsync(job, now) {
    return db.runInTransactionAsync(async exec => {
        await exec.runCmd(`UPDATE interview_delivery SET status='sending', attempted_at=?
            WHERE delivery_id=? AND status='queued' AND due_at<=?`, [now, job.delivery_id, now]);
        if (!(await exec.getQuery("SELECT changes() AS claimed"))[0].claimed) return null;
        const keys = [job.org_id, job.application_id];
        const [recipient] = await exec.getQuery(
            `SELECT c.email, c.timezone, r.title, pref.language FROM application a
                JOIN candidate c ON c.org_id=a.org_id AND c.candidate_id=a.candidate_id
                JOIN requisition r ON r.org_id=a.org_id AND r.requisition_id=a.requisition_id
                LEFT JOIN person p ON p.email=LOWER(c.email) AND p.pseudonymised_at IS NULL
                LEFT JOIN language_preference pref ON pref.org_id=c.org_id AND pref.person_id=p.person_id
                    AND EXISTS (SELECT 1 FROM employment e WHERE e.org_id=c.org_id AND e.person_id=p.person_id
                        AND e.status IN ('active','probation','notice') AND e.valid_from<=date('now')
                        AND (e.valid_to IS NULL OR e.valid_to>date('now')))
                WHERE a.org_id=? AND a.application_id=? AND (a.withdrawn_at IS NULL OR ?='cancelled')
                AND (a.deletion_requested_at IS NULL OR a.deletion_decision='declined')
                AND (r.status='approved' OR ?='cancelled')`, [...keys, job.event, job.event]);
        if (ADDRESS.test(recipient?.email)) {
            // A parallel round may have rejected the application since booking.
            const workflow = require(`${TELEWORKR_CONSTANTS.LIBDIR}/recruitment.js`);
            const open = round_id => workflow.openRoundViaAsync(exec, {
                org_id: job.org_id, application_id: job.application_id, round_id}, {optional: true});
            if (job.event == "offer") {
                const [offer] = await exec.getQuery(
                    `SELECT o.round_id, o.slots, o.timezone_base, l.token FROM interview_slot_offer o JOIN candidate_portal_link l
                        ON l.org_id=o.org_id AND l.application_id=o.application_id AND l.revoked_at IS NULL
                        WHERE o.org_id=? AND o.application_id=? AND o.offer_id=? AND l.link_id=? AND o.status='open'`,
                    [...keys, job.offer_id, job.link_id]);
                if (offer?.token && await open(offer.round_id)) {
                    const choices = JSON.parse(offer.slots).filter(s => s.scheduled_start > now && s.scheduled_end > s.scheduled_start);
                    if (choices.length) return {...recipient, ...offer, choices};
                }
            } else {
                const [panel] = await exec.getQuery(
                    `SELECT round_id, scheduled_start, scheduled_end, timezone_base, meeting_url, status FROM panel_assignment
                        WHERE org_id=? AND application_id=? AND panel_assignment_id=? AND calendar_sequence=?`,
                    [...keys, job.panel_assignment_id, job.revision]);
                if (panel && (job.event == "cancelled" ? panel.status == "cancelled" :
                    panel.status == "scheduled" && panel.scheduled_start > now && exports.validMeetingURL(panel.meeting_url) &&
                    await open(panel.round_id))) {
                    // If the worker was offline, a late confirmation already
                    // includes the join link and serves as the reminder.
                    if (["booked", "moved"].includes(job.event) && panel.scheduled_start <= now + TEN_MINUTES)
                        await exec.runCmd(`UPDATE interview_delivery SET status='cancelled'
                            WHERE org_id=? AND panel_assignment_id=? AND revision=? AND event='reminder' AND status='queued'`,
                            [job.org_id, job.panel_assignment_id, job.revision]);
                    return {...recipient, ...panel};
                }
            }
        }
        await exec.runCmd("UPDATE interview_delivery SET status='cancelled' WHERE delivery_id=?", [job.delivery_id]);
        return null;
    });
}

const _utc = epoch => new Date(epoch*1000).toISOString().replace(/[-:]/g, "").replace(".000", "");
const _text = value => value.replace(/\\/g, "\\\\").replace(/[;,]/g, "\\$&").replace(/\r\n?|\n/g, "\\n");

// Calendar lines are limited to 75 octets, including continuation spaces.
function _fold(line) {
    let length = 0, result = "";
    for (const char of line) {
        const bytes = Buffer.byteLength(char);
        if (length + bytes > 75) {result += "\r\n "; length = 1;}
        result += char;
        length += bytes;
    }
    return result;
}

const INTERVIEW = {
    en: {locale: "en-GB", title: role => `Interview for ${role}`, offer: "Choose your interview time",
        booked: "Interview confirmed", moved: "Interview rescheduled", cancelled: "Interview cancelled",
        reminder: "Interview starting soon", alarm: "Interview starts in ten minutes",
        choices: zone => `Available times in ${zone}`, join: "Join the interview",
        booking: "Select a time in your candidate portal. Times are confirmed when you book.",
        privacy: "Keep this link private."},
    hi: {locale: "hi-IN", title: role => `${role} पद के लिए साक्षात्कार`, offer: "अपने साक्षात्कार का समय चुनें",
        booked: "साक्षात्कार की पुष्टि हो गई है", moved: "साक्षात्कार का समय बदल गया है",
        cancelled: "साक्षात्कार रद्द हो गया है", reminder: "साक्षात्कार जल्द शुरू होगा",
        alarm: "साक्षात्कार दस मिनट में शुरू होगा", choices: zone => `${zone} के अनुसार उपलब्ध समय`,
        join: "साक्षात्कार में शामिल हों", booking: "उम्मीदवार पोर्टल में समय चुनें। बुक करने पर समय की पुष्टि होगी।",
        privacy: "यह लिंक किसी के साथ साझा न करें।"},
    ja: {locale: "ja-JP", title: role => `${role} の面接`, offer: "面接の日時をお選びください",
        booked: "面接の日時が確定しました", moved: "面接の日時が変更されました",
        cancelled: "面接がキャンセルされました", reminder: "まもなく面接が始まります",
        alarm: "面接は10分後に始まります", choices: zone => `予約可能な日時（${zone}）`,
        join: "面接に参加する", booking: "応募者ポータルで日時をお選びください。予約すると日時が確定します。",
        privacy: "このリンクは他の人と共有しないでください。"}
};

function _calendar(job, data, sender, title, now, alarm) {
    const cancelled = job.event == "cancelled", method = cancelled ? "CANCEL" : "REQUEST";
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Teleworkr//Interview//EN", "METHOD:" + method,
        "BEGIN:VEVENT", "UID:" + _text(job.panel_assignment_id), "SEQUENCE:" + job.revision,
        "DTSTAMP:" + _utc(now), "DTSTART:" + _utc(data.scheduled_start), "DTEND:" + _utc(data.scheduled_end),
        "ORGANIZER:mailto:" + sender, "ATTENDEE:mailto:" + data.email, "SUMMARY:" + _text(title),
        "STATUS:" + (cancelled ? "CANCELLED" : "CONFIRMED")];
    if (!cancelled) lines.push("URL:" + data.meeting_url, "LOCATION:" + _text(data.meeting_url),
        "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "DESCRIPTION:" + _text(alarm), "END:VALARM");
    lines.push("END:VEVENT", "END:VCALENDAR");
    return {filename: "interview.ics", method, content: lines.map(_fold).join("\r\n") + "\r\n"};
}

function _message(job, data, now, config) {
    const message = INTERVIEW[data.language] || INTERVIEW.en;
    const zone = data.timezone || data.timezone_base || "UTC";
    const format = new Intl.DateTimeFormat(message.locale, {timeZone: zone, day: "numeric", month: "short",
        year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short"});
    const range = slot => format.formatRange(slot.scheduled_start*1000, slot.scheduled_end*1000);
    const title = message.title(data.title.replace(/[\x00-\x1f\x7f]+/g, " ").trim());
    const description = message[job.event];
    const mail = {from: config.from, to: {address: data.email}, subject: description};
    if (job.event == "offer") {
        const portal = new URL("portal.html", config.login_url);
        portal.searchParams.set("token", data.token);
        mail.text = `${title}\n\n${message.choices(zone)}\n${data.choices.map(range).join("\n")}\n\n` +
            `${message.booking}\n${portal.href}\n\n${message.privacy}`;
    } else {
        mail.text = `${description}\n${title}\n${range(data)} (${zone})`;
        if (job.event != "cancelled") mail.text += `\n\n${message.join}\n${data.meeting_url}`;
        if (job.event != "reminder") mail.icalEvent = _calendar(job, data, _sender(config), title, now, message.alarm);
    }
    return mail;
}

exports.dispatchAsync = async function(transport, org_id, clock=_now, config=_config()) {
    if (!exports.configured(config)) return;
    const filter = org_id ? " AND org_id=?" : "", params = org_id ? [org_id] : [];
    // A crashed worker may already have handed mail to SMTP. Like employee
    // invitations, treat that outcome as unconfirmed instead of resending it.
    await db.runCmdOrThrow(`UPDATE interview_delivery SET status='failed' WHERE status='sending'
        AND attempted_at<?${filter}`, [clock()-1800, ...params]);
    const jobs = await db.getQueryOrThrow(`SELECT * FROM interview_delivery WHERE status='queued'
        AND due_at<=?${filter} ORDER BY due_at, rowid LIMIT 100`, [clock(), ...params]);
    for (const job of jobs) {
        const now = clock();
        let data;
        try {data = await _claimAsync(job, now);}
        catch (_) {
            // A failed lookup rolls back the claim. Keep processing other
            // interviews without exposing the candidate or link in logs.
            LOG.error("An interview email could not be checked for delivery.");
            continue;
        }
        if (!data) continue;
        let sent = false;
        try {
            const receipt = await transport.sendMail(_message(job, data, now, config));
            sent = Boolean(receipt?.accepted?.length);
        } catch (_) {LOG.error("Interview email failed. Review the configured mail service.");}
        await db.runCmdOrThrow(`UPDATE interview_delivery SET status=?, sent_at=?
            WHERE delivery_id=? AND status='sending' AND attempted_at=?`,
            [sent ? "sent" : "failed", sent ? clock() : null, job.delivery_id, now]);
    }
};

let worker;
exports.initSync = function() {
    if (worker || !exports.configured()) return;
    const {TELEWORKR_SMTP_USER: user, TELEWORKR_SMTP_PASS: pass} = process.env;
    const transport = require("nodemailer").createTransport({..._config().smtp, requireTLS: true,
        ...(user && pass ? {auth: {user, pass}} : {}), disableFileAccess: true, disableUrlAccess: true,
        logger: false, debug: false});
    let busy = false;
    worker = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {await exports.dispatchAsync(transport);}
        catch (_) {LOG.error("The interview mail queue could not be processed.");}
        finally {busy = false;}
    }, 30000);
    worker.unref();
};

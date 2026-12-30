/**
 * A9 — the notification spine. One catalogue, one volume control, one rule:
 * the working window (E4) is the send window, and only two categories may
 * breach it. An event not on the catalogue does not notify; most events resolve
 * into the clock-in brief (B4).
 *
 * Routing per raise:
 *   - unknown category                     -> refused, catalogue gate (A9 #6)
 *   - recipient's volume set to off        -> muted (fixed categories ignore it)
 *   - breaks_window                        -> delivered immediately
 *   - brief-only channels                  -> brief (B4 picks it up)
 *   - digest-only channels                 -> digest
 *   - inside the recipient's window        -> delivered
 *   - outside it                           -> digest when the category has it, else brief
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

const taskalerts = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskalerts.js`);

exports.taskCommentAsync = (task, comment) => taskalerts.commentAsync(task, comment, exports.notifyAsync);

const _now = () => Math.floor(Date.now()/1000);

const LEVELS = Object.freeze({LIVE: "live", DIGEST: "digest", OFF: "off"});
const STATUS = Object.freeze({DELIVERED: "delivered", BRIEF: "brief", DIGEST: "digest", MUTED: "muted"});

/**
 * The catalogue (A9 #2). If an event is not on this list it does not notify —
 * it appears in the feed and waits. Only the two marked breaks_window may reach
 * a person outside their working window.
 */
const CATALOGUE = Object.freeze({
    access_requested: {label: "Workspace access requested · Review in Permissions", reaches: "admin", system: true,
        channels: ["in_app", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    access_approved: {label: "Your workspace access request was approved", reaches: "requester", system: true,
        channels: ["in_app", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    access_rejected: {label: "Your workspace access request was rejected", reaches: "requester", system: true,
        channels: ["in_app", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    security_incident: {label: "Security incident affecting you", reaches: "person",
        channels: ["push", "email"], timing: "immediate", breaks_window: true, mutable: false},
    account_deprovisioned: {label: "Your account was deprovisioned", reaches: "person",
        channels: ["email"], timing: "immediate", breaks_window: true, mutable: false},
    approval_sla: {label: "Approval waiting past SLA", reaches: "approver",
        channels: ["in_app", "digest"], timing: "window_open", breaks_window: false, mutable: "snooze"},
    became_blocker: {label: "You became the blocker", reaches: "person",
        channels: ["in_app"], timing: "window_open", breaks_window: false, mutable: true},
    leave_decision: {label: "Leave decision on your request", reaches: "requester",
        channels: ["in_app", "email"], timing: "window_open", breaks_window: false, mutable: false},
    interview_cancelled: {label: "Interview cancelled", reaches: "interviewers and scheduler",
        channels: ["in_app", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    meeting_scheduled: {label: "Meeting scheduled", reaches: "invitees", meeting: true,
        channels: ["push", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    meeting_starting: {label: "Meeting starting soon", reaches: "attendees", meeting: true,
        channels: ["push", "digest"], timing: "10m_before", breaks_window: false, mutable: true},
    meeting_started: {label: "Meeting started", reaches: "invitees", meeting: true,
        channels: ["push", "digest"], timing: "immediate", breaks_window: false, mutable: true},
    page_past_review: {label: "Page you own is past review", reaches: "owner",
        channels: ["digest"], timing: "weekly", breaks_window: false, mutable: true},
    wellbeing_signal: {label: "Wellbeing signal lit", reaches: "person",
        channels: ["in_app"], timing: "weekly_max1", breaks_window: false, mutable: true},
    task_assigned: {label: "Task assigned to you", reaches: "assignee",
        channels: ["brief"], timing: "next_window_open", breaks_window: false, mutable: true},
    timesheet_reminder: {label: "Your timesheet needs submitting", reaches: "person",
        channels: ["in_app"], timing: "immediate", breaks_window: false, mutable: true},
    comment_mention: {label: "Comment, mention, wiki change", reaches: "watchers",
        channels: ["brief"], timing: "batched", breaks_window: false, mutable: true}
});

const LABELS = {
    hi: {
        security_incident: "आपको प्रभावित करने वाली सुरक्षा घटना",
        access_requested: "कार्यस्थल में प्रवेश का अनुरोध मिला है। अनुमतियाँ खोलें।",
        access_approved: "कार्यस्थल में प्रवेश का अनुरोध स्वीकार हुआ।",
        access_rejected: "कार्यस्थल में प्रवेश का अनुरोध अस्वीकार हुआ।",
        account_deprovisioned: "आपका खाता निष्क्रिय कर दिया गया है",
        approval_sla: "अनुमोदन की समय सीमा बीत गई है",
        became_blocker: "आपके काम पर एक और काम निर्भर है",
        leave_decision: "आपके अवकाश आवेदन पर निर्णय",
        interview_cancelled: "साक्षात्कार रद्द हो गया है",
        meeting_scheduled: "बैठक तय हो गई है",
        meeting_starting: "बैठक जल्द शुरू होगी",
        meeting_started: "बैठक शुरू हो गई है",
        page_past_review: "आपके पृष्ठ की समीक्षा की तारीख बीत गई है",
        wellbeing_signal: "आपकी सेहत से जुड़ा संकेत",
        task_assigned: "आपको एक काम सौंपा गया है",
        timesheet_reminder: "अपनी टाइमशीट जमा करें",
        comment_mention: "टिप्पणी, उल्लेख या विकी में बदलाव"
    },
    ja: {
        security_incident: "あなたに影響するセキュリティインシデント",
        access_requested: "ワークスペースへのアクセス申請があります。権限画面で確認してください。",
        access_approved: "ワークスペースへのアクセス申請が承認されました。",
        access_rejected: "ワークスペースへのアクセス申請が却下されました。",
        account_deprovisioned: "アカウントが無効になりました",
        approval_sla: "承認期限を過ぎています",
        became_blocker: "あなたの作業の完了を待っているタスクがあります",
        leave_decision: "休暇申請の結果",
        interview_cancelled: "面接がキャンセルされました",
        meeting_scheduled: "会議が予定されました",
        meeting_starting: "まもなく会議が始まります",
        meeting_started: "会議が始まりました",
        page_past_review: "担当ページのレビュー期限を過ぎています",
        wellbeing_signal: "健康状態に関するお知らせ",
        task_assigned: "タスクが割り当てられました",
        timesheet_reminder: "タイムシートを提出してください",
        comment_mention: "コメント、メンション、Wiki の変更"
    }
};

const INTERVIEW = {hi: "साक्षात्कार", ja: "面接", en: "Interview"};
exports.interviewTitle = (title, language) => title.replace(/^Interview · /, (INTERVIEW[language] || INTERVIEW.en) + " · ");

// Resolve copy at display time. The event and any user-written title keep
// their original values when the recipient switches languages.
exports.presentation = function(row, language) {
    language = language || "en";
    const label = LABELS[language]?.[row.category] || CATALOGUE[row.category]?.label || row.category;
    let payload = row.payload, body = null;
    if (typeof payload == "string") try {payload = JSON.parse(payload);} catch {payload = null;}
    if (CATALOGUE[row.category]?.meeting || row.category == "interview_cancelled")
        body = typeof payload?.title == "string" ? payload.title : null;
    if (row.category == "interview_cancelled") body = label;
    if (row.category == "meeting_scheduled" && payload?.interview_event == "booked")
        body = INTERVIEW[language];
    if (row.category == "meeting_starting" && payload?.generated_interview && body)
        body = exports.interviewTitle(body, language);
    if (row.category == "meeting_scheduled" && payload?.interview_event == "moved")
        body = {hi: "साक्षात्कार का समय बदल गया है", ja: "面接の日時が変更されました", en: "Interview rescheduled"}[language];
    if (row.category == "task_assigned" && typeof payload?.task_ref == "string")
        body = ({hi: "काम ", ja: "タスク ", en: "Task "})[language] + payload.task_ref;
    if (row.category == "leave_decision" && payload?.decision == "approved")
        body = {hi: "आपका अवकाश स्वीकृत हो गया है।", ja: "休暇申請が承認されました。", en: "Your leave was approved."}[language];
    if (row.category == "leave_decision" && payload?.decision == "declined")
        body = {hi: "आपका अवकाश आवेदन अस्वीकार कर दिया गया है।", ja: "休暇申請が却下されました。", en: "Your leave was declined."}[language];
    return {language, label, body};
}

/**
 * Raises a notification for the recipient. The catalogue gates it and the
 * working window routes it; the row is written once with its bucket.
 *
 * @param {object} request {org_id, category, recipient_person_id, actor_person_id,
 *      payload, object_ref}
 * @returns {object} {notification_id, category, status}
 */
exports.notifyAsync = async function(request) {
    const category = CATALOGUE[request.category];
    if (!category) throw new Error(
        `${request.category} is not in the notification catalogue. An event not on the list does not notify (A9).`);

    if (["task_assigned","became_blocker"].includes(request.category) &&
        !await taskalerts.canNotifyOwnerAsync(request)) return {notification_id: null};
    const level = await exports.volumeOfAsync(request.org_id, request.recipient_person_id, request.category);
    if (level == LEVELS.OFF && category.mutable !== false) {
        const row = await _insertAsync(request, STATUS.MUTED);
        return {notification_id: row.notification_id, category: request.category, status: STATUS.MUTED};
    }
    if (level == LEVELS.DIGEST && category.channels.includes("digest") && !category.breaks_window) {
        const row = await _insertAsync(request, STATUS.DIGEST);
        return {notification_id: row.notification_id, category: request.category, status: STATUS.DIGEST};
    }

    if (category.breaks_window) {
        const row = await _insertAsync(request, STATUS.DELIVERED);
        return {notification_id: row.notification_id, category: request.category, status: STATUS.DELIVERED};
    }
    if (category.channels.includes("brief") && !category.channels.includes("digest")) {
        const row = await _insertAsync(request, STATUS.BRIEF);
        return {notification_id: row.notification_id, category: request.category, status: STATUS.BRIEF};
    }

    const windowCheck = await windows.withinWindowAtAsync(request.org_id, request.recipient_person_id);
    const status = windowCheck.within ? STATUS.DELIVERED :
        (category.channels.includes("digest") ? STATUS.DIGEST : STATUS.BRIEF);
    const row = await _insertAsync(request, status);
    return {notification_id: row.notification_id, category: request.category, status,
        within_window: windowCheck.within, window_reason: windowCheck.reason};
}

/**
 * Whether this exact (org, recipient, category, object) has already been
 * raised within the window. This avoids repeated work on successive reads.
 * @param {string} org_id The org
 * @param {string} recipient_person_id The recipient
 * @param {string} category A catalogue category
 * @param {string} object_ref The thing this is about
 * @param {number} withinSeconds The lookback window
 * @returns {boolean} true if an entry already exists in that window
 */
exports.alreadyRaisedRecentlyAsync = async function(org_id, recipient_person_id, category, object_ref, withinSeconds) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT 1 FROM notification WHERE org_id=? AND recipient_person_id=? AND category=? AND object_ref=?
            AND raised_at > ? LIMIT 1`,
        [org_id, recipient_person_id, category, object_ref, _now() - withinSeconds]);
    return rows.length > 0;
}

// Allocate inside the write so concurrent workers cannot pick the same number.
// The read watermark survives retention of the corresponding notification.
const NEXT_DELIVERY = `(SELECT MAX(
    COALESCE((SELECT MAX(delivery_seq) FROM notification), 0),
    COALESCE((SELECT MAX(read_seq) FROM notification_read), 0)) + 1)`;

async function _insertAsync(request, status) {
    const row = {notification_id: serverutils.generateUUID(false), org_id: request.org_id,
        recipient_person_id: request.recipient_person_id, category: request.category, status,
        payload: request.payload === undefined ? null : JSON.stringify(request.payload),
        object_ref: request.object_ref || null, actor_person_id: request.actor_person_id || null,
        raised_at: _now(), delivered_at: status == STATUS.DELIVERED ? _now() : null};
    const insert = `INSERT INTO notification (notification_id, org_id, recipient_person_id, category, status,
        payload, object_ref, actor_person_id, raised_at, delivered_at, delivery_seq)`;
    const delivery = status == STATUS.DELIVERED || status == STATUS.DIGEST ? NEXT_DELIVERY : "NULL";
    const values = [row.notification_id, row.org_id, row.recipient_person_id, row.category, row.status,
        row.payload, row.object_ref, row.actor_person_id, row.raised_at, row.delivered_at];
    if (row.category == "comment_mention" && request.payload?.task_comment_id) {
        // Claim the comment once per recipient, even on a concurrent replay.
        const [claim] = await dblayer.getQueryOrThrow(`${insert} SELECT ?,?,?,?,?,?,?,?,?,?,${delivery}
            WHERE NOT EXISTS (SELECT 1 FROM notification WHERE org_id=? AND recipient_person_id=?
                AND category=? AND object_ref=? AND json_extract(CASE WHEN json_valid(payload) THEN payload END,
                    '$.task_comment_id')=?) RETURNING notification_id`,
            [...values, row.org_id, row.recipient_person_id, row.category, row.object_ref, request.payload.task_comment_id]);
        return claim || {notification_id: null};
    }
    if (!CATALOGUE[row.category].meeting) {
        await dblayer.runCmdOrThrow(`${insert} VALUES (?,?,?,?,?,?,?,?,?,?,${delivery})`, values);
        return row;
    }

    // The feed and multiple timer workers can race. Check eligibility and claim
    // the recipient/event pair in one write, then push only from the winner.
    const current = row.category == "meeting_started" ?
        "SELECT 1 FROM meeting_room WHERE org_id=? AND room_id=? AND ended_at IS NULL" :
        "SELECT 1 FROM meeting WHERE org_id=? AND meeting_id=? AND status='scheduled'";
    const claimed = await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd(`${insert} SELECT ?,?,?,?,?,?,?,?,?,?,${delivery}
            WHERE EXISTS (${current})
            AND EXISTS (SELECT 1 FROM employment WHERE org_id=? AND person_id=?
                AND status IN ('active','probation','notice') AND valid_from<=date('now')
                AND (valid_to IS NULL OR valid_to>date('now')))
            AND NOT EXISTS (SELECT 1 FROM notification WHERE org_id=? AND recipient_person_id=?
                AND category=? AND object_ref=?)`,
            [...values, row.org_id, row.object_ref, row.org_id, row.recipient_person_id,
                row.org_id, row.recipient_person_id, row.category, row.object_ref]);
        return (await exec.getQuery("SELECT changes() AS claimed"))[0].claimed;
    });
    if (!claimed) return {notification_id: null};
    if (status == STATUS.DELIVERED) require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingpush.js`).sendAsync(row)
        .catch(() => LOG.warn("Meeting push could not be sent."));
    return row;
}

/** The rows waiting in the person's brief bucket (B4 merges these). */
exports.briefQueueAsync = async function(org_id, person_id, language) {
    const filter = await taskalerts.filterAsync(org_id, person_id);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT n.* FROM notification n WHERE n.org_id=? AND n.recipient_person_id=? AND n.status='brief'
            AND ${filter.sql} ORDER BY n.raised_at ASC, n.rowid ASC`,
        [org_id, person_id, ...filter.params]);
    language ||= await languages.preferenceAsync(org_id, person_id);
    return rows.map(row => taskalerts.present({...row, ...exports.presentation(row, language)}, language));
}

/** Marks the person's brief rows as delivered — the brief was shown. */
exports.ackBriefAsync = async function(org_id, person_id, notification_ids) {
    const rows = await exports.briefQueueAsync(org_id, person_id);
    const targets = rows.filter(row => !notification_ids || notification_ids.includes(row.notification_id));
    for (const row of targets)
        await dblayer.runCmdOrThrow(
            `UPDATE notification SET status='delivered', delivered_at=?, delivery_seq=${NEXT_DELIVERY}
                WHERE notification_id=? AND status='brief'`,
            [_now(), row.notification_id]);
    return targets.length;
}

// Both the count and the page must exclude withdrawn meeting alerts.
const VISIBLE = `n.status IN ('delivered','digest')
    AND (n.category NOT IN ('meeting_scheduled','meeting_starting') OR EXISTS
        (SELECT 1 FROM meeting m WHERE m.org_id=n.org_id AND m.meeting_id=n.object_ref AND m.status='scheduled'))
    AND (n.category<>'meeting_started' OR EXISTS
        (SELECT 1 FROM meeting_room r WHERE r.org_id=n.org_id AND r.room_id=n.object_ref AND r.ended_at IS NULL))`;

// The cursor describes this snapshot. The stored read_seq describes what the
// recipient has already seen. Count only newer deliveries, regardless of page size.
async function _summaryAsync(org_id, person_id, query, filter, limit) {
    const [state] = await query(
        `SELECT COALESCE(r.read_until, 0) AS read_until, COALESCE(r.read_seq, 0) AS read_seq,
            MAX(COALESCE(r.read_seq, 0), COALESCE((SELECT MAX(n.delivery_seq) FROM notification n
                WHERE n.org_id=a.org_id AND n.recipient_person_id=a.person_id AND ${filter.sql}), 0)) AS read_cursor,
            (SELECT COUNT(*) FROM notification n
                WHERE n.org_id=a.org_id AND n.recipient_person_id=a.person_id
                    AND n.delivery_seq>COALESCE(r.read_seq, 0) AND ${VISIBLE} AND ${filter.sql}) AS unread_count
        FROM (SELECT ? AS org_id, ? AS person_id) a
        LEFT JOIN notification_read r ON r.org_id=a.org_id AND r.person_id=a.person_id`,
        [...filter.params, ...filter.params, org_id, person_id]);
    const {read_seq, ...summary} = state;
    if (limit !== undefined) {
        const rows = await query(
            `SELECT n.* FROM notification n WHERE n.org_id=? AND n.recipient_person_id=? AND ${VISIBLE} AND ${filter.sql}
                ORDER BY n.delivery_seq DESC LIMIT ?`, [org_id, person_id, ...filter.params, limit]);
        const language = await languages.preferenceAsync(org_id, person_id, query);
        summary.notifications = rows.map(row => taskalerts.present({...row, unread: row.delivery_seq > read_seq,
            ...exports.presentation(row, language)}, language));
    }
    return summary;
}

/** Lightweight poll, without reading payloads or raising meeting reminders. */
exports.summaryAsync = async (org_id, person_id) => _summaryAsync(org_id, person_id, dblayer.getQueryOrThrow,
    await taskalerts.filterAsync(org_id, person_id));

/** One SQLite snapshot for the page and totals, including other workers' writes. */
exports.feedAsync = async function(org_id, person_id, options={}) {
    const filter = await taskalerts.filterAsync(org_id, person_id);
    return dblayer.runInTransactionAsync(exec => _summaryAsync(org_id, person_id, exec.getQuery, filter, options.limit || 50));
}

const ADVANCE = `ON CONFLICT(org_id, person_id) DO UPDATE SET
    read_until=MAX(read_until, excluded.read_until), read_seq=MAX(read_seq, excluded.read_seq)`;

function _nonnegativeInteger(value) {
    if (typeof value == "string" && /^\d+$/.test(value)) value = Number(value);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid notification watermark.");
    return value;
}

/** Never acknowledge a newer arrival on behalf of a stale page or another tab. */
exports.markAndSummarizeAsync = async function(org_id, person_id, {read_cursor, at}={}) {
    const cursor = read_cursor === undefined ? undefined : _nonnegativeInteger(read_cursor);
    if (cursor === 0) return exports.summaryAsync(org_id, person_id);
    const filter = await taskalerts.filterAsync(org_id, person_id);
    return dblayer.runInTransactionAsync(async exec => {
        if (cursor !== undefined) {
            await exec.runCmd(
                `INSERT INTO notification_read (org_id, person_id, read_until, read_seq)
                    SELECT org_id, recipient_person_id, COALESCE(delivered_at, raised_at), delivery_seq
                    FROM notification n WHERE org_id=? AND recipient_person_id=? AND delivery_seq=? AND ${filter.sql}
                    ${ADVANCE}`, [org_id, person_id, cursor, ...filter.params]);
            if (!(await exec.getQuery("SELECT changes() AS updated"))[0].updated)
                throw new Error("Invalid notification watermark.");
        } else {
            const until = _nonnegativeInteger(at ?? _now());
            await exec.runCmd(
                `INSERT INTO notification_read (org_id, person_id, read_until, read_seq)
                    SELECT ?, ?, ?, COALESCE(MAX(delivery_seq), 0) FROM notification n
                    WHERE org_id=? AND recipient_person_id=? AND COALESCE(delivered_at, raised_at)<=? AND ${filter.sql}
                    ${ADVANCE}`, [org_id, person_id, until, org_id, person_id, until, ...filter.params]);
        }
        return _summaryAsync(org_id, person_id, exec.getQuery, filter);
    });
}

/** Existing timestamp callers still receive a number. */
exports.markReadAsync = async (org_id, person_id, at) =>
    (await exports.markAndSummarizeAsync(org_id, person_id, {at})).read_until;

/** The recipient's volume for one category — defaults to live. */
exports.volumeOfAsync = async function(org_id, person_id, category) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification_setting WHERE org_id=? AND person_id=? AND category=?",
        [org_id, person_id, category]);
    return rows.length ? rows[0].level : LEVELS.LIVE;
}

/** The recipient's whole volume map. */
exports.volumeMapAsync = async function(org_id, person_id) {
    const rows = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification_setting WHERE org_id=? AND person_id=?", [org_id, person_id]);
    const map = {};
    for (const row of rows) map[row.category] = row.level;
    return map;
}

/**
 * The person's volume control for one category — never per module. Fixed
 * categories (the two that breach the window) have no dial.
 * @returns The setting row
 */
exports.setVolumeAsync = async function(org_id, person_id, category, level) {
    const entry = CATALOGUE[category];
    if (!entry) throw new Error(`${category} is not in the notification catalogue.`);
    if (!Object.values(LEVELS).includes(level)) throw new Error(
        `Level must be one of ${Object.values(LEVELS).join(", ")}.`);
    if (entry.mutable === false && level != LEVELS.LIVE) throw new Error(
        `The ${category} notification is fixed at live — it is one of the two that may breach the window.`);
    await dblayer.runCmdOrThrow(
        `INSERT OR REPLACE INTO notification_setting (org_id, person_id, category, level) VALUES (?,?,?,?)`,
        [org_id, person_id, category, level]);
    return {category, level};
}

/**
 * What A9 watches: sends per category with their buckets, and the share of
 * people who muted each category — a mute rate over a third is a design defect,
 * not a preference.
 */
exports.volumeStatsAsync = async function(org_id) {
    const sends = await dblayer.getQueryOrThrow(
        `SELECT category, COUNT(*) AS raised,
            SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN status='brief' THEN 1 ELSE 0 END) AS brief,
            SUM(CASE WHEN status='digest' THEN 1 ELSE 0 END) AS digest,
            SUM(CASE WHEN status='muted' THEN 1 ELSE 0 END) AS muted
            FROM notification WHERE org_id=? GROUP BY category`,
        [org_id]);
    const settings = await dblayer.getQueryOrThrow(
        `SELECT category,
            SUM(CASE WHEN level='live' THEN 1 ELSE 0 END) AS live_settings,
            SUM(CASE WHEN level='digest' THEN 1 ELSE 0 END) AS digest_settings,
            SUM(CASE WHEN level='off' THEN 1 ELSE 0 END) AS off_settings
            FROM notification_setting WHERE org_id=? GROUP BY category`,
        [org_id]);

    const byCategory = {};
    for (const row of sends) byCategory[row.category] = {...row};
    for (const row of settings) {
        const entry = byCategory[row.category] || (byCategory[row.category] =
            {category: row.category, raised: 0, delivered: 0, brief: 0, digest: 0, muted: 0});
        entry.live_settings = row.live_settings; entry.digest_settings = row.digest_settings;
        entry.off_settings = row.off_settings;
        const dials = row.live_settings + row.digest_settings + row.off_settings;
        entry.mute_share = dials ? Math.round(100 * row.off_settings / dials) : 0;
    }
    const per_category = Object.values(byCategory).map(entry => ({
        category: entry.category, raised: entry.raised, delivered: entry.delivered,
        brief: entry.brief, digest: entry.digest, muted: entry.muted,
        mute_share: entry.mute_share || 0}));
    return {per_category,
        total_raised: per_category.reduce((sum, entry) => sum + entry.raised, 0)};
}

exports.CATALOGUE = CATALOGUE;
exports.LEVELS = LEVELS;
exports.STATUS = STATUS;

/**
 * Digital Gratitude domain module.
 *
 * Employees submit appreciations for active colleagues only while a
 * publication window is open and today falls within its start/end dates,
 * optionally marked anonymous. HR / Org Admin (holding `gratitude.manage`)
 * create/manage dated windows, review submissions (approve, reject, hold),
 * and publish approved items anytime — including after the window closes.
 *
 * Privacy contract (Option B):
 *   - `sender_person_id` is always derived from the verified token claim and
 *     retained in the database for workflow rules and accountability.
 *   - When `is_anonymous = 1`, neither the public board nor HR review APIs ever
 *     expose `sender_person_id`, `email`, or `sender_name` — they return
 *     "Anonymous" only.
 *   - Anonymous submission audit entries omit `actor_person_id` so HR/Admin
 *     audit readers cannot correlate them back to the sender.
 *   - Audit `detail` never stores user-written gratitude descriptions or notes.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);

const MANAGE_CAP = "gratitude.manage";
const ACTIVE_STATUSES = Object.freeze(["active", "probation", "notice"]);
const STATUSES = Object.freeze(["submitted", "approved", "rejected", "held", "published"]);
const REVIEW_DECISIONS = Object.freeze({approve: "approved", reject: "rejected", hold: "held"});
const REVIEW_TRANSITIONS = Object.freeze({
    submitted: ["approved", "rejected", "held"],
    held: ["approved", "rejected", "held"],
    approved: ["held", "rejected"]
});

const ANONYMOUS_LABEL = "Anonymous";
const MAX_DESCRIPTION = 1000;
const MAX_NOTE = 500;
const MAX_TITLE = 120;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const _now = () => Math.floor(Date.now() / 1000);
const _today = () => new Date().toISOString().substring(0, 10);
const _uuid = () => serverutils.generateUUID(false);
const _query = (cmd, params, exec) => exec ? exec.getQuery(cmd, params) : dblayer.getQueryOrThrow(cmd, params);
const _run = (cmd, params, exec) => exec ? exec.runCmd(cmd, params) : dblayer.runCmdOrThrow(cmd, params);

function _text(value, label, maxLen, optional = false) {
    if (value === undefined || value === null) {
        if (optional) return null;
        throw new Error(`${label} is required.`);
    }
    if (typeof value != "string") throw new Error(`${label} must be text.`);
    const trimmed = value.trim();
    if (!trimmed) {
        if (optional) return null;
        throw new Error(`${label} is required.`);
    }
    if (trimmed.length > maxLen) throw new Error(`${label} must be ${maxLen} characters or fewer.`);
    return trimmed;
}

function _isoDate(value, label) {
    if (typeof value != "string") throw new Error(`${label} is required (YYYY-MM-DD).`);
    const trimmed = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed))
        throw new Error(`${label} must be a valid date (YYYY-MM-DD).`);
    const [y, m, d] = trimmed.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d)
        throw new Error(`${label} must be a valid calendar date.`);
    return trimmed;
}

function _windowActiveState(row, today = _today()) {
    if (!row || row.status !== "open") return "closed";
    if (row.starts_on && today < row.starts_on) return "scheduled";
    if (row.ends_on && today > row.ends_on) return "expired";
    return "active";
}

function _publicWindowSummary(win) {
    if (!win) return null;
    return {
        window_id: win.window_id,
        title: win.title || null,
        starts_on: win.starts_on || null,
        ends_on: win.ends_on || null,
        status: win.status,
        active_state: win.active_state,
        is_accepting_submissions: win.is_accepting_submissions
    };
}

async function _requireActiveEmploymentAsync(org_id, person_id, exec, message) {
    if (!org_id || !person_id) throw new Error(message || "Active employment is required in this organisation.");
    const today = _today();
    const rows = await _query(
        `SELECT 1 FROM employment
         WHERE org_id=? AND person_id=? AND status IN ('active','probation','notice')
           AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
         LIMIT 1`,
        [org_id, person_id, today, today], exec);
    if (!rows.length) throw new Error(message || "Active employment is required in this organisation.");
}

async function _requireManagerAsync(org_id, actor_person_id) {
    await permissions.requireAsync({org_id, actor_person_id, capability: MANAGE_CAP});
}

function _personLabel(displayName, personId) {
    const clean = typeof displayName == "string" ? displayName.trim() : "";
    return clean || personId || "Unknown";
}

function _publicRow(row) {
    const isAnon = Boolean(row.is_anonymous);
    return {
        submission_id: row.submission_id,
        recipient_person_id: row.recipient_person_id,
        recipient_name: _personLabel(row.recipient_name, row.recipient_person_id),
        description: row.description,
        is_anonymous: isAnon,
        sender_label: isAnon ? ANONYMOUS_LABEL : _personLabel(row.sender_name, row.sender_person_id),
        published_at: row.published_at,
        window_title: row.window_title || null
    };
}

function _hrRow(row) {
    const isAnon = Boolean(row.is_anonymous);
    // Option B: never return sender_person_id or sender_name when anonymous.
    return {
        submission_id: row.submission_id,
        recipient_person_id: row.recipient_person_id,
        recipient_name: _personLabel(row.recipient_name, row.recipient_person_id),
        description: row.description,
        is_anonymous: isAnon,
        sender_label: isAnon ? ANONYMOUS_LABEL : _personLabel(row.sender_name, row.sender_person_id),
        status: row.status,
        submitted_at: row.submitted_at,
        reviewed_at: row.reviewed_at || null,
        review_note: row.review_note || null,
        published_at: row.published_at || null,
        submission_window_id: row.submission_window_id || null,
        publication_window_id: row.publication_window_id || null,
        window_title: row.window_title || null
    };
}

function _windowRow(row, today = _today()) {
    if (!row) return null;
    const active_state = _windowActiveState(row, today);
    return {
        window_id: row.window_id,
        title: row.title || null,
        status: row.status,
        active_state,
        is_accepting_submissions: active_state === "active",
        starts_on: row.starts_on || null,
        ends_on: row.ends_on || null,
        opened_at: row.opened_at,
        opened_by_name: row.opened_by_name ? row.opened_by_name.trim() : null,
        closed_at: row.closed_at || null,
        closed_by_name: row.closed_by_name ? row.closed_by_name.trim() : null,
        notes: row.notes || null,
        submission_count: Number(row.submission_count || 0),
        published_count: Number(row.published_count || 0)
    };
}

async function _getOpenWindowAsync(org_id, exec) {
    const rows = await _query(
        `SELECT w.*, ob.display_name AS opened_by_name, cb.display_name AS closed_by_name,
                (SELECT COUNT(*) FROM gratitude_submission g
                 WHERE g.org_id=w.org_id AND g.submission_window_id=w.window_id) AS submission_count,
                (SELECT COUNT(*) FROM gratitude_submission g
                 WHERE g.org_id=w.org_id AND g.publication_window_id=w.window_id AND g.status='published') AS published_count
         FROM gratitude_publication_window w
         LEFT JOIN person ob ON ob.person_id = w.opened_by
         LEFT JOIN person cb ON cb.person_id = w.closed_by
         WHERE w.org_id=? AND w.status='open'
         LIMIT 1`,
        [org_id], exec);
    return rows.length ? _windowRow(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Employee reads & submission
// ---------------------------------------------------------------------------

/**
 * Active colleagues eligible to receive gratitude in the org.
 * Deliberately does NOT reuse spine.rosterAsOfAsync directly because that
 * helper does not filter employment.status. Never exposes email addresses.
 */
exports.listRecipientsAsync = async function(org_id, actor_person_id) {
    await _requireActiveEmploymentAsync(org_id, actor_person_id);
    const today = _today();
    const rows = await dblayer.getQueryOrThrow(
        `SELECT DISTINCT p.person_id, p.display_name
         FROM employment e
         JOIN person p ON p.person_id = e.person_id
         WHERE e.org_id=? AND e.status IN ('active','probation','notice')
           AND e.valid_from <= ? AND (e.valid_to IS NULL OR e.valid_to > ?)
           AND e.person_id != ?
           AND p.pseudonymised_at IS NULL
         ORDER BY LOWER(COALESCE(p.display_name, p.person_id)) ASC`,
        [org_id, today, today, actor_person_id]);
    const openWindow = await _getOpenWindowAsync(org_id);
    return {
        recipients: rows.map(r => ({
            person_id: r.person_id,
            display_name: _personLabel(r.display_name, r.person_id)
        })),
        window_open: Boolean(openWindow?.is_accepting_submissions),
        active_window: _publicWindowSummary(openWindow)
    };
};

/**
 * Submits a gratitude entry into the HR review queue (`status='submitted'`).
 * Allowed only while a window is open and today falls within its start/end dates.
 * Sender identity is always the authenticated actor.
 */
exports.submitAsync = async function({org_id, actor_person_id, recipient_person_id, description, is_anonymous}) {
    if (!recipient_person_id || typeof recipient_person_id != "string")
        throw new Error("Select a recipient.");
    const cleanDesc = _text(description, "Gratitude message", MAX_DESCRIPTION, false);
    const anonFlag = is_anonymous === true || is_anonymous === 1 || is_anonymous === "true";

    if (recipient_person_id === actor_person_id)
        throw new Error("You cannot submit gratitude to yourself.");

    return await dblayer.runInTransactionAsync(async exec => {
        await _requireActiveEmploymentAsync(org_id, actor_person_id, exec,
            "Active employment is required to submit gratitude.");
        await _requireActiveEmploymentAsync(org_id, recipient_person_id, exec,
            "The selected recipient does not have active employment in this organisation.");

        const openWinRows = await _query(
            "SELECT window_id, title, status, starts_on, ends_on FROM gratitude_publication_window WHERE org_id=? AND status='open' LIMIT 1",
            [org_id], exec);
        if (!openWinRows.length)
            throw new Error("No gratitude window is currently open. You can only submit gratitude while a window is open.");
        const openWin = openWinRows[0];
        const today = _today();
        const activeState = _windowActiveState(openWin, today);
        if (activeState === "scheduled")
            throw new Error(`The gratitude window (${openWin.starts_on} to ${openWin.ends_on}) has not started yet.`);
        if (activeState === "expired")
            throw new Error(`The gratitude window (${openWin.starts_on} to ${openWin.ends_on}) has ended. Wait for HR to open a new window.`);

        const submission_id = _uuid();
        const submitted_at = _now();
        await _run(
            `INSERT INTO gratitude_submission
                (submission_id, org_id, recipient_person_id, sender_person_id, is_anonymous,
                 description, status, submitted_at, submission_window_id)
             VALUES (?,?,?,?,?,?,?,?,?)`,
            [submission_id, org_id, recipient_person_id, actor_person_id, anonFlag ? 1 : 0,
                cleanDesc, "submitted", submitted_at, openWin.window_id], exec);

        // Option B: never write sender identity into audit_event for anonymous entries,
        // and never write message content into detail.
        const effective = anonFlag ? [] :
            await permissions.effectivePermissionsAsync(org_id, actor_person_id, today, exec);
        await audit.insertEntryViaAsync(exec, {
            org_id,
            actor_kind: anonFlag ? "system" : "person",
            actor_person_id: anonFlag ? null : actor_person_id,
            action: "gratitude.submitted",
            object_type: "gratitude_submission",
            object_ref: submission_id,
            subject_person_id: recipient_person_id,
            detail: {is_anonymous: anonFlag, window_id: openWin.window_id}
        }, effective);

        return {
            submission: {
                submission_id,
                recipient_person_id,
                is_anonymous: anonFlag,
                status: "submitted",
                submitted_at,
                submission_window_id: openWin.window_id
            }
        };
    });
};

/**
 * Company-wide public feed — returns ONLY published gratitude entries via a
 * purpose-built projection that never exposes private sender information.
 */
exports.publicBoardAsync = async function(org_id, actor_person_id, options = {}) {
    await _requireActiveEmploymentAsync(org_id, actor_person_id);
    const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const offset = Math.max(Number(options.offset) || 0, 0);

    const rows = await dblayer.getQueryOrThrow(
        `SELECT g.submission_id, g.recipient_person_id, r.display_name AS recipient_name,
                g.description, g.is_anonymous, g.sender_person_id, s.display_name AS sender_name,
                g.published_at, COALESCE(pw.title, sw.title) AS window_title
         FROM gratitude_submission g
         JOIN person r ON r.person_id = g.recipient_person_id
         JOIN person s ON s.person_id = g.sender_person_id
         LEFT JOIN gratitude_publication_window pw ON pw.window_id = g.publication_window_id
         LEFT JOIN gratitude_publication_window sw ON sw.window_id = g.submission_window_id
         WHERE g.org_id=? AND g.status='published'
         ORDER BY g.published_at DESC, g.rowid DESC
         LIMIT ? OFFSET ?`,
        [org_id, limit, offset]);

    const openWindow = await _getOpenWindowAsync(org_id);
    const isAccepting = Boolean(openWindow?.is_accepting_submissions);
    return {
        entries: rows.map(_publicRow),
        window_open: isAccepting,
        active_window_title: isAccepting ? (openWindow?.title || null) : null,
        active_window: _publicWindowSummary(openWindow)
    };
};

/**
 * Returns the authenticated caller's own submissions so they can track status.
 */
exports.mySubmissionsAsync = async function(org_id, actor_person_id) {
    await _requireActiveEmploymentAsync(org_id, actor_person_id);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT g.submission_id, g.recipient_person_id, r.display_name AS recipient_name,
                g.description, g.is_anonymous, g.status, g.submitted_at, g.reviewed_at,
                g.review_note, g.published_at
         FROM gratitude_submission g
         JOIN person r ON r.person_id = g.recipient_person_id
         WHERE g.org_id=? AND g.sender_person_id=?
         ORDER BY g.submitted_at DESC, g.rowid DESC`,
        [org_id, actor_person_id]);

    return {
        submissions: rows.map(row => ({
            submission_id: row.submission_id,
            recipient_person_id: row.recipient_person_id,
            recipient_name: _personLabel(row.recipient_name, row.recipient_person_id),
            description: row.description,
            is_anonymous: Boolean(row.is_anonymous),
            status: row.status,
            submitted_at: row.submitted_at,
            reviewed_at: row.reviewed_at || null,
            review_note: row.review_note || null,
            published_at: row.published_at || null
        }))
    };
};

// ---------------------------------------------------------------------------
// HR / Admin management
// ---------------------------------------------------------------------------

/**
 * Returns the HR review queue and current open publication window summary.
 * Option B: anonymous submissions omit sender identity here as well.
 */
exports.manageQueueAsync = async function(org_id, actor_person_id, options = {}) {
    await _requireManagerAsync(org_id, actor_person_id);
    const status = options.status ? String(options.status).trim() : null;
    if (status && status != "all" && !STATUSES.includes(status))
        throw new Error(`Unknown status filter: ${status}.`);

    const params = [org_id];
    let sql = `SELECT g.submission_id, g.recipient_person_id, r.display_name AS recipient_name,
                      g.description, g.is_anonymous, g.sender_person_id, s.display_name AS sender_name,
                      g.status, g.submitted_at, g.reviewed_at, g.review_note, g.published_at,
                      g.submission_window_id, g.publication_window_id,
                      COALESCE(pw.title, sw.title) AS window_title
               FROM gratitude_submission g
               JOIN person r ON r.person_id = g.recipient_person_id
               JOIN person s ON s.person_id = g.sender_person_id
               LEFT JOIN gratitude_publication_window pw ON pw.window_id = g.publication_window_id
               LEFT JOIN gratitude_publication_window sw ON sw.window_id = g.submission_window_id
               WHERE g.org_id=?`;
    if (status && status != "all") {
        sql += " AND g.status=?";
        params.push(status);
    }
    sql += " ORDER BY g.submitted_at DESC, g.rowid DESC";

    const rows = await dblayer.getQueryOrThrow(sql, params);
    const open_window = await _getOpenWindowAsync(org_id);
    return {
        submissions: rows.map(_hrRow),
        open_window
    };
};

/**
 * Reviews a submission (approve, reject, or hold). Approval never publishes.
 */
exports.reviewAsync = async function({org_id, actor_person_id, submission_id, decision, note}) {
    if (!submission_id || typeof submission_id != "string")
        throw new Error("A submission_id is required.");
    const nextStatus = REVIEW_DECISIONS[decision];
    if (!nextStatus)
        throw new Error("Review decision must be approve, reject, or hold.");
    const cleanNote = _text(note, "Review note", MAX_NOTE, true);

    await _requireManagerAsync(org_id, actor_person_id);
    const existingRows = await dblayer.getQueryOrThrow(
        "SELECT submission_id, recipient_person_id, status FROM gratitude_submission WHERE org_id=? AND submission_id=?",
        [org_id, submission_id]);
    if (!existingRows.length) throw new Error("Gratitude submission was not found.");

    return await audit.performAsync({
        org_id,
        actor_person_id,
        capability: MANAGE_CAP,
        subject_person_id: existingRows[0].recipient_person_id,
        audit: {
            action: `gratitude.${nextStatus}`,
            object_type: "gratitude_submission",
            object_ref: submission_id,
            subject_person_id: existingRows[0].recipient_person_id,
            detail: {decision, from_status: existingRows[0].status, to_status: nextStatus}
        },
        action: async exec => {
            const rows = await _query(
                "SELECT * FROM gratitude_submission WHERE org_id=? AND submission_id=?",
                [org_id, submission_id], exec);
            if (!rows.length) throw new Error("Gratitude submission was not found.");
            const current = rows[0];

            const allowedNext = REVIEW_TRANSITIONS[current.status] || [];
            if (!allowedNext.includes(nextStatus))
                throw new Error(`Cannot change a ${current.status} submission to ${nextStatus}.`);

            if (current.sender_person_id === actor_person_id || current.recipient_person_id === actor_person_id)
                throw new Error("You cannot review gratitude that you sent or received.");

            const reviewed_at = _now();
            await _run(
                `UPDATE gratitude_submission
                 SET status=?, reviewed_at=?, reviewed_by=?, review_note=?
                 WHERE org_id=? AND submission_id=?`,
                [nextStatus, reviewed_at, actor_person_id, cleanNote, org_id, submission_id], exec);

            const [updated] = await _query(
                `SELECT g.submission_id, g.recipient_person_id, r.display_name AS recipient_name,
                        g.description, g.is_anonymous, g.sender_person_id, s.display_name AS sender_name,
                        g.status, g.submitted_at, g.reviewed_at, g.review_note, g.published_at,
                        g.submission_window_id, g.publication_window_id,
                        COALESCE(pw.title, sw.title) AS window_title
                 FROM gratitude_submission g
                 JOIN person r ON r.person_id = g.recipient_person_id
                 JOIN person s ON s.person_id = g.sender_person_id
                 LEFT JOIN gratitude_publication_window pw ON pw.window_id = g.publication_window_id
                 LEFT JOIN gratitude_publication_window sw ON sw.window_id = g.submission_window_id
                 WHERE g.org_id=? AND g.submission_id=?`,
                [org_id, submission_id], exec);

            return {submission: _hrRow(updated)};
        }
    });
};

/**
 * Returns the active open publication window (if any) and full window history.
 */
exports.listWindowsAsync = async function(org_id, actor_person_id) {
    await _requireManagerAsync(org_id, actor_person_id);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT w.*, ob.display_name AS opened_by_name, cb.display_name AS closed_by_name,
                (SELECT COUNT(*) FROM gratitude_submission g
                 WHERE g.org_id=w.org_id AND g.submission_window_id=w.window_id) AS submission_count,
                (SELECT COUNT(*) FROM gratitude_submission g
                 WHERE g.org_id=w.org_id AND g.publication_window_id=w.window_id AND g.status='published') AS published_count
         FROM gratitude_publication_window w
         LEFT JOIN person ob ON ob.person_id = w.opened_by
         LEFT JOIN person cb ON cb.person_id = w.closed_by
         WHERE w.org_id=?
         ORDER BY w.opened_at DESC, w.rowid DESC`,
        [org_id]);
    const today = _today();
    const windows = rows.map(r => _windowRow(r, today));
    return {
        open_window: windows.find(w => w.status === "open") || null,
        windows
    };
};

/**
 * Opens a new dated gratitude window. At most one open window per org.
 * Employees can only submit gratitude while the window is open and today falls
 * within [starts_on, ends_on].
 */
exports.openWindowAsync = async function({org_id, actor_person_id, title, notes, starts_on, ends_on}) {
    const cleanTitle = _text(title, "Window title", MAX_TITLE, true);
    const cleanNotes = _text(notes, "Window notes", MAX_NOTE, true);
    const cleanStart = _isoDate(starts_on, "Start date");
    const cleanEnd = _isoDate(ends_on, "End date");
    if (cleanEnd < cleanStart)
        throw new Error("End date must be on or after the start date.");
    if (cleanEnd < _today())
        throw new Error("End date cannot be in the past.");

    return await audit.performAsync({
        org_id,
        actor_person_id,
        capability: MANAGE_CAP,
        audit: {
            action: "gratitude.window_opened",
            object_type: "gratitude_publication_window",
            detail: {has_title: Boolean(cleanTitle), starts_on: cleanStart, ends_on: cleanEnd}
        },
        action: async exec => {
            const existing = await _query(
                "SELECT window_id FROM gratitude_publication_window WHERE org_id=? AND status='open' LIMIT 1",
                [org_id], exec);
            if (existing.length)
                throw new Error("A gratitude publication window is already open. Close it before opening a new one.");

            const window_id = _uuid();
            const opened_at = _now();
            await _run(
                `INSERT INTO gratitude_publication_window
                    (window_id, org_id, title, status, starts_on, ends_on, opened_at, opened_by, notes)
                 VALUES (?,?,?,?,?,?,?,?,?)`,
                [window_id, org_id, cleanTitle, "open", cleanStart, cleanEnd, opened_at, actor_person_id, cleanNotes], exec);

            const open_window = await _getOpenWindowAsync(org_id, exec);
            return {window: open_window};
        }
    });
};

/**
 * Closes an open gratitude publication window.
 */
exports.closeWindowAsync = async function({org_id, actor_person_id, window_id}) {
    if (!window_id || typeof window_id != "string")
        throw new Error("A window_id is required.");

    return await audit.performAsync({
        org_id,
        actor_person_id,
        capability: MANAGE_CAP,
        audit: {
            action: "gratitude.window_closed",
            object_type: "gratitude_publication_window",
            object_ref: window_id,
            detail: {}
        },
        action: async exec => {
            const rows = await _query(
                "SELECT * FROM gratitude_publication_window WHERE org_id=? AND window_id=?",
                [org_id, window_id], exec);
            if (!rows.length) throw new Error("Publication window was not found.");
            if (rows[0].status !== "open") throw new Error("That publication window is already closed.");

            const closed_at = _now();
            await _run(
                "UPDATE gratitude_publication_window SET status='closed', closed_at=?, closed_by=? WHERE org_id=? AND window_id=?",
                [closed_at, actor_person_id, org_id, window_id], exec);

            const [updated] = await _query(
                `SELECT w.*, ob.display_name AS opened_by_name, cb.display_name AS closed_by_name,
                        (SELECT COUNT(*) FROM gratitude_submission g
                         WHERE g.org_id=w.org_id AND g.submission_window_id=w.window_id) AS submission_count,
                        (SELECT COUNT(*) FROM gratitude_submission g
                         WHERE g.org_id=w.org_id AND g.publication_window_id=w.window_id AND g.status='published') AS published_count
                 FROM gratitude_publication_window w
                 LEFT JOIN person ob ON ob.person_id = w.opened_by
                 LEFT JOIN person cb ON cb.person_id = w.closed_by
                 WHERE w.org_id=? AND w.window_id=?`,
                [org_id, window_id], exec);
            return {window: _windowRow(updated)};
        }
    });
};

/**
 * Atomically publishes selected APPROVED submissions.
 * HR / Admin may publish approved entries anytime — including after the
 * submission window has ended or closed. If any selected ID is missing,
 * unapproved, rejected, held, already published, or involves the publisher
 * as sender/recipient, the entire batch is refused.
 */
exports.publishAsync = async function({org_id, actor_person_id, submission_ids}) {
    if (!Array.isArray(submission_ids) || !submission_ids.length)
        throw new Error("Select at least one approved submission to publish.");
    const uniqueIds = [...new Set(submission_ids.filter(id => typeof id == "string" && id.trim()).map(id => id.trim()))];
    if (!uniqueIds.length) throw new Error("Select at least one approved submission to publish.");

    return await audit.performAsync({
        org_id,
        actor_person_id,
        capability: MANAGE_CAP,
        audit: {
            action: "gratitude.published",
            object_type: "gratitude_submission",
            detail: {count: uniqueIds.length}
        },
        action: async exec => {
            const openWindowRows = await _query(
                "SELECT window_id, title FROM gratitude_publication_window WHERE org_id=? AND status='open' LIMIT 1",
                [org_id], exec);
            const openWindow = openWindowRows.length ? openWindowRows[0] : null;

            const placeholders = uniqueIds.map(() => "?").join(",");
            const rows = await _query(
                `SELECT submission_id, status, sender_person_id, recipient_person_id
                 FROM gratitude_submission
                 WHERE org_id=? AND submission_id IN (${placeholders})`,
                [org_id, ...uniqueIds], exec);

            if (rows.length !== uniqueIds.length)
                throw new Error("One or more selected gratitude submissions were not found.");

            const notApproved = rows.filter(r => r.status !== "approved");
            if (notApproved.length)
                throw new Error("Only approved gratitude submissions can be published.");

            const selfInvolved = rows.filter(r => r.sender_person_id === actor_person_id || r.recipient_person_id === actor_person_id);
            if (selfInvolved.length)
                throw new Error("You cannot publish gratitude that you sent or received.");

            const published_at = _now();
            await _run(
                `UPDATE gratitude_submission
                 SET status='published', published_at=?, published_by=?,
                     publication_window_id=COALESCE(submission_window_id, ?)
                 WHERE org_id=? AND submission_id IN (${placeholders}) AND status='approved'`,
                [published_at, actor_person_id, openWindow?.window_id || null, org_id, ...uniqueIds], exec);

            return {
                published_count: uniqueIds.length,
                published_at,
                window_id: openWindow?.window_id || null,
                window_title: openWindow?.title || null
            };
        }
    });
};

exports.STATUSES = STATUSES;
exports.ACTIVE_STATUSES = ACTIVE_STATUSES;
exports.ANONYMOUS_LABEL = ANONYMOUS_LABEL;
exports.MANAGE_CAP = MANAGE_CAP;

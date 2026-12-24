/**
 * Scheduled meetings shared by Calendar and Telemeet. Invitees are notified
 * when an event is saved. A timer checks for imminent meetings even when
 * participants have closed their browsers.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);
const planner = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetingplanner.js`);

const STATUSES = Object.freeze({SCHEDULED: "scheduled", CANCELLED: "cancelled"});
const MEETING_COLUMNS = `m.meeting_id, m.org_id, m.owner_person_id, m.title, m.agenda, m.starts_at,
    m.ends_at, m.attendees, m.status, m.created_at, m.updated_at`;
const STARTING_SOON_WINDOW_SECONDS = 600;      // meeting_starting: "10m_before" in the catalogue

const _now = _ => Math.floor(Date.now()/1000);
const _dayBounds = date => {
    const start = Math.floor(new Date(`${date}T00:00:00Z`).getTime()/1000);
    return {from: start, to: start + 86400};
};

/** Calendar accepts personal and historical events. Telemeet reserves a future group slot. */
exports.createAsync = request => _createAsync(request);
exports.scheduleAsync = async function(request) {
    if (typeof request.title != "string" || !request.title.trim() || request.title.trim().length > 120)
        throw new Error("Enter a meeting title of up to 120 characters.");
    if (request.client_request_id != null && (typeof request.client_request_id != "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(request.client_request_id)))
        throw new Error("Invalid meeting request ID.");
    const {participants} = await planner.previewAsync(request, true);
    return _createAsync(request, participants);
}

async function _createAsync(request, participants) {
    const {org_id, owner_person_id, starts_at, ends_at} = request;
    const title = (request.title || "").trim();
    if (!title) throw new Error("A meeting needs a title.");
    if (!Number.isFinite(starts_at) || !Number.isFinite(ends_at) || starts_at >= ends_at)
        throw new Error("starts_at must be before ends_at.");
    if (request.attendee_person_ids != null && !Array.isArray(request.attendee_person_ids))
        throw new Error("Meeting attendees must be a list of people.");

    if (request.agenda != null && (typeof request.agenda != "string" || request.agenda.length > 2000))
        throw new Error("An agenda may contain up to 2000 characters.");
    const agenda = request.agenda?.trim() || null;
    if (participants && ends_at - starts_at > 30*60 && !agenda)
        throw new Error("An agenda is required for meetings longer than 30 minutes.");
    const attendees = Array.from(new Set([owner_person_id, ...(request.attendee_person_ids || [])]));
    if (!participants) {
        const roster = await spine.rosterAsOfAsync(org_id);
        const rosterIds = new Set(roster.map(p => p.person_id));
        for (const person_id of attendees)
            if (!rosterIds.has(person_id)) throw new Error(`${person_id} is not a person in this org.`);
    }

    const meeting_id = serverutils.generateUUID(false);
    const now = _now();
    const meeting = {meeting_id, org_id, owner_person_id, title, agenda, starts_at, ends_at, attendees,
        status: STATUSES.SCHEDULED, created_at: now, updated_at: now};
    const key = participants ? request.client_request_id ?? null : null;
    const saved = await dblayer.runInTransactionAsync(async exec => {
        // Insert first so competing writers serialize before checking the key.
        // Only the winning transaction reserves the slot and raises invitations.
        await exec.runCmd(
            `INSERT INTO meeting (meeting_id, org_id, owner_person_id, title, agenda, starts_at, ends_at, attendees,
                status, created_at, updated_at, client_request_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(org_id, owner_person_id, client_request_id) DO NOTHING`,
            [meeting_id, org_id, owner_person_id, title, agenda, starts_at, ends_at, JSON.stringify(attendees),
                STATUSES.SCHEDULED, now, now, key]);
        if (key) {
            const [row] = await exec.getQuery(
                `SELECT ${MEETING_COLUMNS} FROM meeting m WHERE org_id=? AND owner_person_id=? AND client_request_id=?`,
                [org_id, owner_person_id, key]);
            if (row.meeting_id != meeting_id) {
                const previous = JSON.parse(row.attendees);
                if (row.title !== title || row.agenda !== agenda || row.starts_at !== starts_at || row.ends_at !== ends_at ||
                    previous.length != attendees.length || !previous.every(id => attendees.includes(id)))
                    throw new Error("This request already scheduled a different meeting. Review the meeting details.");
                if (row.status != STATUSES.SCHEDULED) throw new Error("This meeting has already been cancelled.");
                return {...row, attendees: previous};
            }
        }
        if (participants) await planner.checkBookingAsync(exec, meeting, participants);
        return meeting;
    });
    if (saved.meeting_id != meeting_id) return saved;
    if (ends_at > now) for (const id of attendees)
        if (id != owner_person_id) await _notifyAsync(meeting, id, "meeting_scheduled");
    return meeting;
}

async function _notifyAsync(meeting, recipient_person_id, category) {
    const {org_id, meeting_id, owner_person_id, title, starts_at, ends_at} = meeting;
    try {
        await notifications.notifyAsync({org_id, category, recipient_person_id,
            actor_person_id: owner_person_id, object_ref: meeting_id, payload: {title, starts_at, ends_at, meeting_id,
                generated_interview: meeting.generated_interview || undefined}});
    } catch (err) {LOG.error(`Could not raise ${category} for ${meeting_id}: ${err}`);}
}

// Only the prefix added by interviews._book is interface copy. Compare the
// original round name so a user-authored "Interview · ..." is never rewritten.
const GENERATED_INTERVIEW = `CASE WHEN p.meeting_id IS NOT NULL AND m.title LIKE 'Interview · %' THEN EXISTS (
    SELECT 1 FROM application a JOIN workflow_version v ON v.org_id=a.org_id AND v.workflow_version_id=a.workflow_version_id
        JOIN json_each(v.rounds) r WHERE a.org_id=p.org_id AND a.application_id=p.application_id
        AND json_extract(r.value,'$.id')=p.round_id AND json_extract(r.value,'$.title') NOT LIKE '%interview%'
    ) END AS generated_interview`;

// Only the meeting attendees receive a conference URL. Keep it out of
// meeting titles, public availability projections and push payloads.
const CALENDAR_FROM = `FROM meeting m LEFT JOIN panel_assignment p
    ON p.org_id=m.org_id AND p.meeting_id=m.meeting_id WHERE m.org_id=?`;
const CALENDAR_EVENTS = `SELECT ${MEETING_COLUMNS}, p.meeting_url, ${GENERATED_INTERVIEW} ${CALENDAR_FROM}`;

/**
 * Cancels a meeting. Only the owner may cancel it.
 * @param {object} request {org_id, meeting_id, actor_person_id}
 */
exports.cancelAsync = async function(request) {
    const {org_id, meeting_id, actor_person_id} = request;
    const rows = await dblayer.getQueryOrThrow(
        CALENDAR_EVENTS + " AND m.meeting_id=?", [org_id, meeting_id]);
    if (!rows.length) throw new Error("No such meeting.");
    if (rows[0].meeting_url) throw new Error("Cancel this interview from Recruitment.");
    if (rows[0].owner_person_id != actor_person_id) throw new Error("Only the owner can cancel this meeting.");

    await dblayer.runCmdOrThrow(
        "UPDATE meeting SET status=?, updated_at=? WHERE org_id=? AND meeting_id=?",
        [STATUSES.CANCELLED, _now(), org_id, meeting_id]);
    return "cancelled";
}

/** Telemeet includes meetings in progress, even when they began on the previous day. */
exports.upcomingAsync = async function(org_id, person_id) {
    const rows = await dblayer.getQueryOrThrow(
        CALENDAR_EVENTS + " AND m.status=? AND ends_at>? ORDER BY starts_at",
        [org_id, STATUSES.SCHEDULED, _now()]);
    return _forParticipant(rows, person_id);
}

/**
 * Scheduled meetings in the date range where person_id is the owner or an
 * attendee. Small per-org dataset, read and filtered in JS — the same
 * shape officedays.js/calendar.js already use, no attendee-side SQL needed.
 * @param {string} org_id The org
 * @param {string} person_id Owner or attendee
 * @param {string} from_date ISO date, inclusive
 * @param {string} to_date ISO date, inclusive
 * `is_owner` is computed here, server-side, from the same `person_id` this
 * function already filters by — the same "server states who's self, the
 * client never compares ids itself" idiom officedays.js's week status
 * already uses for its own `is_self` flag.
 * @returns {array} [{meeting_id, owner_person_id, title, starts_at, ends_at, attendees, status, is_owner}]
 */
exports.forRangeAsync = async function(org_id, person_id, from_date, to_date) {
    const from = _dayBounds(from_date).from, to = _dayBounds(to_date).to;
    const rows = await dblayer.getQueryOrThrow(
        CALENDAR_EVENTS + ` AND m.status=? AND starts_at >= ? AND starts_at < ?
            ORDER BY starts_at ASC`,
        [org_id, STATUSES.SCHEDULED, from, to]);
    return _forParticipant(rows, person_id);
}

async function _forParticipant(rows, person_id) {
    const visible = rows.map(row => ({...row, attendees: JSON.parse(row.attendees), is_owner: row.owner_person_id == person_id}))
        .filter(row => row.owner_person_id == person_id || row.attendees.includes(person_id));
    return _localizeTitles(visible, person_id);
}

/** Find also covers past meetings. Keep the attendee list, agenda and join URLs out of the search projection. */
exports.searchEventsAsync = async function(org_id, person_id) {
    const visible = await dblayer.getQueryOrThrow(
        `SELECT m.org_id, m.meeting_id, m.title, m.starts_at, ${GENERATED_INTERVIEW} ${CALENDAR_FROM}
            AND m.status=? AND (m.owner_person_id=? OR EXISTS (SELECT 1 FROM json_each(m.attendees) WHERE value=?))
            ORDER BY m.starts_at DESC`, [org_id, STATUSES.SCHEDULED, person_id, person_id]);
    return _localizeTitles(visible, person_id);
}

async function _localizeTitles(visible, person_id) {
    const language = visible.some(row => row.generated_interview) && await languages.preferenceAsync(visible[0].org_id, person_id);
    return visible.map(({generated_interview, ...row}) => generated_interview ?
        {...row, title: notifications.interviewTitle(row.title, language)} : row);
}

/** The timer covers all attendees. A feed read checks just its own recipient. */
exports.raiseStartingSoonNotificationsAsync = async function(org_id, person_id) {
    const now = _now();
    const rows = await dblayer.getQueryOrThrow(
        `SELECT m.org_id, m.owner_person_id, m.meeting_id, m.title, m.starts_at, m.ends_at, a.value AS recipient,
                ${GENERATED_INTERVIEW}
            FROM meeting m JOIN json_each(m.attendees) a
            LEFT JOIN panel_assignment p ON p.org_id=m.org_id AND p.meeting_id=m.meeting_id
            WHERE m.status=? AND m.starts_at BETWEEN ? AND ?
            ${org_id ? "AND m.org_id=?" : ""} ${person_id ? "AND a.value=?" : ""}
            AND NOT EXISTS (SELECT 1 FROM meeting_room r WHERE r.org_id=m.org_id
                AND r.meeting_id=m.meeting_id AND r.ended_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM notification n WHERE n.org_id=m.org_id
                AND n.recipient_person_id=a.value AND n.category='meeting_starting' AND n.object_ref=m.meeting_id)`,
        [STATUSES.SCHEDULED, now, now + STARTING_SOON_WINDOW_SECONDS, ...(org_id ? [org_id] : []),
            ...(person_id ? [person_id] : [])]);

    for (const meeting of rows) await _notifyAsync(meeting, meeting.recipient, "meeting_starting");
}

let timer;
exports.initSync = function() {
    if (timer) return;
    let busy = false;
    const check = async () => {
        if (busy) return;
        busy = true;
        try {await exports.raiseStartingSoonNotificationsAsync();}
        catch (err) {LOG.error(`Meeting reminders failed: ${err}`);}
        finally {busy = false;}
    };
    timer = setInterval(check, 30000);
    timer.unref();
    check();
}

/**
 * Availability for Calendar and Telemeet. Only free/busy flags leave this
 * module. Meeting titles, leave types and other attendees stay private.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const {MAX_PARTICIPANTS} = require(`${TELEWORKR_CONSTANTS.LIBDIR}/telemeet.js`);

const DAY = 86400, STEP = 15*60;
const _now = () => Math.floor(Date.now()/1000);
const _date = epoch => new Date(epoch*1000).toISOString().slice(0, 10);
const _day = epoch => Math.floor(epoch / DAY) * DAY;
const _localDate = (epoch, timeZone) => new Date(epoch*1000).toLocaleDateString("sv-SE", {timeZone: timeZone || "UTC"});

// telemeet.join is org scoped. Like the task picker, check active grants in
// bulk so a roster read does not exercise a permission for each person.
async function _rosterAsync({org_id, owner_person_id}, call, exec) {
    const sql = `SELECT p.person_id, p.display_name, p.home_timezone FROM person p
        JOIN employment e ON e.person_id=p.person_id
        WHERE e.org_id=? AND e.status IN ('active','probation','notice') AND p.pseudonymised_at IS NULL
            AND e.valid_from<=date('now') AND (e.valid_to IS NULL OR e.valid_to>date('now'))
            ${call ? `AND EXISTS (SELECT 1 FROM capability_grant g
                WHERE g.org_id=e.org_id AND g.person_id=e.person_id AND g.capability='telemeet.join'
                    AND g.scope_type='org' AND g.revoked_at IS NULL AND g.valid_from<=date('now')
                    AND (g.valid_to IS NULL OR g.valid_to>date('now'))
                GROUP BY g.person_id HAVING COUNT(*)=SUM(CASE WHEN g.effect='allow' THEN 1 ELSE 0 END))` : ""}
        ORDER BY p.display_name,p.person_id`;
    const rows = exec ? await exec.getQuery(sql, [org_id]) : await db.getQueryOrThrow(sql, [org_id]);
    if (!rows.some(p => p.person_id == owner_person_id)) throw new Error("You cannot plan meetings in this organization.");
    return rows;
}

exports.rosterAsync = async request => (await _rosterAsync(request, true))
    .map(p => ({...p, is_self: p.person_id == request.owner_person_id}));

function _validate({owner_person_id, attendee_person_ids=[], starts_at, ends_at}, call) {
    const duration = ends_at - starts_at;
    if (!Number.isSafeInteger(starts_at) || !Number.isSafeInteger(ends_at) ||
        starts_at < 0 || ends_at >= Date.UTC(9999, 11, 20)/1000 || duration < 60 || duration > DAY || duration % 60)
        throw new Error("Choose a valid meeting time and a duration of 1 to 1440 whole minutes.");
    if (!Array.isArray(attendee_person_ids) || attendee_person_ids.some(id => typeof id != "string" || !id))
        throw new Error("Meeting attendees must be a list of people.");
    const ids = [...new Set([owner_person_id, ...attendee_person_ids])];
    if (call && starts_at <= _now()) throw new Error("Choose a future start time.");
    if (call && (ids.length < 2 || ids.length > MAX_PARTICIPANTS))
        throw new Error(`A Telemeet meeting needs 2 to ${MAX_PARTICIPANTS} participants including you.`);
    if (ids.length > 50) throw new Error("Preview up to 50 participants at once.");
    return ids;
}

// Read once for the whole search. Adjacent dates cover overnight shifts
// and participants whose local date is ahead of or behind the organizer's.
async function _availabilityAsync(request, from, to, call=false) {
    const {org_id} = request;
    const ids = _validate(request, call);
    const roster = await _rosterAsync(request, call);
    const people = new Map(roster.filter(p => ids.includes(p.person_id)).map(p => [p.person_id,
        {...p, shifts: [], zones: new Map(), meetings: [], leave: []}]));
    if (people.size != ids.length) throw new Error("Choose current colleagues with access to this meeting.");

    const first = _day(from) - 2*DAY, last = _day(to) + DAY;
    const periods = await db.getQueryOrThrow(
        `SELECT * FROM working_window WHERE org_id=? AND person_id IN (SELECT value FROM json_each(?))
            AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)`, [org_id, JSON.stringify(ids), _date(last), _date(first)]);
    for (const period of periods) {
        const p = people.get(period.person_id);
        for (let t = first; t <= last; t += DAY) {
            const date = _date(t);
            if (date < period.valid_from || (period.valid_to && date >= period.valid_to)) continue;
            p.zones.set(date, period.timezone);
            const span = windows.windowSpanForDate(period, date);
            if (span) p.shifts.push({...span, date, timezone: period.timezone});
        }
    }
    for (const row of await leave.approvedLeaveForAsync(org_id, ids, _date(first), _date(last)))
        people.get(row.person_id).leave.push(row);
    const meetings = await db.getQueryOrThrow(
        `SELECT a.value AS person_id, m.starts_at, m.ends_at FROM meeting m JOIN json_each(m.attendees) a
            WHERE m.org_id=? AND m.status='scheduled' AND m.starts_at<? AND m.ends_at>?
            AND a.value IN (SELECT value FROM json_each(?))`, [org_id, to, from, JSON.stringify(ids)]);
    for (const row of meetings) people.get(row.person_id).meetings.push(row);
    return ids.map(id => people.get(id));
}

function _review(person, start, end) {
    const {person_id, display_name, shifts, zones, meetings, leave} = person;
    const shift = shifts.find(s => s.start_epoch <= start && s.end_epoch >= end);
    const timezone = shift?.timezone || zones.get(_date(start)) || person.home_timezone;
    const from = _localDate(start, timezone), to = _localDate(end - 1, timezone);
    const reason = shift ? null : !zones.has(from) ? "undeclared" :
        shifts.some(s => s.date == from || (s.start_epoch < end && s.end_epoch > start)) ? "outside_window" : "off_day";
    return {person_id, display_name, timezone, outside_hours: !shift, reason,
        on_leave: leave.some(l => l.from_date <= to && l.to_date >= from),
        busy: meetings.some(m => m.starts_at < end && m.ends_at > start)};
}

exports.previewAsync = async function(request, call=false) {
    const {starts_at, ends_at} = request;
    const people = await _availabilityAsync(request, starts_at, ends_at, call);
    const participants = people.map(p => _review(p, starts_at, ends_at));
    const duration_minutes = (ends_at - starts_at) / 60;
    return {participants, duration_minutes, team_minutes: participants.length * duration_minutes};
}

exports.suggestAsync = async function(request) {
    const from = Math.max(request.starts_at, _now() + 1), to = from + 7*DAY;
    const people = await _availabilityAsync(request, from, to);
    const duration = request.ends_at - request.starts_at;
    const slots = [];
    for (let start = Math.ceil(from/STEP)*STEP; start+duration <= to && slots.length < 3; start += STEP) {
        const end = start + duration;
        if (!people.every(p => p.shifts.some(s => s.start_epoch <= start && s.end_epoch >= end))) continue;
        if (people.some(p => {
            const result = _review(p, start, end);
            return result.busy || result.on_leave;
        })) continue;
        slots.push({starts_at: start, ends_at: end});
        start += (Math.ceil(duration/STEP)-1)*STEP;
    }
    return slots;
}

// Called after inserting the meeting, before COMMIT. SQLite now holds the
// write lock. A second organizer must see this reservation or roll back.
exports.checkBookingAsync = async function(exec, meeting, participants) {
    const {org_id, starts_at, ends_at, meeting_id} = meeting;
    if (starts_at <= _now()) throw new Error("Choose a future start time.");
    const roster = await _rosterAsync(meeting, true, exec);
    for (const {person_id, timezone} of participants) {
        if (!roster.some(p => p.person_id == person_id)) throw new Error("A participant no longer has access to this meeting.");
        const absent = await exec.getQuery(
            `SELECT 1 FROM leave_request WHERE org_id=? AND person_id=? AND status='approved'
                AND from_date<=? AND to_date>=? LIMIT 1`,
            [org_id, person_id, _localDate(ends_at-1, timezone), _localDate(starts_at, timezone)]);
        if (absent.length) throw new Error("A participant is on approved leave. Choose another time.");
    }
    const busy = await exec.getQuery(
        `SELECT 1 FROM meeting m JOIN json_each(m.attendees) a WHERE m.org_id=? AND m.meeting_id<>?
            AND m.status='scheduled' AND m.starts_at<? AND m.ends_at>?
            AND a.value IN (SELECT value FROM json_each(?)) LIMIT 1`,
        [org_id, meeting_id, ends_at, starts_at, JSON.stringify(meeting.attendees)]);
    if (busy.length) throw new Error("A participant already has a meeting at this time. Choose another time.");
}

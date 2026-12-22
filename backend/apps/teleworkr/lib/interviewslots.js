/**
 * K6. Both the suggestion and booking paths use the caller's database
 * snapshot. Only available times and aggregate interviewer load leave here.
 * (C) 2026 TekMonks. All rights reserved.
 */
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);

const DAY = 86400, STEP = 15*60, OFFER_DAYS = 7, LOOKAHEAD = 28;
const _now = () => Math.floor(Date.now()/1000);
const _date = seconds => new Date(seconds*1000).toISOString().slice(0, 10);
const _epoch = date => Date.parse(date)/1000;
const _add = (date, days) => _date(_epoch(date) + days*DAY);
const _monday = date => _add(date, -((new Date(date).getUTCDay()+6)%7));
const _covers = (period, date) => period.valid_from <= date && (!period.valid_to || period.valid_to > date);

function _duration(minutes) {
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 240)
        throw new Error("Choose an interview duration of 15 to 240 whole minutes.");
    return minutes * 60;
}

function _localDate(timeZone) {
    if (typeof timeZone != "string" || (timeZone != "UTC" && !timeZone.includes("/")))
        throw new Error("Choose the candidate’s time zone.");
    try {
        const formatter = new Intl.DateTimeFormat("sv-SE", {timeZone, year: "numeric", month: "2-digit", day: "2-digit"});
        return epoch => formatter.format(epoch*1000);
    } catch {throw new Error("Choose a valid time zone.");}
}

// Busy intervals can overlap, especially when a scheduled panel has its own
// calendar event. Subtract their union once from the available shift.
function _gaps(shift, busy) {
    const free = [];
    let from = shift.from;
    for (const event of busy) {
        if (event.from >= shift.to) break;
        if (event.to <= from) continue;
        if (from < event.from) free.push({from, to: event.from});
        from = Math.max(from, event.to);
        if (from >= shift.to) break;
    }
    if (from < shift.to) free.push({from, to: shift.to});
    return free;
}

// Intersect actual free intervals before rounding suggested start times. This
// also retains a short common gap that begins between quarter hours.
function _intersect(left, right) {
    const result = [];
    let i = 0, j = 0;
    while (i < left.length && j < right.length) {
        const a = left[i], b = right[j];
        const from = Math.max(a.from, b.from), to = Math.min(a.to, b.to);
        if (from < to) result.push({from, to});
        if (a.to <= b.to) i++;
        if (b.to <= a.to) j++;
    }
    return result;
}

// Follow H1: use declared shifts after approved leave and meetings, then
// reserve estimates of open tasks due this week plus undated commitments.
function _free(person, first, last, duration) {
    person.busy.sort((a,b) => a.from - b.from);
    const weeks = new Map();
    for (let date = first; date <= last; date = _add(date, 1)) {
        const week = _monday(date);
        if (!weeks.has(week)) weeks.set(week, {remaining: -person.undated - (person.tasks.get(week) || 0), gaps: []});
        if (!person.employment.some(row => _covers(row, date))) continue;
        const window = person.windows.find(row => _covers(row, date));
        const span = windows.windowSpanForDate(window, date);
        if (!span) continue;
        const absence = calendar.leaveDuration(person.leave.filter(l => l.from_date <= date && l.to_date >= date));
        if (absence == "full") continue;
        const shift = windows.availableSpan(span.start_epoch, span.end_epoch, absence);
        const bucket = weeks.get(week);
        for (const gap of _gaps(shift, person.busy)) {
            bucket.remaining += gap.to - gap.from;
            if (gap.to - gap.from >= duration) bucket.gaps.push(gap);
        }
    }
    return [...weeks.values()].filter(w => w.remaining >= duration).flatMap(w => w.gaps);
}

async function _availabilityAsync(spec, exec, start, end, duration, localDate) {
    const {org_id, application_id, round_id, interviewer_person_ids: ids, panel_assignment_id} = spec;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id != "string" || !id) || new Set(ids).size != ids.length)
        throw new Error("Choose one or more distinct interviewers.");
    const [application] = await exec.getQuery(`SELECT a.candidate_id, c.timezone, c.availability_hours FROM application a
        LEFT JOIN candidate c ON c.org_id=a.org_id AND c.candidate_id=a.candidate_id
        WHERE a.org_id=? AND a.application_id=?`, [org_id, application_id]);
    if (!application) throw new Error("This application is not available.");
    let linked;
    if (panel_assignment_id) {
        [linked] = await exec.getQuery(`SELECT meeting_id, scheduled_start, scheduled_end FROM panel_assignment WHERE org_id=? AND application_id=?
            AND round_id=? AND panel_assignment_id=? AND status='scheduled'`, [org_id, application_id, round_id, panel_assignment_id]);
        if (!linked) throw new Error("This panel is no longer scheduled for this round.");
    }

    // Include whole local weeks on either side for capacity and overnight shifts.
    const first = _monday(_add(start, -2)), last = _add(_monday(_add(end, 2)), 6);
    const people = new Map(ids.map(person_id => [person_id, {person_id, employment: [], windows: [], leave: [], busy: [],
        tasks: new Map(), undated: 0, panels: 0, seconds: 0}]));
    const selected = JSON.stringify(ids), today = _date(_now());
    const employees = await exec.getQuery(`SELECT e.person_id, e.valid_from, e.valid_to, p.home_timezone
        FROM employment e JOIN person p ON e.person_id=p.person_id
        WHERE e.org_id=? AND e.person_id IN (SELECT value FROM json_each(?)) AND e.status IN ('active','probation','notice')
        AND p.pseudonymised_at IS NULL AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)`,
        [org_id, selected, last, first < today ? first : today]);
    for (const row of employees) people.get(row.person_id).employment.push(row);
    for (const p of people.values()) if (!p.employment.some(row => _covers(row, today)))
        throw new Error("Choose interviewers currently employed by this organization.");

    for (const row of await exec.getQuery(`SELECT * FROM working_window WHERE org_id=?
        AND person_id IN (SELECT value FROM json_each(?)) AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)
        ORDER BY valid_from DESC`, [org_id, selected, last, first])) people.get(row.person_id).windows.push(row);
    for (const row of await leave.approvedLeaveForAsync(org_id, ids, first, last, exec)) people.get(row.person_id).leave.push(row);
    const tasks = await exec.getQuery(`SELECT assignee_person_id, due_date, SUM(estimate_minutes)*60 AS seconds
        FROM task WHERE org_id=? AND assignee_person_id IN (SELECT value FROM json_each(?)) AND archived_at IS NULL
        AND status!='done' AND estimate_minutes>0 AND (due_date IS NULL OR due_date BETWEEN ? AND ?)
        GROUP BY assignee_person_id, due_date`, [org_id, selected, first, last]);
    for (const row of tasks) {
        const p = people.get(row.assignee_person_id);
        if (row.due_date == null) p.undated = row.seconds;
        else {
            const week = _monday(row.due_date);
            p.tasks.set(week, (p.tasks.get(week) || 0) + row.seconds);
        }
    }

    const bounds = [org_id, _epoch(first) - DAY, _epoch(last) + 3*DAY];
    const meetings = await exec.getQuery(`SELECT owner_person_id, attendees, starts_at, ends_at FROM meeting
        WHERE org_id=? AND ends_at>? AND starts_at<? AND status='scheduled' AND meeting_id<>?`, [...bounds, linked?.meeting_id || ""]);
    for (const m of meetings) for (const id of new Set([m.owner_person_id, ...JSON.parse(m.attendees)]))
        people.get(id)?.busy.push({from: m.starts_at, to: m.ends_at});

    const panels = await exec.getQuery(`SELECT p.interviewer_person_ids, p.scheduled_start, p.scheduled_end, a.candidate_id
        FROM panel_assignment p LEFT JOIN application a ON a.org_id=p.org_id AND a.application_id=p.application_id
        WHERE p.org_id=? AND p.scheduled_end>? AND p.scheduled_start<? AND p.status IN ('scheduled','completed')
        AND p.panel_assignment_id<>?`, [...bounds, panel_assignment_id || ""]);
    const week = _monday(start), candidate = [];
    for (const row of panels) {
        const busy = {from: row.scheduled_start, to: row.scheduled_end};
        if (row.candidate_id == application.candidate_id) candidate.push(busy);
        for (const id of JSON.parse(row.interviewer_person_ids)) {
            const p = people.get(id);
            if (!p) continue;
            p.busy.push(busy);
            if (_monday(localDate(busy.from)) == week) {p.panels++; p.seconds += busy.to - busy.from;}
        }
    }

    const load = [], free = [];
    for (const p of people.values()) {
        const timezone = p.windows.find(w => _covers(w, start))?.timezone || p.employment[0].home_timezone;
        load.push({person_id: p.person_id, panels: p.panels, seconds: p.seconds, timezone});
        free.push(_free(p, first, last, duration).sort((a,b) => a.from - b.from));
    }
    // Only structured hours constrain booking. Interpret each day in the candidate's
    // declared zone, independently of the zone chosen to display the suggestions.
    if (application.availability_hours) {
        const hours = JSON.parse(application.availability_hours);
        const window = {...hours, days: JSON.stringify(hours.days), timezone: application.timezone};
        const available = [];
        for (let date = first; date <= last; date = _add(date, 1)) {
            const span = windows.windowSpanForDate(window, date);
            if (span) available.push({from: span.start_epoch, to: span.end_epoch});
        }
        free.push(available);
    }
    candidate.sort((a,b) => a.from - b.from);
    const common = free.reduce(_intersect).flatMap(gap => _gaps(gap, candidate));
    return {load, common, linked};
}

/** Returns choices in the candidate's local week, with a concrete fallback
 * date when a later week has a common opening. The portal confirms the slot. */
exports.suggestAsync = async function(spec, exec) {
    const {from_date} = spec, localDate = _localDate(spec.timezone_base), duration = _duration(spec.duration_minutes);
    if (typeof from_date != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(from_date) ||
        !Number.isFinite(Date.parse(from_date)) || _date(_epoch(from_date)) != from_date ||
        from_date < localDate(_now()) || from_date > "9999-10-31") throw new Error("Choose a valid date from today onward.");
    const stop = _add(from_date, OFFER_DAYS), last = _add(stop, LOOKAHEAD - 1);
    const {load, common, linked} = await _availabilityAsync(spec, exec, from_date, last, duration, localDate);
    const days = new Map();
    let next_date = null;
    for (const gap of common) {
        const first = Math.max(gap.from, _now() + 1);
        let time = Math.ceil(first/STEP)*STEP;
        if (time + duration > gap.to) time = Math.ceil(first/60)*60;
        for (; time + duration <= gap.to; time += STEP) {
            const day = localDate(time);
            if (day < from_date || day > last) continue;
            if (time == linked?.scheduled_start && time + duration == linked.scheduled_end) continue;
            if (day >= stop) {
                if (!days.size && (!next_date || day < next_date)) next_date = day;
                break;
            }
            if (!days.has(day)) days.set(day, []);
            days.get(day).push(time);
        }
    }
    const slots = [];
    for (const times of days.values()) {
        for (const start of new Set([times[0], times[Math.floor(times.length/2)], times.at(-1)]))
            slots.push({scheduled_start: start, scheduled_end: start + duration});
    }
    const advice = spec.interviewer_person_ids.length > 1 ? "Split the panel or choose another interviewer." :
        "Choose another interviewer or adjust the search dates.";
    return {slots, load, next_date: slots.length ? null : next_date, suggestion: slots.length ? null :
        (next_date ? `Next common date is ${next_date}. ` : "No common slot in the next five weeks. ") + advice};
}

/** Recheck the exact start and end in the transaction that writes the booking. */
exports.assertAvailableAsync = async function(spec, exec) {
    const {scheduled_start: start, scheduled_end: end} = spec;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= _now() || end >= Date.UTC(9999, 11, 20)/1000)
        throw new Error("Choose an interview slot in the future.");
    const duration = _duration((end - start)/60);
    const localDate = _localDate(spec.timezone_base);
    const {common} = await _availabilityAsync(spec, exec, localDate(start), localDate(end-1), duration, localDate);
    if (!common.some(gap => gap.from <= start && gap.to >= end))
        throw new Error("This slot is no longer available. Check working hours, leave, calendar conflicts and capacity.");
}

/**
 * E5. The team calendar records a person's declared location for each day.
 * Desk reservations are optional and scoped to the organisation's office.
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */
const {randomUUID} = require("node:crypto");
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);

const STATUSES = Object.freeze(["home", "office", "elsewhere"]);
const _now = _ => Math.floor(Date.now()/1000);
const _today = _ => new Date(Date.now()).toISOString().slice(0, 10);
const _dateFor = (weekStart, i) => {
    const d = new Date(`${weekStart}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().substring(0, 10);
};

function _weekday(date) {
    if (typeof date != "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || _dateFor(date, 0) != date) throw new Error("Enter a valid ISO date.");
    return new Date(date).getUTCDay();
}

function _text(value, label, limit, optional=false) {
    const text = value ?? "";
    if (typeof text != "string" || (!optional && !text.trim()) || text.length > limit)
        throw new Error(`Enter a valid ${label} (up to ${limit} characters).`);
    return text.trim();
}

async function _member(exec, org_id, person_id, date=_today()) {
    const rows = await exec.getQuery(
        `SELECT 1 FROM employment WHERE org_id=? AND person_id=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)
            AND status IN ('active','probation','notice')`, [org_id, person_id, date, date]);
    if (!rows.length) throw new Error("Active employment is required in this organisation.");
}

async function _admin(exec, org_id, person_id) {
    const grants = (await permissions.activeGrantsAsync(org_id, person_id, {capability: "capability.grant"}, exec))
        .filter(g => g.scope_type == "org");
    return grants.some(g => g.effect == "allow") && !grants.some(g => g.effect == "deny");
}

// Compute the office's wall clock once per snapshot. The ISO date and HH:mm
// time compare lexically, including on days when the UTC offset changes.
function _clock(timezone) {
    let parts;
    try {
        parts = new Intl.DateTimeFormat("en-GB", {timeZone: timezone, hourCycle: "h23", year: "numeric",
            month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"}).formatToParts(Date.now());
    } catch { throw new Error("Enter an IANA time zone, such as Europe/London."); }
    const {year, month, day, hour, minute} = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return {today: `${year}-${month}-${day}`, time: `${hour}:${minute}`};
}

// Apply the configured deadline before reporting availability or allocating
// a desk, so correctness does not depend on a background worker running.
async function _office(exec, org_id) {
    const [office] = await exec.getQuery("SELECT name, timezone, release_time FROM office_config WHERE org_id=?", [org_id]);
    if (!office) return null;
    const {today, time} = _clock(office.timezone);
    const expired = !!office.release_time && time >= office.release_time;
    if (office.release_time) await exec.runCmd(
        `UPDATE office_booking SET status='released',updated_at=? WHERE org_id=? AND status='reserved'
            AND status_date${expired ? "<=" : "<"}?`, [_now(), org_id, today]);
    return {...office, today, expired};
}

exports.configureOfficeAsync = async function(request) {
    const {org_id, person_id} = request;
    const name = _text(request.name, "name", 100);
    const timezone = _text(request.timezone, "time zone", 80);
    const {today} = _clock(timezone);
    const release = request.release_time === "" ? null : request.release_time ?? null;
    if (release !== null && (typeof release != "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(release)))
        throw new Error("The release time must be HH:mm in office time.");
    if (!Array.isArray(request.desks) || !request.desks.length)
        throw new Error("Add at least one desk.");
    const labels = new Set();
    const desks = request.desks.map(d => {
        const label = _text(d?.label, "desk label", 80);
        if (labels.has(label.toLowerCase())) throw new Error("Desk labels must be unique.");
        labels.add(label.toLowerCase());
        return {label, facilities: _text(d.facilities, "facilities description", 300, true)};
    });

    return dblayer.runInTransactionAsync(async exec => {
        await _member(exec, org_id, person_id);
        if (!await _admin(exec, org_id, person_id)) throw new Error("Only an organisation administrator can configure desks.");
        await _office(exec, org_id);
        await exec.runCmd(
            `INSERT INTO office_config (org_id,name,timezone,release_time) VALUES (?,?,?,?)
                ON CONFLICT (org_id) DO UPDATE SET name=excluded.name,timezone=excluded.timezone,release_time=excluded.release_time`,
            [org_id, name, timezone, release]);
        await exec.runCmd("UPDATE office_desk SET active=0 WHERE org_id=?", [org_id]);
        for (const desk of desks) await exec.runCmd(
            `INSERT INTO office_desk (org_id,desk_id,label,facilities) VALUES (?,?,?,?)
                ON CONFLICT (org_id,label) DO UPDATE SET facilities=excluded.facilities,active=1`,
            [org_id, randomUUID(), desk.label, desk.facilities]);

        const removed = await exec.getQuery(
            `SELECT label FROM office_booking JOIN office_desk USING (org_id,desk_id)
                WHERE org_id=? AND active=0 AND status_date>=? AND status<>'released' LIMIT 1`, [org_id, today]);
        if (removed.length) throw new Error(`Desk ${removed[0].label} still has bookings. Keep it until they are cleared.`);
    });
};

async function _setStatus(exec, org_id, person_id, date, status, location) {
    await exec.runCmd(
        `INSERT INTO office_day_status (org_id,person_id,status_date,status,location,updated_at)
            VALUES (?,?,?,?,?,?) ON CONFLICT (org_id,person_id,status_date) DO UPDATE SET
                status=excluded.status,location=excluded.location,updated_at=excluded.updated_at`,
        [org_id, person_id, date, status, location, _now()]);
}

exports.setStatusAsync = async function(request) {
    const {org_id, person_id, status_date, status} = request;
    if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(", ")}.`);
    _weekday(status_date);
    const location = _text(request.location, "location", 150, true) || null;
    return dblayer.runInTransactionAsync(async exec => {
        await _member(exec, org_id, person_id);
        if (status != "office") await exec.runCmd(
            "DELETE FROM office_booking WHERE org_id=? AND person_id=? AND status_date=? AND status<>'released'",
            [org_id, person_id, status_date]);
        await _setStatus(exec, org_id, person_id, status_date, status, location);
        return "recorded";
    });
};

async function _reservation(request, action, {cancelling=false}={}) {
    const {org_id, person_id, status_date} = request;
    const day = _weekday(status_date);
    if (!day || day == 6) throw new Error("Select a weekday.");
    return dblayer.runInTransactionAsync(async exec => {
        await _member(exec, org_id, person_id);
        const office = await _office(exec, org_id);
        if (!office) throw new Error("No office is configured.");
        if (status_date < office.today) throw new Error("Past bookings cannot be changed.");
        // An active colleague may release a reservation beyond a revised end date.
        if (!cancelling) await _member(exec, org_id, person_id, status_date);
        const [existing] = await exec.getQuery(
            "SELECT status,desk_id,booking_id FROM office_booking WHERE org_id=? AND person_id=? AND status_date=?",
            [org_id, person_id, status_date]);
        const active = existing?.status == "released" ? null : existing;
        return action(exec, office, active);
    });
}

exports.bookDeskAsync = async function(request) {
    const {org_id, person_id, status_date, desk_id, check_in} = request;
    return _reservation(request, async (exec, office, active) => {
        if (active) throw new Error("You already have a desk. Cancel that booking before choosing another.");
        const today = status_date == office.today;
        if (check_in === true && !today) throw new Error("You can check in only on the day of your booking.");
        if (today && office.expired && check_in !== true)
            throw new Error("The check-in deadline has passed. Book and check in together when you arrive.");
        const [desk] = await exec.getQuery("SELECT 1 FROM office_desk WHERE org_id=? AND desk_id=? AND active=1", [org_id, desk_id]);
        if (!desk) throw new Error("Select a desk at this office.");
        const taken = await exec.getQuery(
            "SELECT 1 FROM office_booking WHERE org_id=? AND status_date=? AND desk_id=? AND status<>'released'",
            [org_id, status_date, desk_id]);
        if (taken.length) throw new Error("This desk is already booked. Please choose another.");
        await exec.runCmd(
            `INSERT INTO office_booking (org_id,person_id,status_date,desk_id,status,updated_at,booking_id)
                VALUES (?,?,?,?,?,?,?) ON CONFLICT (org_id,person_id,status_date) DO UPDATE SET
                    desk_id=excluded.desk_id,status=excluded.status,updated_at=excluded.updated_at,booking_id=excluded.booking_id`,
            [org_id, person_id, status_date, desk_id, check_in === true ? "checked_in" : "reserved", _now(), randomUUID()]);
        await _setStatus(exec, org_id, person_id, status_date, "office", office.name);
    });
};

exports.checkInAsync = async function({org_id, person_id, status_date}) {
    return _reservation({org_id, person_id, status_date}, async (exec, office, active) => {
        if (status_date != office.today) throw new Error("Check in on your booking date.");
        if (!active) throw new Error("No active booking. Your desk may have been automatically released.");
        await exec.runCmd(
            "UPDATE office_booking SET status='checked_in',updated_at=? WHERE org_id=? AND person_id=? AND status_date=?",
            [_now(), org_id, person_id, status_date]);
    });
};

exports.cancelDeskAsync = async function(request) {
    const {org_id, person_id, status_date, booking_id, desk_id} = request;
    return _reservation(request, async (exec, office, active) => {
        // Older clients send just the date. New clients identify the reservation
        // they saw, so stale tabs cannot accidentally cancel a replacement.
        if (booking_id !== undefined) _text(booking_id, "booking ID", 80);
        if (!active && booking_id) return;
        if (!active) throw new Error("No active booking to cancel.");
        if ((booking_id !== undefined && booking_id !== active.booking_id) ||
            (desk_id !== undefined && desk_id !== active.desk_id))
            throw new Error("Your desk booking changed. Refresh and check your reservation.");
        await exec.runCmd("DELETE FROM office_booking WHERE org_id=? AND person_id=? AND status_date=?",
            [org_id, person_id, status_date]);
    }, {cancelling: true});
};

async function _capacity(exec, org_id, person_id, days) {
    const office = await _office(exec, org_id);
    if (!office) return null;
    const desks = await exec.getQuery(
        "SELECT desk_id,label,facilities FROM office_desk WHERE org_id=? AND active=1 ORDER BY label", [org_id]);
    const reservations = await exec.getQuery(
        `SELECT person_id,status_date,desk_id,label,status,booking_id FROM office_booking JOIN office_desk USING (org_id,desk_id)
            WHERE org_id=? AND status_date BETWEEN ? AND ?`, [org_id, days[0], days[4]]);
    const bookings = {}, capacity = {};
    const occupied = new Map(days.map(d => [d, new Set()]));
    for (const {person_id: booker, status_date, desk_id, label, status, booking_id} of reservations) {
        if (status != "released") occupied.get(status_date).add(desk_id);
        if (booker == person_id) bookings[status_date] = {desk_id, label, status, booking_id};
    }
    for (const desk of desks) desk.available = days.filter(date => !occupied.get(date).has(desk.desk_id));
    for (const date of days) capacity[date] = {
        total: desks.length, available: desks.filter(d => d.available.includes(date)).length,
        bookable: date >= office.today, can_check_in: date == office.today && !office.expired,
        requires_check_in: date == office.today && office.expired
    };
    return {...office, desks, capacity, bookings};
}

/** Monday to Friday. The peer cohort shares the caller's manager, with the
 * active organisation roster as fallback when there are no peers. */
exports.weekStatusAsync = async function(org_id, actor_person_id, week_start) {
    if (_weekday(week_start) != 1) throw new Error("The office week must start on a Monday.");
    const days = [0, 1, 2, 3, 4].map(i => _dateFor(week_start, i));
    return dblayer.runInTransactionAsync(async exec => {
        const today = _today();
        const roster = await exec.getQuery(
            `SELECT p.person_id, p.display_name, e.manager_person_id
                FROM employment e JOIN person p ON p.person_id=e.person_id WHERE e.org_id=?
                AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
                AND e.status IN ('active','probation','notice') AND p.pseudonymised_at IS NULL ORDER BY p.display_name`,
            [org_id, today, today]);
        const self = roster.find(p => p.person_id == actor_person_id);
        if (!self) throw new Error("Active employment is required in this organisation.");
        const others = roster.filter(p => p.person_id != actor_person_id);
        const peers = others.filter(p => self.manager_person_id && p.manager_person_id == self.manager_person_id);
        const people = [self, ...(peers.length ? peers : others)].map(({person_id, display_name}, i) =>
            ({person_id, display_name, is_self: i == 0, statuses: Object.fromEntries(days.map(d => [d, null]))}));
        const byId = new Map(people.map(p => [p.person_id, p]));
        const rows = await exec.getQuery(
            `SELECT person_id,status_date,status,location FROM office_day_status WHERE org_id=? AND status_date BETWEEN ? AND ?`,
            [org_id, days[0], days[4]]);
        for (const {person_id, status_date, status, location} of rows) {
            const person = byId.get(person_id);
            if (person) person.statuses[status_date] = {status, location};
        }

        const co_location = [];
        let my_days = 0, total = 0;
        for (const date of days) {
            const present = people.filter(p => p.statuses[date]?.status == "office");
            total += present.length;
            if (present[0]?.is_self) {
                my_days++;
                if (present.length > 1) co_location.push({date, with: present.slice(1).map(p => p.display_name)});
            }
        }
        return {days, people, co_location, my_days, team_average: total / people.length,
            can_configure: await _admin(exec, org_id, actor_person_id),
            office: await _capacity(exec, org_id, actor_person_id, days)};
    });
};

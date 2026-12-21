/**
 * K6 / K9 — an offer has no calendar side effects. Acceptance, a direct
 * booking and a move all recheck the slot inside the write transaction.
 * (C) 2026 TekMonks. All rights reserved.
 */
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const slots = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviewslots.js`);
const delivery = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviewdelivery.js`);
const workflow = () => require(`${TELEWORKR_CONSTANTS.LIBDIR}/recruitment.js`);

const _uuid = () => utils.generateUUID(false);
const _now = () => Math.floor(Date.now()/1000);
const SCHEDULE = "panel.schedule", MANAGE = "candidate_portal.manage";
const _require = (condition, message) => {if (!condition) throw new Error(message);};
const _link = url => {
    _require(delivery.validMeetingURL(url), "Enter an HTTPS meeting link that the candidate can open.");
    const canonical = new URL(url).href;
    _require(delivery.validMeetingURL(canonical), "Use a shorter meeting link.");
    return canonical;
};
const _publicOffer = row => ({offer_id: row.offer_id, round_id: row.round_id, round_title: row.round_title,
    timezone_base: row.timezone_base, slots: JSON.parse(row.slots).filter(s => s.scheduled_start > _now())});

exports.openOffersAsync = async (org_id, application_id, projection) => {
    if (projection.terminal) return [];
    const open = new Set(projection.current_rounds.map(r => r.round.id));
    const rows = await db.getQueryOrThrow(
        "SELECT * FROM interview_slot_offer WHERE org_id=? AND application_id=? AND status='open' ORDER BY created_at",
        [org_id, application_id]);
    return rows.filter(r => open.has(r.round_id)).map(_publicOffer);
};

// Panel scheduling and portal management are organization-scoped grants.
// Recheck the issuing recruiter when the candidate accepts later.
async function _granted(exec, org_id, person_id, capability) {
    const grants = await permissions.activeGrantsAsync(org_id, person_id, {capability}, exec);
    const today = new Date().toISOString().slice(0, 10);
    const [current] = await exec.getQuery(`SELECT 1 FROM employment WHERE org_id=? AND person_id=?
        AND status IN ('active','notice','probation') AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)`,
        [org_id, person_id, today, today]);
    return Boolean(current && grants.some(g => g.scope_type == "org" && g.effect == "allow") &&
        !grants.some(g => g.scope_type == "org" && g.effect == "deny"));
}

async function _portalLink(exec, {org_id, application_id, actor_person_id}) {
    if (!await _granted(exec, org_id, actor_person_id, MANAGE)) return null;
    const [existing] = await exec.getQuery(`SELECT * FROM candidate_portal_link
        WHERE org_id=? AND application_id=? AND revoked_at IS NULL`, [org_id, application_id]);
    if (existing) return existing;
    const link = {link_id: _uuid(), token: _uuid()};
    await exec.runCmd(`INSERT INTO candidate_portal_link (link_id,org_id,application_id,token,created_at,created_by)
        VALUES (?,?,?,?,?,?)`, [link.link_id, org_id, application_id, link.token, _now(), actor_person_id]);
    await audit.insertEntryViaAsync(exec, {org_id, actor_person_id, action: "recruitment.portal_link_generated",
        object_type: "application", object_ref: application_id, detail: {via: "interview"}},
        await permissions.effectivePermissionsAsync(org_id, actor_person_id, undefined, exec));
    return link;
}

async function _withdrawOffers(exec, {org_id, application_id, round_id}) {
    await exec.runCmd(`UPDATE interview_slot_offer SET status='withdrawn'
        WHERE org_id=? AND application_id=? AND round_id=? AND status='open'`, [org_id, application_id, round_id]);
}

async function _offer(exec, spec, request) {
    const {org_id, application_id, round_id, timezone_base, interviewer_person_ids, actor_person_id} = spec;
    const round = await workflow().openRoundViaAsync(exec, spec);
    const meeting_url = _link(request.meeting_url);
    _require(Array.isArray(request.slots) && request.slots.length && request.slots.length <= 10 &&
        new Set(request.slots.map(s => s?.scheduled_start)).size == request.slots.length, "Select one to ten distinct times.");
    const options = [];
    for (const option of request.slots) {
        const {scheduled_start, scheduled_end} = option || {};
        _require(!options.length || scheduled_end-scheduled_start == options[0].scheduled_end-options[0].scheduled_start,
            "Use the same duration for each option.");
        await slots.assertAvailableAsync({...spec, scheduled_start, scheduled_end}, exec);
        options.push({scheduled_start, scheduled_end});
    }
    const link = await _portalLink(exec, spec);
    _require(link, "You need candidate portal access to offer times.");
    const offer_id = _uuid();
    await _withdrawOffers(exec, spec);
    const offer = {offer_id, round_id, round_title: round.title, timezone_base, slots: options};
    await exec.runCmd(`INSERT INTO interview_slot_offer (offer_id, org_id, application_id, round_id, round_title,
        interviewer_person_ids, timezone_base, slots, meeting_url, created_by, created_at, status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'open')`, [offer_id, org_id, application_id, round_id, round.title,
        JSON.stringify(interviewer_person_ids), timezone_base, JSON.stringify(options), meeting_url, actor_person_id, _now()]);
    const sent = await delivery.queueAsync(exec, {org_id, application_id, event: "offer", offer_id, link_id: link.link_id});
    return {offer, portal_token: link.token, delivery: sent};
}

async function _currentPanel(exec, org_id, id) {
    const [panel] = await exec.getQuery("SELECT * FROM panel_assignment WHERE org_id=? AND panel_assignment_id=?", [org_id, id]);
    _require(panel?.status == "scheduled", "This interview is no longer scheduled.");
    return panel;
}

async function _retireMeeting(exec, panel) {
    if (panel.meeting_id) await exec.runCmd("UPDATE meeting SET status='cancelled', updated_at=? WHERE org_id=? AND meeting_id=?",
        [_now(), panel.org_id, panel.meeting_id]);
}

// A fresh internal event per revision prevents an old reminder from masking
// a new one. The candidate's iCalendar UID stays tied to the panel.
async function _book(exec, spec, {previous, portal, offer_id}={}) {
    const {org_id, application_id, round_id, scheduled_start, scheduled_end, interviewer_person_ids: ids} = spec;
    const round = await workflow().openRoundViaAsync(exec, spec);
    const url = _link(spec.meeting_url);
    await slots.assertAvailableAsync(spec, exec);
    const meeting_id = _uuid(), now = _now();
    const title = (/interview/i.test(round.title) ? round.title : "Interview · " + round.title).slice(0, 120);
    const revision = previous ? previous.calendar_sequence+1 : 0;
    const panel_assignment_id = previous?.panel_assignment_id || _uuid();
    if (previous) {
        _require(scheduled_start !== previous.scheduled_start || scheduled_end !== previous.scheduled_end,
            "Choose a different time to reschedule.");
        await _retireMeeting(exec, previous);
        await workflow().recordPanelMoveViaAsync(exec, previous, portal ? null : spec.actor_person_id, spec.reason);
    } else await workflow().insertPanelViaAsync(exec, spec, panel_assignment_id, ids);
    await exec.runCmd(`INSERT INTO meeting (meeting_id, org_id, owner_person_id, title, starts_at, ends_at,
        attendees, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'scheduled',?,?)`,
        [meeting_id, org_id, ids[0], title, scheduled_start, scheduled_end, JSON.stringify(ids), now, now]);
    await exec.runCmd(`UPDATE panel_assignment SET meeting_id=?, meeting_url=?, calendar_sequence=?, scheduled_start=?,
        scheduled_end=?, reason=?, candidate_reschedule_count=candidate_reschedule_count+?
        WHERE org_id=? AND panel_assignment_id=?`,
        [meeting_id, url, revision, scheduled_start, scheduled_end, spec.reason || null, portal && previous ? 1 : 0,
            org_id, panel_assignment_id]);
    if (offer_id) await exec.runCmd(`UPDATE interview_slot_offer SET status='accepted', panel_assignment_id=?
        WHERE org_id=? AND application_id=? AND offer_id=? AND status='open'`,
        [panel_assignment_id, org_id, application_id, offer_id]);
    else if (!previous) await _withdrawOffers(exec, spec);
    const link = portal || previous ? null : await _portalLink(exec, spec);
    const sent = await delivery.queueAsync(exec, {org_id, application_id, panel_assignment_id, revision,
        event: previous ? "moved" : "booked"});
    const panel = await _currentPanel(exec, org_id, panel_assignment_id);
    return {panel: {...panel, interviewer_person_ids: ids}, delivery: sent, portal_token: link?.token, warnings: []};
}

async function _move(exec, previous, request, actor_person_id) {
    const {org_id, application_id, panel_assignment_id, round_id, timezone_base} = previous;
    const {scheduled_start, scheduled_end} = request;
    if (!actor_person_id) {
        _require(previous.meeting_url, "Contact your recruiter to move an interview without a meeting link.");
        _require(previous.candidate_reschedule_count < 2, "Contact your recruiter after two changes.");
        _require(scheduled_end-scheduled_start == previous.scheduled_end-previous.scheduled_start,
            "Keep the interview duration unchanged.");
    }
    return _book(exec, {org_id, application_id, panel_assignment_id, round_id, actor_person_id,
        timezone_base: timezone_base || request.timezone_base || "UTC", scheduled_start, scheduled_end,
        meeting_url: actor_person_id && request.meeting_url || previous.meeting_url,
        interviewer_person_ids: JSON.parse(previous.interviewer_person_ids),
        reason: actor_person_id ? request.reason : "Moved by candidate"}, {previous, portal: !actor_person_id});
}

// Called from the same transaction as attendance and timesheet writes.
exports.closeViaAsync = async (exec, panel, outcome) => {
    const {org_id, application_id, panel_assignment_id, calendar_sequence} = panel;
    const current = await _currentPanel(exec, org_id, panel_assignment_id);
    _require(current.calendar_sequence === calendar_sequence, "This interview changed. Reopen the panel.");
    if (!panel.meeting_id || outcome == "completed") return;
    await _retireMeeting(exec, panel);
    await exec.runCmd("UPDATE panel_assignment SET calendar_sequence=calendar_sequence+1, status=? WHERE org_id=? AND panel_assignment_id=?",
        [outcome, org_id, panel_assignment_id]);
    if (outcome == "cancelled") return delivery.queueAsync(exec, {org_id, application_id,
        panel_assignment_id, event: "cancelled", revision: calendar_sequence+1});
};

// A closed round must not keep reserving interviewers or notifying them.
// Other concurrent rounds stay open unless the whole application has ended.
exports.releaseViaAsync = async function(exec, {org_id, application_id}, round_id=null) {
    const params = [org_id, application_id, ...(round_id ? [round_id] : [])];
    const where = "org_id=? AND application_id=?" + (round_id ? " AND round_id=?" : "");
    await exec.runCmd(`UPDATE interview_slot_offer SET status='withdrawn' WHERE ${where} AND status='open'`, params);
    const panels = await exec.getQuery(`SELECT * FROM panel_assignment WHERE ${where}
        AND status='scheduled' AND scheduled_start>? AND meeting_id IS NOT NULL`, [...params, _now()]);
    for (const panel of panels) await exports.closeViaAsync(exec, panel, "cancelled");
    return panels;
};

exports.notifyAsync = async function(panel, cancelled=false) {
    if (!panel?.meeting_id) return;
    const {org_id, meeting_id, scheduled_start: starts_at, scheduled_end: ends_at, scheduled_by} = panel;
    const ids = Array.isArray(panel.interviewer_person_ids) ? panel.interviewer_person_ids : JSON.parse(panel.interviewer_person_ids);
    const category = cancelled ? "interview_cancelled" : "meeting_scheduled";
    const title = cancelled ? "Interview cancelled" : panel.calendar_sequence ? "Interview rescheduled" : "Interview";
    for (const recipient_person_id of new Set(cancelled ? [...ids, scheduled_by] : ids)) {
        try {
            await notifications.notifyAsync({org_id, recipient_person_id, category, object_ref: meeting_id,
                payload: {meeting_id, starts_at, ends_at, title,
                    interview_event: cancelled ? "cancelled" : panel.calendar_sequence ? "moved" : "booked"}});
        } catch {LOG.error("Interview saved but a panel notification could not be delivered.");}
    }
};

exports.staffAsync = async function(org_id, actor_person_id, request) {
    const {op, application_id, round_id, interviewer_person_ids, timezone_base, client_event_id,
        panel_assignment_id, scheduled_start, scheduled_end, meeting_url} = request;
    const actor = {org_id, actor_person_id, capability: SCHEDULE};
    await permissions.requireAsync(actor);
    const spec = {org_id, actor_person_id, application_id, round_id, interviewer_person_ids, timezone_base};
    if (op == "panel_slots") return db.runInTransactionAsync(async exec => {
        _require(await _granted(exec, org_id, actor_person_id, SCHEDULE), "You cannot schedule here.");
        await workflow().openRoundViaAsync(exec, spec);
        return slots.suggestAsync({...spec, from_date: request.from_date, duration_minutes: request.duration_minutes,
            panel_assignment_id}, exec);
    });
    if (op == "panel_outcome") return workflow().recordPanelOutcomeAsync({org_id, actor_person_id, panel_assignment_id,
        outcome: request.outcome, reason: request.reason});
    const action = {offer_slots: "slots_offered", cancel_slots: "slots_withdrawn", schedule_panel: "panel_scheduled",
        reschedule_panel: "panel_rescheduled"}[op];
    _require(action, "Choose a scheduling action.");
    const result = await audit.performAsync({...actor, reason: request.reason,
        audit: {action: "recruitment." + action, object_type: panel_assignment_id ? "panel_assignment" :
            op == "cancel_slots" ? "interview_slot_offer" : "application",
            object_ref: panel_assignment_id || request.offer_id || application_id,
            detail: {round_id, scheduled_start, scheduled_end, choices: request.slots?.length}},
        action: async exec => {
            _require(await _granted(exec, org_id, actor_person_id, SCHEDULE), "You cannot schedule here.");
            if (op == "cancel_slots") {
                _require(await _granted(exec, org_id, actor_person_id, MANAGE), "You cannot withdraw portal offers.");
                const [offer] = await exec.getQuery(`SELECT * FROM interview_slot_offer
                    WHERE org_id=? AND offer_id=? AND status='open'`, [org_id, request.offer_id]);
                _require(offer, "This offer is no longer open.");
                await _withdrawOffers(exec, offer);
                return {};
            }
            if (op == "offer_slots") return _offer(exec, spec, request);
            if (op == "reschedule_panel")
                return _move(exec, await _currentPanel(exec, org_id, panel_assignment_id), request, actor_person_id);
            if (client_event_id) {
                const [replay] = await exec.getQuery("SELECT * FROM panel_assignment WHERE org_id=? AND client_event_id=?",
                    [org_id, client_event_id]);
                if (replay) {
                    _require(replay.scheduled_by == actor_person_id && replay.application_id == application_id &&
                        replay.round_id == round_id, "That booking reference has already been used.");
                    return {panel: {...replay, interviewer_person_ids: JSON.parse(replay.interviewer_person_ids)},
                        warnings: [], replay: true};
                }
            }
            return _book(exec, {...spec, scheduled_start, scheduled_end, meeting_url, client_event_id});
        }});
    if (!result.replay) await exports.notifyAsync(result.panel);
    return result;
};

async function _accept(exec, link, request) {
    const {org_id, application_id} = link;
    const [offer] = await exec.getQuery(`SELECT * FROM interview_slot_offer
        WHERE org_id=? AND application_id=? AND offer_id=? AND status='open'`, [org_id, application_id, request.offer_id]);
    _require(offer && await _granted(exec, org_id, offer.created_by, SCHEDULE),
        "This offer is no longer available. Ask your recruiter for new times.");
    const choice = _publicOffer(offer).slots.find(s => s.scheduled_start === request.scheduled_start);
    _require(choice, "Select a current time offered by your recruiter.");
    return _book(exec, {...choice, org_id, application_id, round_id: offer.round_id, timezone_base: offer.timezone_base,
        actor_person_id: offer.created_by, interviewer_person_ids: JSON.parse(offer.interviewer_person_ids),
        meeting_url: offer.meeting_url}, {portal: true, offer_id: offer.offer_id});
}

async function _candidateChange(exec, link, request) {
    const panel = await _currentPanel(exec, link.org_id, request.panel_assignment_id);
    _require(panel.application_id == link.application_id && panel.scheduled_start > _now(), "This interview is unavailable.");
    await workflow().openRoundViaAsync(exec, panel);
    if (request.op == "reschedule") return _move(exec, panel, request);
    _require(request.op == "cancel_panel" && typeof request.reason == "string" && request.reason.trim() &&
        request.reason.length <= 2000, "Give the recruiter a reason for cancelling the interview.");
    await exports.closeViaAsync(exec, panel, "cancelled");
    await exec.runCmd("UPDATE panel_assignment SET status='cancelled',reason=? WHERE org_id=? AND panel_assignment_id=?",
        [request.reason.trim(), link.org_id, panel.panel_assignment_id]);
    return {panel: {...panel, status: "cancelled"}};
}

exports.portalAsync = async function(request) {
    _require(typeof request.token == "string" && request.token, "Open your current candidate portal link.");
    const {panel} = await db.runInTransactionAsync(async exec => {
        const [link] = await exec.getQuery("SELECT * FROM candidate_portal_link WHERE token=? AND revoked_at IS NULL", [request.token]);
        _require(link, "This link is no longer valid.");
        await exec.runCmd("UPDATE candidate_portal_link SET last_used_at=? WHERE link_id=?", [_now(), link.link_id]);
        const result = request.op == "choose_slot" ? await _accept(exec, link, request) :
            await _candidateChange(exec, link, request);
        const action = {choose_slot: "slot_selected", reschedule: "panel_rescheduled", cancel_panel: "panel_cancelled"}[request.op];
        await audit.insertEntryViaAsync(exec, {org_id: link.org_id, actor_kind: "system", action: "recruitment." + action,
            object_type: "application", object_ref: link.application_id, detail: {via: "candidate_portal",
                panel_assignment_id: result.panel.panel_assignment_id, scheduled_start: result.panel.scheduled_start}});
        return result;
    });
    await exports.notifyAsync(panel, request.op == "cancel_panel");
    // Deliberately omit internal IDs, other applications, reasons and interviewer records.
    return {panel: {panel_assignment_id: panel.panel_assignment_id, scheduled_start: panel.scheduled_start,
        scheduled_end: panel.scheduled_end, status: panel.status, candidate_reschedule_count: panel.candidate_reschedule_count}};
};

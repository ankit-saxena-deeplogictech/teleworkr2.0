/**
 * A7 — the role projection behind the A2 shell.
 *
 * There is one screen set. What a person sees is a projection over their
 * capability x scope grants, computed here on the server, and the UI reflects it.
 * A nav array stored against a role would be a role fork by another name: two
 * copies of Tasks that drift apart by the second release.
 *
 * Nothing here is stored. The projection is recomputed on each read, for the same
 * reason overlap and leave balance are (A6) — a cached menu is wrong the moment a
 * grant expires, and a person keeps seeing a tab that no longer opens.
 *
 * One thing this module is not: authorization. Nav visibility answers "does this
 * person hold this capability at some scope", which is the right question for
 * whether to draw a tab. Every action behind the tab still goes through
 * permissions.checkAsync against its actual target. Hiding is a courtesy; the
 * refusal is the control.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const capabilities = require(`${TELEWORKR_CONSTANTS.LIBDIR}/capabilities.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);
const joinRequests = require(`${TELEWORKR_CONSTANTS.LIBDIR}/joinrequests.js`);

/**
 * A7 classifies every screen, because the classification decides where the gating
 * logic lives rather than being a description after the fact.
 *
 *   shared     every signed-in person with an employment in force reaches it
 *   gated      reached by holding a capability; the region inside may narrow further
 *   exclusive  meaningless to other roles and correctly absent from their build
 */
const CLASS = Object.freeze({SHARED: "shared", GATED: "gated", EXCLUSIVE: "exclusive"});

/**
 * A1 fixes five tabs: Day, Tasks, Calendar, Timeline, Team. A2 freezes them into
 * the header. Everything else in the IA — leave, the consoles, Me — is reachable
 * but is not a tab, so each surface declares which it is.
 *
 * A surface with a tab appears in the header tab bar. A surface with a console
 * appears in that console's menu. A nav entry pointing at a screen nobody built is
 * worse than no entry, so this catalogue tracks what is actually implemented and
 * grows as screens land.
 *
 * capability / any_of name what must be held. A surface with neither is shared.
 */
const TABS = Object.freeze(["day", "tasks", "calendar", "timeline", "team"]);
const SURFACES = Object.freeze({
    // the five tabs A2 freezes into the header
    day:       {tab: "day",      label: "Day",       screen: "C1", order: 10, classification: CLASS.SHARED},
    tasks:     {tab: "tasks",    label: "Tasks",     screen: "D1", order: 20, classification: CLASS.GATED,
        capability: "task.read"},
    calendar:  {tab: "calendar", label: "Calendar",  screen: "E1", order: 30, classification: CLASS.SHARED},
    team:      {tab: "team",     label: "Team",      screen: "E3", order: 40, classification: CLASS.SHARED},
    // Timeline (D7) is the fifth tab and is not built yet, so it is absent rather
    // than present and dead. It joins here when its screen lands.

    // reachable, but not tabs
    timesheet: {console: "Me",    label: "Timesheet & Friday close", screen: "C5", order: 50, classification: CLASS.SHARED},
    me:        {console: "Me",    label: "What your manager sees",   screen: "H5", order: 60, classification: CLASS.SHARED},
    approvals: {console: "Me",    label: "Approvals",   screen: "C7", order: 70, classification: CLASS.GATED,
        any_of: ["timesheet.approve", "leave.approve"]},
    // E4: declaring a window or travel needs no capability at all — same
    // as day/calendar/team — since it's the caller's own availability,
    // not a permission-gated view of anyone else's.
    windows:   {console: "Me",    label: "Working hours & travel", screen: "E4", order: 71, classification: CLASS.SHARED},
    // E5: declaring your own day needs no capability either — same reasoning
    // as E4 above, and E3's board already shows a cohort's presence with none.
    officedays: {console: "Me",   label: "Office days", screen: "E5", order: 72, classification: CLASS.SHARED},
    leave:     {console: "Leave", label: "My leave",    screen: "J3", order: 80, classification: CLASS.GATED,
        capability: "leave.request"},
    policy:    {console: "Leave", label: "Leave policy", screen: "J2", order: 90, classification: CLASS.EXCLUSIVE,
        any_of: ["leave_policy.publish", "capability.grant"]},
    runs:      {console: "Leave", label: "Scheduled runs", screen: "J7", order: 100, classification: CLASS.EXCLUSIVE,
        capability: "leave_run.operate"},
    people:    {console: "Admin", label: "People & import", screen: "B5", order: 110, classification: CLASS.EXCLUSIVE,
        capability: "people.import"},
    identity:  {console: "Admin", label: "Identity", screen: "L1", order: 111, classification: CLASS.EXCLUSIVE,
        capability: "identity.manage"},
    // Activity & logs: day-level only (activity.read_minute_level is in CEILING).
    activity:  {console: "Admin", label: "Activity & logs", screen: "L5", order: 112, classification: CLASS.EXCLUSIVE,
        capability: "activity.read_daily"},
    // H4: everyone sees their own entries (audit.read_own — every built-in
    // role including guest holds it); the fuller org-wide/policy log only
    // renders inside the same screen for whoever also holds audit.read_all/
    // audit.read_policy. Same "console differs by entry point, never by
    // screen identity" reasoning as wellbeing/security.
    audit:     {console: "Me", label: "Audit log",   screen: "H4", order: 120, classification: CLASS.SHARED,
        capability: "audit.read_own"},
    permissions: {console: "Admin", label: "Permissions", screen: "L2", order: 121, classification: CLASS.EXCLUSIVE,
        any_of: ["role.assign", "capability.grant"]},
    data:        {console: "Admin", label: "Data governance", screen: "L3", order: 122, classification: CLASS.EXCLUSIVE,
        any_of: ["data.manage_requests", "data.erase"]},

    // A10: build-health/product instrumentation — I3's own eight numbers,
    // minus screen.viewed (an unresolved disclosure question, A10's own
    // "Open" note). Admin-only — a product/engineering concern, not HR's.
    metrics: {console: "Admin", label: "Metrics", screen: "A10", order: 123, classification: CLASS.EXCLUSIVE,
        capability: "events.read_aggregate"},

    // The Assigned group (P2 item 5): training, certificates and surveys share
    // one nav group, because from a person's side all three are the same thing —
    // something the organisation has asked of you, with a deadline.
    training:  {console: "Assigned", label: "Training & certificates", screen: "P2", order: 130, classification: CLASS.SHARED},
    surveys:   {console: "Assigned", label: "Surveys",   screen: "Q2", order: 140, classification: CLASS.SHARED},

    // The other side of the same two modules — assign & track (P6) and build &
    // publish (Q5) — reached by the capability, never by a role fork.
    trainingtrack: {console: "Admin", label: "Training — assign & track", screen: "P6", order: 150, classification: CLASS.EXCLUSIVE,
        any_of: ["training.assign", "training.track"]},
    surveybuild:   {console: "Admin", label: "Surveys — build & publish", screen: "Q5", order: 160, classification: CLASS.EXCLUSIVE,
        capability: "survey.publish"},

    // Recruitment (K) Phase 1: one screen, internally tabbed by capability —
    // requisitions/workflows/pipeline. HR/admin only for now — TEAM-scoped
    // hiring-manager access needs scope_ref plumbing (which team) that
    // doesn't exist yet for any builtin role, not just this one, so it is
    // deferred rather than granted at the wrong scope. candidate.read is
    // the broadest of the K capabilities hr/admin hold, so it is the entry
    // gate; narrower actions (workflow.publish, requisition.approve, and so
    // on) gate their own regions inside the screen.
    recruitment: {console: "Admin", label: "Recruitment", screen: "K1", order: 165, classification: CLASS.EXCLUSIVE,
        capability: "candidate.read"},

    // Wellbeing (M): one screen, internally tabbed by capability — my load is
    // everyone's own (wellbeing.read_own, every built-in role holds it); team
    // load and signal definitions only appear inside the screen for whoever
    // also holds wellbeing.read_aggregate / wellbeing.publish_signal. Same
    // "console differs by entry point, never by screen identity" reasoning
    // as every other multi-tab surface here.
    wellbeing: {console: "Me", label: "Wellbeing", screen: "M2", order: 75, classification: CLASS.SHARED,
        capability: "wellbeing.read_own"},

    // Sessions & security (L4): everyone sees their own sessions
    // (session.read_own, every built-in role but guest holds it);
    // Detection/Incidents only appear inside the screen for whoever
    // also holds session.manage/incident.manage. Same "console differs
    // by entry point, never by screen identity" reasoning as wellbeing.
    security: {console: "Me", label: "Sessions & security", screen: "L4", order: 76, classification: CLASS.SHARED,
        capability: "session.read_own"},

    // Team board & workload (H1) and Reports (H2): the lead's own view of
    // their direct reports — GATED, not EXCLUSIVE, since "lead" is not an
    // admin-tier role. Lives under "Me" the same way approvals does.
    workload: {console: "Me", label: "Team workload", screen: "H1", order: 77, classification: CLASS.GATED,
        capability: "workload.read"},
    reports: {console: "Me", label: "Reports", screen: "H2", order: 78, classification: CLASS.GATED,
        capability: "workload.read"},

    // Apps (G1): the catalogue is SHARED — everyone can see what's available
    // and request what they don't have. The approver and admin sections
    // gate inside the screen from projection.capabilities, same as
    // wellbeing/security/approvals.
    apps: {console: "Me", label: "Apps", screen: "G1", order: 79, classification: CLASS.SHARED},

    // Team chat: its own "Collaborate" console, the same way Wiki has one — TABS is a
    // frozen 5-slot header. Shared: everyone with chat.use (every role but guest).
    chat: {console: "Collaborate", label: "Team chat", screen: "F6", order: 175, classification: CLASS.SHARED,
        capability: "chat.use"},

    // Telemeet: rooms live next to chat in the Collaborate console.
    telemeet: {console: "Collaborate", label: "Telemeet", screen: "F1", order: 176, classification: CLASS.SHARED,
        capability: "telemeet.join"},

    // Wiki (N): its own console, the same way "Leave" and "Assigned" exist
    // for their sections — TABS is a frozen 5-slot header (day/tasks/
    // calendar/timeline/team), so this cannot be a bare tab.
    wiki: {console: "Wiki", label: "Wiki", screen: "N1", order: 170, classification: CLASS.SHARED,
        capability: "wiki.read"},

    // Digital Gratitude: its own console grouping both the employee view
    // (published board, submit, own submissions) and HR/Admin management.
    gratitude: {console: "Gratitude", label: "Digital Gratitude", screen: "G2", order: 171, classification: CLASS.SHARED},
    gratitudemanage: {console: "Gratitude", label: "Gratitude management", screen: "G3", order: 172, classification: CLASS.EXCLUSIVE,
        capability: "gratitude.manage"},

    // Settings (I1): notification volume, profile, and the one real Clock &
    // timer preference — all the caller's own, so no capability, same as
    // E4/E5's own "your own stuff needs no capability" reasoning.
    settings: {console: "Me", label: "Settings", screen: "I1", order: 82, classification: CLASS.SHARED}
});

/**
 * Roles differ by entry point, never by screen identity. First rule whose test the
 * person passes wins, so a person holding two roles gets the widest entry point
 * rather than an ambiguous one — which is the open question A7 leaves behind the
 * union-of-capabilities answer.
 */
const HOME_RULES = Object.freeze([
    {any_of: ["people.import"], surface: "people"},
    {any_of: ["leave_policy.publish", "leave_run.operate"], surface: "leave"},
    {any_of: ["timesheet.approve", "leave.approve"], surface: "team"},
    {surface: "day"}
]);

/**
 * Fails loudly at startup if a surface names a capability that does not exist.
 * A typo here would hide a surface from every person forever, and it would look
 * exactly like a permission working correctly.
 * @throws If any surface references an unknown or ungrantable capability
 */
exports.validateCatalogueSync = function() {
    for (const [id, surface] of Object.entries(SURFACES)) {
        if (!surface.tab && !surface.console) throw new Error(
            `Surface ${id} is neither a tab nor part of a console, so nothing would ever draw it.`);
        if (surface.tab && !TABS.includes(surface.tab)) throw new Error(
            `Surface ${id} claims tab ${surface.tab}, which is not one of the five A1 fixes: ${TABS.join(", ")}.`);
        for (const capability of _requiredCapabilities(surface)) {
            if (capabilities.isCeiling(capability)) throw new Error(
                `Surface ${id} requires ${capability}, which is a ceiling capability and can never be held.`);
            if (!capabilities.definitionOf(capability)) throw new Error(
                `Surface ${id} requires ${capability}, which is not in the capability catalogue.`);
        }
    }
    return true;
}

/**
 * The whole shell projection for one person: who they are, what they can reach,
 * where they land, and what the header should say.
 *
 * @param {object} request {org_id, person_id, asOf}
 * @returns {object} The projection
 */
exports.projectAsync = async function(request) {
    const {org_id, person_id} = request;
    if (!org_id) throw new Error("A shell projection needs an org_id.");
    const asOf = request.asOf || new Date().toISOString().substring(0, 10);

    // First-run: the IdP verified a person and named an org that does not exist
    // here yet. The shell must answer this with the org-creation form, not with
    // "no person" — an org that was never created is a different situation from
    // a person an org chose not to admit. Checked before person_id is required at
    // all: a brand-new org has no provisioned person either, so demanding one
    // here would throw "no person" for exactly the case this branch exists to
    // catch.
    if (!await spine.getOrgAsync(org_id)) return {
        org_missing: true, org_id, person: null, language: null, employment: null, capabilities: [], roles: [],
        tabs: [], consoles: [], home: null,
        coverage: {visible: 0, total: Object.keys(SURFACES).length},
        banners: [{level: "blocked", source: "org_missing",
            message: `No organisation ${org_id} exists here yet. Your identity is verified; the organisation is the missing half.`,
            what_to_do: "Create the organisation — the person who creates it becomes its first admin."}]};

    if (!person_id) throw new Error(`No person for this caller in ${org_id}. Sign in with a provisioned account.`);
    const person = await spine.getPersonAsync(person_id);
    if (!person) throw new Error(`No person ${person_id}.`);

    const employment = await spine.employmentAsOfAsync(org_id, person_id, asOf);
    const active = ["active", "probation", "notice"].includes(employment?.status);
    const grants = active ? await permissions.activeGrantsAsync(org_id, person_id, {asOf}) : [];
    const held = _heldCapabilities(grants);
    if (!held.length) return {          // Shared surfaces also require admission.
        access_required: (!employment || active) && (await joinRequests.membershipAsync(org_id, person_id)).eligible,
        person: _person(person), language: active ? await languages.preferenceAsync(org_id, person_id) : null,
        employment: null, capabilities: [], roles: [], tabs: [], consoles: [], home: null,
        coverage: {visible: 0, total: Object.keys(SURFACES).length},
        banners: [{level: "blocked", source: "employment",
            message: "No employment is in force for you in this organisation on this date.",
            what_to_do: "Your administrator can check your start date and provisioning."}]};

    const heldSet = new Set(held);

    const visible = Object.entries(SURFACES)
        .filter(([_id, surface]) => _surfaceVisible(surface, heldSet))
        .sort((a, b) => a[1].order - b[1].order)
        .map(([id, surface]) => ({id, label: surface.label, tab: surface.tab||null,
            console: surface.console||null, screen: surface.screen, classification: surface.classification}));

    // B2: the first-run signal. Not a separate "onboarding complete" flag —
    // there is no such thing anywhere in this schema — the question the shell
    // actually needs answered is simply whether a working window exists yet,
    // since half the product (E3/E4/the send window) runs on it either way.
    const openWindow = await windows.getOpenWindowAsync(org_id, person_id);

    return {
        person: _person(person),
        language: await languages.preferenceAsync(org_id, person_id),
        employment: {status: employment.status, jurisdiction: employment.jurisdiction,
            manager_person_id: employment.manager_person_id, contract_type: employment.contract_type,
            valid_from: employment.valid_from},
        capabilities: held,
        // Roles describe the signed-in person. Direct grants never imply a title.
        roles: [...new Set(grants.filter(g => g.effect == "allow" && g.source_role && heldSet.has(g.capability))
            .map(g => g.source_role))].sort(),
        tabs: visible.filter(surface => surface.tab),        // A2's header tab bar
        consoles: _group(visible.filter(surface => surface.console)),
        home: _home(heldSet, visible),
        // A7 publishes coverage per role so "what is this person's product" is answerable
        coverage: {visible: visible.length, total: Object.keys(SURFACES).length},
        window_declared: Boolean(openWindow),
        // A2's system banner slot. Sources attach here as integrations land; an
        // empty list means nothing is degraded, never that nothing was checked.
        banners: openWindow ? [] : [{level: "degraded", source: "window_missing",
            message: "Your working window isn't declared yet — the overlap board, send-later and your own capacity view all run on it.",
            what_to_do: "Declare it from Working hours & travel."}]
    };
}

/**
 * Every capability this person holds at some scope, for the UI to reflect on gated
 * regions inside a screen. Not an authorization answer — see the module note.
 * @param {string} org_id The org
 * @param {string} person_id The person
 * @param {string} asOf ISO date
 * @returns {array} Sorted capability names
 */
exports.heldCapabilitiesAsync = async function(org_id, person_id, asOf) {
    return _heldCapabilities(await permissions.activeGrantsAsync(org_id, person_id, {asOf}));
}

function _heldCapabilities(grants) {
    const denied = new Set(grants.filter(g => g.effect == "deny" && g.scope_type == "org")
        .map(g => g.capability));   // an org-wide deny removes the surface, not just the action
    const allowed = new Set(grants.filter(g => g.effect == "allow" && !denied.has(g.capability))
        .map(g => g.capability));
    return [...allowed].sort();
}

/**
 * @param {string} surfaceId The surface
 * @returns The surface definition, or undefined
 */
exports.surfaceOf = surfaceId => SURFACES[surfaceId];

exports.SURFACES = SURFACES;
exports.CLASS = CLASS;
exports.TABS = TABS;

// ---------------------------------------------------------------------------

const _requiredCapabilities = surface =>
    surface.any_of ? surface.any_of : (surface.capability ? [surface.capability] : []);

const _surfaceVisible = (surface, heldSet) => {
    const required = _requiredCapabilities(surface);
    if (!required.length) return true;              // shared
    return required.some(capability => heldSet.has(capability));   // any_of, and a single capability is a list of one
};

const _person = person => ({person_id: person.person_id, display_name: person.display_name,
    email: person.email, home_timezone: person.home_timezone});

function _group(visible) {
    const groups = [];
    for (const surface of visible) {
        let group = groups.find(g => g.console == surface.console);
        if (!group) {group = {console: surface.console, surfaces: []}; groups.push(group);}
        group.surfaces.push(surface);
    }
    return groups;
}

function _home(heldSet, visible) {
    const visibleIds = new Set(visible.map(s => s.id));
    for (const rule of HOME_RULES) {
        const matches = rule.any_of ? rule.any_of.some(capability => heldSet.has(capability)) : true;
        if (matches && visibleIds.has(rule.surface)) return rule.surface;
    }
    return visible.length ? visible[0].id : null;
}

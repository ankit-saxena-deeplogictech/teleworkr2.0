/**
 * B5 — explicit invitations for committed imports. Invitations use the normal
 * unified sign-in, never a token granting access. A manual link is not delivery.
 * (C) 2026 TekMonks. All rights reserved.
 */

const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

const _now = () => Math.floor(Date.now()/1000);
const ACTIVE = ["active", "probation", "notice"];
const ADDRESS = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;
const _config = () => TELEWORKR_CONSTANTS.CONF.invitations || {};

function _settings({login_url, from, smtp}=_config()) {
    const url = URL.canParse(login_url) ? new URL(login_url) : null;
    const safe = url?.protocol == "https:" && !url.username && !url.password && !url.search && !url.hash;
    return {login_url: safe ? url.href : null,
        smtp_configured: Boolean(safe && smtp?.host && from && !/[\r\n]/.test(from))};
}

// Read identity and progress at display or delivery time. The queue stores no
// copy of the recipient address, name, session information or login URL.
const PEOPLE = `SELECT p.person_id, p.display_name, p.email, p.home_timezone, p.import_batch_id,
       e.valid_from AS start_date, e.status, COALESCE(i.status,'not_invited') AS invite_status, i.sent_at,
       EXISTS(SELECT 1 FROM session s WHERE s.org_id=b.org_id AND s.person_id=p.person_id) AS signed_in,
       EXISTS(SELECT 1 FROM working_window w WHERE w.org_id=b.org_id AND w.person_id=p.person_id
              AND w.valid_to IS NULL) AS window_declared
    FROM import_batch b JOIN person p ON p.import_batch_id=b.import_batch_id
    JOIN employment e ON e.person_id=p.person_id AND e.org_id=b.org_id AND e.valid_to IS NULL
    LEFT JOIN people_invite i ON i.org_id=b.org_id AND i.person_id=p.person_id
    WHERE b.kind='people' AND b.status='committed' AND b.org_id=? AND p.pseudonymised_at IS NULL`;

async function _peopleAsync({org_id, import_batch_id}, exec) {
    const sql = PEOPLE + (import_batch_id ? " AND b.import_batch_id=?" : "") +
        " ORDER BY b.committed_at DESC, b.import_batch_id, p.display_name";
    const params = import_batch_id ? [org_id, import_batch_id] : [org_id];
    const rows = await (exec ? exec.getQuery(sql, params) : db.getQueryOrThrow(sql, params));
    return rows.map(p => ({...p, signed_in: !!p.signed_in, window_declared: !!p.window_declared}));
}

exports.onboardingAsync = async function(request) {
    await permissions.requireAsync({org_id: request.org_id, actor_person_id: request.actor_person_id,
        capability: "people.import"});
    return {..._settings(), people: await _peopleAsync(request)};
}

function _eligible(person) {
    return person && !person.signed_in && ACTIVE.includes(person.status) && ADDRESS.test(person.email);
}

exports.inviteAsync = async function(request, config) {
    const {org_id, actor_person_id, import_batch_id, person_ids, channel} = request;
    if (!import_batch_id || !Array.isArray(person_ids) || !person_ids.length ||
        new Set(person_ids).size != person_ids.length || !["email", "link"].includes(channel))
        throw new Error("Choose an import batch, distinct recipients and an invitation method.");
    const status = channel == "email" ? "queued" : "link_ready";
    const settings = _settings(config);
    return audit.performAsync({org_id, actor_person_id, capability: "people.import",
        audit: {action: "people.invited", object_type: "import_batch", object_ref: import_batch_id,
            detail: {channel, count: person_ids.length}},
        action: async exec => {
            if (channel == "email" && !settings.smtp_configured)
                throw new Error("Email is not configured. Prepare a sign-in link instead.");
            const people = await _peopleAsync(request, exec);
            const byId = new Map(people.map(p => [p.person_id, p]));
            for (const id of person_ids) {
                const person = byId.get(id);
                if (!_eligible(person) || ["queued", "sending", "sent"].includes(person.invite_status))
                    throw new Error("A recipient is not eligible or already invited. Refresh onboarding and review the selection.");
                if (channel == "email" && !_validZone(person.home_timezone))
                    throw new Error("Email needs a valid home timezone. Prepare a sign-in link instead.");
                await exec.runCmd(`INSERT INTO people_invite
                    (org_id, import_batch_id, person_id, status, created_at, created_by)
                    VALUES (?,?,?,?,?,?) ON CONFLICT(org_id,person_id) DO UPDATE SET
                    status=excluded.status, created_at=excluded.created_at, created_by=excluded.created_by, attempted_at=NULL`,
                    [org_id, import_batch_id, id, status, _now(), actor_person_id]);
                person.invite_status = status;
            }
            return {...settings, people};
        }});
}

function _validZone(zone) {
    if (!zone) return false;
    try {new Intl.DateTimeFormat("en", {timeZone: zone}); return true;}
    catch (_) {return false;}
}

// A9 — before a new starter declares hours, use 09:00–17:00 in their own
// timezone. Never use the server's clock as a substitute for a missing zone.
async function _readyAsync(org_id, person, now) {
    const local = new Intl.DateTimeFormat("en", {timeZone: person.home_timezone, year: "numeric",
        month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"});
    const {year, month, day, hour} = Object.fromEntries(local.formatToParts(now*1000).map(p => [p.type, p.value]));
    if (`${year}-${month}-${day}` < person.start_date) return false;
    if (person.window_declared) return (await windows.withinWindowAtAsync(org_id, person.person_id, now)).within;
    return Number(hour) >= 9 && Number(hour) < 17;
}

// The conditional claim is a database operation across workers. No network
// request is made while the SQLite transaction is open.
async function _claimAsync(org_id, person_id, now) {
    return db.runInTransactionAsync(async exec => {
        await exec.runCmd(`UPDATE people_invite SET status='sending', attempted_at=?
            WHERE org_id=? AND person_id=? AND status='queued'`, [now, org_id, person_id]);
        if (!(await exec.getQuery("SELECT changes() AS claimed", []))[0].claimed) return null;
        const [person] = await exec.getQuery(PEOPLE + " AND p.person_id=?", [org_id, person_id]);
        if (_eligible(person) && _validZone(person.home_timezone))
            return {...person, language: await languages.preferenceAsync(org_id, person_id, exec.getQuery)};
        await exec.runCmd("UPDATE people_invite SET status='cancelled' WHERE org_id=? AND person_id=?", [org_id, person_id]);
        return null;
    });
}

const INVITATION = {
    en: {subject: "Your Teleworkr invitation", intro: "Sign in to Teleworkr using your work account.",
        setup: "Confirm your timezone and working hours on your first visit."},
    hi: {subject: "Teleworkr में आपका आमंत्रण", intro: "अपने कार्यस्थल के खाते से Teleworkr में साइन इन करें।",
        setup: "पहली बार साइन इन करते समय अपना समय क्षेत्र और काम के घंटे जाँच लें।"},
    ja: {subject: "Teleworkr へのご招待", intro: "職場のアカウントで Teleworkr にサインインしてください。",
        setup: "初回のサインイン時にタイムゾーンと勤務時間をご確認ください。"}
};

exports.dispatchAsync = async function(transport, org_id, clock=_now, config=_config()) {
    const {login_url, smtp_configured} = _settings(config);
    if (!smtp_configured) return;
    const orgFilter = org_id ? " AND org_id=?" : "", params = org_id ? [org_id] : [];
    // A crashed sender might already have handed mail to SMTP. Do not retry
    // automatically or claim delivery without acknowledgement.
    await db.runCmdOrThrow("UPDATE people_invite SET status='failed' WHERE status='sending' AND attempted_at<?" +
        orgFilter, [clock() - 1800, ...params]);
    const queued = await db.getQueryOrThrow("SELECT org_id, person_id FROM people_invite WHERE status='queued'" +
        orgFilter + " ORDER BY created_at", params);
    for (const row of queued) {
        const now = clock();
        const [person] = await db.getQueryOrThrow(PEOPLE + " AND p.person_id=?", [row.org_id, row.person_id]);
        if (_eligible(person) && _validZone(person.home_timezone) && !await _readyAsync(row.org_id, person, now)) continue;
        const target = await _claimAsync(row.org_id, row.person_id, now);
        if (!target) continue;
        let sent = false;
        try {
            const message = INVITATION[target.language] || INVITATION.en;
            const result = await transport.sendMail({from: config.from, to: {address: target.email},
                subject: message.subject, text: `${message.intro}\n\n${login_url}\n\n${message.setup}`});
            sent = !!result.accepted?.length;
        } catch (_) {LOG.error("Teleworkr invitation delivery failed. Review the configured SMTP service.");}
        await db.runCmdOrThrow(`UPDATE people_invite SET status=?, sent_at=?
            WHERE org_id=? AND person_id=? AND status='sending' AND attempted_at=?`,
            [sent ? "sent" : "failed", sent ? clock() : null, row.org_id, row.person_id, now]);
    }
}

let worker;
exports.initSync = function() {
    if (worker || !_settings().smtp_configured) return;
    const {TELEWORKR_SMTP_USER: user, TELEWORKR_SMTP_PASS: pass} = process.env;
    const transport = require("nodemailer").createTransport({requireTLS: true, ..._config().smtp,
        ...(user && pass ? {auth: {user, pass}} : {}), disableFileAccess: true, disableUrlAccess: true});
    let busy = false;
    worker = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {await exports.dispatchAsync(transport);}
        catch (_) {LOG.error("Teleworkr invitation queue could not be processed.");}
        finally {busy = false;}
    }, 60000);
    worker.unref();
}

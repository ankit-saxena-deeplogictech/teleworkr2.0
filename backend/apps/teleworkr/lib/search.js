/**
 * A3 — Find. Match only records the destination surface can show. No search
 * history or cross-user caches: a revoked grant takes effect on the next query.
 * (C) 2026 TekMonks. All rights reserved.
 */
const taskrefs = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskrefs.js`);
const taskVisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const wiki = require(`${TELEWORKR_CONSTANTS.LIBDIR}/wiki.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);

const PER_TYPE = 6, MAX_QUERY = 200, MESSAGE_BATCH = 250;
const _normal = text => text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// One edit, including a transposition. Short tokens and identifiers must
// match literally so "1043" never suggests acting on task 1042.
function _near(token, word) {
    if (token.length < 4 || /\d/.test(token) || Math.abs(token.length - word.length) > 1) return false;
    let i = 0;
    while (i < token.length && word[i] == token[i]) i++;
    if (word.length > token.length) return word.slice(i+1) == token.slice(i);
    if (word.length < token.length) return token.slice(i+1) == word.slice(i);
    return token.slice(i+1) == word.slice(i+1) || (token[i] == word[i+1] && word[i] == token[i+1] &&
        token.slice(i+2) == word.slice(i+2));
}

function _score(query, tokens, item, text) {
    const label = _normal(text);
    const ref = _normal(item.id);
    if (query == ref || query == label) return 100;
    if (item.type == "task") {
        const number = ref.replace(/^task /, ""), compact = ref.replaceAll(" ", "");
        if (number == query || compact == query) return 99;
        if (ref.startsWith(query) || number.startsWith(query) || compact.startsWith(query)) return 80;
    } else if (query.length >= 4 && ref.includes(query)) return 80;
    if (label.startsWith(query)) return 90;
    if (label.includes(" " + query)) return 85;
    if (label.includes(query)) return 75;
    const words = label.split(" ");
    let score = 65;
    for (const token of tokens) {
        if (label.includes(token)) continue;
        if (!words.some(word => _near(token, word))) return 0;
        score = 45;
    }
    return score;
}

/** Member-scoped, incremental scan. An older hit is still findable beyond
 * the first chat page. The (member, seq) cursor lets SQLite seek on the
 * membership and message indexes without re-sorting every prior page. */
async function _messagesAsync(org_id, actor_person_id, offer) {
    let member = Number.MAX_SAFE_INTEGER, seq = Number.MAX_SAFE_INTEGER;
    while (true) {
        const rows = await dblayer.getQueryOrThrow(`
            SELECT a.rowid AS member, m.message_id, m.conversation_id, m.seq, m.body, c.title
            FROM chat_member a
            JOIN chat_conversation c ON c.org_id=a.org_id AND c.conversation_id=a.conversation_id
            JOIN chat_message m ON m.org_id=a.org_id AND m.conversation_id=a.conversation_id
            WHERE a.org_id=? AND a.person_id=? AND a.left_at IS NULL AND c.archived_at IS NULL
                AND m.deleted_at IS NULL AND a.rowid<=? AND m.seq < CASE WHEN a.rowid=? THEN ? ELSE 9223372036854775807 END
            ORDER BY a.rowid DESC, m.seq DESC LIMIT ?`, [org_id, actor_person_id, member, member, seq, MESSAGE_BATCH]);
        for (const row of rows) offer({type: "message", id: row.message_id, conversation_id: row.conversation_id,
            seq: row.seq, label: row.body.slice(0, 140), sub: row.title || "Direct message"}, row.body);
        if (rows.length < MESSAGE_BATCH) return;
        ({member, seq} = rows.at(-1));
    }
}

/** @param {object} request {org_id, actor_person_id, query} */
exports.searchAsync = async function({org_id, actor_person_id, query}) {
    if (typeof query != "string" || !query.trim() || query.length > MAX_QUERY)
        throw new Error("Enter a search of 1 to 200 characters.");
    const employment = await spine.employmentAsOfAsync(org_id, actor_person_id);
    if (!["active", "probation", "notice"].includes(employment?.status)) throw new Error("An active account is required.");
    const term = _normal(query);
    if (!term) return {items: []};

    const tokens = term.split(" "), groups = new Map();
    const exact = taskrefs.parse(query);
    const offer = (item, text=item.label, body="") => {
        const score = item.type == "task" && item.id === exact ? 110 :
            _score(term, tokens, item, text) || (body && _normal(body).includes(term) ? 40 : 0);
        if (!score) return;
        if (!groups.has(item.type)) groups.set(item.type, []);
        const top = groups.get(item.type);
        if (top.length == PER_TYPE && top.at(-1).score >= score) return;
        top.push({score, item});
        top.sort((a, b) => b.score - a.score);
        if (top.length > PER_TYPE) top.pop();
    };
    const allowed = async capability => (await permissions.checkAsync({org_id, actor_person_id, capability})).allowed;

    const scope = await taskVisibility.scopeAsync(org_id, actor_person_id);
    if (scope.allowed) {
        const visible = scope.clause("task");
        const tasks = await dblayer.getQueryOrThrow(
            `SELECT task_ref, title, description FROM task WHERE ${visible.sql} ORDER BY created_at DESC`, visible.params);
        for (const row of tasks) offer({type: "task", id: row.task_ref, label: row.title, sub: row.task_ref}, row.title, row.description);
    }

    // Team and the app catalogue are shared surfaces. Catalogue visibility
    // never grants a launch. No URLs, usage, emails or access reasons here.
    const today = new Date().toISOString().slice(0, 10);
    const people = await dblayer.getQueryOrThrow(`
        SELECT p.person_id, p.display_name, p.home_timezone FROM person p JOIN employment e ON e.person_id=p.person_id
        WHERE e.org_id=? AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?)
            AND e.status IN ('active','probation','notice') ORDER BY p.display_name`, [org_id, today, today]);
    for (const row of people) offer({type: "person", id: row.person_id, label: row.display_name || row.person_id,
        sub: row.home_timezone || "Team"});

    if (await allowed("wiki.read")) {
        for (const page of await wiki.searchDocumentsAsync(org_id, actor_person_id)) {
            const doc = {type: "file", id: page.page_id, space_id: page.space_id};
            offer({...doc, label: page.title, sub: "Wiki"});
            page.names.forEach((label, file_index) => offer({...doc, file_index, label, sub: page.title}));
        }
    }
    if (await allowed("chat.use")) await _messagesAsync(org_id, actor_person_id, offer);

    const apps = await dblayer.getQueryOrThrow(
        "SELECT app_id, name, category FROM app_catalogue WHERE org_id=? AND deprecated=0 ORDER BY name", [org_id]);
    for (const row of apps) offer({type: "app", id: row.app_id, label: row.name, sub: row.category || "Apps"});

    if (await allowed("telemeet.join")) {
        const rooms = await dblayer.getQueryOrThrow(`
            SELECT r.room_id, r.title FROM meeting_room r
            JOIN room_invitee i ON i.org_id=r.org_id AND i.room_id=r.room_id
            WHERE r.org_id=? AND i.person_id=? AND r.ended_at IS NULL ORDER BY r.created_at DESC`, [org_id, actor_person_id]);
        for (const row of rooms) offer({type: "room", id: row.room_id, label: row.title, sub: "Telemeet"});
    }
    // Calendar visibility is independent of the capability to join live calls.
    for (const row of await meetings.searchEventsAsync(org_id, actor_person_id))
        offer({type: "meeting", id: row.meeting_id, label: row.title, sub: "Calendar", starts_at: row.starts_at});
    return {items: [...groups.values()].flatMap(group => group.map(match => match.item))};
}

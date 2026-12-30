/**
 * Team chat — direct messages, groups and channels.
 *
 * Content is readable by a conversation's members and nobody else. There is no
 * admin or HR read path, no org-wide search and no export of someone else's
 * conversation: capabilities.js keeps message.read_content in CEILING ("message
 * content is never read by the product"), and every read here is gated on
 * active membership rather than on a capability that could be granted wider.
 * A channel is public in the sense that anyone with chat.use may join it, but
 * its history is still only readable after joining.
 *
 * Reads and the seq bump: each message takes the next per-conversation seq
 * inside one transaction, and clients poll "after_seq". Read state is a
 * watermark (last_read_seq), never a per-message flag. The transaction does no
 * plain dblayer call inside its callback (dblayer's single serial queue would
 * deadlock the transaction), so everything else is read first.
 *
 * Mentions: "@Display Name" is resolved against the org roster, and only
 * members of the conversation can be mentioned. Each mention raises the
 * existing comment_mention notification (batched into the brief bucket by the
 * A9 router, so it honours a person's working window) unless that person has
 * muted the conversation. The notification names the conversation and sender,
 * never the message text. Raising it is best effort and can never fail a send.
 *
 * Narrowed, deliberately: text only (no file storage exists to attach to), no
 * threads or reactions, no org-wide search, and no retention sweep — the
 * entity register declares a 2-year keep for messages, but nothing in this app
 * runs scheduled purges yet.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const tasklinks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasklinks.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const {createHash} = require("node:crypto");

const KINDS = Object.freeze({DM: "dm", GROUP: "group", CHANNEL: "channel"});
const MAX_BODY = 4000;
const MAX_TITLE = 80;
const MAX_GROUP_MEMBERS = 50;
const PAGE_SIZE = 50;
const MUTED_FOREVER = 9999999999;

const _now = _ => Math.floor(Date.now()/1000);
const _uuid = _ => serverutils.generateUUID(false);
const _dmKey = (a, b) => [a, b].sort().join(":");

async function _requireUseAsync(org_id, actor_person_id) {
    await permissions.requireAsync({org_id, actor_person_id, capability: "chat.use"});
}

// Org admin is defined by the org-scoped capability.grant grant, as in H1.
// Moderation never provides access to another conversation.
function _isOrgAdmin(grants) {
    const admin = grants.filter(g => g.capability == "capability.grant" && g.scope_type == "org");
    return admin.some(g => g.effect == "allow") && !admin.some(g => g.effect == "deny");
}

async function _conversationAsync(org_id, conversation_id) {
    const row = (await dblayer.getQueryOrThrow(
        "SELECT * FROM chat_conversation WHERE org_id=? AND conversation_id=?", [org_id, conversation_id]))[0];
    if (!row) throw new Error("No such conversation.");
    return row;
}

async function _membershipAsync(conversation_id, person_id) {
    return (await dblayer.getQueryOrThrow(
        "SELECT * FROM chat_member WHERE conversation_id=? AND person_id=? AND left_at IS NULL", [conversation_id, person_id]))[0] || null;
}

/** Content access rule: an active member, nothing else — no capability widens it. */
async function _requireMemberAsync(org_id, conversation_id, person_id) {
    const conversation = await _conversationAsync(org_id, conversation_id);
    const member = await _membershipAsync(conversation_id, person_id);
    if (!member) throw new Error("You are not a member of this conversation.");
    return {conversation, member};
}

async function _rosterAsync(org_id) {
    return await spine.rosterAsOfAsync(org_id);
}

function _cleanTitle(title, label) {
    const clean = (title || "").trim();
    if (!clean) throw new Error(`A ${label} needs a name.`);
    if (clean.length > MAX_TITLE) throw new Error(`A ${label} name may be at most ${MAX_TITLE} characters.`);
    return clean;
}

// ---------------------------------------------------------------------------
// creating conversations
// ---------------------------------------------------------------------------

/**
 * Opens (or returns the existing) one-to-one conversation.
 * @param {object} request {org_id, actor_person_id, other_person_id}
 */
exports.openDmAsync = async function(request) {
    const {org_id, actor_person_id, other_person_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    if (!other_person_id || other_person_id == actor_person_id) throw new Error("Pick someone else to message.");
    const roster = await _rosterAsync(org_id);
    if (!roster.some(p => p.person_id == other_person_id)) throw new Error("That person is not in this org.");

    const dm_key = _dmKey(actor_person_id, other_person_id);
    const existing = (await dblayer.getQueryOrThrow(
        "SELECT * FROM chat_conversation WHERE org_id=? AND dm_key=?", [org_id, dm_key]))[0];
    if (existing) {
        await _ensureActiveMembersAsync(existing, [actor_person_id, other_person_id]);
        return {conversation: existing, created: false};
    }

    const conversation = {conversation_id: _uuid(), org_id, kind: KINDS.DM, title: null, task_ref: null, dm_key,
        created_by: actor_person_id, created_at: _now(), archived_at: null, next_seq: 0};
    await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd(`INSERT INTO chat_conversation (conversation_id, org_id, kind, dm_key, created_by, created_at, next_seq)
            VALUES (?,?,?,?,?,?,?)`, [conversation.conversation_id, org_id, KINDS.DM, dm_key, actor_person_id, conversation.created_at, 0]);
        for (const person_id of [actor_person_id, other_person_id])
            await exec.runCmd(`INSERT INTO chat_member (conversation_id, person_id, org_id, role, joined_at) VALUES (?,?,?,?,?)`,
                [conversation.conversation_id, person_id, org_id, person_id == actor_person_id ? "owner" : "member", conversation.created_at]);
    });
    return {conversation, created: true};
}

/** A DM never "ends": if someone had left through an erased/rejoined state, reopen their seat. */
async function _ensureActiveMembersAsync(conversation, person_ids) {
    for (const person_id of person_ids) {
        const row = (await dblayer.getQueryOrThrow("SELECT left_at FROM chat_member WHERE conversation_id=? AND person_id=?",
            [conversation.conversation_id, person_id]))[0];
        if (!row) await dblayer.runCmdOrThrow(
            "INSERT INTO chat_member (conversation_id, person_id, org_id, role, joined_at) VALUES (?,?,?,?,?)",
            [conversation.conversation_id, person_id, conversation.org_id, "member", _now()]);
        else if (row.left_at) await dblayer.runCmdOrThrow(
            "UPDATE chat_member SET left_at=NULL WHERE conversation_id=? AND person_id=?", [conversation.conversation_id, person_id]);
    }
}

/**
 * Creates a private group conversation.
 * @param {object} request {org_id, actor_person_id, title, member_person_ids}
 */
exports.createGroupAsync = async function(request) {
    const {org_id, actor_person_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    const title = _cleanTitle(request.title, "group");
    const members = Array.from(new Set([actor_person_id, ...(request.member_person_ids || [])]));
    if (members.length < 3) throw new Error("A group needs at least two other people. Use a direct message for one.");
    if (members.length > MAX_GROUP_MEMBERS) throw new Error(`A group may have at most ${MAX_GROUP_MEMBERS} people.`);
    const roster = await _rosterAsync(org_id);
    for (const person_id of members) if (!roster.some(p => p.person_id == person_id))
        throw new Error(`${person_id} is not a person in this org.`);

    return await _createWithMembersAsync({org_id, kind: KINDS.GROUP, title, task_ref: null, created_by: actor_person_id, members});
}

/**
 * Creates a public channel anyone with chat.use may join.
 * @param {object} request {org_id, actor_person_id, title, task_ref}
 */
exports.createChannelAsync = async function(request) {
    const {org_id, actor_person_id} = request;
    await permissions.requireAsync({org_id, actor_person_id, capability: "chat.channel.create"});
    const title = _cleanTitle((request.title || "").replace(/^#/, ""), "channel");
    const clash = (await dblayer.getQueryOrThrow(
        "SELECT 1 AS x FROM chat_conversation WHERE org_id=? AND kind=? AND lower(title)=lower(?)", [org_id, KINDS.CHANNEL, title]))[0];
    if (clash) throw new Error(`A channel called #${title} already exists.`);
    await tasklinks.requireAccessAsync(org_id, actor_person_id, request.task_ref);
    return await _createWithMembersAsync({org_id, kind: KINDS.CHANNEL, title, task_ref: request.task_ref || null,
        created_by: actor_person_id, members: [actor_person_id]});
}

async function _createWithMembersAsync({org_id, kind, title, task_ref, created_by, members}) {
    const conversation = {conversation_id: _uuid(), org_id, kind, title, task_ref, dm_key: null, created_by,
        created_at: _now(), archived_at: null, next_seq: 0};
    await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd(`INSERT INTO chat_conversation (conversation_id, org_id, kind, title, task_ref, created_by, created_at, next_seq)
            VALUES (?,?,?,?,?,?,?,?)`, [conversation.conversation_id, org_id, kind, title, task_ref, created_by, conversation.created_at, 0]);
        for (const person_id of members)
            await exec.runCmd(`INSERT INTO chat_member (conversation_id, person_id, org_id, role, joined_at) VALUES (?,?,?,?,?)`,
                [conversation.conversation_id, person_id, org_id, person_id == created_by ? "owner" : "member", conversation.created_at]);
    });
    return {conversation};
}

// ---------------------------------------------------------------------------
// membership
// ---------------------------------------------------------------------------

/** Public channels anyone with chat.use could join, with whether the actor already has. */
exports.channelsAsync = async function(org_id, actor_person_id) {
    await _requireUseAsync(org_id, actor_person_id);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT c.conversation_id, c.title, c.task_ref, c.created_at,
            (SELECT COUNT(*) FROM chat_member m WHERE m.conversation_id=c.conversation_id AND m.left_at IS NULL) AS member_count,
            (SELECT COUNT(*) FROM chat_member m WHERE m.conversation_id=c.conversation_id AND m.person_id=? AND m.left_at IS NULL) AS mine
            FROM chat_conversation c WHERE c.org_id=? AND c.kind=? AND c.archived_at IS NULL ORDER BY lower(c.title) ASC`,
        [actor_person_id, org_id, KINDS.CHANNEL]);
    const hidden = await tasklinks.hiddenRefsAsync(org_id, actor_person_id, rows.map(r => r.task_ref));
    return {channels: rows.map(row => ({...row, task_ref: hidden.has(row.task_ref) ? null : row.task_ref,
        is_member: Boolean(row.mine), mine: undefined}))};
}

exports.joinChannelAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    const conversation = await _conversationAsync(org_id, conversation_id);
    if (conversation.kind != KINDS.CHANNEL) throw new Error("Only channels can be joined; groups need an invitation.");
    if (conversation.archived_at) throw new Error("This channel is archived.");
    const existing = (await dblayer.getQueryOrThrow("SELECT * FROM chat_member WHERE conversation_id=? AND person_id=?",
        [conversation_id, actor_person_id]))[0];
    if (existing && !existing.left_at) return "already_member";
    if (existing) await dblayer.runCmdOrThrow("UPDATE chat_member SET left_at=NULL, joined_at=? WHERE conversation_id=? AND person_id=?",
        [_now(), conversation_id, actor_person_id]);
    else await dblayer.runCmdOrThrow(
        "INSERT INTO chat_member (conversation_id, person_id, org_id, role, joined_at, last_read_seq) VALUES (?,?,?,?,?,?)",
        [conversation_id, actor_person_id, org_id, "member", _now(), conversation.next_seq]);
    return "joined";
}

exports.leaveAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    const {conversation} = await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    if (conversation.kind == KINDS.DM) throw new Error("A direct message can't be left. Mute it instead.");
    await dblayer.runCmdOrThrow("UPDATE chat_member SET left_at=? WHERE conversation_id=? AND person_id=?",
        [_now(), conversation_id, actor_person_id]);
    return "left";
}

/** Any member may add people to a group; channels are joined, not invited into. */
exports.addMembersAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    const {conversation} = await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    if (conversation.kind != KINDS.GROUP) throw new Error("People can only be added to a group.");
    const roster = await _rosterAsync(org_id);
    const added = [];
    for (const person_id of new Set(request.person_ids || [])) {
        if (!roster.some(p => p.person_id == person_id)) throw new Error(`${person_id} is not a person in this org.`);
        const existing = (await dblayer.getQueryOrThrow("SELECT * FROM chat_member WHERE conversation_id=? AND person_id=?",
            [conversation_id, person_id]))[0];
        if (existing && !existing.left_at) continue;
        const active = (await dblayer.getQueryOrThrow(
            "SELECT COUNT(*) AS n FROM chat_member WHERE conversation_id=? AND left_at IS NULL", [conversation_id]))[0].n;
        if (active + added.length >= MAX_GROUP_MEMBERS) throw new Error(`A group may have at most ${MAX_GROUP_MEMBERS} people.`);
        if (existing) await dblayer.runCmdOrThrow("UPDATE chat_member SET left_at=NULL, joined_at=?, last_read_seq=? WHERE conversation_id=? AND person_id=?",
            [_now(), conversation.next_seq, conversation_id, person_id]);
        else await dblayer.runCmdOrThrow(
            "INSERT INTO chat_member (conversation_id, person_id, org_id, role, joined_at, last_read_seq) VALUES (?,?,?,?,?,?)",
            [conversation_id, person_id, org_id, "member", _now(), conversation.next_seq]);
        added.push(person_id);
    }
    return {added};
}

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

/**
 * The actor's conversations with unread counts and the last message, most recent first.
 * Unread counts only other people's messages after the watermark.
 */
exports.conversationsAsync = async function(org_id, actor_person_id) {
    await _requireUseAsync(org_id, actor_person_id);
    await _deliverDueAsync(org_id, actor_person_id);
    const rows = await dblayer.getQueryOrThrow(
        `SELECT c.*, m.last_read_seq, m.muted_until FROM chat_member m
            JOIN chat_conversation c ON c.conversation_id=m.conversation_id
            WHERE m.org_id=? AND m.person_id=? AND m.left_at IS NULL AND c.archived_at IS NULL`, [org_id, actor_person_id]);
    const roster = await _rosterAsync(org_id);
    const nameOf = id => roster.find(p => p.person_id == id)?.display_name || "Former colleague";
    const now = _now();

    const hidden = await tasklinks.hiddenRefsAsync(org_id, actor_person_id, rows.map(r => r.task_ref));
    const admin = rows.some(row => row.kind == KINDS.GROUP) &&
        _isOrgAdmin(await permissions.activeGrantsAsync(org_id, actor_person_id, {capability: "capability.grant"}));
    const out = [];
    for (const row of rows) {
        const unread = (await dblayer.getQueryOrThrow(
            `SELECT COUNT(*) AS n FROM chat_message WHERE conversation_id=? AND seq > ? AND sender_person_id != ? AND deleted_at IS NULL`,
            [row.conversation_id, row.last_read_seq, actor_person_id]))[0].n;
        const last = (await dblayer.getQueryOrThrow(
            `SELECT sender_person_id, body, created_at FROM chat_message WHERE conversation_id=? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1`,
            [row.conversation_id]))[0];
        let title = row.title, other_person_id = null;
        if (row.kind == KINDS.DM) {
            other_person_id = row.dm_key.split(":").find(id => id != actor_person_id) || actor_person_id;
            title = nameOf(other_person_id);
        }
        out.push({conversation_id: row.conversation_id, kind: row.kind, title,
            task_ref: hidden.has(row.task_ref) ? null : row.task_ref, other_person_id,
            can_moderate: admin && row.kind == KINDS.GROUP, unread, muted: Boolean(row.muted_until && row.muted_until > now), created_at: row.created_at,
            last_message: last ? {sender_person_id: last.sender_person_id, sender_name: nameOf(last.sender_person_id),
                preview: last.body.substring(0, 90), created_at: last.created_at} : null});
    }
    out.sort((a, b) => (b.last_message?.created_at || b.created_at) - (a.last_message?.created_at || a.created_at));
    return {conversations: out};
}

/**
 * Messages in a conversation the actor belongs to.
 * @param {object} request {org_id, actor_person_id, conversation_id, after_seq, visible_from_seq, older_seq, before_seq, live_only, limit}
 *      History may skip tombstones before paging with live_only. Polls retain them so the
 *      cursor advances, and report edits and deletions in the already displayed sequence range.
 */
exports.messagesAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    await _deliverDueAsync(org_id, actor_person_id);
    const {conversation, member} = await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    const limit = Math.trunc(Math.min(Math.max(Number(request.limit) || PAGE_SIZE, 1), 200));
    const {after_seq, visible_from_seq, older_seq} = request;
    if (visible_from_seq !== undefined && (!Number.isSafeInteger(visible_from_seq) || visible_from_seq < 0 ||
            !Number.isSafeInteger(after_seq) || after_seq < 0)) throw new Error("Invalid chat poll range.");
    if (older_seq !== undefined && (!Number.isSafeInteger(older_seq) || older_seq < 1 || older_seq > after_seq ||
            visible_from_seq === undefined || older_seq >= visible_from_seq)) throw new Error("Invalid older message sequence.");

    let rows, deleted_seqs = [], edits = [];
    if (Number.isFinite(after_seq)) {
        rows = await dblayer.getQueryOrThrow(
            `SELECT * FROM chat_message WHERE conversation_id=? AND seq > ? ORDER BY seq ASC LIMIT ${limit}`, [conversation_id, after_seq]);
        // Edits retain the original sequence. Read current versions rather than
        // comparing second-resolution timestamps, which can miss rapid edits.
        if (visible_from_seq !== undefined && (visible_from_seq <= after_seq || older_seq !== undefined)) {
            // A search result may sit far before the live page. Look it up by
            // exact sequence without fetching edits in the intervening gap.
            const older = older_seq === undefined ? "" : " OR (conversation_id=? AND seq=?)";
            const params = [conversation_id, visible_from_seq, after_seq];
            if (older) params.push(conversation_id, older_seq);
            const changes = await dblayer.getQueryOrThrow(
                `SELECT * FROM chat_message WHERE ((conversation_id=? AND seq BETWEEN ? AND ?)${older})
                    AND (deleted_at IS NOT NULL OR edited_at IS NOT NULL) ORDER BY seq`, params);
            for (const row of changes) {
                if (row.deleted_at != null) deleted_seqs.push(row.seq);
                else edits.push(row);
            }
        }
    } else {
        const before = Number.isFinite(request.before_seq) ? request.before_seq : Number.MAX_SAFE_INTEGER;
        const live = request.live_only === true ? "AND deleted_at IS NULL" : "";
        rows = (await dblayer.getQueryOrThrow(
            `SELECT * FROM chat_message WHERE conversation_id=? AND seq < ? ${live} ORDER BY seq DESC LIMIT ${limit}`, [conversation_id, before])).reverse();
    }
    const roster = rows.length || edits.length ? await _rosterAsync(org_id) : [];
    const nameOf = id => roster.find(p => p.person_id == id)?.display_name || "Former colleague";
    const message = row => {
        const mentions = row.deleted_at ? [] : JSON.parse(row.mentions);
        return {message_id: row.message_id, seq: row.seq, sender_person_id: row.sender_person_id,
            sender_name: nameOf(row.sender_person_id), is_mine: row.sender_person_id == actor_person_id,
            body: row.deleted_at ? null : row.body, deleted: Boolean(row.deleted_at), edited: Boolean(row.edited_at),
            mentions, mentions_me: mentions.includes(actor_person_id), created_at: row.created_at};
    };
    return {conversation_id, last_read_seq: member.last_read_seq, latest_seq: conversation.next_seq, deleted_seqs,
        messages: rows.map(message), edited_messages: edits.map(message)};
}

// ---------------------------------------------------------------------------
// writing
// ---------------------------------------------------------------------------

/** The roster people named by "@Display Name" in the text, kept to the people given. */
function _mentionsIn(body, candidates) {
    const lower = body.toLowerCase();
    const found = [];
    for (const person of candidates) {
        const name = (person.display_name || "").trim().toLowerCase();
        if (!name) continue;
        const at = `@${name}`;
        let from = 0, index;
        while ((index = lower.indexOf(at, from)) != -1) {
            const after = lower[index + at.length];
            if (after === undefined || !/[\p{L}\p{N}_]/u.test(after)) {found.push(person.person_id); break;}
            from = index + at.length;
        }
    }
    return found;
}

/**
 * Sends a message. Mentions notify mentioned members who haven't muted the conversation.
 * @param {object} request {org_id, actor_person_id, conversation_id, body}
 */
exports.sendAsync = request => _sendAsync(request);

async function _sendAsync(request, delivery) {
    const {org_id, actor_person_id, conversation_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    const {conversation} = await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    if (conversation.archived_at) throw new Error("This conversation is archived.");
    const body = (request.body || "").trim();
    if (!body) throw new Error("A message can't be empty.");
    if (body.length > MAX_BODY) throw new Error(`A message may be at most ${MAX_BODY} characters.`);

    const roster = await _rosterAsync(org_id);
    const members = await dblayer.getQueryOrThrow(
        "SELECT person_id, muted_until FROM chat_member WHERE conversation_id=? AND left_at IS NULL", [conversation_id]);
    const memberIds = new Set(members.map(m => m.person_id));
    const mentions = _mentionsIn(body, roster.filter(p => memberIds.has(p.person_id)));

    const now = _now();
    const message = await dblayer.runInTransactionAsync(async exec => {
        if (delivery) {
            await exec.runCmd(`UPDATE chat_delivery SET body=NULL WHERE org_id=? AND actor_person_id=? AND event_id=?
                AND body IS NOT NULL AND deliver_at<=?`, [org_id, actor_person_id, delivery.event_id, now]);
            if (!(await exec.getQuery("SELECT changes() AS claimed"))[0].claimed) return null;
        }
        const current = (await exec.getQuery("SELECT next_seq FROM chat_conversation WHERE conversation_id=?", [conversation_id]))[0];
        const seq = current.next_seq + 1;
        await exec.runCmd("UPDATE chat_conversation SET next_seq=? WHERE conversation_id=?", [seq, conversation_id]);
        const row = {message_id: _uuid(), conversation_id, org_id, seq, sender_person_id: actor_person_id, body,
            mentions: JSON.stringify(mentions), created_at: now};
        await exec.runCmd(`INSERT INTO chat_message (message_id, conversation_id, org_id, seq, sender_person_id, body, mentions, created_at)
            VALUES (?,?,?,?,?,?,?,?)`, [row.message_id, conversation_id, org_id, seq, actor_person_id, body, row.mentions, now]);
        // E3 can send while the author is offline, without reading incoming replies.
        if (!delivery) await exec.runCmd("UPDATE chat_member SET last_read_seq=? WHERE conversation_id=? AND person_id=?", [seq, conversation_id, actor_person_id]);
        return row;
    });
    if (!message) return;

    const senderName = roster.find(p => p.person_id == actor_person_id)?.display_name || "Someone";
    for (const person_id of mentions) {
        if (person_id == actor_person_id) continue;
        const muted = members.find(m => m.person_id == person_id)?.muted_until;
        if (muted && muted > now) continue;
        try {
            await notifications.notifyAsync({org_id, category: "comment_mention", recipient_person_id: person_id,
                actor_person_id, object_ref: conversation_id,
                payload: {kind: "chat_mention", conversation_id, conversation_title: conversation.title, from: senderName}});
        } catch (err) {LOG.error(`Could not raise a chat mention for ${conversation_id}: ${err}`);}
    }
    return {message: {message_id: message.message_id, seq: message.seq, body, mentions, created_at: now}};
}

// Search local shift dates on either side of UTC midnight. Window history
// includes travel, and the E3 availability rules shorten partial leave days.
async function _nextMorningAsync(org_id, person_id, after) {
    const date = offset => new Date((after + offset*86400)*1000).toISOString().slice(0, 10);
    const periods = await windows.windowHistoryAsync(org_id, person_id);
    if (!periods.length) return null;
    const absences = await leave.approvedLeaveForAsync(org_id, [person_id], date(-1), date(366));
    for (let i = -1; i <= 366; i++) {
        const day = date(i);
        const window = periods.find(w => w.valid_from <= day && (!w.valid_to || day < w.valid_to));
        const span = windows.windowSpanForDate(window, day);
        if (!span || span.end_epoch <= after) continue;
        const away = calendar.leaveDuration(absences.filter(a => a.from_date <= day && day <= a.to_date));
        if (away == "full") continue;
        const start = windows.availableSpan(span.start_epoch, span.end_epoch, away).from;
        if (start > after) return start;
    }
    return null;
}

async function _canMessageAsync(org_id, actor_person_id, other_person_id) {
    for (const person_id of [actor_person_id, other_person_id]) {
        const employment = await spine.employmentAsOfAsync(org_id, person_id);
        if (!["active", "notice", "probation"].includes(employment?.status) ||
            !(await permissions.checkAsync({org_id, actor_person_id: person_id, capability: "chat.use"})).allowed) return false;
    }
    return true;
}

const _deliveryKey = row => [row.org_id, row.actor_person_id, row.event_id];
const _matchDelivery = "org_id=? AND actor_person_id=? AND event_id=?";
const _readDelivery = async key => (await dblayer.getQueryOrThrow("SELECT * FROM chat_delivery WHERE " + _matchDelivery, key))[0];

/** E3 proposals are messages, never changes to a colleague's declared hours. */
exports.teamMessageAsync = async function(request) {
    const {org_id, actor_person_id, other_person_id, event_id, op, from, to} = request;
    if (typeof event_id != "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(event_id)) throw new Error("A message ID is required.");
    if (typeof other_person_id != "string" || !other_person_id || other_person_id == actor_person_id ||
        !await _canMessageAsync(org_id, actor_person_id, other_person_id)) throw new Error("Choose a colleague with chat access.");
    let body;
    if (op == "propose_hours") {
        const time = value => typeof value == "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
        if (!time(from) || !time(to) || from == to) throw new Error("Choose different start and end times in UTC.");
        body = `Proposed core hours · ${from}–${to} UTC`;
    } else if (op == "queue_morning" && typeof request.body == "string") body = request.body.trim();
    if (!body || body.length > MAX_BODY) throw new Error(`Enter a message of 1 to ${MAX_BODY} characters.`);
    const key = _deliveryKey(request);
    const hash = createHash("sha256").update(JSON.stringify([op, other_person_id, body])).digest("hex");
    let row = await _readDelivery(key);
    if (!row) {
        const now = _now();
        const when = op == "propose_hours" ? now : await _nextMorningAsync(org_id, other_person_id, now);
        if (!when) throw new Error("No upcoming working window is declared for this colleague in the next year.");
        await dblayer.runCmdOrThrow(`INSERT OR IGNORE INTO chat_delivery
            (org_id, actor_person_id, event_id, other_person_id, request_hash, created_at, deliver_at, body)
            VALUES (?,?,?,?,?,?,?,?)`, [...key, other_person_id, hash, now, when, body]);
        row = await _readDelivery(key);
    }
    if (row.request_hash != hash) throw new Error("This message ID has already been used for another request.");
    if (row.body && row.deliver_at <= _now()) {
        await _deliverAsync(row);
        row = await _readDelivery(key);
    }
    if (row.cancelled) throw new Error("The colleague or working window is no longer available.");
    return {deliver_at: row.deliver_at};
}

// The shell polls unread counts even outside Chat. Only either participant's
// reads may flush this pair's messages. A temporary error leaves the row pending.
async function _deliverDueAsync(org_id, person_id) {
    const rows = await dblayer.getQueryOrThrow(`SELECT * FROM chat_delivery WHERE org_id=? AND body IS NOT NULL
        AND deliver_at<=? AND (actor_person_id=? OR other_person_id=?) ORDER BY deliver_at, rowid LIMIT 50`,
        [org_id, _now(), person_id, person_id]);
    for (const row of rows) {
        try {await _deliverAsync(row);}
        catch {LOG.error("Queued chat delivery failed. Will retry on the next chat refresh.");}
    }
}

async function _deliverAsync(row) {
    const {org_id, actor_person_id, other_person_id, created_at, deliver_at, body} = row;
    const eligible = await _canMessageAsync(org_id, actor_person_id, other_person_id);
    const next = eligible && (created_at == deliver_at ? deliver_at : await _nextMorningAsync(org_id, other_person_id, created_at));
    if (!next || next > _now()) {
        await dblayer.runCmdOrThrow(`UPDATE chat_delivery SET ${next ? "deliver_at=?" : "body=NULL, cancelled=1"}
            WHERE ${_matchDelivery} AND body IS NOT NULL`, [...(next ? [next] : []), ..._deliveryKey(row)]);
        return;
    }
    const {conversation} = await exports.openDmAsync({org_id, actor_person_id, other_person_id});
    await _sendAsync({org_id, actor_person_id, conversation_id: conversation.conversation_id, body}, row);
}

/** Edits the actor's own message. */
exports.editAsync = async function(request) {
    const {org_id, actor_person_id, message_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    const row = (await dblayer.getQueryOrThrow("SELECT * FROM chat_message WHERE org_id=? AND message_id=?", [org_id, message_id]))[0];
    if (!row) throw new Error("No such message.");
    await _requireMemberAsync(org_id, row.conversation_id, actor_person_id);
    if (row.sender_person_id != actor_person_id) throw new Error("You can only edit your own messages.");
    if (row.deleted_at) throw new Error("That message was deleted.");
    const body = (request.body || "").trim();
    if (!body) throw new Error("A message can't be empty.");
    if (body.length > MAX_BODY) throw new Error(`A message may be at most ${MAX_BODY} characters.`);
    const roster = await _rosterAsync(org_id);
    const members = (await dblayer.getQueryOrThrow("SELECT person_id FROM chat_member WHERE conversation_id=? AND left_at IS NULL",
        [row.conversation_id])).map(m => m.person_id);
    const mentions = _mentionsIn(body, roster.filter(p => members.includes(p.person_id)));
    // A delete can win while the roster is being resolved. Never write a body back to a tombstone.
    await dblayer.runInTransactionAsync(async exec => {
        await exec.runCmd("UPDATE chat_message SET body=?, mentions=?, edited_at=? WHERE message_id=? AND deleted_at IS NULL",
            [body, JSON.stringify(mentions), _now(), message_id]);
        if (!(await exec.getQuery("SELECT changes() AS edited"))[0].edited) throw new Error("That message was deleted.");
    });
    return "edited";
}

/** Authors may delete their own messages. A group member with org admin rights
 * may remove another member's message, with a content-free audit entry. */
exports.deleteAsync = async function(request) {
    const {org_id, actor_person_id, message_id} = request;
    await _requireUseAsync(org_id, actor_person_id);
    return await dblayer.runInTransactionAsync(async exec => {
        const row = (await exec.getQuery(`SELECT m.sender_person_id, m.deleted_at, c.kind, c.archived_at
            FROM chat_message m JOIN chat_conversation c ON c.conversation_id=m.conversation_id AND c.org_id=m.org_id
            JOIN chat_member a ON a.conversation_id=c.conversation_id AND a.org_id=c.org_id
            WHERE m.org_id=? AND m.message_id=? AND a.person_id=? AND a.left_at IS NULL`,
            [org_id, message_id, actor_person_id]))[0];
        if (!row) throw new Error("No such message in your conversations.");
        const moderate = row.sender_person_id != actor_person_id;
        if (moderate) {
            const grants = await permissions.effectivePermissionsAsync(org_id, actor_person_id, undefined, exec);
            if (row.kind != KINDS.GROUP || row.archived_at || !_isOrgAdmin(grants))
                throw new Error("You can only delete your own messages.");
            if (!row.deleted_at) await audit.insertEntryViaAsync(exec, {org_id, actor_person_id,
                action: "chat_message.deleted", object_type: "chat_message", object_ref: message_id,
                subject_person_id: row.sender_person_id}, grants);
        }
        if (!row.deleted_at) await exec.runCmd("UPDATE chat_message SET deleted_at=?, body='', mentions='[]' WHERE message_id=?",
            [_now(), message_id]);
        return "deleted";
    });
}

/** Moves the read watermark forward to seq (never backward, never past the latest message). */
exports.markReadAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    const {conversation, member} = await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    const seq = Math.min(Number.isFinite(request.seq) ? request.seq : conversation.next_seq, conversation.next_seq);
    if (seq > member.last_read_seq) await dblayer.runCmdOrThrow(
        "UPDATE chat_member SET last_read_seq=? WHERE conversation_id=? AND person_id=?", [seq, conversation_id, actor_person_id]);
    return {last_read_seq: Math.max(seq, member.last_read_seq)};
}

/**
 * Mutes a conversation: it keeps filling and counting, but mentions stop notifying.
 * @param {object} request {org_id, actor_person_id, conversation_id, until} until: unix seconds | "forever" | null (unmute)
 */
exports.muteAsync = async function(request) {
    const {org_id, actor_person_id, conversation_id} = request;
    await _requireMemberAsync(org_id, conversation_id, actor_person_id);
    let until = null;
    if (request.until === "forever") until = MUTED_FOREVER;
    else if (request.until !== null && request.until !== undefined) {
        until = Number(request.until);
        if (!Number.isFinite(until) || until <= _now()) throw new Error("until must be a time in the future.");
    }
    await dblayer.runCmdOrThrow("UPDATE chat_member SET muted_until=? WHERE conversation_id=? AND person_id=?",
        [until, conversation_id, actor_person_id]);
    return until ? "muted" : "unmuted";
}

/** Total unread across the actor's conversations, split into muted and not — the badge number. */
exports.unreadSummaryAsync = async function(org_id, actor_person_id) {
    const { conversations } = await exports.conversationsAsync(org_id, actor_person_id);
    const loud = conversations.filter(c => !c.muted);
    return {total_unread: loud.reduce((sum, c) => sum + c.unread, 0),
        muted_unread: conversations.filter(c => c.muted).reduce((sum, c) => sum + c.unread, 0),
        by_conversation: conversations.filter(c => c.unread).map(c => ({conversation_id: c.conversation_id, unread: c.unread, muted: c.muted}))};
}

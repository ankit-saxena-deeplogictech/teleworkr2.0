/**
 * Tests team chat (chat.js): DM idempotency, groups and channels, membership
 * gating on every read and write, the no-admin-read rule, mentions and the
 * notification they raise, mute, edit/delete, unread watermarks and group moderation.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests chat
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const chat = require(`${TELEWORKR_CONSTANTS.LIBDIR}/chat.js`);
const capabilities = require(`${TELEWORKR_CONSTANTS.LIBDIR}/capabilities.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Chat test failed: ${label} ${detail||""}`);}
}
const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 100)}`, true);}
}

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "chat")) {
        LOG.console("Skipping chat test case, not called.\n"); return true;
    }
    LOG.console("\nTeam chat\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testCapabilities(w);
        await _testDirectMessages(w);
        await _testGroups(w);
        await _testChannels(w);
        await _testMentionsAndMute(w);
        await _testEditDeleteAndUnread(w);
        await _testLiveEdits(w);
        await _testLiveDeletion(w);
        await _testNoOutsideReads(w);
        await _testGroupModeration(w);
        await _testTeamMessages(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  chat tests threw: ${err}\n`); LOG.error(`Chat tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
        LOG.console(`\nChat tests: ${passed} passed, ${failed} failed.\n`);
        return failed == 0;
    }
}

async function _testCapabilities(w) {
    LOG.console("\n who may chat\n");
    _check("every role but guest holds chat.use", ["employee", "lead", "hr", "admin"].every(role =>
        capabilities.BUILTIN_ROLES[role].capabilities.some(([c]) => c == "chat.use")) &&
        !capabilities.BUILTIN_ROLES.guest.capabilities.some(([c]) => c == "chat.use"));
    _check("only lead, hr and admin may create channels", ["lead", "hr", "admin"].every(role =>
        capabilities.BUILTIN_ROLES[role].capabilities.some(([c]) => c == "chat.channel.create")) &&
        !capabilities.BUILTIN_ROLES.employee.capabilities.some(([c]) => c == "chat.channel.create"));
    await _checkThrows("a guest cannot list conversations", _ => chat.conversationsAsync(w.org_id, w.gina));
    await _checkThrows("an employee cannot create a channel", _ =>
        chat.createChannelAsync({org_id: w.org_id, actor_person_id: w.bob, title: "nope"}));
}

async function _testDirectMessages(w) {
    LOG.console("\n direct messages\n");
    const first = await chat.openDmAsync({org_id: w.org_id, actor_person_id: w.alice, other_person_id: w.bob});
    const again = await chat.openDmAsync({org_id: w.org_id, actor_person_id: w.bob, other_person_id: w.alice});
    _check("opening the same DM from either side returns one conversation",
        first.created && !again.created && first.conversation.conversation_id == again.conversation.conversation_id);
    w.dm = first.conversation.conversation_id;
    await _checkThrows("you can't DM yourself", _ => chat.openDmAsync({org_id: w.org_id, actor_person_id: w.alice, other_person_id: w.alice}));
    await _checkThrows("you can't DM someone outside the org", _ =>
        chat.openDmAsync({org_id: w.org_id, actor_person_id: w.alice, other_person_id: "nobody"}));

    await chat.sendAsync({org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.dm, body: "  hello bob  "});
    const bobList = await chat.conversationsAsync(w.org_id, w.bob);
    const asBob = bobList.conversations.find(c => c.conversation_id == w.dm);
    _check("the DM is titled by the other person", asBob.title == "alice", asBob.title);
    _check("bob has one unread message and a trimmed preview", asBob.unread == 1 && asBob.last_message.preview == "hello bob", JSON.stringify(asBob));
    const aliceList = await chat.conversationsAsync(w.org_id, w.alice);
    _check("the sender's own message is never unread for the sender", aliceList.conversations.find(c => c.conversation_id == w.dm).unread == 0);
    await _checkThrows("an empty message is refused", _ => chat.sendAsync({org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.dm, body: "   "}));
    await _checkThrows("an over-long message is refused", _ =>
        chat.sendAsync({org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.dm, body: "x".repeat(4001)}));
    await _checkThrows("a DM can't be left", _ => chat.leaveAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm}));
}

async function _testGroups(w) {
    LOG.console("\n groups\n");
    await _checkThrows("a group needs at least two other people", _ =>
        chat.createGroupAsync({org_id: w.org_id, actor_person_id: w.alice, title: "tiny", member_person_ids: [w.bob]}));
    await _checkThrows("a group needs a name", _ =>
        chat.createGroupAsync({org_id: w.org_id, actor_person_id: w.alice, title: " ", member_person_ids: [w.bob, w.carol]}));
    const group = (await chat.createGroupAsync({org_id: w.org_id, actor_person_id: w.alice, title: "Launch crew",
        member_person_ids: [w.bob, w.carol]})).conversation;
    w.group = group.conversation_id;
    const carolList = await chat.conversationsAsync(w.org_id, w.carol);
    _check("members see the group", carolList.conversations.some(c => c.conversation_id == w.group && c.kind == "group"));

    await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.group, body: "kickoff at 10"});
    const dana = w.dana;
    await _checkThrows("a non-member can't add people", _ =>
        chat.addMembersAsync({org_id: w.org_id, actor_person_id: dana, conversation_id: w.group, person_ids: [dana]}));
    const added = await chat.addMembersAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.group, person_ids: [dana]});
    _check("a member can add someone", added.added.length == 1);
    const history = await chat.messagesAsync({org_id: w.org_id, actor_person_id: dana, conversation_id: w.group});
    _check("a new member's read position starts at the latest message, so old messages aren't unread",
        (await chat.conversationsAsync(w.org_id, dana)).conversations.find(c => c.conversation_id == w.group).unread == 0);
    _check("a new member can read the history", history.messages.length == 1);
    await chat.leaveAsync({org_id: w.org_id, actor_person_id: dana, conversation_id: w.group});
    await _checkThrows("after leaving, the history is closed", _ =>
        chat.messagesAsync({org_id: w.org_id, actor_person_id: dana, conversation_id: w.group}));
}

async function _testChannels(w) {
    LOG.console("\n channels\n");
    const made = (await chat.createChannelAsync({org_id: w.org_id, actor_person_id: w.carol, title: "#general"})).conversation;
    w.channel = made.conversation_id;
    _check("the leading # is dropped from the channel name", made.title == "general", made.title);
    await _checkThrows("a channel name is unique, ignoring case", _ =>
        chat.createChannelAsync({org_id: w.org_id, actor_person_id: w.carol, title: "General"}));
    const listed = await chat.channelsAsync(w.org_id, w.bob);
    const row = listed.channels.find(c => c.conversation_id == w.channel);
    _check("a channel shows in the directory before you join, flagged as not-a-member", row && row.is_member === false && row.member_count == 1);
    await _checkThrows("reading a channel needs joining first", _ =>
        chat.messagesAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel}));
    _check("joining works", (await chat.joinChannelAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel})) == "joined");
    _check("joining twice is harmless", (await chat.joinChannelAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel})) == "already_member");
    await _checkThrows("a group can't be joined, only invited into", _ =>
        chat.joinChannelAsync({org_id: w.org_id, actor_person_id: w.dana, conversation_id: w.group}));
}

async function _testMentionsAndMute(w) {
    LOG.console("\n mentions and mute\n");
    const count = async person => (await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS n FROM notification WHERE org_id=? AND recipient_person_id=? AND category='comment_mention'", [w.org_id, person]))[0].n;

    const before = await count(w.bob);
    const sent = await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.channel, body: "hey @Bob, look at this"});
    _check("@Name resolves to the member's id", JSON.stringify(sent.message.mentions) == JSON.stringify([w.bob]), JSON.stringify(sent.message.mentions));
    _check("a mention raises one comment_mention notification", await count(w.bob) == before + 1);
    const notif = (await dblayer.getQueryOrThrow(
        "SELECT payload FROM notification WHERE org_id=? AND recipient_person_id=? AND category='comment_mention' ORDER BY raised_at DESC, rowid DESC LIMIT 1", [w.org_id, w.bob]))[0];
    _check("the notification names the conversation and sender but never the message text",
        !notif.payload.includes("look at this") && notif.payload.includes("carol"), notif.payload);

    const aliceBefore = await count(w.alice);
    const notMember = await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.channel, body: "cc @Alice"});
    _check("mentioning someone who isn't in the conversation resolves to nobody and notifies nobody",
        notMember.message.mentions.length == 0 && await count(w.alice) == aliceBefore);
    const prefix = await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.channel, body: "@Bobby is not bob"});
    _check("a longer word starting with a name is not a mention", prefix.message.mentions.length == 0);
    const self = await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.channel, body: "note to @carol"});
    _check("mentioning yourself doesn't notify you", await count(w.carol) == 0 && self.message.mentions.includes(w.carol));

    await chat.muteAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel, until: "forever"});
    const mutedBefore = await count(w.bob);
    await chat.sendAsync({org_id: w.org_id, actor_person_id: w.carol, conversation_id: w.channel, body: "again @Bob"});
    _check("a muted conversation stores the mention but doesn't notify", await count(w.bob) == mutedBefore);
    const summary = await chat.unreadSummaryAsync(w.org_id, w.bob);
    _check("muted unread is counted apart from the badge number", summary.muted_unread > 0 &&
        !summary.by_conversation.find(c => c.conversation_id == w.channel && !c.muted));
    await chat.muteAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel, until: null});
    _check("unmuting restores it", (await chat.conversationsAsync(w.org_id, w.bob)).conversations.find(c => c.conversation_id == w.channel).muted === false);
    await _checkThrows("a mute time in the past is refused", _ =>
        chat.muteAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.channel, until: 5}));
}

async function _testEditDeleteAndUnread(w) {
    LOG.console("\n edit, delete and the read watermark\n");
    const sent = await chat.sendAsync({org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.dm, body: "typo hre"});
    const id = sent.message.message_id;
    await _checkThrows("bob can't edit alice's message", _ => chat.editAsync({org_id: w.org_id, actor_person_id: w.bob, message_id: id, body: "x"}));
    await _checkThrows("bob can't delete alice's message", _ => chat.deleteAsync({org_id: w.org_id, actor_person_id: w.bob, message_id: id}));
    await chat.editAsync({org_id: w.org_id, actor_person_id: w.alice, message_id: id, body: "typo here"});
    let msgs = (await chat.messagesAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm})).messages;
    const edited = msgs.find(m => m.message_id == id);
    _check("an edit changes the text and is flagged edited", edited.body == "typo here" && edited.edited);

    const unreadBefore = (await chat.conversationsAsync(w.org_id, w.bob)).conversations.find(c => c.conversation_id == w.dm).unread;
    _check("bob has unread messages from alice", unreadBefore >= 2, String(unreadBefore));
    await chat.markReadAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm});
    _check("marking read clears the unread count", (await chat.conversationsAsync(w.org_id, w.bob)).conversations.find(c => c.conversation_id == w.dm).unread == 0);
    const wm = await chat.markReadAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm, seq: 1});
    _check("the watermark never moves backward", wm.last_read_seq >= 2, JSON.stringify(wm));

    await chat.deleteAsync({org_id: w.org_id, actor_person_id: w.alice, message_id: id});
    msgs = (await chat.messagesAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm})).messages;
    const gone = msgs.find(m => m.message_id == id);
    _check("a deleted message stays as a tombstone with no body", gone.deleted && gone.body === null);
    await _checkThrows("a deleted message can't be edited", _ => chat.editAsync({org_id: w.org_id, actor_person_id: w.alice, message_id: id, body: "back"}));

    const after = await chat.messagesAsync({org_id: w.org_id, actor_person_id: w.bob, conversation_id: w.dm, after_seq: 1});
    _check("polling after a seq returns only newer messages, in order", after.messages.length >= 1 &&
        after.messages.every((m, i) => m.seq > 1 && (i == 0 || m.seq > after.messages[i-1].seq)));
}

async function _testLiveEdits(w) {
    const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/chat.js`);
    const owner = {org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.group};
    const send = async body => (await chat.sendAsync({...owner, body})).message;
    const edit = (message, body) => chat.editAsync({...owner, message_id: message.message_id, body});
    const older = await send("search result"), gap = await send("outside view"), newest = await send("draft");
    const poll = extra => api.doService({op: "messages", org: w.org_id, id: `bob.${w.stamp}@example.invalid`,
        conversation_id: w.group, after_seq: String(newest.seq), visible_from_seq: String(newest.seq), ...extra});
    const initial = await poll();
    await edit(newest, "first edit");
    await edit(newest, "final @bob");
    const update = await poll(), [changed] = update.edited_messages;
    _check("an idle poll replaces only the edited row with its latest text and mentions",
        update.result && !update.messages.length && update.edited_messages.length == 1 && changed.edited &&
        changed.message_id == newest.message_id && changed.body == "final @bob" && changed.mentions_me && !changed.is_mine);
    _check("edits leave the sequence and read cursor unchanged",
        update.latest_seq == initial.latest_seq && update.last_read_seq == initial.last_read_seq);
    const own = await poll({id: `alice.${w.stamp}@example.invalid`});
    _check("the sender receives the same correction with their own flags", own.edited_messages[0].is_mine &&
        !own.edited_messages[0].mentions_me && own.edited_messages[0].body == changed.body);
    await edit(older, "corrected result");
    await edit(gap, "unrelated correction");
    const next = await send("new message");
    const mixed = await poll({older_seq: older.seq});
    _check("a new send and a deep-linked edit coexist without the hidden history in between",
        mixed.messages.length == 1 && mixed.messages[0].seq == next.seq && mixed.edited_messages.length == 2 &&
        mixed.edited_messages[0].seq == older.seq && mixed.edited_messages[1].seq == newest.seq);
    _check("invalid older ranges are refused", !(await poll({older_seq: next.seq})).result);
    await chat.deleteAsync({...owner, message_id: older.message_id});
    const removed = await poll({older_seq: older.seq});
    _check("deleting an edited deep link suppresses its old text", removed.deleted_seqs.includes(older.seq) &&
        !removed.edited_messages.some(m => m.message_id == older.message_id));
}

async function _testLiveDeletion(w) {
    LOG.console("\n deletions during a live conversation\n");
    const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/chat.js`);
    const poll = options => api.doService({op: "messages", org: w.org_id, id: `bob.${w.stamp}@example.invalid`,
        conversation_id: w.group, ...options});
    const owner = {org_id: w.org_id, actor_person_id: w.alice, conversation_id: w.group};
    const list = async () => (await chat.conversationsAsync(w.org_id, w.bob)).conversations.find(c => c.conversation_id == w.group);
    const previous = await list();
    const {message} = await chat.sendAsync({...owner, body: "hello @bob"});
    const from = {after_seq: String(message.seq), visible_from_seq: String(message.seq)};
    _check("a live message is counted before deletion", (await list()).unread == previous.unread + 1);
    await chat.deleteAsync({...owner, message_id: message.message_id});
    const updated = await list();
    _check("delete restores the previous preview and unread count",
        updated.last_message.preview == previous.last_message.preview && updated.unread == previous.unread);
    const delta = await poll(from);
    _check("an idle poll learns of an already displayed deletion without a new send",
        delta.result && !delta.messages.length && delta.deleted_seqs.length == 1 && delta.deleted_seqs[0] == message.seq);
    const page = await poll({live_only: "true", limit: "1"});
    _check("history filters before paging and still reports the highest sequence",
        page.latest_seq == message.seq && page.messages.length == 1 && page.messages[0].body == previous.last_message.preview);
    const gap = await poll({after_seq: String(message.seq - 1), live_only: "true"});
    _check("a poll can advance over deleted rows without retaining mentions", gap.messages.length == 1 &&
        gap.messages[0].deleted && gap.messages[0].body === null && !gap.messages[0].mentions.length && !gap.messages[0].mentions_me);
    _check("malformed poll ranges are rejected", (await poll({...from, visible_from_seq: "-1"})).result === false);
    _check("a former member cannot poll for deleted messages", (await poll({...from, id: `dana.${w.stamp}@example.invalid`})).result === false);

    const next = (await chat.sendAsync({...owner, body: "follow-up"})).message;
    const combined = await poll(from);
    _check("one poll reports both a new message and an older deletion", combined.messages[0].seq == next.seq &&
        combined.deleted_seqs.length == 1 && combined.deleted_seqs[0] == message.seq);
    const outside = await poll({after_seq: next.seq, visible_from_seq: next.seq});
    _check("deletions outside the visible range are excluded", !outside.deleted_seqs.length);
    const target = {...owner, message_id: next.message_id};
    const [, deletion] = await Promise.allSettled([chat.editAsync({...target, body: "edit @bob"}), chat.deleteAsync(target)]);
    const row = (await dblayer.getQueryOrThrow("SELECT * FROM chat_message WHERE message_id=?", [next.message_id]))[0];
    _check("a racing edit cannot repopulate the deleted row",
        deletion.status == "fulfilled" && row.deleted_at && row.body === "" && row.mentions == "[]");
}

async function _testNoOutsideReads(w) {
    LOG.console("\n content is for members only\n");
    for (const [who, label] of [[w.dana, "a non-member employee"], [w.admin, "an admin"], [w.hrp, "HR"]]) {
        await _checkThrows(`${label} can't read someone else's DM`, _ =>
            chat.messagesAsync({org_id: w.org_id, actor_person_id: who, conversation_id: w.dm}));
        await _checkThrows(`${label} can't send into someone else's DM`, _ =>
            chat.sendAsync({org_id: w.org_id, actor_person_id: who, conversation_id: w.dm, body: "hi"}));
    }
    _check("an admin's conversation list holds none of others' DMs",
        !(await chat.conversationsAsync(w.org_id, w.admin)).conversations.some(c => c.conversation_id == w.dm));
    const decision = await permissions.checkAsync({org_id: w.org_id, actor_person_id: w.admin,
        capability: "message.read_content", subject_person_id: w.alice});
    _check("message.read_content is still ceiling-refused for the admin", !decision.allowed && decision.outcome == permissions.OUTCOMES.CEILING, decision.outcome);
}

async function _testGroupModeration(w) {
    LOG.console("\n group moderation\n");
    const org_id = w.org_id, group = {org_id, conversation_id: w.group};
    const admin = {org_id, actor_person_id: w.admin};
    const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/chat.js`);
    const summary = async (person, id) => (await chat.conversationsAsync(org_id, person)).conversations.find(c => c.conversation_id == id);
    const body = "private message for moderation";
    const {message} = await chat.sendAsync({...group, actor_person_id: w.bob, body});
    const target = {...admin, message_id: message.message_id};
    const remove = () => api.doService({op: "delete", org: org_id, id: `admin.${w.stamp}@example.invalid`, message_id: message.message_id});
    const events = () => dblayer.getQueryOrThrow(
        "SELECT * FROM audit_event WHERE org_id=? AND object_type='chat_message' AND object_ref=? AND action='chat_message.deleted'",
        [org_id, message.message_id]);

    _check("an admin outside the group cannot moderate a guessed message id", !(await summary(w.admin, w.group)) &&
        (await remove()).result === false);
    await chat.addMembersAsync({...group, actor_person_id: w.alice, person_ids: [w.admin]});
    _check("only the admin member sees the group moderation action", (await summary(w.admin, w.group)).can_moderate === true &&
        !(await summary(w.alice, w.group)).can_moderate && !(await summary(w.carol, w.group)).can_moderate);
    await _checkThrows("the group owner cannot moderate another member's message", _ =>
        chat.deleteAsync({...target, actor_person_id: w.alice}));
    await _checkThrows("an admin cannot edit someone else's message", _ => chat.editAsync({...target, body: "replacement"}));
    const grant = {org_id, capability: "capability.grant", scope_type: "org", granted_by: w.admin};
    await permissions.grantAsync({...grant, person_id: w.carol, reason: "Expired coverage", valid_from: "2025-01-01", valid_to: "2025-02-01"});
    await _checkThrows("an expired grant cannot moderate the group", _ => chat.deleteAsync({...target, actor_person_id: w.carol}));
    const deny = await permissions.grantAsync({...grant, person_id: w.admin, effect: "deny"});
    _check("an explicit deny overrides the admin role on list and delete", !(await summary(w.admin, w.group)).can_moderate &&
        (await remove()).result === false);
    await permissions.revokeAsync(deny.grant_id);
    _check("refusals leave the content intact and produce no deletion audit", !(await events()).length &&
        (await summary(w.bob, w.group)).last_message.preview == body);

    const dm = (await chat.openDmAsync({...admin, other_person_id: w.bob})).conversation.conversation_id;
    await chat.joinChannelAsync({...admin, conversation_id: w.channel});
    for (const [kind, conversation_id] of [["direct message", dm], ["channel", w.channel]]) {
        const sent = await chat.sendAsync({org_id, actor_person_id: w.bob, conversation_id, body: "ordinary message"});
        _check(`no moderation control in a ${kind}`, !(await summary(w.admin, conversation_id)).can_moderate);
        await _checkThrows(`an admin member cannot moderate a ${kind}`, _ => chat.deleteAsync({...admin, message_id: sent.message.message_id}));
    }

    _check("an admin member can delete another member's group message", Boolean((await remove()).result));
    for (const actor_person_id of [w.bob, w.alice, w.admin]) {
        const poll = await chat.messagesAsync({...group, actor_person_id, visible_from_seq: message.seq, after_seq: message.seq});
        _check("a group participant receives the removal on their next poll", poll.deleted_seqs.includes(message.seq));
    }
    await remove();
    const log = await events();
    _check("moderation is audited once with actor and sender but no message text", log.length == 1 &&
        log[0].actor_person_id == w.admin && log[0].subject_person_id == w.bob && !JSON.stringify(log[0]).includes(body));
    const own = (await chat.sendAsync({...group, actor_person_id: w.bob, body: "after departure"})).message;
    await chat.leaveAsync({...admin, conversation_id: w.group});
    await _checkThrows("leaving the group removes moderation access", _ => chat.deleteAsync({...admin, message_id: own.message_id}));
    _check("a member can still delete their own group message",
        await chat.deleteAsync({org_id, actor_person_id: w.bob, message_id: own.message_id}) == "deleted");
}

async function _testTeamMessages(w) {
    const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/chatpost.js`);
    const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
    const {org_id, bob, alice} = w;
    const send = args => api.doService({org: org_id, id: `alice.${w.stamp}@example.invalid`,
        actor_person_id: w.admin, op: "queue_morning", other_person_id: bob, body: "Morning update", event_id: "morning", ...args});
    const messages = async () => (await chat.messagesAsync({org_id, actor_person_id: bob, conversation_id: w.dm})).messages;
    _check("undeclared hours are not guessed", !(await send()).result);
    _check("a guest cannot receive a proposal", !(await send({op: "propose_hours", other_person_id: w.gina,
        from: "09:00", to: "11:00"})).result);
    _check("an outsider cannot be selected", !(await send({other_person_id: "outside"})).result);
    _check("a malformed time cannot be proposed", !(await send({op: "propose_hours", from: "24:00", to: "10:00"})).result);
    const proposal = {op: "propose_hours", from: "09:00", to: "11:00", event_id: "proposal"};
    _check("a proposal can be retried", (await send(proposal)).result && (await send(proposal)).result);
    _check("one proposal, from the authenticated account", (await messages()).filter(m =>
        m.sender_person_id == alice && m.body == "Proposed core hours · 09:00–11:00 UTC").length == 1);
    await windows.setWindowAsync({org_id, person_id: bob, timezone: "UTC", start_minute: 540, end_minute: 1020,
        days: [1,2,3,4,5,6,7], valid_from: "2026-01-01"});
    const first = await send();
    _check("the next morning is in the future", first.result && first.deliver_at > Date.now()/1000);
    _check("retries reuse the same delivery", (await send()).deliver_at == first.deliver_at && !(await send({body: "changed"})).result);
    const count = async () => (await messages()).filter(m => m.body == "Morning update").length;
    _check("no message is visible before the shift", !await count());
    // Approved leave after queueing defers the send. A second approved morning
    // absence means delivery waits until the second half of the next shift.
    for (const [day, duration] of [[0, "full"], [1, "am"]]) {
        const date = new Date((first.deliver_at + day*86400)*1000).toISOString().slice(0,10);
        await dblayer.runCmdOrThrow(`INSERT INTO leave_request (leave_request_id, org_id, person_id, leave_type,
            from_date, to_date, days_requested, status, evaluation, created_at) VALUES (?,?,?,'PL',?,?,1,'approved',?,?)`,
            [`morning-${org_id}-${day}`, org_id, bob, date, date, JSON.stringify({duration}), first.deliver_at-1]);
    }
    const original = Date.now;
    try {
        let now = first.deliver_at;
        Date.now = () => now*1000;
        const due = now + 86400 + 4*3600;
        _check("new leave defers sending to the next available half shift", !await count() && (await send()).deliver_at == due);
        now = due;
        await Promise.all([chat.unreadSummaryAsync(org_id, bob), chat.conversationsAsync(org_id, alice)]);
        _check("concurrent reads and a lost response deliver exactly once", (await send()).result && await count() == 1);
        const later = await send({event_id: "revoked"});
        await permissions.grantAsync({org_id, person_id: alice, capability: "chat.use", scope_type: "org",
            effect: "deny", granted_by: w.admin});
        now = later.deliver_at;
        _check("a revoked sender cannot deliver", later.result && await count() == 1 && !(await send({event_id: "new"})).result);
        _check("delivery and refusal both clear private queue text",
            !(await dblayer.getQueryOrThrow("SELECT 1 FROM chat_delivery WHERE org_id=? AND body IS NOT NULL", [org_id])).length);
    } finally {Date.now = original;}
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Chat test ${stamp}`, home_jurisdiction: "IN"});
    const roleOf = {alice: "employee", bob: "employee", carol: "lead", dana: "employee", admin: "admin", hrp: "hr", gina: "guest"};
    const people = {};
    for (const who of Object.keys(roleOf))
        people[who] = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "IN", contract_type: "employee",
        valid_from: "2026-01-01", source: "manual"});
    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    for (const [who, role] of Object.entries(roleOf)) await permissions.assignRoleAsync(org.org_id, people[who].person_id, role, from);
    return {org_id: org.org_id, stamp, ...Object.fromEntries(Object.entries(people).map(([name, p]) => [name, p.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["chat_delivery", "working_window", "leave_request", "chat_message", "chat_member", "chat_conversation", "notification", "audit_event",
        "capability_grant", "role_capability", "role", "employment"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "bob", "carol", "dana", "admin", "hrp", "gina"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}

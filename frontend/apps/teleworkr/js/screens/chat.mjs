/**
 * Team chat — direct messages, groups and channels.
 *
 * The page skeleton is drawn once; polling then updates only the conversation
 * list and the message list, so a half-typed message is never clobbered. The
 * open thread is polled every few seconds and the list a little less often;
 * both stop the moment the screen leaves the DOM or the tab is hidden.
 *
 * Conversation content is visible to its members only — there is no admin or
 * HR view, and the screen says nothing that implies one. Text and emoji only:
 * attachments need a file store this product does not have yet.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {userZone, localDate} from "../timezone.mjs";
import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {revealResult} from "./findresult.mjs";

const API = "chat", API_CALENDAR = "calendar";
const THREAD_POLL_MS = 3000, LIST_POLL_MS = 12000;
const EMOJI = ["👍", "🙏", "😀", "😂", "😍", "🎉", "👀", "✅", "❌", "🔥", "💡", "❤️", "😅", "🤔", "👏", "🚀"];

const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _today = _ => localDate();
/** The server JSON-parses every GET value ("42" -> 42, "true" -> true, "null" -> null), so free text is sent
 *  JSON-encoded and arrives as exactly the string typed. */
const _text = value => JSON.stringify(String(value ?? ""));
const _time = ts => new Date(ts*1000).toLocaleTimeString(uiLanguage, {timeZone: userZone(), hour: "2-digit", minute: "2-digit"});
const _dayLabel = ts => new Date(ts*1000).toLocaleDateString(uiLanguage, {timeZone: userZone(), weekday: "short", day: "numeric", month: "short"});
const _initial = name => (name||"?").trim()[0]?.toUpperCase() || "?";

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root, item) {
    _stop();
    const shell = (await import("../shell.mjs")).shell;
    const caps = shell.projection?.capabilities || [];
    state = {root, shell, myId: shell.projection?.person?.person_id, canCreateChannel: caps.includes("chat.channel.create"),
        roster: [], conversations: [], activeId: null, messages: [], latestSeq: 0, newOpen: false, newKind: "dm",
        channels: null, editingId: null, emojiOpen: false, suggest: [], listRequest: 0, listTick: 0, busy: false, timer: null};

    root.innerHTML = `<div class="page ch">
        <div class="ch-body" id="ch-body">
            <div class="ch-list">
                <div class="ch-list-head"><h2 class="disp" style="font-size:15px">${trUI("Team chat")}</h2>
                    <button class="btn pri push" data-ch="new">${trUI("+ New")}</button></div>
                <div id="ch-new-host"></div>
                <div class="ch-list-scroll" id="ch-list-scroll">${states.loading({rows: 4})}</div>
            </div>
            <div class="ch-thread" id="ch-thread"></div>
        </div></div>`;
    root.querySelector("[data-ch=\"new\"]").addEventListener("click", _ => {
        state.newOpen = !state.newOpen; _renderNew();});

    const current = state;
    current.view = root.querySelector("#ch-body");
    current.roster = (await _call(API_CALENDAR, "roster", {date: _today()}))?.roster || [];
    if (!current.view.isConnected) return;
    await _loadConversations();
    if (!current.view.isConnected) return;
    _renderThreadShell();
    state.timer = setInterval(_tick, THREAD_POLL_MS);
    if (item?.type == "message") {
        if (state.conversations.some(c => c.conversation_id == item.conversation_id))
            await _open(item.conversation_id, item);
        else states.toast({message: trUI("This conversation is no longer available.")});
    }
}

function _stop() {if (state?.timer) clearInterval(state.timer); if (state) state.timer = null;}

async function _tick() {
    if (!state?.view?.isConnected) {_stop(); return;}
    if (document.hidden || state.busy) return;
    const current = state;
    current.busy = true;
    try {
        if (state.activeId) await _pollThread();
        if (!current.view.isConnected) return;
        state.listTick += THREAD_POLL_MS;
        if (state.listTick >= LIST_POLL_MS) {state.listTick = 0; await _loadConversations(true);}
    } finally {current.busy = false;}
}

const _nameOf = id => state.roster.find(p => p.person_id == id)?.display_name || trUI("Former colleague");

// ---------------------------------------------------------------------------
// conversation list
// ---------------------------------------------------------------------------

async function _loadConversations(silent) {
    const current = state, request = ++current.listRequest;
    const response = await _call(API, "conversations", {}, silent);
    if (!current.view.isConnected || request != current.listRequest) return;
    if (!response) {
        if (!silent) state.root.querySelector("#ch-list-scroll").innerHTML = states.error({title: trUI("Couldn't load your conversations"),
            what: trUI("The chat service did not respond."), safe: trUI("Nothing was changed."), reference: `F6-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        return;
    }
    state.conversations = response.conversations;
    _renderList();
}

function _renderList() {
    const host = state.root.querySelector("#ch-list-scroll");
    const section = (label, kind) => {
        const rows = state.conversations.filter(c => c.kind == kind);
        if (!rows.length) return "";
        return `<div class="ch-group-label">${label}</div>${rows.map(c => `
            <button class="ch-conv${c.conversation_id == state.activeId ? " on" : ""}${c.unread ? " unread" : ""}" data-conv="${states.esc(c.conversation_id)}">
                ${c.kind == "dm" ? `<span class="av">${states.esc(_initial(c.title))}</span>` : `<span class="ch-hash">${c.kind == "channel" ? "#" : "◎"}</span>`}
                <span class="ch-meta"><span class="ch-name">${states.esc(c.title || "")}</span>
                    <span class="ch-prev">${c.last_message ? states.esc((c.last_message.sender_person_id == state.myId ? trUI("You: ") : "") + c.last_message.preview) : trUI("No messages yet")}</span></span>
                ${c.unread ? `<span class="ch-unread${c.muted ? " muted" : ""}">${c.unread > 99 ? "99+" : c.unread}</span>` : ""}
            </button>`).join("")}`;
    };
    const html = section(trUI("Channels"), "channel") + section(trUI("Groups"), "group") + section(trUI("Direct messages"), "dm");
    host.innerHTML = html || `<div class="tr-empty" style="padding:18px">${trUI("No conversations yet. Start one with")} <b>${trUI("+ New")}</b>.</div>`;
    for (const button of host.querySelectorAll("[data-conv]")) button.addEventListener("click", _ => _open(button.getAttribute("data-conv")));
}

// ---------------------------------------------------------------------------
// new conversation / browse channels
// ---------------------------------------------------------------------------

function _renderNew() {
    const host = state.root.querySelector("#ch-new-host");
    if (!state.newOpen) {host.innerHTML = ""; return;}
    const others = state.roster.filter(p => p.person_id != state.myId);
    const tab = (id, label) => `<button class="tr-tab${state.newKind == id ? " on" : ""}" data-nk="${id}">${label}</button>`;
    const people = checkbox => others.map(p => `<label><input type="${checkbox ? "checkbox" : "radio"}" name="ch-pick" value="${states.esc(p.person_id)}"> ${states.esc(p.display_name)}</label>`).join("");
    let body = "";
    if (state.newKind == "dm") body = `<div class="ch-pick">${people(false)}</div><button class="btn pri" data-go="dm">${trUI("Message")}</button>`;
    else if (state.newKind == "group") body = `<label class="tw-field">${trUI("Group name")}<input aria-required="true" class="inp" id="ch-new-title" maxlength="80"></label>
        <div class="ch-pick">${people(true)}</div><button class="btn pri" data-go="group">${trUI("Create group")}</button>`;
    else if (state.newKind == "channel") body = state.canCreateChannel ?
        `<label class="tw-field">${trUI("Channel name")}<input aria-required="true" class="inp" id="ch-new-title" placeholder="${trUI("channel-name")}" maxlength="80"></label>
         <button class="btn pri" data-go="channel">${trUI("Create channel")}</button>` :
        `<div class="sm t3">${trUI("Creating channels is for team leads, HR and admins. You can still join any channel from")} <b>${trUI("Browse")}</b>.</div>`;
    else body = state.channels === null ? states.loading({rows: 2}) : (state.channels.length ? state.channels.map(c => `
        <div class="tr-track-row"><span class="ch-hash">#</span><span class="grow"><b>${states.esc(c.title)}</b>
            <br><span class="sm t3">${trUI`${c.member_count} member${englishSuffix(c.member_count)}`}</span></span>
            <button class="btn" data-join="${states.esc(c.conversation_id)}">${c.is_member ? trUI("Open") : trUI("Join")}</button></div>`).join("") :
        `<div class="sm t3">${trUI("No channels yet.")}</div>`);

    host.innerHTML = `<div class="ch-new" style="margin:8px"><div class="tr-tabs">${tab("dm", trUI("Direct"))}${tab("group", trUI("Group"))}${tab("channel", trUI("Channel"))}${tab("browse", trUI("Browse"))}</div>${body}</div>`;
    for (const button of host.querySelectorAll("[data-nk]")) button.addEventListener("click", async _ => {
        state.newKind = button.getAttribute("data-nk");
        if (state.newKind == "browse") {state.channels = null; _renderNew(); state.channels = (await _call(API, "channels"))?.channels || [];}
        _renderNew();
    });
    host.querySelector("[data-go=\"dm\"]")?.addEventListener("click", async _ => {
        const picked = host.querySelector("input[name=\"ch-pick\"]:checked")?.value;
        if (!picked) {states.toast({message: trUI("Pick someone to message.")}); return;}
        const response = await _call(API, "open_dm", {other_person_id: picked});
        if (response) {await _afterCreate(response.conversation.conversation_id);}
    });
    host.querySelector("[data-go=\"group\"]")?.addEventListener("click", async _ => {
        const ids = [...host.querySelectorAll("input[name=\"ch-pick\"]:checked")].map(i => i.value);
        const response = await _call(API, "create_group", {title: _text(host.querySelector("#ch-new-title").value), member_person_ids: JSON.stringify(ids)});
        if (response) await _afterCreate(response.conversation.conversation_id);
    });
    host.querySelector("[data-go=\"channel\"]")?.addEventListener("click", async _ => {
        const response = await _call(API, "create_channel", {title: _text(host.querySelector("#ch-new-title").value)});
        if (response) await _afterCreate(response.conversation.conversation_id);
    });
    for (const button of host.querySelectorAll("[data-join]")) button.addEventListener("click", async _ => {
        const id = button.getAttribute("data-join");
        if (await _call(API, "join", {conversation_id: id})) await _afterCreate(id);
    });
}

async function _afterCreate(conversation_id) {
    state.newOpen = false; _renderNew();
    await _loadConversations(true);
    await _open(conversation_id);
}

// ---------------------------------------------------------------------------
// thread
// ---------------------------------------------------------------------------

function _renderThreadShell() {
    const host = state.root.querySelector("#ch-thread");
    const conversation = state.conversations.find(c => c.conversation_id == state.activeId);
    state.root.querySelector("#ch-body").classList.toggle("thread-open", Boolean(conversation));
    if (!conversation) {
        host.innerHTML = `<div class="ch-empty-thread">${trUI("Pick a conversation, or start a new one.")}<br>${trUI("Messages are visible only to the people in them.")}</div>`;
        return;
    }
    host.innerHTML = `
        <div class="ch-thread-head">
            <button class="btn" data-ch="back" style="display:none" id="ch-back">‹</button>
            <h2 class="disp">${conversation.kind == "channel" ? "# " : ""}${states.esc(conversation.title || "")}</h2>
            <span class="chip">${conversation.kind == "dm" ? trUI("Direct message") : states.esc(statusLabel(conversation.kind))}</span>
            <span class="push"></span>
            <button class="btn" data-ch="mute">${conversation.muted ? trUI("Unmute") : trUI("Mute")}</button>
            ${conversation.kind != "dm" ? `<button class="btn" data-ch="leave">${trUI("Leave")}</button>` : ""}
        </div>
        <div class="ch-msgs" id="ch-msgs"></div>
        <div class="ch-composer">
            <div id="ch-pop"></div>
            <div class="ch-composer-row">
                <label class="tw-field grow">${trUI("Message")}<textarea aria-required="true" class="inp" id="ch-input" rows="1" placeholder="${trUI`Message ${states.esc(conversation.kind == "channel" ? "#" + conversation.title : conversation.title || "")} — @ to mention`}"></textarea></label>
                <button class="btn" data-ch="emoji" title="${trUI("Emoji")}">☺</button>
                <button class="btn pri" data-ch="send">${trUI("Send")}</button>
            </div>
        </div>`;
    const input = host.querySelector("#ch-input");
    host.querySelector("[data-ch=\"send\"]").addEventListener("click", _ => _send());
    input.addEventListener("keydown", event => {
        if (event.key == "Enter" && !event.shiftKey) {event.preventDefault(); _send();}
    });
    input.addEventListener("input", _ => _updateSuggest(input));
    host.querySelector("[data-ch=\"emoji\"]").addEventListener("click", _ => {state.emojiOpen = !state.emojiOpen; _renderPop(input);});
    host.querySelector("[data-ch=\"mute\"]").addEventListener("click", async _ => {
        const muted = conversation.muted;
        if (await _call(API, "mute", {conversation_id: conversation.conversation_id, until: muted ? "null" : "forever"}))
            {await _loadConversations(true); _renderThreadShell(); _renderMessages();}
    });
    host.querySelector("[data-ch=\"leave\"]")?.addEventListener("click", async _ => {
        if (await _call(API, "leave", {conversation_id: conversation.conversation_id})) {
            state.activeId = null; await _loadConversations(true); _renderThreadShell();}
    });
    const back = host.querySelector("#ch-back");
    if (window.matchMedia("(max-width: 760px)").matches) back.style.display = "";
    back.addEventListener("click", _ => {state.activeId = null; _renderList(); _renderThreadShell();});
}

async function _open(conversation_id, item) {
    state.activeId = conversation_id; state.messages = []; state.latestSeq = 0; state.editingId = null;
    _renderList(); _renderThreadShell();
    const thread = state.root.querySelector("#ch-msgs");
    state.loading = true;
    const response = await _call(API, "messages", {conversation_id, live_only: true});
    if (!thread?.isConnected) return;
    // Keep the live page and its poll cursor. For an older result, fetch just
    // that row under the same membership check and track deletions for it too.
    if (item && response && item.seq < response.messages[0]?.seq) {
        const older = await _call(API, "messages", {conversation_id, before_seq: item.seq + 1, limit: 1});
        if (!thread.isConnected) return;
        const match = older?.messages[0];
        if (match && !match.deleted && match.message_id == item.id)
            response.messages.unshift({...match, olderResult: true});
    }
    state.loading = false;
    if (!response) return;
    state.messages = response.messages.filter(m => !m.deleted);
    state.latestSeq = Math.max(response.latest_seq, response.messages.at(-1)?.seq || 0);
    _renderMessages(true);
    if (item) revealResult(thread.querySelector(`[data-message="${CSS.escape(item.id)}"]`),
        trUI("This message is no longer available."));
    await _markRead();
    if (!item && thread.isConnected) state.root.querySelector("#ch-input")?.focus();
}

// The read cursor includes removed messages. Keep it independent of the last
// visible row, even when a conversation becomes empty.
async function _pollThread() {
    const thread = state.root.querySelector("#ch-msgs"), last = state.latestSeq;
    if (!thread || state.loading) return;
    const request = state.threadRequest = Symbol();
    const first = state.messages[0];
    const response = await _call(API, "messages", {conversation_id: state.activeId, after_seq: last,
        ...(first?.olderResult ? {older_seq: first.seq} : {}),
        visible_from_seq: state.messages[first?.olderResult ? 1 : 0]?.seq ?? last + 1}, true);
    if (!response || !thread.isConnected || state.threadRequest !== request) return;
    const deleted = new Set(response.deleted_seqs);
    const removed = _removeMessages(m => deleted.has(m.seq));
    _applyEdits(thread, response.edited_messages || []);
    // A Send and a timer tick can have requested the same page.
    const added = response.messages.filter(m => m.seq > state.latestSeq);
    if (added.length) {
        state.latestSeq = added.at(-1).seq;
        state.messages.push(...added.filter(m => !m.deleted));
        _renderMessages(true);
        await _markRead();
    }
    if (removed && thread.isConnected) await _loadConversations(true);
}

// Edits do not advance the read cursor. Patch only the changed rows, leaving
// the composer, another open editor, keyboard focus and scroll position intact.
function _applyEdits(thread, edits) {
    if (!edits.length) return;
    const updates = new Map(edits.map(m => [m.message_id, m]));
    for (const message of state.messages) {
        const changed = updates.get(message.message_id);
        if (!changed || (message.edited && message.body === changed.body &&
            JSON.stringify(message.mentions) == JSON.stringify(changed.mentions))) continue;
        Object.assign(message, changed);
        const row = thread.querySelector(`[data-message="${CSS.escape(message.message_id)}"]`);
        if (row) {
            const text = row.querySelector(".ch-text");
            if (text) text.innerHTML = _bodyHtml(message);
            row.classList.toggle("mention", Boolean(message.mentions_me));
            row.querySelector(".ch-when").textContent = _time(message.created_at) + trUI(" · edited");
        }
        _updatePreview(message);
    }
}

function _updatePreview(message) {
    if (state.messages.at(-1) !== message) return;
    const conversation = state.conversations.find(c => c.conversation_id == state.activeId);
    if (!conversation) return;
    state.listRequest++; // an older list response must not restore the previous text
    conversation.last_message = {...message, preview: message.body.slice(0, 90)};
    const preview = state.root.querySelector(".ch-conv.on .ch-prev");
    if (preview) preview.textContent = (message.is_mine ? trUI("You: ") : "") + conversation.last_message.preview;
}

function _removeMessages(matches) {
    const visible = state.messages.filter(m => !matches(m));
    if (visible.length == state.messages.length) return false;
    state.messages = visible;
    if (!visible.some(m => m.message_id == state.editingId)) state.editingId = null;
    _renderMessages();
    const conversation = state.conversations.find(c => c.conversation_id == state.activeId);
    if (conversation) {
        const last = visible.at(-1);
        conversation.last_message = last ? {...last, preview: last.body.slice(0, 90)} : null;
        _renderList();
    }
    return true;
}

async function _markRead() {
    if (!state.latestSeq || !state.activeId) return;
    const thread = state.root.querySelector("#ch-msgs");
    await _call(API, "mark_read", {conversation_id: state.activeId, seq: state.latestSeq}, true);
    if (!thread?.isConnected) return;
    const conversation = state.conversations.find(c => c.conversation_id == state.activeId);
    if (conversation?.unread) {conversation.unread = 0; _renderList();}
    state.shell.refreshChatBadge?.();
}

/** Escapes, then highlights @Name for the people the server resolved as mentioned. */
function _bodyHtml(message) {
    let html = states.esc(message.body || "");
    for (const person_id of message.mentions || []) {
        const name = states.esc(_nameOf(person_id));
        html = html.replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"), match => `<span class="ch-at">${match}</span>`);
    }
    return html;
}

function _renderMessages(stickToBottom) {
    const host = state.root.querySelector("#ch-msgs");
    if (!host) return;
    const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 80;
    const draft = host.querySelector("#ch-edit-input");
    const focused = draft && document.activeElement == draft;
    const canModerate = state.conversations.find(c => c.conversation_id == state.activeId)?.can_moderate;
    let lastDay = null;
    host.innerHTML = state.messages.length ? state.messages.map((message, index) => {
        const day = _dayLabel(message.created_at);
        const prefix = message.olderResult ? trUI("Earlier result · ") :
            index == 1 && state.messages[0].olderResult ? trUI("Latest messages · ") : "";
        const separator = prefix || day != lastDay ? `<div class="ch-day">${prefix}${states.esc(day)}</div>` : "";
        lastDay = day;
        const editing = state.editingId == message.message_id;
        return `${separator}<div data-message="${states.esc(message.message_id)}" class="ch-msg${message.is_mine ? " mine" : ""}${message.mentions_me ? " mention" : ""}">
            <span class="av">${states.esc(_initial(message.sender_name))}</span>
            <div class="ch-body-col" style="flex:1">
                <div class="ch-who">${states.esc(message.sender_name)}<span class="ch-when">${_time(message.created_at)}${message.edited ? trUI(" · edited") : ""}</span>
                    ${message.is_mine ? `<span class="ch-msg-actions"><button data-edit="${states.esc(message.message_id)}">${trUI("Edit")}</button><button data-del="${states.esc(message.message_id)}">${trUI("Delete")}</button></span>` :
                    canModerate ? `<span class="ch-msg-actions"><button data-del="${states.esc(message.message_id)}" data-moderate>${trUI("Delete for everyone")}</button></span>` : ""}</div>
                ${editing ? `<label class="tw-field grow">${trUI("Edit message")}<textarea aria-required="true" class="inp" id="ch-edit-input" data-id="${states.esc(message.message_id)}" rows="2" style="width:100%">${states.esc(message.body)}</textarea></label>
                    <div class="row" style="gap:6px;margin-top:4px"><button class="btn pri" data-save="${states.esc(message.message_id)}">${trUI("Save")}</button><button class="btn" data-cancel="1">${trUI("Cancel")}</button></div>` :
                `<div class="ch-text">${_bodyHtml(message)}</div>`}
            </div></div>`;
    }).join("") : `<div class="ch-empty-thread">${trUI("No messages yet. Say hello.")}</div>`;
    const editor = host.querySelector("#ch-edit-input");
    if (draft && editor && draft.dataset.id == editor.dataset.id) {
        editor.value = draft.value;
        editor.setSelectionRange(draft.selectionStart, draft.selectionEnd);
        if (focused) editor.focus({preventScroll: true});
    }
    if (stickToBottom && (nearBottom || state.messages.length <= 50)) host.scrollTop = host.scrollHeight;

    for (const button of host.querySelectorAll("[data-edit]")) button.addEventListener("click", _ => {
        state.editingId = button.getAttribute("data-edit"); _renderMessages();});
    for (const button of host.querySelectorAll("[data-cancel]")) button.addEventListener("click", _ => {state.editingId = null; _renderMessages();});
    for (const button of host.querySelectorAll("[data-save]")) button.addEventListener("click", async _ => {
        const editor = host.querySelector("#ch-edit-input"), body = editor.value, message_id = button.dataset.save;
        button.disabled = editor.readOnly = true;
        const saved = await _call(API, "edit", {message_id, body: _text(body)});
        button.disabled = editor.readOnly = false;
        if (!saved || !host.isConnected) return;
        const target = state.messages.find(m => m.message_id == message_id);
        if (!target) return;
        _applyEdits(host, [{...target, body: body.trim(), edited: true}]);
        if (state.editingId == message_id) {state.editingId = null; _renderMessages();}
        await _pollThread(); // Reconcile server-resolved mentions immediately.
    });
    for (const button of host.querySelectorAll("[data-del]")) button.addEventListener("click", async _ => {
        if (button.hasAttribute("data-moderate") &&
            !window.confirm(trUI("Delete this message for everyone in the group? This cannot be undone."))) return;
        const message_id = button.dataset.del;
        button.disabled = true;
        if (!await _call(API, "delete", {message_id})) {button.disabled = false; return;}
        if (host.isConnected) _removeMessages(m => m.message_id == message_id);
        if (state.view.isConnected) await _loadConversations(true);
    });
}

async function _send() {
    const input = state.root.querySelector("#ch-input");
    const body = input.value.trim();
    if (!body || !state.activeId) return;
    input.disabled = true;
    const response = await _call(API, "send", {conversation_id: state.activeId, body: _text(body)});
    input.disabled = false;
    if (!input.isConnected) return;
    if (!response) {input.focus(); return;}
    input.value = ""; state.suggest = []; state.emojiOpen = false; _renderPop(input);
    await _pollThread();
    await _loadConversations(true);
    input.focus();
}

// ---------------------------------------------------------------------------
// composer helpers — emoji and @-mention suggestions
// ---------------------------------------------------------------------------

function _updateSuggest(input) {
    const upToCaret = input.value.substring(0, input.selectionStart);
    const match = upToCaret.match(/(?:^|\s)@([^\s@]*)$/);
    state.suggest = match ? state.roster.filter(p => p.person_id != state.myId &&
        p.display_name.toLowerCase().includes(match[1].toLowerCase())).slice(0, 6) : [];
    _renderPop(input);
}

function _renderPop(input) {
    const host = state.root.querySelector("#ch-pop");
    if (!host) return;
    if (state.suggest.length) {
        host.innerHTML = `<div class="ch-suggest">${state.suggest.map((p, i) =>
            `<button class="${i == 0 ? "on" : ""}" data-at="${states.esc(p.display_name)}">${states.esc(p.display_name)}</button>`).join("")}</div>`;
        for (const button of host.querySelectorAll("[data-at]")) button.addEventListener("click", _ => {
            const before = input.value.substring(0, input.selectionStart).replace(/@[^\s@]*$/, `@${button.getAttribute("data-at")} `);
            input.value = before + input.value.substring(input.selectionStart); state.suggest = []; _renderPop(input); input.focus();
        });
    } else if (state.emojiOpen) {
        host.innerHTML = `<div class="ch-emoji-pop">${EMOJI.map(e => `<button data-emo="${e}">${e}</button>`).join("")}</div>`;
        for (const button of host.querySelectorAll("[data-emo]")) button.addEventListener("click", _ => {
            input.setRangeText(button.getAttribute("data-emo"), input.selectionStart, input.selectionEnd, "end"); input.focus();
        });
    } else host.innerHTML = "";
}

// ---------------------------------------------------------------------------

async function _call(api, op, extra = {}, silent = false) {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (!silent) states.toast({message: response?.reason || trUI`The ${api} service did not respond.`, ms: 8000});
        return null;
    }
    return response;
}

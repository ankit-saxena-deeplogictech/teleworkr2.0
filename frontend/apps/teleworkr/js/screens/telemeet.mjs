/**
 * Telemeet — video rooms (wireframe F1). A lobby (start a call, open calls, scheduled meetings), and the room: a video
 * stage with mic / camera / share / leave, the roster with local times and the deliberate "asleep"
 * rows, shared notes with typed Action / Decision lines, raise-hand, a chat for the call, and a local
 * recording. Recording is made in the recorder's own browser (a canvas of the tiles plus the mixed audio, saved
 * as a file on their computer); the server is only told that it is happening so everyone else sees it.
 *
 * Media is peer-to-peer WebRTC in a full mesh (so at most six people); the server only passes the
 * short signalling messages and never receives audio or video. Negotiation follows the "perfect
 * negotiation" pattern: the person with the larger id is the polite peer, and whoever joins makes the
 * first offers to the people already there.
 *
 * The shell keeps a joined room mounted while people use other modules.
 * A person without a camera or microphone (or on plain http, where browsers withhold them) joins as a
 * listener and can still use the notes.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, englishSuffix, uiLanguage, statusLabel} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {revealResult} from "./findresult.mjs";
import {locale} from "../locale.mjs";
import {localClock, localDate, userZone} from "../timezone.mjs";
import {renderMeetingScheduler} from "./meetingplan.mjs";

const API = "telemeet", API_POST = "telemeetpost", API_CALENDAR = "calendar";
const HEARTBEAT_MS = 4000, SIGNAL_MS = 1000, DEGRADED_AFTER_MS = 6000, LOBBY_POLL_MS = 15000;

const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});
const _initial = name => (name||"?").trim()[0]?.toUpperCase() || "?";
/** The server JSON-parses every GET value, so free text is sent JSON-encoded and arrives exactly as typed. */
const _text = value => JSON.stringify(String(value ?? ""));
const _meetingDate = epoch => new Date(epoch*1000).toLocaleDateString(uiLanguage,
    {timeZone: userZone(), weekday: "short", day: "numeric", month: "short", year: "numeric"});
const _mins = seconds => trUI`${Math.max(1, Math.round(seconds/60))} min`;

let state = null;    // the screen
let rtc = null;      // the live call, if any

/** Keep the mounted media elements and peers outside the disposable screen. */
function _mountCall() {
    const {surface, root, shell, data} = state;
    surface.after(root);
    surface.hidden = true;
    const dock = state.dock = document.createElement("div");
    dock.className = "tmt-dock";
    dock.hidden = true;
    dock.innerHTML = `<strong>${states.esc(data.room.title)}</strong><span class="sm" role="status"></span>
        <button class="btn pri sm" data-call="return">${trUI("Return to call")}</button>
        <button class="btn sm" data-call="mic"></button><button class="btn sm" data-call="cam"></button>
        <button class="btn sm" data-call="share">${trUI("Stop sharing")}</button>
        <button class="btn sm" data-call="leave">${trUI("Leave")}</button>`;
    dock.querySelector('[data-call="return"]').onclick = () => shell.setSurface("telemeet");
    dock.querySelector('[data-call="mic"]').onclick = () => _toggle("audio");
    dock.querySelector('[data-call="cam"]').onclick = () => _toggle("video");
    dock.querySelector('[data-call="share"]').onclick = _stopShare;
    dock.querySelector('[data-call="leave"]').onclick = _leaveClicked;
    surface.parentElement.before(dock);
}

export function showCall(surface, foreground) {
    if (!rtc || rtc.ended || surface !== state.surface) return false;
    surface.hidden = foreground;
    state.root.hidden = !foreground;
    state.dock.hidden = foreground;
    if (foreground) {
        window.__tw_join_room = null;
        surface.replaceChildren();
        surface.parentElement.scrollTop = 0;
    }
    return true;
}

export function stopCall() {
    if (!state) return;
    state.dock?.remove();
    state.root.remove();
    state.surface.hidden = false;
    return _teardownCall(false);
}

/** Renders the screen. @param {HTMLElement} root */
export async function render(surface, item) {
    if (showCall(surface, true)) return;
    const root = document.createElement("div");
    surface.replaceChildren(root);
    const pending = window.__tw_join_room; window.__tw_join_room = null;
    const shell = (await import("../shell.mjs")).shell;
    if (!root.isConnected) return;
    state = {surface, root, shell, myId: shell.projection?.person?.person_id, roster: [], view: "lobby", data: null};
    state.roster = (await _call(API_CALENDAR, "roster", {date: localDate()}))?.roster || [];

    if (!root.isConnected) return;
    if (pending) return await _enter(pending);
    await _lobby();
    // Only Join asks for camera or microphone access.
    if (item?.type == "room" && root.querySelector("#tmt-open")?.isConnected)
        revealResult(root.querySelector(`[data-join="${CSS.escape(item.id)}"]`)?.closest(".tmt-listing"),
            trUI("This call is no longer available."));
}

const _nameOf = id => state.roster.find(p => p.person_id == id)?.display_name || trUI("Former colleague");

// ---------------------------------------------------------------------------
// lobby
// ---------------------------------------------------------------------------

async function _lobby() {
    state.view = "lobby"; state.data = null;
    const root = state.root;
    root.innerHTML = `<div class="page tmt">
        <div class="tmt-card">
            <div class="tmt-head"><h2 class="disp grow" id="tmt-heading">${trUI("Start a call")}</h2>
                <button class="btn" id="tmt-schedule" aria-expanded="false" aria-controls="tmt-planner">${trUI("Schedule meeting")}</button></div>
            <div id="tmt-planner" hidden></div>
            <div id="tmt-instant">
                <div class="row wrap" style="gap:8px">
                    <label class="tw-field">${trUI("Call title")}<input aria-required="true" class="inp" id="tmt-title" placeholder="${trUI("What's it about?")}" maxlength="120" style="width:260px"></label>
                    <label class="tw-field">${trUI("Task ID")}<input data-optional class="inp" id="tmt-task" placeholder="TASK-1042" style="width:230px"></label>
                </div>
                <div class="up t3">${trUI("Invite 1 to 5 other participants")}</div>
                <div class="tmt-pick">${state.roster.filter(p => p.person_id != state.myId).map(p => `
                    <label><input type="checkbox" value="${states.esc(p.person_id)}"> ${states.esc(p.display_name)}</label>`).join("") ||
                    `<span class="sm t3">${trUI("No one else is in this org yet.")}</span>`}</div>
                <div class="row"><button class="btn pri" id="tmt-start">${trUI("Start call")}</button>
                    <span class="sm t3">${trUI("Audio and video go directly between you and the others and are never stored by Teleworkr. Anyone can save a copy to their own computer; everyone on the call is told.")}</span></div>
            </div>
        </div>
        <div class="tmt-card">
            <div class="tmt-head"><h2 class="disp grow">${trUI("Open calls")}</h2><button class="btn sm" id="tmt-refresh">${trUI("Refresh")}</button></div>
            <div id="tmt-open">${states.loading({rows: 2})}</div>
        </div>
        <div class="tmt-card">
            <div class="tmt-head"><h2 class="disp grow">${trUI("Scheduled meetings")}</h2>
                <span class="sm t3">${states.esc(userZone())}</span></div>
            <div id="tmt-scheduled">${states.loading({rows: 2})}</div>
        </div>
    </div>`;
    root.querySelector("#tmt-start").addEventListener("click", async _ => {
        const ids = [...root.querySelectorAll("#tmt-instant .tmt-pick input:checked")].map(i => i.value);
        const task = root.querySelector("#tmt-task").value.trim();
        const response = await _call(API, "create_room", {title: _text(root.querySelector("#tmt-title").value),
            ...(task ? {task_ref: _text(task)} : {}),
            invitee_person_ids: JSON.stringify(ids)});
        if (response && root.isConnected) await _enter(response.room.room_id);
    });

    const open = root.querySelector("#tmt-open"), scheduled = root.querySelector("#tmt-scheduled");
    const refresh = root.querySelector("#tmt-refresh");
    const toggle = root.querySelector("#tmt-schedule"), planner = root.querySelector("#tmt-planner");
    function showPlanner(on) {
        root.querySelector("#tmt-heading").textContent = on ? trUI("Schedule meeting") : trUI("Start a call");
        toggle.textContent = on ? trUI("Back to instant call") : trUI("Schedule meeting");
        toggle.setAttribute("aria-expanded", String(on));
        root.querySelector("#tmt-instant").hidden = on;
        planner.hidden = !on;
    }
    toggle.onclick = () => {
        showPlanner(planner.hidden);
        if (!planner.hidden && !planner.hasChildNodes()) renderMeetingScheduler(planner, async () => {
            planner.replaceChildren();
            showPlanner(false);
            states.toast({message: trUI("Meeting scheduled.")});
            await load();
        });
    };
    open.onclick = event => {
        const button = event.target.closest("[data-join]");
        if (button) _enter(button.dataset.join);
    };
    scheduled.onclick = async event => {
        const button = event.target.closest("[data-start-meeting]");
        if (!button || button.disabled) return;
        button.disabled = true;
        const response = await _call(API, "create_room", {meeting_id: button.dataset.startMeeting});
        button.disabled = false;
        if (response && scheduled.isConnected) await _enter(response.room.room_id);
    };
    let previous;
    async function load() {
        if (refresh.disabled) return;
        refresh.disabled = true;
        const [calls, events] = await Promise.all([_call(API, "my_rooms", {}, true), _call("meetings", "upcoming", {}, true)]);
        if (!refresh.isConnected) return;
        refresh.disabled = false;
        // Keep keyboard focus and any pending Join action when nothing has changed.
        const current = JSON.stringify([calls?.rooms, events?.meetings]);
        if (current == previous) return;
        previous = current;
        const meetings = new Map(events?.meetings.map(m => [m.meeting_id, m]));
        const openRows = calls?.rooms.map(room => {
            const meeting = meetings.get(room.meeting_id);
            if (meeting) meetings.delete(room.meeting_id);
            return _lobbyRow(meeting, room);
        });
        const upcoming = Array.from(meetings.values(), meeting => _lobbyRow(meeting));
        open.innerHTML = !calls ? `<div role="alert">${trUI("Open calls unavailable. Try Refresh.")}</div>` :
            openRows.join("") || `<div class="sm t3">${trUI("No open calls.")}</div>`;
        scheduled.innerHTML = !events ? `<div role="alert">${trUI("Scheduled meetings unavailable. Try Refresh.")}</div>` :
            upcoming.join("") || `<div class="sm t3">${trUI("No upcoming meetings.")}</div>`;
    }
    refresh.onclick = load;
    const timer = setInterval(() => {
        if (!refresh.isConnected) clearInterval(timer);
        else if (!document.hidden) load();
    }, LOBBY_POLL_MS);
    await load();
}

function _lobbyRow(meeting, room) {
    const ids = room?.invitees || meeting?.attendees || [];
    const people = ids.map(id => states.esc(_nameOf(id))).join(", ");
    let time;
    if (meeting) {
        const start = _meetingDate(meeting.starts_at), end = _meetingDate(meeting.ends_at);
        time = `${start} · ${locale.formatTime(meeting.starts_at)} – ${start == end ? "" : end + " · "}${locale.formatTime(meeting.ends_at)}`;
    } else time = trUI`Started by ${states.esc(room.owner_name)} · ${locale.formatTime(room.created_at)}`;
    const action = meeting?.meeting_url ? `<a class="btn pri" href="${states.esc(meeting.meeting_url)}"
        target="_blank" rel="noopener noreferrer">${trUI("Join interview")}</a>` : room ? `<button class="btn pri" data-join="${states.esc(room.room_id)}">${room.in_it ? trUI("Rejoin") : trUI("Join")}</button>` :
        ids.length >= 2 && ids.length <= 6 ? `<button class="btn" data-start-meeting="${states.esc(meeting.meeting_id)}">${trUI("Join call")}</button>` :
        `<span class="sm t3">${trUI("Calls support 2–6 people")}</span>`;
    return `<div class="tr-track-row tmt-listing"${meeting ? ` data-meeting="${states.esc(meeting.meeting_id)}"` : ""}>
        <div class="grow">
            <b>${states.esc(meeting?.title || room?.title)}</b>${room?.task_ref ? ` <span class="chip">${states.esc(room.task_ref)}</span>` : ""}
            <div class="sm t2">${time}${room ? trUI` · ${room.live_count} in the call now` : ""}</div>
            ${people ? `<div class="sm t3">${trUI`Participants · ${people}`}</div>` : ""}
            ${meeting?.agenda ? `<div class="sm t2 meet-agenda">${trUI`Agenda · ${states.esc(meeting.agenda)}`}</div>` : ""}
        </div>${action}</div>`;
}

// ---------------------------------------------------------------------------
// entering, and the live call
// ---------------------------------------------------------------------------

async function _acquireMedia() {
    if (!navigator.mediaDevices?.getUserMedia)
        return {stream: null, note: trUI("This browser can't reach a camera or microphone (they need https). You joined as a listener and can still use the notes.")};
    try {return {stream: await navigator.mediaDevices.getUserMedia({audio: true, video: {width: {ideal: 640}, height: {ideal: 360}}})};}
    catch (err) {LOG.error(`Camera and microphone unavailable: ${err}`);}
    try {return {stream: await navigator.mediaDevices.getUserMedia({audio: true}), note: trUI("Camera unavailable — you joined with audio only.")};}
    catch (err) {LOG.error(`Microphone unavailable: ${err}`);}
    return {stream: null, note: trUI("Microphone and camera are blocked — you joined as a listener. Allow them in the browser to speak.")};
}

async function _enter(room_id) {
    const root = state.root;
    state.view = "room";
    root.innerHTML = `<div class="page tmt"><div class="tmt-card">${states.loading({rows: 2})}</div></div>`;
    const media = await _acquireMedia();
    if (!root.isConnected) {media.stream?.getTracks().forEach(t => t.stop()); return;}
    const joined = await _call(API, "join", {room_id});
    if (!root.isConnected) {
        media.stream?.getTracks().forEach(t => t.stop());
        if (joined) await _call(API, "leave", {room_id}, true);
        return;
    }
    if (!joined) {media.stream?.getTracks().forEach(t => t.stop()); await _lobby(); return;}

    rtc = {room_id, stream: media.stream, note: media.note || null, ice: joined.ice_servers, peers: new Map(), tiles: new Map(),
        lastSignal: 0, sharing: false, screenStream: null, timers: [], ended: false, joinedAt: Math.floor(Date.now()/1000),
        degraded: new Map(), polling: false, draftKind: "note", handUp: false, recorder: null, encrypted: {ok: 0, total: 0}, chatSeen: 0};
    state.data = joined;
    _mountCall();
    for (const pid of joined.peers) _makePeer(pid);
    rtc.timers.push(setInterval(_pollSignals, SIGNAL_MS), setInterval(_heartbeat, HEARTBEAT_MS));
    _renderRoom();
}

function _makePeer(pid) {
    const pc = new RTCPeerConnection({iceServers: rtc.ice});
    const peer = {pid, pc, polite: state.myId > pid, makingOffer: false, ignoreOffer: false, stream: new MediaStream(), pendingIce: []};
    rtc.peers.set(pid, peer);

    for (const kind of ["audio", "video"]) {
        // A new or returning peer must receive the current share, not the camera behind it.
        const source = kind == "video" && rtc.sharing ? rtc.screenStream : rtc.stream;
        const track = source?.getTracks().find(t => t.kind == kind);
        if (track) pc.addTrack(track, rtc.stream || source); else pc.addTransceiver(kind, {direction: "recvonly"});
    }
    pc.ontrack = ({track, streams}) => {
        if (!_currentPeer(peer)) return;
        if (streams[0]) peer.stream = streams[0]; else peer.stream.addTrack(track);
        _renderGrid();
    };
    pc.onicecandidate = ({candidate}) => {if (candidate) _signal(peer, "ice", candidate.toJSON());};
    pc.onnegotiationneeded = async _ => {
        if (!_currentPeer(peer)) return;
        try {peer.makingOffer = true; await pc.setLocalDescription(); await _signal(peer, "offer", pc.localDescription.toJSON());}
        catch (err) {LOG.error(`Offer to ${pid} failed: ${err}`);} finally {peer.makingOffer = false;}
    };
    pc.oniceconnectionstatechange = _ => {if (_currentPeer(peer) && pc.iceConnectionState == "failed") pc.restartIce();};
    pc.onconnectionstatechange = _ => {
        if (!_currentPeer(peer)) return;
        if (["failed", "disconnected"].includes(pc.connectionState)) rtc.degraded.set(pid, Date.now());
        else rtc.degraded.delete(pid);
        _renderBanners();
    };
    return peer;
}

const _currentPeer = peer => rtc && !rtc.ended && rtc.peers.get(peer.pid) === peer;

async function _handleSignal(signal) {
    const peer = rtc.peers.get(signal.from_person_id) || _makePeer(signal.from_person_id);
    const pc = peer.pc;
    try {
        if (signal.kind == "ice") {
            if (!pc.remoteDescription) {peer.pendingIce.push(signal.payload); return;}
            try {await pc.addIceCandidate(signal.payload);} catch (err) {if (!peer.ignoreOffer) throw err;}
            return;
        }
        const description = signal.payload;
        const collision = description.type == "offer" && (peer.makingOffer || pc.signalingState != "stable");
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        for (const candidate of peer.pendingIce.splice(0)) try {await pc.addIceCandidate(candidate);} catch (err) {LOG.error(`ICE: ${err}`);}
        if (_currentPeer(peer) && description.type == "offer") {
            await pc.setLocalDescription();
            await _signal(peer, "answer", pc.localDescription.toJSON());
        }
    } catch (err) {LOG.error(`Handling ${signal.kind} from ${signal.from_person_id} failed: ${err}`);}
}

/** POST first — an offer is far too large for a URL — and GET as the fallback if the route isn't there. */
async function _signal(peer, kind, payload) {
    if (!_currentPeer(peer)) return;
    const to = peer.pid;
    const request = {op: "signal_send", ..._me(), room_id: rtc.room_id, to_person_id: to, kind, payload: JSON.stringify(payload)};
    try {
        const response = await apiman.rest({url: `${APP_CONSTANTS.API_PATH}/${API_POST}`, type: "POST",
            req: request, sendToken: true, timeout: 8000});
        if (response?.result) return;
    } catch (err) {LOG.error(`Signal POST failed, trying GET: ${err}`);}
    if (!_currentPeer(peer)) return;
    try {await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API}`, "GET", request, true);}
    catch (err) {LOG.error(`Signal to ${to} failed: ${err}`);}
}

async function _pollSignals() {
    const call = rtc;
    if (!call || call.polling || call.ended || call.rejoining) return;
    const generation = call.generation;
    call.polling = true;
    try {
        const response = await _call(API, "signal_poll", {room_id: call.room_id, after: call.lastSignal}, true);
        for (const signal of response?.signals || []) {
            if (rtc !== call || call.ended || call.rejoining || generation !== call.generation) return;
            call.lastSignal = Math.max(call.lastSignal, signal.signal_id);
            await _handleSignal(signal);
        }
    } finally {call.polling = false;}
}

async function _heartbeat() {
    const call = rtc;
    if (!call || call.ended || call.checking) return;
    call.checking = true;
    const active = () => rtc === call && !call.ended;
    const room = {room_id: call.room_id};
    try {
        let response = await _call(API, "heartbeat", room, true);
        if (!active()) return;
        if (response?.room.ended_at) return await _finishCall("ended");
        if (!response?.me_in_call) {
            call.reconnecting = true;
            _renderBanners(); _paintControls();
            // A missed response alone never closes or duplicates a stay. Rejoin
            // only once the server confirms our stay expired in an open room.
            if (!response) return;
            call.rejoining = true;
            response = await _call(API, "join", room, true);
            if (!active() || !response) return;
            if (response.room.ended_at) return await _finishCall("ended");
            if (!response.me_in_call) return;
        }
        const live = new Set(response.participants.map(p => p.person_id));
        for (const [pid, peer] of call.peers) if (call.rejoining || !live.has(pid)) {
            call.peers.delete(pid); peer.pc.close();
            call.tiles.get(pid)?.remove(); call.tiles.delete(pid); call.degraded.delete(pid);
        }
        // The join reply itself can be lost. A later successful heartbeat
        // confirms admission without another join or a duplicate time entry.
        if (call.rejoining) {
            if (call.recorder) {
                const told = await _call(API, "recording", {...room, on: true}, true);
                if (!active()) return;
                if (!told) await _stopRecording(false);
                if (!active()) return;
            }
            call.ice = response.ice_servers;
            call.lastSignal = 0; call.generation = Symbol();
            call.rejoining = false;
            for (const pid of live) if (pid != state.myId) _makePeer(pid);
        } else if (call.reconnecting) {
            for (const {pc} of call.peers.values())
                if (["failed", "disconnected"].includes(pc.connectionState)) pc.restartIce();
        }
        call.reconnecting = false;
        state.data = response;
        call.handUp = Boolean(response.people.find(p => p.is_me)?.hand_raised);
        _checkEncryption();
        _renderSide(); _renderGrid(); _renderBanners(); _paintControls();
    } finally {call.checking = false;}
}

/** Asks each connection whether its DTLS handshake finished — media only flows once it has, and the keys never leave the browsers. */
async function _checkEncryption() {
    const call = rtc; if (!call) return;
    let ok = 0;
    for (const {pc} of call.peers.values()) try {
        const report = await pc.getStats();
        for (const stat of report.values()) if (stat.type == "transport" && stat.dtlsState == "connected") {ok++; break;}
    } catch (err) {LOG.error(`Could not read connection stats: ${err}`);}
    if (call !== rtc || call.ended) return;
    call.encrypted = {ok, total: call.peers.size};
    const chip = state.root?.querySelector("#tmt-enc"); if (chip) _paintEncryption(chip);
}

function _paintEncryption(chip) {
    const {ok, total} = rtc.encrypted;
    chip.className = `chip${total && ok == total ? " ok" : ""}`;
    chip.textContent = !total ? trUI("Waiting for others") : (ok == total ? trUI`Encrypted browser-to-browser · ${ok} of ${total} verified` : trUI`Securing connections · ${ok} of ${total}`);
    chip.title = trUI("Audio and video are encrypted with keys negotiated directly between the browsers (DTLS-SRTP). The server only passes the setup messages and never holds the keys.");
}

// ---------------------------------------------------------------------------
// the room view
// ---------------------------------------------------------------------------

function _renderRoom() {
    const data = state.data, room = data.room;
    state.root.innerHTML = `<div class="page tmt"><div class="tmt-room">
        <div class="tmt-stage">
            <div class="tmt-head"><h2 class="disp">${states.esc(room.title)}</h2>
                ${room.task_ref ? `<span class="chip">${trUI`linked to ${states.esc(room.task_ref)}`}</span>` : ""}
                <span class="chip" id="tmt-enc"></span>
                <span class="push"></span>
                ${data.is_owner ? `<button class="btn" id="tmt-end">${trUI("End for everyone")}</button>` : ""}</div>
            <div id="tmt-banners"></div>
            <div class="tmt-grid" id="tmt-grid"></div>
            <div class="tmt-controls">
                <button class="tmt-ctl" id="tmt-mic">${trUI("Mic")}</button>
                <button class="tmt-ctl" id="tmt-cam">${trUI("Camera")}</button>
                <button class="tmt-ctl" id="tmt-share">${trUI("Share screen")}</button>
                <button class="tmt-ctl" id="tmt-hand">${trUI("Raise hand")}</button>
                <button class="tmt-ctl" id="tmt-rec">${trUI("Record")}</button>
                <button class="tmt-ctl leave" id="tmt-leave">${trUI("Leave")}</button>
            </div>
            <div class="sm t3" style="text-align:center">${trUI("Media stays between participants. Everyone is notified of recordings. Your call continues when you change tabs in Teleworkr.")}</div>
        </div>
        <div class="tmt-side" id="tmt-side"></div>
    </div></div>`;
    const root = state.root;
    root.querySelector("#tmt-mic").addEventListener("click", _ => _toggle("audio"));
    root.querySelector("#tmt-cam").addEventListener("click", _ => _toggle("video"));
    root.querySelector("#tmt-share").addEventListener("click", _ => _toggleShare());
    root.querySelector("#tmt-hand").addEventListener("click", _ => _toggleHand());
    root.querySelector("#tmt-rec").addEventListener("click", _ => _toggleRecording());
    root.querySelector("#tmt-leave").addEventListener("click", _ => _leaveClicked());
    root.querySelector("#tmt-end")?.addEventListener("click", async _ => {
        if (await _call(API, "end", {room_id: rtc.room_id})) await _finishCall("ended");});
    _renderSide(true); _renderGrid(); _renderBanners(); _paintControls(); _paintEncryption(root.querySelector("#tmt-enc")); _checkEncryption();
}

function _paintControls() {
    const root = state.root; if (!root || !rtc) return;
    const track = kind => rtc.stream?.getTracks().find(t => t.kind == kind);
    const mic = root.querySelector("#tmt-mic"), cam = root.querySelector("#tmt-cam"), share = root.querySelector("#tmt-share");
    if (!mic) return;
    mic.textContent = !track("audio") ? trUI("No mic") : (track("audio").enabled ? trUI("Mute") : trUI("Unmute"));
    mic.classList.toggle("off", Boolean(track("audio")) && !track("audio").enabled); mic.disabled = !track("audio");
    cam.textContent = !track("video") ? trUI("No camera") : (track("video").enabled ? trUI("Camera off") : trUI("Camera on"));
    cam.classList.toggle("off", Boolean(track("video")) && !track("video").enabled); cam.disabled = !track("video");
    const dock = state.dock;
    for (const source of [mic, cam]) {
        const control = dock.querySelector(`[data-call="${source == mic ? "mic" : "cam"}"]`);
        control.textContent = source.textContent;
        control.disabled = source.disabled;
    }
    dock.querySelector('[data-call="share"]').hidden = !rtc.sharing;
    dock.querySelector('[role="status"]').textContent = rtc.reconnecting ? trUI("Trying to reconnect…") :
        rtc.recorder ? trUI("Recording") : trUI("In call");
    share.textContent = rtc.sharing ? trUI("Stop sharing") : trUI("Share screen"); share.classList.toggle("on", rtc.sharing);
    share.disabled = !navigator.mediaDevices?.getDisplayMedia;
    const hand = root.querySelector("#tmt-hand"), rec = root.querySelector("#tmt-rec");
    hand.textContent = rtc.handUp ? trUI("Lower hand") : trUI("Raise hand"); hand.classList.toggle("on", rtc.handUp);
    rec.textContent = rtc.recorder ? trUI("Stop recording") : trUI("Record"); rec.classList.toggle("on", Boolean(rtc.recorder));
    rec.disabled = !(window.MediaRecorder && window.AudioContext && HTMLCanvasElement.prototype.captureStream);
}

async function _toggleHand() {
    const call = rtc;
    const response = await _call(API, "hand", {room_id: call.room_id, raised: !call.handUp});
    if (response && call === rtc) {rtc.handUp = response.raised; _paintControls(); await _heartbeat();}
}

// ---------------------------------------------------------------------------
// recording — local to this browser
// ---------------------------------------------------------------------------

async function _toggleRecording() {
    if (rtc.recorder) return await _stopRecording(true);
    if (!window.confirm(trUI("Record this call on your computer?\n\nThe recording is made in your browser and saved to your own downloads — Teleworkr never receives it. ") +
        trUI("Everyone on the call will be told you are recording. Make sure you have their agreement where your policy requires it."))) return;
    const call = rtc;
    const told = await _call(API, "recording", {room_id: call.room_id, on: true});
    if (!told || call !== rtc) return;
    try {rtc.recorder = _startRecorder();}
    catch (err) {
        LOG.error(`Could not start recording: ${err}`);
        await _call(API, "recording", {room_id: rtc.room_id, on: false}, true);
        states.toast({message: trUI("This browser couldn't start a recording."), ms: 6000}); return;
    }
    _paintControls(); _renderBanners(); await _heartbeat();
}

/** Draws every tile onto one canvas and mixes every audio track into one stream, then records that. */
function _startRecorder() {
    const W = 1280, H = 720, canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
    const g = canvas.getContext("2d"), audio = new AudioContext(), mix = audio.createMediaStreamDestination(), fed = new Map();
    const draw = _ => {
        if (!rtc) return;
        for (const peerStream of [rtc.stream, ...[...rtc.peers.values()].map(p => p.stream)]) {   // new arrivals join the mix as they appear
            if (!peerStream || fed.has(peerStream.id) || !peerStream.getAudioTracks().length) continue;
            fed.set(peerStream.id, true);
            try {audio.createMediaStreamSource(new MediaStream(peerStream.getAudioTracks())).connect(mix);} catch (err) {LOG.error(`Audio mix: ${err}`);}
        }
        const ids = [state.myId, ...rtc.peers.keys()], cols = Math.ceil(Math.sqrt(ids.length)), rows = Math.ceil(ids.length/cols);
        const w = W/cols, h = H/rows;
        g.fillStyle = "#0b0d12"; g.fillRect(0, 0, W, H);
        ids.forEach((pid, i) => {
            const x = (i % cols)*w, y = Math.floor(i/cols)*h, tile = rtc.tiles.get(pid), video = tile?.querySelector("video");
            if (video && tile.classList.contains("has-video") && video.videoWidth) {
                const scale = Math.min(w/video.videoWidth, h/video.videoHeight), dw = video.videoWidth*scale, dh = video.videoHeight*scale;
                g.drawImage(video, x + (w - dw)/2, y + (h - dh)/2, dw, dh);
            } else {g.fillStyle = "#e6e8ee"; g.font = "28px sans-serif"; g.textAlign = "center"; g.fillText(pid == state.myId ? trUI("You") : _nameOf(pid), x + w/2, y + h/2);}
        });
    };
    draw(); const timer = setInterval(draw, 100);
    const out = new MediaStream([...canvas.captureStream(10).getVideoTracks(), ...mix.stream.getAudioTracks()]);
    const mime = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"].find(m => MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(out, mime ? {mimeType: mime} : undefined), chunks = [], title = state.data.room.title;
    recorder.ondataavailable = event => {if (event.data.size) chunks.push(event.data);};
    recorder.start(2000);
    return {recorder, chunks, timer, audio, title, mime: recorder.mimeType || "video/webm"};
}

/** Stops the recording and saves it to this computer. `tell` is false when the call is already over. */
async function _stopRecording(tell, call=rtc) {
    const rec = call?.recorder; if (!rec) return;
    call.recorder = null;
    clearInterval(rec.timer);
    await new Promise(resolve => {rec.recorder.onstop = resolve; try {rec.recorder.stop();} catch (_) {resolve();}});
    rec.audio.close().catch(_ => {});
    if (tell && call === rtc) await _call(API, "recording", {room_id: call.room_id, on: false}, true);
    const blob = new Blob(rec.chunks, {type: rec.mime}), link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    const now = Date.now()/1000;
    link.download = `${rec.title.replace(/[^\w\- ]+/g, "").trim() || "call"} ${localDate(now)}-${localClock(now).replace(":", "-")}.webm`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(_ => URL.revokeObjectURL(link.href), 60000);
    if (rtc) {_paintControls(); _renderBanners();}
}

function _toggle(kind) {
    const track = rtc.stream?.getTracks().find(t => t.kind == kind);
    if (!track) return;
    track.enabled = !track.enabled; _paintControls(); _renderGrid();
}

async function _toggleShare() {
    if (rtc.sharing) return await _stopShare();
    const call = rtc;
    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({video: true});
        if (rtc !== call || call.ended) {stream.getTracks().forEach(t => t.stop()); return;}
        rtc.screenStream = stream;
    } catch (err) {LOG.error(`Screen share cancelled: ${err}`); return;}
    const track = rtc.screenStream.getVideoTracks()[0];
    track.onended = _ => {if (rtc === call) _stopShare();};
    await _replaceVideo(track);
    if (rtc !== call) return;
    rtc.sharing = true; _paintControls(); _renderGrid();
}

async function _stopShare() {
    rtc.screenStream?.getTracks().forEach(t => t.stop()); rtc.screenStream = null; rtc.sharing = false;
    await _replaceVideo(rtc.stream?.getVideoTracks()[0] || null);
    _paintControls(); _renderGrid();
}

/** Swaps the outgoing video on every connection; a listener's receive-only video slot becomes send-receive to carry a share. */
async function _replaceVideo(track) {
    for (const {pc} of rtc.peers.values()) {
        const transceiver = pc.getTransceivers().find(t => t.receiver.track.kind == "video");
        if (!transceiver) continue;
        if (track && transceiver.direction == "recvonly") transceiver.direction = "sendrecv";
        try {await transceiver.sender.replaceTrack(track);} catch (err) {LOG.error(`Could not swap video: ${err}`);}
    }
}

function _renderBanners() {
    const host = state.root?.querySelector("#tmt-banners"); if (!host || !rtc) return;
    const banners = [];
    if (rtc.reconnecting) banners.push(`<div class="tmt-banner" role="status">${trUI("Trying to reconnect…")}</div>`);
    if (rtc.note) banners.push(`<div class="tmt-banner info">${states.esc(rtc.note)}</div>`);
    const recorders = (state.data?.people || []).filter(p => p.recording && !p.is_me).map(p => p.display_name);
    if (rtc.recorder) banners.push(`<div class="tmt-banner">${trUI("You are recording this call. The file is saved to your computer when you stop or leave.")}</div>`);
    if (recorders.length) banners.push(`<div class="tmt-banner">${trUI`${states.esc(recorders.join(", "))} ${englishSuffix(recorders.length, "is", "are")} recording this call on ${recorders.length > 1 ? trUI("their own computers") : trUI("their own computer")}.`}</div>`);
    const now = Date.now();
    const bad = [...rtc.degraded].filter(([, since]) => now - since > DEGRADED_AFTER_MS).map(([pid]) => _nameOf(pid));
    if (bad.length) banners.push(`<div class="tmt-banner">${trUI`Connection degraded with ${states.esc(bad.join(", "))}. ${
        rtc.stream?.getVideoTracks().some(t => t.enabled) ? `<button class="btn" id="tmt-audioonly">${trUI("Switch to audio only")}</button>` : trUI("Trying to reconnect…")}`}</div>`);
    host.innerHTML = banners.join("");
    host.querySelector("#tmt-audioonly")?.addEventListener("click", _ => {
        rtc.stream?.getVideoTracks().forEach(t => t.enabled = false); _paintControls(); _renderGrid(); _renderBanners();});
}

/** Tiles are kept between renders so a playing video is never torn down by a poll. */
function _renderGrid() {
    const grid = state.root?.querySelector("#tmt-grid"); if (!grid || !rtc) return;
    const ensure = (pid, local) => {
        let tile = rtc.tiles.get(pid);
        if (!tile) {
            tile = document.createElement("div");
            tile.className = `tmt-tile${local ? " me" : ""}`;
            tile.innerHTML = `<span class="av">${states.esc(_initial(_nameOf(pid)))}</span><video autoplay playsinline ${local ? "muted" : ""}></video>
                <span class="tmt-name">${states.esc(local ? trUI("You") : _nameOf(pid))}</span>`;
            rtc.tiles.set(pid, tile); grid.appendChild(tile);
        }
        return tile;
    };
    const paint = (tile, stream, enabled, sharing) => {
        const video = tile.querySelector("video");
        if (video.srcObject !== stream) video.srcObject = stream;
        const hasVideo = Boolean(stream) && stream.getVideoTracks().some(t => t.readyState == "live") && enabled;
        tile.classList.toggle("has-video", hasVideo);
        tile.classList.toggle("sharing", Boolean(sharing));
    };
    const mine = ensure(state.myId, true);
    const shown = rtc.sharing ? rtc.screenStream : rtc.stream;
    paint(mine, shown, rtc.sharing || Boolean(rtc.stream?.getVideoTracks().some(t => t.enabled)), rtc.sharing);
    for (const [pid, peer] of rtc.peers) paint(ensure(pid, false), peer.stream, true, false);
}

function _renderSide(full) {
    const side = state.root?.querySelector("#tmt-side"); if (!side) return;
    const data = state.data;
    if (full || !side.querySelector("#tmt-people")) side.innerHTML = `
        <div class="tmt-card"><div class="up t3">${trUI("In this call")}</div><div id="tmt-people"></div></div>
        <div class="tmt-card"><div class="up t3">${trUI("Chat — deleted when the call ends")}</div><div class="tmt-chat" id="tmt-chat"></div>
            <div class="tmt-add"><label class="tw-field grow">${trUI("Message")}<input aria-required="true" class="inp" id="tmt-chat-text" placeholder="${trUI("Message everyone in the call…")}" maxlength="500"></label></div>
            <button class="btn" id="tmt-chat-send">${trUI("Send")}</button></div>
        <div class="tmt-card"><div class="up t3">${trUI("Shared notes")}</div><div class="tmt-notes" id="tmt-notes"></div>
            <div class="tmt-add">
                <label class="tw-field grow">${trUI("Note")}<input aria-required="true" class="inp" id="tmt-note-text" placeholder="${trUI("Type a note…")}" maxlength="500"></label>
                <label class="tw-field" hidden>${trUI("Assignee")}<select data-optional class="inp" id="tmt-note-assignee" style="width:120px"><option value="">${trUI("Assign to…")}</option>${
                    data.people.map(p => `<option value="${states.esc(p.person_id)}">${states.esc(p.display_name)}</option>`).join("")}</select></label>
            </div>
            <div class="row" style="gap:6px"><button class="btn" data-add="note">${trUI("Add note")}</button>
                <button class="btn" data-add="action">${trUI("＋ Action")}</button><button class="btn" data-add="decision">${trUI("＋ Decision")}</button></div>
            <div class="sm t3">${trUI`Anyone in the call can edit. On ending, actions become tasks and everything is saved${
                data.room.task_ref ? trUI` to ${states.esc(data.room.task_ref)}` : trUI(" with the room")}. Your time in the call is logged for you.`}</div>
        </div>`;
    side.querySelector("#tmt-people").innerHTML = data.people.map(p => `<div class="tmt-person">
        <span class="av">${states.esc(_initial(p.display_name))}</span>
        <div><div style="font-size:12.5px">${states.esc(p.display_name)}${p.is_me ? trUI(" · you") : ""}${p.is_owner ? trUI(" · host") : ""}${p.hand_raised ? ` · <b class="tmt-hand">${trUI("hand up")}</b>` : ""}${p.recording ? ` · <b class="tmt-rec">${trUI("REC")}</b>` : ""}</div>
            <div class="tmt-sub">${p.local_time ? trUI`${states.esc(p.local_time)} local` : trUI("local time unknown")}${
                p.local_time && p.timezone ? " · " + states.esc(p.timezone) : ""}${
                p.asleep ? trUI(" · outside their hours — gets the notes in their brief") : ""}</div></div>
        ${p.hand_raised && data.is_owner && !p.is_me ? `<button class="btn" data-lower="${states.esc(p.person_id)}">${trUI("Lower")}</button>` : ""}
        <span class="tmt-chip ${p.in_call ? "in" : (p.asleep ? "asleep" : "invited")}">${p.in_call ? trUI("in call") : (p.asleep ? "asleep" : "invited")}</span></div>`).join("");
    for (const button of side.querySelectorAll("[data-lower]")) button.addEventListener("click", async _ => {
        if (await _call(API, "hand", {room_id: rtc.room_id, raised: false, target_person_id: button.getAttribute("data-lower")})) await _heartbeat();});

    const chat = side.querySelector("#tmt-chat"), atEnd = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 8;
    chat.innerHTML = (data.chat || []).length ? data.chat.map(m => `<div class="tmt-msg${m.person_id == state.myId ? " mine" : ""}">
        <b>${states.esc(m.person_id == state.myId ? trUI("You") : _nameOf(m.person_id))}</b> <span class="t3">${states.esc(locale.formatTime(m.created_at))} ${states.esc(userZone())}</span><br>${states.esc(m.text)}</div>`).join("") :
        `<div class="sm t3">${trUI("No messages yet.")}</div>`;
    if (atEnd) chat.scrollTop = chat.scrollHeight;

    const notes = side.querySelector("#tmt-notes");
    notes.innerHTML = data.notes.length ? data.notes.map(n => `<div class="tmt-line" data-line="${states.esc(n.line_id)}">
        <span class="tmt-kind ${n.kind}">${states.esc(statusLabel(n.kind))}</span>
        <span style="flex:1;word-break:break-word">${states.esc(n.text)}${n.assignee_person_id ? ` <span class="t3">→ ${states.esc(_nameOf(n.assignee_person_id))}</span>` : ""}</span>
        <span class="tmt-actions"><button data-edit="${states.esc(n.line_id)}">${trUI("Edit")}</button><button data-remove="${states.esc(n.line_id)}">✕</button></span></div>`).join("") :
        `<div class="sm t3">${trUI("Nothing yet. Type a note, or mark a line as an Action or a Decision.")}</div>`;
    for (const button of notes.querySelectorAll("[data-edit]")) button.addEventListener("click", _ => _editLine(button.getAttribute("data-edit")));
    for (const button of notes.querySelectorAll("[data-remove]")) button.addEventListener("click", async _ => {
        if (await _call(API, "note_edit", {room_id: rtc.room_id, line_id: button.getAttribute("data-remove"), remove: true})) await _heartbeat();});
    if (full) {
        const send = async _ => {
            const input = side.querySelector("#tmt-chat-text"); if (!input.value.trim()) return;
            if (await _call(API, "chat_send", {room_id: rtc.room_id, text: _text(input.value)})) {input.value = ""; await _heartbeat();}
        };
        side.querySelector("#tmt-chat-send").addEventListener("click", send);
        side.querySelector("#tmt-chat-text").addEventListener("keydown", event => {if (event.key == "Enter") send();});
        const assignee = side.querySelector("#tmt-note-assignee");
        for (const button of side.querySelectorAll("[data-add]")) button.addEventListener("click", async _ => {
            const kind = button.getAttribute("data-add"), input = side.querySelector("#tmt-note-text");
            if (kind == "action") assignee.closest("label").hidden = false;
            if (!input.value.trim()) {input.focus(); return;}
            const response = await _call(API, "note_add", {room_id: rtc.room_id, kind, text: _text(input.value),
                assignee_person_id: kind == "action" && assignee.value ? assignee.value : undefined});
            if (response) {input.value = ""; assignee.value = ""; await _heartbeat();}
        });
    }
}

async function _editLine(line_id) {
    const line = state.data.notes.find(n => n.line_id == line_id); if (!line) return;
    const row = state.root.querySelector(`[data-line="${CSS.escape(line_id)}"]`);
    row.innerHTML = `<label class="tw-field grow">${trUI("Edit note")}<input aria-required="true" class="inp" value="${states.esc(line.text)}" maxlength="500"></label><button class="btn pri" data-save="1">${trUI("Save")}</button><button class="btn" data-cancel="1">${trUI("Cancel")}</button>`;
    const input = row.querySelector("input"); input.focus();
    row.querySelector("[data-cancel]").addEventListener("click", _ => _renderSide());
    row.querySelector("[data-save]").addEventListener("click", async _ => {
        if (await _call(API, "note_edit", {room_id: rtc.room_id, line_id, text: _text(input.value)})) await _heartbeat();});
}

// ---------------------------------------------------------------------------
// leaving
// ---------------------------------------------------------------------------

async function _leaveClicked() {
    if (!rtc || rtc.ended) return;
    const draft = state.root.querySelector("#tmt-note-text")?.value.trim();
    if (draft && !window.confirm(trUI("You have a note you haven't added. Leave anyway?"))) return;
    await _finishCall("left");
}

/** Stop capture locally even if the server is unreachable. */
async function _teardownCall(silent) {
    if (!rtc) return;
    const call = rtc; rtc = null;
    call.ended = true; call.timers.forEach(clearInterval);
    if (call.recorder) _stopRecording(false, call).catch(err => LOG.error(`Could not save the recording: ${err}`));
    for (const {pc} of call.peers.values()) pc.close();
    call.stream?.getTracks().forEach(t => t.stop()); call.screenStream?.getTracks().forEach(t => t.stop());
    if (!silent) await _call(API, "leave", {room_id: call.room_id}, true);
    return call;
}

async function _finishCall(why) {
    if (!rtc || rtc.ended) return;
    const {root, surface, dock} = state;
    dock.remove();
    surface.hidden = false;
    if (root.hidden) root.remove();
    else {
        surface.replaceChildren(root);
        root.innerHTML = states.loading({rows: 2});
    }
    const call = await _teardownCall(why != "left");
    if (!root.isConnected || state.root !== root) return;
    const room = await _call(API, "room", {room_id: call.room_id}, true);
    if (!root.isConnected || state.root !== root) return;
    const seconds = Math.floor(Date.now()/1000) - call.joinedAt;
    const notes = room?.notes || [];
    state.view = "ended";
    state.root.innerHTML = `<div class="page tmt"><div class="tmt-card">
        <h2 class="disp" style="font-size:16px">${why == "dropped" ? trUI("You were disconnected") : trUI("You left the call")}${room?.room?.ended_at ? trUI(" — the call has ended") : ""}</h2>
        <div class="sm">${seconds >= 60 ? trUI`${_mins(seconds)} on the call${room?.room?.task_ref ? trUI` was logged to ${states.esc(room.room.task_ref)}` : trUI(" was logged to your timesheet")}.` : trUI("Calls under a minute aren't logged.")}</div>
        ${notes.length ? `<div class="up t3">${trUI`Notes${room.room.ended_at ? "" : trUI(" so far")}`}</div><div class="tmt-notes">${notes.map(n => `<div class="tmt-line">
            <span class="tmt-kind ${n.kind}">${states.esc(statusLabel(n.kind))}</span><span style="flex:1">${states.esc(n.text)}${n.assignee_person_id ? ` <span class="t3">→ ${states.esc(_nameOf(n.assignee_person_id))}</span>` : ""}${
                n.task_ref_created ? ` <span class="chip">${trUI`became ${states.esc(n.task_ref_created)}`}</span>` : ""}</span></div>`).join("")}</div>` : ""}
        <div class="row"><button class="btn pri" id="tmt-again">${trUI("Back to calls")}</button>
            ${!room?.room?.ended_at ? `<button class="btn" id="tmt-rejoin">${trUI("Rejoin")}</button>` : ""}</div></div></div>`;
    state.root.querySelector("#tmt-again").addEventListener("click", _ => _lobby());
    state.root.querySelector("#tmt-rejoin")?.addEventListener("click", _ => _enter(call.room_id));
}

// ---------------------------------------------------------------------------

async function _call(api, op, extra = {}, silent = false) {
    let response;
    try {
        const timeout = ["heartbeat", "signal_poll", "join"].includes(op) ? 8000 : 20000;
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${api}`, "GET", {op, ..._me(), ...extra},
            true, false, false, false, false, timeout);
    } catch (err) {response = null; LOG.error(`${api} op ${op} failed: ${err}`);}
    if (!response?.result) {
        if (!silent) states.toast({message: response?.reason || trUI`The ${api} service did not respond.`, ms: 8000});
        return null;
    }
    return response;
}

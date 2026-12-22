/** Run with node --test frontend/tests/telemeet.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

// Keep browser-only imports out of Node. Exercise the real screen lifecycle
// with an already joined room and observable track, connection and timer stops.
const source = readFileSync(new URL("../apps/teleworkr/js/screens/telemeet.mjs", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");

test("switching screens preserves the same call until logout", async () => {
    const stopped = [], requests = [];
    const track = kind => ({stop: () => stopped.push(kind)});
    const call = {room_id: "room", timers: ["heartbeat", "poll"],
        stream: {getTracks: () => [track("camera"), track("mic")]},
        screenStream: {getTracks: () => [track("share")]},
        peers: new Map([["other", {pc: {close: () => stopped.push("peer")}}]])};
    const element = () => ({isConnected: true, remove() {this.isConnected = false;}});
    const surface = {parentElement: {}, replaceChildren() {}}, root = element(), dock = element();
    const {showCall, render, stopCall} = runInNewContext(source +
        "\nstate = screen; rtc = call; ({showCall, render, stopCall});", {
        screen: {surface, root, dock}, call, window: {}, uiLanguage: "ja", clearInterval: id => stopped.push(id),
        session: {get: () => "viewer"}, APP_CONSTANTS: {API_PATH: "/apps/teleworkr"},
        apiman: {rest: async (url, method, req) => requests.push([req.op, req.room_id])}
    });

    assert.equal(showCall({}, true), false);
    for (let i = 0; i < 2; i++) {
        assert.equal(showCall(surface, false), true);
        assert.deepEqual([surface.hidden, root.hidden, dock.hidden], [false, true, false]);
        await render(surface);
        assert.deepEqual([surface.hidden, root.hidden, dock.hidden], [true, false, true]);
        assert.ok(root.isConnected && dock.isConnected);
    }
    assert.deepEqual(stopped, []);
    assert.deepEqual(requests, []);

    showCall(surface, false);
    await stopCall();
    await stopCall();
    assert.equal(showCall(surface, true), false);
    assert.ok(!root.isConnected && !dock.isConnected && !surface.hidden);
    assert.deepEqual(stopped.sort(), ["camera", "heartbeat", "mic", "peer", "poll", "share"]);
    assert.deepEqual(requests, [["leave", "room"]]);
});

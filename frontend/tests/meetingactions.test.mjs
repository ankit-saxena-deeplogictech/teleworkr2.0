import test from "node:test";
import assert from "node:assert/strict";
import {runMeetingAction} from "../apps/teleworkr/js/screens/meetingactions.mjs";

function createButton() {
    const fields = {disabled: false};
    return {
        isConnected: true, textContent: "Create", disabled: false, fields,
        form: {querySelector: () => fields},
        setAttribute(name, value) {this[name] = value;},
        removeAttribute(name) {delete this[name];}
    };
}

test("a pending calendar action ignores a second activation and locks the submitted draft", async () => {
    const button = createButton();
    let release, calls = 0;
    const create = () => runMeetingAction(button, "Creating…", () => {
        calls++;
        return new Promise(resolve => {release = resolve;});
    });
    const pending = create();
    assert.equal(button.disabled, true);
    assert.equal(button.fields.disabled, true);
    assert.equal(button.textContent, "Creating…");
    assert.equal(button["aria-busy"], "true");
    await create();
    assert.equal(calls, 1);
    release("saved");
    assert.equal(await pending, "saved");
    assert.equal(button["aria-busy"], undefined);
});

test("failed saves restore the original label and allow a deliberate retry", async () => {
    const button = createButton();
    await assert.rejects(runMeetingAction(button, "Creating…", async () => {throw new Error("offline");}), /offline/);
    assert.equal(button.fields.disabled, false);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "Create");
    assert.equal(button["aria-busy"], undefined);
    assert.equal(await runMeetingAction(button, "Creating…", async () => true), true);
});

test("a detached or disabled meeting control never starts an action", async () => {
    const button = createButton();
    button.disabled = true;
    await runMeetingAction(button, "Creating…", assert.fail);
    button.disabled = false;
    button.isConnected = false;
    await runMeetingAction(button, "Creating…", assert.fail);
});

test("an agenda row keeps cancellation disabled until the refreshed list arrives", async () => {
    const button = { ...createButton(), form: null, textContent: "Cancel meeting" };
    let refresh;
    const pending = runMeetingAction(button, "Cancelling…", () => new Promise(resolve => {refresh = resolve;}));
    assert.equal(button.textContent, "Cancelling…");
    await runMeetingAction(button, "Cancelling…", assert.fail);
    refresh();
    await pending;
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "Cancel meeting");
});

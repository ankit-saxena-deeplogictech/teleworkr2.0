import test from "node:test";
import assert from "node:assert/strict";
import {states} from "../apps/teleworkr/js/states.mjs";

// Supply just the keyboard and visibility interfaces used by the shared
// dialog helper. Native Tab still moves between ordinary adjacent controls.
function fixture(t) {
    const doc = new EventTarget();
    globalThis.document = doc;
    globalThis.getComputedStyle = element => ({visibility: element.visibility || "visible"});
    t.after(() => {delete globalThis.document; delete globalThis.getComputedStyle;});
    const button = (props={}) => ({
        isConnected: true, tabIndex: 0, focus() {doc.activeElement = this;},
        matches() {return !!this.disabled;}, closest() {return this.inert;},
        getClientRects() {return this.hidden ? [] : [{}];}, ...props
    });
    const panel = items => ({isConnected: true, querySelectorAll: () => items});
    const press = (key, options={}) => {
        const event = Object.assign(new Event("keydown", {cancelable: true}), {key, ...options});
        doc.dispatchEvent(event);
        return event.defaultPrevented;
    };
    return {doc, button, panel, press};
}

test("modal Tab wraps around available controls and adapts to newly rendered results", t => {
    const {doc, button, panel, press} = fixture(t);
    const opener = button(), cancel = button(), retry = button();
    opener.focus();
    const items = [button({disabled: true}), button({hidden: true}), cancel, button({inert: true}),
        button({tabIndex: -1}), button({visibility: "hidden"})];
    const release = states.trapFocus(panel(items));
    assert.equal(doc.activeElement, cancel);
    assert.equal(press("Tab"), true);
    assert.equal(doc.activeElement, cancel);
    items.push(retry);
    assert.equal(press("Tab"), false);
    assert.equal(press("Tab", {shiftKey: true}), true);
    assert.equal(doc.activeElement, retry);
    assert.equal(press("Tab"), true);
    assert.equal(doc.activeElement, cancel);
    release();
    assert.equal(doc.activeElement, opener);
    assert.equal(press("Tab"), false);
});

test("Escape dismisses only the upper dialog and restores its opener", t => {
    const {doc, button, panel, press} = fixture(t);
    const opener = button(), close = button(), query = button(), cancel = button();
    opener.focus();
    const outer = states.trapFocus(panel([close, query]), {initial: query, onEscape: () => outer()});
    const inner = states.trapFocus(panel([cancel]), {onEscape: () => inner()});
    assert.equal(press("Escape", {isComposing: true}), false);
    assert.equal(doc.activeElement, cancel);
    assert.equal(press("Escape"), true);
    assert.equal(doc.activeElement, query);
    assert.equal(press("Escape"), true);
    assert.equal(doc.activeElement, opener);
    assert.equal(press("Escape"), false);
});

test("navigation can transfer focus without restoring a stale trigger", t => {
    const {doc, button, panel, press} = fixture(t);
    const opener = button(), destination = button();
    const release = states.trapFocus(panel([button()]), {opener});
    destination.focus();
    release(false);
    release();
    assert.equal(doc.activeElement, destination);
    const removed = panel([button()]);
    states.trapFocus(removed);
    removed.isConnected = false;
    assert.equal(press("Tab"), false);
});

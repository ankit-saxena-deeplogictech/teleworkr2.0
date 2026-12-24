import test from "node:test";
import assert from "node:assert/strict";
import {timeline, updateNow} from "../apps/teleworkr/js/screens/teamtimeline.mjs";

const date = "2026-12-24", start = Date.parse(date) / 60000;
const span = (from, to) => ({from: start + from*60, to: start + to*60});
const member = (person_id, from, to) => ({person_id, workday: true, span: span(from, to)});

test("E3 highlights shared hours only for available people and escapes roster names", () => {
    const board = {span: span(10, 12), per_person: [member("a", 6, 12), member("b", 8, 15),
        {...member("c", 10, 17), unavailable_half: "am", kind: "travel"},
        {person_id: "d", reason: "on_leave"}, {person_id: "e", reason: "undeclared"}]};
    const html = timeline(board, date, {a: "<Ada>"});
    assert.match(html, /&lt;Ada&gt;/);
    assert.match(html, /Travel · On leave · Morning/);
    assert.match(html, /Working hours not declared/);
    assert.match(html, /tm-band tm-part" title="08:00–10:00 UTC · Available 2/);
    assert.equal(html.match(/tm-band tm-full" title="10:00–12:00 UTC · Available 3/g).length, 4);
    assert.match(html, /10:00–12:00 · Available 3\/5/);
});

test("E3 clips night shifts at UTC boundaries without implying false overlap", () => {
    const html = timeline({span: null, per_person: [member("a", -3, 6), member("b", 18, 26)]}, date, {});
    assert.match(html, /tm-before/);
    assert.match(html, /tm-after/);
    assert.match(html, /left:0%;width:25%/);
    assert.match(html, /left:75%;width:25%/);
    assert.match(html, /No shared window on this date/);
    assert.doesNotMatch(html, /tm-band tm-(full|part)/);
});

test("E3 updates the UTC marker and hides it on a different day", () => {
    const mark = {style: {}}, text = {};
    const root = {querySelector: selector => selector == "[data-tm-now]" ? mark : text};
    const original = Date.now;
    try {
        Date.now = () => Date.parse(date + "T12:00:00Z");
        updateNow(root, date);
        assert.equal(mark.style.left, "50%");
        assert.equal(text.textContent, "Now 12:00 UTC");
        updateNow(root, "2026-12-25");
        assert(mark.hidden && text.hidden);
    } finally {Date.now = original;}
});

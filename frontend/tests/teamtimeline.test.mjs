import test from "node:test";
import assert from "node:assert/strict";
import {timeline, roleGroups, groupedRows, updateNow, utcProposal} from "../apps/teleworkr/js/screens/teamtimeline.mjs";
import {setUserZone} from "../apps/teleworkr/js/timezone.mjs";

const date = "2026-12-24", start = Date.parse(date) / 60000;
const span = (from, to) => ({from: start + from*60, to: start + to*60});
const member = (person_id, from, to) => ({person_id, workday: true, span: span(from, to)});

test("E3 highlights shared hours only for available people and escapes roster names", () => {
    const board = {span: span(10, 12), per_person: [member("a", 6, 12), member("b", 8, 15),
        {...member("c", 10, 17), unavailable_half: "am", kind: "travel"},
        {person_id: "d", reason: "on_leave"}, {person_id: "e", reason: "undeclared"}]};
    const html = timeline(board, date, {a: "<Ada>"}, "UTC");
    assert.match(html, /&lt;Ada&gt;/);
    assert.match(html, /Travel · On leave · Morning/);
    assert.match(html, /Working hours not declared/);
    assert.match(html, /tm-band tm-part" title="08:00–10:00 UTC · Available 2/);
    assert.equal(html.match(/tm-band tm-full" title="10:00–12:00 UTC · Available 3/g).length, 4);
    assert.match(html, /10:00–12:00 · Available 3\/5/);
});

test("E3 clips night shifts at UTC boundaries without implying false overlap", () => {
    const html = timeline({span: null, per_person: [member("a", -3, 6), member("b", 18, 26)]}, date, {}, "UTC");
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
        updateNow(root, date, "UTC");
        assert.equal(mark.style.left, "50%");
        assert.equal(text.textContent, "Now 12:00 UTC");
        updateNow(root, "2026-12-25", "UTC");
        assert(mark.hidden && text.hidden);
    } finally {Date.now = original;}
});

test("E3 renders local spans and marks today across the UTC date boundary", () => {
    const mark = {style: {}}, text = {};
    const root = {querySelector: selector => selector == "[data-tm-now]" ? mark : text};
    const original = Date.now;
    try {
        setUserZone("Asia/Kolkata");
        const html = timeline({span: span(0.5, 6.5), per_person: [member("a", 0.5, 6.5), member("b", -6, 15)]}, date, {});
        assert.match(html, /06:00–12:00 Asia\/Kolkata · Available 2/);
        assert.match(html, /left:25%;width:25%/);
        assert.match(html, /2026-12-23 23:30–20:30/);
        Date.now = () => Date.parse("2026-12-23T21:30Z");
        updateNow(root, date);
        assert.equal(mark.style.left, "12.5%");
        assert.equal(text.textContent, "Now 03:00 Asia/Kolkata");
        updateNow(root, "2026-12-23");
        assert(mark.hidden && text.hidden);
    } finally {Date.now = original; setUserZone(null);}
});

test("E3 follows elapsed time on shorter and longer local days", () => {
    const mark = {style: {}}, text = {};
    const root = {querySelector: selector => selector == "[data-tm-now]" ? mark : text};
    const original = Date.now;
    try {
        for (const [day, now, time] of [["2026-03-08", "16:30", "12:30"], ["2026-11-01", "16:30", "11:30"]]) {
            Date.now = () => Date.parse(day + "T" + now + "Z");
            updateNow(root, day, "America/New_York");
            assert.equal(mark.style.left, "50%");
            assert.equal(text.textContent, "Now " + time + " America/New_York");
        }
    } finally {Date.now = original;}
});

test("E3 proposals preserve local input across midnight and reject ambiguous hours", () => {
    assert.deepEqual(utcProposal(date, "09:00", "11:00", "Asia/Kolkata"), {from: "03:30", to: "05:30"});
    assert.deepEqual(utcProposal("2026-03-07", "22:00", "03:00", "America/New_York"), {from: "03:00", to: "07:00"});
    assert.equal(utcProposal("2026-11-01", "01:30", "03:00", "America/New_York"), null);
    assert.equal(utcProposal("2026-03-08", "02:30", "03:00", "America/New_York"), null);
});

test("E3 shares one alphabetical role order across the chart and person rows", () => {
    const people = [["8","Zara","employee"], ["7","Alice","employee"], ["1","Vic","guest"],
        ["6","Sol","lead"], ["2","Zoë","admin"], ["5","Ana","hr"], ["4","alice","employee"],
        ["3","  álba","employee"]].map(([person_id,display_name,role]) => ({person_id,display_name,role}));
    const groups = roleGroups(people);
    assert.deepEqual(groups.map(group => group.label), ["Org Admin", "HR", "Team Lead", "Employee", "Guest / Contractor"]);
    assert.deepEqual(groups.flatMap(group => group.people.map(p => p.person_id)), ["2","5","6","3","4","7","8","1"]);
    const html = timeline({per_person: people}, date, {}, "UTC", groups);
    const roster = groupedRows(groups, p => `<b>${p.person_id}</b>`);
    const ids = markup => [...markup.matchAll(/<b>(\d+)<\/b>/g)].map(m => m[1]);
    assert.deepEqual(ids(html), ids(roster));
    assert.equal(ids(html).length, people.length);
    assert.equal(roleGroups(people.slice(0, 1)).length, 1);
    assert.deepEqual(roleGroups([]), []);
});

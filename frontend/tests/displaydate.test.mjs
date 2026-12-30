import test from "node:test";
import assert from "node:assert/strict";
import {shortDate, fullDate, weekdayDate, weekRange} from "../apps/teleworkr/js/displaydate.mjs";
import {taskDue} from "../apps/teleworkr/js/taskdue.mjs";
import {localDate} from "../apps/teleworkr/js/timezone.mjs";

test("plain dates and task deadlines use the same short labels without losing the calendar day", () => {
    const today = "2028-02-27", date = "2028-02-29";
    assert.equal(shortDate(date, today), "Feb 29");
    assert.equal(weekdayDate(date, today), "Tue, Feb 29");
    assert.equal(fullDate(date), "Feb 29, 2028");
    assert.equal(taskDue({due_date: date}, today).short, shortDate(date, today));
    assert.equal(taskDue({due_date: date}, today).date, fullDate(date));
    for (const invalid of [null, undefined, 20280229, "2027-02-29", "2028-02-29T00:00:00Z", "<img>"]) {
        assert.equal(shortDate(invalid, today), "");
        assert.equal(fullDate(invalid), "");
    }
});

test("a profile's current year controls whether a short date needs a year", () => {
    const instant = Date.parse("2026-12-31T20:00:00Z") / 1000;
    const date = "2027-01-01";
    assert.equal(shortDate(date, localDate(instant, "America/New_York")), "Jan 1, 2027");
    assert.equal(shortDate(date, localDate(instant, "Asia/Kolkata")), "Jan 1");
});

test("Calendar and Timesheet week headings distinguish weeks spanning New Year", () => {
    const today = "2026-12-30";
    assert.equal(weekRange("2026-12-21", today), "Dec 21 – Dec 27");
    assert.equal(weekRange("2026-12-28", today), "Dec 28, 2026 – Jan 3, 2027");
    assert.equal(weekRange("2027-01-04", today), "Jan 4 – Jan 10, 2027");
});

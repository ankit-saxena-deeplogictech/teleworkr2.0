import test from "node:test";
import assert from "node:assert/strict";
import {dayStart, localClock, localDate, localEpoch, setUserZone, shiftDate, userZone} from "../apps/teleworkr/js/timezone.mjs";

test("profile changes control both display and input, without shifting plain due dates", () => {
    const device = userZone();
    const instant = Date.parse("2026-12-31T19:00:00Z")/1000;
    try {
        setUserZone("Asia/Kolkata");
        assert.equal(localDate(instant), "2027-01-01");
        assert.equal(localClock(instant), "00:30");
        assert.equal(localEpoch("2027-01-01", "00:30"), instant);
        assert.equal(localClock(instant, "UTC"), "19:00");
        setUserZone("America/Los_Angeles");
        assert.equal(localDate(instant), "2026-12-31");
        assert.equal(localClock(instant), "11:00");
        assert.equal(shiftDate("2027-01-01", -1), "2026-12-31");
        setUserZone("unknown/invalid");
        assert.equal(userZone(), device);
    } finally { setUserZone(null); }
});

test("calendar uses the actual length of a day and rejects non-unique wall times", () => {
    const zone = "America/New_York";
    assert.equal(localEpoch("2026-03-08", "02:30", zone), null);
    assert.equal(localEpoch("2026-11-01", "01:30", zone), null);
    for (const [date, hours] of [["2026-03-08", 23], ["2026-11-01", 25]])
        assert.equal(dayStart(shiftDate(date, 1), zone) - dayStart(date, zone), hours*3600);
    assert.equal(localClock(dayStart("2026-09-06", "America/Santiago"), "America/Santiago"), "01:00");
});

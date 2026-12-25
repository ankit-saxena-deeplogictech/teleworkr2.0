import test from "node:test";
import assert from "node:assert/strict";
import {distribution} from "../apps/teleworkr/components/distribution/distribution.mjs";

test("private participation shows live progress and the shortfall at close", () => {
    const participation = {required: 5, responded: 4, remaining: 1};
    const render = status => distribution.participation({floor: 5, survey: {status}, participation});
    assert.match(render("published"), /4 of 5 responses · 1 more response needed/);
    assert.match(render("published"), /value="4" max="5"/);
    assert.match(render("closed"), /1 response short at close/);
    assert.doesNotMatch(render("closed"), /more response needed/);
});

test("tiny anonymous audiences and ordinary invitees see no participation count", () => {
    const survey = {status: "closed"};
    const participation = {required: 5, responded: null, remaining: null, audience_too_small: true};
    const tiny = distribution.participation({floor: 5, participation, survey});
    assert.match(tiny, /At least 5 invitees required/);
    for (const html of [tiny, distribution.participation({floor: 5, survey})])
        assert.doesNotMatch(html, /<progress|of 5 responses|undefined|null/);
});

test("an unanswered attributed question is distinct from a suppressed private question", () => {
    const question = {text: "Team feedback", counts: []};
    assert.match(distribution.question({...question, responded: 0}), /No answers recorded/);
    assert.match(distribution.question({...question, responded: null, suppressed: true}), /Fewer than five/);
});

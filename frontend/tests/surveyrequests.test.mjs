import test from "node:test";
import assert from "node:assert/strict";
import {resultParams, submitSurvey} from "../apps/teleworkr/js/surveyrequests.mjs";

test("survey codes survive JSON decoding on results GET and refresh", () => {
    for (const code of ["null", "true", "9007199254740993", "check-in"]) {
        const params = resultParams(code, 3);
        assert.equal(JSON.parse(params.survey_code), code);
        assert.equal(params.version, 3);
    }
});

const params = {survey_code: "culture", survey_version: 2, token: "resume-token"};
const survey = {survey_code: "culture", version: 2};
test("a lost reply can be confirmed without a second submission", async () => {
    const calls = [];
    const receipt = {survey, progress: {submitted: true}, results_visibility: "Survey owner only"};
    const result = await submitSurvey(params, async (op, data) => {
        calls.push(op);
        assert.deepEqual(data, params);
        if (op == "submit") throw new Error("Connection lost");
        return receipt;
    });
    assert.equal(result, receipt);
    assert.deepEqual(calls, ["submit", "survey"]);
});

test("a draft or submission for a different run cannot confirm a failed submit", async () => {
    for (const current of [{survey, progress: {submitted: false}}, null,
        {survey: {...survey, version: 3}, progress: {submitted: true}},
        {survey: {...survey, survey_code: "different"}, progress: {submitted: true}}]) {
        await assert.rejects(submitSurvey(params, async op => {
            if (op == "submit") throw new Error("Submit failed");
            return current;
        }), /Submit failed/);
    }
});

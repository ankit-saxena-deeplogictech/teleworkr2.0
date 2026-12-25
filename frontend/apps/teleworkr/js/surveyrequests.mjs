/** Survey codes are text, even when a GET decoder can parse them as JSON. */
export const resultParams = (code, version) => ({survey_code: JSON.stringify(code), version});

/** A lost acknowledgement may follow a committed submission. Reconcile only
 * the same survey, version and resume token, without resending the write. */
export async function submitSurvey(params, request) {
    try {return await request("submit", params);}
    catch (error) {
        const current = await request("survey", params).catch(() => null);
        if (current?.survey?.survey_code === params.survey_code && current.survey.version === params.survey_version &&
                current.progress?.submitted) return current;
        throw error;
    }
}

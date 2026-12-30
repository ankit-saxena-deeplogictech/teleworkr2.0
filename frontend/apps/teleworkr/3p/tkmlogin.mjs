/**
 * Tekmonks Unified Login support file. 
 * (C) 2023 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const UNIFIED_LOGIN_BASE_URL = "https://login.tekmonks.com";

/**
 * Logs a user in
 * @param {string} appname The application name
 * @param {string} redirect The URL to redirect to, post login result (can be on success or failure, the URL must check that)
 * @param {string} otkapi The URL for the backend API to generate an OTK 
 * @param {string} bgcolor Optional: The background color for the login page
 * @param {string} unifiedloginbaseurl Optional: The URL to the Tekmonks Unified Login app
 * @returns Redirects to login app.
 */
async function login(appname, redirect, otkapi, bgcolor, unifiedloginbaseurl=UNIFIED_LOGIN_BASE_URL) {
    // get the OTK key from the backend as it is needed for verification later
    let callotkapi;
    try {
        const url = new URL(otkapi, window.location.href);
        const key = url.searchParams.get("x-api-key");
        url.searchParams.delete("x-api-key");
        callotkapi = await fetch(url.href, {headers: key ? {"X-API-Key": key} : {},
            cache: "no-store", redirect: "error", referrerPolicy: "no-referrer"});
    } catch {console.error("OTK API failed for Tekmonks Unified Login."); return;}
    if (!callotkapi?.ok) {console.error(`OTK API failed for Tekmonks Unified Login. The status was ${callotkapi?.status}.`); return;}
    const onetimekey = (await callotkapi.json()).otk; if (!onetimekey) {
        console.error(`OTK API failed for Tekmonks Unified Login, error was undefined OTK.`); return; }

    // call tekmonks unified login
    const search = `an=${encodeURIComponent(appname)}&rdr=${encodeURIComponent(redirect)}&otk=${encodeURIComponent(onetimekey)}${bgcolor?`&bgc=${encodeURIComponent(bgcolor)}`:""}${APP_CONSTANTS.TKMLOGINAPP_DISABLE_MFA?`&${APP_CONSTANTS.TKMLOGINAPP_DISABLE_MFA_KEY}=${APP_CONSTANTS.TKMLOGINAPP_DISABLE_MFA}`:""}`;
    window.location.replace(`${unifiedloginbaseurl}?${search}`);
}

/**
 * Verifies a successful login via the Tekmonks Unified Login app.
 * @param {string} verifyapi The backend API which can verify the JWT token from Tekmonks Unified Login app
 * @param {string} resulturl The URL with the result - optional, if not provided then window.location is used
 * @param {string} apiKey The workspace API key
 * @returns The verification response and token headers for the session manager, or false on failure.
 */
async function verify(verifyapi, resulturl, apiKey) {
    try {
        const jwt = new URL(resulturl || window.location.href).searchParams.get("jwt");
        const endpoint = new URL(verifyapi);
        // Older copies of the callback page pass a GET URL with the key embedded.
        const key = apiKey || endpoint.searchParams.get("x-api-key");
        if (!jwt || !key) return false;
        endpoint.pathname = endpoint.pathname.replace(/\/login$/, "/loginpost");
        endpoint.search = endpoint.hash = "";
        const result = await fetch(endpoint.href, {
            method: "POST", redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
            headers: {"X-API-Key": key, "Content-Type": "application/json", Accept: "application/json"},
            body: JSON.stringify({op: "verify", jwt})
        });
        if (!result.ok) return false;
        return {url: endpoint.href, response: await result.json(), headers: Object.fromEntries(result.headers)};
    } catch {
        // Provider assertions and transport errors must stay out of client logs.
        return false;
    }
}

export const tkmlogin = {login, verify};
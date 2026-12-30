/**
 * Teleworkr API client - the framework's apimanager with array request values made GET-safe.
 * The framework's GET encoder cannot carry an array (it keeps one element, and the server's query
 * decoder keeps one value per key anyway). The decoder JSON.parses every value though, so we send
 * each array as a single JSON string and the backend sees a real array again.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {trUI} from "./messages.mjs";
import {apimanager as frameworkApiman} from "/framework/js/apimanager.mjs";
import {router} from "/framework/js/router.mjs";

const _arraysAsJSON = req => req && typeof req == "object" && !Array.isArray(req) ?
    Object.fromEntries(Object.entries(req).map(([key, val]) => [key, Array.isArray(val) ? JSON.stringify(val) : val])) : req;

const localized = response => response?.result === false && typeof response.reason == "string" ?
    {...response, reason: trUI(response.reason)} : response;

const apiman = {...frameworkApiman,
    async rest(urlOrOptions, type, req, ...rest) {
        const response = await frameworkApiman.rest(urlOrOptions, type, _arraysAsJSON(req), ...rest);
        // Localise known validation messages only. Leave successful response data untouched.
        return localized(response);
    }};

/** The framework logs request bodies on transport failure. Keep private files,
 * task contents and account operations out of those logs, including retries. */
export async function postPrivate(path, request) {
    const expired = () => ({result: false, code: "session_expired", retryable: false,
        reason: trUI("Sign in again to continue.")});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
        const target = new URL(path);
        if (!target.href.startsWith(APP_CONSTANTS.API_PATH + "/") || target.search || target.hash) return null;
        const url = router.getBalancedURL(target.href);
        const token = apiman.getJWTToken(url), key = apiman.getAPIKeyFor(url);
        if (!token || !key) return expired();
        const response = await fetch(url, {
            method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
            signal: controller.signal, body: JSON.stringify(request),
            headers: {"Content-Type": "application/json", Accept: "application/json",
                Authorization: "Bearer " + token, [APP_CONSTANTS.KEY_HEADER]: key}
        });
        if (response.status == 401 || response.status == 403) return expired();
        if (!response.ok) return null;
        return localized(await response.json());
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export {apiman};

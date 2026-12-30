/** Shared by the request handlers and the production preflight.
 * (C) 2026 TekMonks. All rights reserved.
 */
const validToken = value => typeof value === "string" && /^[!-~]+$/.test(value);
const matches = (org, env) => !!org && org === env.TELEWORKR_IDP_ORG && org === org.trim();

exports.endpoint = function(value) {
    if (!value || /[\s?#\\]/.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.protocol === "https:" && !url.username && !url.password) return url;
    } catch { /* Never disclose URLs or credentials in diagnostics. */ }
    return null;
};

exports.outbound = function(org, verifier, env=process.env) {
    const token = env.TELEWORKR_IDP_REVOKE_TOKEN;
    if (!matches(org, env) || !validToken(token) || token === env.TELEWORKR_IDP_EVENTS_TOKEN) return null;
    const url = exports.endpoint(env.TELEWORKR_IDP_REVOKE_URL);
    const login = exports.endpoint(verifier);
    if (!url || !login || url.href.replace(/\/+$/, "") === login.href.replace(/\/+$/, "")) return null;
    return {url, token};
};

exports.inbound = function(org, env=process.env) {
    const token = env.TELEWORKR_IDP_EVENTS_TOKEN;
    if (!matches(org, env) || !validToken(token) || token.length < 32 || token === env.TELEWORKR_IDP_REVOKE_TOKEN)
        return null;
    return token;
};

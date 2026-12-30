/** Private channels for provider assertions and revocation credentials.
 * Legacy Monkshu launchers can disable default TLS verification globally.
 * Always require a trusted certificate here and refuse redirects.
 * (C) 2026 TekMonks. All rights reserved.
 */
const {Agent, fetch} = require("undici");
const dispatcher = new Agent({connect: {rejectUnauthorized: true}, maxResponseSize: 256*1024});

exports.fetch = async function(endpoint, options={}) {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
        throw new Error("The identity service must use HTTPS.");
    const response = await fetch(url, {...options, dispatcher, redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(5000)});
    if (!response.ok) await response.body?.cancel();
    return response;
};

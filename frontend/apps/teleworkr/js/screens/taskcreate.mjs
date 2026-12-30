/** D1 keeps one retry key per pending submission, in memory only.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {clientEventId} from "../clientevent.mjs";

export function taskSubmitter(post, nextId=clientEventId) {
    let pending;
    return async task => {
        const input = JSON.stringify(task);
        if (pending?.input !== input) pending = {input, key: nextId()};
        const submission = pending;
        const request = {op: "create", idempotency_key: submission.key, task};
        const send = async () => {
            try {return await post(request);}
            catch {return null;}
        };
        let response = await send();
        // A dropped response can follow a committed write. Retry once, then
        // retain the key if the user submits this unchanged form again.
        if (!response || response.retryable) response = await send();
        if (response?.result && pending === submission) pending = null;
        return response;
    };
}

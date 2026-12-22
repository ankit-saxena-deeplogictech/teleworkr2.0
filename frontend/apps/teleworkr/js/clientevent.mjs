/** A retry key for clock and time entries. randomUUID requires a secure
 * context. getRandomValues is also available on HTTP intranet deployments. */
export function clientEventId(source=crypto) {
    if (source.randomUUID) return source.randomUUID();
    return Array.from(source.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

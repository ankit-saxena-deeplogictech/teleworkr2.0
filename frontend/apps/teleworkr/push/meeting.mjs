/** Meeting alerts shared by the shell, the bell and the opt-in push worker. */
import {safeZone, userZone} from "../js/timezone.mjs";

export const meetingCategories = {
    interview_cancelled: {label: "Interview cancelled", mutable: true},
    meeting_scheduled: {label: "Meeting scheduled", mutable: true},
    meeting_starting: {label: "Meeting starting soon", mutable: true},
    meeting_started: {label: "Call started", mutable: true}
};

// In-app alerts use the current profile. A background worker has no session,
// so push deliveries carry the recipient's zone at send time.
export function meetingAlert(row, zone = row.timezone) {
    if (!Object.hasOwn(meetingCategories, row.category)) return null;
    let data = row.payload;
    if (typeof data == "string") try {data = JSON.parse(data);} catch {return null;}
    if (!data?.title) return null;
    const date = new Date(data.starts_at * 1000);
    const timeZone = safeZone(zone) || userZone();
    const when = row.category != "meeting_started" && Number.isFinite(date.getTime()) ?
        " · " + date.toLocaleString(row.language || undefined,
            {timeZone, month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"}) + " " + timeZone : "";
    return {heading: row.label || meetingCategories[row.category].label, body: String(row.body || data.title) + when,
        tag: "teleworkr-meeting-" + row.notification_id, expired: data.ends_at * 1000 <= Date.now()};
}

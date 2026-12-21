/** Meeting alerts shared by the shell, the bell and the opt-in push worker. */
export const meetingCategories = {
    interview_cancelled: {label: "Interview cancelled", mutable: true},
    meeting_scheduled: {label: "Meeting scheduled", mutable: true},
    meeting_starting: {label: "Meeting starting soon", mutable: true},
    meeting_started: {label: "Call started", mutable: true}
};

export function meetingAlert(row) {
    if (!Object.hasOwn(meetingCategories, row.category)) return null;
    let data = row.payload;
    if (typeof data == "string") try {data = JSON.parse(data);} catch {return null;}
    if (!data?.title) return null;
    const date = new Date(data.starts_at * 1000);
    const when = row.category != "meeting_started" && Number.isFinite(date.getTime()) ?
        " · " + date.toLocaleString(row.language || undefined, {month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"}) : "";
    return {heading: row.label || meetingCategories[row.category].label, body: String(row.body || data.title) + when,
        tag: "teleworkr-meeting-" + row.notification_id, expired: data.ends_at * 1000 <= Date.now()};
}

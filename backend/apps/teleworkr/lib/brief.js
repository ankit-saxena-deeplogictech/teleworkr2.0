/**
 * B4 — the clock-in brief. The overnight backlog, ranked not by recency but by
 * whether the other person is awake. Four buckets in priority order: blocks
 * you, needs a reply, moved, decided — anything else is noise and belongs in
 * F3. Rules-based on purpose: explainability is what makes it trusted.
 *
 * States: quiet (nothing to say, one line), normal, heavy (>15 items, grouped),
 * chronological (no declared window — ranking by "who's awake" is unavailable,
 * so the feed falls back to plain time order).
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const profiletime = require(`${TELEWORKR_CONSTANTS.LIBDIR}/profiletime.js`);
const taskVisibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const windows = require(`${TELEWORKR_CONSTANTS.LIBDIR}/windows.js`);
const notifications = require(`${TELEWORKR_CONSTANTS.LIBDIR}/notifications.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

const BUCKETS = Object.freeze({BLOCKS_YOU: "blocks_you", NEEDS_REPLY: "needs_reply",
    MOVED: "moved", DECIDED: "decided"});
const _now = () => Math.floor(Date.now()/1000);

// Resolve generated phrases for the same recipient as the queued alerts.
// Comments, block reasons, names and task references remain user data.
const COPY = {
    en: {someone: "someone", reassigned: "reassigned", blocked: name => `blocked by ${name}`,
        reply: name => `Reply to ${name} while they're awake`, unblock: ref => `Unblock ${ref}`, next: ref => `Then ${ref}`,
        status: {to_do: "To do", in_progress: "In progress", in_review: "In review", done: "Done", blocked: "Blocked"}},
    hi: {someone: "कोई अन्य व्यक्ति", reassigned: "काम फिर से सौंपा गया", blocked: name => `${name} के कारण काम रुका है`,
        reply: name => `${name} को उपलब्ध रहते हुए जवाब दें`, unblock: ref => `${ref} की रुकावट दूर करें`, next: ref => `फिर ${ref}`,
        status: {to_do: "करना है", in_progress: "जारी है", in_review: "समीक्षा में", done: "पूर्ण", blocked: "अवरुद्ध"}},
    ja: {someone: "他のユーザー", reassigned: "担当者が変更されました", blocked: name => `${name} の対応待ちです`,
        reply: name => `${name} が対応可能なうちに返信`, unblock: ref => `${ref} のブロックを解除`, next: ref => `次に ${ref}`,
        status: {to_do: "未着手", in_progress: "進行中", in_review: "レビュー中", done: "完了", blocked: "ブロック中"}}
};

/**
 * The brief for a person: overnight task items in their four buckets, queued
 * notifications, the day strip, and the suggested order. Everything is read
 * from data the person can already open themselves — nothing new, just ordered
 * by who is awake (B4 #4).
 *
 * @param {object} request {org_id, person_id, since}
 * @returns {object} {state, since, items, notifications, summary, suggested_order}
 */
exports.briefAsync = async function(request) {
    const {org_id, person_id} = request;
    const now = _now();
    const since = request.since || await _lastClockInAsync(org_id, person_id) || now - 24*3600;

    const scope = await taskVisibility.scopeAsync(org_id, person_id);
    const mine = await _myTasksAsync(org_id, person_id, scope);
    const language = await languages.preferenceAsync(org_id, person_id) || "en";
    const copy = COPY[language];

    const items = [
        ...await _blockEventsAsync(org_id, person_id, mine, since, copy, scope),
        ...await _commentItemsAsync(org_id, person_id, mine, since, copy),
        ...await _statusItemsAsync(org_id, person_id, mine, since, copy),
        ...await _assignedItemsAsync(org_id, person_id, mine, since, copy)];
    items.sort((a, b) => a.at - b.at);

    const today = await profiletime.dateAsync(org_id, person_id);
    const summary = {
        meetings: 0,     // honest zero until the calendar exists
        blocked_tasks: mine.filter(task => task.status == "blocked").length,
        due_today: mine.filter(task => task.due_date == today && task.status != "done").length,
        overdue: mine.filter(task => task.due_date && task.due_date < today &&
            task.status != "done" && task.status != "blocked").length};

    // no declared window -> "who's awake" cannot be computed; plain chronological fallback
    const ownWindow = await windows.windowAsOfAsync(org_id, person_id, today);
    if (!ownWindow) return {state: "chronological", since, items, notifications:
        await notifications.briefQueueAsync(org_id, person_id, language), summary: null, suggested_order: null};

    return {state: items.length > 15 ? "heavy" : (items.length ? "normal" : "quiet"),
        since, items, notifications: await notifications.briefQueueAsync(org_id, person_id, language),
        summary, suggested_order: _suggestedOrder(items, copy)};
}

/** Rules, not a model (B4 open): reply to who's awake, then unblock, then the rest. */
function _suggestedOrder(items, copy) {
    const suggested = [];
    const awakeReplies = items.filter(item =>
        item.bucket == BUCKETS.NEEDS_REPLY && item.other_availability?.online_now);
    for (const item of awakeReplies.slice(0, 3)) suggested.push(
        {task_ref: item.task_ref, action: copy.reply(item.by_name)});
    for (const item of items.filter(item => item.bucket == BUCKETS.BLOCKS_YOU)
        .slice(0, 3 - suggested.length)) suggested.push(
        {task_ref: item.task_ref, action: copy.unblock(item.task_ref)});
    for (const item of items.filter(item =>
        !awakeReplies.includes(item) && item.bucket != BUCKETS.BLOCKS_YOU)
        .slice(0, 3 - suggested.length)) suggested.push(
        {task_ref: item.task_ref, action: copy.next(item.task_ref)});
    return suggested;
}

async function _lastClockInAsync(org_id, person_id) {
    const rows = await dblayer.getQueryOrThrow(
        `SELECT MAX(started_at) AS last FROM time_entry_event
            WHERE org_id=? AND person_id=? AND started_at IS NOT NULL AND started_at <= ?`,
        [org_id, person_id, _now()]);
    return rows[0].last || null;
}

async function _myTasksAsync(org_id, person_id, scope) {
    const visible = scope.clause("t");
    return await dblayer.getQueryOrThrow(
        `SELECT t.* FROM task t WHERE ${visible.sql} AND (t.assignee_person_id=? OR t.task_id IN
            (SELECT w.task_id FROM task_watcher w WHERE w.org_id=? AND w.person_id=?))`,
        [...visible.params, person_id, org_id, person_id]);
}

/** "Blocks you": a task of mine moved to blocked, or a block was added to it, overnight. */
async function _blockEventsAsync(org_id, person_id, mine, since, copy, scope) {
    const mineIds = mine.map(task => task.task_id);
    if (!mineIds.length) return [];
    const placeholders = mineIds.map(_ => "?").join(",");
    const visible = scope.clause("blocker");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT e.*, t.task_ref, t.title, p.display_name AS by_name, EXISTS (
                SELECT 1 FROM task_relation r JOIN task blocker ON blocker.task_id=r.from_task_id
                WHERE r.org_id=e.org_id AND r.to_task_id=e.task_id AND r.relation_type='blocks'
                  AND r.task_relation_id=json_extract(e.detail, '$.relation_id') AND ${visible.sql}
            ) AS visible_blocker FROM task_event e
            JOIN task t ON t.task_id=e.task_id
            LEFT JOIN person p ON p.person_id=e.actor_person_id
            WHERE e.org_id=? AND e.task_id IN (${placeholders}) AND e.created_at >= ?
                AND e.action='task.status_changed' AND e.actor_person_id != ?
            ORDER BY e.created_at ASC`,
        [...visible.params, org_id, ...mineIds, since, person_id]);
    const items = [];
    for (const row of rows) {
        const detail = JSON.parse(row.detail || "{}");
        if (detail.to != "blocked") continue;
        if (!mine.some(task => task.task_id == row.task_id && task.assignee_person_id == person_id)) continue;
        items.push(await _itemAsync(org_id, row, copy, BUCKETS.BLOCKS_YOU,
            (row.visible_blocker && detail.reason) || copy.blocked(row.by_name || copy.someone)));
    }
    return items;
}

/** "Needs a reply": someone else commented on a task assigned to me, overnight. */
async function _commentItemsAsync(org_id, person_id, mine, since, copy) {
    const mineIds = mine.map(task => task.task_id);
    if (!mineIds.length) return [];
    const placeholders = mineIds.map(_ => "?").join(",");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT c.*, t.task_ref, t.title, p.display_name AS by_name FROM task_comment c
            JOIN task t ON t.task_id=c.task_id
            LEFT JOIN person p ON p.person_id=c.person_id
            WHERE c.org_id=? AND c.task_id IN (${placeholders}) AND c.created_at >= ?
                AND c.person_id != ?
            ORDER BY c.created_at ASC`,
        [org_id, ...mineIds, since, person_id]);
    const items = [];
    for (const row of rows) {
        if (!mine.some(task => task.task_id == row.task_id && task.assignee_person_id == person_id)) continue;
        items.push(await _itemAsync(org_id, row, copy, BUCKETS.NEEDS_REPLY,
            row.body.substring(0, 120)));
    }
    return items;
}

/** "Moved": status changes on tasks I watch or own that are not blocks. */
async function _statusItemsAsync(org_id, person_id, mine, since, copy) {
    const mineIds = mine.map(task => task.task_id);
    if (!mineIds.length) return [];
    const placeholders = mineIds.map(_ => "?").join(",");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT e.*, t.task_ref, t.title, p.display_name AS by_name FROM task_event e
            JOIN task t ON t.task_id=e.task_id
            LEFT JOIN person p ON p.person_id=e.actor_person_id
            WHERE e.org_id=? AND e.task_id IN (${placeholders}) AND e.created_at >= ?
                AND e.action='task.status_changed' AND e.actor_person_id != ?
            ORDER BY e.created_at ASC`,
        [org_id, ...mineIds, since, person_id]);
    const items = [];
    for (const row of rows) {
        const detail = JSON.parse(row.detail || "{}");
        if (detail.to == "blocked") continue;
        items.push(await _itemAsync(org_id, row, copy, BUCKETS.MOVED,
            `${copy.status[detail.from] || "?"} → ${copy.status[detail.to] || "?"}`));
    }
    return items;
}

/** "Decided": a task I watch or own was reassigned, overnight. */
async function _assignedItemsAsync(org_id, person_id, mine, since, copy) {
    const mineIds = mine.map(task => task.task_id);
    if (!mineIds.length) return [];
    const placeholders = mineIds.map(_ => "?").join(",");
    const rows = await dblayer.getQueryOrThrow(
        `SELECT e.*, t.task_ref, t.title, p.display_name AS by_name FROM task_event e
            JOIN task t ON t.task_id=e.task_id
            LEFT JOIN person p ON p.person_id=e.actor_person_id
            WHERE e.org_id=? AND e.task_id IN (${placeholders}) AND e.created_at >= ?
                AND e.action='task.assigned'
            ORDER BY e.created_at ASC`,
        [org_id, ...mineIds, since]);
    const items = [];
    for (const row of rows) {
        items.push(await _itemAsync(org_id, row, copy, BUCKETS.DECIDED, copy.reassigned));
    }
    return items;
}

/** Every item carries the other person's availability — that is the ranking signal (B4). */
async function _itemAsync(org_id, row, copy, bucket, why) {
    const other = row.actor_person_id || row.person_id;
    let otherAvailability = {online_now: false, reason: "no_person"};
    if (other) {
        const check = await windows.withinWindowAtAsync(org_id, other);
        otherAvailability = {online_now: check.within,
            reason: check.reason, timezone: check.window?.timezone || null};
    }
    return {bucket, task_ref: row.task_ref, title: row.title, action: row.action,
        at: row.created_at, by_person_id: other, by_name: row.by_name || copy.someone,
        why, other_availability: otherAvailability};
}


exports.BUCKETS = BUCKETS;

-- Permanent per-organization numbers. Deletion or erasure of a task must not
-- cascade into this table. A null task_id reserves a retained reference with
-- no known live task. Never reassign the time or links behind such a record.
CREATE TABLE task_ref_reservation (
    org_id varchar not null,
    number integer not null CHECK (typeof(number)='integer' AND number>0),
    task_id varchar,
    needs_review integer not null default 0,
    PRIMARY KEY (org_id, number)
) WITHOUT ROWID;

-- These inputs can carry arbitrary references, including a previously unseen
-- number entered after the migration. Check each candidate by indexed lookup.
CREATE INDEX idx_time_task_ref ON time_entry_event(org_id, task_ref) WHERE task_ref IS NOT NULL;
CREATE INDEX idx_wiki_task_ref ON wiki_page_task_link(org_id, task_ref);
CREATE INDEX idx_chat_task_ref ON chat_conversation(org_id, task_ref) WHERE task_ref IS NOT NULL;
CREATE VIEW task_ref_input(org_id, task_ref, seen_at) AS
    SELECT org_id, task_ref, recorded_at FROM time_entry_event
    UNION ALL SELECT org_id, task_ref, created_at FROM wiki_page_task_link
    UNION ALL SELECT org_id, task_ref, created_at FROM app_task_link
    UNION ALL SELECT org_id, task_ref, created_at FROM chat_conversation;

-- Seed once from all structured reference holders, including archived tasks,
-- superseded time, submitted snapshots, deleted tasks and surviving events.
-- Only canonical TASK-N references are generated. The round trip excludes
-- malformed free text, leading zeros and SQLite's saturating integer casts.
WITH evidence(org_id, task_ref, seen_at, deleted) AS (
    SELECT org_id, task_ref, seen_at, 0 FROM task_ref_input
    UNION ALL SELECT org_id, task_ref, created_at, 0 FROM task
    UNION ALL SELECT org_id, task_ref, NULL, 0 FROM timesheet_entry
    UNION ALL SELECT org_id, task_ref, occurred_at, 0 FROM app_launch_event
    UNION ALL SELECT org_id, task_ref, created_at, 0 FROM meeting_room
    UNION ALL SELECT org_id, task_ref_created, NULL, 0 FROM room_note_line
    UNION ALL SELECT org_id, object_ref, occurred_at, action='task.deleted'
        FROM audit_event WHERE object_type='task'
    UNION ALL SELECT n.org_id, j.value, n.raised_at, 0
        FROM notification n, json_each(CASE WHEN json_valid(n.payload) THEN n.payload END) j
        WHERE j.key IN ('task_ref','blocker_task_ref','blocked_task_ref')
    UNION ALL SELECT e.org_id, j.value, e.created_at, 0
        FROM task_event e, json_each(CASE WHEN json_valid(e.detail) THEN e.detail END) j
        WHERE j.key IN ('task_ref','subtask','blocker')
), inventory AS (
    SELECT org_id, task_ref, CAST(substr(task_ref,6) AS INTEGER) AS number,
        MIN(seen_at) AS first_seen, SUM(deleted) AS deletions
    FROM evidence
    WHERE task_ref='TASK-' || CAST(substr(task_ref,6) AS INTEGER) AND CAST(substr(task_ref,6) AS INTEGER)>0
    GROUP BY org_id, task_ref
)
INSERT INTO task_ref_reservation(org_id, number, task_id, needs_review)
    SELECT i.org_id, i.number, t.task_id, CASE WHEN i.deletions>1
        OR (t.task_id IS NOT NULL AND (i.deletions>0 OR i.first_seen<t.created_at))
        THEN 1 ELSE 0 END
    FROM inventory i LEFT JOIN task t ON t.org_id=i.org_id AND t.task_ref=i.task_ref;

-- Operator-only migration report. These are possible collisions, not evidence
-- that any particular time entry belongs to a different task.
CREATE VIEW task_ref_review AS
    SELECT org_id, 'TASK-' || number AS task_ref, task_id AS task_id_at_migration
    FROM task_ref_reservation WHERE needs_review=1;

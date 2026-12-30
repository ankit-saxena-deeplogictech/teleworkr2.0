-- Keep retry receipts after deletion. A lost response must never resurrect a task.
-- No title, description, raw request key or response snapshot is retained.
CREATE TABLE task_creation (
    org_id varchar not null,
    actor_person_id varchar not null,
    key_hash varchar not null,
    request_hash varchar not null,
    task_id varchar not null,
    PRIMARY KEY (org_id, actor_person_id, key_hash)
) WITHOUT ROWID;

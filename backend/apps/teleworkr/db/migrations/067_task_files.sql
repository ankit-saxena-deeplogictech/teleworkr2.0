-- Content and original names are authenticated ciphertext. One bounded row per
-- private attachment lets deletion, erasure and history commit atomically.
CREATE TABLE task_file (
    file_id varchar not null primary key,
    org_id varchar not null REFERENCES org(org_id),
    task_id varchar not null REFERENCES task(task_id),
    person_id varchar not null REFERENCES person(person_id),
    created_at integer not null,
    media_type varchar not null,
    size_bytes integer not null CHECK (size_bytes BETWEEN 1 AND 2097152),
    verification varchar not null CHECK (verification IN ('text','clamd')),
    sealed_name varchar not null,
    sealed_data varchar not null
);
CREATE INDEX idx_task_file_list ON task_file(org_id, task_id, created_at);
CREATE INDEX idx_task_file_uploader ON task_file(org_id, person_id);

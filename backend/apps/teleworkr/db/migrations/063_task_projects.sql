-- Managed projects are opt-in. A legacy text label never grants membership.
CREATE TABLE task_project (
    project_id varchar not null primary key,
    org_id varchar not null REFERENCES org(org_id),
    name varchar not null CHECK (length(trim(name))>0),
    description varchar,
    active integer not null default 1 CHECK (active IN (0,1)),
    created_at integer not null,
    updated_at integer not null,
    UNIQUE (org_id, project_id)
);
CREATE UNIQUE INDEX idx_task_project_name ON task_project(org_id, trim(name) COLLATE NOCASE);

-- Close a membership instead of deleting it. A later rejoin is a new period.
CREATE TABLE task_project_member (
    membership_id varchar not null primary key,
    org_id varchar not null,
    project_id varchar not null,
    person_id varchar not null REFERENCES person(person_id),
    joined_at integer not null,
    added_by varchar not null,
    ended_at integer,
    ended_by varchar,
    FOREIGN KEY (org_id, project_id) REFERENCES task_project(org_id, project_id)
);
CREATE UNIQUE INDEX idx_task_project_current ON task_project_member(org_id, project_id, person_id)
    WHERE ended_at IS NULL;
CREATE INDEX idx_task_project_by_person ON task_project_member(org_id, person_id, ended_at);

ALTER TABLE task ADD COLUMN project_id varchar REFERENCES task_project(project_id);
CREATE INDEX idx_task_project_work ON task(org_id, project_id, assignee_person_id, status)
    WHERE archived_at IS NULL;

-- Read-only review for operators before choosing any mappings. Preserve exact
-- spellings, including whitespace. A null candidate includes ungrouped work.
CREATE VIEW task_project_review AS
    SELECT org_id, NULLIF(lower(trim(project, ' ' || char(9) || char(10) || char(13))), '') AS candidate,
        json_group_array(DISTINCT project) AS original_labels, COUNT(*) AS task_count,
        COUNT(DISTINCT project) AS spelling_count
    FROM task WHERE project_id IS NULL GROUP BY org_id, candidate;

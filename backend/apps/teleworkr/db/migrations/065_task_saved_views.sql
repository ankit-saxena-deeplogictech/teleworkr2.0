-- Private task filters. Store query parameters only. The list service resolves
-- permissions, task details, project labels and people on every open.
CREATE TABLE task_saved_view (
    view_id varchar not null primary key,
    org_id varchar not null REFERENCES org(org_id),
    person_id varchar not null REFERENCES person(person_id),
    name varchar not null COLLATE NOCASE CHECK (length(trim(name)) BETWEEN 1 AND 80),
    query_json text not null CHECK (json_valid(query_json)),
    UNIQUE (org_id, person_id, name)
);

-- J2 working copies never become policy versions until published.
-- A dry run belongs to one revision. Editing the copy invalidates that run.
CREATE TABLE leave_policy_draft (
    draft_id varchar not null primary key,
    org_id varchar not null REFERENCES org(org_id),
    author_person_id varchar not null REFERENCES person(person_id),
    base_version_id varchar REFERENCES leave_policy_version(policy_version_id),
    revision integer not null,
    effective_from varchar not null,
    policy varchar not null,
    resolutions varchar not null,
    simulation varchar,
    updated_at integer not null
);
CREATE INDEX idx_leave_policy_draft_owner ON leave_policy_draft(org_id, author_person_id);

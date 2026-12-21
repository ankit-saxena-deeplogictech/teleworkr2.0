-- Drafts have their own revision guard. Only publication creates a version,
-- moves the live pointer and captures invitations.
CREATE TABLE survey_draft (
    org_id varchar not null,
    survey_code varchar not null,
    version integer not null,
    revision varchar not null,
    status varchar not null CHECK (status IN ('draft','in_review')),
    definition varchar not null,
    checks varchar not null default '[]',
    audience_count integer,
    updated_by varchar not null,
    updated_at integer not null,
    PRIMARY KEY (org_id, survey_code),
    FOREIGN KEY (org_id) REFERENCES org(org_id)
);

CREATE TABLE survey_question_template (
    org_id varchar not null,
    name varchar not null COLLATE NOCASE,
    question varchar not null,
    created_by varchar not null,
    created_at integer not null,
    PRIMARY KEY (org_id, name),
    FOREIGN KEY (org_id) REFERENCES org(org_id)
);

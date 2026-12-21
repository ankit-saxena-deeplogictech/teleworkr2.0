-- A single invitation per imported person and organisation. Sign-in and
-- onboarding progress come from sessions and working windows, never this row.
CREATE TABLE people_invite (
    org_id varchar not null,
    import_batch_id varchar not null,
    person_id varchar not null,
    status varchar not null CHECK (status IN ('link_ready','queued','sending','sent','failed','cancelled')),
    created_at integer not null,
    created_by varchar not null,
    attempted_at integer,
    sent_at integer,
    PRIMARY KEY (org_id, person_id),
    FOREIGN KEY (import_batch_id) REFERENCES import_batch(import_batch_id),
    FOREIGN KEY (person_id) REFERENCES person(person_id),
    FOREIGN KEY (org_id) REFERENCES org(org_id)
);
CREATE INDEX idx_people_invite_status ON people_invite(status, attempted_at);
CREATE INDEX idx_people_invite_batch ON people_invite(org_id, import_batch_id);

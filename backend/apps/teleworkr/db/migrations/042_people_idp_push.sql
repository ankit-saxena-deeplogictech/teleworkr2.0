-- An IdP submission waits for review. It cannot create employment directly.
CREATE TABLE people_idp_push (
    push_id varchar not null primary key,
    org_id varchar not null,
    submitted_by varchar not null,
    submitted_at integer not null,
    expires_at integer not null,
    row_count integer not null,
    payload text not null,
    FOREIGN KEY (org_id) REFERENCES org(org_id)
);
CREATE INDEX idx_people_idp_inbox ON people_idp_push(org_id, expires_at);

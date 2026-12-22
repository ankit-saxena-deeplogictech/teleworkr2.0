-- The identity is already registered. A request grants no membership.
CREATE TABLE join_request (
    request_id varchar PRIMARY KEY NOT NULL,
    org_id varchar NOT NULL REFERENCES org(org_id) ON DELETE CASCADE,
    person_id varchar NOT NULL REFERENCES person(person_id) ON DELETE CASCADE,
    display_name varchar NOT NULL,
    created_at integer NOT NULL,
    status varchar NOT NULL CHECK(status IN ('pending','approved','rejected')),
    decided_by varchar,
    decided_at integer,
    role varchar,
    UNIQUE(org_id, person_id)
);
CREATE INDEX idx_join_pending ON join_request(org_id, status, created_at);

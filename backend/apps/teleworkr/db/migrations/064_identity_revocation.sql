-- A durable account event is both the provider delivery record and the cutoff
-- for accepting later assertions. Never persist provider credentials or JWTs.
CREATE TABLE identity_event (
    org_id varchar not null REFERENCES org(org_id),
    event_id varchar not null,
    person_id varchar not null REFERENCES person(person_id),
    origin varchar not null CHECK (origin IN ('admin','provider','login')),
    action varchar not null CHECK (action IN ('suspend','restore','end','revoke')),
    previous_status varchar not null,
    current_status varchar not null,
    occurred_at integer not null,
    provider_state varchar not null CHECK (provider_state IN ('local','pending','failed','confirmed','received')),
    attempted_at integer,
    confirmed_at integer,
    PRIMARY KEY (org_id, event_id)
);
CREATE INDEX idx_identity_event_subject ON identity_event(org_id, person_id, occurred_at);

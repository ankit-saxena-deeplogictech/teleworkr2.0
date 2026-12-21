-- No row means the account has not chosen a language yet. One person can
-- belong to multiple organisations without sharing a preference between them.
CREATE TABLE language_preference (
    org_id varchar not null,
    person_id varchar not null,
    language varchar not null CHECK (language IN ('en','hi','ja')),
    PRIMARY KEY (org_id, person_id),
    FOREIGN KEY (org_id) REFERENCES org(org_id) ON DELETE CASCADE,
    FOREIGN KEY (person_id) REFERENCES person(person_id) ON DELETE CASCADE
);

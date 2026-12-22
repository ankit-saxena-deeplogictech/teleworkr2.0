-- The draft review target is separate from the publication/review audit clock.
ALTER TABLE wiki_page ADD COLUMN review_date varchar;

-- Retries survive lost responses without keeping a second copy of the content.
CREATE TABLE wiki_creation (
    org_id varchar not null,
    actor_person_id varchar not null,
    client_event_id varchar not null,
    request_hash varchar not null,
    object_id varchar not null,
    PRIMARY KEY (org_id, actor_person_id, client_event_id)
);

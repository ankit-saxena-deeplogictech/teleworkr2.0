-- E3 direct messages stay private until delivery. Clear the text atomically
-- with the chat insert, keeping just a receipt for lost-response retries.
CREATE TABLE chat_delivery (
    org_id varchar not null,
    actor_person_id varchar not null,
    event_id varchar not null,
    other_person_id varchar not null,
    request_hash varchar not null,
    created_at integer not null,
    deliver_at integer not null,
    body varchar,
    cancelled integer not null default 0,
    PRIMARY KEY (org_id, actor_person_id, event_id)
);
CREATE INDEX idx_chat_delivery_actor ON chat_delivery(org_id, actor_person_id, deliver_at) WHERE body IS NOT NULL;
CREATE INDEX idx_chat_delivery_recipient ON chat_delivery(org_id, other_person_id, deliver_at) WHERE body IS NOT NULL;

-- A browser endpoint has one signed-in recipient. Key material is used only
-- for encrypted delivery, never returned in a notification or a feed.
CREATE TABLE meeting_push_subscription (
    endpoint varchar not null primary key,
    org_id varchar not null,
    person_id varchar not null,
    p256dh varchar not null,
    auth varchar not null,
    FOREIGN KEY (org_id) REFERENCES org(org_id),
    FOREIGN KEY (person_id) REFERENCES person(person_id)
);
CREATE INDEX idx_meeting_push_recipient ON meeting_push_subscription(org_id, person_id);

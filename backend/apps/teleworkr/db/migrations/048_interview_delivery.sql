-- K6 candidate delivery. Resolve the recipient, meeting URL and portal token
-- at dispatch. The outbox retains only references to the application records.
CREATE TABLE interview_delivery (
    delivery_id varchar not null primary key,
    org_id varchar not null,
    application_id varchar not null,
    panel_assignment_id varchar,
    offer_id varchar,
    link_id varchar,
    event varchar not null CHECK (event IN ('offer','booked','moved','cancelled','reminder')),
    revision integer not null,
    status varchar not null CHECK (status IN ('queued','sending','sent','failed','cancelled')),
    due_at integer not null,
    created_at integer not null,
    attempted_at integer,
    sent_at integer,
    CHECK ((event='offer' AND offer_id IS NOT NULL AND link_id IS NOT NULL AND panel_assignment_id IS NULL)
        OR (event<>'offer' AND panel_assignment_id IS NOT NULL AND offer_id IS NULL AND link_id IS NULL)),
    FOREIGN KEY (application_id) REFERENCES application(application_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_interview_delivery_offer ON interview_delivery(org_id, offer_id)
    WHERE offer_id IS NOT NULL;
CREATE UNIQUE INDEX idx_interview_delivery_panel ON interview_delivery(org_id, panel_assignment_id, revision, event)
    WHERE panel_assignment_id IS NOT NULL;
CREATE INDEX idx_interview_delivery_due ON interview_delivery(status, due_at);
CREATE INDEX idx_interview_delivery_application ON interview_delivery(org_id, application_id);

-- Sequence numbers represent delivery to the bell. A queued brief gets its
-- number only when acknowledged. Existing recipients keep exactly the rows
-- covered by their old timestamp watermark, even for out-of-order inserts.
ALTER TABLE notification ADD COLUMN delivery_seq INTEGER;
ALTER TABLE notification_read ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;

UPDATE notification AS n SET delivery_seq = ranked.seq
FROM (SELECT rowid AS id, ROW_NUMBER() OVER (ORDER BY raised_at, rowid) AS seq
      FROM notification WHERE status IN ('delivered','digest')) AS ranked
WHERE n.rowid = ranked.id;

CREATE UNIQUE INDEX idx_notification_delivery ON notification(delivery_seq);
CREATE INDEX idx_notification_bell ON notification(org_id, recipient_person_id, delivery_seq);
CREATE INDEX idx_notification_read_seq ON notification_read(read_seq);

UPDATE notification_read AS r SET read_seq = COALESCE((
    SELECT MAX(n.delivery_seq) FROM notification n
    WHERE n.org_id = r.org_id AND n.recipient_person_id = r.person_id AND n.raised_at <= r.read_until
), 0);

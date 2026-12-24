-- A person/date slot can be reused. A delayed cancellation must target
-- the original reservation, even when the same desk was booked again.
ALTER TABLE office_booking ADD COLUMN booking_id varchar;
UPDATE office_booking SET booking_id = lower(hex(randomblob(16))) WHERE booking_id IS NULL;

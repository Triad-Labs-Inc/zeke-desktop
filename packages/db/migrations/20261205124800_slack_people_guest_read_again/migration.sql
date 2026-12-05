-- Makes the read of every workspace's people from Slack due again, from
-- the first page, so the next sweep (or a Refresh) populates
-- `slack_people.is_guest` for rows saved before the column: existing
-- restricted Slack guests have `full_member = false` and `is_guest = NULL`,
-- so without re-reading they would stay off the Members roster for up to
-- 24 hours.
--
-- Safe to run twice: it only touches reads that are not due, and leaves
-- any read already under way with its current cursor.
UPDATE "slack_people_reads" SET "due" = true, "cursor" = NULL, "started_at" = now() WHERE NOT "due";

-- At most one queued message digest per person (the job queue doesn't
-- enforce it). A marker older than two days is ignored, so a lost job
-- can't silence someone's emails.
alter table person add column digest_queued_at timestamptz;

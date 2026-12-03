-- Build step 5: problem lists proposed from the problem-set PDF (§5.4).
-- The instructor confirms (or dismisses) a proposal; it never replaces problems by itself.
alter table assignment add column proposed_problems jsonb;
alter table assignment add column proposed_at timestamptz;

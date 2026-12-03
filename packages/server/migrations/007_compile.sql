-- Build step 4: TeX compilation (ARCHITECTURE.md §2 compile_run, §5.3).
create table compile_run (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references submission on delete cascade,
  state text not null check (state in ('ok', 'failed')),
  engine text not null,
  log_key text,
  duration_ms integer,
  created_at timestamptz not null default now()
);
create index compile_run_submission on compile_run (submission_id, created_at desc);

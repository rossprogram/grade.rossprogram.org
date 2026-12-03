-- Build step 5: problem splitting (ARCHITECTURE.md §2 problem_region, §5.4).
-- A region is stored as its start; it runs to the next problem's start.
-- A staff row is never overwritten by the model.

create type region_source as enum ('model', 'staff');

create table problem_region (
  submission_id uuid not null references submission on delete cascade,
  problem_id uuid not null references problem on delete cascade,
  page integer not null check (page >= 0),
  y real not null check (y >= 0),
  source region_source not null,
  updated_by uuid references person on delete set null,
  updated_at timestamptz not null default now(),
  primary key (submission_id, problem_id)
);

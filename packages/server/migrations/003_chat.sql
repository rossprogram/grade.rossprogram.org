-- Build step 7: chat (ARCHITECTURE.md §2 Chat and timeline).

create table thread (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references assignment on delete cascade,
  student_id uuid not null references person on delete cascade,
  created_at timestamptz not null default now(),
  unique (assignment_id, student_id)
);

create table message (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references thread on delete cascade,
  author_id uuid references person on delete set null,
  body text not null,
  created_at timestamptz not null default now()
);
create index message_thread on message (thread_id, created_at);

create table thread_read (
  thread_id uuid not null references thread on delete cascade,
  person_id uuid not null references person on delete cascade,
  read_through timestamptz not null,
  primary key (thread_id, person_id)
);

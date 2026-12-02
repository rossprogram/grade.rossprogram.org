-- Build step 2: people, access and coursework (ARCHITECTURE.md §2).

create extension if not exists citext;

create table person (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique,
  name text not null default '',
  is_superuser boolean not null default false,
  created_at timestamptz not null default now()
);

create table course (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  macro_preamble text not null default '',
  ai_enabled boolean not null default false,
  -- Needs-attention thresholds (§8); values are an open question, defaults only.
  not_started_days integer not null default 3,
  draft_untouched_days integer not null default 3,
  created_at timestamptz not null default now()
);

create type course_role as enum ('instructor', 'grader', 'student');

create table membership (
  course_id uuid not null references course on delete cascade,
  person_id uuid not null references person on delete cascade,
  role course_role not null,
  created_at timestamptz not null default now(),
  primary key (course_id, person_id)
);
create index membership_person on membership (person_id);

create table login_code (
  id uuid primary key default gen_random_uuid(),
  email citext not null,
  code_hash bytea not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index login_code_email on login_code (email, created_at desc);

create table session (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null unique,
  person_id uuid not null references person on delete cascade,
  view_as_person_id uuid references person on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table api_token (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null unique,
  person_id uuid not null references person on delete cascade,
  label text not null default '',
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table assignment (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references course on delete cascade,
  title text not null,
  due_at timestamptz not null,
  problem_set_key text,
  problems_confirmed_at timestamptz,
  created_at timestamptz not null default now()
);
create index assignment_course on assignment (course_id, due_at);

create table problem (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references assignment on delete cascade,
  position integer not null,
  label text not null,
  unique (assignment_id, position)
);

create type source_kind as enum ('pdf', 'tex');
create type processing_state as enum ('pending', 'ready', 'failed');

create table submission (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references assignment on delete cascade,
  student_id uuid not null references person on delete cascade,
  version integer not null,
  source_kind source_kind not null,
  source_key text not null unique,
  pdf_key text,
  original_name text not null default '',
  byte_size bigint not null,
  page_count integer,
  processing_state processing_state not null default 'pending',
  processing_error text,
  submitted_at timestamptz not null default now(),
  unique (assignment_id, student_id, version)
);
create index submission_student on submission (student_id, assignment_id, version desc);

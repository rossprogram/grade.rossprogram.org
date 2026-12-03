-- Build step 3: feedback layers (ARCHITECTURE.md §2 Feedback, §4).

create table feedback_layer (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null unique references submission on delete cascade,
  created_at timestamptz not null default now(),
  returned_at timestamptz,
  returned_by uuid references person,
  claimed_by uuid references person,
  claimed_at timestamptz,
  stuck_reason text,
  stuck_by uuid references person,
  stuck_at timestamptz,
  last_edit_at timestamptz
);

-- Append-only Yjs updates; compacted into ydoc_snapshot (one row per layer).
create table ydoc_update (
  layer_id uuid not null references feedback_layer on delete cascade,
  seq bigserial,
  update bytea not null,
  created_at timestamptz not null default now(),
  primary key (layer_id, seq)
);

create table ydoc_snapshot (
  layer_id uuid primary key references feedback_layer on delete cascade,
  state bytea not null,
  through_seq bigint not null,
  created_at timestamptz not null default now()
);

-- Projections of the Yjs document (§4.3): disposable, rebuilt from the doc.
create table note (
  layer_id uuid not null references feedback_layer on delete cascade,
  note_id text not null,
  author_id uuid references person on delete set null,
  anchor_kind text not null check (anchor_kind in ('submission', 'problem', 'point')),
  problem_id uuid references problem on delete set null,
  page integer,
  x real,
  y real,
  body text not null,
  created_at timestamptz not null,
  primary key (layer_id, note_id)
);
create index note_problem on note (problem_id);

create table problem_review (
  layer_id uuid not null references feedback_layer on delete cascade,
  problem_id uuid not null references problem on delete cascade,
  reviewed_by uuid references person on delete set null,
  reviewed_at timestamptz not null,
  primary key (layer_id, problem_id)
);

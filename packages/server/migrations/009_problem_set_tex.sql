-- Problem sets may be uploaded as TeX and compiled to the PDF students see.
alter table assignment add column problem_set_source_key text;
alter table assignment add column problem_set_state text check (problem_set_state in ('ready', 'compiling', 'failed'));
alter table assignment add column problem_set_log_key text;
update assignment set problem_set_state = 'ready' where problem_set_key is not null;

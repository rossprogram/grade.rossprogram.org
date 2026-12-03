-- Chat email notifications: an option per person, at most one a day.
alter table person add column notify_messages boolean not null default true;
alter table person add column message_email_at timestamptz;

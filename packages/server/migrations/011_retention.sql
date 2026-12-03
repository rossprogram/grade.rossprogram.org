-- Retention (privacy policy, terms of use): access to a course ends twelve
-- months after its program ends; its data is deleted two years after.

-- The last day of the program. Unset, the course's last due date stands in
-- (or the day it was created, if it has no assignments).
alter table course add column ends_on date;

create function course_ends_on(c uuid) returns date language sql stable as $$
  select coalesce(co.ends_on, (select max(a.due_at) from assignment a where a.course_id = co.id)::date, co.created_at::date)
    from course co where co.id = c
$$;

-- Whether members (not superusers) may still use the course.
create function course_open(c uuid) returns boolean language sql stable as $$
  select course_ends_on(c) + interval '12 months' > now()
$$;

-- Deleting a person (on request, or with their last course) must not be
-- blocked by work they did in other courses; that work keeps no name.
alter table feedback_layer
  drop constraint feedback_layer_claimed_by_fkey,
  add constraint feedback_layer_claimed_by_fkey foreign key (claimed_by) references person on delete set null,
  drop constraint feedback_layer_stuck_by_fkey,
  add constraint feedback_layer_stuck_by_fkey foreign key (stuck_by) references person on delete set null,
  drop constraint feedback_layer_returned_by_fkey,
  add constraint feedback_layer_returned_by_fkey foreign key (returned_by) references person on delete set null;

-- Decided: a model may find where each problem starts (PLAN.md, Decided).
-- New courses have it on; the superuser can switch it off per course.
alter table course alter column ai_enabled set default true;

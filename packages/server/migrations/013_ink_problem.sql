-- Which problem each stroke belongs to: the last problem start at or above
-- it (problemAt in @grade/shared). Null when it is above every start or the
-- submission has no starts marked.
create view ink_problem as
select k.layer_id, k.stroke_id, k.page, k.y,
       (select r.problem_id from problem_region r
         where r.submission_id = l.submission_id and (r.page, r.y) <= (k.page, k.y)
         order by r.page desc, r.y desc limit 1) as problem_id
  from ink_mark k join feedback_layer l on l.id = k.layer_id;

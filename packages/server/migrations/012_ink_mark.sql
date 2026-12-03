-- Where each stroke sits (its page and the middle of its height), projected
-- from the layer document like notes, so ink counts as feedback on the
-- problem whose region holds it.
create table ink_mark (
  layer_id uuid not null references feedback_layer on delete cascade,
  stroke_id text not null,
  page integer not null,
  y real not null,
  primary key (layer_id, stroke_id)
);

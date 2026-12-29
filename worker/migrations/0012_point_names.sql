-- Stop names: a JSON array of strings and nulls, the same length and order as `points`.
-- NULL means no names (including every route saved before this).
ALTER TABLE routes ADD COLUMN point_names TEXT;
ALTER TABLE group_rides ADD COLUMN point_names TEXT;

-- Changing the points without also changing the names drops the names, so old names never
-- end up on new points.
CREATE TRIGGER routes_stale_point_names AFTER UPDATE OF points ON routes
WHEN NEW.points IS NOT OLD.points AND NEW.point_names IS OLD.point_names
BEGIN
  UPDATE routes SET point_names = NULL WHERE id = NEW.id;
END;

CREATE TRIGGER group_rides_stale_point_names AFTER UPDATE OF points ON group_rides
WHEN NEW.points IS NOT OLD.points AND NEW.point_names IS OLD.point_names
BEGIN
  UPDATE group_rides SET point_names = NULL WHERE id = NEW.id;
END;

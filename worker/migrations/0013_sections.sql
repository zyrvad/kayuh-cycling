-- Park connector sections: a JSON array of {after, name, id?, line} (docs/ROUTE_PLAN.md).
-- NULL means none (including every route saved before this).
ALTER TABLE routes ADD COLUMN sections TEXT;
ALTER TABLE group_rides ADD COLUMN sections TEXT;

-- Changing the points without also changing the sections drops the sections: their `after`
-- counts into the old points.
CREATE TRIGGER routes_stale_sections AFTER UPDATE OF points ON routes
WHEN NEW.points IS NOT OLD.points AND NEW.sections IS OLD.sections
BEGIN
  UPDATE routes SET sections = NULL WHERE id = NEW.id;
END;

CREATE TRIGGER group_rides_stale_sections AFTER UPDATE OF points ON group_rides
WHEN NEW.points IS NOT OLD.points AND NEW.sections IS OLD.sections
BEGIN
  UPDATE group_rides SET sections = NULL WHERE id = NEW.id;
END;

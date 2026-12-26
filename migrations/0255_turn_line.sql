-- contract.json#ownTurns.oneMaker (the turns, shape A; design point 8): who made the driver's line of the current leg,
-- kept so one leg has one maker: { leg, maker: "own" | "google", line: our kept line (encoded) or null }. Never inside
-- eta_route (a new Google answer rewrites that). Safe to run twice; nullable, no default, no rewrite of the table.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS turn_line jsonb;
-- undo:
-- ALTER TABLE trips DROP COLUMN IF EXISTS turn_line;

-- =============================================================================
-- Migration: 013_avoid_city_bo2_aggregate.sql
-- Description: Add BO2 Aggregate format support to `series` table and upgrade
--   any pending AVOID_CITY ROUND_OF_24 / ROUND_OF_12 BO1 series to BO2 (2x6m
--   aggregate + 5m Golden Goal tiebreak) without altering draw pairings,
--   fixtures, teams, players, or team_contacts.
-- =============================================================================

PRAGMA foreign_keys = OFF;

BEGIN TRANSACTION;

CREATE TABLE series_new (
    id TEXT PRIMARY KEY,
    fixture_id TEXT NOT NULL UNIQUE REFERENCES fixtures(id) ON DELETE CASCADE,
    format TEXT NOT NULL CHECK (format IN ('BO1', 'BO2', 'BO3', 'BO5')),
    target_wins INTEGER NOT NULL CHECK (target_wins IN (1, 2, 3)),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED')),
    winner_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
    team_a_game_wins INTEGER NOT NULL DEFAULT 0,
    team_b_game_wins INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO series_new (
    id, fixture_id, format, target_wins, status, winner_team_id,
    team_a_game_wins, team_b_game_wins, created_at, updated_at
)
SELECT
    id, fixture_id, format, target_wins, status, winner_team_id,
    team_a_game_wins, team_b_game_wins, created_at, updated_at
FROM series;

DROP TABLE series;
ALTER TABLE series_new RENAME TO series;

CREATE INDEX IF NOT EXISTS idx_games_series ON games(series_id);

-- Upgrade existing uncompleted AVOID_CITY Pendahuluan / 12 Besar series to BO2
UPDATE series
SET format = 'BO2',
    target_wins = 2
WHERE format = 'BO1'
  AND status != 'COMPLETED'
  AND fixture_id IN (
      SELECT f.id
      FROM fixtures f
      JOIN tournaments t ON f.tournament_id = t.id
      WHERE (t.config_json LIKE '%"format":"AVOID_CITY"%' OR t.config_json LIKE '%"format": "AVOID_CITY"%')
        AND f.round_code IN ('ROUND_OF_24', 'ROUND_OF_12')
  );

-- Align active AVOID_CITY tournament config_json duration (6m) and mini-group draw points (0)
UPDATE tournaments
SET config_json = json_set(
        json_set(config_json, '$.game_duration_minutes', 6),
        '$.points_draw', 0
    )
WHERE status NOT IN ('COMPLETED', 'ARCHIVED')
  AND (config_json LIKE '%"format":"AVOID_CITY"%' OR config_json LIKE '%"format": "AVOID_CITY"%');

COMMIT;

PRAGMA foreign_keys = ON;

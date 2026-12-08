-- =============================================================================
-- Migration: 011_avoid_city.sql
-- Description: Avoid City Tournament S1 support.
--   1. Series may now be BO1 (24/12 Besar knockout rounds are BO1 with a
--      1-game target; tied games replay on the same slot until decisive,
--      matching the Golden Goal / Rematch rule in RULESBOOK.md §4.A).
--   2. Players carry the registered in-game UID (strict UID enforcement,
--      RULESBOOK.md §3.2) with tournament-wide uniqueness so duplicate UIDs
--      across teams are rejected at the storage layer.
-- =============================================================================

PRAGMA foreign_keys = OFF;

BEGIN TRANSACTION;

CREATE TABLE series_new (
    id TEXT PRIMARY KEY,
    fixture_id TEXT NOT NULL UNIQUE REFERENCES fixtures(id) ON DELETE CASCADE,
    format TEXT NOT NULL CHECK (format IN ('BO1', 'BO3', 'BO5')),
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

-- Registered in-game UID for strict roster enforcement (RULESBOOK.md §3.2).
-- Nullable: Gojiha-era rows and AI-extracted rosters may not carry UIDs.
ALTER TABLE players ADD COLUMN game_uid TEXT;

-- A UID may only be registered ONCE per tournament (across all teams):
-- playing an unregistered/duplicate UID is a disqualification offense.
CREATE UNIQUE INDEX IF NOT EXISTS idx_players_tournament_game_uid
    ON players(tournament_id, game_uid)
    WHERE game_uid IS NOT NULL AND game_uid != '';

COMMIT;

PRAGMA foreign_keys = ON;

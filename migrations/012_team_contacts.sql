-- Avoid City Tournament S1: Official Match-Coordination Representative Contacts
-- Single source of truth used by both !nomor and !schedule.
-- Keeps authentication identities (delegates / whatsapp_identities) intact.

CREATE TABLE IF NOT EXISTS team_contacts (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  slot_number INTEGER NOT NULL,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_team_contacts_tournament_slot
  ON team_contacts (tournament_id, slot_number);

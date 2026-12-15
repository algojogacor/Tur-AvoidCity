/**
 * Flash Peak TMS - Avoid City Official Team Representative Contacts
 *
 * Single source of truth for team coordination contacts shown by `!nomor` and
 * `!schedule`. Stored in `team_contacts` (migration 012_team_contacts.sql)
 * so registration/authentication identities (`delegates` / `whatsapp_identities`)
 * stay untouched while match coordination always points to the verified
 * active representative in the tournament group.
 */

import type { Client } from '@libsql/client';
import type { UUID } from '../shared/types/index.js';

export interface OfficialContactSpec {
  slotNumber: number;
  teamName: string;
  contactName: string;
  contactPhone: string;
}

export interface PersistedTeamContact {
  teamId: UUID;
  tournamentId: UUID;
  slotNumber: number;
  teamName: string;
  contactName: string;
  contactPhone: string;
}

/**
 * Authoritative Avoid City Tournament S1 representative contacts (slots 01-17).
 * Note: represents the reachable WhatsApp representative for match coordination,
 * which may differ from the original registrant or in-game captain.
 */
export const AVOID_CITY_OFFICIAL_CONTACTS: readonly OfficialContactSpec[] = [
  { slotNumber: 1, teamName: 'REVENGER BUTTERFLY', contactName: 'AP/Isa', contactPhone: '+62882010219983' },
  { slotNumber: 2, teamName: 'HELIX x TEIL ECLIPSE', contactName: 'Gema Ramadhan', contactPhone: '+6285155031316' },
  { slotNumber: 3, teamName: 'HELIX x TEIL MOONBREAKER', contactName: 'Andika', contactPhone: '+6285773665718' },
  { slotNumber: 4, teamName: 'THE CHOSEN ONE', contactName: 'Kizee', contactPhone: '+6281573861132' },
  { slotNumber: 5, teamName: 'NOX APEX', contactName: 'NØX・Pegasus', contactPhone: '+6282288822476' },
  { slotNumber: 6, teamName: 'NOX ABYSS', contactName: 'NØX・Jeann', contactPhone: '+6285842432216' },
  { slotNumber: 7, teamName: 'EVROSHEIM', contactName: 'EVㆍEGULD', contactPhone: '+6288297052112' },
  { slotNumber: 8, teamName: 'LEVELING VERSATILITY NIGHTMARE', contactName: 'MauL', contactPhone: '+62895339442669' },
  { slotNumber: 9, teamName: 'LEVELING VERSATILITY RISING', contactName: 'Perwakilan LV Rising', contactPhone: '+6283121219545' },
  { slotNumber: 10, teamName: 'ASTRA LUMINA', contactName: 'Perwakilan ASTRA LUMINA', contactPhone: '+6282163885442' },
  { slotNumber: 11, teamName: 'ASTRA LUMINA NOVA', contactName: 'DekNuk', contactPhone: '+6282146291544' },
  { slotNumber: 12, teamName: 'THE APOSTLES', contactName: 'XIIㆍMeAmor⚚', contactPhone: '+6283129555607' },
  { slotNumber: 13, teamName: "THE BROTHER'S CONQUEROR", contactName: 'Nico/Erlanda', contactPhone: '+6282272506432' },
  { slotNumber: 14, teamName: 'PANGERAN HITAM', contactName: 'D', contactPhone: '+6285864063821' },
  { slotNumber: 15, teamName: '7SB INFERNO', contactName: '7SB_Auderooo', contactPhone: '+6285349502115' },
  { slotNumber: 16, teamName: '7SB VENOM', contactName: 'Diq', contactPhone: '+6285640158545' },
  { slotNumber: 17, teamName: 'TQLA VAPE', contactName: 'Mikka FP', contactPhone: '+6282134239799' },
];

function normalizeTeamKey(teamName: string): string {
  return teamName.trim().replace(/\s+/g, ' ').toUpperCase();
}

const OFFICIAL_CONTACT_BY_TEAM_KEY = new Map<string, OfficialContactSpec>(
  AVOID_CITY_OFFICIAL_CONTACTS.map((c) => [normalizeTeamKey(c.teamName), c])
);

/**
 * Formats a WhatsApp JID or Indonesian/international phone number into a clickable `+62...` string.
 * Returns null for `@lid` addresses or non-phone values so LIDs are never shown as phone numbers.
 */
export function formatClickablePhone(rawAddressOrPhone: string | null | undefined): string | null {
  if (!rawAddressOrPhone) return null;
  const trimmed = rawAddressOrPhone.trim();
  if (!trimmed || trimmed.endsWith('@lid')) return null;

  const withoutDomain = trimmed.replace(/@.*$/, '');
  const digits = withoutDomain.replace(/\D/g, '');
  if (digits.length < 8) return null;

  if (digits.startsWith('62')) {
    return `+${digits}`;
  }
  if (digits.startsWith('0')) {
    return `+62${digits.slice(1)}`;
  }
  if (digits.startsWith('8')) {
    return `+62${digits}`;
  }
  return `+${digits}`;
}

/**
 * Ensures `team_contacts` exists even on legacy/minimal test databases that only
 * ran `001_initial.sql` without full sequential migrations.
 */
export async function ensureTeamContactsTable(db: Client): Promise<void> {
  await db.executeMultiple(`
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
  `);
}

/**
 * Idempotently syncs official Avoid City team representative contacts into `team_contacts`
 * for matched VERIFIED teams in the given tournament. Only writes rows that are missing
 * or differ, and never alters teams, draws, fixtures, or auth identities.
 */
export async function syncAvoidCityTeamContacts(
  db: Client,
  tournamentId: string
): Promise<{ synced: number; matchedTeams: number }> {
  await ensureTeamContactsTable(db);
  const teamsRes = await db.execute({
    sql: `SELECT id, team_name
          FROM teams
          WHERE tournament_id = ? AND registration_status = 'VERIFIED'`,
    args: [tournamentId],
  });

  const existingRes = await db.execute({
    sql: `SELECT team_id, slot_number, contact_name, contact_phone
          FROM team_contacts
          WHERE tournament_id = ?`,
    args: [tournamentId],
  });

  const existingByTeamId = new Map<
    string,
    { slotNumber: number; contactName: string; contactPhone: string }
  >();
  for (const r of existingRes.rows) {
    const row = r as Record<string, unknown>;
    existingByTeamId.set(String(row.team_id), {
      slotNumber: Number(row.slot_number),
      contactName: String(row.contact_name),
      contactPhone: String(row.contact_phone),
    });
  }

  let synced = 0;
  let matchedTeams = 0;
  const now = new Date().toISOString();

  for (const r of teamsRes.rows) {
    const row = r as Record<string, unknown>;
    const teamId = String(row.id);
    const teamName = String(row.team_name);
    const spec = OFFICIAL_CONTACT_BY_TEAM_KEY.get(normalizeTeamKey(teamName));
    if (!spec) continue;

    matchedTeams++;
    const normalizedPhone = formatClickablePhone(spec.contactPhone) ?? spec.contactPhone;
    const prev = existingByTeamId.get(teamId);
    if (
      prev &&
      prev.slotNumber === spec.slotNumber &&
      prev.contactName === spec.contactName &&
      prev.contactPhone === normalizedPhone
    ) {
      continue;
    }

    await db.execute({
      sql: `
        INSERT INTO team_contacts (
          team_id, tournament_id, slot_number, contact_name, contact_phone, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(team_id) DO UPDATE SET
          tournament_id = excluded.tournament_id,
          slot_number = excluded.slot_number,
          contact_name = excluded.contact_name,
          contact_phone = excluded.contact_phone,
          updated_at = excluded.updated_at
      `,
      args: [teamId, tournamentId, spec.slotNumber, spec.contactName, normalizedPhone, now],
    });
    synced++;
  }

  return { synced, matchedTeams };
}

/**
 * Fetches ordered official representative contacts from `team_contacts` (syncing missing
 * Avoid City entries first so `!nomor` and `!schedule` share one consistent DB source).
 */
export async function getAvoidCityTeamContacts(
  db: Client,
  tournamentId: string
): Promise<PersistedTeamContact[]> {
  await syncAvoidCityTeamContacts(db, tournamentId);

  const res = await db.execute({
    sql: `
      SELECT tc.team_id, tc.tournament_id, tc.slot_number, t.team_name, tc.contact_name, tc.contact_phone
      FROM team_contacts tc
      JOIN teams t ON tc.team_id = t.id
      WHERE tc.tournament_id = ? AND t.registration_status = 'VERIFIED'
      ORDER BY tc.slot_number ASC, t.team_name ASC
    `,
    args: [tournamentId],
  });

  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      teamId: String(row.team_id),
      tournamentId: String(row.tournament_id),
      slotNumber: Number(row.slot_number),
      teamName: String(row.team_name),
      contactName: String(row.contact_name),
      contactPhone: formatClickablePhone(String(row.contact_phone)) ?? String(row.contact_phone),
    };
  });
}

export function formatAvoidCityNomorMessage(contacts: PersistedTeamContact[]): string {
  const lines: string[] = [
    '*NOMOR PERWAKILAN TIM — AVOID CITY TOURNAMENT S1*',
    '',
  ];

  for (const c of contacts) {
    const slot = String(c.slotNumber).padStart(2, '0');
    lines.push(`${slot}. ${c.teamName} — ${c.contactName}: ${c.contactPhone}`);
  }

  lines.push('');
  lines.push('Hubungi perwakilan tim lawan untuk koordinasi match.');

  return lines.join('\n');
}

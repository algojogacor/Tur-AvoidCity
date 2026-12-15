/**
 * Idempotent CLI helper to run migrations (012_team_contacts.sql) and sync
 * official Avoid City Tournament S1 representative contacts into SQLite without
 * touching draws, fixtures, rosters, or auth identities.
 */

import { getDb, closeDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { findLatestAvoidCityTournamentId } from '../competition/avoid-city-bracket-image.js';
import {
  getAvoidCityTeamContacts,
  syncAvoidCityTeamContacts,
} from '../competition/avoid-city-contacts.js';

async function main() {
  const db = getDb({ url: process.env.TURSO_DATABASE_URL || 'file:avoidcity.sqlite' });
  try {
    const mig = await runMigrations(db);
    console.log('[ContactsSync] Migrations applied:', mig.applied.length > 0 ? mig.applied.join(', ') : 'none');

    const tournamentId = await findLatestAvoidCityTournamentId(db);
    if (!tournamentId) {
      throw new Error('No AVOID_CITY tournament found in database');
    }

    const syncRes = await syncAvoidCityTeamContacts(db, tournamentId);
    const contacts = await getAvoidCityTeamContacts(db, tournamentId);
    console.log(`[ContactsSync] Tournament=${tournamentId} matched=${syncRes.matchedTeams} updated=${syncRes.synced} total=${contacts.length}`);
    for (const c of contacts) {
      console.log(`  ${String(c.slotNumber).padStart(2, '0')}. ${c.teamName} — ${c.contactName}: ${c.contactPhone}`);
    }
  } finally {
    closeDb();
  }
}

main().catch((err) => {
  console.error('[ContactsSync] Failed:', err);
  process.exit(1);
});

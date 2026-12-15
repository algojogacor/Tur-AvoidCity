import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../../src/db/migrate.js';
import { createApp, type FlashPeakApp } from '../../src/index.js';
import { createTournament } from '../../src/competition/tournament.js';
import {
  AVOID_CITY_OFFICIAL_CONTACTS,
  getAvoidCityTeamContacts,
  syncAvoidCityTeamContacts,
} from '../../src/competition/avoid-city-contacts.js';
import type { NormalizedMessage } from '../../src/whatsapp/types.js';

const CENTRAL_GROUP = '120363415044454536@g.us';
const OTHER_GROUP = '120363999999999999@g.us';
const ORGANIZER_JID = '6289505630895@s.whatsapp.net';
const PARTICIPANT_JID = '628111111111@s.whatsapp.net';

function makeMsg(
  text: string,
  chatId: string,
  senderJid: string = PARTICIPANT_JID
): NormalizedMessage {
  const id = randomUUID();
  const now = new Date().toISOString();
  return {
    id,
    provider_message_key: `nomor-${id}`,
    chat_id: chatId,
    sender_raw_address: senderJid,
    sender_normalized_address: senderJid,
    address_type: 'JID',
    is_from_me: false,
    participant: chatId.endsWith('@g.us') ? senderJid : null,
    push_name: 'Peserta',
    message_timestamp: now,
    received_at: now,
    message_type: 'TEXT',
    text_body: text,
    caption: null,
    reply_to_key: null,
    quoted_participant: null,
    quoted_text: null,
    media_metadata: null,
    raw_message: {},
  };
}

describe('Avoid City !nomor command & single-source !schedule contacts', () => {
  let db: Client;
  let tournamentId: string;
  let app: FlashPeakApp;
  const teamIdByName = new Map<string, string>();

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
    const t = await createTournament(db, {
      name: 'AVOID CITY TOURNAMENT S1',
      format: 'AVOID_CITY',
    });
    tournamentId = t.id;
    await db.execute({ sql: `UPDATE tournaments SET status = 'ACTIVE' WHERE id = ?`, args: [tournamentId] });

    const now = new Date().toISOString();
    teamIdByName.clear();
    for (const spec of AVOID_CITY_OFFICIAL_CONTACTS) {
      const teamId = randomUUID();
      const delId = randomUUID();

      // Seed intentionally outdated registration phone numbers for EVROSHEIM & PANGERAN HITAM
      // (simulating Tan Nicholas and Jaw) to prove official single-source overrides them.
      let legacyPhone = spec.contactPhone.replace(/^\+/, '');
      if (spec.teamName === 'EVROSHEIM') legacyPhone = '6281327710594'; // Tan Nicholas
      if (spec.teamName === 'PANGERAN HITAM') legacyPhone = '6283141203031'; // Jaw

      await db.execute({
        sql: `INSERT INTO delegates (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)`,
        args: [delId, spec.contactName, now, now],
      });
      await db.execute({
        sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, source_chat_id, created_at)
              VALUES (?, ?, ?, 'JID', 1, ?, NULL, ?)`,
        args: [randomUUID(), delId, `${legacyPhone}@s.whatsapp.net`, now, now],
      });
      await db.execute({
        sql: `INSERT INTO teams (id, tournament_id, team_name, team_code, delegate_id, registration_status, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, 'VERIFIED', ?, ?)`,
        args: [teamId, tournamentId, spec.teamName, `AC${spec.slotNumber}`, delId, now, now],
      });
      teamIdByName.set(spec.teamName, teamId);
    }

    app = createApp({
      db,
      centralGroupJid: CENTRAL_GROUP,
      organizerJid: ORGANIZER_JID,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    app.stop();
    db.close();
  });

  it('outputs exact 17 official contacts in +62 format without @mentions, enforces cooldown, and blocks outside central group', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T20:30:00+07:00'));

    // 1. DM (participant, registered delegate, and organizer) must be blocked and leak zero numbers
    const registeredDelegateJid = '6285155031316@s.whatsapp.net';
    for (const dmMsg of [
      makeMsg('!nomor', PARTICIPANT_JID, PARTICIPANT_JID),
      makeMsg('!nomor', registeredDelegateJid, registeredDelegateJid),
      makeMsg('!nomor', ORGANIZER_JID, ORGANIZER_JID),
    ]) {
      const dmRes = await app.handleInboundMessage(dmMsg);
      expect(dmRes.commandResult?.success).not.toBe(true);
      expect(dmRes.replyText ?? '').not.toContain('+62');
      expect(dmRes.replyText ?? '').not.toContain('EVROSHEIM');
    }

    // 2. Unauthorized group (participant or organizer) must be blocked and leak zero numbers
    for (const grpMsg of [
      makeMsg('!nomor', OTHER_GROUP, PARTICIPANT_JID),
      makeMsg('!nomor', OTHER_GROUP, ORGANIZER_JID),
    ]) {
      const grpRes = await app.handleInboundMessage(grpMsg);
      expect(grpRes.commandResult?.success).not.toBe(true);
      expect(grpRes.replyText ?? '').not.toContain('+62');
      expect(grpRes.replyText ?? '').not.toContain('EVROSHEIM');
    }

    // 3. Authorized central group returns all 17 lines cleanly
    const res = await app.handleInboundMessage(makeMsg('!nomor', CENTRAL_GROUP, PARTICIPANT_JID));
    expect(res.commandResult?.success).toBe(true);
    expect(res.mentions).toBeUndefined();
    expect(res.commandResult?.metadata?.mentions).toBeUndefined();

    const text = res.replyText || '';
    expect(text).toContain('NOMOR PERWAKILAN TIM — AVOID CITY TOURNAMENT S1');
    expect(text).toContain('Hubungi perwakilan tim lawan untuk koordinasi match.');

    // No @ mentions anywhere
    expect(text).not.toMatch(/@\d+/);

    // Every single slot 01..17 exact line present
    const numberLines = text.split('\n').filter((line) => /^\d{2}\.\s/.test(line));
    expect(numberLines).toHaveLength(17);
    const phonesFound = text.match(/\+62\d+/g) ?? [];
    expect(phonesFound).toHaveLength(17);

    // Explicit regressions: EVROSHEIM & PANGERAN HITAM & TQLA VAPE
    expect(text).toContain('07. EVROSHEIM — EVㆍEGULD: +6288297052112');
    expect(text).toContain('14. PANGERAN HITAM — D: +6285864063821');
    expect(text).toContain('17. TQLA VAPE — Mikka FP: +6282134239799');
    expect(text).not.toContain('81327710594'); // Tan Nicholas
    expect(text).not.toContain('83141203031'); // Jaw
    expect(text).not.toContain('82284614970'); // Leozeo (old TQLA VAPE contact)
    expect(text).not.toContain('89505630895'); // Panitia Arya
    expect(text).not.toContain('81372747250'); // Panitia Benned

    // 4. Cooldown blocks immediate spam, allows after 60s
    const spamRes = await app.handleInboundMessage(makeMsg('!nomor', CENTRAL_GROUP, ORGANIZER_JID));
    expect(spamRes.commandResult?.success).toBe(false);
    expect(spamRes.commandResult?.error).toBe('COOLDOWN');
    expect(spamRes.replyText).not.toContain('+6288297052112');

    vi.advanceTimersByTime(61_000);
    const afterCooldown = await app.handleInboundMessage(makeMsg('!nomor', CENTRAL_GROUP, PARTICIPANT_JID));
    expect(afterCooldown.commandResult?.success).toBe(true);
    expect(afterCooldown.replyText).toContain('01. REVENGER BUTTERFLY — AP/Isa: +62882010219983');
  });

  it('uses the same official team_contacts source for !schedule with clickable +62 numbers and zero mentions', async () => {
    const now = new Date().toISOString();
    const evrosId = teamIdByName.get('EVROSHEIM')!;
    const pangeranId = teamIdByName.get('PANGERAN HITAM')!;
    const tqlaId = teamIdByName.get('TQLA VAPE')!;
    const infernoId = teamIdByName.get('7SB INFERNO')!;

    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?),
                   (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?)`,
      args: [
        randomUUID(), tournamentId, evrosId, pangeranId, evrosId, now, evrosId, now, now,
        randomUUID(), tournamentId, tqlaId, infernoId, tqlaId, now, tqlaId, now, now,
      ],
    });

    const schedRes = await app.handleInboundMessage(makeMsg('!schedule', CENTRAL_GROUP, PARTICIPANT_JID));
    expect(schedRes.commandResult?.success).toBe(true);
    expect(schedRes.commandResult?.metadata?.mentions).toBeUndefined();

    const text = schedRes.replyText || '';
    expect(text).toContain('EVROSHEIM');
    expect(text).toContain('PANGERAN HITAM');
    expect(text).toContain('+6288297052112 vs +6285864063821');
    expect(text).toContain('+6282134239799 vs +6285349502115');
    expect(text).not.toContain('6281327710594'); // Tan Nicholas old contact gone
    expect(text).not.toContain('6283141203031'); // Jaw old contact gone
    expect(text).not.toContain('6282284614970'); // Leozeo old contact gone
    expect(text).not.toMatch(/@\d+/); // No @ mentions in Avoid City schedule

    // Verify syncAvoidCityTeamContacts idempotency & upsert correction on stale slot 17
    const sync2 = await syncAvoidCityTeamContacts(db, tournamentId);
    expect(sync2.synced).toBe(0);
    expect(sync2.matchedTeams).toBe(17);

    await db.execute({
      sql: `UPDATE team_contacts SET contact_name = 'Leozeo', contact_phone = '+6282284614970' WHERE team_id = ?`,
      args: [tqlaId],
    });
    const syncRepair = await syncAvoidCityTeamContacts(db, tournamentId);
    expect(syncRepair.synced).toBe(1);
    expect(syncRepair.matchedTeams).toBe(17);

    const list = await getAvoidCityTeamContacts(db, tournamentId);
    expect(list).toHaveLength(17);
    const slot17 = list.find((item) => item.slotNumber === 17);
    expect(slot17?.contactName).toBe('Mikka FP');
    expect(slot17?.contactPhone).toBe('+6282134239799');
  });
});

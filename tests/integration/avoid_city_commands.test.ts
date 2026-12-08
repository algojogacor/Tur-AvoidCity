import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../src/db/migrate.js';
import { createApp } from '../../src/index.js';
import type { NormalizedMessage } from '../../src/whatsapp/types.js';

describe('Avoid City WhatsApp commands (AVOID_CITY mode)', () => {
  let db: Client;
  const organizerPhone = '6289505630895';
  const organizerJid = '6289505630895@s.whatsapp.net';
  const regularUserJid = '6281111111111@s.whatsapp.net';
  const centralGroupJid = '120363000000000999@g.us';

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  function createTextMessage(senderJid: string, chatId: string, text: string): NormalizedMessage {
    return {
      id: randomUUID(),
      provider_message_key: randomUUID(),
      chat_id: chatId,
      sender_raw_address: senderJid,
      sender_normalized_address: senderJid,
      address_type: 'JID',
      is_from_me: false,
      participant: senderJid,
      push_name: 'Test Sender',
      message_timestamp: new Date().toISOString(),
      received_at: new Date().toISOString(),
      message_type: 'TEXT',
      text_body: text,
      caption: null,
      reply_to_key: null,
      quoted_participant: null,
      quoted_text: null,
      raw_message: {} as any,
    };
  }

  async function createAvoidCityTournament(name = 'Avoid City Tournament S1'): Promise<string> {
    const now = new Date().toISOString();
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO tournaments (id, name, status, timezone, rules_version, config_json, created_at, updated_at)
            VALUES (?, ?, 'REGISTRATION', 'Asia/Jakarta', '1.0.0', ?, ?, ?)`,
      args: [
        id,
        name,
        JSON.stringify({
          format: 'AVOID_CITY',
          game_duration_minutes: 7,
          kickoff_time: '19:00',
          confirmation_deadline: '22:00',
          grace_period_minutes: 5,
          report_window_minutes: 15,
          group_qualifiers_per_group: 2,
          points_win: 3,
          points_draw: 1,
          points_loss: 0,
          wo_goals_winner: 3,
          wo_goals_loser: 0,
          ko_transfer_open: false,
        }),
        now,
        now,
      ],
    });
    return id;
  }

  async function seedVerifiedTeam(tournamentId: string, name: string): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, registration_status, created_at, updated_at)
            VALUES (?, ?, ?, 'VERIFIED', ?, ?)`,
      args: [id, tournamentId, name, now, now],
    });
    return id;
  }

  it('creates an AVOID_CITY tournament via !createtournament with the "avoidcity" token', async () => {
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(
      createTextMessage(organizerJid, centralGroupJid, '!createtournament Avoid City Tournament S1 avoidcity')
    );

    expect(res.commandResult?.success).toBe(true);
    expect(res.replyText).toContain('AVOID CITY');
    expect(res.replyText).toContain('BO1 7 menit');

    const t = await db.execute("SELECT config_json FROM tournaments WHERE name = 'Avoid City Tournament S1'");
    const config = JSON.parse(String(t.rows[0].config_json));
    expect(config.format).toBe('AVOID_CITY');
    expect(config.game_duration_minutes).toBe(7);
    expect(config.grace_period_minutes).toBe(5);
  });

  it('rejects !draw when fewer than 12 teams are verified (Avoid City bracket minimum)', async () => {
    const tournamentId = await createAvoidCityTournament();
    for (let i = 1; i <= 11; i++) {
      await seedVerifiedTeam(tournamentId, `Team ${String(i).padStart(2, '0')}`);
    }
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!draw'));

    expect(res.commandResult?.success).toBe(false);
    expect(res.replyText).toContain('Minimal 12 tim');
  });

  it('runs !draw for 16 teams, announces the 24 Besar bracket, and shows it in !bagan', async () => {
    const tournamentId = await createAvoidCityTournament();
    for (let i = 1; i <= 16; i++) {
      await seedVerifiedTeam(tournamentId, `Team ${String(i).padStart(2, '0')}`);
    }
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const drawRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!draw'));
    expect(drawRes.commandResult?.success).toBe(true);
    expect(drawRes.replyText).toContain('BAGAN KIRI (LEFT BRACKET)');
    expect(drawRes.replyText).toContain('BAGAN KANAN (RIGHT BRACKET)');
    expect(drawRes.replyText).toContain('M-L1');
    expect(drawRes.replyText).toContain('(Host)');
    expect(drawRes.replyText).toContain('BYE');

    // Tournament transitioned to ACTIVE.
    const statusRes = await db.execute({
      sql: 'SELECT status FROM tournaments WHERE id = ?',
      args: [tournamentId],
    });
    expect(String(statusRes.rows[0].status)).toBe('ACTIVE');

    // !bagan shows the same bracket tree.
    const baganRes = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!bagan'));
    expect(baganRes.commandResult?.success).toBe(true);
    expect(baganRes.replyText).toContain('BABAK 24 BESAR (BO1 — 7 MENIT)');
    expect(baganRes.replyText).toContain('BAGAN KIRI');

    // 4 real BO1 fixtures (2 per bracket with 16 teams).
    const fixtures = await db.execute({
      sql: "SELECT COUNT(*) AS c FROM fixtures WHERE tournament_id = ? AND round_code = 'ROUND_OF_24'",
      args: [tournamentId],
    });
    expect(Number((fixtures.rows[0] as Record<string, unknown>).c)).toBe(4);
  });

  it('blocks interactive registration commands politely (points to Admin 0895-0563-0895)', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    for (const cmd of [
      '!onboarding',
      '!daftarroster Garuda FC GK: Ikyy | Inti: Budi, Joko, Doni, Reza | Cadangan: Rian',
      '!daftarpemain Garuda FC GK: Ikyy',
      '!gantipemain 1 Budi',
      '!koroster Garuda FC',
    ]) {
      const res = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, cmd));
      expect(res.commandResult?.success).toBe(false);
      expect(res.replyText).toContain('0895-0563-0895');
      expect(res.replyText).toContain('panitia');
    }
  });

  it('keeps read-only !roster working in AVOID_CITY mode (shows UIDs and delegate contact)', async () => {
    const tournamentId = await createAvoidCityTournament();
    const teamId = await seedVerifiedTeam(tournamentId, 'Avoid Prime');

    // Delegate + identity.
    const delegateId = randomUUID();
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO delegates (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)`,
      args: [delegateId, 'Delegasi Prime', now, now],
    });
    await db.execute({
      sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, source_chat_id, created_at)
            VALUES (?, ?, ?, 'JID', 1, NULL, NULL, ?)`,
      args: [randomUUID(), delegateId, '6281200000009@s.whatsapp.net', now],
    });
    await db.execute({
      sql: 'UPDATE teams SET delegate_id = ? WHERE id = ?',
      args: [delegateId, teamId],
    });

    // Roster with UIDs.
    const players: Array<[string, string, 'GOALKEEPER' | 'OUTFIELD', 'STARTER' | 'SUBSTITUTE']> = [
      ['AVDㆍKiper', '90000001', 'GOALKEEPER', 'STARTER'],
      ['AVDㆍStriker', '90000002', 'OUTFIELD', 'STARTER'],
      ['AVDㆍSub', '90000003', 'OUTFIELD', 'SUBSTITUTE'],
    ];
    for (let i = 0; i < players.length; i++) {
      const [nick, uid, position, rosterType] = players[i]!;
      await db.execute({
        sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, status, game_uid, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        args: [
          randomUUID(),
          tournamentId,
          teamId,
          nick,
          nick.normalize('NFC'),
          nick.toLowerCase().replace(/[^a-z0-9]/g, ''),
          position,
          i + 1,
          rosterType,
          uid,
          now,
          now,
        ],
      });
    }

    const app = createApp({ db, organizerPhone, centralGroupJid });
    const res = await app.handleInboundMessage(
      createTextMessage(regularUserJid, centralGroupJid, '!roster Avoid Prime')
    );

    expect(res.commandResult?.success).toBe(true);
    expect(res.replyText).toContain('ROSTER TIM — [AVOID PRIME]');
    expect(res.replyText).toContain('6281200000009');
    expect(res.replyText).toContain('90000001');
    expect(res.replyText).toContain('Cadangan (Subs)');

    // Registration via !roster is blocked in AVOID_CITY mode.
    const regRes = await app.handleInboundMessage(
      createTextMessage(regularUserJid, centralGroupJid, '!roster Avoid Prime GK: Ikyy | Inti: Budi, Joko, Doni, Reza')
    );
    expect(regRes.commandResult?.success).toBe(false);
    expect(regRes.replyText).toContain('0895-0563-0895');
  });

  it('shows the Avoid City team list (X / 24 Tim) via !tim and !peserta', async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedVerifiedTeam(tournamentId, 'Avoid Prime');
    const app = createApp({ db, organizerPhone, centralGroupJid });

    for (const cmd of ['!tim', '!peserta']) {
      const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, cmd));
      expect(res.commandResult?.success).toBe(true);
      expect(res.replyText).toContain('DAFTAR TIM TERDAFTAR');
      expect(res.replyText).toContain('1 / 24 Tim');
      expect(res.replyText).toContain('Avoid Prime');
    }
  });

  it('!rule shows the Avoid City ruleset (7 menit, 5 MENIT WO, prizepool) — never Gojiha numbers', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!rule'));

    expect(res.commandResult?.success).toBe(true);
    expect(res.replyText).toContain('7 menit');
    expect(res.replyText).toContain('5 MENIT');
    expect(res.replyText).toContain('Rp 300.000');
    expect(res.replyText).toContain('Rp 48.000');
    expect(res.replyText).toContain('19.00–22.00 WIB');
    expect(res.replyText).toContain('Rp 12.000');
    expect(res.replyText).toContain('BO3');
    expect(res.replyText).toContain('Top 2 tiap grup');
    expect(res.replyText).toContain('Juara 1, 2 & 3');
    expect(res.replyText).toContain('perubahan rule akan diumumkan menyusul');
    expect(res.replyText).toContain('sudah tercatat manual');
    expect(res.replyText).toContain('tidak perlu kirim screenshot');
    expect(res.replyText).toContain('0813-7274-7250');
    expect(res.replyText).not.toContain('10 menit');
    expect(res.replyText).not.toContain('BO5');
  });

  it('routes plain-text "Min Avo" mentions to the AI persona (no provider → friendly fallback)', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(
      createTextMessage(regularUserJid, centralGroupJid, 'Min Avo, kamu siapa?')
    );

    expect(res.handled).toBe(true);
    expect(res.type).toBe('AI_CHAT');
    expect(res.replyText).toContain('Min Avo');
  });

  it('!help lists the new !bagan and !gg commands', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!help'));
    expect(res.commandResult?.success).toBe(true);
    expect(res.replyText).toContain('!bagan');
    // !gg is organizer-only: visible to the organizer.
    const orgRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!help'));
    expect(orgRes.replyText).toContain('!gg');
    expect(orgRes.replyText).toContain('!bagan');
    expect(orgRes.replyText).toContain('!startknockout');
  });

  it('!standings reports unknown group X before the mini-groups exist', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!standings X'));
    expect(res.commandResult?.success).toBe(false);
    expect(res.replyText).toContain('Belum ada grup');
  });

  it('!setgk records manual GK saves for a completed match and reflects the exact count in !awards', async () => {
    const tournamentId = await createAvoidCityTournament();
    const teamAId = await seedVerifiedTeam(tournamentId, 'HELIX MOONBREAKER');
    const teamBId = await seedVerifiedTeam(tournamentId, 'ASTRA LUMINA');
    const now = new Date().toISOString();

    const gkId = randomUUID();
    await db.execute({
      sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, status, created_at, updated_at)
            VALUES (?, ?, ?, 'HXㆍMazino', 'HXㆍMazino', 'hxmazino', 'GOALKEEPER', 1, 'STARTER', 'ACTIVE', ?, ?)`,
      args: [gkId, tournamentId, teamAId, now, now],
    });
    const fixtureId = randomUUID();
    const gameId = randomUUID();
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'COMPLETED', ?, ?)`,
      args: [fixtureId, tournamentId, teamAId, teamBId, teamAId, now, teamAId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO games (id, fixture_id, series_id, game_number, status, team_a_score, team_b_score, winner_team_id, is_draw, is_walkover, walkover_type, evidence_status, created_at, updated_at)
            VALUES (?, ?, NULL, 1, 'COMPLETED', 3, 1, ?, 0, 0, 'NONE', 'VERIFIED', ?, ?)`,
      args: [gameId, fixtureId, teamAId, now, now],
    });

    const app = createApp({ db, organizerPhone, centralGroupJid });

    // Before !setgk, !awards shows the manual 22:00 recap placeholder for GK.
    const beforeAwards = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!awards'));
    expect(beforeAwards.replyText).toContain('Menunggu rekap manual statistik kiper');

    // Non-organizer cannot run !setgk.
    const denied = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!setgk Mazino 9'));
    expect(denied.commandResult?.success).toBe(false);

    // Organizer records 9 saves for Mazino.
    const setRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!setgk Mazino 9'));
    expect(setRes.commandResult?.success).toBe(true);
    expect(setRes.replyText).toContain('HXㆍMazino');
    expect(setRes.replyText).toContain('9 Saves');

    // !awards now renders the exact GK saves figure.
    const afterAwards = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!awards'));
    expect(afterAwards.commandResult?.success).toBe(true);
    expect(afterAwards.replyText).toContain('HXㆍMazino');
    expect(afterAwards.replyText).toContain('9 Saves');
  });

  it('!team, !status, and !roster (exact, team_code, fuzzy typo, and pending) work for Avoid City', async () => {
    const tournamentId = await createAvoidCityTournament();
    const noxId = await seedVerifiedTeam(tournamentId, 'NOX APEX');
    const astraId = await seedVerifiedTeam(tournamentId, 'ASTRA LUMINA');
    await db.execute({ sql: `UPDATE teams SET team_code = 'ATL' WHERE id = ?`, args: [astraId] });
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, game_uid, status, created_at, updated_at)
            VALUES (?, ?, ?, 'ATL_operlek', 'ATL_operlek', 'atloperlek', 'GOALKEEPER', 1, 'STARTER', '9990001', 'ACTIVE', ?, ?)`,
      args: [randomUUID(), tournamentId, astraId, now, now],
    });
    expect(noxId).toBeTruthy();

    const app = createApp({ db, organizerPhone, centralGroupJid });

    const teamRes = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!team'));
    expect(teamRes.commandResult?.success).toBe(true);
    expect(teamRes.replyText).toContain('2 / 24 Tim');

    const statusRes = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!status'));
    expect(statusRes.commandResult?.success).toBe(true);
    expect(statusRes.replyText).toContain('2 / 24 Tim');
    expect(statusRes.replyText).toContain('24 Besar');
    expect(statusRes.replyText).not.toContain('4 Grup');

    // Exact code match (!roster atl)
    const codeRoster = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!roster atl'));
    expect(codeRoster.commandResult?.success).toBe(true);
    expect(codeRoster.replyText).toContain('ASTRA LUMINA');
    expect(codeRoster.replyText).toContain('ATL_operlek');

    // Fuzzy typo match + pending roster (!roster nox apek)
    const typoRoster = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!roster nox apek'));
    expect(typoRoster.commandResult?.success).toBe(true);
    expect(typoRoster.replyText).toContain('NOX APEX');
    expect(typoRoster.replyText).toContain('Roster belum disetor');
  });
});

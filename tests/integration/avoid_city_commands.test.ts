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
    expect(res.replyText).toContain('BO2 Agregat');

    const t = await db.execute("SELECT config_json FROM tournaments WHERE name = 'Avoid City Tournament S1'");
    const config = JSON.parse(String(t.rows[0].config_json));
    expect(config.format).toBe('AVOID_CITY');
    expect(config.game_duration_minutes).toBe(6);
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
    expect(baganRes.replyText).toContain('BABAK PENDAHULUAN (BO2 AGREGAT — 2x6 MENIT)');
    expect(baganRes.replyText).toContain('BAGAN KIRI');

    // 4 real BO2 fixtures (2 per bracket with 16 teams).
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

  it('!rule shows the final Avoid City BO2 Aggregate 17-team ruleset & Rp216.000 prizepool — never old 24-team/BO1/Rp300k/Gojiha numbers', async () => {
    await createAvoidCityTournament();
    const app = createApp({ db, organizerPhone, centralGroupJid });

    const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!rule'));

    expect(res.commandResult?.success).toBe(true);
    const txt = res.replyText || '';
    expect(txt).toContain('17 Tim');
    expect(txt).toContain('5 match BO2 Agregat');
    expect(txt).toContain('7 tim mendapat BYE');
    expect(txt).toContain('BO2 Agregat');
    expect(txt).toContain('6 menit');
    expect(txt).toContain('Golden Goal 5 menit');
    expect(txt).toContain('kick-off acak');
    expect(txt).toContain('5 MENIT');
    expect(txt).toContain('Rp216.000');
    expect(txt).toContain('Rp108.000');
    expect(txt).toContain('Rp65.000');
    expect(txt).toContain('Rp43.000');
    expect(txt).toContain('14 hari kerja');
    expect(txt).toContain('19.00–22.00 WIB');
    expect(txt).toContain('19.30 WIB');
    expect(txt).toContain('19.40 WIB');
    expect(txt).toContain('TikTok AVOID');
    expect(txt).toContain('BO3 Live');
    expect(txt).toContain('Top 2');
    expect(txt).toContain('!nomor');
    expect(txt).toContain('!setgk');
    expect(txt).toContain('0813-7274-7250');
    // Must never leak old TM rules (24 teams, BO1, 7m, Rp300k, Diamond) or Gojiha rules (10m, BO5)
    expect(txt.toLowerCase()).not.toContain('24 tim');
    expect(txt).not.toContain('BO1');
    expect(txt).not.toContain('300.000');
    expect(txt).not.toContain('7 menit');
    expect(txt.toLowerCase()).not.toContain('diamond');
    expect(txt).not.toContain('10 menit');
    expect(txt).not.toContain('BO5');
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

    // Before !setgk, !awards shows that GK saves are read from scoreboard or set via !setgk.
    const beforeAwards = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!awards'));
    expect(beforeAwards.replyText).toContain('otomatis terbaca dari papan skor SIMPAN/SAVES');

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
    expect(statusRes.replyText).toContain('Pendahuluan');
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

  it('!schedule displays 6 Besar Mini-Grup matches alongside completed 24/12 Besar KO fixtures', async () => {
    const tournamentId = await createAvoidCityTournament();
    await db.execute({ sql: `UPDATE tournaments SET status = 'ACTIVE' WHERE id = ?`, args: [tournamentId] });
    const teams: string[] = [];
    for (let i = 1; i <= 6; i++) {
      teams.push(await seedVerifiedTeam(tournamentId, `Alpha ${i}`));
    }
    const now = new Date().toISOString();

    // Completed Round of 24 fixture
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'COMPLETED', ?, ?)`,
      args: [randomUUID(), tournamentId, teams[0]!, teams[1]!, teams[0]!, now, teams[0]!, now, now],
    });

    // Mini-Grup X + Y fixtures
    const drawId = randomUUID();
    const gxId = randomUUID();
    const gyId = randomUUID();
    await db.execute({
      sql: `INSERT INTO group_draws (id, tournament_id, status, group_config_json, eligible_team_snapshot_json, algorithm, algorithm_version, created_at, completed_at)
            VALUES (?, ?, 'COMPLETED', '{}', '[]', 'DETERMINISTIC', '1.0', ?, ?)`,
      args: [drawId, tournamentId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO groups (id, draw_id, group_code, display_order) VALUES (?, ?, 'X', 1), (?, ?, 'Y', 2)`,
      args: [gxId, drawId, gyId, drawId],
    });
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'GROUP', ?, 'MINI_GROUP_X', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?),
                   (?, ?, 'GROUP', ?, 'MINI_GROUP_Y', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?)`,
      args: [
        randomUUID(), tournamentId, gxId, teams[0]!, teams[2]!, teams[0]!, now, teams[0]!, now, now,
        randomUUID(), tournamentId, gyId, teams[3]!, teams[4]!, teams[3]!, now, teams[3]!, now, now,
      ],
    });

    const app = createApp({ db, organizerPhone, centralGroupJid });
    const res = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!schedule'));
    expect(res.commandResult?.success).toBe(true);
    expect(res.replyText).toContain('GRUP X');
    expect(res.replyText).toContain('GRUP Y');
    expect(res.replyText).toContain('*Alpha 1* vs *Alpha 3*');
  });

  it('requires !gg when Rank 2 vs Rank 3 tie identically and resolves Group X and Y independently', async () => {
    const tournamentId = await createAvoidCityTournament();
    await db.execute({ sql: `UPDATE tournaments SET status = 'ACTIVE' WHERE id = ?`, args: [tournamentId] });
    const teamIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      teamIds.push(await seedVerifiedTeam(tournamentId, `Squad ${i}`));
    }

    const now = new Date().toISOString();
    const draw24Id = randomUUID();
    const draw12Id = randomUUID();
    const drawId = randomUUID();
    const gxId = randomUUID();
    const gyId = randomUUID();
    const miniJson = JSON.stringify({
      group_x: [
        { team_id: teamIds[0], team_name: 'Squad 1' },
        { team_id: teamIds[1], team_name: 'Squad 2' },
        { team_id: teamIds[2], team_name: 'Squad 3' },
      ],
      group_y: [
        { team_id: teamIds[3], team_name: 'Squad 4' },
        { team_id: teamIds[4], team_name: 'Squad 5' },
        { team_id: teamIds[5], team_name: 'Squad 6' },
      ],
    });
    await db.execute({
      sql: `INSERT INTO group_draws (id, tournament_id, status, group_config_json, eligible_team_snapshot_json, algorithm, algorithm_version, result_json, created_at, completed_at)
            VALUES (?, ?, 'COMPLETED', '{}', '[]', 'AVOID_CITY_24_BESAR', '1.0', '{}', ?, ?),
                   (?, ?, 'COMPLETED', '{}', '[]', 'AVOID_CITY_12_BESAR', '1.0', '{}', ?, ?),
                   (?, ?, 'COMPLETED', '{}', '[]', 'AVOID_CITY_MINI_GROUP', '1.0', ?, ?, ?)`,
      args: [draw24Id, tournamentId, now, now, draw12Id, tournamentId, now, now, drawId, tournamentId, miniJson, now, now],
    });
    await db.execute({
      sql: `INSERT INTO groups (id, draw_id, group_code, display_order) VALUES (?, ?, 'X', 1), (?, ?, 'Y', 2)`,
      args: [gxId, drawId, gyId, drawId],
    });

    // Seed exact 2nd-vs-3rd tie in Group X (Squad 2 == Squad 3 on PTS/GD/GF & H2H 1-1)
    // and exact 2nd-vs-3rd tie in Group Y (Squad 5 == Squad 6).
    const rows = [
      [gxId, teamIds[0]!, 1, 2, 2, 0, 0, 4, 1, 3, 6],
      [gxId, teamIds[1]!, 2, 2, 0, 1, 1, 2, 3, -1, 1],
      [gxId, teamIds[2]!, 3, 2, 0, 1, 1, 2, 3, -1, 1],
      [gyId, teamIds[3]!, 1, 2, 2, 0, 0, 5, 0, 5, 6],
      [gyId, teamIds[4]!, 2, 2, 0, 1, 1, 1, 3, -2, 1],
      [gyId, teamIds[5]!, 3, 2, 0, 1, 1, 1, 3, -2, 1],
    ] as const;
    for (const [gid, tid, pos, p, w, d, l, gf, ga, gd, pts] of rows) {
      await db.execute({
        sql: `INSERT INTO group_members (group_id, team_id, draw_position) VALUES (?, ?, ?)`,
        args: [gid, tid, pos],
      });
      await db.execute({
        sql: `INSERT INTO standings (tournament_id, group_id, team_id, played, wins, draws, losses, goals_for, goals_against, goal_difference, points, head_to_head_points, computed_at, source_revision)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'test')`,
        args: [tournamentId, gid, tid, p, w, d, l, gf, ga, gd, pts, now],
      });
    }

    // Complete 1-1 draw between Rank 2 and Rank 3 in each group so H2H is deadlocked too.
    for (const [gid, rcode, a, b] of [
      [gxId, 'MINI_GROUP_X', teamIds[1]!, teamIds[2]!],
      [gyId, 'MINI_GROUP_Y', teamIds[4]!, teamIds[5]!],
    ] as const) {
      const fId = randomUUID();
      await db.execute({
        sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
              VALUES (?, ?, 'GROUP', ?, ?, ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'COMPLETED', ?, ?)`,
        args: [fId, tournamentId, gid, rcode, a, b, a, now, a, now, now],
      });
      await db.execute({
        sql: `INSERT INTO games (id, fixture_id, series_id, game_number, status, team_a_score, team_b_score, winner_team_id, is_draw, is_walkover, walkover_type, evidence_status, created_at, updated_at)
              VALUES (?, ?, NULL, 1, 'COMPLETED', 1, 1, NULL, 1, 0, 'NONE', 'VERIFIED', ?, ?)`,
        args: [randomUUID(), fId, now, now],
      });
    }

    const app = createApp({ db, organizerPhone, centralGroupJid });

    // Before !gg, advancing to Semifinal blocks because Rank 2 vs Rank 3 are tied identically.
    const blocked = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!startknockout'));
    expect(blocked.commandResult?.success).toBe(false);
    expect(blocked.replyText).toContain('!gg');

    // Resolve Group X first, then Group Y without overwriting X!
    const ggX = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!gg X Squad 1, Squad 2, Squad 3'));
    expect(ggX.commandResult?.success).toBe(true);
    const ggY = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!gg Y Squad 4, Squad 6, Squad 5'));
    expect(ggY.commandResult?.success).toBe(true);

    const drawRow = await db.execute({ sql: `SELECT result_json FROM group_draws WHERE id = ?`, args: [drawId] });
    const miniRes = JSON.parse(String(drawRow.rows[0].result_json));
    expect(miniRes.tiebreak_resolutions.X.ordered_team_ids).toEqual([teamIds[0], teamIds[1], teamIds[2]]);
    expect(miniRes.tiebreak_resolutions.Y.ordered_team_ids).toEqual([teamIds[3], teamIds[5], teamIds[4]]);

    const ok = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!startknockout'));
    expect(ok.commandResult?.success).toBe(true);
    expect(ok.replyText).toContain('SEMIFINAL');
  });

  it('keeps tournament ACTIVE when FINAL finishes before THIRD_PLACE, and allows !setstat without clobbering !setgk saves', async () => {
    const tournamentId = await createAvoidCityTournament();
    await db.execute({ sql: `UPDATE tournaments SET status = 'ACTIVE' WHERE id = ?`, args: [tournamentId] });
    const t1 = await seedVerifiedTeam(tournamentId, 'Champ One');
    const t2 = await seedVerifiedTeam(tournamentId, 'Runner Two');
    const t3 = await seedVerifiedTeam(tournamentId, 'Bronze Three');
    const t4 = await seedVerifiedTeam(tournamentId, 'Fourth Four');
    const now = new Date().toISOString();

    const pOutId = randomUUID();
    const pGkId = randomUUID();
    await db.execute({
      sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, status, created_at, updated_at)
            VALUES (?, ?, ?, 'AceStriker', 'AceStriker', 'acestriker', 'OUTFIELD', 2, 'STARTER', 'ACTIVE', ?, ?),
                   (?, ?, ?, 'WallKeeper', 'WallKeeper', 'wallkeeper', 'GOALKEEPER', 1, 'STARTER', 'ACTIVE', ?, ?)`,
      args: [pOutId, tournamentId, t1, now, now, pGkId, tournamentId, t1, now, now],
    });

    const finalFixId = randomUUID();
    const thirdFixId = randomUUID();
    const finalSeriesId = randomUUID();
    const thirdSeriesId = randomUUID();
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'FINAL', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?),
                   (?, ?, 'KNOCKOUT', NULL, 'THIRD_PLACE', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?)`,
      args: [finalFixId, tournamentId, t1, t2, t1, now, t1, now, now, thirdFixId, tournamentId, t3, t4, t3, now, t3, now, now],
    });
    await db.execute({
      sql: `INSERT INTO series (id, fixture_id, format, target_wins, status, created_at, updated_at)
            VALUES (?, ?, 'BO3', 2, 'IN_PROGRESS', ?, ?),
                   (?, ?, 'BO3', 2, 'IN_PROGRESS', ?, ?)`,
      args: [finalSeriesId, finalFixId, now, now, thirdSeriesId, thirdFixId, now, now],
    });

    const app = createApp({ db, organizerPhone, centralGroupJid });

    // Record Final 2-0 win via !kores while THIRD_PLACE is still pending.
    const f1 = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!kores ${finalFixId} 1 3-1`));
    expect(f1.commandResult?.success).toBe(true);
    const f2 = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!kores ${finalFixId} 2 2-0`));
    expect(f2.commandResult?.success).toBe(true);

    const midStatus = await db.execute({ sql: `SELECT status FROM tournaments WHERE id = ?`, args: [tournamentId] });
    expect(String(midStatus.rows[0].status)).toBe('ACTIVE');

    // Now record !setgk and !setstat on the Live Stream Final without clobbering saves!
    const gkRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!setgk WallKeeper 7`));
    expect(gkRes.commandResult?.success).toBe(true);
    const statRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!setstat AceStriker 4 2 5`));
    expect(statRes.commandResult?.success).toBe(true);
    expect(statRes.replyText).toContain('4G / 2A / 5Def');

    // Re-running !setgk + !setstat verifies neither clobbers the other and !awards displays both.
    const awardsRes = await app.handleInboundMessage(createTextMessage(regularUserJid, centralGroupJid, '!awards'));
    expect(awardsRes.commandResult?.success).toBe(true);
    expect(awardsRes.replyText).toContain('AceStriker');
    expect(awardsRes.replyText).toContain('WallKeeper');

    // Finish THIRD_PLACE -> tournament now transitions to COMPLETED.
    await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!kores ${thirdFixId} 1 2-1`));
    await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, `!kores ${thirdFixId} 2 3-2`));
    const endStatus = await db.execute({ sql: `SELECT status FROM tournaments WHERE id = ?`, args: [tournamentId] });
    expect(String(endStatus.rows[0].status)).toBe('COMPLETED');

    // !help in AVOID_CITY mode hides Gojiha commands and exposes Avoid City commands cleanly.
    const helpRes = await app.handleInboundMessage(createTextMessage(organizerJid, centralGroupJid, '!help'));
    expect(helpRes.commandResult?.success).toBe(true);
    expect(helpRes.replyText).toContain('AVOID CITY TOURNAMENT S1');
    expect(helpRes.replyText).toContain('!setstat');
    expect(helpRes.replyText).not.toContain('*!drawknockout*');
    expect(helpRes.replyText).not.toContain('*!advance*');
  });
});

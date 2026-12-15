import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../../src/db/migrate.js';
import { createTournament } from '../../src/competition/tournament.js';
import { createApp, type FlashPeakApp } from '../../src/index.js';
import { ProviderRouter } from '../../src/ai/router.js';
import type { AIRequest, AIResponse, ProviderAdapter } from '../../src/ai/adapter.js';
import type { NormalizedMessage } from '../../src/whatsapp/types.js';
import { aggregatePlayerStats } from '../../src/stats/aggregator.js';
import { calculateTournamentAwards } from '../../src/stats/awards.js';
import { buildAvoidCityBracketRenderData } from '../../src/competition/avoid-city-bracket-image.js';
import { AVOID_CITY_META_ALGORITHMS } from '../../src/competition/avoid-city.js';
import { generateGroupStageFixtures } from '../../src/competition/fixtures.js';
import { recalculateAndPersistGroupStandings } from '../../src/competition/standings.js';

const GROUP_JID = '120363415044454536@g.us';
const ORG_JID = '6289505630895@s.whatsapp.net';

interface MockExtractionSpec {
  leftScore: number;
  rightScore: number;
  leftGkSaves?: number;
  rightGkSaves?: number;
}

function createMockAiRouter(queue: MockExtractionSpec[]): ProviderRouter {
  const adapter = {
    name: 'MOCK_BO2',
    model: 'mock-vision',
    capabilities: {
      vision: true,
      text: true,
      structured_output: true,
      supported_mime_types: ['image/jpeg', 'image/png'],
    },
    healthCheck: async () => true,
    execute: async (req: AIRequest): Promise<AIResponse<unknown>> => {
      if (req.task === 'CLASSIFY') {
        const j = {
          screen_type: 'MAIN_MATCH_SUMMARY',
          confidence: 0.99,
          reason: 'scoreboard',
          visual_features: [],
          uncertainties: [],
        };
        return {
          raw_text: JSON.stringify(j),
          parsed_json: j,
          telemetry: {
            provider: 'MOCK_BO2',
            model: 'm',
            task_type: 'CLASSIFY',
            latency_ms: 1,
            input_tokens: 1,
            output_tokens: 1,
            status: 'SUCCESS',
            error_code: null,
          },
        };
      }

      if (req.task === 'EXTRACT_MATCH') {
        const spec = queue.shift() ?? { leftScore: 0, rightScore: 0 };
        const j = {
          screen_type: 'MAIN_MATCH_SUMMARY',
          team_a_score: spec.leftScore,
          team_b_score: spec.rightScore,
          result_indicator: spec.leftScore === spec.rightScore ? 'DRAW' : 'WIN',
          team_a_players: [
            { nickname_raw: 'Alpha_Striker', rating: 9.2, goals: spec.leftScore, assists: 0, passes: 8, defense: 3, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Alpha_Mid', rating: 8.1, goals: 0, assists: spec.leftScore, passes: 10, defense: 4, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Alpha_Wing', rating: 7.8, goals: 0, assists: 0, passes: 6, defense: 2, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Alpha_Def', rating: 7.9, goals: 0, assists: 0, passes: 5, defense: 6, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Alpha_GK', rating: null, goals: 0, assists: 0, passes: 0, defense: null, is_goalkeeper: true, saves: spec.leftGkSaves ?? 0 },
          ],
          team_b_players: [
            { nickname_raw: 'Beta_Striker', rating: 8.9, goals: spec.rightScore, assists: 0, passes: 7, defense: 3, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Beta_Mid', rating: 7.7, goals: 0, assists: spec.rightScore, passes: 9, defense: 3, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Beta_Wing', rating: 7.4, goals: 0, assists: 0, passes: 5, defense: 2, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Beta_Def', rating: 7.5, goals: 0, assists: 0, passes: 4, defense: 5, is_goalkeeper: false, saves: null },
            { nickname_raw: 'Beta_GK', rating: null, goals: 0, assists: 0, passes: 0, defense: null, is_goalkeeper: true, saves: spec.rightGkSaves ?? 0 },
          ],
          confidence: 0.96,
          unreadable_fields: [],
          uncertainties: [],
        };
        return {
          raw_text: JSON.stringify(j),
          parsed_json: j,
          telemetry: {
            provider: 'MOCK_BO2',
            model: 'm',
            task_type: 'EXTRACT_MATCH',
            latency_ms: 1,
            input_tokens: 1,
            output_tokens: 1,
            status: 'SUCCESS',
            error_code: null,
          },
        };
      }

      throw new Error(`Unexpected task: ${req.task}`);
    },
  } as unknown as ProviderAdapter;

  return new ProviderRouter({ adapters: [adapter] });
}

function makeImgMsg(sender: string, caption: string | null, key: string): NormalizedMessage {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    provider_message_key: key,
    chat_id: GROUP_JID,
    sender_raw_address: sender,
    sender_normalized_address: sender,
    address_type: 'JID',
    is_from_me: false,
    participant: sender,
    push_name: 'Tester',
    message_timestamp: now,
    received_at: now,
    message_type: 'IMAGE',
    text_body: null,
    caption,
    reply_to_key: null,
    quoted_participant: null,
    quoted_text: null,
    media_metadata: { mimetype: 'image/jpeg', fileName: `${key}.jpg` } as any,
    raw_message: {},
  };
}

describe('Avoid City BO2 Aggregate scoring, Golden Goal 5m, & M1+M2 GK saves accumulation', () => {
  let db: Client;
  let tournamentId: string;
  let teamAId: string;
  let teamBId: string;
  let gkAId: string;
  let gkBId: string;
  let fixtureId: string;
  let app: FlashPeakApp;
  let extractionQueue: MockExtractionSpec[];

  const delAJid = '628111000010@s.whatsapp.net';

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
    const t = await createTournament(db, {
      name: 'AVOID CITY TOURNAMENT S1',
      format: 'AVOID_CITY',
    });
    tournamentId = t.id;
    const now = new Date().toISOString();
    await db.execute({ sql: `UPDATE tournaments SET status = 'ACTIVE' WHERE id = ?`, args: [tournamentId] });

    teamAId = randomUUID();
    teamBId = randomUUID();
    const delAId = randomUUID();
    await db.execute({
      sql: `INSERT INTO delegates (id, display_name, status, created_at, updated_at) VALUES (?, 'Kapten Alpha', 'ACTIVE', ?, ?)`,
      args: [delAId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, created_at)
            VALUES (?, ?, ?, 'JID', 1, ?, ?)`,
      args: [randomUUID(), delAId, delAJid, now, now],
    });

    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, team_code, delegate_id, registration_status, created_at, updated_at)
            VALUES (?, ?, 'ALPHA FC', 'ALP', ?, 'VERIFIED', ?, ?),
                   (?, ?, 'BETA FC', 'BET', NULL, 'VERIFIED', ?, ?)`,
      args: [teamAId, tournamentId, delAId, now, now, teamBId, tournamentId, now, now],
    });

    const rosterA: Array<[string, 'GOALKEEPER' | 'OUTFIELD', string]> = [
      ['Alpha_GK', 'GOALKEEPER', '1001'],
      ['Alpha_Striker', 'OUTFIELD', '1002'],
      ['Alpha_Mid', 'OUTFIELD', '1003'],
      ['Alpha_Wing', 'OUTFIELD', '1004'],
      ['Alpha_Def', 'OUTFIELD', '1005'],
    ];
    const rosterB: Array<[string, 'GOALKEEPER' | 'OUTFIELD', string]> = [
      ['Beta_GK', 'GOALKEEPER', '2001'],
      ['Beta_Striker', 'OUTFIELD', '2002'],
      ['Beta_Mid', 'OUTFIELD', '2003'],
      ['Beta_Wing', 'OUTFIELD', '2004'],
      ['Beta_Def', 'OUTFIELD', '2005'],
    ];
    for (const [tid, list] of [[teamAId, rosterA], [teamBId, rosterB]] as const) {
      for (let idx = 0; idx < list.length; idx++) {
        const [nick, pos, uid] = list[idx]!;
        const pId = randomUUID();
        if (nick === 'Alpha_GK') gkAId = pId;
        if (nick === 'Beta_GK') gkBId = pId;
        await db.execute({
          sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, game_uid, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'STARTER', ?, 'ACTIVE', ?, ?)`,
          args: [pId, tournamentId, tid, nick, nick, nick.toLowerCase().replace(/[^a-z0-9]/g, ''), pos, idx + 1, uid, now, now],
        });
      }
    }

    fixtureId = randomUUID();
    const seriesId = randomUUID();
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, ?, 'Asia/Jakarta', ?, 'DEFAULT_LEFT_SIDE', 'SCHEDULED', ?, ?)`,
      args: [fixtureId, tournamentId, teamAId, teamBId, teamAId, now, teamAId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO series (id, fixture_id, format, target_wins, status, winner_team_id, team_a_game_wins, team_b_game_wins, created_at, updated_at)
            VALUES (?, ?, 'BO2', 2, 'PENDING', NULL, 0, 0, ?, ?)`,
      args: [seriesId, fixtureId, now, now],
    });

    // Seed BESAR_24 meta so bracket render data builder reads this fixture
    await db.execute({
      sql: `INSERT INTO group_draws (id, tournament_id, status, group_config_json, eligible_team_snapshot_json, algorithm, algorithm_version, result_json, created_at, completed_at)
            VALUES (?, ?, 'COMPLETED', '{}', '[]', ?, '1.0.0', ?, ?, ?)`,
      args: [
        randomUUID(),
        tournamentId,
        AVOID_CITY_META_ALGORITHMS.BESAR_24,
        JSON.stringify({
          kind: 'AVOID_CITY_24_BESAR',
          total_teams: 17,
          byes: 7,
          left_bracket: [
            {
              label: 'M-L1',
              type: 'MATCH',
              team_a: { team_id: teamAId, team_name: 'ALPHA FC' },
              team_b: { team_id: teamBId, team_name: 'BETA FC' },
              fixture_id: fixtureId,
            },
          ],
          right_bracket: [],
        }),
        now,
        now,
      ],
    });

    extractionQueue = [];
    app = createApp({
      db,
      providerRouter: createMockAiRouter(extractionQueue),
      centralGroupJid: GROUP_JID,
      organizerJid: ORG_JID,
    });
  });

  afterEach(() => {
    app.stop();
    db.close();
  });

  it('keeps match open after M1, settles aggregate after drawn M2 (3-2), accumulates GK saves M1+M2, and ignores duplicate screenshot reprocessing', async () => {
    const m1Img = Buffer.from('screenshot-m1-unique-bytes');
    const m2Img = Buffer.from('screenshot-m2-unique-bytes');

    // 1. M1: ALPHA FC 2 - 1 BETA FC (Alpha_GK 4 saves, Beta_GK 6 saves)
    extractionQueue.push({ leftScore: 2, rightScore: 1, leftGkSaves: 4, rightGkSaves: 6 });
    const res1 = await app.handleInboundMessage(
      makeImgMsg(delAJid, 'M-L1 ALPHA FC vs BETA FC | M1 2-1', 'msg-m1-1'),
      m1Img
    );
    expect(res1.handled).toBe(true);
    expect(res1.replyText).toContain('M1');
    expect(res1.replyText).toContain('Agregat Sementara:* 2 — 1');
    expect(res1.replyText).toContain('Match belum selesai');

    // Verify DB is NOT complete after M1 alone
    const ser1 = await db.execute({ sql: 'SELECT status, winner_team_id, team_a_game_wins, team_b_game_wins FROM series WHERE fixture_id = ?', args: [fixtureId] });
    expect(String(ser1.rows[0]!.status)).toBe('IN_PROGRESS');
    expect(ser1.rows[0]!.winner_team_id).toBeNull();
    expect(Number(ser1.rows[0]!.team_a_game_wins)).toBe(2);
    expect(Number(ser1.rows[0]!.team_b_game_wins)).toBe(1);

    // 2. Duplicate / reprocessed exact M1 screenshot (same bytes OR same message key) -> MUST NOT count as M2 or double GK saves
    extractionQueue.push({ leftScore: 2, rightScore: 1, leftGkSaves: 4, rightGkSaves: 6 });
    const dupBytesRes = await app.handleInboundMessage(
      makeImgMsg(delAJid, 'M-L1 ALPHA FC vs BETA FC | M1 2-1', 'msg-m1-resend-different-key'),
      m1Img
    );
    expect(dupBytesRes.handled).toBe(true);
    expect(dupBytesRes.replyText).toContain('sudah tercatat');

    const gamesAfterDup = await db.execute({ sql: 'SELECT COUNT(*) AS cnt FROM games WHERE fixture_id = ?', args: [fixtureId] });
    expect(Number(gamesAfterDup.rows[0]!.cnt)).toBe(1);

    // 3. M2: 1 - 1 in-game draw (allowed in BO2!) -> Aggregate 3 - 2 -> ALPHA FC wins! (Alpha_GK 5 saves, Beta_GK 3 saves)
    extractionQueue.push({ leftScore: 1, rightScore: 1, leftGkSaves: 5, rightGkSaves: 3 });
    const res2 = await app.handleInboundMessage(
      makeImgMsg(delAJid, 'M-L1 ALPHA FC vs BETA FC | M2 1-1 | Agregat 3-2', 'msg-m2-1'),
      m2Img
    );
    expect(res2.handled).toBe(true);
    expect(res2.replyText).toContain('BO2 AGREGAT SELESAI');
    expect(res2.replyText).toContain('Skor Agregat Akhir:* 3 — 2');
    expect(res2.replyText).toContain('ALPHA FC');

    const ser2 = await db.execute({ sql: 'SELECT status, winner_team_id, team_a_game_wins, team_b_game_wins FROM series WHERE fixture_id = ?', args: [fixtureId] });
    expect(String(ser2.rows[0]!.status)).toBe('COMPLETED');
    expect(String(ser2.rows[0]!.winner_team_id)).toBe(teamAId);
    expect(Number(ser2.rows[0]!.team_a_game_wins)).toBe(3);
    expect(Number(ser2.rows[0]!.team_b_game_wins)).toBe(2);

    // 4. Verify GK saves accumulated across M1 (4) + M2 (5) = 9 for winning team Alpha_GK,
    // even though M2 was a 1-1 draw in-game! And Beta_GK has 0 award-eligible saves.
    const stats = await aggregatePlayerStats(db, tournamentId, { position: 'GOALKEEPER' });
    const gkAStats = stats.find((s) => s.playerId === gkAId);
    const gkBStats = stats.find((s) => s.playerId === gkBId);
    expect(gkAStats?.totalGoalkeeperSaves).toBe(9);
    expect(gkAStats?.awardEligibleSaves).toBe(9);
    expect(gkBStats?.awardEligibleSaves).toBe(0);

    const awards = await calculateTournamentAwards(db, tournamentId);
    expect(awards.bestWinningGoalkeeper.winners.map((w) => w.playerId)).toEqual([gkAId]);
    expect(awards.bestWinningGoalkeeper.winners[0]!.metricValue).toBe(9);
  });

  it('triggers Golden Goal 5m on tied BO2 aggregate (2-2), keeps regular aggregate unchanged on bracket, and supports Mini-Grup 3/0 points', async () => {
    // M1: 2-1, M2: 0-1 -> Aggregate 2-2 -> Golden Goal 5m required!
    extractionQueue.push({ leftScore: 2, rightScore: 1, leftGkSaves: 3, rightGkSaves: 2 });
    await app.handleInboundMessage(makeImgMsg(delAJid, null, 'gg-m1'), Buffer.from('img-gg-m1'));

    extractionQueue.push({ leftScore: 0, rightScore: 1, leftGkSaves: 2, rightGkSaves: 4 });
    const resM2 = await app.handleInboundMessage(makeImgMsg(delAJid, null, 'gg-m2'), Buffer.from('img-gg-m2'));
    expect(resM2.replyText).toContain('Agregat M1+M2 seri *2-2*');
    expect(resM2.replyText).toContain('Golden Goal 5 menit');

    const serMid = await db.execute({ sql: 'SELECT status, winner_team_id, team_a_game_wins, team_b_game_wins FROM series WHERE fixture_id = ?', args: [fixtureId] });
    expect(String(serMid.rows[0]!.status)).toBe('IN_PROGRESS');
    expect(serMid.rows[0]!.winner_team_id).toBeNull();

    // Tied Golden Goal (0-0) must NOT complete match
    extractionQueue.push({ leftScore: 0, rightScore: 0 });
    const ggTie = await app.handleInboundMessage(makeImgMsg(delAJid, null, 'gg-m3-tie'), Buffer.from('img-gg-m3-tie'));
    expect(ggTie.replyText).toContain('wajib diulang');

    // Decisive Golden Goal: BETA FC scores 0-1
    extractionQueue.push({ leftScore: 0, rightScore: 1, leftGkSaves: 1, rightGkSaves: 2 });
    const ggWin = await app.handleInboundMessage(makeImgMsg(delAJid, null, 'gg-m3-win'), Buffer.from('img-gg-m3-win'));
    expect(ggWin.replyText).toContain('GOLDEN GOAL TERCATAT — MATCH SELESAI');
    expect(ggWin.replyText).toContain('Agregat Reguler (M1+M2):* 2 — 2');
    expect(ggWin.replyText).toContain('BETA FC');

    // Regular aggregate in DB + bracket stays 2-2, winner is BETA FC, badge GG
    const serFinal = await db.execute({ sql: 'SELECT status, winner_team_id, team_a_game_wins, team_b_game_wins FROM series WHERE fixture_id = ?', args: [fixtureId] });
    expect(String(serFinal.rows[0]!.status)).toBe('COMPLETED');
    expect(String(serFinal.rows[0]!.winner_team_id)).toBe(teamBId);
    expect(Number(serFinal.rows[0]!.team_a_game_wins)).toBe(2);
    expect(Number(serFinal.rows[0]!.team_b_game_wins)).toBe(2);

    // Since BETA FC won the match via Golden Goal, Beta_GK's M1+M2 saves (2+4+2=8) are award-eligible!
    const stats = await aggregatePlayerStats(db, tournamentId, { position: 'GOALKEEPER' });
    const gkAStats = stats.find((s) => s.playerId === gkAId);
    const gkBStats = stats.find((s) => s.playerId === gkBId);
    expect(gkBStats?.awardEligibleSaves).toBe(8);
    expect(gkAStats?.awardEligibleSaves).toBe(0);

    const built = await buildAvoidCityBracketRenderData(db, tournamentId);
    const card = built!.renderData.left_outer[0]!;
    expect(card.winner_side).toBe('B');
    expect(card.score_a).toBe(2);
    expect(card.score_b).toBe(2);
    expect(card.badge).toBe('GG');

    // Mini-Grup X BO2 Aggregate standings verification: 3 pts win, 0 pts loss, 0 draws (even on GG)
    const teamCId = randomUUID();
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, team_code, registration_status, created_at, updated_at)
            VALUES (?, ?, 'GAMMA FC', 'GAM', 'VERIFIED', ?, ?)`,
      args: [teamCId, tournamentId, now, now],
    });
    const miniDrawId = randomUUID();
    const groupXId = randomUUID();
    await db.execute({
      sql: `INSERT INTO group_draws (id, tournament_id, status, group_config_json, eligible_team_snapshot_json, algorithm, algorithm_version, result_json, created_at, completed_at)
            VALUES (?, ?, 'COMPLETED', '{}', '[]', ?, '1.0.0', '{}', ?, ?)`,
      args: [miniDrawId, tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP, now, now],
    });
    await db.execute({
      sql: `INSERT INTO groups (id, draw_id, group_code, display_order) VALUES (?, ?, 'X', 1)`,
      args: [groupXId, miniDrawId],
    });
    for (const [idx, tid] of [teamAId, teamBId, teamCId].entries()) {
      await db.execute({
        sql: `INSERT INTO group_members (group_id, team_id, draw_position) VALUES (?, ?, ?)`,
        args: [groupXId, tid, idx + 1],
      });
    }
    const mgFixtures = await generateGroupStageFixtures(db, tournamentId, { seriesFormat: 'BO2' });
    expect(mgFixtures).toHaveLength(3);

    // Record M1 only on first fixture -> standings must STILL show 0 played!
    await db.execute({ sql: `UPDATE fixtures SET status = 'COMPLETED' WHERE id = ?`, args: [fixtureId] });
    const f0 = mgFixtures[0]!;
    const koresM1 = await app.handleInboundMessage({
      ...makeImgMsg(ORG_JID, null, 'kores-mg-m1'),
      message_type: 'TEXT',
      text_body: `!kores ${f0.id} 1 1-1`,
      caption: null,
      media_metadata: null,
    });
    expect(koresM1.commandResult?.success).toBe(true);
    const midStandings = await recalculateAndPersistGroupStandings(db, tournamentId, groupXId);
    expect(midStandings.every((s) => s.played === 0)).toBe(true);

    // Finish f0 via M2 draw 0-0 -> aggregate 1-1 -> GG M3 1-0 -> f0 winner gets 3 pts, 0 draws, GF/GA = 1-1!
    await app.handleInboundMessage({
      ...makeImgMsg(ORG_JID, null, 'kores-mg-m2'),
      message_type: 'TEXT',
      text_body: `!kores ${f0.id} 2 0-0`,
      caption: null,
      media_metadata: null,
    });
    await app.handleInboundMessage({
      ...makeImgMsg(ORG_JID, null, 'kores-mg-m3'),
      message_type: 'TEXT',
      text_body: `!kores ${f0.id} 3 1-0`,
      caption: null,
      media_metadata: null,
    });
    const postGgStandings = await recalculateAndPersistGroupStandings(db, tournamentId, groupXId);
    const winnerStanding = postGgStandings.find((s) => s.team_id === f0.team_a_id)!;
    const loserStanding = postGgStandings.find((s) => s.team_id === f0.team_b_id)!;
    expect(winnerStanding.points).toBe(3);
    expect(winnerStanding.wins).toBe(1);
    expect(winnerStanding.draws).toBe(0);
    expect(winnerStanding.goals_for).toBe(1); // regular M1+M2 goals only
    expect(loserStanding.points).toBe(0);
    expect(loserStanding.losses).toBe(1);
    expect(loserStanding.draws).toBe(0);
  });
});

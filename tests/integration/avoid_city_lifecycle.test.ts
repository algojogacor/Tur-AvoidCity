import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../src/db/migrate.js';
import { createTournament } from '../../src/competition/tournament.js';
import {
  prepareAvoidCity24Besar,
  advanceAvoidCityPhase,
  deriveAvoidCitySemifinalists,
  resolveMiniGroupTie,
  AVOID_CITY_META_ALGORITHMS,
} from '../../src/competition/avoid-city.js';
import { recordSeriesGameResult } from '../../src/competition/series.js';
import { handleSingleForfeit } from '../../src/competition/walkover.js';
import { recalculateAndPersistGroupStandings } from '../../src/competition/standings.js';

/**
 * Deterministic identity shuffle so the bracket composition is predictable:
 * teams are seeded T01..T24, left bracket = T01..T12 (M-L1: T01 vs T02, ...),
 * right bracket = T13..T24 (M-R1: T13 vs T14, ...).
 */
const identityShuffle = <T,>(arr: T[]): T[] => [...arr];

async function seedTeams(db: Client, tournamentId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const id = randomUUID();
    ids.push(id);
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, registration_status, created_at, updated_at)
            VALUES (?, ?, ?, 'VERIFIED', ?, ?)`,
      args: [id, tournamentId, `T${String(i).padStart(2, '0')}`, now, now],
    });
  }
  return ids;
}

interface RoundFixture {
  fixture_id: string;
  team_a_id: string;
  team_b_id: string;
  team_a_name: string;
  team_b_name: string;
}

async function getRoundFixtures(db: Client, tournamentId: string, roundCode: string): Promise<RoundFixture[]> {
  const res = await db.execute({
    sql: `SELECT f.id AS fixture_id, f.team_a_id, f.team_b_id,
                 ta.team_name AS team_a_name, tb.team_name AS team_b_name
          FROM fixtures f
          JOIN teams ta ON f.team_a_id = ta.id
          JOIN teams tb ON f.team_b_id = tb.id
          WHERE f.tournament_id = ? AND f.round_code = ?
          ORDER BY f.created_at ASC`,
    args: [tournamentId, roundCode],
  });
  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      fixture_id: String(row.fixture_id),
      team_a_id: String(row.team_a_id),
      team_b_id: String(row.team_b_id),
      team_a_name: String(row.team_a_name),
      team_b_name: String(row.team_b_name),
    };
  });
}

async function getSeriesId(db: Client, fixtureId: string): Promise<string> {
  const res = await db.execute({
    sql: 'SELECT id FROM series WHERE fixture_id = ?',
    args: [fixtureId],
  });
  return String((res.rows[0] as Record<string, unknown>).id);
}

/** Records a single decisive BO1/BO3 game result through the series engine. */
async function recordGame(
  db: Client,
  fixtureId: string,
  gameNumber: number,
  scoreA: number,
  scoreB: number
) {
  const seriesId = await getSeriesId(db, fixtureId);
  return recordSeriesGameResult(db, {
    series_id: seriesId,
    game_number: gameNumber,
    team_a_score: scoreA,
    team_b_score: scoreB,
  });
}

/** Records a mini-group (GROUP stage) result directly on the game row. */
async function recordGroupResult(
  db: Client,
  fixtureId: string,
  scoreA: number,
  scoreB: number
) {
  const now = new Date().toISOString();
  const fx = await db.execute({
    sql: 'SELECT team_a_id, team_b_id FROM fixtures WHERE id = ?',
    args: [fixtureId],
  });
  const row = fx.rows[0] as Record<string, unknown>;
  const teamA = String(row.team_a_id);
  const teamB = String(row.team_b_id);
  const winner = scoreA > scoreB ? teamA : scoreB > scoreA ? teamB : null;
  await db.execute({
    sql: `UPDATE games SET team_a_score = ?, team_b_score = ?, winner_team_id = ?,
                is_draw = ?, status = 'COMPLETED', updated_at = ?
          WHERE fixture_id = ? AND game_number = 1`,
    args: [scoreA, scoreB, winner, scoreA === scoreB ? 1 : 0, now, fixtureId],
  });
  await db.execute({
    sql: `UPDATE fixtures SET status = 'COMPLETED', updated_at = ? WHERE id = ?`,
    args: [now, fixtureId],
  });
}

describe('Avoid City full lifecycle: 24 -> 12 -> 6 Mini-Group -> SF -> 3rd Place -> Final BO3', () => {
  let db: Client;
  let tournamentId: string;
  let teamIds: string[];

  const nameOf = (id: string): string => `T${String(teamIds.indexOf(id) + 1).padStart(2, '0')}`;

  beforeEach(async () => {
    db = createClient({ url: 'file::memory:' + randomUUID() });
    await runMigrations(db);
    const tournament = await createTournament(db, {
      name: 'Avoid City Tournament S1',
      format: 'AVOID_CITY',
    });
    tournamentId = tournament.id;
    teamIds = await seedTeams(db, tournamentId, 24);
    await prepareAvoidCity24Besar(db, tournamentId, { shuffle: identityShuffle });
  });

  afterEach(() => {
    db.close();
  });

  it('runs the complete 24-team tournament to a champion', async () => {
    // =====================================================================
    // PHASE 1 — 24 Besar (BO1, Golden Goal / Rematch on ties)
    // =====================================================================
    const r24 = await getRoundFixtures(db, tournamentId, 'ROUND_OF_24');
    expect(r24).toHaveLength(12);

    // M-L1 (T01 vs T02): a TIED game must never be final — Golden Goal rematch.
    const mL1 = r24[0]!;
    expect(mL1.team_a_name).toBe('T01');
    expect(mL1.team_b_name).toBe('T02');
    const tieOutcome = await recordGame(db, mL1.fixture_id, 1, 1, 1);
    expect(tieOutcome.is_tied_game).toBe(true);
    expect(tieOutcome.is_replay_required).toBe(true);
    expect(tieOutcome.winner_team_id).toBeNull();
    expect(tieOutcome.next_game_number).toBe(1); // replay reuses the same slot
    const tieGame = await db.execute({
      sql: 'SELECT winner_team_id, is_draw, status FROM games WHERE fixture_id = ?',
      args: [mL1.fixture_id],
    });
    const tieRow = tieGame.rows[0] as Record<string, unknown>;
    expect(tieRow.winner_team_id).toBeNull();
    expect(Number(tieRow.is_draw)).toBe(1);
    // Series must NOT be complete after a tie.
    const seriesAfterTie = await db.execute({
      sql: 'SELECT status, winner_team_id FROM series WHERE fixture_id = ?',
      args: [mL1.fixture_id],
    });
    const sat = seriesAfterTie.rows[0] as Record<string, unknown>;
    expect(String(sat.status)).not.toBe('COMPLETED');

    // Replay (decisive): T01 wins M-L1.
    const replayOutcome = await recordGame(db, mL1.fixture_id, 1, 2, 1);
    expect(replayOutcome.is_tied_game).toBe(false);
    expect(replayOutcome.is_series_complete).toBe(true);
    expect(replayOutcome.winner_team_id).toBe(mL1.team_a_id);

    // M-R1 (T13 vs T14): recorded as a WALKOVER (T14 forfeits) — the KO WO
    // grants the series at target wins (BO1 → 1-0).
    const mR1 = r24[6]!;
    expect(mR1.team_a_name).toBe('T13');
    expect(mR1.team_b_name).toBe('T14');
    const woOutcome = await handleSingleForfeit(db, mR1.fixture_id, mR1.team_b_id, 'T14 telat lebih dari 5 menit');
    expect(woOutcome.action).toBe('SINGLE_FORFEIT_RECORDED');
    expect(woOutcome.score.team_a_score).toBe(1); // BO1 series target
    expect(woOutcome.score.team_b_score).toBe(0);
    expect(woOutcome.winner_team_id).toBe(mR1.team_a_id);

    // Remaining 24 Besar matches: odd-indexed team (T01, T03, ... T23) wins.
    for (let i = 0; i < r24.length; i++) {
      const fx = r24[i]!;
      if (i === 0 || i === 6) continue; // already resolved above
      const winnerIsA = i < 6 ? (i + 1) % 2 === 0 : true; // left: T02? no — see below
      // Left bracket pairs: (T01,T02) (T03,T04) ... (T11,T12): team_a wins.
      // Right bracket pairs: (T13,T14) (T15,T16) ... (T23,T24): team_a wins
      // EXCEPT (T15,T16) where team_b (T16) wins, and (T17,T18) → T17, ...
      // For simplicity team_a wins everywhere except match index 7 (T15 vs T16).
      const aWins = i !== 7;
      await recordGame(db, fx.fixture_id, 1, aWins ? 2 : 1, aWins ? 1 : 2);
    }

    // Phase 1 pending check: !startknockout while matches are unfinished.
    // (All 12 are now resolved, so skip; covered by the DRAW_REQUIRED test below.)

    // =====================================================================
    // PHASE 2 — 12 Besar
    // =====================================================================
    const adv2 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv2.action).toBe('ROUND_OF_12_CREATED');
    expect(adv2.createdFixtures).toHaveLength(6);
    expect(adv2.createdFixtures!.map((f) => f.label)).toEqual([
      'M12-L1', 'M12-L2', 'M12-L3', 'M12-R1', 'M12-R2', 'M12-R3',
    ]);

    const r12 = await getRoundFixtures(db, tournamentId, 'ROUND_OF_12');
    // Left advancers in slot order: T01, T03, T05, T07, T09, T11.
    // M12-L1 = T01 vs T03 (T03 wins), M12-L2 = T05 vs T07 (T07 wins),
    // M12-L3 = T09 vs T11 (T11 wins).
    // Right advancers: T13, T16, T17, T19, T21, T23 (T16 beat T15 in 24 Besar).
    // M12-R1 = T13 vs T16 (T16 wins), M12-R2 = T17 vs T19 (T17 wins),
    // M12-R3 = T21 vs T23 (T23 wins).
    expect(r12.map((f) => `${f.team_a_name} v ${f.team_b_name}`)).toEqual([
      'T01 v T03', 'T05 v T07', 'T09 v T11',
      'T13 v T16', 'T17 v T19', 'T21 v T23',
    ]);

    await recordGame(db, r12[0]!.fixture_id, 1, 1, 3); // T03
    await recordGame(db, r12[1]!.fixture_id, 1, 2, 4); // T07
    await recordGame(db, r12[2]!.fixture_id, 1, 0, 2); // T11
    await recordGame(db, r12[3]!.fixture_id, 1, 1, 2); // T16
    await recordGame(db, r12[4]!.fixture_id, 1, 3, 1); // T17
    await recordGame(db, r12[5]!.fixture_id, 1, 2, 3); // T23

    // =====================================================================
    // PHASE 3 — 6 Besar Mini-Groups (Grup X = left winners, Grup Y = right)
    // =====================================================================
    const adv3 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv3.action).toBe('MINI_GROUP_CREATED');
    expect(adv3.miniGroups).toEqual([
      { groupCode: 'X', teams: ['T03', 'T07', 'T11'] },
      { groupCode: 'Y', teams: ['T16', 'T17', 'T23'] },
    ]);

    // 3 GROUP fixtures per group (round-robin), draws allowed.
    const groupFixturesRes = await db.execute({
      sql: `SELECT f.id, f.group_id, g.group_code, ta.team_name AS a, tb.team_name AS b
            FROM fixtures f
            JOIN groups g ON f.group_id = g.id
            JOIN teams ta ON f.team_a_id = ta.id
            JOIN teams tb ON f.team_b_id = tb.id
            WHERE f.tournament_id = ? AND f.stage = 'GROUP'
            ORDER BY g.group_code ASC, f.created_at ASC`,
      args: [tournamentId],
    });
    const groupFixtures = groupFixturesRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: String(row.id),
        groupCode: String(row.group_code),
        a: String(row.a),
        b: String(row.b),
      };
    });
    expect(groupFixtures).toHaveLength(6);

    // Grup X: T03-T07 1-1 (DRAW allowed, 1 pt each), T03-T11 2-0, T07-T11 1-0.
    for (const fx of groupFixtures.filter((f) => f.groupCode === 'X')) {
      if (fx.a === 'T03' && fx.b === 'T07') await recordGroupResult(db, fx.id, 1, 1);
      else if (fx.a === 'T07' && fx.b === 'T03') await recordGroupResult(db, fx.id, 1, 1);
      else if (fx.a === 'T03' && fx.b === 'T11') await recordGroupResult(db, fx.id, 2, 0);
      else if (fx.a === 'T11' && fx.b === 'T03') await recordGroupResult(db, fx.id, 0, 2);
      else if (fx.a === 'T07' && fx.b === 'T11') await recordGroupResult(db, fx.id, 1, 0);
      else if (fx.a === 'T11' && fx.b === 'T07') await recordGroupResult(db, fx.id, 0, 1);
    }

    // Grup Y: T16 wins both; T17 vs T23 decided by WO (T23 forfeits) —
    // GROUP WO = 3-0 and +3 points (WO tolerance 5 minutes, wo_goals 3-0).
    for (const fx of groupFixtures.filter((f) => f.groupCode === 'Y')) {
      const teamNameToId = (name: string) => teamIds[Number(name.slice(1)) - 1]!;
      if (fx.a === 'T16' && fx.b === 'T17') await recordGroupResult(db, fx.id, 2, 0);
      else if (fx.a === 'T17' && fx.b === 'T16') await recordGroupResult(db, fx.id, 0, 2);
      else if (fx.a === 'T16' && fx.b === 'T23') await recordGroupResult(db, fx.id, 1, 0);
      else if (fx.a === 'T23' && fx.b === 'T16') await recordGroupResult(db, fx.id, 0, 1);
      else if ((fx.a === 'T17' && fx.b === 'T23') || (fx.a === 'T23' && fx.b === 'T17')) {
        const forfeiting = fx.a === 'T23' ? teamNameToId('T23') : teamNameToId('T23');
        await handleSingleForfeit(db, fx.id, forfeiting, 'T23 tidak hadir melebihi toleransi 5 menit');
      }
    }

    // Standings check (Grup X): T03 4 pts (GD +2) > T07 4 pts (GD +1) > T11 0.
    const groupsRes = await db.execute({
      sql: `SELECT g.id, g.group_code FROM groups g JOIN group_draws gd ON g.draw_id = gd.id
            WHERE gd.tournament_id = ? AND gd.algorithm = ? ORDER BY g.display_order`,
      args: [tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP],
    });
    const groupXId = String((groupsRes.rows[0] as Record<string, unknown>).id);
    const groupYId = String((groupsRes.rows[1] as Record<string, unknown>).id);
    const standingsX = await recalculateAndPersistGroupStandings(db, tournamentId, groupXId);
    expect(standingsX.map((s) => s.team_name)).toEqual(['T03', 'T07', 'T11']);
    expect(standingsX[0]!.points).toBe(4);
    expect(standingsX[1]!.points).toBe(4);
    expect(standingsX[1]!.draws).toBe(1); // the 1-1 draw earned a point
    const standingsY = await recalculateAndPersistGroupStandings(db, tournamentId, groupYId);
    expect(standingsY.map((s) => s.team_name)).toEqual(['T16', 'T17', 'T23']);
    expect(standingsY[1]!.points).toBe(3); // WO win = 3 points (3-0)

    // =====================================================================
    // PHASE 4 — Semifinals (cross-bracket, BO3)
    // =====================================================================
    const adv4 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv4.action).toBe('SEMI_FINAL_CREATED');
    // SF1 = Juara Grup X (T03, Host) vs Runner-up Grup Y (T17);
    // SF2 = Juara Grup Y (T16, Host) vs Runner-up Grup X (T07).
    expect(adv4.createdFixtures!.map((f) => `${f.label}: ${f.teamAName} v ${f.teamBName}`)).toEqual([
      'SF1: T03 v T17',
      'SF2: T16 v T07',
    ]);

    const sf = await getRoundFixtures(db, tournamentId, 'SEMI_FINAL');
    const sf1 = sf[0]!;
    const sf2 = sf[1]!;
    // Left-side team (team_a) is the Host Room.
    expect(sf1.team_a_name).toBe('T03');
    expect(sf2.team_a_name).toBe('T16');

    // SF1: T03 wins BO3 2-0.
    await recordGame(db, sf1.fixture_id, 1, 2, 1);
    await recordGame(db, sf1.fixture_id, 2, 3, 1);

    // SF2: T16 wins BO3 2-1 with a tied game replay (Golden Goal rule in BO3).
    const sf2Tie = await recordGame(db, sf2.fixture_id, 1, 1, 1);
    expect(sf2Tie.is_replay_required).toBe(true);
    await recordGame(db, sf2.fixture_id, 1, 2, 1); // replay: T16 wins game 1
    await recordGame(db, sf2.fixture_id, 2, 0, 2); // T07 wins game 2 (1-1)
    await recordGame(db, sf2.fixture_id, 3, 2, 0); // T16 wins game 3 (2-1)

    // =====================================================================
    // 3rd Place & Grand Final (BO3)
    // =====================================================================
    const adv5 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv5.action).toBe('FINAL_STAGE_CREATED');
    expect(adv5.createdFixtures!.map((f) => `${f.label}: ${f.teamAName} v ${f.teamBName}`)).toEqual([
      '3RD: T17 v T07', // losers of SF1 / SF2
      'FINAL: T03 v T16', // winners of SF1 / SF2
    ]);

    const third = (await getRoundFixtures(db, tournamentId, 'THIRD_PLACE'))[0]!;
    const finalFx = (await getRoundFixtures(db, tournamentId, 'FINAL'))[0]!;
    expect(third.team_a_name).toBe('T17');
    expect(finalFx.team_a_name).toBe('T03');

    // 3rd place: T07 wins BO3 2-0.
    await recordGame(db, third.fixture_id, 1, 1, 2);
    await recordGame(db, third.fixture_id, 2, 0, 3);

    // Grand Final: T03 wins BO3 2-1 (loses game 1 first).
    await recordGame(db, finalFx.fixture_id, 1, 0, 1);
    await recordGame(db, finalFx.fixture_id, 2, 2, 0);
    await recordGame(db, finalFx.fixture_id, 3, 1, 0);

    // =====================================================================
    // Completion
    // =====================================================================
    const adv6 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv6.action).toBe('COMPLETED');
    expect(adv6.message).toContain('T03');

    const statusRes = await db.execute({
      sql: 'SELECT status FROM tournaments WHERE id = ?',
      args: [tournamentId],
    });
    expect(String(statusRes.rows[0].status)).toBe('COMPLETED');
  });

  it('reports pending fixtures while a phase is unfinished instead of advancing', async () => {
    const r24 = await getRoundFixtures(db, tournamentId, 'ROUND_OF_24');
    // Resolve only the first 11 matches; leave the last one open.
    for (let i = 0; i < r24.length - 1; i++) {
      await recordGame(db, r24[i]!.fixture_id, 1, 2, 1);
    }
    const adv = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv.action).toBe('ROUND_OF_24_IN_PROGRESS');
    expect(adv.message).toContain('1');
    expect(adv.pendingFixtures).toHaveLength(1);
    expect(adv.pendingFixtures![0]!.teamAName).toBe('T23');
  });

  it('demands a Golden Goal (3-minute) decider for an identical 3-way mini-group tie, then accepts the !gg resolution', async () => {
    // 12-team bracket: every phase-1 slot is a BYE, so the 12 Besar starts
    // immediately with 6 matches and clean control over the mini-groups.
    const db2 = createClient({ url: 'file::memory:' + randomUUID() });
    await runMigrations(db2);
    const tournament = await createTournament(db2, { name: 'Avoid City GG Test', format: 'AVOID_CITY' });
    const tid = tournament.id;
    const ids = await seedTeams(db2, tid, 12);
    await prepareAvoidCity24Besar(db2, tid, { shuffle: identityShuffle });

    // Phase 1 → 12 Besar (all 12 teams advanced via BYE).
    const adv2 = await advanceAvoidCityPhase(db2, tid);
    expect(adv2.action).toBe('ROUND_OF_12_CREATED');
    const r12 = await getRoundFixtures(db2, tid, 'ROUND_OF_12');
    expect(r12.map((f) => `${f.team_a_name} v ${f.team_b_name}`)).toEqual([
      'T01 v T02', 'T03 v T04', 'T05 v T06',
      'T07 v T08', 'T09 v T10', 'T11 v T12',
    ]);

    // Winners: left = T02, T03, T05; right = T08, T09, T11.
    await recordGame(db2, r12[0]!.fixture_id, 1, 1, 2); // T02
    await recordGame(db2, r12[1]!.fixture_id, 1, 3, 1); // T03
    await recordGame(db2, r12[2]!.fixture_id, 1, 5, 4); // T05
    await recordGame(db2, r12[3]!.fixture_id, 1, 0, 2); // T08
    await recordGame(db2, r12[4]!.fixture_id, 1, 9, 8); // T09
    await recordGame(db2, r12[5]!.fixture_id, 1, 3, 1); // T11

    const adv3 = await advanceAvoidCityPhase(db2, tid);
    expect(adv3.action).toBe('MINI_GROUP_CREATED');
    expect(adv3.miniGroups).toEqual([
      { groupCode: 'X', teams: ['T02', 'T03', 'T05'] },
      { groupCode: 'Y', teams: ['T08', 'T09', 'T11'] },
    ]);

    // Grup X: identical triangle (each team wins 2-1 once).
    const gfRes = await db2.execute({
      sql: `SELECT f.id, g.group_code, ta.team_name AS a, tb.team_name AS b
            FROM fixtures f JOIN groups g ON f.group_id = g.id
            JOIN teams ta ON f.team_a_id = ta.id
            JOIN teams tb ON f.team_b_id = tb.id
            WHERE f.tournament_id = ? AND f.stage = 'GROUP'
            ORDER BY g.group_code ASC, f.created_at ASC`,
      args: [tid],
    });
    const gf = gfRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return { id: String(row.id), groupCode: String(row.group_code), a: String(row.a), b: String(row.b) };
    });

    for (const fx of gf) {
      if (fx.groupCode === 'X') {
        const pair = [fx.a, fx.b].sort().join('-');
        // T02 beats T03; T03 beats T05; T05 beats T02 — all 2-1.
        const scoreMap: Record<string, [number, number]> = {
          'T02-T03': fx.a === 'T02' ? [2, 1] : [1, 2],
          'T03-T05': fx.a === 'T03' ? [2, 1] : [1, 2],
          'T02-T05': fx.a === 'T02' ? [1, 2] : [2, 1],
        };
        const [sa, sb] = scoreMap[pair]!;
        await recordGroupResult(db2, fx.id, sa, sb);
      } else {
        // Grup Y clean: T09 champion, T08 runner-up.
        if (fx.a === 'T09' || fx.b === 'T09') {
          await recordGroupResult(db2, fx.id, fx.a === 'T09' ? 2 : 0, fx.a === 'T09' ? 0 : 2);
        } else {
          // T08 vs T11: T08 wins.
          await recordGroupResult(db2, fx.id, fx.a === 'T08' ? 1 : 0, fx.a === 'T08' ? 0 : 1);
        }
      }
    }

    // Deriving semifinalists must throw with the Golden Goal instruction.
    await expect(deriveAvoidCitySemifinalists(db2, tid)).rejects.toThrow(/Golden Goal/i);

    // The standings flag the identical triangle.
    const groupsRes = await db2.execute({
      sql: `SELECT g.id, g.group_code FROM groups g JOIN group_draws gd ON g.draw_id = gd.id
            WHERE gd.tournament_id = ? AND gd.algorithm = ? ORDER BY g.display_order`,
      args: [tid, AVOID_CITY_META_ALGORITHMS.MINI_GROUP],
    });
    const groupXId = String((groupsRes.rows[0] as Record<string, unknown>).id);
    const standingsX = await recalculateAndPersistGroupStandings(db2, tid, groupXId);
    expect(standingsX.every((s) => s.three_way_identical_tie === true)).toBe(true);

    // Organizer records the Golden Goal outcome via !gg (T05 won the decider).
    const t05 = ids[4]!;
    const t02 = ids[1]!;
    const t03 = ids[2]!;
    const resolution = await resolveMiniGroupTie(db2, tid, 'X', [t05, t02, t03], '6289505630895@s.whatsapp.net');
    expect(resolution.success).toBe(true);

    // Now the semifinalists derive with the resolved order.
    const semifinalists = await deriveAvoidCitySemifinalists(db2, tid);
    const x1 = semifinalists.find((s) => s.group_code === 'X' && s.group_rank === 1);
    const x2 = semifinalists.find((s) => s.group_code === 'X' && s.group_rank === 2);
    const y1 = semifinalists.find((s) => s.group_code === 'Y' && s.group_rank === 1);
    const y2 = semifinalists.find((s) => s.group_code === 'Y' && s.group_rank === 2);
    expect(x1!.team_name).toBe('T05');
    expect(x2!.team_name).toBe('T02');
    expect(y1!.team_name).toBe('T09');
    expect(y2!.team_name).toBe('T08');

    const adv4 = await advanceAvoidCityPhase(db2, tid);
    expect(adv4.action).toBe('SEMI_FINAL_CREATED');
    expect(adv4.createdFixtures!.map((f) => `${f.label}: ${f.teamAName} v ${f.teamBName}`)).toEqual([
      'SF1: T05 v T08', // Juara X vs Runner-up Y
      'SF2: T09 v T02', // Juara Y vs Runner-up X
    ]);

    db2.close();
  });
});

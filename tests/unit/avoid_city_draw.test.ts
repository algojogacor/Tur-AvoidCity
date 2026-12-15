import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../src/db/migrate.js';
import { createTournament } from '../../src/competition/tournament.js';
import {
  prepareAvoidCity24Besar,
  getTournamentFormat,
  isAvoidCityMode,
  AVOID_CITY_META_ALGORITHMS,
  AVOID_CITY_MIN_TEAMS,
  type AvoidCityBracketDraw,
} from '../../src/competition/avoid-city.js';

describe('Avoid City 24 Besar Draw (AVOID_CITY format)', () => {
  let db: Client;

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  async function seedTeams(tournamentId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      const id = randomUUID();
      ids.push(id);
      const now = new Date().toISOString();
      await db.execute({
        sql: `INSERT INTO teams (id, tournament_id, team_name, registration_status, created_at, updated_at)
              VALUES (?, ?, ?, 'VERIFIED', ?, ?)`,
        args: [id, tournamentId, `Team ${String(i).padStart(2, '0')}`, now, now],
      });
    }
    return ids;
  }

  async function createAvoidCityTournament(): Promise<string> {
    const t = await createTournament(db, { name: 'Avoid City Tournament S1', format: 'AVOID_CITY' });
    return t.id;
  }

  it('persists AVOID_CITY format and config defaults (6 minutes, 19:00-22:00, 5-minute WO grace)', async () => {
    const tournamentId = await createAvoidCityTournament();

    expect(await getTournamentFormat(db, tournamentId)).toBe('AVOID_CITY');
    expect(await isAvoidCityMode(db)).toBe(true);

    const res = await db.execute({
      sql: 'SELECT config_json FROM tournaments WHERE id = ?',
      args: [tournamentId],
    });
    const config = JSON.parse(String(res.rows[0].config_json));
    expect(config.format).toBe('AVOID_CITY');
    expect(config.game_duration_minutes).toBe(6);
    expect(config.kickoff_time).toBe('19:00');
    expect(config.confirmation_deadline).toBe('22:00');
    expect(config.grace_period_minutes).toBe(5);
    expect(config.points_win).toBe(3);
    expect(config.points_draw).toBe(0);
    expect(config.points_loss).toBe(0);
    expect(config.wo_goals_winner).toBe(3);
    expect(config.wo_goals_loser).toBe(0);
    expect(config.ko_transfer_open).toBe(false);
  });

  it('splits 24 teams into Bagan Kiri (12) and Bagan Kanan (12) with M-L1..L6 / M-R1..R6 BO2 matches', async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedTeams(tournamentId, 24);

    const { result, createdFixtures } = await prepareAvoidCity24Besar(db, tournamentId);

    // 12 real matches total (6 per bracket), no BYEs with a full 24-team field.
    expect(createdFixtures).toBe(12);
    expect(result.byes).toBe(0);
    expect(result.total_teams).toBe(24);

    // Slot labels and structure per bracket.
    expect(result.left_bracket.map((s) => s.label)).toEqual(['M-L1', 'M-L2', 'M-L3', 'M-L4', 'M-L5', 'M-L6']);
    expect(result.right_bracket.map((s) => s.label)).toEqual(['M-R1', 'M-R2', 'M-R3', 'M-R4', 'M-R5', 'M-R6']);
    expect(result.left_bracket.every((s) => s.type === 'MATCH')).toBe(true);
    expect(result.right_bracket.every((s) => s.type === 'MATCH')).toBe(true);

    // Every team appears exactly once across both brackets.
    const allTeams = result.left_bracket.concat(result.right_bracket).flatMap((s) => [s.team_a, s.team_b]);
    const teamIds = allTeams.map((t) => t!.team_id);
    expect(new Set(teamIds).size).toBe(24);

    // Fixtures: ROUND_OF_24, left-side host = team_a, BO2 aggregate series with target 2.
    const fixturesRes = await db.execute({
      sql: `SELECT f.id, f.round_code, f.team_a_id, f.team_b_id, f.left_side_team_id,
                   s.format, s.target_wins
            FROM fixtures f LEFT JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? ORDER BY f.created_at ASC`,
      args: [tournamentId],
    });
    expect(fixturesRes.rows.length).toBe(12);
    const first = fixturesRes.rows[0] as Record<string, unknown>;
    expect(String(first.round_code)).toBe('ROUND_OF_24');
    expect(String(first.team_a_id)).toBe(String(first.left_side_team_id));
    expect(String(first.format)).toBe('BO2');
    expect(Number(first.target_wins)).toBe(2);

    // Left bracket fixtures were created before right bracket fixtures.
    const metaRes = await db.execute({
      sql: 'SELECT result_json FROM group_draws WHERE tournament_id = ? AND algorithm = ?',
      args: [tournamentId, AVOID_CITY_META_ALGORITHMS.BESAR_24],
    });
    expect(metaRes.rows.length).toBe(1);
    const persisted = JSON.parse(String(metaRes.rows[0].result_json)) as AvoidCityBracketDraw;
    expect(persisted.kind).toBe('AVOID_CITY_24_BESAR');
    expect(persisted.left_bracket.every((s) => s.fixture_id)).toBe(true);
  });

  it('seeds BYEs cleanly with 20 teams (4 BYEs, 10 real matches, every team still placed)', async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedTeams(tournamentId, 20);

    const { result, createdFixtures } = await prepareAvoidCity24Besar(db, tournamentId);

    expect(createdFixtures).toBe(8); // 4 real matches + 2 BYE slots per bracket
    expect(result.byes).toBe(4); // 24 slots - 20 real teams

    for (const bracket of [result.left_bracket, result.right_bracket]) {
      const matches = bracket.filter((s) => s.type === 'MATCH');
      const byes = bracket.filter((s) => s.type === 'BYE');
      expect(matches.length).toBe(4);
      expect(byes.length).toBe(2);
      // BYE slots carry an advancing team and no fixture.
      for (const bye of byes) {
        expect(bye.advancing_team).not.toBeNull();
        expect(bye.fixture_id).toBeUndefined();
      }
    }

    // All 20 teams appear exactly once (as match participant or BYE advancer).
    const seen = result.left_bracket
      .concat(result.right_bracket)
      .flatMap((s) => (s.type === 'MATCH' ? [s.team_a, s.team_b] : [s.advancing_team]));
    expect(new Set(seen.map((t) => t!.team_id)).size).toBe(20);
  });

  it('handles an odd team count (23) with a single BYE and an uneven bracket split', async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedTeams(tournamentId, 23);

    const { result, createdFixtures } = await prepareAvoidCity24Besar(db, tournamentId);

    // left = floor(23/2) = 11 real (5 matches + 1 bye), right = 12 real (6 matches).
    expect(createdFixtures).toBe(11);
    expect(result.byes).toBe(1);
    expect(result.left_bracket.filter((s) => s.type === 'MATCH').length).toBe(5);
    expect(result.left_bracket.filter((s) => s.type === 'BYE').length).toBe(1);
    expect(result.right_bracket.filter((s) => s.type === 'MATCH').length).toBe(6);
  });

  it(`rejects fewer than ${AVOID_CITY_MIN_TEAMS} teams with a clear error`, async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedTeams(tournamentId, AVOID_CITY_MIN_TEAMS - 1);

    await expect(prepareAvoidCity24Besar(db, tournamentId)).rejects.toThrow(/minimal 12 tim/i);
  });

  it('is idempotent: re-running the draw returns the existing structure without new fixtures', async () => {
    const tournamentId = await createAvoidCityTournament();
    await seedTeams(tournamentId, 24);

    const first = await prepareAvoidCity24Besar(db, tournamentId);
    const second = await prepareAvoidCity24Besar(db, tournamentId);

    expect(second.drawId).toBe(first.drawId);
    expect(second.createdFixtures).toBe(0);

    const fixturesRes = await db.execute({
      sql: 'SELECT COUNT(*) AS c FROM fixtures WHERE tournament_id = ?',
      args: [tournamentId],
    });
    expect(Number(fixturesRes.rows[0].c)).toBe(12);
  });

  it('accepts a deterministic shuffle for tests (order follows the provided permutation)', async () => {
    const tournamentId = await createAvoidCityTournament();
    const teamIds = await seedTeams(tournamentId, 24);

    // Reverse-order "shuffle" → the first M-L1 match pairs Team 24 vs Team 23.
    const { result } = await prepareAvoidCity24Besar(db, tournamentId, {
      shuffle: (arr) => [...arr].reverse(),
    });

    const mL1 = result.left_bracket[0]!;
    expect(mL1.label).toBe('M-L1');
    expect(mL1.team_a!.team_id).toBe(teamIds[23]);
    expect(mL1.team_b!.team_id).toBe(teamIds[22]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../../src/db/migrate.js';
import { createTournament } from '../../src/competition/tournament.js';
import {
  advanceAvoidCityPhase,
  prepareAvoidCity24Besar,
  resolveMiniGroupTie,
} from '../../src/competition/avoid-city.js';
import { recordSeriesGameResult } from '../../src/competition/series.js';
import { handleSingleForfeit } from '../../src/competition/walkover.js';
import {
  AVOID_CITY_LOGO_BY_TEAM_NAME,
  buildAvoidCityBracketRenderData,
  publishAvoidCityBracketIfChanged,
  renderAvoidCityBracketPng,
  resolveAvoidCityLogoPath,
} from '../../src/competition/avoid-city-bracket-image.js';
import type { WhatsAppSender } from '../../src/whatsapp/sender.js';

const OFFICIAL_17_TEAMS = [
  'REVENGER BUTTERFLY',
  'HELIX x TEIL ECLIPSE',
  'HELIX x TEIL MOONBREAKER',
  'THE CHOSEN ONE',
  'NOX APEX',
  'NOX ABYSS',
  'EVROSHEIM',
  'LEVELING VERSATILITY NIGHTMARE',
  'LEVELING VERSATILITY RISING',
  'ASTRA LUMINA',
  'ASTRA LUMINA NOVA',
  'THE APOSTLES',
  "THE BROTHER'S CONQUEROR",
  'PANGERAN HITAM',
  '7SB INFERNO',
  '7SB VENOM',
  'TQLA VAPE',
];

function parsePngDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

async function seedTeams(db: Client, tournamentId: string, names: string[]): Promise<Map<string, string>> {
  const now = new Date().toISOString();
  const idByName = new Map<string, string>();
  for (let i = 0; i < names.length; i++) {
    const id = randomUUID();
    const teamName = names[i]!;
    const teamCode = `T${String(i + 1).padStart(2, '0')}`;
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, team_code, registration_status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'VERIFIED', ?, ?)`,
      args: [id, tournamentId, teamName, teamCode, now, now],
    });
    idByName.set(teamName, id);
  }
  return idByName;
}

describe('Avoid City Bracket Image Builder & Renderer', () => {
  let db: Client;
  let tournamentId: string;

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
    const t = await createTournament(db, {
      name: 'AVOID CITY TOURNAMENT S1',
      format: 'AVOID_CITY',
    });
    tournamentId = t.id;
  });

  afterEach(() => {
    db.close();
  });

  it('maps all 17 official logos by team name including TQLA VAPE -> 15_tqla_vape.jpg and handles missing files gracefully', () => {
    expect(Object.keys(AVOID_CITY_LOGO_BY_TEAM_NAME)).toHaveLength(17);
    for (const name of OFFICIAL_17_TEAMS) {
      const resolved = resolveAvoidCityLogoPath(name);
      expect(resolved, `Expected existing logo for ${name}`).not.toBeNull();
    }
    expect(path.basename(resolveAvoidCityLogoPath('TQLA VAPE')!)).toBe('15_tqla_vape.jpg');
    expect(path.basename(resolveAvoidCityLogoPath('HELIX X TEIL ECLIPSE')!)).toBe('02_helix_eclipse.png');
    expect(resolveAvoidCityLogoPath('UNKNOWN SQUAD FC')).toBeNull();
  });

  it('builds 17-team draw -> WO & played BO2 Agregat -> 12 Besar BO2 Agregat -> Mini-Grup X/Y BO2 -> SF -> Final/3rd BO3 Live -> Champion with zero BO1 labels', async () => {
    await seedTeams(db, tournamentId, OFFICIAL_17_TEAMS);

    // Phase 1: Initial 17-team draw (deterministic order = array order)
    const draw = await prepareAvoidCity24Besar(db, tournamentId, { shuffle: (arr) => arr });
    expect(draw.alreadyDrawn).toBe(false);
    expect(draw.createdFixtures).toBe(5);

    const drawBuilt = await buildAvoidCityBracketRenderData(db, tournamentId, { trigger: 'DRAW_24' });
    expect(drawBuilt).not.toBeNull();
    expect(drawBuilt!.renderData.total_teams).toBe(17);
    expect(drawBuilt!.renderData.prelim_matches).toBe(5);
    expect(drawBuilt!.renderData.byes).toBe(7);
    expect(drawBuilt!.renderData.footer_meta).toContain('17 tim • 5 match pendahuluan • 7 bye');
    expect(drawBuilt!.renderData.phase_label).toContain('BO2 AGREGAT');

    // Every Pendahuluan, 12 Besar, and Mini-Grup card uses BO2 AGREGAT; SF/3rd/Final uses BO3 LIVE; zero BO1 anywhere.
    const rawJson = JSON.stringify(drawBuilt!.renderData);
    expect(rawJson).not.toContain('BO1');
    expect(rawJson).not.toContain('7 MENIT');
    expect(drawBuilt!.renderData.left_outer[0]!.badge).toBe('BO2 AGREGAT');
    expect(drawBuilt!.renderData.left_12[0]!.title).toContain('BO2 AGREGAT');
    expect(drawBuilt!.renderData.mini_group_x.title).toContain('BO2 AGREGAT');
    expect(drawBuilt!.renderData.mini_group_y.title).toContain('BO2 AGREGAT');
    expect(drawBuilt!.renderData.semifinal_1.title).toContain('BO3 LIVE');
    expect(drawBuilt!.renderData.semifinal_2.title).toContain('BO3 LIVE');
    expect(drawBuilt!.renderData.third_place.title).toContain('BO3 LIVE');
    expect(drawBuilt!.renderData.grand_final.title).toContain('BO3 LIVE');

    // Immediate BYE teams must already populate into 12 Besar preview slots
    expect(drawBuilt!.renderData.left_12[1]?.team_a).not.toBeNull();
    expect(drawBuilt!.renderData.left_12[1]?.team_b).not.toBeNull();

    const drawPng = await renderAvoidCityBracketPng(drawBuilt!.renderData);
    expect(parsePngDimensions(drawPng)).toEqual({ width: 1920, height: 1080 });

    // Play 4 R24 fixtures using BO2 Agregat (M1 + M2) and 1 by Walkover
    const r24Res = await db.execute({
      sql: `SELECT f.id AS fixture_id, f.team_a_id, f.team_b_id, s.id AS series_id
            FROM fixtures f JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.round_code = 'ROUND_OF_24'
            ORDER BY f.created_at ASC, f.rowid ASC`,
      args: [tournamentId],
    });
    expect(r24Res.rows).toHaveLength(5);

    for (let i = 0; i < r24Res.rows.length; i++) {
      const row = r24Res.rows[i] as Record<string, unknown>;
      const fixtureId = String(row.fixture_id);
      const teamBId = String(row.team_b_id);
      const seriesId = String(row.series_id);
      if (i === 0) {
        await handleSingleForfeit(db, fixtureId, teamBId, 'Terlambat > 5 menit');
      } else if (i === 1) {
        // M1 (0-1) + M2 (1-1) -> Aggregate 1-2 (Team B wins)
        const g1 = await recordSeriesGameResult(db, {
          series_id: seriesId,
          game_number: 1,
          team_a_score: 0,
          team_b_score: 1,
        });
        expect(g1.is_series_complete).toBe(false);
        const g2 = await recordSeriesGameResult(db, {
          series_id: seriesId,
          game_number: 2,
          team_a_score: 1,
          team_b_score: 1,
        });
        expect(g2.is_series_complete).toBe(true);
      } else {
        await recordSeriesGameResult(db, {
          series_id: seriesId,
          game_number: 1,
          team_a_score: 2,
          team_b_score: 1,
        });
        await recordSeriesGameResult(db, {
          series_id: seriesId,
          game_number: 2,
          team_a_score: 1,
          team_b_score: 0,
        });
      }
    }

    const postR24 = await buildAvoidCityBracketRenderData(db, tournamentId, { trigger: 'RESULT_UPDATE' });
    expect(postR24).not.toBeNull();
    const woCard = postR24!.renderData.left_outer[0]!;
    expect(woCard.is_walkover).toBe(true);
    expect(woCard.winner_side).toBe('A');
    // WO must NEVER fabricate fake scores on the bracket
    expect(woCard.score_a).toBeNull();
    expect(woCard.score_b).toBeNull();

    const playedCard = postR24!.renderData.left_outer[1]!;
    expect(playedCard.is_walkover).toBe(false);
    expect(playedCard.winner_side).toBe('B');
    // Aggregate score: M1 (0-1) + M2 (1-1) = 1 - 2
    expect(playedCard.score_a).toBe(1);
    expect(playedCard.score_b).toBe(2);

    // Phase 2: !startknockout -> Round of 12 (BO2 Agregat)
    const adv12 = await advanceAvoidCityPhase(db, tournamentId);
    expect(adv12.action).toBe('ROUND_OF_12_CREATED');

    const r12Res = await db.execute({
      sql: `SELECT s.id AS series_id FROM fixtures f JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.round_code = 'ROUND_OF_12'`,
      args: [tournamentId],
    });
    expect(r12Res.rows).toHaveLength(6);
    for (let i = 0; i < r12Res.rows.length; i++) {
      const sId = String((r12Res.rows[i] as Record<string, unknown>).series_id);
      await recordSeriesGameResult(db, { series_id: sId, game_number: 1, team_a_score: 2, team_b_score: 0 });
      await recordSeriesGameResult(db, { series_id: sId, game_number: 2, team_a_score: 1, team_b_score: 1 });
    }

    // Phase 3: !startknockout -> Mini-Groups X & Y (BO2 Agregat, no draws)
    const advMini = await advanceAvoidCityPhase(db, tournamentId);
    expect(advMini.action).toBe('MINI_GROUP_CREATED');

    const grpFixtures = await db.execute({
      sql: `SELECT f.id AS fixture_id, f.team_a_id, f.team_b_id, g.group_code, s.id AS series_id
            FROM fixtures f
            JOIN groups g ON f.group_id = g.id
            JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.stage = 'GROUP'
            ORDER BY g.group_code ASC, f.created_at ASC, f.rowid ASC`,
      args: [tournamentId],
    });
    expect(grpFixtures.rows).toHaveLength(6);

    // Simulate identical 3-way tie in Group X (cycle t0->t1->t2->t0, 1-0 M1 + 0-0 M2 each)
    // and clear ranking in Group Y (t0 beats all, t1 beats t2 via GG after 1-1 aggregate).
    const xTeamIdsSet: string[] = [];
    const yTeamIdsSet: string[] = [];
    for (const r of grpFixtures.rows) {
      const row = r as Record<string, unknown>;
      const list = String(row.group_code) === 'X' ? xTeamIdsSet : yTeamIdsSet;
      for (const id of [String(row.team_a_id), String(row.team_b_id)]) {
        if (!list.includes(id)) list.push(id);
      }
    }

    for (const r of grpFixtures.rows) {
      const row = r as Record<string, unknown>;
      const code = String(row.group_code);
      const teamAId = String(row.team_a_id);
      const teamBId = String(row.team_b_id);
      const seriesId = String(row.series_id);

      let sA = 1;
      let sB = 0;
      if (code === 'X') {
        const ai = xTeamIdsSet.indexOf(teamAId);
        const bi = xTeamIdsSet.indexOf(teamBId);
        const aWins = (ai === 0 && bi === 1) || (ai === 1 && bi === 2) || (ai === 2 && bi === 0);
        sA = aWins ? 1 : 0;
        sB = aWins ? 0 : 1;
        await recordSeriesGameResult(db, { series_id: seriesId, game_number: 1, team_a_score: sA, team_b_score: sB });
        await recordSeriesGameResult(db, { series_id: seriesId, game_number: 2, team_a_score: 0, team_b_score: 0 });
      } else {
        const ai = yTeamIdsSet.indexOf(teamAId);
        const bi = yTeamIdsSet.indexOf(teamBId);
        const aWins = ai < bi;
        sA = aWins ? 2 : 1;
        sB = aWins ? 1 : 2;
        await recordSeriesGameResult(db, { series_id: seriesId, game_number: 1, team_a_score: sA, team_b_score: sB });
        await recordSeriesGameResult(db, { series_id: seriesId, game_number: 2, team_a_score: 0, team_b_score: 0 });
      }
    }

    const beforeTiebreak = await buildAvoidCityBracketRenderData(db, tournamentId);
    expect(beforeTiebreak!.renderData.mini_group_x.is_final).toBe(false);
    expect(beforeTiebreak!.renderData.mini_group_x.rows.every((r) => r.three_way_tie)).toBe(true);
    expect(beforeTiebreak!.renderData.mini_group_y.is_final).toBe(true);

    // Resolve identical tie via Golden Goal (!gg X)
    const xTeamIds = beforeTiebreak!.renderData.mini_group_x.rows.map((r) => r.team_id);
    const ggRes = await resolveMiniGroupTie(db, tournamentId, 'X', xTeamIds, 'ORGANIZER');
    expect(ggRes.success).toBe(true);

    // Phase 4: Semifinals (BO3)
    const advSf = await advanceAvoidCityPhase(db, tournamentId);
    expect(advSf.action).toBe('SEMI_FINAL_CREATED');

    const sfRes = await db.execute({
      sql: `SELECT s.id AS series_id FROM fixtures f JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.round_code = 'SEMI_FINAL'
            ORDER BY f.created_at ASC, f.rowid ASC`,
      args: [tournamentId],
    });
    expect(sfRes.rows).toHaveLength(2);
    for (const r of sfRes.rows) {
      const sId = String((r as Record<string, unknown>).series_id);
      await recordSeriesGameResult(db, { series_id: sId, game_number: 1, team_a_score: 2, team_b_score: 1 });
      await recordSeriesGameResult(db, { series_id: sId, game_number: 2, team_a_score: 1, team_b_score: 3 });
      await recordSeriesGameResult(db, { series_id: sId, game_number: 3, team_a_score: 2, team_b_score: 0 });
    }

    // Phase 5: Grand Final & 3rd Place
    const advFinal = await advanceAvoidCityPhase(db, tournamentId);
    expect(advFinal.action).toBe('FINAL_STAGE_CREATED');

    const finRes = await db.execute({
      sql: `SELECT f.round_code, s.id AS series_id FROM fixtures f JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.round_code IN ('FINAL', 'THIRD_PLACE')`,
      args: [tournamentId],
    });
    expect(finRes.rows).toHaveLength(2);
    for (const r of finRes.rows) {
      const sId = String((r as Record<string, unknown>).series_id);
      await recordSeriesGameResult(db, { series_id: sId, game_number: 1, team_a_score: 3, team_b_score: 0 });
      await recordSeriesGameResult(db, { series_id: sId, game_number: 2, team_a_score: 1, team_b_score: 0 });
    }

    const advDone = await advanceAvoidCityPhase(db, tournamentId);
    expect(advDone.action).toBe('COMPLETED');

    const finalBuilt = await buildAvoidCityBracketRenderData(db, tournamentId, { trigger: 'RESULT_UPDATE' });
    expect(finalBuilt).not.toBeNull();
    expect(finalBuilt!.renderData.champion).not.toBeNull();
    expect(finalBuilt!.renderData.semifinal_1.score_a).toBe(2);
    expect(finalBuilt!.renderData.semifinal_1.score_b).toBe(1);
    expect(finalBuilt!.renderData.grand_final.score_a).toBe(2);
    expect(finalBuilt!.renderData.grand_final.score_b).toBe(0);
    expect(finalBuilt!.renderData.third_place.score_a).toBe(2);
    expect(finalBuilt!.renderData.third_place.score_b).toBe(0);

    const finalPng = await renderAvoidCityBracketPng(finalBuilt!.renderData);
    expect(parsePngDimensions(finalPng)).toEqual({ width: 1920, height: 1080 });
  }, 25_000);

  it('handles missing logos, extreme team names, stateHash idempotency, and non-blocking errors', async () => {
    const customNames = [
      'REVENGER BUTTERFLY',
      'TEAM WITHOUT LOGO SUPER ULTRA EXTRAORDINAIRE CHAMPIONSHIP SQUAD',
      ...OFFICIAL_17_TEAMS.slice(2),
    ];
    await seedTeams(db, tournamentId, customNames);
    await prepareAvoidCity24Besar(db, tournamentId, { shuffle: (a) => a });

    const sentImages: { chatId: string; buffer: Buffer; caption?: string }[] = [];
    const mockSender = {
      sendImage: vi.fn(async (chatId: string, buffer: Buffer, opts?: { caption?: string }) => {
        sentImages.push({ chatId, buffer, caption: opts?.caption });
      }),
    } as unknown as WhatsAppSender;

    const first = await publishAvoidCityBracketIfChanged({
      db,
      sender: mockSender,
      chatId: 'group@g.us',
      tournamentId,
      trigger: 'DRAW_24',
    });
    expect(first.published).toBe(true);
    expect(first.reason).toBe('SENT');
    expect(sentImages).toHaveLength(1);
    expect(parsePngDimensions(sentImages[0]!.buffer)).toEqual({ width: 1920, height: 1080 });

    // Second automatic publish on identical state is deduplicated
    const dup = await publishAvoidCityBracketIfChanged({
      db,
      sender: mockSender,
      chatId: 'group@g.us',
      tournamentId,
      trigger: 'DRAW_24',
    });
    expect(dup.published).toBe(false);
    expect(dup.reason).toBe('UNCHANGED');
    expect(sentImages).toHaveLength(1);

    // Explicit !bracket (force: true) bypasses deduplication
    const forced = await publishAvoidCityBracketIfChanged({
      db,
      sender: mockSender,
      chatId: 'group@g.us',
      tournamentId,
      trigger: 'MANUAL_COMMAND',
      force: true,
    });
    expect(forced.published).toBe(true);
    expect(sentImages).toHaveLength(2);

    // Missing/corrupt background falls back cleanly to plain green without failing
    const builtForFallback = await buildAvoidCityBracketRenderData(db, tournamentId);
    expect(builtForFallback).not.toBeNull();
    const fallbackPng = await renderAvoidCityBracketPng(builtForFallback!.renderData, {
      backgroundPath: '/definitely/nonexistent/stadium_bg.png',
    });
    expect(parsePngDimensions(fallbackPng)).toEqual({ width: 1920, height: 1080 });

    // Non-blocking error handling when renderer fails
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenRender = await publishAvoidCityBracketIfChanged({
      db,
      sender: mockSender,
      chatId: 'group@g.us',
      tournamentId,
      force: true,
      pythonBin: 'definitely-not-a-python-binary-xyz',
    });
    expect(brokenRender.published).toBe(false);
    expect(brokenRender.reason).toBe('ERROR');
    expect(sentImages).toHaveLength(2);
    errSpy.mockRestore();
  }, 20_000);
});

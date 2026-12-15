/**
 * Flash Peak TMS - Avoid City Tournament S1 Competition Engine
 *
 * Implements the AVOID_CITY format defined in docs/avoid-city/RULESBOOK.md §4:
 *
 *  Phase 1 - 24 Besar (Knockout, BO1 7 minutes):
 *      Up to 24 verified teams are split randomly into Bagan Kiri (Left
 *      Bracket, 12 slots / 6 matches M-L1..M-L6) and Bagan Kanan (Right
 *      Bracket, 12 slots / 6 matches M-R1..M-R6). When fewer than 24 teams
 *      register, BYE seeds fill the empty slots cleanly (each BYE is paired
 *      against a real team, so that team advances without playing).
 *      No draws: a tied BO1 game replays (Golden Goal / Rematch) until a
 *      decisive winner exists (handled by the series engine, D-028).
 *
 *  Phase 2 - 12 Besar (Knockout, BO1):
 *      Left Bracket advancers pair into M12-L1..M12-L3; Right Bracket
 *      advancers pair into M12-R1..M12-R3 (6 teams advance).
 *
 *  Phase 3 - 6 Besar (Mini-Groups):
 *      The 3 Left Bracket winners form Grup X and the 3 Right Bracket winners
 *      form Grup Y (clean bracket-origin distribution enabling the
 *      cross-bracket semifinals). Round-robin BO1 7 minutes, draws allowed
 *      (Win 3 / Draw 1 / Loss 0). Top 2 per group qualify with the exact
 *      RULESBOOK tie-breaker chain: Points -> GD -> GF -> H2H -> identical
 *      3-way tie flag (1 Golden Goal 3-minute deciding match).
 *
 *  Phase 4 - Semifinals, 3rd Place & Grand Final (BO3, live):
 *      SF1 = Juara Grup X vs Runner-up Grup Y; SF2 = Juara Grup Y vs
 *      Runner-up Grup X. 3rd Place = Loser SF1 vs Loser SF2.
 *      Grand Final = Winner SF1 vs Winner SF2. BO3 (first to 2 wins); tied
 *      games replay until decisive.
 *
 * Match & host rules (RULESBOOK §5): left/top team is the Host Room, WO
 * grace is 5 minutes (config), WO score 3-0.
 *
 * Phase structures are persisted as metadata rows in group_draws (algorithm
 * AVOID_CITY_24_BESAR / AVOID_CITY_12_BESAR / AVOID_CITY_MINI_GROUP) whose
 * result_json carries the full slot structure (labels, fixture ids, BYEs),
 * so every later phase can reconstruct bracket order without guessing.
 */

import { randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import type { TournamentConfig, TournamentFormat, UUID } from '../shared/types/index.js';
import { cryptoFisherYates } from './draw.js';
import { createKnockoutFixtureWithSeries } from './fixtures.js';
import { generateGroupStageFixtures } from './fixtures.js';
import { recalculateAndPersistGroupStandings, type StandingWithTeamName } from './standings.js';

// =============================================================================
// Constants
// =============================================================================

/** Maximum verified teams of the Avoid City S1 bracket (RULESBOOK §1). */
export const AVOID_CITY_MAX_TEAMS = 24;
/** Slots per bracket (Bagan Kiri / Bagan Kanan), 6 matches each (RULESBOOK §4.A). */
export const AVOID_CITY_BRACKET_SIZE = 12;
/**
 * Minimum verified teams for the exact 24->12->6 Besar structure. With fewer
 * than 12 teams the 6-per-side pool needed for M12-L1..L3 / M-R1..R3 and the
 * 3-team mini-groups cannot be formed, so the draw is rejected with guidance.
 */
export const AVOID_CITY_MIN_TEAMS = 12;

/** Round codes used for AVOID_CITY fixtures (round_code column). */
export const AVOID_CITY_ROUNDS = {
  ROUND_OF_24: 'ROUND_OF_24',
  ROUND_OF_12: 'ROUND_OF_12',
  SEMI_FINAL: 'SEMI_FINAL',
  THIRD_PLACE: 'THIRD_PLACE',
  FINAL: 'FINAL',
} as const;

/** Metadata kinds persisted in group_draws.algorithm. */
export const AVOID_CITY_META_ALGORITHMS = {
  BESAR_24: 'AVOID_CITY_24_BESAR',
  BESAR_12: 'AVOID_CITY_12_BESAR',
  MINI_GROUP: 'AVOID_CITY_MINI_GROUP',
} as const;

// =============================================================================
// Format resolution helpers
// =============================================================================

/**
 * Reads the persisted format of a tournament from its config_json.
 * Defaults to GROUP_AND_KNOCKOUT for Gojiha-era tournaments (pre-format rows).
 */
export function resolveFormatFromConfigJson(configJson: string | null | undefined): TournamentFormat {
  if (!configJson) return 'GROUP_AND_KNOCKOUT';
  try {
    const config = JSON.parse(configJson) as Partial<TournamentConfig>;
    return config?.format === 'AVOID_CITY' ? 'AVOID_CITY' : 'GROUP_AND_KNOCKOUT';
  } catch {
    return 'GROUP_AND_KNOCKOUT';
  }
}

/** Returns the persisted format of the tournament with the given id. */
export async function getTournamentFormat(db: Client, tournamentId: string): Promise<TournamentFormat> {
  const res = await db.execute({
    sql: 'SELECT config_json FROM tournaments WHERE id = ?',
    args: [tournamentId],
  });
  if (res.rows.length === 0) return 'GROUP_AND_KNOCKOUT';
  return resolveFormatFromConfigJson(String((res.rows[0] as Record<string, unknown>).config_json ?? ''));
}

/**
 * True when the LATEST non-terminal (active) tournament uses AVOID_CITY.
 * Used by command handlers to branch behavior; returns false when no active
 * tournament exists (Gojiha behavior stays the default).
 */
export async function isAvoidCityMode(db: Client): Promise<boolean> {
  const res = await db.execute(
    "SELECT config_json FROM tournaments WHERE status NOT IN ('COMPLETED', 'ARCHIVED') ORDER BY created_at DESC LIMIT 1"
  );
  if (res.rows.length === 0) return false;
  return resolveFormatFromConfigJson(String((res.rows[0] as Record<string, unknown>).config_json ?? '')) === 'AVOID_CITY';
}

// =============================================================================
// Draw structures (persisted in group_draws.result_json)
// =============================================================================

export interface AvoidCitySlotTeam {
  team_id: UUID;
  team_name: string;
}

export interface AvoidCityMatchSlot {
  /** Display label, e.g. M-L1 / M-R6 / M12-L2. */
  label: string;
  /** 'MATCH' = real fixture created; 'BYE' = one real team auto-advances; 'EMPTY' = no fixture (BYE vs BYE). */
  type: 'MATCH' | 'BYE' | 'EMPTY';
  /** team_a is the left/top side and therefore the Host Room (RULESBOOK §5.1). */
  team_a?: AvoidCitySlotTeam | null;
  team_b?: AvoidCitySlotTeam | null;
  /** The team that advances without playing (BYE slots). */
  advancing_team?: AvoidCitySlotTeam | null;
  /** Persisted fixture id for MATCH slots. */
  fixture_id?: UUID | null;
}

export interface AvoidCityBracketDraw {
  kind: 'AVOID_CITY_24_BESAR';
  left_bracket: AvoidCityMatchSlot[];
  right_bracket: AvoidCityMatchSlot[];
  total_teams: number;
  byes: number;
}

export interface AvoidCityRound12Draw {
  kind: 'AVOID_CITY_12_BESAR';
  left_bracket: AvoidCityMatchSlot[];
  right_bracket: AvoidCityMatchSlot[];
  total_teams: number;
}

export interface AvoidCityTiebreakResolution {
  group_code: string;
  ordered_team_ids: UUID[];
  resolved_by: string;
  resolved_at: string;
}

export interface AvoidCityMiniGroupDraw {
  kind: 'AVOID_CITY_MINI_GROUP';
  group_x: AvoidCitySlotTeam[];
  group_y: AvoidCitySlotTeam[];
  left_source: AvoidCitySlotTeam[];
  right_source: AvoidCitySlotTeam[];
  /** Optional organizer resolution of an identical tie (Golden Goal match). */
  tiebreak_resolution?: AvoidCityTiebreakResolution;
  /** Per-group resolutions (X and Y can both be resolved independently). */
  tiebreak_resolutions?: Record<string, AvoidCityTiebreakResolution>;
}

export interface AvoidCityDrawMetaRow {
  id: UUID;
  algorithm: string;
  result_json: string;
  created_at: string;
}

// =============================================================================
// Metadata persistence (group_draws rows carry phase structures)
// =============================================================================

async function insertAvoidCityMetaRow(
  db: Client,
  tournamentId: string,
  algorithm: string,
  result: unknown
): Promise<UUID> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.execute({
    sql: `
      INSERT INTO group_draws (
        id, tournament_id, status, group_config_json, eligible_team_snapshot_json,
        algorithm, algorithm_version, commitment_hash, seed_reveal, result_json,
        next_reveal_index, created_at, completed_at
      )
      VALUES (?, ?, 'COMPLETED', ?, ?, ?, '1.0.0', NULL, NULL, ?, 0, ?, ?)
    `,
    args: [
      id,
      tournamentId,
      JSON.stringify({ avoid_city_meta: algorithm }),
      JSON.stringify([]),
      algorithm,
      JSON.stringify(result),
      now,
      now,
    ],
  });
  return id;
}

async function getAvoidCityMetaRow(
  db: Client,
  tournamentId: string,
  algorithm: string
): Promise<AvoidCityDrawMetaRow | null> {
  const res = await db.execute({
    sql: `SELECT id, algorithm, result_json, created_at FROM group_draws
          WHERE tournament_id = ? AND algorithm = ?
          ORDER BY created_at DESC LIMIT 1`,
    args: [tournamentId, algorithm],
  });
  if (res.rows.length === 0) return null;
  const row = res.rows[0] as Record<string, unknown>;
  return {
    id: String(row.id),
    algorithm: String(row.algorithm),
    result_json: String(row.result_json ?? 'null'),
    created_at: String(row.created_at),
  };
}

async function logAuditEvent(
  db: Client,
  tournamentId: string,
  eventType: string,
  entityId: string,
  after: unknown,
  reason: string,
  actorId: string = 'AVOID_CITY_ENGINE'
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute({
    sql: `
      INSERT INTO audit_events (
        id, actor_type, actor_id, event_type, entity_type, entity_id,
        before_json, after_json, reason, correlation_id, created_at
      )
      VALUES (?, 'SYSTEM', ?, ?, 'TOURNAMENT', ?, NULL, ?, ?, ?, ?)
    `,
    args: [randomUUID(), actorId, eventType, entityId, JSON.stringify(after), reason, randomUUID(), now],
  });
}

// =============================================================================
// Phase 1 - 24 Besar draw
// =============================================================================

export interface PrepareAvoidCityDrawOptions {
  shuffle?: <T>(array: T[]) => T[];
}

export interface PrepareAvoidCityDrawResult {
  drawId: UUID;
  result: AvoidCityBracketDraw;
  createdFixtures: number;
  alreadyDrawn: boolean;
}

/**
 * Builds the 24 Besar bracket: a fair (Fisher-Yates crypto) shuffle splits the
 * verified teams into Bagan Kiri and Bagan Kanan. Each bracket holds 12 slots
 * (6 matches); when fewer than 24 teams exist, the trailing shuffled teams are
 * seeded against BYE slots and advance without playing (clean seeded BYEs).
 *
 * Match pairing inside a bracket: consecutive shuffled pairs (slot i vs slot
 * i+1); the first team of each pair is the left/top side = Host Room.
 */
export async function prepareAvoidCity24Besar(
  db: Client,
  tournamentId: string,
  options?: PrepareAvoidCityDrawOptions
): Promise<PrepareAvoidCityDrawResult> {
  // Idempotency: an existing 24 Besar structure is returned as-is.
  const existing = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.BESAR_24);
  if (existing) {
    const result = JSON.parse(existing.result_json) as AvoidCityBracketDraw;
    return { drawId: existing.id, result, createdFixtures: 0, alreadyDrawn: true };
  }

  // Fetch verified teams
  const teamsRes = await db.execute({
    sql: `
      SELECT id, team_name FROM teams
      WHERE tournament_id = ? AND registration_status = 'VERIFIED'
      ORDER BY team_name ASC
    `,
    args: [tournamentId],
  });
  const teams: AvoidCitySlotTeam[] = teamsRes.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return { team_id: String(row.id), team_name: String(row.team_name) };
  });

  if (teams.length < AVOID_CITY_MIN_TEAMS) {
    throw new Error(
      `Jumlah tim belum cukup untuk format Avoid City (struktur 24 Besar -> 12 Besar -> 6 Besar Mini-Grup). ` +
        `Minimal ${AVOID_CITY_MIN_TEAMS} tim terverifikasi, saat ini: ${teams.length} tim. ` +
        `Silakan lengkapi pendaftaran tim atau hubungi Admin (WA 0895-0563-0895).`
    );
  }
  if (teams.length > AVOID_CITY_MAX_TEAMS) {
    throw new Error(
      `Kuota maksimal Avoid City Tournament S1 adalah ${AVOID_CITY_MAX_TEAMS} tim; saat ini terdaftar ${teams.length} tim terverifikasi.`
    );
  }

  const shuffle = options?.shuffle ?? cryptoFisherYates;
  const shuffled = shuffle(teams);

  // Fair split: left = floor(N/2), right = remainder (right gets the extra team
  // when N is odd). With N = 24 this is exactly 12 + 12 (RULESBOOK §4.A).
  const leftCount = Math.floor(shuffled.length / 2);
  const leftPool = shuffled.slice(0, leftCount);
  const rightPool = shuffled.slice(leftCount);

  function buildBracket(pool: AvoidCitySlotTeam[], side: 'L' | 'R'): AvoidCityMatchSlot[] {
    // Real-vs-real matches consume the first 2*(6 - byes) shuffled teams;
    // the trailing `byes` teams are seeded against BYE opponents and advance.
    const byes = AVOID_CITY_BRACKET_SIZE - pool.length;
    const realMatchPairs = AVOID_CITY_BRACKET_SIZE / 2 - byes; // 6 - byes matches with two real teams
    const slots: AvoidCityMatchSlot[] = [];
    let cursor = 0;
    for (let m = 1; m <= AVOID_CITY_BRACKET_SIZE / 2; m++) {
      if (m <= realMatchPairs) {
        slots.push({
          label: `M-${side}${m}`,
          type: 'MATCH',
          team_a: pool[cursor++] ?? null,
          team_b: pool[cursor++] ?? null,
        });
      } else {
        const advancing = pool[cursor++] ?? null;
        slots.push({
          label: `M-${side}${m}`,
          type: advancing ? 'BYE' : 'EMPTY',
          team_a: advancing,
          team_b: null,
          advancing_team: advancing,
        });
      }
    }
    return slots;
  }

  const leftBracket = buildBracket(leftPool, 'L');
  const rightBracket = buildBracket(rightPool, 'R');

  // Persist fixtures for real matches (left bracket first, then right, with
  // increasing created_at so ordering is deterministic).
  let orderIndex = 0;
  for (const slot of leftBracket.concat(rightBracket)) {
    if (slot.type !== 'MATCH' || !slot.team_a || !slot.team_b) continue;
    const { fixture } = await createKnockoutFixtureWithSeries(db, {
      tournamentId,
      roundCode: AVOID_CITY_ROUNDS.ROUND_OF_24,
      teamAId: slot.team_a.team_id,
      teamBId: slot.team_b.team_id,
      format: 'BO2', // Pendahuluan: BO2 Agregat 2x6 menit + Golden Goal 5 menit
      orderIndex: orderIndex++,
    });
    slot.fixture_id = fixture.id;
  }

  const result: AvoidCityBracketDraw = {
    kind: 'AVOID_CITY_24_BESAR',
    left_bracket: leftBracket,
    right_bracket: rightBracket,
    total_teams: teams.length,
    byes: 2 * AVOID_CITY_BRACKET_SIZE - teams.length, // 24 slots - N real teams
  };

  const drawId = await insertAvoidCityMetaRow(
    db,
    tournamentId,
    AVOID_CITY_META_ALGORITHMS.BESAR_24,
    result
  );

  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_24_BESAR_DRAWN',
    drawId,
    {
      total_teams: teams.length,
      byes: result.byes,
      left_matches: leftBracket.filter((s) => s.type === 'MATCH').length,
      right_matches: rightBracket.filter((s) => s.type === 'MATCH').length,
    },
    'Avoid City 24 Besar bracket drawn (Bagan Kiri & Kanan) with seeded BYEs'
  );

  return {
    drawId,
    result,
    createdFixtures: orderIndex,
    alreadyDrawn: false,
  };
}

// =============================================================================
// Phase advancement helpers
// =============================================================================

interface RoundFixtureRow {
  fixture_id: string;
  round_code: string;
  team_a_id: string;
  team_b_id: string;
  status: string;
  winner_team_id: string | null;
  team_a_name: string;
  team_b_name: string;
}

async function getRoundFixtures(
  db: Client,
  tournamentId: string,
  roundCode: string
): Promise<RoundFixtureRow[]> {
  const res = await db.execute({
    sql: `
      SELECT f.id AS fixture_id, f.round_code, f.team_a_id, f.team_b_id, f.status,
             s.winner_team_id,
             ta.team_name AS team_a_name, tb.team_name AS team_b_name
      FROM fixtures f
      LEFT JOIN series s ON s.fixture_id = f.id
      JOIN teams ta ON f.team_a_id = ta.id
      JOIN teams tb ON f.team_b_id = tb.id
      WHERE f.tournament_id = ? AND f.round_code = ?
      ORDER BY f.created_at ASC
    `,
    args: [tournamentId, roundCode],
  });
  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      fixture_id: String(row.fixture_id),
      round_code: String(row.round_code ?? ''),
      team_a_id: String(row.team_a_id),
      team_b_id: String(row.team_b_id),
      status: String(row.status),
      winner_team_id: row.winner_team_id ? String(row.winner_team_id) : null,
      team_a_name: String(row.team_a_name),
      team_b_name: String(row.team_b_name),
    };
  });
}

/**
 * Collects the advancers of a bracket side for the next phase, following the
 * persisted slot order: each MATCH slot contributes its series winner (or is
 * skipped when the fixture is a resolved double loss), each BYE slot
 * contributes its auto-advancing team.
 */
function collectSideAdvancers(
  sideSlots: AvoidCityMatchSlot[],
  fixtureWinnerByFixtureId: Map<string, string | null>
): AvoidCitySlotTeam[] {
  const advancers: AvoidCitySlotTeam[] = [];
  for (const slot of sideSlots) {
    if (slot.type === 'BYE') {
      if (slot.advancing_team) advancers.push(slot.advancing_team);
      continue;
    }
    if (slot.type !== 'MATCH' || !slot.fixture_id || !slot.team_a || !slot.team_b) continue;
    const winnerId = fixtureWinnerByFixtureId.get(slot.fixture_id) ?? undefined;
    if (!winnerId) continue; // unfinished or double loss
    if (winnerId === slot.team_a.team_id) advancers.push(slot.team_a);
    else if (winnerId === slot.team_b.team_id) advancers.push(slot.team_b);
  }
  return advancers;
}

// =============================================================================
// Phase state machine
// =============================================================================

export type AvoidCityPhaseAction =
  | 'DRAW_REQUIRED'
  | 'ROUND_OF_24_IN_PROGRESS'
  | 'ROUND_OF_12_CREATED'
  | 'ROUND_OF_12_IN_PROGRESS'
  | 'MINI_GROUP_CREATED'
  | 'MINI_GROUP_IN_PROGRESS'
  | 'SEMI_FINAL_CREATED'
  | 'SEMI_FINAL_IN_PROGRESS'
  | 'FINAL_STAGE_CREATED'
  | 'FINAL_IN_PROGRESS'
  | 'COMPLETED';

export interface AvoidCityAdvanceResult {
  action: AvoidCityPhaseAction;
  message: string;
  /** Pending fixtures of the currently active phase (for announcements). */
  pendingFixtures?: { label: string; teamAName: string; teamBName: string; fixtureId: string }[];
  /** Teams advancing (for the ROUND_OF_12_CREATED / MINI_GROUP_CREATED announcements). */
  advancers?: { label: string; teamName: string }[];
  /** Created fixture summary (labels + teams). */
  createdFixtures?: { label: string; teamAName: string; teamBName: string; fixtureId: string }[];
  /** Mini-group assignments for the MINI_GROUP_CREATED action. */
  miniGroups?: { groupCode: string; teams: string[] }[];
}

function fixtureWinnerMap(rows: RoundFixtureRow[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const row of rows) {
    const seriesComplete = row.status === 'COMPLETED' || row.status === 'WALKOVER';
    map.set(row.fixture_id, seriesComplete ? row.winner_team_id : null);
  }
  return map;
}

function describePending(rows: RoundFixtureRow[]): { label: string; teamAName: string; teamBName: string; fixtureId: string }[] {
  return rows
    .filter((r) => r.status !== 'COMPLETED' && r.status !== 'WALKOVER' && r.status !== 'CANCELLED')
    .map((r) => ({
      label: r.round_code,
      teamAName: r.team_a_name,
      teamBName: r.team_b_name,
      fixtureId: r.fixture_id,
    }));
}

/**
 * Advances the Avoid City tournament to the next phase, creating fixtures as
 * needed. Pure engine function: the command layer formats announcements.
 */
export async function advanceAvoidCityPhase(
  db: Client,
  tournamentId: string
): Promise<AvoidCityAdvanceResult> {
  // --- Phase 1 existence ---
  const besar24Meta = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.BESAR_24);
  if (!besar24Meta) {
    return {
      action: 'DRAW_REQUIRED',
      message: 'Undian 24 Besar belum dilakukan. Jalankan *!draw* terlebih dahulu.',
    };
  }
  const draw24 = JSON.parse(besar24Meta.result_json) as AvoidCityBracketDraw;

  const fixtures24 = await getRoundFixtures(db, tournamentId, AVOID_CITY_ROUNDS.ROUND_OF_24);
  const pending24 = fixtures24.filter(
    (f) => f.status !== 'COMPLETED' && f.status !== 'WALKOVER' && f.status !== 'CANCELLED'
  );
  if (pending24.length > 0) {
    return {
      action: 'ROUND_OF_24_IN_PROGRESS',
      message: `Masih ada *${pending24.length}* pertandingan 24 Besar yang belum selesai.`,
      pendingFixtures: describePending(fixtures24),
    };
  }

  // --- Phase 2 (12 Besar) ---
  const besar12Meta = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.BESAR_12);
  if (!besar12Meta) {
    const winners24 = fixtureWinnerMap(fixtures24);
    const leftAdvancers = collectSideAdvancers(draw24.left_bracket, winners24);
    const rightAdvancers = collectSideAdvancers(draw24.right_bracket, winners24);

    const result12 = await createRound12(db, tournamentId, leftAdvancers, rightAdvancers);
    return {
      action: 'ROUND_OF_12_CREATED',
      message: `Babak 12 Besar dibentuk: ${result12.createdFixtures.length} pertandingan BO2 Agregat.`,
      createdFixtures: result12.createdFixtures,
      advancers: [
        ...leftAdvancers.map((t) => ({ label: 'Bagan Kiri', teamName: t.team_name })),
        ...rightAdvancers.map((t) => ({ label: 'Bagan Kanan', teamName: t.team_name })),
      ],
    };
  }

  const draw12 = JSON.parse(besar12Meta.result_json) as AvoidCityRound12Draw;
  const fixtures12 = await getRoundFixtures(db, tournamentId, AVOID_CITY_ROUNDS.ROUND_OF_12);
  const pending12 = fixtures12.filter(
    (f) => f.status !== 'COMPLETED' && f.status !== 'WALKOVER' && f.status !== 'CANCELLED'
  );
  if (pending12.length > 0) {
    return {
      action: 'ROUND_OF_12_IN_PROGRESS',
      message: `Masih ada *${pending12.length}* pertandingan 12 Besar yang belum selesai.`,
      pendingFixtures: describePending(fixtures12),
    };
  }

  // --- Phase 3 (6 Besar mini-groups) ---
  const miniGroupMeta = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP);
  if (!miniGroupMeta) {
    const winners12 = fixtureWinnerMap(fixtures12);
    const leftAdvancers = collectSideAdvancers(draw12.left_bracket, winners12);
    const rightAdvancers = collectSideAdvancers(draw12.right_bracket, winners12);

    if (leftAdvancers.length !== 3 || rightAdvancers.length !== 3) {
      throw new Error(
        `Struktur 6 Besar tidak bisa dibentuk: pemenang Bagan Kiri = ${leftAdvancers.length} tim, ` +
          `Bagan Kanan = ${rightAdvancers.length} tim (dibutuhkan tepat 3 tim per bagan). ` +
          `Kemungkinan ada pertandingan 12 Besar berakhir kalah ganda (double loss) — ` +
          `selesaikan terlebih dahulu (rematch/keputusan panitia) lalu jalankan ulang perintah ini.`
      );
    }

    const miniGroups = await createMiniGroups(db, tournamentId, leftAdvancers, rightAdvancers);
    return {
      action: 'MINI_GROUP_CREATED',
      message: 'Babak 6 Besar (Mini-Grup X & Y) dibentuk dengan jadwal round-robin BO2 Agregat.',
      miniGroups,
    };
  }

  // Group fixtures pending?
  const groupFixturesRes = await db.execute({
    sql: `SELECT COUNT(*) AS c FROM fixtures
          WHERE tournament_id = ? AND stage = 'GROUP'
            AND status NOT IN ('COMPLETED', 'WALKOVER', 'CANCELLED')`,
    args: [tournamentId],
  });
  const unfinishedGroup = Number((groupFixturesRes.rows[0] as Record<string, unknown>).c ?? 0);
  if (unfinishedGroup > 0) {
    return {
      action: 'MINI_GROUP_IN_PROGRESS',
      message: `Masih ada *${unfinishedGroup}* pertandingan Mini-Grup yang belum selesai.`,
    };
  }

  // --- Phase 4 (Semifinals) ---
  const sfFixtures = await getRoundFixtures(db, tournamentId, AVOID_CITY_ROUNDS.SEMI_FINAL);
  if (sfFixtures.length === 0) {
    const semifinalists = await deriveAvoidCitySemifinalists(db, tournamentId);
    const created = await createSemiFinals(db, tournamentId, semifinalists);
    return {
      action: 'SEMI_FINAL_CREATED',
      message: 'Semifinal (BO3, silang antar grup) dibentuk.',
      createdFixtures: created,
    };
  }

  const pendingSf = sfFixtures.filter(
    (f) => f.status !== 'COMPLETED' && f.status !== 'WALKOVER' && f.status !== 'CANCELLED'
  );
  if (pendingSf.length > 0) {
    return {
      action: 'SEMI_FINAL_IN_PROGRESS',
      message: `Masih ada *${pendingSf.length}* series semifinal yang belum selesai.`,
      pendingFixtures: describePending(sfFixtures),
    };
  }

  // --- 3rd Place & Grand Final ---
  const finalFixtures = await getRoundFixtures(db, tournamentId, AVOID_CITY_ROUNDS.FINAL);
  const thirdFixtures = await getRoundFixtures(db, tournamentId, AVOID_CITY_ROUNDS.THIRD_PLACE);
  if (finalFixtures.length === 0) {
    const sf1 = sfFixtures[0];
    const sf2 = sfFixtures[1];
    if (!sf1 || !sf2) {
      throw new Error('Struktur semifinal tidak lengkap (SF1/SF2 tidak ditemukan).');
    }
    const created = await createFinalStage(db, tournamentId, sf1, sf2);
    return {
      action: 'FINAL_STAGE_CREATED',
      message: 'Perebutan Juara 3 & Grand Final (BO3) dibentuk.',
      createdFixtures: created,
    };
  }

  const pendingFinal = finalFixtures
    .concat(thirdFixtures)
    .filter((f) => f.status !== 'COMPLETED' && f.status !== 'WALKOVER' && f.status !== 'CANCELLED');
  if (pendingFinal.length > 0) {
    return {
      action: 'FINAL_IN_PROGRESS',
      message: `Masih ada *${pendingFinal.length}* series final yang belum selesai.`,
      pendingFixtures: describePending(finalFixtures.concat(thirdFixtures)),
    };
  }

  // --- Completion ---
  const finalRow = finalFixtures[0];
  if (!finalRow) {
    throw new Error('Fixture Grand Final tidak ditemukan.');
  }
  const championId = finalRow.winner_team_id;
  const championName = championId
    ? championId === finalRow.team_a_id
      ? finalRow.team_a_name
      : finalRow.team_b_name
    : null;

  const now = new Date().toISOString();
  await db.execute({
    sql: `UPDATE tournaments SET status = 'COMPLETED', updated_at = ? WHERE id = ?`,
    args: [now, tournamentId],
  });
  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_TOURNAMENT_COMPLETED',
    tournamentId,
    { champion_team_id: championId, champion_team_name: championName },
    'Grand Final & Perebutan Juara 3 selesai; turnamen Avoid City S1 dinyatakan selesai'
  );

  return {
    action: 'COMPLETED',
    message: championName
      ? `Turnamen selesai! 🏆 Juara 1: *${championName}*.`
      : 'Turnamen selesai (Grand Final berakhir tanpa pemenang).',
  };
}

// =============================================================================
// Phase creation internals
// =============================================================================

async function createRound12(
  db: Client,
  tournamentId: string,
  leftAdvancers: AvoidCitySlotTeam[],
  rightAdvancers: AvoidCitySlotTeam[]
): Promise<{ createdFixtures: { label: string; teamAName: string; teamBName: string; fixtureId: string }[] }> {
  function buildSide(pool: AvoidCitySlotTeam[], side: 'L' | 'R'): AvoidCityMatchSlot[] {
    // 12 Besar target: 6 teams per side -> 3 matches (M12-L1..L3 / M12-R1..R3).
    // Odd pools (double-loss edge cases) grant a trailing BYE to the last team.
    const slots: AvoidCityMatchSlot[] = [];
    let cursor = 0;
    let matchNo = 1;
    while (cursor + 1 < pool.length) {
      slots.push({
        label: `M12-${side}${matchNo}`,
        type: 'MATCH',
        team_a: pool[cursor] ?? null,
        team_b: pool[cursor + 1] ?? null,
      });
      cursor += 2;
      matchNo++;
    }
    if (cursor < pool.length) {
      slots.push({
        label: `M12-${side}${matchNo}`,
        type: 'BYE',
        team_a: pool[cursor] ?? null,
        team_b: null,
        advancing_team: pool[cursor] ?? null,
      });
    }
    return slots;
  }

  const leftBracket = buildSide(leftAdvancers, 'L');
  const rightBracket = buildSide(rightAdvancers, 'R');

  const createdFixtures: { label: string; teamAName: string; teamBName: string; fixtureId: string }[] = [];
  let orderIndex = 0;
  for (const slot of leftBracket.concat(rightBracket)) {
    if (slot.type !== 'MATCH' || !slot.team_a || !slot.team_b) continue;
    const { fixture } = await createKnockoutFixtureWithSeries(db, {
      tournamentId,
      roundCode: AVOID_CITY_ROUNDS.ROUND_OF_12,
      teamAId: slot.team_a.team_id,
      teamBId: slot.team_b.team_id,
      format: 'BO2', // 12 Besar: BO2 Agregat 2x6 menit + Golden Goal 5 menit
      orderIndex: orderIndex++,
    });
    slot.fixture_id = fixture.id;
    createdFixtures.push({
      label: slot.label,
      teamAName: slot.team_a.team_name,
      teamBName: slot.team_b.team_name,
      fixtureId: fixture.id,
    });
  }

  const result12: AvoidCityRound12Draw = {
    kind: 'AVOID_CITY_12_BESAR',
    left_bracket: leftBracket,
    right_bracket: rightBracket,
    total_teams: leftAdvancers.length + rightAdvancers.length,
  };
  const metaId = await insertAvoidCityMetaRow(
    db,
    tournamentId,
    AVOID_CITY_META_ALGORITHMS.BESAR_12,
    result12
  );
  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_12_BESAR_CREATED',
    metaId,
    { fixtures: createdFixtures.length, left_advancers: leftAdvancers.length, right_advancers: rightAdvancers.length },
    'Babak 12 Besar dibentuk dari pemenang 24 Besar (Bagan Kiri & Kanan)'
  );

  return { createdFixtures };
}

async function createMiniGroups(
  db: Client,
  tournamentId: string,
  leftAdvancers: AvoidCitySlotTeam[],
  rightAdvancers: AvoidCitySlotTeam[]
): Promise<{ groupCode: string; teams: string[] }[]> {
  // Clean distribution: the 3 Left Bracket winners form Grup X and the 3 Right
  // Bracket winners form Grup Y (RULESBOOK §4.B) — this guarantees the
  // cross-bracket semifinals SF1/SF2 pair opposite-bracket teams.
  const miniDraw: AvoidCityMiniGroupDraw = {
    kind: 'AVOID_CITY_MINI_GROUP',
    group_x: leftAdvancers,
    group_y: rightAdvancers,
    left_source: leftAdvancers,
    right_source: rightAdvancers,
  };

  const metaId = await insertAvoidCityMetaRow(
    db,
    tournamentId,
    AVOID_CITY_META_ALGORITHMS.MINI_GROUP,
    miniDraw
  );

  // Create the actual groups + members (linked to the metadata draw row).
  const groupCodes: { groupCode: string; teams: string[] }[] = [];
  const sides: { code: 'X' | 'Y'; teams: AvoidCitySlotTeam[] }[] = [
    { code: 'X', teams: leftAdvancers },
    { code: 'Y', teams: rightAdvancers },
  ];
  for (let i = 0; i < sides.length; i++) {
    const side = sides[i]!;
    const groupId = randomUUID();
    await db.execute({
      sql: 'INSERT INTO groups (id, draw_id, group_code, display_order) VALUES (?, ?, ?, ?)',
      args: [groupId, metaId, side.code, i + 1],
    });
    for (let p = 0; p < side.teams.length; p++) {
      const team = side.teams[p]!;
      await db.execute({
        sql: 'INSERT INTO group_members (group_id, team_id, draw_position) VALUES (?, ?, ?)',
        args: [groupId, team.team_id, p + 1],
      });
    }
    groupCodes.push({ groupCode: side.code, teams: side.teams.map((t) => t.team_name) });
  }

  // Round-robin BO2 Aggregate fixtures (2x6m + Golden Goal 5m on tied aggregate;
  // winner 3 pts, loser 0 pts, no draws) — reuses group generator with BO2 series.
  await generateGroupStageFixtures(db, tournamentId, { seriesFormat: 'BO2' });

  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_MINI_GROUP_CREATED',
    metaId,
    groupCodes,
    'Babak 6 Besar: Grup X (pemenang Bagan Kiri) & Grup Y (pemenang Bagan Kanan), round-robin BO2 Agregat'
  );

  return groupCodes;
}

// =============================================================================
// Semifinalists & final stage
// =============================================================================

export interface AvoidCitySemifinalist {
  team_id: UUID;
  team_name: string;
  group_code: string;
  group_rank: 1 | 2;
}

/**
 * Derives the four semifinalists from the final mini-group standings using the
 * exact RULESBOOK.md §4.B tie-breaker chain. An unresolved identical 3-way tie
 * (Segitiga Seri Identik) at the qualifying cut throws with the instruction to
 * hold the Golden Goal (3-minute) deciding match and record the final order
 * via the !gg command — unless the organizer already resolved it.
 */
export async function deriveAvoidCitySemifinalists(
  db: Client,
  tournamentId: string
): Promise<AvoidCitySemifinalist[]> {
  const miniMeta = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP);
  if (!miniMeta) {
    throw new Error('Mini-Grup 6 Besar belum dibentuk.');
  }
  const miniDraw = JSON.parse(miniMeta.result_json) as AvoidCityMiniGroupDraw;

  const groupsRes = await db.execute({
    sql: `
      SELECT g.id, g.group_code
      FROM groups g
      JOIN group_draws gd ON g.draw_id = gd.id
      WHERE gd.tournament_id = ? AND gd.algorithm = ?
      ORDER BY g.display_order ASC
    `,
    args: [tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP],
  });
  if (groupsRes.rows.length === 0) {
    throw new Error('Grup X / Y tidak ditemukan untuk turnamen ini.');
  }

  const semifinalists: AvoidCitySemifinalist[] = [];

  for (const gRow of groupsRes.rows) {
    const groupId = String((gRow as Record<string, unknown>).id);
    const groupCode = String((gRow as Record<string, unknown>).group_code);

    const standings = await recalculateAndPersistGroupStandings(db, tournamentId, groupId);
    if (standings.length < 2) {
      throw new Error(`Klasemen grup ${groupCode} belum lengkap untuk menentukan semifinalis.`);
    }

    const first = standings[0]!;
    const second = standings[1]!;
    const third = standings[2];

    // Identical tie at 1st/2nd OR at the 2nd/3rd qualifying cut: try the
    // persisted Golden Goal resolution first; otherwise demand the deciding
    // match (RULESBOOK §4.B) instead of alphabetical fallback.
    const sameStats = (a: StandingWithTeamName, b: StandingWithTeamName) =>
      a.points === b.points &&
      a.goal_difference === b.goal_difference &&
      a.goals_for === b.goals_for &&
      a.head_to_head_points === b.head_to_head_points;

    const tieAtCut =
      first.three_way_identical_tie === true ||
      second.three_way_identical_tie === true ||
      sameStats(first, second) ||
      (third ? sameStats(second, third) : false);

    if (tieAtCut) {
      const resolution =
        miniDraw.tiebreak_resolutions?.[groupCode] ??
        (miniDraw.tiebreak_resolution?.group_code === groupCode ? miniDraw.tiebreak_resolution : undefined);
      if (resolution) {
        const resolvedOrder = resolution.ordered_team_ids
          .map((id) => standings.find((s) => s.team_id === id))
          .filter((s): s is StandingWithTeamName => Boolean(s));
        if (resolvedOrder.length >= 2) {
          semifinalists.push({
            team_id: resolvedOrder[0]!.team_id,
            team_name: resolvedOrder[0]!.team_name,
            group_code: groupCode,
            group_rank: 1,
          });
          semifinalists.push({
            team_id: resolvedOrder[1]!.team_id,
            team_name: resolvedOrder[1]!.team_name,
            group_code: groupCode,
            group_rank: 2,
          });
          continue;
        }
      }
      const tieSubject = third && sameStats(second, third) && !sameStats(first, second)
        ? 'Peringkat 2 dan 3'
        : third && sameStats(first, second) && sameStats(second, third)
          ? 'Ketiga tim'
          : 'Peringkat 1 dan 2';
      throw new Error(
        `${tieSubject} di Grup ${groupCode} seri identik (poin, selisih gol, gol dicetak, head-to-head). ` +
          `Sesuai RULESBOOK §4.B wajib dilaksanakan *1 Match Penentuan Golden Goal (3 Menit)*, ` +
          `lalu Panitia mencatat urutan finalnya via *!gg ${groupCode} <Tim1>, <Tim2>, <Tim3>*.`
      );
    }

    semifinalists.push({ team_id: first.team_id, team_name: first.team_name, group_code: groupCode, group_rank: 1 });
    semifinalists.push({ team_id: second.team_id, team_name: second.team_name, group_code: groupCode, group_rank: 2 });
  }

  return semifinalists;
}

async function createSemiFinals(
  db: Client,
  tournamentId: string,
  semifinalists: AvoidCitySemifinalist[]
): Promise<{ label: string; teamAName: string; teamBName: string; fixtureId: string }[]> {
  const xChampion = semifinalists.find((s) => s.group_code === 'X' && s.group_rank === 1);
  const xRunnerUp = semifinalists.find((s) => s.group_code === 'X' && s.group_rank === 2);
  const yChampion = semifinalists.find((s) => s.group_code === 'Y' && s.group_rank === 1);
  const yRunnerUp = semifinalists.find((s) => s.group_code === 'Y' && s.group_rank === 2);

  if (!xChampion || !xRunnerUp || !yChampion || !yRunnerUp) {
    throw new Error('Semifinalis tidak lengkap (butuh Juara & Runner-up Grup X dan Y).');
  }

  // Cross-bracket semifinals (RULESBOOK §4.C). team_a = left side = Host Room
  // per the broadcast template (SF1: Juara Grup X (Host) vs Runner-up Grup Y).
  const sf1 = await createKnockoutFixtureWithSeries(db, {
    tournamentId,
    roundCode: AVOID_CITY_ROUNDS.SEMI_FINAL,
    teamAId: xChampion.team_id,
    teamBId: yRunnerUp.team_id,
    format: 'BO3',
    orderIndex: 0,
  });
  const sf2 = await createKnockoutFixtureWithSeries(db, {
    tournamentId,
    roundCode: AVOID_CITY_ROUNDS.SEMI_FINAL,
    teamAId: yChampion.team_id,
    teamBId: xRunnerUp.team_id,
    format: 'BO3',
    orderIndex: 1,
  });

  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_SEMI_FINAL_CREATED',
    tournamentId,
    {
      sf1: `${xChampion.team_name} (Juara X, Host) vs ${yRunnerUp.team_name} (Runner-up Y)`,
      sf2: `${yChampion.team_name} (Juara Y, Host) vs ${xRunnerUp.team_name} (Runner-up X)`,
      fixtures: [sf1.fixture.id, sf2.fixture.id],
    },
    'Semifinal silang BO3 dibentuk dari 2 besar Mini-Grup X & Y'
  );

  return [
    { label: 'SF1', teamAName: xChampion.team_name, teamBName: yRunnerUp.team_name, fixtureId: sf1.fixture.id },
    { label: 'SF2', teamAName: yChampion.team_name, teamBName: xRunnerUp.team_name, fixtureId: sf2.fixture.id },
  ];
}

async function createFinalStage(
  db: Client,
  tournamentId: string,
  sf1: RoundFixtureRow,
  sf2: RoundFixtureRow
): Promise<{ label: string; teamAName: string; teamBName: string; fixtureId: string }[]> {
  const loserOf = (row: RoundFixtureRow): { id: string; name: string } => {
    if (!row.winner_team_id) {
      throw new Error(
        'Series semifinal tanpa pemenang (kalah ganda) tidak dapat melanjutkan ke final. Selesaikan dulu via rematch/keputusan panitia.'
      );
    }
    return row.winner_team_id === row.team_a_id
      ? { id: row.team_b_id, name: row.team_b_name }
      : { id: row.team_a_id, name: row.team_a_name };
  };
  const winnerOf = (row: RoundFixtureRow): { id: string; name: string } => {
    if (!row.winner_team_id) {
      throw new Error('Series semifinal tanpa pemenang tidak dapat melanjutkan ke Grand Final.');
    }
    return row.winner_team_id === row.team_a_id
      ? { id: row.team_a_id, name: row.team_a_name }
      : { id: row.team_b_id, name: row.team_b_name };
  };

  const sf1Loser = loserOf(sf1);
  const sf2Loser = loserOf(sf2);
  const sf1Winner = winnerOf(sf1);
  const sf2Winner = winnerOf(sf2);

  // 3rd Place: Loser SF1 vs Loser SF2; Grand Final: Winner SF1 vs Winner SF2.
  // Room dibuat oleh Host/Streamer panitia (RULESBOOK §5.1) — host_team_id stays
  // unassigned; left side remains the schedule position only.
  const third = await createKnockoutFixtureWithSeries(db, {
    tournamentId,
    roundCode: AVOID_CITY_ROUNDS.THIRD_PLACE,
    teamAId: sf1Loser.id,
    teamBId: sf2Loser.id,
    format: 'BO3',
    orderIndex: 0,
  });
  const grandFinal = await createKnockoutFixtureWithSeries(db, {
    tournamentId,
    roundCode: AVOID_CITY_ROUNDS.FINAL,
    teamAId: sf1Winner.id,
    teamBId: sf2Winner.id,
    format: 'BO3',
    orderIndex: 1,
  });

  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_FINAL_STAGE_CREATED',
    tournamentId,
    {
      third_place: `${sf1Loser.name} vs ${sf2Loser.name}`,
      grand_final: `${sf1Winner.name} vs ${sf2Winner.name}`,
      fixtures: [third.fixture.id, grandFinal.fixture.id],
    },
    'Perebutan Juara 3 & Grand Final BO3 dibentuk dari hasil semifinal'
  );

  return [
    { label: '3RD', teamAName: sf1Loser.name, teamBName: sf2Loser.name, fixtureId: third.fixture.id },
    { label: 'FINAL', teamAName: sf1Winner.name, teamBName: sf2Winner.name, fixtureId: grandFinal.fixture.id },
  ];
}

// =============================================================================
// Golden Goal 3-way tie resolution (!gg)
// =============================================================================

/**
 * Records the organizer's final ordering of a mini-group after the Golden Goal
 * (3-minute) deciding match (RULESBOOK.md §4.B). Persisted into the
 * MINI_GROUP metadata row's result_json (tiebreak_resolution) plus an audit
 * event, so deriveAvoidCitySemifinalists can proceed deterministically.
 */
export async function resolveMiniGroupTie(
  db: Client,
  tournamentId: string,
  groupCode: string,
  orderedTeamIds: UUID[],
  resolvedBy: string
): Promise<{ success: boolean; message: string }> {
  const normalizedGroup = groupCode.trim().toUpperCase();
  if (normalizedGroup !== 'X' && normalizedGroup !== 'Y') {
    return { success: false, message: 'Grup tidak valid — pilih *X* atau *Y* (contoh: !gg X TimA, TimB, TimC).' };
  }
  if (orderedTeamIds.length !== 3) {
    return {
      success: false,
      message: 'Sebutkan tepat 3 tim dalam urutan final setelah Golden Goal (contoh: !gg X TimA, TimB, TimC).',
    };
  }

  const miniMeta = await getAvoidCityMetaRow(db, tournamentId, AVOID_CITY_META_ALGORITHMS.MINI_GROUP);
  if (!miniMeta) {
    return { success: false, message: 'Mini-Grup 6 Besar belum dibentuk — tidak ada seri yang perlu diselesaikan.' };
  }
  const miniDraw = JSON.parse(miniMeta.result_json) as AvoidCityMiniGroupDraw;

  // Validate that the submitted teams belong to the group.
  const groupTeams = normalizedGroup === 'X' ? miniDraw.group_x : miniDraw.group_y;
  const groupTeamIds = new Set(groupTeams.map((t) => t.team_id));
  const uniqueIds = new Set(orderedTeamIds);
  if (uniqueIds.size !== 3 || orderedTeamIds.some((id) => !groupTeamIds.has(id))) {
    return {
      success: false,
      message: `Tim yang disebutkan tidak sesuai dengan anggota Grup ${normalizedGroup}. Pastikan menuliskan ketiga nama tim yang benar.`,
    };
  }

  const resolution: AvoidCityTiebreakResolution = {
    group_code: normalizedGroup,
    ordered_team_ids: orderedTeamIds,
    resolved_by: resolvedBy,
    resolved_at: new Date().toISOString(),
  };
  miniDraw.tiebreak_resolution = resolution;
  miniDraw.tiebreak_resolutions = {
    ...(miniDraw.tiebreak_resolutions ?? {}),
    [normalizedGroup]: resolution,
  };

  await db.execute({
    sql: 'UPDATE group_draws SET result_json = ? WHERE id = ?',
    args: [JSON.stringify(miniDraw), miniMeta.id],
  });
  await logAuditEvent(
    db,
    tournamentId,
    'AVOID_CITY_GG_RANK_RESOLVED',
    miniMeta.id,
    miniDraw.tiebreak_resolution,
    `Hasil Golden Goal 3 menit Grup ${normalizedGroup} dicatat panitia`,
    resolvedBy
  );

  return {
    success: true,
    message: `Hasil Golden Goal Grup ${normalizedGroup} tercatat. Kualifikasi semifinal kini dapat diproses.`,
  };
}

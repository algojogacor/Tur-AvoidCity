/**
 * Flash Peak TMS - Avoid City Tournament S1 Bracket PNG Generator & Publisher
 *
 * Reads the official Avoid City tournament state strictly from SQLite tables
 * (tournaments, teams, group_draws, groups, group_members, fixtures, series,
 * games, standings), builds deterministic render JSON, invokes the Pillow
 * renderer script in an isolated Python child process, and publishes PNG
 * bracket updates to WhatsApp with state-hash deduplication and non-blocking
 * error handling.
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from '@libsql/client';
import type { WhatsAppSender } from '../whatsapp/sender.js';
import type { UUID } from '../shared/types/index.js';
import {
  AVOID_CITY_META_ALGORITHMS,
  AVOID_CITY_ROUNDS,
  resolveFormatFromConfigJson,
  type AvoidCityBracketDraw,
  type AvoidCityMatchSlot,
  type AvoidCityMiniGroupDraw,
  type AvoidCityRound12Draw,
  type AvoidCitySlotTeam,
} from './avoid-city.js';
import { recalculateAndPersistGroupStandings, type StandingWithTeamName } from './standings.js';

// =============================================================================
// Logo Mapping (Authoritative Spec Table)
// =============================================================================

/**
 * Exact team-name -> logo filename mapping under `tournament-ops/peserta/logos/`.
 * Note: TQLA VAPE uses `15_tqla_vape.jpg` despite holding final slot 17.
 */
export const AVOID_CITY_LOGO_BY_TEAM_NAME: Record<string, string> = {
  'REVENGER BUTTERFLY': '01_rvg_alliance.jpg',
  'HELIX x TEIL ECLIPSE': '02_helix_eclipse.png',
  'HELIX x TEIL MOONBREAKER': '03_helix_moonbreaker.png',
  'THE CHOSEN ONE': '04_the_chosen_one.jpg',
  'NOX APEX': '05_nox_apex.jpg',
  'NOX ABYSS': '06_nox_abyss.jpg',
  'EVROSHEIM': '07_evrosheim.jpg',
  'LEVELING VERSATILITY NIGHTMARE': '08_lv_nightmare.jpg',
  'LEVELING VERSATILITY RISING': '09_lv_rising.jpg',
  'ASTRA LUMINA': '10_astra_lumina.jpg',
  'ASTRA LUMINA NOVA': '11_astra_lumina_nova.jpg',
  'THE APOSTLES': '12_the_apostles.jpg',
  "THE BROTHER'S CONQUEROR": '13_brothers_conqueror.jpg',
  'PANGERAN HITAM': '14_pangeran_hitam.jpg',
  '7SB INFERNO': '15_7sb_inferno.jpg',
  '7SB VENOM': '16_7sb_venom.jpg',
  'TQLA VAPE': '15_tqla_vape.jpg',
};

const NORMALIZED_LOGO_LOOKUP = new Map<string, string>(
  Object.entries(AVOID_CITY_LOGO_BY_TEAM_NAME).map(([name, file]) => [
    normalizeTeamLookupKey(name),
    file,
  ])
);

function normalizeTeamLookupKey(teamName: string): string {
  return teamName.trim().replace(/\s+/g, ' ').toUpperCase();
}

const MODULE_PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);

export function resolveAvoidCityProjectRoot(preferredRoot?: string): string {
  const candidates = [preferredRoot, process.cwd(), MODULE_PROJECT_ROOT].filter(
    (c): c is string => Boolean(c && c.trim().length > 0)
  );
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'scripts', 'render_avoid_city_bracket.py'))) {
      return candidate;
    }
  }
  return preferredRoot || process.cwd();
}

export function resolveAvoidCityLogoPath(teamName: string, rootDir?: string): string | null {
  const filename = NORMALIZED_LOGO_LOOKUP.get(normalizeTeamLookupKey(teamName));
  if (!filename) return null;

  const projectRoot = resolveAvoidCityProjectRoot(rootDir);
  const logoPath = path.join(projectRoot, 'tournament-ops', 'peserta', 'logos', filename);
  return existsSync(logoPath) ? logoPath : null;
}

// =============================================================================
// Render Payload Types
// =============================================================================

export interface BracketTeamRef {
  team_id: UUID;
  team_name: string;
  team_code: string | null;
  logo_path: string | null;
}

export interface BracketCardPayload {
  title: string;
  type: 'MATCH' | 'BYE' | 'EMPTY';
  badge?: string;
  status: string;
  is_walkover: boolean;
  winner_side: 'A' | 'B' | null;
  host_side: 'A' | 'B' | null;
  team_a: BracketTeamRef | null;
  team_b: BracketTeamRef | null;
  advancing_team?: BracketTeamRef | null;
  score_a: number | null;
  score_b: number | null;
  placeholder_a?: string;
  placeholder_b?: string;
}

export interface MiniGroupRowPayload {
  team_id: UUID;
  team_name: string;
  team_code: string | null;
  logo_path: string | null;
  points: number;
  goal_difference: number;
  three_way_tie?: boolean;
}

export interface MiniGroupPayload {
  group_code: 'X' | 'Y';
  title?: string;
  is_final: boolean;
  placeholder?: string;
  rows: MiniGroupRowPayload[];
}

export interface AvoidCityBracketRenderData {
  tournament_id: UUID;
  tournament_name: string;
  total_teams: number;
  prelim_matches: number;
  byes: number;
  left_outer: BracketCardPayload[];
  right_outer: BracketCardPayload[];
  left_12: BracketCardPayload[];
  right_12: BracketCardPayload[];
  mini_group_x: MiniGroupPayload;
  mini_group_y: MiniGroupPayload;
  semifinal_1: BracketCardPayload;
  semifinal_2: BracketCardPayload;
  grand_final: BracketCardPayload;
  third_place: BracketCardPayload;
  champion: BracketTeamRef | null;
  phase_label: string;
  footer_title: string;
  footer_subtitle: string;
  footer_meta: string;
}

export interface BuildAvoidCityBracketResult {
  renderData: AvoidCityBracketRenderData;
  stateHash: string;
  caption: string;
}

// =============================================================================
// DB State Extraction & Hash Computation
// =============================================================================

interface TeamInfoRow {
  id: UUID;
  team_name: string;
  team_code: string | null;
  registration_status: string;
}

interface KoFixtureInfoRow {
  fixture_id: UUID;
  round_code: string;
  team_a_id: UUID;
  team_b_id: UUID;
  left_side_team_id: UUID;
  host_team_id: UUID | null;
  status: string;
  series_format: string | null;
  series_status: string | null;
  winner_team_id: UUID | null;
  team_a_game_wins: number;
  team_b_game_wins: number;
  last_game_score_a: number | null;
  last_game_score_b: number | null;
  played_games_count: number;
}

interface DrawMetaRow {
  id: UUID;
  algorithm: string;
  result_json: string;
}

export type BracketPublishTrigger =
  | 'DRAW_24'
  | 'RESULT_UPDATE'
  | 'WALKOVER'
  | 'PHASE_ADVANCE'
  | 'TIEBREAK'
  | 'MANUAL_COMMAND'
  | 'UNKNOWN';

export function computeAvoidCityStateHash(renderData: AvoidCityBracketRenderData): string {
  // Normalize logo_path to basename so cross-host or test path prefixes do not
  // produce spurious hash mismatches for identical tournament state.
  const sanitizeTeam = (team: BracketTeamRef | null | undefined) =>
    team
      ? {
          team_id: team.team_id,
          team_name: team.team_name,
          team_code: team.team_code,
          logo_file: team.logo_path ? path.basename(team.logo_path) : null,
        }
      : null;

  const sanitizeCard = (card: BracketCardPayload) => ({
    title: card.title,
    type: card.type,
    badge: card.badge ?? null,
    status: card.status,
    is_walkover: card.is_walkover,
    winner_side: card.winner_side,
    host_side: card.host_side,
    team_a: sanitizeTeam(card.team_a),
    team_b: sanitizeTeam(card.team_b),
    advancing_team: sanitizeTeam(card.advancing_team),
    score_a: card.score_a,
    score_b: card.score_b,
    placeholder_a: card.placeholder_a ?? null,
    placeholder_b: card.placeholder_b ?? null,
  });

  const sanitizeMiniGroup = (g: MiniGroupPayload) => ({
    group_code: g.group_code,
    is_final: g.is_final,
    rows: g.rows.map((r) => ({
      team_id: r.team_id,
      team_name: r.team_name,
      points: r.points,
      goal_difference: r.goal_difference,
      three_way_tie: Boolean(r.three_way_tie),
    })),
  });

  const canonical = {
    tournament_id: renderData.tournament_id,
    tournament_name: renderData.tournament_name,
    total_teams: renderData.total_teams,
    prelim_matches: renderData.prelim_matches,
    byes: renderData.byes,
    left_outer: renderData.left_outer.map(sanitizeCard),
    right_outer: renderData.right_outer.map(sanitizeCard),
    left_12: renderData.left_12.map(sanitizeCard),
    right_12: renderData.right_12.map(sanitizeCard),
    mini_group_x: sanitizeMiniGroup(renderData.mini_group_x),
    mini_group_y: sanitizeMiniGroup(renderData.mini_group_y),
    semifinal_1: sanitizeCard(renderData.semifinal_1),
    semifinal_2: sanitizeCard(renderData.semifinal_2),
    grand_final: sanitizeCard(renderData.grand_final),
    third_place: sanitizeCard(renderData.third_place),
    champion: sanitizeTeam(renderData.champion),
    phase_label: renderData.phase_label,
    footer_meta: renderData.footer_meta,
  };

  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function buildAvoidCityBracketCaption(
  renderData: AvoidCityBracketRenderData,
  trigger: BracketPublishTrigger = 'UNKNOWN'
): string {
  if (renderData.champion) {
    return (
      `👑 *BRACKET FINAL ${renderData.tournament_name}*\n` +
      `🏆 Juara 1: *${renderData.champion.team_name}*\n` +
      `📌 ${renderData.footer_meta}\n` +
      `Ketik *!bracket* kapan saja untuk melihat bagan resmi terbaru.`
    );
  }

  if (trigger === 'DRAW_24') {
    return (
      `🏆 *Bracket Resmi ${renderData.tournament_name}*\n` +
      `Hasil drawing ${renderData.total_teams} tim (${renderData.prelim_matches} match pendahuluan • ${renderData.byes} BYE).\n` +
      `Ketik *!bracket* kapan saja untuk melihat gambar bracket terbaru.`
    );
  }

  if (trigger === 'MANUAL_COMMAND') {
    return (
      `🖼️ *Bracket Terbaru ${renderData.tournament_name}*\n` +
      `📌 ${renderData.phase_label}\n` +
      `ℹ️ ${renderData.footer_meta}`
    );
  }

  return (
    `🖼️ *Update Bracket ${renderData.tournament_name}*\n` +
    `📌 ${renderData.phase_label}\n` +
    `Ketik *!bracket* kapan saja untuk melihat bagan terbaru.`
  );
}

export async function buildAvoidCityBracketRenderData(
  db: Client,
  tournamentId: string,
  options: { rootDir?: string; trigger?: BracketPublishTrigger } = {}
): Promise<BuildAvoidCityBracketResult | null> {
  const tRes = await db.execute({
    sql: 'SELECT id, name, status, config_json FROM tournaments WHERE id = ?',
    args: [tournamentId],
  });
  if (tRes.rows.length === 0) return null;

  const tRow = tRes.rows[0] as Record<string, unknown>;
  const tournamentName = String(tRow.name ?? 'AVOID CITY TOURNAMENT S1');
  if (resolveFormatFromConfigJson(String(tRow.config_json ?? '')) !== 'AVOID_CITY') {
    return null;
  }

  const drawsRes = await db.execute({
    sql: `SELECT id, algorithm, result_json
          FROM group_draws
          WHERE tournament_id = ?
            AND algorithm IN (?, ?, ?)
          ORDER BY created_at DESC`,
    args: [
      tournamentId,
      AVOID_CITY_META_ALGORITHMS.BESAR_24,
      AVOID_CITY_META_ALGORITHMS.BESAR_12,
      AVOID_CITY_META_ALGORITHMS.MINI_GROUP,
    ],
  });

  const metaByAlg = new Map<string, DrawMetaRow>();
  for (const r of drawsRes.rows) {
    const row = r as Record<string, unknown>;
    const alg = String(row.algorithm);
    if (!metaByAlg.has(alg)) {
      metaByAlg.set(alg, {
        id: String(row.id),
        algorithm: alg,
        result_json: String(row.result_json ?? 'null'),
      });
    }
  }

  const meta24 = metaByAlg.get(AVOID_CITY_META_ALGORITHMS.BESAR_24);
  if (!meta24) {
    // Drawing has not been performed yet.
    return null;
  }
  const draw24 = JSON.parse(meta24.result_json) as AvoidCityBracketDraw;
  const meta12 = metaByAlg.get(AVOID_CITY_META_ALGORITHMS.BESAR_12);
  const draw12 = meta12 ? (JSON.parse(meta12.result_json) as AvoidCityRound12Draw) : null;
  const metaMini = metaByAlg.get(AVOID_CITY_META_ALGORITHMS.MINI_GROUP);
  const drawMini = metaMini ? (JSON.parse(metaMini.result_json) as AvoidCityMiniGroupDraw) : null;

  // Load teams
  const teamsRes = await db.execute({
    sql: `SELECT id, team_name, team_code, registration_status
          FROM teams
          WHERE tournament_id = ?`,
    args: [tournamentId],
  });
  const teamsById = new Map<string, TeamInfoRow>();
  for (const r of teamsRes.rows) {
    const row = r as Record<string, unknown>;
    teamsById.set(String(row.id), {
      id: String(row.id),
      team_name: String(row.team_name),
      team_code: row.team_code ? String(row.team_code) : null,
      registration_status: String(row.registration_status),
    });
  }

  const rootDir = resolveAvoidCityProjectRoot(options.rootDir);

  const toTeamRef = (
    teamId: string | null | undefined,
    fallbackName?: string | null
  ): BracketTeamRef | null => {
    if (!teamId && !fallbackName) return null;
    const info = teamId ? teamsById.get(teamId) : undefined;
    const displayName = info?.team_name ?? fallbackName ?? '-';
    return {
      team_id: teamId ?? info?.id ?? '',
      team_name: displayName,
      team_code: info?.team_code ?? null,
      logo_path: resolveAvoidCityLogoPath(displayName, rootDir),
    };
  };

  const toSlotTeamRef = (slotTeam: AvoidCitySlotTeam | null | undefined): BracketTeamRef | null => {
    if (!slotTeam) return null;
    return toTeamRef(slotTeam.team_id, slotTeam.team_name);
  };

  // Load all knockout fixtures + series + latest locked game score
  const koRes = await db.execute({
    sql: `
      SELECT f.id AS fixture_id, f.round_code, f.team_a_id, f.team_b_id,
             f.left_side_team_id, f.host_team_id, f.status,
             s.format AS series_format, s.status AS series_status,
             s.winner_team_id, s.team_a_game_wins, s.team_b_game_wins,
             (
               SELECT g.team_a_score FROM games g
               WHERE g.fixture_id = f.id AND g.status IN ('COMPLETED', 'WALKOVER')
               ORDER BY g.game_number DESC LIMIT 1
             ) AS last_game_score_a,
             (
               SELECT g.team_b_score FROM games g
               WHERE g.fixture_id = f.id AND g.status IN ('COMPLETED', 'WALKOVER')
               ORDER BY g.game_number DESC LIMIT 1
             ) AS last_game_score_b,
             (
               SELECT COUNT(*) FROM games g
               WHERE g.fixture_id = f.id AND g.status = 'COMPLETED' AND g.is_walkover = 0
             ) AS played_games_count
      FROM fixtures f
      LEFT JOIN series s ON s.fixture_id = f.id
      WHERE f.tournament_id = ? AND f.stage = 'KNOCKOUT'
      ORDER BY f.created_at ASC, f.rowid ASC
    `,
    args: [tournamentId],
  });

  const fixtureById = new Map<string, KoFixtureInfoRow>();
  const fixturesByRound = new Map<string, KoFixtureInfoRow[]>();

  for (const r of koRes.rows) {
    const row = r as Record<string, unknown>;
    const f: KoFixtureInfoRow = {
      fixture_id: String(row.fixture_id),
      round_code: String(row.round_code ?? ''),
      team_a_id: String(row.team_a_id),
      team_b_id: String(row.team_b_id),
      left_side_team_id: String(row.left_side_team_id ?? row.team_a_id),
      host_team_id: row.host_team_id ? String(row.host_team_id) : null,
      status: String(row.status),
      series_format: row.series_format ? String(row.series_format) : null,
      series_status: row.series_status ? String(row.series_status) : null,
      winner_team_id: row.winner_team_id ? String(row.winner_team_id) : null,
      team_a_game_wins: Number(row.team_a_game_wins ?? 0),
      team_b_game_wins: Number(row.team_b_game_wins ?? 0),
      last_game_score_a: row.last_game_score_a !== null && row.last_game_score_a !== undefined
        ? Number(row.last_game_score_a)
        : null,
      last_game_score_b: row.last_game_score_b !== null && row.last_game_score_b !== undefined
        ? Number(row.last_game_score_b)
        : null,
      played_games_count: Number(row.played_games_count ?? 0),
    };
    fixtureById.set(f.fixture_id, f);
    const list = fixturesByRound.get(f.round_code) ?? [];
    list.push(f);
    fixturesByRound.set(f.round_code, list);
  }

  const resolveFixtureDisplay = (f: KoFixtureInfoRow) => {
    const isWalkover = f.status === 'WALKOVER';
    const isCompleted =
      f.status === 'COMPLETED' || f.status === 'WALKOVER' || f.series_status === 'COMPLETED';
    const winnerSide: 'A' | 'B' | null =
      f.winner_team_id === f.team_a_id
        ? 'A'
        : f.winner_team_id === f.team_b_id
          ? 'B'
          : null;
    const effectiveHost = f.host_team_id || f.left_side_team_id || f.team_a_id;
    const hostSide: 'A' | 'B' = effectiveHost === f.team_b_id ? 'B' : 'A';

    let scoreA: number | null = null;
    let scoreB: number | null = null;

    if (!isWalkover) {
      const isBo1 = f.series_format === 'BO1';
      if (isBo1) {
        if (isCompleted && f.last_game_score_a !== null && f.last_game_score_b !== null) {
          scoreA = f.last_game_score_a;
          scoreB = f.last_game_score_b;
        }
      } else {
        if (isCompleted || f.played_games_count > 0 || f.team_a_game_wins > 0 || f.team_b_game_wins > 0) {
          scoreA = f.team_a_game_wins;
          scoreB = f.team_b_game_wins;
        }
      }
    }

    return {
      isWalkover,
      isCompleted,
      winnerSide,
      hostSide,
      scoreA,
      scoreB,
      teamA: toTeamRef(f.team_a_id),
      teamB: toTeamRef(f.team_b_id),
      winnerTeam: f.winner_team_id ? toTeamRef(f.winner_team_id) : null,
      loserTeam:
        f.winner_team_id === f.team_a_id
          ? toTeamRef(f.team_b_id)
          : f.winner_team_id === f.team_b_id
            ? toTeamRef(f.team_a_id)
            : null,
    };
  };

  const buildMatchSlotCard = (
    slot: AvoidCityMatchSlot,
    roundSubtitle: string
  ): BracketCardPayload => {
    if (slot.type === 'BYE') {
      const adv = toSlotTeamRef(slot.advancing_team ?? slot.team_a);
      return {
        title: `${slot.label} • BYE`,
        type: 'BYE',
        badge: 'BYE',
        status: 'COMPLETED',
        is_walkover: false,
        winner_side: adv ? 'A' : null,
        host_side: null,
        team_a: adv,
        team_b: null,
        advancing_team: adv,
        score_a: null,
        score_b: null,
      };
    }

    if (slot.type === 'EMPTY') {
      return {
        title: slot.label,
        type: 'EMPTY',
        status: 'EMPTY',
        is_walkover: false,
        winner_side: null,
        host_side: null,
        team_a: null,
        team_b: null,
        score_a: null,
        score_b: null,
        placeholder_a: 'Kosong',
        placeholder_b: 'Kosong',
      };
    }

    const fixture = slot.fixture_id ? fixtureById.get(slot.fixture_id) : undefined;
    if (fixture) {
      const d = resolveFixtureDisplay(fixture);
      const isGgWin = d.isCompleted && !d.isWalkover && d.winnerSide !== null && d.scoreA !== null && d.scoreA === d.scoreB;
      return {
        title: `${slot.label} • ${roundSubtitle}`,
        type: 'MATCH',
        badge: d.isCompleted ? (isGgWin ? 'GG' : undefined) : 'BO2 AGREGAT',
        status: d.isCompleted ? 'COMPLETED' : fixture.status,
        is_walkover: d.isWalkover,
        winner_side: d.winnerSide,
        host_side: d.hostSide,
        team_a: d.teamA ?? toSlotTeamRef(slot.team_a),
        team_b: d.teamB ?? toSlotTeamRef(slot.team_b),
        score_a: d.scoreA,
        score_b: d.scoreB,
      };
    }

    const fallbackA = toSlotTeamRef(slot.team_a);
    const fallbackB = toSlotTeamRef(slot.team_b);
    return {
      title: `${slot.label} • ${roundSubtitle}`,
      type: 'MATCH',
      badge: 'BO2 AGREGAT',
      status: 'SCHEDULED',
      is_walkover: false,
      winner_side: null,
      host_side: fallbackA ? 'A' : null,
      team_a: fallbackA,
      team_b: fallbackB,
      score_a: null,
      score_b: null,
    };
  };

  // 1. Outer Pendahuluan / BYE columns
  const leftOuter = draw24.left_bracket.map((s) => buildMatchSlotCard(s, 'PENDAHULUAN BO2 AGREGAT'));
  const rightOuter = draw24.right_bracket.map((s) => buildMatchSlotCard(s, 'PENDAHULUAN BO2 AGREGAT'));

  const slotAdvancer = (slot: AvoidCityMatchSlot | undefined): BracketTeamRef | null => {
    if (!slot) return null;
    if (slot.type === 'BYE') {
      return toSlotTeamRef(slot.advancing_team ?? slot.team_a);
    }
    if (slot.type === 'MATCH' && slot.fixture_id) {
      const f = fixtureById.get(slot.fixture_id);
      if (f?.winner_team_id) {
        return toTeamRef(f.winner_team_id);
      }
    }
    return null;
  };

  // 2. Round of 12 columns (persisted draw12 or deterministic preview from 24 Besar pairs)
  const buildRound12Preview = (
    outerSlots: AvoidCityMatchSlot[],
    sidePrefix: 'L' | 'R'
  ): BracketCardPayload[] => {
    const cards: BracketCardPayload[] = [];
    for (let i = 0; i < 3; i++) {
      const sTop = outerSlots[i * 2];
      const sBot = outerSlots[i * 2 + 1];
      const teamA = slotAdvancer(sTop);
      const teamB = slotAdvancer(sBot);
      cards.push({
        title: `M12-${sidePrefix}${i + 1} • 12 BESAR BO2 AGREGAT`,
        type: 'MATCH',
        badge: teamA && teamB ? 'BO2 AGREGAT' : 'MENUNGGU',
        status: 'PENDING',
        is_walkover: false,
        winner_side: null,
        host_side: teamA ? 'A' : null,
        team_a: teamA,
        team_b: teamB,
        score_a: null,
        score_b: null,
        placeholder_a: sTop ? `Pemenang ${sTop.label}` : 'Menunggu pemenang',
        placeholder_b: sBot ? `Pemenang ${sBot.label}` : 'Menunggu pemenang',
      });
    }
    return cards;
  };

  const left12 = draw12
    ? draw12.left_bracket.map((s) => buildMatchSlotCard(s, '12 BESAR BO2 AGREGAT'))
    : buildRound12Preview(draw24.left_bracket, 'L');

  const right12 = draw12
    ? draw12.right_bracket.map((s) => buildMatchSlotCard(s, '12 BESAR BO2 AGREGAT'))
    : buildRound12Preview(draw24.right_bracket, 'R');

  // Ensure 3 cards visually on each 12-Besar column if a double-loss reduced official slots
  while (left12.length < 3) {
    left12.push({
      title: `M12-L${left12.length + 1} • 12 BESAR`,
      type: 'EMPTY',
      status: 'EMPTY',
      is_walkover: false,
      winner_side: null,
      host_side: null,
      team_a: null,
      team_b: null,
      score_a: null,
      score_b: null,
      placeholder_a: 'Slot kosong',
      placeholder_b: 'Slot kosong',
    });
  }
  while (right12.length < 3) {
    right12.push({
      title: `M12-R${right12.length + 1} • 12 BESAR`,
      type: 'EMPTY',
      status: 'EMPTY',
      is_walkover: false,
      winner_side: null,
      host_side: null,
      team_a: null,
      team_b: null,
      score_a: null,
      score_b: null,
      placeholder_a: 'Slot kosong',
      placeholder_b: 'Slot kosong',
    });
  }

  // 3. Mini-Grup X & Y
  const buildMiniGroupPayload = async (
    code: 'X' | 'Y',
    source12: BracketCardPayload[]
  ): Promise<MiniGroupPayload> => {
    if (!metaMini || !drawMini) {
      const previewRows: MiniGroupRowPayload[] = [];
      for (const card of source12) {
        let winner: BracketTeamRef | null = null;
        if (card.type === 'BYE') {
          winner = card.advancing_team ?? card.team_a;
        } else if (card.winner_side === 'A') {
          winner = card.team_a;
        } else if (card.winner_side === 'B') {
          winner = card.team_b;
        }
        if (winner) {
          previewRows.push({
            team_id: winner.team_id,
            team_name: winner.team_name,
            team_code: winner.team_code,
            logo_path: winner.logo_path,
            points: 0,
            goal_difference: 0,
          });
        }
      }
      return {
        group_code: code,
        title: `MINI-GRUP ${code} • BO2 AGREGAT`,
        is_final: false,
        placeholder: `Pemenang 12 Besar`,
        rows: previewRows,
      };
    }

    const grpRes = await db.execute({
      sql: 'SELECT id FROM groups WHERE draw_id = ? AND group_code = ? LIMIT 1',
      args: [metaMini.id, code],
    });
    if (grpRes.rows.length === 0) {
      return { group_code: code, title: `MINI-GRUP ${code} • BO2 AGREGAT`, is_final: false, rows: [] };
    }
    const groupId = String((grpRes.rows[0] as Record<string, unknown>).id);

    const standings: StandingWithTeamName[] = await recalculateAndPersistGroupStandings(
      db,
      tournamentId,
      groupId
    );

    const fixStatusRes = await db.execute({
      sql: `
        SELECT COUNT(*) AS total_cnt,
               SUM(CASE WHEN status NOT IN ('COMPLETED', 'WALKOVER', 'CANCELLED') THEN 1 ELSE 0 END) AS pending_cnt
        FROM fixtures
        WHERE tournament_id = ? AND group_id = ?
      `,
      args: [tournamentId, groupId],
    });
    const stRow = fixStatusRes.rows[0] as Record<string, unknown> | undefined;
    const totalGroupFixtures = Number(stRow?.total_cnt ?? 0);
    const pendingGroupFixtures = Number(stRow?.pending_cnt ?? 0);
    const allGroupFixturesCompleted = totalGroupFixtures > 0 && pendingGroupFixtures === 0;

    // Check organizer Golden Goal tiebreak resolution
    const resolution =
      drawMini.tiebreak_resolutions?.[code] ??
      (drawMini.tiebreak_resolution?.group_code === code
        ? drawMini.tiebreak_resolution
        : undefined);

    let ordered = [...standings];
    if (resolution && Array.isArray(resolution.ordered_team_ids)) {
      const orderIndex = new Map<string, number>();
      resolution.ordered_team_ids.forEach((id, idx) => orderIndex.set(id, idx));
      ordered.sort((a, b) => {
        const ia = orderIndex.get(a.team_id) ?? 999;
        const ib = orderIndex.get(b.team_id) ?? 999;
        return ia - ib;
      });
    }

    const hasUnresolvedIdenticalTie =
      !resolution && ordered.some((r) => Boolean(r.three_way_identical_tie));
    const isFinal = allGroupFixturesCompleted && !hasUnresolvedIdenticalTie;

    const rows: MiniGroupRowPayload[] = ordered.map((s) => {
      const info = teamsById.get(s.team_id);
      return {
        team_id: s.team_id,
        team_name: info?.team_name ?? s.team_name,
        team_code: info?.team_code ?? null,
        logo_path: resolveAvoidCityLogoPath(info?.team_name ?? s.team_name, rootDir),
        points: s.points,
        goal_difference: s.goal_difference,
        three_way_tie: !resolution && Boolean(s.three_way_identical_tie),
      };
    });

    return {
      group_code: code,
      title: `MINI-GRUP ${code} • BO2 AGREGAT`,
      is_final: isFinal,
      rows,
    };
  };

  const miniGroupX = await buildMiniGroupPayload('X', left12);
  const miniGroupY = await buildMiniGroupPayload('Y', right12);

  // 4. Semifinals (BO3)
  const sfFixtures = fixturesByRound.get(AVOID_CITY_ROUNDS.SEMI_FINAL) ?? [];

  const rowToTeamRef = (row: MiniGroupRowPayload | undefined): BracketTeamRef | null =>
    row
      ? {
          team_id: row.team_id,
          team_name: row.team_name,
          team_code: row.team_code,
          logo_path: row.logo_path,
        }
      : null;

  const buildSfCard = (
    title: string,
    fixture: KoFixtureInfoRow | undefined,
    previewA: BracketTeamRef | null,
    previewB: BracketTeamRef | null,
    placeholderA: string,
    placeholderB: string
  ): BracketCardPayload => {
    if (fixture) {
      const d = resolveFixtureDisplay(fixture);
      return {
        title,
        type: 'MATCH',
        badge: d.isCompleted ? undefined : 'BO3 LIVE',
        status: d.isCompleted ? 'COMPLETED' : fixture.status,
        is_walkover: d.isWalkover,
        winner_side: d.winnerSide,
        host_side: d.hostSide,
        team_a: d.teamA,
        team_b: d.teamB,
        score_a: d.scoreA,
        score_b: d.scoreB,
        placeholder_a: placeholderA,
        placeholder_b: placeholderB,
      };
    }

    return {
      title,
      type: 'MATCH',
      badge: previewA && previewB ? 'BO3 LIVE' : 'BO3 LIVE',
      status: 'PENDING',
      is_walkover: false,
      winner_side: null,
      host_side: previewA ? 'A' : null,
      team_a: previewA,
      team_b: previewB,
      score_a: null,
      score_b: null,
      placeholder_a: placeholderA,
      placeholder_b: placeholderB,
    };
  };

  const sf1 = buildSfCard(
    'SEMIFINAL 1 • BO3 LIVE',
    sfFixtures[0],
    miniGroupX.is_final ? rowToTeamRef(miniGroupX.rows[0]) : null,
    miniGroupY.is_final ? rowToTeamRef(miniGroupY.rows[1]) : null,
    'Juara Grup X',
    'Runner-up Grup Y'
  );
  const sf2 = buildSfCard(
    'SEMIFINAL 2 • BO3 LIVE',
    sfFixtures[1],
    miniGroupY.is_final ? rowToTeamRef(miniGroupY.rows[0]) : null,
    miniGroupX.is_final ? rowToTeamRef(miniGroupX.rows[1]) : null,
    'Juara Grup Y',
    'Runner-up Grup X'
  );

  // 5. Grand Final & Perebutan Juara 3 (BO3 LIVE)
  const sf1Display = sfFixtures[0] ? resolveFixtureDisplay(sfFixtures[0]) : null;
  const sf2Display = sfFixtures[1] ? resolveFixtureDisplay(sfFixtures[1]) : null;

  const finalFixtures = fixturesByRound.get(AVOID_CITY_ROUNDS.FINAL) ?? [];
  const finalFixture = finalFixtures[0];
  const finalDisplay = finalFixture ? resolveFixtureDisplay(finalFixture) : null;

  const grandFinal: BracketCardPayload = finalDisplay
    ? {
        title: 'GRAND FINAL • BO3 LIVE',
        type: 'MATCH',
        badge: finalDisplay.isCompleted ? undefined : 'BO3 LIVE',
        status: finalDisplay.isCompleted ? 'COMPLETED' : finalFixture!.status,
        is_walkover: finalDisplay.isWalkover,
        winner_side: finalDisplay.winnerSide,
        host_side: finalDisplay.hostSide,
        team_a: finalDisplay.teamA,
        team_b: finalDisplay.teamB,
        score_a: finalDisplay.scoreA,
        score_b: finalDisplay.scoreB,
        placeholder_a: 'Pemenang SF 1',
        placeholder_b: 'Pemenang SF 2',
      }
    : {
        title: 'GRAND FINAL • BO3 LIVE',
        type: 'MATCH',
        badge: 'BO3 LIVE',
        status: 'PENDING',
        is_walkover: false,
        winner_side: null,
        host_side: sf1Display?.winnerTeam ? 'A' : null,
        team_a: sf1Display?.winnerTeam ?? null,
        team_b: sf2Display?.winnerTeam ?? null,
        score_a: null,
        score_b: null,
        placeholder_a: 'Pemenang SF 1',
        placeholder_b: 'Pemenang SF 2',
      };

  const thirdFixtures = fixturesByRound.get(AVOID_CITY_ROUNDS.THIRD_PLACE) ?? [];
  const thirdFixture = thirdFixtures[0];
  const thirdDisplay = thirdFixture ? resolveFixtureDisplay(thirdFixture) : null;

  const thirdPlace: BracketCardPayload = thirdDisplay
    ? {
        title: 'PEREBUTAN JUARA 3 • BO3 LIVE',
        type: 'MATCH',
        badge: thirdDisplay.isCompleted ? undefined : 'BO3 LIVE',
        status: thirdDisplay.isCompleted ? 'COMPLETED' : thirdFixture!.status,
        is_walkover: thirdDisplay.isWalkover,
        winner_side: thirdDisplay.winnerSide,
        host_side: thirdDisplay.hostSide,
        team_a: thirdDisplay.teamA,
        team_b: thirdDisplay.teamB,
        score_a: thirdDisplay.scoreA,
        score_b: thirdDisplay.scoreB,
        placeholder_a: 'Kalah SF 1',
        placeholder_b: 'Kalah SF 2',
      }
    : {
        title: 'PEREBUTAN JUARA 3 • BO3 LIVE',
        type: 'MATCH',
        badge: 'BO3 LIVE',
        status: 'PENDING',
        is_walkover: false,
        winner_side: null,
        host_side: sf1Display?.loserTeam ? 'A' : null,
        team_a: sf1Display?.loserTeam ?? null,
        team_b: sf2Display?.loserTeam ?? null,
        score_a: null,
        score_b: null,
        placeholder_a: 'Kalah SF 1',
        placeholder_b: 'Kalah SF 2',
      };

  const champion: BracketTeamRef | null = finalDisplay?.winnerTeam ?? null;

  // Dynamic footer counts
  const allOuter = draw24.left_bracket.concat(draw24.right_bracket);
  const prelimMatches = allOuter.filter((s) => s.type === 'MATCH').length;
  const byes = allOuter.filter((s) => s.type === 'BYE').length;
  const totalTeams =
    draw24.total_teams ||
    Array.from(teamsById.values()).filter((t) => t.registration_status === 'VERIFIED').length;

  let footerTitle = tournamentName.toUpperCase();
  let footerSubtitle = 'OFFICIAL BRACKET';
  if (/^AVOID\s+CITY\s+/i.test(tournamentName.trim())) {
    footerTitle = 'AVOID CITY';
    const remainder = tournamentName.trim().replace(/^AVOID\s+CITY\s+/i, '').trim();
    footerSubtitle = `${(remainder || 'TOURNAMENT S1').toUpperCase()} BRACKET`;
  }

  let phaseLabel = 'BABAK PENDAHULUAN & BYE • BO2 AGREGAT 6 MENIT';
  if (champion) {
    phaseLabel = `TURNAMEN SELESAI • JUARA 1: ${champion.team_name.toUpperCase()}`;
  } else if (finalFixtures.length > 0 || thirdFixtures.length > 0) {
    phaseLabel = 'BABAK FINAL & JUARA 3 • BO3 LIVE 6 MENIT';
  } else if (sfFixtures.length > 0) {
    phaseLabel = 'SEMIFINAL SILANG • BO3 LIVE 6 MENIT';
  } else if (metaMini) {
    phaseLabel = 'BABAK 6 BESAR • MINI-GRUP X & Y (BO2 AGREGAT)';
  } else if (meta12) {
    phaseLabel = 'BABAK 12 BESAR • BO2 AGREGAT 6 MENIT';
  }

  const footerMeta = `${totalTeams} tim • ${prelimMatches} match pendahuluan • ${byes} bye • prizepool Rp216.000`;

  const renderData: AvoidCityBracketRenderData = {
    tournament_id: tournamentId,
    tournament_name: tournamentName,
    total_teams: totalTeams,
    prelim_matches: prelimMatches,
    byes,
    left_outer: leftOuter,
    right_outer: rightOuter,
    left_12: left12,
    right_12: right12,
    mini_group_x: miniGroupX,
    mini_group_y: miniGroupY,
    semifinal_1: sf1,
    semifinal_2: sf2,
    grand_final: grandFinal,
    third_place: thirdPlace,
    champion,
    phase_label: phaseLabel,
    footer_title: footerTitle,
    footer_subtitle: footerSubtitle,
    footer_meta: footerMeta,
  };

  const stateHash = computeAvoidCityStateHash(renderData);
  const caption = buildAvoidCityBracketCaption(renderData, options.trigger ?? 'UNKNOWN');

  return { renderData, stateHash, caption };
}

// =============================================================================
// Python Pillow Subprocess Renderer
// =============================================================================

export interface RenderBracketPngOptions {
  rootDir?: string;
  pythonBin?: string;
  timeoutMs?: number;
  /** Optional explicit background override; falls back to plain green if invalid/missing. */
  backgroundPath?: string | null;
}

function getPythonCandidates(explicitPython?: string): { bin: string; prefixArgs: string[] }[] {
  const envPython = explicitPython || process.env.BRACKET_PYTHON_BIN;
  if (envPython) {
    return [{ bin: envPython, prefixArgs: [] }];
  }
  if (process.platform === 'win32') {
    return [
      { bin: 'python', prefixArgs: [] },
      { bin: 'py', prefixArgs: ['-3'] },
    ];
  }
  return [
    { bin: 'python3', prefixArgs: [] },
    { bin: 'python', prefixArgs: [] },
  ];
}

function runPythonRenderAttempt(
  bin: string,
  args: string[],
  stdinJson: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number
): Promise<{ ok: boolean; code: number | null; stderr: string; notFound?: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    const proc = spawn(bin, args, {
      cwd,
      env,
      stdio: ['pipe', 'ignore', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore kill failure
        }
        resolve({ ok: false, code: null, stderr: `Bracket renderer timed out after ${timeoutMs}ms` });
      }
    }, timeoutMs);

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          code: null,
          stderr: err.message,
          notFound: err.code === 'ENOENT',
        });
      }
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ ok: code === 0, code, stderr });
      }
    });

    try {
      proc.stdin?.end(stdinJson, 'utf8');
    } catch (err) {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          code: null,
          stderr: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });
}

export async function renderAvoidCityBracketPng(
  renderData: AvoidCityBracketRenderData,
  options: RenderBracketPngOptions = {}
): Promise<Buffer> {
  const projectRoot = resolveAvoidCityProjectRoot(options.rootDir);
  const scriptPath = path.join(projectRoot, 'scripts', 'render_avoid_city_bracket.py');
  if (!existsSync(scriptPath)) {
    throw new Error(`Bracket renderer script not found at ${scriptPath}`);
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'avoidcity-bracket-'));
  const outPath = path.join(tmpDir, 'bracket.png');

  try {
    const pylibsDir = path.join(projectRoot, 'tournament-ops', '.pylibs');
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (existsSync(pylibsDir)) {
      env.PYTHONPATH = env.PYTHONPATH
        ? `${pylibsDir}${path.delimiter}${env.PYTHONPATH}`
        : pylibsDir;
    }

    const payloadJson = JSON.stringify(
      options.backgroundPath !== undefined
        ? { ...renderData, background_path: options.backgroundPath }
        : renderData
    );
    const timeoutMs = options.timeoutMs ?? 15000;
    const candidates = getPythonCandidates(options.pythonBin);

    let lastError = 'No Python binary available';
    for (const candidate of candidates) {
      const attempt = await runPythonRenderAttempt(
        candidate.bin,
        [...candidate.prefixArgs, scriptPath, outPath],
        payloadJson,
        env,
        projectRoot,
        timeoutMs
      );
      if (attempt.ok && existsSync(outPath)) {
        return await readFile(outPath);
      }
      lastError = attempt.stderr || `Exited with code ${attempt.code}`;
      if (!attempt.notFound) {
        // Binary existed but failed (e.g., bad Pillow/script error): try next only if missing.
        break;
      }
    }

    throw new Error(`Failed to render Avoid City bracket PNG: ${lastError}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// =============================================================================
// Deduplicated Non-Blocking WhatsApp Publisher
// =============================================================================

export interface PublishAvoidCityBracketParams {
  db: Client;
  sender?: WhatsAppSender;
  chatId: string;
  tournamentId: UUID;
  trigger?: BracketPublishTrigger;
  force?: boolean;
  throwOnError?: boolean;
  rootDir?: string;
  pythonBin?: string;
}

export interface PublishAvoidCityBracketResult {
  published: boolean;
  reason: 'SENT' | 'UNCHANGED' | 'NOT_DRAWN' | 'NO_SENDER' | 'ERROR';
  stateHash?: string;
  caption?: string;
  pngBuffer?: Buffer;
  error?: string;
}

const AUDIT_EVENT_BRACKET_PUBLISHED = 'AVOID_CITY_BRACKET_PUBLISHED';
const publishQueues = new Map<string, Promise<unknown>>();

function runSerialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = publishQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (publishQueues.get(key) === cleanup) {
        publishQueues.delete(key);
      }
    },
    () => {
      if (publishQueues.get(key) === cleanup) {
        publishQueues.delete(key);
      }
    }
  );
  publishQueues.set(key, cleanup);
  return next;
}

async function getLastPublishedStateHash(
  db: Client,
  tournamentId: string,
  chatId: string
): Promise<string | null> {
  const res = await db.execute({
    sql: `SELECT after_json
          FROM audit_events
          WHERE event_type = ? AND entity_type = 'TOURNAMENT' AND entity_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 10`,
    args: [AUDIT_EVENT_BRACKET_PUBLISHED, tournamentId],
  });
  for (const r of res.rows) {
    const raw = (r as Record<string, unknown>).after_json;
    if (!raw) continue;
    try {
      const parsed = JSON.parse(String(raw)) as { chat_id?: string; state_hash?: string };
      if (parsed.chat_id === chatId && parsed.state_hash) {
        return parsed.state_hash;
      }
    } catch {
      // ignore malformed historical row
    }
  }
  return null;
}

async function recordBracketPublishedAudit(
  db: Client,
  tournamentId: string,
  chatId: string,
  stateHash: string,
  trigger: BracketPublishTrigger,
  phaseLabel: string
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute({
    sql: `INSERT INTO audit_events (
            id, actor_type, actor_id, event_type, entity_type, entity_id,
            before_json, after_json, reason, correlation_id, created_at
          )
          VALUES (?, 'SYSTEM', 'AVOID_CITY_BRACKET_RENDERER', ?, 'TOURNAMENT', ?, NULL, ?, ?, ?, ?)`,
    args: [
      randomUUID(),
      AUDIT_EVENT_BRACKET_PUBLISHED,
      tournamentId,
      JSON.stringify({ chat_id: chatId, state_hash: stateHash, trigger, phase_label: phaseLabel }),
      `Published bracket PNG (${trigger})`,
      randomUUID(),
      now,
    ],
  });
}

export async function publishAvoidCityBracketIfChanged(
  params: PublishAvoidCityBracketParams
): Promise<PublishAvoidCityBracketResult> {
  const {
    db,
    sender,
    chatId,
    tournamentId,
    trigger = 'UNKNOWN',
    force = false,
    throwOnError = false,
    rootDir,
    pythonBin,
  } = params;

  const lockKey = `${tournamentId}::${chatId}`;
  return runSerialized(lockKey, async (): Promise<PublishAvoidCityBracketResult> => {
    try {
      const built = await buildAvoidCityBracketRenderData(db, tournamentId, {
        rootDir,
        trigger,
      });
      if (!built) {
        return { published: false, reason: 'NOT_DRAWN' };
      }

      if (!force) {
        const lastHash = await getLastPublishedStateHash(db, tournamentId, chatId);
        if (lastHash === built.stateHash) {
          return {
            published: false,
            reason: 'UNCHANGED',
            stateHash: built.stateHash,
            caption: built.caption,
          };
        }
      }

      const pngBuffer = await renderAvoidCityBracketPng(built.renderData, {
        rootDir,
        pythonBin,
      });

      if (!sender) {
        return {
          published: false,
          reason: 'NO_SENDER',
          stateHash: built.stateHash,
          caption: built.caption,
          pngBuffer,
        };
      }

      await sender.sendImage(chatId, pngBuffer, {
        caption: built.caption,
        mimetype: 'image/png',
      });

      await recordBracketPublishedAudit(
        db,
        tournamentId,
        chatId,
        built.stateHash,
        trigger,
        built.renderData.phase_label
      ).catch((auditErr) => {
        console.error('[AvoidCityBracket] Failed to persist publish audit event:', auditErr);
      });

      return {
        published: true,
        reason: 'SENT',
        stateHash: built.stateHash,
        caption: built.caption,
        pngBuffer,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[AvoidCityBracket] Publish failed (${trigger}, chat=${chatId}):`, err);
      if (throwOnError) {
        throw err;
      }
      return {
        published: false,
        reason: 'ERROR',
        error: msg,
      };
    }
  });
}

export async function findLatestAvoidCityTournamentId(db: Client): Promise<UUID | null> {
  // Include COMPLETED tournaments so Final / Champion brackets and !bracket stay active.
  const res = await db.execute(
    "SELECT id, config_json FROM tournaments WHERE status != 'ARCHIVED' ORDER BY created_at DESC LIMIT 5"
  );
  for (const r of res.rows) {
    const row = r as Record<string, unknown>;
    if (resolveFormatFromConfigJson(String(row.config_json ?? '')) === 'AVOID_CITY') {
      return String(row.id);
    }
  }
  return null;
}

/**
 * Convenience helper for handlers that do not keep tournamentId in local scope
 * (e.g. !approve, !override, !ok, !claimwo, !agentconfirm). Never throws.
 */
export async function publishLatestAvoidCityBracketSafe(params: {
  db: Client;
  sender?: WhatsAppSender;
  chatId: string;
  tournamentId?: UUID | null;
  trigger?: BracketPublishTrigger;
  force?: boolean;
  rootDir?: string;
}): Promise<PublishAvoidCityBracketResult> {
  try {
    if (!params.sender) {
      return { published: false, reason: 'NO_SENDER' };
    }
    const tournamentId = params.tournamentId || (await findLatestAvoidCityTournamentId(params.db));
    if (!tournamentId) {
      return { published: false, reason: 'NOT_DRAWN' };
    }
    return await publishAvoidCityBracketIfChanged({
      db: params.db,
      sender: params.sender,
      chatId: params.chatId,
      tournamentId,
      trigger: params.trigger ?? 'RESULT_UPDATE',
      force: params.force ?? false,
      throwOnError: false,
      rootDir: params.rootDir,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[AvoidCityBracket] Safe publish failed:', err);
    return { published: false, reason: 'ERROR', error: msg };
  }
}

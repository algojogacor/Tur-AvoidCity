import { describe, it, expect } from 'vitest';
import { computeGroupStandings, type CompletedGameRecord, type GroupTeamInfo } from '../../src/competition/standings.js';

function game(
  id: string,
  a: string,
  b: string,
  scoreA: number,
  scoreB: number
): CompletedGameRecord {
  const winner = scoreA > scoreB ? a : scoreB > scoreA ? b : null;
  return {
    id,
    fixture_id: `fx-${id}`,
    team_a_id: a,
    team_b_id: b,
    team_a_score: scoreA,
    team_b_score: scoreB,
    winner_team_id: winner,
    is_draw: scoreA === scoreB ? 1 : 0,
    is_walkover: 0,
    walkover_type: 'NONE',
    status: 'COMPLETED',
  };
}

const teams: GroupTeamInfo[] = [
  { team_id: 'A', team_name: 'Alpha' },
  { team_id: 'B', team_name: 'Bravo' },
  { team_id: 'C', team_name: 'Charlie' },
];

describe('Avoid City Mini-Group tie-breakers (RULESBOOK.md §4.B)', () => {
  it('resolves equal points by Goal Difference first', () => {
    // A: 3-0 win, 0-1 loss → 3 pts, GD +2; B: 2-0 win, 0-3 loss → 3 pts, GD 0;
    // C: 1-0 win, 0-2 loss → 3 pts, GD -1.
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 3, 0),
      game('2', 'B', 'C', 2, 0),
      game('3', 'C', 'A', 1, 0),
    ]);
    expect(standings.map((s) => s.team_id)).toEqual(['A', 'B', 'C']);
    expect(standings.every((s) => s.three_way_identical_tie !== true)).toBe(true);
  });

  it('resolves equal points AND GD by Goals For', () => {
    // A beats B 3-0; C beats A 4-1; B beats C 5-2 →
    // A: 3 pts, GF 4, GA 4, GD 0; B: 3 pts, GF 5, GA 5, GD 0; C: 3 pts, GF 6, GA 6, GD 0.
    // GD identical everywhere; GF decides: C (6) > B (5) > A (4).
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 3, 0),
      game('2', 'B', 'C', 5, 2),
      game('3', 'C', 'A', 4, 1),
    ]);
    expect(standings.map((s) => s.team_id)).toEqual(['C', 'B', 'A']);
  });

  it('resolves identical points/GD/GF by Head-to-Head (not alphabetical order)', () => {
    // Crafted so A and B are identical on points (3), GF (9), GA (8), GD (+1),
    // but A beat B head-to-head 6-4 — H2H points 3 vs 0 must decide.
    // (Bravo sorts before Alpha alphabetically, so this also proves the engine
    // does not silently fall back to name order.)
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 6, 4), // A wins H2H
      game('2', 'A', 'C', 3, 4), // C beats A
      game('3', 'B', 'C', 5, 2), // B beats C
    ]);
    expect(standings.map((s) => s.team_id)).toEqual(['A', 'B', 'C']);
    expect(standings[0]!.team_name).toBe('Alpha');
    expect(standings[0]!.three_way_identical_tie).toBeUndefined();
  });

  it('flags the identical 3-way triangle (Segitiga Seri Identik) for a Golden Goal decider', () => {
    // A beats B 2-1, B beats C 2-1, C beats A 2-1 →
    // every team: 3 pts, GF 3, GA 3, GD 0, H2H 3 pts / H2H GD 0 / H2H GF 3.
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 2, 1),
      game('2', 'B', 'C', 2, 1),
      game('3', 'C', 'A', 2, 1),
    ]);

    expect(standings).toHaveLength(3);
    expect(standings.every((s) => s.points === 3)).toBe(true);
    expect(standings.every((s) => s.goal_difference === 0)).toBe(true);
    expect(standings.every((s) => s.goals_for === 3)).toBe(true);
    // The flag that triggers the 1 Golden Goal (3-minute) deciding match.
    expect(standings.every((s) => s.three_way_identical_tie === true)).toBe(true);
  });

  it('does NOT flag groups resolved cleanly by GD/GF (no false positives)', () => {
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 3, 1),
      game('2', 'B', 'C', 2, 0),
      game('3', 'C', 'A', 1, 5),
    ]);
    expect(standings.every((s) => s.three_way_identical_tie !== true)).toBe(true);
  });

  it('awards a draw 1 point and a win 3 points (mini-group round-robin)', () => {
    const standings = computeGroupStandings('t', 'g', teams, [
      game('1', 'A', 'B', 1, 1), // draw
      game('2', 'B', 'C', 2, 0),
      game('3', 'C', 'A', 0, 0), // draw
    ]);
    const byId = new Map(standings.map((s) => [s.team_id, s]));
    expect(byId.get('A')!.points).toBe(2); // 2 draws
    expect(byId.get('A')!.draws).toBe(2);
    expect(byId.get('B')!.points).toBe(4); // draw + win
    expect(byId.get('C')!.points).toBe(1); // draw + loss
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMigrations } from '../../src/db/migrate.js';
import {
  parsePesertaMarkdown,
  normalizePhone,
  extractAddresses,
  syncPesertaDir,
  validatePesertaTeams,
  withSqliteBusyRetry,
} from '../../src/cli/sync_peserta.js';

/**
 * 6-column roster table variant (docs/avoid-city/PESERTA_MD_FORMAT_EXAMPLE.md).
 */
const SIX_COLUMN_MD = `# 01. EXAMPLE TEAM (\`EXM\`)

## 📌 Identitas Tim & Delegasi
* **Nomor Slot:** \`#01\`
* **Nama Tim Resmi:** \`EXAMPLE TEAM\` (\`EXM\`)
* **Kapten Tim:** \`EXMㆍPlayerOne\`
* **Nomor WhatsApp Kapten:** \`+62 812-0000-0001\` (\`081200000001\`, LID: \`100000000000001@lid\`)
* **Pendaftar / Delegasi WA:** \`Delegasi Example\`
* **Nomor WhatsApp Pendaftar:** \`+62 812-0000-0002\` (\`081200000002\`)
* **Phone JID Pendaftar:** \`6281200000002@s.whatsapp.net\`
* **WhatsApp LID Pendaftar:** \`100000000000002@lid\`
* **Tanggal Daftar:** 7 Desember 2026 (18:00 WIB)

---

## 🖼️ Logo Tim & Bukti Pembayaran
* **Logo Tim:** [01_example_team.jpg](logos/01_example_team.jpg)
* **Status Pembayaran HTM (Rp 12.000):** ✅ **LUNAS**
* **Bukti Bayar:** [01_example_team_qris.jpg](bukti_bayar/01_example_team_qris.jpg)

---

## 👥 Roster Anggota (8 / 9 Pemain Terdaftar)

| No | Role | Nickname In-Game | UID | Keterangan | Status |
| :-: | :--- | :--- | :---: | :--- | :---: |
| 1 | Inti 1 (Kapten) | \`EXMㆍPlayerOne\` | \`10000001\` | Kapten (\`0812-0000-0001\`) | ✅ |
| 2 | Inti 2 | \`EXMㆍPlayerTwo\` | \`10000002\` | | ✅ |
| 3 | Inti 3 | \`EXMㆍPlayerThree\` | \`10000003\` | | ✅ |
| 4 | Inti 4 | \`EXMㆍPlayerFour\` | \`10000004\` | | ✅ |
| 5 | Inti 5 | \`EXMㆍPlayerFive\` | \`10000005\` | | ✅ |
| 6 | Cadangan 1 | \`EXMㆍSubOne\` | \`10000006\` | | ✅ |
| 7 | Cadangan 2 | \`EXMㆍSubTwo\` | \`10000007\` | | ✅ |
| 8 | Cadangan 3 | \`EXMㆍSubThree\` | \`10000008\` | | ✅ |
| 9 | Cadangan 4 | *(Kosong)* | - | | - |
`;

/**
 * 8-column roster table variant (extra Nama / Posisi / No. WA columns).
 */
const EIGHT_COLUMN_MD = `# 02. KAZEKAGE FC (\`KZK\`)

## 📌 Identitas Tim & Delegasi
* **Nomor Slot:** \`#02\`
* **Nama Tim Resmi:** \`KAZEKAGE FC\` (\`KZK\`)
* **Kapten Tim:** \`KZKㆍRaiden\`
* **Nomor WhatsApp Kapten:** \`081200000003\`
* **Pendaftar / Delegasi WA:** \`Delegasi Kazekage\`
* **Nomor WhatsApp Pendaftar:** \`6281200000003\`
* **Tanggal Daftar:** 8 Desember 2026 (20:00 WIB)

---

## 👥 Roster Anggota

| No | Role | Nama | Posisi | Nickname In-Game | UID | No. WA | Status |
| :-: | :--- | :--- | :--- | :--- | :---: | :--- | :---: |
| 1 | Inti 1 | Andi | Kiper | \`KZKㆍRaiden\` | \`20000001\` | 0812-0000-0003 | ✅ |
| 2 | Inti 2 | Budi | Penyerang | \`KZKㆍBlaze\` | \`20000002\` | | ✅ |
| 3 | Inti 3 | Coki | Gelandang | \`KZKㆍStorm\` | \`20000003\` | | ✅ |
| 4 | Inti 4 | Deni | Bertahan | \`KZKㆍRock\` | \`20000004\` | | ✅ |
| 5 | Inti 5 | Eka | Bertahan | \`KZKㆍWind\` | \`20000005\` | | ✅ |
| 6 | Cadangan 1 | Fajar | Cadangan | \`KZKㆍSubZero\` | \`20000006\` | | ✅ |
| 9 | Cadangan 4 | - | - | *(Kosong)* | - | | - |
`;

describe('Peserta Markdown parser (PESERTA_MD_FORMAT_EXAMPLE.md)', () => {
  it('parses the 6-column roster table with identity, payment, and delegate fields', () => {
    const team = parsePesertaMarkdown(SIX_COLUMN_MD, '01_example_team.md');

    expect(team.teamName).toBe('EXAMPLE TEAM');
    expect(team.teamCode).toBe('EXM');
    expect(team.slotNumber).toBe(1);
    expect(team.captainName).toBe('EXMㆍPlayerOne');
    expect(team.delegateName).toBe('Delegasi Example');
    expect(team.paymentLunas).toBe(true);
    expect(team.registeredAt).toContain('7 Desember 2026');

    // Delegate addresses: JID + LID (LID from the Pendaftar line only here —
    // the captain's LID lives inside the captain's phone annotation).
    expect(team.delegateAddresses).toContain('6281200000002@s.whatsapp.net');
    expect(team.delegateAddresses).toContain('100000000000002@lid');

    // 8 players (the 9th *(Kosong)* row is skipped).
    expect(team.players).toHaveLength(8);
    const [p1, p2, p6] = [team.players[0]!, team.players[1]!, team.players[5]!];
    expect(p1.nickname).toBe('EXMㆍPlayerOne');
    expect(p1.uid).toBe('10000001');
    expect(p1.rosterType).toBe('STARTER');
    expect(p1.position).toBe('GOALKEEPER'); // slot 1 starter = GK by convention
    expect(p2.uid).toBe('10000002');
    expect(p2.position).toBe('OUTFIELD');
    expect(p6.nickname).toBe('EXMㆍSubOne');
    expect(p6.rosterType).toBe('SUBSTITUTE');
  });

  it('parses the 8-column roster table (Nama / Posisi / No. WA columns)', () => {
    const team = parsePesertaMarkdown(EIGHT_COLUMN_MD, '02_kazekage.md');

    expect(team.teamName).toBe('KAZEKAGE FC');
    expect(team.teamCode).toBe('KZK');
    expect(team.players).toHaveLength(6);
    expect(team.delegateAddresses).toContain('6281200000003@s.whatsapp.net');

    const [p1, p2, p6] = [team.players[0]!, team.players[1]!, team.players[5]!];
    // Posisi column drives the goalkeeper flag.
    expect(p1.posisi).toBe('Kiper');
    expect(p1.position).toBe('GOALKEEPER');
    expect(p2.posisi).toBe('Penyerang');
    expect(p2.position).toBe('OUTFIELD');
    expect(p6.rosterType).toBe('SUBSTITUTE');
    expect(p2.uid).toBe('20000002');
  });

  it('normalizes Indonesian phone formats to canonical 62-prefixed numbers', () => {
    expect(normalizePhone('+62 812-0000-0001')).toBe('6281200000001');
    expect(normalizePhone('081200000001')).toBe('6281200000001');
    expect(normalizePhone('6281200000001')).toBe('6281200000001');
    expect(normalizePhone('0812-0000-0001')).toBe('6281200000001');
    // JIDs / LIDs pass through.
    expect(normalizePhone('6281200000002@s.whatsapp.net')).toBe('6281200000002@s.whatsapp.net');
    expect(normalizePhone('100000000000002@lid')).toBe('100000000000002@lid');
    // Not a phone number.
    expect(normalizePhone('EXM')).toBeNull();
  });

  it('rejects duplicate UIDs across teams before any database write', () => {
    const teamA = parsePesertaMarkdown(SIX_COLUMN_MD, '01_example_team.md');
    // Team B reuses UID 10000002 with a different nickname.
    const teamB = parsePesertaMarkdown(
      SIX_COLUMN_MD.replace(/EXAMPLE TEAM/g, 'RIVAL TEAM')
        .replace(/10000001/g, '30000001')
        .replace(/10000003/g, '30000003')
        .replace(/10000004/g, '30000004')
        .replace(/10000005/g, '30000005')
        .replace(/10000006/g, '30000006')
        .replace(/10000007/g, '30000007')
        .replace(/10000008/g, '30000008'),
      '02_rival_team.md'
    );

    const errors = validatePesertaTeams([teamA, teamB]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.message.includes('10000002'))).toBe(true);
    expect(errors.some((e) => e.message.includes('duplikat'))).toBe(true);
  });
});

describe('syncPesertaDir database sync (idempotent, history-safe)', () => {
  let db: Client;
  let pesertaDir: string;

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
    pesertaDir = path.join(tmpdir(), `peserta-${randomUUID()}`);
    mkdirSync(pesertaDir, { recursive: true });
  });

  afterEach(() => {
    db.close();
    rmSync(pesertaDir, { recursive: true, force: true });
  });

  function writePesertaFile(name: string, content: string): void {
    writeFileSync(path.join(pesertaDir, name), content, 'utf8');
  }

  it('syncs teams, delegates, and players with registered UIDs (creates the AVOID_CITY tournament)', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    writePesertaFile('02_kazekage.md', EIGHT_COLUMN_MD);

    const result = await syncPesertaDir(db, pesertaDir);
    expect(result.ok).toBe(true);
    expect(result.createdTournament).toBe(true);
    expect(result.teamsSynced).toBe(2);
    expect(result.playersSynced).toBe(14); // 8 + 6

    // Tournament is AVOID_CITY format.
    const t = await db.execute({
      sql: 'SELECT id, name, config_json FROM tournaments WHERE id = ?',
      args: [result.tournamentId],
    });
    const config = JSON.parse(String(t.rows[0].config_json));
    expect(config.format).toBe('AVOID_CITY');

    // Teams: VERIFIED (HTM LUNAS), delegate bound, code stored.
    const teams = await db.execute({
      sql: 'SELECT team_name, team_code, registration_status, delegate_id FROM teams WHERE tournament_id = ? ORDER BY team_name',
      args: [result.tournamentId],
    });
    expect(teams.rows.length).toBe(2);
    const example = teams.rows.find((r) => String(r.team_name) === 'EXAMPLE TEAM') as Record<string, unknown>;
    const kazekage = teams.rows.find((r) => String(r.team_name) === 'KAZEKAGE FC') as Record<string, unknown>;
    expect(String(example.registration_status)).toBe('VERIFIED');
    expect(String(example.team_code)).toBe('EXM');
    expect(String(kazekage.team_code)).toBe('KZK');

    // Players carry game_uid values (strict registered-UID enforcement).
    const players = await db.execute({
      sql: 'SELECT nickname_raw, game_uid, position, roster_type, roster_slot FROM players WHERE tournament_id = ? ORDER BY roster_slot',
      args: [result.tournamentId],
    });
    expect(players.rows.length).toBe(14);
    const one = players.rows.find((r) => String(r.nickname_raw) === 'EXMㆍPlayerOne') as Record<string, unknown>;
    expect(String(one.game_uid)).toBe('10000001');
    expect(String(one.position)).toBe('GOALKEEPER');

    // Delegate identities: JID primary + LID alias.
    const identities = await db.execute(
      'SELECT raw_address, address_type, is_primary FROM whatsapp_identities ORDER BY raw_address'
    );
    const addrs = identities.rows.map((r) => String((r as Record<string, unknown>).raw_address));
    expect(addrs).toContain('6281200000002@s.whatsapp.net');
    expect(addrs).toContain('100000000000002@lid');
    expect(addrs).toContain('6281200000003@s.whatsapp.net');
  });

  it('is idempotent: re-running the sync creates no duplicates and keeps player ids stable', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);

    const first = await syncPesertaDir(db, pesertaDir);
    expect(first.ok).toBe(true);

    const playersBefore = await db.execute({
      sql: 'SELECT id, nickname_raw FROM players WHERE tournament_id = ? ORDER BY nickname_raw',
      args: [first.tournamentId],
    });
    const idsBefore = playersBefore.rows.map((r) => String((r as Record<string, unknown>).id));

    const second = await syncPesertaDir(db, pesertaDir, { tournamentName: 'AVOID CITY TOURNAMENT S1' });
    expect(second.ok).toBe(true);
    expect(second.createdTournament).toBe(false); // reuses the existing tournament

    const counts = await db.execute({
      sql: `SELECT
              (SELECT COUNT(*) FROM tournaments) AS tournaments,
              (SELECT COUNT(*) FROM teams) AS teams,
              (SELECT COUNT(*) FROM players) AS players,
              (SELECT COUNT(*) FROM delegates) AS delegates,
              (SELECT COUNT(*) FROM whatsapp_identities) AS identities`,
    });
    const c = counts.rows[0] as Record<string, unknown>;
    expect(Number(c.tournaments)).toBe(1);
    expect(Number(c.teams)).toBe(1);
    expect(Number(c.players)).toBe(8);
    expect(Number(c.delegates)).toBe(1);
    expect(Number(c.identities)).toBe(2); // JID + LID

    const playersAfter = await db.execute({
      sql: 'SELECT id FROM players WHERE tournament_id = ? ORDER BY nickname_raw',
      args: [first.tournamentId],
    });
    expect(playersAfter.rows.map((r) => String((r as Record<string, unknown>).id))).toEqual(idsBefore);
  });

  it('preserves match history (no deletions): a game row linked to a player stays intact', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    const result = await syncPesertaDir(db, pesertaDir);
    expect(result.ok).toBe(true);

    // Simulate a recorded match tied to the team's fixture.
    const fixtureId = randomUUID();
    const gameId = randomUUID();
    const now = new Date().toISOString();
    const teamRow = await db.execute('SELECT id FROM teams LIMIT 1');
    const teamId = String(teamRow.rows[0].id);
    const teamB = randomUUID();
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, team_name, registration_status, created_at, updated_at)
            VALUES (?, ?, 'OPPONENT', 'VERIFIED', ?, ?)`,
      args: [teamB, result.tournamentId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO fixtures (id, tournament_id, stage, group_id, round_code, team_a_id, team_b_id, left_side_team_id, scheduled_at, timezone, host_team_id, host_assignment_reason, status, created_at, updated_at)
            VALUES (?, ?, 'KNOCKOUT', NULL, 'ROUND_OF_24', ?, ?, ?, NULL, 'Asia/Jakarta', NULL, 'DEFAULT_LEFT_SIDE', 'COMPLETED', ?, ?)`,
      args: [fixtureId, result.tournamentId, teamId, teamB, teamId, now, now],
    });
    await db.execute({
      sql: `INSERT INTO games (id, fixture_id, series_id, game_number, status, team_a_score, team_b_score, winner_team_id, is_draw, is_walkover, walkover_type, evidence_status, created_at, updated_at)
            VALUES (?, ?, NULL, 1, 'COMPLETED', 3, 1, ?, 0, 0, 'NONE', 'VERIFIED', ?, ?)`,
      args: [gameId, fixtureId, teamId, now, now],
    });

    // Re-sync: the game row must still exist with the same winner.
    const resync = await syncPesertaDir(db, pesertaDir, { tournamentName: 'AVOID CITY TOURNAMENT S1' });
    expect(resync.ok).toBe(true);

    const gameRow = await db.execute({
      sql: 'SELECT winner_team_id, team_a_score, team_b_score FROM games WHERE id = ?',
      args: [gameId],
    });
    const g = gameRow.rows[0] as Record<string, unknown>;
    expect(String(g.winner_team_id)).toBe(teamId);
    expect(Number(g.team_a_score)).toBe(3);
  });

  it('aborts the whole directory when a duplicate UID across teams is detected', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    // Team B duplicates UID 10000002.
    writePesertaFile(
      '02_rival_team.md',
      SIX_COLUMN_MD.replace(/EXAMPLE TEAM/g, 'RIVAL TEAM')
        .replace(/10000001/g, '30000001')
        .replace(/10000003/g, '30000003')
        .replace(/10000004/g, '30000004')
        .replace(/10000005/g, '30000005')
        .replace(/10000006/g, '30000006')
        .replace(/10000007/g, '30000007')
        .replace(/10000008/g, '30000008')
    );

    const result = await syncPesertaDir(db, pesertaDir);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.some((e) => e.message.includes('10000002'))).toBe(true);

    // Nothing was written.
    const teams = await db.execute('SELECT COUNT(*) AS c FROM teams');
    expect(Number((teams.rows[0] as Record<string, unknown>).c)).toBe(0);
    const players = await db.execute('SELECT COUNT(*) AS c FROM players');
    expect(Number((players.rows[0] as Record<string, unknown>).c)).toBe(0);
  });

  it('supports --dry-run validation without writing', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    const result = await syncPesertaDir(db, pesertaDir, { dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.teamsSynced).toBe(1);
    const teams = await db.execute('SELECT COUNT(*) AS c FROM teams');
    expect(Number((teams.rows[0] as Record<string, unknown>).c)).toBe(0);
  });

  it('syncs verified teams with pending/empty rosters and ignores README.md', async () => {
    writePesertaFile('README.md', '# Daftar Peserta\n\nIni hanya indeks.\n');
    writePesertaFile(
      '01_pending_team.md',
      `# 01. PENDING FC (Kontak/Tag: \`PND\`)

* **Nomor Slot:** \`#01\`
* **Nama Tim Resmi:** \`PENDING FC\` (Kontak/Tag: \`PND\`)
* **Delegasi / PIC Tim:** \`PIC Pending\`
* **Nomor WhatsApp:** \`+62 812-0000-0099\`
* **WhatsApp LID:** \`100000000000099@lid\`
* **Status Pembayaran HTM (Rp 12.000):** ✅ **LUNAS**

| No | Role | Nama | Nickname In-Game | UID | Status |
| :-: | :--- | :--- | :--- | :---: | :---: |
| 1 | Inti 1 (Kapten) | | *(Belum diisi)* | - | ⏳ |
| 2 | Inti 2 | | | | ⏳ |
`
    );

    const result = await syncPesertaDir(db, pesertaDir);
    expect(result.ok).toBe(true);
    expect(result.teamsSynced).toBe(1);
    expect(result.playersSynced).toBe(0);
    expect(result.pendingRosterTeams).toEqual(['PENDING FC']);

    const team = await db.execute('SELECT team_name, team_code, registration_status FROM teams');
    expect(team.rows).toHaveLength(1);
    expect(String(team.rows[0]!.team_name)).toBe('PENDING FC');
    expect(String(team.rows[0]!.team_code)).toBe('PND');
    expect(String(team.rows[0]!.registration_status)).toBe('VERIFIED');
  });

  it('skips rows flagged as duplikat/revisi when skipFlaggedDuplicates is enabled', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    writePesertaFile(
      '02_conflict_team.md',
      SIX_COLUMN_MD.replace(/EXAMPLE TEAM/g, 'CONFLICT TEAM')
        .replace(/EXM/g, 'CFL')
        .replace(/01\. CONFLICT TEAM/g, '02. CONFLICT TEAM')
        .replace(/#01/g, '#02')
        .replace(/CFLㆍPlayerOne/g, 'EXMㆍPlayerOne')
        .replace('| `10000001` | Kapten (`0812-0000-0001`) | ✅ |', '| `10000001` | Duplikat | ⚠️ Duplikat dgn `#01` (revisi) |')
        .replace(/10000002/g, '30000002')
        .replace(/10000003/g, '30000003')
        .replace(/10000004/g, '30000004')
        .replace(/10000005/g, '30000005')
        .replace(/10000006/g, '30000006')
        .replace(/10000007/g, '30000007')
        .replace(/10000008/g, '30000008')
    );

    const strictRes = await syncPesertaDir(db, pesertaDir);
    expect(strictRes.ok).toBe(false);

    const relaxedRes = await syncPesertaDir(db, pesertaDir, { skipFlaggedDuplicates: true });
    expect(relaxedRes.ok).toBe(true);
    expect(relaxedRes.teamsSynced).toBe(2);
    expect(relaxedRes.playersSynced).toBe(15); // 8 + 7 valid players
    expect(relaxedRes.skippedDuplicates).toHaveLength(1);
    expect(relaxedRes.skippedDuplicates[0]).toContain('10000001');
  });

  it('parses Kapten / Delegasi WA display_name and strips double-backtick Markdown inline nicknames', async () => {
    writePesertaFile(
      '12_the_apostles.md',
      `# 12. THE APOSTLES (\`XII\`)

* **Nomor Slot:** \`#12\`
* **Nama Tim Resmi:** \`THE APOSTLES\` (\`XII\`)
* **Kapten / Delegasi WA:** \`XIIㆍClify⚚\`
* **Nomor WhatsApp Delegasi:** \`+62 831-2955-5607\`
* **WhatsApp LID:** \`157728731349246@lid\`
* **Status Pembayaran HTM (Rp 12.000):** ✅ **LUNAS**

| No | Role | Nama | Posisi | Nickname In-Game | UID | No. WA | Status |
| :-: | :--- | :--- | :---: | :--- | :---: | :--- | :---: |
| 1 | Inti 1 | - | GK | \`XIIㆍAJ⚚\` | \`15468090\` | \`087852417076\` | ✅ |
| 7 | Cadangan 2 | - | ST | \`\`XIIㆍMARIOo\`⚚\`\` | \`10070415\` | \`085792021145\` | ✅ |
`
    );

    const res = await syncPesertaDir(db, pesertaDir);
    expect(res.ok).toBe(true);
    const delRow = await db.execute('SELECT display_name FROM delegates');
    expect(String(delRow.rows[0]!.display_name)).toBe('XIIㆍClify⚚');
    const pRow = await db.execute("SELECT nickname_raw FROM players WHERE game_uid = '10070415'");
    expect(String(pRow.rows[0]!.nickname_raw)).toBe('XIIㆍMARIOo`⚚');

    // When a file has real name "Gema Ramadhan" in header + IGN "HXㆍGemPiw" in roster, display_name uses IGN.
    writePesertaFile(
      '02_helix.md',
      `# 02. HELIX ECLIPSE

* **Nomor Slot:** \`#02\`
* **Nama Tim Resmi:** \`HELIX ECLIPSE\`
* **Delegasi / PIC Tim:** \`Gema Ramadhan\` (\`HXㆍGemPiw\`)
* **Nomor WhatsApp:** \`+62 851-5503-1316\`

| No | Role | Nama | Nickname In-Game | UID | No. WA | Status |
| :-: | :--- | :--- | :--- | :---: | :--- | :---: |
| 1 | Inti 1 (Ketua/PIC) | Gema Ramadhan | \`HXㆍGemPiw\` | \`10007830\` | \`085155031316\` | ✅ |
`
    );
    const resIgn = await syncPesertaDir(db, pesertaDir);
    expect(resIgn.ok).toBe(true);
    const helixDel = await db.execute(
      "SELECT d.display_name FROM teams t JOIN delegates d ON d.id = t.delegate_id WHERE t.team_name = 'HELIX ECLIPSE'"
    );
    expect(String(helixDel.rows[0]!.display_name)).toBe('HXㆍGemPiw');

    // Re-sync after player renames nickname while keeping same game_uid (no UNIQUE error)
    writePesertaFile(
      '12_the_apostles.md',
      `# 12. THE APOSTLES (\`XII\`)

* **Nomor Slot:** \`#12\`
* **Nama Tim Resmi:** \`THE APOSTLES\` (\`XII\`)
* **Kapten / Delegasi WA:** \`XIIㆍClify⚚\`
* **Nomor WhatsApp Delegasi:** \`+62 831-2955-5607\`
* **Status Pembayaran HTM (Rp 12.000):** ✅ **LUNAS**

| No | Role | Nama | Posisi | Nickname In-Game | UID | No. WA | Status |
| :-: | :--- | :--- | :---: | :--- | :---: | :--- | :---: |
| 1 | Inti 1 | - | GK | \`XIIㆍAJ⚚\` | \`15468090\` | \`087852417076\` | ✅ |
| 7 | Cadangan 2 | - | ST | \`XIIㆍMARIO_NEW⚚\` | \`10070415\` | \`085792021145\` | ✅ |
`
    );
    const res2 = await syncPesertaDir(db, pesertaDir);
    expect(res2.ok).toBe(true);
    const pRow2 = await db.execute("SELECT nickname_raw, nickname_nfc FROM players WHERE game_uid = '10070415'");
    expect(String(pRow2.rows[0]!.nickname_raw)).toBe('XIIㆍMARIO_NEW⚚');
    expect(String(pRow2.rows[0]!.nickname_nfc)).toBe('XIIㆍMARIO_NEW⚚');
  });

  it('replaces players in occupied slots, shifts/swaps slots, preserves REPLACED history, and allows reactivation', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);
    const first = await syncPesertaDir(db, pesertaDir);
    expect(first.ok).toBe(true);

    const p2Before = await db.execute("SELECT id FROM players WHERE game_uid = '10000002'");
    const p3Before = await db.execute("SELECT id FROM players WHERE game_uid = '10000003'");
    const p6Before = await db.execute("SELECT id FROM players WHERE game_uid = '10000006'");
    const p8Before = await db.execute("SELECT id FROM players WHERE game_uid = '10000008'");
    const p2Id = String(p2Before.rows[0]!.id);
    const p3Id = String(p3Before.rows[0]!.id);
    const p6Id = String(p6Before.rows[0]!.id);
    const p8Id = String(p8Before.rows[0]!.id);

    // Revise roster:
    // - slot 2 & 3 swap (PlayerTwo <-> PlayerThree)
    // - slot 6 (SubOne) moves to slot 4 (replacing PlayerFour, who is removed)
    // - slot 6 gets brand new player EXMㆍNewSix (10000096)
    // - slot 8 (SubThree) is removed and replaced by EXMㆍNewEight (10000098)
    // - slot 5 renames PlayerFive -> PlayerFiveV2 (same UID 10000005)
    const revisedMd = `# 01. EXAMPLE TEAM (\`EXM\`)

* **Nomor Slot:** \`#01\`
* **Nama Tim Resmi:** \`EXAMPLE TEAM\` (\`EXM\`)
* **Kapten Tim:** \`EXMㆍPlayerOne\`
* **Nomor WhatsApp Kapten:** \`+62 812-0000-0001\`
* **Pendaftar / Delegasi WA:** \`Delegasi Example\`
* **Nomor WhatsApp Pendaftar:** \`+62 812-0000-0002\`
* **Status Pembayaran HTM (Rp 12.000):** ✅ **LUNAS**

| No | Role | Nickname In-Game | UID | Keterangan | Status |
| :-: | :--- | :--- | :---: | :--- | :---: |
| 1 | Inti 1 (Kapten) | \`EXMㆍPlayerOne\` | \`10000001\` | Kapten | ✅ |
| 2 | Inti 2 | \`EXMㆍPlayerThree\` | \`10000003\` | Swap ke slot 2 | ✅ |
| 3 | Inti 3 | \`EXMㆍPlayerTwo\` | \`10000002\` | Swap ke slot 3 | ✅ |
| 4 | Inti 4 | \`EXMㆍSubOne\` | \`10000006\` | Naik inti slot 4 | ✅ |
| 5 | Inti 5 | \`EXMㆍPlayerFiveV2\` | \`10000005\` | Ganti nick | ✅ |
| 6 | Cadangan 1 | \`EXMㆍNewSix\` | \`10000096\` | Pemain baru | ✅ |
| 7 | Cadangan 2 | \`EXMㆍSubTwo\` | \`10000007\` | | ✅ |
| 8 | Cadangan 3 | \`EXMㆍNewEight\` | \`10000098\` | Pengganti slot 8 | ✅ |
`;
    writePesertaFile('01_example_team.md', revisedMd);
    const second = await syncPesertaDir(db, pesertaDir);
    expect(second.ok).toBe(true);
    expect(second.playersSynced).toBe(8);

    // Active roster reflects new slots/names and preserves IDs for moved players.
    const activeRows = await db.execute(
      "SELECT id, roster_slot, roster_type, nickname_raw, game_uid FROM players WHERE status = 'ACTIVE' ORDER BY roster_slot ASC"
    );
    expect(activeRows.rows).toHaveLength(8);
    expect(activeRows.rows.map((r) => [Number(r.roster_slot), String(r.nickname_raw), String(r.game_uid)])).toEqual([
      [1, 'EXMㆍPlayerOne', '10000001'],
      [2, 'EXMㆍPlayerThree', '10000003'],
      [3, 'EXMㆍPlayerTwo', '10000002'],
      [4, 'EXMㆍSubOne', '10000006'],
      [5, 'EXMㆍPlayerFiveV2', '10000005'],
      [6, 'EXMㆍNewSix', '10000096'],
      [7, 'EXMㆍSubTwo', '10000007'],
      [8, 'EXMㆍNewEight', '10000098'],
    ]);
    expect(String(activeRows.rows[1]!.id)).toBe(p3Id);
    expect(String(activeRows.rows[2]!.id)).toBe(p2Id);
    expect(String(activeRows.rows[3]!.id)).toBe(p6Id);
    expect(String(activeRows.rows[3]!.roster_type)).toBe('STARTER');

    // Removed players are preserved with status='REPLACED' (never deleted).
    const replacedRows = await db.execute(
      "SELECT id, nickname_raw, game_uid FROM players WHERE status = 'REPLACED' ORDER BY game_uid ASC"
    );
    expect(replacedRows.rows.map((r) => String(r.game_uid))).toEqual(['10000004', '10000008']);
    expect(String(replacedRows.rows[1]!.id)).toBe(p8Id);

    // Previously REPLACED player (SubThree, 10000008) can be re-added into slot 9 and keeps original ID.
    writePesertaFile(
      '01_example_team.md',
      `${revisedMd}| 9 | Cadangan 4 | \`EXMㆍSubThree\` | \`10000008\` | Masuk lagi | ✅ |
`
    );
    const third = await syncPesertaDir(db, pesertaDir);
    expect(third.ok).toBe(true);
    expect(third.playersSynced).toBe(9);
    const reactivated = await db.execute("SELECT id, status, roster_slot FROM players WHERE game_uid = '10000008'");
    expect(String(reactivated.rows[0]!.id)).toBe(p8Id);
    expect(String(reactivated.rows[0]!.status)).toBe('ACTIVE');
    expect(Number(reactivated.rows[0]!.roster_slot)).toBe(9);
  });

  it('rejects duplicate roster_slot numbers within the same team file', () => {
    const dupSlotMd = SIX_COLUMN_MD.replace('| 3 | Inti 3 |', '| 2 | Inti 3 |');
    const team = parsePesertaMarkdown(dupSlotMd, '01_dup_slot.md');
    const errors = validatePesertaTeams([team]);
    expect(errors.some((e) => e.message.includes('slot 2'))).toBe(true);
  });

  it('retries transient SQLITE_BUSY errors during transaction writes', async () => {
    writePesertaFile('01_example_team.md', SIX_COLUMN_MD);

    let txAttempts = 0;
    const proxiedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (...args: Parameters<Client['transaction']>) => {
            txAttempts++;
            if (txAttempts <= 2) {
              const err = new Error('SQLITE_BUSY: database is locked') as Error & { code: string };
              err.code = 'SQLITE_BUSY';
              throw err;
            }
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const res = await syncPesertaDir(proxiedDb, pesertaDir);
    expect(res.ok).toBe(true);
    expect(txAttempts).toBe(3);

    let helperCalls = 0;
    const helperVal = await withSqliteBusyRetry(
      async () => {
        helperCalls++;
        if (helperCalls < 2) {
          throw new Error('database is locked');
        }
        return 'ok';
      },
      { maxAttempts: 3, baseDelayMs: 1 }
    );
    expect(helperVal).toBe('ok');
    expect(helperCalls).toBe(2);
  });

  it('extracts long grouped Indonesian numbers whole, never truncated', () => {
    // 14-15 digit numbers grouped with a 5-digit last group (LV NIGHTMARE /
    // REVENGER BUTTERFLY captain numbers) used to match only partially.
    expect(extractAddresses('+62 895-3394-42669')).toEqual(['62895339442669']);
    expect(extractAddresses('+62 882-0102-19983')).toEqual(['62882010219983']);
    expect(extractAddresses('0895339442669')).toEqual(['62895339442669']);
    expect(extractAddresses('62882010219983')).toEqual(['62882010219983']);
    expect(extractAddresses('+62 812-0000-0001')).toEqual(['6281200000001']);
    // UIDs and other non-WA numbers are not captured.
    expect(extractAddresses('UID 14768450, HTM Rp 12.000')).toEqual([]);
  });

  it('repairs truncated primary identities left by the old phone regex', async () => {
    const longMd = SIX_COLUMN_MD.replace(/\+62 812-0000-0002/g, '+62 895-3394-42669')
      .replace(/081200000002/g, '0895339442669')
      .replace(/6281200000002/g, '62895339442669');
    writePesertaFile('01_example_team.md', longMd);
    const first = await syncPesertaDir(db, pesertaDir);
    expect(first.ok).toBe(true);

    // Simulate the old bug: truncated prefix row exists and is primary, plus
    // a stale delegate no peserta file references with the same damage.
    const now = new Date().toISOString();
    const delegate = await db.execute('SELECT delegate_id FROM teams LIMIT 1');
    const delegateId = String(delegate.rows[0].delegate_id);
    await db.execute({
      sql: 'UPDATE whatsapp_identities SET is_primary = 0 WHERE delegate_id = ?',
      args: [delegateId],
    });
    await db.execute({
      sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, source_chat_id, created_at)
            VALUES (?, ?, '628953394@s.whatsapp.net', 'JID', 1, NULL, NULL, ?)`,
      args: [randomUUID(), delegateId, now],
    });
    const staleId = randomUUID();
    await db.execute({
      sql: 'INSERT INTO delegates (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      args: [staleId, 'Stale Captain', 'ACTIVE', now, now],
    });
    for (const [addr, primary] of [
      ['628953344@s.whatsapp.net', 1],
      ['62895334441843@s.whatsapp.net', 0],
    ] as const) {
      await db.execute({
        sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, source_chat_id, created_at)
              VALUES (?, ?, ?, 'JID', ?, NULL, NULL, ?)`,
        args: [randomUUID(), staleId, addr, primary, now],
      });
    }

    const second = await syncPesertaDir(db, pesertaDir);
    expect(second.ok).toBe(true);

    const primaries = await db.execute(
      'SELECT raw_address FROM whatsapp_identities WHERE is_primary = 1 ORDER BY raw_address'
    );
    const addrs = primaries.rows.map((r) => String((r as Record<string, unknown>).raw_address));
    expect(addrs).toContain('62895339442669@s.whatsapp.net');
    expect(addrs).toContain('62895334441843@s.whatsapp.net');
    expect(addrs).not.toContain('628953394@s.whatsapp.net');
    expect(addrs).not.toContain('628953344@s.whatsapp.net');
  });
});

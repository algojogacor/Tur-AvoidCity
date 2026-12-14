/**
 * Flash Peak TMS - Manual Roster Sync CLI (Avoid City Tournament S1)
 *
 * Participants and rosters for the AVOID_CITY tournament are maintained
 * OFFLINE in Markdown files (peserta/*.md) following the schema documented in
 * docs/avoid-city/PESERTA_MD_FORMAT_EXAMPLE.md. This CLI parses those files
 * and upserts teams, delegates, WhatsApp identities, and players into
 * SQLite/Turso — WITHOUT wiping match history (no DELETEs: existing rows are
 * updated in place).
 *
 * Parser capabilities:
 * - Detects roster tables dynamically by header column names: supports both
 *   the 6-column table (No | Role | Nickname In-Game | UID | Keterangan |
 *   Status) and the 8-column variant (No | Role | Nama | Posisi |
 *   Nickname In-Game | UID | No. WA | Status).
 * - Skips empty *(Kosong)* rows.
 * - Normalizes phones: +62 812-0000-0001 / 081200000001 / 6281200000001 all
 *   resolve to the canonical 6281200000001 (+ JID form); @lid addresses are
 *   stored as LID identities.
 * - Rejects duplicate UIDs across teams (strict registered-UID enforcement,
 *   RULESBOOK.md §3.2).
 *
 * Usage:
 *   npm run sync-peserta -- --peserta-dir ./peserta
 *   tsx src/cli/sync_peserta.ts --peserta-dir <path> [--tournament <name>] [--db <url>] [--dry-run]
 *
 * The sync is idempotent: re-running with the same files updates the same
 * rows (no duplicates) and never removes teams/players that no longer appear.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../db/migrate.js';
import { createTournament } from '../competition/tournament.js';

// =============================================================================
// Markdown parsing
// =============================================================================

export interface PesertaPlayerRow {
  slot: number;
  nickname: string;
  uid: string | null;
  role: string;
  posisi: string | null;
  keterangan: string | null;
  whatsapp: string | null;
  statusText?: string | null;
  rosterType: 'STARTER' | 'SUBSTITUTE';
  position: 'GOALKEEPER' | 'OUTFIELD';
}

export interface PesertaTeamFile {
  fileName: string;
  slotNumber: number | null;
  teamName: string;
  teamCode: string | null;
  captainName: string | null;
  captainWhatsapp: string | null;
  delegateName: string | null;
  /** Normalized addresses: JID (628xxx@s.whatsapp.net), LID (xxx@lid), or PHONE. */
  delegateAddresses: string[];
  paymentLunas: boolean;
  registeredAt: string | null;
  players: PesertaPlayerRow[];
}

/** Strips markdown emphasis/backticks and trims. */
function cleanInline(raw: string): string {
  return raw
    .replace(/^[\s|]*/, '')
    .replace(/[\s|]*$/, '')
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .replace(/^\*(.*)\*$/, '$1')
    .replace(/^``([\s\S]*)``$/, '$1')
    .replace(/^`(.*)`$/, '$1')
    .trim();
}

/**
 * Normalizes an Indonesian phone number into the canonical 62-prefixed digit
 * string: "+62 812-0000-0001" / "081200000001" / "6281200000001" ->
 * "6281200000001". Returns null when the value is not a phone-ish number.
 */
export function normalizePhone(input: string): string | null {
  const value = input.trim();
  if (!value) return null;

  // LID / JID pass through untouched.
  if (value.includes('@lid') || value.includes('@s.whatsapp.net')) return value;

  const digits = value.replace(/[^\d]/g, '');
  if (!digits) return null;
  // A plausible Indonesian mobile number: 10-15 digits.
  if (digits.length < 9 || digits.length > 15) return null;

  if (digits.startsWith('62')) return digits;
  if (digits.startsWith('0')) return `62${digits.slice(1)}`;
  return null;
}

/**
 * Extracts every WhatsApp address mentioned in a field value, including
 * inline annotations like "+62 812-0000-0002 (`081200000002`, LID: `100...@lid`)".
 * Returns JIDs (628xxx@s.whatsapp.net), LIDs (xxx@lid), and canonical phones.
 */
export function extractAddresses(value: string): string[] {
  const found: string[] = [];

  const jids = value.match(/\d{7,}@s\.whatsapp\.net/gi) || [];
  found.push(...jids);

  const lids = value.match(/\d{7,}@lid/gi) || [];
  found.push(...lids);

  // Phones: +62xxx / 62xxx / 08xxx with optional spaces & dashes. The digit
  // run is matched maximally (grouped forms like +62 895-3394-42669 have a
  // 5-digit last group) and the trailing boundary also rejects a following
  // separator+digit, so a long number can never match only partially.
  const phones =
    value.match(/(?<!\d)(?:\+62|62|0)[\s-]?8(?:[\s-]?\d){6,13}(?!\d)(?![\s-]\d)/g) || [];
  for (const p of phones) {
    const normalized = normalizePhone(p);
    if (normalized) found.push(normalized);
  }

  return found.map((a) => a.toLowerCase());
}

/**
 * Splits "TEAM NAME (`CODE`)" / "TEAM NAME (CODE)" / "TEAM NAME `CODE`" into
 * the bare team name and its code.
 */
function splitTeamNameAndCode(value: string): { name: string; code: string | null } {
  const stripBackticks = (s: string) => s.replace(/^`+|`+$/g, '').trim();
  const cleanCode = (s: string) =>
    stripBackticks(s).replace(/^(?:kontak\/tag|tag|kode)\s*:\s*/i, '').replace(/`/g, '').trim() || null;

  // Trailing parenthesized code/tag, e.g. "`EXAMPLE TEAM` (`EXM`)" or "`RVG` (Kontak/Tag: `RVG ALLIANCE`)".
  const parenMatch = value.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (parenMatch && parenMatch[2]) {
    return { name: stripBackticks(parenMatch[1]!), code: cleanCode(parenMatch[2]) };
  }

  // Trailing backtick code without parentheses: "TEAM NAME `CODE`".
  const backtickMatch = value.match(/^(.*?)\s+`([^`]+)`\s*$/);
  if (backtickMatch && backtickMatch[2]) {
    return { name: stripBackticks(backtickMatch[1]!), code: cleanCode(backtickMatch[2]) };
  }

  return { name: stripBackticks(value), code: null };
}

/** Canonical JID form of a normalized phone (or the raw LID). */
function toJid(address: string): string {
  if (address.includes('@')) return address;
  return `${address}@s.whatsapp.net`;
}

function addressType(address: string): 'JID' | 'LID' | 'PHONE' {
  if (address.endsWith('@lid')) return 'LID';
  if (address.endsWith('@s.whatsapp.net')) return 'JID';
  return 'PHONE';
}

const KOSONG_RE = /^\*?\(?\s*(?:Kosong|kosong|Belum diisi|belum diisi|Menunggu|menunggu|-|—)\s*\)?\*?$/;

/**
 * Parses a single peserta Markdown team file.
 * Throws Error with a descriptive message (file name included) on malformed input.
 */
export function parsePesertaMarkdown(content: string, fileName = 'peserta.md'): PesertaTeamFile {
  const lines = content.split(/\r?\n/);

  // --- Team identity fields ---
  let teamName = '';
  let teamCode: string | null = null;
  let slotNumber: number | null = null;
  let captainName: string | null = null;
  let captainWhatsapp: string | null = null;
  let delegateName: string | null = null;
  const delegateRawAddresses: string[] = [];
  let paymentLunas = false;
  let registeredAt: string | null = null;

  // Field lines look like: "* **Nama Tim Resmi:** `EXAMPLE TEAM` (`EXM`)"
  // (with an optional Markdown list bullet prefix).
  const fieldRe = /^(?:[-*]\s*)?\*\*(.+?):\*\*\s*(.*)$/;
  for (const line of lines) {
    const m = line.match(fieldRe);
    if (!m) continue;
    const key = cleanInline(m[1]!).toLowerCase();
    const value = cleanInline(m[2]!);

    if (key === 'nama tim resmi') {
      // "EXAMPLE TEAM (`EXM`)" → name + code
      const split = splitTeamNameAndCode(value);
      teamName = split.name;
      teamCode = split.code;
    } else if (key === 'nomor slot') {
      const digits = value.replace(/[^\d]/g, '');
      slotNumber = digits ? Number(digits) : null;
    } else if (key === 'kapten tim' || key === 'kapten') {
      const cleaned = value.replace(/`/g, '').replace(/\*([^*]+)\*/g, '$1').trim();
      const nonPhone = cleaned.replace(/(?:\+?\d[\d\s()-]{6,})/g, '').trim();
      captainName = nonPhone ? cleaned : null;
    } else if (
      key === 'kapten / delegasi tim' ||
      key === 'kapten / delegasi wa' ||
      key === 'kapten / pic tim' ||
      key === 'kapten / delegasi'
    ) {
      const cleaned = value.replace(/`/g, '').replace(/\*([^*]+)\*/g, '$1').trim();
      const nonPhone = cleaned.replace(/(?:\+?\d[\d\s()-]{6,})/g, '').trim();
      captainName = nonPhone ? cleaned : null;
      if (!delegateName && nonPhone) {
        delegateName = cleaned;
      }
      delegateRawAddresses.push(...extractAddresses(value));
    } else if (
      key === 'nomor whatsapp kapten' ||
      key === 'nomor whatsapp kapten/delegasi' ||
      key === 'nomor whatsapp kapten / delegasi'
    ) {
      // Value may embed inline annotations: "+62 812-0000-0001 (`0812...`, LID: `...@lid`)".
      const extracted = extractAddresses(value);
      captainWhatsapp = extracted.find((a) => !a.endsWith('@lid')) || extracted[0] || null;
    } else if (
      key.startsWith('pendaftar / delegasi') ||
      key.startsWith('delegasi /') ||
      key === 'pendaftar' ||
      key === 'delegasi wa'
    ) {
      delegateRawAddresses.push(...extractAddresses(value));
      const cleaned = value.replace(/`/g, '').replace(/\*([^*]+)\*/g, '$1').trim();
      // Ignore pure phone/annotated-phone values like "+62 821-6388-5442 (082163885442)"
      const nonPhone = cleaned.replace(/(?:\+?\d[\d\s()-]{6,})/g, '').replace(/[()]/g, '').trim();
      if (!delegateName && nonPhone) {
        delegateName = cleaned;
      }
    } else if (
      key === 'nomor whatsapp pendaftar' ||
      key === 'phone jid pendaftar' ||
      key === 'whatsapp lid pendaftar' ||
      key === 'nomor whatsapp delegasi' ||
      key === 'nomor whatsapp' ||
      key === 'phone jid' ||
      key === 'whatsapp lid'
    ) {
      delegateRawAddresses.push(...extractAddresses(value));
    } else if (key.includes('status pembayaran') || key.includes('pembayaran htm')) {
      paymentLunas = /lunas/i.test(value);
    } else if (key === 'tanggal daftar') {
      registeredAt = value || null;
    }
  }

  // Fallback: team name from the H1 heading ("# 01. EXAMPLE TEAM (`EXM`)").
  if (!teamName) {
    const h1 = lines.find((l) => /^#\s+\d+\./.test(l.trim()));
    if (h1) {
      const stripped = cleanInline(h1.replace(/^#\s*[\d.]+\s*/, ''));
      const split = splitTeamNameAndCode(stripped);
      teamName = split.name;
      teamCode = teamCode || split.code;
    }
  }

  if (!teamName) {
    throw new Error(`${fileName}: nama tim tidak ditemukan (baris "* **Nama Tim Resmi:** ..." atau heading "# NN. NAMA TIM" wajib ada).`);
  }

  // Delegate fallback: use the captain's WhatsApp when no delegate address found.
  if (delegateRawAddresses.length === 0 && captainWhatsapp) {
    delegateRawAddresses.push(captainWhatsapp);
  }

  // Canonicalize delegate addresses: bare phones become JIDs; keep LIDs.
  const delegateAddresses = dedupeAddresses(delegateRawAddresses.map(toJid));

  // --- Roster table (dynamic header detection: 6-col or 8-col variants) ---
  const players: PesertaPlayerRow[] = [];
  const tableLineIdx = lines.findIndex((l) => isRosterHeaderRow(l));
  if (tableLineIdx === -1) {
    throw new Error(`${fileName}: tabel roster tidak ditemukan (harus ada header kolom "Nickname In-Game" dan "UID").`);
  }

  const headerCells = lines[tableLineIdx]!
    .split('|')
    .map((c) => cleanInline(c).toLowerCase());
  const col = (...names: string[]) => {
    for (const name of names) {
      const idx = headerCells.findIndex((c) => c.includes(name));
      if (idx !== -1) return idx;
    }
    return -1;
  };
  const noIdx = col('no', 'nomor');
  const roleIdx = col('role', 'peran');
  const posisiIdx = col('posisi');
  const nickIdx = col('nickname in-game', 'nickname', 'nick');
  const uidIdx = col('uid');
  const ketIdx = col('keterangan', 'ket');
  const waIdx = col('no. wa', 'no wa', 'whatsapp');
  const statusIdx = col('status');

  for (let i = tableLineIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes('|')) continue; // end of table (or blank line inside)

    const cells = line.split('|').map((c) => cleanInline(c));
    // Separator rows (| :-: | :--- | ...) contain no alphanumeric content.
    if (cells.every((c) => !/[a-zA-Z0-9]/.test(c))) continue;
    if (cells.length < 3) continue;

    const cellAt = (idx: number) => (idx >= 0 && idx < cells.length ? cells[idx] : '');
    const nickRaw = cellAt(nickIdx);
    if (!nickRaw || KOSONG_RE.test(nickRaw)) continue;

    const uidRaw = cellAt(uidIdx);
    const uid = uidRaw && !KOSONG_RE.test(uidRaw) && uidRaw !== '-' ? uidRaw.replace(/`/g, '').trim() : null;

    const role = cellAt(roleIdx);
    const posisi = cellAt(posisiIdx) || null;
    const keterangan = cellAt(ketIdx) || null;
    const whatsappRaw = cellAt(waIdx);
    const whatsapp = whatsappRaw ? normalizePhone(whatsappRaw) : null;
    const statusText = cellAt(statusIdx) || null;

    const slotDigits = cellAt(noIdx).replace(/[^\d]/g, '');
    const slot = slotDigits ? Number(slotDigits) : players.length + 1;

    const roleText = `${role} ${posisi ?? ''} ${keterangan ?? ''}`.toLowerCase();
    const isSubstitute = /cadangan|sub|substitute|cadel/i.test(roleText);
    const isGoalkeeper = /kiper|gk|goalkeeper|penjaga gawang/i.test(roleText) || (slot === 1 && !isSubstitute);

    players.push({
      slot,
      nickname: nickRaw,
      uid,
      role,
      posisi,
      keterangan,
      whatsapp,
      statusText,
      rosterType: isSubstitute ? 'SUBSTITUTE' : 'STARTER',
      position: isGoalkeeper ? 'GOALKEEPER' : 'OUTFIELD',
    });
  }

  return {
    fileName,
    slotNumber,
    teamName,
    teamCode,
    captainName,
    captainWhatsapp,
    delegateName,
    delegateAddresses,
    paymentLunas,
    registeredAt,
    players,
  };
}

function isRosterHeaderRow(line: string): boolean {
  const cells = line.toLowerCase().split('|');
  const joined = cells.join(' ');
  return line.includes('|') && joined.includes('nickname') && joined.includes('uid');
}

function dedupeAddresses(addresses: string[]): string[] {
  return Array.from(new Set(addresses.map((a) => a.toLowerCase())));
}

// =============================================================================
// Validation (duplicate UIDs across teams)
// =============================================================================

export interface SyncValidationError {
  file: string;
  message: string;
}

/** Validates cross-file uniqueness of UIDs and nicknames before writing. */
export function validatePesertaTeams(
  teams: PesertaTeamFile[]
): SyncValidationError[] {
  const errors: SyncValidationError[] = [];
  const uidOwners = new Map<string, string>();
  const nickOwners = new Map<string, string>();

  for (const team of teams) {
    const teamSlots = new Set<number>();
    for (const p of team.players) {
      if (!Number.isInteger(p.slot) || p.slot < 1 || p.slot > 10) {
        errors.push({
          file: team.fileName,
          message: `Slot ${p.slot} (${p.nickname}) tidak valid: roster_slot harus antara 1 dan 10.`,
        });
      } else if (teamSlots.has(p.slot)) {
        errors.push({
          file: team.fileName,
          message: `Nomor slot ${p.slot} muncul lebih dari satu kali di roster tim ${team.teamName}.`,
        });
      } else {
        teamSlots.add(p.slot);
      }

      const nickKey = p.nickname.normalize('NFC').toLowerCase();
      const existingNickTeam = nickOwners.get(nickKey);
      if (existingNickTeam && existingNickTeam !== team.teamName) {
        errors.push({
          file: team.fileName,
          message: `Nickname "${p.nickname}" terdaftar ganda antar tim: ${existingNickTeam} dan ${team.teamName}.`,
        });
      } else if (!existingNickTeam) {
        nickOwners.set(nickKey, team.teamName);
      }

      if (p.uid) {
        const existingUidTeam = uidOwners.get(p.uid);
        if (existingUidTeam && existingUidTeam !== team.teamName) {
          errors.push({
            file: team.fileName,
            message: `UID ${p.uid} (${p.nickname}) duplikat: sudah dipakai di tim ${existingUidTeam} dan ${team.teamName}. Setiap UID hanya boleh terdaftar di 1 tim (RULESBOOK §3.2).`,
          });
        } else if (!existingUidTeam) {
          uidOwners.set(p.uid, team.teamName);
        } else {
          // Same team, duplicate UID within the file.
          errors.push({
            file: team.fileName,
            message: `UID ${p.uid} muncul lebih dari satu kali di roster tim ${team.teamName}.`,
          });
        }
      }
    }
  }
  return errors;
}

// =============================================================================
// Database sync (idempotent upserts, no deletions)
// =============================================================================

export interface SyncResult {
  ok: boolean;
  tournamentId: string;
  tournamentName: string;
  createdTournament: boolean;
  teamsSynced: number;
  playersSynced: number;
  delegatesSynced: number;
  pendingRosterTeams: string[];
  skippedDuplicates: string[];
  errors: SyncValidationError[];
}

export interface SyncPesertaOptions {
  tournamentName?: string;
  dryRun?: boolean;
  /** Skip rows whose Status cell explicitly marks them as "duplikat" or "revisi". */
  skipFlaggedDuplicates?: boolean;
}

type DbExecutor = Pick<Client, 'execute'>;

const SQLITE_BUSY_MAX_ATTEMPTS = 6;
const SQLITE_BUSY_BASE_DELAY_MS = 150;

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.toUpperCase() === 'SQLITE_BUSY') {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked/i.test(message);
}

export async function withSqliteBusyRetry<T>(
  fn: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number }
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? SQLITE_BUSY_MAX_ATTEMPTS;
  const baseDelayMs = options?.baseDelayMs ?? SQLITE_BUSY_BASE_DELAY_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isSqliteBusyError(err) || attempt === maxAttempts - 1) {
        throw err;
      }
      const delayMs =
        Math.min(2000, baseDelayMs * 2 ** attempt) + Math.floor(Math.random() * 100);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

async function configureSqliteBusyTimeout(db: Client, dbUrl?: string): Promise<void> {
  if (dbUrl && /^(?:libsql|https?):/i.test(dbUrl)) return;
  try {
    await db.execute('PRAGMA busy_timeout = 10000;');
  } catch {
    // Ignore when transport does not support PRAGMA; retry handles contention.
  }
}

async function findOrCreateDelegate(
  db: DbExecutor,
  displayName: string,
  addresses: string[]
): Promise<string> {
  // Reuse an existing delegate bound to ANY of the given addresses.
  for (const address of addresses) {
    const res = await db.execute({
      sql: 'SELECT delegate_id FROM whatsapp_identities WHERE raw_address = ? LIMIT 1',
      args: [address],
    });
    if (res.rows.length > 0) {
      const delegateId = String((res.rows[0] as Record<string, unknown>).delegate_id);
      if (displayName) {
        await db.execute({
          sql: 'UPDATE delegates SET display_name = ?, updated_at = ? WHERE id = ?',
          args: [displayName, new Date().toISOString(), delegateId],
        });
      }
      // Attach any missing identities to the SAME delegate (alias merge by evidence).
      await attachIdentities(db, delegateId, addresses);
      return delegateId;
    }
  }

  // New delegate.
  const delegateId = randomUUID();
  const now = new Date().toISOString();
  await db.execute({
    sql: 'INSERT INTO delegates (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    args: [delegateId, displayName, 'ACTIVE', now, now],
  });
  await attachIdentities(db, delegateId, addresses);
  return delegateId;
}

async function attachIdentities(db: DbExecutor, delegateId: string, addresses: string[]): Promise<void> {
  const now = new Date().toISOString();
  // JID addresses come first (primary); LIDs after (aliases).
  const sorted = [...addresses].sort((a, b) => (a.endsWith('@lid') ? 1 : 0) - (b.endsWith('@lid') ? 1 : 0));
  for (let idx = 0; idx < sorted.length; idx++) {
    const address = sorted[idx]!;
    const exists = await db.execute({
      sql: 'SELECT id FROM whatsapp_identities WHERE raw_address = ? LIMIT 1',
      args: [address],
    });
    if (exists.rows.length > 0) continue;
    await db.execute({
      sql: `INSERT INTO whatsapp_identities (id, delegate_id, raw_address, address_type, is_primary, verified_at, source_chat_id, created_at)
            VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
      args: [randomUUID(), delegateId, address, addressType(address), idx === 0 ? 1 : 0, now],
    });
  }
  // Re-assert the primary identity on every sync: older syncs could leave a
  // truncated number (prefix of the full one) as primary. Demote the rest of
  // this delegate's identities; rows are kept as aliases, never deleted.
  const primary = sorted[0];
  if (primary) {
    const owned = await db.execute({
      sql: 'SELECT id FROM whatsapp_identities WHERE delegate_id = ? AND raw_address = ? LIMIT 1',
      args: [delegateId, primary],
    });
    if (owned.rows.length > 0) {
      await db.execute({
        sql: 'UPDATE whatsapp_identities SET is_primary = 0 WHERE delegate_id = ?',
        args: [delegateId],
      });
      await db.execute({
        sql: 'UPDATE whatsapp_identities SET is_primary = 1 WHERE id = ?',
        args: [String((owned.rows[0] as Record<string, unknown>).id)],
      });
    }
  }
}

/**
 * Repairs primary identities truncated by the old phone regex: when a
 * delegate's primary JID digits are a strict prefix of a longer JID owned by
 * the same delegate, the longer (full) number becomes primary and the
 * truncated row is demoted to an alias (kept, never deleted). Covers stale
 * delegate rows that no current peserta file references anymore.
 */
async function repairTruncatedPrimaryIdentities(db: DbExecutor): Promise<void> {
  const res = await db.execute(
    "SELECT id, delegate_id, raw_address, is_primary FROM whatsapp_identities WHERE address_type = 'JID'"
  );
  const byDelegate = new Map<string, { id: string; digits: string; isPrimary: boolean }[]>();
  for (const row of res.rows) {
    const r = row as Record<string, unknown>;
    const digits = String(r.raw_address).replace(/@.*$/, '');
    if (!/^\d+$/.test(digits)) continue;
    const list = byDelegate.get(String(r.delegate_id)) || [];
    list.push({ id: String(r.id), digits, isPrimary: Number(r.is_primary) === 1 });
    byDelegate.set(String(r.delegate_id), list);
  }
  for (const [delegateId, identities] of byDelegate) {
    const truncated = identities.find(
      (i) => i.isPrimary && identities.some((o) => o.id !== i.id && o.digits.length > i.digits.length && o.digits.startsWith(i.digits))
    );
    if (!truncated) continue;
    const full = identities
      .filter((o) => o.digits.length > truncated.digits.length && o.digits.startsWith(truncated.digits))
      .sort((a, b) => b.digits.length - a.digits.length)[0]!;
    await db.execute({
      sql: 'UPDATE whatsapp_identities SET is_primary = 0 WHERE delegate_id = ?',
      args: [delegateId],
    });
    await db.execute({
      sql: 'UPDATE whatsapp_identities SET is_primary = 1 WHERE id = ?',
      args: [full.id],
    });
  }
}

function nicknameSearchKey(nickname: string): string {
  return nickname.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function resolveInGameDelegateDisplay(team: PesertaTeamFile): string {
  const captainPlayer = team.players.find((p) =>
    /\b(?:kapten|ketua|captain)\b|\(c\)/i.test(`${p.role} ${p.keterangan ?? ''}`)
  );
  const addressPhones = new Set(
    team.delegateAddresses.map((a) => a.replace(/@.*$/, '')).filter((d) => /^\d+$/.test(d))
  );
  const waMatchedPlayer = team.players.find(
    (p) => p.whatsapp && addressPhones.has(p.whatsapp)
  );
  const waDelegatePlayer = team.players.find(
    (p) =>
      (/\b(?:delegasi|pendaftar)\b/i.test(`${p.role} ${p.keterangan ?? ''}`) ||
        (p.whatsapp && addressPhones.has(p.whatsapp))) &&
      p.nickname !== captainPlayer?.nickname
  );

  const primaryNick = captainPlayer?.nickname || waMatchedPlayer?.nickname;
  if (primaryNick) {
    return waDelegatePlayer && waDelegatePlayer.nickname !== primaryNick
      ? `${primaryNick} (Delegasi: ${waDelegatePlayer.nickname})`
      : primaryNick;
  }

  const cleanCaptain = team.captainName?.trim() || null;
  const cleanDelegate = team.delegateName?.trim() || null;
  const rawFallback = cleanCaptain || cleanDelegate || team.teamName;
  return (
    rawFallback
      .replace(/\s*\*?\([^)]*(?:nama wa|wa tersimpan|nama kapten|divisi)[^)]*\)\*?/gi, '')
      .trim() || rawFallback
  );
}

/**
 * Upserts one team (identity + delegate + roster) into the tournament.
 * Never deletes: players absent from the Markdown are marked `REPLACED` so match
 * history / statistics remain intact while freeing `idx_players_active_team_slot`
 * for replacements and slot shifts/swaps.
 */
async function upsertTeam(db: DbExecutor, tournamentId: string, team: PesertaTeamFile): Promise<number> {
  const now = new Date().toISOString();

  // 1. Delegate (prefer in-game captain/delegate nickname from roster).
  const resolvedDelegateDisplay = resolveInGameDelegateDisplay(team);
  const delegateId = await findOrCreateDelegate(
    db,
    resolvedDelegateDisplay,
    team.delegateAddresses.length > 0 ? team.delegateAddresses : []
  );

  // 2. Team (unique per tournament by name).
  const teamRes = await db.execute({
    sql: 'SELECT id FROM teams WHERE tournament_id = ? AND LOWER(team_name) = LOWER(?) LIMIT 1',
    args: [tournamentId, team.teamName],
  });
  let teamId: string;
  if (teamRes.rows.length > 0) {
    teamId = String(teamRes.rows[0].id);
    await db.execute({
      sql: `UPDATE teams SET team_code = ?, delegate_id = ?, registration_status = ?, updated_at = ? WHERE id = ?`,
      args: [team.teamCode, delegateId, team.paymentLunas ? 'VERIFIED' : 'PENDING', now, teamId],
    });
  } else {
    teamId = randomUUID();
    await db.execute({
      sql: `INSERT INTO teams (id, tournament_id, organization_name, division_name, team_name, team_code, delegate_id, registration_status, created_at, updated_at)
            VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      args: [teamId, tournamentId, team.teamName, team.teamCode, delegateId, team.paymentLunas ? 'VERIFIED' : 'PENDING', now, now],
    });
  }

  // 3a. Resolve each player before mutating slots (prefer game_uid over nickname_nfc).
  const resolvedPlayers: Array<{
    player: PesertaPlayerRow;
    nicknameNfc: string;
    existingId: string | null;
  }> = [];
  for (const p of team.players) {
    const nicknameNfc = p.nickname.normalize('NFC');
    let existingRes = p.uid
      ? await db.execute({
          sql: `SELECT id, team_id FROM players WHERE tournament_id = ? AND game_uid = ? LIMIT 1`,
          args: [tournamentId, p.uid],
        })
      : { rows: [] as Array<Record<string, unknown>> };

    if (existingRes.rows.length === 0) {
      existingRes = await db.execute({
        sql: `SELECT id, team_id FROM players WHERE tournament_id = ? AND nickname_nfc = ? LIMIT 1`,
        args: [tournamentId, nicknameNfc],
      });
    }

    let existingId: string | null = null;
    if (existingRes.rows.length > 0) {
      const row = existingRes.rows[0] as Record<string, unknown>;
      const existingTeamId = String(row.team_id);
      if (existingTeamId !== teamId) {
        const otherTeamRes = await db.execute({
          sql: 'SELECT team_name FROM teams WHERE id = ? LIMIT 1',
          args: [existingTeamId],
        });
        const otherTeamName = otherTeamRes.rows.length > 0 ? String(otherTeamRes.rows[0].team_name) : existingTeamId;
        throw new Error(
          `${team.fileName}: pemain "${p.nickname}" sudah terdaftar di tim ${otherTeamName}. 1 pemain hanya boleh membela 1 tim.`
        );
      }
      existingId = String(row.id);
    }

    resolvedPlayers.push({ player: p, nicknameNfc, existingId });
  }

  // 3b. Mark all existing active players of this team as REPLACED within the
  // transaction before activating/inserting the current roster. Removed players
  // remain REPLACED (preserving stats), while retained players moving/swapping
  // slots will not collide with idx_players_active_team_slot.
  await db.execute({
    sql: `UPDATE players SET status = 'REPLACED', updated_at = ? WHERE team_id = ? AND status != 'REPLACED'`,
    args: [now, teamId],
  });

  // 3c. Activate existing rows or insert new players into their target slots.
  let playerCount = 0;
  for (const { player: p, nicknameNfc, existingId } of resolvedPlayers) {
    if (existingId) {
      await db.execute({
        sql: `UPDATE players SET team_id = ?, nickname_raw = ?, nickname_nfc = ?, nickname_search_key = ?, position = ?, roster_slot = ?, roster_type = ?, game_uid = ?, status = 'ACTIVE', updated_at = ?
              WHERE id = ?`,
        args: [teamId, p.nickname, nicknameNfc, nicknameSearchKey(p.nickname), p.position, p.slot, p.rosterType, p.uid, now, existingId],
      });
    } else {
      await db.execute({
        sql: `INSERT INTO players (id, tournament_id, team_id, nickname_raw, nickname_nfc, nickname_search_key, position, roster_slot, roster_type, status, game_uid, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        args: [randomUUID(), tournamentId, teamId, p.nickname, nicknameNfc, nicknameSearchKey(p.nickname), p.position, p.slot, p.rosterType, p.uid, now, now],
      });
    }
    playerCount++;
  }

  return playerCount;
}

/**
 * Parses all .md files in a peserta directory and syncs them into the
 * database. Validation (duplicate UIDs / nicknames across teams) happens for
 * the WHOLE directory before any write, so a bad file aborts the sync safely.
 */
export async function syncPesertaDir(
  db: Client,
  pesertaDir: string,
  options?: SyncPesertaOptions
): Promise<SyncResult> {
  if (!existsSync(pesertaDir)) {
    throw new Error(`Direktori peserta tidak ditemukan: ${pesertaDir}`);
  }

  const files = readdirSync(pesertaDir)
    .filter((f) => {
      const lower = f.toLowerCase();
      return lower.endsWith('.md') && lower !== 'readme.md' && !f.startsWith('_');
    })
    .sort();
  if (files.length === 0) {
    throw new Error(`Tidak ada file tim .md di direktori ${pesertaDir}`);
  }

  // 1. Parse all files.
  const teams: PesertaTeamFile[] = [];
  const skippedDuplicates: string[] = [];
  for (const file of files) {
    const content = readFileSync(path.join(pesertaDir, file), 'utf8');
    const parsed = parsePesertaMarkdown(content, file);
    if (options?.skipFlaggedDuplicates) {
      const kept: PesertaPlayerRow[] = [];
      for (const p of parsed.players) {
        if (p.statusText && /duplikat|revisi/i.test(p.statusText)) {
          skippedDuplicates.push(`[${parsed.fileName}] ${p.nickname}${p.uid ? ` (${p.uid})` : ''} — status: ${p.statusText}`);
        } else {
          kept.push(p);
        }
      }
      parsed.players = kept;
    }
    teams.push(parsed);
  }

  const pendingRosterTeams = teams.filter((t) => t.players.length === 0).map((t) => t.teamName);

  // 2. Cross-team validation (duplicate UIDs, duplicate nicknames).
  const errors = validatePesertaTeams(teams);
  if (errors.length > 0) {
    return {
      ok: false,
      tournamentId: '',
      tournamentName: options?.tournamentName || '',
      createdTournament: false,
      teamsSynced: 0,
      playersSynced: 0,
      delegatesSynced: 0,
      pendingRosterTeams,
      skippedDuplicates,
      errors,
    };
  }

  if (options?.dryRun) {
    return {
      ok: true,
      tournamentId: '',
      tournamentName: options?.tournamentName || '',
      createdTournament: false,
      teamsSynced: teams.length,
      playersSynced: teams.reduce((acc, t) => acc + t.players.length, 0),
      delegatesSynced: teams.length,
      pendingRosterTeams,
      skippedDuplicates,
      errors: [],
    };
  }

  // 3 & 4. Resolve target tournament and upsert all teams in one atomic write
  // transaction (with SQLITE_BUSY retry when the bot holds the DB briefly).
  const { tournamentId, tournamentName, createdTournament, playersSynced } =
    await withSqliteBusyRetry(async () => {
      const tx = await db.transaction('write');
      try {
        let resolvedTournamentId = '';
        let resolvedTournamentName = options?.tournamentName || 'AVOID CITY TOURNAMENT S1';
        let created = false;
        if (options?.tournamentName) {
          const existing = await tx.execute({
            sql: 'SELECT id FROM tournaments WHERE LOWER(name) = LOWER(?) ORDER BY created_at DESC LIMIT 1',
            args: [options.tournamentName],
          });
          if (existing.rows.length > 0) {
            resolvedTournamentId = String(existing.rows[0].id);
          }
        } else {
          const existing = await tx.execute(
            "SELECT id, name FROM tournaments WHERE status NOT IN ('COMPLETED', 'ARCHIVED') ORDER BY created_at DESC LIMIT 1"
          );
          if (existing.rows.length > 0) {
            resolvedTournamentId = String(existing.rows[0].id);
            resolvedTournamentName = String(existing.rows[0].name);
          }
        }

        if (!resolvedTournamentId) {
          const tournament = await createTournament(tx as unknown as Client, {
            name: resolvedTournamentName,
            format: 'AVOID_CITY',
          });
          resolvedTournamentId = tournament.id;
          created = true;
        }

        let totalPlayers = 0;
        for (const team of teams) {
          totalPlayers += await upsertTeam(tx, resolvedTournamentId, team);
        }
        await repairTruncatedPrimaryIdentities(tx);

        await tx.commit();
        return {
          tournamentId: resolvedTournamentId,
          tournamentName: resolvedTournamentName,
          createdTournament: created,
          playersSynced: totalPlayers,
        };
      } catch (err) {
        try {
          await tx.rollback();
        } catch {
          // Ignore rollback error if transaction was already closed by SQLite.
        }
        throw err;
      }
    });

  return {
    ok: true,
    tournamentId,
    tournamentName,
    createdTournament,
    teamsSynced: teams.length,
    playersSynced,
    delegatesSynced: teams.length,
    pendingRosterTeams,
    skippedDuplicates,
    errors: [],
  };
}

// =============================================================================
// CLI entry
// =============================================================================

function parseCliArgs(argv: string[]): {
  pesertaDir?: string;
  tournamentName?: string;
  dbUrl?: string;
  dryRun: boolean;
  skipFlaggedDuplicates: boolean;
} {
  const out: {
    pesertaDir?: string;
    tournamentName?: string;
    dbUrl?: string;
    dryRun: boolean;
    skipFlaggedDuplicates: boolean;
  } = { dryRun: false, skipFlaggedDuplicates: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--peserta-dir') {
      out.pesertaDir = argv[++i];
    } else if (arg.startsWith('--peserta-dir=')) {
      out.pesertaDir = arg.slice('--peserta-dir='.length);
    } else if (arg === '--tournament') {
      out.tournamentName = argv[++i];
    } else if (arg.startsWith('--tournament=')) {
      out.tournamentName = arg.slice('--tournament='.length);
    } else if (arg === '--db') {
      out.dbUrl = argv[++i];
    } else if (arg.startsWith('--db=')) {
      out.dbUrl = arg.slice('--db='.length);
    } else if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--skip-flagged-duplicates') {
      out.skipFlaggedDuplicates = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: tsx src/cli/sync_peserta.ts --peserta-dir <path> [--tournament <name>] [--db <url>] [--dry-run] [--skip-flagged-duplicates]',
          '',
          'Options:',
          '  --peserta-dir <path>         Directory containing peserta/*.md team files (required)',
          '  --tournament <name>          Target tournament name (default: active tournament or "AVOID CITY TOURNAMENT S1")',
          '  --db <url>                   Database URL (default: TURSO_DATABASE_URL env or file:local.sqlite)',
          '  --dry-run                    Validate files without writing to the database',
          '  --skip-flagged-duplicates    Skip rows whose Status column marks duplikat/revisi',
        ].join('\n')
      );
      process.exit(0);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.pesertaDir) {
    console.error('Error: --peserta-dir <path> wajib diisi. Contoh: npm run sync-peserta -- --peserta-dir ./peserta');
    process.exit(1);
  }

  const dbUrl = args.dbUrl || process.env.TURSO_DATABASE_URL || (args.dryRun ? ':memory:' : 'file:local.sqlite');
  const db: Client = createClient({
    url: dbUrl,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });

  await configureSqliteBusyTimeout(db, dbUrl);

  try {
    const migrationResult = await withSqliteBusyRetry(() => runMigrations(db));
    if (migrationResult.applied.length > 0) {
      console.log(`[DB] Applied ${migrationResult.applied.length} migration(s): ${migrationResult.applied.join(', ')}`);
    }
  } catch (err) {
    console.error('[DB] Migration failed, aborting sync:', err instanceof Error ? err.message : err);
    db.close();
    process.exit(1);
  }

  try {
    const result = await syncPesertaDir(db, args.pesertaDir, {
      tournamentName: args.tournamentName,
      dryRun: args.dryRun,
      skipFlaggedDuplicates: args.skipFlaggedDuplicates,
    });

    if (!result.ok) {
      console.error('❌ Sync GAGAL — validasi menemukan error (tidak ada data yang ditulis):');
      for (const e of result.errors) {
        console.error(`  • [${e.file}] ${e.message}`);
      }
      db.close();
      process.exit(1);
    }

    if (args.dryRun) {
      console.log(`✅ Dry-run valid: ${result.teamsSynced} tim, ${result.playersSynced} pemain (tidak ada penulisan data).`);
    } else {
      console.log('✅ Sync peserta berhasil:');
      console.log(`   Turnamen: ${result.tournamentName}${result.createdTournament ? ' (baru dibuat, format AVOID_CITY)' : ''}`);
      console.log(`   Tim disinkronkan: ${result.teamsSynced}`);
      console.log(`   Pemain disinkronkan: ${result.playersSynced}`);
      console.log('   Riwayat pertandingan & statistik TIDAK dihapus (upsert aman).');
    }
    if (result.skippedDuplicates.length > 0) {
      console.log(`⚠️ Baris dilewati (status duplikat/revisi):`);
      for (const s of result.skippedDuplicates) {
        console.log(`   • ${s}`);
      }
    }
    if (result.pendingRosterTeams.length > 0) {
      console.log(`⏳ Roster masih menunggu data (0 pemain): ${result.pendingRosterTeams.join(', ')}`);
    }
  } catch (err) {
    console.error('❌ Sync gagal:', err instanceof Error ? err.message : err);
    db.close();
    process.exit(1);
  }

  db.close();
}

const isDirectRun = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(argv1)).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error('[Fatal]', err);
    process.exit(1);
  });
}

// Re-exported for tests (keeps vitest from executing main()).
export { main as runSyncPesertaCli };

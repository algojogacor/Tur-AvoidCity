import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../../src/db/migrate.js';
import { createApp, type FlashPeakApp } from '../../src/index.js';
import { createTournament } from '../../src/competition/tournament.js';
import { recordSeriesGameResult } from '../../src/competition/series.js';
import type { NormalizedMessage } from '../../src/whatsapp/types.js';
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

function makeMessage(text: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  const id = randomUUID();
  const now = new Date().toISOString();
  return {
    id,
    provider_message_key: `key-${id}`,
    chat_id: '120363415044454536@g.us',
    sender_raw_address: '6289505630895@s.whatsapp.net',
    sender_normalized_address: '6289505630895@s.whatsapp.net',
    address_type: 'JID',
    is_from_me: false,
    participant: '6289505630895@s.whatsapp.net',
    push_name: 'Arya',
    message_timestamp: now,
    received_at: now,
    message_type: 'TEXT',
    text_body: text,
    caption: null,
    reply_to_key: null,
    quoted_participant: null,
    quoted_text: null,
    media_metadata: null,
    raw_message: {},
    ...overrides,
  };
}

describe('Avoid City Bracket Commands & Trigger Integration', () => {
  let db: Client;
  let tournamentId: string;
  let sentTexts: { chatId: string; text: string }[];
  let sentImages: { chatId: string; buffer: Buffer; caption?: string; mimetype?: string }[];
  let app: FlashPeakApp;
  let mockSender: WhatsAppSender;

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    await runMigrations(db);
    const t = await createTournament(db, {
      name: 'AVOID CITY TOURNAMENT S1',
      format: 'AVOID_CITY',
    });
    tournamentId = t.id;

    const now = new Date().toISOString();
    for (let i = 0; i < OFFICIAL_17_TEAMS.length; i++) {
      await db.execute({
        sql: `INSERT INTO teams (id, tournament_id, team_name, team_code, registration_status, created_at, updated_at)
              VALUES (?, ?, ?, ?, 'VERIFIED', ?, ?)`,
        args: [randomUUID(), tournamentId, OFFICIAL_17_TEAMS[i]!, `AC${i + 1}`, now, now],
      });
    }

    sentTexts = [];
    sentImages = [];
    mockSender = {
      sendText: vi.fn(async (chatId: string, text: string) => {
        sentTexts.push({ chatId, text });
      }),
      sendQuote: vi.fn(async (chatId: string, text: string) => {
        sentTexts.push({ chatId, text });
      }),
      sendImage: vi.fn(async (chatId: string, buffer: Buffer, opts?: { caption?: string; mimetype?: string }) => {
        sentImages.push({ chatId, buffer, caption: opts?.caption, mimetype: opts?.mimetype });
      }),
    } as unknown as WhatsAppSender;

    app = createApp({
      db,
      sender: mockSender,
      centralGroupJid: '120363415044454536@g.us',
      organizerJid: '6289505630895@s.whatsapp.net',
    });
  });

  afterEach(() => {
    app.stop();
    db.close();
    delete process.env.BRACKET_PYTHON_BIN;
  });

  async function runInbound(text: string, overrides: Partial<NormalizedMessage> = {}) {
    const res = await app.handleInboundMessage(makeMessage(text, overrides));
    if (res.postReply) {
      await res.postReply();
    }
    return res;
  }

  it('handles !bracket before draw, auto-sends once on !draw, skips duplicate !draw, and responds to !bracket / !bagan gambar / !bagangambar / !claimwo / !kores / !startknockout', async () => {
    // 1. Before !draw, !bracket rejects cleanly without image
    const preDraw = await runInbound('!bracket', {
      sender_raw_address: '628111111111@s.whatsapp.net',
      sender_normalized_address: '628111111111@s.whatsapp.net',
      participant: '628111111111@s.whatsapp.net',
    });
    expect(preDraw.replyText).toContain('!draw');
    expect(sentImages).toHaveLength(0);

    // 2. First !draw emits bracket text and triggers auto-PNG
    const drawRes = await runInbound('!draw');
    expect(drawRes.commandResult?.success).toBe(true);
    expect(sentTexts.some((t) => t.text.includes('AVOID CITY'))).toBe(true);
    expect(sentImages).toHaveLength(1);
    expect(sentImages[0]!.mimetype).toBe('image/png');
    expect(sentImages[0]!.buffer.readUInt32BE(16)).toBe(1920);
    expect(sentImages[0]!.buffer.readUInt32BE(20)).toBe(1080);

    // 3. Re-running !draw does NOT emit a duplicate PNG
    const secondDraw = await runInbound('!draw');
    expect(secondDraw.commandResult?.success).toBe(true);
    expect(secondDraw.postReply).toBeUndefined();
    expect(sentImages).toHaveLength(1);

    // 4. Explicit !bracket, !bagan gambar, and !bagangambar work for any participant without modifying DB
    for (const cmd of ['!bracket', '!bagan gambar', '!bagangambar']) {
      const res = await runInbound(cmd, {
        sender_raw_address: '628111111111@s.whatsapp.net',
        sender_normalized_address: '628111111111@s.whatsapp.net',
        participant: '628111111111@s.whatsapp.net',
      });
      expect(res.commandResult?.success).toBe(true);
      expect(res.replyText).toBeUndefined();
    }
    expect(sentImages).toHaveLength(4);

    // Verify group_draws only still has the 1 AVOID_CITY_24_BESAR row
    const drawsCnt = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM group_draws WHERE tournament_id = ?`,
      args: [tournamentId],
    });
    expect(Number((drawsCnt.rows[0] as Record<string, unknown>).cnt)).toBe(1);

    // 5. Complete R24 via !claimwo (1 WO) + !kores (remaining 4 BO1 matches) -> each change emits updated PNG
    const r24Res = await db.execute({
      sql: `SELECT f.id AS fixture_id, ta.team_name AS team_a_name, tb.team_name AS team_b_name
            FROM fixtures f
            JOIN teams ta ON f.team_a_id = ta.id
            JOIN teams tb ON f.team_b_id = tb.id
            WHERE f.tournament_id = ? AND f.round_code = 'ROUND_OF_24'
            ORDER BY f.created_at ASC, f.rowid ASC`,
      args: [tournamentId],
    });
    expect(r24Res.rows).toHaveLength(5);

    const woRow = r24Res.rows[0] as Record<string, unknown>;
    const countBeforeWo = sentImages.length;
    const woRes = await runInbound(`!claimwo ${String(woRow.fixture_id)} ${String(woRow.team_b_name)}`);
    expect(woRes.commandResult?.success).toBe(true);
    expect(sentImages).toHaveLength(countBeforeWo + 1);

    for (let i = 1; i < r24Res.rows.length; i++) {
      const fId = String((r24Res.rows[i] as Record<string, unknown>).fixture_id);
      const countBeforeRes = sentImages.length;
      const m1Res = await runInbound(`!kores ${fId} 1 3-1`);
      expect(m1Res.commandResult?.success).toBe(true);
      expect(sentImages).toHaveLength(countBeforeRes + 1);
      const m2Res = await runInbound(`!kores ${fId} 2 0-0`);
      expect(m2Res.commandResult?.success).toBe(true);
      expect(sentImages).toHaveLength(countBeforeRes + 2);
    }

    // 6. !startknockout advances to 12 Besar and auto-emits updated PNG
    const countBeforeAdv = sentImages.length;
    const advRes = await runInbound('!startknockout');
    expect(advRes.commandResult?.success).toBe(true);
    expect(sentImages).toHaveLength(countBeforeAdv + 1);

    // 7. Complete all 12 Besar games (BO2: M1 + M2), advance with !startknockout when renderer fails -> must NEVER fail official command
    const r12Series = await db.execute({
      sql: `SELECT s.id AS series_id FROM fixtures f JOIN series s ON s.fixture_id = f.id
            WHERE f.tournament_id = ? AND f.round_code = 'ROUND_OF_12'`,
      args: [tournamentId],
    });
    for (const r of r12Series.rows) {
      const sId = String((r as Record<string, unknown>).series_id);
      await recordSeriesGameResult(db, {
        series_id: sId,
        game_number: 1,
        team_a_score: 2,
        team_b_score: 0,
      });
      await recordSeriesGameResult(db, {
        series_id: sId,
        game_number: 2,
        team_a_score: 1,
        team_b_score: 0,
      });
    }

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.BRACKET_PYTHON_BIN = 'definitely-missing-python-exe';
    const beforeBrokenCount = sentImages.length;
    const advMiniRes = await runInbound('!startknockout');
    expect(advMiniRes.commandResult?.success).toBe(true);
    expect(advMiniRes.replyText).toContain('6 Besar');
    // Official text still went out even though render failed non-blockingly
    expect(sentImages).toHaveLength(beforeBrokenCount);
    errSpy.mockRestore();
  }, 45_000);
});

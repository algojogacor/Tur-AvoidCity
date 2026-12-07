# Avoid City Tournament S1 — Dual-Mode Operations & Isolation Runbook

This fork (`Tur-AvoidCity`) runs the **Avoid City Tournament S1** bot *next to*
the live Gojiha bot on the same VM. The two bots must never collide: separate
WhatsApp session, separate central group, separate organizer identity, and
separate database. All isolation is driven by environment variables — there is
no shared mutable state between the two deployments.

## 1. Isolation matrix (env vars)

| Concern | Env var | Gojiha value (example) | Avoid City value (example) |
|---|---|---|---|
| Baileys auth state / session | `WA_AUTH_STATE_DIR` | `./auth_state` | `./auth_state_avoidcity` |
| Central tournament group | `WA_CENTRAL_GROUP_JID` | `120363000000000000@g.us` | `120363000000000001@g.us` |
| Organizer identity | `WA_ORGANIZER_JID` / `WA_ORGANIZER_PHONE` | Gojiha organizer | `6289505630895@s.whatsapp.net` (Arya) |
| Database | `TURSO_DATABASE_URL` (+ `TURSO_AUTH_TOKEN`) | `libsql://gojiha-xxx.turso.io` or `file:local.sqlite` | `libsql://avoidcity-xxx.turso.io` or `file:avoidcity.sqlite` |
| Chat persona | `BOT_PERSONA` | `omak_peak` (or unset) | `min_avo` (auto-default for AVOID_CITY tournaments) |
| WhatsApp transport | `WA_TRANSPORT` | `gateway` (wa-gateway Unix socket) or unset (standalone Baileys) | `gateway` (own socket path via `WA_SOCKET_PATH`) or unset (standalone Baileys) |

Rules:

- **Never** point both deployments at the same `WA_AUTH_STATE_DIR` — linked
  devices of the same WhatsApp number would invalidate each other's sessions.
- **Never** point both deployments at the same `TURSO_DATABASE_URL`. The Avoid
  City deployment creates its own tournaments, teams, fixtures, and stats.
- `WA_CENTRAL_GROUP_JID` must be the Avoid City participant group; the router
  ignores messages from any other group (FR-ID-005).
- Both transports remain available and isolated: `src/whatsapp/connection.ts`
  (standalone Baileys using `WA_AUTH_STATE_DIR`) and
  `src/whatsapp/gateway-connection.ts` (`wa-gateway` Unix socket consumer via
  `WA_TRANSPORT=gateway` + `WA_SOCKET_PATH`).

## 2. Deployment checklist (Avoid City instance)

1. Copy `.env.example` and fill ONLY the Avoid City section (plus AI provider
   keys and the media service secret). Use a distinct
   `TURSO_DATABASE_URL` (e.g. `file:avoidcity.sqlite` locally or a dedicated
   Turso database in production).
2. `npm run migrate` — applies all migrations including
   `011_avoid_city.sql` (BO1 series + `players.game_uid`).
3. Sync participants from the Markdown roster files:
   `npm run sync-peserta -- --peserta-dir ./peserta`
   (validate first with `--dry-run`). The sync is idempotent and never wipes
   match history.
4. Start the bot: `npm start`, scan the QR with the Avoid City WhatsApp number,
   then in the participant group run `!setgroup`.
5. Create the tournament: `!createtournament Avoid City Tournament S1 avoidcity`
   (or let `sync-peserta` create it automatically when none is active).
6. Draw: `!draw` — performs the 24 Besar bracket split (Bagan Kiri & Kanan,
   seeded BYEs when fewer than 24 teams).
7. After each phase completes: `!startknockout` advances
   24 Besar → 12 Besar → 6 Besar Mini-Grup → Semifinal → 3rd Place & Final →
   completed. `!bagan` shows the live bracket at any time.

## 3. Operational notes

- The `!ai` assistant answers as **Min Avo** whenever the active tournament
  format is AVOID_CITY (or when `BOT_PERSONA=min_avo` is set explicitly).
  Participants can also just mention "Min Avo" in a message.
- Interactive participant onboarding / self-roster registration commands are
  disabled in AVOID_CITY mode (`!onboarding`, `!daftarroster`, `!daftarpemain`,
  `!gantipemain`, `!koroster`, and roster registration via `!roster`): teams
  are directed to Admin Arya (WA 0895-0563-0895). Read-only `!roster`, `!tim`,
  `!peserta` remain active.
- Golden Goal tie resolution: when a Mini-Grup ends in an identical 3-way tie,
  run the 3-minute deciding match, then record the final order with
  `!gg X TimA, TimB, TimC` before generating the semifinals.
- Evidence pipeline (AI Score OCR), approvals (`!approve`, `!confirm`/`!ok`,
  `!reject`/`!batal`), `!manualreport`, `!override`, `!claimwo`, matchday
  scheduling, and the four individual awards (Golden Boot, Top Assist, Best
  Defender, Best Goalkeeper) are shared with the Gojiha core and unchanged.
- The Avoid City WO tolerance is 5 minutes (`grace_period_minutes: 5` in the
  tournament config); the organizer's `!rule` output reflects the Avoid City
  ruleset, never Gojiha's 8-minute / 21:00 / 10-minute numbers.

# Example Participant Profile Format (`.md` Manual Roster Sync Reference)

> **Note:** Real participant `.md` files live locally outside this public repo (e.g., passed via `--peserta-dir` to the manual sync script). This file is an anonymized schema example for implementing the Markdown roster parser/sync CLI.

```markdown
# 01. EXAMPLE TEAM (`EXM`)

## 📌 Identitas Tim & Delegasi
* **Nomor Slot:** `#01`
* **Nama Tim Resmi:** `EXAMPLE TEAM` (`EXM`)
* **Kapten Tim:** `EXMㆍPlayerOne`
* **Nomor WhatsApp Kapten:** `+62 812-0000-0001` (`081200000001`, LID: `100000000000001@lid`)
* **Pendaftar / Delegasi WA:** `Delegasi Example`
* **Nomor WhatsApp Pendaftar:** `+62 812-0000-0002` (`081200000002`)
* **Phone JID Pendaftar:** `6281200000002@s.whatsapp.net`
* **WhatsApp LID Pendaftar:** `100000000000002@lid`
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
| 1 | Inti 1 (Kapten) | `EXMㆍPlayerOne` | `10000001` | Kapten (`0812-0000-0001`) | ✅ |
| 2 | Inti 2 | `EXMㆍPlayerTwo` | `10000002` | | ✅ |
| 3 | Inti 3 | `EXMㆍPlayerThree` | `10000003` | | ✅ |
| 4 | Inti 4 | `EXMㆍPlayerFour` | `10000004` | | ✅ |
| 5 | Inti 5 | `EXMㆍPlayerFive` | `10000005` | | ✅ |
| 6 | Cadangan 1 | `EXMㆍSubOne` | `10000006` | | ✅ |
| 7 | Cadangan 2 | `EXMㆍSubTwo` | `10000007` | | ✅ |
| 8 | Cadangan 3 | `EXMㆍSubThree` | `10000008` | | ✅ |
| 9 | Cadangan 4 | *(Kosong)* | - | | - |
```

> **Note on Alternate Table Columns:** Some team `.md` files include extra columns between `Role` and `Nickname In-Game` / `UID` (such as `Nama` and `Posisi` and `No. WA` — e.g., `| No | Role | Nama | Posisi | Nickname In-Game | UID | No. WA | Status |`). The Markdown sync parser must detect header column names dynamically (`Nickname In-Game` + `UID`, plus optional `Posisi` / `No. WA`), ignore empty `*(Kosong)*` rows, and support both 6-column and 8-column roster tables cleanly.

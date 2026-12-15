# Laporan untuk Builder — Kesiapan `!draw` untuk 17 Tim

## Judul/Ringkasan

Mohon konfirmasi sebelum TM malam ini: apakah command `!draw` mendukung
jumlah final **17 tim**, termasuk penanganan bye menuju Babak 12 Besar?
Data peserta sudah siap dan tersync, tetapi SOP, rulesbook, dan respons bot
yang terlihat operator masih berformat 24 tim. Operator tidak menjalankan
`!draw` untuk tes di grup resmi karena berpotensi langsung membuat
bagan/fixture resmi.

Keputusan Arya pada 15 Desember 2026 pukul 16.38 WIB: jumlah tim tetap
**17 tim**. Close registration pukul 18.00 WIB, TM dan drawing pukul
20.00 WIB malam ini.

## Waktu & Lokasi

- Pemeriksaan operator: Selasa, 15 Desember 2026, sekitar 16.38–16.44 WIB.
- Grup resmi: `AVOID CITY TOURNAMENT S1`
  (`120363415044454536@g.us`).
- Server/data: `forfh:/home/azureuser/tur-avoidcity/`,
  database `avoidcity.sqlite`.
- Contoh percobaan peserta mengetik `!draw` di grup resmi:
  - 14 Desember 2026 pukul 14.22 WIB.
  - 14 Desember 2026 pukul 20.12 WIB.
  Keduanya tidak terlihat menghasilkan drawing. Operator menduga command
  ini admin-only, tetapi belum ada konfirmasi tertulis.

## Yang Terjadi vs Seharusnya

### Yang terjadi / teramati

1. Format resmi di `tournament-ops/RULESBOOK.md` dan
   `tournament-ops/AGENTS.md` masih:
   - Babak 24 Besar: 12 match, lolos 12 tim.
   - Babak 12 Besar: 6 match, lolos 6 tim.
   - Babak 6 Besar: mini-grup X dan Y.
2. Respons bot untuk `!bagan` pada 14 Desember 2026 pukul 20.12 WIB:
   “Bagan belum tersedia. Jalankan *!draw* terlebih dahulu untuk membentuk
   bagan 24 Besar.”
3. Respons bot untuk `!schedule` dan `!standings` juga meminta `!draw`
   dijalankan terlebih dahulu.
4. Daftar `!help` yang tampil ke peserta tidak mencantumkan `!draw`,
   sehingga sintaks, hak akses, dan perilaku command untuk jumlah tim
   selain 24 belum jelas bagi operator.
5. Belum ada bukti tertulis atau hasil tes aman bahwa `!draw` menerima
   17 tim, membuat bye, atau menghasilkan fixture Babak 12 Besar yang
   benar.

### Yang seharusnya dipastikan sebelum TM

Mohon Builder mengonfirmasi salah satu dari berikut:

1. `!draw` memang mendukung 17 tim secara aman, termasuk:
   - siapa yang boleh menjalankannya;
   - sintaks persisnya;
   - apakah perlu parameter jumlah tim/format;
   - bagaimana bye ditentukan;
   - apakah hasil drawing dapat diulang/direset bila salah;
   - apakah jadwal/fixture otomatis terbentuk setelah drawing.
2. Atau `!draw` hanya mendukung 24 tim, sehingga Builder perlu memberi
   prosedur resmi untuk 17 tim sebelum TM pukul 20.00 WIB.

Adaptasi format yang menurut operator paling nyambung dengan format resmi
adalah:

- 10 tim memainkan 5 match pendahuluan;
- 7 tim mendapat bye;
- 5 pemenang + 7 tim bye = 12 tim;
- Babak 12 Besar memainkan 6 match;
- 6 pemenang masuk mini-grup X/Y;
- semifinal, perebutan juara 3, dan grand final mengikuti format semula.

Adaptasi di atas belum diumumkan ke peserta dan masih menunggu keputusan
Arya serta konfirmasi dukungan sistem dari Builder.

Catatan koreksi internal: skenario lama di paket TM yang menyebut
“1 match play-in menuju 16 besar” tidak sesuai format resmi
24 → 12 → 6, jadi jangan dipakai sebagai dasar implementasi.

## Bukti Teknis

Pemeriksaan read-only operator pada 15 Desember 2026:

- PM2:
  - `avoidcity-bot`: online.
  - `waprib-gatherer`: online.
  - `wa-gateway`: online.
- Database `avoidcity.sqlite`:
  - `teams`: 17 baris, seluruhnya `registration_status = VERIFIED`.
  - `players`: 148 baris total, terdiri dari 140 `ACTIVE` dan
    8 `REPLACED`.
  - `group_draws`: 0 baris.
  - `groups`: 0 baris.
  - `group_members`: 0 baris.
  - `fixtures`: 0 baris.
  - `standings`: 0 baris.
- Turnamen di DB:
  - Nama: `AVOID CITY TOURNAMENT S1`.
  - Status: `DRAFT`.
  - Timezone: `Asia/Jakarta`.
  - Config format: `AVOID_CITY`.
- Sync peserta terakhir berhasil: 17 tim / 140 pemain.
- Sheet room card: 17/17 UID kapten terkonfirmasi.
- Operator tidak mengubah source bot, tidak mengubah `.env`, dan tidak
  menjalankan `!draw` di grup resmi untuk pengujian.

## Dampak

- **Kritis untuk TM malam ini.** Drawing dijadwalkan pukul 20.00 WIB.
- Jika `!draw` menolak 17 tim, membuat bagan 24 tim yang tidak sesuai,
  atau menghasilkan fixture yang salah di depan peserta, TM dan jadwal
  kick-off 16 Desember 2026 pukul 19.00 WIB bisa terganggu.
- Jika hasil drawing tidak bisa direset/diundi ulang, kesalahan satu kali
  jalan berisiko menjadi sengketa peserta.
- Data peserta sendiri tidak bermasalah: 17 tim dan roster aktif sudah
  tersync. Yang belum terverifikasi adalah dukungan command drawing untuk
  jumlah tim final.

## Permintaan tindak lanjut

Mohon jawaban Builder sebelum pukul 20.00 WIB, idealnya sebelum close
registration pukul 18.00 WIB:

1. Apakah `!draw` aman dijalankan untuk 17 tim?
2. Sintaks dan akun/admin yang harus menjalankannya apa?
3. Bagaimana bye dan fixture Babak 12 Besar dibentuk?
4. Apakah ada dry-run/test mode atau prosedur reset/redraw?
5. Jika tidak mendukung 17 tim, prosedur resmi penggantinya apa?

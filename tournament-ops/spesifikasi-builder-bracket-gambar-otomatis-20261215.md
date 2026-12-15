# Spesifikasi Builder — Bracket Gambar Otomatis AVOID CITY S1

## Permintaan Arya

Arya meminta pada 15 Desember 2026 pukul 17.06 WIB agar bracket gambar
dibuat sebagai sistem otomatis, bukan gambar manual sekali pakai.

Setelah `!draw`, bracket harus terisi otomatis dengan logo dan nama tim.
Saat tim lolos atau hasil pertandingan masuk, bracket harus ikut berubah
menampilkan pemenang, skor, dan jalur berikutnya sampai juara.

Referensi visual dari Arya: bracket pohon klasik kiri-kanan yang bertemu
di tengah, latar hijau dua nada, lapangan sepak bola di tengah atas,
kotak putih membulat, dan garis penghubung antar babak.

Template operator yang sudah disiapkan:

- `tournament-ops/assets/bracket-template-17tim-v3.png`
- Ukuran acuan 1920x1080.
- Struktur 17 tim: 5 match pendahuluan, 7 bye, Babak 12 Besar,
  Mini-Grup X/Y, Semifinal, Grand Final.

## Perilaku yang diminta

### 1. Setelah `!draw`

- Bot tetap menjalankan reveal dan bagan teks seperti sekarang.
- Setelah rangkaian teks selesai, bot membuat satu PNG bracket dan
  mengirimnya ke grup yang sama tempat `!draw` dijalankan.
- Kotak luar menampilkan:
  - 5 match pendahuluan `M-L1`, `M-L2`, `M-R1`, `M-R2`, `M-R3`,
    masing-masing dua baris logo + nama tim.
  - 7 tim bye `M-L3` sampai `M-L6` dan `M-R4` sampai `M-R6`,
    masing-masing logo + nama tim dan label `BYE`.
- Kotak Babak 12 Besar menampilkan pasangan slot sesuai hasil draw:
  - `M-L1 vs M-L2`
  - `M-L3 vs M-L4`
  - `M-L5 vs M-L6`
  - `M-R1 vs M-R2`
  - `M-R3 vs M-R4`
  - `M-R5 vs M-R6`
- Tim host/left side diberi penanda kecil `HOST`.
- Caption gambar singkat, misalnya:
  `Bracket resmi AVOID CITY TOURNAMENT S1. Hasil drawing 17 tim.`

### 2. Setelah hasil pertandingan

Bracket dibuat ulang dan dikirim otomatis setiap ada perubahan resmi:

- Hasil match pendahuluan terkonfirmasi atau WO.
- `!startknockout` membentuk Babak 12 Besar.
- Hasil Babak 12 Besar terkonfirmasi atau WO.
- Mini-Grup X/Y terbentuk dan setiap hasil mini-grup mengubah klasemen.
- Semifinal terbentuk dan selesai.
- Perebutan juara 3 dan Grand Final selesai.
- Juara ditentukan.

Tampilan hasil:

- Pemenang diberi border/aksen emas dan tanda centang.
- Tim kalah dibuat lebih redup, tetapi nama dan logonya tetap terbaca.
- Skor series ditampilkan, misalnya `2-1` untuk BO3.
- WO ditampilkan sebagai label `WO`, bukan skor palsu.
- Slot babak berikutnya langsung terisi logo dan nama tim yang lolos.
- Kotak Mini-Grup X/Y menampilkan tiga tim, poin, dan selisih gol.
  Dua tim teratas diberi aksen lolos setelah klasemen final.
- Kotak semifinal, perebutan juara 3, dan grand final menampilkan
  dua tim beserta skor series.
- Setelah final, juara ditampilkan jelas di area tengah/final.

### 3. Command manual

Sediakan command untuk meminta bracket terbaru tanpa mengubah data:

```text
!bracket
```

Alias yang disarankan: `!bagan gambar`.

- Jika drawing belum dilakukan, balas bahwa bracket belum tersedia.
- Jika drawing sudah dilakukan, kirim PNG terbaru.
- Command ini tidak boleh menjalankan draw ulang atau membuat fixture baru.
- `!draw` yang terpanggil ulang tidak boleh mengirim bracket duplikat
  kecuali memang diminta lewat `!bracket`.

## Sumber data

Gunakan data resmi bot, bukan parsing teks WhatsApp:

- `group_draws.result_json` untuk slot `M-L1` sampai `M-R6`,
  tim bye, dan urutan bagan kiri/kanan.
- `fixtures` untuk pasangan, `round_code`, host/left side, dan status.
- `series` untuk format BO1/BO3, skor game wins, dan `winner_team_id`.
- `groups` dan `group_members` untuk Mini-Grup X/Y.
- `standings` untuk poin, menang/seri/kalah, dan selisih gol.
- `teams.team_name` dan `teams.team_code` untuk nama tampil.

Jika struktur `result_json` belum menyimpan slot bye secara eksplisit,
Builder perlu memastikan slot bye dapat direkonstruksi deterministik dari
hasil draw yang sama. Jangan mengundi ulang untuk keperluan gambar.

## Logo tim

Logo yang sudah tersedia di `tournament-ops/peserta/logos/`:

| Tim | File logo |
| --- | --- |
| REVENGER BUTTERFLY | `01_rvg_alliance.jpg` |
| HELIX x TEIL ECLIPSE | `02_helix_eclipse.png` |
| HELIX x TEIL MOONBREAKER | `03_helix_moonbreaker.png` |
| THE CHOSEN ONE | `04_the_chosen_one.jpg` |
| NOX APEX | `05_nox_apex.jpg` |
| NOX ABYSS | `06_nox_abyss.jpg` |
| EVROSHEIM | `07_evrosheim.jpg` |
| LEVELING VERSATILITY NIGHTMARE | `08_lv_nightmare.jpg` |
| LEVELING VERSATILITY RISING | `09_lv_rising.jpg` |
| ASTRA LUMINA | `10_astra_lumina.jpg` |
| ASTRA LUMINA NOVA | `11_astra_lumina_nova.jpg` |
| THE APOSTLES | `12_the_apostles.jpg` |
| THE BROTHER'S CONQUEROR | `13_brothers_conqueror.jpg` |
| PANGERAN HITAM | `14_pangeran_hitam.jpg` |
| 7SB INFERNO | `15_7sb_inferno.jpg` |
| 7SB VENOM | `16_7sb_venom.jpg` |
| TQLA VAPE | `15_tqla_vape.jpg` |

Catatan: file TQLA VAPE masih memakai awalan `15_` walaupun slot finalnya
17. Mapping harus berdasarkan nama tim, bukan nomor file.

Perlakuan logo:

- Crop tengah menjadi lingkaran atau rounded square.
- Jangan meregangkan logo.
- Logo berlatar putih tetap diberi border tipis agar tidak menyatu dengan
  kotak putih.
- Jika logo hilang/rusak, gunakan lingkaran inisial tim dan tetap kirim
  bracket. Kegagalan logo tidak boleh menggagalkan draw atau hasil match.

## Layout

- Kanvas utama 1920x1080, landscape, aman dibaca di WhatsApp.
- Latar hijau dua nada seperti referensi Arya.
- Lapangan sepak bola garis putih di tengah atas.
- Bagan kiri dan kanan simetris menuju Mini-Grup X/Y, semifinal, final.
- Kotak putih membulat dengan teks hijau gelap.
- Nama panjang diperkecil atau memakai `team_code` bila tersedia,
  tanpa memotong nama secara menyesatkan.
- Contoh nama panjang yang harus tetap terbaca:
  `LEVELING VERSATILITY NIGHTMARE`,
  `HELIX x TEIL MOONBREAKER`,
  `THE BROTHER'S CONQUEROR`.
- Footer memuat nama turnamen, jumlah tim, dan prizepool final
  Rp216.000 untuk kondisi 17 tim.

## Keandalan

- Pembuatan gambar tidak boleh memblokir atau membatalkan `!draw`,
  pencatatan hasil, WO, atau `!startknockout`.
- Jika render/gagal kirim, catat error di log dan tetap kirim teks resmi.
  Operator dapat meminta ulang dengan `!bracket`.
- Render harus idempoten untuk state yang sama.
- Simpan hash state terakhir agar event yang sama tidak mengirim gambar
  berulang.
- Jangan mengubah hasil undian, fixture, atau status turnamen hanya
  untuk membuat gambar.

## Pengujian yang diminta

1. Dry-run salinan DB dengan 17 tim `VERIFIED`.
2. Jalankan `!draw` sebagai organizer di lingkungan tes.
3. Pastikan PNG menampilkan 10 tim match pendahuluan, 7 tim bye,
   logo yang benar, dan pasangan 12 besar yang benar.
4. Simulasikan 5 hasil pendahuluan termasuk satu WO.
5. Jalankan `!startknockout`, pastikan 12 tim terisi benar.
6. Simulasikan hasil 12 besar, mini-grup, semifinal, juara 3,
   grand final, dan juara.
7. Pastikan skor, pemenang, tim kalah, dan klasemen mini-grup berubah
   sesuai data.
8. Uji satu logo hilang dan satu nama tim sangat panjang.
9. Pastikan DB produksi tidak berubah selama pengujian.

## Prioritas waktu

TM dan drawing berlangsung 15 Desember 2026 pukul 20.00 WIB.
Jika sistem otomatis belum aman sebelum TM, jangan memaksakan deploy.
Operator akan memakai bracket gambar cadangan setelah `!draw`, lalu
sistem Builder dapat diaktifkan untuk update hasil berikutnya setelah
teruji.

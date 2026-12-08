# Strategi: Ledger Trend Bot

Bot untuk BTC Ledger: trading ETH, SOL, dan RAY melawan BTC di candle
15 menit, modal awal 1 BTC, fee 0,3% per trade. Skor = BTC akhir ×
(1 − drawdown terburuk), jadi menjaga modal sama pentingnya dengan
mencari cuan.

## Yang dipelajari dari data practice (1–4 Des 2026, 288 langkah)

- Ketiga aset naik 7–10% terhadap BTC dalam tiga hari, tapi bergerak
  berombak: return 15 menit berotasi negatif kecil (ETH −0,13, SOL −0,16),
  dan ketiganya berkorelasi tinggi (ETH–SOL 0,78).
- Baseline momentum dari kit (beli 20% tiap candle naik, jual semua tiap
  candle turun) melakukan **440 trade** dan hanya menyimpan **0,621 BTC**:
  fee 0,3% per trade menghabiskan 0,232 BTC, dan ia membeli puncak lalu
  menjual lembah di pasar yang berombak.
- Buy-and-hold ketiga aset (33% tiap aset, tanpa jual) menyimpan 1,082 BTC
  dengan drawdown 2,50% (skor 1,055) — tapi tanpa perlindungan sama sekali
  kalau jendela final ternyata turun.

## Aturan bot

Satu file `main.ts`, tanpa randomness dan tanpa jam: keputusan hanya
fungsi dari garis candle yang sudah dibaca, jadi dua run selalu identik.

1. **Masuk hanya saat tren terkonfirmasi.** Per aset, rata-rata 6 candle
   harus baru saja memotong ke atas rata-rata 24 candle (cross, bukan
   sekadar "di atas" — supaya tidak masuk kembali setiap kali keluar).
   Beli 33% dari total holdings, maksimal 2 posisi bersamaan (aset-aset
   berkorelasi tinggi, jadi posisi ketiga hampir tidak menambah
   diversifikasi).
2. **Keluar hanya karena risiko, bukan karena sinyal berbalik.**
   Stop-loss 2% di bawah harga isi (open candle pengisi), dan trailing
   stop 4% di bawah close tertinggi sejak masuk. Keluar saat rata-rata
   memotong ke bawah TIDAK dipakai: di skala 15 menit sinyal itu
   berbalik-balik dan biaya round-trip 0,6% memakan edge.
3. **Penjaga drawdown portofolio.** Kalau ekuitas turun ≥ 2% dari puncak,
   likuidasi aset pada garis itu dan jeda semua entri baru selama 12
   langkah (3 jam). Penjaga hanya aktif lagi setelah jeda habis, supaya
   pasar jatuh tidak memicunya berulang-ulang.
4. **Pelacakan isi sendiri.** Bot tahu order terisi hanya saat garis
   berikutnya dari aset itu menutup tepat satu langkah kemudian, di open
   candle itu — aturan ledger yang sama. Saldo BTC, kuantitas posisi, dan
   total holdings dihitung sendiri dengan bilangan bulat (BigInt), tanpa
   float menyentuh harga.

## Pengujian

Simulator yang mereplikasi ledger kit baris per baris (divalidasi:
mensimulasikan baseline momentum memberi hasil **persis sama** dengan
`grade-local` — final 787.967.223.127 pBTC, drawdown 212.032 ppm, skor
620.892.344.722, 440 trade).

| Skenario | Bot ini | Momentum | Buy & hold |
|---|---:|---:|---:|
| Practice (1–4 Des) | **1,0404** (final 1,0563 BTC, DD 1,51%, 4 trade) | 0,6209 | 1,0548 |
| Cermin practice (return dibalik: pasar turun) | **0,9688** | 0,5577 | 0,8201 |
| Paruh pertama / kedua practice | 0,9900 / 1,0456 | 0,7575 / 0,8161 | 0,9746 / 1,0537 |
| 10 jendela bootstrap (return diacak bersama) | rata-rata **0,9716**, terburuk 0,9343 | rata-rata 0,6234, terburuk 0,3558 | rata-rata 0,9178, terburuk 0,8802 |

Bot dipilih bukan karena skor practice tertinggi (varian all-in satu aset
mencapai 1,0614 di practice), melainkan karena **skenario terburuknya
terbaik**: di pasar turun maupun acak ia tetap di atas 0,93, sementara
buy-and-hold jatuh ke 0,82 dan momentum ke 0,36. Parameter sedikit dan
kasar (6/24, 33%, 2%, 4%, 2%), jadi kinerjanya berasal dari struktur
(tren + stop + penjaga), bukan dari hafalan 288 langkah practice.
Jendela final (11–14 Des) adalah data lain yang belum ada — tidak ada
yang bisa menjamin menang; yang bisa dijanjikan hanya bot ini tidak
menghancurkan modalnya sendiri dengan churn.

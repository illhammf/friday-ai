# Sprint 4.26 — Natural Interaction & Intelligence Reliability

## 1. Ringkasan

Akar masalah utama: `message.reply()` selesai tanpa objek pesan, lalu aplikasi menganggapnya "tidak pasti" dan hanya menyimpan pesan pengguna. Model kemudian menerima tumpukan pesan yang tampak belum dijawab. Sprint ini memperbaiki pencatatan riwayat, pemilihan konteks, intent suara dan aksi, penghitungan daftar, serta aturan kejujuran. Terverifikasi lewat test otomatis, **belum** lewat WhatsApp atau Gemini sungguhan.

Dokumen `SPRINT-4-26-NATURAL-INTERACTION-AND-VOICE-RESPONSE-INTELLIGENCE.md` adalah tahap sebelumnya dari sprint yang sama.

## 2. Pengamatan live

A) VN berisi narasi proses. B) Candaan "leave grup" dijawab seolah dikerjakan. C) Sapaan tes dijawab formal. D) Minta maaf berulang. E) Salah hitung daftar link. F) Mengaku soal profil GitHub pengembang. G) Mengklaim menyimpan dan menghapus.

## 3. Source yang diperiksa

`message-service.js`, `friday-runtime.js`, `message-adapter.js`, `message-queue.js`, `conversation-context-policy.js`, `conversation-context.js`, `conversation-style.js`, `assistant-request.js`, `action-intent.js`, `voice-answer.js`, `list-analysis.js`, `system-instruction.js`, `generate-voice-note.js`, `conversation-observability.js`, `terminal-presenter.js`, jalur kirim `whatsapp-web.js` 1.34.7, dan test terkait.

## 4. Analisis akar masalah

| Kasus | Lokasi | Penyebab | Perubahan |
|---|---|---|---|
| C, D, E, F | `submitReply` | Jawaban tidak disimpan saat hasil kirim kosong | Giliran dicatat bila pemanggilan kirim selesai tanpa error |
| C, D | konteks | Pesan beruntun tanpa jawaban digabung | `dropStaleUnanswered` menyisakan hanya yang terakhir |
| A | jalur suara | Jawaban mentah langsung ke TTS | `toSpeechText`, batas 4000 karakter |
| B | `classifyUnsupportedAction` | Pola terlalu longgar; respons "sudah saya proses" berasal dari model | Hanya perintah di awal kalimat |
| E | tidak ada penghitung | Model menebak jumlah | `getListFactsInstruction` |
| F, G | instruksi sistem | Tidak ada batas kepemilikan, baca/simpan/hapus | Aturan eksplisit |
| D | intent `correction` | Instruksi menyuruh "minta maaf bila sesuai" | Instruksi diganti |

## 5. Terkonfirmasi dan belum

Terkonfirmasi:
- Database lokal berisi pesan pengguna tanpa satu pun jawaban pada periode pengujian.
- Daftar pada kasus E diterima utuh oleh aplikasi; potongan pada salinan chat bukan akibat pipeline Friday. Jawaban jumlahnya salah.

Belum terkonfirmasi:
- Mengapa `whatsapp-web.js` mengembalikan kosong. Dugaan: pencarian pesan memakai `_serialized` sementara format ID WhatsApp Web berubah. Library tidak ditambal.
- Penyebab satu balasan "Friday sedang mengalami kendala". Penyusunan konteks tidak melempar error saat diputar ulang; log runtime tidak tersimpan.

## 6. Pipeline suara

Permintaan → jawaban Gemini → `toSpeechText` (buang narasi pembuka dan Markdown) → TTS → kirim. Jawaban kosong menghasilkan pesan jujur; jawaban terlalu panjang dikirim sebagai teks; kegagalan TTS jatuh ke teks; submission yang melempar error tidak dikirim ulang. Permintaan suara kini harus eksplisit.

## 7. Percakapan

Intent baru `laughter` dan `clarification` (membawa pertukaran terakhir). "salah satu" dan "sekarang" tidak lagi mengosongkan konteks.

## 8. Pemahaman data

Entri terlihat, URL lengkap, URL unik, entri tidak lengkap, entri kosong, dan indikasi terpotong dihitung aplikasi saat pengguna menanyakan jumlah. Sumbernya riwayat maksimal 10 pesan. URL tidak dibuka.

## 9. Identitas

Akun, username, dan repository di chat bukan milik Friday; kemiripan nama bukan bukti kepemilikan. Verifikasi identitas tidak diubah.

## 10. Kejujuran aksi

Membaca bukan menyimpan; berhenti membahas bukan menghapus. Aturan ini ada di instruksi model, **bukan** penegakan deterministik. Log kini menyebut "diserahkan ke WhatsApp", bukan "berhasil dikirim".

## 11. Integritas konteks dan memori

Isolasi privat/grup/pengirim, kebijakan memori fail-closed, antrean, deduplikasi, correlation ID, retry/fallback, dan tool execution (nonaktif) tidak berubah.

**Perubahan jaminan yang disengaja:** sebelumnya hasil kirim kosong tidak menulis riwayat asisten. Sekarang ditulis, dengan outcome tetap `uncertain` dan tanpa kirim ulang. Risiko: bila chat tidak ditemukan, library juga mengembalikan kosong dan jawaban yang tidak terkirim akan tercatat.

## 12. File diubah

- `src/application/message-service.js`
- `src/friday-runtime.js`
- `src/ai/action-intent.js`
- `src/ai/conversation-context-policy.js`
- `src/ai/conversation-context.js`
- `src/config/system-instruction.js`
- `src/ai/voice-answer.js`, `src/ai/list-analysis.js` (sudah ada, belum di-commit; kini disambungkan, isinya tidak diubah)
- `package.json` (cakupan `check` dan `test`)
- `test/message-service.test.js`, `test/sqlite.test.js` (mengikuti jaminan baru)
- `test/action-intent.test.js` ("Apa itu voice note?" tidak lagi dianggap permintaan VN)

## 13. Test ditambahkan

`test/natural-interaction.test.js`: suara (narasi, normalisasi, kosong, terlalu panjang, gagal TTS, submission tidak pasti, konkurensi), intent, aksi, tumpukan pesan, penghitungan daftar, dan keberadaan aturan instruksi.

## 14. Hasil verifikasi (Node.js 24.22.1)

- Baseline: `npm test` 378/378.
- Sesudah: `npm run check` lulus, `npm test` 400/400, `git diff --check` bersih.

## 15. Keterbatasan

- Gaya bicara, identitas, dan klaim simpan/hapus bergantung pada kepatuhan model.
- Preferensi seperti "jangan minta maaf" tidak bertahan permanen karena memori pribadi masih nonaktif (belum ada resolver identitas).
- Pertanyaan lanjutan tanpa kata yang sama dengan riwayat masih bisa kehilangan konteks (perilaku Sprint 4.23).
- Balasan perintah, jawaban waktu, dan penolakan aksi tidak masuk riwayat.
- Riwayat lama yang tidak berpasangan tetap ada di database; hanya disaring saat dipakai.
- Di luar cakupan, masih ada: format waktu runtime berakhiran `:00` ganda, dan `formatWhatsAppMessage` merusak `<String>` serta `__init__` di luar blok kode.

## 16. Checklist verifikasi live

1. Kirim "Tess": balasan santai satu kalimat.
2. Kirim dua pertanyaan berurutan, lalu "tadi aku tanya apa?": pertanyaan dan jawaban diingat.
3. Cek tabel `messages`: ada baris `model`.
4. "Jelaskan git clone pakai VN": audio langsung berisi penjelasan.
5. "Friday leave aja dari grup": jujur dan tidak mengklaim selesai.
6. Kirim daftar link, tanya jumlahnya; ulangi dengan daftar terpotong.
7. Tanyakan kepemilikan sebuah username GitHub: tidak mengaku.
8. "Jangan minta maaf terus": satu konfirmasi pendek.
9. Bila muncul "kendala", salin baris `AI THINKING`/`FAILED` dari terminal.

## 17. Verdict

**Siap untuk verifikasi live terpantau**, belum siap dinyatakan selesai.

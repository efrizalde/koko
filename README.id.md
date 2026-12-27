<h1><img src="assets/readme/banner.webp" alt="Koko: mulai tugas lain selagi agent bekerja. Workbench lokal untuk coding agent."></h1>

**Agent masih jalan? Mulai tugas berikutnya.** Koko menjalankan coding agent yang sudah kamu pakai, berdampingan, dalam satu jendela native. Beri agent kedua checkout sendiri, lalu baca perubahannya saat kamu sempat.

[Pilih paket](#pasang-di-perangkatmu) · [Coba percakapan pertama](#mulai-dari-satu-project) · [Panduan](GUIDE.md) · [Yang baru](CHANGELOG.md) · [English](README.md)

![Giliran agent yang sudah selesai di project demo Paper Plane, dengan dua agent lain masih bekerja di sidebar](assets/readme/desktop-thread.webp)

## Baca perubahannya sebelum disimpan

Setiap thread punya diff sendiri. Stage satu file atau satu hunk, beri komentar pada baris lalu kirim ke agent, atau buang yang tidak kamu perlukan.

![Panel Changes di samping percakapan, menampilkan diff dengan tombol stage dan discard](assets/readme/desktop-changes.webp)

- **Kerja paralel.** Beri thread git worktree sendiri supaya dua agent tidak mengubah checkout yang sama.
- **Punya rekan kerja jangka panjang.** [Koko Pals](GUIDE.md#koko-pals) adalah agent bernama dengan gaya bahasa, memori, rutinitas, obrolan grup, dan koneksi aplikasi chat sendiri di desktop dan ponsel.
- **Bandingkan jawaban.** Kirim satu prompt ke beberapa model sekaligus, lalu pilih hasil terbaik.
- **Tanya di samping.** `/btw` mengajukan pertanyaan selagi giliran utama tetap jalan.
- **Pasang tujuan.** Thread mengingat tujuannya dari giliran ke giliran.
- **Jadwalkan rutinitas.** Jalankan prompt sesuai jadwal. Jadwal usulan agent baru jalan setelah kamu setujui.
- **Ikuti sampai merge.** Review pull request, merge request, dan pengecekannya di jendela yang sama.

## Pakai agent yang sudah kamu punya

![Pemilih model Koko dengan delapan agent dan daftar model Claude Code](assets/readme/agents.webp)

Cara Koko terhubung ke tiap agent ada di [tabel harness](#di-mana-agent-berjalan).

## Jawab dari ponsel

Setujui perintah, balas pertanyaan, atau hentikan giliran dari sofa. Ponsel terhubung ke daemon yang sama, jadi agent dan checkout tetap di komputermu.

![Koko di ponsel: layar utama dengan persetujuan dan balasan langsung, serta percakapan yang terbuka](assets/readme/mobile.webp)

## Pasang di perangkatmu

Cari nama berkas di daftar aset [rilis terbaru](https://github.com/efrizalde/koko/releases/latest). Installer desktop menyertakan daemon dan CLI.

| Perangkat | Berkas atau jalur instalasi |
| :--- | :--- |
| Mac Apple Silicon | DMG dengan akhiran `aarch64` |
| Mac Intel | DMG dengan akhiran `x86_64` |
| Windows 10 atau 11 x64 | Installer `x64-setup.exe` untuk akun pengguna saat ini |
| Linux x64 dengan glibc 2.35+ | AppImage, deb, atau rpm sesuai distro |
| Android | Unduh APK dari aset rilis lalu pasangkan dengan komputer |
| iPhone dan iPad | [Jalankan dari kode sumber](apps/mobile/README.md#run) di Mac dengan Xcode |
| Server tanpa desktop | Ambil arsip daemon dan CLI untuk platform tersebut |

> [!NOTE]
> Pada Windows, installer bisa memunculkan **Unknown Publisher** karena belum ditandatangani dengan Authenticode. Updater Koko memakai tanda tangan terpisah. Baca [panduan paket Windows](apps/gpuix/packaging/README.md#unsigned) dan periksa checksum rilis.

## Mulai dari satu project

1. Pasang dan login ke harness agent di komputer tempat kode akan dikerjakan.
2. Di Koko Desktop, tambahkan repo Git. Buka **New chat**, lalu minta agent menunjukkan alur satu aksi dari layar sampai fungsi yang menanganinya.
3. Kalau mau mencoba perubahan kedua sambil tugas pertama jalan, buka percakapan lain di checkout terpisah. Koko memakai git worktree untuk membuat checkout itu.
4. Buka diff masing-masing thread sebelum menggabungkan perubahan. Riwayat giliran agent, pemanggilan alat, dan persetujuan tetap bisa dibaca di percakapannya.

<details>
<summary>Contoh prompt untuk mulai kenal repo</summary>

```text
Cari fungsi yang dijalankan saat aplikasi pertama kali dibuka.
Tunjukkan file yang perlu kubaca dan jelaskan urutannya.
Untuk sekarang, cukup telusuri kodenya.
```

</details>

## Di mana agent berjalan

```mermaid
flowchart LR
    Desk["Koko Desktop"] --> Host["kokod di komputer kerja"]
    Shell["Terminal · koko"] --> Host
    Phone["Koko Mobile"] -->|Pairing| Host
    Host --> Agent["Proses agent"]
    Host --> Repo["Repo Git dan checkout"]
    Host --> State["Riwayat dan pengaturan · SQLite"]
```

Daemon menjalankan agent dan menyimpan riwayat sesi. Ponsel, terminal, dan desktop bisa terhubung ke mesin itu dengan akses masing-masing. Provider, konektor, dan pembaruan masih bisa terhubung ke layanannya sendiri. Rincian tujuan ada di [inventaris lalu lintas](NETWORK.md).

| Harness | Integrasi |
| :--- | :--- |
| Claude Code | CLI native, termasuk [melanjutkan sesi](GUIDE.md#resume-a-conversation-started-elsewhere) |
| Codex | App Server |
| OpenCode | [Server API](GUIDE.md#opencode-versions) |
| Pi dan Oh My Pi | [RPC lewat standard I/O](GUIDE.md#pi-and-oh-my-pi) |
| Antigravity | [CLI agy](GUIDE.md#antigravity), dengan ACP pada versi yang mendukung |
| Grok Build (dulu Cursor) | [ACP lewat standard I/O](GUIDE.md#grok-build) |
| Muse Code | [Muse Session Protocol lewat standard I/O](GUIDE.md#muse-code) |
| Agent ACP lain | Agent Client Protocol, lewat **More agents** di Settings |

Model, metode login, dan pilihan persetujuan mengikuti harness yang terpasang.

## Dari membaca diff sampai meninggalkan meja

- **Mau lihat hasil?** Buka diff dari percakapan dan cek branch yang dipakai.
- **Mau minta review?** Beri konteks ke thread kedua. Untuk pekerjaan rutin satu project, pakai [Coordinator](GUIDE.md#the-project-coordinator). Untuk rekan kerja jangka panjang dengan memori sendiri, pakai [Koko Pals](GUIDE.md#koko-pals).
- **Mau cek UI atau pipeline?** Buka preview, terminal, atau halaman pull request. Koko mendukung GitHub dan konfigurasi GitLab yang didukung.
- **Mau lanjut dari ponsel?** Buat undangan di menu environment desktop. Di ponsel, pilih **Connect your computer**. Komputer harus tetap hidup dan bisa dijangkau. Baca [panduan pairing](apps/mobile/README.md#pair-with-a-machine).

Kalau agent meminta rahasia, isi melalui [kartu khusus](GUIDE.md#asking-for-secrets) supaya nilainya tidak ikut masuk ke prompt.

## Kerja lewat terminal

Di desktop, buka **Settings → About → Terminal command → Install**. Perintah `koko` memakai daemon yang sama.

```sh
koko providers
koko new -p . --worktree "Cari bagian kode yang membuka layar awal."
koko threads
koko watch
```

[Referensi CLI](GUIDE.md#command-line) juga menjelaskan cara kirim pesan lanjutan dan melanjutkan sesi lama.

## Baca lebih jauh atau ikut mengembangkan

| Tujuan | Dokumen |
| :--- | :--- |
| Build, test, dan kontribusi | [Panduan kontributor](CONTRIBUTING.md) |
| Cara pakai fitur lanjutan | [Panduan Koko](GUIDE.md) |
| Setup desktop dan mobile | [Desktop](apps/gpuix/README.md) dan [Mobile](apps/mobile/README.md) |
| Cara menerbitkan versi | [Panduan rilis](RELEASING.md) |
| Laporkan celah secara privat | [Kebijakan keamanan](SECURITY.md) |

Koko memakai [lisensi MIT](LICENSE). Terima kasih kepada [T3 Code](https://github.com/pingdotgg/t3code), [Synara](https://github.com/Emanuele-web04/synara), dan para pembuat komponen yang tercantum di [pemberitahuan pihak ketiga](THIRD_PARTY_NOTICES.md).

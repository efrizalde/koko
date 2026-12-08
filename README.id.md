# Koko untuk kerja sehari-hari

<picture>
  <source srcset="assets/koko/lockup-bone.svg" media="(prefers-color-scheme: dark)">
  <img src="assets/koko/lockup-carbon.svg" alt="Logo Koko" width="210">
</picture>

**Agent masih jalan? Mulai tugas berikutnya.** Dengan Koko, kamu bisa membuka beberapa percakapan coding sekaligus, melihat apa yang dikerjakan tiap agent, lalu memeriksa perubahannya sebelum digabung.

[Baca versi Inggris](README.md) · [Pilih paket](#pasang-di-perangkatmu) · [Coba percakapan pertama](#mulai-dari-satu-project)

![Koko Desktop di Windows dengan kolom pesan project demo Paper Plane](assets/readme/desktop-composer.png)

Sebelum kirim pesan di Paper Plane, pilih checkout dan branch lewat kontrol di atas kolom pesan.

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
| Cursor | [SDK lokal](GUIDE.md#cursor-sdk) |
| Pi dan Oh My Pi | [RPC lewat standard I/O](GUIDE.md#pi-and-oh-my-pi) |
| Antigravity | [CLI agy](GUIDE.md#antigravity), dengan ACP pada versi yang mendukung |

Model, metode login, dan pilihan persetujuan mengikuti harness yang terpasang.

## Dari membaca diff sampai meninggalkan meja

- **Mau lihat hasil?** Buka diff dari percakapan dan cek branch yang dipakai.
- **Mau minta review?** Beri konteks ke thread kedua. Untuk pekerjaan rutin satu project, pakai [Coordinator](GUIDE.md#the-project-coordinator).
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

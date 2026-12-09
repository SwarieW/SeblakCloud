# Kantin Seblak V3.1 — pelanggan tanpa login + admin tools

## Pemasangan (Windows / VS Code)

1. Backup project lama, terutama folder database-data dan docker-compose.yml, dengan database berhenti jika menyalin data mentah. Jangan hapus database-data. ZIP ini overlay terpisah: tidak menimpa kode lama. Ekstrak ISI ZIP langsung ke D:\Kantin Seblak (bukan ke subfolder tambahan).
2. Buka terminal PowerShell VS Code di D:\Kantin Seblak. Pastikan Docker Desktop Engine running.
3. Jalankan `powershell -NoProfile -ExecutionPolicy Bypass -File .\Setup-Env-V3.ps1`. Script membaca username/password DB dari docker-compose.yml lama dan menghasilkan satu .env.v3 untuk V3, dengan JWT_SECRET dan ADMIN_REGISTER_KEY acak. Script tidak menimpa .env.v3 yang sudah ada. Jika gagal, salin .env.v3.example ke .env.v3 dan isi sendiri (termasuk URL-encoding password pada MONGO_URI). Jangan mengubah password DB yang sudah terinisialisasi tanpa prosedur rotasi. Jangan commit .env.v3 ke Git; tambahkan .env.v3 ke .gitignore yang sudah ada.
4. Jalankan `docker compose --env-file .env.v3 -f docker-compose.v3.yml up --build -d`. Build pertama memerlukan internet untuk image/paket npm. Lihat `docker compose --env-file .env.v3 -f docker-compose.v3.yml ps` dan `docker compose --env-file .env.v3 -f docker-compose.v3.yml logs --tail=100` jika ada error. Jalankan di folder project lama agar Compose memakai project name yang sama; jika terjadi konflik nama container, hentikan compose lama dengan `docker compose -f docker-compose.yml down` (JANGAN gunakan -v), lalu ulangi up.
5. Buka http://localhost:8080/admin-register.html. Isi nama, email, password minimal 10 karakter, dan ADMIN_REGISTER_KEY dari .env.v3. Setelah mendaftar, kamu masuk dashboard. Untuk login berikutnya: http://localhost:8080/admin-login.html. Jangan sebarkan kode registrasi; semua pendaftaran admin membutuhkan kode ini.
6. Buka http://localhost:8080/ (pelanggan). Pelanggan langsung pesan tanpa login. Tombol Login Admin menuju panel operasional. Uji Cash dulu dengan menu yang tersedia. Untuk QRIS, simpan gambar QRIS merchant VALID di gateway/public/qris.png (folder lama). Gateway baru membaca gambar itu melalui bind mount; refresh browser jika mengganti gambar. QRIS statis memerlukan pelanggan mengetik nominal, petugas mencocokkan transaksi di aplikasi merchant. Tidak ada verifikasi otomatis atau simulasi pembayaran yang dianggap lunas.
7. Di dashboard admin, konfirmasi pembayaran hanya setelah benar-benar menerima uang. Mulai masak, selesaikan. Halaman pelanggan berubah otomatis setiap 3 detik menjadi /payment-confirmed.html lalu /order-completed.html. Pembatalan hanya untuk pesanan QUEUED/UNPAID; jika pelanggan telah transfer tetapi status belum dikonfirmasi, hubungi kasir, jangan batalkan sendiri. Tidak ada refund otomatis.

## URL
- / : menu, keranjang, guest
- /login.html, /register.html : alamat lama, dialihkan ke menu
- /admin-login.html, /admin-register.html : akun admin
- /cook.html : dashboard admin (antrean live, transaksi, menu CRUD, API health & docs, database viewer)
- /jwt.html : unduh token admin untuk uji API (rahasia, maksimal 8 jam)
- /orders.html : riwayat tamu pada tab yang sama
- /payment.html?id=... : pembayaran/status; URL berganti sesuai status sebenarnya
- /payment-confirmed.html?id=... dan /order-completed.html?id=... : tampilan status terverifikasi, bukan pemicu perubahan status

## Uji penerimaan
- Guest dapat lihat menu dan checkout Cash; tanpa login, GET /api/canteen/orders/fifo harus 401.
- Akses halaman cook.html/jwt.html tanpa admin dialihkan ke login admin; API admin tanpa token harus 401, token user lama harus 403. Login/register baru dengan role user ditolak.
- Admin login; tambah/edit/nonaktifkan menu, buat pesanan dari halaman pelanggan, konfirmasi bayar, mulai masak, selesaikan. Periksa riwayat dan halaman pelanggan.
- Pesanan belum lunas dapat dibatalkan oleh pemilik (guest key pada sessionStorage (data akun lama tetap ada)) atau admin. Pesanan batal tidak muncul di FIFO. Sesudah lunas, cancel harus 409.
- Buka Health & Docs untuk uji baca HTTP, latensi, status, dan ping DB. POST/PATCH/DELETE dan endpoint sensitif/dinamis didokumentasikan tetapi tidak dipanggil otomatis (mencegah transaksi palsu atau perubahan data). Dashboard ini bukan Docker Desktop dan tidak mengontrol container. Jika auth tidak tersedia, dashboard admin tidak bisa login; lihat logs.
- Database viewer terbatas 200 baris per tabel/koleksi. Hash password, JWT dan guest key tidak ditampilkan. Riwayat selesai terbatas 500 dokumen; grafik dan angka pendapatan hanya mencakup hasil tersebut.
- JWT ditandatangani HS256, bukan enkripsi password; password di-hash scrypt dengan salt unik. Cookie HTTP-only SameSite=Strict. Logout menghapus cookie, bukan mencabut JWT yang sudah diunduh; berlaku sampai expiry. Guest key disimpan pada sessionStorage; tutup tab setelah menggunakan kiosk bersama. Login/registrasi pelanggan dinonaktifkan; checkout baru selalu sebagai guest. Admin logout tidak menghapus kunci guest pada tab yang sama.

## Kompatibilitas / batasan
- V3.1 menyediakan implementasi JavaScript Node.js terpisah untuk auth, main, gateway; kode TypeScript lama tetap disimpan. Tidak ada Docker Socket atau akses shell dari admin.
- PostgreSQL: tabel baru canteen_accounts_v3 (akun lama tidak dimigrasikan). MongoDB: koleksi default menuitems dan orders di database canteen_db, berdasarkan model Mongoose lama MenuItem/Order. Nama koleksi aktual belum dapat diverifikasi karena file model belum tersedia; ubah MENU_COLLECTION / ORDER_COLLECTION di .env.v3 jika diperlukan. Data lama tidak dihapus; jangan menggunakan kode V2 untuk memproses data V3 tanpa memahami perbedaan status/akun. Data uji lama tidak dikonfirmasi sebagai pembayaran.
- FIFO berdasarkan waktu masuk; tidak memaksa admin memproses satu per satu. QRIS masih statis/manual. Voucher dan animasi topping belum dibuat. Tidak ada idempotency key untuk retry checkout; jika jaringan gagal, cek antrean sebelum mencoba ulang.
- Akses host hanya 127.0.0.1. Ini prototipe lokal, bukan siap produksi: perlu TLS/Secure cookie, rate limiting lebih menyeluruh, revokasi token, audit log, backup, migrasi, dan pengujian keamanan sebelum publikasi. Jangan expose database dan jangan bagikan .env.v3 atau JWT.
- Tes yang dilakukan di lingkungan pembuatan: syntax check seluruh JS, parsing YAML, unit test JWT sign/verify. Docker dan dependensi runtime belum tersedia sehingga build container, integrasi DB, dan browser E2E belum diuji.

## Kembali ke V2
Stop V3: `docker compose --env-file .env.v3 -f docker-compose.v3.yml down` (tanpa -v). Start versi lama dengan `docker compose -f docker-compose.yml up --build -d`. Kode dan file lama tidak ditimpa. V3 tetap menulis database yang sama, sehingga backup sebelum upgrade penting; versi lama tidak memahami semua status/metadata V3.

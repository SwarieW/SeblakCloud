# Kantin Seblak V3.4

## Pembaruan Utama V3.4
1. **Penyimpanan Perangkat Otomatis (Persistent Guest Orders & Basket):**
   - Keranjang belanja (`ks_draft_cart`) dan daftar pesanan pelanggan (`ks_order:<id>`) tersimpan di `localStorage` perangkat (masa simpan 7 hari), sehingga pelanggan tetap memiliki data keranjang & status pesanan walau tidak sengaja keluar halaman atau menutup tab.
2. **Antrean FIFO Dapur Terbatas + Pembatalan Sebelum Masuk Dapur:**
   - Endpoint `GET /api/canteen/orders/fifo` menampilkan `FIFO_VISIBLE_LIMIT` (default `3`) pesanan terdepan di layar dapur (`cook.html`).
   - Pesanan di belakang antrean yang belum masuk layar dapur (`inCookQueue: false`) masih dapat dibatalkan sendiri oleh pelanggan lewat halaman `payment.html` atau `orders.html`.
3. **Tombol Buang Item Cepat (`✕ Buang`) di Keranjang & Kartu Menu:**
   - Pelanggan dapat langsung membuang item yang salah klik dari daftar menu maupun dari keranjang tanpa harus mengurangi satu per satu.
4. **Rekonsiliasi Database & Inventaris (`04 Rekonsiliasi & DB`):**
   - Audit otomatis kesesuaian total transaksi, status pembayaran vs status masak, orphaned `stockHolds`, dan stok pembatalan (`GET /api/canteen/admin/reconcile` & `POST /api/canteen/admin/reconcile/fix`).
5. **Konfigurasi Local PC Reverse Proxy (`edge-proxy/` & `docker-compose.edge-proxy.yml`):**
   - Siap dijalankan di PC lokal sebagai gerbang keamanan (rate limiting per IP, security headers, X-Forwarded-For, dan auto-failover Azure -> AWS) sebelum trafik mencapai layanan Cloud.

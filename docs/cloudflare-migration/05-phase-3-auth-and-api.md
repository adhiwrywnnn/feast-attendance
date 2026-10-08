# Fase 3: Auth, RBAC, dan API Framework

> Status: implementasi dan verifikasi lokal. Worker belum memiliki route
> production. GAS, Sheets, Drive, Pages bridge, dan traffic production tidak
> diubah.

## 1. Scope

Fase ini menyediakan boundary auth yang dapat dipakai modul domain berikutnya:

- login dan logout melalui Worker;
- session opaque yang disimpan sebagai digest di D1;
- verifikasi hash legacy dan transparent rehash;
- password-version invalidation;
- cookie dan CSRF guard;
- login rate limit berbasis D1;
- helper authorization untuk role, permission, dan ownership;
- compatibility RPC auth yang eksplisit.

Business RPC selain auth tetap mengembalikan `501` dan tidak pernah diteruskan
ke GAS oleh Worker.

## 2. Password migration

Verifier legacy mengikuti `AuthService.gs` secara byte-for-byte:

```text
H0 = SHA-256(password + "::" + salt)
Hi = SHA-256(hex(Hi-1) + "::" + salt)
```

Format `sha256i$<iterations>$<hex>` dan bare 64-hex single-round diterima.
Pada login sukses, credential ditulis ulang sebagai:

- algorithm: `pbkdf2_sha256`;
- hash: 256-bit PBKDF2 output dalam base64url;
- params: JSON berisi salt random 16 byte dan iterations;
- default work factor: 50.000 iterations, dapat diatur melalui
  `PASSWORD_HASH_ITERATIONS` dalam environment non-secret.

Password hash, salt, dan credential tidak pernah masuk response atau log.

## 3. Session cookie

- Cookie session: `feast_session`.
- Nilai cookie adalah random 32-byte secret; D1 hanya menyimpan SHA-256 digest
  sebagai `sessions.id`.
- TTL default 6 jam, sama dengan `CONFIG.SESSION_TTL_SEC` legacy.
- Session query mensyaratkan belum revoked, belum expired, user aktif, dan
  `password_version_at_issue = users.password_version`.
- Cookie session selalu `HttpOnly`, `Path=/`, `SameSite=Lax`; `Secure` aktif
  pada HTTPS/staging/production dan dapat false hanya untuk local HTTP.
- Response profile tidak mengandung `token` atau raw session secret.

## 4. CSRF dan origin

State-changing request harus same-origin ketika `Origin`/`Referer` tersedia.
Cookie `feast_csrf` yang bukan HttpOnly dipasangkan dengan header
`X-CSRF-Token`. Cookie ini bukan credential dan tidak dapat membuat session.

Login tidak memerlukan CSRF token karena belum ada session, tetapi tetap
menolak explicit cross-origin request. Logout dan perubahan credential
memerlukan CSRF ketika session aktif.

## 5. Rate limit

Setiap login menaikkan dua counter D1:

- username normalized;
- coarse client bucket satu arah, tanpa menyimpan IP mentah.

Default limit adalah 12 percobaan per 5 menit. `auth_login_limits` adalah
otoritas counter; tidak ada fallback in-memory atau KV yang dapat melewati
guard saat Worker isolate berganti.

## 6. RPC yang didukung

RPC auth Worker yang menerima cookie session:

- `login(username, password)`;
- `logout()`;
- `changePassword(currentPassword, newPassword)`;
- `changeUsername(newUsername)`.

Argumen raw legacy token tidak dipakai. `edgeLogin`, `exportEdgeAuthUsers`,
`loginWithDashboard`, profile photo, dan semua domain RPC tetap belum
diimplementasikan pada Worker.

## 7. RBAC baseline

`apps/api/src/policies/rbac.mjs` tetap memakai matrix `Config.gs` tanpa
pelebaran permission. `apps/api/src/modules/auth/guards.mjs` adalah boundary
terpusat untuk role, permission, dan ownership employee. Route
`/api/jobs/recent` kini mensyaratkan permission `administration`.

## 8. Rollback dan batas fase

Tidak ada perubahan production routing atau frontend legacy dalam fase ini.
Rollback lokal adalah menghapus penggunaan route Worker baru dan tetap memakai
Pages bridge/GAS yang sudah ada. Migrasi D1 `0011_auth_login_limits.sql`
append-only dan tidak menghapus data lama.

Uji staging, sinkronisasi credential dari Google, provisioning secret/resource,
dan cutover membutuhkan approval gate terpisah.

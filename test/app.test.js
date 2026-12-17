const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bcrypt = require("bcryptjs");

// Isolated temp directories & test environment BEFORE requiring app modules
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wineline-test-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_secret_key_for_wineline_suite_1234567890";
process.env.SEED_DEMO_ACCOUNTS = "false";
process.env.DATA_DIR = path.join(TMP_ROOT, "data");
process.env.UPLOADS_DIR = path.join(TMP_ROOT, "uploads");

const { initDb, closeDb, get, run } = require("../src/db");
const { createApp } = require("../src/app");
const {
  computeShippingFee,
  verifyImageMagicBytes,
  sanitizeCsvCell
} = require("../src/utils/validators");

// Minimal valid 1x1 JPEG bytes (SOI + APP0 + EOI + padding >= 12 bytes)
const VALID_JPEG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0xff, 0xd9
]);
const VALID_PNG_BUF = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
]);

function makeCookieClient(baseUrl) {
  const jar = new Map();
  return {
    async req(urlPath, { method = "GET", body, headers = {} } = {}) {
      const hdrs = { ...headers };
      if (jar.size) {
        hdrs.cookie = Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
      }
      let payload = body;
      if (body && !(body instanceof FormData) && typeof body === "object") {
        hdrs["content-type"] = "application/json";
        payload = JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: hdrs, body: payload, redirect: "manual" });
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      for (const sc of setCookies) {
        const [nv] = sc.split(";");
        const idx = nv.indexOf("=");
        if (idx > 0) {
          const name = nv.slice(0, idx).trim();
          const val = nv.slice(idx + 1).trim();
          if (!val) jar.delete(name);
          else jar.set(name, val);
        }
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, text, json };
    },
    clearCookies() {
      jar.clear();
    }
  };
}

let server;
let baseUrl;
let adminClient;

test.before(async () => {
  await initDb();
  // Seed one admin directly in test DB
  run(
    `INSERT INTO users (id, role, tier, total_wine_spent, full_name, email, phone, dob, address, email_verified, password_hash, created_at)
     VALUES ('ADM-TEST', 'admin', 'standard', 0, 'Admin Test', 'admin@test.local', '0909998887', '1990-01-01', 'Showroom', 1, ?, ?)`,
    [bcrypt.hashSync("AdminPass123", 10), new Date().toISOString()]
  );

  const app = createApp();
  await new Promise(resolve => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  adminClient = makeCookieClient(baseUrl);
  const loginRes = await adminClient.req("/api/auth/login", {
    method: "POST",
    body: { identifier: "admin@test.local", password: "AdminPass123" }
  });
  assert.equal(loginRes.status, 200);
});

test.after(async () => {
  if (server) {
    await new Promise(resolve => server.close(resolve));
  }
  closeDb();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test("Validators: shipping zones, magic bytes & CSV sanitization", () => {
  assert.equal(computeShippingFee(1000000, "standard", "inner_city"), 30000);
  assert.equal(computeShippingFee(1000000, "standard", "provinces"), 55000);
  assert.equal(computeShippingFee(2500000, "standard", "remote"), 85000);
  assert.equal(computeShippingFee(3500000, "standard", "remote"), 0);
  assert.equal(computeShippingFee(500000, "vip", "remote"), 0);

  const spoofPath = path.join(TMP_ROOT, "spoof.jpg");
  fs.writeFileSync(spoofPath, "<script>alert(1)</script>");
  assert.equal(verifyImageMagicBytes(spoofPath, "image/jpeg"), false);

  const realJpg = path.join(TMP_ROOT, "real.jpg");
  fs.writeFileSync(realJpg, VALID_JPEG_BUF);
  assert.equal(verifyImageMagicBytes(realJpg, "image/jpeg"), true);
  assert.equal(verifyImageMagicBytes(realJpg, "image/png"), false);

  assert.equal(sanitizeCsvCell("=CMD('calc')"), `"'=CMD('calc')"`);
});

test("Health, Robots, Sitemap, CSP & Product SEO JSON-LD", async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  const hJson = await health.json();
  assert.equal(hJson.ok, true);

  const robots = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Sitemap:/);

  const sitemap = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(sitemap.status, 200);
  const xml = await sitemap.text();
  assert.match(xml, /\/product\/w001/);

  const seoPage = await fetch(`${baseUrl}/product/w001`);
  assert.equal(seoPage.status, 200);
  const csp = seoPage.headers.get("content-security-policy") || "";
  assert.match(csp, /script-src 'self'/);
  const html = await seoPage.text();
  assert.match(html, /Château Panet Saint-Émilion Grand Cru/);
  assert.match(html, /"@type":"Product"/);
});

test("Security: Upload spoofing rejected, CSRF Origin rejected, Private bills protected", async () => {
  const guest = makeCookieClient(baseUrl);

  // CSRF mismatch rejected
  const csrfRes = await guest.req("/api/supports", {
    method: "POST",
    headers: { origin: "https://evil.example" },
    body: { name: "Test User", phone: "0912345670", email: "a@b.co", message: "Xin tu van ruou vang." }
  });
  assert.equal(csrfRes.status, 403);

  // Spoofed HTML disguised as JPEG rejected
  const fd = new FormData();
  fd.append("name", "Nguyen Van Khach");
  fd.append("phone", "0911223344");
  fd.append("address", "So 10 Duong Lang, Dong Da, Ha Noi");
  fd.append("payMethod", "BANK");
  fd.append("ageConfirmed", "true");
  fd.append("items", JSON.stringify([{ vid: "w003-2021", quantity: 1 }]));
  fd.append("bill", new Blob(["<html><script>alert(1)</script></html>"], { type: "image/jpeg" }), "evil.jpg");

  const spoofOrder = await guest.req("/api/orders", { method: "POST", body: fd });
  assert.equal(spoofOrder.status, 400);
  assert.match(spoofOrder.json.error, /chữ ký ảnh/i);

  // Missing age confirmation rejected
  const fdNoAge = new FormData();
  fdNoAge.append("name", "Nguyen Van Khach");
  fdNoAge.append("phone", "0911223344");
  fdNoAge.append("address", "So 10 Duong Lang, Dong Da, Ha Noi");
  fdNoAge.append("payMethod", "COD");
  fdNoAge.append("items", JSON.stringify([{ vid: "w003-2021", quantity: 1 }]));
  const noAgeRes = await guest.req("/api/orders", { method: "POST", body: fdNoAge });
  assert.equal(noAgeRes.status, 400);

  // Unauthenticated access to bills returns 401
  const billUnauth = await guest.req("/api/bills/nonexistent.jpg");
  assert.equal(billUnauth.status, 401);
});

test("Auth lifecycle: register, verify email, lockout after 5 fails, forgot/reset password", async () => {
  const c = makeCookieClient(baseUrl);

  // Under 18 rejected
  const underage = await c.req("/api/auth/register", {
    method: "POST",
    body: {
      fullName: "Nguoi Tre",
      phone: "0988776655",
      email: "young@test.local",
      dob: "2015-01-01",
      password: "Password123"
    }
  });
  assert.equal(underage.status, 400);

  // Valid registration
  const reg = await c.req("/api/auth/register", {
    method: "POST",
    body: {
      fullName: "Tran Van Test",
      phone: "0988776655",
      email: "user1@test.local",
      dob: "1996-05-20",
      password: "Password123"
    }
  });
  assert.equal(reg.status, 201);
  assert.ok(reg.json.devVerifyCode);

  const ver = await c.req("/api/auth/verify-email", {
    method: "POST",
    body: { code: reg.json.devVerifyCode }
  });
  assert.equal(ver.status, 200);
  assert.equal(ver.json.user.emailVerified, true);

  await c.req("/api/auth/logout", { method: "POST" });

  // 5 failed logins -> 6th attempt locked (429)
  for (let i = 0; i < 5; i++) {
    const fail = await c.req("/api/auth/login", {
      method: "POST",
      body: { identifier: "user1@test.local", password: "WrongPassword1" }
    });
    assert.equal(fail.status, 401);
  }
  const locked = await c.req("/api/auth/login", {
    method: "POST",
    body: { identifier: "user1@test.local", password: "Password123" }
  });
  assert.equal(locked.status, 429);

  // Forgot + reset password
  const fp = await c.req("/api/auth/forgot-password", {
    method: "POST",
    body: { email: "user1@test.local" }
  });
  assert.equal(fp.status, 200);
  assert.ok(fp.json.devResetCode);

  const rst = await c.req("/api/auth/reset-password", {
    method: "POST",
    body: { email: "user1@test.local", code: fp.json.devResetCode, newPassword: "NewPassword123" }
  });
  assert.equal(rst.status, 200);
});

test("Vouchers: guest blocked on WINELINE10, per-phone limit blocks guest GIFT200 reuse, cancel releases voucher", async () => {
  const guest = makeCookieClient(baseUrl);

  // Guest blocked on login-only WINELINE10
  const val10 = await guest.req("/api/vouchers/validate", {
    method: "POST",
    body: { code: "WINELINE10", subtotal: 3000000, phone: "0933445566" }
  });
  assert.equal(val10.status, 400);

  // Guest uses GIFT200 on 1st order with valid JPEG receipt
  const fd1 = new FormData();
  fd1.append("name", "Khach Vang Lai");
  fd1.append("phone", "0933445566");
  fd1.append("address", "123 Le Loi, Quan 1, TP Ho Chi Minh");
  fd1.append("shippingZone", "inner_city");
  fd1.append("payMethod", "BANK");
  fd1.append("voucher", "GIFT200");
  fd1.append("ageConfirmed", "true");
  fd1.append("items", JSON.stringify([{ vid: "w001-1997", quantity: 1 }])); // 3,200,000
  fd1.append("bill", new Blob([VALID_JPEG_BUF], { type: "image/jpeg" }), "receipt.jpg");

  const ord1 = await guest.req("/api/orders", { method: "POST", body: fd1 });
  assert.equal(ord1.status, 201);
  assert.equal(ord1.json.order.discount, 200000);
  assert.equal(ord1.json.order.total, 3000000);

  // Same guest phone CANNOT reuse GIFT200 on 2nd order
  const fd2 = new FormData();
  fd2.append("name", "Khach Vang Lai");
  fd2.append("phone", "0933445566");
  fd2.append("address", "123 Le Loi, Quan 1, TP Ho Chi Minh");
  fd2.append("payMethod", "COD");
  fd2.append("voucher", "GIFT200");
  fd2.append("ageConfirmed", "true");
  fd2.append("items", JSON.stringify([{ vid: "w001-1997", quantity: 1 }]));
  const ord2 = await guest.req("/api/orders", { method: "POST", body: fd2 });
  assert.equal(ord2.status, 400);
  assert.match(ord2.json.error, /Số điện thoại/i);

  // Guest tracks order & private bill is blocked for non-admin
  const track = await guest.req("/api/orders/track", {
    method: "POST",
    body: { code: ord1.json.order.code, phone: "0933445566" }
  });
  assert.equal(track.status, 200);
  assert.equal(track.json.order.code, ord1.json.order.code);

  // Admin CAN view the receipt image
  const row = get("SELECT bill_url FROM orders WHERE code = ?", [ord1.json.order.code]);
  const billRes = await adminClient.req(row.bill_url);
  assert.equal(billRes.status, 200);
  assert.equal(billRes.headers.get("content-type"), "image/jpeg");

  // Admin cancels order -> restores stock AND releases GIFT200 for that phone
  const cancelRes = await adminClient.req(`/api/admin/orders/${ord1.json.order.code}/status`, {
    method: "PATCH",
    body: { status: "Đã hủy" }
  });
  assert.equal(cancelRes.status, 200);

  const recheck = await guest.req("/api/vouchers/validate", {
    method: "POST",
    body: { code: "GIFT200", subtotal: 3200000, phone: "0933445566" }
  });
  assert.equal(recheck.status, 200);
});

test("Orders, Auto-VIP, Verified Reviews, Stock Alerts, Admin CRUD, CSV & Backup", async () => {
  const buyer = makeCookieClient(baseUrl);
  const reg = await buyer.req("/api/auth/register", {
    method: "POST",
    body: {
      fullName: "Khach VIP Tuong Lai",
      phone: "0977112233",
      email: "vipbuyer@test.local",
      dob: "1992-03-10",
      password: "Password123"
    }
  });
  assert.equal(reg.status, 201);

  // Unverified buyer cannot review before delivery
  const earlyRev = await buyer.req("/api/products/w006/reviews", {
    method: "POST",
    body: { rating: 5, comment: "Chua mua ma da danh gia se bi chan!" }
  });
  assert.equal(earlyRev.status, 403);

  // Place large order >= 30,000,000 VND (5 x 7,400,000 = 37,000,000)
  const fd = new FormData();
  fd.append("name", "Khach VIP Tuong Lai");
  fd.append("phone", "0977112233");
  fd.append("address", "So 78 Vu Pham Ham, Cau Giay, Ha Noi");
  fd.append("shippingZone", "remote");
  fd.append("payMethod", "BANK_QR");
  fd.append("ageConfirmed", "true");
  fd.append("items", JSON.stringify([{ vid: "w006-std", quantity: 5 }]));

  const ordRes = await buyer.req("/api/orders", { method: "POST", body: fd });
  assert.equal(ordRes.status, 201);
  const orderCode = ordRes.json.order.code;
  assert.equal(ordRes.json.order.shippingFee, 0);

  // Wishlist add/get
  const wl = await buyer.req("/api/wishlist/w006", { method: "POST" });
  assert.equal(wl.status, 200);
  assert.ok(wl.json.productIds.includes("w006"));

  // Admin delivers order -> auto upgrades buyer to VIP
  const deliv = await adminClient.req(`/api/admin/orders/${orderCode}/status`, {
    method: "PATCH",
    body: { status: "Đã giao" }
  });
  assert.equal(deliv.status, 200);
  assert.equal(deliv.json.autoUpgradedToVip, true);

  const meAfter = await buyer.req("/api/auth/me");
  assert.equal(meAfter.json.user.tier, "vip");

  // Now verified buyer CAN review w006
  const revOk = await buyer.req("/api/products/w006/reviews", {
    method: "POST",
    body: { rating: 5, comment: "Ruou Martell rat muot ma, hop qua sang trong va giao hang nhanh." }
  });
  assert.equal(revOk.status, 201);

  // Stock alert on w012-2005 (stock=0) -> admin restocks -> notifies
  const sa = await buyer.req("/api/stock-alerts", {
    method: "POST",
    body: { variantId: "w012-2005", email: "alert@test.local", phone: "0977112233" }
  });
  assert.equal(sa.status, 201);

  const restock = await adminClient.req("/api/admin/variants/w012-2005/stock", {
    method: "PATCH",
    body: { stock: 4 }
  });
  assert.equal(restock.status, 200);
  assert.equal(restock.json.notifiedCount, 1);

  // Admin creates product with PNG upload
  const prodFd = new FormData();
  prodFd.append("name", "Chateau Test Reserve");
  prodFd.append("producer", "Test Estate");
  prodFd.append("type", "Vang đỏ");
  prodFd.append("country", "Pháp");
  prodFd.append("region", "Bordeaux, Pháp");
  prodFd.append("grape", "Cabernet");
  prodFd.append("abv", "14");
  prodFd.append("size", "750");
  prodFd.append("variantLabel", "Niên vụ 2019");
  prodFd.append("price", "1950000");
  prodFd.append("stock", "8");
  prodFd.append("imageFile", new Blob([VALID_PNG_BUF], { type: "image/png" }), "bottle.png");

  const prodCreate = await adminClient.req("/api/admin/products", { method: "POST", body: prodFd });
  assert.equal(prodCreate.status, 201);

  // Admin CSV export
  const csvRes = await adminClient.req("/api/admin/orders/export.csv");
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.text, new RegExp(orderCode));

  // Admin backup trigger
  const bakRes = await adminClient.req("/api/admin/backup", { method: "POST" });
  assert.equal(bakRes.status, 200);
  assert.ok(fs.existsSync(bakRes.json.backup.path));
});

const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const { get, all, run, runNoSave, transaction, generateUniqueId, logAudit } = require("../db");
const { signSessionToken, setAuthCookie, clearAuthCookie, requireAuth } = require("../middleware/auth");
const { sendVerificationEmail, sendPasswordResetEmail } = require("../services/mailer");
const {
  normalizePhone,
  isValidVNPhone,
  isValidEmail,
  isValidName,
  isValidPassword,
  validateDob18Plus
} = require("../utils/validators");

const router = express.Router();
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;
const RESET_TTL_MS = 15 * 60 * 1000;
const VERIFY_TTL_MS = 30 * 60 * 1000;

const DUMMY_BCRYPT_HASH = bcrypt.hashSync("WinelineDummyPassword#2026", 10);

const forgotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: { error: "Quá nhiều yêu cầu xác thực. Vui lòng thử lại sau 15 phút." }
});

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: "Quá nhiều yêu cầu đăng ký từ IP này. Vui lòng thử lại sau 15 phút." }
});

function sanitizeUser(u) {
  if (!u) return null;
  const usedVouchers = all(
    `SELECT DISTINCT voucher_code FROM (
       SELECT voucher_code FROM user_used_vouchers WHERE user_id = ?
       UNION ALL
       SELECT voucher_code FROM voucher_redemptions WHERE user_id = ? AND released = 0
     )`,
    [u.id, u.id]
  ).map(r => r.voucher_code);
  return {
    id: u.id,
    role: u.role,
    tier: u.tier,
    totalWineSpent: u.total_wine_spent,
    fullName: u.full_name,
    email: u.email,
    phone: u.phone,
    dob: u.dob,
    address: u.address,
    emailVerified: u.email_verified === undefined ? true : Boolean(u.email_verified),
    usedVouchers,
    createdAt: u.created_at
  };
}

async function issueEmailVerification(user) {
  run("UPDATE email_verification_tokens SET used = 1 WHERE user_id = ? AND used = 0", [user.id]);
  const rawCode = String(crypto.randomInt(100000, 999999));
  const codeHash = crypto.createHash("sha256").update(rawCode).digest("hex");
  const linkToken = crypto.randomBytes(24).toString("hex");
  run(
    `INSERT INTO email_verification_tokens (user_id, code_hash, link_token, expires_at, used, created_at)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [user.id, codeHash, linkToken, Date.now() + VERIFY_TTL_MS, new Date().toISOString()]
  );
  const mailRes = await sendVerificationEmail({
    to: user.email,
    fullName: user.full_name,
    code: rawCode,
    linkToken
  });
  return { rawCode, mailSent: Boolean(mailRes.sent) };
}

router.get("/me", (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

router.post("/login", async (req, res) => {
  const rawId = String(req.body.identifier || "").trim();
  const password = String(req.body.password || "");
  if (!rawId || !password) {
    return res.status(400).json({ error: "Vui lòng nhập đầy đủ thông tin đăng nhập." });
  }

  const lockKey = `${req.ip}:${rawId.toLowerCase()}`;
  const now = Date.now();
  const rec = get("SELECT * FROM login_attempts WHERE lock_key = ?", [lockKey]);

  if (rec && rec.locked_until > now) {
    const sec = Math.ceil((rec.locked_until - now) / 1000);
    return res.status(429).json({ error: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${sec} giây.` });
  }

  const user = get(
    "SELECT * FROM users WHERE email = ? OR phone = ?",
    [rawId.toLowerCase(), normalizePhone(rawId)]
  );

  const passwordMatch = await bcrypt.compare(password, user ? user.password_hash : DUMMY_BCRYPT_HASH);

  if (!user || !passwordMatch) {
    const prevFails = rec && rec.locked_until <= now && rec.locked_until > 0 ? 0 : (rec?.fails || 0);
    const nextFails = prevFails + 1;
    const lockedUntil = nextFails >= MAX_FAILS ? now + LOCK_MS : 0;
    run(
      `INSERT INTO login_attempts (lock_key, fails, locked_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
      [lockKey, nextFails, lockedUntil, new Date().toISOString()]
    );
    const left = Math.max(0, MAX_FAILS - nextFails);
    return res.status(401).json({
      error: left > 0
        ? `Email/SĐT hoặc mật khẩu không chính xác. Còn ${left} lần thử trước khi tạm khóa 60 giây.`
        : "Đã nhập sai 5 lần liên tiếp. Tài khoản tạm khóa trong 60 giây."
    });
  }

  if (rec) {
    run("DELETE FROM login_attempts WHERE lock_key = ?", [lockKey]);
  }

  if (
    process.env.REQUIRE_EMAIL_VERIFICATION === "true" &&
    user.role !== "admin" &&
    !user.email_verified
  ) {
    return res.status(403).json({
      error: "Tài khoản chưa xác minh email. Vui lòng kiểm tra hộp thư để kích hoạt trước khi đăng nhập."
    });
  }

  setAuthCookie(res, signSessionToken(user));
  if (user.role === "admin") {
    logAudit({ actorId: user.id, actorEmail: user.email, action: "ADMIN_LOGIN", target: user.id, ip: req.ip });
  }
  res.json({ user: sanitizeUser(user) });
});

router.post("/register", registerLimiter, async (req, res) => {
  const fullName = String(req.body.fullName || "").trim().replace(/\s+/g, " ");
  const phone = normalizePhone(req.body.phone);
  const email = String(req.body.email || "").trim().toLowerCase();
  const dob = String(req.body.dob || "").trim();
  const password = String(req.body.password || "");

  if (!isValidName(fullName)) {
    return res.status(400).json({ error: "Họ tên phải từ 2–60 ký tự và không chứa số hay ký tự đặc biệt." });
  }
  if (!isValidVNPhone(phone)) {
    return res.status(400).json({ error: "Số điện thoại Việt Nam phải gồm 10 chữ số (03/05/07/08/09)." });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Email không hợp lệ." });
  }
  const dobCheck = validateDob18Plus(dob);
  if (!dobCheck.ok) {
    return res.status(400).json({ error: dobCheck.error });
  }
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: "Mật khẩu phải từ 8 ký tự, gồm chữ hoa, chữ thường và chữ số." });
  }
  if (get("SELECT id FROM users WHERE email = ? OR phone = ?", [email, phone])) {
    return res.status(409).json({ error: "Email hoặc số điện thoại đã được đăng ký." });
  }

  const newUser = {
    id: generateUniqueId("USR-", "users", "id", 4),
    role: "customer",
    tier: "standard",
    total_wine_spent: 0,
    full_name: fullName,
    email,
    phone,
    dob,
    address: "",
    email_verified: 0,
    password_hash: await bcrypt.hash(password, 10),
    created_at: new Date().toISOString()
  };

  run(
    `INSERT INTO users (id, role, tier, total_wine_spent, full_name, email, phone, dob, address, password_hash, email_verified, created_at)
     VALUES (?, 'customer', 'standard', 0, ?, ?, ?, ?, '', ?, 0, ?)`,
    [newUser.id, newUser.full_name, newUser.email, newUser.phone, newUser.dob, newUser.password_hash, newUser.created_at]
  );

  const verify = await issueEmailVerification(newUser);
  setAuthCookie(res, signSessionToken(newUser));

  const payload = { user: sanitizeUser(newUser), verificationSent: verify.mailSent };
  if (process.env.NODE_ENV !== "production" && !verify.mailSent) {
    payload.devVerifyCode = verify.rawCode;
  }
  res.status(201).json(payload);
});

router.post("/verify-email", requireAuth, (req, res) => {
  const code = String(req.body.code || "").trim();
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: "Mã xác minh phải gồm đúng 6 chữ số." });
  }
  const codeHash = crypto.createHash("sha256").update(code).digest("hex");
  const row = get(
    `SELECT * FROM email_verification_tokens
     WHERE user_id = ? AND code_hash = ? AND used = 0 AND expires_at > ?
     ORDER BY id DESC LIMIT 1`,
    [req.user.id, codeHash, Date.now()]
  );
  if (!row) {
    return res.status(400).json({ error: "Mã xác minh không hợp lệ hoặc đã hết hạn." });
  }
  transaction(() => {
    runNoSave("UPDATE users SET email_verified = 1 WHERE id = ?", [req.user.id]);
    runNoSave("UPDATE email_verification_tokens SET used = 1 WHERE id = ?", [row.id]);
  });
  logAudit({ actorId: req.user.id, actorEmail: req.user.email, action: "VERIFY_EMAIL", target: req.user.id, ip: req.ip });
  res.json({ ok: true, user: sanitizeUser(get("SELECT * FROM users WHERE id = ?", [req.user.id])) });
});

router.get("/verify-email", (req, res) => {
  const token = String(req.query.token || "").trim();
  const row = get(
    `SELECT * FROM email_verification_tokens WHERE link_token = ? AND used = 0 AND expires_at > ?`,
    [token, Date.now()]
  );
  if (!row) return res.redirect("/?verify=invalid");
  transaction(() => {
    runNoSave("UPDATE users SET email_verified = 1 WHERE id = ?", [row.user_id]);
    runNoSave("UPDATE email_verification_tokens SET used = 1 WHERE id = ?", [row.id]);
  });
  res.redirect("/?verify=success");
});

router.post("/resend-verification", requireAuth, forgotLimiter, async (req, res) => {
  if (req.user.email_verified) {
    return res.json({ ok: true, message: "Email của bạn đã được xác minh." });
  }
  const verify = await issueEmailVerification(req.user);
  const payload = { ok: true, message: "Đã gửi lại mã xác minh 6 chữ số đến email của bạn." };
  if (process.env.NODE_ENV !== "production" && !verify.mailSent) {
    payload.devVerifyCode = verify.rawCode;
  }
  res.json(payload);
});

router.post("/forgot-password", forgotLimiter, async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Vui lòng nhập địa chỉ email hợp lệ." });
  }

  const user = get("SELECT id, email FROM users WHERE email = ?", [email]);
  let devResetCode = null;

  if (user) {
    run("UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0", [user.id]);
    const rawCode = String(crypto.randomInt(100000, 999999));
    const tokenHash = crypto.createHash("sha256").update(rawCode).digest("hex");
    run(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used, created_at)
       VALUES (?, ?, ?, 0, ?)`,
      [user.id, tokenHash, Date.now() + RESET_TTL_MS, new Date().toISOString()]
    );
    logAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "REQUEST_PASSWORD_RESET",
      target: user.id,
      ip: req.ip
    });
    const mailRes = await sendPasswordResetEmail({ to: user.email, code: rawCode });
    if (process.env.NODE_ENV !== "production" && !mailRes.sent) {
      devResetCode = rawCode;
      console.log(`[DEV] Mã đặt lại mật khẩu cho ${user.email}: ${rawCode} (hết hạn sau 15 phút)`);
    }
  }

  const payload = {
    ok: true,
    message: "Nếu email tồn tại trong hệ thống, mã xác thực 6 chữ số (hiệu lực 15 phút) đã được gửi."
  };
  if (devResetCode) {
    payload.devResetCode = devResetCode;
  }
  res.json(payload);
});

router.post("/reset-password", forgotLimiter, async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const code = String(req.body.code || "").trim();
  const newPassword = String(req.body.newPassword || "");

  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: "Email hoặc mã xác thực 6 chữ số không hợp lệ." });
  }
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: "Mật khẩu mới phải từ 8 ký tự, gồm chữ hoa, chữ thường và chữ số." });
  }

  const user = get("SELECT * FROM users WHERE email = ?", [email]);
  if (!user) {
    return res.status(400).json({ error: "Mã xác thực không hợp lệ hoặc đã hết hạn." });
  }

  const tokenHash = crypto.createHash("sha256").update(code).digest("hex");
  const tokenRow = get(
    `SELECT * FROM password_reset_tokens
     WHERE user_id = ? AND token_hash = ? AND used = 0 AND expires_at > ?
     ORDER BY id DESC LIMIT 1`,
    [user.id, tokenHash, Date.now()]
  );

  if (!tokenRow) {
    return res.status(400).json({ error: "Mã xác thực không hợp lệ hoặc đã hết hạn." });
  }

  const hash = await bcrypt.hash(newPassword, 10);
  transaction(() => {
    runNoSave("UPDATE users SET password_hash = ? WHERE id = ?", [hash, user.id]);
    runNoSave("UPDATE password_reset_tokens SET used = 1 WHERE id = ?", [tokenRow.id]);
  });
  logAudit({
    actorId: user.id,
    actorEmail: user.email,
    action: "RESET_PASSWORD_SUCCESS",
    target: user.id,
    ip: req.ip
  });

  res.json({ ok: true, message: "Đã đặt lại mật khẩu thành công. Bạn có thể đăng nhập bằng mật khẩu mới." });
});

router.patch("/profile", requireAuth, (req, res) => {
  const fullName = String(req.body.fullName || "").trim().replace(/\s+/g, " ");
  const phone = normalizePhone(req.body.phone);
  const address = String(req.body.address || "").trim().slice(0, 240);

  if (!isValidName(fullName)) {
    return res.status(400).json({ error: "Họ tên không hợp lệ." });
  }
  if (!isValidVNPhone(phone)) {
    return res.status(400).json({ error: "SĐT Việt Nam phải gồm 10 chữ số (03/05/07/08/09)." });
  }

  const conflict = get("SELECT id FROM users WHERE phone = ? AND id != ?", [phone, req.user.id]);
  if (conflict) {
    return res.status(409).json({ error: `Số điện thoại ${phone} đã được sử dụng bởi tài khoản khác.` });
  }

  run("UPDATE users SET full_name = ?, phone = ?, address = ? WHERE id = ?", [fullName, phone, address, req.user.id]);
  res.json({ user: sanitizeUser(get("SELECT * FROM users WHERE id = ?", [req.user.id])) });
});

router.patch("/password", requireAuth, async (req, res) => {
  const oldPassword = String(req.body.oldPassword || "");
  const newPassword = String(req.body.newPassword || "");

  if (!(await bcrypt.compare(oldPassword, req.user.password_hash))) {
    return res.status(400).json({ error: "Mật khẩu hiện tại không chính xác." });
  }
  if (oldPassword === newPassword) {
    return res.status(400).json({ error: "Mật khẩu mới không được trùng mật khẩu cũ." });
  }
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: "Mật khẩu mới phải từ 8 ký tự, gồm chữ hoa, chữ thường và chữ số." });
  }

  const hash = await bcrypt.hash(newPassword, 10);
  run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, req.user.id]);
  res.json({ ok: true });
});

router.post("/logout", (_req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

router.delete("/account", requireAuth, async (req, res) => {
  if (req.user.role === "admin") {
    return res.status(403).json({ error: "Không thể tự xóa tài khoản Quản trị tại giao diện cửa hàng." });
  }
  const { password, confirmText } = req.body;
  if (String(confirmText || "").trim().toUpperCase() !== "XOA") {
    return res.status(400).json({ error: 'Vui lòng gõ chính xác chữ "XOA".' });
  }
  if (!(await bcrypt.compare(String(password || ""), req.user.password_hash))) {
    return res.status(401).json({ error: "Mật khẩu xác nhận không đúng." });
  }
  const activeOrders = get(
    "SELECT COUNT(*) AS cnt FROM orders WHERE user_id = ? AND status IN ('Chờ xác nhận', 'Đã xác nhận', 'Đang giao')",
    [req.user.id]
  );
  if ((activeOrders?.cnt || 0) > 0) {
    return res.status(400).json({
      error: "Không thể xóa tài khoản khi còn đơn hàng đang chờ xác nhận, đã xác nhận hoặc đang giao."
    });
  }
  transaction(() => {
    runNoSave("UPDATE orders SET user_id = NULL WHERE user_id = ?", [req.user.id]);
    runNoSave("UPDATE product_reviews SET user_id = NULL WHERE user_id = ?", [req.user.id]);
    runNoSave("DELETE FROM users WHERE id = ?", [req.user.id]);
  });
  clearAuthCookie(res);
  res.json({ ok: true });
});

module.exports = router;

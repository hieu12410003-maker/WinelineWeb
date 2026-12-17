const jwt = require("jsonwebtoken");
const { get } = require("../db");

const COOKIE_NAME = "wineline_sid";
const INSECURE_PLACEHOLDERS = new Set([
  "thay_bang_chuoi_bi_mat_ngau_nhien_toi_thieu_32_ky_tu",
  "changeme",
  "secret"
]);

function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (secret.length < 32 || INSECURE_PLACEHOLDERS.has(secret)) {
    throw new Error(
      "Cấu hình bảo mật thiếu JWT_SECRET hợp lệ (tối thiểu 32 ký tự ngẫu nhiên, không dùng chuỗi mẫu)."
    );
  }
  return secret;
}

function signSessionToken(user) {
  return jwt.sign({ uid: user.id, role: user.role }, getJwtSecret(), {
    expiresIn: process.env.JWT_EXPIRES_IN || "12h"
  });
}

function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 12 * 60 * 60 * 1000
  });
}

function clearAuthCookie(res) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production"
  });
}

function attachUser(req, _res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) {
    req.user = null;
    return next();
  }
  try {
    const payload = jwt.verify(token, getJwtSecret());
    const user = get("SELECT * FROM users WHERE id = ?", [payload.uid]);
    req.user = user || null;
  } catch {
    req.user = null;
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Phiên đăng nhập hết hạn hoặc chưa đăng nhập." });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ error: "403 Forbidden: Chỉ tài khoản Quản trị (Admin) mới được phép truy cập." });
  }
  next();
}

/**
 * Defense-in-depth CSRF Origin/Referer check for state-changing API requests.
 */
function csrfOriginCheck(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const host = req.get("x-forwarded-host") || req.get("host");
  const origin = req.get("origin");
  const referer = req.get("referer");

  if (origin) {
    try {
      if (new URL(origin).host !== host) {
        return res.status(403).json({ error: "Yêu cầu bị từ chối do nguồn gốc (Origin) không hợp lệ." });
      }
    } catch {
      return res.status(403).json({ error: "Header Origin không hợp lệ." });
    }
  } else if (referer) {
    try {
      if (new URL(referer).host !== host) {
        return res.status(403).json({ error: "Yêu cầu bị từ chối do Referer không hợp lệ." });
      }
    } catch {
      return res.status(403).json({ error: "Header Referer không hợp lệ." });
    }
  }
  next();
}

module.exports = {
  COOKIE_NAME,
  getJwtSecret,
  signSessionToken,
  setAuthCookie,
  clearAuthCookie,
  attachUser,
  requireAuth,
  requireAdmin,
  csrfOriginCheck
};

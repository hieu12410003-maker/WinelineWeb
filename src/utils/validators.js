const fs = require("fs");

const MAX_PER_VARIANT = 12;
const MAX_BOTTLES_PER_ORDER = 36;
const VIP_AUTO_SPEND_THRESHOLD = 30000000;

const TIER_DISCOUNT = { standard: 0, vip: 8, vvip: 15 };
const PLAN_PRICES = { vip: 5000000, vvip: 20000000 };

const SHIPPING_ZONES = {
  inner_city: {
    key: "inner_city",
    label: "Nội thành Hà Nội / TP.HCM / Đà Nẵng (Giao bảo ôn 2–4h)",
    fee: 30000,
    freeThreshold: 2000000
  },
  provinces: {
    key: "provinces",
    label: "Các tỉnh thành khác (Đóng gói chống sốc + túi giữ nhiệt)",
    fee: 55000,
    freeThreshold: 2000000
  },
  remote: {
    key: "remote",
    label: "Vùng xa / Hải đảo",
    fee: 85000,
    freeThreshold: 3500000
  }
};

function normalizePhone(raw) {
  let s = String(raw || "").replace(/[\s.\-()]/g, "");
  if (s.startsWith("+84")) s = "0" + s.slice(3);
  else if (s.startsWith("84") && s.length === 11) s = "0" + s.slice(2);
  return s;
}

function isValidVNPhone(phone) {
  return /^(03|05|07|08|09)\d{8}$/.test(phone);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || "").trim().toLowerCase());
}

function isValidName(raw) {
  const name = String(raw || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) return false;
  if (/[0-9!@#$%^&*()_+=\[\]{};:"\\|,<>/?~`]/.test(name)) return false;
  return true;
}

function isValidPassword(pw) {
  const s = String(pw || "");
  return s.length >= 8 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);
}

function isSafeLocalProductImage(imgPath) {
  const s = String(imgPath || "").trim().replace(/^\/+/, "");
  return /^images\/products\/[a-zA-Z0-9._-]+$/.test(s);
}

function validateDob18Plus(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) {
    return { ok: false, error: "Ngày sinh không hợp lệ (YYYY-MM-DD)." };
  }
  const [y, m, d] = isoStr.split("-").map(Number);
  const dob = new Date(y, m - 1, d);
  if (dob.getFullYear() !== y || dob.getMonth() !== m - 1 || dob.getDate() !== d) {
    return { ok: false, error: "Ngày sinh không tồn tại trên lịch." };
  }
  const now = new Date();
  if (dob > now) return { ok: false, error: "Ngày sinh không được ở tương lai." };
  let age = now.getFullYear() - y;
  const mDiff = now.getMonth() - (m - 1);
  if (mDiff < 0 || (mDiff === 0 && now.getDate() < d)) age--;
  if (age > 120) return { ok: false, error: "Năm sinh không hợp lệ." };
  if (age < 18) return { ok: false, error: "Người dùng phải đủ 18 tuổi trở lên." };
  return { ok: true, age };
}

function getShippingZone(zoneKey) {
  return SHIPPING_ZONES[zoneKey] || SHIPPING_ZONES.inner_city;
}

function computeShippingFee(subtotal, tier, zoneKey = "inner_city") {
  if (subtotal <= 0) return 0;
  if (tier === "vip" || tier === "vvip") return 0;
  const zone = getShippingZone(zoneKey);
  return subtotal >= zone.freeThreshold ? 0 : zone.fee;
}

/**
 * Inspect first 12 bytes (magic bytes) to detect genuine JPEG, PNG, or WEBP image.
 */
function detectImageMimeFromMagicBytes(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (bytesRead < 12) return null;

    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) {
      return "image/png";
    }
    if (
      buf.slice(0, 4).toString("ascii") === "RIFF" &&
      buf.slice(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    return null;
  } catch {
    return null;
  }
}

function verifyImageMagicBytes(filePath, expectedMime = null) {
  const detected = detectImageMimeFromMagicBytes(filePath);
  if (!detected) return false;
  if (expectedMime && detected !== expectedMime) return false;
  return true;
}

function sanitizeCsvCell(val) {
  let s = String(val ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Server-side authoritative voucher evaluation against DB rules & constraints.
 */
function evaluateVoucher({ dbGet, code, subtotal, tierDiscount = 0, user = null, phone = "" }) {
  const normalizedCode = String(code || "").trim().toUpperCase();
  if (!normalizedCode) {
    return { ok: false, error: "Vui lòng nhập mã giảm giá." };
  }

  const rule = dbGet("SELECT * FROM vouchers WHERE code = ?", [normalizedCode]);
  if (!rule) {
    return { ok: false, error: `Mã giảm giá ${normalizedCode} không tồn tại.` };
  }
  if (!rule.active) {
    return { ok: false, error: `Mã giảm giá ${normalizedCode} hiện đang tạm ngưng.` };
  }

  const nowMs = Date.now();
  if (rule.starts_at) {
    const startMs = Date.parse(rule.starts_at);
    if (Number.isFinite(startMs) && nowMs < startMs) {
      return { ok: false, error: `Mã ${normalizedCode} chưa đến thời gian áp dụng.` };
    }
  }
  if (rule.expires_at) {
    const expMs = Date.parse(rule.expires_at);
    if (Number.isFinite(expMs) && nowMs > expMs) {
      return { ok: false, error: `Mã ${normalizedCode} đã hết hạn sử dụng.` };
    }
  }

  if (rule.max_uses != null && rule.used_count >= rule.max_uses) {
    return { ok: false, error: `Mã ${normalizedCode} đã hết lượt sử dụng.` };
  }

  if (subtotal < rule.min_order) {
    return {
      ok: false,
      error: `Mã ${normalizedCode} yêu cầu đơn hàng tối thiểu ${Number(rule.min_order).toLocaleString("vi-VN")}₫.`
    };
  }

  if (rule.require_login && !user) {
    return {
      ok: false,
      error: `Mã ${normalizedCode} chỉ áp dụng cho khách hàng đã đăng nhập tài khoản.`
    };
  }

  if (rule.per_user_limit > 0 && user) {
    const redCount = dbGet(
      "SELECT COUNT(*) AS cnt FROM voucher_redemptions WHERE voucher_code = ? AND user_id = ? AND released = 0",
      [normalizedCode, user.id]
    )?.cnt || 0;
    const legacyUsed = dbGet(
      "SELECT 1 AS hit FROM user_used_vouchers WHERE user_id = ? AND voucher_code = ?",
      [user.id, normalizedCode]
    ) ? 1 : 0;
    if (Math.max(redCount, legacyUsed) >= rule.per_user_limit) {
      return {
        ok: false,
        error: `Tài khoản của bạn đã đạt giới hạn sử dụng mã ${normalizedCode} (${rule.per_user_limit} lần).`
      };
    }
  }

  const cleanPhone = normalizePhone(phone || user?.phone || "");
  if (rule.per_phone_limit > 0 && cleanPhone) {
    const phoneCount = dbGet(
      "SELECT COUNT(*) AS cnt FROM voucher_redemptions WHERE voucher_code = ? AND phone = ? AND released = 0",
      [normalizedCode, cleanPhone]
    )?.cnt || 0;
    if (phoneCount >= rule.per_phone_limit) {
      return {
        ok: false,
        error: `Số điện thoại ${cleanPhone} đã sử dụng hết lượt áp dụng mã ${normalizedCode}.`
      };
    }
  }

  const rawDiscount = rule.type === "percent"
    ? Math.min(rule.max_discount > 0 ? rule.max_discount : subtotal, Math.round((subtotal * rule.value) / 100))
    : rule.value;
  const maxAllowed = Math.max(0, subtotal - tierDiscount);
  const discountAmount = Math.max(0, Math.min(rawDiscount, maxAllowed));

  return {
    ok: true,
    voucher: rule,
    discountAmount
  };
}

module.exports = {
  MAX_PER_VARIANT,
  MAX_BOTTLES_PER_ORDER,
  VIP_AUTO_SPEND_THRESHOLD,
  TIER_DISCOUNT,
  PLAN_PRICES,
  SHIPPING_ZONES,
  getShippingZone,
  normalizePhone,
  isValidVNPhone,
  isValidEmail,
  isValidName,
  isValidPassword,
  isSafeLocalProductImage,
  validateDob18Plus,
  computeShippingFee,
  detectImageMimeFromMagicBytes,
  verifyImageMagicBytes,
  sanitizeCsvCell,
  evaluateVoucher
};

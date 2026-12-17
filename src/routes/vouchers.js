const express = require("express");
const { get, all } = require("../db");
const { TIER_DISCOUNT, evaluateVoucher } = require("../utils/validators");

const router = express.Router();

router.get("/public", (_req, res) => {
  const nowIso = new Date().toISOString();
  const rows = all(
    `SELECT code, description, type, value, max_discount, min_order, starts_at, expires_at, max_uses, used_count, per_user_limit, per_phone_limit, require_login
     FROM vouchers
     WHERE active = 1
       AND (starts_at IS NULL OR starts_at <= ?)
       AND (expires_at IS NULL OR expires_at >= ?)
       AND (max_uses IS NULL OR used_count < max_uses)
     ORDER BY min_order ASC, code ASC`,
    [nowIso, nowIso]
  ).map(v => ({
    code: v.code,
    description: v.description,
    type: v.type,
    value: v.value,
    maxDiscount: v.max_discount,
    minOrder: v.min_order,
    expiresAt: v.expires_at,
    remainingUses: v.max_uses != null ? Math.max(0, v.max_uses - v.used_count) : null,
    perUserLimit: v.per_user_limit,
    perPhoneLimit: v.per_phone_limit,
    requireLogin: Boolean(v.require_login)
  }));
  res.json({ vouchers: rows });
});

router.post("/validate", (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  const subtotal = Math.max(0, Math.round(Number(req.body.subtotal) || 0));
  const phone = String(req.body.phone || req.user?.phone || "").trim();

  const tier = req.user && req.user.role === "customer" ? req.user.tier : "standard";
  const tierDiscount = Math.round((subtotal * (TIER_DISCOUNT[tier] || 0)) / 100);

  const result = evaluateVoucher({
    dbGet: get,
    code,
    subtotal,
    tierDiscount,
    user: req.user || null,
    phone
  });

  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }

  const v = result.voucher;
  res.json({
    valid: true,
    discountAmount: result.discountAmount,
    voucher: {
      code: v.code,
      description: v.description,
      type: v.type,
      value: v.value,
      maxDiscount: v.max_discount,
      minOrder: v.min_order,
      requireLogin: Boolean(v.require_login)
    }
  });
});

module.exports = router;

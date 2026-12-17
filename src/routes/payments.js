const crypto = require("crypto");
const express = require("express");
const { get, run, logAudit } = require("../db");
const { requireAuth, requireAdmin, csrfOriginCheck } = require("../middleware/auth");
const { sendPaymentConfirmedEmail, getMailMode } = require("../services/mailer");

const router = express.Router();

function getBankConfig() {
  return {
    bankId: String(process.env.VIETQR_BANK_ID || "VCB").trim(),
    accountNo: String(process.env.VIETQR_ACCOUNT_NO || "0011008899556").trim(),
    accountName: String(process.env.VIETQR_ACCOUNT_NAME || "CONG TY TNHH WINELINE").trim()
  };
}

function buildVietQrUrl({ amount, addInfo }) {
  const { bankId, accountNo, accountName } = getBankConfig();
  const params = new URLSearchParams({
    amount: String(Math.max(0, Math.round(Number(amount) || 0))),
    addInfo: String(addInfo || "").trim(),
    accountName
  });
  return `https://img.vietqr.io/image/${encodeURIComponent(bankId)}-${encodeURIComponent(accountNo)}-compact2.png?${params.toString()}`;
}

function extractOrderCode(text) {
  const m = String(text || "").toUpperCase().match(/WL-?[A-F0-9]{6,10}/);
  if (!m) return null;
  const raw = m[0].replace(/^WL-?/, "");
  return `WL-${raw}`;
}

async function markOrderPaid({ code, paidAmount, ref, provider, ip }) {
  const ord = get("SELECT * FROM orders WHERE code = ?", [code]);
  if (!ord) return { ok: false, reason: "order_not_found" };
  if (ord.status === "Đã hủy") return { ok: false, reason: "order_cancelled" };
  if (ord.payment_status === "paid") return { ok: true, alreadyPaid: true, order: ord };
  if (Number(paidAmount) < Number(ord.total)) {
    return { ok: false, reason: "insufficient_amount", expected: ord.total, received: paidAmount };
  }

  const nextStatus = ord.status === "Chờ xác nhận" ? "Đã xác nhận" : ord.status;
  const now = new Date().toISOString();
  run(
    `UPDATE orders SET payment_status = 'paid', payment_ref = ?, paid_at = ?, status = ? WHERE code = ?`,
    [String(ref || provider), now, nextStatus, ord.code]
  );

  logAudit({
    actorId: `WEBHOOK:${provider}`,
    actorEmail: `${provider.toLowerCase()}@webhook`,
    action: "AUTO_PAYMENT_CONFIRMED",
    target: ord.code,
    details: `provider=${provider}, amount=${paidAmount}, ref=${ref || ""}`,
    ip: ip || "webhook"
  });

  const userEmail =
    ord.customer_email ||
    (ord.user_id ? get("SELECT email FROM users WHERE id = ?", [ord.user_id])?.email : null);
  if (userEmail) {
    sendPaymentConfirmedEmail({ to: userEmail, order: ord, provider }).catch(() => {});
  }

  return { ok: true, order: get("SELECT * FROM orders WHERE code = ?", [ord.code]) };
}

/* Thông tin công khai để Frontend vẽ VietQR động & hiển thị tùy chọn VNPay */
router.get("/config", (_req, res) => {
  const bank = getBankConfig();
  res.json({
    ...bank,
    vnpayEnabled: Boolean(process.env.VNPAY_TMN_CODE && process.env.VNPAY_HASH_SECRET),
    webhookEnabled: Boolean(process.env.SEPAY_API_KEY || process.env.CASSO_SECURE_TOKEN || process.env.PAYOS_CHECKSUM_KEY),
    mailMode: getMailMode(),
    demoSimulateEnabled: process.env.NODE_ENV !== "production"
  });
});

/* 1. Webhook SePay: Authorization: Apikey <SEPAY_API_KEY> */
router.post("/webhook/sepay", async (req, res) => {
  const secret = String(process.env.SEPAY_API_KEY || "").trim();
  if (!secret) return res.status(503).json({ error: "SePay chưa được cấu hình." });

  const auth = String(req.get("authorization") || "").trim();
  if (auth !== `Apikey ${secret}`) {
    return res.status(401).json({ error: "Sai Apikey SePay." });
  }

  if (req.body.transferType && req.body.transferType !== "in") {
    return res.json({ success: true, ignored: "outgoing_transfer" });
  }
  const code = extractOrderCode(req.body.content || req.body.code || req.body.description);
  if (!code) return res.json({ success: true, ignored: "no_order_code" });

  const result = await markOrderPaid({
    code,
    paidAmount: Number(req.body.transferAmount || 0),
    ref: req.body.referenceCode || req.body.id || "SEPAY",
    provider: "SePay",
    ip: req.ip
  });
  res.json({ success: true, result });
});

/* 2. Webhook Casso: header secure-token */
router.post("/webhook/casso", async (req, res) => {
  const secret = String(process.env.CASSO_SECURE_TOKEN || "").trim();
  if (!secret) return res.status(503).json({ error: "Casso chưa được cấu hình." });

  if (String(req.get("secure-token") || "").trim() !== secret) {
    return res.status(401).json({ error: "Sai secure-token Casso." });
  }

  const list = Array.isArray(req.body.data) ? req.body.data : [];
  const results = [];
  for (const tx of list) {
    const code = extractOrderCode(tx.description);
    if (!code || Number(tx.amount) <= 0) continue;
    results.push(await markOrderPaid({
      code,
      paidAmount: Number(tx.amount),
      ref: tx.tid || tx.id || "CASSO",
      provider: "Casso",
      ip: req.ip
    }));
  }
  res.json({ error: 0, results });
});

/* 3. Webhook PayOS: xác thực chữ ký HMAC-SHA256 */
router.post("/webhook/payos", async (req, res) => {
  const checksumKey = String(process.env.PAYOS_CHECKSUM_KEY || "").trim();
  if (!checksumKey) return res.status(503).json({ error: "PayOS chưa được cấu hình." });

  const data = req.body?.data;
  const sig = String(req.body?.signature || "");
  if (!data || !sig) return res.status(400).json({ error: "Thiếu dữ liệu hoặc chữ ký PayOS." });

  const sortedStr = Object.keys(data)
    .sort()
    .map(k => `${k}=${data[k] === null || data[k] === undefined ? "" : data[k]}`)
    .join("&");
  const expectedSig = crypto.createHmac("sha256", checksumKey).update(sortedStr).digest("hex");

  if (sig !== expectedSig) {
    return res.status(401).json({ error: "Chữ ký PayOS không hợp lệ." });
  }

  const code = extractOrderCode(data.description || data.orderCode);
  if (!code) return res.json({ success: true, ignored: "no_order_code" });

  const result = await markOrderPaid({
    code,
    paidAmount: Number(data.amount || 0),
    ref: data.reference || data.paymentLinkId || "PAYOS",
    provider: "PayOS",
    ip: req.ip
  });
  res.json({ success: true, result });
});

/* 4. VNPay (tạo link thanh toán + IPN + Return) */
function sortAndEncodeVnp(obj) {
  const sorted = {};
  Object.keys(obj).sort().forEach(k => {
    sorted[encodeURIComponent(k)] = encodeURIComponent(String(obj[k])).replace(/%20/g, "+");
  });
  return Object.keys(sorted).map(k => `${k}=${sorted[k]}`).join("&");
}

function vnpaySign(queryStr, secret) {
  return crypto.createHmac("sha512", secret).update(Buffer.from(queryStr, "utf-8")).digest("hex");
}

router.post("/vnpay/create", csrfOriginCheck, (req, res) => {
  const tmnCode = String(process.env.VNPAY_TMN_CODE || "").trim();
  const secret = String(process.env.VNPAY_HASH_SECRET || "").trim();
  const vnpUrl = String(process.env.VNPAY_URL || "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html").trim();
  if (!tmnCode || !secret) {
    return res.status(503).json({ error: "VNPay chưa được cấu hình (thiếu VNPAY_TMN_CODE / VNPAY_HASH_SECRET)." });
  }

  const ord = get("SELECT * FROM orders WHERE code = ?", [String(req.body.code || "").trim()]);
  if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
  if (ord.status === "Đã hủy" || ord.payment_status === "paid") {
    return res.status(400).json({ error: "Đơn hàng đã thanh toán hoặc đã bị hủy." });
  }

  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const createDate = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const baseUrl = String(process.env.APP_BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");

  const vnpParams = {
    vnp_Version: "2.1.0",
    vnp_Command: "pay",
    vnp_TmnCode: tmnCode,
    vnp_Locale: "vn",
    vnp_CurrCode: "VND",
    vnp_TxnRef: ord.code,
    vnp_OrderInfo: `Thanh toan don hang ${ord.code}`,
    vnp_OrderType: "other",
    vnp_Amount: ord.total * 100,
    vnp_ReturnUrl: `${baseUrl}/api/payments/vnpay/return`,
    vnp_IpAddr: req.ip || "127.0.0.1",
    vnp_CreateDate: createDate
  };

  const signData = sortAndEncodeVnp(vnpParams);
  const secureHash = vnpaySign(signData, secret);
  res.json({ paymentUrl: `${vnpUrl}?${signData}&vnp_SecureHash=${secureHash}` });
});

async function verifyVnpayQuery(query) {
  const secret = String(process.env.VNPAY_HASH_SECRET || "").trim();
  const params = { ...query };
  const secureHash = params.vnp_SecureHash;
  delete params.vnp_SecureHash;
  delete params.vnp_SecureHashType;
  const checkHash = vnpaySign(sortAndEncodeVnp(params), secret);
  if (!secret || !secureHash || checkHash !== secureHash) return { valid: false };
  return {
    valid: true,
    success: params.vnp_ResponseCode === "00",
    code: params.vnp_TxnRef,
    amount: Math.round(Number(params.vnp_Amount || 0) / 100),
    ref: params.vnp_TransactionNo
  };
}

router.get("/vnpay/ipn", async (req, res) => {
  const v = await verifyVnpayQuery(req.query);
  if (!v.valid) return res.json({ RspCode: "97", Message: "Invalid signature" });
  if (v.success) {
    await markOrderPaid({ code: v.code, paidAmount: v.amount, ref: v.ref, provider: "VNPay", ip: req.ip });
  }
  res.json({ RspCode: "00", Message: "Confirm Success" });
});

router.get("/vnpay/return", async (req, res) => {
  const v = await verifyVnpayQuery(req.query);
  if (v.valid && v.success) {
    await markOrderPaid({ code: v.code, paidAmount: v.amount, ref: v.ref, provider: "VNPay", ip: req.ip });
    return res.redirect(`/?payment=success&order=${encodeURIComponent(v.code)}`);
  }
  res.redirect(`/?payment=failed&order=${encodeURIComponent(v.code || "")}`);
});

/* 5. Nút giả lập webhook cho Admin khi demo đồ án (chỉ bật ở non-production) */
router.post("/simulate/:code", csrfOriginCheck, requireAuth, requireAdmin, async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(403).json({ error: "Không cho phép giả lập thanh toán trên môi trường production." });
  }
  const ord = get("SELECT * FROM orders WHERE code = ?", [req.params.code]);
  if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
  const result = await markOrderPaid({
    code: ord.code,
    paidAmount: ord.total,
    ref: `DEMO-${Date.now()}`,
    provider: "VietQR-Demo",
    ip: req.ip
  });
  res.json({ ok: true, result });
});

module.exports = router;
module.exports.buildVietQrUrl = buildVietQrUrl;

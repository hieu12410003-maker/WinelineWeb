const fs = require("fs");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { get, all, runNoSave, transaction, generateUniqueId, logAudit } = require("../db");
const { requireAuth } = require("../middleware/auth");
const { uploadReceipt, validateUploadedImage } = require("../middleware/upload");
const { buildVietQrUrl } = require("./payments");
const { sendOrderConfirmationEmail } = require("../services/mailer");
const {
  MAX_PER_VARIANT,
  MAX_BOTTLES_PER_ORDER,
  TIER_DISCOUNT,
  SHIPPING_ZONES,
  normalizePhone,
  isValidVNPhone,
  isValidName,
  isValidEmail,
  computeShippingFee,
  evaluateVoucher
} = require("../utils/validators");

const router = express.Router();

const trackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: "Bạn tra cứu quá nhanh. Vui lòng thử lại sau ít phút." }
});

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: { error: "Bạn tạo đơn hàng quá nhanh từ IP này. Vui lòng thử lại sau." }
});

function maskAddress(addr) {
  const s = String(addr || "").trim();
  if (s.length <= 16) return "***";
  return `${s.slice(0, 8)}***${s.slice(-10)}`;
}

router.get("/shipping-zones", (_req, res) => {
  res.json({ zones: Object.values(SHIPPING_ZONES) });
});

router.get("/my", requireAuth, (req, res) => {
  const orders = all("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC", [req.user.id]).map(o => ({
    ...o,
    paymentStatus: o.payment_status || "unpaid",
    vietQrUrl:
      o.payment_status !== "paid" && ["BANK", "BANK_QR"].includes(o.pay_method) && o.status !== "Đã hủy"
        ? buildVietQrUrl({ amount: o.total, addInfo: `WINELINE ${o.code}` })
        : null,
    items: all("SELECT * FROM order_items WHERE order_code = ?", [o.code])
  }));
  res.json({ orders });
});

/* Tra cứu đơn hàng bằng Mã đơn + SĐT cho khách vãng lai */
router.post("/track", trackLimiter, (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  const phone = normalizePhone(req.body.phone);
  if (!/^WL-[A-F0-9]{6,10}$/.test(code) || !isValidVNPhone(phone)) {
    return res.status(400).json({ error: "Vui lòng nhập đúng mã đơn (ví dụ WL-A1B2C3) và SĐT 10 số." });
  }
  const ord = get("SELECT * FROM orders WHERE code = ? AND phone = ?", [code, phone]);
  if (!ord) {
    return res.status(404).json({ error: "Không tìm thấy đơn hàng khớp với mã đơn và số điện thoại." });
  }
  const items = all("SELECT name, variant_label, price, quantity FROM order_items WHERE order_code = ?", [ord.code]);
  res.json({
    order: {
      code: ord.code,
      recipient: ord.recipient,
      addressMasked: maskAddress(ord.address),
      payMethod: ord.pay_method,
      paymentStatus: ord.payment_status || "unpaid",
      paidAt: ord.paid_at || null,
      subtotal: ord.subtotal,
      tierDiscount: ord.tier_discount,
      discount: ord.discount,
      shippingZone: ord.shipping_zone || "inner_city",
      shippingFee: ord.shipping_fee,
      customerNote: ord.customer_note || "",
      total: ord.total,
      status: ord.status,
      createdAt: ord.created_at,
      vietQrUrl:
        ord.payment_status !== "paid" && ["BANK", "BANK_QR"].includes(ord.pay_method) && ord.status !== "Đã hủy"
          ? buildVietQrUrl({ amount: ord.total, addInfo: `WINELINE ${ord.code}` })
          : null,
      items
    }
  });
});

/* Kiểm tra trạng thái thanh toán theo thời gian thực (cho màn hình quét VietQR) */
router.get("/:code/payment-status", (req, res) => {
  const ord = get("SELECT code, status, payment_status, paid_at, phone, user_id FROM orders WHERE code = ?", [req.params.code]);
  if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
  const phone = normalizePhone(req.query.phone || "");
  const isOwner = req.user && (req.user.role === "admin" || req.user.id === ord.user_id);
  if (!isOwner && phone !== ord.phone) {
    return res.status(403).json({ error: "Không có quyền xem trạng thái thanh toán đơn này." });
  }
  res.json({
    code: ord.code,
    status: ord.status,
    paymentStatus: ord.payment_status || "unpaid",
    paidAt: ord.paid_at || null
  });
});

router.post("/", orderLimiter, uploadReceipt.single("bill"), validateUploadedImage, (req, res) => {
  const cleanupBill = () => {
    if (req.file && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
  };

  try {
    const user = req.user;
    if (
      process.env.REQUIRE_EMAIL_VERIFICATION === "true" &&
      user &&
      user.role !== "admin" &&
      !user.email_verified
    ) {
      cleanupBill();
      return res.status(403).json({ error: "Vui lòng xác minh email tài khoản trước khi đặt hàng." });
    }

    const ageConfirmed = req.body.ageConfirmed === "true" || req.body.ageConfirmed === true;
    if (!ageConfirmed) {
      cleanupBill();
      return res.status(400).json({ error: "Bạn phải xác nhận người nhận đủ 18 tuổi hợp pháp theo Nghị định 24/2020." });
    }

    const recipient = String(req.body.name || "").trim().replace(/\s+/g, " ");
    const phone = user ? user.phone : normalizePhone(req.body.phone);
    const address = String(req.body.address || "").trim().slice(0, 240);
    const shippingZone = SHIPPING_ZONES[req.body.shippingZone] ? req.body.shippingZone : "inner_city";
    const customerNote = String(req.body.note || "").trim().slice(0, 300);
    const payMethod = String(req.body.payMethod || "BANK").toUpperCase();
    const voucherCode = String(req.body.voucher || "").trim().toUpperCase() || null;
    const rawGuestEmail = String(req.body.email || "").trim().toLowerCase();
    const customerEmail = user ? user.email : (isValidEmail(rawGuestEmail) ? rawGuestEmail : null);

    let items = [];
    try {
      items = JSON.parse(req.body.items || "[]");
    } catch {
      cleanupBill();
      return res.status(400).json({ error: "Danh sách sản phẩm không hợp lệ." });
    }

    if (!isValidName(recipient)) {
      cleanupBill();
      return res.status(400).json({ error: "Tên người nhận phải từ 2–60 ký tự và không chứa số/ký tự đặc biệt." });
    }
    if (!isValidVNPhone(phone)) {
      cleanupBill();
      return res.status(400).json({ error: "Số điện thoại nhận hàng Việt Nam phải gồm 10 chữ số." });
    }
    if (address.length < 10) {
      cleanupBill();
      return res.status(400).json({ error: "Địa chỉ giao hàng phải tối thiểu 10 ký tự." });
    }
    if (!["BANK", "BANK_QR", "VNPAY", "COD"].includes(payMethod)) {
      cleanupBill();
      return res.status(400).json({ error: "Phương thức thanh toán không hợp lệ." });
    }
    if (payMethod === "VNPAY" && !(process.env.VNPAY_TMN_CODE && process.env.VNPAY_HASH_SECRET)) {
      cleanupBill();
      return res.status(400).json({ error: "Cổng thanh toán VNPay hiện chưa được kích hoạt trên hệ thống." });
    }
    if (!Array.isArray(items) || !items.length) {
      cleanupBill();
      return res.status(400).json({ error: "Giỏ hàng trống." });
    }
    if (payMethod === "BANK" && !req.file) {
      return res.status(400).json({ error: "Vui lòng tải lên ảnh biên lai chuyển khoản hoặc chọn VietQR tự đối soát." });
    }
    if (payMethod !== "BANK" && req.file) {
      cleanupBill();
    }

    const order = transaction(() => {
      let subtotal = 0;
      let totalBottles = 0;
      const resolvedItems = [];
      const seenVids = new Set();

      for (const line of items) {
        const vid = String(line.vid || "");
        if (!vid || seenVids.has(vid)) {
          throw new Error("Dữ liệu phiên bản sản phẩm bị trùng lặp hoặc không hợp lệ.");
        }
        seenVids.add(vid);

        const qty = Number(line.quantity);
        if (!Number.isInteger(qty) || qty < 1 || qty > MAX_PER_VARIANT) {
          throw new Error(`Số lượng mỗi niên vụ phải từ 1 đến ${MAX_PER_VARIANT} chai.`);
        }
        totalBottles += qty;
        if (totalBottles > MAX_BOTTLES_PER_ORDER) {
          throw new Error(`Mỗi đơn hàng trực tuyến tối đa ${MAX_BOTTLES_PER_ORDER} chai. Vui lòng liên hệ Hotline cho đơn doanh nghiệp lớn.`);
        }

        const v = get("SELECT * FROM product_variants WHERE vid = ?", [vid]);
        const p = v ? get("SELECT * FROM products WHERE id = ?", [v.product_id]) : null;
        if (!v || !p || v.stock < qty) {
          throw new Error(`Sản phẩm "${p?.name || vid}" không đủ tồn kho.`);
        }
        subtotal += v.price * qty;
        resolvedItems.push({
          productId: p.id,
          vid: v.vid,
          name: p.name,
          variantLabel: v.label,
          price: v.price,
          quantity: qty
        });
      }

      const tier = user && user.role === "customer" ? user.tier : "standard";
      const tierDiscount = Math.round((subtotal * (TIER_DISCOUNT[tier] || 0)) / 100);

      let voucherDiscount = 0;
      let appliedVoucher = null;
      if (voucherCode) {
        const vCheck = evaluateVoucher({
          dbGet: get,
          code: voucherCode,
          subtotal,
          tierDiscount,
          user,
          phone
        });
        if (!vCheck.ok) {
          throw new Error(vCheck.error);
        }
        voucherDiscount = vCheck.discountAmount;
        appliedVoucher = vCheck.voucher;
      }

      const shippingFee = computeShippingFee(subtotal, tier, shippingZone);
      const wineTotal = Math.max(0, subtotal - tierDiscount - voucherDiscount);
      const total = wineTotal + shippingFee;
      const code = generateUniqueId("WL-", "orders", "code", 3);
      const billUrl = payMethod === "BANK" && req.file ? `/api/bills/${req.file.filename}` : null;
      const billName = payMethod === "BANK" && req.file ? req.file.originalname : null;
      const paymentStatus = payMethod === "BANK" && req.file ? "pending_review" : "unpaid";
      const now = new Date().toISOString();

      runNoSave(
        `INSERT INTO orders (code, user_id, recipient, phone, address, pay_method, subtotal, tier_discount, discount, shipping_zone, shipping_fee, total, voucher, bill_name, bill_url, status, restocked, spent_counted, created_at, payment_status, customer_email, customer_note, age_confirmed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Chờ xác nhận', 0, 0, ?, ?, ?, ?, 1)`,
        [code, user ? user.id : null, recipient, phone, address, payMethod, subtotal, tierDiscount, voucherDiscount, shippingZone, shippingFee, total, voucherCode, billName, billUrl, now, paymentStatus, customerEmail, customerNote]
      );

      if (appliedVoucher) {
        runNoSave("UPDATE vouchers SET used_count = used_count + 1 WHERE code = ?", [appliedVoucher.code]);
        runNoSave(
          `INSERT INTO voucher_redemptions (voucher_code, order_code, user_id, phone, discount_amount, released, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`,
          [appliedVoucher.code, code, user ? user.id : null, phone, voucherDiscount, now]
        );
        if (user && appliedVoucher.per_user_limit === 1) {
          runNoSave(
            "INSERT OR IGNORE INTO user_used_vouchers (user_id, voucher_code) VALUES (?, ?)",
            [user.id, appliedVoucher.code]
          );
        }
      }

      for (const it of resolvedItems) {
        runNoSave("UPDATE product_variants SET stock = stock - ? WHERE vid = ?", [it.quantity, it.vid]);
        runNoSave(
          `INSERT INTO order_items (order_code, product_id, vid, name, variant_label, price, quantity)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [code, it.productId, it.vid, it.name, it.variantLabel, it.price, it.quantity]
        );
      }

      if (user) {
        runNoSave("UPDATE users SET address = ? WHERE id = ?", [address, user.id]);
      }

      return {
        code,
        phone,
        status: "Chờ xác nhận",
        payMethod,
        paymentStatus,
        subtotal,
        tierDiscount,
        discount: voucherDiscount,
        shippingZone,
        shippingFee,
        total,
        customerNote,
        vietQrUrl: ["BANK", "BANK_QR"].includes(payMethod)
          ? buildVietQrUrl({ amount: total, addInfo: `WINELINE ${code}` })
          : null,
        items: resolvedItems
      };
    });

    if (customerEmail) {
      sendOrderConfirmationEmail({ to: customerEmail, order }).catch(() => {});
    }

    res.status(201).json({ order });
  } catch (err) {
    cleanupBill();
    res.status(400).json({ error: err.message });
  }
});

router.post("/:code/cancel", requireAuth, (req, res) => {
  try {
    const ord = get("SELECT * FROM orders WHERE code = ? AND user_id = ?", [req.params.code, req.user.id]);
    if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
    if (ord.status !== "Chờ xác nhận" || ord.restocked) {
      return res.status(400).json({ error: "Chỉ có thể hủy đơn ở trạng thái Chờ xác nhận." });
    }
    transaction(() => {
      const items = all("SELECT * FROM order_items WHERE order_code = ?", [ord.code]);
      for (const it of items) {
        runNoSave("UPDATE product_variants SET stock = stock + ? WHERE vid = ?", [it.quantity, it.vid]);
      }
      const nextPayStatus = ord.payment_status === "paid" ? "refund_pending" : ord.payment_status;
      runNoSave(
        "UPDATE orders SET status = 'Đã hủy', restocked = 1, payment_status = ? WHERE code = ?",
        [nextPayStatus, ord.code]
      );

      // Release voucher redemption on cancellation
      const red = get("SELECT * FROM voucher_redemptions WHERE order_code = ? AND released = 0", [ord.code]);
      if (red) {
        runNoSave("UPDATE voucher_redemptions SET released = 1 WHERE id = ?", [red.id]);
        runNoSave("UPDATE vouchers SET used_count = MAX(0, used_count - 1) WHERE code = ?", [red.voucher_code]);
        if (ord.user_id) {
          runNoSave(
            "DELETE FROM user_used_vouchers WHERE user_id = ? AND voucher_code = ?",
            [ord.user_id, red.voucher_code]
          );
        }
      }
    });
    logAudit({
      actorId: req.user.id,
      actorEmail: req.user.email,
      action: "CUSTOMER_CANCEL_ORDER",
      target: ord.code,
      ip: req.ip
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;

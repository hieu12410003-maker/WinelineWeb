const fs = require("fs");
const express = require("express");
const { get, all, run, runNoSave, transaction, generateUniqueId, logAudit } = require("../db");
const { requireAuth, requireAdmin } = require("../middleware/auth");
const { uploadProductImage, validateUploadedImage } = require("../middleware/upload");
const { VIP_AUTO_SPEND_THRESHOLD, isSafeLocalProductImage, sanitizeCsvCell } = require("../utils/validators");
const { sendBackInStockEmail } = require("../services/mailer");
const { createBackup, listBackups } = require("../services/backup");
const { recalculateProductRating } = require("./catalog");

const router = express.Router();
router.use(requireAuth, requireAdmin);

const ALLOWED_TRANSITIONS = {
  "Chờ xác nhận": ["Đã xác nhận", "Đang giao", "Đã giao", "Đã hủy"],
  "Đã xác nhận": ["Đang giao", "Đã giao", "Đã hủy"],
  "Đang giao": ["Đã giao", "Đã hủy"],
  "Đã giao": [],
  "Đã hủy": []
};

async function notifyBackInStock(variant) {
  const waiting = all("SELECT * FROM stock_alerts WHERE variant_id = ? AND notified = 0", [variant.vid]);
  if (!waiting.length) return 0;
  const now = new Date().toISOString();
  for (const w of waiting) {
    await sendBackInStockEmail({
      to: w.email,
      productId: w.product_id,
      productName: w.product_name,
      variantLabel: variant.label,
      price: variant.price
    }).catch(() => {});
    run("UPDATE stock_alerts SET notified = 1, notified_at = ? WHERE id = ?", [now, w.id]);
  }
  return waiting.length;
}

function cleanupUploadedFile(req) {
  if (req.file && fs.existsSync(req.file.path)) {
    try { fs.unlinkSync(req.file.path); } catch {}
  }
}

router.get("/dashboard", (_req, res) => {
  const orders = all("SELECT * FROM orders ORDER BY created_at DESC").map(o => ({
    ...o,
    items: all("SELECT * FROM order_items WHERE order_code = ?", [o.code])
  }));
  const memberships = all(`
    SELECT m.*, u.full_name AS user_name, u.phone AS user_phone
    FROM membership_upgrades m LEFT JOIN users u ON m.user_id = u.id
    ORDER BY m.created_at DESC
  `);
  const users = all("SELECT id, role, tier, total_wine_spent, full_name, email, phone, dob, address, email_verified, created_at FROM users ORDER BY created_at DESC");
  const tickets = all("SELECT * FROM support_tickets ORDER BY created_at DESC");
  const auditLogs = all("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 60");
  const stockAlerts = all("SELECT * FROM stock_alerts ORDER BY notified ASC, created_at DESC LIMIT 100");
  const vouchers = all("SELECT * FROM vouchers ORDER BY active DESC, created_at DESC");
  const reviews = all(`
    SELECT r.*, p.name AS product_name
    FROM product_reviews r LEFT JOIN products p ON p.id = r.product_id
    ORDER BY r.created_at DESC LIMIT 80
  `);
  const backups = listBackups();

  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();

  const delivered = orders.filter(o => o.status === "Đã giao");
  const revenueTotal = delivered.reduce((s, o) => s + (o.total || 0), 0);
  const revenueToday = delivered
    .filter(o => Date.parse(o.created_at) >= todayMs)
    .reduce((s, o) => s + (o.total || 0), 0);
  const revenue7d = delivered
    .filter(o => Date.parse(o.created_at) >= now - 7 * dayMs)
    .reduce((s, o) => s + (o.total || 0), 0);
  const revenue30d = delivered
    .filter(o => Date.parse(o.created_at) >= now - 30 * dayMs)
    .reduce((s, o) => s + (o.total || 0), 0);

  const lowStockCount = get("SELECT COUNT(*) AS cnt FROM product_variants WHERE stock <= 3")?.cnt || 0;
  const topProducts = all(`
    SELECT oi.product_id, oi.name, SUM(oi.quantity) AS total_qty, SUM(oi.price * oi.quantity) AS total_value
    FROM order_items oi
    JOIN orders o ON o.code = oi.order_code
    WHERE o.status != 'Đã hủy'
    GROUP BY oi.product_id, oi.name
    ORDER BY total_qty DESC
    LIMIT 5
  `);

  res.json({
    orders,
    memberships,
    users,
    tickets,
    auditLogs,
    stockAlerts,
    vouchers,
    reviews,
    backups,
    analytics: {
      revenueTotal,
      revenueToday,
      revenue7d,
      revenue30d,
      deliveredCount: delivered.length,
      pendingCount: orders.filter(o => o.status === "Chờ xác nhận").length,
      lowStockCount,
      topProducts
    }
  });
});

router.get("/orders/export.csv", (req, res) => {
  const status = String(req.query.status || "").trim();
  const q = String(req.query.q || "").trim().toLowerCase();
  let orders = all("SELECT * FROM orders ORDER BY created_at DESC");
  if (status && status !== "all") {
    orders = orders.filter(o => o.status === status);
  }
  if (q) {
    orders = orders.filter(o =>
      [o.code, o.recipient, o.phone, o.address].some(f => String(f || "").toLowerCase().includes(q))
    );
  }

  const header = [
    "MaDon", "NgayDat", "NguoiNhan", "SDT", "Email", "DiaChi", "KhuVucShip",
    "PhuongThuc", "TrangThaiThanhToan", "TrangThaiDon", "TamTinh", "GiamHang",
    "MaGiamGia", "GiamVoucher", "PhiShip", "TongCong", "GhiChuKhach", "GhiChuAdmin"
  ].join(",");

  const lines = orders.map(o => [
    o.code, o.created_at, o.recipient, o.phone, o.customer_email || "", o.address, o.shipping_zone || "inner_city",
    o.pay_method, o.payment_status || "unpaid", o.status, o.subtotal, o.tier_discount,
    o.voucher || "", o.discount, o.shipping_fee, o.total, o.customer_note || "", o.admin_note || ""
  ].map(sanitizeCsvCell).join(","));

  const csv = "\uFEFF" + [header, ...lines].join("\r\n");
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "EXPORT_ORDERS_CSV",
    target: `${orders.length} orders`,
    ip: req.ip
  });

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="wineline-orders-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

router.patch("/orders/:code/status", (req, res) => {
  const nextStatus = String(req.body.status || "");
  const allowed = ["Chờ xác nhận", "Đã xác nhận", "Đang giao", "Đã giao", "Đã hủy"];
  if (!allowed.includes(nextStatus)) {
    return res.status(400).json({ error: "Trạng thái không hợp lệ." });
  }

  const ord = get("SELECT * FROM orders WHERE code = ?", [req.params.code]);
  if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
  if (ord.status === nextStatus) return res.json({ ok: true, autoUpgradedToVip: false });

  const validNext = ALLOWED_TRANSITIONS[ord.status] || [];
  if (!validNext.includes(nextStatus)) {
    return res.status(400).json({
      error: `Không thể chuyển trạng thái đơn từ "${ord.status}" sang "${nextStatus}".`
    });
  }

  let autoUpgradedToVip = false;

  transaction(() => {
    if (nextStatus === "Đã hủy" && !ord.restocked) {
      const items = all("SELECT * FROM order_items WHERE order_code = ?", [ord.code]);
      for (const it of items) {
        runNoSave("UPDATE product_variants SET stock = stock + ? WHERE vid = ?", [it.quantity, it.vid]);
      }
      const nextPayStatus = ord.payment_status === "paid" ? "refund_pending" : ord.payment_status;
      runNoSave("UPDATE orders SET restocked = 1, payment_status = ? WHERE code = ?", [nextPayStatus, ord.code]);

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
    }

    if (["Đã xác nhận", "Đã giao"].includes(nextStatus) && ["BANK", "BANK_QR"].includes(ord.pay_method) && ord.payment_status !== "paid") {
      runNoSave(
        "UPDATE orders SET payment_status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE code = ?",
        [new Date().toISOString(), ord.code]
      );
    }

    if (nextStatus === "Đã giao" && ord.user_id && !ord.spent_counted) {
      runNoSave("UPDATE orders SET spent_counted = 1 WHERE code = ?", [ord.code]);
      const buyer = get("SELECT * FROM users WHERE id = ?", [ord.user_id]);
      if (buyer && buyer.role === "customer") {
        const wineSpend = Math.max(0, (ord.total || 0) - (ord.shipping_fee || 0));
        const nextSpent = (buyer.total_wine_spent || 0) + wineSpend;
        runNoSave("UPDATE users SET total_wine_spent = ? WHERE id = ?", [nextSpent, buyer.id]);
        if (buyer.tier === "standard" && nextSpent >= VIP_AUTO_SPEND_THRESHOLD) {
          runNoSave("UPDATE users SET tier = 'vip' WHERE id = ?", [buyer.id]);
          autoUpgradedToVip = true;
        }
      }
    }

    runNoSave("UPDATE orders SET status = ? WHERE code = ?", [nextStatus, ord.code]);
  });

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_ORDER_STATUS",
    target: ord.code,
    details: `${ord.status} -> ${nextStatus}${autoUpgradedToVip ? " (AUTO_VIP)" : ""}`,
    ip: req.ip
  });

  res.json({ ok: true, autoUpgradedToVip });
});

router.patch("/orders/:code/note", (req, res) => {
  const ord = get("SELECT code FROM orders WHERE code = ?", [req.params.code]);
  if (!ord) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
  const adminNote = String(req.body.adminNote || "").trim().slice(0, 500);
  run("UPDATE orders SET admin_note = ? WHERE code = ?", [adminNote, ord.code]);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_ORDER_NOTE",
    target: ord.code,
    details: adminNote.slice(0, 80),
    ip: req.ip
  });
  res.json({ ok: true });
});

router.patch("/memberships/:id", (req, res) => {
  const decision = String(req.body.decision || "");
  if (!["approved", "rejected"].includes(decision)) {
    return res.status(400).json({ error: "Quyết định không hợp lệ." });
  }

  const reqRow = get("SELECT * FROM membership_upgrades WHERE id = ?", [req.params.id]);
  if (!reqRow || reqRow.status !== "pending") {
    return res.status(400).json({ error: "Yêu cầu không tồn tại hoặc đã xử lý." });
  }

  transaction(() => {
    runNoSave(
      "UPDATE membership_upgrades SET status = ?, reviewed_by = ? WHERE id = ?",
      [decision, req.user.id, reqRow.id]
    );
    if (decision === "approved") {
      runNoSave("UPDATE users SET tier = ? WHERE id = ?", [reqRow.target_tier, reqRow.user_id]);
    }
  });

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: decision === "approved" ? "APPROVE_MEMBERSHIP" : "REJECT_MEMBERSHIP",
    target: reqRow.id,
    details: `user=${reqRow.user_id}, tier=${reqRow.target_tier}`,
    ip: req.ip
  });

  res.json({ ok: true });
});

/* ---------------- PRODUCT & VARIANT CRUD ---------------- */

router.post("/products", uploadProductImage.single("imageFile"), validateUploadedImage, (req, res) => {
  const name = String(req.body.name || "").trim();
  const producer = String(req.body.producer || "").trim();
  const type = String(req.body.type || "Vang đỏ").trim();
  const grape = String(req.body.grape || "Tuyển chọn").trim();
  const country = String(req.body.country || "Pháp").trim();
  const region = String(req.body.region || country).trim();
  const abv = Number(req.body.abv || 13.5);
  const size = parseInt(req.body.size || 750, 10);
  const temperature = String(req.body.temperature || "16–18°C").trim();
  const pairing = String(req.body.pairing || "Thịt đỏ, phô mai").trim();
  const story = String(req.body.story || "Tuyển chọn trực tiếp từ hầm rượu Wineline.").trim();
  const featured = req.body.featured === "true" || req.body.featured === true ? 1 : 0;
  const hasGiftBox = req.body.hasGiftBox === "true" || req.body.hasGiftBox === true ? 1 : 0;

  let image = "images/products/w001.jpg";
  if (req.file) {
    image = `images/products/${req.file.filename}`;
  } else if (req.body.image) {
    const candidate = String(req.body.image).trim().replace(/^\/+/, "");
    if (!isSafeLocalProductImage(candidate)) {
      return res.status(400).json({ error: "Đường dẫn ảnh sản phẩm không hợp lệ." });
    }
    image = candidate;
  }

  const initLabel = String(req.body.variantLabel || "Phiên bản tiêu chuẩn").trim();
  const initVintage = req.body.vintage ? parseInt(req.body.vintage, 10) : null;
  const initPrice = parseInt(req.body.price || 0, 10);
  const initOldPrice = req.body.oldPrice ? parseInt(req.body.oldPrice, 10) : null;
  const initStock = parseInt(req.body.stock || 0, 10);
  const initScore = parseInt(req.body.score || 90, 10);
  const initIsGift = req.body.isGift === "true" || req.body.isGift === true ? 1 : 0;

  if (name.length < 2 || producer.length < 2) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Tên sản phẩm và nhà sản xuất tối thiểu 2 ký tự." });
  }
  if (!Number.isFinite(abv) || abv <= 0 || abv > 80) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Nồng độ ABV không hợp lệ." });
  }
  if (!Number.isInteger(size) || size < 50 || size > 6000) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Dung tích chai phải từ 50ml đến 6000ml." });
  }
  if (!Number.isInteger(initPrice) || initPrice < 50000) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Giá bán phiên bản đầu tiên phải từ 50.000₫." });
  }
  if (!Number.isInteger(initStock) || initStock < 0) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Tồn kho ban đầu phải là số nguyên >= 0." });
  }

  const id = generateUniqueId("w-", "products", "id", 3).toLowerCase();
  const vid = `${id}-${initVintage || "std"}`;
  const profile = {
    body: Math.min(100, Math.max(0, parseInt(req.body.body ?? 65, 10) || 65)),
    sweetness: Math.min(100, Math.max(0, parseInt(req.body.sweetness ?? 20, 10) || 20)),
    acidity: Math.min(100, Math.max(0, parseInt(req.body.acidity ?? 60, 10) || 60)),
    tannin: Math.min(100, Math.max(0, parseInt(req.body.tannin ?? 55, 10) || 55))
  };

  transaction(() => {
    runNoSave(
      `INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 4.8, 0, ?, ?, ?, ?, ?, ?, ?)`,
      [id, name, producer, type, grape, country, region, abv, size, temperature, pairing, story, JSON.stringify(profile), featured, hasGiftBox || initIsGift, image]
    );
    runNoSave(
      `INSERT INTO product_variants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [vid, id, initLabel, Number.isInteger(initVintage) ? initVintage : null, initPrice, Number.isInteger(initOldPrice) ? initOldPrice : null, initStock, initScore, initIsGift]
    );
  });

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "CREATE_PRODUCT",
    target: id,
    details: `${name} (${vid})`,
    ip: req.ip
  });

  res.status(201).json({ ok: true, id, vid });
});

router.patch("/products/:id", uploadProductImage.single("imageFile"), validateUploadedImage, (req, res) => {
  const existing = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
  if (!existing) {
    cleanupUploadedFile(req);
    return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
  }

  const name = String(req.body.name ?? existing.name).trim();
  const producer = String(req.body.producer ?? existing.producer).trim();
  const type = String(req.body.type ?? existing.type).trim();
  const grape = String(req.body.grape ?? existing.grape).trim();
  const country = String(req.body.country ?? existing.country).trim();
  const region = String(req.body.region ?? existing.region).trim();
  const abv = req.body.abv !== undefined ? Number(req.body.abv) : existing.abv;
  const size = req.body.size !== undefined ? parseInt(req.body.size, 10) : existing.size;
  const temperature = String(req.body.temperature ?? existing.temperature).trim();
  const pairing = String(req.body.pairing ?? existing.pairing).trim();
  const story = String(req.body.story ?? existing.story).trim();
  const featured = req.body.featured !== undefined ? (req.body.featured === "true" || req.body.featured === true || req.body.featured === 1 ? 1 : 0) : existing.featured;
  const hasGiftBox = req.body.hasGiftBox !== undefined ? (req.body.hasGiftBox === "true" || req.body.hasGiftBox === true || req.body.hasGiftBox === 1 ? 1 : 0) : existing.has_gift_box;
  const image = req.file ? `images/products/${req.file.filename}` : existing.image;

  if (name.length < 2 || producer.length < 2) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Tên sản phẩm và nhà sản xuất tối thiểu 2 ký tự." });
  }
  if (!Number.isFinite(abv) || abv <= 0 || abv > 80) {
    cleanupUploadedFile(req);
    return res.status(400).json({ error: "Nồng độ ABV không hợp lệ." });
  }

  const existingProf = JSON.parse(existing.profile_json || "{}");
  const clamp = (val, def) => {
    const n = parseInt(val, 10);
    return Number.isInteger(n) ? Math.min(100, Math.max(0, n)) : def;
  };
  const nextProf = {
    body: req.body.body !== undefined ? clamp(req.body.body, existingProf.body || 60) : (existingProf.body ?? 60),
    sweetness: req.body.sweetness !== undefined ? clamp(req.body.sweetness, existingProf.sweetness || 20) : (existingProf.sweetness ?? 20),
    acidity: req.body.acidity !== undefined ? clamp(req.body.acidity, existingProf.acidity || 60) : (existingProf.acidity ?? 60),
    tannin: req.body.tannin !== undefined ? clamp(req.body.tannin, existingProf.tannin || 50) : (existingProf.tannin ?? 50)
  };

  run(
    `UPDATE products
     SET name = ?, producer = ?, type = ?, grape = ?, country = ?, region = ?, abv = ?, size = ?, temperature = ?, pairing = ?, story = ?, profile_json = ?, featured = ?, has_gift_box = ?, image = ?
     WHERE id = ?`,
    [name, producer, type, grape, country, region, abv, size, temperature, pairing, story, JSON.stringify(nextProf), featured, hasGiftBox, image, existing.id]
  );

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_PRODUCT",
    target: existing.id,
    details: name,
    ip: req.ip
  });

  res.json({ ok: true });
});

router.delete("/products/:id", (req, res) => {
  const existing = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
  if (!existing) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });

  const inActiveOrder = get(
    `SELECT COUNT(*) AS cnt FROM order_items oi
     JOIN orders o ON o.code = oi.order_code
     WHERE oi.product_id = ? AND o.status IN ('Chờ xác nhận', 'Đã xác nhận', 'Đang giao')`,
    [existing.id]
  );
  if ((inActiveOrder?.cnt || 0) > 0) {
    return res.status(400).json({ error: "Không thể xóa sản phẩm đang nằm trong đơn hàng chưa hoàn tất." });
  }

  run("DELETE FROM products WHERE id = ?", [existing.id]);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "DELETE_PRODUCT",
    target: existing.id,
    details: existing.name,
    ip: req.ip
  });

  res.json({ ok: true });
});

router.post("/products/:id/variants", (req, res) => {
  const prod = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
  if (!prod) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });

  const label = String(req.body.label || "").trim();
  const vintage = req.body.vintage !== "" && req.body.vintage != null ? parseInt(req.body.vintage, 10) : null;
  const price = parseInt(req.body.price, 10);
  const oldPrice = req.body.oldPrice !== "" && req.body.oldPrice != null ? parseInt(req.body.oldPrice, 10) : null;
  const stock = parseInt(req.body.stock ?? 0, 10);
  const score = parseInt(req.body.score ?? 90, 10);
  const isGift = req.body.isGift ? 1 : 0;

  if (label.length < 2) return res.status(400).json({ error: "Tên phiên bản / niên vụ không hợp lệ." });
  if (!Number.isInteger(price) || price < 50000) return res.status(400).json({ error: "Giá bán phải từ 50.000₫." });
  if (!Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: "Tồn kho phải >= 0." });

  const vid = generateUniqueId(`${prod.id}-`, "product_variants", "vid", 3).toLowerCase();
  transaction(() => {
    runNoSave(
      `INSERT INTO product_variants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [vid, prod.id, label, Number.isInteger(vintage) ? vintage : null, price, Number.isInteger(oldPrice) ? oldPrice : null, stock, score, isGift]
    );
    if (isGift) {
      runNoSave("UPDATE products SET has_gift_box = 1 WHERE id = ?", [prod.id]);
    }
  });

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "CREATE_VARIANT",
    target: vid,
    details: `${prod.name} — ${label} (${price})`,
    ip: req.ip
  });

  res.status(201).json({ ok: true, vid });
});

router.patch("/variants/:vid", async (req, res) => {
  const variant = get("SELECT * FROM product_variants WHERE vid = ?", [req.params.vid]);
  if (!variant) return res.status(404).json({ error: "Không tìm thấy phiên bản sản phẩm." });

  const label = String(req.body.label ?? variant.label).trim();
  const price = req.body.price !== undefined ? parseInt(req.body.price, 10) : variant.price;
  const oldPrice = req.body.oldPrice === "" || req.body.oldPrice === null
    ? null
    : (req.body.oldPrice !== undefined ? parseInt(req.body.oldPrice, 10) : variant.old_price);
  const stock = req.body.stock !== undefined ? parseInt(req.body.stock, 10) : variant.stock;

  if (label.length < 2) return res.status(400).json({ error: "Tên phiên bản không hợp lệ." });
  if (!Number.isInteger(price) || price < 50000) return res.status(400).json({ error: "Giá bán phải từ 50.000₫." });
  if (!Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: "Tồn kho không hợp lệ." });

  run(
    "UPDATE product_variants SET label = ?, price = ?, old_price = ?, stock = ? WHERE vid = ?",
    [label, price, Number.isInteger(oldPrice) ? oldPrice : null, stock, variant.vid]
  );

  let notifiedCount = 0;
  if (variant.stock === 0 && stock > 0) {
    notifiedCount = await notifyBackInStock({ ...variant, label, price, stock });
  }

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_VARIANT",
    target: variant.vid,
    details: `price=${price}, stock=${stock}${notifiedCount ? `, notified=${notifiedCount}` : ""}`,
    ip: req.ip
  });

  res.json({ ok: true, notifiedCount });
});

router.delete("/variants/:vid", (req, res) => {
  const variant = get("SELECT * FROM product_variants WHERE vid = ?", [req.params.vid]);
  if (!variant) return res.status(404).json({ error: "Không tìm thấy phiên bản sản phẩm." });

  const siblings = get("SELECT COUNT(*) AS cnt FROM product_variants WHERE product_id = ?", [variant.product_id]);
  if ((siblings?.cnt || 0) <= 1) {
    return res.status(400).json({ error: "Sản phẩm phải có ít nhất 1 phiên bản/niên vụ. Hãy xóa sản phẩm nếu muốn gỡ bỏ hoàn toàn." });
  }

  run("DELETE FROM product_variants WHERE vid = ?", [variant.vid]);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "DELETE_VARIANT",
    target: variant.vid,
    details: variant.label,
    ip: req.ip
  });

  res.json({ ok: true });
});

router.patch("/variants/:vid/stock", async (req, res) => {
  const nextStock = Number(req.body.stock);
  if (!Number.isInteger(nextStock) || nextStock < 0) {
    return res.status(400).json({ error: "Số lượng tồn kho không hợp lệ." });
  }

  const variant = get("SELECT * FROM product_variants WHERE vid = ?", [req.params.vid]);
  if (!variant) return res.status(404).json({ error: "Không tìm thấy phiên bản sản phẩm." });

  run("UPDATE product_variants SET stock = ? WHERE vid = ?", [nextStock, variant.vid]);

  let notifiedCount = 0;
  if (variant.stock === 0 && nextStock > 0) {
    notifiedCount = await notifyBackInStock({ ...variant, stock: nextStock });
  }

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_STOCK",
    target: variant.vid,
    details: `${variant.stock} -> ${nextStock}${notifiedCount ? `, notified=${notifiedCount}` : ""}`,
    ip: req.ip
  });

  res.json({ ok: true, stock: nextStock, notifiedCount });
});

/* ---------------- VOUCHER MANAGEMENT CRUD ---------------- */

router.post("/vouchers", (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  const description = String(req.body.description || "").trim().slice(0, 200);
  const type = req.body.type === "percent" ? "percent" : (req.body.type === "fixed" ? "fixed" : null);
  const value = parseInt(req.body.value, 10);
  const maxDiscount = parseInt(req.body.maxDiscount || 0, 10);
  const minOrder = parseInt(req.body.minOrder || 0, 10);
  const maxUses = req.body.maxUses !== "" && req.body.maxUses != null ? parseInt(req.body.maxUses, 10) : null;
  const perUserLimit = parseInt(req.body.perUserLimit ?? 1, 10);
  const perPhoneLimit = parseInt(req.body.perPhoneLimit ?? 1, 10);
  const requireLogin = req.body.requireLogin ? 1 : 0;
  const expiresAt = req.body.expiresAt ? String(req.body.expiresAt).trim() : null;

  if (!/^[A-Z0-9_-]{3,24}$/.test(code)) {
    return res.status(400).json({ error: "Mã voucher chỉ gồm 3–24 ký tự chữ hoa, số, gạch ngang hoặc gạch dưới." });
  }
  if (!type) return res.status(400).json({ error: "Loại giảm giá phải là percent hoặc fixed." });
  if (!Number.isInteger(value) || value <= 0 || (type === "percent" && value > 90)) {
    return res.status(400).json({ error: "Giá trị giảm không hợp lệ (tối đa 90% cho giảm phần trăm)." });
  }
  if (get("SELECT code FROM vouchers WHERE code = ?", [code])) {
    return res.status(409).json({ error: `Mã ${code} đã tồn tại.` });
  }

  run(
    `INSERT INTO vouchers (code, description, type, value, max_discount, min_order, starts_at, expires_at, max_uses, used_count, per_user_limit, per_phone_limit, require_login, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?, ?, 1, ?)`,
    [
      code,
      description || `Ưu đãi mã ${code}`,
      type,
      value,
      Number.isInteger(maxDiscount) && maxDiscount >= 0 ? maxDiscount : 0,
      Number.isInteger(minOrder) && minOrder >= 0 ? minOrder : 0,
      expiresAt || null,
      Number.isInteger(maxUses) && maxUses > 0 ? maxUses : null,
      Number.isInteger(perUserLimit) && perUserLimit >= 0 ? perUserLimit : 1,
      Number.isInteger(perPhoneLimit) && perPhoneLimit >= 0 ? perPhoneLimit : 1,
      requireLogin,
      new Date().toISOString()
    ]
  );

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "CREATE_VOUCHER",
    target: code,
    details: `${type}=${value}, minOrder=${minOrder}, maxUses=${maxUses ?? "∞"}`,
    ip: req.ip
  });

  res.status(201).json({ ok: true, code });
});

router.patch("/vouchers/:code", (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  const existing = get("SELECT * FROM vouchers WHERE code = ?", [code]);
  if (!existing) return res.status(404).json({ error: "Không tìm thấy mã giảm giá." });

  const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : existing.active;
  const maxUses = req.body.maxUses === "" || req.body.maxUses === null
    ? null
    : (req.body.maxUses !== undefined ? parseInt(req.body.maxUses, 10) : existing.max_uses);
  const expiresAt = req.body.expiresAt === "" ? null : (req.body.expiresAt !== undefined ? String(req.body.expiresAt) : existing.expires_at);
  const perPhoneLimit = req.body.perPhoneLimit !== undefined ? parseInt(req.body.perPhoneLimit, 10) : existing.per_phone_limit;

  run(
    "UPDATE vouchers SET active = ?, max_uses = ?, expires_at = ?, per_phone_limit = ? WHERE code = ?",
    [active, maxUses, expiresAt, Number.isInteger(perPhoneLimit) ? perPhoneLimit : existing.per_phone_limit, code]
  );

  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "UPDATE_VOUCHER",
    target: code,
    details: `active=${active}, maxUses=${maxUses ?? "∞"}`,
    ip: req.ip
  });
  res.json({ ok: true });
});

router.delete("/vouchers/:code", (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  const existing = get("SELECT * FROM vouchers WHERE code = ?", [code]);
  if (!existing) return res.status(404).json({ error: "Không tìm thấy mã giảm giá." });
  run("DELETE FROM vouchers WHERE code = ?", [code]);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "DELETE_VOUCHER",
    target: code,
    ip: req.ip
  });
  res.json({ ok: true });
});

/* ---------------- REVIEW MODERATION ---------------- */

router.patch("/reviews/:id", (req, res) => {
  const rev = get("SELECT * FROM product_reviews WHERE id = ?", [req.params.id]);
  if (!rev) return res.status(404).json({ error: "Không tìm thấy đánh giá." });
  const status = req.body.status === "hidden" ? "hidden" : "approved";
  run("UPDATE product_reviews SET status = ? WHERE id = ?", [status, rev.id]);
  recalculateProductRating(rev.product_id);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "MODERATE_REVIEW",
    target: rev.id,
    details: `status=${status}`,
    ip: req.ip
  });
  res.json({ ok: true });
});

/* ---------------- BACKUP TRIGGER ---------------- */

router.post("/backup", async (req, res) => {
  try {
    const result = await createBackup({
      actorId: req.user.id,
      actorEmail: req.user.email,
      ip: req.ip,
      includeUploads: true
    });
    res.json({ ok: true, backup: result, backups: listBackups() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch("/supports/:id/resolve", (req, res) => {
  run("UPDATE support_tickets SET status = 'resolved' WHERE id = ?", [req.params.id]);
  logAudit({ actorId: req.user.id, actorEmail: req.user.email, action: "RESOLVE_TICKET", target: req.params.id, ip: req.ip });
  res.json({ ok: true });
});

module.exports = router;

const express = require("express");
const rateLimit = require("express-rate-limit");
const { get, all, run, transaction, runNoSave, generateUniqueId, logAudit } = require("../db");
const { requireAuth } = require("../middleware/auth");
const { isValidEmail, normalizePhone, isValidVNPhone } = require("../utils/validators");

const router = express.Router();
const alertLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: "Bạn gửi quá nhiều yêu cầu báo có hàng. Vui lòng thử lại sau." }
});
const reviewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: "Bạn gửi đánh giá quá nhanh. Vui lòng thử lại sau." }
});

function formatProduct(p, variants) {
  return {
    id: p.id,
    name: p.name,
    producer: p.producer,
    type: p.type,
    grape: p.grape,
    country: p.country,
    region: p.region,
    abv: p.abv,
    size: p.size,
    rating: p.rating,
    reviews: p.reviews,
    temperature: p.temperature,
    pairing: p.pairing,
    story: p.story,
    profile: JSON.parse(p.profile_json),
    featured: Boolean(p.featured),
    hasGiftBox: Boolean(p.has_gift_box),
    image: p.image,
    variants: variants.map(v => ({
      vid: v.vid,
      label: v.label,
      vintage: v.vintage,
      price: v.price,
      oldPrice: v.old_price,
      stock: v.stock,
      score: v.score,
      isGift: Boolean(v.is_gift)
    }))
  };
}

function recalculateProductRating(productId) {
  const realStats = get(
    `SELECT COUNT(*) AS cnt, AVG(rating) AS avg_rating
     FROM product_reviews
     WHERE product_id = ? AND status = 'approved'`,
    [productId]
  );
  if (realStats && realStats.cnt > 0) {
    const prod = get("SELECT rating, reviews FROM products WHERE id = ?", [productId]);
    // Combine baseline tasting panel (if any prior reviews existed before real ones) or keep real reviews weighted cleanly
    const avg = Math.round(realStats.avg_rating * 10) / 10;
    run("UPDATE products SET rating = ?, reviews = ? WHERE id = ?", [avg, realStats.cnt, productId]);
  }
}

router.get("/products", (_req, res) => {
  const products = all("SELECT * FROM products ORDER BY featured DESC, id ASC");
  const variants = all("SELECT * FROM product_variants ORDER BY price ASC");
  const result = products.map(p => formatProduct(p, variants.filter(v => v.product_id === p.id)));
  res.json({ products: result });
});

router.get("/products/:id", (req, res) => {
  const p = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
  if (!p) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
  const variants = all("SELECT * FROM product_variants WHERE product_id = ? ORDER BY price ASC", [p.id]);
  const reviewsList = all(
    `SELECT id, author_name, rating, comment, verified_purchase, created_at
     FROM product_reviews
     WHERE product_id = ? AND status = 'approved'
     ORDER BY created_at DESC
     LIMIT 30`,
    [p.id]
  ).map(r => ({
    id: r.id,
    authorName: r.author_name,
    rating: r.rating,
    comment: r.comment,
    verifiedPurchase: Boolean(r.verified_purchase),
    createdAt: r.created_at
  }));

  let canReview = false;
  if (req.user && req.user.role === "customer") {
    const delivered = get(
      `SELECT o.code FROM orders o
       JOIN order_items oi ON oi.order_code = o.code
       WHERE o.user_id = ? AND o.status = 'Đã giao' AND oi.product_id = ?
       LIMIT 1`,
      [req.user.id, p.id]
    );
    const already = get(
      "SELECT id FROM product_reviews WHERE product_id = ? AND user_id = ?",
      [p.id, req.user.id]
    );
    canReview = Boolean(delivered && !already);
  }

  res.json({
    product: formatProduct(p, variants),
    reviewsList,
    canReview
  });
});

router.post("/products/:id/reviews", requireAuth, reviewLimiter, (req, res) => {
  if (req.user.role !== "customer") {
    return res.status(403).json({ error: "Chỉ tài khoản khách hàng mới có thể gửi đánh giá." });
  }

  const product = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
  if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });

  const rating = Number(req.body.rating);
  const comment = String(req.body.comment || "").trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "Điểm đánh giá phải từ 1 đến 5 sao." });
  }
  if (comment.length < 10 || comment.length > 600) {
    return res.status(400).json({ error: "Nội dung đánh giá phải từ 10 đến 600 ký tự." });
  }

  const deliveredOrder = get(
    `SELECT o.code FROM orders o
     JOIN order_items oi ON oi.order_code = o.code
     WHERE o.user_id = ? AND o.status = 'Đã giao' AND oi.product_id = ?
     ORDER BY o.created_at DESC LIMIT 1`,
    [req.user.id, product.id]
  );
  if (!deliveredOrder) {
    return res.status(403).json({ error: "Chỉ khách hàng đã mua và nhận hàng thành công sản phẩm này mới có thể đánh giá." });
  }

  const existing = get(
    "SELECT id FROM product_reviews WHERE product_id = ? AND user_id = ?",
    [product.id, req.user.id]
  );
  if (existing) {
    return res.status(409).json({ error: "Bạn đã đánh giá sản phẩm này trước đó." });
  }

  const id = generateUniqueId("RV-", "product_reviews", "id", 4);
  const now = new Date().toISOString();
  transaction(() => {
    runNoSave(
      `INSERT INTO product_reviews (id, product_id, user_id, order_code, author_name, rating, comment, verified_purchase, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'approved', ?)`,
      [id, product.id, req.user.id, deliveredOrder.code, req.user.full_name, rating, comment, now]
    );
  });
  recalculateProductRating(product.id);
  logAudit({
    actorId: req.user.id,
    actorEmail: req.user.email,
    action: "CREATE_PRODUCT_REVIEW",
    target: product.id,
    details: `rating=${rating}, order=${deliveredOrder.code}`,
    ip: req.ip
  });

  res.status(201).json({
    ok: true,
    review: {
      id,
      authorName: req.user.full_name,
      rating,
      comment,
      verifiedPurchase: true,
      createdAt: now
    }
  });
});

/* ---------------- WISHLIST (SYNCED FOR LOGGED-IN CUSTOMERS) ---------------- */

router.get("/wishlist", requireAuth, (req, res) => {
  const rows = all(
    "SELECT product_id FROM user_wishlist WHERE user_id = ? ORDER BY created_at DESC",
    [req.user.id]
  );
  res.json({ productIds: rows.map(r => r.product_id) });
});

router.post("/wishlist/:productId", requireAuth, (req, res) => {
  const prod = get("SELECT id FROM products WHERE id = ?", [req.params.productId]);
  if (!prod) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
  run(
    "INSERT OR IGNORE INTO user_wishlist (user_id, product_id, created_at) VALUES (?, ?, ?)",
    [req.user.id, prod.id, new Date().toISOString()]
  );
  const rows = all("SELECT product_id FROM user_wishlist WHERE user_id = ? ORDER BY created_at DESC", [req.user.id]);
  res.json({ ok: true, productIds: rows.map(r => r.product_id) });
});

router.delete("/wishlist/:productId", requireAuth, (req, res) => {
  run("DELETE FROM user_wishlist WHERE user_id = ? AND product_id = ?", [req.user.id, req.params.productId]);
  const rows = all("SELECT product_id FROM user_wishlist WHERE user_id = ? ORDER BY created_at DESC", [req.user.id]);
  res.json({ ok: true, productIds: rows.map(r => r.product_id) });
});

/* Đăng ký nhận thông báo khi niên vụ hết hàng nhập kho trở lại */
router.post("/stock-alerts", alertLimiter, (req, res) => {
  const variantId = String(req.body.variantId || "").trim();
  const email = String(req.body.email || req.user?.email || "").trim().toLowerCase();
  const phone = normalizePhone(req.body.phone || req.user?.phone || "");

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Vui lòng nhập email hợp lệ để nhận thông báo." });
  }
  if (phone && !isValidVNPhone(phone)) {
    return res.status(400).json({ error: "Số điện thoại Việt Nam không hợp lệ." });
  }

  const variant = get("SELECT * FROM product_variants WHERE vid = ?", [variantId]);
  if (!variant) return res.status(404).json({ error: "Không tìm thấy phiên bản sản phẩm." });
  if (variant.stock > 0) {
    return res.status(400).json({ error: "Phiên bản này hiện vẫn còn hàng, bạn có thể đặt mua ngay." });
  }

  const product = get("SELECT id, name FROM products WHERE id = ?", [variant.product_id]);
  const exists = get(
    "SELECT id FROM stock_alerts WHERE variant_id = ? AND email = ? AND notified = 0",
    [variant.vid, email]
  );
  if (exists) {
    return res.json({ ok: true, message: "Email này đã đăng ký nhận thông báo cho niên vụ này." });
  }

  run(
    `INSERT INTO stock_alerts (product_id, variant_id, product_name, variant_label, email, phone, notified, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    [product.id, variant.vid, product.name, variant.label, email, phone, new Date().toISOString()]
  );

  res.status(201).json({
    ok: true,
    message: "Đã đăng ký thành công! Wineline sẽ gửi thông báo ngay khi chai rượu có hàng trở lại."
  });
});

module.exports = router;
module.exports.recalculateProductRating = recalculateProductRating;

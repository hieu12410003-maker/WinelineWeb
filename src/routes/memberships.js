const fs = require("fs");
const express = require("express");
const { get, all, run, generateUniqueId } = require("../db");
const { requireAuth } = require("../middleware/auth");
const { uploadReceipt, validateUploadedImage } = require("../middleware/upload");
const { PLAN_PRICES } = require("../utils/validators");

const router = express.Router();

router.get("/my", requireAuth, (req, res) => {
  res.json({
    requests: all("SELECT * FROM membership_upgrades WHERE user_id = ? ORDER BY created_at DESC", [req.user.id])
  });
});

router.post("/upgrade", requireAuth, uploadReceipt.single("bill"), validateUploadedImage, (req, res) => {
  const cleanup = () => {
    if (req.file && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
  };

  if (req.user.role !== "customer") {
    cleanup();
    return res.status(403).json({ error: "Chỉ khách hàng mới mua gói thành viên." });
  }
  const targetTier = String(req.body.targetTier || "");
  const amount = PLAN_PRICES[targetTier];
  if (!amount) {
    cleanup();
    return res.status(400).json({ error: "Gói nâng hạng không hợp lệ." });
  }
  if (req.user.tier === targetTier || (req.user.tier === "vvip" && targetTier === "vip")) {
    cleanup();
    return res.status(400).json({ error: "Hạng hiện tại của bạn đã bằng hoặc cao hơn gói này." });
  }
  const existingPending = get(
    "SELECT id FROM membership_upgrades WHERE user_id = ? AND status = 'pending'",
    [req.user.id]
  );
  if (existingPending) {
    cleanup();
    return res.status(400).json({ error: "Bạn đang có một yêu cầu nâng hạng chờ duyệt. Vui lòng đợi Quản trị viên xử lý." });
  }
  if (!req.file) {
    return res.status(400).json({ error: "Vui lòng tải ảnh biên lai chuyển khoản." });
  }

  const id = generateUniqueId("MB-", "membership_upgrades", "id", 4);
  run(
    `INSERT INTO membership_upgrades (id, user_id, target_tier, amount, bill_name, bill_url, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [id, req.user.id, targetTier, amount, req.file.originalname, `/api/bills/${req.file.filename}`, new Date().toISOString()]
  );
  res.status(201).json({ id, status: "pending" });
});

module.exports = router;

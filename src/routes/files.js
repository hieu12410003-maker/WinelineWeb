const fs = require("fs");
const path = require("path");
const express = require("express");
const { get } = require("../db");
const { requireAuth } = require("../middleware/auth");
const { PRIVATE_BILLS_DIR } = require("../middleware/upload");
const { detectImageMimeFromMagicBytes } = require("../utils/validators");

const router = express.Router();

router.get("/:filename", requireAuth, (req, res) => {
  const filename = path.basename(String(req.params.filename || ""));
  if (!filename || filename !== req.params.filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
    return res.status(400).json({ error: "Tên tệp không hợp lệ." });
  }

  const billUrl = `/api/bills/${filename}`;
  const isAdmin = req.user.role === "admin";

  if (!isAdmin) {
    const ownedOrder = get(
      "SELECT code FROM orders WHERE bill_url = ? AND user_id = ?",
      [billUrl, req.user.id]
    );
    const ownedUpgrade = get(
      "SELECT id FROM membership_upgrades WHERE bill_url = ? AND user_id = ?",
      [billUrl, req.user.id]
    );
    if (!ownedOrder && !ownedUpgrade) {
      return res.status(403).json({ error: "403 Forbidden: Bạn không có quyền xem biên lai này." });
    }
  }

  const fullPath = path.resolve(PRIVATE_BILLS_DIR, filename);
  if (!fullPath.startsWith(path.resolve(PRIVATE_BILLS_DIR) + path.sep)) {
    return res.status(400).json({ error: "Đường dẫn tệp không hợp lệ." });
  }
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: "Không tìm thấy ảnh biên lai." });
  }

  const detectedMime = detectImageMimeFromMagicBytes(fullPath);
  if (!detectedMime) {
    return res.status(415).json({ error: "Tệp biên lai không hợp lệ." });
  }

  res.setHeader("Content-Type", detectedMime);
  res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(fullPath);
});

module.exports = router;

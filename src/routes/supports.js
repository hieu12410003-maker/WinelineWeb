const express = require("express");
const rateLimit = require("express-rate-limit");
const { run, generateUniqueId } = require("../db");
const { normalizePhone, isValidVNPhone, isValidEmail, isValidName } = require("../utils/validators");

const router = express.Router();

const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: "Bạn đã gửi quá nhiều yêu cầu hỗ trợ. Vui lòng thử lại sau." }
});

router.post("/", supportLimiter, (req, res) => {
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
  const phone = normalizePhone(req.body.phone);
  const email = String(req.body.email || "").trim().toLowerCase();
  const subject = String(req.body.subject || "Tư vấn chung").trim().slice(0, 120);
  const message = String(req.body.message || "").trim();

  if (!isValidName(name)) return res.status(400).json({ error: "Họ tên không hợp lệ." });
  if (!isValidVNPhone(phone)) return res.status(400).json({ error: "Số điện thoại Việt Nam không hợp lệ." });
  if (!isValidEmail(email)) return res.status(400).json({ error: "Email không hợp lệ." });
  if (message.length < 10 || message.length > 2000) {
    return res.status(400).json({ error: "Nội dung chi tiết phải từ 10 đến 2.000 ký tự." });
  }

  const id = generateUniqueId("TK-", "support_tickets", "id", 4);
  run(
    `INSERT INTO support_tickets (id, name, phone, email, subject, message, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    [id, name, phone, email, subject, message, new Date().toISOString()]
  );
  res.status(201).json({ id });
});

module.exports = router;

const nodemailer = require("nodemailer");

let cachedTransporter = null;

function getAppBaseUrl() {
  return String(process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, "");
}

function getMailMode() {
  if (String(process.env.RESEND_API_KEY || "").trim()) return "resend";
  if (String(process.env.SMTP_HOST || "").trim() && String(process.env.SMTP_USER || "").trim()) return "smtp";
  return "preview";
}

function getSmtpTransporter() {
  if (cachedTransporter) return cachedTransporter;
  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  return cachedTransporter;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendMail({ to, subject, html, text }) {
  const mode = getMailMode();
  const from = process.env.MAIL_FROM || "Wineline Sommelier <no-reply@wineline.vn>";

  if (!to) return { sent: false, mode, reason: "missing_recipient" };

  if (mode === "resend") {
    try {
      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ from, to: [to], subject, html, text })
      });
      if (!resp.ok) {
        const detail = await resp.text();
        console.error("[MAIL/RESEND] Gửi thất bại:", detail);
        return { sent: false, mode, error: detail };
      }
      return { sent: true, mode };
    } catch (err) {
      console.error("[MAIL/RESEND] Lỗi kết nối:", err.message);
      return { sent: false, mode, error: err.message };
    }
  }

  if (mode === "smtp") {
    try {
      await getSmtpTransporter().sendMail({ from, to, subject, html, text });
      return { sent: true, mode };
    } catch (err) {
      console.error("[MAIL/SMTP] Gửi thất bại:", err.message);
      return { sent: false, mode, error: err.message };
    }
  }

  console.log(`\n[MAIL PREVIEW] To: ${to} | Subject: ${subject}\n${text || ""}\n`);
  return { sent: false, mode: "preview" };
}

function formatVnd(n) {
  return `${Number(n || 0).toLocaleString("vi-VN")}₫`;
}

async function sendVerificationEmail({ to, fullName, code, linkToken }) {
  const verifyUrl = `${getAppBaseUrl()}/api/auth/verify-email?token=${encodeURIComponent(linkToken)}`;
  return sendMail({
    to,
    subject: `[Wineline] Xác minh email tài khoản — Mã ${code}`,
    text: `Xin chào ${fullName}, mã xác minh email của bạn là ${code} (hiệu lực 30 phút) hoặc truy cập: ${verifyUrl}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#2b1f22;line-height:1.6">
        <h2 style="color:#6b182a">Xác minh email Wineline</h2>
        <p>Xin chào <strong>${escapeHtml(fullName)}</strong>,</p>
        <p>Mã xác minh 6 chữ số của bạn (hiệu lực 30 phút):</p>
        <p style="font-size:28px;font-weight:700;letter-spacing:6px;color:#6b182a;margin:16px 0">${escapeHtml(code)}</p>
        <p>Hoặc bấm nút dưới đây để xác minh ngay:</p>
        <p><a href="${verifyUrl}" style="display:inline-block;padding:10px 18px;background:#6b182a;color:#fff;text-decoration:none;border-radius:6px">Xác minh tài khoản</a></p>
      </div>
    `
  });
}

async function sendPasswordResetEmail({ to, code }) {
  return sendMail({
    to,
    subject: `[Wineline] Mã đặt lại mật khẩu: ${code}`,
    text: `Mã xác thực đặt lại mật khẩu Wineline của bạn là: ${code} (hiệu lực 15 phút).`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#2b1f22;line-height:1.6">
        <h2 style="color:#6b182a">Đặt lại mật khẩu Wineline</h2>
        <p>Mã xác thực 6 chữ số (hiệu lực 15 phút):</p>
        <p style="font-size:28px;font-weight:700;letter-spacing:6px;color:#6b182a">${escapeHtml(code)}</p>
        <p style="font-size:12px;color:#666">Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email.</p>
      </div>
    `
  });
}

async function sendOrderConfirmationEmail({ to, order }) {
  const rows = (order.items || [])
    .map(i => `<li>${escapeHtml(i.name)} (${escapeHtml(i.variantLabel || i.variant_label)}) × ${i.quantity} — <strong>${formatVnd(i.price * i.quantity)}</strong></li>`)
    .join("");
  return sendMail({
    to,
    subject: `[Wineline] Xác nhận đơn hàng ${order.code}`,
    text: `Đơn hàng ${order.code} đã được tiếp nhận. Tổng thanh toán: ${formatVnd(order.total)}.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;color:#2b1f22;line-height:1.6">
        <h2 style="color:#6b182a">Cảm ơn bạn đã đặt hàng tại Wineline</h2>
        <p>Mã đơn hàng: <strong>${escapeHtml(order.code)}</strong> — Trạng thái: <strong>${escapeHtml(order.status)}</strong></p>
        <ul>${rows}</ul>
        <p>Phí vận chuyển: <strong>${formatVnd(order.shippingFee ?? order.shipping_fee ?? 0)}</strong><br>
        Tổng thanh toán: <strong style="color:#6b182a;font-size:16px">${formatVnd(order.total)}</strong></p>
        <p>Bạn có thể tra cứu đơn hàng bất cứ lúc nào bằng mã đơn <strong>${escapeHtml(order.code)}</strong> và số điện thoại tại trang chủ Wineline.</p>
      </div>
    `
  });
}

async function sendPaymentConfirmedEmail({ to, order, provider }) {
  return sendMail({
    to,
    subject: `[Wineline] Đã nhận thanh toán cho đơn ${order.code}`,
    text: `Đơn hàng ${order.code} (${formatVnd(order.total)}) đã được xác nhận thanh toán tự động qua ${provider}.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#2b1f22;line-height:1.6">
        <h2 style="color:#1b6b3a">Thanh toán thành công</h2>
        <p>Hệ thống đã đối soát tự động giao dịch qua <strong>${escapeHtml(provider)}</strong> cho đơn hàng <strong>${escapeHtml(order.code)}</strong>.</p>
        <p>Số tiền: <strong>${formatVnd(order.total)}</strong> — Đơn hàng đã chuyển sang trạng thái <strong>Đã xác nhận</strong>.</p>
      </div>
    `
  });
}

async function sendBackInStockEmail({ to, productId, productName, variantLabel, price }) {
  const link = `${getAppBaseUrl()}/product/${encodeURIComponent(productId)}`;
  return sendMail({
    to,
    subject: `[Wineline] ${productName} (${variantLabel}) đã có hàng trở lại!`,
    text: `Sản phẩm ${productName} - ${variantLabel} (${formatVnd(price)}) đã có hàng trở lại tại: ${link}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#2b1f22;line-height:1.6">
        <h2 style="color:#6b182a">Tin vui từ hầm rượu Wineline</h2>
        <p>Phiên bản bạn quan tâm đã nhập kho trở lại:</p>
        <p><strong>${escapeHtml(productName)}</strong> — ${escapeHtml(variantLabel)} (${formatVnd(price)})</p>
        <p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#6b182a;color:#fff;text-decoration:none;border-radius:6px">Xem sản phẩm ngay</a></p>
      </div>
    `
  });
}

module.exports = {
  getMailMode,
  sendMail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendOrderConfirmationEmail,
  sendPaymentConfirmedEmail,
  sendBackInStockEmail
};

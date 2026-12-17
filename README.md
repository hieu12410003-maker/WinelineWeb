# Wineline — Fine Wine & Whisky Full-Stack Web App

Ứng dụng thương mại điện tử rượu vang niên vụ & quà tặng Whisky cao cấp (Node.js + Express + SQLite).

## 1. Các tính năng & bảo mật đã hoàn thiện
- **Cơ sở dữ liệu SQLite chuẩn production (`src/db.js`)**: Sử dụng `node:sqlite` (`DatabaseSync` với chế độ WAL, `PRAGMA foreign_keys = ON`, `BEGIN IMMEDIATE`, migration có version và index đầy đủ), tự động fallback sang `sql.js` ghi atomic khi chạy trên Node cũ hơn.
- **Sao lưu định kỳ (`src/services/backup.js`, `npm run backup`)**: Backup nóng DB + thư mục biên lai/ảnh tải lên, tự giữ 14 bản gần nhất, có nút sao lưu ngay trong Cổng Quản Trị.
- **Bảo mật upload & truy cập biên lai**:
  - Whitelist MIME (`image/jpeg`, `image/png`, `image/webp`), kiểm tra **magic bytes khớp đúng MIME**, đổi tên file ngẫu nhiên.
  - Biên lai lưu tại thư mục riêng tư `private_uploads/bills` và chỉ Admin hoặc chủ đơn đã đăng nhập mới truy cập được qua `/api/bills/:filename`.
  - Helmet CSP, `trust proxy`, CSRF Origin/Referer check, cookie `HttpOnly` + `SameSite=Lax`, rate-limiting theo endpoint, khóa tạm 60s sau 5 lần đăng nhập sai.
- **Hệ thống Voucher ràng buộc chặt (`vouchers` + `voucher_redemptions`)**:
  - Lưu DB, quản lý CRUD trong Admin, giới hạn tổng lượt dùng (`max_uses`), hạn sử dụng (`expires_at`), giới hạn theo tài khoản (`per_user_limit`), **giới hạn theo SĐT kể cả khách vãng lai (`per_phone_limit`)**, tự hoàn lượt nếu đơn bị hủy.
- **Phí vận chuyển theo khu vực (`shippingZones`)**: Tính phí riêng cho Nội thành HN/HCM/Đà Nẵng, các tỉnh khác và Vùng xa/Hải đảo; tự động miễn phí theo ngưỡng hoặc hạng VIP/VVIP.
- **Thanh toán & Trải nghiệm khách hàng**:
  - VietQR động + polling trạng thái thanh toán theo thời gian thực; sẵn webhook SePay, Casso, PayOS và VNPay.
  - Đánh giá thực tế (chỉ khách đã nhận đơn `Đã giao` mới được gửi đánh giá), So sánh tối đa 3 chai, Danh sách yêu thích (đồng bộ tài khoản), Sommelier Quiz & Biểu đồ Radar SVG, Báo khi có hàng.
- **SEO & Vận hành**:
  - URL riêng `/product/:id` kèm Open Graph & JSON-LD `Product`/`AggregateOffer`, `/sitemap.xml`, `/robots.txt`, `/healthz`.
  - Ghi công bản quyền ảnh Creative Commons tại `public/IMAGE-CREDITS.txt`.

## 2. Chạy trên máy cục bộ
```bash
cp .env.example .env
# Điền JWT_SECRET tối thiểu 32 ký tự ngẫu nhiên vào .env
npm install
npm test
npm start
```

Tạo tài khoản Quản trị (Admin):
```bash
npm run create-admin
```
Hoặc chạy không tương tác bằng biến môi trường:
```bash
ADMIN_EMAIL="admin@domain.vn" ADMIN_PASSWORD="StrongPassword123" ADMIN_PHONE="0901234567" npm run create-admin
```

## 3. Đẩy lên GitHub & Triển khai lên Render
Vì ứng dụng dùng Express + SQLite + lưu tệp biên lai/ảnh sản phẩm trên đĩa, **Render** (Web Service kèm Persistent Disk hoặc Docker) phù hợp hơn Vercel Serverless (vốn là stateless và không giữ file SQLite qua các lần chạy).

1. Khởi tạo Git & đẩy lên GitHub (lưu ý `.gitignore` đã chặn `.env`, `data/*.db`, `private_uploads/bills/*`):
   ```bash
   git init
   git add .
   git commit -m "Upgrade Wineline v6.0"
   git branch -M main
   git remote add origin https://github.com/<tai-khoan>/<repo>.git
   git push -u origin main
   ```
2. Trên **Render.com**:
   - Chọn **New → Blueprint** và trỏ tới repository GitHub vừa tạo (Render sẽ tự đọc `render.yaml`), hoặc tạo **Web Service** với `Build Command: npm install --omit=dev`, `Start Command: npm start`, `Health Check Path: /healthz`.
   - Cấu hình `APP_BASE_URL` thành URL dịch vụ của bạn (ví dụ `https://wineline-web.onrender.com`).
   - Mở **Shell** trên Render Dashboard sau khi deploy xong và chạy `npm run create-admin` để tạo tài khoản Admin đầu tiên.

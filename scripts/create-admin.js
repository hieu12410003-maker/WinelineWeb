require("dotenv").config();
const readline = require("readline");
const bcrypt = require("bcryptjs");
const { initDb, closeDb, generateUniqueId, get, run, logAudit } = require("../src/db");
const { normalizePhone, isValidVNPhone, isValidEmail, isValidName, isValidPassword } = require("../src/utils/validators");

async function promptCli() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = q => new Promise(resolve => rl.question(q, ans => resolve(ans.trim())));
  try {
    console.log("\n=== TẠO TÀI KHOẢN QUẢN TRỊ WINELINE ===\n");
    const fullName = await ask("1. Họ tên Quản trị viên: ");
    const email = (await ask("2. Email đăng nhập: ")).toLowerCase();
    const phone = normalizePhone(await ask("3. Số điện thoại (10 số): "));
    const password = await ask("4. Mật khẩu (>= 8 ký tự, gồm chữ hoa, thường, số): ");
    return { fullName, email, phone, password };
  } finally {
    rl.close();
  }
}

(async () => {
  await initDb();

  let creds;
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    creds = {
      fullName: String(process.env.ADMIN_NAME || "Quản trị viên WineLine").trim(),
      email: String(process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
      phone: normalizePhone(process.env.ADMIN_PHONE || "0901234567"),
      password: String(process.env.ADMIN_PASSWORD || "")
    };
  } else {
    creds = await promptCli();
  }

  if (!isValidName(creds.fullName)) throw new Error("Họ tên không hợp lệ.");
  if (!isValidEmail(creds.email)) throw new Error("Email không hợp lệ.");
  if (!isValidVNPhone(creds.phone)) throw new Error("Số điện thoại Việt Nam phải gồm 10 chữ số.");
  if (!isValidPassword(creds.password)) {
    throw new Error("Mật khẩu phải từ 8 ký tự, gồm chữ hoa, chữ thường và chữ số.");
  }

  if (get("SELECT id FROM users WHERE email = ? OR phone = ?", [creds.email, creds.phone])) {
    throw new Error("Email hoặc SĐT đã tồn tại trong hệ thống.");
  }

  const id = generateUniqueId("ADM-", "users", "id", 4);
  const hash = await bcrypt.hash(creds.password, 10);

  run(
    `INSERT INTO users (id, role, tier, total_wine_spent, full_name, email, phone, dob, address, email_verified, password_hash, created_at)
     VALUES (?, 'admin', 'standard', 0, ?, ?, ?, '1995-01-01', 'Showroom WineLine', 1, ?, ?)`,
    [id, creds.fullName, creds.email, creds.phone, hash, new Date().toISOString()]
  );

  logAudit({ actorId: id, actorEmail: creds.email, action: "ADMIN_CREATED_VIA_CLI", target: id, ip: "127.0.0.1-CLI" });

  console.log(`\n✓ Đã tạo tài khoản Quản trị: ${creds.email} (Mã: ${id})\n`);
  closeDb();
})().catch(err => {
  console.error("\n✗ Lỗi:", err.message);
  closeDb();
  process.exit(1);
});

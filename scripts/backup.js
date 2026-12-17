require("dotenv").config();
const { initDb, closeDb } = require("../src/db");
const { createBackup } = require("../src/services/backup");

(async () => {
  await initDb();
  const res = await createBackup({ actorId: "cli", actorEmail: "cli@wineline.local", ip: "127.0.0.1-CLI" });
  console.log(`✓ Đã tạo bản sao lưu DB & uploads: ${res.filename} (${res.sizeBytes} bytes, ${res.copiedBills} biên lai, ${res.copiedCustomImages} ảnh SP)`);
  closeDb();
})().catch(err => {
  console.error("✗ Lỗi sao lưu:", err.message);
  process.exit(1);
});

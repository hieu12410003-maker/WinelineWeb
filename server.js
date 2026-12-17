require("dotenv").config();
const { initDb } = require("./src/db");
const { createApp } = require("./src/app");
const { startScheduledBackups } = require("./src/services/backup");

const PORT = process.env.PORT || 3000;

initDb().then(() => {
  const app = createApp();
  startScheduledBackups();
  app.listen(PORT, () => {
    console.log(`✓ Wineline Server đang chạy tại: http://localhost:${PORT}`);
  });
}).catch(err => {
  console.error("✗ Không thể khởi động máy chủ:", err);
  process.exit(1);
});

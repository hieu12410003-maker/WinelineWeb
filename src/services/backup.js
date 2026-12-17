const fs = require("fs");
const path = require("path");
const { getDbInfo, logAudit } = require("../db");

const DEFAULT_KEEP_BACKUPS = 14;

function copyDirFiles(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const name of fs.readdirSync(srcDir)) {
    if (name === ".gitkeep") continue;
    const src = path.join(srcDir, name);
    const stat = fs.statSync(src);
    if (stat.isFile()) {
      fs.copyFileSync(src, path.join(destDir, name));
      count++;
    }
  }
  return count;
}

function listBackups() {
  const { backupDir } = getDbInfo();
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter(name => /^wineline-.*\.db$/.test(name))
    .map(name => {
      const full = path.join(backupDir, name);
      const stat = fs.statSync(full);
      return {
        filename: name,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString()
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function pruneOldBackups(keep = DEFAULT_KEEP_BACKUPS) {
  const { backupDir } = getDbInfo();
  const list = listBackups();
  for (const old of list.slice(keep)) {
    try {
      fs.unlinkSync(path.join(backupDir, old.filename));
      const uploadDir = path.join(backupDir, old.filename.replace(/\.db$/, "_uploads"));
      if (fs.existsSync(uploadDir)) {
        fs.rmSync(uploadDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

async function createBackup({ actorId = "system", actorEmail = "system", ip = "local", includeUploads = true } = {}) {
  const info = getDbInfo();
  const rawDb = info.getRawDb();
  if (!rawDb) throw new Error("Cơ sở dữ liệu chưa được khởi tạo.");

  fs.mkdirSync(info.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `wineline-${stamp}.db`;
  const targetDbPath = path.join(info.backupDir, filename);

  if (info.driver === "node:sqlite" && typeof info.nodeSqliteBackup === "function") {
    await info.nodeSqliteBackup(rawDb, targetDbPath);
  } else {
    const tmpPath = `${targetDbPath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(rawDb.export()));
    fs.renameSync(tmpPath, targetDbPath);
  }

  let copiedBills = 0;
  let copiedCustomImages = 0;
  if (includeUploads) {
    const uploadsBase = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, "..", "..", "private_uploads"));
    const billsDir = path.join(uploadsBase, "bills");
    const customProdDir = path.join(uploadsBase, "products");
    const targetUploadsDir = path.join(info.backupDir, `wineline-${stamp}_uploads`);
    copiedBills = copyDirFiles(billsDir, path.join(targetUploadsDir, "bills"));
    copiedCustomImages = copyDirFiles(customProdDir, path.join(targetUploadsDir, "products"));
  }

  pruneOldBackups(DEFAULT_KEEP_BACKUPS);

  const stat = fs.statSync(targetDbPath);
  logAudit({
    actorId,
    actorEmail,
    action: "CREATE_BACKUP",
    target: filename,
    details: `size=${stat.size}B, bills=${copiedBills}, productImgs=${copiedCustomImages}`,
    ip
  });

  return {
    filename,
    path: targetDbPath,
    sizeBytes: stat.size,
    copiedBills,
    copiedCustomImages,
    createdAt: new Date().toISOString()
  };
}

let backupIntervalHandle = null;

function startScheduledBackups() {
  if (process.env.NODE_ENV === "test") return null;
  if (backupIntervalHandle) return backupIntervalHandle;
  const hours = Math.max(1, Number(process.env.BACKUP_INTERVAL_HOURS || 24));
  const ms = hours * 60 * 60 * 1000;
  backupIntervalHandle = setInterval(() => {
    createBackup({ actorId: "scheduler", actorEmail: "cron@wineline.local", ip: "127.0.0.1" }).catch(err => {
      console.error("[BACKUP] Lỗi sao lưu tự động:", err.message);
    });
  }, ms);
  if (typeof backupIntervalHandle.unref === "function") backupIntervalHandle.unref();
  return backupIntervalHandle;
}

module.exports = {
  createBackup,
  listBackups,
  startScheduledBackups
};

const fs = require("fs");
const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const { get, all, getDbInfo } = require("./db");
const { getJwtSecret, attachUser, csrfOriginCheck } = require("./middleware/auth");
const { CUSTOM_PRODUCT_IMAGES_DIR } = require("./middleware/upload");

const authRoutes = require("./routes/auth");
const catalogRoutes = require("./routes/catalog");
const orderRoutes = require("./routes/orders");
const membershipRoutes = require("./routes/memberships");
const supportRoutes = require("./routes/supports");
const adminRoutes = require("./routes/admin");
const fileRoutes = require("./routes/files");
const paymentRoutes = require("./routes/payments");
const voucherRoutes = require("./routes/vouchers");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

function escHtmlAttr(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getBaseUrl(req) {
  const configured = String(process.env.APP_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured && !configured.includes("localhost")) return configured;
  const host = req.get("x-forwarded-host") || req.get("host") || `localhost:${process.env.PORT || 3000}`;
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  return `${proto}://${host}`;
}

function createApp() {
  getJwtSecret();

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          "default-src": ["'self'"],
          "script-src": ["'self'"],
          "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          "font-src": ["'self'", "https://fonts.gstatic.com", "data:"],
          "img-src": ["'self'", "data:", "blob:", "https://img.vietqr.io"],
          "object-src": ["'none'"],
          "base-uri": ["'self'"],
          "frame-ancestors": ["'none'"]
        }
      }
    })
  );

  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(attachUser);

  const isTest = process.env.NODE_ENV === "test";
  const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: isTest ? 5000 : 300 });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: isTest ? 500 : 20,
    message: { error: "Quá nhiều yêu cầu đăng nhập từ IP này. Vui lòng thử lại sau 15 phút." }
  });

  app.get("/healthz", (_req, res) => {
    try {
      const check = get("SELECT 1 AS ok");
      const info = getDbInfo();
      res.json({
        ok: Boolean(check?.ok === 1),
        driver: info.driver,
        uptimeSec: Math.round(process.uptime())
      });
    } catch (err) {
      res.status(503).json({ ok: false, error: err.message });
    }
  });

  app.get("/robots.txt", (req, res) => {
    const base = getBaseUrl(req);
    res.type("text/plain").send(
      `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`
    );
  });

  app.get("/sitemap.xml", (req, res) => {
    const base = getBaseUrl(req);
    const products = all("SELECT id FROM products ORDER BY featured DESC, id ASC");
    const today = new Date().toISOString().slice(0, 10);
    const urls = [
      `  <url><loc>${escHtmlAttr(base)}/</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`,
      ...products.map(p =>
        `  <url><loc>${escHtmlAttr(base)}/product/${encodeURIComponent(p.id)}</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`
      )
    ];
    res.type("application/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`
    );
  });

  app.use("/api", apiLimiter);

  // Payment webhooks placed before csrfOriginCheck (authenticated by API keys / HMAC signatures)
  app.use("/api/payments", paymentRoutes);

  app.use("/api", csrfOriginCheck);
  app.use("/api/auth/login", loginLimiter);

  app.use("/api/auth", authRoutes);
  app.use("/api/vouchers", voucherRoutes);
  app.use("/api", catalogRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/memberships", membershipRoutes);
  app.use("/api/supports", supportRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/bills", fileRoutes);

  // Serve admin-uploaded product images stored in persistent uploads dir first
  app.get("/images/products/:filename", (req, res, next) => {
    const filename = path.basename(String(req.params.filename || ""));
    if (!filename || filename !== req.params.filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
      return next();
    }
    const customPath = path.join(CUSTOM_PRODUCT_IMAGES_DIR, filename);
    if (fs.existsSync(customPath)) {
      return res.sendFile(customPath);
    }
    next();
  });

  app.use(express.static(PUBLIC_DIR, { maxAge: "1d" }));

  // Dynamic SEO OpenGraph + JSON-LD Product/Offer for dedicated product URLs (/product/:id)
  app.get("/product/:id", (req, res) => {
    const indexPath = path.join(PUBLIC_DIR, "index.html");
    let html = fs.readFileSync(indexPath, "utf-8");

    const prod = get("SELECT * FROM products WHERE id = ?", [req.params.id]);
    if (!prod) {
      return res.status(404).send(html);
    }

    const variants = all("SELECT * FROM product_variants WHERE product_id = ? ORDER BY price ASC", [prod.id]);
    const prices = variants.map(v => v.price).filter(Number.isFinite);
    const lowPrice = prices.length ? Math.min(...prices) : 0;
    const highPrice = prices.length ? Math.max(...prices) : 0;
    const totalStock = variants.reduce((s, v) => s + (v.stock || 0), 0);

    const base = getBaseUrl(req);
    const pageUrl = `${base}/product/${encodeURIComponent(prod.id)}`;
    const imageUrl = `${base}/${String(prod.image || "images/products/w001.jpg").replace(/^\/+/, "")}`;
    const title = `${prod.name} — Wineline Fine Wine & Whisky`;
    const desc = `${prod.type} · ${prod.region} · ${prod.abv}% ABV. ${prod.story}`;

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "Product",
      name: prod.name,
      image: [imageUrl],
      description: prod.story,
      brand: { "@type": "Brand", name: prod.producer },
      sku: prod.id,
      url: pageUrl,
      offers: {
        "@type": "AggregateOffer",
        priceCurrency: "VND",
        lowPrice,
        highPrice,
        offerCount: variants.length || 1,
        availability: totalStock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock"
      },
      ...(prod.reviews > 0
        ? {
            aggregateRating: {
              "@type": "AggregateRating",
              ratingValue: Number(prod.rating).toFixed(1),
              reviewCount: prod.reviews
            }
          }
        : {})
    };

    const seoTags = `
  <title>${escHtmlAttr(title)}</title>
  <meta name="description" content="${escHtmlAttr(desc)}">
  <link rel="canonical" href="${escHtmlAttr(pageUrl)}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${escHtmlAttr(title)}">
  <meta property="og:description" content="${escHtmlAttr(desc)}">
  <meta property="og:image" content="${escHtmlAttr(imageUrl)}">
  <meta property="og:url" content="${escHtmlAttr(pageUrl)}">
  <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>`;

    html = html
      .replace(/<title>[\s\S]*?<\/title>/, "")
      .replace(/<meta name="description"[^>]*>/g, "")
      .replace(/<link rel="canonical"[^>]*>/g, "")
      .replace(/<meta property="og:[^>]*>/g, "")
      .replace("</head>", `${seoTags}\n</head>`);

    res.send(html);
  });

  app.use((err, _req, res, _next) => {
    if (err && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "Dung lượng tệp tải lên vượt quá giới hạn 5MB." });
    }
    res.status(400).json({ error: err.message || "Lỗi xử lý yêu cầu." });
  });

  return app;
}

module.exports = { createApp };

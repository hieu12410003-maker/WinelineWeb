(() => {
  "use strict";

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildRadarHtml(profile) {
    const p = {
      body: Number(profile?.body ?? 50),
      sweetness: Number(profile?.sweetness ?? 20),
      acidity: Number(profile?.acidity ?? 50),
      tannin: Number(profile?.tannin ?? 40)
    };
    const cx = 105;
    const cy = 105;
    const r = 64;
    const axes = [
      { key: "body", label: "Độ đậm", angle: -Math.PI / 2 },
      { key: "acidity", label: "Độ chua", angle: 0 },
      { key: "tannin", label: "Tannin", angle: Math.PI / 2 },
      { key: "sweetness", label: "Độ ngọt", angle: Math.PI }
    ];
    const pt = (val, ang) => {
      const dist = (Math.max(5, Math.min(100, val)) / 100) * r;
      return [+(cx + dist * Math.cos(ang)).toFixed(1), +(cy + dist * Math.sin(ang)).toFixed(1)];
    };
    const rings = [25, 50, 75, 100]
      .map(lv => `<polygon points="${axes.map(a => pt(lv, a.angle).join(",")).join(" ")}" fill="none" stroke="#e2d5d8" stroke-width="1"/>`)
      .join("");
    const spokes = axes
      .map(a => {
        const [x, y] = pt(100, a.angle);
        return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" stroke="#e2d5d8" stroke-width="1"/>`;
      })
      .join("");
    const dataPts = axes.map(a => pt(p[a.key], a.angle).join(",")).join(" ");
    const dots = axes
      .map(a => {
        const [x, y] = pt(p[a.key], a.angle);
        return `<circle cx="${x}" cy="${y}" r="3.5" fill="#6b182a"/>`;
      })
      .join("");
    const labels = axes
      .map(a => {
        const [x, y] = pt(132, a.angle);
        return `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" font-size="10.5" fill="#4a3338" font-weight="600">${a.label}</text>`;
      })
      .join("");

    return `
      <div class="radar-wrap">
        <svg class="radar-svg" viewBox="0 0 210 210" role="img" aria-label="Biểu đồ hồ sơ hương vị rượu">
          ${rings}${spokes}
          <polygon points="${dataPts}" fill="rgba(107,24,42,0.22)" stroke="#6b182a" stroke-width="2"/>
          ${dots}${labels}
        </svg>
        <div class="radar-legend">
          <div><strong>Biểu đồ hồ sơ hương vị (Radar)</strong></div>
          <div>• Độ đậm (Body): <strong>${p.body}/100</strong></div>
          <div>• Độ chua (Acidity): <strong>${p.acidity}/100</strong></div>
          <div>• Độ chát (Tannin): <strong>${p.tannin}/100</strong></div>
          <div>• Độ ngọt (Sweetness): <strong>${p.sweetness}/100</strong></div>
        </div>
      </div>`;
  }

  const QUIZ_STEPS = [
    {
      id: "occasion",
      q: "1. Bạn chọn rượu cho dịp nào?",
      opts: [
        { val: "gift", label: "Biếu tặng đối tác / Sếp (Ưu tiên hộp quà)" },
        { val: "dinner", label: "Bữa tối ấm cúng / Tiệc thịt đỏ" },
        { val: "chill", label: "Thư giãn nhẹ nhàng / Hải sản, khai vị" },
        { val: "collect", label: "Sưu tầm niên vụ hiếm / Whisky lâu năm" }
      ]
    },
    {
      id: "taste",
      q: "2. Khẩu vị bạn yêu thích nhất?",
      opts: [
        { val: "bold", label: "Đậm đà, cấu trúc mạnh, chát rõ (Body & Tannin cao)" },
        { val: "crisp", label: "Thanh mát, chua dịu, thơm trái cây (Acidity cao)" },
        { val: "sweet", label: "Dịu nhẹ, có vị ngọt tinh tế (Sweetness cao)" },
        { val: "spirits", label: "Mạnh mẽ, sâu lắng kiểu Whisky / Cognac" }
      ]
    },
    {
      id: "budget",
      q: "3. Ngân sách dự kiến cho mỗi chai?",
      opts: [
        { val: "under15", label: "Dưới 1.500.000₫" },
        { val: "mid", label: "1.500.000₫ – 3.500.000₫" },
        { val: "high", label: "Trên 3.500.000₫" },
        { val: "any", label: "Không giới hạn, ưu tiên đúng gu" }
      ]
    }
  ];

  function scoreProduct(p, ans) {
    let score = 50;
    const minPrice = Math.min(...(p.variants || []).map(v => v.price));
    const prof = p.profile || {};
    if (ans.occasion === "gift" && p.hasGiftBox) score += 20;
    if (ans.occasion === "dinner" && /đỏ/i.test(p.type)) score += 18;
    if (ans.occasion === "chill" && /trắng|sủi|hồng|champagne/i.test(p.type)) score += 20;
    if (ans.occasion === "collect" && (p.abv >= 35 || minPrice >= 2500000)) score += 18;

    if (ans.taste === "bold") score += Math.round(((prof.body || 0) + (prof.tannin || 0)) / 8);
    if (ans.taste === "crisp") score += Math.round(((prof.acidity || 0) + (100 - (prof.tannin || 0))) / 8);
    if (ans.taste === "sweet") score += Math.round((prof.sweetness || 0) / 3);
    if (ans.taste === "spirits" && p.abv >= 35) score += 28;

    if (ans.budget === "under15" && minPrice < 1500000) score += 15;
    if (ans.budget === "mid" && minPrice >= 1500000 && minPrice <= 3500000) score += 15;
    if (ans.budget === "high" && minPrice > 3500000) score += 15;
    return Math.min(99, score);
  }

  function renderQuiz({ panel, getProducts, onSelectProduct }) {
    if (!panel) return;
    const answers = { occasion: "dinner", taste: "bold", budget: "any" };

    const draw = () => {
      panel.innerHTML =
        QUIZ_STEPS.map(
          step => `
          <p style="font-weight:600;margin:8px 0 4px">${step.q}</p>
          <div class="quiz-options">
            ${step.opts
              .map(
                o =>
                  `<button type="button" class="quiz-opt ${answers[step.id] === o.val ? "active" : ""}" data-step="${step.id}" data-val="${o.val}">${o.label}</button>`
              )
              .join("")}
          </div>`
        ).join("") +
        `<button type="button" class="btn" id="quiz-submit-btn">Gợi ý 3 chai hợp gu nhất</button>
         <div id="quiz-results" style="margin-top:14px"></div>`;

      panel.querySelectorAll(".quiz-opt").forEach(btn => {
        btn.addEventListener("click", () => {
          answers[btn.dataset.step] = btn.dataset.val;
          draw();
        });
      });

      document.getElementById("quiz-submit-btn").addEventListener("click", () => {
        const products = getProducts() || [];
        const ranked = products
          .map(p => ({ p, match: scoreProduct(p, answers) }))
          .sort((a, b) => b.match - a.match)
          .slice(0, 3);
        const box = document.getElementById("quiz-results");
        box.innerHTML = ranked
          .map(({ p, match }) => {
            const minPrice = Math.min(...p.variants.map(v => v.price));
            return `
              <div class="quiz-rec">
                <img src="/${esc(p.image.replace(/^\/+/, ""))}" alt="${esc(p.name)}">
                <div style="flex:1">
                  <strong>${esc(p.name)}</strong> <span style="color:#6b182a;font-size:12px">(${match}% hợp gu)</span>
                  <div style="font-size:12px;color:#666">${esc(p.type)} · ${esc(p.country)} · Từ ${minPrice.toLocaleString("vi-VN")}₫</div>
                  <div style="font-size:11.5px;color:#888">Món ăn kèm: ${esc(p.pairing)}</div>
                </div>
                <button type="button" class="btn sm outline quiz-open-prod" data-id="${esc(p.id)}">Xem chai</button>
              </div>`;
          })
          .join("");
        box.querySelectorAll(".quiz-open-prod").forEach(b => {
          b.addEventListener("click", () => onSelectProduct(b.dataset.id));
        });
      });
    };
    draw();
  }

  function renderComparePanel({ panel, products, compareIds }) {
    if (!panel) return;
    const selected = compareIds.map(id => products.find(p => p.id === id)).filter(Boolean);
    if (!selected.length) {
      panel.innerHTML = `<p style="color:var(--muted);font-size:13px;">Chưa có chai rượu nào được chọn để so sánh. Bấm nút <strong>So sánh</strong> trên thẻ sản phẩm để thêm tối đa 3 chai.</p>`;
      return;
    }

    const minPrice = p => Math.min(...(p.variants || []).map(v => v.price));
    panel.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">
        <span style="font-size:12.5px;color:var(--muted)">Đang so sánh <strong>${selected.length}</strong> / 3 chai</span>
        <button type="button" class="btn sm danger-outline" id="clear-compare-btn">Xóa danh sách so sánh</button>
      </div>
      <div style="overflow-x:auto">
        <table class="compare-table">
          <thead>
            <tr>
              <th>Tiêu chí</th>
              ${selected
                .map(
                  p => `<td>
                    <div style="display:flex;justify-content:space-between;gap:6px;align-items:flex-start">
                      <strong>${esc(p.name)}</strong>
                      <button type="button" class="clear-btn" data-remove-compare="${esc(p.id)}">Bỏ</button>
                    </div>
                  </td>`
                )
                .join("")}
            </tr>
          </thead>
          <tbody>
            <tr><th>Ảnh</th>${selected.map(p => `<td><img src="/${esc(p.image.replace(/^\/+/, ""))}" alt="${esc(p.name)}" style="height:90px;object-fit:contain"></td>`).join("")}</tr>
            <tr><th>Loại &amp; Xuất xứ</th>${selected.map(p => `<td>${esc(p.type)} · ${esc(p.region)}</td>`).join("")}</tr>
            <tr><th>Giống nho / NL</th>${selected.map(p => `<td>${esc(p.grape)}</td>`).join("")}</tr>
            <tr><th>Nồng độ &amp; Dung tích</th>${selected.map(p => `<td>${p.abv}% ABV · ${p.size}ml</td>`).join("")}</tr>
            <tr><th>Giá từ</th>${selected.map(p => `<td><strong style="color:var(--wine)">${minPrice(p).toLocaleString("vi-VN")}₫</strong></td>`).join("")}</tr>
            <tr><th>Đánh giá</th>${selected.map(p => `<td>★ ${Number(p.rating).toFixed(1)}/5 (${p.reviews})</td>`).join("")}</tr>
            <tr><th>Hồ sơ vị</th>${selected.map(p => `<td>Đậm: ${p.profile.body} · Chua: ${p.profile.acidity}<br>Chát: ${p.profile.tannin} · Ngọt: ${p.profile.sweetness}</td>`).join("")}</tr>
            <tr><th>Nhiệt độ &amp; Ghép món</th>${selected.map(p => `<td>${esc(p.temperature)}<br><small>${esc(p.pairing)}</small></td>`).join("")}</tr>
            <tr><th>Chọn mua</th>${selected.map(p => `<td><button type="button" class="btn sm" data-compare-view="${esc(p.id)}">Chọn niên vụ</button></td>`).join("")}</tr>
          </tbody>
        </table>
      </div>`;
  }

  window.WinelineSommelier = {
    buildRadarHtml,
    renderQuiz,
    renderComparePanel
  };
})();

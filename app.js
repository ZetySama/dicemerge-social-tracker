(() => {
  const TR_OFFSET_MS = 3 * 3600 * 1000;
  const MONTHS_TR = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];

  let plan = null;
  let live = null;
  let selectedDay = null;
  let activeTab = "youtube";
  let activeView = "tracker"; // "tracker" | "stats"
  let statsSort = "views";    // "views" | "day"
  let lastEtag = null;
  let pollTimer = null;
  let deferredInstall = null;

  const $ = (id) => document.getElementById(id);

  function nowTRDate() {
    const utcMs = Date.now() + new Date().getTimezoneOffset() * 60000;
    return new Date(utcMs + TR_OFFSET_MS);
  }

  function todayTRIso() {
    const d = nowTRDate();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function formatShortDate(iso) {
    const [, m, d] = iso.split("-").map(Number);
    return `${d} ${MONTHS_TR[m - 1]}`;
  }

  function formatDuration(sec) {
    const s = Math.round(sec || 0);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function formatTimeHM(iso) {
    if (!iso) return "";
    const m = String(iso).match(/T(\d{2}:\d{2})/);
    return m ? m[1] : "";
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString("tr-TR");
  }

  function fmtCompact(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(".", ",")}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1).replace(".", ",")}B`;
    return v.toLocaleString("tr-TR");
  }

  function timeAgoTR(iso) {
    if (!iso) return "bilinmiyor";
    const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (diffSec < 60) return `${diffSec} sn önce`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} dk önce`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} sa önce`;
    return `${Math.floor(diffSec / 86400)} gün önce`;
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2000);
  }

  function thumbUrl(rel) {
    if (!rel) return "";
    const v = (plan && plan.generated_at) ? encodeURIComponent(plan.generated_at) : "1";
    return `${rel}?v=${v}`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  }

  function getDayMetrics(dayNum) {
    return (live && live.metrics && live.metrics.days && live.metrics.days[String(dayNum)]) || null;
  }

  function getDayStatusMap(dayObj) {
    const n = String(dayObj.day);
    const stDay = (live && live.state && live.state[n]) || {};
    const ar = live && live.active_run;
    const isActiveRunDay = ar && Number(ar.day) === dayObj.day && ar.platforms && Object.keys(ar.platforms).length > 0;
    const map = {};

    for (const p of dayObj.platforms) {
      const doneRec = stDay[p];
      const liveRec = isActiveRunDay ? ar.platforms[p] : null;

      if (doneRec && (doneRec.ok || doneRec.id)) {
        map[p] = {
          status: "done",
          progress: 100,
          step: doneRec.manual ? "Manuel paylaşıldı" : `Paylaşıldı${doneRec.at ? " · " + formatTimeHM(doneRec.at) : ""}`,
          url: doneRec.url || (doneRec.id ? `https://youtube.com/shorts/${doneRec.id}` : null),
          id: doneRec.id || null,
          pinned: Boolean(doneRec.pinned || (liveRec && liveRec.pinned)),
          related: Boolean(doneRec.related || (liveRec && liveRec.related)),
          error: null,
          at: doneRec.at || null
        };
      } else if (liveRec && liveRec.status && liveRec.status !== "skipped") {
        map[p] = {
          status: liveRec.status,
          progress: liveRec.progress ?? (liveRec.status === "done" ? 100 : 0),
          step: liveRec.step || "Hazırlanıyor...",
          url: liveRec.url || null,
          id: liveRec.id || null,
          pinned: Boolean(liveRec.pinned),
          related: Boolean(liveRec.related),
          error: liveRec.error || null,
          at: liveRec.at || null
        };
      } else {
        const sched = (plan && plan.schedule_time_tr) || "20:30";
        map[p] = {
          status: "pending",
          progress: 0,
          step: `${formatShortDate(dayObj.date)} · ${sched} TR bekleniyor`,
          url: null,
          id: null,
          pinned: false,
          related: false,
          error: null,
          at: null
        };
      }
    }
    return map;
  }

  function summarizeDay(dayObj) {
    const map = getDayStatusMap(dayObj);
    const vals = Object.values(map);
    const done = vals.filter((v) => v.status === "done").length;
    const running = vals.some((v) => v.status === "running");
    const failed = vals.some((v) => v.status === "failed");
    const total = vals.length;
    let overall = "pending";
    if (running) overall = "running";
    else if (done === total && total > 0) overall = "done";
    else if (failed) overall = "error";
    else if (done > 0) overall = "partial";
    return { map, done, total, running, failed, overall };
  }

  function renderMetricPills(elId, mObj) {
    const el = $(elId);
    if (!mObj) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    el.classList.remove("hidden");
    el.innerHTML = `
      <span class="metric-pill">👁 ${fmtNum(mObj.views)}</span>
      <span class="metric-pill soft">♥ ${fmtNum(mObj.likes)}</span>
      <span class="metric-pill soft">💬 ${fmtNum(mObj.comments)}</span>
    `;
  }

  function setView(viewName) {
    activeView = viewName;
    $("view-tracker").classList.toggle("hidden", viewName !== "tracker");
    $("view-stats").classList.toggle("hidden", viewName !== "stats");
    document.querySelectorAll(".main-nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    if (viewName === "stats") renderStatsView();
  }

  function renderHeaderStatus() {
    const badge = $("pcBadge");
    const txt = $("pcBadgeText");
    const ar = live && live.active_run;
    badge.className = "pc-badge";

    if (ar && ar.status === "running") {
      badge.classList.add("running");
      txt.textContent = "Paylaşılıyor";
    } else if (live && live.pc_heartbeat_at) {
      const diffMin = (Date.now() - Date.parse(live.pc_heartbeat_at)) / 60000;
      if (diffMin <= 20) {
        badge.classList.add("online");
        txt.textContent = "PC Aktif";
      } else {
        txt.textContent = `Son: ${timeAgoTR(live.pc_heartbeat_at)}`;
      }
    } else {
      txt.textContent = "Çevrimdışı";
    }

    // Total views badge on "İzlenmeler" nav button
    const totViews = live && live.metrics && live.metrics.totals && live.metrics.totals.views;
    const nvb = $("navViewsBadge");
    if (totViews > 0) {
      nvb.textContent = fmtCompact(totViews);
      nvb.classList.remove("hidden");
    } else {
      nvb.classList.add("hidden");
    }

    // Live banner
    const lb = $("liveBanner");
    if (ar && ar.status === "running") {
      lb.classList.remove("hidden");
      $("liveBannerTitle").textContent = `Gün ${ar.day} Canlı Paylaşılıyor`;
      $("liveBannerStep").textContent = ar.message || "İşlem sürüyor...";
      const curP = ar.current_platform && ar.platforms && ar.platforms[ar.current_platform];
      $("liveBannerPct").textContent = `%${curP ? curP.progress : 0}`;
    } else {
      lb.classList.add("hidden");
    }

    $("lastSyncText").textContent = live && live.updated_at
      ? `Güncelleme: ${timeAgoTR(live.updated_at)}`
      : "Önbellek verisi";
  }

  function renderDayStrip() {
    const strip = $("dayStrip");
    const todayIso = todayTRIso();
    let completedDays = 0;
    let completedItems = 0;
    let totalItems = 0;

    strip.innerHTML = "";
    for (const d of plan.days) {
      const sum = summarizeDay(d);
      if (sum.overall === "done") completedDays++;
      completedItems += sum.done;
      totalItems += sum.total;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "day-chip";
      if (sum.overall === "done") btn.classList.add("done");
      if (sum.overall === "error" || sum.overall === "partial") btn.classList.add("partial");
      if (d.date === todayIso) btn.classList.add("today");
      if (d.day === selectedDay) btn.classList.add("active");
      btn.innerHTML = `
        <span class="d-num">G${d.day}</span>
        <span class="d-date">${formatShortDate(d.date)}</span>
        <span class="d-dot"></span>
      `;
      btn.addEventListener("click", () => {
        selectedDay = d.day;
        renderAll();
      });
      strip.appendChild(btn);
    }

    $("overallSummary").textContent = `${completedDays} / ${plan.days.length} gün tamamlandı · ${completedItems}/${totalItems} gönderi`;
    const pct = totalItems ? Math.round((completedItems / totalItems) * 100) : 0;
    $("campaignPct").textContent = `%${pct}`;
    $("campaignBar").style.width = `${pct}%`;

    const todayEntry = plan.days.find((x) => x.date === todayIso);
    const goBtn = $("goTodayBtn");
    if (todayEntry && selectedDay !== todayEntry.day) {
      goBtn.classList.remove("hidden");
      goBtn.onclick = () => {
        selectedDay = todayEntry.day;
        renderAll();
      };
    } else {
      goBtn.classList.add("hidden");
    }
  }

  function renderHeroAndPlatforms() {
    const d = plan.days.find((x) => x.day === selectedDay) || plan.days[0];
    const sum = summarizeDay(d);
    const dm = getDayMetrics(d.day);
    const todayIso = todayTRIso();
    const isToday = d.date === todayIso;

    $("heroDayPill").textContent = `${isToday ? "BUGÜN · " : ""}GÜN ${d.day} · ${formatShortDate(d.date).toUpperCase()}`;

    const sb = $("heroStatusBadge");
    sb.className = "status-badge";
    if (sum.overall === "done") { sb.classList.add("done"); sb.textContent = "TAMAMLANDI"; }
    else if (sum.overall === "running") { sb.classList.add("running"); sb.textContent = "PAYLAŞILIYOR"; }
    else if (sum.overall === "error") { sb.classList.add("error"); sb.textContent = "HATA VAR"; }
    else if (sum.overall === "partial") { sb.classList.add("running"); sb.textContent = "KISMİ"; }
    else { sb.classList.add("pending"); sb.textContent = "BEKLİYOR"; }

    $("heroThumb").src = thumbUrl(d.video_thumb);
    $("heroDuration").textContent = formatDuration(d.duration_sec);
    $("heroSize").textContent = `${d.size_mb || 0} MB`;
    $("heroTitle").textContent = (d.youtube && d.youtube.title) || d.video_name || `Gün ${d.day}`;
    $("heroFile").textContent = d.video_name || "";

    if (dm && dm.total_views > 0) {
      $("dayRatio").textContent = fmtCompact(dm.total_views);
      $("dayRatioSub").textContent = `izlenme · ${sum.done}/${sum.total}`;
    } else {
      $("dayRatio").textContent = `${sum.done}/${sum.total}`;
      $("dayRatioSub").textContent = "tamamlandı";
    }

    $("thumbCard").onclick = () => openLightbox(
      thumbUrl(d.video_thumb),
      `Gün ${d.day} (${formatShortDate(d.date)}) · ${d.video_name}\n${(d.youtube && d.youtube.title) || ""}`
    );

    // 1. Instagram row
    const igKeys = ["reel", "story", "feed"].filter((k) => sum.map[k]);
    const igRecs = igKeys.map((k) => ({ key: k, ...sum.map[k] }));
    const igPct = igRecs.length ? Math.round(igRecs.reduce((acc, r) => acc + r.progress, 0) / igRecs.length) : 0;
    const igDoneCount = igRecs.filter((r) => r.status === "done").length;
    const igRunning = igRecs.find((r) => r.status === "running");
    const igFailed = igRecs.find((r) => r.status === "failed");

    const igState = $("ig-state");
    const igBar = $("ig-bar");
    igBar.className = "progress-fill ig-fill";
    igState.className = "plat-state";
    igBar.style.width = `${igPct}%`;

    if (igRunning) {
      igState.classList.add("running");
      igState.textContent = `%${igPct} · Paylaşılıyor`;
      igBar.classList.add("is-running");
      $("ig-sub").textContent = `${igRunning.key.toUpperCase()}: ${igRunning.step}`;
    } else if (igFailed) {
      igState.classList.add("failed");
      igState.textContent = "Hata";
      igBar.classList.add("is-failed");
      $("ig-sub").textContent = `${igDoneCount}/${igRecs.length} tamamlandı · ${igFailed.key} başarısız`;
    } else if (igDoneCount === igRecs.length && igRecs.length > 0) {
      igState.classList.add("done");
      igState.textContent = "Paylaşıldı ✓";
      igBar.classList.add("is-done");
      const lastAt = igRecs.map((r) => formatTimeHM(r.at)).filter(Boolean).pop();
      $("ig-sub").textContent = `${igRecs.length}/${igRecs.length} tamamlandı${lastAt ? " · " + lastAt : ""}`;
    } else {
      igState.textContent = igDoneCount > 0 ? `${igDoneCount}/${igRecs.length}` : "Bekliyor";
      $("ig-sub").textContent = igRecs[0] ? igRecs[0].step : "Plan yok";
    }

    renderMetricPills("ig-metrics", dm && dm.instagram);

    const igLabels = {
      reel: "Reels",
      story: "Story",
      feed: (d.instagram_feed && d.instagram_feed.is_carousel) ? `Carousel (${d.instagram_feed.thumbs.length})` : "Feed Post"
    };
    const igChipsHtml = igRecs.map((r) => {
      const cls = r.status === "done" ? "ok" : r.status === "running" ? "run" : r.status === "failed" ? "err" : "";
      const icon = r.status === "done" ? "✓" : r.status === "running" ? "●" : r.status === "failed" ? "!" : "○";
      return `<span class="chip ${cls}">${icon} ${igLabels[r.key]}</span>`;
    });
    const igUrl = (dm && dm.instagram && dm.instagram.url) || (sum.map.reel && sum.map.reel.url);
    if (igUrl) {
      igChipsHtml.push(`<a class="chip link" href="${igUrl}" target="_blank" rel="noopener">Reels'i Aç ↗</a>`);
    }
    $("ig-chips").innerHTML = igChipsHtml.join("");

    const igErr = $("ig-error");
    if (igFailed && igFailed.error) {
      igErr.textContent = `${igLabels[igFailed.key]}: ${igFailed.error}`;
      igErr.classList.remove("hidden");
    } else {
      igErr.classList.add("hidden");
    }

    // 2. TikTok row
    renderSimplePlatform("tt", sum.map.tiktok, "tt-fill");
    renderMetricPills("tt-metrics", dm && dm.tiktok);

    // 3. YouTube Shorts row
    const yt = sum.map.youtube;
    renderSimplePlatform("yt", yt, "yt-fill");
    renderMetricPills("yt-metrics", dm && dm.youtube);
    const ytChips = [];
    if (yt) {
      ytChips.push(`<span class="chip ${yt.status === "done" ? "ok" : yt.status === "running" ? "run" : yt.status === "failed" ? "err" : ""}">${yt.status === "done" ? "✓" : "○"} Short</span>`);
      ytChips.push(`<span class="chip ${yt.pinned ? "ok" : ""}">${yt.pinned ? "✓" : "○"} Sabit Yorum</span>`);
      ytChips.push(`<span class="chip ${yt.related ? "ok" : ""}">${yt.related ? "✓" : "○"} İlgili Video</span>`);
      if (yt.url) {
        ytChips.push(`<a class="chip link" href="${yt.url}" target="_blank" rel="noopener">YouTube'da Aç ↗</a>`);
      }
    }
    $("yt-chips").innerHTML = ytChips.join("");

    updateCountdown();
    renderContentTab(d);
  }

  function renderSimplePlatform(prefix, rec, baseFill) {
    const stateEl = $(`${prefix}-state`);
    const barEl = $(`${prefix}-bar`);
    const subEl = $(`${prefix}-sub`);
    const errEl = $(`${prefix}-error`);
    barEl.className = `progress-fill ${baseFill}`;
    stateEl.className = "plat-state";

    if (!rec) {
      stateEl.textContent = "Yok";
      barEl.style.width = "0%";
      subEl.textContent = "Bu gün için plan yok";
      errEl.classList.add("hidden");
      return;
    }

    barEl.style.width = `${rec.progress}%`;
    if (rec.status === "done") {
      stateEl.classList.add("done");
      stateEl.textContent = "Paylaşıldı ✓";
      barEl.classList.add("is-done");
    } else if (rec.status === "running") {
      stateEl.classList.add("running");
      stateEl.textContent = `%${rec.progress}`;
      barEl.classList.add("is-running");
    } else if (rec.status === "failed") {
      stateEl.classList.add("failed");
      stateEl.textContent = "Hata !";
      barEl.classList.add("is-failed");
    } else {
      stateEl.textContent = "Bekliyor";
    }
    subEl.textContent = rec.step || "";

    if (rec.error) {
      errEl.textContent = rec.error;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }

  function updateCountdown() {
    if (!plan) return;
    const d = plan.days.find((x) => x.day === selectedDay) || plan.days[0];
    const sum = summarizeDay(d);
    const dm = getDayMetrics(d.day);
    const box = $("countdownBox");
    const label = $("countdownLabel");
    const val = $("countdownValue");
    box.className = "countdown-box";

    if (sum.overall === "running") {
      box.classList.add("running");
      label.textContent = "CANLI YAYINLANIYOR";
      val.textContent = (live && live.active_run && live.active_run.message) || "Paylaşım sürüyor...";
      return;
    }
    if (sum.overall === "done") {
      box.classList.add("done");
      if (dm) {
        label.textContent = `GÜN ${d.day} · TOPLAM ETKİLEŞİM`;
        val.textContent = `♥ ${fmtNum(dm.total_likes)} · 💬 ${fmtNum(dm.total_comments)} ✓`;
      } else {
        label.textContent = `GÜN ${d.day} (${formatShortDate(d.date).toUpperCase()})`;
        val.textContent = "Tümü Paylaşıldı ✓";
      }
      return;
    }
    if (sum.overall === "error") {
      box.classList.add("error");
      label.textContent = "DİKKAT · HATA OLUŞTU";
      val.textContent = "Bazı platformlar başarısız";
      return;
    }

    const sched = (plan.schedule_time_tr || "20:30").split(":").map(Number);
    const [y, m, day] = d.date.split("-").map(Number);
    const targetUtc = Date.UTC(y, m - 1, day, sched[0] - 3, sched[1], 0);
    const diffMs = targetUtc - Date.now();
    label.textContent = `PAYLAŞIMA KALAN SÜRE · ${formatShortDate(d.date).toUpperCase()} ${plan.schedule_time_tr || "20:30"} TR`;

    if (diffMs <= 0) {
      val.textContent = "Zamanı Geldi";
      return;
    }
    const totalSec = Math.floor(diffMs / 1000);
    const days = Math.floor(totalSec / 86400);
    const hrs = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const hh = String(hrs).padStart(2, "0");
    const mm = String(mins).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    val.textContent = days > 0 ? `${days}g ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
  }

  function renderStatsView() {
    const m = live && live.metrics;
    if (!m || !m.totals) {
      $("statTotalViews").textContent = "—";
      $("leaderboardList").innerHTML = `<div class="empty-note">Henüz istatistik çekilmedi. PC'den otomatik senkron bekleniyor.</div>`;
      return;
    }
    const tot = m.totals;
    $("statTotalViews").textContent = fmtNum(tot.views);
    $("statTotalLikes").textContent = fmtNum(tot.likes);
    $("statTotalComments").textContent = fmtNum(tot.comments);
    const eng = tot.views > 0 ? (((tot.likes + tot.comments) / tot.views) * 100).toFixed(1).replace(".", ",") : "0";
    $("statEngRate").textContent = `%${eng}`;
    $("statUpdatedAt").textContent = m.updated_at ? `Son ölçüm: ${timeAgoTR(m.updated_at)}` : "Son ölçüm";

    const igFol = m.account && m.account.instagram_followers;
    const fp = $("statFollowersPill");
    if (igFol != null) {
      fp.textContent = `IG · ${fmtNum(igFol)} takipçi`;
      fp.classList.remove("hidden");
    } else {
      fp.classList.add("hidden");
    }

    // Platform breakdown
    const bp = tot.by_platform || {};
    const ytV = (bp.youtube && bp.youtube.views) || 0;
    const igV = (bp.instagram && bp.instagram.views) || 0;
    const ttV = (bp.tiktok && bp.tiktok.views) || 0;
    const sumV = Math.max(1, ytV + igV + ttV);
    const ytPct = Math.round((ytV / sumV) * 100);
    const igPct = Math.round((igV / sumV) * 100);
    const ttPct = Math.max(0, 100 - ytPct - igPct);

    $("sb-yt").style.width = `${ytPct}%`;
    $("sb-ig").style.width = `${igPct}%`;
    $("sb-tt").style.width = `${ttPct}%`;

    const rows = [
      { name: "YouTube Shorts", color: "#ff3d54", pct: ytPct, data: bp.youtube || {} },
      { name: "Instagram Reels", color: "#dd2a7b", pct: igPct, data: bp.instagram || {} },
      { name: "TikTok", color: "#25f4ee", pct: ttPct, data: bp.tiktok || {} },
    ];
    $("platformBreakdown").innerHTML = rows.map((r) => `
      <div class="pb-row">
        <div class="pb-left">
          <span class="pb-dot" style="background:${r.color}"></span>
          <div>
            <div class="pb-name">${r.name}</div>
            <div class="pb-pct">Pay: %${r.pct}</div>
          </div>
        </div>
        <div class="pb-right">
          <span class="pb-views">👁 ${fmtNum(r.data.views)}</span>
          <span class="pb-eng">♥ ${fmtNum(r.data.likes)} · 💬 ${fmtNum(r.data.comments)}</span>
        </div>
      </div>
    `).join("");

    // Leaderboard of posted days
    const items = [];
    for (const d of plan.days) {
      const dm = getDayMetrics(d.day);
      if (!dm) continue;
      items.push({ dayObj: d, dm });
    }
    if (!items.length) {
      $("leaderboardList").innerHTML = `<div class="empty-note">Henüz paylaşılan video metrikleri yok.</div>`;
      return;
    }

    const maxViews = Math.max(1, ...items.map((x) => x.dm.total_views || 0));
    const bestDayNum = items.slice().sort((a, b) => (b.dm.total_views || 0) - (a.dm.total_views || 0))[0].dayObj.day;

    if (statsSort === "views") {
      items.sort((a, b) => (b.dm.total_views || 0) - (a.dm.total_views || 0));
    } else {
      items.sort((a, b) => b.dayObj.day - a.dayObj.day);
    }

    const list = $("leaderboardList");
    list.innerHTML = "";
    items.forEach(({ dayObj, dm }, idx) => {
      const isBest = dayObj.day === bestDayNum;
      const pct = Math.max(4, Math.round(((dm.total_views || 0) / maxViews) * 100));
      const card = document.createElement("button");
      card.type = "button";
      card.className = `lb-card${isBest ? " top1" : ""}`;
      card.innerHTML = `
        <div class="lb-thumb-wrap">
          <img src="${thumbUrl(dayObj.video_thumb)}" alt="Gün ${dayObj.day}" />
          <span class="lb-rank">${statsSort === "views" ? (idx === 0 ? "🏆 #1" : `#${idx + 1}`) : `G${dayObj.day}`}</span>
        </div>
        <div class="lb-body">
          <div class="lb-top">
            <span class="lb-day">GÜN ${dayObj.day} · ${formatShortDate(dayObj.date).toUpperCase()}${isBest ? " · EN İYİ" : ""}</span>
            <span class="lb-total">👁 ${fmtNum(dm.total_views)}</span>
          </div>
          <div class="lb-title">${escapeHtml((dayObj.youtube && dayObj.youtube.title) || dayObj.video_name || "")}</div>
          <div class="lb-bar-track"><div class="lb-bar-fill" style="width:${pct}%"></div></div>
          <div class="lb-plats">
            ${dm.youtube ? `<span class="lb-chip yt">YT ${fmtNum(dm.youtube.views)}</span>` : ""}
            ${dm.instagram ? `<span class="lb-chip ig">IG ${fmtNum(dm.instagram.views)}</span>` : ""}
            ${dm.tiktok ? `<span class="lb-chip tt">TT ${fmtNum(dm.tiktok.views)}</span>` : ""}
            <span class="lb-chip">♥ ${fmtNum(dm.total_likes)} · 💬 ${fmtNum(dm.total_comments)}</span>
          </div>
        </div>
      `;
      card.addEventListener("click", () => {
        selectedDay = dayObj.day;
        setView("tracker");
        renderAll();
      });
      list.appendChild(card);
    });
  }

  function makeCopyBlock(label, text) {
    const wrap = document.createElement("div");
    wrap.className = "copy-block";
    wrap.innerHTML = `
      <div class="copy-head">
        <span class="copy-label">${label}</span>
        <button class="copy-btn" type="button">Kopyala</button>
      </div>
      <div class="copy-text"></div>
    `;
    wrap.querySelector(".copy-text").textContent = text || "—";
    wrap.querySelector(".copy-btn").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text || "");
        showToast(`${label} kopyalandı ✓`);
      } catch {
        showToast("Kopyalanamadı");
      }
    });
    return wrap;
  }

  function renderContentTab(d) {
    $("dayHeaderNote").textContent = d.instagram_story
      ? "+ Story"
      : d.instagram_feed
        ? (d.instagram_feed.is_carousel ? "+ Carousel" : "+ Feed")
        : "";

    const extraBtn = $("extraTabBtn");
    if (d.instagram_story && d.instagram_feed) extraBtn.textContent = "Story + Feed";
    else if (d.instagram_story) extraBtn.textContent = "IG Story";
    else if (d.instagram_feed) extraBtn.textContent = d.instagram_feed.is_carousel ? "Carousel" : "IG Feed";
    else extraBtn.textContent = "Ekstra";

    document.querySelectorAll(".seg-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === activeTab);
    });

    const box = $("tabContent");
    box.innerHTML = "";

    if (activeTab === "youtube" && d.youtube) {
      box.appendChild(makeCopyBlock("Başlık", d.youtube.title));
      box.appendChild(makeCopyBlock("Açıklama", d.youtube.description));
      if (d.youtube.pinned_comment) box.appendChild(makeCopyBlock("Sabit Yorum", d.youtube.pinned_comment));
    } else if (activeTab === "tiktok" && d.tiktok) {
      box.appendChild(makeCopyBlock("TikTok Açıklama", d.tiktok.caption));
    } else if (activeTab === "reel" && d.instagram_reel) {
      box.appendChild(makeCopyBlock("Instagram Reels Açıklama", d.instagram_reel.caption));
    } else if (activeTab === "extra") {
      if (!d.instagram_story && !d.instagram_feed) {
        box.innerHTML = `<div class="empty-note">Bu gün ekstra Story veya Feed paylaşımı yok.</div>`;
        return;
      }
      if (d.instagram_story) {
        const s = d.instagram_story;
        const grid = document.createElement("div");
        grid.className = "asset-grid";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "asset-thumb-btn story-ratio";
        btn.innerHTML = `<img src="${s.thumb}" alt="Instagram Story" /><span class="asset-thumb-cap">Instagram Story</span>`;
        btn.onclick = () => openLightbox(s.thumb, `Instagram Story · ${s.image_name}\nMetin: ${s.text}`);
        grid.appendChild(btn);
        box.appendChild(grid);
        box.appendChild(makeCopyBlock("Story Metni", s.text));
      }
      if (d.instagram_feed) {
        const f = d.instagram_feed;
        const grid = document.createElement("div");
        grid.className = "asset-grid";
        f.thumbs.forEach((src, i) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "asset-thumb-btn";
          const cap = f.is_carousel ? `Kart ${i + 1}/${f.thumbs.length}` : "Feed Görseli";
          btn.innerHTML = `<img src="${src}" alt="${cap}" /><span class="asset-thumb-cap">${cap}</span>`;
          btn.onclick = () => openLightbox(src, `${cap} · ${f.image_names[i] || ""}`);
          grid.appendChild(btn);
        });
        box.appendChild(grid);
        box.appendChild(makeCopyBlock(f.is_carousel ? "Carousel Açıklaması" : "Feed Açıklaması", f.caption));
      }
    }
  }

  function renderLogs() {
    const list = $("logList");
    const logs = (live && Array.isArray(live.logs) && live.logs.slice().reverse()) || [];
    if (!logs.length) {
      list.innerHTML = `<div class="empty-note">Henüz canlı işlem kaydı yok.</div>`;
      return;
    }
    list.innerHTML = logs.slice(0, 20).map((item) => `
      <div class="log-item ${item.level || "info"}">
        <span class="log-time">${item.at || ""}</span>
        <span>${escapeHtml(item.text || "")}</span>
      </div>
    `).join("");
  }

  function openLightbox(src, caption) {
    if (!src) return;
    $("lightboxImg").src = src;
    $("lightboxCaption").textContent = caption || "";
    $("lightbox").classList.remove("hidden");
  }

  function closeLightbox() {
    $("lightbox").classList.add("hidden");
  }

  function renderAll() {
    if (!plan) return;
    renderHeaderStatus();
    renderDayStrip();
    renderHeroAndPlatforms();
    renderLogs();
    if (activeView === "stats") renderStatsView();
  }

  async function fetchPlan() {
    try {
      const resp = await fetch(`data/plan.json?v=${Date.now()}`, { cache: "no-store" });
      if (resp.ok) {
        plan = await resp.json();
        return true;
      }
    } catch {}
    return false;
  }

  async function fetchLive(manual = false) {
    if (manual) {
      await fetchPlan();
    }
    if (!plan || !plan.gist_id) return;
    const btn = $("refreshBtn");
    if (manual) btn.classList.add("spinning");
    try {
      const headers = { Accept: "application/vnd.github+json" };
      if (lastEtag && !manual) headers["If-None-Match"] = lastEtag;
      const resp = await fetch(`https://api.github.com/gists/${plan.gist_id}`, { headers, cache: "no-store" });
      if (resp.status === 304) {
        renderAll();
      } else if (resp.ok) {
        lastEtag = resp.headers.get("ETag") || lastEtag;
        const data = await resp.json();
        const content = data.files && data.files["live.json"] && data.files["live.json"].content;
        if (content) {
          live = JSON.parse(content);
          renderAll();
        }
        if (manual) showToast("Plan, durum & izlenmeler güncellendi ✓");
      }
    } catch {
      if (manual) showToast("Bağlantı hatası");
    } finally {
      if (manual) btn.classList.remove("spinning");
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    clearTimeout(pollTimer);
    const isRunning = live && live.active_run && live.active_run.status === "running";
    const intervalMs = isRunning ? 4000 : 25000;
    $("pollInfo").textContent = isRunning ? "Canlı akış · 4 sn" : "Otomatik yenileme · 25 sn";
    pollTimer = setTimeout(() => {
      if (!document.hidden) fetchLive(false);
      else scheduleNextPoll();
    }, intervalMs);
  }

  async function boot() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstall = e;
      $("installBanner").classList.remove("hidden");
    });

    $("installBtn").addEventListener("click", async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      const choice = await deferredInstall.userChoice;
      if (choice.outcome === "accepted") $("installBanner").classList.add("hidden");
      deferredInstall = null;
    });

    document.querySelectorAll(".main-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => setView(btn.dataset.view));
    });

    $("sortViewsBtn").addEventListener("click", () => {
      statsSort = "views";
      $("sortViewsBtn").classList.add("active");
      $("sortDayBtn").classList.remove("active");
      renderStatsView();
    });
    $("sortDayBtn").addEventListener("click", () => {
      statsSort = "day";
      $("sortDayBtn").classList.add("active");
      $("sortViewsBtn").classList.remove("active");
      renderStatsView();
    });

    $("refreshBtn").addEventListener("click", () => fetchLive(true));
    $("lightboxClose").addEventListener("click", closeLightbox);
    document.querySelector(".lightbox-backdrop").addEventListener("click", closeLightbox);

    document.querySelectorAll(".seg-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.tab;
        const d = plan.days.find((x) => x.day === selectedDay) || plan.days[0];
        renderContentTab(d);
      });
    });

    document.addEventListener("visibilitychange", async () => {
      if (!document.hidden) {
        await fetchPlan();
        fetchLive(false);
      }
    });

    const [planResp, fallbackResp] = await Promise.all([
      fetch(`data/plan.json?v=${Date.now()}`, { cache: "no-store" }),
      fetch(`data/live_fallback.json?v=${Date.now()}`, { cache: "no-store" }).catch(() => null)
    ]);

    plan = await planResp.json();
    if (fallbackResp && fallbackResp.ok) {
      try { live = await fallbackResp.json(); } catch {}
    }

    const todayIso = todayTRIso();
    const todayEntry = plan.days.find((x) => x.date === todayIso);
    selectedDay = todayEntry ? todayEntry.day : plan.days[0].day;

    renderAll();
    setTimeout(() => {
      const activeChip = document.querySelector(".day-chip.active");
      if (activeChip) activeChip.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    }, 100);

    setInterval(updateCountdown, 1000);
    await fetchLive(false);
  }

  boot();
})();

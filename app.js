/**
 * 徴税 NEWS まとめ — フロントエンド制御スクリプト
 *
 * 設計方針:
 * - 外部ライブラリ不要の純粋なVanilla JS
 * - XSS対策: 記事データの描画はすべて createElement / textContent のみで行い、
 *   URL は http: / https: スキームのみを厳密検証してから href へ設定する
 * - 栞（お気に入り）・確認済み（既読）状態およびレイアウト選択は localStorage に安全保存
 * - サーバー通信は data/news.json の読み込みのみ（送信・認証・メモ保存なし）
 */

(() => {
  "use strict";

  const STORAGE_KEYS = {
    bookmarks: "chozei_news_navi_bookmarks_v2",
    read: "chozei_news_navi_read_v2",
    layout: "chozei_news_navi_layout_v2",
  };

  const DEFAULT_GENRES = [
    { id: "徴収実務", label: "徴収実務", priority: true },
    { id: "法令・判例", label: "法令・判例", priority: true },
    { id: "国の通知", label: "国の通知", priority: true },
    { id: "自治体事例", label: "自治体事例", priority: true },
    { id: "税制改正", label: "税制改正", priority: false },
    { id: "自治体DX", label: "自治体DX", priority: false },
    { id: "関連制度", label: "関連制度", priority: false },
  ];

  // 二十四節気（おおよその開始月日と、朝の紙面に添える静かな一言）
  const SOLAR_TERMS = [
    { month: 1, day: 5, name: "小寒", phrase: "寒の入り、澄んだ朝気の中で" },
    { month: 1, day: 20, name: "大寒", phrase: "一年で最も冷え込む静かな朝" },
    { month: 2, day: 4, name: "立春", phrase: "暦のうえの春、微かな陽ざし" },
    { month: 2, day: 19, name: "雨水", phrase: "雪が雨へと変わりゆく頃" },
    { month: 3, day: 5, name: "啓蟄", phrase: "春の気配が少しずつ広がる朝" },
    { month: 3, day: 20, name: "春分", phrase: "昼と夜が等しく整う節目の頃" },
    { month: 4, day: 4, name: "清明", phrase: "新年度の空気も清々しく" },
    { month: 4, day: 20, name: "穀雨", phrase: "柔らかな春雨が潤す頃" },
    { month: 5, day: 5, name: "立夏", phrase: "若葉の風が心地よい朝" },
    { month: 5, day: 21, name: "小満", phrase: "初夏の光が満ちてゆく頃" },
    { month: 6, day: 5, name: "芒種", phrase: "梅雨の気配と青葉の季節" },
    { month: 6, day: 21, name: "夏至", phrase: "一年のうちで最も日が長い頃" },
    { month: 7, day: 7, name: "小暑", phrase: "暑さに向かう朝のひと息" },
    { month: 7, day: 22, name: "大暑", phrase: "盛夏の朝、涼やかなうちに" },
    { month: 8, day: 7, name: "立秋", phrase: "暑さのなかに微かな秋の気配" },
    { month: 8, day: 23, name: "処暑", phrase: "朝夕の風が少しずつ落ち着く頃" },
    { month: 9, day: 7, name: "白露", phrase: "朝の草葉に露が宿る頃" },
    { month: 9, day: 22, name: "秋分", phrase: "秋の深まりとともに整える朝" },
    { month: 10, day: 8, name: "寒露", phrase: "空が高く澄みわたる朝" },
    { month: 10, day: 23, name: "霜降", phrase: "朝晩の冷え込みを感じる頃" },
    { month: 11, day: 7, name: "立冬", phrase: "冬の気配が静かに近づく朝" },
    { month: 11, day: 22, name: "小雪", phrase: "日脚が短くなりゆく晩秋から初冬へ" },
    { month: 12, day: 7, name: "大雪", phrase: "年の瀬に向けて慌ただしさが増す頃" },
    { month: 12, day: 21, name: "冬至", phrase: "日脚の伸びを待つ静かな朝" },
  ];

  const state = {
    allItems: [],
    genres: DEFAULT_GENRES,
    updatedAt: null,
    isSampleData: false,
    filters: {
      genre: "all",
      importance: "all",
      period: "all",
      query: "",
      bookmarkedOnly: false,
      unreadOnly: false,
    },
    layout: "editorial",
    bookmarks: new Set(),
    readIds: new Set(),
    recentAnimatedBookmarkId: null,
    recentAnimatedReadId: null,
  };

  const els = {};

  function cacheElements() {
    els.todayDate = document.getElementById("today-date");
    els.solarTerm = document.getElementById("solar-term");
    els.timeGreeting = document.getElementById("time-greeting");
    els.lastUpdated = document.getElementById("last-updated");
    els.statTotal = document.getElementById("stat-total");
    els.statImportant = document.getElementById("stat-important");
    els.statUnread = document.getElementById("stat-unread");
    els.statBookmarked = document.getElementById("stat-bookmarked");
    els.sampleBanner = document.getElementById("sample-banner");
    els.errorBanner = document.getElementById("error-banner");
    els.errorBannerText = document.getElementById("error-banner-text");

    els.frontPage = document.getElementById("front-page");
    els.frontPageLead = document.getElementById("front-page-lead");
    els.frontPageSecondary = document.getElementById("front-page-secondary");

    els.genreNav = document.getElementById("genre-nav");
    els.searchField = document.querySelector(".search-field");
    els.searchInput = document.getElementById("search-input");
    els.searchClear = document.getElementById("search-clear");
    els.importanceFilter = document.getElementById("importance-filter");
    els.periodFilter = document.getElementById("period-filter");
    els.toggleBookmarked = document.getElementById("toggle-bookmarked");
    els.toggleBookmarkedCount = document.getElementById("toggle-bookmarked-count");
    els.toggleUnread = document.getElementById("toggle-unread");
    els.toggleUnreadCount = document.getElementById("toggle-unread-count");
    els.layoutToggle = document.getElementById("layout-toggle");

    els.streamHeading = document.getElementById("stream-heading");
    els.resultCount = document.getElementById("result-count");
    els.resetFiltersBtn = document.getElementById("reset-filters-btn");
    els.clearReadBtn = document.getElementById("clear-read-btn");
    els.articlesContainer = document.getElementById("articles-container");
    els.emptyState = document.getElementById("empty-state");
    els.emptyResetBtn = document.getElementById("empty-reset-btn");
    els.srAnnouncer = document.getElementById("sr-announcer");
  }

  /* ------------------------------------------------------------------------
     安全な localStorage 読み書き
     ------------------------------------------------------------------------ */
  function readStoredSet(key) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((v) => typeof v === "string"));
      }
    } catch {
      // 業務端末のプライバシー制限等で storage が無効でも安全に継続
    }
    return new Set();
  }

  function writeStoredSet(key, setObj) {
    try {
      const arr = Array.from(setObj).slice(-500);
      window.localStorage.setItem(key, JSON.stringify(arr));
    } catch {
      // 書き込み不可環境でもUI動作を維持
    }
  }

  function readStoredLayout() {
    try {
      const val = window.localStorage.getItem(STORAGE_KEYS.layout);
      if (val === "list" || val === "editorial") return val;
    } catch {
      // ignore
    }
    return "editorial";
  }

  function writeStoredLayout(layout) {
    try {
      window.localStorage.setItem(STORAGE_KEYS.layout, layout);
    } catch {
      // ignore
    }
  }

  /* ------------------------------------------------------------------------
     URL・テキスト安全性チェック
     ------------------------------------------------------------------------ */
  function sanitizeUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
    try {
      const urlObj = new URL(rawUrl.trim());
      if (urlObj.protocol === "http:" || urlObj.protocol === "https:") {
        return urlObj.href;
      }
    } catch {
      return null;
    }
    return null;
  }

  function safeText(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/[<>]/g, "").trim();
  }

  /* ------------------------------------------------------------------------
     日付・二十四節気・時間帯の静かな挨拶
     ------------------------------------------------------------------------ */
  function getJstDateParts(dateObj) {
    const formatter = new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = {};
    for (const part of formatter.formatToParts(dateObj)) {
      parts[part.type] = part.value;
    }
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      weekday: parts.weekday || "",
      hour: Number(parts.hour),
      minute: parts.minute || "00",
    };
  }

  function getCurrentSolarTerm(month, day) {
    const mmdd = month * 100 + day;
    let current = SOLAR_TERMS[SOLAR_TERMS.length - 1];
    for (const term of SOLAR_TERMS) {
      if (mmdd >= term.month * 100 + term.day) {
        current = term;
      }
    }
    return current;
  }

  function getQuietGreeting(hour) {
    if (hour >= 4 && hour < 11) return "おはようございます";
    if (hour >= 11 && hour < 17) return "お疲れさまです";
    return "本日もお疲れさまでした";
  }

  function renderMastheadDate() {
    const now = new Date();
    const jst = getJstDateParts(now);

    els.todayDate.textContent = `${jst.year}年${jst.month}月${jst.day}日（${jst.weekday}）`;
    els.todayDate.setAttribute(
      "datetime",
      `${jst.year}-${String(jst.month).padStart(2, "0")}-${String(jst.day).padStart(2, "0")}`
    );

    const term = getCurrentSolarTerm(jst.month, jst.day);
    els.solarTerm.textContent = "";
    const nameSpan = document.createElement("span");
    nameSpan.className = "solar-term__name";
    nameSpan.textContent = term.name;
    els.solarTerm.appendChild(nameSpan);
    els.solarTerm.appendChild(document.createTextNode(term.phrase));

    els.timeGreeting.textContent = getQuietGreeting(jst.hour);
  }

  function formatArticleDate(isoString) {
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) {
      return { formatted: "", recency: "", dayDiff: 999 };
    }
    const art = getJstDateParts(dt);
    const now = getJstDateParts(new Date());

    const artDayKey = Date.UTC(art.year, art.month - 1, art.day);
    const nowDayKey = Date.UTC(now.year, now.month - 1, now.day);
    const dayDiff = Math.floor((nowDayKey - artDayKey) / 86400000);

    let recency = "";
    if (dayDiff === 0) recency = "本日";
    else if (dayDiff === 1) recency = "昨日";

    const timeStr = `${String(art.hour).padStart(2, "0")}:${art.minute}`;
    const formatted =
      art.year === now.year
        ? `${art.month}月${art.day}日 ${timeStr}`
        : `${art.year}年${art.month}月${art.day}日`;

    return { formatted, recency, dayDiff };
  }

  function formatUpdatedAt(isoString) {
    if (!isoString) return "更新日時不明";
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return "更新日時不明";
    const p = getJstDateParts(dt);
    return `最終更新 ${p.month}月${p.day}日 ${String(p.hour).padStart(2, "0")}:${p.minute}`;
  }

  /* ------------------------------------------------------------------------
     SVG ヘルパー（DOM APIで安全に構築）
     ------------------------------------------------------------------------ */
  function createSvgElement(tag, attrs = {}) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function createBookmarkIcon() {
    const svg = createSvgElement("svg", {
      class: "bookmark-svg",
      viewBox: "0 0 18 22",
      width: "14",
      height: "17",
      "aria-hidden": "true",
    });
    const path = createSvgElement("path", {
      d: "M2.5 1.75H15.5V20.25L9 15.6L2.5 20.25V1.75Z",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linejoin": "round",
    });
    svg.appendChild(path);
    return svg;
  }

  function createExternalArrowIcon() {
    const svg = createSvgElement("svg", {
      viewBox: "0 0 14 14",
      width: "12",
      height: "12",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "aria-hidden": "true",
    });
    svg.appendChild(
      createSvgElement("path", {
        d: "M4.5 3.5H10.5V9.5M10.2 3.8L3.5 10.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      })
    );
    return svg;
  }

  function createNibIcon() {
    const svg = createSvgElement("svg", {
      viewBox: "0 0 16 16",
      width: "13",
      height: "13",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.4",
      "aria-hidden": "true",
    });
    svg.appendChild(
      createSvgElement("path", {
        d: "M8 2.2L12.5 9.2L9.8 13.8H6.2L3.5 9.2L8 2.2Z",
        "stroke-linejoin": "round",
      })
    );
    svg.appendChild(createSvgElement("line", { x1: "8", y1: "2.4", x2: "8", y2: "8.2" }));
    svg.appendChild(createSvgElement("circle", { cx: "8", cy: "9.2", r: "1", fill: "currentColor" }));
    return svg;
  }

  /* ------------------------------------------------------------------------
     フィルタリングロジック
     ------------------------------------------------------------------------ */
  function matchesPeriod(item, period) {
    if (period === "all") return true;
    const { dayDiff } = formatArticleDate(item.published_at);
    if (period === "today") return dayDiff <= 0;
    if (period === "3days") return dayDiff <= 2;
    if (period === "7days") return dayDiff <= 6;
    return true;
  }

  function matchesQuery(item, rawQuery) {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    const haystack = [
      item.title || "",
      item.source || "",
      item.summary || "",
      item.ai_comment || "",
      item.genre || "",
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  }

  function getFilteredItems(overrideGenre = null) {
    const f = state.filters;
    const genreFilter = overrideGenre !== null ? overrideGenre : f.genre;
    return state.allItems.filter((item) => {
      if (genreFilter !== "all" && item.genre !== genreFilter) return false;
      if (f.importance !== "all" && item.importance !== f.importance) return false;
      if (!matchesPeriod(item, f.period)) return false;
      if (f.bookmarkedOnly && !state.bookmarks.has(item.id)) return false;
      if (f.unreadOnly && state.readIds.has(item.id)) return false;
      if (!matchesQuery(item, f.query)) return false;
      return true;
    });
  }

  function hasActiveFilters() {
    const f = state.filters;
    return (
      f.genre !== "all" ||
      f.importance !== "all" ||
      f.period !== "all" ||
      f.query.trim() !== "" ||
      f.bookmarkedOnly ||
      f.unreadOnly
    );
  }

  /* ------------------------------------------------------------------------
     記事カードDOM生成（XSS安全なDOM APIのみ使用）
     ------------------------------------------------------------------------ */
  function createArticleCard(item, { isLead = false } = {}) {
    const isRead = state.readIds.has(item.id);
    const isBookmarked = state.bookmarks.has(item.id);
    const safeUrl = sanitizeUrl(item.url);
    const { formatted, recency } = formatArticleDate(item.published_at);

    const article = document.createElement("article");
    article.className = isLead ? "lead-card" : "editorial-card";
    if (isRead) article.classList.add("is-read");
    if (isBookmarked) article.classList.add("is-bookmarked");
    article.dataset.articleId = item.id;

    // 上段メタ行
    const metaTop = document.createElement("div");
    metaTop.className = "article-meta-top";

    const badges = document.createElement("div");
    badges.className = "article-badges";

    const importanceLabel = ["重要", "参考", "一般"].includes(item.importance)
      ? item.importance
      : "一般";
    const impSpan = document.createElement("span");
    impSpan.className = `importance-tag importance-tag--${importanceLabel}`;
    impSpan.textContent = importanceLabel;
    badges.appendChild(impSpan);

    const genreSpan = document.createElement("span");
    genreSpan.className = "genre-tag";
    genreSpan.textContent = safeText(item.genre) || "徴収実務";
    badges.appendChild(genreSpan);

    if (recency) {
      const recSpan = document.createElement("span");
      recSpan.className = "recency-tag";
      recSpan.textContent = recency;
      badges.appendChild(recSpan);
    }

    // 検印・栞アクション
    const actions = document.createElement("div");
    actions.className = "article-actions";

    const readBtn = document.createElement("button");
    readBtn.type = "button";
    readBtn.className = "read-stamp-btn";
    if (isRead) readBtn.classList.add("is-read");
    if (state.recentAnimatedReadId === item.id && isRead) {
      readBtn.classList.add("just-stamped");
    }
    readBtn.setAttribute("aria-pressed", String(isRead));
    readBtn.setAttribute("aria-label", isRead ? "確認済みを解除" : "確認済みにする");
    readBtn.title = isRead ? "確認済みを解除" : "確認済みにする";

    const seal = document.createElement("span");
    seal.className = "read-stamp-seal";
    seal.setAttribute("aria-hidden", "true");
    seal.textContent = isRead ? "済" : "✓";

    const readLabel = document.createElement("span");
    readLabel.className = "read-stamp-label";
    readLabel.textContent = isRead ? "確認済" : "未読";

    readBtn.appendChild(seal);
    readBtn.appendChild(readLabel);
    readBtn.addEventListener("click", () => toggleRead(item.id));

    const bookmarkBtn = document.createElement("button");
    bookmarkBtn.type = "button";
    bookmarkBtn.className = "bookmark-btn";
    if (isBookmarked) bookmarkBtn.classList.add("is-bookmarked");
    if (state.recentAnimatedBookmarkId === item.id && isBookmarked) {
      bookmarkBtn.classList.add("just-bookmarked");
    }
    bookmarkBtn.setAttribute("aria-pressed", String(isBookmarked));
    bookmarkBtn.setAttribute("aria-label", isBookmarked ? "栞を外す" : "栞を挟む");
    bookmarkBtn.title = isBookmarked ? "栞を外す" : "栞を挟む";
    bookmarkBtn.appendChild(createBookmarkIcon());
    bookmarkBtn.addEventListener("click", () => toggleBookmark(item.id));

    actions.appendChild(readBtn);
    actions.appendChild(bookmarkBtn);

    metaTop.appendChild(badges);
    metaTop.appendChild(actions);
    article.appendChild(metaTop);

    // 見出し（元記事への直接リンク）
    const titleEl = document.createElement(isLead ? "h3" : "h3");
    titleEl.className = "article-title";
    if (safeUrl) {
      const link = document.createElement("a");
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = safeText(item.title);
      link.addEventListener("click", () => markAsRead(item.id));
      titleEl.appendChild(link);
    } else {
      titleEl.textContent = safeText(item.title);
    }
    article.appendChild(titleEl);

    // 配信元・日時
    const byline = document.createElement("div");
    byline.className = "article-byline";

    const sourceSpan = document.createElement("span");
    sourceSpan.className = "article-source";
    sourceSpan.textContent = safeText(item.source) || "公開情報";
    byline.appendChild(sourceSpan);

    if (formatted) {
      const timeEl = document.createElement("time");
      timeEl.className = "article-time";
      timeEl.dateTime = item.published_at || "";
      timeEl.textContent = formatted;
      byline.appendChild(timeEl);
    }
    article.appendChild(byline);

    // RSS概要（最大160字プレーンテキスト）
    const summaryText = safeText(item.summary);
    if (summaryText) {
      const summaryP = document.createElement("p");
      summaryP.className = "article-summary";
      summaryP.textContent = summaryText;
      article.appendChild(summaryP);
    }

    // AI実務視点の参考コメント（存在する場合のみ表示）
    const aiCommentText = safeText(item.ai_comment);
    if (aiCommentText) {
      const aside = document.createElement("aside");
      aside.className = "ai-comment";
      aside.setAttribute("aria-label", "実務への影響（AI参考コメント）");

      const header = document.createElement("div");
      header.className = "ai-comment__header";
      header.appendChild(createNibIcon());
      const headerText = document.createElement("span");
      headerText.textContent = "実務への影響";
      header.appendChild(headerText);

      const body = document.createElement("p");
      body.className = "ai-comment__body";
      body.textContent = aiCommentText;

      const note = document.createElement("p");
      note.className = "ai-comment__note";
      note.textContent = "※見出し等に基づくAIの参考コメントです。正確な内容は原文をご確認ください。";

      aside.appendChild(header);
      aside.appendChild(body);
      aside.appendChild(note);
      article.appendChild(aside);
    }

    // フッター（明示的な元記事リンク）
    if (safeUrl) {
      const footer = document.createElement("div");
      footer.className = "article-footer";

      const origLink = document.createElement("a");
      origLink.className = "original-link";
      origLink.href = safeUrl;
      origLink.target = "_blank";
      origLink.rel = "noopener noreferrer";
      origLink.textContent = "原文を読む";
      origLink.appendChild(createExternalArrowIcon());
      origLink.addEventListener("click", () => markAsRead(item.id));

      footer.appendChild(origLink);
      article.appendChild(footer);
    }

    return article;
  }

  /* ------------------------------------------------------------------------
     状態操作（栞・確認済み・フィルタ・レイアウト）
     ------------------------------------------------------------------------ */
  function announce(message) {
    if (!els.srAnnouncer) return;
    els.srAnnouncer.textContent = "";
    window.setTimeout(() => {
      els.srAnnouncer.textContent = message;
    }, 30);
  }

  function toggleBookmark(articleId) {
    if (state.bookmarks.has(articleId)) {
      state.bookmarks.delete(articleId);
      state.recentAnimatedBookmarkId = null;
      announce("栞を外しました");
    } else {
      state.bookmarks.add(articleId);
      state.recentAnimatedBookmarkId = articleId;
      announce("栞を挟みました");
    }
    writeStoredSet(STORAGE_KEYS.bookmarks, state.bookmarks);
    renderAll();
  }

  function markAsRead(articleId) {
    if (state.readIds.has(articleId)) return;
    state.readIds.add(articleId);
    state.recentAnimatedReadId = articleId;
    writeStoredSet(STORAGE_KEYS.read, state.readIds);
    renderAll();
  }

  function toggleRead(articleId) {
    if (state.readIds.has(articleId)) {
      state.readIds.delete(articleId);
      state.recentAnimatedReadId = null;
      announce("未読に戻しました");
    } else {
      state.readIds.add(articleId);
      state.recentAnimatedReadId = articleId;
      announce("確認済みにしました");
    }
    writeStoredSet(STORAGE_KEYS.read, state.readIds);
    renderAll();
  }

  function clearAllRead() {
    if (state.readIds.size === 0) return;
    state.readIds.clear();
    state.recentAnimatedReadId = null;
    writeStoredSet(STORAGE_KEYS.read, state.readIds);
    announce("すべての確認済み状態を解除しました");
    renderAll();
  }

  function resetAllFilters() {
    state.filters = {
      genre: "all",
      importance: "all",
      period: "all",
      query: "",
      bookmarkedOnly: false,
      unreadOnly: false,
    };
    els.searchInput.value = "";
    syncControlStates();
    renderAll();
  }

  function setLayout(layout) {
    state.layout = layout === "list" ? "list" : "editorial";
    writeStoredLayout(state.layout);
    els.articlesContainer.dataset.layout = state.layout;
    syncControlStates();
  }

  /* ------------------------------------------------------------------------
     各セクションの描画
     ------------------------------------------------------------------------ */
  function renderStats() {
    const total = state.allItems.length;
    const important = state.allItems.filter((i) => i.importance === "重要").length;
    const validIds = new Set(state.allItems.map((i) => i.id));
    const readCount = state.allItems.filter((i) => state.readIds.has(i.id)).length;
    const unread = Math.max(0, total - readCount);
    const bookmarked = Array.from(state.bookmarks).filter((id) => validIds.has(id)).length;

    els.statTotal.textContent = `${total}`;
    els.statImportant.textContent = `${important}`;
    els.statUnread.textContent = `${unread}`;
    els.statBookmarked.textContent = `${bookmarked}`;

    els.toggleBookmarkedCount.textContent = `${bookmarked}`;
    els.toggleUnreadCount.textContent = `${unread}`;
    els.clearReadBtn.hidden = readCount === 0;
  }

  function renderGenreTabs() {
    els.genreNav.textContent = "";

    const baseItems = getFilteredItems("all");
    const countsByGenre = new Map();
    for (const item of baseItems) {
      countsByGenre.set(item.genre, (countsByGenre.get(item.genre) || 0) + 1);
    }

    const createTab = ({ id, label, priority, count }) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "genre-tab";
      if (state.filters.genre === id) btn.classList.add("is-active");
      btn.setAttribute("aria-pressed", String(state.filters.genre === id));
      btn.dataset.genre = id;

      if (priority) {
        const dot = document.createElement("span");
        dot.className = "genre-tab__priority-mark";
        dot.setAttribute("aria-hidden", "true");
        dot.title = "重点ジャンル";
        btn.appendChild(dot);
      }

      const textSpan = document.createElement("span");
      textSpan.textContent = label;
      btn.appendChild(textSpan);

      const countSpan = document.createElement("span");
      countSpan.className = "genre-tab__count";
      countSpan.textContent = String(count);
      btn.appendChild(countSpan);

      btn.addEventListener("click", () => {
        state.filters.genre = id;
        renderAll();
      });
      return btn;
    };

    els.genreNav.appendChild(
      createTab({ id: "all", label: "すべて", priority: false, count: baseItems.length })
    );

    let insertedDivider = false;
    for (const g of state.genres) {
      if (!g.priority && !insertedDivider) {
        const divider = document.createElement("span");
        divider.className = "genre-nav__divider";
        divider.setAttribute("aria-hidden", "true");
        els.genreNav.appendChild(divider);
        insertedDivider = true;
      }
      els.genreNav.appendChild(
        createTab({
          id: g.id,
          label: g.label,
          priority: Boolean(g.priority),
          count: countsByGenre.get(g.id) || 0,
        })
      );
    }
  }

  function renderFrontPage() {
    // 絞り込みや検索が適用されている場合は、一覧に集中できるよう一面枠を畳む
    if (hasActiveFilters()) {
      els.frontPage.hidden = true;
      return;
    }

    const importantItems = state.allItems.filter((item) => item.importance === "重要");
    if (importantItems.length === 0) {
      els.frontPage.hidden = true;
      return;
    }

    els.frontPage.hidden = false;
    els.frontPageLead.textContent = "";
    els.frontPageSecondary.textContent = "";

    const leadItem = importantItems[0];
    els.frontPageLead.appendChild(createArticleCard(leadItem, { isLead: true }));

    const secondaryItems = importantItems.slice(1, 3);
    for (const item of secondaryItems) {
      els.frontPageSecondary.appendChild(createArticleCard(item, { isLead: false }));
    }
  }

  function renderArticleStream() {
    const filtered = getFilteredItems();
    const active = hasActiveFilters();

    // デフォルト表示では一面ピックアップに掲載した上位重要記事（最大3件）の重複を避けてリズムを保つ
    let streamItems = filtered;
    let omittedPickupCount = 0;
    if (!active) {
      const pickupIds = new Set(
        state.allItems
          .filter((item) => item.importance === "重要")
          .slice(0, 3)
          .map((item) => item.id)
      );
      if (pickupIds.size > 0 && filtered.length > pickupIds.size) {
        streamItems = filtered.filter((item) => !pickupIds.has(item.id));
        omittedPickupCount = pickupIds.size;
      }
    }

    // セクション見出しと件数表示
    if (state.filters.genre !== "all") {
      els.streamHeading.textContent = `「${state.filters.genre}」の記事`;
    } else if (state.filters.bookmarkedOnly) {
      els.streamHeading.textContent = "栞を挟んだ記事";
    } else if (state.filters.unreadOnly) {
      els.streamHeading.textContent = "未読の記事";
    } else if (active) {
      els.streamHeading.textContent = "絞り込み結果";
    } else {
      els.streamHeading.textContent = "その他の新着・掲載記事";
    }

    if (omittedPickupCount > 0) {
      els.resultCount.textContent = `${streamItems.length}件（一面掲載 ${omittedPickupCount}件を除く／全${filtered.length}件）`;
    } else {
      els.resultCount.textContent = `${streamItems.length}件表示`;
    }

    els.resetFiltersBtn.hidden = !active;
    els.articlesContainer.dataset.layout = state.layout;
    els.articlesContainer.textContent = "";

    if (streamItems.length === 0) {
      els.articlesContainer.hidden = true;
      els.emptyState.hidden = false;
      return;
    }

    els.articlesContainer.hidden = false;
    els.emptyState.hidden = true;

    const fragment = document.createDocumentFragment();
    for (const item of streamItems) {
      fragment.appendChild(createArticleCard(item, { isLead: false }));
    }
    els.articlesContainer.appendChild(fragment);
  }

  function syncControlStates() {
    const f = state.filters;

    // 検索クリアボタン
    const hasQuery = f.query.length > 0;
    els.searchClear.hidden = !hasQuery;
    els.searchField.classList.toggle("has-value", hasQuery);

    // 重要度セグメント
    for (const btn of els.importanceFilter.querySelectorAll("button[data-value]")) {
      const active = btn.dataset.value === f.importance;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    // 期間セグメント
    for (const btn of els.periodFilter.querySelectorAll("button[data-value]")) {
      const active = btn.dataset.value === f.period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    // 栞・未読トグル
    els.toggleBookmarked.classList.toggle("is-active", f.bookmarkedOnly);
    els.toggleBookmarked.setAttribute("aria-pressed", String(f.bookmarkedOnly));

    els.toggleUnread.classList.toggle("is-active", f.unreadOnly);
    els.toggleUnread.setAttribute("aria-pressed", String(f.unreadOnly));

    // レイアウト切替
    for (const btn of els.layoutToggle.querySelectorAll("button[data-layout]")) {
      const active = btn.dataset.layout === state.layout;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  function renderAll() {
    renderStats();
    renderGenreTabs();
    syncControlStates();
    renderFrontPage();
    renderArticleStream();
    // アニメーション用フラグは描画後にクリアして不要な再再生を防ぐ
    state.recentAnimatedBookmarkId = null;
    state.recentAnimatedReadId = null;
  }

  /* ------------------------------------------------------------------------
     イベント設定
     ------------------------------------------------------------------------ */
  function bindEvents() {
    els.searchInput.addEventListener("input", (e) => {
      state.filters.query = e.target.value;
      renderAll();
    });

    els.searchClear.addEventListener("click", () => {
      state.filters.query = "";
      els.searchInput.value = "";
      els.searchInput.focus();
      renderAll();
    });

    els.importanceFilter.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-value]");
      if (!btn) return;
      state.filters.importance = btn.dataset.value;
      renderAll();
    });

    els.periodFilter.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-value]");
      if (!btn) return;
      state.filters.period = btn.dataset.value;
      renderAll();
    });

    els.toggleBookmarked.addEventListener("click", () => {
      state.filters.bookmarkedOnly = !state.filters.bookmarkedOnly;
      renderAll();
    });

    els.toggleUnread.addEventListener("click", () => {
      state.filters.unreadOnly = !state.filters.unreadOnly;
      renderAll();
    });

    els.layoutToggle.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-layout]");
      if (!btn) return;
      setLayout(btn.dataset.layout);
    });

    els.resetFiltersBtn.addEventListener("click", resetAllFilters);
    els.emptyResetBtn.addEventListener("click", resetAllFilters);
    els.clearReadBtn.addEventListener("click", clearAllRead);

    // キーボードショートカット: '/' で検索、'Escape' で検索クリア
    document.addEventListener("keydown", (e) => {
      const activeTag = document.activeElement ? document.activeElement.tagName : "";
      const isTyping = activeTag === "INPUT" || activeTag === "TEXTAREA";

      if (e.key === "/" && !isTyping && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        els.searchInput.focus();
      } else if (e.key === "Escape" && document.activeElement === els.searchInput) {
        if (state.filters.query) {
          state.filters.query = "";
          els.searchInput.value = "";
          renderAll();
        } else {
          els.searchInput.blur();
        }
      }
    });
  }

  /* ------------------------------------------------------------------------
     データ読み込み・初期化
     ------------------------------------------------------------------------ */
  async function loadNewsData() {
    try {
      const resp = await fetch("./data/news.json", { cache: "no-store" });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      if (!data || !Array.isArray(data.items)) {
        throw new Error("データ形式が不正です");
      }

      state.allItems = data.items
        .filter((item) => item && typeof item.title === "string" && sanitizeUrl(item.url))
        .sort((a, b) => String(b.published_at || "").localeCompare(String(a.published_at || "")));

      if (Array.isArray(data.genres) && data.genres.length > 0) {
        state.genres = data.genres;
      }
      state.updatedAt = data.updated_at || null;
      state.isSampleData = Boolean(data.is_sample_data);

      els.lastUpdated.textContent = formatUpdatedAt(state.updatedAt);
      els.sampleBanner.hidden = !state.isSampleData;
      els.errorBanner.hidden = true;

      renderAll();
    } catch (err) {
      els.lastUpdated.textContent = "読込できませんでした";
      els.errorBanner.hidden = false;
      const isFileProto = window.location.protocol === "file:";
      els.errorBannerText.textContent = isFileProto
        ? "ローカルファイルを直接開いているためブラウザの制限により data/news.json を読み込めませんでした。端末で「python3 -m http.server 8000」を実行し、http://localhost:8000 から開くか、GitHub Pages 上でご覧ください。"
        : `ニュースデータ（data/news.json）の読み込みに失敗しました（${err.message}）。しばらく時間をおいて再読み込みしてください。`;
      renderStats();
      renderGenreTabs();
      syncControlStates();
    }
  }

  function init() {
    cacheElements();
    state.bookmarks = readStoredSet(STORAGE_KEYS.bookmarks);
    state.readIds = readStoredSet(STORAGE_KEYS.read);
    state.layout = readStoredLayout();

    renderMastheadDate();
    bindEvents();
    loadNewsData();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

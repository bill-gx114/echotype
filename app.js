/* ============================================================
   英语听写训练  ——  核心逻辑
   参考 julebu 的交互：三阶段听力(盲听/慢听/字幕)、掌握标记、快捷键、复习本
   ============================================================ */

/* ---------- 0. 存储键 ---------- */
const STORE_KEY    = "dictation_progress_v1";
const SETTINGS_KEY = "dictation_settings_v1";
const STREAK_KEY   = "dictation_streak_v1";
const CUSTOM_KEY   = "dictation_custom_v1";
const NEW_KEY      = "dictation_new_v1";   // 生词本
const META_KEY     = "dictation_meta_v1";  // 成就 & 全对轮数等

// 间隔重复：Leitner 盒子，每个盒子对应"多少天后再复习"
const BOX_INTERVALS = [0, 1, 2, 4, 7, 15]; // 盒子 0~5

let settings = loadSettings();
let progress = loadProgress();   // { key: {box, due, seen, correct, wrong, lastWrong, mastered} }
let streak   = loadStreak();

let session = null;              // 当前这一轮的状态

/* ---------- 1. 持久化 ---------- */
function loadProgress() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}
function saveProgress() { localStorage.setItem(STORE_KEY, JSON.stringify(progress)); }

function loadSettings() {
  const def = { rate: 0.9, count: 10, lenient: true, bank: "common", goal: 20, autoNext: true, sound: true, showHint: false };
  try { return Object.assign(def, JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}); }
  catch { return def; }
}
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

function loadStreak() {
  const def = { count: 0, totalDays: 0, lastDate: "", todayCount: 0, history: {} };
  try { return Object.assign(def, JSON.parse(localStorage.getItem(STREAK_KEY)) || {}); }
  catch { return def; }
}
function saveStreak() { localStorage.setItem(STREAK_KEY, JSON.stringify(streak)); }

function loadCustom() {
  try { return JSON.parse(localStorage.getItem(CUSTOM_KEY)) || []; } catch { return []; }
}
function saveCustom(arr) { localStorage.setItem(CUSTOM_KEY, JSON.stringify(arr)); }

/* 生词本 */
function loadNew() { try { return JSON.parse(localStorage.getItem(NEW_KEY)) || []; } catch { return []; } }
function saveNew(arr) { localStorage.setItem(NEW_KEY, JSON.stringify(arr)); }
function isNew(en) { return loadNew().some(w => w.en === en); }
function addNew(item) {
  const arr = loadNew();
  if (arr.some(w => w.en === item.en)) return false;
  arr.push({ en: item.en, zh: item.zh || "", ipa: item.ipa || "" });
  saveNew(arr); return true;
}
function removeNew(en) { saveNew(loadNew().filter(w => w.en !== en)); }
function toggleNew(item) { if (isNew(item.en)) { removeNew(item.en); return false; } addNew(item); return true; }

/* 成就 & 元数据 */
function loadMeta() {
  const def = { perfectRounds: 0, badges: [] };
  try { return Object.assign(def, JSON.parse(localStorage.getItem(META_KEY)) || {}); } catch { return def; }
}
function saveMeta(m) { localStorage.setItem(META_KEY, JSON.stringify(m)); }

// 每个题目的唯一 key（同一单词跨词库共享进度）
function keyOf(item, type) { return type + "::" + item.en; }
function recOf(item, type) {
  const k = keyOf(item, type);
  if (!progress[k]) {
    progress[k] = { box: 0, due: 0, seen: 0, correct: 0, wrong: 0, lastWrong: 0, lastSeen: 0, mastered: false, en: item.en, zh: item.zh, type };
  }
  return progress[k];
}
function isMastered(item, type) { return !!(progress[keyOf(item, type)] || {}).mastered; }

/* ---------- 词库 ---------- */
function getWordBanks() {
  const banks = WORD_BANKS.slice();
  const nw = loadNew();
  if (nw.length) banks.push({ id: "new", name: "生词本", words: nw });
  const custom = loadCustom();
  if (custom.length) banks.push({ id: "custom", name: "我的单词", words: custom });
  return banks;
}
function getBank(id) { return getWordBanks().find(b => b.id === id) || WORD_BANKS[0]; }
function getWordPool() { return getBank(settings.bank).words.filter(w => !isMastered(w, "word")); }

/* ---------- 2. 语音合成 ---------- */
let voice = null;
function pickVoice() {
  const voices = speechSynthesis.getVoices();
  voice = voices.find(v => /en(-|_)US/i.test(v.lang) && /female|Samantha|Zira|Google US/i.test(v.name))
       || voices.find(v => /^en/i.test(v.lang)) || voices[0] || null;
}
if (typeof speechSynthesis !== "undefined") {
  pickVoice();
  speechSynthesis.onvoiceschanged = pickVoice;
}
function speak(text, rate) {
  if (typeof speechSynthesis === "undefined") return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  if (voice) u.voice = voice;
  u.lang = "en-US";
  u.rate = rate || settings.rate;
  speechSynthesis.speak(u);
}

/* ---------- 打字音效（Web Audio 实时合成，无需音频文件） ---------- */
let audioCtx = null;
function ac() {
  if (typeof window === "undefined") return null;
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}
const sfx = {
  // 机械键"哒"——一段极短噪声脉冲过带通
  tick(hi) {
    if (!settings.sound) return;
    const c = ac(); if (!c) return;
    const t = c.currentTime;
    const buf = c.createBuffer(1, 512, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 4);
    const src = c.createBufferSource(); src.buffer = buf;
    const bp = c.createBiquadFilter(); bp.type = "bandpass";
    bp.frequency.value = hi ? 2600 : 1700; bp.Q.value = 0.9;
    const g = c.createGain();
    g.gain.setValueAtTime(0.32, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.028);
    src.connect(bp).connect(g).connect(c.destination);
    src.start(t); src.stop(t + 0.05);
  },
  // 敲空格/回车：低一点的"咚"
  thock() {
    if (!settings.sound) return;
    const c = ac(); if (!c) return; const t = c.currentTime;
    const o = c.createOscillator(); const g = c.createGain();
    o.type = "triangle"; o.frequency.setValueAtTime(320, t); o.frequency.exponentialRampToValueAtTime(160, t + 0.05);
    g.gain.setValueAtTime(0.22, t); g.gain.exponentialRampToValueAtTime(0.0008, t + 0.07);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + 0.09);
  },
  // 答对：连击越高，音高越高（每次上移半音，最多约一个八度）
  correct(combo) {
    if (!settings.sound) return;
    const c = ac(); if (!c) return; const t = c.currentTime;
    const step = Math.pow(2, Math.min(Math.max(combo - 1, 0), 12) / 12);
    [[660, 0], [990, 0.08]].forEach(([f, dt]) => {
      const o = c.createOscillator(); const g = c.createGain();
      o.type = "sine"; o.frequency.value = f * step;
      g.gain.setValueAtTime(0.0001, t + dt);
      g.gain.exponentialRampToValueAtTime(0.24, t + dt + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.2);
      o.connect(g).connect(c.destination); o.start(t + dt); o.stop(t + dt + 0.22);
    });
  },
  // 全对/达成：上行小号快琶音
  fanfare() {
    if (!settings.sound) return;
    const c = ac(); if (!c) return; const t = c.currentTime;
    [523, 659, 784, 1047].forEach((f, i) => {
      const dt = i * 0.11;
      const o = c.createOscillator(); const g = c.createGain();
      o.type = "triangle"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + dt);
      g.gain.exponentialRampToValueAtTime(0.26, t + dt + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.32);
      o.connect(g).connect(c.destination); o.start(t + dt); o.stop(t + dt + 0.34);
    });
  },
  wrong() {
    if (!settings.sound) return;
    const c = ac(); if (!c) return; const t = c.currentTime;
    const o = c.createOscillator(); const g = c.createGain();
    o.type = "square"; o.frequency.setValueAtTime(200, t); o.frequency.exponentialRampToValueAtTime(110, t + 0.2);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + 0.26);
  },
};

/* ---------- 3. 归一化比较 ---------- */
function normalize(s) {
  s = s.trim().replace(/\s+/g, " ");
  if (settings.lenient) s = s.toLowerCase().replace(/[.,!?;:"'`]/g, "");
  return s;
}
function isCorrect(input, target) { return normalize(input) === normalize(target); }

/* ---------- 4. 组卷（融合间隔重复，跳过已掌握） ---------- */
function buildDeck(type, count) {
  const pool = (type === "word" ? getWordPool()
                                : SENTENCES.filter(s => !isMastered(s, "sentence")));
  const now = Date.now();
  const scored = pool.map(item => {
    const r = progress[keyOf(item, type)];
    let score = Math.random() * 0.6; // 少量随机，避免每次顺序完全一样
    if (!r || r.seen === 0) {
      score += 3;                    // 没练过的：最高优先，先把新内容练完
    } else {
      // 到期的错题：召回复习
      if (r.wrong > 0 && r.due <= now) score += 2 + Math.min(r.wrong, 5) * 0.3;
      // 越久没碰的越优先，最多约 +1.8；从而尽量不重复最近练过的
      const days = (now - (r.lastSeen || 0)) / 86400000;
      score += Math.min(days, 30) * 0.06;
    }
    return { item, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(count, pool.length)).map(x => x.item);
}

/* ---------- 5. 判分（间隔重复） ---------- */
function grade(item, type, ok) {
  const r = recOf(item, type);
  r.seen++;
  r.lastSeen = Date.now();
  if (ok) { r.correct++; r.box = Math.min(r.box + 1, BOX_INTERVALS.length - 1); }
  else    { r.wrong++; r.lastWrong = Date.now(); r.box = Math.max(r.box - 1, 0); }
  r.due = Date.now() + BOX_INTERVALS[r.box] * 24 * 60 * 60 * 1000;
  saveProgress();
}
function markMastered(item, type) { const r = recOf(item, type); r.mastered = true; r.due = 0; saveProgress(); }

/* ---------- 打卡 / 连续天数 ---------- */
function todayStr(d) { d = d || new Date(); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); }
function daysBetween(a, b) { return Math.round((new Date(b+"T00:00:00") - new Date(a+"T00:00:00")) / 86400000); }
function currentStreak() {
  const t = todayStr();
  if (!streak.lastDate) return 0;
  if (streak.lastDate === t) return streak.count;
  if (daysBetween(streak.lastDate, t) === 1) return streak.count; // 昨天练过，今天可续
  return 0; // 中断
}
function recordActivity() {
  const t = todayStr();
  if (streak.lastDate === t) {
    streak.todayCount++;
  } else {
    if (streak.lastDate && daysBetween(streak.lastDate, t) === 1) streak.count += 1;
    else streak.count = 1;
    streak.lastDate = t;
    streak.todayCount = 1;
    streak.totalDays += 1;
  }
  streak.history[t] = streak.todayCount;
  saveStreak();
}

/* ============================================================
   6. 视图层
   ============================================================ */
const app = document.getElementById("app");
function show(html) { app.innerHTML = html; }
function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function toast(msg) {
  let t = document.getElementById("toast");
  if (!t) { t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
  t.textContent = msg; t.className = "show";
  clearTimeout(t._h); t._h = setTimeout(() => t.className = "", 1400);
}

/* ---------- 共享导航 & 页面外壳（让所有页面统一风格） ---------- */
const REPO_URL = "https://github.com/bill-gx114/echotype";
function siteFooter() {
  return `<footer class="site-footer">🎧 <b>EchoType</b> — 把英语听写进肌肉记忆<br>纯本地 · 免费 · 无广告 · 数据只存在你自己的浏览器里 · <a href="${REPO_URL}" target="_blank" rel="noopener">GitHub 开源 ↗</a></footer>`;
}
function navBar(active) {
  const cls = id => (active === id ? ' class="active"' : "");
  return `
    <nav class="site-nav">
      <div class="nav-brand" id="nav-home"><span class="nav-logo">🎧</span> <span class="brand-echo">EchoType</span></div>
      <div class="nav-links">
        <a data-nav="sec-modes"${cls("home")}>练习</a>
        <a data-nav="dict"${cls("dict")}>词库</a>
        <a data-nav="stats"${cls("stats")}>统计</a>
        <a data-nav="book"${cls("book")}>错题本</a>
        <a data-nav="sec-settings">设置</a>
      </div>
    </nav>`;
}
function wireNav() {
  const brand = document.getElementById("nav-home");
  if (brand) brand.addEventListener("click", () => navigate(""));
  document.querySelectorAll("[data-nav]").forEach(a => a.addEventListener("click", () => {
    const t = a.dataset.nav;
    if (t === "book" || t === "stats" || t === "dict") return navigate(t);
    const el = document.getElementById(t);
    if (el) el.scrollIntoView({ behavior: "smooth" });
    else { navigate(""); setTimeout(() => document.getElementById(t)?.scrollIntoView(), 60); }
  }));
}

/* ---------- 哈希路由：每个页面有独立网址，支持浏览器前进/后退 ---------- */
function navigate(to) {
  const target = "#/" + to;
  if (location.hash === target) router();      // 同一页：直接重渲染
  else location.hash = target;                  // 变更 URL → 触发 hashchange → router
}
function router() {
  const h = location.hash.replace(/^#\/?/, "").split("?")[0];
  if (h === "book") renderBook();
  else if (h === "import") renderImport();
  else if (h === "dict") renderDict();
  else if (h === "stats") renderStats();
  else renderHome();
}
function pageShell(title, sub, body, active) {
  return `<div class="site">
    ${navBar(active)}
    <div class="page">
      <div class="page-head">
        <button class="icon-btn" id="page-back" title="返回首页">←</button>
        <div><h1 class="page-title">${title}</h1>${sub ? `<p class="page-sub">${sub}</p>` : ""}</div>
      </div>
      ${body}
      ${siteFooter()}
    </div>
  </div>`;
}
function wirePage() {
  wireNav();
  const b = document.getElementById("page-back");
  if (b) b.addEventListener("click", () => navigate(""));
}

/* ---------- 首页 ---------- */
function renderHome() {
  session = null;
  if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
  window.onkeydown = null;

  const stats = computeStats();
  const dueCount = countDue();
  const banks = getWordBanks();
  const cur = currentStreak();
  const goal = settings.goal;
  const todayDone = streak.lastDate === todayStr() ? streak.todayCount : 0;
  const goalMet = todayDone >= goal;

  show(`
    <div class="site">
      ${navBar("home")}

      <header class="hero">
        <div class="hero-copy">
          <h1 class="hero-title">每天几分钟，<br>把英语<em>听写进</em>肌肉记忆</h1>
          <p class="hero-sub">听音打字 · 逐字判对 · 错题按遗忘曲线自动复习。纯本地、免费、无广告。</p>
          <div class="hero-cta">
            <button class="btn-primary lg" id="cta-start">▶ 开始整句听写</button>
            ${dueCount ? `<button class="btn-ghost lg" id="cta-review">🔁 复习 ${dueCount} 条到期</button>` : ``}
          </div>
          <div class="hero-tags">
            <button data-tagmode="zh2en">🀄 中译英</button>
            <button data-tagmode="listen3">👂 三阶段听力</button>
            <button data-tagmode="word">🔤 单词听写</button>
            <button data-tagnav="stats">📊 我的统计</button>
          </div>
        </div>
        <aside class="hero-side">
          <div class="streak-card ${goalMet ? 'met' : ''}">
            <div class="streak-main"><span class="fire">🔥</span><div><b>${cur} 天</b><small>连续打卡</small></div></div>
            <div class="streak-goal">
              <div class="goal-bar"><div class="goal-fill" style="width:${Math.min(100, todayDone/goal*100)}%"></div></div>
              <small>${goalMet ? '🎉 今日目标已达成！' : `今日 ${todayDone}/${goal} 词`}　累计 ${streak.totalDays} 天</small>
            </div>
            <div class="week-dots">${weekDots()}</div>
          </div>
          <div class="stat-row">
            <div class="stat"><b>${stats.learned}</b><span>已练词条</span></div>
            <div class="stat"><b>${stats.mastered}</b><span>已掌握</span></div>
            <div class="stat"><b class="${dueCount ? 'due' : ''}">${dueCount}</b><span>待复习</span></div>
            <div class="stat"><b>${stats.attempts ? stats.accuracy + '%' : '—'}</b><span>总正确率</span></div>
          </div>
        </aside>
      </header>

      <section class="section" id="sec-modes">
        <h2 class="section-title">选择练习模式</h2>
        <p class="section-sub">推荐从整句听写开始——句子比孤立单词更能练出语感。</p>
        <div class="mode-grid">
          <button class="mode-card feat" data-mode="sentence">
            <span class="mc-icon">💬</span><b>整句听写</b><small>听一句话，逐字敲出来（主推）</small>
          </button>
          <button class="mode-card" data-mode="word">
            <span class="mc-icon">🔤</span><b>单词听写</b><small>听发音，打出单词</small>
          </button>
          <button class="mode-card" data-mode="zh2en">
            <span class="mc-icon">🀄</span><b>中译英</b><small>看中文，打出英文句子</small>
          </button>
          <button class="mode-card" data-mode="listen3">
            <span class="mc-icon">👂</span><b>听力三阶段</b><small>盲听 → 慢听 → 字幕，不打字</small>
          </button>
          <button class="mode-card ${dueCount ? '' : 'disabled'}" data-mode="review">
            <span class="mc-icon">🔁</span><b>错题复习</b><small>${dueCount ? dueCount + ' 条到期待练' : '暂无到期错题'}</small>
          </button>
        </div>
      </section>

      <section class="section" id="sec-banks">
        <h2 class="section-title">单词词库</h2>
        <p class="section-sub">词库只影响「单词听写」的出题范围；整句听写和中译英使用内置句库。可导入你自己的单词表。</p>
        <div class="bank-chips">
          ${banks.map(b => `<button class="chip ${settings.bank===b.id?'on':''}" data-bank="${b.id}">${b.name}<small>${b.words.length}</small></button>`).join("")}
          <button class="chip add" id="import-btn">➕ 导入</button>
        </div>
        <button class="btn-ghost browse-link" id="browse-dict">📖 浏览词库里的单词 →</button>
      </section>

      <section class="section" id="sec-settings">
        <h2 class="section-title">练习设置</h2>
        <div class="settings">
          <div class="set-selects">
            <label>每轮题数
              <select id="s-count">${[5,10,15,20].map(n=>`<option value="${n}" ${settings.count===n?'selected':''}>${n}</option>`).join("")}</select>
            </label>
            <label>语速
              <select id="s-rate">${[[0.6,'很慢'],[0.75,'慢'],[0.9,'正常'],[1,'标准'],[1.15,'快']].map(([v,t])=>`<option value="${v}" ${settings.rate===v?'selected':''}>${t}</option>`).join("")}</select>
            </label>
            <label>每日目标
              <select id="s-goal">${[10,20,30,50].map(n=>`<option value="${n}" ${settings.goal===n?'selected':''}>${n} 词</option>`).join("")}</select>
            </label>
          </div>
          <div class="set-toggles">
            <label class="chk"><input type="checkbox" id="s-sound" ${settings.sound?'checked':''}><span>打字音效<small>键盘哒哒声</small></span></label>
            <label class="chk"><input type="checkbox" id="s-autonext" ${settings.autoNext?'checked':''}><span>答对自动下一题<small>流畅节奏</small></span></label>
            <label class="chk"><input type="checkbox" id="s-lenient" ${settings.lenient?'checked':''}><span>宽松判定<small>忽略大小写和标点</small></span></label>
            <label class="chk"><input type="checkbox" id="s-hint" ${settings.showHint?'checked':''}><span>常显中文提示<small>关闭则先盲听、点击才显示</small></span></label>
          </div>
        </div>
      </section>

      <section class="section" id="sec-backup">
        <h2 class="section-title">数据备份</h2>
        <p class="section-sub">你的进度、错题和打卡都只存在这台浏览器里。换设备、清缓存前先「导出备份」，需要时再「导入」恢复。</p>
        <div class="backup-row">
          <button class="btn-ghost" id="btn-export">⬇️ 导出备份</button>
          <button class="btn-ghost" id="btn-import">⬆️ 导入备份</button>
          <input type="file" id="file-import" accept="application/json,.json" hidden>
        </div>
      </section>

      <section class="section content-section">
        <h2 class="section-title">为什么这样练，真的有用？</h2>
        <div class="content-grid">
          <article class="content-card"><span class="cc-ico">✍️</span><h3>主动回忆</h3><p>逼自己把词打出来，比"看一眼认识"记得牢得多。每一次听写都是一次主动提取，记忆才会变深。</p></article>
          <article class="content-card"><span class="cc-ico">📈</span><h3>间隔重复</h3><p>错的词进复习本，按遗忘曲线在你快忘时再考一次；答对逐级"毕业"，答错重新排队。</p></article>
          <article class="content-card"><span class="cc-ico">🎯</span><h3>刻意练习</h3><p>精确告诉你错在第几个字母，配合打字音效和流畅节奏，让每一分钟都练在刀刃上。</p></article>
        </div>
      </section>

      ${siteFooter()}
    </div>
  `);

  wireNav();
  document.getElementById("cta-start").addEventListener("click", () => startSession("sentence"));
  document.querySelectorAll("[data-tagmode]").forEach(b => b.addEventListener("click", () => startSession(b.dataset.tagmode)));
  document.querySelectorAll("[data-tagnav]").forEach(b => b.addEventListener("click", () => navigate(b.dataset.tagnav)));
  const ctaR = document.getElementById("cta-review");
  if (ctaR) ctaR.addEventListener("click", () => startSession("review"));

  document.querySelectorAll(".mode-card").forEach(el =>
    el.addEventListener("click", () => { if (!el.classList.contains("disabled")) startSession(el.dataset.mode); }));
  document.querySelectorAll(".chip[data-bank]").forEach(el =>
    el.addEventListener("click", () => { settings.bank = el.dataset.bank; saveSettings(); renderHome(); }));
  document.getElementById("import-btn").addEventListener("click", () => navigate("import"));
  document.getElementById("browse-dict").addEventListener("click", () => navigate("dict"));
  document.getElementById("btn-export").addEventListener("click", exportBackup);
  const fileImport = document.getElementById("file-import");
  document.getElementById("btn-import").addEventListener("click", () => fileImport.click());
  fileImport.addEventListener("change", e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ""; });
  bindSetting("s-count", v => settings.count = +v);
  bindSetting("s-rate", v => settings.rate = +v);
  bindSetting("s-goal", v => settings.goal = +v);
  document.getElementById("s-lenient").addEventListener("change", e => { settings.lenient = e.target.checked; saveSettings(); });
  document.getElementById("s-autonext").addEventListener("change", e => { settings.autoNext = e.target.checked; saveSettings(); });
  document.getElementById("s-sound").addEventListener("change", e => { settings.sound = e.target.checked; saveSettings(); if (e.target.checked) sfx.tick(); });
  document.getElementById("s-hint").addEventListener("change", e => { settings.showHint = e.target.checked; saveSettings(); });
}
function bindSetting(id, fn) { document.getElementById(id).addEventListener("change", e => { fn(e.target.value); saveSettings(); }); }

function weekDots() {
  const out = [];
  const today = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today); d.setDate(today.getDate() - i);
    const key = todayStr(d);
    const done = (streak.history[key] || 0) > 0;
    const isToday = i === 0;
    out.push(`<span class="wd ${done?'done':''} ${isToday?'today':''}" title="${key}"></span>`);
  }
  return out.join("");
}

/* ---------- 统计 ---------- */
function computeStats() {
  const vals = Object.values(progress);
  // 只把"真正答过题"的词算作已练；仅在词库里点"已掌握"（seen=0）不计入
  const attempted = vals.filter(r => (r.correct + r.wrong) > 0);
  const learned = attempted.length;
  const mastered = vals.filter(r => r.mastered || r.box >= 4).length;
  // 正确率：只统计练过、且尚未标记掌握的词的答题（掌握了就不再计较历史对错）
  let c = 0, w = 0;
  attempted.forEach(r => { if (!r.mastered) { c += r.correct; w += r.wrong; } });
  const attempts = c + w;
  const accuracy = attempts ? Math.round(c / attempts * 100) : 0;
  const wrongBook = vals.filter(r => r.wrong > 0 && !r.mastered && r.box < 4).length;
  return { learned, mastered, accuracy, attempts, wrongBook };
}
function countDue() {
  const now = Date.now();
  return Object.values(progress).filter(r => r.wrong > 0 && !r.mastered && r.due <= now && r.box < 4).length;
}

/* ============================================================
   7. 导入自己的单词
   ============================================================ */
function renderImport() {
  const existing = loadCustom();
  show(pageShell("➕ 导入我的单词",
    "每行一个：英文在前、中文释义在后，空格 / 逗号 / Tab 分隔都行；只写英文也可以。保存后会成为「我的单词」词库。",
    `<div class="import-wrap">
       <textarea id="imp" class="import-area" placeholder="示例：
resilient  adj. 有韧性的
ambiguous, 模棱两可的
paradigm  范式
serendipity"></textarea>
       <div class="imp-info"><span id="imp-count">当前已存 ${existing.length} 个</span></div>
       <div class="book-actions">
         <button class="btn-primary" id="save-imp">解析并保存</button>
         ${existing.length ? `<button class="btn-ghost danger-ghost" id="clear-imp">清空我的单词</button>` : ""}
       </div>
     </div>`, "dict"));
  wirePage();
  document.getElementById("imp").value = existing.map(w => w.en + (w.zh ? "  " + w.zh : "")).join("\n");
  document.getElementById("save-imp").addEventListener("click", () => {
    const parsed = parseImport(document.getElementById("imp").value);
    if (!parsed.length) { toast("没解析到有效单词"); return; }
    saveCustom(parsed);
    settings.bank = "custom"; saveSettings();
    toast(`已保存 ${parsed.length} 个单词`);
    navigate("");
  });
  const clr = document.getElementById("clear-imp");
  if (clr) clr.addEventListener("click", () => {
    if (confirm("确定清空我的单词吗？")) { saveCustom([]); if (settings.bank==="custom"){settings.bank="common";saveSettings();} navigate(""); }
  });
}
function parseImport(text) {
  const out = []; const seen = new Set();
  text.split(/\r?\n/).forEach(line => {
    line = line.trim();
    if (!line) return;
    // 依次尝试：Tab / 逗号(中英) / 第一个空格
    let en, zh = "";
    let m = line.split(/\t/);
    if (m.length >= 2) { en = m[0]; zh = m.slice(1).join(" "); }
    else if (/[,，]/.test(line)) { const p = line.split(/[,，]/); en = p[0]; zh = p.slice(1).join(",").trim(); }
    else { const p = line.split(/\s+/); en = p[0]; zh = p.slice(1).join(" "); }
    en = (en || "").trim();
    if (!en || seen.has(en.toLowerCase())) return;
    seen.add(en.toLowerCase());
    out.push({ en, zh: zh.trim() });
  });
  return out;
}

/* ============================================================
   7.5 数据备份：导出 / 导入（打包全部本地数据为 JSON）
   ============================================================ */
function exportBackup() {
  const data = {
    app: "dictation", version: 1, exportedAt: new Date().toISOString(),
    progress: loadProgress(), streak: loadStreak(), settings: loadSettings(),
    custom: loadCustom(), newWords: loadNew(), meta: loadMeta(),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `听写备份-${todayStr()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("已导出备份文件");
}

function importBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); }
    catch { toast("文件解析失败，不是有效的 JSON"); return; }
    if (!data || data.app !== "dictation") { toast("这不是本应用的备份文件"); return; }
    if (!confirm("导入会覆盖当前所有进度、错题、打卡和设置，确定吗？")) return;
    if (data.progress) localStorage.setItem(STORE_KEY, JSON.stringify(data.progress));
    if (data.streak)   localStorage.setItem(STREAK_KEY, JSON.stringify(data.streak));
    if (data.settings) localStorage.setItem(SETTINGS_KEY, JSON.stringify(data.settings));
    if (data.custom)   localStorage.setItem(CUSTOM_KEY, JSON.stringify(data.custom));
    if (data.newWords) localStorage.setItem(NEW_KEY, JSON.stringify(data.newWords));
    if (data.meta)     localStorage.setItem(META_KEY, JSON.stringify(data.meta));
    progress = loadProgress(); streak = loadStreak(); settings = loadSettings();
    toast("导入成功，已恢复备份");
    renderHome();
  };
  reader.onerror = () => toast("读取文件失败");
  reader.readAsText(file);
}

/* ============================================================
   8. 一轮练习
   模式：sentence 整句听写 / word 单词听写 / zh2en 中译英 / listen3 听力三阶段 / review 复习
   ============================================================ */
const MODE_INFO = {
  sentence: { content: "sentence", label: "整句听写", audio: true },
  word:     { content: "word",     label: "单词听写", audio: true },
  zh2en:    { content: "sentence", label: "中译英",   audio: false },
};

function startSession(mode) {
  if (mode === "listen3") return startListen();
  let deck;
  if (mode === "review") {
    const now = Date.now();
    deck = Object.values(progress)
      .filter(r => r.wrong > 0 && !r.mastered && r.due <= now && r.box < 4)
      .sort((a, b) => a.due - b.due)
      .slice(0, settings.count)
      .map(r => ({ en: r.en, zh: r.zh, _type: r.type }));
    if (!deck.length) return renderHome();
  } else {
    deck = buildDeck(MODE_INFO[mode].content, settings.count);
    if (!deck.length) { toast("这个词库已全部掌握，换一个试试"); return; }
  }
  session = { mode, deck, i: 0, originalTotal: deck.length, results: [], requeue: [], _retry: false, combo: 0 };
  renderQuestion();
}

function currentType() {
  const item = session.deck[session.i];
  return session.mode === "review" ? item._type : MODE_INFO[session.mode].content;
}

let qState = null;

function renderQuestion() {
  window.onkeydown = null;
  const item = session.deck[session.i];
  const type = currentType();
  const mode = session.mode;
  const label = mode === "review" ? "复习" : MODE_INFO[mode].label;
  const audio = mode === "review" ? true : MODE_INFO[mode].audio;
  const total = session.deck.length;
  qState = { graded: false, done: false };

  // 听写模式：中文提示默认藏起来（先盲听），点一下才显示；可在设置里改为常显
  const hintPart = settings.showHint
    ? `<div class="hint">${escapeHtml(item.zh || "")}</div>`
    : `<button class="hint-toggle" id="hint-btn">💡 看中文提示</button>
       <div class="hint hint-hidden" id="hint-text">${escapeHtml(item.zh || "")}</div>`;
  const prompt = audio
    ? `<button class="speaker" id="speak-btn" title="重播 (Ctrl+')">
         <span class="sp-icon">🔊</span><span class="sp-hint">盲听：点击 / Ctrl+' 重播</span>
       </button>
       ${hintPart}`
    : `<div class="zh-prompt">${escapeHtml(item.zh || "")}</div>
       <div class="hint">🔤 打出对应的英文</div>`;

  show(`
    <div class="quiz">
      <div class="quiz-top">
        <button class="icon-btn" id="quit">✕</button>
        <div class="progress-bar"><div class="progress-fill" style="width:${session.i / total * 100}%"></div></div>
        <button class="icon-btn star-btn ${isNew(item.en) ? 'on' : ''}" id="star-btn" title="加入生词本 (Ctrl+N)">${isNew(item.en) ? '★' : '☆'}</button>
        <span class="counter">${session.i + 1}/${total}</span>
      </div>
      <div class="stage">
        <div class="type-tag">${label}${session._retry ? ' · 重练' : ''}</div>
        ${prompt}
      </div>
      <div class="combo-pop" id="combo-pop"></div>
      <div class="tw-wrap">
        <textarea id="answer" class="tw-input" rows="1" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="在此打字…"></textarea>
      </div>
      <div class="err-box" id="err-box"></div>
      <div class="assist-row">
        ${audio ? `<button class="assist" id="slow">🐢 慢放</button>` : `<button class="assist" id="say">🔊 听答案</button>`}
        <button class="assist" id="reveal">👁 看答案<kbd>Ctrl+;</kbd></button>
        <button class="assist" id="master">✓ 已掌握<kbd>Ctrl+M</kbd></button>
        <button class="assist primary" id="submit">提交<kbd>↵</kbd></button>
      </div>
    </div>
  `);

  const input = document.getElementById("answer");
  const errBox = document.getElementById("err-box");
  input.focus();

  input.addEventListener("keydown", e => {
    // 打字音效：字符键"哒"、空格/退格低音、其余不响
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === " ") sfx.thock();
      else if (e.key === "Backspace") sfx.tick(true);
      else if (e.key.length === 1) sfx.tick();
    }
    if (e.key === "Enter") { e.preventDefault(); qState.done ? nextQuestion() : submit(); }
    else if (e.ctrlKey && e.key === "'") { e.preventDefault(); speak(item.en); }
    else if (e.ctrlKey && (e.key === ";" || e.key === ":")) { e.preventDefault(); revealAns(); }
    else if (e.ctrlKey && (e.key === "m" || e.key === "M")) { e.preventDefault(); masterCurrent(); }
    else if (e.ctrlKey && (e.key === "n" || e.key === "N")) { e.preventDefault(); toggleStar(); }
  });
  // 长句自动换行长高：内容多于一行时输入框跟着变高，前面打的始终可见
  const autoGrow = () => { input.style.height = "auto"; input.style.height = input.scrollHeight + "px"; };
  autoGrow();
  input.addEventListener("input", () => {
    // 粘贴/软键盘可能带进换行，统一替换成空格
    if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/[\r\n]+/g, " ");
    autoGrow();
    if (errBox.dataset.state === "wrong") { errBox.className = "err-box"; errBox.innerHTML = ""; errBox.dataset.state = ""; input.classList.remove("bad"); }
  });

  document.getElementById("submit").addEventListener("click", () => qState.done ? nextQuestion() : submit());
  document.getElementById("reveal").addEventListener("click", revealAns);
  document.getElementById("master").addEventListener("click", masterCurrent);
  document.getElementById("star-btn").addEventListener("click", toggleStar);
  document.getElementById("quit").addEventListener("click", () => navigate(""));
  const hintBtn = document.getElementById("hint-btn");
  if (hintBtn) hintBtn.addEventListener("click", () => {
    hintBtn.remove();
    document.getElementById("hint-text").classList.remove("hint-hidden");
    input.focus();
  });

  function toggleStar() {
    const on = toggleNew(item);
    const btn = document.getElementById("star-btn");
    if (btn) { btn.textContent = on ? "★" : "☆"; btn.classList.toggle("on", on); }
    toast(on ? "已加入生词本" : "已移出生词本");
  }
  if (audio) {
    document.getElementById("speak-btn").addEventListener("click", () => speak(item.en));
    document.getElementById("slow").addEventListener("click", () => speak(item.en, Math.max(0.5, settings.rate * 0.6)));
    setTimeout(() => speak(item.en), 250);
  } else {
    document.getElementById("say").addEventListener("click", () => speak(item.en));
  }

  function record(good, val, gaveUp) {
    if (qState.graded) return;
    qState.graded = true;
    session.combo = good ? (session.combo || 0) + 1 : 0;
    grade(item, type, good);
    if (!session._retry) {
      recordActivity();
      session.results.push({ en: item.en, zh: item.zh, ok: good, input: val, gaveUp });
      if (!good) session.requeue.push({ ...item, _type: type });
    }
  }

  function submit() {
    const val = input.value;
    if (!val.trim()) return;
    const ok = isCorrect(val, item.en);
    record(ok, val, false);
    if (ok) correctFlash(); else showWrong(val);
  }

  function correctFlash() {
    qState.done = true;
    const combo = session.combo || 1;
    if (combo >= 5 && combo % 5 === 0) sfx.fanfare(); else sfx.correct(combo);
    input.readOnly = true;
    input.classList.remove("bad"); input.classList.add("good");
    errBox.dataset.state = "";
    errBox.className = "err-box ok show";
    const comboTag = combo >= 2 ? ` · <span class="combo-tag">🔥 连击 ${combo}</span>` : "";
    errBox.innerHTML = `✓ 正确${item.ipa ? ` · <span class="ipa-inline">${escapeHtml(item.ipa)}</span>` : ""}${comboTag}`;
    if (combo >= 2) showComboPop(combo);
    if (settings.autoNext) setTimeout(() => { if (qState.done) nextQuestion(); }, combo >= 5 && combo % 5 === 0 ? 900 : 600);
    else errBox.innerHTML += `　<span class="cont-hint">按回车继续</span>`;
  }
  function showComboPop(combo) {
    const el = document.getElementById("combo-pop");
    if (!el) return;
    el.textContent = combo >= 10 ? `🔥🔥 ${combo} 连击！` : `🔥 ${combo} 连击`;
    el.className = "combo-pop show";
    setTimeout(() => { el.className = "combo-pop"; }, 700);
  }

  function showWrong(val) {
    sfx.wrong();
    input.classList.add("bad", "shake");
    setTimeout(() => input.classList.remove("shake"), 400);
    errBox.dataset.state = "wrong";
    errBox.className = "err-box wrong show";
    errBox.innerHTML = wrongDiagnosis(val, item.en);
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
  }

  function revealAns() {
    if (qState.done) return;
    record(false, input.value, true);
    qState.done = true;
    input.readOnly = true;
    errBox.dataset.state = "";
    errBox.className = "err-box show reveal-inline";
    errBox.innerHTML =
      `<div class="ans-line">${escapeHtml(item.en)}</div>` +
      (item.ipa ? `<div class="ipa">${escapeHtml(item.ipa)}</div>` : "") +
      `<div class="reveal-zh">${escapeHtml(item.zh || "")}</div>` +
      (input.value.trim() ? `<div class="your-input">你打的：<span>${renderDiff(input.value, item.en)}</span></div>` : "") +
      `<button class="btn-primary block" id="cont">继续 (回车)</button>`;
    speak(item.en);
    document.getElementById("cont").addEventListener("click", nextQuestion);
  }
}

function wrongDiagnosis(inputRaw, target) {
  const a = inputRaw.replace(/\s+$/, "");
  const ca = settings.lenient ? a.toLowerCase() : a;
  const ct = settings.lenient ? target.toLowerCase() : target;
  let k = 0; const min = Math.min(ca.length, ct.length);
  while (k < min && ca[k] === ct[k]) k++;
  let msg;
  if (k < min) {
    const w = a[k] === " " ? "空格" : `“${escapeHtml(a[k])}”`;
    const r = target[k] === " " ? "空格" : `“${escapeHtml(target[k])}”`;
    msg = `第 <b>${k + 1}</b> 个字符起不对：你打的是 ${w}，应该是 ${r}`;
  } else if (ca.length < ct.length) {
    msg = `前 ${k} 个字符对了，但<b>还没打完</b>（还差 ${ct.length - ca.length} 个字符）`;
  } else {
    msg = `前面对了，但<b>多打了</b> ${ca.length - ct.length} 个字符`;
  }
  return `<div class="diag">✗ ${msg}</div>
          <div class="your-diff">${renderDiff(a, target)}</div>
          <div class="diag-hint">改一改再按回车，或按 Ctrl+; 看答案</div>`;
}

function masterCurrent() {
  markMastered(session.deck[session.i], currentType());
  toast("已标记掌握，不再出现");
  nextQuestion();
}

/* ---------- 听力三阶段（盲听 → 慢听 → 字幕，不打字） ---------- */
function startListen() {
  const deck = buildDeck("sentence", settings.count);
  if (!deck.length) { toast("没有可练的句子"); return; }
  session = { mode: "listen3", deck, i: 0, stage: 0, originalTotal: deck.length, results: [], requeue: [], _retry: false };
  renderListen();
}
function renderListen() {
  window.onkeydown = null;
  const item = session.deck[session.i];
  const total = session.deck.length;
  const stages = [
    { name: "盲听", hint: "只听，不看字幕，先抓大意", slow: false },
    { name: "慢听", hint: "放慢速度，听清每个词", slow: true },
    { name: "字幕", hint: "对照字幕，再听一遍", slow: false },
  ];
  const st = stages[session.stage];
  const rate = st.slow ? Math.max(0.5, settings.rate * 0.6) : settings.rate;
  const last = session.stage >= 2;

  show(`
    <div class="quiz">
      <div class="quiz-top">
        <button class="icon-btn" id="quit">✕</button>
        <div class="progress-bar"><div class="progress-fill" style="width:${session.i / total * 100}%"></div></div>
        <span class="counter">${session.i + 1}/${total}</span>
      </div>
      <div class="stage">
        <div class="type-tag">听力 · ${st.name}（${session.stage + 1}/3）</div>
        <button class="speaker" id="speak-btn"><span class="sp-icon">🔊</span><span class="sp-hint">点击 / Ctrl+' 播放</span></button>
        <div class="hint">${st.hint}</div>
        ${last ? `<div class="ans-line sub">${escapeHtml(item.en)}</div><div class="reveal-zh">${escapeHtml(item.zh || "")}</div>` : ""}
      </div>
      <div class="assist-row">
        <button class="assist" id="replay">🔊 再播</button>
        <button class="assist primary" id="go">${last ? '下一句 (回车)' : '下一步：' + stages[session.stage + 1].name}</button>
      </div>
    </div>
  `);
  const play = () => speak(item.en, rate);
  document.getElementById("quit").addEventListener("click", () => navigate(""));
  document.getElementById("speak-btn").addEventListener("click", play);
  document.getElementById("replay").addEventListener("click", play);
  const go = () => {
    if (last) {
      recordActivity();
      session.i++; session.stage = 0;
      if (session.i < total) renderListen(); else renderListenDone();
    } else { session.stage++; renderListen(); }
  };
  document.getElementById("go").addEventListener("click", go);
  window.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); go(); }
    else if (e.ctrlKey && e.key === "'") { e.preventDefault(); play(); }
  };
  setTimeout(play, 250);
}
function renderListenDone() {
  window.onkeydown = null;
  show(`
    <div class="home center">
      <h1>👂 听完啦</h1>
      <p class="subtitle">这一轮听了 ${session.originalTotal} 句　·　🔥 连续 ${currentStreak()} 天</p>
      <div class="reveal-actions">
        <button class="btn-ghost" id="home">返回首页</button>
        <button class="btn-primary" id="again">再来一轮</button>
      </div>
    </div>
  `);
  document.getElementById("home").addEventListener("click", () => navigate(""));
  document.getElementById("again").addEventListener("click", startListen);
}

function renderDiff(input, target) {
  const inp = input;
  const cmpI = settings.lenient ? input.toLowerCase() : input;
  const cmpT = settings.lenient ? target.toLowerCase() : target;
  let html = "";
  for (let k = 0; k < inp.length; k++) {
    const ch = inp[k] === " " ? "␣" : escapeHtml(inp[k]);
    html += `<span class="${cmpI[k] === cmpT[k] ? "c-ok" : "c-bad"}">${ch}</span>`;
  }
  return html;
}

function nextQuestion() {
  window.onkeydown = null;
  session.i++;
  if (session.i < session.deck.length) {
    renderQuestion();
  } else if (session.requeue.length) {
    session.deck = session.requeue;
    session.requeue = [];
    session.i = 0;
    session._retry = true;
    renderRetryIntro();
  } else {
    renderSummary();
  }
}

function renderRetryIntro() {
  show(`
    <div class="home center">
      <h1>🔁 再来一遍错的</h1>
      <p class="subtitle">刚才有 ${session.deck.length} 条没答对，趁热再打一次，记得更牢。</p>
      <button class="btn-primary" id="go">开始 (回车)</button>
    </div>
  `);
  const go = () => { window.onkeydown = null; renderQuestion(); };
  document.getElementById("go").addEventListener("click", go);
  window.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); go(); } };
}

function renderSummary() {
  window.onkeydown = null;
  const correct = session.results.filter(r => r.ok).length;
  const total = session.results.length;
  const wrongOnes = session.results.filter(r => !r.ok);
  const cur = currentStreak();
  const perfect = total > 0 && correct === total;

  if (perfect) { const m = loadMeta(); m.perfectRounds = (m.perfectRounds || 0) + 1; saveMeta(m); }
  const newBadges = checkAchievements(); // 解锁的会自动 toast

  show(`
    <div class="home">
      <h1>${perfect ? '🎉 全对！' : '📊 本轮小结'}</h1>
      <div class="summary-score">
        <div class="ring ${perfect ? 'perfect' : ''}" style="--pct:${total ? correct/total*100 : 0}"><span>${total ? Math.round(correct/total*100) : 0}%</span></div>
        <p>${correct} / ${total} 正确　·　🔥 连续 ${cur} 天</p>
      </div>
      ${wrongOnes.length ? `
        <div class="wrong-list">
          <h3>需要再看看（已进复习队列）</h3>
          ${dedupe(wrongOnes).map(r => `<div class="wrong-item"><b>${escapeHtml(r.en)}</b><small>${escapeHtml(r.zh||"")}</small></div>`).join("")}
        </div>` : `<p class="all-good">这一轮很稳，继续保持！</p>`}
      <div class="reveal-actions">
        <button class="btn-ghost" id="home">返回首页</button>
        <button class="btn-ghost" id="share-card">📤 成绩卡</button>
        <button class="btn-primary" id="again">再来一轮</button>
      </div>
    </div>
  `);
  if (perfect) { sfx.fanfare(); confetti(); }
  document.getElementById("home").addEventListener("click", () => navigate(""));
  document.getElementById("again").addEventListener("click", () => startSession(session.mode));
  const modeLabel = session.mode === "review" ? "错题复习" : (MODE_INFO[session.mode] || {}).label || "听写";
  document.getElementById("share-card").addEventListener("click", () => showShareCard({
    badge: perfect ? "PERFECT ROUND" : "DAILY PRACTICE",
    pct: total ? Math.round(correct / total * 100) : 0,
    centerLabel: "正确率",
    stats: [
      { v: `${correct}/${total}`, l: "答对题数" },
      { v: `${cur} 天`, l: "连续打卡" },
      { v: modeLabel, l: "练习模式" },
    ],
  }));
}

/* 全对撒花 */
function confetti() {
  const wrap = document.createElement("div");
  wrap.className = "confetti";
  const colors = ["#4f8cff", "#35d07f", "#ffb020", "#ff5c5c", "#39d353"];
  for (let i = 0; i < 60; i++) {
    const p = document.createElement("i");
    p.style.left = Math.random() * 100 + "vw";
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = (Math.random() * 0.5) + "s";
    p.style.animationDuration = (1.6 + Math.random() * 1.2) + "s";
    wrap.appendChild(p);
  }
  document.body.appendChild(wrap);
  setTimeout(() => wrap.remove(), 3200);
}

/* ============================================================
   成绩分享卡：Canvas 绘制一张可保存 / 系统分享的图片
   ============================================================ */
function drawShareCard({ badge, pct, centerLabel, stats }) {
  const W = 1080, H = 1350;
  const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");

  // 背景 + Aurora 光晕
  ctx.fillStyle = "#07070d"; ctx.fillRect(0, 0, W, H);
  const orb = (x, y, r, color) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color); g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  };
  orb(140, 160, 640, "rgba(67,39,184,.6)");
  orb(960, 300, 560, "rgba(0,95,138,.55)");
  orb(540, 1250, 660, "rgba(109,27,100,.45)");

  // 顶部细网格
  ctx.strokeStyle = "rgba(255,255,255,.05)"; ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 72) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 480); ctx.stroke(); }
  for (let y = 0; y <= 480; y += 72) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  const mono = '"JetBrains Mono", "SF Mono", Menlo, monospace';
  const sans = '"Space Grotesk", -apple-system, "PingFang SC", sans-serif';
  const grad = ctx.createLinearGradient(0, 0, W, 0);
  grad.addColorStop(0, "#7c5cff"); grad.addColorStop(1, "#00e0ff");

  // 品牌
  ctx.textAlign = "center";
  ctx.font = `700 76px ${sans}`;
  ctx.fillStyle = grad;
  ctx.fillText("EchoType", W / 2, 170);
  ctx.font = `400 32px ${sans}`;
  ctx.fillStyle = "rgba(238,240,250,.65)";
  ctx.fillText("英 语 听 写 训 练", W / 2, 228);

  // 徽标胶囊
  ctx.font = `600 30px ${mono}`;
  const bw = ctx.measureText(badge).width + 76;
  ctx.strokeStyle = "rgba(0,224,255,.5)"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.roundRect((W - bw) / 2, 296, bw, 68, 34); ctx.stroke();
  ctx.fillStyle = "#00e0ff";
  ctx.fillText(badge, W / 2, 342);

  // 中央圆环 + 百分比
  const cx = W / 2, cy = 660, R = 210;
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(255,255,255,.08)"; ctx.lineWidth = 34;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  const ringGrad = ctx.createLinearGradient(cx - R, cy, cx + R, cy);
  ringGrad.addColorStop(0, "#7c5cff"); ringGrad.addColorStop(1, "#00e0ff");
  ctx.strokeStyle = ringGrad;
  ctx.shadowColor = "rgba(124,92,255,.7)"; ctx.shadowBlur = 40;
  ctx.beginPath(); ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.02, pct / 100)); ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.font = `800 130px ${mono}`;
  ctx.fillStyle = "#eef0fa";
  ctx.fillText(pct + "%", cx, cy + 30);
  ctx.font = `400 34px ${sans}`;
  ctx.fillStyle = "rgba(238,240,250,.6)";
  ctx.fillText(centerLabel, cx, cy + 96);

  // 数据行（三张玻璃小卡）
  const cardW = 296, cardH = 170, gap = 26, y0 = 968;
  const x0 = (W - cardW * 3 - gap * 2) / 2;
  stats.forEach((s, i) => {
    const x = x0 + i * (cardW + gap);
    ctx.fillStyle = "rgba(255,255,255,.05)";
    ctx.strokeStyle = "rgba(255,255,255,.12)"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.roundRect(x, y0, cardW, cardH, 24); ctx.fill(); ctx.stroke();
    ctx.font = `700 52px ${mono}`;
    ctx.fillStyle = "#eef0fa";
    ctx.fillText(String(s.v), x + cardW / 2, y0 + 82);
    ctx.font = `400 28px ${sans}`;
    ctx.fillStyle = "rgba(238,240,250,.55)";
    ctx.fillText(s.l, x + cardW / 2, y0 + 134);
  });

  // 底部
  const d = new Date();
  ctx.font = `400 28px ${mono}`;
  ctx.fillStyle = "rgba(238,240,250,.45)";
  ctx.fillText(todayStr(d), W / 2, 1218);
  ctx.font = `400 30px ${sans}`;
  ctx.fillStyle = "rgba(238,240,250,.6)";
  ctx.fillText("把英语听写进肌肉记忆 · " + REPO_URL.replace("https://", ""), W / 2, 1278);
  return cv;
}

function showShareCard(data) {
  let cv;
  try { cv = drawShareCard(data); } catch { toast("生成分享卡失败"); return; }
  const overlay = document.createElement("div");
  overlay.className = "share-overlay";
  overlay.innerHTML = `<div class="share-box">
    <img src="${cv.toDataURL("image/png")}" alt="EchoType 成绩卡">
    <div class="share-actions">
      <button class="btn-ghost" id="share-close">关闭</button>
      <button class="btn-primary" id="share-save">保存 / 分享图片</button>
    </div>
    <div class="share-tip">保存后发给朋友；手机上可直接调起系统分享</div>
  </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
  overlay.querySelector("#share-close").addEventListener("click", () => overlay.remove());
  overlay.querySelector("#share-save").addEventListener("click", async () => {
    const blob = await new Promise(r => cv.toBlob(r, "image/png"));
    if (!blob) { toast("导出失败"); return; }
    const file = new File([blob], `EchoType-${todayStr()}.png`, { type: "image/png" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: "EchoType 成绩卡" }); return; } catch {}
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("已保存成绩卡图片");
  });
}
function dedupe(arr) {
  const seen = new Set(); const out = [];
  for (const r of arr) { if (!seen.has(r.en)) { seen.add(r.en); out.push(r); } }
  return out;
}

/* ============================================================
   9. 错题本
   ============================================================ */
let bookFilter = "all"; // all | due
function renderBook() {
  const now = Date.now();
  const all = Object.values(progress).filter(r => r.wrong > 0 && !r.mastered)
    .sort((a, b) => (a.box - b.box) || (b.wrong - a.wrong));
  const dueList = all.filter(r => r.due <= now);
  const masteredCount = Object.values(progress).filter(r => r.mastered).length;
  const list = bookFilter === "due" ? dueList : all;

  const stats = `<div class="book-stats">
      <div class="bstat"><b>${all.length}</b><span>错词总数</span></div>
      <div class="bstat"><b class="${dueList.length ? 'due' : ''}">${dueList.length}</b><span>待复习</span></div>
      <div class="bstat"><b>${masteredCount}</b><span>已掌握</span></div>
    </div>`;

  const tabs = `<div class="book-tabs">
      <button class="btab ${bookFilter === 'all' ? 'on' : ''}" data-f="all">全部 ${all.length}</button>
      <button class="btab ${bookFilter === 'due' ? 'on' : ''}" data-f="due">待复习 ${dueList.length}</button>
    </div>`;

  const grid = list.length
    ? `<div class="book-grid">${list.map(r => {
        const tag = r.due <= now ? '<span class="tag-due">待复习</span>' : `<span class="tag-wait">${boxLabel(r)}</span>`;
        return `<div class="wcard">
          <div class="wcard-top"><b>${escapeHtml(r.en)}</b><button class="mini-speak" data-en="${escapeHtml(r.en)}" title="发音">🔊</button></div>
          <div class="wcard-zh">${escapeHtml(r.zh || "")}</div>
          <div class="wcard-foot">
            <span class="dots" title="熟练度">${boxDots(r.box)}</span>
            <span class="wc">错${r.wrong}·对${r.correct}</span>
            ${tag}
            <button class="mini-master" data-key="${escapeHtml(r.type + '::' + r.en)}">✓ 掌握</button>
          </div>
        </div>`;
      }).join("")}</div>`
    : `<div class="empty-state">${bookFilter === 'due' ? '没有到期要复习的错词 🎉' : '还没有错题，去练几轮吧～'}</div>`;

  const startBtn = dueList.length ? `<button class="btn-primary" id="book-start">🔁 开始复习 ${Math.min(dueList.length, settings.count)} 条</button>` : "";
  const resetBtn = (all.length || masteredCount) ? `<button class="btn-ghost danger-ghost" id="reset">清空所有进度</button>` : "";

  show(pageShell("📒 错题本", "答错的词会自动进这里，按遗忘曲线在你快忘时提醒复习。",
    stats + tabs + grid + `<div class="book-actions">${startBtn}${resetBtn}</div>`, "book"));

  wirePage();
  document.querySelectorAll(".btab").forEach(b => b.addEventListener("click", () => { bookFilter = b.dataset.f; renderBook(); }));
  document.querySelectorAll(".mini-speak").forEach(b => b.addEventListener("click", () => speak(b.dataset.en)));
  document.querySelectorAll(".mini-master").forEach(b => b.addEventListener("click", () => {
    if (progress[b.dataset.key]) { progress[b.dataset.key].mastered = true; progress[b.dataset.key].due = 0; saveProgress(); renderBook(); }
  }));
  const start = document.getElementById("book-start");
  if (start) start.addEventListener("click", () => startSession("review"));
  const reset = document.getElementById("reset");
  if (reset) reset.addEventListener("click", () => {
    if (confirm("确定清空所有练习进度和错题吗？此操作不可恢复。")) { progress = {}; saveProgress(); navigate(""); }
  });
}
function boxDots(box) { let s = ""; for (let i = 0; i < BOX_INTERVALS.length - 1; i++) s += i < box ? "●" : "○"; return s; }
function boxLabel(r) { const d = Math.ceil((r.due - Date.now()) / 86400000); return d <= 0 ? "今天" : d + "天后"; }

/* ============================================================
   9.7 统计页：关键数据 + 全年练习热力图
   ============================================================ */
function heatLevel(c) { return !c ? 0 : c < 5 ? 1 : c < 10 ? 2 : c < 20 ? 3 : 4; }
function heatStats() {
  const days = Object.keys(streak.history).filter(k => streak.history[k] > 0).sort();
  let longest = 0, run = 0, prev = null;
  days.forEach(d => { run = (prev && daysBetween(prev, d) === 1) ? run + 1 : 1; longest = Math.max(longest, run); prev = d; });
  const t = todayStr();
  let weekSum = 0, monthSum = 0;
  Object.entries(streak.history).forEach(([d, c]) => {
    const diff = daysBetween(d, t);
    if (diff >= 0 && diff < 7) weekSum += c;
    if (d.slice(0, 7) === t.slice(0, 7)) monthSum += c;
  });
  return { activeDays: days.length, longest, weekSum, monthSum };
}
function heatmapHtml() {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  let start = new Date(today); start.setDate(start.getDate() - 7 * 52);
  while (start.getDay() !== 0) start.setDate(start.getDate() - 1);
  const cols = [];
  const cur = new Date(start);
  while (cur <= today) {
    const col = { first: new Date(cur), cells: [] };
    for (let i = 0; i < 7; i++) {
      if (cur > today) col.cells.push(null);
      else { const ds = todayStr(cur); col.cells.push({ ds, c: streak.history[ds] || 0 }); }
      cur.setDate(cur.getDate() + 1);
    }
    cols.push(col);
  }
  let lastM = -1;
  const monthsRow = cols.map(col => {
    const m = col.first.getMonth();
    let lab = ""; if (m !== lastM) { lab = (m + 1) + "月"; lastM = m; }
    return `<div class="hm-mcell">${lab}</div>`;
  }).join("");
  const wdCol = ["", "一", "", "三", "", "五", ""].map(w => `<div class="hm-wd">${w}</div>`).join("");
  const body = cols.map(col => `<div class="hm-col">${col.cells.map(d =>
    d ? `<div class="hm-cell h${heatLevel(d.c)}" title="${d.ds}：${d.c} 题"></div>` : `<div class="hm-cell empty"></div>`
  ).join("")}</div>`).join("");
  return `<div class="heatmap"><div class="hm-inner">
      <div class="hm-months">${monthsRow}</div>
      <div class="hm-row"><div class="hm-weekdays">${wdCol}</div><div class="hm-body">${body}</div></div>
      <div class="hm-legend">少 <span class="hm-cell h0"></span><span class="hm-cell h1"></span><span class="hm-cell h2"></span><span class="hm-cell h3"></span><span class="hm-cell h4"></span> 多</div>
    </div></div>`;
}
/* ---------- 成就徽章 ---------- */
const ACHIEVEMENTS = [
  { id: "start",     icon: "🌱", title: "起步",     desc: "完成第一题",      test: c => c.totalAnswers >= 1 },
  { id: "streak3",   icon: "🔥", title: "三日不辍", desc: "连续练习 3 天",   test: c => c.longest >= 3 },
  { id: "streak7",   icon: "🔥", title: "一周坚持", desc: "连续练习 7 天",   test: c => c.longest >= 7 },
  { id: "streak30",  icon: "🏔️", title: "月度铁人", desc: "连续练习 30 天",  test: c => c.longest >= 30 },
  { id: "m10",       icon: "📗", title: "小有积累", desc: "掌握 10 个词",    test: c => c.mastered >= 10 },
  { id: "m100",      icon: "📚", title: "百词斩",   desc: "掌握 100 个词",   test: c => c.mastered >= 100 },
  { id: "m500",      icon: "🎓", title: "词汇大师", desc: "掌握 500 个词",   test: c => c.mastered >= 500 },
  { id: "a100",      icon: "⌨️", title: "勤学",     desc: "累计答题 100",    test: c => c.totalAnswers >= 100 },
  { id: "a1000",     icon: "💪", title: "千锤百炼", desc: "累计答题 1000",   test: c => c.totalAnswers >= 1000 },
  { id: "perfect1",  icon: "🎯", title: "完美一轮", desc: "一轮全部答对",    test: c => c.perfectRounds >= 1 },
  { id: "perfect10", icon: "👑", title: "十全十美", desc: "全对 10 轮",      test: c => c.perfectRounds >= 10 },
];
function achieveCtx() {
  const s = computeStats();
  const totalAnswers = Object.values(progress).reduce((n, r) => n + r.correct + r.wrong, 0);
  const meta = loadMeta();
  return { totalAnswers, mastered: s.mastered, longest: heatStats().longest, perfectRounds: meta.perfectRounds || 0 };
}
function checkAchievements() {
  const ctx = achieveCtx();
  const unlocked = ACHIEVEMENTS.filter(a => a.test(ctx)).map(a => a.id);
  const meta = loadMeta();
  const prev = new Set(meta.badges || []);
  const fresh = unlocked.filter(id => !prev.has(id));
  meta.badges = unlocked; saveMeta(meta);
  fresh.forEach(id => { const a = ACHIEVEMENTS.find(x => x.id === id); if (a) toast(`🏅 解锁成就：${a.title}`); });
  return unlocked;
}

function renderStats() {
  const s = computeStats();
  const hs = heatStats();
  const cur = currentStreak();
  const totalAnswers = Object.values(progress).reduce((n, r) => n + r.correct + r.wrong, 0);
  const unlocked = new Set(checkAchievements());
  const cards = [
    ["🔥", cur, "当前连续 (天)"],
    ["🏆", hs.longest, "最长连续 (天)"],
    ["📅", hs.activeDays, "累计练习 (天)"],
    ["⌨️", totalAnswers, "累计答题"],
    ["🎯", s.attempts ? s.accuracy + "%" : "—", "总正确率"],
    ["✅", s.mastered, "已掌握词数"],
  ];
  const badges = ACHIEVEMENTS.map(a => {
    const got = unlocked.has(a.id);
    return `<div class="badge ${got ? 'got' : 'locked'}" title="${a.desc}">
      <span class="badge-ico">${a.icon}</span>
      <b>${a.title}</b>
      <small>${a.desc}</small>
    </div>`;
  }).join("");
  const body = `
    <div class="stat-cards">${cards.map(([i, v, l]) => `<div class="scard"><span class="sc-ico">${i}</span><b>${v}</b><span class="sc-label">${l}</span></div>`).join("")}</div>
    <h2 class="section-title stat-sec">练习热力图</h2>
    <p class="section-sub">过去一年每天的练习量　·　本周 ${hs.weekSum} 题 · 本月 ${hs.monthSum} 题</p>
    ${heatmapHtml()}
    <h2 class="section-title stat-sec" style="margin-top:44px">成就徽章 <span class="badge-count">${unlocked.size}/${ACHIEVEMENTS.length}</span></h2>
    <div class="badge-grid">${badges}</div>
    <div class="book-actions"><button class="btn-primary" id="stats-share">📤 生成我的战绩卡</button></div>`;
  show(pageShell("📊 我的统计", "看看你坚持了多久、练了多少——每一格都是你练过的一天。", body, "stats"));
  wirePage();
  document.getElementById("stats-share").addEventListener("click", () => showShareCard({
    badge: "MY RECORD",
    pct: s.attempts ? s.accuracy : 0,
    centerLabel: "总正确率",
    stats: [
      { v: totalAnswers, l: "累计答题" },
      { v: `${hs.longest} 天`, l: "最长连续" },
      { v: s.mastered, l: "已掌握词数" },
    ],
  }));
  // 热力图默认滚到最右（今天），而不是一年前
  const hm = document.querySelector(".heatmap");
  if (hm) hm.scrollLeft = hm.scrollWidth;
}

/* ============================================================
   9.5 词库浏览：翻看 / 搜索 / 听发音 / 标记掌握
   ============================================================ */
let dictState = { bank: "", q: "", limit: 60 };

/* 句库作为一个特殊"词库"出现在浏览页（type=sentence，掌握标记互通） */
function dictBank() {
  if (dictState.bank === "sentences") return { id: "sentences", name: "句库", words: SENTENCES, type: "sentence" };
  const b = getBank(dictState.bank);
  return { ...b, type: "word" };
}
function dictFiltered() {
  const bank = dictBank();
  const q = dictState.q.trim().toLowerCase();
  const filtered = q
    ? bank.words.filter(w => w.en.toLowerCase().includes(q) || (w.zh || "").toLowerCase().includes(q))
    : bank.words;
  return { bank, q, filtered };
}
function dictCard(w, type) {
  const mastered = isMastered(w, type);
  return `<div class="wcard ${mastered ? 'mastered' : ''}">
    <div class="wcard-top"><b>${escapeHtml(w.en)}</b><button class="mini-speak" data-en="${escapeHtml(w.en)}" title="发音">🔊</button></div>
    ${w.ipa ? `<div class="wcard-ipa">${escapeHtml(w.ipa)}</div>` : ""}
    <div class="wcard-zh">${escapeHtml(w.zh || "")}</div>
    <div class="wcard-foot">
      ${mastered ? '<span class="tag-ok">已掌握</span>' : ''}
      <button class="mini-master" data-en="${escapeHtml(w.en)}" data-zh="${escapeHtml(w.zh || "")}" data-type="${type}">${mastered ? '↩ 取消掌握' : '✓ 标记掌握'}</button>
    </div>
  </div>`;
}
function dictResultsHtml() {
  const { bank, q, filtered } = dictFiltered();
  const shown = filtered.slice(0, dictState.limit);
  const unit = bank.type === "sentence" ? "句" : "词";
  const count = `<div class="dict-count">${bank.name}：共 ${bank.words.length} ${unit}${q ? `，匹配 ${filtered.length} 个` : ''}，已显示 ${shown.length}</div>`;
  const grid = shown.length
    ? `<div class="book-grid">${shown.map(w => dictCard(w, bank.type)).join("")}</div>`
    : `<div class="empty-state">没找到匹配「${escapeHtml(dictState.q)}」的内容</div>`;
  const more = filtered.length > shown.length
    ? `<div class="book-actions"><button class="btn-ghost" id="dict-more">显示更多（还有 ${filtered.length - shown.length} 个）</button></div>` : "";
  return count + grid + more;
}
function bindDictResults() {
  document.querySelectorAll("#dict-results .mini-speak").forEach(b => b.addEventListener("click", () => speak(b.dataset.en)));
  document.querySelectorAll("#dict-results .mini-master").forEach(b => b.addEventListener("click", () => {
    const r = recOf({ en: b.dataset.en, zh: b.dataset.zh }, b.dataset.type || "word");
    r.mastered = !r.mastered; if (r.mastered) r.due = 0;
    saveProgress(); updateDictResults();
  }));
  const more = document.getElementById("dict-more");
  if (more) more.addEventListener("click", () => { dictState.limit += 100; updateDictResults(); });
}
function updateDictResults() {
  const el = document.getElementById("dict-results");
  if (el) { el.innerHTML = dictResultsHtml(); bindDictResults(); }
}
function renderDict() {
  const banks = getWordBanks();
  if (dictState.bank !== "sentences" && !banks.some(b => b.id === dictState.bank))
    dictState.bank = banks.some(b => b.id === settings.bank) ? settings.bank : "ielts_full";
  const chips = banks.map(b => `<button class="chip ${b.id === dictState.bank ? 'on' : ''}" data-dbank="${b.id}">${b.name}<small>${b.words.length}</small></button>`).join("")
    + `<button class="chip ${dictState.bank === 'sentences' ? 'on' : ''}" data-dbank="sentences">句库<small>${SENTENCES.length}</small></button>`;
  const body = `
    <div class="bank-chips">${chips}</div>
    <div class="dict-search"><input id="dict-q" class="dict-input" placeholder="🔍 搜索英文或中文…" value="${escapeHtml(dictState.q)}" autocomplete="off" spellcheck="false"></div>
    <div id="dict-results">${dictResultsHtml()}</div>`;
  show(pageShell("📖 词库浏览", "翻看、搜索词库里的单词和句子；点 🔊 听发音，标记掌握后不再出现在练习里。", body, "dict"));
  wirePage();
  document.querySelectorAll("[data-dbank]").forEach(b => b.addEventListener("click", () => { dictState.bank = b.dataset.dbank; dictState.limit = 60; renderDict(); }));
  const qi = document.getElementById("dict-q");
  qi.addEventListener("input", () => { dictState.q = qi.value; dictState.limit = 60; updateDictResults(); });
  bindDictResults();
}

/* ---------- 启动：哈希路由 ---------- */
window.addEventListener("hashchange", router);
router();

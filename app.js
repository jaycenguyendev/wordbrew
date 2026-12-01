const SLICES = 40;
const STAGGER = 13;
const CONCURRENCY = 3;
const DECKS_KEY = "wordbrew:decks";
const CURRENT_KEY = "wordbrew:current";
const CACHE_PREFIX = "wordbrew:lookup:";
const ICON_SPEAK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';
const MISSING_MEANING = "Chưa có nghĩa — bấm sửa để thêm";

const HERO_SAMPLES = [
  { word: "resilient", pos: "adjective", ipa: "/rɪˈzɪl.jənt/", vi: "kiên cường, mau phục hồi" },
  { word: "journey", pos: "noun", ipa: "/ˈdʒɜː.ni/", vi: "chuyến đi, hành trình" },
  { word: "eloquent", pos: "adjective", ipa: "/ˈel.ə.kwənt/", vi: "có tài hùng biện" },
];

const $ = (id) => document.getElementById(id);

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
};

let decks = store.get(DECKS_KEY, []);
let currentId = store.get(CURRENT_KEY, null);
let queue = [];
let sessionTotal = 0;
let busy = false;
let generating = false;

const saveDecks = () => store.set(DECKS_KEY, decks);
const currentDeck = () => decks.find((d) => d.id === currentId) || null;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function decodeEntities(s) {
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}

function wordPattern(word) {
  const tokens = word.trim().split(/\s+/).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\w*");
  return new RegExp("\\b(" + tokens.join("(?:\\s+\\w+)?\\s+") + ")\\b", "i");
}

function highlight(sentence, word) {
  return esc(sentence).replace(wordPattern(word), "<mark>$1</mark>");
}

const VI_CHARS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const NUMBER_LINE = /^\d+\s*[.)]?$/;
const IPA_LINE = /^[\/\[].+[\/\]]$/;

function isStructured(text) {
  const lines = text.split(/\r?\n/).map((s) => s.trim());
  return lines.some((l) => NUMBER_LINE.test(l) || /^\d+\s*[.)]\s+\S/.test(l)) || lines.some((l) => IPA_LINE.test(l));
}

function parseBlock(lines) {
  lines = lines.slice();
  lines[0] = lines[0].replace(/^\d+\s*[.)]\s+/, "");
  const ipaIdx = lines.findIndex((l) => IPA_LINE.test(l));
  let splitAt = ipaIdx;
  if (ipaIdx < 0) {
    const viIdx = lines.findIndex((l, i) => i > 0 && VI_CHARS.test(l));
    splitAt = viIdx > 0 ? viIdx : 1;
  }
  const head = lines.slice(0, splitAt);
  const tail = ipaIdx >= 0 ? lines.slice(ipaIdx + 1) : lines.slice(splitAt);
  const [word, ...also] = head;
  const own = tail[0] || "";
  const rest = tail.slice(1);
  const exIdx = rest.findIndex((l) => !VI_CHARS.test(l));
  const ex = exIdx >= 0 ? rest[exIdx] : "";
  const exVi = exIdx >= 0 && rest[exIdx + 1] && VI_CHARS.test(rest[exIdx + 1]) ? rest[exIdx + 1] : "";
  return { word: (word || "").trim(), own, ipa: ipaIdx >= 0 ? lines[ipaIdx] : "", ex, exVi, also };
}

function parseStructured(text) {
  const blocks = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (NUMBER_LINE.test(line)) {
      cur = [];
      blocks.push(cur);
      continue;
    }
    if (/^\d+\s*[.)]\s+\S/.test(line)) {
      cur = [line];
      blocks.push(cur);
      continue;
    }
    if (!line) continue;
    if (!cur) {
      cur = [];
      blocks.push(cur);
    }
    cur.push(line);
  }
  return blocks.filter((b) => b.length).map(parseBlock);
}

function parseList(text) {
  const seen = new Set();
  const dedupe = (x) => x.word && !seen.has(x.word.toLowerCase()) && seen.add(x.word.toLowerCase());
  if (isStructured(text)) return parseStructured(text).filter(dedupe);
  return text
    .split(/[\n,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => {
      const [word, ...rest] = line.split(/\s+[-–:]\s+|\s*=\s*/);
      return { word: word.trim().toLowerCase(), own: rest.join(" - ").trim() };
    })
    .filter(dedupe);
}

async function fetchJSON(url, timeout = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function lookupDictionary(word) {
  let data;
  try {
    data = await fetchJSON("https://api.dictionaryapi.dev/api/v2/entries/en/" + encodeURIComponent(word));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  if (!Array.isArray(data) || !data.length) return null;
  const phonetics = data.flatMap((e) => e.phonetics || []);
  const ipa = data.find((e) => e.phonetic)?.phonetic || phonetics.find((p) => p.text)?.text || "";
  const audios = phonetics.map((p) => p.audio).filter(Boolean);
  const audio = audios.find((a) => /-us\.mp3$/.test(a)) || audios[0] || "";
  const meanings = data.flatMap((e) => e.meanings || []);
  const first = meanings[0];
  const pattern = wordPattern(word);
  const examples = meanings.flatMap((m) => (m.definitions || []).map((d) => d.example)).filter(Boolean);
  return {
    pos: first?.partOfSpeech || "",
    def: first?.definitions?.[0]?.definition || "",
    ipa,
    audio,
    example: examples.find((x) => pattern.test(x) && x.length >= 20) || "",
    anyExample: examples[0] || "",
  };
}

async function tatoebaExample(word) {
  const q = word.includes(" ") ? `"${word}"` : word;
  const url = "https://api.tatoeba.org/unstable/sentences?lang=eng&sort=relevance&limit=40&q=" + encodeURIComponent(q);
  const data = await fetchJSON(url);
  const pattern = wordPattern(word);
  const candidates = (data.data || []).map((s) => s.text).filter((t) => pattern.test(t));
  const good = candidates.filter((t) => t.length >= 25 && t.length <= 110);
  return (good.sort((a, b) => Math.abs(a.length - 60) - Math.abs(b.length - 60))[0]) || candidates[0] || "";
}

async function translate(text) {
  const url = "https://api.mymemory.translated.net/get?langpair=en|vi&q=" + encodeURIComponent(text);
  const data = await fetchJSON(url);
  const out = data?.responseData?.translatedText || "";
  if (data.quotaFinished || Number(data.responseStatus) !== 200 || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(out)) {
    throw new Error("translate-quota");
  }
  return decodeEntities(out);
}

async function buildCard(item) {
  const { word, own = "" } = item;
  const cacheKey = CACHE_PREFIX + word.toLowerCase();
  let info = store.get(cacheKey, null);
  if (!info && item.ex) {
    const dict = await lookupDictionary(word).catch(() => null);
    info = { pos: dict?.pos || (word.includes(" ") ? "phrase" : ""), def: dict?.def || "", ipa: dict?.ipa || "", audio: dict?.audio || "", ex: "", exVi: "", vi: "" };
  }
  if (!info) {
    const dict = await lookupDictionary(word).catch(() => null);
    let example = dict?.example || "";
    if (!example) example = await tatoebaExample(word).catch(() => "");
    if (!example) example = dict?.anyExample || "";
    let exVi = "";
    if (example) exVi = await translate(example).catch(() => "");
    info = {
      pos: dict?.pos || (word.includes(" ") ? "phrase" : ""),
      def: dict?.def || "",
      ipa: dict?.ipa || "",
      audio: dict?.audio || "",
      ex: example,
      exVi,
      vi: "",
    };
    if ((dict || example) && (!example || exVi)) store.set(cacheKey, info);
  }
  let vi = own;
  if (!vi) {
    vi = info.vi;
    if (!vi) {
      vi = await translate(word).catch(() => "");
      if (vi && vi.toLowerCase() !== word) {
        info.vi = vi;
        if (!item.ex && (info.def || info.ex)) store.set(cacheKey, info);
      } else {
        vi = "";
      }
    }
  }
  let ex = info.ex;
  let exVi = info.exVi;
  if (item.ex) {
    ex = item.ex;
    exVi = item.exVi || (await translate(item.ex).catch(() => ""));
  }
  return { id: uid(), word, ...info, ipa: item.ipa || info.ipa, ex, exVi, vi, also: item.also || [], status: "new" };
}

async function runPool(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

function speak(text) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = 0.9;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch {}
}

function playWord(card) {
  if (card.audio) {
    const a = new Audio(card.audio);
    a.play().catch(() => speak(card.word));
  } else {
    speak(card.word);
  }
}

function ridge(seed) {
  const h = [0.55, 0.35, 0.6, 0.3, 0.5, 0.4][seed % 6];
  return `<svg viewBox="0 0 200 80" preserveAspectRatio="none" aria-hidden="true"><path d="M0 80 L0 ${50 * h + 20} C30 ${30 * h + 10} 50 ${60 * h} 80 ${40 * h + 8} S130 ${10 + 20 * h} 160 ${34 * h + 14} S190 20 200 ${30 * h + 16} L200 80Z" fill="#ecdcc7"/>
  <path d="M0 80 L0 62 C40 48 70 66 110 52 S170 60 200 48 L200 80Z" fill="#d9bfa0"/><path d="M0 80 L0 70 C50 62 90 76 140 66 S190 70 200 66 L200 80Z" fill="#c4a07c"/></svg>`;
}

function faceHTML(c, n, { editable }) {
  const wordClass = c.word.length > 11 ? "tagword long" : "tagword";
  const front = `<div class="f-in"><div class="tagtop"><span>${esc(c.pos || "word")}</span><span>Nº ${String(n).padStart(2, "0")}</span></div>
    <div class="${wordClass}">${esc(c.word)}</div><div class="ipa">${esc(c.ipa)}</div><div class="ridge">${ridge(n)}</div>
    <div class="foot"><span>Chạm để lật</span><button class="icon" data-act="say-word" aria-label="Phát âm">${ICON_SPEAK}</button></div></div>`;
  const meaning = c.vi ? `<div class="mean">${esc(c.vi)}</div>` : `<div class="mean missing">${MISSING_MEANING}</div>`;
  const example = c.ex ? `<p class="ex">${highlight(c.ex, c.word)}${c.exVi ? `<span class="vi">${esc(c.exVi)}</span>` : ""}</p>` : "";
  const editBtn = editable ? `<button class="icon" data-act="edit" aria-label="Sửa thẻ">${ICON_EDIT}</button>` : "";
  const sayEx = c.ex ? `<button class="icon" data-act="say-ex" aria-label="Đọc câu ví dụ">${ICON_SPEAK}</button>` : "";
  const back = `<div class="f-in"><div class="tagtop"><span>${esc(c.word)}</span><span>Nghĩa</span></div>
    ${meaning}${c.also?.length ? `<p class="also">Cụm liên quan: ${c.also.map(esc).join(" · ")}</p>` : ""}${c.def ? `<p class="def">${esc(c.def)}</p>` : ""}${example}
    <div class="foot" style="margin-top:auto"><span>${c.ex ? "Câu ví dụ" : ""}</span><div class="acts">${editBtn}${sayEx}</div></div></div>`;
  return { front, back };
}

function makeCard(c, n, { drag = true, editable = true } = {}) {
  const { front, back } = faceHTML(c, n, { editable });
  const el = document.createElement("div");
  el.className = "card";
  el.dataset.id = c.id || "";
  let html = `<div class="shadow"></div><div class="solid"><div class="content front-solid">${front}</div><div class="content back-solid">${back}</div></div>`;
  const sliceH = (100 / SLICES).toFixed(4);
  for (let i = 0; i < SLICES; i++) {
    const inner = `style="top:${-i * 100}%;height:${SLICES * 100}%"`;
    html += `<div class="slice" style="top:${(i * 100 / SLICES).toFixed(4)}%;height:${sliceH}%"><div class="sflip" style="transition-delay:${i * STAGGER}ms">
      <div class="face front"><div class="content" ${inner}>${front}</div></div>
      <div class="face back"><div class="content" ${inner}>${back}</div></div></div></div>`;
  }
  html += '<div class="stamp good">Đã thuộc</div><div class="stamp bad">Học lại</div>';
  el.innerHTML = html;
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    e.stopPropagation();
    if (btn.dataset.act === "say-word") playWord(c);
    if (btn.dataset.act === "say-ex") speak(c.ex);
    if (btn.dataset.act === "edit") openEditor(c.id);
  });
  if (drag) attachDrag(el);
  return el;
}

function layoutSlices(el) {
  const h = el.offsetHeight;
  if (!h || el._sliceH === h) return;
  el._sliceH = h;
  el.querySelectorAll(".slice").forEach((slice, i) => {
    const top = Math.round((i * h) / SLICES);
    const bottom = Math.round(((i + 1) * h) / SLICES);
    slice.style.top = top + "px";
    slice.style.height = bottom - top + "px";
    slice.querySelectorAll(".face > .content").forEach((c) => {
      c.style.top = -top + "px";
      c.style.height = h + "px";
    });
  });
}

function flipEl(el) {
  if (!el) return;
  layoutSlices(el);
  el.classList.remove("flipping");
  void el.offsetWidth;
  el.classList.add("flipping");
  el.classList.toggle("flipped");
  clearTimeout(el._flipTimer);
  el._flipTimer = setTimeout(() => el.classList.remove("flipping"), 1000 + SLICES * STAGGER + 80);
}

function renderHero() {
  const spots = [[6, 8, -9], [54, 4, 7], [4, 56, 6]];
  HERO_SAMPLES.forEach((c, i) => {
    const [x, y, r] = spots[i];
    const box = document.createElement("div");
    box.className = "float";
    box.style.cssText = `left:${x}%;top:${y}%`;
    const mini = document.createElement("div");
    mini.className = "mini";
    mini.style.rotate = r + "deg";
    const card = makeCard(c, i + 1, { drag: false, editable: false });
    mini.appendChild(card);
    box.appendChild(mini);
    $("latte").appendChild(box);
    const canHover = matchMedia("(hover:hover)").matches;
    if (canHover) {
      mini.addEventListener("mouseenter", () => !card.classList.contains("flipped") && flipEl(card));
      mini.addEventListener("mouseleave", () => card.classList.contains("flipped") && flipEl(card));
    } else {
      mini.addEventListener("click", () => flipEl(card));
    }
  });
}

function addRow(item, i) {
  const r = document.createElement("div");
  r.className = "row loading";
  r.style.animationDelay = Math.min(i, 12) * 60 + "ms";
  r.innerHTML = `<span class="n">${String(i + 1).padStart(2, "0")}</span><span class="w">${esc(item.word)}</span><span class="dots"></span><span class="m"></span>`;
  $("rows").appendChild(r);
  return r;
}

async function generate() {
  if (generating) return;
  const items = parseList($("list").value);
  if (!items.length) {
    $("status").textContent = "Dán ít nhất một từ vào ô bên trái.";
    $("list").focus();
    return;
  }
  generating = true;
  $("gen").disabled = true;
  $("rows").innerHTML = "";
  $("bar").style.width = "0";
  $("menuSub").textContent = items.length + " từ đang pha";
  const rows = items.map(addRow);
  const cards = new Array(items.length);
  let done = 0;
  $("status").textContent = `Đang pha 0/${items.length}…`;
  await runPool(items, CONCURRENCY, async (item, i) => {
    const card = await buildCard(item).catch(() => ({ id: uid(), word: item.word, pos: "", def: "", ipa: item.ipa || "", audio: "", ex: item.ex || "", exVi: item.exVi || "", vi: item.own || "", also: item.also || [], status: "new" }));
    cards[i] = card;
    done++;
    rows[i].classList.remove("loading");
    rows[i].classList.toggle("fail", !card.vi);
    rows[i].querySelector(".m").textContent = card.vi || "chưa có nghĩa";
    $("bar").style.width = (done / items.length) * 100 + "%";
    $("status").textContent = `Đang pha ${done}/${items.length}…`;
  });
  const missing = cards.filter((c) => !c.vi).length;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const name = $("deckName").value.trim() || `Bộ thẻ ${pad(now.getDate())}/${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const deck = { id: uid(), name, createdAt: Date.now(), cards };
  decks.unshift(deck);
  saveDecks();
  $("status").textContent = `Xong — ${cards.length} thẻ` + (missing ? `, ${missing} thẻ chưa có nghĩa (lật thẻ và bấm sửa để thêm)` : "");
  $("menuSub").textContent = `${cards.length} từ · đã lưu vào "${name}"`;
  $("deckName").value = "";
  generating = false;
  $("gen").disabled = false;
  openDeck(deck.id, "all");
  $("taste").scrollIntoView({ behavior: "smooth", block: "start" });
}

function openDeck(id, mode = "all") {
  currentId = id;
  store.set(CURRENT_KEY, id);
  const deck = currentDeck();
  if (!deck) return;
  let cards = deck.cards;
  if (mode === "learning") cards = cards.filter((c) => c.status !== "known");
  if (mode === "resume") {
    const rest = cards.filter((c) => c.status === "new");
    cards = rest.length ? rest : cards;
  }
  queue = cards.map((c) => c.id);
  sessionTotal = queue.length;
  $("deckTitle").textContent = deck.name;
  $("quizDeck").textContent = `Bộ thẻ: ${deck.name} · ${deck.cards.length} từ`;
  clearStage();
  enterCard();
  renderShelf();
}

function clearStage() {
  $("stage").querySelectorAll(".card").forEach((n) => n.remove());
  $("done").classList.remove("show");
  busy = false;
}

function findCard(id) {
  return currentDeck()?.cards.find((c) => c.id === id) || null;
}

function updateCounters() {
  const deck = currentDeck();
  const all = deck ? deck.cards : [];
  $("left").textContent = queue.length;
  $("known").textContent = all.filter((c) => c.status === "known").length;
  $("unknown").textContent = all.filter((c) => c.status === "learning").length;
  $("empty").classList.toggle("hide", !!deck);
}

function enterCard({ animate = true, flipped = false } = {}) {
  updateCounters();
  if (!currentDeck()) return;
  if (!queue.length) {
    finish();
    return;
  }
  const card = findCard(queue[0]);
  if (!card) {
    queue.shift();
    enterCard({ animate });
    return;
  }
  const el = makeCard(card, sessionTotal - queue.length + 1);
  if (flipped) el.classList.add("flipped");
  $("stage").appendChild(el);
  if (animate) {
    el.animate([{ transform: "translateY(40%) rotateX(-25deg)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 650, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}

const topCard = () => $("stage").querySelector(".card:not(.leaving)");

async function decide(ok, dx = 0) {
  const el = topCard();
  if (!el || busy) return;
  busy = true;
  const dragged = dx !== 0;
  const stamp = el.querySelector(ok ? ".stamp.good" : ".stamp.bad");
  if (dragged) {
    stamp.classList.add("held");
  } else {
    stamp.classList.add("on");
    await new Promise((r) => setTimeout(r, 300));
  }
  el.classList.add("leaving");
  const card = findCard(queue.shift());
  if (card) {
    card.status = ok ? "known" : "learning";
    saveDecks();
  }
  const dir = ok ? 1 : -1;
  const from = `translateX(${dx}px) rotate(${dx / 20}deg)`;
  const frames = dragged
    ? [{ transform: from }, { transform: `translateX(${dx + dir * 520}px) translateY(-6%) rotate(${dx / 20 + dir * 16}deg)`, opacity: 0 }]
    : [{ transform: from }, { transform: `translate(${dir * 90}px,-70%) rotate(${dir * 10}deg) rotateX(30deg)`, opacity: 0 }];
  const anim = el.animate(frames, {
    duration: dragged ? 420 : 520,
    easing: dragged ? "cubic-bezier(.25,.8,.4,1)" : "cubic-bezier(.55,0,.75,.3)",
    fill: "forwards",
  });
  el.style.transform = "";
  setTimeout(() => enterCard(), dragged ? 120 : 180);
  await anim.finished;
  el.remove();
  busy = false;
  renderShelf();
}

function attachDrag(el) {
  let startX = 0, startY = 0, dx = 0, down = false, moved = false;
  el.addEventListener("pointerdown", (e) => {
    if (busy || e.target.closest("[data-act]")) return;
    down = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
  });
  el.addEventListener("pointermove", (e) => {
    if (!down) return;
    dx = e.clientX - startX;
    if (!moved && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(e.clientY - startY)) {
      moved = true;
      el.setPointerCapture(e.pointerId);
    }
    if (!moved) return;
    el.style.transform = `translateX(${dx}px) rotate(${dx / 20}deg)`;
    el.querySelector(".stamp.good").style.opacity = Math.max(0, Math.min(1, dx / 120));
    el.querySelector(".stamp.bad").style.opacity = Math.max(0, Math.min(1, -dx / 120));
  });
  const end = () => {
    if (!down) return;
    down = false;
    if (!moved) {
      flipEl(el);
      return;
    }
    if (Math.abs(dx) > 110) {
      el.querySelectorAll(".stamp").forEach((s) => (s.style.opacity = ""));
      decide(dx > 0, dx);
    } else {
      el.animate([{ transform: el.style.transform }, { transform: "none" }], { duration: 400, easing: "cubic-bezier(.3,1.4,.5,1)" });
      el.querySelectorAll(".stamp").forEach((s) => {
        s.animate([{ opacity: s.style.opacity || 0 }, { opacity: 0 }], { duration: 200 });
        s.style.opacity = "";
      });
      el.style.transform = "";
    }
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", () => {
    down = false;
    el.style.transform = "";
    el.querySelectorAll(".stamp").forEach((s) => (s.style.opacity = ""));
  });
}

function finish() {
  const deck = currentDeck();
  const learning = deck ? deck.cards.filter((c) => c.status === "learning").length : 0;
  const known = deck ? deck.cards.filter((c) => c.status === "known").length : 0;
  $("doneText").textContent = `Thuộc ${known} từ · còn ${learning} từ cần ôn`;
  $("again").style.display = learning ? "" : "none";
  $("done").classList.add("show");
}

function shuffleQueue() {
  if (!queue.length || busy) return;
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  clearStage();
  enterCard();
}

function restartDeck() {
  const deck = currentDeck();
  if (!deck) return;
  deck.cards.forEach((c) => (c.status = "new"));
  saveDecks();
  openDeck(deck.id, "all");
}

function renderShelf() {
  const box = $("decks");
  if (!decks.length) {
    box.innerHTML = '<p class="nodeck">Chưa có bộ thẻ nào. Pha bộ đầu tiên ở bước một.</p>';
    return;
  }
  box.innerHTML = decks
    .map((d) => {
      const known = d.cards.filter((c) => c.status === "known").length;
      const learning = d.cards.filter((c) => c.status === "learning").length;
      const pct = d.cards.length ? Math.round((known / d.cards.length) * 100) : 0;
      return `<div class="deck${d.id === currentId ? " current" : ""}" data-id="${d.id}">
        <div><div class="dname">${esc(d.name)}</div>
        <div class="dmeta">${d.cards.length} thẻ · thuộc ${known} · học lại ${learning} · ${new Date(d.createdAt).toLocaleDateString("vi-VN")}</div>
        <div class="dbar"><i style="width:${pct}%"></i></div></div>
        <div class="dacts"><button class="pill sm" data-deck="study">Học</button><button class="pill sm ghost" data-deck="quiz">Quiz</button>
        ${learning ? '<button class="link" data-deck="learning">Ôn từ chưa thuộc</button>' : ""}
        <button class="link danger" data-deck="delete">Xoá</button></div></div>`;
    })
    .join("");
}

$("decks").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-deck]");
  if (!btn) return;
  const id = btn.closest(".deck").dataset.id;
  const deck = decks.find((d) => d.id === id);
  if (!deck) return;
  if (btn.dataset.deck === "delete") {
    if (!confirm(`Xoá bộ thẻ "${deck.name}"? Không khôi phục được.`)) return;
    decks = decks.filter((d) => d.id !== id);
    saveDecks();
    if (currentId === id) {
      currentId = null;
      store.set(CURRENT_KEY, null);
      queue = [];
      clearStage();
      $("deckTitle").textContent = "Chưa chọn bộ thẻ";
      updateCounters();
    }
    renderShelf();
    return;
  }
  openDeck(id, btn.dataset.deck === "learning" ? "learning" : "resume");
  if (btn.dataset.deck === "quiz") {
    resetQuiz();
    $("quiz").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  $("taste").scrollIntoView({ behavior: "smooth", block: "start" });
});

let editingId = null;
function openEditor(id) {
  const card = findCard(id);
  if (!card) return;
  editingId = id;
  const f = $("editForm");
  $("editTitle").textContent = card.word;
  f.vi.value = card.vi || "";
  f.def.value = card.def || "";
  f.ex.value = card.ex || "";
  f.exVi.value = card.exVi || "";
  $("editDlg").returnValue = "";
  $("editDlg").showModal();
  f.vi.focus();
}

$("editCancel").addEventListener("click", () => $("editDlg").close("cancel"));

$("editDlg").addEventListener("close", () => {
  if ($("editDlg").returnValue !== "save" || !editingId) return;
  const card = findCard(editingId);
  if (!card) return;
  const f = $("editForm");
  card.vi = f.vi.value.trim();
  card.def = f.def.value.trim();
  card.ex = f.ex.value.trim();
  card.exVi = f.exVi.value.trim();
  saveDecks();
  const el = topCard();
  if (el && el.dataset.id === card.id) {
    const wasFlipped = el.classList.contains("flipped");
    el.remove();
    enterCard({ animate: false, flipped: wasFlipped });
  }
  editingId = null;
});

const QUIZ_LABELS = { vi2en: "Nghĩa → chọn từ", en2vi: "Từ → chọn nghĩa", blank: "Điền vào câu", listen: "Nghe và gõ" };
const quiz = { questions: [], index: 0, score: 0, wrong: [], answered: false };

const shuffled = (arr) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const normalize = (s) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z' -]/g, "").replace(/\s+/g, " ").trim();

function eligible(card, type, cards) {
  if (type === "vi2en" || type === "en2vi") return !!card.vi && cards.filter((c) => c.vi).length >= 2;
  if (type === "blank") return !!card.ex && wordPattern(card.word).test(card.ex);
  return true;
}

function overlaps(a, b) {
  const x = ` ${a.toLowerCase()} `;
  const y = ` ${b.toLowerCase()} `;
  return x.includes(y) || y.includes(x);
}

function options(card, cards, field) {
  const seen = new Set([card[field].toLowerCase()]);
  const pool = shuffled(cards.filter((c) => c.id !== card.id && c[field])).filter((c) => {
    const key = c[field].toLowerCase();
    if (field === "word" && overlaps(c.word, card.word)) return false;
    return !seen.has(key) && seen.add(key);
  });
  return shuffled([card, ...pool.slice(0, 3)]);
}

function buildQuiz(deck, types, count) {
  const cards = deck.cards;
  const prioritized = [...shuffled(cards.filter((c) => c.status === "learning")), ...shuffled(cards.filter((c) => c.status !== "learning"))];
  const target = count || cards.length;
  const questions = [];
  let round = 0;
  while (questions.length < target && round < 6) {
    for (const card of round === 0 ? prioritized : shuffled(cards)) {
      if (questions.length >= target) break;
      const usable = shuffled(types).filter((t) => eligible(card, t, cards));
      if (!usable.length) continue;
      const type = usable[0];
      const q = { type, card };
      if (type === "vi2en") q.options = options(card, cards, "word");
      if (type === "en2vi") q.options = options(card, cards, "vi");
      if (type === "blank") {
        const match = card.ex.match(wordPattern(card.word));
        q.answer = match ? match[1] : card.word;
        q.options = options(card, cards, "word");
      }
      questions.push(q);
    }
    round++;
  }
  return shuffled(questions);
}

function startQuiz() {
  const deck = currentDeck();
  if (!deck) {
    $("quizMsg").textContent = "Pha hoặc chọn một bộ thẻ trước đã.";
    return;
  }
  const types = [...document.querySelectorAll("#quizTypes input:checked")].map((i) => i.value);
  if (!types.length) {
    $("quizMsg").textContent = "Chọn ít nhất một dạng câu hỏi.";
    return;
  }
  const count = Number(document.querySelector("#quizCount input:checked").value);
  const questions = buildQuiz(deck, types, count);
  if (!questions.length) {
    $("quizMsg").textContent = "Bộ thẻ chưa đủ dữ liệu cho dạng câu hỏi này. Thử bật thêm dạng Nghe và gõ, hoặc thêm nghĩa cho thẻ.";
    return;
  }
  $("quizMsg").textContent = "";
  Object.assign(quiz, { questions, index: 0, score: 0, wrong: [], answered: false });
  $("quizSetup").hidden = true;
  $("quizEnd").hidden = true;
  $("quizRun").hidden = false;
  renderQuestion();
}

function renderQuestion() {
  const q = quiz.questions[quiz.index];
  const total = quiz.questions.length;
  $("qProgress").textContent = `Câu ${quiz.index + 1}/${total}`;
  $("qScore").textContent = `Đúng ${quiz.score}`;
  $("qBar").style.width = (quiz.index / total) * 100 + "%";
  quiz.answered = false;
  const c = q.card;
  let body = `<div class="qkind">${QUIZ_LABELS[q.type]}</div>`;
  if (q.type === "vi2en") {
    body += `<p class="qprompt">${esc(c.vi)}</p><p class="qsub">${c.pos ? esc(c.pos) + " · " : ""}Chọn từ tiếng Anh đúng</p>`;
  } else if (q.type === "en2vi") {
    body += `<p class="qprompt word">${esc(c.word)}</p><p class="qsub">${esc(c.ipa || c.pos)}${c.ipa || c.pos ? " · " : ""}Chọn nghĩa đúng</p>`;
  } else if (q.type === "blank") {
    const sentence = esc(c.ex).replace(wordPattern(c.word), '<span class="gap">&nbsp;</span>');
    body += `<p class="qprompt sentence">${sentence}</p><p class="qsub">${c.exVi ? esc(c.exVi) : "Chọn từ điền vào chỗ trống"}</p>`;
  } else {
    body += `<div class="listen"><button class="icon" data-q="play" aria-label="Nghe lại">${ICON_SPEAK}</button><div><p class="qprompt" style="font-size:22px;margin:0">Nghe và gõ lại từ</p><p class="qsub" style="margin:4px 0 0">${c.vi ? "Gợi ý: " + esc(c.vi) : "Bấm loa để nghe lại"}</p></div></div>
      <form class="typein" data-q="form"><input class="field" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Gõ từ bạn nghe được"><button class="pill">Kiểm tra</button></form>`;
  }
  if (q.options) {
    const field = q.type === "en2vi" ? "vi" : "word";
    body += `<div class="opts">${q.options
      .map((o, i) => `<button class="opt${field === "word" ? " en" : ""}" data-id="${o.id}"><span class="k">${"ABCD"[i]}</span><span>${esc(o[field])}</span></button>`)
      .join("")}</div>`;
  }
  body += '<div class="fb"></div>';
  const card = document.createElement("div");
  card.className = "qcard";
  card.innerHTML = body;
  const stage = $("qStage");
  const old = stage.querySelector(".qcard");
  const mount = () => {
    stage.innerHTML = "";
    stage.appendChild(card);
    const input = card.querySelector(".typein input");
    if (input) {
      input.focus({ preventScroll: true });
      playWord(c);
    }
  };
  if (old) {
    old.classList.add("out");
    setTimeout(mount, 300);
  } else {
    mount();
  }
}

function answerQuiz(correct, detailHTML) {
  const q = quiz.questions[quiz.index];
  quiz.answered = true;
  if (correct) quiz.score++;
  else if (!quiz.wrong.includes(q.card)) quiz.wrong.push(q.card);
  if (!correct && q.card.status !== "learning") {
    q.card.status = "learning";
    saveDecks();
  }
  $("qScore").textContent = `Đúng ${quiz.score}`;
  const last = quiz.index === quiz.questions.length - 1;
  const fb = $("qStage").querySelector(".fb");
  fb.className = "feedback";
  fb.innerHTML = `<span class="verdict ${correct ? "ok" : "no"}">${correct ? "Chính xác!" : "Chưa đúng"}</span>
    <button class="pill" data-q="next">${last ? "Xem kết quả" : "Câu tiếp →"}</button><div class="detail">${detailHTML}</div>`;
  fb.querySelector("[data-q=next]").focus({ preventScroll: true });
}

function cardDetail(c) {
  const ex = c.ex ? `<br><i>${highlight(c.ex, c.word)}</i>` : "";
  return `<b>${esc(c.word)}</b> ${esc(c.ipa)} — ${esc(c.vi || "chưa có nghĩa")}${ex}`;
}

function nextQuestion() {
  if (!quiz.answered) return;
  quiz.index++;
  if (quiz.index >= quiz.questions.length) endQuiz();
  else renderQuestion();
}

function endQuiz() {
  $("qBar").style.width = "100%";
  $("quizRun").hidden = true;
  $("quizEnd").hidden = false;
  const total = quiz.questions.length;
  $("qFinal").textContent = `${quiz.score}/${total}`;
  const pct = quiz.score / total;
  $("qFinalText").textContent = pct === 1 ? "Hoàn hảo, không sai câu nào." : pct >= 0.7 ? "Khá lắm, ôn thêm vài từ là chắc." : "Cần ôn thêm, các từ sai đã được đánh dấu học lại.";
  $("qWrong").innerHTML = quiz.wrong.length
    ? `<p class="opt-label">Các từ trả lời sai</p>` +
      quiz.wrong.map((c, i) => `<div class="row"><span class="n">${String(i + 1).padStart(2, "0")}</span><span class="w">${esc(c.word)}</span><span class="dots"></span><span class="m">${esc(c.vi)}</span></div>`).join("")
    : "";
  $("quizReview").hidden = !quiz.wrong.length;
  renderShelf();
  updateCounters();
}

$("qStage").addEventListener("click", (e) => {
  const q = quiz.questions[quiz.index];
  if (!q) return;
  const act = e.target.closest("[data-q]")?.dataset.q;
  if (act === "play") return playWord(q.card);
  if (act === "next") return nextQuestion();
  const opt = e.target.closest(".opt");
  if (!opt || quiz.answered) return;
  const correct = opt.dataset.id === q.card.id;
  $("qStage").querySelectorAll(".opt").forEach((b) => {
    b.disabled = true;
    if (b.dataset.id === q.card.id) b.classList.add("right");
    else if (b === opt) b.classList.add("wrong");
    else b.classList.add("dim");
  });
  answerQuiz(correct, cardDetail(q.card));
});

$("qStage").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = quiz.questions[quiz.index];
  if (!q || quiz.answered) return;
  const input = e.target.querySelector("input");
  const value = normalize(input.value);
  if (!value) return;
  const correct = value === normalize(q.card.word);
  input.classList.add(correct ? "right" : "wrong");
  input.readOnly = true;
  e.target.querySelector("button").disabled = true;
  answerQuiz(correct, (correct ? "" : `Bạn gõ: “${esc(input.value)}”. `) + cardDetail(q.card));
});

document.addEventListener("keydown", (e) => {
  if ($("quizRun").hidden) return;
  if (e.key === "Enter" && quiz.answered && !e.target.closest("button")) {
    e.preventDefault();
    nextQuestion();
  }
  const idx = "1234".indexOf(e.key);
  if (idx >= 0 && !quiz.answered && !e.target.closest("input")) {
    $("qStage").querySelectorAll(".opt")[idx]?.click();
  }
});

function resetQuiz() {
  $("quizRun").hidden = true;
  $("quizEnd").hidden = true;
  $("quizSetup").hidden = false;
  $("qStage").innerHTML = "";
}

$("quizStart").addEventListener("click", startQuiz);
$("quizAgain").addEventListener("click", resetQuiz);
$("quizReview").addEventListener("click", () => {
  openDeck(currentId, "learning");
  resetQuiz();
  $("taste").scrollIntoView({ behavior: "smooth", block: "start" });
});

$("gen").addEventListener("click", generate);
$("flipBtn").addEventListener("click", () => flipEl(topCard()));
$("yesBtn").addEventListener("click", () => decide(true));
$("noBtn").addEventListener("click", () => decide(false));
$("shuffleBtn").addEventListener("click", shuffleQueue);
$("restartBtn").addEventListener("click", restartDeck);
$("again").addEventListener("click", () => currentDeck() && openDeck(currentId, "learning"));

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea, dialog") || !$("quizRun").hidden) return;
  if (e.code === "Space") {
    if (e.target.closest("button, a")) return;
    if (!topCard()) return;
    e.preventDefault();
    flipEl(topCard());
  }
  if (e.key === "ArrowRight") decide(true);
  if (e.key === "ArrowLeft") decide(false);
  if (e.key.toLowerCase() === "s" && queue[0]) {
    const card = findCard(queue[0]);
    if (card) playWord(card);
  }
});

const FONT_KEY = "wordbrew:font";
const FONT_SETS = [
  { id: "classic", name: "Cà phê cổ điển", serif: "Playfair Display", sans: "Be Vietnam Pro", query: "" },
  { id: "soft", name: "Mềm mại", serif: "Fraunces", sans: "Inter", query: "family=Fraunces:ital,opsz,wght@0,9..144,500;0,9..144,600;0,9..144,700;1,9..144,500&family=Inter:wght@400;500;600" },
  { id: "journal", name: "Tạp chí cổ", serif: "Cormorant Garamond", sans: "Lexend", query: "family=Cormorant+Garamond:ital,wght@0,500;0,600;0,700;1,500&family=Lexend:wght@400;500;600" },
  { id: "modern", name: "Hiện đại", serif: "Montserrat", sans: "Nunito", query: "family=Montserrat:ital,wght@0,500;0,600;0,700;1,500&family=Nunito:wght@400;500;600", sansDisplay: true },
];

function loadFontCSS(set) {
  if (!set.query || document.querySelector(`link[data-font="${set.id}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = `https://fonts.googleapis.com/css2?${set.query}&display=swap`;
  link.dataset.font = set.id;
  document.head.appendChild(link);
}

function applyFont(id) {
  const set = FONT_SETS.find((f) => f.id === id) || FONT_SETS[0];
  loadFontCSS(set);
  const root = document.documentElement.style;
  root.setProperty("--serif", `"${set.serif}", ${set.sansDisplay ? "system-ui, sans-serif" : "Georgia, serif"}`);
  root.setProperty("--sans", `"${set.sans}", system-ui, sans-serif`);
  store.set(FONT_KEY, set.id);
  document.querySelectorAll(".fopt").forEach((b) => b.classList.toggle("on", b.dataset.font === set.id));
}

function renderFontMenu() {
  const current = store.get(FONT_KEY, "classic");
  $("fontMenu").innerHTML =
    '<div class="ftitle">Font chữ</div>' +
    FONT_SETS.map(
      (f) => `<button class="fopt${f.id === current ? " on" : ""}" data-font="${f.id}" role="menuitemradio" aria-checked="${f.id === current}">
        <span class="aa" style="font-family:'${f.serif}'">Aa</span>
        <span><b style="font-family:'${f.serif}'">${f.name}</b><small style="font-family:'${f.sans}'">${f.serif} · ${f.sans}</small></span>
        <span class="tick" aria-hidden="true">✓</span></button>`
    ).join("");
}

function setFontMenu(open) {
  $("fontMenu").hidden = !open;
  $("fontBtn").setAttribute("aria-expanded", String(open));
  if (!open) return;
  FONT_SETS.forEach(loadFontCSS);
  const menu = $("fontMenu");
  menu.style.right = "0px";
  const r = menu.getBoundingClientRect();
  const gutter = 12;
  if (r.left < gutter) menu.style.right = `${r.left - gutter}px`;
}

$("fontBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  setFontMenu($("fontMenu").hidden);
});
$("fontMenu").addEventListener("click", (e) => {
  const btn = e.target.closest(".fopt");
  if (!btn) return;
  applyFont(btn.dataset.font);
  document.querySelectorAll(".fopt").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.font === btn.dataset.font)));
});
document.addEventListener("click", (e) => {
  if (!$("fontMenu").hidden && !e.target.closest(".fontpick")) setFontMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("fontMenu").hidden) setFontMenu(false);
});

renderFontMenu();
applyFont(store.get(FONT_KEY, "classic"));
renderHero();
renderShelf();
if (currentDeck()) openDeck(currentId, "resume");
else updateCounters();

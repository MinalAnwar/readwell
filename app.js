// Reader: open a PDF or paste text and read. Tap a word for its meaning in English and Urdu.
// PDF pages look like the book; a text layer on top makes every word tappable.
// Everything you read stays on this device. Meanings and Urdu need internet.

import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.0.379/build/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.0.379/build/pdf.worker.min.mjs";

import * as Sync from "./sync.js";

const DICT_URL = "https://api.dictionaryapi.dev/api/v2/entries/en/";
const TRANSLATE_URL = "https://api.mymemory.translated.net/get?langpair=en|ur&q=";
const GLOSSARY_KEY = "reader.glossary.v1";
const POSITION_KEY = "reader.position.v1";
const SETTINGS_KEY = "reader.settings";
const LOG_KEY = "reader.log.v1";
const MARKS_KEY = "reader.marks.v1";
let currentBook = "";

const $ = (id) => document.getElementById(id);
const measureCtx = document.createElement("canvas").getContext("2d");
const reader = $("reader");
const modal = $("modal");
const badge = $("pageBadge");

// ---------- State ----------
let pdfDoc = null;
let textOpen = false;
let totalPages = 0;
let currentPage = 1;
let pageObserver = null;
let renderToken = 0;
let pageTexts = {};            // page number -> text, for listening and resume
let pagesSeen = new Set();
let scrollTimer = null;
let lastScrollY = 0;
let sessionStart = Date.now();
let currentWord = null;
let currentDefinition = null;
let docKey = null;
let goal = Number(localStorage.getItem("reader.goal")) || 0;
let lastTap = { page: 0, offset: 0 };   // where the reader last tapped a word
let noteEditing = false;             // true while the note box is open for editing
let listening = null;                   // { page } while reading aloud
let currentUtterance = null;

const systemDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
let settings = Object.assign(
  { size: 1, spacing: 1.7, theme: systemDark ? "dark" : "light", focus: false, hideTop: false, rate: 0.8 },
  JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")
);

// ---------- Settings ----------
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
function applySettings() {
  document.body.className = settings.theme === "light" ? "" : "theme-" + settings.theme;
  document.documentElement.style.setProperty("--fs", (19 * settings.size) + "px");
  document.documentElement.style.setProperty("--lh", String(settings.spacing));
  $("focusBand").hidden = !settings.focus;
  $("themeBtn").textContent = settings.theme === "dark" ? "Light" : "Dark";
  if (!settings.hideTop) document.body.classList.remove("hide-top");
}

// ---------- Glossary ----------
function loadGlossary() {
  try { return JSON.parse(localStorage.getItem(GLOSSARY_KEY)) || []; }
  catch { return []; }
}
function saveGlossary(list) {
  localStorage.setItem(GLOSSARY_KEY, JSON.stringify(list));
  Sync.pushWords(list).catch(() => {});
}
function isSaved(word) {
  return loadGlossary().some((g) => g.word === word);
}
function markWord(word, saved) {
  document.querySelectorAll(".word-hit, .word").forEach((el) => {
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("");
    if (normalizeWord(own) === word) el.classList.toggle("saved", saved);
  });
}

// ---------- Position and resume ----------
function savePosition() {
  if (!docKey) return;
  const all = JSON.parse(localStorage.getItem(POSITION_KEY) || "{}");
  all[docKey] = {
    page: currentPage,
    sentence: sentenceAt(pageTexts[currentPage] || "", 0),
    updatedAt: Date.now(),
  };
  localStorage.setItem(POSITION_KEY, JSON.stringify(all));
  Sync.pushPosition(docKey, all[docKey]);
}
function loadResume() {
  if (!docKey) return { page: 1, sentence: "" };
  const all = JSON.parse(localStorage.getItem(POSITION_KEY) || "{}");
  const v = all[docKey];
  if (typeof v === "number") return { page: v, sentence: "" };
  return v || { page: 1, sentence: "" };
}
function showResume(resume) {
  document.querySelectorAll(".banner:not(.sync-prompt)").forEach((b) => b.remove());
  if (!resume || resume.page <= 1) return;
  const b = document.createElement("div");
  b.className = "banner";
  const text = document.createElement("div");
  text.textContent = `Last time: page ${resume.page}` +
    (resume.sentence ? ` - "${resume.sentence}"` : "");
  const close = document.createElement("button");
  close.className = "icon";
  close.textContent = "\u00d7";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => b.remove());
  b.append(text, close);
  document.body.appendChild(b);
  setTimeout(() => b.remove(), 12000);
}

// ---------- Badge and pace ----------
function updateBadge() {
  const hasContent = pdfDoc || textOpen;
  badge.hidden = !hasContent;
  $("listenBtn").hidden = !(pdfDoc || textOpen);
  if (!hasContent) return;
  const minutes = Math.floor((Date.now() - sessionStart) / 60000);
  const pages = pagesSeen.size;
  let text = pdfDoc ? `${currentPage} / ${totalPages} · ` : "";
  text += `${minutes} min · ${pages} ${pages === 1 ? "page" : "pages"}`;
  badge.textContent = text;
}
setInterval(updateBadge, 30000);

// Tracks the page at the top of the screen and hides the top bar when reading down.
function onScroll() {
  const y = window.scrollY;
  if (!settings.hideTop) {
    document.body.classList.remove("hide-top");
  } else if (y > lastScrollY + 6 && y > 120) {
    document.body.classList.add("hide-top");
  } else if (y < lastScrollY - 6) {
    document.body.classList.remove("hide-top");
  }
  lastScrollY = y;

  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(trackPage, 150);
}
function trackPage() {
  for (const wrap of reader.querySelectorAll(".pdf-page")) {
    if (wrap.getBoundingClientRect().bottom > 80) {
      const n = Number(wrap.dataset.page);
      pagesSeen.add(n);
      if (n !== currentPage) {
        currentPage = n;
        savePosition();
      }
      updateBadge();
      return;
    }
  }
}
window.addEventListener("scroll", onScroll, { passive: true });

// ---------- PDF rendering ----------
async function buildPdf(token) {
  const first = await pdfDoc.getPage(1);
  if (token !== renderToken) return;
  const base = first.getViewport({ scale: 1 });
  const available = (Math.min(window.innerWidth, 900) - 16) * settings.size;
  const scale = available / base.width;
  const placeholderH = base.height * scale;

  for (let i = 1; i <= totalPages; i++) {
    const wrap = document.createElement("div");
    wrap.className = "pdf-page";
    wrap.dataset.page = i;
    wrap.style.width = available + "px";
    wrap.style.height = placeholderH + "px";
    reader.appendChild(wrap);
  }

  if (pageObserver) pageObserver.disconnect();
  pageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting && !entry.target.dataset.done) {
        entry.target.dataset.done = "1";
        renderPdfPage(Number(entry.target.dataset.page), entry.target, scale, token);
      }
    }
  }, { rootMargin: "1200px 0px" });
  reader.querySelectorAll(".pdf-page").forEach((w) => pageObserver.observe(w));

  const start = reader.querySelector(`[data-page="${currentPage}"]`);
  if (start) window.scrollTo({ top: start.offsetTop - 60 });
  updateBadge();
}

async function renderPdfPage(number, wrap, scale, token) {
  const page = await pdfDoc.getPage(number);
  if (token !== renderToken) return;

  const viewport = page.getViewport({ scale });
  const dpr = window.devicePixelRatio || 1;
  wrap.style.width = viewport.width + "px";
  wrap.style.height = viewport.height + "px";

  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = viewport.width + "px";
  canvas.style.height = viewport.height + "px";
  wrap.appendChild(canvas);
  await page.render({
    canvasContext: canvas.getContext("2d"),
    viewport,
    transform: [dpr, 0, 0, dpr, 0, 0],
  }).promise;
  if (token !== renderToken) return;

  const content = await page.getTextContent();
  const pageText = content.items.map((i) => i.str).join(" ");
  pageTexts[number] = pageText;

  const dayMark = dayMarkFor(number);
  if (dayMark) addDayTag(wrap, dayMark);


  const layer = document.createElement("div");
  layer.className = "text-layer";
  let cursor = 0;
  for (const item of content.items) {
    const itemStart = cursor;
    cursor += item.str.length + 1;
    if (!item.str || !item.str.trim()) continue;
    const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const fontH = Math.max(Math.hypot(tx[2], tx[3]), 6);
    measureCtx.font = `${fontH}px Georgia, "Times New Roman", serif`;
    const fullWidth = measureCtx.measureText(item.str).width || 1;
    const k = (item.width * scale) / fullWidth;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(item.str))) {
      const word = m[0];
      const wordIndex = m.index;
      const span = document.createElement("span");
      span.className = "word-hit";
      if (isSaved(normalizeWord(word))) span.classList.add("saved");
      span.textContent = word;
      span.dataset.offset = itemStart + m.index;
      const before = measureCtx.measureText(item.str.slice(0, m.index)).width * k;
      const wordW = measureCtx.measureText(word).width * k;
      span.style.left = tx[4] + before + "px";
      span.style.top = tx[5] - fontH * 0.92 + "px";
      span.style.height = fontH * 1.15 + "px";
      span.style.fontSize = fontH + "px";
      span.style.lineHeight = fontH * 1.15 + "px";
      span.style.width = wordW + "px";
      span.tabIndex = 0;
      const existingMark = markFor(number, itemStart + wordIndex);
      paintSpan(span, existingMark);
      span.addEventListener("click", () => {
        lastTap = { page: number, offset: itemStart + wordIndex };
        openWord(word);
      });
      layer.appendChild(span);
    }
  }
  wrap.appendChild(layer);
  for (const m of loadMarks()) {
    if (m.type !== "day" && m.doc === docKey && m.page === number) addSideNotes(wrap, m);
  }
  paintDayDates(wrap, number);
}

function rebuildPdf() {
  if (!pdfDoc) return;
  const token = ++renderToken;
  if (pageObserver) pageObserver.disconnect();
  reader.innerHTML = "";
  buildPdf(token);
}

// ---------- Plain text (pasted or .txt/.html) ----------
let plainText = "";           // the pasted text, as read aloud
let lastTextTap = 0;          // character offset of the last tapped word in pasted text
function renderTextAll(text) {
  reader.innerHTML = "";
  plainText = "";
  for (const para of text.split(/\n\s*\n/)) {
    if (!para.trim()) continue;
    const p = document.createElement("p");
    for (const part of para.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        p.appendChild(document.createTextNode(part));
        plainText += part;
        continue;
      }
      const span = document.createElement("span");
      span.className = "word";
      span.textContent = part;
      span.tabIndex = 0;
      span.dataset.offset = plainText.length;
      if (isSaved(normalizeWord(part))) span.classList.add("saved");
      span.addEventListener("click", () => {
        lastTextTap = Number(span.dataset.offset);
        openWord(part);
      });
      plainText += part;
      p.appendChild(span);
    }
    plainText += "\n\n";
    reader.appendChild(p);
  }
  if (!reader.children.length) {
    reader.innerHTML = '<p class="empty">No readable text found.</p>';
  }
}

// Returns the sentence containing position `pos` in `text`.
function sentenceAt(text, pos) {
  if (!text || pos < 0) return "";
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const startMatch = before.match(/[.!?]\s+(?=[^.!?]*$)/);
  const start = startMatch ? before.lastIndexOf(startMatch[0]) + startMatch[0].length : 0;
  const endMatch = after.match(/[.!?](\s|$)/);
  const end = endMatch ? pos + endMatch.index + 1 : text.length;
  let sentence = text.slice(start, end).replace(/\s+/g, " ").trim();
  if (sentence.length > 200) sentence = sentence.slice(0, 197) + "...";
  return sentence;
}

// ---------- Opening content ----------
async function openFile(file) {
  const token = ++renderToken;
  reader.innerHTML = '<p class="empty">Opening...</p>';
  showResume(null);
  try {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    docKey = `${file.name}:${file.size}`;
    currentBook = file.name;
    reader.innerHTML = "";
    pagesSeen = new Set();
    sessionStart = Date.now();
    await Sync.ready;
    if (isPdf) {
      saveLastBook(file).catch(() => {});
      const buffer = await file.arrayBuffer();
      pdfDoc = await pdfjsLib.getDocument({ data: buffer }).promise;
      textOpen = false;
      totalPages = pdfDoc.numPages;
      reader.classList.add("pdf-mode");
      const resume = loadResume();
      currentPage = Math.min(resume.page, totalPages);
      pagesSeen.add(currentPage);
      pageTexts = {};
      await buildPdf(token);
      showResume({ page: currentPage, sentence: resume.sentence });
    } else {
      pdfDoc = null;
      textOpen = true;
      docKey = null;
      reader.classList.remove("pdf-mode");
      renderTextAll(await file.text());
    }
    updateBadge();
  } catch (err) {
    reader.innerHTML = `<p class="empty">Could not open this file: ${err.message}</p>`;
  }
}

function openPastedText(text) {
  ++renderToken;
  pdfDoc = null;
  textOpen = true;
  docKey = null;
  currentBook = "Pasted text";
  if (pageObserver) pageObserver.disconnect();
  reader.classList.remove("pdf-mode");
  pagesSeen = new Set();
  sessionStart = Date.now();
  renderTextAll(text);
  window.scrollTo({ top: 0 });
  updateBadge();
}

// ---------- Word meanings (English and Urdu) ----------
function normalizeWord(raw) {
  return raw.toLowerCase().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
}

async function translateToUrdu(text) {
  if (!text) return "";
  try {
    const res = await fetch(TRANSLATE_URL + encodeURIComponent(text));
    if (res.ok) {
      const data = await res.json();
      const t = data?.responseData?.translatedText || "";
      if (t && !/MYMEMORY WARNING|QUERY LENGTH|INVALID/i.test(t)) return t;
    }
  } catch { /* try the second translator */ }
  try {
    const res = await fetch(
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ur&dt=t&q=" +
      encodeURIComponent(text));
    if (res.ok) {
      const data = await res.json();
      return (data[0] || []).map((part) => part[0]).join("");
    }
  } catch { /* no translation available */ }
  return "";
}

async function openWord(raw) {
  noteEditing = false;
  const word = normalizeWord(raw);
  currentWord = word;
  currentDefinition = null;
  showModal(word || raw, document.createTextNode(""));

  if (!word) {
    $("modalBody").textContent = "Tap a word, not punctuation.";
    return;
  }
  $("modalBody").textContent = "Looking up...";
  try {
    const res = await fetch(DICT_URL + encodeURIComponent(word));
    if (!res.ok) throw new Error("not found");
    const data = await res.json();
    if (currentWord !== word) return;
    currentDefinition = summarize(data);
    renderWord(currentDefinition);

    const [urduWord, urduMeaning] = await Promise.all([
      translateToUrdu(word).catch(() => ""),
      translateToUrdu(currentDefinition.firstDefinition).catch(() => ""),
    ]);
    if (currentWord !== word) return;
    currentDefinition.urduWord = urduWord;
    currentDefinition.urduMeaning = urduMeaning;
    currentDefinition.urduChecked = true;
    renderWord(currentDefinition);
  } catch {
    if (currentWord !== word) return;
    $("modalBody").textContent = navigator.onLine
      ? `No meaning found for "${word}".`
      : "You're offline. Meanings need internet.";
  }
}

function firstExampleOf(data) {
  for (const m of data[0]?.meanings || []) {
    for (const d of m.definitions || []) {
      if (d.example) return d.example;
    }
  }
  return "";
}

function summarize(data) {
  const entry = data[0];
  const meanings = (entry.meanings || []).slice(0, 3).map((m) => ({
    partOfSpeech: m.partOfSpeech,
    definitions: (m.definitions || []).slice(0, 3).map((d) => d.definition),
  }));
  return {
    phonetic: entry.phonetic || "",
    meanings,
    firstDefinition: meanings[0]?.definitions?.[0] || "",
    firstExample: firstExampleOf(data),
    urduWord: "",
    urduMeaning: "",
  };
}

function renderWord(def) {
  const body = $("modalBody");
  body.innerHTML = "";
  const links = document.createElement("div");
  links.className = "web-links";
  const word = encodeURIComponent(currentWord || def.word || "");
  const mk = (label, url) => {
    const a = document.createElement("a");
    a.className = "btn";
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = label;
    return a;
  };
  links.append(
    mk("Google search", `https://www.google.com/search?q=${word}+meaning`),
    mk("Google Translate (Urdu)", `https://translate.google.com/?sl=en&tl=ur&text=${word}&op=translate`),
  );
  body.appendChild(links);

  if (pdfDoc && lastTap.page) {
    const page = lastTap.page;
    const offset = lastTap.offset;
    const row = document.createElement("div");
    row.className = "mark-row";

    const markBtn = document.createElement("button");
    const paintWord = () => {
      const mm = markFor(page, offset);
      const on = !!mm && mm.marked !== false;
      markBtn.textContent = on ? "Remove word mark" : "Mark this word";
      markBtn.classList.toggle("primary", !on);
    };
    markBtn.className = "btn";
    markBtn.addEventListener("click", () => {
      toggleMark(page, offset, currentWord || "", currentDefinition?.firstDefinition || "");
      paintWord();
    });
    paintWord();

    const dayBtn = document.createElement("button");
    const paintDay = () => {
      const on = dayMarkOn(page, offset);
      dayBtn.textContent = on ? "Remove page mark" : "Mark this page";
      dayBtn.classList.toggle("primary", !on);
    };
    dayBtn.className = "btn";
    dayBtn.addEventListener("click", () => {
      toggleDayMark(page, offset);
      paintDay();
    });
    paintDay();

    row.append(markBtn, dayBtn);
    body.appendChild(row);

  }

  // Your own note on this word (PDF). Shown as text with Edit and Remove; Edit opens the box with the text in it.
  if (pdfDoc && lastTap.page) {
    const page = lastTap.page;
    const offset = lastTap.offset;
    const existing = markFor(page, offset);
    const hasNote = !!existing?.note;
    const editing = noteEditing || !hasNote;
    const label = document.createElement("div");
    label.className = "context";
    label.textContent = "Your note";
    body.appendChild(label);

    if (editing) {
      const ta = document.createElement("textarea");
      ta.className = "note-input";
      ta.rows = 3;
      ta.placeholder = "Write what this word means to you...";
      ta.value = existing?.note || "";
      const sv = document.createElement("button");
      sv.className = "btn primary note-save";
      sv.textContent = "Save note";
      sv.addEventListener("click", () => {
        noteEditing = false;
        saveNote(page, offset, currentWord || "", currentDefinition?.firstDefinition || "", ta.value.trim());
        renderWord(currentDefinition);
      });
      body.append(ta, sv);
      if (hasNote) {
        const cancel = document.createElement("button");
        cancel.className = "btn note-save";
        cancel.textContent = "Cancel";
        cancel.addEventListener("click", () => {
          noteEditing = false;
          renderWord(currentDefinition);
        });
        body.appendChild(cancel);
      }
    } else {
      const view = document.createElement("div");
      view.className = "note-view";
      view.textContent = existing.note;
      const row = document.createElement("div");
      row.className = "mark-row";
      const edit = document.createElement("button");
      edit.className = "btn";
      edit.textContent = "Edit note";
      edit.addEventListener("click", () => {
        noteEditing = true;
        renderWord(currentDefinition);
      });
      const remove = document.createElement("button");
      remove.className = "btn";
      remove.textContent = "Remove note";
      remove.addEventListener("click", () => {
        noteEditing = false;
        saveNote(page, offset, currentWord || "", currentDefinition?.firstDefinition || "", "");
        renderWord(currentDefinition);
      });
      row.append(edit, remove);
      body.append(view, row);
    }
  }

  // Listen from this word, inside the popup (the page's Listen button sits under the popup)
  if (pdfDoc || textOpen) {
    const lb = document.createElement("button");
    lb.className = "btn primary listen-here";
    const paintListen = () => {
      lb.textContent = listening ? "Stop listening" : "Listen from this word";
    };
    lb.addEventListener("click", () => {
      if (listening) {
        stopListen();
      } else if (pdfDoc) {
        const page = lastTap.page || currentPage;
        speakFrom(page, lastTap.page === page ? lastTap.offset : 0);
      } else {
        speakText(lastTextTap);
      }
      setTimeout(paintListen, 0);
    });
    paintListen();
    body.appendChild(lb);
  }

  if (def.phonetic) {
    const ph = document.createElement("div");
    ph.className = "phonetic";
    ph.textContent = def.phonetic;
    body.appendChild(ph);
  }

  const addRow = (label, text, isUrdu = false) => {
    if (!text) return;
    const row = document.createElement("div");
    row.className = "row";
    const l = document.createElement("div");
    l.className = "label";
    l.textContent = label;
    const v = document.createElement("div");
    v.className = "value" + (isUrdu ? " urdu" : "");
    v.textContent = text;
    row.append(l, v);
    body.appendChild(row);
  };
  addRow("Meaning", def.firstDefinition || "No simple meaning found.");
  if (def.firstExample) addRow("Example", def.firstExample);
  addRow("اردو لفظ", def.urduWord, true);
  addRow("اردو مطلب", def.urduMeaning, true);
  if (def.urduChecked && !def.urduMeaning) {
    addRow("Urdu", "Urdu translation not available right now. Try again later.");
  }


  if (def.meanings.length) {
    const title = document.createElement("div");
    title.className = "section-title";
    title.textContent = "All meanings";
    body.appendChild(title);
    for (const m of def.meanings) {
      const pos = document.createElement("div");
      pos.className = "pos";
      pos.textContent = m.partOfSpeech;
      body.appendChild(pos);
      const ol = document.createElement("ol");
      for (const d of m.definitions) {
        const li = document.createElement("li");
        li.textContent = d;
        ol.appendChild(li);
      }
      body.appendChild(ol);
    }
  }

  const saveRow = document.createElement("div");
  saveRow.className = "save-row";
  const save = document.createElement("button");
  save.className = "btn primary";
  save.textContent = isSaved(currentWord) ? "Saved" : "Save word";
  save.disabled = isSaved(currentWord);
  save.addEventListener("click", saveCurrentWord);
  saveRow.appendChild(save);
  body.appendChild(saveRow);
}

function saveCurrentWord() {
  if (!currentWord || !currentDefinition) return;
  const list = loadGlossary();
  if (!list.some((g) => g.word === currentWord)) {
    list.unshift({
      word: currentWord,
      meaning: currentDefinition.firstDefinition,
      urdu: currentDefinition.urduMeaning || "",
      savedAt: new Date().toISOString(),
    });
    saveGlossary(list);
  }
  markWord(currentWord, true);
  const btn = $("modalBody").querySelector(".save-row .btn");
  if (btn) { btn.textContent = "Saved"; btn.disabled = true; }
}

// ---------- The one modal ----------
function showModal(title, content) {
  $("modalTitle").textContent = title;
  const body = $("modalBody");
  body.innerHTML = "";
  body.appendChild(content);
  modal.hidden = false;
}
let settingsSnapshot = null;   // settings as they were when Aa was opened
let listenResume = null;       // where the current reading is, so a change can restart from here
function revertSettings() {
  if (!settingsSnapshot) return;
  const before = JSON.parse(settingsSnapshot);
  const sizeChanged = before.size !== settings.size;
  settings = before;
  applySettings();
  saveSettings();
  if (sizeChanged && pdfDoc) rebuildPdf();
  settingsSnapshot = null;
}
function closeModal() {
  if (settingsSnapshot && $("modalTitle").textContent === "Reading settings") revertSettings();
  settingsSnapshot = null;
  modal.hidden = true;
  currentWord = null;
}

function openWords() {
  const list = loadGlossary();
  const wrap = document.createElement("div");
  if (!list.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "No saved words yet. Tap a word in the text and press Save word.";
    wrap.appendChild(p);
  } else {
    const ul = document.createElement("ul");
    ul.className = "gloss-list";
    for (const item of list) {
      const li = document.createElement("li");
      const w = document.createElement("div");
      w.className = "gloss-word";
      w.textContent = item.word;
      li.appendChild(w);
      if (item.meaning) {
        const m = document.createElement("div");
        m.className = "gloss-meta";
        m.textContent = item.meaning;
        li.appendChild(m);
      }
      if (item.urdu) {
        const u = document.createElement("div");
        u.className = "gloss-urdu";
        u.textContent = item.urdu;
        li.appendChild(u);
      }
      const del = document.createElement("button");
      del.className = "btn small";
      del.textContent = "Remove";
      del.addEventListener("click", () => {
        saveGlossary(loadGlossary().filter((g) => g.word !== item.word));
        markWord(item.word, false);
        openWords();
      });
      li.appendChild(del);
      ul.appendChild(li);
    }
    wrap.appendChild(ul);
  }
  showModal("Saved words", wrap);
}

function loadLog() {
  try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; }
  catch { return []; }
}
// ---------- Word marks (shown on the page, with the date) ----------
function loadMarks() {
  try { return JSON.parse(localStorage.getItem(MARKS_KEY)) || []; }
  catch { return []; }
}
function saveMarks(list) {
  localStorage.setItem(MARKS_KEY, JSON.stringify(list));
}
function markDate(iso) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
function markFor(page, offset) {
  return loadMarks().find((m) => m.doc === docKey && m.page === page && m.offset === offset) || null;
}
// A word can have a mark (orange, with its meaning) and a note (green), each on its own.
function paintSpan(span, mark) {
  const marked = !!mark && mark.marked !== false;
  span.classList.toggle("marked", marked);
  span.classList.toggle("noted", !!(mark && mark.note));
  span.querySelectorAll(".mark-tag").forEach((t) => t.remove());
  const parts = [];
  if (mark?.word) parts.push(mark.word);
  if (marked && mark.meaning) parts.push(mark.meaning);
  if (mark?.note) parts.push("Your note: " + mark.note);
  if (parts.length) span.title = parts.join("\n");
  else span.removeAttribute("title");
}
const MARGIN_W = 230;
function addSideNotes(wrap, m) {
  wrap.querySelectorAll(`.margin-box[data-offset="${m.offset}"]`).forEach((n) => n.remove());
  const marked = m.marked !== false;
  if (marked && m.meaning) addMarginBox(wrap, m, "meaning", m.meaning);
  if (m.note) addMarginBox(wrap, m, "note", m.note);
  layoutMargins(wrap);
}
function addMarginBox(wrap, m, kind, text) {
  const box = document.createElement("div");
  box.className = `margin-box ${kind}`;
  box.dataset.offset = m.offset;
  box.dataset.side = kind === "meaning" ? "left" : "right";
  const tag = document.createElement("div");
  tag.className = "mlabel";
  tag.textContent = kind === "meaning" ? "Meaning" : "Your note";
  const word = document.createElement("div");
  word.className = "mword";
  word.textContent = m.word || "";
  const body = document.createElement("div");
  body.className = "mtext";
  body.textContent = text;
  box.append(tag, word, body);
  wrap.appendChild(box);
}
// Left column holds meanings, right column holds notes. Each box sits by its word, pushed down if it would overlap.
function layoutMargins(wrap) {
  const width = parseFloat(wrap.style.width) || wrap.offsetWidth;
  const spanTop = (o) => {
    const span = wrap.querySelector(`.word-hit[data-offset="${o}"]`);
    return span ? parseFloat(span.style.top) || 0 : 0;
  };
  for (const side of ["left", "right"]) {
    const items = [...wrap.querySelectorAll(`.margin-box[data-side="${side}"]`)]
      .map((b) => ({ b, y: spanTop(Number(b.dataset.offset)) }))
      .sort((a, b) => a.y - b.y);
    let next = 0;
    for (const { b, y } of items) {
      const top = Math.max(y, next);
      b.style.top = top + "px";
      b.style.width = MARGIN_W + "px";
      b.style.left = side === "left" ? -(MARGIN_W + 18) + "px" : width + 18 + "px";
      next = top + b.offsetHeight + 8;
    }
  }
}
function refreshWord(page, offset, m) {
  const span = spanAt(page, offset);
  const wrap = reader.querySelector(`.pdf-page[data-page="${page}"]`);
  if (span) paintSpan(span, m);
  if (wrap) {
    if (m) addSideNotes(wrap, m);
    else {
      wrap.querySelectorAll(`.margin-box[data-offset="${offset}"]`).forEach((n) => n.remove());
      layoutMargins(wrap);
    }
  }
}
function spanAt(page, offset) {
  const wrap = reader.querySelector(`.pdf-page[data-page="${page}"]`);
  if (!wrap) return null;
  return [...wrap.querySelectorAll(".word-hit")].find((el) => Number(el.dataset.offset) === offset) || null;
}
function findWordEntry(list, page, offset) {
  return list.find((x) => x.type !== "day" && x.doc === docKey && x.page === page && x.offset === offset) || null;
}
function saveNote(page, offset, word, meaning, note) {
  const list = loadMarks();
  let m = findWordEntry(list, page, offset);
  if (!m) {
    m = { doc: docKey, page, offset, word, meaning, marked: false };
    list.push(m);
  }
  if (note) m.note = note;
  else delete m.note;
  const keep = m.marked !== false || !!m.note;
  saveMarks(keep ? list : list.filter((x) => x !== m));
  refreshWord(page, offset, keep ? m : null);
}
// Mark this word: on or off. Turning it off keeps any note you wrote.
function toggleMark(page, offset, word, meaning = "") {
  const list = loadMarks();
  let m = findWordEntry(list, page, offset);
  const wasMarked = !!m && m.marked !== false;
  if (!m) {
    m = { doc: docKey, page, offset, word, meaning, date: new Date().toISOString(), marked: true };
    list.push(m);
  } else if (wasMarked) {
    m.marked = false;
    delete m.meaning;
  } else {
    m.marked = true;
    m.word = word || m.word;
    m.meaning = meaning;
    m.date = new Date().toISOString();
  }
  const keep = m.marked !== false || !!m.note;
  saveMarks(keep ? list : list.filter((x) => x !== m));
  refreshWord(page, offset, keep ? m : null);
  return wasMarked ? null : m;
}

function markStop() {
  const log = loadLog();
  const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  if (log.length && log[0].date === today && log[0].book === (currentBook || "Pasted text")) {
    log.shift();
  }
  log.unshift({
    date: new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }),
    book: currentBook || "Pasted text",
    page: pdfDoc ? currentPage : 0,
    pages: pagesSeen.size,
    goal,
    sentence: pdfDoc ? sentenceAt(pageTexts[currentPage] || "", 0) : "",
  });
  localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(0, 100)));
}

function openSettings() {
  const wrap = document.createElement("div");

  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;gap:8px;margin-bottom:14px";
  const cancel = document.createElement("button");
  cancel.className = "btn";
  cancel.style.flex = "1";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", closeModal);
  const save = document.createElement("button");
  save.className = "btn primary";
  save.style.flex = "1";
  save.textContent = "Save";
  save.addEventListener("click", () => {
    settingsSnapshot = null;
    saveSettings();
    closeModal();
    restartListen();
  });
  bar.append(cancel, save);
  wrap.appendChild(bar);

  const row = (name, controls) => {
    const r = document.createElement("div");
    r.className = "setting";
    const n = document.createElement("span");
    n.className = "name";
    n.textContent = name;
    const g = document.createElement("div");
    g.className = "group";
    controls.forEach((c) => g.appendChild(c));
    r.append(n, g);
    wrap.appendChild(r);
  };
  const btn = (label, onClick, active = false) => {
    const b = document.createElement("button");
    b.className = "btn small" + (active ? " primary" : "");
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  };
  const rerender = () => { applySettings(); saveSettings(); openSettings(); };

  row("Text size", [
    btn("A\u2212", () => {
      settings.size = Math.max(0.8, +(settings.size - 0.15).toFixed(2));
      applySettings(); saveSettings(); rebuildPdf(); openSettings();
    }),
    btn("A+", () => {
      settings.size = Math.min(2, +(settings.size + 0.15).toFixed(2));
      applySettings(); saveSettings(); rebuildPdf(); openSettings();
    }),
  ]);
  row("Line spacing", [
    btn("\u2212", () => {
      settings.spacing = Math.max(1.4, +(settings.spacing - 0.2).toFixed(2));
      rerender();
    }),
    btn("+", () => {
      settings.spacing = Math.min(2.4, +(settings.spacing + 0.2).toFixed(2));
      rerender();
    }),
  ]);
  row("Background", ["light", "sepia", "dark"].map((t) =>
    btn(t[0].toUpperCase() + t.slice(1), () => {
      settings.theme = t;
      rerender();
    }, settings.theme === t)));
  row("Focus line", [btn(settings.focus ? "On" : "Off", () => {
    settings.focus = !settings.focus; rerender();
  }, settings.focus)]);
  row("Hide top bar", [btn(settings.hideTop ? "On" : "Off", () => {
    settings.hideTop = !settings.hideTop; rerender();
  }, settings.hideTop)]);
  row("Reading speed", [
    btn("Slower", () => {
      settings.rate = Math.max(0.5, +(settings.rate - 0.1).toFixed(2));
      saveSettings(); openSettings();
    }),
    btn(String(settings.rate), () => {}),
    btn("Faster", () => {
      settings.rate = Math.min(1.5, +(settings.rate + 0.1).toFixed(2));
      saveSettings(); openSettings();
    }),
  ]);
  row("Listen", [btn("Read page aloud", () => { closeModal(); toggleListen(); })]);
  row("Page goal", [0, 2, 5, 10].map((n) => btn(n === 0 ? "Off" : String(n), () => {
    goal = n;
    localStorage.setItem("reader.goal", String(n));
    pagesSeen = new Set([currentPage]);
    updateBadge();
    openSettings();
  }, goal === n)));

  row(Sync.enabled
    ? (Sync.signedIn() ? `Synced as ${Sync.email()}` : "Sync across devices")
    : "Sync not set up", Sync.enabled
    ? (Sync.signedIn()
      ? [btn("Sign out", async () => { await Sync.signOut(); openSettings(); })]
      : [btn("Sync", openSignIn)])
    : []);

  row("Intro", [btn("Show intro", () => { closeModal(); showWalkthrough(); })]);

  row("Today", [btn("Mark the day", () => {
    markStop();
    openSettings();
  })]);

  const log = loadLog();
  if (log.length) {
    const title = document.createElement("div");
    title.className = "section-title";
    title.textContent = "Reading log";
    wrap.appendChild(title);
    for (const e of log.slice(0, 10)) {
      const item = document.createElement("div");
      item.className = "log-item";
      const head = document.createElement("div");
      head.className = "gloss-word";
      head.textContent = `${e.date} · ${e.book}`;
      const info = document.createElement("div");
      info.className = "gloss-meta";
      info.textContent = (e.page ? `Stopped at page ${e.page} · ` : "") +
        `${e.pages} ${e.pages === 1 ? "page" : "pages"} read` +
        (e.goal ? ` · goal ${e.goal}${e.pages >= e.goal ? " ✓" : ""}` : "");
      item.append(head, info);
      if (e.sentence) {
        const s = document.createElement("div");
        s.className = "context";
        s.textContent = e.sentence;
        item.appendChild(s);
      }
      wrap.appendChild(item);
    }
  }

  showModal("Reading settings", wrap);
}

function openPaste() {
  const wrap = document.createElement("div");
  const area = document.createElement("textarea");
  area.id = "pasteArea";
  area.placeholder = "Paste text here";
  const actions = document.createElement("div");
  actions.className = "paste-actions";
  const ok = document.createElement("button");
  ok.className = "btn primary";
  ok.textContent = "Show text";
  ok.addEventListener("click", () => {
    const text = area.value.trim();
    if (text) {
      closeModal();
      openPastedText(text);
    }
  });
  actions.appendChild(ok);
  wrap.append(area, actions);
  showModal("Paste text", wrap);
  area.focus();
}

// ---------- Listen (starts at the tapped word, continues to next pages) ----------
function clearSpeaking() {
  document.querySelectorAll(".word-hit.speaking").forEach((el) => el.classList.remove("speaking"));
}

async function getPageText(n) {
  if (pageTexts[n] === undefined) {
    const page = await pdfDoc.getPage(n);
    const content = await page.getTextContent();
    pageTexts[n] = content.items.map((i) => i.str).join(" ");
  }
  return pageTexts[n];
}

function highlightAt(page, charIndex) {
  clearSpeaking();
  const wrap = reader.querySelector(`.pdf-page[data-page="${page}"]`);
  if (!wrap) return;
  let current = null;
  for (const sp of wrap.querySelectorAll(".word-hit")) {
    if (Number(sp.dataset.offset) <= charIndex) current = sp;
    else break;
  }
  if (current) {
    current.classList.add("speaking");
    current.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function restartListen() {
  if (!listening || !listenResume) return;
  const r = listenResume;
  stopListen();
  if (r.text) speakText(r.pos);
  else speakFrom(r.page, r.pos);
}

function stopListen() {
  listening = null;
  currentUtterance = null;
  window.speechSynthesis.cancel();
  clearSpeaking();
  $("listenBtn").textContent = "Listen";
}

async function speakFrom(page, base) {
  if (page > totalPages) return stopListen();
  const full = await getPageText(page);
  const text = full.slice(base);
  if (!text.trim()) return speakFrom(page + 1, 0);

  listening = { page };
  const wrap = reader.querySelector(`.pdf-page[data-page="${page}"]`);
  let startSpan = null;
  if (base > 0 && wrap) {
    for (const sp of wrap.querySelectorAll(".word-hit")) {
      if (Number(sp.dataset.offset) <= base) startSpan = sp;
      else break;
    }
  }
  if (startSpan) {
    clearSpeaking();
    startSpan.classList.add("speaking");
    startSpan.scrollIntoView({ block: "center", behavior: "smooth" });
  } else if (wrap) {
    wrap.scrollIntoView({ block: "start" });
  }

  const u = new SpeechSynthesisUtterance(text);
  currentUtterance = u;
  u.lang = "en-US";
  u.rate = settings.rate;
  u.onboundary = (e) => {
    if (currentUtterance === u && e.name === "word") {
      listenResume = { page, pos: base + e.charIndex };
      highlightAt(page, base + e.charIndex);
    }
  };
  u.onend = () => {
    if (currentUtterance !== u) return;
    speakFrom(page + 1, 0);
  };
  u.onerror = () => { if (currentUtterance === u) stopListen(); };
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
  $("listenBtn").textContent = "Stop";
}

function speakText(base) {
  const text = plainText.slice(base);
  if (!text.trim()) return stopListen();
  listening = { text: true };
  let first = null;
  for (const sp of reader.querySelectorAll(".word")) {
    if (Number(sp.dataset.offset) <= base) first = sp;
    else break;
  }
  if (first) {
    clearSpeaking();
    first.classList.add("speaking");
    first.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  const u = new SpeechSynthesisUtterance(text);
  currentUtterance = u;
  u.lang = "en-US";
  u.rate = settings.rate;
  u.onboundary = (e) => {
    if (currentUtterance !== u || e.name !== "word") return;
    const at = base + e.charIndex;
    listenResume = { text: true, pos: at };
    clearSpeaking();
    let current = null;
    for (const sp of reader.querySelectorAll(".word")) {
      if (Number(sp.dataset.offset) <= at) current = sp;
      else break;
    }
    if (current) {
      current.classList.add("speaking");
      current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };
  u.onend = () => { if (currentUtterance === u) stopListen(); };
  u.onerror = () => { if (currentUtterance === u) stopListen(); };
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
  $("listenBtn").textContent = "Stop";
}

function toggleListen() {
  if (listening) {
    stopListen();
    return;
  }
  if (!pdfDoc && textOpen) {
    speakText(lastTextTap);
    return;
  }
  const page = lastTap.page || currentPage;
  const base = lastTap.page === page ? lastTap.offset : 0;
  speakFrom(page, base);
}

// ---------- Events ----------
$("fileInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) openFile(file);
  e.target.value = "";
});
$("pasteBtn").addEventListener("click", openPaste);
$("glossaryBtn").addEventListener("click", openWords);
$("settingsBtn").addEventListener("click", () => {
  settingsSnapshot = JSON.stringify(settings);
  openSettings();
});
function refreshSyncButton() {
  const b = $("syncBtn");
  b.hidden = false;
  b.textContent = Sync.enabled && Sync.signedIn() ? "Synced" : "Sync";
}
$("syncBtn").addEventListener("click", () => {
  if (!Sync.enabled) { openSyncSetup(); return; }
  if (Sync.signedIn()) openSettings(); else openSignIn();
});
$("themeBtn").addEventListener("click", () => {
  settings.theme = settings.theme === "dark" ? "light" : "dark";
  saveSettings();
  applySettings();
});
$("listenBtn").addEventListener("click", toggleListen);
$("modalClose").addEventListener("click", closeModal);
modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

applySettings();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Keeps the last PDF on this device (IndexedDB), so a reload reopens it.
const DB_NAME = "reader-db";
const STORE = "files";
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function saveLastBook(file) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(file, "last");
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
async function loadLastBook() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get("last");
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
async function restoreLastBook() {
  try {
    const file = await loadLastBook();
    if (file && !pdfDoc) openFile(file);
  } catch { /* storage not available; start empty */ }
}
restoreLastBook();

// Shown when the Supabase key is not in config.js yet, so Sync always explains what is missing.
function openSyncSetup() {
  const wrap = document.createElement("div");
  const p = document.createElement("p");
  p.className = "context";
  p.textContent = "Sync is not set up yet. Your position and saved words will sync once you add the Supabase key.";
  const steps = document.createElement("div");
  steps.className = "tour-text";
  steps.innerHTML = "1. Open config.js in your reader folder.<br>2. Paste your Supabase publishable key into SUPABASE_ANON_KEY.<br>3. Save, reload this page, then press Sync.";
  wrap.append(p, steps);
  showModal("Sync", wrap);
}
function openSignIn() {
  const wrap = document.createElement("div");
  const note = document.createElement("p");
  note.className = "context";
  note.textContent = "Type your email. We send a sign-in link; open it on this device. Your books stay on each device, and your position and words sync.";
  const input = document.createElement("input");
  input.type = "email";
  input.placeholder = "you@example.com";
  input.className = "save-input";
  const go = document.createElement("button");
  go.className = "btn primary";
  go.textContent = "Send link";
  const msg = document.createElement("div");
  msg.className = "context";
  go.addEventListener("click", async () => {
    try {
      await Sync.signIn(input.value.trim());
      msg.textContent = "Check your email and open the link on this device.";
    } catch (e) {
      msg.textContent = e.message || "Could not send the link.";
    }
  });
  wrap.append(note, input, go, msg);
  showModal("Sync", wrap);
}

// A visible prompt to sign in, until the person signs in or closes it.
function showSyncPrompt() {
  if (!Sync.enabled || Sync.signedIn() || localStorage.getItem("reader.syncPromptClosed")) return;
  document.querySelectorAll(".sync-prompt").forEach((b) => b.remove());
  const b = document.createElement("div");
  b.className = "banner sync-prompt";
  const text = document.createElement("div");
  text.textContent = "Press Sync to keep your place and words on all your devices.";
  const go = document.createElement("button");
  go.className = "btn small primary";
  go.textContent = "Sync";
  go.addEventListener("click", () => { b.remove(); openSignIn(); });
  const close = document.createElement("button");
  close.className = "icon";
  close.textContent = "\u00d7";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => {
    localStorage.setItem("reader.syncPromptClosed", "1");
    b.remove();
  });
  b.append(text, go, close);
  document.body.appendChild(b);
}

Sync.init(() => refreshSyncButton()).then(() => { refreshSyncButton(); showSyncPrompt(); });

// Guided tour: one button at a time. Each step opens the real screen, pulses the button to press,
// and waits for Next. The tour bar sits at the top of the screen, never on top of the content.
const SAMPLE_TEXT = "Reading is easier when every unknown word has an answer close at hand. Tap a word like focus or meaning to see what it means in English and in Urdu. Mark the words that matter, and the marker stays on the page with its date.";
const tourSteps = [
  {
    title: "Welcome",
    text: "We will go through each button. Press the pulsing button, see what happens, then press Next.",
  },
  {
    title: "Word meaning",
    text: "This popup opens when you tap a word. Press Google search. It opens Google in a new tab.",
    prepare: () => tourWordPopup(),
    target: () => document.querySelector('a[href*="google.com/search"]'),
  },
  {
    title: "Google Translate",
    text: "Press Google Translate (Urdu) to see the Urdu on Google.",
    prepare: () => tourWordPopup(),
    target: () => document.querySelector('a[href*="translate.google.com"]'),
  },
  {
    title: "Mark this word",
    text: "Press Mark this word. The word gets an orange underline and its meaning appears in the left margin, like this.",
    prepare: () => showTourDemo("word"),
    target: () => document.querySelector(".demo-mark"),
  },
  {
    title: "Mark this page",
    text: "Press Mark this page. A purple date appears above the word you tapped. Only one page mark is kept, so a new one moves the mark here.",
    prepare: () => showTourDemo("page"),
    target: () => document.querySelector(".demo-day"),
  },
  {
    title: "Your note",
    text: "Type a note in the box, then press Save note. The word gets a green underline and your note appears in the right margin, like this.",
    prepare: () => showTourDemo("note"),
    target: () => document.querySelector(".demo-savenote"),
  },
  {
    title: "Save word",
    text: "Press Save word to keep this word in Words, with its meaning.",
    prepare: () => tourWordPopup(),
    target: () => tourSaveTarget(),
  },
  {
    title: "Listen",
    text: "Press Listen from this word. It reads from this word and highlights each word. Press it again to stop.",
    prepare: () => tourWordPopup(),
    target: () => document.querySelector(".listen-here"),
  },
  {
    title: "Saved words",
    text: "Press Words to see every word you saved.",
    prepare: () => { closeModal(); },
    target: () => $("glossaryBtn"),
    after: () => openWords(),
  },
  {
    title: "Sync",
    text: "Press Sync to keep your place and words on all your devices.",
    prepare: () => { closeModal(); },
    target: () => $("syncBtn"),
  },
  {
    title: "Reading settings",
    text: "Press Aa. Change anything you like, then press Save to keep it, or Cancel to undo.",
    prepare: () => { closeModal(); },
    target: () => $("settingsBtn"),
    after: () => $("settingsBtn").click(),
  },
  {
    title: "All done",
    text: "You can see this tour again from Aa, then Show intro.",
  },
];
let tourIndex = 0;

// Each example shows one button and what it does, using a sample word. Nothing here needs a PDF.
function showTourDemo(kind) {
  const sentence = (cls, extra = "") =>
    `<div class="demo-sentence">Yes, this world is <span class="demo-word ${cls}">astonishingly${extra}</span> simple.</div>`;
  const parts = {
    word: {
      title: "Example: Mark this word",
      button: `<button class="btn primary demo-mark">Mark this word</button>`,
      result: sentence("marked") + `
        <div class="margin-box meaning static">
          <div class="mlabel">Meaning</div><div class="mword">astonishingly</div>
          <div class="mtext">In an astonishing manner; so as to surprise or astonish.</div>
        </div>`,
      caption: "The word gets an orange underline. Its meaning goes in the left margin.",
    },
    page: {
      title: "Example: Mark this page",
      button: `<button class="btn demo-day">Mark this page</button>`,
      result: sentence("dated", `<span class="day-date-demo">24 Dec 2026</span>`),
      caption: "A purple date appears above the word you tapped. Marking another word moves it.",
    },
    note: {
      title: "Example: Your note",
      button: `<div class="demo-noteinput">Type your note here</div><button class="btn primary demo-savenote">Save note</button>`,
      result: sentence("noted") + `
        <div class="margin-box note static">
          <div class="mlabel">Your note</div><div class="mword">astonishingly</div>
          <div class="mtext">A word I want to remember.</div>
        </div>`,
      caption: "The word gets a green underline. Your note goes in the right margin.",
    },
  }[kind];
  const wrap = document.createElement("div");
  wrap.className = "tour-demo";
  wrap.innerHTML = `
    <div class="context">${parts.title}</div>
    <div class="demo-buttons">${parts.button}</div>
    <div class="demo-result">${parts.result}</div>
    <div class="demo-caption">${parts.caption}</div>`;
  showModal(parts.title.replace("Example: ", ""), wrap);
}

// The tour word is built in, so the popup and its buttons show with no internet or dictionary lookup.
function tourWordPopup() {
  const def = {
    phonetic: "/ˈfoʊ.kəs/",
    meanings: [{ partOfSpeech: "noun", definitions: ["The center of attention or activity."] }],
    firstDefinition: "The center of attention or activity.",
    firstExample: "Put your focus on one page at a time.",
    urduWord: "توجہ",
    urduMeaning: "کسی چیز پر خاص دھیان دینا",
    urduChecked: true,
  };
  currentWord = "focus";
  currentDefinition = def;
  lastTap = { page: null, offset: null }; // the tour word is not on the book, so no mark or note buttons
  showModal("focus", document.createTextNode(""));
  renderWord(def);
}
// Save word needs a tapped word, so the tour opens the real popup for it.
function tourSaveTarget() {
  return [...document.querySelectorAll("#modalBody button")].find((b) => b.textContent.trim().startsWith("Save")) || null;
}

function clearPulse() {
  document.querySelectorAll(".tour-pulse").forEach((el) => el.classList.remove("tour-pulse"));
}

function endTour() {
  localStorage.setItem("reader.introSeen", "1");
  document.body.classList.remove("tour-on");
  clearPulse();
  closeModal();
  document.getElementById("tourBar")?.remove();
}

function showTourStep(i) {
  tourIndex = i;
  document.body.classList.add("tour-on");
  const step = tourSteps[i];
  clearPulse();
  if (step.prepare) step.prepare();
  if (step.after) step.after();

  let bar = document.getElementById("tourBar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "tourBar";
    document.body.appendChild(bar);
  }
  bar.innerHTML = "";

  const top = document.createElement("div");
  top.className = "tour-top";
  top.textContent = `${i + 1} of ${tourSteps.length} · ${step.title}`;
  const text = document.createElement("div");
  text.className = "tour-text";
  text.textContent = step.text;
  const nav = document.createElement("div");
  nav.className = "tour-nav";

  const skip = document.createElement("button");
  skip.className = "btn";
  skip.textContent = "Skip tour";
  skip.addEventListener("click", endTour);

  const right = document.createElement("div");
  right.className = "tour-right";
  if (i > 0) {
    const back = document.createElement("button");
    back.className = "btn";
    back.textContent = "Back";
    back.addEventListener("click", () => showTourStep(i - 1));
    right.appendChild(back);
  }
  const last = i === tourSteps.length - 1;
  const next = document.createElement("button");
  next.className = "btn primary";
  next.textContent = last ? "Done" : "Next";
  next.addEventListener("click", () => (last ? endTour() : showTourStep(i + 1)));
  right.appendChild(next);

  nav.append(skip, right);
  bar.append(top, text, nav);

  pulseWhenReady(step, i, 0);
}

// The popup loads its meaning after a moment, so wait for the button to appear.
function pulseWhenReady(step, i, tries) {
  if (i !== tourIndex) return;
  const target = step.target ? step.target() : null;
  if (target && target.offsetParent !== null) {
    target.classList.add("tour-pulse");
    target.scrollIntoView({ block: "nearest", behavior: "smooth" });
  } else if (step.target && tries < 30) {
    setTimeout(() => pulseWhenReady(step, i, tries + 1), 150);
  }
}

function showWalkthrough() {
  showTourStep(0);
}
if (!localStorage.getItem("reader.introSeen")) {
  setTimeout(showWalkthrough, 400);
}

// ---------- Mark the day: a dated marker at the top of a page ----------
function dayMarkFor(page) {
  return loadMarks().find((m) => m.type === "day" && m.doc === docKey && m.page === page) || null;
}
function addDayTag(wrap, mark) {
  wrap.querySelectorAll(".day-tag").forEach((t) => t.remove());
  paintDayDates(wrap, mark.page);
}
// Purple date above the word that was tapped when the day was marked.
function paintDayDates(wrap, page) {
  wrap.querySelectorAll(".day-date").forEach((t) => t.remove());
  loadMarks()
    .filter((m) => m.type === "day" && m.doc === docKey && m.page === page && m.offset != null)
    .forEach((m) => {
      const span = wrap.querySelector(`.word-hit[data-offset="${m.offset}"]`);
      if (!span) return;
      const t = document.createElement("span");
      t.className = "day-date";
      t.textContent = markDate(m.date);
      span.appendChild(t);
    });
}
// One page mark per book. Marking another word moves it here; the old one is removed.
function dayMarkOn(page, offset) {
  const d = loadMarks().find((m) => m.type === "day" && m.doc === docKey);
  return !!d && d.page === page && d.offset === offset;
}
function toggleDayMark(page, offset = null) {
  if (!pdfDoc) return;
  const list = loadMarks().filter((m) => !(m.type === "day" && m.doc === docKey));
  if (!dayMarkOn(page, offset)) {
    list.push({ type: "day", doc: docKey, page, offset, date: new Date().toISOString() });
  }
  saveMarks(list);
  reader.querySelectorAll(".pdf-page").forEach((w) => paintDayDates(w, Number(w.dataset.page)));
}

// The word on screen, used to place the tour.
function visibleWord() {
  const words = [...document.querySelectorAll(".word, .word-hit")];
  const onScreen = words.find((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 80 && r.bottom <= window.innerHeight - 160 && r.width > 0;
  });
  return onScreen || words[0] || null;
}

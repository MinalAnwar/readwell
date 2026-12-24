// Syncs reading position and saved words between devices, for the same signed-in person.
// Books stay on each device: open the same PDF on the laptop and on the phone.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const POSITION_KEY = "reader.position.v1";
const GLOSSARY_KEY = "reader.glossary.v1";
export const enabled = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

let sb = null;
let user = null;
let resolveReady;
export const ready = new Promise((r) => (resolveReady = r));
let posTimer = null;
let pendingPos = null;

async function client() {
  if (!enabled) return null;
  if (!sb) {
    const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
    sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
  return sb;
}

export function signedIn() { return !!user; }
export function email() { return user?.email || ""; }

export async function init(onChange) {
  try {
    const c = await client();
    if (!c) return;
    const { data } = await c.auth.getSession();
    user = data.session?.user || null;
    c.auth.onAuthStateChange((_event, session) => {
      user = session?.user || null;
      if (user) pullAll().then(() => onChange?.()).catch(() => {});
      onChange?.();
    });
    if (user) await pullAll();
  } catch { /* offline or blocked: the reader still works on this device */ }
  finally { resolveReady(); }
}

export async function signIn(address) {
  const c = await client();
  if (!c) throw new Error("Sync is not set up yet.");
  const { error } = await c.auth.signInWithOtp({
    email: address,
    options: { emailRedirectTo: location.origin + location.pathname },
  });
  if (error) throw error;
}

export async function signOut() {
  const c = await client();
  await c?.auth.signOut();
  user = null;
}

// Position: saved a moment after the last change, so scrolling does not send a request each time.
export function pushPosition(docKey, pos) {
  if (!user) return;
  pendingPos = { docKey, pos };
  clearTimeout(posTimer);
  posTimer = setTimeout(flushPosition, 2000);
}
async function flushPosition() {
  if (!pendingPos || !user) return;
  const { docKey, pos } = pendingPos;
  pendingPos = null;
  const c = await client();
  await c.from("reader_positions").upsert({
    user_id: user.id,
    doc_key: docKey,
    page: pos.page,
    sentence: pos.sentence || "",
    updated_at: new Date(pos.updatedAt || Date.now()).toISOString(),
  });
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && pendingPos) {
    clearTimeout(posTimer);
    flushPosition().catch(() => {});
  }
});

// Words: this device's list is sent; words removed here are removed from the account.
export async function pushWords(list) {
  if (!user) return;
  const c = await client();
  if (list.length) {
    await c.from("reader_words").upsert(list.map((g) => ({
      user_id: user.id,
      word: g.word,
      meaning: g.meaning || "",
      urdu: g.urdu || "",
      saved_at: g.savedAt || new Date().toISOString(),
    })));
  }
  const { data: remote } = await c.from("reader_words").select("word");
  const keep = new Set(list.map((g) => g.word));
  const gone = (remote || []).map((r) => r.word).filter((w) => !keep.has(w));
  if (gone.length) await c.from("reader_words").delete().in("word", gone);
}

// Brings the other device's positions and words into this device.
export async function pullAll() {
  const c = await client();
  if (!c || !user) return;
  const [{ data: positions }, { data: words }] = await Promise.all([
    c.from("reader_positions").select("*"),
    c.from("reader_words").select("*"),
  ]);

  const all = JSON.parse(localStorage.getItem(POSITION_KEY) || "{}");
  for (const r of positions || []) {
    const t = Date.parse(r.updated_at);
    const local = all[r.doc_key];
    if (!local || (local.updatedAt || 0) < t) {
      all[r.doc_key] = { page: r.page, sentence: r.sentence || "", updatedAt: t };
    }
  }
  localStorage.setItem(POSITION_KEY, JSON.stringify(all));

  const list = JSON.parse(localStorage.getItem(GLOSSARY_KEY) || "[]");
  const have = new Set(list.map((g) => g.word));
  for (const w of words || []) {
    if (!have.has(w.word)) {
      list.push({ word: w.word, meaning: w.meaning, urdu: w.urdu, savedAt: w.saved_at });
    }
  }
  localStorage.setItem(GLOSSARY_KEY, JSON.stringify(list));
  await pushWords(list);
}

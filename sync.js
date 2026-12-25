/* ============================================================
   sync.js — مزامنة البرنامج مع حساب جوجل
   البيانات كلها ورا تسجيل الدخول، ومفيش أي محتوى في الملفات العامة.
   المسار: apps/{appId}/users/{uid}   (مستند النصوص + مستندات الصور)
   كل مستند: {data: نص JSON, at, updatedAt} — نفس شكل مستندات مشروع shady-apps
   ============================================================ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, onAuthStateChanged,
  signInWithPopup, signInWithRedirect, getRedirectResult, signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, setDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const APP = window.FW_APP_ID || "fw";        // مستند النصوص
const CHUNK = window.FW_CHUNK_PREFIX || (APP + "p");  // مستندات الصور: fwp1, fwp2...
const MAX_DATA = 850000;
const FILE_APP = "fwf";
const PART_CHARS = 600000;                      // أقل من حد القاعدة (900 ألف)
const LABEL = window.FW_LABEL || document.title || "البرنامج";

const cfg = window.FIREBASE_CONFIG || {};
let app = null, auth = null, db = null;
try {
  app = initializeApp(cfg);
  auth = getAuth(app);
  try { db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
  catch (e) { db = getFirestore(app); }
} catch (e) { console.error("firebase init failed", e); }

/* ---------- الحالة ---------- */
let uid = null, email = "";
let meta = null;            // {v,at,title,subtitle,floors,notes,chunks:{1:bytes},manifest:{photoId:chunkIndex}}
let photos = {};            // photoId -> dataURL (كاش محلي)
let status = "guest";
let dataCbs = [], statusCbs = [];
let unsubMeta = null, pushTimer = null, loadedChunks = {};
let fileCache = {};
const fileRef = (token) => doc(db, "apps", token, "users", uid);

const K_META = (u) => u ? "fw.meta." + u : "fw.meta";
const K_PHOTOS = (u) => u ? "fw.photos." + u : "fw.photos";

function notifyData() { dataCbs.forEach((f) => { try { f(meta, photos); } catch (e) {} }); }
function setStatus(s, msg) { status = s; statusCbs.forEach((f) => { try { f(s, msg || ""); } catch (e) {} }); }

function readLocal(u) {
  try {
    const m = localStorage.getItem(K_META(u));
    const p = localStorage.getItem(K_PHOTOS(u));
    meta = m ? JSON.parse(m) : null;
    photos = p ? JSON.parse(p) : {};
  } catch (e) { meta = null; photos = {}; }
}
function writeLocal(u) {
  try {
    if (meta) localStorage.setItem(K_META(u), JSON.stringify(meta));
    localStorage.setItem(K_PHOTOS(u), JSON.stringify(photos));
  } catch (e) { setStatus("error", "مش قادر أحفظ على الجهاز — المساحة قربت تمتلئ"); }
}

/* ---------- مستندات ---------- */
const metaRef = () => doc(db, "apps", APP, "users", uid);
const chunkRef = (i) => doc(db, "apps", CHUNK + i, "users", uid);

async function pushMeta() {
  if (!db || !uid || !meta) return;
  try { if (JSON.stringify(meta).length > 880000) { setStatus("error", "المساحة امتلت — امسح عنصر أو ملف"); return; } } catch (e) {}
  meta.at = new Date().toISOString();
  writeLocal(uid);
  try {
    await setDoc(metaRef(), { data: JSON.stringify(meta), at: meta.at, updatedAt: serverTimestamp() }, { merge: true });
    setStatus("synced");
  } catch (e) { setStatus("error", "المزامنة متوقفة — البيانات محفوظة على الجهاز"); }
}

async function pushChunk(i) {
  if (!db || !uid || !meta) return;
  const payload = {};
  Object.keys(meta.manifest).forEach((pid) => { if (meta.manifest[pid] === i && photos[pid]) payload[pid] = photos[pid]; });
  const raw = JSON.stringify(payload);
  meta.chunks = meta.chunks || {};
  meta.chunks[i] = raw.length;
  meta.at = new Date().toISOString();
  writeLocal(uid);
  try {
    await setDoc(chunkRef(i), { data: raw, at: meta.at, updatedAt: serverTimestamp() }, { merge: true });
    await pushMeta();
    setStatus("synced");
  } catch (e) { setStatus("error", "الصورة ماتزامنتش — جرّب تاني"); }
}

async function pullChunk(i) {
  if (!db || !uid || loadedChunks[i]) return;
  loadedChunks[i] = true;
  try {
    const snap = await getDoc(chunkRef(i));
    if (snap.exists()) {
      const raw = (snap.data() || {}).data || "{}";
      const obj = JSON.parse(raw);
      Object.keys(obj).forEach((k) => { photos[k] = obj[k]; });
      writeLocal(uid);
      notifyData();
    }
  } catch (e) { loadedChunks[i] = false; }
}

function loadAllChunks() {
  const list = Object.keys((meta && meta.chunks) || {}).map(Number).sort((a, b) => a - b);
  list.forEach((i) => pullChunk(i));
}

async function pullMeta() {
  if (!db || !uid) return;
  try {
    const snap = await getDoc(metaRef());
    if (snap.exists()) {
      const d = snap.data() || {};
      const cloudRaw = typeof d.data === "string" ? d.data : "";
      const cloudAt = String(d.at || "");
      if (cloudRaw && (!meta || cloudAt > (meta.at || ""))) {
        meta = JSON.parse(cloudRaw);
        writeLocal(uid);
        loadedChunks = {};
        notifyData();
        loadAllChunks();
      }
    }
  } catch (e) { setStatus("error", "مش قادر أجيب بياناتك دلوقتي"); }
}

function attachMetaListener() {
  if (!db || !uid) return;
  if (unsubMeta) { try { unsubMeta(); } catch (e) {} }
  unsubMeta = onSnapshot(metaRef(), (snap) => {
    if (!snap.exists() || snap.metadata.hasPendingWrites) return;
    const d = snap.data() || {};
    const raw = typeof d.data === "string" ? d.data : "";
    if (!raw) return;
    const cloudAt = String(d.at || "");
    if (!meta || cloudAt > (meta.at || "")) {
      try {
        meta = JSON.parse(raw);
        writeLocal(uid);
        loadedChunks = {};
        notifyData();
        loadAllChunks();
        setStatus("synced");
      } catch (e) {}
    }
  }, () => setStatus("error", "المزامنة متوقفة — البيانات محفوظة على الجهاز"));
}

/* ---------- واجهة عامة للبرنامج ---------- */
window.FW = {
  onData(cb) { dataCbs.push(cb); if (meta) cb(meta, photos); },
  onStatus(cb) { statusCbs.push(cb); cb(status, ""); },
  meta() { return meta; },
  photos() { return photos; },
  photo(id) { return photos[id] || null; },
  email() { return email; },
  uid() { return uid; },
  status() { return status; },

  /* إنشاء/تعديل بيانات (بدون صور) */
  setMeta(m) { meta = m; clearTimeout(pushTimer); pushTimer = setTimeout(pushMeta, 600); notifyData(); },

  /* إضافة صورة جديدة */
  addPhoto(id, dataURL) {
    if (!meta) return;
    photos[id] = dataURL;
    meta.chunks = meta.chunks || {};
    meta.manifest = meta.manifest || {};
    const idxs = Object.keys(meta.chunks).map(Number).sort((a, b) => a - b);
    let target = idxs.length ? idxs[idxs.length - 1] : 1;
    const used = meta.chunks[target] || 0;
    const need = dataURL.length + 40;
    if (used + need > MAX_DATA || !meta.chunks[target]) { target = target + 1; meta.chunks[target] = 0; }
    meta.manifest[id] = target;
    meta.chunks[target] = (meta.chunks[target] || 0) + need;
    writeLocal(uid);
    notifyData();
    pushChunk(target);
  },

  removePhoto(id) {
    if (!meta || !meta.manifest) return;
    const i = meta.manifest[id];
    delete photos[id];
    delete meta.manifest[id];
    if (i) pushChunk(i);
  },

  /* استيراد البيانات الأولية (مرة واحدة) */
  async importSeed(obj, cb) {
    meta = {
      v: 1, at: "", title: obj.title || "", subtitle: obj.subtitle || "",
      floors: obj.floors || [], notes: obj.notes || [],
      chunks: {}, manifest: {}
    };
    photos = {};
    const keys = Object.keys(obj.photos || {});
    let idx = 1, used = 0;
    meta.chunks[1] = 0;
    for (const k of keys) {
      const d = obj.photos[k];
      if (used + d.length + 40 > MAX_DATA) { idx++; used = 0; meta.chunks[idx] = 0; }
      photos[k] = d;
      meta.manifest[k] = idx;
      used += d.length + 40;
      meta.chunks[idx] = used;
    }
    writeLocal(uid);
    notifyData();
    setStatus("saving");
    try {
      const order = Object.keys(meta.chunks).map(Number).sort((a, b) => a - b);
      for (const i of order) { loadedChunks[i] = true; await pushChunk(i); }
      await pushMeta();
      setStatus("synced");
      if (cb) cb(null);
    } catch (e) {
      setStatus("error", "الاستيراد مكمّلش — جرّب تاني");
      if (cb) cb(e);
    }
  },

  async retry() {
    if (!db || !uid || !meta) return;
    setStatus("saving");
    const order = Object.keys(meta.chunks || {}).map(Number).sort((a, b) => a - b);
    for (const i of order) { loadedChunks[i] = true; await pushChunk(i); }
    await pushMeta();
    setStatus("synced");
  },


  /* ---------- ملفات (مستندات) — أجزاء منفصلة ---------- */
  async putFile(fid, b64, onProgress) {
    if (!db || !uid || !meta) throw new Error('noauth');
    const total = Math.ceil(b64.length / PART_CHARS);
    const parts = [];
    for (let i = 0; i < total; i++) {
      const slice = b64.slice(i * PART_CHARS, (i + 1) * PART_CHARS);
      const token = FILE_APP + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + i;
      const payload = JSON.stringify({ fid: fid, i: i, n: total, d: slice });
      await setDoc(fileRef(token), { data: payload, at: new Date().toISOString(), updatedAt: serverTimestamp() }, { merge: true });
      parts.push(token);
      if (onProgress) onProgress(i + 1, total);
    }
    return parts;
  },

    async getFile(fid) {
    if (fileCache[fid]) return fileCache[fid];
    // سجل الملف محفوظ على البند نفسه (item.files) — بما فيها البنود المحذوفة
    let f = null;
    for (const x of (meta && meta.items) || []) {
      f = ((x && x.files) || []).find((r) => r && r.fid === fid) || null;
      if (f) break;
    }
    if (!f) throw new Error('سجل الملف مش موجود');
    const parts = f.parts || [];
    if (!parts.length) throw new Error('الملف مالوش أجزاء محفوظة');
    const chunks = [];
    for (let i = 0; i < parts.length; i++) {
      const snap = await getDoc(fileRef(parts[i]));
      let d = '';
      if (snap.exists()) {
        try { d = JSON.parse((snap.data() || {}).data || '{}').d || ''; } catch (e) {}
      }
      // جزء ناقص = ملف تالف، فبنوقف بدل ما نرجّع محتوى مقطوع
      if (!d) throw new Error('الملف ناقص: الجزء ' + (i + 1) + ' من ' + parts.length + ' مش موجود أو تالف');
      chunks.push(d);
    }
    const b64 = chunks.join('');
    fileCache[fid] = b64;
    return b64;
  },

  dropFile(fid) {
    if (!meta) return;
    delete fileCache[fid];
    if (meta.files) delete meta.files[fid];
    writeLocal(uid);
    notifyData();
    pushMeta();
  },

  async signIn() {
    if (!auth) return;
    try { await signInWithPopup(auth, provider); }
    catch (e) {
      const c = (e && e.code) || "";
      if (c === "auth/popup-blocked" || c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request" || c === "auth/operation-not-supported-in-this-environment") {
        try { await signInWithRedirect(auth, provider); } catch (e2) { setStatus("gate", "مش قادر أفتح صفحة الدخول"); }
      } else if (c === "auth/unauthorized-domain") setStatus("gate", "الدومين ده مش مصرّح بيه في Firebase");
      else if (c === "auth/network-request-failed") setStatus("gate", "النت واقف — جرّب تاني");
      else setStatus("gate", "حصلت مشكلة في الدخول");
    }
  },
  signOut() { if (auth) signOut(auth).catch(() => {}); },
  skip() { skipped = true; setStatus("guest"); }
};

/* ---------- الدخول ---------- */
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: "select_account" });
let skipped = false;

if (auth) {
  onAuthStateChanged(auth, async (user) => {
    const stored = localStorage.getItem(APP + ".activeUid") || "";
    if (user) {
      if (stored && stored !== user.uid) { localStorage.setItem(APP + ".activeUid", user.uid); location.reload(); return; }
      if (!stored) { localStorage.setItem(APP + ".activeUid", user.uid); location.reload(); return; }
      uid = user.uid; email = user.email || ""; skipped = false;
      readLocal(uid);
      notifyData();
      setStatus("loading");
      await pullMeta();
      attachMetaListener();
      loadAllChunks();
      setStatus("synced");
    } else {
      uid = null; email = ""; meta = null; photos = {}; loadedChunks = {};
      if (stored) { localStorage.removeItem(APP + ".activeUid"); location.reload(); return; }
      readLocal(null);
      notifyData();
      if (!skipped) setStatus("gate");
    }
  });
  getRedirectResult(auth).catch(() => {});
} else {
  setStatus("error", "المزامنة مش متاحة — البرنامج شغال على الجهاز بس");
}

window.addEventListener("online", () => { if (uid && meta) pushMeta(); });

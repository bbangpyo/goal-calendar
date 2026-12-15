// Sync between devices through Firebase (email + password sign-in, Cloud Firestore).
//
// The app always works from its own saved copy (localStorage). Sync keeps `base`: the last state the
// server confirmed. Whatever differs between base and the current state is this device's unsent change, so
//   new state = server state + unsent changes
// Both are compared field by field, so checking one goal on the phone and another on the PC keeps both.
// Nothing counts as sent until the server confirms it; changes made offline survive closing the app.
//
// Cloud layout: users/{uid}/data/settings, users/{uid}/data/{YYYY-MM} and users/{uid}/data/pg-{pageId}
// Files: users/{uid}/files/{id} (name, size, type, pieces) with the bytes in users/{uid}/files/{id}/c/{n}
// Page history: users/{uid}/ver/{pageId}~{time}
import { firebaseConfig } from "./firebase-config.js?v=62";

const SDK = "https://www.gstatic.com/firebasejs/13.4.0/";
const GC = window.GC;
const $ = (id) => document.getElementById(id);

// ---------- app state <-> flat field map ----------
const SEP = "\u0000";
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// Firestore hands maps back with their keys in its own order, so values are compared as text with
// sorted keys: the same content always gives the same text, whichever side it came from
function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
// what a device saved earlier may be in the old (unsorted) text form: bring it to the same form,
// or every page would look edited and this device's old copy would be pushed over newer ones
const recanon = (obj) => new Map(Object.entries(obj || {}).map(([k, v]) => { try { return [k, canon(JSON.parse(v))]; } catch (e) { return [k, v]; } }));
// lists are stored as maps keyed by id, with `o` keeping the order
function putList(out, prefix, list) {
  let max = -1;
  for (const x of list) if (typeof x.o === "number") max = Math.max(max, x.o);
  for (const x of list) {
    if (typeof x.o !== "number") x.o = ++max;
    for (const [k, v] of Object.entries(x)) if (k !== "id" && v !== undefined) out.set([...prefix, x.id, k].join(SEP), canon(v));
  }
}
export function flatten(state) {
  const out = new Map();
  putList(out, ["settings", "recurring"], state.settings.recurring);
  putList(out, ["settings", "weekly"], state.settings.weekly);
  putList(out, ["settings", "schedules"], state.settings.schedules || []);
  putList(out, ["settings", "monthly"], state.settings.monthly || []);
  putList(out, ["settings", "yearly"], state.settings.yearly || []);
  putList(out, ["settings", "appts"], state.settings.appts || []);
  putList(out, ["settings", "mnotes"], state.settings.mnotes || []);
  putList(out, ["settings", "periods"], state.settings.periods || []);
  putList(out, ["settings", "wishes"], state.settings.wishes || []);
  // each page is its own cloud document (pg-<id>), so many long pages never hit the 1 MB per-document limit
  for (const pg of state.settings.pages || []) for (const [k, v] of Object.entries(pg)) if (k !== "id" && v !== undefined) out.set(["pg-" + pg.id, k].join(SEP), canon(v));
  putList(out, ["settings", "pitems"], state.settings.pitems || []);
  for (const [mk, m] of Object.entries(state.months)) {
    for (const [key, d] of Object.entries(m.days || {})) {
      for (const id of Object.keys(d.done || {})) if (d.done[id]) out.set([mk, "days", key, "done", id].join(SEP), "true");
      putList(out, [mk, "days", key, "extra"], d.extra || []);
      for (const id of Object.keys(d.sdone || {})) if (d.sdone[id]) out.set([mk, "days", key, "sdone", id].join(SEP), "true");
      for (const id of Object.keys(d.sskip || {})) if (d.sskip[id]) out.set([mk, "days", key, "sskip", id].join(SEP), "true");
      putList(out, [mk, "days", key, "events"], d.events || []);
      putList(out, [mk, "days", key, "appts"], d.appts || []);
      for (const id of Object.keys(d.askip || {})) if (d.askip[id]) out.set([mk, "days", key, "askip", id].join(SEP), "true");
    }
    for (const f of ["month", "year"]) {
      const p = m[f]; if (!p) continue;
      for (const id of Object.keys(p.done || {})) if (p.done[id]) out.set([mk, f, "done", id].join(SEP), "true");
      putList(out, [mk, f, "items"], p.items || []);
    }
    for (const [key, w] of Object.entries(m.weeks || {})) {
      for (const id of Object.keys(w.done || {})) if (w.done[id]) out.set([mk, "weeks", key, "done", id].join(SEP), "true");
      putList(out, [mk, "weeks", key, "items"], w.items || []);
    }
  }
  return out;
}
function getList(map) {
  // an entry without a title is what is left when one device deleted it while another edited it
  return Object.entries(isObj(map) ? map : {})
    .filter(([, v]) => isObj(v) && typeof v.title === "string")
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => (a.o ?? 0) - (b.o ?? 0) || (a.id < b.id ? -1 : 1));
}
const getDone = (map) => Object.fromEntries(Object.entries(isObj(map) ? map : {}).filter(([, v]) => v === true));
// docs: { settings: {...}, "2026-11": {...} } exactly as stored in the cloud
export function fromDocs(docs) {
  const st = docs.settings || {};
  const state = {
    settings: {
      recurring: getList(st.recurring).filter((g) => Array.isArray(g.versions) && g.versions.length && typeof g.created === "string"),
      weekly: getList(st.weekly).filter((g) => typeof g.created === "string"),
      monthly: getList(st.monthly).filter((g) => typeof g.created === "string"),
      yearly: getList(st.yearly).filter((g) => typeof g.created === "string"),
      appts: getList(st.appts).filter((g) => typeof g.from === "string" && ["w", "m", "y", "n"].includes(g.rep)),
      mnotes: getList(st.mnotes).filter((n) => typeof n.month === "number"),
      periods: getList(st.periods).filter((g) => typeof g.start === "string" && typeof g.end === "string"),
      wishes: getList(st.wishes),
      pages: (() => { // pg-<id> documents, plus pages older versions kept inside settings
        // a page made before pages got their own documents still sits in settings, while later edits
        // land in pg-<id>: read both together (pg-<id> wins field by field) so edits are never ignored
        const old = isObj(st.pages) ? st.pages : {};
        const ids = new Set([...Object.keys(old), ...Object.keys(docs).filter((k) => k.startsWith("pg-")).map((k) => k.slice(3))]);
        return [...ids].map((id) => ({ id, ...(isObj(old[id]) ? old[id] : {}), ...(isObj(docs["pg-" + id]) ? docs["pg-" + id] : {}) }))
          .filter((x) => typeof x.title === "string")
          .sort((a, b) => (a.o ?? 0) - (b.o ?? 0) || (a.id < b.id ? -1 : 1));
      })(),
      pitems: getList(st.pitems).filter((i) => typeof i.page === "string"),
      schedules: getList(st.schedules).filter((g) => typeof g.from === "string" && (((g.rep === "m" || g.rep === "y") && typeof g.day === "number") || (g.rep === "n" && typeof g.nth === "number"))),
    },
    months: {},
  };
  for (const [mk, m] of Object.entries(docs)) {
    if (!/^\d{4}-\d{2}$/.test(mk)) continue;
    const month = (state.months[mk] = { days: {}, weeks: {} });
    for (const [k, d] of Object.entries(isObj(m.days) ? m.days : {})) month.days[k] = { done: getDone(d.done), extra: getList(d.extra), sdone: getDone(d.sdone), sskip: getDone(d.sskip), events: getList(d.events), appts: getList(d.appts), askip: getDone(d.askip) };
    for (const f of ["month", "year"]) if (isObj(m[f])) month[f] = { done: getDone(m[f].done), items: getList(m[f].items) };
    for (const [k, w] of Object.entries(isObj(m.weeks) ? m.weeks : {})) month.weeks[k] = { done: getDone(w.done), items: getList(w.items) };
  }
  return state;
}
export function unflatten(flat) {
  const docs = {};
  for (const [path, v] of flat) {
    const seg = path.split(SEP);
    let o = docs;
    seg.slice(0, -1).forEach((s) => { o = o[s] ||= {}; });
    o[seg[seg.length - 1]] = JSON.parse(v);
  }
  return fromDocs(docs);
}
// changes that turn a into b; null = removed
export function diff(a, b) {
  const d = new Map();
  for (const [k, v] of b) if (a.get(k) !== v) d.set(k, v);
  for (const k of a.keys()) if (!b.has(k)) d.set(k, null);
  return d;
}
export function apply(a, d) {
  const r = new Map(a);
  for (const [k, v] of d) if (v === null) r.delete(k); else r.set(k, v);
  return r;
}

// ---------- sync ----------
let fb = null;          // loaded SDK { auth, db, A, F }
let user = null;
let stop = null;        // unsubscribe from the cloud listener
let base = new Map();   // last state confirmed by the server
let ready = false;      // got the first server state since sign-in
let inflight = false;
let latest = null;      // server state received while a write was in flight
let error = "";
let online = true;
let flushT;

const keepBase = () => { GC.meta = user ? { uid: user.uid, base: Object.fromEntries(base) } : GC.meta; GC.persist(); };
const unsent = () => diff(base, flatten(GC.state()));

function useState(flat) {
  if (diff(flatten(GC.state()), flat).size) GC.replace(unflatten(flat));
}

// every page that differs from what the server last confirmed gets a fresh "edited at" (mt) stamp.
// The server rules only accept page changes that move mt forward, which stops copies of the app from
// before this fix (they never stamp) from writing old pages over new ones.
const mtOf = (m, pre) => { try { return Number(JSON.parse(m.get(pre + "mt") || "0")) || 0; } catch (e) { return 0; } };
function stampPages() {
  const now = Date.now();
  for (const p of GC.state().settings.pages || []) {
    const pre = "pg-" + p.id + SEP;
    const changed = Object.entries(p).some(([k, v]) => k !== "id" && k !== "mt" && v !== undefined && base.get(pre + k) !== canon(v))
      || [...base.keys()].some((k) => k.startsWith(pre) && !k.endsWith(SEP + "mt") && p[k.slice(pre.length)] === undefined);
    const bm = mtOf(base, pre);
    if (changed && !(p.mt > bm)) p.mt = Math.max(now, bm + 1);
  }
}
let staleWarned = 0;
// pages still kept inside settings (made by versions before pages got their own documents) are
// moved, whole, into pg-<id> in one write, and their settings copy is removed
let moved = false;
async function movePages(docs) {
  const { F, db } = fb;
  const uid = user.uid;
  const old = docs.settings.pages;
  const b = F.writeBatch(db);
  for (const [id, v] of Object.entries(old)) {
    const page = { ...(isObj(v) ? v : {}), ...(isObj(docs["pg-" + id]) ? docs["pg-" + id] : {}) };
    if (typeof page.title === "string") b.set(F.doc(db, "users", uid, "data", "pg-" + id), { ...page, mt: Math.max(Date.now(), Number(page.mt) || 0) + 1 });
  }
  b.update(F.doc(db, "users", uid, "data", "settings"), { pages: F.deleteField() });
  inflight = true;
  try { await b.commit(); } catch (e) { error = message(e); paint(); }
  finally {
    inflight = false;
    const l = latest; latest = null;
    if (user?.uid === uid) onServer(l || docs); // carry on even if the move failed
  }
}
function onServer(docs) {
  if (!moved && isObj(docs.settings?.pages) && Object.keys(docs.settings.pages).length) {
    moved = true; // once per start; if it fails, the merged read above still keeps edits
    movePages(docs);
    return;
  }
  const server = flatten(fromDocs(docs));
  stampPages();
  const mine = flatten(GC.state());
  // the cloud copy disappeared (wiped in the console): put this device's copy back instead of erasing it
  if (!server.size && base.size && mine.size) base = new Map();
  const changes = diff(base, mine);
  // a page changed here and somewhere else too: the copy that was edited most recently wins,
  // so a device holding an old copy can never push it over newer writing
  const pagesHere = new Set([...changes.keys()].filter((k) => k.startsWith("pg-")).map((k) => k.split(SEP)[0]));
  for (const d of pagesHere) {
    const pre = d + SEP;
    const remote = [...server.keys(), ...base.keys()].some((k) => k.startsWith(pre) && server.get(k) !== base.get(k));
    if (!remote) continue;
    const mt = (m) => { try { return Number(JSON.parse(m.get(pre + "mt") || "0")) || 0; } catch (e) { return 0; } };
    if (mt(server) > mt(mine)) for (const k of [...changes.keys()]) if (k.startsWith(pre)) changes.delete(k);
  }
  // someone changed a page without moving its "edited at" forward: that is an old copy of the app
  // writing what it had. Keep ours and put it back, and say so.
  const docs2 = new Set([...server.keys(), ...base.keys()].filter((k) => k.startsWith("pg-")).map((k) => k.split(SEP)[0]));
  for (const d of docs2) {
    const pre = d + SEP;
    if (!base.has(pre + "title") || !mine.has(pre + "title")) continue;
    const touched = [...server.keys(), ...base.keys()].some((k) => k.startsWith(pre) && !k.endsWith(SEP + "mt") && server.get(k) !== base.get(k));
    if (!touched || mtOf(server, pre) > mtOf(base, pre)) continue;
    for (const [k, v] of mine) if (k.startsWith(pre) && server.get(k) !== v) changes.set(k, v);
    for (const k of server.keys()) if (k.startsWith(pre) && !mine.has(k)) changes.set(k, null);
    if (Date.now() - staleWarned > 60000) { staleWarned = Date.now(); GC.toast("다른 곳에 열린 옛 버전 앱이 페이지를 덮어쓰려 해서 막았어요. 다른 탭·앱을 닫아 주세요"); }
  }
  base = server;
  if (!ready) setTimeout(pushFiles, 1500); // files saved here while signed out or offline
  ready = true;
  error = "";
  useState(apply(server, changes));
  keepBase();
  paint();
  if (changes.size) flush();
}

// safety net: if something keeps saving the same thing over and over, stop for a minute instead of
// burning through the free daily quota
const recentWrites = [];
let pausedUntil = 0;
const PAUSED = "저장이 너무 잦아서 연동을 1분 멈췄어요. 다른 기기에 옛 버전 앱이 열려 있으면 닫아 주세요.";
async function flush() {
  if (!user || !ready || inflight) return;
  stampPages();
  const changes = unsent();
  const now = Date.now();
  if (now >= pausedUntil && error === PAUSED) error = ""; // the pause is over: stop showing it
  if (!changes.size) { paint(); return; }
  while (recentWrites.length && now - recentWrites[0] > 60000) recentWrites.shift();
  if (now < pausedUntil) return;
  if (recentWrites.length >= 40) {
    pausedUntil = now + 60000; error = PAUSED;
    paint(); setTimeout(flush, 60500); return;
  }
  recentWrites.push(now);
  inflight = true;
  const uid = user.uid;
  paint();
  try {
    await write(uid, changes);
    if (user?.uid !== uid) return;
    base = apply(base, changes);
    error = "";
    keepBase();
  } catch (e) {
    if (user?.uid === uid) error = message(e);
    return;
  } finally {
    inflight = false;
    const l = latest; latest = null;
    // a server copy that arrived while we were writing may be from just before our write landed:
    // using it would put the old text back. Only take it if it already has what we just wrote.
    if (user?.uid === uid && l && hasAll(l, changes)) onServer(l);
    paint();
  }
  if (unsent().size) flush();
}

function hasAll(docs, changes) {
  const f = flatten(fromDocs(docs));
  for (const [k, v] of changes) if (v === null ? f.has(k) : f.get(k) !== v) return false;
  return true;
}

async function write(uid, changes) {
  const { F, db } = fb;
  const docs = {};
  for (const [path, v] of changes) {
    const seg = path.split(SEP);
    let o = docs;
    seg.slice(0, -1).forEach((s) => { o = o[s] ||= {}; });
    o[seg[seg.length - 1]] = v === null ? F.deleteField() : JSON.parse(v);
  }
  const b = F.writeBatch(db);
  for (const [name, data] of Object.entries(docs)) b.set(F.doc(db, "users", uid, "data", name), data, { merge: true });
  await b.commit(); // resolves only when the server has it
}

function listen() {
  stop?.();
  const { F, db } = fb;
  stop = F.onSnapshot(F.collection(db, "users", user.uid, "data"), { includeMetadataChanges: true }, (snap) => {
    online = !snap.metadata.fromCache;
    if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) { latest = null; paint(); return; }
    const docs = {};
    snap.forEach((d) => { docs[d.id] = d.data(); });
    if (inflight) latest = docs; else onServer(docs);
  }, (e) => { stop = null; error = message(e); paint(); });
}

async function onUser(u) {
  stop?.(); stop = null;
  ready = false; latest = null; error = "";
  if (!u) { user = null; base = new Map(); paint(); return; }
  const saved = GC.meta;
  if (saved && saved.uid !== u.uid) {
    // records on this device belong to another account
    const left = diff(recanon(saved.base), flatten(GC.state()));
    if (left.size) {
      user = null;
      await fb.A.signOut(fb.auth);
      error = "다른 계정의 아직 올리지 못한 기록이 이 기기에 있어요. 그 계정으로 먼저 로그인해 주세요.";
      paint();
      return;
    }
    GC.meta = null;
    GC.replace({ settings: { recurring: [], weekly: [], schedules: [], monthly: [], yearly: [], appts: [], mnotes: [], periods: [], wishes: [], pages: [], pitems: [] }, months: {} });
  }
  user = u;
  base = recanon((saved && saved.uid === u.uid && saved.base) || {});
  paint();
  listen();
}

function message(e) {
  const c = e?.code || "";
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(c)) return "이메일이나 비밀번호가 맞지 않아요.";
  if (/invalid-email/.test(c)) return "이메일 주소를 확인해 주세요.";
  if (/too-many-requests/.test(c)) return "시도가 많아 잠시 막혔어요. 조금 뒤에 다시 해 주세요.";
  if (/network|unavailable/.test(c)) return "인터넷 연결을 확인해 주세요.";
  if (/permission-denied/.test(c)) return "저장소 권한이 거부됐어요. Firestore 규칙을 확인해 주세요.";
  if (/resource-exhausted/.test(c)) return "오늘 무료 사용량을 다 썼어요. 기록은 이 기기에 남아 있고 나중에 올라가요.";
  return "연동 중 문제가 생겼어요" + (c ? ` (${c})` : "") + ".";
}

// ---------- files ----------
// Firebase Storage needs a paid plan, so files go into Firestore (free 1 GB) cut into pieces under 1 MB.
// The pieces go up first and the files/{id} entry last, so an entry only exists once the whole file is there.
const CHUNK = 900 * 1024;
let pushing = false, again = false, fileError = "";
const fileMsg = (e) => /permission-denied/.test(e?.code || e?.message || "")
  ? "파일·페이지 기록을 클라우드에 올리려면 Firebase 규칙을 한 번 바꿔야 해요. (파일은 이 기기에는 저장돼 있어요)"
  : message(e);
async function pushFiles() {
  if (!fb || !user) return;
  if (pushing) { again = true; return; }
  pushing = true;
  const { F, db } = fb, uid = user.uid;
  try {
    do {
      again = false;
      for (const m of await GC.files.allMeta()) {
        if (m.up || user?.uid !== uid) continue;
        const blob = await GC.files.localBlob(m.id); if (!blob) continue;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const n = Math.max(1, Math.ceil(bytes.length / CHUNK));
        for (let k = 0; k < n; k++) {
          GC.files.status.set(m.id, Math.round((k / n) * 100)); GC.filesChanged(m.id);
          await F.setDoc(F.doc(db, "users", uid, "files", m.id, "c", String(k)), { d: F.Bytes.fromUint8Array(bytes.subarray(k * CHUNK, (k + 1) * CHUNK)) });
        }
        await F.setDoc(F.doc(db, "users", uid, "files", m.id), { name: m.name, size: m.size, type: m.type, created: m.created, n });
        await GC.files.markUp(m.id);
        GC.files.status.delete(m.id); GC.filesChanged(m.id);
      }
    } while (again);
    fileError = "";
  } catch (e) {
    fileError = fileMsg(e);
  } finally {
    pushing = false; GC.files.status.clear(); GC.filesChanged();
  }
}
async function pullFile(id) {
  if (!fb || !user) return null;
  const { F, db } = fb, uid = user.uid;
  const ms = await F.getDoc(F.doc(db, "users", uid, "files", id));
  if (!ms.exists()) return null;
  const m = ms.data(), parts = [];
  for (let k = 0; k < m.n; k++) parts.push((await F.getDoc(F.doc(db, "users", uid, "files", id, "c", String(k)))).data().d.toUint8Array());
  return { meta: { id, name: m.name, size: m.size, type: m.type, created: m.created }, blob: new Blob(parts, { type: m.type || "" }) };
}
async function cloudFiles() {
  if (!fb || !user) return null;
  const { F, db } = fb;
  const s = await F.getDocs(F.collection(db, "users", user.uid, "files"));
  return s.docs.map((d) => ({ id: d.id, ...d.data() }));
}
async function dropFile(id) {
  if (!fb || !user) return;
  const { F, db } = fb, uid = user.uid, ref = F.doc(db, "users", uid, "files", id);
  const ms = await F.getDoc(ref), n = ms.exists() ? ms.data().n || 0 : 0;
  const b = F.writeBatch(db);
  for (let k = 0; k < n; k++) b.delete(F.doc(db, "users", uid, "files", id, "c", String(k)));
  b.delete(ref); await b.commit();
}
// ---------- page history ----------
const VER_KEEP = 30 * 24 * 3600 * 1000;
async function verPut(pid, t, json) {
  if (!fb || !user || json.length > 900000) return;
  const { F, db } = fb;
  try { await F.setDoc(F.doc(db, "users", user.uid, "ver", pid + "~" + t), { page: pid, t, json }); }
  catch (e) { fileError = fileMsg(e); GC.filesChanged(); }
}
async function verList(pid) {
  if (!fb || !user) return [];
  const { F, db } = fb, uid = user.uid;
  const s = await F.getDocs(F.query(F.collection(db, "users", uid, "ver"), F.where("page", "==", pid)));
  const out = [], old = [];
  s.forEach((d) => { const v = d.data(); (v.t < Date.now() - VER_KEEP ? old : out).push(v); });
  if (old.length) { const b = F.writeBatch(db); old.forEach((v) => b.delete(F.doc(db, "users", uid, "ver", pid + "~" + v.t))); b.commit().catch(() => {}); }
  return out;
}

// ---------- screen ----------
function paint() {
  $("syncOut").hidden = !!user;
  $("syncIn").hidden = !user;
  $("syncErr").textContent = error;
  $("syncErr").hidden = !error;
  $("backupNote").textContent = user
    ? "기록은 이 계정으로 로그인한 기기끼리 맞춰져요. 만약을 위해 파일로도 저장할 수 있어요."
    : "기록은 이 기기에만 저장돼요. 로그인하면 다른 기기와 맞춰져요.";
  if (!user) return;
  $("syncEmail").textContent = user.email || "";
  const pending = unsent().size > 0;
  $("syncState").textContent = !ready || !online
    ? (pending ? "연결되면 바뀐 기록을 올려요" : "연결 중…")
    : pending ? "올리는 중…" : "연동됨";
}

async function start() {
  if (!firebaseConfig) return;
  $("syncCard").hidden = false;
  paint();
  if (!fb) {
    try {
      const [{ initializeApp }, A, F] = await Promise.all([import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-firestore.js")]);
      const app = initializeApp(firebaseConfig);
      const auth = A.initializeAuth(app, { persistence: [A.indexedDBLocalPersistence, A.browserLocalPersistence] });
      fb = { A, F, auth, db: F.initializeFirestore(app, { localCache: F.memoryLocalCache() }) };
      A.onAuthStateChanged(auth, onUser);
      error = "";
    } catch (e) {
      // a failed module import stays failed for this page, so a reload is needed
      error = "연동 기능을 불러오지 못했어요. 인터넷 연결을 확인하고 앱을 다시 열어 주세요.";
    }
    paint();
  }
}

if (firebaseConfig) {
  window.GCSync = {
    changed() { clearTimeout(flushT); flushT = setTimeout(flush, 250); paint(); },
    signedIn: () => !!user, fileError: () => fileError,
    pushFiles, pullFile, cloudFiles, dropFile, verPut, verList,
  };
  const retry = () => { if (!fb || !user) return; if (!stop) listen(); flush(); pushFiles(); };
  window.addEventListener("online", retry);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") retry(); });

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!fb) return;
    const email = $("loginEmail").value.trim(), pw = $("loginPw").value;
    if (!email || !pw) { error = "이메일과 비밀번호를 입력해 주세요."; paint(); return; }
    $("loginBtn").disabled = true;
    error = ""; paint();
    try { await fb.A.signInWithEmailAndPassword(fb.auth, email, pw); $("loginPw").value = ""; }
    catch (err) { error = message(err); paint(); }
    finally { $("loginBtn").disabled = false; }
  });
  $("resetPw").onclick = async () => {
    const email = $("loginEmail").value.trim();
    if (!email) { error = "위에 이메일을 먼저 적어 주세요."; paint(); return; }
    if (!fb) return;
    try { await fb.A.sendPasswordResetEmail(fb.auth, email); error = ""; GC.toast("비밀번호 재설정 메일을 보냈어요"); }
    catch (err) { error = message(err); }
    paint();
  };
  // signing out removes this device's copy, but only once the cloud has everything
  $("logoutBtn").onclick = async () => {
    $("logoutBtn").disabled = true;
    try {
      flush();
      const t0 = Date.now();
      while ((!ready || inflight || unsent().size) && Date.now() - t0 < 6000) await new Promise((r) => setTimeout(r, 100));
      if (!ready || inflight || unsent().size) { error = "아직 올리지 못한 기록이 있어서 로그아웃하지 않았어요. 인터넷 연결을 확인해 주세요."; paint(); return; }
      stop?.(); stop = null; user = null;
      GC.meta = null;
      GC.replace({ settings: { recurring: [], weekly: [], schedules: [], monthly: [], yearly: [], appts: [], mnotes: [], periods: [], wishes: [], pages: [], pitems: [] }, months: {} });
      await fb.A.signOut(fb.auth);
      GC.toast("로그아웃했어요. 기록은 계정에 남아 있어요");
    } finally { $("logoutBtn").disabled = false; paint(); }
  };
}
start();

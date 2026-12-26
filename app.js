// Groceries — web version.
// Uses exactly the same Firebase data as the iPhone app, so both stay in sync.

import * as config from './config.js';
const { firebaseConfig } = config;
// The Web Push key from Firebase (Cloud Messaging → Web Push certificates), for price alerts.
const VAPID_KEY = config.vapidKey || '';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signOut, updateProfile,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentSingleTabManager,
  doc, collection, onSnapshot, setDoc, updateDoc, deleteDoc, getDoc, getDocs,
  writeBatch, query, orderBy, limit, where, Timestamp,
  arrayUnion, arrayRemove, increment, deleteField, FieldPath, Bytes
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() })
});

// Each household has its own list at lists/{householdId}.
// (The list you used before accounts lives at lists/home and becomes your household.)
let householdId = null;
let listRef, itemsCol, knownCol, knownRef, orderRef, historyCol, photosCol;
let unsubscribers = [];

function useHousehold(id) {
  householdId = id;
  listRef = doc(db, 'lists', id);
  itemsCol = collection(listRef, 'items');
  knownCol = collection(listRef, 'known');          // old storage, read once to move it over
  knownRef = doc(listRef, 'meta', 'known');         // new storage: one record for all
  orderRef = doc(listRef, 'meta', 'order');         // the order you dragged items into
  historyCol = collection(listRef, 'history');
  photosCol = collection(listRef, 'photos');
}

const HISTORY_DAYS = 30;

// ---------------------------------------------------------------------------
// Categories, colors, icons (same names as the iPhone app)
// ---------------------------------------------------------------------------

const FALLBACK = 'Supermarket';
const DEFAULTS = ['Supermarket', 'Market', 'Bakery', 'Butcher', 'Pharmacy'];

const PALETTE = [
  ['blue', '#007AFF'], ['green', '#34C759'], ['mint', '#00C7BE'], ['teal', '#30B0C7'],
  ['cyan', '#32ADE6'], ['indigo', '#5856D6'], ['purple', '#AF52DE'], ['pink', '#FF2D55'],
  ['red', '#FF3B30'], ['orange', '#FF9500'], ['yellow', '#FFCC00'], ['brown', '#A2845E'],
  ['gray', '#8E8E93']
];

// The iPhone app stores Apple icon names; here each one is shown as an emoji.
const ICONS = {
  'cart': '🛒', 'basket': '🧺', 'bag': '🛍️', 'leaf': '🥬', 'carrot': '🥕',
  'birthday.cake': '🥖', 'fork.knife': '🥩', 'fish': '🐟', 'cup.and.saucer': '☕',
  'wineglass': '🍷', 'takeoutbag.and.cup.and.straw': '🥤', 'snowflake': '❄️',
  'cross.case': '💊', 'pills': '💊', 'drop': '💧', 'sparkles': '✨', 'house': '🏠',
  'tshirt': '👕', 'stroller': '🍼', 'pawprint': '🐾', 'gift': '🎁', 'flame': '🔥',
  'tag': '🏷️', 'star': '⭐'
};
const ICON_CHOICES = Object.keys(ICONS);

function defaultIcon(cat) {
  return { Supermarket: 'cart', Market: 'leaf', Bakery: 'birthday.cake', Butcher: 'fork.knife', Pharmacy: 'cross.case' }[cat] || 'tag';
}

function defaultColorName(cat) {
  const fixed = { Supermarket: 'blue', Market: 'green', Bakery: 'orange', Butcher: 'red', Pharmacy: 'teal' }[cat];
  if (fixed) return fixed;
  const choices = ['indigo', 'pink', 'purple', 'mint', 'brown', 'cyan', 'yellow'];
  let sum = 0;
  for (const ch of cat) sum += ch.codePointAt(0);
  return choices[sum % choices.length];
}

const colorHex = name => (PALETTE.find(p => p[0] === name) || PALETTE[5])[1];
const catColor = cat => colorHex(state.styles[cat]?.color ?? defaultColorName(cat));
const catIconName = cat => state.styles[cat]?.icon ?? defaultIcon(cat);
const emoji = name => ICONS[name] || '🏷️';
const badge = (cat, extra = '') =>
  `<span class="badge ${extra}" style="background:${catColor(cat)}">${emoji(catIconName(cat))}</span>`;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  user: null,
  household: null,   // { name, members, memberInfo, inviteCode }
  ready: false,
  items: [],
  custom: [],
  order: [],
  styles: {},
  names: {},         // { category: the name you renamed it to }
  known: {},
  knownLoaded: false,
  history: [],
  undoStack: [],     // every change you made this session, newest last
  lookups: {},       // price alerts: { barcode: {name, count, lastAt, watch, saved} }
  alertPhones: {},   // price alerts: phones that get them { id: {token, uid, name} }
  alertLog: [],      // price alerts sent, newest first: [{id, sent, title, deals: [{code, name, kind, store, line}]}]
  storeFilter: null, // '' = All, a store's label, or '__none' (not planned); null = not read yet
  showHiddenInFilter: false,
  newCategory: FALLBACK,
  focused: false,
  collapsed: loadCollapsed(),
  itemOrder: {}      // { category: [itemKey, ...] } — the order you dragged items into
};

const photoCache = new Map();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const trim = s => String(s ?? '').trim();

/** "  Milk " and "milk" are the same item. Matches the iPhone app. */
const keyFor = name => trim(name).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('/', '-');
const validKey = k => k && k !== '.' && k !== '..' && !/^__.*__$/.test(k);

function newId() {
  return (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).toUpperCase();
}

function loadCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')); }
  catch { return new Set(); }
}
function saveCollapsed() {
  try { localStorage.setItem('collapsed', JSON.stringify([...state.collapsed])); } catch {}
}

function showError(message) {
  const el = document.createElement('div');
  el.className = 'banner';
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 6000);
}

// ---------------------------------------------------------------------------
// Data conversion (same fields as the iPhone app)
// ---------------------------------------------------------------------------

function parseItem(id, d) {
  if (typeof d.name !== 'string') return null;
  return {
    id,
    name: d.name,
    category: d.category ?? FALLBACK,
    quantity: d.quantity ?? '',
    note: d.note ?? '',
    isChecked: !!d.isChecked,
    createdAt: d.createdAt?.toDate?.() ?? new Date(),
    checkedAt: d.checkedAt?.toDate?.() ?? null,
    hasPhoto: !!d.hasPhoto,
    // The product's own photo (from a supermarket site) for scanned/searched products.
    // null = not looked up yet, '' = none (or you removed it).
    photoUrl: d.photoUrl ?? null,
    barcode: d.barcode ?? '',
    // "Any of these": products you're happy with, favorite first. boughtOption = the barcode that was bought.
    options: cleanOptions(d.options),
    boughtOption: d.boughtOption ?? '',
    weighed: d.weighed?.key ? { key: String(d.weighed.key), kg: typeof d.weighed.kg === 'number' ? d.weighed.kg : null } : null
  };
}

function itemData(it) {
  return {
    name: it.name,
    category: it.category,
    quantity: it.quantity,
    note: it.note,
    isChecked: it.isChecked,
    createdAt: Timestamp.fromDate(it.createdAt),
    checkedAt: it.checkedAt ? Timestamp.fromDate(it.checkedAt) : null,
    hasPhoto: !!it.hasPhoto,
    photoUrl: it.photoUrl ?? null,
    barcode: it.barcode || '',
    options: cleanOptions(it.options),
    boughtOption: it.boughtOption || '',
    weighed: it.weighed?.key ? { key: it.weighed.key, kg: it.weighed.kg ?? null } : null
  };
}

const itemRef = id => doc(itemsCol, id);

/** A product option: { code: barcode, name }. */
function cleanOptions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter(o => o && o.code && !seen.has(String(o.code)) && seen.add(String(o.code)))
    .slice(0, 12).map(o => ({ code: String(o.code), name: String(o.name || '') }));
}

// ---------------------------------------------------------------------------
// Categories & sections
// ---------------------------------------------------------------------------

/** The name shown for a category (you can rename any category, e.g. to Hebrew; its ID stays the same). */
function catName(c) {
  return state.names?.[c] || c;
}

function setCategoryName(category, name) {
  name = trim(name);
  const field = new FieldPath('categoryNames', category);
  state.names = { ...(state.names || {}) };
  if (!name || name === category) {
    delete state.names[category];
    return updateDoc(listRef, field, deleteField());
  }
  state.names[category] = name;
  return updateDoc(listRef, field, name);
}

function categories() {
  const all = [...DEFAULTS, ...state.custom.filter(c => !DEFAULTS.includes(c))];
  const ordered = state.order.filter(c => all.includes(c));
  return [...ordered, ...all.filter(c => !ordered.includes(c))];
}

/** Every category in your order (empty ones too, so each has a +), then any others that have items. */
function sections() {
  const order = categories();
  const extra = [...new Set(state.items.map(i => i.category))].filter(c => !order.includes(c)).sort();
  return [...order, ...extra]
    .map(category => {
      const rank = new Map((state.itemOrder[category] || []).map((key, i) => [key, i]));
      const rankOf = item => rank.get(keyFor(item.name)) ?? Infinity;
      return {
        category,
        items: state.items
          .filter(i => i.category === category)
          .sort((a, b) => {
            // Bought items go last; otherwise the order you dragged them into, then newest last.
            if (a.isChecked !== b.isChecked) return a.isChecked ? 1 : -1;
            const ra = rankOf(a), rb = rankOf(b);
            if (ra !== rb) return ra - rb;
            return a.createdAt - b.createdAt;
          })
      };
    })
    
}

// ---------------------------------------------------------------------------
// Item order (drag with the ≡ handle)
// ---------------------------------------------------------------------------

/**
 * Save the new order of one category.
 * Items that aren't on the list right now keep their place next to the items they were near,
 * so they fall back into the right spot when added again.
 */
function saveItemOrder(category, visibleKeys) {
  const prev = state.itemOrder[category] || [];
  const visible = new Set(visibleKeys);
  const leading = [];
  const after = new Map(); // visible key -> hidden keys that came right after it
  let anchor = null;
  for (const key of prev) {
    if (visible.has(key)) { anchor = key; continue; }
    if (anchor === null) leading.push(key);
    else after.set(anchor, [...(after.get(anchor) || []), key]);
  }
  const next = [...leading];
  for (const key of visibleKeys) next.push(key, ...(after.get(key) || []));

  state.itemOrder = { ...state.itemOrder, [category]: next };
  setDoc(orderRef, { orders: { [category]: next } }, { merge: true });
}

// ---------------------------------------------------------------------------
// Live sync
// ---------------------------------------------------------------------------

function stopListening() {
  unsubscribers.forEach(u => { try { u(); } catch {} });
  unsubscribers = [];
}

function resetState() {
  Object.assign(state, {
    household: null, ready: false, items: [], custom: [], order: [], styles: {},
    known: {}, knownLoaded: false, history: [], undoStack: [],
    itemOrder: {}, lookups: {}, alertPhones: {}, alertLog: []
  });
  alertHistory = null; alertHistoryAt = 0;
  photoCache.clear();
}

/** Show the list of one household and keep it in sync. */
function start(id) {
  stopListening();
  resetState();
  useHousehold(id);
  listEl.innerHTML = `<div class="loading">Loading…</div>`;
  showMain();

  const onError = err => {
    if (err.code === 'permission-denied') {
      // Not a member any more (e.g. left on another phone).
      forgetHousehold();
      showHouseholdScreen();
    } else {
      showError(err.message);
    }
  };

  unsubscribers.push(onSnapshot(itemsCol, snap => {
    state.items = snap.docs.map(d => parseItem(d.id, d.data())).filter(Boolean);
    state.ready = true;
    learnUnknownItems();
    renderAll();
  }, onError));

  // Price alerts: what you've looked up, and which phones get the alerts.
  unsubscribers.push(onSnapshot(collection(listRef, 'lookups'), snap => {
    const lookups = {};
    snap.docs.forEach(d => { lookups[d.id] = d.data(); });
    state.lookups = lookups;
    saveReachedLookups();
    refreshOpenSheet();
  }, () => {}));
  unsubscribers.push(onSnapshot(collection(listRef, 'alertPhones'), snap => {
    const phones = {};
    snap.docs.forEach(d => { phones[d.id] = d.data(); });
    state.alertPhones = phones;
    refreshOpenSheet();
  }, () => {}));
  unsubscribers.push(onSnapshot(collection(listRef, 'alertLog'), snap => {
    state.alertLog = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(a => typeof a.sent === 'string')
      .sort((a, b) => b.sent.localeCompare(a.sent));
    renderAlertBanner();
    refreshOpenSheet();
  }, () => {}));
  setTimeout(refreshPhoneToken, 5000);
  // Opened from a price alert: show that product's prices.
  const params = new URLSearchParams(location.search);
  if (params.get('prices') || params.get('alerts')) {
    const from = location.search;
    history.replaceState(null, '', location.pathname);
    setTimeout(() => openFromNotification(from), 400);
  }

  // Things said to Siri arrive here (from the shortcut's add link) and become items.
  unsubscribers.push(onSnapshot(collection(listRef, 'voice'), snap => {
    if (!snap.empty) processVoiceInbox(snap.docs);
  }, () => {}));

  unsubscribers.push(onSnapshot(listRef, snap => {
    const d = snap.data() || {};
    state.household = {
      name: d.name || 'Our home',
      members: d.members || [],
      memberInfo: d.memberInfo || {},
      inviteCode: d.inviteCode || '',
      pricesUrl: d.pricesUrl || '',
      clubs: d.clubs || [],
      voiceKey: d.voiceKey || '',  // the secret in the Siri shortcut's add link
      alerts: d.alerts || null     // price alerts: {after, sales, drops}
    };
    $('#title').textContent = state.household.name;
    state.custom = d.categories || [];
    state.order = d.categoryOrder || [];
    state.names = d.categoryNames || {};
    const styles = {};
    for (const [name, v] of Object.entries(d.categoryStyles || {})) {
      if (v && typeof v.color === 'string' && typeof v.icon === 'string') styles[name] = { color: v.color, icon: v.icon };
    }
    state.styles = styles;
    renderAll();
    refreshOpenSheet();
  }, onError));

  // All remembered items (autocomplete & favorites) live in ONE record,
  // so loading them costs 1 read instead of one read per item.
  let migrating = false;
  unsubscribers.push(onSnapshot(knownRef, snap => {
    const d = snap.data() || {};
    if (!d.migrated) {
      // First time on this version: move the old one-record-per-item data over.
      if (!migrating) { migrating = true; migrateKnown(); }
      return;
    }
    const known = {};
    for (const [key, k] of Object.entries(d.items || {})) {
      if (!k || typeof k.name !== 'string') continue;
      known[key] = {
        id: key,
        name: k.name,
        category: k.category ?? FALLBACK,
        count: Number(k.count ?? 0),
        isFavorite: !!k.isFavorite,
        barcode: k.barcode || '',
        options: cleanOptions(k.options), // "any of these" products come back when you add it again
        lastUsed: k.lastUsed?.toMillis?.() ?? 0
      };
    }
    state.known = known;
    state.knownLoaded = true;
    learnUnknownItems();
    if (!d.historyLearned && !learningHistory) { learningHistory = true; learnFromHistory(); }
    renderList();
    renderAddSuggestions();
  }, onError));

  unsubscribers.push(onSnapshot(orderRef, snap => {
    if (drag) return; // don't redraw under your finger
    state.itemOrder = snap.data()?.orders || {};
    renderList();
  }, onError));

  // History is loaded only while the History screen is open (see openHistory).
  maybeCleanOldHistory();
}

async function migrateKnown() {
  try {
    const old = await getDocs(knownCol);
    const items = {};
    old.docs.forEach(d => {
      const k = d.data();
      if (typeof k.name !== 'string') return;
      items[d.id] = {
        name: k.name,
        category: k.category ?? FALLBACK,
        count: Number(k.count ?? 0),
        isFavorite: !!k.isFavorite
      };
    });
    await setDoc(knownRef, { items, migrated: true }, { merge: true });
  } catch (err) {
    showError(err.message);
  }
}

function parseHistory(d) {
  const h = d.data();
  if (typeof h.action !== 'string' || typeof h.name !== 'string') return null;
  return {
    id: d.id,
    action: h.action,
    name: h.name,
    category: h.category ?? FALLBACK,
    quantity: h.quantity ?? '',
    note: h.note ?? '',
    by: typeof h.by === 'string' ? h.by : '',
    byName: typeof h.byName === 'string' ? h.byName : '',
    date: h.date?.toDate?.() ?? new Date()
  };
}

/** Removes history older than 30 days. Runs at most once a day per phone. */
async function maybeCleanOldHistory() {
  const key = `cleaned:${householdId}`;
  try {
    const last = Number(localStorage.getItem(key) || 0);
    if (Date.now() - last < 86400000) return;
    localStorage.setItem(key, String(Date.now()));
  } catch {}
  try {
    const cutoff = new Date(Date.now() - HISTORY_DAYS * 86400000);
    const old = await getDocs(query(historyCol, where('date', '<', Timestamp.fromDate(cutoff)), limit(400)));
    if (old.empty) return;
    const batch = writeBatch(db);
    old.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  } catch {}
}

// ---------------------------------------------------------------------------
// Autocomplete & favorites
// ---------------------------------------------------------------------------

const openNames = () => new Set(state.items.filter(i => !i.isChecked).map(i => keyFor(i.name)));

// Favorites first, then what you buy most, then most recent.
const byUsefulness = (a, b) =>
  (b.isFavorite - a.isFavorite) || (b.count - a.count) || (b.lastUsed - a.lastUsed) ||
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/** Items you've added before to this category whose name contains what you typed (not ones already on the list). */
function suggestions(text, category) {
  const q = keyFor(text);
  if (!q) return [];
  const open = openNames();
  return Object.values(state.known)
    .filter(k => k.id.includes(q) && !open.has(k.id) && (!category || k.category === category))
    .sort((a, b) => (b.id.startsWith(q) - a.id.startsWith(q)) || byUsefulness(a, b));
}

/** With the box empty: everything you've added to this category, favorites first (scroll the row sideways). */
function favoritesToAdd(category) {
  const open = openNames();
  return Object.values(state.known).filter(k => !open.has(k.id) && (!category || k.category === category)).sort(byUsefulness);
}

/** One time: items from History (bought, deleted…) that autocomplete never learned. */
let learningHistory = false;
async function learnFromHistory() {
  try {
    const snap = await getDocs(query(historyCol, orderBy('date', 'desc'), limit(500)));
    const items = {};
    for (const d of snap.docs) {
      const h = parseHistory(d);
      if (!h || h.action === 'undo') continue;
      const key = keyFor(h.name);
      if (validKey(key) && !state.known[key] && !items[key]) items[key] = { name: h.name, category: h.category };
    }
    await setDoc(knownRef, { items, historyLearned: true }, { merge: true });
  } catch {
    learningHistory = false;
  }
}

const knownCategory = name => state.known[keyFor(name)]?.category;
const isFavorite = name => !!state.known[keyFor(name)]?.isFavorite;

function toggleFavorite(item) {
  const key = keyFor(item.name);
  if (!validKey(key)) return;
  setDoc(knownRef, {
    items: { [key]: { name: item.name, category: item.category, isFavorite: !isFavorite(item.name) } }
  }, { merge: true });
}

function forget(known) {
  updateDoc(knownRef, new FieldPath('items', known.id), deleteField());
}

function remember(name, category, used, barcode = '', options = null) {
  const key = keyFor(name);
  if (!validKey(key)) return;
  const entry = { name, category };
  if (barcode) entry.barcode = barcode;
  if (options) entry.options = cleanOptions(options);
  if (used) {
    entry.count = increment(1);
    entry.lastUsed = Timestamp.now();
  }
  setDoc(knownRef, { items: { [key]: entry } }, { merge: true });
}

/** Items that were added before autocomplete existed get learned too (in one write). */
function learnUnknownItems() {
  if (!state.knownLoaded) return;
  const items = {};
  for (const item of state.items) {
    const key = keyFor(item.name);
    if (validKey(key) && !state.known[key] && !items[key]) items[key] = { name: item.name, category: item.category };
  }
  if (Object.keys(items).length) setDoc(knownRef, { items }, { merge: true });
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function logData(action, item) {
  return {
    action,
    name: item.name,
    category: item.category,
    quantity: item.quantity || '',
    note: item.note || '',
    ...byMe(),
    date: Timestamp.now()
  };
}

/** Who did it – saved with each history entry. */
function byMe() {
  return { by: state.user?.uid || '', byName: displayName() };
}

/** "You", or the member's current name (falls back to the name saved at the time). */
function whoDid(h) {
  if (!h.by && !h.byName) return '';
  if (h.by && h.by === state.user?.uid) return 'You';
  return state.household?.memberInfo?.[h.by]?.name || h.byName || '';
}

const log = (action, item) => setDoc(doc(historyCol), logData(action, item));

function recentlyBought() {
  const open = openNames();
  const seen = new Set();
  const result = [];
  for (const h of state.history) {
    if (h.action !== 'bought') continue;
    const k = keyFor(h.name);
    if (open.has(k) || seen.has(k)) continue;
    seen.add(k);
    result.push(h);
  }
  return result;
}

const isOnList = name => openNames().has(keyFor(name));
const restore = h => addItem(h.name, h.category, h.quantity, h.note);

// ---------------------------------------------------------------------------
// Item actions
// ---------------------------------------------------------------------------

function addItem(name, category, quantity = '', note = '', barcode = '', options = null) {
  name = trim(name);
  if (!name) return null;
  // A product we scanned before keeps its barcode (and its options), however it gets added.
  const known = state.known[keyFor(name)];
  barcode = barcode || known?.barcode || '';
  options = cleanOptions(options ?? known?.options);
  const item = {
    id: newId(), name, category,
    quantity: trim(quantity), note: trim(note),
    isChecked: false, createdAt: new Date(), checkedAt: null, hasPhoto: false, barcode,
    options, boughtOption: ''
  };
  setDoc(itemRef(item.id), itemData(item));
  remember(name, category, true, barcode, options.length ? options : null);
  log('added', item);
  register({ type: 'added', item });
  if (state.collapsed.has(category)) { state.collapsed.delete(category); saveCollapsed(); }
  return item;
}

function updateItem(item) {
  setDoc(itemRef(item.id), itemData(item));
  remember(item.name, item.category, false, item.barcode, item.options || []);
  log('edited', item);
}

// ---------------------------------------------------------------------------
// Barcodes
// ---------------------------------------------------------------------------

const findKnownByBarcode = code => Object.values(state.known).find(k => k.barcode === code);

/** Looks up a product name in Open Food Facts (a free shared product database). */
async function lookupBarcode(code) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(
      `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=product_name,product_name_he,product_name_en,brands,quantity`,
      { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    const p = data.product;
    if (!p) return null;
    const name = trim(p.product_name_he || p.product_name || p.product_name_en);
    if (!name) return null;
    const brand = trim((p.brands || '').split(',')[0]);
    const full = brand && !name.includes(brand) ? `${name} ${brand}` : name;
    return { name: full, quantity: trim(p.quantity) };
  } catch {
    return null;
  }
}

// ---------- Store prices (from the daily price job on GitHub) ----------

let pricesData = null;
let pricesLoadedAt = 0;
let pricesFrom = '';
let pricesPromise = null;

/** The household's prices link, always ending in prices.json. */
function pricesUrl() {
  let url = trim(state.household?.pricesUrl);
  if (!url) return '';
  if (!/prices\.json$/i.test(url)) url = url.replace(/\/?$/, '/') + 'prices.json';
  return url;
}

/** Loads today's prices (and keeps a copy, so it also works without internet). */
async function loadPrices({ maxAge = 3 * 3600 * 1000 } = {}) {
  const url = pricesUrl();
  if (!url) return null;
  const fresh = pricesData && pricesFrom === url && Date.now() - pricesLoadedAt < maxAge;
  if (fresh) return pricesData;
  if (pricesPromise && pricesFrom === url) return pricesPromise;
  pricesFrom = url;
  pricesPromise = (async () => {
    let res = null;
    try {
      res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      try { await (await caches.open('prices')).put(url, res.clone()); } catch {}
    } catch {
      try { res = await (await caches.open('prices')).match(url); } catch { res = null; }
    }
    let data = null;
    try { data = res ? await res.json() : null; } catch { data = null; }
    if (data?.items) { pricesData = data; pricesLoadedAt = Date.now(); }
    return pricesData;
  })();
  try { return await pricesPromise; } finally { pricesPromise = null; }
}

/** Name and per-store prices for a barcode, or null. */
async function priceLookup(code) {
  return resultFromData(await loadPrices(), code);
}

function promoEnd(end) {
  // "2026-10-31" → "31.10"
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(end || '');
  return m ? `${+m[2]}.${+m[1]}` : '';
}

function promoLabel(p) {
  return `${p.text}${p.club ? ' (club)' : ''}${promoEnd(p.end) ? ` till ${promoEnd(p.end)}` : ''}`;
}

/** Price per item with a deal, e.g. "2 for ₪75" or "2 ב-75" → 37.5. Null if the deal can't be worked out. */
function dealEach(price, text) {
  text = String(text || '');
  let m;
  if ((m = /(\d+) for ₪([\d.]+)/.exec(text)) || ((m = /(\d+)\s*ב\s*-?\s*(\d+(?:\.\d+)?)/.exec(text)) && +m[1] > 1)) {
    return +m[2] / +m[1];
  }
  if (price == null) return null;
  // "2nd for ₪10" / "השני ב-10 ₪": two items for the shelf price + 10.
  if ((m = /2nd for ₪([\d.]+)/.exec(text)) || (m = /שני\s*ב\s*-?\s*(\d+(?:\.\d+)?)(?![\d.])(?!\s*%)/.exec(text))) {
    return +m[1] < price ? (price + +m[1]) / 2 : null;
  }
  if ((m = /(?:^|[^\d.])(\d)\s*\+\s*(\d)(?![\d.])/.exec(text))) return price * +m[1] / (+m[1] + +m[2]);
  if ((m = /([\d.]+)\s*%/.exec(text))) {
    const pct = +m[1] / 100;
    if (!(pct > 0 && pct < 1)) return null;
    return /2nd|שני/.test(text) ? price * (2 - pct) / 2 : price * (1 - pct);
  }
  // A single sale price: "₪14.90", "14.90לילי תחבושות" (price first) or "… 14.90 ₪" / "14.90 ש"ח".
  const single = (m = /^₪?(\d+(?:\.\d+)?)(?![\d.])/.exec(text)) ? +m[1]
    : [...text.matchAll(/(\d+(?:\.\d+)?)\s*(?:₪|ש"ח|ש״ח|שח)/g)].map(x => +x[1]).pop();
  // Must be a real discount – not a size or pack count that happens to be a number.
  if (single > 0 && single < price - 0.005 && single >= price * 0.2) return single;
  return null;
}

/** Each store's best price per item: the shelf price, or a cheaper deal you can get (club deals count only where you're a member). */
function isClubMember(storeLabel) {
  return (state.household?.clubs || []).includes(storeLabel);
}

function withBestPrices(result) {
  return result.stores.map(s => {
    let each = s.price, deal = null;
    for (const p of s.promos) {
      if (p.club && !isClubMember(s.label)) continue;
      const v = dealEach(s.price, p.text);
      if (v != null && v > 0 && (each == null || v < each - 0.005)) { each = v; deal = p; }
    }
    return { ...s, each, deal };
  });
}

const money = v => `₪${v.toFixed(2)}`;

/** Every way to buy it – each store's shelf price and each of its sales – cheapest per item first. */
function buyOptions(result) {
  if (!result) return [];
  const opts = [];
  for (const s of result.stores) {
    if (s.price != null) opts.push({ store: s.label, each: s.price, price: s.price, deal: null, ok: true });
    for (const p of s.promos) {
      opts.push({ store: s.label, each: dealEach(s.price, p.text), price: s.price, deal: p, ok: !p.club || isClubMember(s.label) });
    }
  }
  // Drop sales that aren't cheaper than that store's shelf price.
  const list = opts.filter(o => !o.deal || o.each == null || o.price == null || o.each < o.price - 0.005);
  return list.sort((a, b) => ((a.each ?? Infinity) - (b.each ?? Infinity)) || (b.ok - a.ok));
}

/** The note for a chosen option, e.g. "Super-Pharm · 2 for ₪75 (₪37.50 each, club) till 3.11". */
function optionNote(o) {
  if (!o.deal) return `${o.store} · ${money(o.price)}`;
  const extra = [o.each != null ? `${money(o.each)} each` : '', o.deal.club ? 'club' : ''].filter(Boolean).join(', ');
  const till = promoEnd(o.deal.end) ? ` till ${promoEnd(o.deal.end)}` : '';
  return `${o.store} · ${o.deal.text}${extra ? ` (${extra})` : ''}${till}`;
}

/** "Where will you buy it?" – tap a store (you can change your mind), pick the category, then Add.
 *  onDone(note, category) gets the chosen store's details as the note. */
function chooseWhereToBuy(result, category, onDone) {
  const opts = buyOptions(result);
  if (!opts.length) return onDone('', category);
  const bestIdx = opts.findIndex(o => o.ok && o.each != null);
  let picked = bestIdx >= 0 ? bestIdx : -1; // -1 = no store note
  let cat = categories().includes(category) ? category : FALLBACK;
  openSheet({
    title: 'Where will you buy it?',
    left: { label: 'Cancel' },
    right: { label: 'Add', action: sh => { sh.close(); onDone(picked >= 0 ? optionNote(opts[picked]) : '', cat); } },
    render(body, sheet) {
      const radio = on => `<span class="radio ${on ? 'on' : ''}"></span>`;
      body.innerHTML = `
        <div class="group-title">Store</div>
        <div class="form prices picks">${opts.map((o, i) => `
          <button class="price-row pick ${i === bestIdx ? 'best' : ''} ${o.ok ? '' : 'not-member'} ${i === picked ? 'picked' : ''}" data-i="${i}">
            ${radio(i === picked)}
            <div class="main">
              <div class="store">${esc(o.store)}${i === bestIdx ? ` <span class="best-tag">${o.deal ? 'Best deal' : 'Cheapest'}</span>` : ''}</div>
              <div class="sub">${o.deal
                ? `🏷️ ${esc(o.deal.text)}${o.deal.club ? (o.ok ? ' · club' : ' · club – not a member') : ''}${promoEnd(o.deal.end) ? ` · till ${esc(promoEnd(o.deal.end))}` : ''}`
                : 'Regular price'}</div>
            </div>
            <div class="amount">${o.each != null ? money(o.each) : ''}${o.deal && o.each != null ? '<span class="diff">each</span>' : ''}</div>
          </button>`).join('')}
          <button class="price-row pick ${picked === -1 ? 'picked' : ''}" data-i="-1">
            ${radio(picked === -1)}<div class="main"><div class="store">No store note</div></div>
          </button>
        </div>
        <div class="footnote">The store you pick is written in the item's note. Club deals count as "best" only for clubs ticked in ⋯ → Household & invite → Store clubs.</div>

        <div class="group-title">Category</div>
        <div class="cat-pick">${categories().map(c => {
          const on = c === cat, color = catColor(c);
          const style = on ? `background:${color};color:#fff` : `background:color-mix(in srgb, ${color} 14%, transparent);color:${color}`;
          return `<button class="chip" data-cat="${esc(c)}" style="${style}">${emoji(catIconName(c))} ${esc(catName(c))}</button>`;
        }).join('')}</div>`;
      body.querySelectorAll('.pick').forEach(btn => btn.onclick = () => {
        picked = +btn.dataset.i;
        if (navigator.vibrate) navigator.vibrate(10);
        sheet.refresh();
      });
      body.querySelectorAll('.cat-pick .chip').forEach(btn => btn.onclick = () => {
        cat = btn.dataset.cat;
        sheet.refresh();
      });
    }
  });
}

function shortDate(stamp) {
  // "202610250500" → "25 Oct"
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(stamp || '');
  if (!m) return '';
  return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function priceTableHTML(result) {
  const all = withBestPrices(result);
  const withPrice = all.filter(s => s.each != null).sort((a, b) => a.each - b.each);
  const without = all.filter(s => s.each == null);
  const bestEach = withPrice[0]?.each;
  const rows = [...withPrice, ...without].map(s => {
    const best = s.each != null && s.each <= bestEach + 0.005 && withPrice.length > 1;
    const dealLine = s.deal ? `<span class="diff deal">${money(s.each)} each on sale</span>` : '';
    const diff = s.each != null && bestEach != null && s.each > bestEach + 0.005
      ? `<span class="diff">+${money(s.each - bestEach)}</span>` : '';
    return `<div class="price-row ${best ? 'best' : ''} ${s.each == null ? 'none' : ''}">
      <div class="main"><div class="store">${esc(s.label)}${best ? ` <span class="best-tag">${s.deal ? 'Best deal' : 'Cheapest'}</span>` : ''}</div>
        <div class="sub">${esc(s.place)}${s.stale ? ` · prices from ${esc(shortDate(s.date))}` : ''}</div>
        ${s.promos.map(p => `<div class="sale">🏷️ ${esc(promoLabel(p))}</div>`).join('')}</div>
      <div class="amount">${s.price != null ? money(s.price) : '<span class="sub">Not sold</span>'}${dealLine}${diff}</div>
    </div>`;
  }).join('');
  const dates = [...new Set(result.stores.filter(s => !s.stale).map(s => shortDate(s.date)).filter(Boolean))];
  return `<div class="form prices">${rows}</div>
    <div class="footnote">Shelf prices${dates.length ? ` from ${esc(dates.join(', '))}` : ''}, from the chains' official price files. 🏷️ = sale running now; stores are ranked by the price per item with sales. "Club" deals count only for clubs you've ticked in Household settings.</div>`;
}

/** "Check a price": scan and see the price in each store, without adding anything. */
function openPriceCheck() {
  if (!pricesUrl()) return openPricesNotSetUp();
  loadPrices(); // start loading while the camera opens
  openScanner(code => openPriceSheet(code));
}

function openPricesNotSetUp() {
  openSheet({
    title: 'Store prices',
    left: { label: 'Close' },
    render(body, sheet) {
      body.innerHTML = `<div class="empty" style="padding:30px 10px"><div class="big">💰</div>
        <h3>Not set up yet</h3>Paste your prices link in ⋯ → Household & invite → Store prices.</div>
        <div class="form"><button class="action" id="goHousehold"><span class="ico">🏠</span>Open Household settings</button></div>`;
      $('#goHousehold', body).onclick = () => { sheet.close(); openHouseholdSettings(); };
    }
  });
}

function openPriceSheet(code, { fromSearch = false, onAdded = null } = {}) {
  let result;           // undefined = loading, null = not found
  let fallbackName = findKnownByBarcode(code)?.name || '';
  let photo = productImageCache.get(code) || null;
  const sheet = openSheet({
    title: 'Price check',
    left: { label: fromSearch ? 'Back' : 'Close' },
    right: fromSearch ? null : { label: 'Scan again', action: s => { s.close(); openPriceCheck(); } },
    render(body, s) {
      const name = result?.name || fallbackName;
      const head = `<div class="form"><div class="hist-row">
          ${photo ? `<img class="prod-img big" src="${esc(photo)}" alt="">` : ''}
          <div class="main">
          <div style="font-weight:600;font-size:18px">${esc(name || 'Unknown product')}</div>
          <div class="sub">Barcode ${esc(code)}</div></div></div></div>${watchRowHTML(code)}${historyBarsHTML(code)}`;
      let main;
      if (result === undefined) main = `<div class="loading" style="padding:30px">Looking up prices…</div>`;
      else if (result === null) main = `<div class="empty" style="padding:24px 10px"><div class="big">🔍</div>
          <h3>No prices for this barcode</h3>It isn't sold in your stores, or it's missing from today's price files.</div>`;
      else main = priceTableHTML(result);

      const onList = name && isOnList(name);
      body.innerHTML = `${head}${main}
        <div class="form" style="margin-top:14px">
          ${name ? `<button class="action" id="pcAdd" ${onList ? 'disabled' : ''}><span class="ico">➕</span>${onList ? 'Already on the list' : 'Add to the list'}</button>` : ''}
          ${name ? `<button class="action" id="pcAsOption"><span class="ico">🔀</span>Add as an option to an item…</button>` : ''}
          <button class="action" id="pcOnline"><span class="ico">🔎</span>Search other stores online</button>
        </div>`;
      const asOpt = $('#pcAsOption', body);
      if (asOpt) asOpt.onclick = () => { s.close(); chooseItemForOption(code, name, onAdded); };
      const add = $('#pcAdd', body);
      if (add && !onList) add.onclick = () => {
        const known = findKnownByBarcode(code);
        s.close();
        chooseWhereToBuy(result, known?.category || state.newCategory, (note, cat) => {
          addItem(name, cat, '', note, code);
          onAdded?.(); // added from search: close the search too, back to the list
        });
      };
      $('#pcOnline', body).onclick = () => openCompare({ name: name || code, barcode: code, category: state.newCategory });
      bindWatchRow(body, code, name, () => s.refresh());
    }
  });
  sheet.live = true;
  loadAlertHistory().then(() => sheet.refresh());
  priceLookup(code).then(async r => {
    result = r;
    countLookup(code, r?.name || fallbackName);
    if (!r && !fallbackName) fallbackName = (await lookupBarcode(code))?.name || '';
    sheet.refresh();
  });
  if (!photo) productImage(code).then(url => { if (url) { photo = url; sheet.refresh(); } });
}

// ---------- Find a product by name ----------

// Common grocery words in English → Hebrew, so "milk 3%" also finds "חלב 3%" (the price files are in Hebrew).
const EN_HE = {
  milk: 'חלב', eggs: 'ביצים', egg: 'ביצים', bread: 'לחם', cheese: 'גבינה', cottage: 'קוטג', yogurt: 'יוגורט', yoghurt: 'יוגורט',
  butter: 'חמאה', cream: 'שמנת', coffee: 'קפה', tea: 'תה', sugar: 'סוכר', flour: 'קמח', salt: 'מלח', oil: 'שמן', olive: 'זית',
  rice: 'אורז', pasta: 'פסטה', tuna: 'טונה', hummus: 'חומוס', tahini: 'טחינה', chicken: 'עוף', beef: 'בקר', fish: 'דג', salmon: 'סלמון',
  water: 'מים', juice: 'מיץ', soda: 'סודה', beer: 'בירה', wine: 'יין', chocolate: ['שוקולד', 'שוקו'], cookies: 'עוגיות', crackers: 'קרקר',
  cereal: 'דגני', cornflakes: 'קורנפלקס', honey: 'דבש', jam: 'ריבה', ketchup: 'קטשופ', mayonnaise: 'מיונז', mayo: 'מיונז', mustard: 'חרדל',
  tomatoes: 'עגבניות', tomato: 'עגבני', cucumbers: 'מלפפונים', cucumber: 'מלפפון', potatoes: 'תפוחי אדמה', onion: 'בצל', onions: 'בצל',
  apples: 'תפוחים', apple: 'תפוח', bananas: 'בננה', banana: 'בננה', lemon: 'לימון', garlic: 'שום', corn: 'תירס', beans: 'שעועית',
  diapers: 'חיתולים', diaper: 'חיתול', wipes: 'מגבונים', shampoo: 'שמפו', conditioner: 'מרכך', soap: 'סבון', toothpaste: 'משחת שיניים',
  toothbrush: 'מברשת שיניים', deodorant: 'דאודורנט', tissues: 'טישו', toilet: 'נייר טואלט', napkins: 'מפיות', detergent: 'אבקת כביסה',
  dishwasher: 'מדיח', bleach: 'אקונומיקה', formula: 'תמ"ל', baby: 'תינוק', snack: 'חטיף', snacks: 'חטיף', bamba: 'במבה', bisli: 'ביסלי',
  pita: 'פיתה', challah: 'חלה', schnitzel: 'שניצל', sausages: 'נקניקיות', ham: 'נקניק', frozen: 'קפוא', vitamin: 'ויטמין', sunscreen: 'קרם הגנה'
};

// Words stores write differently for the same thing: typing any one finds the others.
const SAME_WORDS = [
  ['חלבון', 'פרו', 'pro', 'protein', 'פרוטאין', 'פרוטאיין'],
  ['יוגורט', 'יוגורטים', 'yogurt', 'yoghurt', 'יוגורטי'],
  ['זירו', 'zero', 'דיאט', 'diet', 'ללס', 'לייט', 'light'],
  ['לקטוז', 'lactose', 'ללל'],
  ['אורגני', 'אורגנית', 'אורגניים', 'organic', 'ביו', 'bio'],
  ['גלוטן', 'gluten', 'ללג'],
  ['טבעוני', 'טבעונית', 'vegan', 'צמחי', 'צמחית'],
  ['קוטג', 'cottage', 'קוטג׳'],
  ['שמנת', 'cream', 'שמנת מתוקה'],
  ['חיתולים', 'חיתול', 'diapers', 'diaper', 'טיטולים', 'טיטול'],
  ['מגבונים', 'מגבון', 'wipes']
];
/** A typed word and everything that means the same (its translation, other spellings). */
function wordAlts(w) {
  const alts = new Set([w, ...[].concat(EN_HE[w] || []).map(x => searchNorm(x))]);
  for (const g of SAME_WORDS) if ([...alts].some(a => g.includes(a))) g.forEach(x => alts.add(searchNorm(x)));
  return [...alts].filter(Boolean);
}
const searchNorm = t => String(t || '').toLowerCase().replace(/["'`״׳]/g, '').replace(/(\d)\s+%/g, '$1%').replace(/[^\p{L}\p{N}%.]+/gu, ' ').trim();

let searchIndex = null; // [{ code, norm, tokens }] built once per price file

// Words that make a product a "kind of" something else (chocolate milk, milk drink, milk pudding).
// When you didn't type them, such products sink below the plain product.
const TASTES = ['שוקו', 'שוקולד', 'בטעם', 'וניל', 'תות', 'בננה', 'קפה', 'קקאו', 'מוקה', 'קרמל', 'פירות', 'אפרסק', 'מנגו', 'לימון'];
const FLAVOR_WORDS = ['שוקו', 'שוקולד', 'בטעם', 'משקה', 'אבקת', 'מעדן', 'פודינג', 'וניל', 'תות', 'בננה', 'קפה', 'קקאו',
  'ממרח', 'חטיף', 'עוגיות', 'עוגה', 'דייסה', 'דייסת', 'גלידה', 'קרם', 'רוטב', 'סוכריות', 'מילקי', 'דנונה', 'יוגורט', 'מוס', 'קצפת', 'פרי',
  'פירות', 'מתוק', 'מתוקה', 'מתובל', 'תוספת', 'שייק', 'פרוטאין', 'חלבון'];

/** How well a product name matches what you typed: whole words near the start win, flavored versions lose. */
function searchScore(tokens, norm, words, typed) {
  let score = 0;
  for (const alts of words) {
    let best = 0;
    tokens.forEach((t, i) => {
      for (const a of alts) {
        const bare = t.replace(/^[והבלמכש]/, '');
        let m = t === a ? 3 : (bare === a && t.length > a.length) ? 2.5 : t.startsWith(a) ? 1.5 : t.includes(a) ? 0.5 : 0;
        if (m >= 2.5) m += i === 0 ? 2 : i === 1 ? 1 : i === 2 ? 0.5 : 0; // "חלב ..." beats "משקה חלב ..."
        if (m > best) best = m;
      }
    });
    if (!best && alts.some(a => norm.includes(a))) best = 0.5; // a phrase like "תפוחי אדמה"
    score += best;
  }
  const has = f => tokens.some(t => t === f || t.replace(/^[והבלמכש]/, '') === f || t.startsWith(f + '-'));
  // Looking for a flavored product yourself ("שוקו", "וניל")? Then flavored names aren't pushed down.
  // Typed a flavor yourself ("שוקו", "וניל")? Then flavored names aren't pushed down.
  // Otherwise each flavor word you didn't ask for (e.g. chocolate when you searched protein yogurt) sinks the product.
  const typedWords = typed.split(' ');
  const literal = words.map(alts => alts[0]);
  if (!TASTES.some(f => literal.includes(f))) {
    for (const f of FLAVOR_WORDS) if (has(f) && !typedWords.includes(f)) score -= 3;
  }
  return score;
}

function searchRows(data) {
  if (!searchIndex || searchIndex.data !== data) {
    // The brand ("הר ברכה") is searched too: stores often leave it out of the product name.
    const makers = data.makers || [];
    // Search words an LLM wrote for each barcode (type, category, protein, flavor, English) – see enrich.py.
    const tagsOf = data.tags || {};
    const rows = Object.entries(data.items || {}).map(([code, row]) => {
      const maker = typeof row[2] === 'number' ? makers[row[2]] || '' : '';
      const norm = searchNorm(row[0] + (maker ? ' ' + maker : ''));
      const tagNorm = searchNorm(tagsOf[code] || '');
      return { code, norm, tokens: norm.split(' '), maker, tagNorm, tagTokens: tagNorm ? tagNorm.split(' ') : [] };
    });
    searchIndex = { data, rows, byCode: new Map(rows.map(r => [r.code, r])) };
  }
  return searchIndex;
}

const hasIn = (tokens, norm, a) => a.length <= 3 && !/\d/.test(a)
  ? tokens.some(t => t === a || (t.startsWith(a) && !/^פרוז|^פרות|^פרוס|^פרוב/.test(t)) || t.replace(/^[והבלמכש]/, '') === a)
  : norm.includes(a);
// "טבעי" (plain) also matches a product with no flavor in its name or tags – the tags don't always say it.
const PLAIN_FLAVORS = /שוקו|שוקולד|בטעם|וניל|תות|בננה|קפה|קקאו|מוקה|קרמל|פירות|אפרסק|מנגו|לימון|דובדבן|פיסטוק|עוגיות|פקאן|בוטנים|אננס|פטל|ענבים|תפוח|קוקוס|דבש|ריבה|שכבה|קציפת|טופ|פרלין|מייפל|פסיפלורה|אוכמניות|יער|טרופי|קינמון|ג׳ינג׳ר|גינגר|(^| )עם( |$)/;
const inName = (r, alts) => alts.some(a => hasIn(r.tokens, r.norm, a));
const inTags = (r, alts) => alts.some(a => r.tagTokens.includes(a) || (a.length > 3 && r.tagTokens.some(t => t.startsWith(a))))
  || (alts.includes('טבעי') && !PLAIN_FLAVORS.test(r.norm) && !PLAIN_FLAVORS.test(r.tagNorm));

/** Your household's own words for a product: what you searched before finding it (saved on lookups/{code}.words). */
function aliasTokens(code) {
  const words = state.lookups?.[code]?.words;
  return Array.isArray(words) && words.length ? searchNorm(words.join(' ')).split(' ') : null;
}
const inAlias = (tokens, alts) => !!tokens && alts.some(a => tokens.some(t => t === a || (a.length > 2 && t.startsWith(a)) || t.replace(/^[והבלמכש]/, '') === a));

/** Does this product's name or search words already contain everything in this phrase? */
function productMatches(data, code, phrase) {
  const r = searchRows(data).byCode.get(code);
  const words = searchNorm(phrase).split(' ').filter(Boolean).map(wordAlts);
  return !!r && words.every(alts => inName(r, alts) || inTags(r, alts));
}

/**
 * Products for a search. Each word must be in the name, the search tags, or your own words for it.
 * When that finds only a few, products matching some of the words follow, marked partial.
 */
function productSearch(data, query) {
  const { rows } = searchRows(data);
  const words = searchNorm(query).split(' ').filter(Boolean).map(wordAlts);
  if (!words.length) return [];
  const typed = words.flat().join(' ');
  const stores = code => (data.items[code][1] || []).filter(v => v != null).length;
  const full = [], some = [];
  for (const r of rows) {
    const alias = aliasTokens(r.code);
    let found = 0, tagOnly = 0, byAlias = 0;
    for (const alts of words) {
      if (inName(r, alts)) found++;
      else if (inAlias(alias, alts)) { found++; byAlias++; }
      else if (inTags(r, alts)) { found++; tagOnly++; }
    }
    if (!found) continue;
    // A word found only in the tags counts a little, so names that say it outright still come first;
    // your own words for a product count a lot.
    const hit = { r, found, extra: tagOnly + byAlias * 4, byAlias };
    (found === words.length ? full : some).push(hit);
  }
  const shape = (h, partial) => ({
    code: h.r.code, name: data.items[h.r.code][0], maker: h.r.maker, stores: stores(h.r.code), partial,
    yourWords: h.byAlias ? state.lookups[h.r.code].words.at(-1) : '',
    score: searchScore(h.r.tokens, h.r.norm, words, typed) + h.extra + (partial ? h.found * 4 : 0)
  });
  // Best match first; among equally good matches, the one sold in more of your stores, then the shorter name.
  const order = (a, b) => (b.score - a.score) || (b.stores - a.stores) || (a.name.length - b.name.length);
  const out = full.map(h => shape(h, false)).sort(order);
  if (out.length < 8 && words.length > 1) {
    const need = Math.max(1, words.length - 2);
    out.push(...some.filter(h => h.found >= need).map(h => shape(h, true)).sort(order).slice(0, 30));
  }
  return out;
}

// Product photos by barcode (a supermarket's studio photo, else Open Food Facts), loaded only for results on screen.
const productImageCache = new Map();
const imageQueue = [];
let imageLoading = 0;
function productImage(code) {
  if (productImageCache.has(code)) return Promise.resolve(productImageCache.get(code));
  return new Promise(resolve => { imageQueue.push({ code, resolve }); pumpImages(); });
}
function studioImage(code) {
  if (!/^\d{8,14}$/.test(code)) return Promise.resolve(null);
  const url = `https://img.rami-levy.co.il/product/${code}/small.jpg`;
  return new Promise(resolve => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 6000);
    img.onload = () => { clearTimeout(timer); resolve(img.naturalWidth > 1 ? url : null); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}
function pumpImages() {
  while (imageLoading < 4 && imageQueue.length) {
    const { code, resolve } = imageQueue.shift();
    if (productImageCache.has(code)) { resolve(productImageCache.get(code)); continue; }
    imageLoading++;
    // First the clean studio photo a supermarket site keeps for the barcode; if it has none,
    // the shopper-taken photo from Open Food Facts.
    studioImage(code)
      .then(url => url || fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=image_front_small_url,image_small_url`)
        .then(r => r.ok ? r.json() : null)
        .then(j => j?.product?.image_front_small_url || j?.product?.image_small_url || null))
      .catch(() => null)
      .then(url => { productImageCache.set(code, url); resolve(url); imageLoading--; pumpImages(); });
  }
}

/** 🔍 Search your stores' products by name, then see prices and add to the list – like scanning. */
function openProductSearch({ onPick = null, title = '' } = {}) {
  if (!pricesUrl()) return openPricesNotSetUp();
  let query = '';
  let data = pricesData;
  let timer = null;
  let root = null; // the sheet's body
  let lastWeighed = []; // sold-by-weight results on screen
  const SHOW = 40;
  // What you searched in this sheet, so the product you end up opening can be found by those words next time.
  const tried = [];
  function noteQuery(q) {
    q = searchNorm(q);
    if (q.length < 2) return;
    const last = tried.at(-1);
    if (last && (q.startsWith(last) || last.startsWith(q))) tried[tried.length - 1] = q; // still typing or fixing it
    else if (!tried.includes(q)) tried.push(q);
    if (tried.length > 5) tried.shift();
  }
  /** "חגיגה ירוקה להקפצה" didn't find "ירקות מוקפאים מעורבים", but that's what you opened: remember those words for it. */
  function rememberSearchWords(code) {
    if (!data || !listRef) return;
    const fresh = tried.filter(q => !productMatches(data, code, q) && !(state.lookups[code]?.words || []).includes(q));
    if (!fresh.length) return;
    const words = [...(state.lookups[code]?.words || []), ...fresh].slice(-8);
    state.lookups[code] = { ...(state.lookups[code] || {}), words };
    setDoc(doc(listRef, 'lookups', code), { words, name: data.items?.[code]?.[0] || '' }, { merge: true }).catch(() => {});
  }
  const searchSheet = openSheet({
    title: title || (onPick ? 'Add an option' : 'Find a product'),
    full: true,
    left: { label: onPick ? 'Cancel' : 'Close' },
    render(body) {
      root = body;
      if (!body.querySelector('#psInput')) {
        body.innerHTML = `
          <div class="form search-box"><input id="psInput" type="search" dir="auto" placeholder="e.g. חלב 3%, milk 3%, diapers" autocomplete="off" enterkeyhint="search"></div>
          <div id="psResults"></div>`;
        const inp = $('#psInput', body);
        inp.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { query = inp.value; drawResults(); }, 180); };
        $('#psResults', body).onclick = e => {
          const wrow = e.target.closest('[data-weighed]');
          if (wrow) { inp.blur(); openWeighedSheet(lastWeighed[+wrow.dataset.weighed], { onAdded: () => searchSheet.close() }); return; }
          const row = e.target.closest('[data-code]');
          if (!row) return;
          inp.blur();
          rememberSearchWords(row.dataset.code);
          if (onPick) { searchSheet.close(); onPick(row.dataset.code, data?.items?.[row.dataset.code]?.[0] || ''); return; }
          openPriceSheet(row.dataset.code, { fromSearch: true, onAdded: () => searchSheet.close() });
        };
        setTimeout(() => inp.focus(), 50);
      }
      drawResults();
    }
  });
  function drawResults() {
    const box = root && $('#psResults', root);
    if (!box) return;
    if (!data) { box.innerHTML = `<div class="loading" style="padding:30px">Loading your stores' products…</div>`; return; }
    if (!trim(query)) {
      box.innerHTML = `<div class="footnote" style="margin-top:10px">Search the ${Object.keys(data.items).length.toLocaleString()} products in your stores. Hebrew works best (that's how the stores name them); common English words work too.</div>`;
      return;
    }
    const hits = productSearch(data, query);
    noteQuery(query);
    const wg = onPick ? [] : weighedSearch(data, query);
    lastWeighed = wg;
    if (!hits.length && !wg.length) {
      box.innerHTML = `<div class="empty" style="padding:30px 10px"><div class="big">🔍</div><h3>Nothing found</h3>Try fewer words, or the Hebrew name.</div>`;
      return;
    }
    const fullHits = hits.filter(h => !h.partial), partHits = hits.filter(h => h.partial);
    const rowHTML = h => {
      const best = withBestPrices(resultFromData(data, h.code)).filter(s => s.each != null).sort((a, b) => a.each - b.each)[0];
      const sub = best ? `${best.deal ? 'Best deal' : 'Cheapest'}: ${esc(best.label)} ${money(best.each)}${best.deal ? ' each' : ''} · in ${h.stores} of ${data.stores.length} stores` : '';
      return `<button class="price-row result" data-code="${esc(h.code)}">
          <span class="prod-img" data-img="${esc(h.code)}">🛒</span>
          <div class="main"><div class="store">${esc(h.name)}${h.maker && !searchNorm(h.name).includes(searchNorm(h.maker)) ? ` <span class="maker">· ${esc(h.maker)}</span>` : ''}</div>${h.yourWords ? `<div class="sub">You searched: <bdi>${esc(h.yourWords)}</bdi></div>` : ''}<div class="sub">${sub}</div></div>
          <span class="chev-r">${onPick ? '＋' : '›'}</span>
        </button>`;
    };
    const shown = fullHits.slice(0, SHOW);
    box.innerHTML = `${weighedResultsHTML(data, wg)}${wg.length && hits.length ? '<div class="group-title">Packaged</div>' : ''}${!shown.length ? '' : `<div class="form prices results">${shown.map(rowHTML).join('')}</div>`}
    ${partHits.length ? `<div class="group-title">${fullHits.length ? 'Also close' : 'No exact match – closest products'}</div>
      <div class="form prices results">${partHits.map(rowHTML).join('')}</div>
      <div class="footnote">Found it here? Tap it, and next time "<bdi>${esc(trim(query))}</bdi>" will find it first.</div>` : ''}
    <div class="footnote">${fullHits.length > SHOW ? `Showing ${SHOW} of ${fullHits.length} – add a word to narrow it down. ` : ''}Product photos from supermarket websites and Open Food Facts.</div>`;
    // Load photos only for results you can see.
    const io = new IntersectionObserver(entries => entries.forEach(en => {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      const el = en.target;
      productImage(el.dataset.img).then(url => { if (url && el.isConnected) el.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy">`; });
    }), { root });
    box.querySelectorAll('[data-img]').forEach(el => io.observe(el));
  }
  if (!data) loadPrices().then(d => { data = d; drawResults(); });
}

// ---------- Sold by weight (fruit, vegetables, the counters) ----------
// Stores give these their own short codes, so the same thing is matched across stores by name.
// Every price is per kg.

// Words that say where it's from or how it's sold, not what it is.
const WEIGHT_NOISE = new Set(['ישראל', 'תוצרת', 'יבוא', 'מיובא', 'צרפת', 'ספרד', 'איטליה', 'יוון', 'טורקיה', 'סין', 'הולנד', 'ארצות',
  'הברית', 'ארה', 'ארהב', 'חול', 'תפזורת', 'במשקל', 'משקל', 'טרי', 'טריה', 'טריים', 'ארוז', 'ארוזה', 'מובחר', 'מובחרת', 'אורגני', 'בתפזורת',
  'מעדניה', 'מעדנייה', 'קג', 'גרם', 'לקג', 'ל', 'ק', 'ג', 'דוד', 'משה']);

/** One word in a standard form: "בננות" → "בננה", "עגבנייה" → "עגבניה", "מלפפונים" → "מלפפון". */
const FINAL_LETTER = { 'כ': 'ך', 'מ': 'ם', 'נ': 'ן', 'פ': 'ף', 'צ': 'ץ' };
function weightStem(w) {
  w = w.replace(/יי/g, 'י');
  if (w.length > 4 && w.endsWith('ות')) return w.slice(0, -2) + 'ה';
  if (w.length > 4 && w.endsWith('ים')) { w = w.slice(0, -2); return w.slice(0, -1) + (FINAL_LETTER[w.at(-1)] || w.at(-1)); }
  return w;
}
const weightWords = name => searchNorm(name).split(' ').filter(w => w && !WEIGHT_NOISE.has(w) && !/^\d/.test(w)).map(weightStem);

let weightIndex = null; // { data, groups: Map(key → { key, words, title, stores: Map(storeIdx → {name, price}) }) }
function weighedGroups(data) {
  if (weightIndex?.data === data) return weightIndex.groups;
  const groups = new Map();
  for (const row of data?.weighed || []) {
    const [si, , name, price] = row;
    if (!(price > 0)) continue;
    const words = weightWords(name);
    if (!words.length) continue;
    const key = words.join(' ');
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, words, title: '', stores: new Map() });
    const cur = g.stores.get(si);
    if (!cur || price < cur.price) g.stores.set(si, { name, price });
    // The group's name: the shortest store name, without country words.
    const clean = searchNorm(name).split(' ').filter(w => w && !WEIGHT_NOISE.has(w)).join(' ');
    if (!g.title || clean.length < g.title.length) g.title = clean;
  }
  weightIndex = { data, groups };
  return groups;
}

/** Sold-by-weight matches for a search, best first. A one-word kind (e.g. "עגבניה") borrows a close match from a store that names it differently, marked "similar". */
function weighedSearch(data, query) {
  const groups = weighedGroups(data);
  const words = searchNorm(query).split(' ').filter(Boolean).map(w => [weightStem(w), ...[].concat(EN_HE[w] || []).map(x => weightStem(searchNorm(x)))]);
  if (!words.length) return [];
  const hits = [...groups.values()].filter(g => words.every(alts => alts.some(a => g.key.includes(a))));
  const exact = words.map(alts => alts[0]).join(' ');
  const score = g => {
    let s = g.key === exact || words.every(alts => alts.some(a => g.words.includes(a))) && g.words.length === words.length ? 5 : 0;
    words.forEach(alts => { const i = g.words.findIndex(w => alts.includes(w)); s += i === 0 ? 4 : i > 0 ? 2 : 0.5; });
    return s - g.words.length * 0.6 + g.stores.size * 0.8;
  };
  hits.sort((a, b) => score(b) - score(a) || a.key.length - b.key.length);
  return hits.slice(0, 8).map(g => expandGroup(g, hits));
}

/** A store missing from a one-word kind ("עגבניה") borrows that store's closest variety, marked similar. */
const BORROW_SKIP = new Set(['שרי', 'מגי', 'תמר', 'בייבי', 'פנינה', 'ציפס', 'צפס', 'מיובש', 'מיובשת', 'קפוא', 'קפואה', 'כבוש', 'מוחמץ', 'מגורד', 'קלוף', 'קלופה', 'חתוך', 'פרוס']);
function expandGroup(g, hits) {
  const stores = new Map([...g.stores].map(([si, v]) => [si, { ...v, similar: false }]));
  if (g.words.length === 1) {
    for (const other of hits) {
      if (other === g || other.words[0] !== g.words[0] || other.words.length > 2) continue;
      if (other.words.some(x => BORROW_SKIP.has(x))) continue; // cherry, baby, dried… are different things
      for (const [si, v] of other.stores) {
        const cur = stores.get(si);
        if (!cur || (cur.similar && v.name.length < cur.name.length)) stores.set(si, { ...v, similar: true });
      }
    }
  }
  return { key: g.key, title: g.title, words: g.words, stores };
}

/** A group's prices, cheapest first: [{ label, name, price, similar }]. Sales on these aren't in the files' sale lists, so shelf price only. */
function weighedRows(data, g) {
  return [...g.stores].map(([si, v]) => ({ label: data.stores[si]?.label || '', ...v }))
    .filter(r => r.label).sort((a, b) => a.price - b.price);
}

// Typical weight of one piece (grams), for "3 onions ≈ 0.5 kg".
const PIECE_GRAMS = {
  'בצל': 170, 'בננה': 150, 'תפוח': 180, 'עגבניה': 120, 'מלפפון': 120, 'גזר': 80, 'פלפל': 170, 'לימון': 110, 'תפוז': 220,
  'אבוקדו': 220, 'קישוא': 200, 'חציל': 350, 'אגס': 180, 'נקטרינה': 150, 'אפרסק': 160, 'קיווי': 90, 'מנגו': 400, 'בטטה': 300,
  'כרובית': 900, 'כרוב': 1300, 'אשכולית': 380, 'קלמנטינה': 90, 'מנדרינה': 100, 'שזיף': 70, 'רימון': 350, 'מלון': 1600,
  'אבטיח': 6000, 'סלק': 200, 'קולרבי': 250, 'שומר': 300, 'תפוא': 200, 'דלעת': 1500, 'פומלה': 1000, 'אפרסמון': 220, 'תאנה': 50
};
function pieceGrams(g) {
  const w = g.words || weightWords(g.title || '');
  if (w[0] === 'תפוח' && w[1] === 'אדמה') return 200;
  if (/שרי|תמר/.test((g.title || '') + ' ' + w.join(' ')) || w.includes('שרי')) return null; // cherry tomatoes: by weight only
  return PIECE_GRAMS[w[0]] || null;
}
const kgLabel = kg => kg === 0.5 ? '½ kg' : `${+kg.toFixed(2)} kg`;

/** Tap a sold-by-weight result: price per kg at each store (pick one), how much (optional), then add. */
function openWeighedSheet(g, { onAdded = null } = {}) {
  const data = pricesData;
  const rows = weighedRows(data, g);
  let store = rows[0]?.label || '';
  let mode = 'kg';       // 'kg' | 'count'
  let kg = null;         // picked weight, or null
  let count = 0;         // 0 = nothing picked
  let otherOpen = false;
  const per = pieceGrams(g);
  openSheet({
    title: g.title,
    left: { label: 'Back' },
    render(body, sh) {
      const best = rows[0]?.price;
      const rowHTML = rows.map(r => {
        const isBest = r.price <= best + 0.005 && rows.length > 1;
        const diff = r.price > best + 0.005 ? `<span class="diff">+${money(r.price - best)} per kg</span>` : '<span class="diff">per kg</span>';
        return `<button class="price-row pick ${isBest ? 'best' : ''} ${r.label === store ? 'picked' : ''}" data-store="${esc(r.label)}">
          <span class="radio ${r.label === store ? 'on' : ''}"></span>
          <div class="main"><div class="store">${esc(r.label)}${isBest ? ` <span class="best-tag">${rows.filter(x => x.price <= best + 0.005).length > 1 ? 'Same price' : 'Cheapest'}</span>` : ''}${r.similar ? ' <span class="similar-tag">similar</span>' : ''}</div>
            <div class="sub name-text">${esc(r.name)}</div></div>
          <div class="amount">${money(r.price)}${diff}</div></button>`;
      }).join('');
      const kgFor = () => mode === 'kg' ? kg : (count && per ? count * per / 1000 : null);
      const amountKg = kgFor();
      const priceOf = l => rows.find(r => r.label === l)?.price;
      let est = 'Nothing picked: it\'s added without an amount. Pick one to see the total – tap it again to unpick.';
      if (mode === 'count' && count && !per) est = `${count} – no typical weight for this one, so no total. Price per kg is in the note.`;
      else if (amountKg) {
        const lead = mode === 'count' ? `${count} ${count === 1 ? 'piece is' : 'pieces are'} usually about ${kgLabel(Math.round(amountKg * 10) / 10)} → ` : '';
        est = `${lead}about <b>${money(amountKg * priceOf(store))}</b> at ${esc(store)}` +
          rows.filter(r => r.label !== store).map(r => ` · ${money(amountKg * r.price)} at ${esc(r.label)}`).join('');
      }
      const kgChips = [0.5, 1, 1.5, 2].map(v => `<button class="chip amt ${mode === 'kg' && kg === v ? 'on' : ''}" data-kg="${v}">${kgLabel(v)}</button>`).join('')
        + (kg && ![0.5, 1, 1.5, 2].includes(kg) ? `<button class="chip amt on" data-kg="${kg}">${kgLabel(kg)}</button>` : '')
        + `<button class="chip amt" id="wOther">Other…</button>`;
      body.innerHTML = `
        <div class="hint">Sold by weight · today's price per kg</div>
        <div class="form prices picks">${rowHTML || '<div class="empty">No prices today.</div>'}</div>
        <div class="group-title">How much? <span style="text-transform:none">(optional)</span></div>
        <div class="tabs"><button data-mode="kg" class="${mode === 'kg' ? 'on' : ''}">By weight</button><button data-mode="count" class="${mode === 'count' ? 'on' : ''}">By count</button></div>
        ${mode === 'kg'
          ? `<div class="cat-pick">${kgChips}</div>${otherOpen ? `<div class="form"><input id="wKg" type="number" inputmode="decimal" step="0.1" min="0.1" placeholder="kg, e.g. 0.8"></div>` : ''}`
          : `<div class="stepper"><button id="wMinus" aria-label="One less">−</button><b>${count || '–'}</b><button id="wPlus" aria-label="One more">+</button></div>`}
        <div class="footnote est">${est}</div>
        <div class="form" style="margin-top:14px"><button class="action" id="wAdd"><span class="ico">➕</span>Add to the list</button></div>`;
      body.querySelectorAll('[data-store]').forEach(b => b.onclick = () => { store = b.dataset.store; sh.refresh(); });
      body.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { mode = b.dataset.mode; sh.refresh(); });
      body.querySelectorAll('[data-kg]').forEach(b => b.onclick = () => { const v = +b.dataset.kg; kg = kg === v ? null : v; otherOpen = false; sh.refresh(); });
      const other = $('#wOther', body);
      if (other) other.onclick = () => { otherOpen = true; sh.refresh(); setTimeout(() => $('#wKg', body)?.focus(), 30); };
      const kin = $('#wKg', body);
      if (kin) kin.onchange = () => { const v = parseFloat(kin.value); kg = v > 0 ? Math.round(v * 100) / 100 : null; otherOpen = false; sh.refresh(); };
      const minus = $('#wMinus', body), plus = $('#wPlus', body);
      if (minus) minus.onclick = () => { count = Math.max(0, count - 1); sh.refresh(); };
      if (plus) plus.onclick = () => { count = Math.min(99, count + 1); sh.refresh(); };
      $('#wAdd', body).onclick = () => {
        const p = priceOf(store);
        const a = kgFor();
        const quantity = mode === 'kg' ? (kg ? kgLabel(kg) : '') : (count ? String(count) : '');
        let note = store && p ? `${store} · ${money(p)}/kg` : '';
        if (note && a) note += mode === 'count' ? ` (${count} ≈ ${kgLabel(Math.round(a * 10) / 10)} ≈ ${money(a * p)})` : ` (≈ ${money(a * p)})`;
        const name = g.title;
        const cat = knownCategory(name) || (categories().includes('Market') ? 'Market' : state.newCategory);
        if (isOnList(name)) { showNotice(`${name} is already on the list.`); setTimeout(hideNotice, 1800); return; }
        const item = addItem(name, cat, quantity, note);
        if (item) updateDoc(itemRef(item.id), { weighed: { key: g.key, kg: a || null } }).catch(() => {});
        sh.close();
        onAdded?.();
      };
    }
  });
}

/** Search result rows for the sold-by-weight group. */
function weighedResultsHTML(data, groups) {
  if (!groups.length) return '';
  return `<div class="group-title">Sold by weight <span class="kg-tag">per kg</span></div>
    <div class="form prices results">${groups.map((g, n) => {
      const rows = weighedRows(data, g);
      const best = rows[0]?.price;
      return `<button class="price-row result wres" data-weighed="${n}">
        <span class="prod-img">⚖️</span>
        <div class="main"><div class="store">${esc(g.title)}</div>
          <div class="wchips">${rows.map(r => `<span class="pchip ${r.price <= best + 0.005 && rows.length > 1 ? 'best' : ''}">${esc(r.label)} ${money(r.price)}${r.similar ? ' <i>similar</i>' : ''}</span>`).join('')}</div></div>
        <span class="chev-r">›</span></button>`;
    }).join('')}</div>`;
}

// ---------- "Any of these": an item with a few acceptable products, favorite first ----------

/** The best price per item for one product today: { store, each, deal } or null. */
function bestPriceFor(code) {
  const r = resultFromData(pricesData, code);
  if (!r) return null;
  const best = withBestPrices(r).filter(s => s.each != null).sort((a, b) => a.each - b.each)[0];
  return best ? { store: best.label, each: best.each, deal: best.deal } : null;
}

/** " · best: Fresh Market 4 for ₪20" – the cheapest way to buy any of the options (for the list line). */
let optionPricesRequested = false;
function optionsBestDeal(opts) {
  if (!pricesData) {
    if (!optionPricesRequested && pricesUrl()) { optionPricesRequested = true; loadPrices().then(d => d && renderList()); }
    return '';
  }
  const best = opts.map(o => bestPriceFor(o.code)).filter(Boolean).sort((a, b) => a.each - b.each)[0];
  if (!best) return '';
  return ` · best: ${esc(best.store)} ${best.deal ? esc(best.deal.text) : money(best.each)}`;
}

/** Fills every [data-opt-img] placeholder under root with that product's photo (or 🛒). */
function fillOptionPhotos(root) {
  root.querySelectorAll('[data-opt-img]:not([data-filled])').forEach(el => {
    el.dataset.filled = '1';
    productImage(el.dataset.optImg).then(url => {
      if (!el.isConnected) return;
      el.innerHTML = url ? `<img src="${esc(url)}" alt="">` : '🛒';
      if (!url) el.classList.add('no-img');
    });
  });
}

/** Tap an "any of these" item: the options in your order, with prices – tap Found it on the first one the store has. */
function openOptionsSheet(item) {
  let picking = false; // "None of them here" → which store?
  const sheet = openSheet({
    title: item.name,
    full: true,
    left: { label: 'Close' },
    right: { label: 'Edit', action: sh => { sh.close(); openEditor(state.items.find(i => i.id === item.id) || item); } },
    render(body, sh) {
      const it = state.items.find(i => i.id === item.id) || item;
      const opts = it.options || [];
      const qty = it.quantity ? ` · quantity ${esc(it.quantity)}` : '';
      const cards = opts.map((o, n) => {
        const r = pricesData ? resultFromData(pricesData, o.code) : null;
        const stores = r ? withBestPrices(r).filter(s => s.price != null || s.each != null) : [];
        const bestEach = Math.min(...stores.map(s => s.each ?? Infinity));
        const chips = !pricesData ? '<span class="pchip muted">Loading prices…</span>'
          : !stores.length ? '<span class="pchip muted">Not in your stores\' prices today</span>'
          : stores.sort((a, b) => (a.each ?? 1e9) - (b.each ?? 1e9)).map(s => {
              const cls = s.deal ? 'deal' : s.each <= bestEach + 0.005 && stores.length > 1 ? 'best' : '';
              return `<span class="pchip ${cls}">${esc(s.label)} ${s.deal ? esc(s.deal.text) : money(s.price)}</span>`;
            }).join('');
        const isBought = it.isChecked && it.boughtOption === o.code;
        return `<div class="opt-card ${isBought ? 'bought' : ''}">
          <span class="rank">${n + 1}</span>
          <span class="opt-thumb card-img" data-opt-img="${esc(o.code)}"></span>
          <div class="opt-info"><div class="opt-name">${esc(o.name || o.code)}</div><div class="pchips">${chips}</div></div>
          ${it.isChecked ? (isBought ? '<div class="opt-found done">✓ Bought</div>' : '')
            : `<button class="opt-found ${n === 0 ? 'first' : ''}" data-found="${esc(o.code)}">Found it</button>`}
        </div>`;
      }).join('');
      const storeLabels = (pricesData?.stores || []).map(s => s.label);
      const none = it.isChecked
        ? `<button class="opt-none undo" id="optUntick">Not bought after all</button>`
        : picking
          ? `<div class="group-title">Which store didn't have them?</div>
             <div class="cat-pick">${[...storeLabels, 'Another store'].map(l => `<button class="chip none-chip" data-store="${esc(l)}">${esc(l)}</button>`).join('')}</div>`
          : `<button class="opt-none" id="optNone">None of them here</button>`;
      body.innerHTML = `
        <div class="hint">${it.isChecked ? 'Already bought' : `Buy the first one you find${qty}`}</div>
        ${opts.length ? `<div class="opt-cards">${cards}</div>` : '<div class="empty" style="padding:24px">No options yet – tap Edit to add some.</div>'}
        ${none}
        <div class="footnote">Today's shelf prices and sales from your stores' price files.</div>`;
      fillOptionPhotos(body);
      body.querySelectorAll('[data-found]').forEach(b => b.onclick = () => {
        const code = b.dataset.found;
        // Found one: a "Not at …" note from an earlier trip no longer matters.
        const note = (it.note || '').split('\n').filter(l => !/^(Not at .+ \(|None of them in the store \()/.test(l)).join('\n');
        updateDoc(itemRef(it.id), { isChecked: true, checkedAt: Timestamp.now(), boughtOption: code, note });
        const o = opts.find(x => x.code === code);
        log('bought', { ...it, note: [it.note, o ? `(${o.name})` : ''].filter(Boolean).join(' ') });
        register({ type: 'bought-option', item: it });
        if (navigator.vibrate) navigator.vibrate(15);
        sh.close();
      });
      const noneBtn = $('#optNone', body);
      if (noneBtn) noneBtn.onclick = () => { picking = true; sh.refresh(); };
      body.querySelectorAll('[data-store]').forEach(b => b.onclick = () => {
        const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        const line = b.dataset.store === 'Another store' ? `None of them in the store (${day})` : `Not at ${b.dataset.store} (${day})`;
        // Keep one such line: a newer one replaces the older.
        const kept = (it.note || '').split('\n').filter(l => !/^(Not at .+ \(|None of them in the store \()/.test(l));
        updateItem({ ...it, note: [...kept.filter(Boolean), line].join('\n') });
        register({ type: 'noted', item: it });
        sh.close();
      });
      const untick = $('#optUntick', body);
      if (untick) untick.onclick = () => { toggleItem(it); sh.close(); };
    }
  });
  sheet.live = true;
  if (!pricesData) loadPrices().then(() => sheet.refresh());
}

/** From a product's price check: put it into an item's options (an item on the list, or a new one). */
function chooseItemForOption(code, name, onDone = null) {
  const items = state.items.filter(i => !i.isChecked);
  openSheet({
    title: 'Add as an option to…',
    left: { label: 'Cancel' },
    render(body, sh) {
      body.innerHTML = `<div class="form">
          <button class="action" data-new="1"><span class="ico">➕</span>A new item…</button>
          ${items.map(i => `<button class="action" data-id="${esc(i.id)}" style="color:var(--text)">${badge(i.category)}<span class="name-text">${esc(i.name)}</span>${i.options?.length ? `<span class="muted" style="margin-left:auto;font-size:14px">${i.options.length} options</span>` : ''}</button>`).join('')}
        </div>
        <div class="footnote">The item will show this product among its options, so whoever shops can buy any of them.</div>`;
      body.onclick = e => {
        if (e.target.closest('[data-new]')) {
          sh.close();
          onDone?.();
          return openEditor(null, '', state.newCategory, {
            options: [{ code, name }],
            hint: 'Give the item a general name (e.g. יוגורט חלבון), then add the other products you\'re happy with.'
          });
        }
        const id = e.target.closest('[data-id]')?.dataset.id;
        const it = id && state.items.find(i => i.id === id);
        if (!it) return;
        sh.close();
        onDone?.();
        const options = it.options?.length ? it.options : it.barcode ? [{ code: it.barcode, name: it.name }] : [];
        if (!options.some(o => o.code === code)) {
          updateItem({ ...it, options: cleanOptions([...options, { code, name }]) });
          showNotice(`Added to ${it.name}'s options`);
          setTimeout(hideNotice, 1800);
        }
      };
    }
  });
}

/** Same shape as priceLookup's result, built straight from the loaded price file. */
function resultFromData(data, code) {
  const row = data?.items?.[code];
  if (!row) return null;
  const today = new Date().toLocaleDateString('sv');
  const stores = (data.stores || []).map((s, i) => ({ ...s, price: row[1][i] ?? null, promos: [] }));
  for (const id of data.itemPromos?.[code] || []) {
    const p = data.promos?.[id];
    if (!p || !stores[p[0]] || (p[2] && p[2] < today)) continue;
    stores[p[0]].promos.push({ text: p[1], end: p[2], club: !!p[3] });
  }
  return { name: row[0], stores, updated: data.updated };
}

/** Scan → known product: add it right away. New product: open the editor with what we found. */
function scanToAdd(category = null) {
  openScanner(async code => {
    const known = findKnownByBarcode(code);
    if (known && isOnList(known.name)) return showNotice(`${known.name} is already on the list.`);
    const local = pricesUrl() ? await priceLookup(code).catch(() => null) : null;
    if (known) {
      chooseWhereToBuy(local, category || known.category, (note, cat) => addItem(known.name, cat, '', note, code));
      return;
    }
    showNotice('Looking up the product…');
    // Your stores' price files have the Hebrew product name; otherwise try the online database.
    const found = local ? { name: local.name, quantity: '' } : await lookupBarcode(code);
    hideNotice();
    chooseWhereToBuy(local, category || state.newCategory, (note, cat) => openEditor(null, found?.name || '', cat, {
      barcode: code,
      quantity: found?.quantity || '',
      note,
      hint: found
        ? 'Found this product. Check the name and category, then Save.'
        : "This product isn't known yet. Type its name once – next time the scan will recognize it."
    }));
  });
}

let noticeTimer = null;
function showNotice(text) {
  let el = $('#notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'notice';
    el.className = 'notice';
    document.body.append(el);
  }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideNotice, 3000);
}
function hideNotice() { const el = $('#notice'); if (el) el.hidden = true; }

// ---------- Camera scanner ----------
// Main reader: ZXing compiled to WebAssembly (fast and good at shop barcodes).
// Backup reader: plain-JavaScript ZXing, for phones where the WebAssembly engine won't start.

const BARCODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
let detectorPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load the scanner. Check your internet, or type the numbers below.'));
    document.head.append(s);
  });
}

async function wasmDetector() {
  await loadScript('https://cdn.jsdelivr.net/npm/barcode-detector@3.2.2/dist/iife/ponyfill.min.js');
  const api = window.BarcodeDetectionAPI;
  if (!api?.BarcodeDetector) throw new Error('reader script did not start');
  await api.prepareZXingModule({
    overrides: {
      locateFile: (path, prefix) => {
        const m = path.match(/_(.+?)\.wasm$/);
        return m ? `https://cdn.jsdelivr.net/npm/zxing-wasm@${api.ZXING_WASM_VERSION}/dist/${m[1]}/${path}` : prefix + path;
      }
    },
    fireImmediately: true
  });
  const detector = new api.BarcodeDetector({ formats: BARCODE_FORMATS });
  await detector.detect(new ImageData(8, 8)); // throws if the engine can't run here
  return detector;
}

async function jsDetector() {
  await loadScript('https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js');
  const Z = window.ZXing;
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [
    Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E, Z.BarcodeFormat.CODE_128
  ]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  const reader = new Z.MultiFormatReader();
  reader.setHints(hints);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return {
    backup: true,
    async detect(src) {
      if (src instanceof ImageData) {
        canvas.width = src.width; canvas.height = src.height;
        ctx.putImageData(src, 0, 0);
      } else {
        const scale = Math.min(1, 1600 / Math.max(src.width, src.height));
        canvas.width = Math.round(src.width * scale); canvas.height = Math.round(src.height * scale);
        ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
      }
      try {
        const bitmap = new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(canvas)));
        return [{ rawValue: reader.decode(bitmap).getText(), format: 'zxing' }];
      } catch {
        return [];
      } finally {
        reader.reset();
      }
    }
  };
}

function getDetector() {
  if (!detectorPromise) {
    detectorPromise = wasmDetector()
      .catch(err => { console.warn('Main barcode reader unavailable, using the backup:', err); return jsDetector(); })
      .catch(err => { detectorPromise = null; throw err; });
  }
  return detectorPromise;
}

function openScanner(onCode) {
  const view = document.createElement('div');
  view.className = 'scanner';
  view.innerHTML = `
    <div class="scanner-top">
      <span>Point the camera at the barcode</span>
      <button class="scanner-close" id="scanClose">Cancel</button>
    </div>
    <div class="scan-area">
      <video id="scanVideo" playsinline muted autoplay></video>
      <div class="scan-frame" id="scanFrame"></div>
    </div>
    <div class="scanner-bottom">
      <div class="scanner-msg" id="scanMsg">Starting the camera…</div>
      <button class="scan-photo" id="scanPhoto">📷 Take a photo of the barcode instead</button>
      <input type="file" id="scanFile" accept="image/*" capture="environment" hidden>
      <div class="manual">
        <input id="scanManual" inputmode="numeric" placeholder="Or type the barcode numbers">
        <button id="scanManualGo">Use</button>
      </div>
    </div>`;
  document.body.append(view);

  const video = $('#scanVideo', view);
  const msg = text => { if (!done) $('#scanMsg', view).textContent = text; };
  let stream = null;
  let done = false;
  let timer = null;

  const stopCamera = () => {
    clearTimeout(timer);
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
  };
  const close = () => {
    done = true;
    stopCamera();
    view.remove();
  };
  const finish = code => {
    if (done) return;
    code = String(code).replace(/\D/g, '');
    if (code.length < 6) return;
    $('#scanFrame', view).classList.add('hit');
    if (navigator.vibrate) navigator.vibrate(60);
    close();
    onCode(code);
  };
  const firstCode = codes => {
    const c = (codes || []).find(b => /^\d{6,14}$/.test(b.rawValue || ''));
    return c ? c.rawValue : null;
  };

  $('#scanClose', view).onclick = close;
  $('#scanManualGo', view).onclick = () => finish($('#scanManual', view).value);
  $('#scanManual', view).onkeydown = e => { if (e.key === 'Enter') finish(e.target.value); };

  // Photo fallback: the phone's own camera app focuses and exposes better than a live web view.
  $('#scanPhoto', view).onclick = () => $('#scanFile', view).click();
  $('#scanFile', view).onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    msg('Reading the photo…');
    try {
      const detector = await getDetector();
      const bitmap = await createImageBitmap(file);
      const code = firstCode(await detector.detect(bitmap));
      if (code) finish(code);
      else msg('No barcode found in the photo. Try again closer and sharper, or type the numbers.');
    } catch (err) {
      msg(err.message || 'Could not read the photo. Type the numbers below.');
    }
  };

  // A smaller copy of the middle of the picture, where the frame is – faster and more reliable.
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  function grabCenter() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const cw = Math.round(vw * 0.9), ch = Math.round(vh * 0.5);
    const scale = Math.min(1, 1280 / cw);
    canvas.width = Math.round(cw * scale);
    canvas.height = Math.round(ch * scale);
    ctx.drawImage(video, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  (async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      msg('Live scanning isn\'t available here – use "Take a photo" or type the numbers.');
      return;
    }
    const detectorReady = getDetector().catch(err => { msg(err.message); return null; });
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
    } catch {
      msg('The camera is not available. Allow camera access, or use "Take a photo" / type the numbers.');
      return;
    }
    if (done) { stopCamera(); return; }
    const track = stream.getVideoTracks()[0];
    try {
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch {}
    video.srcObject = stream;
    try { await video.play(); } catch {}
    msg('Loading the scanner…');
    const detector = await detectorReady;
    if (!detector || done) return;
    msg('Fit the barcode inside the box, about 20 cm away.' + (detector.backup ? ' (backup reader)' : ''));

    let misses = 0;
    const tick = async () => {
      if (done) return;
      try {
        const frame = grabCenter();
        const code = frame && firstCode(await detector.detect(frame));
        if (code) return finish(code);
      } catch {}
      if (++misses === 40) msg('Still looking… move a bit farther so it\'s sharp, or tap "Take a photo".');
      timer = setTimeout(tick, 120);
    };
    tick();
  })();
}

// ---------- Compare prices ----------

function openCompare(item) {
  const query = item.barcode || item.name;
  const usePrices = !!(item.barcode && pricesUrl());
  let local; // undefined = loading, null = not found
  const sheet = openSheet({
    title: 'Compare prices',
    left: { label: 'Close' },
    render(body, sheet) {
      let localHTML = '';
      if (usePrices) {
        localHTML = `<div class="group-title">Your stores</div>` + (
          local === undefined ? `<div class="loading" style="padding:20px">Looking up prices…</div>`
          : local === null ? `<div class="footnote" style="margin-top:0">This barcode isn't in your stores' price files today.</div>`
          : priceTableHTML(local));
      }
      body.innerHTML = `
        <div class="form">
          <div class="hist-row">
            ${badge(item.category)}
            <div class="main"><div style="font-weight:500">${esc(item.name)}</div>
            <div class="sub">${item.barcode ? `Barcode ${esc(item.barcode)}` : 'No barcode – searching by name'}</div></div>
          </div>
        </div>
        ${localHTML}
        <div class="group-title">${usePrices ? 'Other stores – search on' : 'Search on'}</div>
        <div class="form">
          <button class="action" data-go="chp"><span class="ico">🛒</span>CHP – supermarket prices near you</button>
          <button class="action" data-go="google"><span class="ico">🔎</span>Google</button>
        </div>
        <div class="footnote">${item.barcode
          ? 'For CHP, the barcode is copied for you – paste it in CHP\'s search box.'
          : 'For CHP, the name is copied for you – paste it in CHP\'s search box. Tip: scan the product\'s barcode (Edit → Scan barcode) for exact results.'}</div>`;
      body.onclick = e => {
        const go = e.target.closest('[data-go]')?.dataset.go;
        if (!go) return;
        if (go === 'chp') {
          // Copy and open in the same tap (Safari blocks pop-ups opened later).
          navigator.clipboard?.writeText(query).catch(() => {});
          window.open('https://chp.co.il/', '_blank');
        } else {
          window.open(`https://www.google.com/search?q=${encodeURIComponent(`${query} מחיר סופר`)}`, '_blank');
        }
        sheet.close();
      };
    }
  });
  if (usePrices) priceLookup(item.barcode).then(r => { local = r; sheet.refresh(); });
}

function toggleItem(item) {
  const nowChecked = !item.isChecked;
  updateDoc(itemRef(item.id), { isChecked: nowChecked, checkedAt: nowChecked ? Timestamp.now() : null, ...(nowChecked ? {} : { boughtOption: '' }) });
  log(nowChecked ? 'bought' : 'unchecked', item);
  register({ type: 'toggled', item });
}

function moveItem(item, category) {
  if (item.category === category) return;
  updateDoc(itemRef(item.id), { category });
  remember(item.name, category, false);
  log('moved', { ...item, category });
  register({ type: 'moved', item, to: category });
}

function deleteItem(item) {
  deleteDoc(itemRef(item.id));
  log('deleted', item);
  register({ type: 'deleted', item });
}

function clearChecked() {
  const checked = state.items.filter(i => i.isChecked);
  if (!checked.length) return;
  const batch = writeBatch(db);
  checked.forEach(i => {
    batch.delete(itemRef(i.id));
    batch.set(doc(historyCol), logData('cleared', i));
  });
  batch.commit();
  register({ type: 'cleared', items: checked });
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

function actionMessage(a) {
  switch (a.type) {
    case 'added': return `Added ${a.item.name}`;
    case 'toggled': return a.item.isChecked ? `Unchecked ${a.item.name}` : `Checked ${a.item.name}`;
    case 'deleted': return `Deleted ${a.item.name}`;
    case 'moved': return `Moved ${a.item.name} to ${catName(a.to)}`;
    case 'edited': return `Renamed to ${a.newName}`;
    case 'bought-option': return `Bought ${a.item.name}`;
    case 'noted': return `Note on ${a.item.name}`;
    case 'cleared': return `Cleared ${a.items.length} item${a.items.length === 1 ? '' : 's'}`;
  }
  return '';
}

/** Remember a change so Undo can reverse it (all of this session's changes, newest first). */
function register(action) {
  state.undoStack.push(action);
  if (state.undoStack.length > 100) state.undoStack.shift();
  renderBottom();
}

function undo() {
  const a = state.undoStack.pop();
  if (!a) return;
  if (a.type === 'added') {
    deleteDoc(itemRef(a.item.id));
  } else if (a.type === 'cleared') {
    const batch = writeBatch(db);
    a.items.forEach(i => batch.set(itemRef(i.id), itemData(i)));
    batch.commit();
  } else {
    setDoc(itemRef(a.item.id), itemData(a.item));
  }
  setDoc(doc(historyCol), { action: 'undo', name: actionMessage(a), category: '', ...byMe(), date: Timestamp.now() });
  renderBottom();
}

// ---------------------------------------------------------------------------
// Photos (stored small, inside the database, like the iPhone app)
// ---------------------------------------------------------------------------

async function getPhoto(id) {
  if (photoCache.has(id)) return photoCache.get(id);
  try {
    const snap = await getDoc(doc(photosCol, id));
    const bytes = snap.data()?.jpeg;
    if (!bytes) return null;
    const url = URL.createObjectURL(new Blob([bytes.toUint8Array()], { type: 'image/jpeg' }));
    photoCache.set(id, url);
    return url;
  } catch {
    return null;
  }
}

async function compressImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, 900 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    let quality = 0.7;
    let blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    while (blob && blob.size > 600000 && quality > 0.2) {
      quality -= 0.15;
      blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    }
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function setPhoto(blob, id) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  photoCache.set(id, URL.createObjectURL(blob));
  setDoc(doc(photosCol, id), { jpeg: Bytes.fromUint8Array(bytes) });
  updateDoc(itemRef(id), { hasPhoto: true });
}

function removePhoto(id) {
  photoCache.delete(id);
  deleteDoc(doc(photosCol, id));
  updateDoc(itemRef(id), { hasPhoto: false });
}

// ---------------------------------------------------------------------------
// Category settings
// ---------------------------------------------------------------------------

function addCategory(name) {
  name = trim(name);
  if (!name || categories().some(c => c === name || catName(c) === name)) return;
  setDoc(listRef, { categories: arrayUnion(name) }, { merge: true });
}

function removeCategory(name) {
  if (DEFAULTS.includes(name)) return;
  setDoc(listRef, { categories: arrayRemove(name) }, { merge: true });
}

function setStyle(category, color, icon) {
  state.styles[category] = { color, icon };
  setDoc(listRef, { categoryStyles: { [category]: { color, icon } } }, { merge: true });
  renderAll();
}

function resetStyle(category) {
  delete state.styles[category];
  updateDoc(listRef, new FieldPath('categoryStyles', category), deleteField());
  renderAll();
}

// ---------------------------------------------------------------------------
// Share as text
// ---------------------------------------------------------------------------

function shareText() {
  const lines = [];
  for (const s of sections()) {
    const open = s.items.filter(i => !i.isChecked);
    if (!open.length) continue;
    lines.push(catName(s.category));
    for (const i of open) {
      let line = `• ${i.name}`;
      if (i.quantity) line += ` – ${i.quantity}`;
      if (i.note) line += ` (${i.note})`;
      lines.push(line);
    }
    lines.push('');
  }
  if (!lines.length) return '🛒 The grocery list is empty, everything is bought!';
  return ['🛒 Grocery list', '', ...lines].join('\n').trim();
}

async function shareList() {
  const text = shareText();
  try {
    if (navigator.share) {
      await navigator.share({ text });
    } else {
      await navigator.clipboard.writeText(text);
      alert('The list was copied. Paste it in any message.');
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Rendering: main list
// ---------------------------------------------------------------------------

const listEl = $('#list');

// Any text box without a set direction follows what you type (Hebrew right-to-left, English left-to-right).
document.addEventListener('focusin', e => {
  const t = e.target;
  if (t.matches?.('textarea, input:not([type]), input[type="text"], input[type="search"]') && !t.dir && !t.inputMode) t.dir = 'auto';
});

function renderAll() {
  renderList();
  renderBottom();
}

function renderList() {
  if (!state.ready || drag) return;
  if (document.activeElement?.matches?.('.inline-name')) return; // redrawn when the rename finishes
  if (state.storeFilter === null) state.storeFilter = loadStoreFilter();
  renderStoreChips();
  if (state.storeFilter && pricesData && (state.storeFilter === NOT_PLANNED || storeLabels().includes(state.storeFilter))) return renderFilteredList();
  document.body.classList.remove('filtering');
  const secs = sections();
  const hint = state.items.length ? '' : `<div class="empty small"><h3>Your list is empty</h3>Tap + next to a category to add an item.</div>`;
  const html = hint + secs.map(s => {
    const adding = state.adding === s.category;
    const collapsed = state.collapsed.has(s.category) && !adding;
    const empty = !s.items.length;
    const left = s.items.filter(i => !i.isChecked).length;
    const count = empty ? '' : left === 0 ? `<span class="count done">✓ Done</span>` : `<span class="count">${left} left</span>`;
    const addRow = adding ? addRowHTML(s.category) : '';
    const rows = collapsed || (empty && !adding) ? ''
      : `<div class="card" data-cat="${esc(s.category)}">${s.items.map(i => rowHTML(i)).join('')}${addRow}</div>`;
    return `<section class="cat ${collapsed ? 'collapsed' : ''} ${empty ? 'empty-cat' : ''}" data-cat="${esc(s.category)}">
      <button class="cat-head" data-cat="${esc(s.category)}">
        ${badge(s.category)}<span class="cat-name">${esc(catName(s.category))}</span>${count}<span class="cat-add" role="button" aria-label="Add an item to ${esc(catName(s.category))}">+</span><span class="chev">▼</span>
      </button>${rows}</section>`;
  }).join('');

  // While you're typing a new item, keep that box (and the keyboard) where it is; redraw everything around it.
  const liveRow = listEl.querySelector('.add-row');
  if (liveRow && liveRow.contains(document.activeElement)) {
    const temp = document.createElement('div');
    temp.innerHTML = html;
    const liveSec = liveRow.closest('section');
    const newSec = [...temp.children].find(el => el.matches('section') && el.dataset.cat === liveSec.dataset.cat);
    const rowTopBefore = liveRow.getBoundingClientRect().top;
    if (newSec) {
      liveSec.className = newSec.className;
      liveSec.querySelector('.cat-head').replaceWith(newSec.querySelector('.cat-head'));
      const liveCard = liveRow.parentElement;
      liveCard.querySelectorAll(':scope > .row').forEach(r => r.remove());
      newSec.querySelectorAll('.card > .row').forEach(r => liveCard.insertBefore(r, liveRow));
      [...listEl.children].forEach(el => { if (el !== liveSec) el.remove(); });
      let before = true;
      for (const el of [...temp.children]) {
        if (el === newSec) { before = false; continue; }
        if (before) listEl.insertBefore(el, liveSec); else listEl.append(el);
      }
      // Keep the typing row exactly where it was on screen (the list scrolls instead), so nothing jumps.
      const shift = liveRow.getBoundingClientRect().top - rowTopBefore;
      if (Math.abs(shift) > 1) window.scrollBy(0, shift);
      loadThumbs();
      return;
    }
  }
  listEl.innerHTML = html;
  loadThumbs();
}

function loadThumbs() {
  listEl.querySelectorAll('img.thumb[data-photo]:not([src])').forEach(async img => {
    const url = await getPhoto(img.dataset.photo);
    if (url) img.src = url;
  });
  fillOptionPhotos(listEl);
  attachProductPhotos();
}

/** Items with a barcode and no photo of their own get the product's photo, found once and saved. */
const photoLookups = new Set();
function attachProductPhotos() {
  for (const it of state.items) {
    if (!it.barcode || it.hasPhoto || it.photoUrl !== null || photoLookups.has(it.id)) continue;
    photoLookups.add(it.id);
    productImage(it.barcode).then(url => {
      const now = state.items.find(x => x.id === it.id);
      if (!now || now.hasPhoto || now.photoUrl !== null || now.barcode !== it.barcode) return;
      updateDoc(itemRef(it.id), { photoUrl: url || '' }).catch(() => {});
    });
  }
}

const SCAN_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M7 8v8M10 8v8M13 8v8M17 8v8"/></svg>`;

function addRowHTML(category) {
  return `<div class="add-row" data-cat="${esc(category)}">
      <span class="check ghost"></span>
      <input class="add-input" placeholder="New item" autocomplete="off" autocorrect="on" enterkeyhint="next" dir="auto" aria-label="New item in ${esc(catName(category))}">
      <button class="add-scan" aria-label="Scan a barcode into ${esc(catName(category))}">${SCAN_ICON}</button>
    </div>
    <div class="chips add-sugg"></div>`;
}

function rowHTML(i, priceHTML = '') {
  const star = isFavorite(i.name) ? `<span class="star">★</span>` : '';
  const qty = i.quantity ? `<span class="qty">${esc(i.quantity)}</span>` : '';
  const note = i.note ? `<div class="note">${esc(i.note)}</div>` : '';
  const opts = i.options || [];
  const bought = i.isChecked && i.boughtOption ? opts.find(o => o.code === i.boughtOption) : null;
  let thumb = i.hasPhoto ? `<img class="thumb" data-photo="${esc(i.id)}" alt="Photo">`
    : i.photoUrl ? `<img class="thumb product" src="${esc(i.photoUrl)}" alt="Photo" loading="lazy">` : '';
  let optLine = '';
  if (opts.length) {
    // "Any of these": a small stack of the options' photos, and a line saying how many and the best deal.
    const shown = bought ? [bought] : opts.slice(0, 3);
    if (!i.hasPhoto) thumb = `<span class="opt-stack" aria-label="Options">${shown.map(o => `<span class="opt-thumb" data-opt-img="${esc(o.code)}"></span>`).join('')}</span>`;
    optLine = bought
      ? `<div class="note opt-line">Bought: <bdi>${esc(bought.name)}</bdi></div>`
      : `<div class="note opt-line">Any of ${opts.length}${optionsBestDeal(opts)}</div>`;
  }
  return `<div class="row ${i.isChecked ? 'checked' : ''} ${opts.length ? 'has-opts' : ''}" data-id="${esc(i.id)}" data-key="${esc(keyFor(i.name))}">
    <span class="check">${i.isChecked ? '✓' : ''}</span>
    <div class="txt"><div class="name"><span class="name-text">${esc(i.name)}</span>${star}${qty}</div>${optLine}${note}</div>
    ${thumb}${priceHTML}
    <button class="more" aria-label="More options">⋯</button>
    <span class="handle" aria-label="Drag to reorder">≡</span>
  </div>`;
}


// ---------------------------------------------------------------------------
// Filter the list by store: what to buy there, with that store's prices
// ---------------------------------------------------------------------------

const NOT_PLANNED = '__none';
const filterKey = () => `storeFilter:${listRef?.id || ''}`;
function loadStoreFilter() { try { return localStorage.getItem(filterKey()) || ''; } catch { return ''; } }
function saveStoreFilter(v) { try { v ? localStorage.setItem(filterKey(), v) : localStorage.removeItem(filterKey()); } catch {} }

const storeLabels = () => (pricesData?.stores || []).map(s => s.label);

/** The store you planned to buy it at: from "Where will you buy it?" (the note), or for options the best deal among them. */
function plannedStore(item) {
  const labels = storeLabels();
  for (const line of (item.note || '').split('\n')) {
    const l = labels.find(x => line.startsWith(x + ' · '));
    if (l) return l;
  }
  if (item.options?.length) {
    const best = item.options.map(o => bestPriceFor(o.code)).filter(Boolean).sort((a, b) => a.each - b.each)[0];
    if (best) return best.store;
  }
  return '';
}

/** Price per item at one store (best deal there counts), and the cheapest across your stores. */
function priceAt(item, label) {
  if (item.weighed) {
    // Sold by weight: the total for the amount you picked, or the price per kg when there's no amount.
    const g = weighedGroups(pricesData).get(item.weighed.key);
    if (!g) return { here: null, anywhere: null };
    const rows = weighedRows(pricesData, expandGroup(g, [...weighedGroups(pricesData).values()].filter(o => o.words[0] === g.words[0])));
    const mult = item.weighed.kg || 1;
    const at = rows.find(r => r.label === label);
    const here = at ? { each: at.price * mult, deal: null, price: at.price * mult, perKg: !item.weighed.kg } : null;
    const anywhere = rows[0] ? { each: rows[0].price * mult, store: rows[0].label } : null;
    return { here, anywhere };
  }
  const codes = item.options?.length ? item.options.map(o => o.code) : item.barcode ? [item.barcode] : [];
  let here = null, anywhere = null;
  for (const code of codes) {
    const r = resultFromData(pricesData, code);
    if (!r) continue;
    for (const s of withBestPrices(r)) {
      if (s.each == null) continue;
      if (s.label === label && (!here || s.each < here.each)) here = { each: s.each, deal: s.deal, price: s.price };
      if (!anywhere || s.each < anywhere.each) anywhere = { each: s.each, store: s.label };
    }
  }
  return { here, anywhere };
}

/** "2", "2 packs", "x3" → 2 / 3; anything else counts as one. */
const qtyCount = q => { const m = /^\s*[x×]?\s*(\d{1,2})(?!\s*(?:ק"ג|קג|kg|g|ג|גרם|ml|מ"ל|l|ל|ליטר)\b)/i.exec(q || ''); return m ? Math.max(1, +m[1]) : 1; };

function renderStoreChips() {
  const box = $('#storeChips');
  if (!box) return;
  if (!pricesUrl()) { box.hidden = true; return; }
  if (!pricesData) {
    box.hidden = true;
    if (!optionPricesRequested) { optionPricesRequested = true; loadPrices().then(d => d && renderList()); }
    return;
  }
  const open = state.items.filter(i => !i.isChecked);
  const counts = new Map();
  for (const i of open) { const s = plannedStore(i) || NOT_PLANNED; counts.set(s, (counts.get(s) || 0) + 1); }
  const f = state.storeFilter;
  const chip = (value, label, n) => `<button class="store-chip ${f === value ? 'on' : ''}" data-filter="${esc(value)}">${esc(label)}${n ? ` <i>${n}</i>` : ''}</button>`;
  box.innerHTML = chip('', 'All', 0) + storeLabels().map(l => chip(l, l, counts.get(l) || 0)).join('') + chip(NOT_PLANNED, 'Not planned', counts.get(NOT_PLANNED) || 0);
  box.hidden = false;
}

function renderFilteredList() {
  const f = state.storeFilter;
  const items = sections().flatMap(s => s.items); // category order, bought last within each
  const planned = [], also = [], none = [], hidden = [];
  for (const i of items) {
    const p = plannedStore(i);
    if (f === NOT_PLANNED) { (p ? hidden : none).push({ i }); continue; }
    const { here, anywhere } = priceAt(i, f);
    if (p === f) planned.push({ i, here });
    else if (!p) none.push({ i, here });
    else if (here) also.push({ i, here, anywhere, p });
    else hidden.push({ i });
  }
  const priceBox = (here, ref) => {
    if (!here) return '';
    let small = '';
    if (here.deal) small = `<small class="down">on sale</small>`;
    if (ref && ref.each < here.each - 0.005) small = `<small class="up">+${money(here.each - ref.each)}${here.each !== here.price ? '' : ''}</small>`;
    return `<div class="f-price">${money(here.each)}${here.perKg ? '<small>per kg</small>' : ''}${small}</div>`;
  };
  const card = list => `<div class="card f-card">${list.map(x => rowHTML(x.i, x.price)).join('')}</div>`;
  let html = '';
  if (f === NOT_PLANNED) {
    html += none.length
      ? `<div class="f-sec"><span>No store chosen yet</span><span>${none.filter(x => !x.i.isChecked).length}</span></div>${card(none)}
         <div class="footnote">Items added without choosing where to buy (typed, or "No store note").</div>`
      : `<div class="f-empty">Every item has a store. 🎉</div>`;
  } else {
    planned.forEach(x => { x.price = priceBox(x.here); });
    also.forEach(x => { x.price = priceBox(x.here, x.anywhere); });
    none.forEach(x => { x.price = priceBox(x.here); });
    if (planned.length) html += `<div class="f-sec"><span>Planned for ${esc(f)}</span><span>${planned.filter(x => !x.i.isChecked).length}</span></div>${card(planned)}`;
    if (also.length) html += `<div class="f-sec"><span>Also sold at ${esc(f)}</span><span>${also.filter(x => !x.i.isChecked).length}</span></div>${card(also)}`;
    if (none.length) html += `<div class="f-sec"><span>No store yet</span><span>${none.filter(x => !x.i.isChecked).length}</span></div>${card(none)}`;
    if (!planned.length && !also.length && !none.length) html += `<div class="f-empty">Nothing to buy at ${esc(f)}.</div>`;
  }
  if (hidden.length) {
    const what = f === NOT_PLANNED ? 'with a store chosen' : `not sold at ${esc(f)} (or planned elsewhere)`;
    html += `<button class="f-hidden"><span>${hidden.length} item${hidden.length === 1 ? '' : 's'} ${what}</span><u>${state.showHiddenInFilter ? 'Hide' : 'Show'}</u></button>`;
    if (state.showHiddenInFilter) html += card(hidden);
  }
  // Estimated total for what you planned here (prices × quantity when it's a number).
  if (f !== NOT_PLANNED) {
    const open = planned.filter(x => !x.i.isChecked && x.here && !x.here.perKg);
    const total = open.reduce((sum, x) => sum + x.here.each * (x.i.weighed ? 1 : qtyCount(x.i.quantity)), 0);
    if (open.length) html += `<div class="f-total"><span>At ${esc(f)}: ${open.length} planned</span><b>≈ ${money(total)}</b></div>`;
  }
  document.body.classList.add('filtering');
  listEl.innerHTML = html;
  loadThumbs();
}

document.addEventListener('click', e => {
  const b = e.target.closest('#storeChips [data-filter]');
  if (!b) return;
  state.storeFilter = b.dataset.filter === state.storeFilter ? '' : b.dataset.filter;
  state.showHiddenInFilter = false;
  saveStoreFilter(state.storeFilter);
  if (!state.storeFilter) document.body.classList.remove('filtering');
  if (navigator.vibrate) navigator.vibrate(8);
  renderList();
  window.scrollTo({ top: 0 });
});


// ---------------------------------------------------------------------------
// Adding by voice: the 🎙️ button in the app, and "Hey Siri, Groceries" (a Shortcut that posts to Firestore)
// ---------------------------------------------------------------------------

function randomKey() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a);
  return [...a].map(b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
}
/** Where the Siri shortcut sends what you said (Firestore's REST address for this household's voice inbox). */
function voiceUrl() {
  return `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents/lists/${householdId}/voice?key=${firebaseConfig.apiKey}`;
}

/** "milk, bread and eggs" / "חלב, לחם וביצים" / "חלב לחם ביצים" → ["milk", "bread", "eggs"]. */
function splitSpoken(text) {
  let parts = String(text || '').replace(/[.!?]+$/, '')
    .split(/\s*(?:,|،|\n|;|\band\b|\bthen\b|\balso\b| וגם | ואז )\s*/i).map(trim).filter(Boolean);
  const isKnown = t => !!state.known[keyFor(t)] || state.items.some(i => keyFor(i.name) === keyFor(t));
  // Hebrew "and" is a ו glued to the next word: "לחם וביצים" → "לחם", "ביצים" (when that makes known items).
  parts = parts.flatMap(p => {
    if (isKnown(p)) return [p];
    const m = p.match(/^(.+?) ו(\S.*)$/);
    if (m && (isKnown(m[1]) || isKnown(m[2]))) return [m[1], m[2]];
    return [p];
  });
  // No commas ("חלב לחם ביצים"): split into things you've bought before, if every word belongs to one.
  return parts.flatMap(p => {
    if (isKnown(p)) return [p];
    const words = p.split(/\s+/);
    if (words.length < 2) return [p];
    const out = [];
    for (let i = 0; i < words.length;) {
      let j = words.length;
      for (; j > i; j--) if (isKnown(words.slice(i, j).join(' '))) break;
      if (j === i) return [p]; // a word that isn't a known item: keep the phrase as one item
      out.push(words.slice(i, j).join(' '));
      i = j;
    }
    return out;
  }).map(t => t.replace(/^(?:buy|add|קנה|תקנה|תוסיף|להוסיף|לקנות)\s+/i, '')).filter(Boolean);
}

/** Adds what was said. Returns the names added (things already on the list are skipped). */
function addSpoken(text) {
  const added = [];
  for (const raw of splitSpoken(text)) {
    const known = state.known[keyFor(raw)];
    const name = known?.name || raw;
    if (isOnList(name)) continue;
    const cat = knownCategory(name) || state.newCategory;
    const item = addItem(name, cat);
    if (item) added.push(name);
  }
  return added;
}

const voiceSeen = new Set();
/** Items said to Siri: each request is removed from the inbox first, so two open phones don't both add it. */
async function processVoiceInbox(docs) {
  if (!state.ready || !state.knownLoaded) { setTimeout(() => processVoiceInbox(docs), 1200); return; }
  const added = [];
  for (const d of docs) {
    if (voiceSeen.has(d.id)) continue;
    voiceSeen.add(d.id);
    const text = String(d.data()?.text || '').slice(0, 300);
    try { await deleteDoc(doc(listRef, 'voice', d.id)); } catch { continue; }
    added.push(...addSpoken(text));
  }
  if (added.length) { showNotice(`🎙️ Added from Siri: ${added.join(', ')}`); setTimeout(hideNotice, 3500); }
}

/** The 🎙️ button: listen, show what was heard, add it. Falls back to the keyboard's dictation mic. */
function openListening() {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Rec) return dictateWithKeyboard();
  let lang = (() => { try { return localStorage.getItem('voiceLang') || 'he-IL'; } catch { return 'he-IL'; } })();
  let rec = null, heard = '', final = '', state2 = 'listening';
  const btn = $('#micBtn');
  const start = () => {
    try { rec?.abort(); } catch {}
    rec = new Rec();
    rec.lang = lang; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
    rec.onresult = e => {
      heard = [...e.results].map(r => r[0].transcript).join(' ');
      if ([...e.results].every(r => r.isFinal)) final = heard;
      sheet.refresh();
    };
    rec.onerror = e => { state2 = e.error === 'no-speech' ? 'nothing' : e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'blocked' : 'error'; sheet.refresh(); };
    rec.onend = () => {
      btn.classList.remove('listening');
      const text = trim(final || heard);
      if (state2 === 'listening' && text) {
        const added = addSpoken(text);
        sheet.close();
        showNotice(added.length ? `Added: ${added.join(', ')}` : `${text} is already on the list.`);
        setTimeout(hideNotice, 2600);
      } else if (state2 === 'listening') { state2 = 'nothing'; sheet.refresh(); }
    };
    state2 = 'listening'; heard = ''; final = '';
    btn.classList.add('listening');
    try { rec.start(); } catch { state2 = 'error'; }
  };
  const sheet = openSheet({
    title: 'Say what to add',
    left: { label: 'Cancel', action: s => { try { rec?.abort(); } catch {} btn.classList.remove('listening'); s.close(); } },
    render(body, sh) {
      const msg = { listening: heard ? '' : 'Listening… say for example “חלב” or “milk and bread”',
        nothing: 'Didn\'t catch that. Tap the mic to try again.',
        blocked: 'The microphone isn\'t allowed. Allow it in iPhone Settings → Safari (or this app) → Microphone, or use the keyboard\'s mic.',
        error: 'Voice isn\'t available right now. Use the keyboard\'s mic instead.' }[state2];
      body.innerHTML = `
        <div class="listen-card">
          <button class="big-mic" id="lMic" aria-label="Listen again">🎙️</button>
          <div class="heard">${esc(heard)}</div>
          <div class="footnote" style="text-align:center">${esc(msg)}</div>
          <div class="lang-toggle">
            <button class="chip amt ${lang === 'he-IL' ? 'on' : ''}" data-lang="he-IL">עברית</button>
            <button class="chip amt ${lang === 'en-US' ? 'on' : ''}" data-lang="en-US">English</button>
          </div>
        </div>
        <div class="form" style="margin-top:14px"><button class="action" id="lKeys"><span class="ico">⌨️</span>Type or use the keyboard's mic</button></div>`;
      $('#lMic', body).onclick = start;
      body.querySelectorAll('[data-lang]').forEach(b => b.onclick = () => {
        lang = b.dataset.lang; try { localStorage.setItem('voiceLang', lang); } catch {}
        start(); sh.refresh();
      });
      $('#lKeys', body).onclick = () => { try { rec?.abort(); } catch {} btn.classList.remove('listening'); sh.close(); dictateWithKeyboard(); };
    }
  });
  start();
}

/** No voice in this browser: open the add row in the newest category, so the keyboard's 🎙️ can be used. */
function dictateWithKeyboard() {
  state.storeFilter = '';
  saveStoreFilter('');
  startAdding(state.newCategory || categories()[0]);
}

/** Step by step: making "Hey Siri, Groceries" in Apple's Shortcuts app. */
function openSiriSetup() {
  const h = state.household || {};
  openSheet({
    title: 'Hey Siri, Groceries',
    full: true,
    left: { label: 'Close' },
    render(body) {
      body.innerHTML = `
        <div class="hint">One-time setup in the Shortcuts app (about 3 minutes). Keep this screen open – you'll copy two things from it.</div>
        <div class="form">
          <div class="copy-field"><span class="k">1. Add link</span><code id="sUrl">${esc(voiceUrl())}</code><button data-copy="sUrl">Copy</button></div>
          <div class="copy-field"><span class="k">2. Key</span><code id="sKey">${esc(h.voiceKey || '')}</code><button data-copy="sKey">Copy</button></div>
        </div>
        <div class="group-title">In the Shortcuts app</div>
        <ol class="steps">
          <li>Open <b>Shortcuts</b> → tap <b>＋</b>. Name it <b>Groceries</b> (that's what you'll say to Siri).</li>
          <li>Add the action <b>Dictate Text</b>. Tap its arrow: set <b>Language</b> to Hebrew (or English) and <b>Stop Listening</b> to After Pause.</li>
          <li>Add the action <b>Get Contents of URL</b>. In the URL box, paste the <b>Add link</b> (1).</li>
          <li>Tap its arrow: set <b>Method</b> to <b>POST</b>.</li>
          <li><b>Headers</b> → Add new header: <b>Referer</b> = <code>https://irisy1190.github.io/</code></li>
          <li><b>Request Body</b> → JSON. Add new field → <b>Dictionary</b>, named <b>fields</b>. Inside it:
            <br>• add a <b>Dictionary</b> named <b>text</b>, and inside it a <b>Text</b> named <b>stringValue</b> whose value is the magic variable <b>Dictated Text</b>;
            <br>• add a <b>Dictionary</b> named <b>key</b>, and inside it a <b>Text</b> named <b>stringValue</b> whose value is the <b>Key</b> (2).</li>
          <li>Optional: add <b>Show Notification</b> with the text “Added: Dictated Text”.</li>
          <li>Tap <b>Done</b>. Say <b>“Hey Siri, Groceries”</b>, then <b>“חלב”</b>. It's on the list – on both phones.</li>
        </ol>
        <div class="footnote">Say several at once: “milk, bread and eggs” or “חלב, לחם וביצים”. Things you've bought before go to their usual category. You can also put the shortcut on the Action button, on Back Tap (Settings → Accessibility → Touch → Back Tap), or on the home screen.</div>`;
      body.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
        try { await navigator.clipboard.writeText($('#' + b.dataset.copy, body).textContent); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); } catch {}
      });
    }
  });
}

// ---------- Drag to reorder: the ≡ handle, or a long press on the item ----------

let drag = null;
let press = null; // a long press waiting to become a drag: { timer, x, y, row, pointerId }
const LONG_PRESS_MS = 450;

listEl.addEventListener('pointerdown', e => {
  if (state.storeFilter) return; // the filtered view isn't in category order, so no dragging there
  const handle = e.target.closest('.handle');
  if (handle) {
    e.preventDefault();
    startDrag(handle.closest('.row'), e.pointerId, e.clientY, handle);
    return;
  }
  // Long press anywhere on an item (not its ⋯ button or photo) picks it up.
  const row = e.target.closest('.row');
  if (!row || e.target.closest('.more, .thumb, .opt-stack, .inline-name') || e.button > 0) return;
  cancelPress();
  press = { x: e.clientX, y: e.clientY, row, pointerId: e.pointerId };
  press.timer = setTimeout(() => {
    const p = press;
    press = null;
    if (!p || !p.row.isConnected) return;
    if (navigator.vibrate) navigator.vibrate(25);
    startDrag(p.row, p.pointerId, p.lastY ?? p.y, p.row);
  }, LONG_PRESS_MS);
});

function cancelPress() {
  if (press) clearTimeout(press.timer);
  press = null;
}

// While dragging, stop the page from scrolling under your finger (iPhone needs this on touchmove).
listEl.addEventListener('touchmove', e => { if (drag) e.preventDefault(); }, { passive: false });
listEl.addEventListener('contextmenu', e => { if (drag || press) e.preventDefault(); });

function startDrag(row, pointerId, clientY, captureEl) {
  const card = row.parentElement;
  const rows = [...card.querySelectorAll('.row')];
  const rects = rows.map(r => {
    const b = r.getBoundingClientRect();
    return { top: b.top + window.scrollY, height: b.height };
  });
  // Every other category on screen, so you can drop the item into it.
  const pageRect = el => { const b = el.getBoundingClientRect(); return { top: b.top + window.scrollY, bottom: b.bottom + window.scrollY, left: b.left, width: b.width }; };
  const others = [...listEl.querySelectorAll('.card')].filter(c => c !== card).map(c => ({
    cat: c.dataset.cat, el: c, rect: pageRect(c),
    rows: [...c.querySelectorAll('.row')].map(r => ({ key: r.dataset.key, ...pageRect(r) }))
  }));
  // Each other category's title catches the finger from halfway to the one above to halfway to the one below,
  // so moving over a column of empty categories always lands on exactly one of them (no dead gaps).
  const sections = [...listEl.querySelectorAll('section.cat')];
  const heads = sections.map((sec, i) => {
    const h = sec.querySelector('.cat-head');
    if (!h || h.dataset.cat === card.dataset.cat) return null;
    const r = pageRect(sec);
    const prev = sections[i - 1] ? pageRect(sections[i - 1]).bottom : r.top - 16;
    const next = sections[i + 1] ? pageRect(sections[i + 1]).top : r.bottom + 40;
    return { cat: h.dataset.cat, el: h, rect: pageRect(h), zone: { top: (prev + r.top) / 2, bottom: (r.bottom + next) / 2 } };
  }).filter(Boolean);
  drag = {
    row, card, rows, rects, others, heads,
    home: pageRect(card),
    index: rows.indexOf(row),
    target: rows.indexOf(row),
    cross: null, // { cat, index, el } when hovering another category
    startY: clientY + window.scrollY,
    lastClientY: clientY
  };
  row.classList.add('dragging');
  try { captureEl.setPointerCapture(pointerId); } catch {}
  drag.scrollTimer = setInterval(autoScroll, 16);
}

let dropLine = null;
function showDropLine(left, width, pageY) {
  if (!dropLine) {
    dropLine = document.createElement('div');
    dropLine.className = 'drop-line';
    document.body.append(dropLine);
  }
  Object.assign(dropLine.style, { left: `${left + 10}px`, width: `${width - 20}px`, top: `${pageY - 1.5}px` });
}
function clearCross() {
  if (drag?.cross) drag.cross.el.classList.remove('drop-target');
  if (drag) { drag.cross = null; delete drag.row.dataset.dest; }
  dropLine?.remove();
  dropLine = null;
}

/** Is the finger over another category? Then that's where the item goes. */
function crossTarget(pageY) {
  const { home, others, heads } = drag;
  if (pageY >= home.top - 12 && pageY <= home.bottom + 12) return null;
  for (const o of others) {
    if (pageY < o.rect.top - 12 || pageY > o.rect.bottom + 12) continue;
    let index = 0;
    o.rows.forEach(r => { if ((r.top + r.bottom) / 2 < pageY) index++; });
    const lineY = index === 0 ? o.rect.top : index >= o.rows.length ? o.rect.bottom : o.rows[index].top;
    return { cat: o.cat, index, el: o.el, line: [o.rect.left, o.rect.width, lineY] };
  }
  for (const h of heads) {
    if (pageY >= h.zone.top && pageY <= h.zone.bottom) {
      const o = others.find(x => x.cat === h.cat);
      return { cat: h.cat, index: o ? o.rows.length : 0, el: h.el, line: null, below: h.rect.bottom };
    }
  }
  return null;
}

function moveDrag(clientY) {
  if (!drag) return;
  drag.lastClientY = clientY;
  const { rows, rects, index } = drag;
  const dy = clientY + window.scrollY - drag.startY;
  drag.row.style.transform = `translateY(${dy}px)`;

  const cross = crossTarget(clientY + window.scrollY);
  if (cross) {
    // Over another category: close the gap at home and mark where it will land.
    if (!drag.cross || drag.cross.el !== cross.el) {
      clearCross();
      cross.el.classList.add('drop-target');
      // Say on the item itself where it's going.
      drag.row.dataset.dest = '→ ' + catName(cross.cat);
      if (navigator.vibrate) navigator.vibrate(8);
    }
    drag.cross = cross;
    if (cross.line) showDropLine(...cross.line); else { dropLine?.remove(); dropLine = null; }
    // Over a category's title (an empty or closed one): the item snaps just under that title,
    // so your finger and the item don't hide which category you're on.
    if (cross.below != null) drag.row.style.transform = `translateY(${cross.below + 6 - drag.rects[index].top}px)`;
    rows.forEach((r, i) => { if (i !== index) r.style.transform = ''; });
    drag.target = index;
    return;
  }
  if (drag.cross) clearCross();
  const center = rects[index].top + rects[index].height / 2 + dy;
  let target = 0;
  rects.forEach((r, i) => { if (i !== index && r.top + r.height / 2 < center) target++; });
  drag.target = target;
  const h = rects[index].height;
  rows.forEach((r, i) => {
    if (i === index) return;
    let shift = 0;
    if (i > index && i <= target) shift = -h;
    if (i < index && i >= target) shift = h;
    r.style.transform = shift ? `translateY(${shift}px)` : '';
  });
}

function autoScroll() {
  if (!drag) return;
  const y = drag.lastClientY;
  const bottomLimit = window.innerHeight - 30;
  let step = 0;
  if (y < 140) step = -10;
  else if (y > bottomLimit) step = 10;
  if (step) {
    window.scrollBy(0, step);
    moveDrag(y);
  }
}

listEl.addEventListener('pointermove', e => {
  if (press && e.pointerId === press.pointerId) {
    // Moved before the long press finished: it's a scroll or a swipe, not a pick-up.
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) cancelPress();
    else press.lastY = e.clientY;
  }
  if (!drag) return;
  e.preventDefault();
  moveDrag(e.clientY);
});

function endDrag() {
  if (!drag) return;
  clearInterval(drag.scrollTimer);
  const { rows, index, target, card, cross } = drag;
  clearCross();
  rows.forEach(r => { r.style.transform = ''; });
  drag.row.classList.remove('dragging');
  if (cross) {
    // Dropped on another category: move it there, at the spot where it was let go.
    const item = state.items.find(i => i.id === drag.row.dataset.id);
    const other = drag.others.find(o => o.cat === cross.cat);
    const keys = (other ? other.rows.map(r => r.key) : []).filter(k => k !== drag.row.dataset.key);
    keys.splice(Math.min(cross.index, keys.length), 0, drag.row.dataset.key);
    drag = null;
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 50);
    if (item) {
      saveItemOrder(cross.cat, keys);
      moveItem(item, cross.cat);
      if (navigator.vibrate) navigator.vibrate(15);
    }
    return;
  }
  const ordered = rows.filter((_, i) => i !== index);
  ordered.splice(target, 0, rows[index]);
  drag = null;
  justDragged = true;
  setTimeout(() => { justDragged = false; }, 50);
  if (target !== index) {
    ordered.forEach(r => card.append(r));
    saveItemOrder(card.dataset.cat, ordered.map(r => r.dataset.key));
  }
}
let justDragged = false;
listEl.addEventListener('pointerup', () => { cancelPress(); endDrag(); });
listEl.addEventListener('pointercancel', () => { cancelPress(); endDrag(); });

listEl.addEventListener('click', e => {
  if (e.target.closest('.handle') || justDragged) return; // the handle is only for dragging
  if (e.target.closest('.add-row, .add-sugg')) return;
  if (e.target.closest('.f-hidden')) { state.showHiddenInFilter = !state.showHiddenInFilter; renderList(); return; }
  const plus = e.target.closest('.cat-add');
  if (plus) return startAdding(plus.closest('.cat-head').dataset.cat);
  const head = e.target.closest('.cat-head');
  if (head && head.closest('.empty-cat')) return startAdding(head.dataset.cat);
  if (head) {
    const cat = head.dataset.cat;
    state.collapsed.has(cat) ? state.collapsed.delete(cat) : state.collapsed.add(cat);
    saveCollapsed();
    renderList();
    return;
  }
  const row = e.target.closest('.row');
  if (!row) return;
  const item = state.items.find(i => i.id === row.dataset.id);
  if (!item) return;
  if (e.target.closest('.more')) return openItemActions(item);
  if (e.target.closest('.thumb')) {
    const src = e.target.closest('.thumb').src;
    if (src) return openViewer(src);
  }
  if (e.target.closest('.inline-name')) return;
  if (item.options?.length && !item.isChecked && e.target.closest('.check, .txt, .opt-stack')) return openOptionsSheet(item);
  if (e.target.closest('.check')) return toggleItem(item);
  if (item.options?.length && e.target.closest('.txt, .opt-stack')) return openOptionsSheet(item);
  if (e.target.closest('.txt')) return startRename(row, item);
});

/** Tap an item's name to change it right there (quantity, note and photo stay in ⋯ → Edit). */
function startRename(row, item) {
  const span = row.querySelector('.name-text');
  if (!span || row.querySelector('.inline-name')) return;
  const inp = document.createElement('input');
  inp.className = 'inline-name';
  inp.value = item.name;
  inp.dir = 'auto';
  inp.setAttribute('enterkeyhint', 'done');
  inp.setAttribute('autocomplete', 'off');
  span.replaceWith(inp);
  inp.focus();
  const end = inp.value.length;
  try { inp.setSelectionRange(end, end); } catch {}
  let done = false;
  const finish = save => {
    if (done) return;
    done = true;
    const name = trim(inp.value);
    const current = state.items.find(i => i.id === item.id);
    if (save && name && current && name !== current.name) {
      updateItem({ ...current, name });
      register({ type: 'edited', item: current, newName: name });
    }
    renderList();
  };
  inp.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
    if (e.key === 'Escape') { finish(false); }
  });
  inp.addEventListener('blur', () => finish(true));
}

// ---------------------------------------------------------------------------
// Adding items: tap + on a category, type in the new row that opens there
// ---------------------------------------------------------------------------

const addInput = () => listEl.querySelector('.add-input');

/** The + on a category (or tapping an empty category): open a new row in it, keyboard up. */
function startAdding(category) {
  if (state.adding && state.adding !== category) commitAdd();
  state.adding = category;
  state.newCategory = category;
  state.collapsed.delete(category);
  saveCollapsed();
  document.body.classList.add('adding');
  renderList();
  const inp = addInput();
  if (inp) inp.focus();
  renderAddSuggestions();
  renderBottom();
  // The keyboard takes a moment to open: adjust once, after it has settled.
  settleThenShow(700);
}

let settleTimer = null;
/** Wait until the screen stops changing size (the keyboard opening), then position the row once. */
function settleThenShow(fallbackMs = 250) {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(keepAddRowVisible, fallbackMs);
}

/** Only if the typing row (with its suggestions) is hidden: scroll it to about a third of the space above the keyboard. */
function keepAddRowVisible() {
  const row = listEl.querySelector('.add-row');
  if (!row || !state.adding) return;
  const vv = window.visualViewport;
  const headerBottom = $('header')?.getBoundingClientRect().bottom || 0;
  const viewTop = Math.max(vv ? vv.offsetTop : 0, headerBottom);       // below the sticky title
  const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight; // above the keyboard
  const sugg = row.nextElementSibling?.matches('.add-sugg') && row.nextElementSibling.childElementCount ? row.nextElementSibling : null;
  const top = row.getBoundingClientRect().top;
  const bottom = (sugg || row).getBoundingClientRect().bottom;
  // Too close to the keyboard (or under the title) counts as hidden: give it room to breathe.
  const hidden = bottom > viewBottom - 70 || top < viewTop + 8;
  if (!hidden) return; // already visible: don't move anything
  const target = viewTop + (viewBottom - viewTop) * 0.33;
  window.scrollBy(0, top - target);
}
// Each size change restarts the wait, so the row moves once the keyboard is fully open.
window.visualViewport?.addEventListener('resize', () => { if (state.adding) settleThenShow(180); });

/** Add what's typed (if anything) to the open category. */
function commitAdd(text) {
  const inp = addInput();
  const name = trim(text ?? inp?.value ?? '');
  if (inp) inp.value = '';
  if (name && state.adding) addItem(name, state.adding);
  renderAddSuggestions();
}

function stopAdding() {
  if (!state.adding) return;
  commitAdd();
  state.adding = null;
  document.body.classList.remove('adding');
  renderList();
  renderBottom();
}

function renderAddSuggestions() {
  const box = listEl.querySelector('.add-sugg');
  const inp = addInput();
  if (!box || !inp) return;
  const typed = !!trim(inp.value);
  const list = typed ? suggestions(inp.value, state.adding) : favoritesToAdd(state.adding);
  box.innerHTML = list.map(k =>
    `<button class="chip sugg" data-known="${esc(k.id)}" style="border-color:color-mix(in srgb, ${catColor(k.category)} 40%, transparent)">
      ${emoji(catIconName(k.category))} ${esc(k.name)}${k.isFavorite ? ' <span class="star">★</span>' : ''}
    </button>`).join('');
}

/** The Undo and Clear bought buttons under the title. */
function renderBottom() {
  const stack = state.undoStack;
  const a = stack.at(-1);
  $('#undoBtn').disabled = !a;
  $('#undoWhat').textContent = a ? actionMessage(a) + (stack.length > 1 ? ` · ${stack.length - 1} more` : '') : '';
  const checked = state.items.filter(i => i.isChecked).length;
  $('#clearBtn').disabled = !checked;
  $('#clearLabel').textContent = checked ? `Clear ${checked} bought` : 'Clear bought';
}

// Typing in the new row
listEl.addEventListener('input', e => { if (e.target.matches('.add-input')) renderAddSuggestions(); }); // no scrolling while you type
listEl.addEventListener('keydown', e => {
  if (!e.target.matches('.add-input') || e.key !== 'Enter') return;
  e.preventDefault();
  commitAdd(); // stays open for the next item
});
listEl.addEventListener('focusout', e => {
  if (!e.target.matches('.add-input')) return;
  setTimeout(() => {
    // Still inside the new row (e.g. tapped a suggestion)? Keep going.
    if (listEl.querySelector('.add-row')?.contains(document.activeElement)) return;
    if (state.scanningFor) return;
    stopAdding();
  }, 150);
});
// Tapping a suggestion or the scan button shouldn't close the keyboard first.
listEl.addEventListener('pointerdown', e => {
  if (e.target.closest('.add-sugg [data-known], .add-scan')) e.preventDefault();
});
listEl.addEventListener('click', e => {
  const chip = e.target.closest('.add-sugg [data-known]');
  if (chip) {
    const k = state.known[chip.dataset.known];
    if (k && state.adding) commitAdd(k.name);
    addInput()?.focus();
    return;
  }
  if (e.target.closest('.add-scan')) {
    const cat = state.adding;
    commitAdd();
    state.scanningFor = cat;
    state.adding = null;
    document.body.classList.remove('adding');
    renderList();
    renderBottom();
    state.scanningFor = null;
    scanToAdd(cat);
  }
}, true);

// Long-press a suggestion to forget it (e.g. a typo).
let pressTimer = null;
listEl.addEventListener('touchstart', e => {
  const chip = e.target.closest('.add-sugg [data-known]');
  if (!chip) return;
  pressTimer = setTimeout(() => {
    const k = state.known[chip.dataset.known];
    if (k && confirm(`Forget the suggestion "${k.name}"?`)) forget(k);
  }, 600);
}, { passive: true });
for (const ev of ['touchend', 'touchmove', 'touchcancel']) {
  listEl.addEventListener(ev, () => clearTimeout(pressTimer), { passive: true });
}

$('#undoBtn').addEventListener('click', undo);
$('#clearBtn').addEventListener('click', clearChecked);

$('#catsBtn').addEventListener('click', openCategories);
$('#histBtn').addEventListener('click', openHistory);
$('#menuBtn').addEventListener('click', openMenu);
$('#priceBtn').addEventListener('click', openPriceCheck);
$('#searchBtn').addEventListener('click', openProductSearch);
$('#micBtn').addEventListener('click', () => openListening());

// ---------------------------------------------------------------------------
// Sheets
// ---------------------------------------------------------------------------

let openSheets = [];

function openSheet({ title, left, right, full, render, onClose }) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="sheet ${full ? 'full' : ''}">
    <div class="sheet-head">
      <button class="link left">${esc(left?.label ?? '')}</button>
      <h2>${esc(title)}</h2>
      <button class="link strong right">${esc(right?.label ?? '')}</button>
    </div>
    <div class="sheet-body"></div>
  </div>`;
  const body = $('.sheet-body', overlay);
  const sheet = {
    overlay, body,
    close() {
      overlay.remove();
      openSheets = openSheets.filter(s => s !== sheet);
      if (onClose) onClose();
    },
    refresh() { if (render) render(body, sheet); },
    setRightEnabled(on) { $('.right', overlay).disabled = !on; }
  };
  $('.left', overlay).addEventListener('click', () => (left?.action ? left.action(sheet) : sheet.close()));
  $('.right', overlay).addEventListener('click', () => right?.action?.(sheet));
  overlay.addEventListener('click', e => { if (e.target === overlay) sheet.close(); });
  document.body.append(overlay);
  openSheets.push(sheet);
  sheet.refresh();
  return sheet;
}

/** Sheets that show live data re-draw when the data changes. */
function refreshOpenSheet() {
  openSheets.forEach(s => s.live && s.refresh());
}

// ---------- Item actions (the ⋯ on each row) ----------

function openItemActions(item) {
  const fav = isFavorite(item.name);
  // Price alerts: an item with a barcode (or "any of these" options) can be watched for good from here.
  const codes = item.weighed ? [] : item.options?.length ? item.options.map(o => o.code).filter(Boolean) : item.barcode ? [item.barcode] : [];
  const watching = codes.length > 0 && codes.every(c => state.lookups?.[c]?.watch === true);
  openSheet({
    title: item.name,
    left: { label: 'Cancel' },
    render(body, sheet) {
      body.innerHTML = `<div class="form">
        <button class="action" data-a="edit"><span class="ico">✏️</span>Edit</button>
        ${pricesUrl() ? `<button class="action" data-a="prices"><span class="ico">₪</span>Show all prices</button>` : ''}
        ${codes.length && pricesUrl() ? `<button class="action" data-a="watch"><span class="ico">${watching ? '🔕' : '🔔'}</span>${watching ? 'Stop watching for deals' : codes.length > 1 ? `Watch all ${codes.length} options for deals` : 'Watch for deals'}</button>` : ''}
        <button class="action" data-a="fav"><span class="ico">${fav ? '☆' : '⭐'}</span>${fav ? 'Remove from favorites' : 'Add to favorites'}</button>
        <button class="action danger" data-a="delete"><span class="ico">🗑️</span>Delete</button>
      </div>`;
      body.onclick = e => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        if (!a) return;
        sheet.close();
        if (a === 'fav') toggleFavorite(item);
        if (a === 'edit') openEditor(item);
        if (a === 'prices') openItemPrices(item);
        if (a === 'watch') {
          const names = Object.fromEntries((item.options || []).map(o => [o.code, o.name]));
          codes.forEach(c => setWatch(c, names[c] || (codes.length === 1 ? item.name : ''), !watching));
          showNotice(watching ? `🔕 Stopped watching ${item.name}` : `🔔 Watching ${item.name} for deals – it stays watched after you buy it`);
          setTimeout(hideNotice, 3500);
        }
        if (a === 'delete') deleteItem(item);
      };
    }
  });
}


/** ⋯ → Show all prices: every store's price for an item on the list, to see if another store is worth the trip. */
function openItemPrices(item) {
  const linesByStore = new Map(); // store → the note line for buying it there
  const sheet = openSheet({
    title: item.name,
    left: { label: 'Close' },
    render(body) {
      const it = state.items.find(i => i.id === item.id) || item;
      if (!pricesData) { body.innerHTML = `<div class="loading" style="padding:30px">Loading prices…</div>`; return; }
      const planned = plannedStore(it);
      const n = it.weighed ? 1 : qtyCount(it.quantity);
      let html = '';
      // One line per store: the best way to buy it there, and how much more than the cheapest.
      const storeRows = list => {
        list.forEach(r => linesByStore.set(r.label, r.line));
        const best = list[0]?.each;
        return `<div class="form prices">${list.map(r => {
          const isBest = r.each <= best + 0.005 && list.length > 1;
          const diff = r.each > best + 0.005 ? `<span class="diff">+${money(r.each - best)}${r.unit}</span>` : `<span class="diff">${r.unit.replace(/^ /, '')}</span>`;
          const on = r.label === planned;
          return `<button class="price-row pick ${isBest ? 'best' : ''} ${on ? 'picked' : ''}" data-store="${esc(r.label)}">
            <span class="radio ${on ? 'on' : ''}"></span>
            <div class="main"><div class="store">${esc(r.label)}${isBest ? ` <span class="best-tag">${list.filter(x => x.each <= best + 0.005).length > 1 ? 'Same price' : 'Cheapest'}</span>` : ''}${r.label === planned ? ' <span class="plan-tag">planned</span>' : ''}</div>
              ${r.sub ? `<div class="sub name-text">${r.sub}</div>` : ''}${r.extra ? `<div class="sub">${r.extra}</div>` : ''}${r.deal ? `<div class="sale">🏷️ ${r.deal}</div>` : ''}</div>
            <div class="amount">${money(r.each)}${diff}</div></button>`;
        }).join('')}</div>`;
      };
      const totals = list => n > 1 && list.length > 1
        ? `<div class="footnote est">For ${n}: ${list.map(r => `${esc(r.label)} ${money(r.each * n)}`).join(' · ')}${(list.at(-1).each - list[0].each) * n >= 0.005 ? ` – up to ${money((list.at(-1).each - list[0].each) * n)} more` : ' – the same'}.</div>` : '';
      if (it.weighed) {
        const g = weighedGroups(pricesData).get(it.weighed.key);
        const rows = g ? weighedRows(pricesData, expandGroup(g, [...weighedGroups(pricesData).values()].filter(o => o.words[0] === g.words[0]))) : [];
        const kg = it.weighed.kg;
        const list = rows.map(r => ({ label: r.label, each: kg ? r.price * kg : r.price, unit: kg ? '' : ' per kg', sub: `<bdi>${esc(r.name)}</bdi>${r.similar ? ' · similar' : ''}`, extra: kg ? `${money(r.price)} per kg` : '',
          line: `${r.label} · ${money(r.price)}/kg${kg ? ` (≈ ${money(r.price * kg)})` : ''}` }));
        html = list.length ? `<div class="hint">Sold by weight${kg ? ` · for about ${kgLabel(Math.round(kg * 10) / 10)}` : ' · price per kg'}</div>${storeRows(list)}` : '';
      } else if (it.options?.length) {
        // Per store: the cheapest of your options there.
        const byStore = new Map();
        for (const o of it.options) {
          const r = resultFromData(pricesData, o.code);
          if (!r) continue;
          for (const s of withBestPrices(r)) {
            if (s.each == null) continue;
            const cur = byStore.get(s.label);
            if (!cur || s.each < cur.each) byStore.set(s.label, { label: s.label, each: s.each, unit: s.deal ? ' each' : '', sub: esc(o.name), deal: s.deal ? esc(promoLabel(s.deal)) : '',
              line: s.deal ? `${s.label} · ${s.deal.text} (${money(s.each)} each)` : `${s.label} · ${money(s.price)}` });
          }
        }
        const list = [...byStore.values()].sort((a, b) => a.each - b.each);
        html = list.length ? `<div class="hint">The cheapest of your ${it.options.length} options at each store</div>${storeRows(list)}${totals(list)}` : '';
      } else if (it.barcode) {
        const r = resultFromData(pricesData, it.barcode);
        if (r) {
          const list = withBestPrices(r).filter(s => s.each != null).sort((a, b) => a.each - b.each)
            .map(s => {
              const o = buyOptions(r).find(x => x.store === s.label && x.ok);
              return { label: s.label, each: s.each, unit: s.deal ? ' each on sale' : '', sub: s.deal ? `Shelf price ${money(s.price)}` : '', deal: s.deal ? esc(promoLabel(s.deal)) : '',
                line: o ? optionNote(o) : `${s.label} · ${money(s.price)}` };
            });
          const notSold = r.stores.filter(s => s.price == null).map(s => s.label);
          html = `${storeRows(list)}${totals(list)}${notSold.length ? `<div class="footnote">Not sold at ${esc(notSold.join(', '))}.</div>` : ''}`;
        }
      }
      const watch = it.barcode && !it.options?.length && !it.weighed ? `${watchRowHTML(it.barcode)}${historyBarsHTML(it.barcode)}` : '';
      body.innerHTML = html
        ? `${watch}<div class="hint">Tap a store to buy it there – the note on the item changes.</div>${html}<div class="footnote">${esc(pricesAge())}</div>`
        : `<div class="empty" style="padding:26px 10px"><div class="big">🔍</div><h3>No prices for this item</h3>${it.barcode || it.options?.length || it.weighed
            ? 'It isn\'t in your stores\' price files today.'
            : 'It has no barcode yet. Scan it in ⋯ → Edit, or add it from 🔍 search, and its prices will show here.'}</div>`;
      if (watch) bindWatchRow(body, it.barcode, it.name, () => sheet.refresh());
      body.querySelectorAll('[data-store]').forEach(b => b.onclick = () => {
        const line = linesByStore.get(b.dataset.store);
        if (!line || b.dataset.store === planned) return;
        updateItem({ ...it, note: withPlannedLine(it.note, line) });
        register({ type: 'noted', item: it });
        if (navigator.vibrate) navigator.vibrate(8);
      });
    }
  });
  sheet.live = true;
  // Always use the newest price file: re-check it if what's on the phone is more than 20 minutes old.
  loadPrices({ maxAge: 20 * 60 * 1000 }).then(() => sheet.refresh());
  if (item.barcode && !item.options?.length && !item.weighed) {
    countLookup(item.barcode, item.name);
    loadAlertHistory().then(() => sheet.refresh());
  }
}

/** Replaces the item's "Store · price" line (or adds one at the top), keeping the rest of the note. */
function withPlannedLine(note, line) {
  const labels = storeLabels();
  const lines = (note || '').split('\n');
  const i = lines.findIndex(l => labels.some(x => l.startsWith(x + ' · ')));
  if (i >= 0) lines[i] = line; else lines.unshift(line);
  return lines.filter((l, n) => l || n === 0).join('\n').trim();
}

/** "Prices from today, 10:18" – when the price file was made. */
function pricesAge() {
  const t = pricesData?.updated ? new Date(pricesData.updated) : null;
  if (!t || isNaN(t)) return "Today's shelf prices and sales from your stores' price files.";
  const today = new Date().toDateString() === t.toDateString();
  const time = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `Prices from ${today ? 'today' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time} – the newest your stores published.`;
}

function openMoveTo(item) {
  openSheet({
    title: `Move ${item.name}`,
    left: { label: 'Cancel' },
    render(body, sheet) {
      body.innerHTML = `<div class="form">${categories().filter(c => c !== item.category).map(c =>
        `<button class="action" data-cat="${esc(c)}" style="color:var(--text)">${badge(c)}${esc(catName(c))}</button>`).join('')}</div>`;
      body.onclick = e => {
        const c = e.target.closest('[data-cat]')?.dataset.cat;
        if (!c) return;
        moveItem(item, c);
        sheet.close();
      };
    }
  });
}

// ---------- Add / edit item ----------

function openEditor(existing, defaultName = '', defaultCategory = FALLBACK, extra = {}) {
  const draft = {
    name: existing?.name ?? defaultName,
    category: existing?.category ?? defaultCategory,
    quantity: existing?.quantity ?? extra.quantity ?? '',
    note: existing?.note ?? extra.note ?? '',
    barcode: existing?.barcode ?? extra.barcode ?? '',
    hint: extra.hint || '',
    photoURL: (!existing?.hasPhoto && existing?.photoUrl) || null,
    newPhoto: null,
    photoRemoved: false,
    options: cleanOptions(existing?.options ?? extra.options ?? state.known[keyFor(defaultName)]?.options)
  };

  const sheet = openSheet({
    title: existing ? 'Edit item' : 'New item',
    full: true,
    left: { label: 'Cancel' },
    right: {
      label: 'Save',
      action(s) {
        if (!trim(draft.name)) return;
        if (existing) {
          const item = {
            ...existing,
            name: trim(draft.name),
            category: draft.category,
            quantity: trim(draft.quantity),
            note: trim(draft.note),
            barcode: draft.barcode,
            hasPhoto: !!draft.newPhoto || (existing.hasPhoto && !draft.photoRemoved),
            // Removing the product photo keeps it off; a new barcode looks up its photo again.
            photoUrl: draft.productRemoved ? '' : draft.barcode !== existing.barcode ? null : existing.photoUrl,
            options: draft.options,
            boughtOption: draft.options.some(o => o.code === existing.boughtOption) ? existing.boughtOption : ''
          };
          updateItem(item);
          if (existing.barcode && !draft.barcode) {
            const key = keyFor(item.name);
            if (validKey(key)) updateDoc(knownRef, new FieldPath('items', key, 'barcode'), deleteField()).catch(() => {});
          }
          if (draft.newPhoto) setPhoto(draft.newPhoto, item.id);
          else if (draft.photoRemoved && existing.hasPhoto) removePhoto(item.id);
        } else {
          const item = addItem(draft.name, draft.category, draft.quantity, draft.note, draft.barcode, draft.options);
          if (item && draft.newPhoto) setPhoto(draft.newPhoto, item.id);
        }
        s.close();
      }
    },
    render(body, s) {
      const cats = categories();
      if (!cats.includes(draft.category)) cats.push(draft.category);
      body.innerHTML = `
        ${draft.hint ? `<div class="hint">${esc(draft.hint)}</div>` : ''}
        <div class="form" style="margin-top:6px">
          <input id="edName" dir="auto" placeholder="Item" value="${esc(draft.name)}">
          <div class="line"><span>Category</span>
            <select id="edCat">${cats.map(c => `<option value="${esc(c)}" ${c === draft.category ? 'selected' : ''}>${esc(catName(c))}</option>`).join('')}</select>
          </div>
        </div>
        <div class="group-title">Quantity</div>
        <div class="form">
          <input id="edQty" dir="auto" placeholder="e.g. 2, 1 kg, a big pack" value="${esc(draft.quantity)}">
        </div>
        <div class="group-title">Note</div>
        <div class="form">
          <textarea id="edNote" dir="auto" rows="3" placeholder="e.g. 3% fat, the one with the blue label">${esc(draft.note)}</textarea>
        </div>
        <div class="group-title">Options – any of these</div>
        <div class="form opt-edit">
          ${draft.options.map((o, n) => `<div class="opt-erow" data-key="${esc(o.code)}">
            <button class="opt-del" data-del="${esc(o.code)}" aria-label="Remove ${esc(o.name)}">−</button>
            <span class="rank">${n + 1}</span>
            <span class="opt-thumb big" data-opt-img="${esc(o.code)}"></span>
            <span class="opt-name">${esc(o.name || o.code)}</span>
            <span class="handle" aria-label="Drag to change the order">≡</span>
          </div>`).join('')}
          <button class="action" id="edOptSearch"><span class="ico">🔍</span>Add an option by search</button>
          <button class="action" id="edOptScan"><span class="ico">▦</span>Add an option by scanning</button>
        </div>
        <div class="footnote">${draft.options.length
          ? 'Whoever shops buys the first one they find. Drag ≡ to change the order – first = favorite.'
          : 'Happy with a few products (e.g. protein yogurts)? Add them here, favorite first. Whoever shops buys the first one they find.'}</div>
        <div class="group-title">Photo</div>
        <div class="form">
          ${draft.photoURL ? `<img class="preview" src="${draft.photoURL}" alt="Photo">` : ''}
          <label class="action"><span class="ico">📷</span>${draft.photoURL ? 'Take or choose another photo' : 'Take or choose a photo'}
            <input id="edFile" type="file" accept="image/*" hidden>
          </label>
          ${draft.photoURL ? `<button class="action danger" id="edRemove"><span class="ico">🗑️</span>Remove photo</button>` : ''}
        </div>
        <div class="group-title">Barcode</div>
        <div class="form">
          ${draft.barcode ? `<div class="hist-row"><div class="main"><div class="barcode-num">${esc(draft.barcode)}</div>
            <div class="sub">Scanning this product again will add it right away.</div></div></div>` : ''}
          <button class="action" id="edScan"><span class="ico">📷</span>${draft.barcode ? 'Scan again' : 'Scan barcode'}</button>
          ${draft.barcode ? `<button class="action danger" id="edNoCode"><span class="ico">🗑️</span>Remove barcode</button>` : ''}
        </div>
        <div class="footnote">With a barcode, scanning this product next time recognizes it right away.</div>`;

      const name = $('#edName', body);
      name.oninput = () => { draft.name = name.value; s.setRightEnabled(!!trim(name.value)); };
      $('#edCat', body).onchange = e => { draft.category = e.target.value; };
      $('#edQty', body).oninput = e => { draft.quantity = e.target.value; };
      $('#edNote', body).oninput = e => { draft.note = e.target.value; };
      $('#edFile', body).onchange = async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        const blob = await compressImage(file).catch(() => null);
        if (!blob) return showError("Couldn't read that photo.");
        draft.newPhoto = blob;
        draft.photoRemoved = false;
        draft.photoURL = URL.createObjectURL(blob);
        s.refresh();
      };
      const remove = $('#edRemove', body);
      if (remove) remove.onclick = () => {
        if (!draft.newPhoto && !existing?.hasPhoto) draft.productRemoved = true;
        draft.newPhoto = null;
        draft.photoURL = null;
        draft.photoRemoved = true;
        s.refresh();
      };
      $('#edScan', body).onclick = () => openScanner(async code => {
        draft.barcode = code;
        draft.hint = '';
        if (!trim(draft.name)) {
          const known = findKnownByBarcode(code);
          const found = known ? { name: known.name } : await lookupBarcode(code);
          if (found?.name) draft.name = found.name;
          if (known) draft.category = known.category;
        }
        s.refresh();
      });
      const noCode = $('#edNoCode', body);
      if (noCode) noCode.onclick = () => { draft.barcode = ''; s.refresh(); };
      // Options: add (search or scan), remove, drag to reorder.
      const addOption = (code, name) => {
        if (!draft.options.some(o => o.code === code)) draft.options = cleanOptions([...draft.options, { code, name }]);
        if (!trim(draft.name) && name) draft.name = name;
        s.refresh();
      };
      $('#edOptSearch', body).onclick = () => openProductSearch({ onPick: (code, name) => addOption(code, name) });
      $('#edOptScan', body).onclick = () => openScanner(async code => {
        const data = await loadPrices().catch(() => null);
        const name = data?.items?.[code]?.[0] || findKnownByBarcode(code)?.name || (await lookupBarcode(code))?.name || code;
        addOption(code, name);
      });
      body.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
        draft.options = draft.options.filter(o => o.code !== b.dataset.del);
        s.refresh();
      });
      const optBox = $('.opt-edit', body);
      makeSortable(optBox, keys => {
        draft.options = keys.map(k => draft.options.find(o => o.code === k)).filter(Boolean);
        s.refresh();
      });
      fillOptionPhotos(body);
      s.setRightEnabled(!!trim(draft.name));
    }
  });

  if (existing?.hasPhoto) {
    getPhoto(existing.id).then(url => {
      if (url && !draft.newPhoto && !draft.photoRemoved) { draft.photoURL = url; sheet.refresh(); }
    });
  }
  if (!existing) setTimeout(() => $('#edName', sheet.body)?.focus(), 300);
}

// ---------- Menu (⋯ at the top) ----------

function openMenu() {
  openSheet({
    title: 'More',
    left: { label: 'Close' },
    render(body, sheet) {
      const unread = unreadAlerts().length;
      body.innerHTML = `<div class="form">
        <button class="action" data-a="alerts"><span class="ico">🔔</span>Notifications${unread ? `<span class="count-badge">${unread}</span>` : ''}</button>
        <button class="action" data-a="household"><span class="ico">🏠</span>Household & invite</button>
        <button class="action" data-a="share"><span class="ico">📤</span>Share list as text</button>
      </div>`;
      body.onclick = e => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        if (!a) return;
        sheet.close();
        if (a === 'household') openHouseholdSettings();
        if (a === 'alerts') openNotifications();
        if (a === 'share') shareList();
        if (a === 'cats') openCategories();
      };
    }
  });
}

// ---------- Categories ----------

function setCategoryOrder(order) {
  state.order = order;
  setDoc(listRef, { categoryOrder: order }, { merge: true });
  renderAll();
}

/** Drag rows inside `box` to reorder them: by the ≡ handle, or a long press on the row.
 *  onDrop(keys) gets the rows' data-key values in their new order. */
function makeSortable(box, onDrop) {
  let s = null, press = null;
  const scroller = box.closest('.sheet-body') || document.scrollingElement;
  const begin = (row, pointerId, clientY, captureEl) => {
    const rows = [...box.querySelectorAll('[data-key]')];
    const rects = rows.map(r => r.getBoundingClientRect()).map(b => ({ mid: b.top + b.height / 2, h: b.height }));
    s = { row, rows, rects, index: rows.indexOf(row), target: rows.indexOf(row), startY: clientY, startScroll: scroller.scrollTop };
    row.classList.add('dragging');
    box.classList.add('sorting');
    try { captureEl.setPointerCapture(pointerId); } catch {}
  };
  const move = clientY => {
    const { rows, rects, index } = s;
    const scrolled = scroller.scrollTop - s.startScroll;
    const dy = clientY - s.startY + scrolled;
    s.row.style.transform = `translateY(${dy}px)`;
    const center = rects[index].mid + dy - scrolled;
    let target = 0;
    rects.forEach((r, i) => { if (i !== index && r.mid - scrolled < center) target++; });
    s.target = target;
    rows.forEach((r, i) => {
      if (i === index) return;
      const shift = i > index && i <= target ? -rects[index].h : i < index && i >= target ? rects[index].h : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const end = () => {
    if (press) { clearTimeout(press.timer); press = null; }
    if (!s) return;
    const { rows, index, target } = s;
    rows.forEach(r => { r.style.transform = ''; });
    s.row.classList.remove('dragging');
    box.classList.remove('sorting');
    s = null;
    box.dataset.justDragged = '1';
    setTimeout(() => { delete box.dataset.justDragged; }, 50);
    if (target === index) return;
    const ordered = rows.filter((_, i) => i !== index);
    ordered.splice(target, 0, rows[index]);
    onDrop(ordered.map(r => r.dataset.key));
  };
  box.addEventListener('pointerdown', e => {
    const row = e.target.closest('[data-key]');
    if (!row) return;
    const handle = e.target.closest('.handle');
    if (handle) { e.preventDefault(); begin(row, e.pointerId, e.clientY, handle); return; }
    if (e.target.closest('input, button') || e.button > 0) return; // typing a name or tapping the icon
    press = { x: e.clientX, y: e.clientY, lastY: e.clientY, row, pointerId: e.pointerId };
    press.timer = setTimeout(() => {
      const p = press; press = null;
      if (navigator.vibrate) navigator.vibrate(25);
      begin(p.row, p.pointerId, p.lastY, p.row);
    }, LONG_PRESS_MS);
  });
  box.addEventListener('pointermove', e => {
    if (press) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) { clearTimeout(press.timer); press = null; }
      else press.lastY = e.clientY;
    }
    if (!s) return;
    e.preventDefault();
    move(e.clientY);
  });
  box.addEventListener('touchmove', e => { if (s) e.preventDefault(); }, { passive: false });
  box.addEventListener('contextmenu', e => { if (s || press) e.preventDefault(); });
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  return () => !!s;
}

function openCategories() {
  const sheet = openSheet({
    title: 'Categories',
    full: true,
    right: { label: 'Done', action: s => s.close() },
    render(body, s) {
      // Don't redraw while you're typing a new name or dragging a category.
      if (body.contains(document.activeElement) && document.activeElement.matches('.cat-name-input')) return;
      if (s.isSorting?.()) return;
      const cats = categories();
      body.innerHTML = `
        <div class="group-title">Shopping order</div>
        <div class="form" id="catSort">${cats.map(c => `
          <div class="cat-row" data-key="${esc(c)}">
            <button class="badge-btn" data-style="${esc(c)}" aria-label="Color and icon">${badge(c)}</button>
            <input class="cat-name-input" data-rename="${esc(c)}" value="${esc(catName(c))}" placeholder="${esc(c)}" enterkeyhint="done" dir="auto" aria-label="Category name">
            ${DEFAULTS.includes(c) ? '' : `<button class="mini del" data-del="${esc(c)}" aria-label="Delete">✕</button>`}
            <span class="handle" aria-label="Drag to reorder">≡</span>
          </div>`).join('')}
        </div>
        <div class="footnote">Drag ≡ (or hold a category) to put them in the order you shop. Tap a name to rename it (e.g. in Hebrew); clear it to go back to the original. Tap the icon to change its color and icon.</div>
        <div class="group-title">Add a category</div>
        <div class="form add-cat">
          <input id="newCat" dir="auto" placeholder="New category" enterkeyhint="done">
          <button class="link strong" id="addCat">Add</button>
        </div>`;
      const add = () => {
        const v = $('#newCat', body).value;
        if (!trim(v)) return;
        addCategory(v);
        $('#newCat', body).value = '';
      };
      body.querySelectorAll('.cat-name-input').forEach(inp => {
        const save = () => {
          const c = inp.dataset.rename;
          if (trim(inp.value) !== catName(c)) { setCategoryName(c, inp.value); renderAll(); }
          if (!trim(inp.value)) inp.value = c;
        };
        inp.onchange = save;
        inp.onkeydown = e => { if (e.key === 'Enter') inp.blur(); };
      });
      s.isSorting = makeSortable($('#catSort', body), keys => { setCategoryOrder(keys); s.refresh(); });
      $('#addCat', body).onclick = add;
      $('#newCat', body).onkeydown = e => { if (e.key === 'Enter') add(); };
      body.onclick = e => {
        const t = e.target.closest('button');
        if (!t) return;
        if ($('#catSort', body).dataset.justDragged) return;
        if (t.dataset.del && confirm(`Delete "${catName(t.dataset.del)}"? Its items stay on the list.`)) removeCategory(t.dataset.del);
        if (t.dataset.style) openStyleEditor(t.dataset.style);
      };
    }
  });
  sheet.live = true;
}

function openStyleEditor(category) {
  const draft = {
    name: catName(category),
    color: state.styles[category]?.color ?? defaultColorName(category),
    icon: state.styles[category]?.icon ?? defaultIcon(category)
  };
  openSheet({
    title: 'Edit category',
    full: true,
    left: { label: 'Cancel' },
    right: { label: 'Save', action(s) {
      const input = $('#catNameInput', s.body);
      if (input) draft.name = input.value;
      setStyle(category, draft.color, draft.icon);
      if (trim(draft.name) !== catName(category)) setCategoryName(category, draft.name);
      s.close(); renderAll(); refreshOpenSheet();
    } },
    render(body, s) {
      body.innerHTML = `
        <div class="style-preview">
          <span class="badge" style="background:${colorHex(draft.color)}">${emoji(draft.icon)}</span>
          <strong>${esc(draft.name || category)}</strong>
        </div>
        <div class="group-title">Name</div>
        <div class="form add-cat">
          <input id="catNameInput" value="${esc(draft.name)}" placeholder="${esc(category)}" enterkeyhint="done" dir="auto">
        </div>
        ${state.names?.[category] ? `<div class="footnote">Original name: ${esc(category)}. Clear the box and Save to go back to it.</div>` : ''}
        <div class="group-title">Color</div>
        <div class="form"><div class="grid">${PALETTE.map(([name, hex]) =>
          `<button class="swatch" data-color="${name}" style="background:${hex}" aria-label="${name}">${name === draft.color ? '✓' : ''}</button>`).join('')}
        </div></div>
        <div class="group-title">Icon</div>
        <div class="form"><div class="grid">${ICON_CHOICES.map(name =>
          `<button class="icon-choice ${name === draft.icon ? 'on' : ''}" data-icon="${name}">${emoji(name)}</button>`).join('')}
        </div></div>
        ${state.styles[category] ? `<button class="reset" id="reset">Back to default</button>` : ''}`;
      body.onclick = e => {
        const t = e.target.closest('button');
        if (!t) return;
        const keepName = () => { const i = $('#catNameInput', body); if (i) draft.name = i.value; };
        if (t.dataset.color) { keepName(); draft.color = t.dataset.color; s.refresh(); }
        if (t.dataset.icon) { keepName(); draft.icon = t.dataset.icon; s.refresh(); }
        if (t.id === 'reset') { resetStyle(category); s.close(); refreshOpenSheet(); }
      };
    }
  });
}

// ---------- History ----------

const ACTIONS = {
  added: ['Added', '+', '#007AFF'],
  bought: ['Bought', '✓', '#3D9E73'],
  unchecked: ['Unchecked', '↩', '#8E8E93'],
  deleted: ['Deleted', '✕', '#FF3B30'],
  cleared: ['Cleared', '✓', '#FF3B30'],
  moved: ['Moved', '→', '#FF9500'],
  edited: ['Edited', '✎', '#AF52DE'],
  undo: ['Undo:', '↶', '#8E8E93']
};

function dayTitle(d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

function relative(d) {
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  const mins = Math.round((d - Date.now()) / 60000);
  if (Math.abs(mins) < 60) return rtf.format(mins, 'minute');
  const hours = Math.round(mins / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, 'hour');
  return rtf.format(Math.round(hours / 24), 'day');
}

const timeOf = d => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function openHistory() {
  let tab = 'bought';
  let loaded = false;
  let stop = null;
  const sheet = openSheet({
    title: 'History',
    full: true,
    right: { label: 'Done', action: s => s.close() },
    onClose: () => { if (stop) stop(); state.history = []; },
    render(body) {
      if (!loaded) { body.innerHTML = `<div class="loading">Loading…</div>`; return; }
      let html = `<div class="tabs">
        <button data-tab="bought" class="${tab === 'bought' ? 'on' : ''}">Recently bought</button>
        <button data-tab="activity" class="${tab === 'activity' ? 'on' : ''}">Activity</button>
      </div>`;

      if (tab === 'bought') {
        const list = recentlyBought();
        html += list.length
          ? `<div class="form" style="margin-top:12px">${list.map(h => `
              <div class="hist-row">
                ${badge(h.category)}
                <div class="main"><div style="font-weight:500">${esc(h.name)}</div><div class="sub">Bought ${relative(h.date)}</div></div>
                <button class="add-circle" data-restore="${esc(h.id)}" aria-label="Add again">+</button>
              </div>`).join('')}</div>
             <div class="footnote">Tap + to put an item back on the list.</div>`
          : `<div class="empty"><div class="big">🛍️</div><h3>Nothing here yet</h3>Items you check off will show up here, ready to add again.</div>`;
      } else {
        const groups = new Map();
        for (const h of state.history) {
          const key = new Date(h.date).toDateString();
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(h);
        }
        html += groups.size
          ? [...groups.values()].map(entries => `
              <div class="group-title" style="text-transform:none;font-size:15px;font-weight:600;color:var(--text)">${esc(dayTitle(entries[0].date))}</div>
              <div class="form">${entries.map(h => {
                const [verb, icon, color] = ACTIONS[h.action] || ['', '•', '#8E8E93'];
                const title = h.action === 'undo'
                  ? `${verb} ${esc(h.name)}`
                  : h.action === 'moved'
                    ? `${verb} <strong>${esc(h.name)}</strong> to ${esc(catName(h.category))}`
                    : `${verb} <strong>${esc(h.name)}</strong>`;
                const who = whoDid(h);
                const sub = [h.action === 'undo' ? '' : esc(catName(h.category)), who ? `<span class="who">${esc(who)}</span>` : '', timeOf(h.date)]
                  .filter(Boolean).join(' · ');
                const canRestore = (h.action === 'deleted' || h.action === 'cleared') && !isOnList(h.name);
                return `<div class="hist-row">
                  <span class="dot" style="background:${color}">${icon}</span>
                  <div class="main"><div>${title}</div><div class="sub">${sub}</div></div>
                  ${canRestore ? `<button class="small-btn" data-restore="${esc(h.id)}">Restore</button>` : ''}
                </div>`;
              }).join('')}</div>`).join('')
          : `<div class="empty"><div class="big">🕘</div><h3>No activity yet</h3>Everything added, bought or deleted in the last 30 days shows up here.</div>`;
      }

      body.innerHTML = html;
      body.onclick = e => {
        const t = e.target.closest('button');
        if (!t) return;
        if (t.dataset.tab) { tab = t.dataset.tab; sheet.refresh(); }
        if (t.dataset.restore) {
          const h = state.history.find(x => x.id === t.dataset.restore);
          if (h) { restore(h); sheet.refresh(); }
        }
      };
    }
  });
  sheet.live = true;

  // Load history only now, and keep it live only while this screen is open.
  stop = onSnapshot(query(historyCol, orderBy('date', 'desc'), limit(150)), snap => {
    state.history = snap.docs.map(parseHistory).filter(Boolean);
    loaded = true;
    sheet.refresh();
  }, err => showError(err.message));
}

// ---------- Photo viewer ----------

function openViewer(src) {
  const v = document.createElement('div');
  v.className = 'viewer';
  v.innerHTML = `<img src="${src}" alt="Photo"><button>Done</button>`;
  v.addEventListener('click', () => v.remove());
  document.body.append(v);
}

// ---------------------------------------------------------------------------
// Accounts & households
// ---------------------------------------------------------------------------

const gate = $('#gate');
const userDoc = uid => doc(db, 'users', uid);
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I mix-ups

const savedHouseholdKey = () => `household:${state.user?.uid}`;
function rememberHousehold(id) { try { localStorage.setItem(savedHouseholdKey(), id); } catch {} }
function savedHousehold() { try { return localStorage.getItem(savedHouseholdKey()); } catch { return null; } }
function forgetHousehold() {
  try { localStorage.removeItem(savedHouseholdKey()); } catch {}
  if (state.user) setDoc(userDoc(state.user.uid), { householdId: null }, { merge: true }).catch(() => {});
}

function showMain() {
  gate.hidden = true;
  document.body.classList.remove('gated');
}

function showGate(html) {
  stopListening();
  closeAllSheets();
  gate.innerHTML = `<div class="gate-card">${html}</div>`;
  gate.hidden = false;
  document.body.classList.add('gated');
  window.scrollTo(0, 0);
}

function closeAllSheets() {
  [...openSheets].forEach(s => s.close());
}

const displayName = () => state.user?.displayName || state.user?.email?.split('@')[0] || 'there';

function friendlyAuthError(err) {
  const code = err?.code || '';
  if (code.includes('invalid-credential') || code.includes('wrong-password') || code.includes('user-not-found'))
    return 'Wrong email or password.';
  if (code.includes('email-already-in-use')) return 'There is already an account with this email. Try signing in.';
  if (code.includes('weak-password')) return 'The password needs at least 6 characters.';
  if (code.includes('invalid-email')) return "That email address doesn't look right.";
  if (code.includes('missing-password')) return 'Please enter a password.';
  if (code.includes('too-many-requests')) return 'Too many tries. Wait a few minutes and try again.';
  if (code.includes('network')) return 'No internet connection. Check it and try again.';
  if (code.includes('permission-denied')) return "You don't have access to that. Check the code and try again.";
  return err?.message || 'Something went wrong. Please try again.';
}

// ---------- Sign in / create account ----------

function showAuthScreen(mode = 'signin') {
  const signup = mode === 'signup';
  showGate(`
    <img class="gate-icon" src="apple-touch-icon.png?v=3" alt="">
    <h2>Groceries</h2>
    <p class="gate-sub">A shared grocery list for your home.</p>
    <div class="tabs">
      <button data-mode="signin" class="${signup ? '' : 'on'}">Sign in</button>
      <button data-mode="signup" class="${signup ? 'on' : ''}">Create account</button>
    </div>
    <div class="form">
      ${signup ? `<input id="gName" dir="auto" placeholder="Your name" autocomplete="name">` : ''}
      <input id="gEmail" type="email" placeholder="Email" autocomplete="email" autocapitalize="off" inputmode="email">
      <input id="gPass" type="password" placeholder="${signup ? 'Password (at least 6 characters)' : 'Password'}"
             autocomplete="${signup ? 'new-password' : 'current-password'}">
    </div>
    <button class="big-btn" id="gGo">${signup ? 'Create account' : 'Sign in'}</button>
    ${signup ? '' : `<button class="link gate-link" id="gForgot">Forgot password?</button>`}
    <div class="gate-msg" id="gMsg"></div>`);

  const msg = (text, ok = false) => { const m = $('#gMsg'); m.textContent = text; m.classList.toggle('ok', ok); };
  gate.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => showAuthScreen(b.dataset.mode));

  const go = async () => {
    const email = trim($('#gEmail').value);
    const pass = $('#gPass').value;
    const btn = $('#gGo');
    btn.disabled = true;
    msg('');
    try {
      if (signup) {
        const name = trim($('#gName').value);
        if (!name) { msg('Please enter your name.'); btn.disabled = false; return; }
        const cred = await createUserWithEmailAndPassword(auth, email, pass);
        await updateProfile(cred.user, { displayName: name });
        await setDoc(userDoc(cred.user.uid), { name, email, householdId: null }, { merge: true });
        state.user = cred.user;
        showHouseholdScreen();
      } else {
        await signInWithEmailAndPassword(auth, email, pass);
      }
    } catch (err) {
      msg(friendlyAuthError(err));
      btn.disabled = false;
    }
  };
  $('#gGo').onclick = go;
  $('#gPass').onkeydown = e => { if (e.key === 'Enter') go(); };

  const forgot = $('#gForgot');
  if (forgot) forgot.onclick = async () => {
    const email = trim($('#gEmail').value);
    if (!email) return msg('Type your email above, then tap "Forgot password?" again.');
    try {
      await sendPasswordResetEmail(auth, email);
      msg('We sent you an email with a link to choose a new password.', true);
    } catch (err) {
      msg(friendlyAuthError(err));
    }
  };
}

// ---------- Create or join a household ----------

function showHouseholdScreen() {
  showGate(`
    <h2>Hi ${esc(displayName())} 👋</h2>
    <p class="gate-sub">Set up your household's list. Everyone in a household shares one list.</p>

    <div class="group-title">Start a new household</div>
    <div class="form"><input id="hName" dir="auto" placeholder="Name, e.g. The Levi family"></div>
    <button class="big-btn" id="hCreate">Create household</button>

    <div class="group-title">Or join one</div>
    <div class="form"><input id="hCode" placeholder="Invite code, e.g. K7P-4QX" autocapitalize="characters" autocomplete="off"></div>
    <button class="big-btn secondary" id="hJoin">Join household</button>

    <div class="gate-msg" id="hMsg"></div>
    <button class="link gate-link small" id="hClaim">Used Groceries before accounts? Move your existing list here</button>
    <button class="link gate-link small" id="hOut">Sign out (${esc(state.user?.email || '')})</button>`);

  const msg = text => { $('#hMsg').textContent = text; };
  const busy = on => gate.querySelectorAll('.big-btn, .gate-link').forEach(b => b.disabled = on);

  $('#hCreate').onclick = async () => {
    busy(true); msg('');
    try { await createHousehold(trim($('#hName').value) || `${displayName()}'s home`); }
    catch (err) { msg(friendlyAuthError(err)); busy(false); }
  };
  $('#hJoin').onclick = async () => {
    busy(true); msg('');
    try { await joinHousehold($('#hCode').value); }
    catch (err) { msg(err.userMessage || friendlyAuthError(err)); busy(false); }
  };
  $('#hClaim').onclick = async () => {
    if (!confirm('Move the list you used before accounts into a household with you as its first member? Do this only if it was YOUR list.')) return;
    busy(true); msg('');
    try { await claimOldList(trim($('#hName').value) || 'Our home'); }
    catch (err) {
      msg(err.code === 'permission-denied'
        ? 'That list was already moved into a household. Ask its members for their invite code.'
        : friendlyAuthError(err));
      busy(false);
    }
  };
  $('#hOut').onclick = () => signOut(auth);
}

async function newInviteCode(id) {
  for (let attempt = 0; attempt < 8; attempt++) {
    let code = '';
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    for (const b of bytes) code += CODE_LETTERS[b % CODE_LETTERS.length];
    const ref = doc(db, 'invites', code);
    const existing = await getDoc(ref).catch(() => null);
    if (existing?.exists?.()) continue;
    await setDoc(ref, { householdId: id, createdBy: state.user.uid, createdAt: Timestamp.now() });
    return code;
  }
  throw new Error('Could not make an invite code. Please try again.');
}

const formatCode = c => (c && c.length === 6 ? `${c.slice(0, 3)}-${c.slice(3)}` : c || '');
const memberEntry = () => ({ name: displayName(), email: state.user.email || '' });

async function enterHousehold(id) {
  await setDoc(userDoc(state.user.uid), { householdId: id, name: displayName(), email: state.user.email || '' }, { merge: true });
  rememberHousehold(id);
  start(id);
}

async function createHousehold(name) {
  const ref = doc(collection(db, 'lists'));
  const uid = state.user.uid;
  await setDoc(ref, {
    name,
    members: [uid],
    memberInfo: { [uid]: memberEntry() },
    ownerUid: uid,
    createdAt: Timestamp.now()
  });
  const code = await newInviteCode(ref.id);
  await updateDoc(ref, { inviteCode: code });
  await enterHousehold(ref.id);
}

async function claimOldList(name) {
  const ref = doc(db, 'lists', 'home');
  const uid = state.user.uid;
  await setDoc(ref, {
    name,
    members: [uid],
    memberInfo: { [uid]: memberEntry() },
    ownerUid: uid
  }, { merge: true });
  const code = await newInviteCode('home');
  await updateDoc(ref, { inviteCode: code });
  await enterHousehold('home');
}

async function joinHousehold(rawCode) {
  const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) {
    const e = new Error(); e.userMessage = 'The code has 6 letters and numbers, like K7P-4QX.'; throw e;
  }
  const invite = await getDoc(doc(db, 'invites', code));
  const id = invite.data()?.householdId;
  if (!id) {
    const e = new Error(); e.userMessage = "That code doesn't exist. Check it and try again."; throw e;
  }
  const uid = state.user.uid;
  await updateDoc(doc(db, 'lists', id),
    'members', arrayUnion(uid),
    new FieldPath('memberInfo', uid), memberEntry(),
    'lastJoinCode', code);
  await enterHousehold(id);
}

// ---------- Household settings (from the ⋯ menu) ----------

function inviteMessage() {
  const link = location.origin + location.pathname.replace(/index\.html$/, '');
  return `Join our grocery list 🛒\n\n1. Open ${link} in Safari\n2. Create an account\n3. Tap "Join household" and enter the code: ${formatCode(state.household?.inviteCode)}`;
}

// ---------------------------------------------------------------------------
// Price alerts: products you keep looking up are watched; the morning price job sends a
// notification about their sales and price drops (see prices/alerts.py in groceries-prices).
//   lists/{id}/lookups/{barcode}   {name, count, lastAt, watch, saved} – watch: true = watched for good
//                                  (saved: true when it got there by lookups), false = removed
//   lists/{id}/alertPhones/{id}    {token, uid, name}            – phones that get the alerts
//   lists/{id}/alertState/main     {history: {barcode: {store: {day: price}}}} – written by the job
//   list doc: alerts {after, sales, drops}
// ---------------------------------------------------------------------------

const ALERT_DEFAULTS = { after: 2, sales: true, drops: true };
const LOOKUP_GAP = 60 * 60 * 1000;   // opens less than an hour apart count once
const MESSAGING_URL = 'https://www.gstatic.com/firebasejs/11.0.2/firebase-messaging.js';
let alertHistory = null;          // from alertState/main, loaded when a price sheet opens
let alertHistoryAt = 0;

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const alertSettings = () => ({ ...ALERT_DEFAULTS, ...(state.household?.alerts || {}) });

/** Barcodes of things on the list right now (and their "any of these" options). */
function listCodes() {
  const codes = new Set();
  for (const it of state.items) {
    if (it.isChecked) continue;
    if (it.barcode) codes.add(it.barcode);
    (it.options || []).forEach(o => o.code && codes.add(o.code));
  }
  return codes;
}

/** 'auto' (looked up enough), 'on' (turned on by hand), 'list' (on the list), 'removed', or '' (not watched). */
function watchStatus(code) {
  const l = state.lookups?.[code];
  if (l?.watch === false) return 'removed';
  if (l?.watch === true) return l.saved ? 'auto' : 'on';
  if ((l?.count || 0) >= alertSettings().after) return 'auto';
  if (listCodes().has(code)) return 'list';
  return '';
}
const isWatched = code => ['auto', 'on', 'list'].includes(watchStatus(code));

/** Opening a product from search, scanning it or "Show all prices" counts (opens within an hour count once).
 *  Once a product reaches the "watch after" number it's saved for good (watch: true). */
function countLookup(code, name) {
  if (!code || !listRef) return;
  const cur = state.lookups[code];
  const now = Date.now();
  if (cur?.lastAt && now - cur.lastAt < LOOKUP_GAP) return;
  const count = (cur?.count || 0) + 1;
  const save = cur?.watch == null && count >= alertSettings().after;
  state.lookups[code] = { ...(cur || {}), name: name || cur?.name || '', count, lastAt: now, ...(save ? { watch: true, saved: true } : {}) };
  setDoc(doc(listRef, 'lookups', code), {
    ...(name ? { name } : {}), count: increment(1), lastAt: now, lastDay: localDay(), updated: Timestamp.now(),
    ...(save ? { watch: true, saved: true } : {})
  }, { merge: true }).catch(() => {});
}

/** Products that reached the number before saving existed (or before the number was lowered) get saved too. */
function saveReachedLookups() {
  const after = alertSettings().after;
  for (const [code, l] of Object.entries(state.lookups || {})) {
    if (l.watch == null && (l.count || 0) >= after) {
      state.lookups[code] = { ...l, watch: true, saved: true };
      setDoc(doc(listRef, 'lookups', code), { watch: true, saved: true }, { merge: true }).catch(() => {});
    }
  }
}

function setWatch(code, name, on) {
  state.lookups[code] = { ...(state.lookups[code] || {}), name: name || state.lookups[code]?.name || '', watch: on };
  setDoc(doc(listRef, 'lookups', code), { ...(name ? { name } : {}), watch: on, updated: Timestamp.now() }, { merge: true }).catch(() => {});
}

/** Whose phones get the alerts, e.g. "Iris's phone". */
function alertPhonesLabel() {
  const names = [...new Set(Object.values(state.alertPhones || {}).map(p => p.name).filter(Boolean))];
  if (!names.length) return 'no phone gets alerts yet';
  return `alerts go to ${names.map(n => `${n}'s phone`).join(' and ')}`;
}

/** The 🔔 row at the top of a product's prices. */
function watchRowHTML(code) {
  const status = watchStatus(code);
  const n = state.lookups?.[code]?.count || 0;
  const times = `Looked up ${n} time${n === 1 ? '' : 's'}`;
  const on = isWatched(code);
  const sub = {
    auto: `Saved after ${n} lookups · ${alertPhonesLabel()}`,
    on: `Turned on by you · ${alertPhonesLabel()}`,
    list: `On your list (until it's bought) · ${alertPhonesLabel()}`,
    removed: 'Stopped – won\'t be watched automatically',
    '': `${times} · saved automatically at ${alertSettings().after}`
  }[status];
  return `<div class="form watch-row" style="margin-top:10px">
    <button class="watch-btn" id="watchBtn" aria-pressed="${on}">
      <span class="bell ${on ? '' : 'off'}">🔔</span>
      <div class="main"><div>${on ? 'Watching for deals' : 'Watch for deals'}</div><div class="sub">${esc(sub)}</div></div>
      <span class="switch ${on ? 'on' : ''}"></span>
    </button></div>`;
}

function bindWatchRow(body, code, name, refresh) {
  const btn = $('#watchBtn', body);
  if (btn) btn.onclick = () => {
    setWatch(code, name, !isWatched(code));
    if (navigator.vibrate) navigator.vibrate(8);
    refresh();
  };
}

/** Lowest price per day over the last 30 days (the job keeps it for watched products). */
function historyBarsHTML(code) {
  const per = alertHistory?.[code];
  if (!per) return '';
  const byDay = new Map();
  for (const days of Object.values(per)) {
    for (const [day, p] of Object.entries(days || {})) {
      if (typeof p === 'number' && (!byDay.has(day) || p < byDay.get(day))) byDay.set(day, p);
    }
  }
  const days = [...byDay.keys()].sort().slice(-30);
  if (days.length < 2) return '';
  const vals = days.map(d => byDay.get(d));
  const max = Math.max(...vals), min = Math.min(...vals);
  const last = vals.at(-1);
  const note = last <= min + 0.005 ? 'today is the lowest' : `lowest ${money(min)}`;
  return `<div class="form hist-bars"><div class="hb-head"><span>Lowest price, last ${days.length} days</span><span class="${last <= min + 0.005 ? 'good' : ''}">${note}</span></div>
    <div class="bars">${vals.map((v, i) => `<i class="${v <= min + 0.005 ? 'low' : ''}" style="height:${Math.max(8, Math.round(v / max * 100))}%" title="${esc(days[i])}: ${money(v)}"></i>`).join('')}</div></div>`;
}

async function loadAlertHistory() {
  if (!listRef || Date.now() - alertHistoryAt < 10 * 60 * 1000) return;
  alertHistoryAt = Date.now();
  try { alertHistory = (await getDoc(doc(listRef, 'alertState', 'main'))).data()?.history || null; } catch {}
}

// ---------- This phone: notifications ----------

const phoneKey = () => `alertPhone:${householdId}`;
const thisPhoneId = () => { try { return localStorage.getItem(phoneKey()) || ''; } catch { return ''; } };
const thisPhoneOn = () => !!thisPhoneId() && !!state.alertPhones?.[thisPhoneId()];

/** Why notifications can't work here, or '' if they can. */
function pushProblem() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (ios && !installed) return 'On iPhone, notifications work only in the app on your Home Screen. In Safari tap Share → Add to Home Screen, open Groceries from there, and turn this on again.';
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) return 'This browser can\'t show notifications.';
  if (!VAPID_KEY) return 'Notifications aren\'t set up yet: the Web Push key is missing in config.js.';
  return '';
}

async function phoneToken() {
  const { getMessaging, getToken } = await import(MESSAGING_URL);
  const registration = await navigator.serviceWorker.ready;
  return getToken(getMessaging(app), { vapidKey: VAPID_KEY, serviceWorkerRegistration: registration });
}

async function turnPhoneAlerts(on) {
  if (!on) {
    const id = thisPhoneId();
    if (id) await deleteDoc(doc(listRef, 'alertPhones', id)).catch(() => {});
    try { localStorage.removeItem(phoneKey()); } catch {}
    return '';
  }
  const problem = pushProblem();
  if (problem) return problem;
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return 'Notifications are blocked for Groceries. Turn them on in Settings → Notifications → Groceries, then try again.';
  let token;
  try { token = await phoneToken(); } catch (err) { return `Couldn't turn on notifications: ${err.message || err}`; }
  if (!token) return 'Couldn\'t turn on notifications – try again.';
  let id = thisPhoneId();
  if (!id) { id = randomKey(); try { localStorage.setItem(phoneKey(), id); } catch {} }
  await setDoc(doc(listRef, 'alertPhones', id), { token, uid: state.user?.uid || '', name: displayName(), updated: Timestamp.now() });
  return '';
}

/** Tokens change now and then: refresh this phone's once per app start. */
async function refreshPhoneToken() {
  const id = thisPhoneId();
  if (!id || !state.alertPhones?.[id] || pushProblem() || Notification.permission !== 'granted') return;
  try {
    const token = await phoneToken();
    if (token && token !== state.alertPhones[id].token) {
      await setDoc(doc(listRef, 'alertPhones', id), { token, updated: Timestamp.now() }, { merge: true });
    }
  } catch {}
}

/** Notification taps: "?prices=CODE" when the app opens, or a message from the service worker when it's already open. */
function openFromNotification(url) {
  let params = null;
  try { params = new URL(url, location.href).searchParams; } catch { return; }
  const code = params.get('prices') || '';
  if (code && /^[\w-]{3,40}$/.test(code)) openPriceSheet(code);
  else if (params.get('alerts')) openNotifications();
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type === 'open' && listRef) openFromNotification(e.data.url);
  });
}

// ---------- Settings: ⋯ → Household → Price alerts ----------

function openPriceAlerts() {
  let message = '';
  let busy = false;
  const sheet = openSheet({
    title: 'Price alerts',
    left: { label: 'Back' },
    render(body, s) {
      const st = alertSettings();
      const codes = new Set([...Object.keys(state.lookups || {}), ...listCodes()]);
      const watched = [...codes].filter(isWatched).map(code => {
        const l = state.lookups?.[code] || {};
        const name = l.name || resultFromData(pricesData, code)?.name || findKnownByBarcode(code)?.name || code;
        return { code, name, status: watchStatus(code), count: l.count || 0 };
      }).sort((a, b) => (b.status === 'on') - (a.status === 'on') || b.count - a.count || a.name.localeCompare(b.name));
      const saved = watched.filter(w => w.status !== 'list');
      const onList = watched.filter(w => w.status === 'list');
      const itemHTML = w => `
          <div class="watch-item"><button class="main" data-open="${esc(w.code)}"><bdi>${esc(w.name)}</bdi>
            <div class="sub">${w.status === 'on' ? '🔔 turned on by you' : w.status === 'list' ? 'on your list' : `looked up ${w.count}×`}</div></button>
            <button class="remove" data-remove="${esc(w.code)}">Remove</button></div>`;
      const on = thisPhoneOn();
      body.innerHTML = `
        <div class="group-title">This phone</div>
        <div class="form"><button class="action toggle" id="paPhone" ${busy ? 'disabled' : ''}>
          <div class="main"><div>Send me price alerts</div><div class="sub">${busy ? 'Asking iPhone…' : 'iPhone asks once to allow notifications'}</div></div>
          <span class="switch ${on ? 'on' : ''}"></span></button></div>
        <div class="footnote" id="paMsg">${esc(message || `Each phone turns this on for itself. Right now: ${alertPhonesLabel().replace(/^alerts go to /, '')}.`)}</div>

        <div class="group-title">When to alert</div>
        <div class="form">
          <div class="line"><span>Save after</span>
            <select id="paAfter">${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === st.after ? 'selected' : ''}>${n} lookup${n === 1 ? '' : 's'}</option>`).join('')}</select></div>
          <button class="action toggle" id="paSales"><div class="main"><div>Sales</div><div class="sub">2 for…, 1+1, % off – cheaper than the shelf price</div></div><span class="switch ${st.sales ? 'on' : ''}"></span></button>
          <button class="action toggle" id="paDrops"><div class="main"><div>Price drops</div><div class="sub">At least 5% below the lowest price of the last 30 days</div></div><span class="switch ${st.drops ? 'on' : ''}"></span></button>
        </div>
        <div class="footnote">Checked every morning after the stores' prices arrive (about 10:30). At most one notification a day, and never the same sale twice.</div>

        <div class="group-title">Saved products · ${saved.length}</div>
        <div class="form">${saved.length ? saved.map(itemHTML).join('')
          : `<div class="hist-row sub">Nothing yet. A product you open from 🔍 search or scan ${st.after === 1 ? 'once' : st.after + ' times'} is saved here for good – or add one yourself.</div>`}
          <button class="action" id="paAdd"><span class="ico">＋</span>Add a product</button></div>
        <div class="footnote">Lookups from everyone in the household count, and saved products stay until you remove them. Removing one stops it from being saved again – turn it back on from its prices.</div>
        ${onList.length ? `<div class="group-title">On your list now · ${onList.length}</div>
        <div class="form">${onList.map(itemHTML).join('')}</div>
        <div class="footnote">Watched while they're on the list. Look one up ${st.after === 1 ? 'once' : st.after + ' times'} (or tap 🔔) to keep it after it's bought.</div>` : ''}`;

      $('#paPhone', body).onclick = async () => {
        if (busy) return;
        busy = true; message = ''; s.refresh();
        const problem = await turnPhoneAlerts(!on);
        busy = false;
        message = problem || (!on ? 'Done – this phone will get price alerts.' : 'This phone won\'t get price alerts any more.');
        s.refresh();
      };
      const save = alerts => {
        state.household = { ...state.household, alerts };
        s.refresh();
        updateDoc(listRef, { alerts }).catch(() => {});
        saveReachedLookups();
      };
      $('#paAdd', body).onclick = () => openProductSearch({ title: 'Watch a product', onPick: (code, name) => {
        setWatch(code, name, true);
        message = '';
        s.refresh();
        showNotice(`🔔 Watching ${name || code} for deals`);
        setTimeout(hideNotice, 3000);
      } });
      $('#paAfter', body).onchange = e => save({ ...st, after: +e.target.value });
      $('#paSales', body).onclick = () => save({ ...st, sales: !st.sales });
      $('#paDrops', body).onclick = () => save({ ...st, drops: !st.drops });
      body.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => {
        const code = b.dataset.remove;
        setWatch(code, watched.find(w => w.code === code)?.name, false);
        s.refresh();
      });
      body.querySelectorAll('[data-open]').forEach(b => b.onclick = () => openPriceSheet(b.dataset.open));
    }
  });
  sheet.live = true;
  if (!pricesData) loadPrices().then(() => sheet.refresh());
}

// ---------- Notifications page: every price alert of the last 30 days, in full ----------
// "New" is per phone (localStorage), since the page is shared by the household.

const seenKey = () => `alertsSeen:${householdId}`;
const bannerKey = () => `alertsBannerHidden:${householdId}`;
const readLocal = k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const writeLocal = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const unreadAlerts = () => { const seen = readLocal(seenKey()); return (state.alertLog || []).filter(a => a.sent > seen); };

function renderAlertBanner() {
  const el = $('#alertBanner');
  if (!el) return;
  const unread = unreadAlerts();
  const hiddenUpTo = readLocal(bannerKey());
  if (!unread.length || unread[0].sent <= hiddenUpTo) { el.hidden = true; return; }
  const deals = unread.reduce((n, a) => n + (a.deals?.length || 0), 0);
  el.innerHTML = `<button class="ab-main" id="abOpen"><span>🔔</span><span><b>${deals} new deal${deals === 1 ? '' : 's'}</b> on products you watch</span><span class="ab-see">See</span></button>
    <button class="ab-x" id="abHide" aria-label="Hide">✕</button>`;
  el.hidden = false;
  $('#abOpen', el).onclick = () => openNotifications();
  $('#abHide', el).onclick = () => { writeLocal(bannerKey(), unread[0].sent); el.hidden = true; };
}

function alertDayLabel(iso) {
  const d = new Date(iso);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return day.toLocaleDateString('en-GB', { weekday: 'long' });
  return day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
}

function openNotifications() {
  const seenBefore = readLocal(seenKey());
  const sheet = openSheet({
    title: 'Notifications',
    left: { label: 'Close' },
    render(body) {
      const log = state.alertLog || [];
      if (!log.length) {
        body.innerHTML = `<div class="footnote" style="margin-top:24px">No price alerts yet. When a product you watch goes on sale or gets cheaper, it shows up here.</div>`;
        return;
      }
      let lastDay = '';
      body.innerHTML = log.map(a => {
        const day = alertDayLabel(a.sent);
        const head = day !== lastDay ? `<div class="group-title">${esc(day)}</div>` : '';
        lastDay = day;
        const time = new Date(a.sent).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        const deals = a.deals || [];
        return `${head}<div class="form alert-card ${a.sent > seenBefore ? 'new' : ''}">
          <div class="alert-head">${a.sent > seenBefore ? '<span class="new-dot"></span>' : ''}${esc(time)} · ${deals.length} deal${deals.length === 1 ? '' : 's'}</div>
          ${deals.map(d => `<button class="alert-deal" data-code="${esc(d.code || '')}">
            <span class="ad-ico">${d.kind === 'Sale' ? '🏷' : '📉'}</span>
            <div class="main"><div class="ad-kind ${d.kind === 'Sale' ? 'sale' : 'drop'}">${esc(d.kind || '')}</div>
              <div class="ad-name"><bdi>${esc(d.name || '')}</bdi></div><div class="ad-line">${esc(d.line || '')}</div></div>
            <span class="chev-r">›</span></button>`).join('')}
        </div>`;
      }).join('') + `<div class="footnote">Alerts are kept for 30 days.</div>`;
      body.querySelectorAll('[data-code]').forEach(b => b.onclick = () => b.dataset.code && openPriceSheet(b.dataset.code));
    }
  });
  sheet.live = true;
  // Opening the page counts as seeing everything on it.
  if (state.alertLog?.[0]) writeLocal(seenKey(), state.alertLog[0].sent);
  renderAlertBanner();
}

function openHouseholdSettings() {
  let pricesMessage = '';
  const sheet = openSheet({
    title: 'Household',
    full: true,
    right: { label: 'Done', action: s => s.close() },
    render(body, sheet) {
      const h = state.household || { name: '', members: [], memberInfo: {} };
      const clubStores = (pricesData?.stores || []).map(st => st.label);
      if (!pricesData && pricesUrl()) loadPrices().then(d => { if (d && body.isConnected) sheet.refresh(); });
      const members = h.members.map(uid => {
        const info = h.memberInfo[uid] || {};
        const me = uid === state.user?.uid;
        return `<div class="hist-row">
          <span class="dot" style="background:var(--accent)">${esc((info.name || '?').slice(0, 1).toUpperCase())}</span>
          <div class="main"><div>${esc(info.name || 'Member')}${me ? ' <span class="sub">(you)</span>' : ''}</div>
          <div class="sub">${esc(info.email || '')}</div></div>
        </div>`;
      }).join('');

      body.innerHTML = `
        <div class="group-title">Name</div>
        <div class="form add-cat">
          <input id="hhName" dir="auto" value="${esc(h.name)}" placeholder="Household name">
          <button class="link strong" id="hhSave">Save</button>
        </div>

        <div class="group-title">Invite someone</div>
        <div class="form invite">
          <div class="code">${esc(formatCode(h.inviteCode)) || '—'}</div>
          <button class="action" id="hhShare"><span class="ico">📤</span>Send the invite</button>
        </div>
        <div class="footnote">They open the app, create an account, tap "Join household" and type this code.</div>

        <div class="group-title">Members</div>
        <div class="form">${members || '<div class="hist-row sub">No members</div>'}</div>

        <div class="group-title">Store prices</div>
        <div class="form add-cat">
          <input id="hhPrices" value="${esc(h.pricesUrl || '')}" placeholder="Your prices link (from GitHub)" autocapitalize="off" autocorrect="off" inputmode="url">
          <button class="link strong" id="hhPricesSave">Save</button>
        </div>
        <div class="footnote" id="hhPricesMsg">${h.pricesUrl
          ? `Shared with everyone in this household. <a href="${esc(h.pricesUrl.replace(/prices\.json$/i, ''))}" target="_blank">Open the status page</a>`
          : 'Paste the link of your GitHub price page, e.g. https://yourname.github.io/groceries-prices/'}</div>

        ${clubStores.length ? `<div class="group-title">Store clubs</div>
        <div class="form">${clubStores.map(label => `
          <button class="action club-toggle" data-store="${esc(label)}">
            <span class="ico">${(h.clubs || []).includes(label) ? '✅' : '⬜️'}</span>${esc(label)} club member</button>`).join('')}
        </div>
        <div class="footnote">Tick the stores whose club you (or someone in your home) belong to. Their club deals then count when the app picks the best price.</div>` : ''}

        <div class="group-title">Price alerts</div>
        <div class="form"><button class="action" id="hhAlerts"><span class="ico">🔔</span>Price alerts${thisPhoneOn() ? ' <span class="sub" style="margin-left:auto">On for this phone</span>' : ''}</button></div>
        <div class="footnote">A notification when something you keep looking up goes on sale or gets cheaper.</div>

        <div class="group-title">Siri & Shortcuts</div>
        <div class="form">
          ${h.voiceKey ? `
          <div class="copy-field"><span class="k">Add link</span><code id="vUrl">${esc(voiceUrl())}</code><button data-copy="vUrl">Copy</button></div>
          <div class="copy-field"><span class="k">Key</span><code id="vKey">${esc(h.voiceKey)}</code><button data-copy="vKey">Copy</button></div>
          <button class="action" id="vHow"><span class="ico">📖</span>How to set up "Hey Siri, Groceries"</button>
          <button class="action" id="vNew"><span class="ico">🔄</span>Replace the key (stops the old shortcut)</button>`
          : `<button class="action" id="vNew"><span class="ico">🎙️</span>Turn on adding with Siri</button>`}
        </div>
        <div class="footnote">${h.voiceKey
          ? 'Anyone with this link and key can only add items to your list – not see or change it. Things said to Siri show up as items the next time the app is open.'
          : 'Say "Hey Siri, Groceries", then "milk" – and it\'s on the list. Turning this on creates a private add link for this household.'}</div>

        <div class="group-title">Account</div>
        <div class="form">
          <div class="hist-row"><div class="main"><div>${esc(displayName())}</div><div class="sub">${esc(state.user?.email || '')}</div></div></div>
          <button class="action" id="hhOut"><span class="ico">🚪</span>Sign out</button>
          <button class="action danger" id="hhLeave"><span class="ico">↩️</span>Leave this household</button>
        </div>
        <div class="footnote">Leaving removes you from this list. The others keep it. You can join again with the code.</div>`;

      body.querySelectorAll('.club-toggle').forEach(btn => btn.onclick = async () => {
        const label = btn.dataset.store;
        const on = !(state.household.clubs || []).includes(label);
        state.household = { ...state.household, clubs: on
          ? [...(state.household.clubs || []), label]
          : (state.household.clubs || []).filter(c => c !== label) };
        sheet.refresh();
        await updateDoc(listRef, { clubs: on ? arrayUnion(label) : arrayRemove(label) });
      });
      body.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
        try { await navigator.clipboard.writeText($('#' + b.dataset.copy, body).textContent); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); } catch {}
      });
      $('#vNew', body).onclick = async () => {
        if (h.voiceKey && !confirm('Replace the key? The current Siri shortcut stops working until you paste the new key into it.')) return;
        const key = randomKey();
        state.household = { ...state.household, voiceKey: key };
        sheet.refresh();
        await updateDoc(listRef, { voiceKey: key });
        if (!h.voiceKey) openSiriSetup();
      };
      $('#hhAlerts', body).onclick = () => openPriceAlerts();
      const how = $('#vHow', body);
      if (how) how.onclick = () => openSiriSetup();
      $('#hhSave', body).onclick = () => {
        const name = trim($('#hhName', body).value);
        if (name) updateDoc(listRef, { name });
      };
      if (pricesMessage) $('#hhPricesMsg', body).textContent = pricesMessage;
      $('#hhPricesSave', body).onclick = async () => {
        let url = trim($('#hhPrices', body).value);
        if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
        const show = text => { pricesMessage = text; const m = $('#hhPricesMsg', sheet.body); if (m) m.textContent = text; };
        state.household = { ...state.household, pricesUrl: url };
        pricesData = null;
        show(url ? 'Checking the link…' : 'Store prices turned off.');
        await updateDoc(listRef, { pricesUrl: url });
        if (!url) return;
        const data = await loadPrices();
        show(data
          ? `✓ Works: ${Object.keys(data.items).length.toLocaleString()} products from ${data.stores.length} stores.`
          : "Saved, but the prices couldn't be loaded yet. Check the link, or wait for the first daily run on GitHub.");
      };
      $('#hhShare', body).onclick = async () => {
        const text = inviteMessage();
        try {
          if (navigator.share) await navigator.share({ text });
          else { await navigator.clipboard.writeText(text); alert('The invite was copied. Paste it in any message.'); }
        } catch {}
      };
      $('#hhOut', body).onclick = () => signOut(auth);
      $('#hhLeave', body).onclick = async () => {
        if (!confirm(`Leave "${h.name}"? You'll stop seeing this list.`)) return;
        const uid = state.user.uid;
        try {
          stopListening();
          await updateDoc(listRef, 'members', arrayRemove(uid), new FieldPath('memberInfo', uid), deleteField());
          forgetHousehold();
          showHouseholdScreen();
        } catch (err) {
          showError(friendlyAuthError(err));
        }
      };
    }
  });
  sheet.live = true;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

renderBottom();

if (firebaseConfig.apiKey === 'PASTE-HERE') {
  listEl.innerHTML = `<div class="empty"><div class="big">🔧</div><h3>Almost there</h3>Paste your Firebase web settings into <b>config.js</b> (see the setup guide).</div>`;
} else {
  onAuthStateChanged(auth, async user => {
    // The old version signed in anonymously; those sessions need a real account now.
    if (user?.isAnonymous) { await signOut(auth); return; }
    state.user = user;
    if (!user) { stopListening(); resetState(); showAuthScreen(); return; }

    // Open straight away if this phone knows the household (also works offline)…
    const known = savedHousehold();
    if (known) { start(known); return; }

    // …otherwise look it up.
    try {
      const snap = await getDoc(userDoc(user.uid));
      const id = snap.data()?.householdId;
      if (id) { rememberHousehold(id); start(id); }
      else showHouseholdScreen();
    } catch {
      showHouseholdScreen();
    }
  });
}

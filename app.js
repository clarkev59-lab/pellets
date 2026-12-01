'use strict';

/* =====================================================================
   Stock pellets — PWA 100 % locale (localStorage), aucune dépendance.
   Modèle : une liste d'événements
     open      : un sac ouvert  (ts, brand, price, tempExt, tempInt, note, noDeduct?)
     delivery  : livraison      (ts, bags, total, pricePerBag, note)
     adjust    : ajustement     (ts, delta, note)
   Stock = stock initial + livraisons + ajustements − sacs ouverts (hors sac initial).
   ===================================================================== */

const KEY = 'pellets.v1';
const DAY = 86400000;
const HOUR = 3600000;

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const num = (v) => {
  if (v == null || String(v).trim() === '') return null;
  const n = parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const round = (n, d = 2) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

let S = load();
let tab = 'home';
let locked = false;
let ignorePop = false;
let deferredInstall = null;
let toastTimer = null;
let weatherBusy = false;
let weather = (() => {
  try { return JSON.parse(localStorage.getItem('pellets.weather')) || null; } catch (e) { return null; }
})();

/* ---------------------------- Persistance ---------------------------- */
function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.events) && d.settings) return d;
    }
  } catch (e) { /* ignore */ }
  return null;
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(S));
  } catch (e) {
    toast("Impossible d'enregistrer (stockage plein ou bloqué).");
  }
}

/* ----------------------------- Formats ------------------------------- */
const thisYear = () => new Date().getFullYear();
function fmtDate(ts, long = false) {
  const d = new Date(ts);
  const o = long
    ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
    : { weekday: 'short', day: 'numeric', month: 'short' };
  if (!long && d.getFullYear() !== thisYear()) o.year = 'numeric';
  return d.toLocaleDateString('fr-FR', o);
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const fmtDT = (ts) => `${fmtDate(ts)} · ${fmtTime(ts)}`;
const fmtShort = (ts) => new Date(ts).toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' });

function fmtDur(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mi = m % 60;
  if (d > 0) return `${d} j ${h} h`;
  if (h > 0) return `${h} h ${String(mi).padStart(2, '0')}`;
  return `${mi} min`;
}
const fmtEur = (n) => (n == null ? '—' : n.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' }));
const fmtNum = (n, d = 1) => (n == null || Number.isNaN(n) ? '—' : n.toLocaleString('fr-FR', { maximumFractionDigits: d }));
const fmtTemp = (t) => (t == null ? '' : `${fmtNum(t, 1)} °C`);

function toLocalInput(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fromInput(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}
const ymd = (ts) => toLocalInput(ts).slice(0, 10);

/* ------------------------------ Calculs ------------------------------ */
/* --------------------------- Planning du poêle --------------------------- */
// days : 0 = dimanche … 6 = samedi
const DEFAULT_SCHEDULE = [
  { days: [1, 2, 3, 4, 5], from: '05:30', to: '10:00', temp: 18 },
  { days: [1, 2, 3, 4, 5], from: '16:30', to: '21:00', temp: 19 },
  { days: [0, 6], from: '08:30', to: '13:00', temp: 19 }
];
const schedule = () => (S.settings.schedule && S.settings.schedule.length ? S.settings.schedule : DEFAULT_SCHEDULE);
const bagKg = () => (S.settings.bagKg > 0 ? S.settings.bagKg : 15);
const toMin = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
const atMin = (d, min) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, min).getTime();
const fmtH = (ms) => (ms == null ? '—' : `${fmtNum(ms / HOUR, 1)} h`);

// Durée (ms) pendant laquelle le poêle est programmé entre a et b
function stoveMs(a, b) {
  if (!(b > a)) return 0;
  const sched = schedule();
  let total = 0;
  const d = new Date(a);
  d.setHours(0, 0, 0, 0);
  while (d.getTime() < b) {
    const dow = d.getDay();
    for (const p of sched) {
      if (!p.days.includes(dow)) continue;
      const lo = Math.max(a, atMin(d, toMin(p.from)));
      const hi = Math.min(b, atMin(d, toMin(p.to)));
      if (hi > lo) total += hi - lo;
    }
    d.setDate(d.getDate() + 1);
  }
  return total;
}

function weeklyStoveMs() {
  return schedule().reduce((t, p) => t + p.days.length * (toMin(p.to) - toMin(p.from)) * 60000, 0);
}

// Instant où `need` ms de chauffe supplémentaires seront écoulées à partir de `from`
function timeAfterStoveMs(from, need) {
  const sched = schedule();
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  let acc = 0;
  for (let i = 0; i < 1500; i++) {
    const dow = d.getDay();
    const ivs = sched.filter((p) => p.days.includes(dow))
      .map((p) => [atMin(d, toMin(p.from)), atMin(d, toMin(p.to))])
      .sort((x, y) => x[0] - y[0]);
    for (const [s, e] of ivs) {
      const lo = Math.max(from, s);
      if (e > lo) {
        const len = e - lo;
        if (acc + len >= need) return lo + (need - acc);
        acc += len;
      }
    }
    d.setDate(d.getDate() + 1);
  }
  return null;
}

function daysLabel(days) {
  const k = [...days].sort().join(',');
  if (k === '1,2,3,4,5') return 'Lun – ven';
  if (k === '0,6') return 'Sam – dim';
  const n = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];
  return days.map((x) => n[x]).join(', ');
}

function opens() {
  return S.events.filter((e) => e.type === 'open').sort((a, b) => a.ts - b.ts);
}

function bags() {
  const o = opens();
  return o.map((e, i) => ({ ev: e, n: i + 1, start: e.ts, end: o[i + 1] ? o[i + 1].ts : null }));
}

function stockNow() {
  let s = Number(S.settings.initialStock) || 0;
  for (const e of S.events) {
    if (e.type === 'delivery') s += Number(e.bags) || 0;
    else if (e.type === 'adjust') s += Number(e.delta) || 0;
    else if (e.type === 'open' && !e.noDeduct) s -= 1;
  }
  return s;
}

function defaultBagPrice() {
  const s = S.settings;
  return s.palettePrice > 0 && s.bagsPerPalette > 0 ? s.palettePrice / s.bagsPerPalette : null;
}

// Prix du sac « du moment » : dernière livraison connue, sinon prix de la palette des réglages.
function currentBagPrice() {
  let best = null;
  for (const e of S.events) {
    if (e.type === 'delivery' && e.pricePerBag != null && e.ts <= Date.now() && (!best || e.ts > best.ts)) best = e;
  }
  return best ? best.pricePerBag : defaultBagPrice();
}

const bagPrice = (ev) => (ev.price != null ? ev.price : defaultBagPrice());
const lastBrand = () => {
  const o = opens();
  for (let i = o.length - 1; i >= 0; i--) if (o[i].brand) return o[i].brand;
  return S.settings.brand || '';
};

function computeStats() {
  const now = Date.now();
  const bl = bags();
  bl.forEach((b) => {
    const w = wxStats(b.start, b.end || now);
    b.t = w ? w.avg : null;
    b.dju = w ? w.dju : null;
  });
  const done = bl.filter((b) => b.end != null);
  const durs = done.map((b) => b.end - b.start);
  const avg = mean(durs);
  const recent = durs.slice(-10);
  const avgRecent = recent.length >= 3 ? mean(recent) : avg;
  const stock = stockNow();
  const cur = bl[bl.length - 1] || null;

  // Heures de chauffe (selon le planning du poêle) consommées par chaque sac terminé
  const hDurs = done.map((b) => stoveMs(b.start, b.end)).filter((h) => h > 30 * 60000);
  const avgH = mean(hDurs);
  const recentH = hDurs.slice(-10);
  const avgHRecent = recentH.length >= 3 ? mean(recentH) : avgH;
  const weeklyH = weeklyStoveMs();
  const curH = cur ? stoveMs(cur.start, now) : 0;

  let remaining = null;
  let endDate = null;
  let byPlanning = false;
  if (avgHRecent && cur && weeklyH > 0) {
    const need = Math.max(0, stock) * avgHRecent + Math.max(0, avgHRecent - curH);
    const t = timeAfterStoveMs(now, need);
    if (t != null) { endDate = t; remaining = t - now; byPlanning = true; }
  }
  if (!byPlanning && avgRecent && cur) {
    const curLeft = Math.max(0, avgRecent - (now - cur.start));
    remaining = Math.max(0, stock) * avgRecent + curLeft;
    endDate = now + remaining;
  }

  // Prévision selon la météo : consommation par degré-jour (10 derniers sacs) × degrés-jours attendus
  const doneW = done.filter((b) => b.dju != null).slice(-10);
  const sumDju = doneW.reduce((s, b) => s + b.dju, 0);
  const kgPerDju = doneW.length >= 3 && sumDju >= 8 ? (doneW.length * bagKg()) / sumDju : null;
  let endMode = byPlanning ? 'planning' : 'simple';
  if (kgPerDju && cur && WX.clim) {
    const curKg = Math.min(bagKg(), (cur.dju || 0) * kgPerDju);
    let kg = Math.max(0, stock) * bagKg() + (bagKg() - curKg);
    const d0 = new Date(now);
    d0.setHours(0, 0, 0, 0);
    for (let i = 1; i <= 1800 && kg > 0; i++) {
      const day = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + i, 12);
      const tc = climT(day.getTime());
      if (tc == null) continue;
      kg -= kgPerDju * Math.max(0, DJU_BASE - tc);
      if (kg <= 0) { endDate = day.getTime(); remaining = endDate - now; endMode = 'meteo'; }
    }
  }

  const prices = bl.map((b) => bagPrice(b.ev)).filter((p) => p != null);
  const totalCost = prices.length ? prices.reduce((a, b) => a + b, 0) : null;
  const avgPrice = prices.length ? totalCost / prices.length : null;
  const unitNow = currentBagPrice();
  const perWeek = avg ? (7 * DAY) / avg : null;
  const perMonth = avg ? (30.44 * DAY) / avg : null;

  return {
    now, bl, done, durs, avg, avgRecent, stock, cur, remaining, endDate,
    avgH, curH, weeklyH, byPlanning, endMode, kgPerDju,
    kgPerH: avgH ? bagKg() / (avgH / HOUR) : null,
    min: durs.length ? Math.min(...durs) : null,
    max: durs.length ? Math.max(...durs) : null,
    w7: bl.filter((b) => b.start > now - 7 * DAY).length,
    w30: bl.filter((b) => b.start > now - 30 * DAY).length,
    perWeek, perMonth,
    totalCost, avgPrice, unitNow,
    costMonth: perMonth && unitNow != null ? perMonth * unitNow : null,
    stockValue: unitNow != null ? Math.max(0, stock) * unitNow : null,
    since: bl.length ? bl[0].start : null
  };
}

/* ------------------------------ Météo -------------------------------- */
async function fetchTempExt() {
  const { lat, lon } = S.settings;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m`, { signal: ctl.signal });
    const j = await r.json();
    const v = j && j.current && j.current.temperature_2m;
    return typeof v === 'number' ? round(v, 1) : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ----------------- Historique météo (Open-Meteo, gratuit, sans clé) -----------------
   WX.h    : températures horaires { 'YYYY-MM-DDTHH': °C } (heure locale)
   WX.clim : température moyenne par jour de l'année (2 dernières années), pour la prévision
   DJU     : degrés-jours de chauffe, base 18 °C = Σ max(0, 18 − T) / 24 par heure                */
let WX = (() => {
  try {
    const x = JSON.parse(localStorage.getItem('pellets.wx'));
    if (x && x.h) return x;
  } catch (e) { /* ignore */ }
  return { h: {}, recentAt: 0, clim: null };
})();
let wxBusy = false;
let climBusy = false;
let wxTriedAt = 0;
const DJU_BASE = 18;
const p2 = (n) => String(n).padStart(2, '0');
const hourKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}`;
};
const floorHour = (ts) => { const d = new Date(ts); d.setMinutes(0, 0, 0); return d.getTime(); };
const CAL = (() => {
  const a = [];
  for (let d = new Date(2001, 0, 1); d.getFullYear() === 2001; d.setDate(d.getDate() + 1)) a.push(`${p2(d.getMonth() + 1)}-${p2(d.getDate())}`);
  return a;
})();

function saveWx() {
  try { localStorage.setItem('pellets.wx', JSON.stringify(WX)); } catch (e) { /* ignore */ }
}

function fetchJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  return fetch(url, { signal: ctl.signal })
    .then((r) => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
    .finally(() => clearTimeout(timer));
}

// Moyenne de température et DJU sur [a, b] (pondérés par le temps passé dans chaque heure)
function wxStats(a, b) {
  if (!(b > a)) return null;
  let sumT = 0;
  let sumW = 0;
  let dju = 0;
  for (let h = floorHour(a); h < b; h += HOUR) {
    const w = Math.min(b, h + HOUR) - Math.max(a, h);
    if (w <= 0) continue;
    const t = WX.h[hourKey(h)];
    if (t == null) continue;
    sumT += t * w;
    sumW += w;
    dju += (Math.max(0, DJU_BASE - t) * w) / DAY;
  }
  const cov = sumW / (b - a);
  if (cov < 0.8) return null;
  return { avg: sumT / sumW, dju: dju / cov, cov };
}

function ensureWeather() {
  ensureWeatherHistory();
  ensureClimate();
}

function ensureWeatherHistory(force) {
  if (!S || wxBusy) return;
  const o = opens();
  if (!o.length) return;
  const now = Date.now();
  if (!force && now - wxTriedAt < 10 * 60000) return;

  const start = floorHour(o[0].ts);
  const last = floorHour(now) - HOUR;
  const today0 = new Date(now);
  today0.setHours(0, 0, 0, 0);
  const cut = today0.getTime() - 9 * DAY; // avant : archive ; après : prévisions « passées »
  let missOld = false;
  let missNew = false;
  for (let h = start; h <= last; h += HOUR) {
    if (WX.h[hourKey(h)] == null) {
      if (h < cut) missOld = true; else missNew = true;
      if (missOld && missNew) break;
    }
  }
  const stale = now - (WX.recentAt || 0) > 2 * HOUR;
  if (!missOld && !missNew && !stale) return;

  wxBusy = true;
  wxTriedAt = now;
  const base = `latitude=${S.settings.lat}&longitude=${S.settings.lon}&hourly=temperature_2m&timezone=Europe%2FParis`;
  const jobs = [];
  if (missOld) jobs.push(fetchJson(`https://archive-api.open-meteo.com/v1/archive?${base}&start_date=${ymd(start)}&end_date=${ymd(cut - DAY)}`));
  jobs.push(fetchJson(`https://api.open-meteo.com/v1/forecast?${base}&past_days=10&forecast_days=1`));

  Promise.all(jobs)
    .then((res) => {
      const nowKey = hourKey(Date.now());
      for (const j of res) {
        const t = j && j.hourly && j.hourly.time;
        const v = j && j.hourly && j.hourly.temperature_2m;
        if (!t || !v) continue;
        for (let i = 0; i < t.length; i++) {
          const k = String(t[i]).slice(0, 13);
          if (v[i] != null && k <= nowKey) WX.h[k] = v[i];
        }
      }
      WX.recentAt = Date.now();
      saveWx();
    })
    .catch(() => { /* hors ligne : on réessaiera */ })
    .finally(() => {
      wxBusy = false;
      if (S && ['home', 'history', 'stats'].includes(tab) && !$('.sheet-wrap')) render();
    });
}

function buildClim(j) {
  const t = j && j.daily && j.daily.time;
  const v = j && j.daily && j.daily.temperature_2m_mean;
  if (!t || !v) return null;
  const sum = {};
  const cnt = {};
  t.forEach((d, i) => {
    if (v[i] == null) return;
    const k = String(d).slice(5);
    sum[k] = (sum[k] || 0) + v[i];
    cnt[k] = (cnt[k] || 0) + 1;
  });
  const raw = CAL.map((k) => (cnt[k] ? sum[k] / cnt[k] : null));
  const n = CAL.length;
  const out = {};
  let ok = 0;
  CAL.forEach((k, i) => {
    let s = 0;
    let c = 0;
    for (let o = -3; o <= 3; o++) {
      const x = raw[(i + o + n) % n];
      if (x != null) { s += x; c++; }
    }
    if (c) { out[k] = round(s / c, 2); ok++; }
  });
  return ok > 300 ? out : null;
}

function ensureClimate() {
  if (!S || climBusy) return;
  if (WX.clim && Date.now() - WX.clim.at < 30 * DAY) return;
  climBusy = true;
  const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${S.settings.lat}&longitude=${S.settings.lon}`
    + `&start_date=${ymd(Date.now() - 730 * DAY)}&end_date=${ymd(Date.now() - 8 * DAY)}&daily=temperature_2m_mean&timezone=Europe%2FParis`;
  fetchJson(url)
    .then((j) => {
      const d = buildClim(j);
      if (d) { WX.clim = { at: Date.now(), d }; saveWx(); }
    })
    .catch(() => { /* ignore */ })
    .finally(() => {
      climBusy = false;
      if (S && tab === 'stats' && !$('.sheet-wrap')) render();
    });
}

// Température « normale » d'un jour (moyenne des 2 dernières années à la même date)
function climT(ts) {
  const d = WX.clim && WX.clim.d;
  if (!d) return null;
  const dt = new Date(ts);
  let k = `${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`;
  if (k === '02-29') k = '02-28';
  return d[k] != null ? d[k] : null;
}

// Température extérieure « en direct » affichée sur l'accueil (cache 15 min)
function refreshWeather(force) {
  if (!S || weatherBusy) return;
  if (!force && weather && Date.now() - weather.ts < 15 * 60000) return;
  weatherBusy = true;
  fetchTempExt().then((t) => {
    weatherBusy = false;
    if (t == null) { if (force) toast('Météo indisponible (pas de connexion ?)'); return; }
    weather = { t, ts: Date.now() };
    try { localStorage.setItem('pellets.weather', JSON.stringify(weather)); } catch (e) { /* ignore */ }
    if (tab === 'home' && !$('.sheet-wrap')) render();
  });
}

// Dernière température intérieure saisie (valable 12 h pour pré-remplir un nouveau sac)
function recentTempInt() {
  const l = S.settings.lastTempInt;
  return l && Date.now() - l.ts < 12 * HOUR ? l.t : null;
}

function attachExtTemp(id) {
  fetchTempExt().then((t) => {
    if (t == null || !S) return;
    const e = S.events.find((x) => x.id === id);
    if (e && e.tempExt == null) {
      e.tempExt = t;
      save();
      render();
    }
  });
}

/* ------------------------------ Actions ------------------------------ */
function addOpen() {
  if (locked) return;
  if (stockNow() <= 0 && !confirm('Le stock est à 0. Ouvrir un sac quand même ?')) return;
  const ev = {
    id: uid(), type: 'open', ts: Date.now(),
    brand: lastBrand(), price: currentBagPrice(),
    tempExt: weather && Date.now() - weather.ts < 30 * 60000 ? weather.t : null,
    tempInt: recentTempInt(), note: ''
  };
  S.events.push(ev);
  save();
  locked = true;
  setTimeout(() => { locked = false; render(); }, 2000);
  if (navigator.vibrate) navigator.vibrate(30);
  render();
  const n = bags().find((b) => b.ev.id === ev.id).n;
  toast(`Sac n°${n} ouvert · reste ${stockNow()}`, [
    { label: 'Annuler', fn: () => { removeEvent(ev.id); toast('Appui annulé'); } },
    { label: 'Détails', fn: () => editSheet(ev.id) }
  ], 7000);
  if (ev.tempExt == null) attachExtTemp(ev.id);
}

function removeEvent(id) {
  S.events = S.events.filter((e) => e.id !== id);
  save();
  locked = false;
  render();
}

function undoLast() {
  const cand = opens().filter((e) => !e.noDeduct);
  const last = cand[cand.length - 1];
  if (!last) { toast('Aucun appui à annuler.'); return; }
  const n = bags().find((b) => b.ev.id === last.id).n;
  if (!confirm(`Annuler le sac n°${n} ouvert le ${fmtDT(last.ts)} ?`)) return;
  removeEvent(last.id);
  toast(`Sac n°${n} annulé · stock : ${stockNow()}`);
}

/* ------------------------------- Rendu ------------------------------- */
const ICON = {
  back: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  flame: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c3 4 6 6.5 6 10.5A6 6 0 0 1 6 13.5C6 10 8 8.5 9 6c1 2 2 2.5 3 3z"/></svg>',
  gear: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>',
  undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>',
  cloud: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18a4 4 0 1 1 .9-7.9A5.5 5.5 0 0 1 18.5 12 3 3 0 0 1 17 18z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg>'
};
let hfilter = 'all';
let chartMode = 'bags';

// Flammes floues de l'arrière-plan (créées une fois)
function drawFlame() {
  const el = $('#flame');
  if (!el || el.childElementCount) return;
  const pal = ['#eeab91', '#e0683a', '#ffb27a', '#c7502a', '#8a3218', '#ffd2a6'];
  const rows = [[-120, -160, 420, 380, 0, .55, 70, -20], [-40, -60, 260, 300, 1, .7, 55, -25], [10, 20, 150, 210, 2, .55, 38, -15], [180, -120, 260, 200, 3, .45, 60, 10], [220, 140, 200, 260, 4, .35, 60, 20], [40, 40, 70, 110, 5, .45, 24, -10]];
  el.innerHTML = rows.map(([x, y, w, h, c, o, b, r]) => `<i style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${pal[c]};opacity:${o};filter:blur(${b}px);transform:rotate(${r}deg)"></i>`).join('');
}

function render() {
  document.body.classList.toggle('onboarding', !S);
  drawFlame();
  const v = $('#view');
  if (!S) { document.body.className = 'onboarding tab-home'; v.innerHTML = renderSetup(); return; }
  ['home', 'history', 'stats', 'settings'].forEach((t) => document.body.classList.toggle('tab-' + t, t === tab));
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  const sb = $('.sacbtn');
  if (sb) sb.disabled = locked;
  const views = { home: renderHome, history: renderHistory, stats: renderStats, settings: renderSettings };
  v.innerHTML = (views[tab] || renderHome)();
}

const pageTop = (title) => `<div class="top"><button class="round" data-tab="home" aria-label="Retour à l'accueil">${ICON.back}</button><span class="title">${esc(title)}</span><span class="spacer"></span></div>`;

function renderSetup() {
  return `
    <div class="top"><span class="round">${ICON.flame}</span><span></span></div>
    <h1>Bienvenue</h1>
    <p class="muted">Quelques infos pour démarrer. Tout est modifiable ensuite et reste enregistré sur ce téléphone.</p>
    <form data-form="setup" class="card setup">
      <label>Sacs en stock (non ouverts)
        <input type="number" name="stock" inputmode="numeric" min="0" step="1" value="85" required>
      </label>
      <label>Sac en cours : ouvert le
        <input type="datetime-local" name="ts" value="${toLocalInput(Date.now())}" required>
      </label>
      <div class="two">
        <label>Prix d'une palette (€)
          <input type="number" name="palettePrice" inputmode="decimal" step="any" min="0" placeholder="ex. 340">
        </label>
        <label>Sacs par palette
          <input type="number" name="bpp" inputmode="numeric" step="1" min="1" placeholder="ex. 65">
        </label>
      </div>
      <p class="hint">Sert à calculer le prix par sac et le coût. Optionnel : modifiable plus tard dans Réglages.</p>
      <label>Marque / lot (optionnel)
        <input name="brand" autocomplete="off" placeholder="ex. DINplus">
      </label>
      <button class="primary">Commencer</button>
    </form>`;
}

// Chiffres en points (5 × 7)
const GLYPH = { 0: '01110100011001110101110011000101110', 1: '00100011000010000100001000010001110', 2: '01110100010000100010001000100011111', 3: '11110000010000101110000010000111110', 4: '00010001100101010010111110001000010', 5: '11111100001111000001000011000101110', 6: '00110010001000011110100011000101110', 7: '11111000010001000100010000100001000', 8: '01110100011000101110100011000101110', 9: '01110100011000101111000010001001100', '-': '00000000000000011111000000000000000' };
function dotNumber(n) {
  return String(n).split('').map((ch) => `<div class="digit">${(GLYPH[ch] || GLYPH[0]).split('').map((b) => `<span${b === '1' ? ' class="on"' : ''}></span>`).join('')}</div>`).join('');
}

// Demi-cercle : part d'un sac moyen
function gauge(p, label) {
  const q = Math.max(0, Math.min(1, p || 0));
  const x = (50 - 40 * Math.cos(Math.PI * q)).toFixed(1);
  const y = (55 - 40 * Math.sin(Math.PI * q)).toFixed(1);
  const arc = q > 0.005 ? `<path d="M10 55 A40 40 0 0 1 ${x} ${y}" fill="none" stroke="var(--hot)" stroke-width="9" stroke-linecap="round"/>` : '';
  return `<svg width="176" height="106" viewBox="0 0 100 60" role="img" aria-label="${esc(label)}">
    <path d="M10 55 A40 40 0 0 1 90 55" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="9" stroke-linecap="round"/>${arc}
    <text x="50" y="53" text-anchor="middle" font-size="20" font-weight="600" fill="#f4ebe3" font-family="Inter, system-ui, sans-serif">${p == null ? '—' : Math.round(p * 100) + ' %'}</text>
  </svg>`;
}

function renderHome() {
  const st = computeStats();
  const stock = st.stock;
  const cur = st.cur;
  const days = st.remaining != null ? Math.round(st.remaining / DAY) : null;

  // Semaine en cours (lundi → dimanche) : point si un sac a été ouvert ce jour-là
  const ws = weekStart(st.now);
  const today = ymd(st.now);
  const opened = new Set(st.bl.map((b) => ymd(b.start)));
  const names = ['lun', 'mar', 'mer', 'jeu', 'ven', 'sam', 'dim'];
  const week = names.map((n, i) => {
    const d = new Date(ws);
    d.setDate(d.getDate() + i);
    const k = ymd(d.getTime());
    return `<div class="d${k === today ? ' today' : ''}${opened.has(k) ? ' has' : ''}"><span class="n">${d.getDate()}</span><span>${n}</span><span class="pt"></span></div>`;
  }).join('');

  let bagHtml;
  if (cur) {
    let p = null;
    let pLabel = 'Part d\'un sac moyen disponible dès le 2ᵉ sac';
    if (st.avg) {
      const el = st.avgH ? st.curH : st.now - cur.start;
      const ref = st.avgH || st.avg;
      p = el / ref;
      pLabel = `${Math.round(p * 100)} % d'un sac moyen`;
    }
    bagHtml = `
      <section class="card bag">
        <div class="left">
          ${gauge(p, pLabel)}
          <button class="pill" data-act="undo">${ICON.undo}Annuler le dernier sac</button>
        </div>
        <div class="right">
          <span class="k">Sac n°${cur.n} en cours</span>
          <span class="big" data-since="${cur.start}">${fmtDur(st.now - cur.start)}</span>
          <span class="sub">ouvert ${esc(fmtDT(cur.start).replace(' · ', ' '))}<br>${fmtH(st.curH)} de chauffe</span>
          ${st.avg ? '' : '<span class="sub">La moyenne apparaîtra dès le 2ᵉ sac.</span>'}
        </div>
      </section>`;
  } else {
    bagHtml = `<section class="card"><p class="muted">Aucun sac ouvert pour l'instant. Touche « + Sac » quand tu en ouvres un.</p></section>`;
  }

  return `
    <div class="top">
      <span class="round">${ICON.flame}</span>
      <button class="round" data-tab="settings" aria-label="Réglages">${ICON.gear}</button>
    </div>
    <section class="hero">
      <div class="dots${stock <= 0 ? ' warn' : ''}" role="img" aria-label="${stock} sacs en stock">${dotNumber(stock)}</div>
      <span class="lbl">${Math.abs(stock) > 1 ? 'sacs' : 'sac'} en stock</span>
      ${st.endDate ? `<span class="chip">Fin estimée : ${esc(fmtDate(st.endDate))} · ≈ ${days} j</span>` : ''}
    </section>
    <div class="week" aria-label="Sacs ouverts cette semaine">${week}</div>
    ${bagHtml}
    <div class="grid2">
      <button class="tile" data-act="weather" aria-label="Actualiser la température extérieure">
        <span class="l">${ICON.cloud}Dehors</span>
        <span class="v">${weather ? `${fmtNum(weather.t, 1)}<small> °C</small>` : '…'}</span>
        <span class="s">${weather ? `relevé à ${esc(fmtTime(weather.ts))}` : 'touche pour actualiser'}</span>
      </button>
      <div class="tile">
        <span class="l">${ICON.clock}Sac moyen</span>
        <span class="v">${st.avg ? esc(fmtDur(st.avg)) : '—'}</span>
        <span class="s">${st.avgH ? `${fmtH(st.avgH)} de chauffe` : 'dès le 2ᵉ sac'}</span>
      </div>
    </div>`;
}

const monthName = (ts) => {
  const d = new Date(ts);
  const s = d.toLocaleDateString('fr-FR', d.getFullYear() === thisYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const plural = (n, w) => `${n} ${w}${Math.abs(n) > 1 ? 's' : ''}`;

function renderHistory() {
  const st = computeStats();
  const map = new Map(st.bl.map((b) => [b.ev.id, b]));
  const types = hfilter === 'open' ? ['open'] : hfilter === 'adjust' ? ['adjust'] : ['open', 'adjust'];
  const evs = S.events.filter((e) => types.includes(e.type)).sort((a, b) => b.ts - a.ts);
  const seg = `<div class="seg" role="tablist">${[['all', 'Tout'], ['open', 'Sacs'], ['adjust', 'Ajustements']].map(([k, l]) => `<button data-hfilter="${k}" class="${hfilter === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  if (!evs.length) return `${pageTop('Historique')}${seg}<p class="muted">Rien pour l'instant.</p>`;

  const groups = [];
  for (const e of evs) {
    const d = new Date(e.ts);
    const k = `${d.getFullYear()}-${d.getMonth()}`;
    if (!groups.length || groups[groups.length - 1].k !== k) groups.push({ k, ts: e.ts, items: [] });
    groups[groups.length - 1].items.push(e);
  }

  const row = (e) => {
    if (e.type === 'open') {
      const b = map.get(e.id);
      const fin = b.end != null;
      const heat = fmtH(stoveMs(b.start, fin ? b.end : st.now));
      const t = b.t != null ? fmtTemp(b.t) : (e.tempExt != null ? fmtTemp(e.tempExt) : '');
      const sub = [fin ? '' : 'En cours', `${heat} de chauffe`, t, e.brand || ''].filter(Boolean).join(' · ');
      let tag = '';
      if (!fin) tag = '<span class="tag tag-cur">en cours</span>';
      else if (st.avg && st.done.length > 1) {
        const p = Math.round(((b.end - b.start - st.avg) / st.avg) * 100);
        if (Math.abs(p) >= 1) tag = `<span class="tag ${p > 0 ? 'tag-up' : 'tag-down'}">${p > 0 ? '▲ +' : '▼ −'}${Math.abs(p)} %</span>`;
      }
      return `<button class="row" data-edit="${e.id}">
        <span class="badge${fin ? '' : ' cur'}">n°${b.n}</span>
        <span class="mid"><span class="t1">${esc(fmtDT(e.ts))}</span><span class="t2">${esc(sub)}</span></span>
        <span class="end"><span class="dur"${fin ? '' : ` data-since="${b.start}"`}>${esc(fmtDur((fin ? b.end : st.now) - b.start))}</span>${tag}</span>
      </button>`;
    }
    return `<button class="row" data-edit="${e.id}">
      <span class="badge adj">${e.delta > 0 ? '+' : '−'}${Math.abs(e.delta)}</span>
      <span class="mid"><span class="t1">${esc(fmtDT(e.ts))}</span><span class="t2">Ajustement · ${esc(e.note || 'correction manuelle')}</span></span>
      <span class="end"></span>
    </button>`;
  };

  const html = groups.map((g) => {
    const nb = g.items.filter((e) => e.type === 'open').length;
    const na = g.items.length - nb;
    const sum = [nb ? plural(nb, 'sac') : '', na ? plural(na, 'ajustement') : ''].filter(Boolean).join(' · ');
    return `<div class="month"><b>${esc(monthName(g.ts))}</b><span>${sum}</span></div><div class="rows">${g.items.map(row).join('')}</div>`;
  }).join('');

  return `${pageTop('Historique')}${seg}${html}<p class="hint">Touche une ligne pour corriger la date, la marque, le prix… ou la supprimer. Les livraisons sont dans Réglages.</p>`;
}

/* --------------------------- Graphiques --------------------------- */
function weekStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function periodItems(st, mode) {
  const starts = st.bl.map((b) => b.start);
  const out = [];
  if (mode === 'week') {
    const ws = weekStart(Date.now());
    for (let i = 7; i >= 0; i--) {
      const a = new Date(ws);
      a.setDate(a.getDate() - i * 7);
      const b = new Date(a);
      b.setDate(b.getDate() + 7);
      out.push({ v: starts.filter((t) => t >= a.getTime() && t < b.getTime()).length, l: fmtShort(a.getTime()), cur: i === 0 });
    }
  } else {
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const a = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const b = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      out.push({ v: starts.filter((t) => t >= a.getTime() && t < b.getTime()).length, l: a.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', ''), cur: i === 0 });
    }
  }
  return out;
}

function chartBags(st) {
  const last = st.done.slice(-20);
  if (!last.length) return '<p class="hint" style="margin-top:10px">Le graphique apparaîtra dès le 2ᵉ sac.</p>';
  const unitH = st.avg != null && st.avg < 2 * DAY;
  const div = unitH ? HOUR : DAY;
  const items = last.map((b) => ({ d: (b.end - b.start) / div, h: stoveMs(b.start, b.end) / div, n: b.n }));
  const max = Math.max(...items.map((i) => i.d), (st.avg || 0) / div) * 1.08 || 1;
  const px = (v) => Math.max(2, Math.round((v / max) * 140));
  const avgLine = st.avg ? `<div class="avg" style="bottom:${px(st.avg / div)}px"><span>moy. ${fmtNum(st.avg / div, 1)} ${unitH ? 'h' : 'j'}</span></div>` : '';
  return `
    <div class="bars">${avgLine}${items.map((i) => `<div class="b" title="n°${i.n}"><i style="width:5px;height:${px(i.d)}px;background:var(--accent)"></i><i style="width:3px;height:${px(i.h)}px;background:rgba(255,255,255,.25)"></i></div>`).join('')}</div>
    <div class="axis"><span>n°${items[0].n}</span><span>n°${items[items.length - 1].n}</span></div>`;
}

function chartPeriods(st, mode) {
  const items = periodItems(st, mode);
  const max = Math.max(...items.map((i) => i.v), 1);
  return `
    <div class="bars" style="height:110px;padding:0 8px">${items.map((i) => `<div class="col"><span>${i.v}</span><i style="height:${Math.max(2, Math.round((i.v / max) * 80))}px;background:${i.cur ? 'var(--accent)' : 'rgba(255,255,255,.15)'}"></i></div>`).join('')}</div>
    <div class="axis"><span>${esc(items[0].l)}</span><span>${mode === 'week' ? 'cette semaine' : 'ce mois-ci'}</span></div>`;
}

function stockSeries() {
  const evs = [...S.events].sort((a, b) => a.ts - b.ts);
  let s = Number(S.settings.initialStock) || 0;
  const t0 = evs.length ? evs[0].ts : Date.now();
  const pts = [{ t: t0, s }];
  for (const e of evs) {
    if (e.type === 'delivery') s += Number(e.bags) || 0;
    else if (e.type === 'adjust') s += Number(e.delta) || 0;
    else if (e.type === 'open' && !e.noDeduct) s -= 1;
    else continue;
    pts.push({ t: e.ts, s });
  }
  return pts;
}

function svgStock(st) {
  const pts = stockSeries();
  const now = Date.now();
  const last = pts[pts.length - 1];
  const t0 = pts[0].t;
  const proj = st.endDate && last.s > 0 ? st.endDate : null;
  const tEnd = Math.max(now, proj || 0, t0 + HOUR);
  const W = 320, H = 110, P = 6;
  const max = Math.max(...pts.map((p) => p.s), 1);
  const x = (t) => P + ((t - t0) / (tEnd - t0)) * (W - 2 * P);
  const y = (v) => P + (H - 2 * P) * (1 - Math.max(v, 0) / max);
  let d = `M ${x(pts[0].t).toFixed(1)} ${y(pts[0].s).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) d += ` H ${x(pts[i].t).toFixed(1)} V ${y(pts[i].s).toFixed(1)}`;
  d += ` H ${x(now).toFixed(1)}`;
  let s = `<svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none" role="img" aria-label="Évolution du stock, ${last.s} sacs aujourd'hui">`;
  s += `<path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  if (proj) s += `<path d="M ${x(now).toFixed(1)} ${y(last.s).toFixed(1)} L ${x(proj).toFixed(1)} ${y(0).toFixed(1)}" fill="none" stroke="rgba(255,255,255,.33)" stroke-width="1.4" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>`;
  s += '</svg>';
  return `${s}<div class="axis"><span>${esc(fmtShort(t0))}</span><span>aujourd'hui · ${last.s}</span>${proj ? `<span>${esc(fmtShort(proj))} (estim.)</span>` : ''}</div>`;
}

function meteoSection(st) {
  const tAvg = mean(st.done.filter((b) => b.t != null).map((b) => b.t));
  const rows = st.bl.slice(-8).reverse().map((b) => {
    const fin = b.end != null;
    const kgd = fin && b.dju != null && b.dju > 0.5 ? bagKg() / b.dju : null;
    return `<div class="tbl-row"><span>n°${b.n}${fin ? '' : ' ·'}</span><span>${b.t != null ? fmtNum(b.t, 1) + ' °C' : '…'}</span><span>${b.dju != null ? fmtNum(b.dju, 1) : '…'}</span><span>${kgd != null ? fmtNum(kgd, 2) : '—'}</span></div>`;
  }).join('');
  const head = [tAvg != null ? `${fmtNum(tAvg, 1)} °C moy.` : '', st.kgPerDju ? `${fmtNum(st.kgPerDju, 2)} kg/DJU` : ''].filter(Boolean).join(' · ');
  const loading = st.bl.some((b) => b.t == null);
  return `
    <section class="card">
      <div class="chart-head" style="padding-bottom:8px"><span class="card-title">Météo par sac</span><span class="small muted">${head}</span></div>
      <div class="tbl-head"><span>Sac</span><span>Dehors</span><span>DJU</span><span>kg/DJU</span></div>
      ${rows}
      ${loading ? '<p class="hint" style="margin-top:8px">Météo en cours de chargement (connexion nécessaire)…</p>' : ''}
      <p class="hint" style="margin-top:8px">DJU = degrés-jours (base 18 °C) : plus il fait froid longtemps, plus il y en a. Plus le kg/DJU est bas, mieux le poêle se comporte.</p>
    </section>`;
}

function renderStats() {
  const st = computeStats();
  if (!st.bl.length) return `${pageTop('Statistiques')}<p class="muted">Pas encore de données.</p>`;
  const tile = (l, v, u, s) => `<div class="tile"><span class="l">${l}</span><span class="v">${v}${u ? `<small> ${u}</small>` : ''}</span><span class="s">${s || ''}</span></div>`;
  const seg = `<div class="seg" role="tablist">${[['bags', 'Sacs'], ['week', 'Semaines'], ['month', 'Mois']].map(([k, l]) => `<button data-chart="${k}" class="${chartMode === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const chart = chartMode === 'bags'
    ? `<div class="chart-head"><span class="card-title">Durée de chaque sac</span><span class="legend"><span><i style="background:var(--accent)"></i>durée</span><span><i style="background:rgba(255,255,255,.25)"></i>chauffe</span></span></div>${chartBags(st)}`
    : `<div class="chart-head"><span class="card-title">Sacs ouverts par ${chartMode === 'week' ? 'semaine' : 'mois'}</span></div>${chartPeriods(st, chartMode)}`;
  const kg = st.bl.length * bagKg();
  return `
    ${pageTop('Statistiques')}
    ${seg}
    <section class="card">${chart}</section>
    <div class="grid2">
      ${tile('Durée moyenne', st.avg != null ? esc(fmtDur(st.avg)) : '—', '', st.avg != null ? `min ${esc(fmtDur(st.min))} · max ${esc(fmtDur(st.max))}` : 'dès le 2ᵉ sac')}
      ${tile('Total consommé', st.bl.length, st.bl.length > 1 ? 'sacs' : 'sac', `${fmtNum(kg, 0)} kg depuis le ${esc(fmtShort(st.since))}`)}
      ${tile('Rythme', st.perWeek != null ? fmtNum(st.perWeek, 1) : '—', st.perWeek != null ? '/ sem.' : '', st.perMonth != null ? `≈ ${fmtNum(st.perMonth, 0)} sacs par mois` : '')}
      ${tile('Chauffe par sac', st.avgH ? fmtNum(st.avgH / HOUR, 1) : '—', st.avgH ? 'h' : '', st.kgPerH ? `${fmtNum(st.kgPerH, 2)} kg/h` : `sacs de ${fmtNum(bagKg(), 0)} kg`)}
      ${tile('Coût consommé', st.totalCost != null ? fmtNum(st.totalCost, 0) : '—', st.totalCost != null ? '€' : '', st.avgPrice != null ? `prix moyen ${esc(fmtEur(st.avgPrice))} le sac` : 'prix à régler dans Réglages')}
      ${tile('Coût par mois', st.costMonth != null ? fmtNum(st.costMonth, 0) : '—', st.costMonth != null ? '€' : '', 'au rythme actuel')}
    </div>
    <section class="card"><span class="card-title">Évolution du stock</span>${svgStock(st)}</section>
    ${meteoSection(st)}`;
}

const DAY_SETS = [['1,2,3,4,5', 'Lun – ven'], ['0,6', 'Sam – dim'], ['0,1,2,3,4,5,6', 'Tous les jours'], ['1', 'Lundi'], ['2', 'Mardi'], ['3', 'Mercredi'], ['4', 'Jeudi'], ['5', 'Vendredi'], ['6', 'Samedi'], ['0', 'Dimanche']];

function renderSettings() {
  const s = S.settings;
  const per = defaultBagPrice();
  const dels = S.events.filter((e) => e.type === 'delivery').sort((a, b) => b.ts - a.ts);
  const first = opens()[0];
  const delRows = dels.map((e) => `<button class="linebtn" data-edit="${e.id}"><span>${esc(fmtDate(e.ts))} · ${plural(e.bags, 'sac')}</span><span class="r">${e.total != null ? esc(fmtEur(e.total)) : ''}${e.pricePerBag != null ? ` · ${esc(fmtEur(e.pricePerBag))}/sac` : ''}</span></button>`).join('');
  const startRow = `<button class="linebtn" data-act="initial"><span>${first ? esc(fmtDate(first.ts)) + ' · ' : ''}stock de départ</span><span class="r">${plural(Number(s.initialStock) || 0, 'sac')}</span></button>`;
  const plan = schedule().map((p, i) => {
    const key = [...p.days].sort().join(',');
    const known = DAY_SETS.some(([k]) => k === key);
    const opts = (known ? '' : `<option value="${key}" selected>${esc(daysLabel(p.days))}</option>`) + DAY_SETS.map(([k, l]) => `<option value="${k}"${k === key ? ' selected' : ''}>${l}</option>`).join('');
    return `<div class="slot" data-slot="${i}">
      <select data-plan="days" aria-label="Jours">${opts}</select>
      <input type="time" data-plan="from" value="${esc(p.from)}" aria-label="Début">
      <input type="time" data-plan="to" value="${esc(p.to)}" aria-label="Fin">
      <button class="x" data-act="plan-del" data-i="${i}" aria-label="Supprimer ce créneau">×</button>
    </div>`;
  }).join('');
  const field = (label, name, val, extra = '') => `<label class="field">${label}<input name="${name}" value="${esc(val ?? '')}" ${extra}></label>`;
  return `
    ${pageTop('Réglages')}
    <section class="sec">
      <span class="sec-h">Stock</span>
      <div class="duo">
        <button class="btn hot" data-act="delivery">+ Livraison</button>
        <button class="btn" data-act="adjust">Ajuster le stock</button>
      </div>
      <div class="list">
        <span class="cap">Livraisons (touche pour corriger)</span>
        ${delRows}${startRow}
      </div>
    </section>

    <form data-form="settings" class="sec" onsubmit="return false">
      <span class="sec-h">Prix et sacs</span>
      <div class="list">
        ${field('Prix d\'une palette (€)', 'palettePrice', s.palettePrice, 'type="number" step="any" min="0" inputmode="decimal"')}
        ${field('Sacs par palette', 'bpp', s.bagsPerPalette, 'type="number" step="1" min="1" inputmode="numeric"')}
        ${field('Poids d\'un sac (kg)', 'bagKg', bagKg(), 'type="number" step="any" min="1" inputmode="decimal"')}
        ${field('Marque par défaut', 'brand', s.brand || '', 'autocomplete="off"')}
      </div>
      <span class="hint">${per != null ? `Soit ${esc(fmtEur(per))} par sac.` : 'Le prix par sac sera calculé automatiquement.'}</span>
    </form>

    <section class="sec">
      <div class="sec-h"><span>Planning du poêle</span><span>${fmtNum(weeklyStoveMs() / HOUR, 0)} h par semaine</span></div>
      <div class="list">
        ${plan}
        <button class="addbtn" data-act="plan-add">+ Ajouter un créneau</button>
      </div>
      <span class="hint">Sert à compter les heures de chauffe et à estimer la fin du stock.</span>
    </section>

    <form data-form="settings" class="sec" onsubmit="return false">
      <span class="sec-h">Météo</span>
      <div class="list">
        ${field('Latitude', 'lat', s.lat, 'type="number" step="any" inputmode="decimal"')}
        ${field('Longitude', 'lon', s.lon, 'type="number" step="any" inputmode="decimal"')}
      </div>
    </form>

    <section class="sec">
      <span class="sec-h">Sauvegarde</span>
      <div class="list">
        <button class="linebtn" data-act="export-json">Sauvegarde complète (JSON)</button>
        <button class="linebtn" data-act="import-json">Restaurer une sauvegarde</button>
        <button class="linebtn" data-act="export-csv">Exporter en CSV (Excel)</button>
        ${deferredInstall ? '<button class="linebtn" data-act="install">Installer l\'appli sur l\'écran d\'accueil</button>' : ''}
      </div>
      <span class="hint">Les données restent sur ce téléphone. ${s.lastBackup ? `Dernière sauvegarde : ${esc(fmtDate(s.lastBackup))}.` : 'Pense à faire une sauvegarde de temps en temps.'}</span>
    </section>

    <button class="btn danger" data-act="reset">Tout effacer et recommencer</button>`;
}

/* ------------------------------ Feuilles ------------------------------ */
function openSheet(title, body) {
  removeSheet();
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet-bg" data-act="close-sheet"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="grab"></div><h2>${esc(title)}</h2>${body}</div>`;
  document.body.appendChild(el);
  document.body.classList.add('noscroll');
  if (!(history.state && history.state.sheet)) history.pushState({ sheet: 1 }, '');
}

function removeSheet() {
  const el = $('.sheet-wrap');
  if (el) el.remove();
  document.body.classList.remove('noscroll');
}

function closeSheet() {
  removeSheet();
  if (history.state && history.state.sheet) {
    ignorePop = true;
    history.back();
  }
}

window.addEventListener('popstate', () => {
  if (ignorePop) { ignorePop = false; return; }
  removeSheet();
});

function editSheet(id) {
  const e = S.events.find((x) => x.id === id);
  if (!e) return;
  const del = `<button type="button" class="danger" data-act="delete" data-id="${id}">Supprimer</button>`;
  const dt = `<label>Date et heure<input type="datetime-local" name="ts" value="${toLocalInput(e.ts)}" required></label>`;
  const note = `<label>Note<input name="note" value="${esc(e.note || '')}" autocomplete="off"></label>`;

  if (e.type === 'open') {
    const b = bags().find((x) => x.ev.id === id);
    openSheet(`Sac n°${b ? b.n : ''}`, `
      <form data-form="edit" data-id="${id}">
        ${dt}
        <div class="two">
          <label>Marque / lot<input name="brand" value="${esc(e.brand || '')}" autocomplete="off"></label>
          <label>Prix du sac (€)<input type="number" name="price" step="any" min="0" inputmode="decimal" value="${e.price ?? ''}"></label>
        </div>
        <label>Temp. extérieure à l'ouverture (°C)<input type="number" name="tempExt" step="any" value="${e.tempExt ?? ''}"></label>
        <div class="btns">${del}<button class="primary">Enregistrer</button></div>
      </form>`);
  } else if (e.type === 'delivery') {
    openSheet('Livraison', `
      <form data-form="edit" data-id="${id}">
        ${dt}
        <div class="two">
          <label>Nombre de sacs<input type="number" name="bags" step="1" min="1" inputmode="numeric" value="${e.bags}" required></label>
          <label>Montant payé (€)<input type="number" name="total" step="any" min="0" inputmode="decimal" value="${e.total ?? ''}"></label>
        </div>
        ${note}
        <div class="btns">${del}<button class="primary">Enregistrer</button></div>
      </form>`);
  } else {
    openSheet('Ajustement de stock', `
      <form data-form="edit" data-id="${id}">
        ${dt}
        <label>Variation (± sacs)<input type="number" name="delta" step="1" inputmode="numeric" value="${e.delta}" required></label>
        ${note}
        <div class="btns">${del}<button class="primary">Enregistrer</button></div>
      </form>`);
  }
}

function deliverySheet() {
  const s = S.settings;
  openSheet('Nouvelle livraison', `
    <form data-form="delivery">
      <label>Date et heure<input type="datetime-local" name="ts" value="${toLocalInput(Date.now())}" required></label>
      <div class="two">
        <label>Nombre de sacs<input type="number" name="bags" step="1" min="1" inputmode="numeric" value="${s.bagsPerPalette ?? ''}" required></label>
        <label>Montant payé (€)<input type="number" name="total" step="any" min="0" inputmode="decimal" value="${s.palettePrice ?? ''}"></label>
      </div>
      <p class="hint">Le prix par sac est calculé automatiquement et appliqué aux prochains sacs ouverts.</p>
      <button class="primary">Ajouter au stock</button>
    </form>`);
}

function tempIntSheet() {
  const l = S.settings.lastTempInt;
  openSheet('Température intérieure', `
    <form data-form="tempint">
      <label>Température dans la maison (°C)
        <input type="number" name="t" step="any" inputmode="decimal" value="${l ? l.t : ''}" required>
      </label>
      <p class="hint">Relève-la sur ton Ecojoko. Elle est enregistrée sur le sac en cours et pré-remplie pour les prochains sacs pendant 12 h.</p>
      <button class="primary">Enregistrer</button>
    </form>`);
}

function adjustSheet() {
  openSheet('Ajuster le stock', `
    <form data-form="adjust">
      <label>Nombre réel de sacs non ouverts<input type="number" name="real" step="1" inputmode="numeric" value="${stockNow()}" required></label>
      <p class="hint">Corrige le compteur si ça ne colle plus avec la réalité (l'écart est gardé dans l'historique).</p>
      <button class="primary">Enregistrer</button>
    </form>`);
}

/* ------------------------------ Formulaires ------------------------------ */
const forms = {
  setup(f) {
    const d = new FormData(f);
    const ts = fromInput(d.get('ts')) || Date.now();
    const brand = String(d.get('brand') || '').trim();
    S = {
      v: 1,
      settings: {
        initialStock: Math.max(0, Math.round(num(d.get('stock')) ?? 0)),
        palettePrice: num(d.get('palettePrice')),
        bagsPerPalette: num(d.get('bpp')),
        brand, lat: 50.39, lon: 2.86, theme: 'auto',
        bagKg: 15, schedule: DEFAULT_SCHEDULE
      },
      events: []
    };
    const ev = { id: uid(), type: 'open', ts, noDeduct: true, brand, price: defaultBagPrice(), tempExt: null, tempInt: null, note: '' };
    S.events.push(ev);
    save();
    applyTheme();
    render();
    refreshWeather(true);
    ensureWeather();
    if (Math.abs(Date.now() - ts) < 6 * HOUR) attachExtTemp(ev.id);
    toast('C\'est parti ! Touche « + Sac » à chaque sac ouvert.');
  },

  // Enregistrement automatique d'un champ des réglages (seuls les champs présents sont modifiés)
  settings(f) {
    const d = new FormData(f);
    const s = S.settings;
    const oldLoc = `${s.lat},${s.lon}`;
    if (d.has('palettePrice')) s.palettePrice = num(d.get('palettePrice'));
    if (d.has('bpp')) s.bagsPerPalette = num(d.get('bpp'));
    if (d.has('brand')) s.brand = String(d.get('brand') || '').trim();
    if (d.has('bagKg')) s.bagKg = num(d.get('bagKg')) || 15;
    if (d.has('lat')) s.lat = num(d.get('lat')) ?? s.lat;
    if (d.has('lon')) s.lon = num(d.get('lon')) ?? s.lon;
    if (oldLoc !== `${s.lat},${s.lon}`) {
      WX = { h: {}, recentAt: 0, clim: null };
      saveWx();
      wxTriedAt = 0;
      weather = null;
      ensureWeather();
      refreshWeather(true);
    }
    save();
    render();
    toast('Enregistré');
  },

  initial(f) {
    const n = Math.round(num(new FormData(f).get('n')) ?? NaN);
    if (!Number.isFinite(n) || n < 0) return;
    S.settings.initialStock = n;
    save();
    closeSheet();
    render();
    toast(`Stock de départ : ${n} · stock actuel : ${stockNow()}`);
  },

  edit(f) {
    const e = S.events.find((x) => x.id === f.dataset.id);
    if (!e) return;
    const d = new FormData(f);
    e.ts = fromInput(d.get('ts')) || e.ts;
    if (d.has('note')) e.note = String(d.get('note') || '').trim();
    if (e.type === 'open') {
      e.brand = String(d.get('brand') || '').trim();
      e.price = round(num(d.get('price')), 4);
      e.tempExt = num(d.get('tempExt'));
    } else if (e.type === 'delivery') {
      e.bags = Math.max(1, Math.round(num(d.get('bags')) ?? 1));
      e.total = num(d.get('total'));
      e.pricePerBag = e.total != null ? round(e.total / e.bags, 4) : null;
    } else {
      e.delta = Math.round(num(d.get('delta')) ?? 0);
    }
    save();
    closeSheet();
    render();
    toast('Modifications enregistrées');
  },

  delivery(f) {
    const d = new FormData(f);
    const bagsN = Math.max(1, Math.round(num(d.get('bags')) ?? 1));
    const total = num(d.get('total'));
    S.events.push({
      id: uid(), type: 'delivery', ts: fromInput(d.get('ts')) || Date.now(),
      bags: bagsN, total, pricePerBag: total != null ? round(total / bagsN, 4) : null, note: ''
    });
    save();
    closeSheet();
    render();
    toast(`+${bagsN} sacs · stock : ${stockNow()}`);
  },

  tempint(f) {
    const t = num(new FormData(f).get('t'));
    if (t == null) return;
    S.settings.lastTempInt = { t: round(t, 1), ts: Date.now() };
    const cur = bags().pop();
    if (cur && cur.ev.tempInt == null) cur.ev.tempInt = round(t, 1);
    save();
    closeSheet();
    render();
    toast(`Température intérieure : ${fmtNum(t, 1)} °C`);
  },

  adjust(f) {
    const d = new FormData(f);
    const real = Math.round(num(d.get('real')) ?? stockNow());
    const delta = real - stockNow();
    if (delta === 0) { closeSheet(); return; }
    S.events.push({ id: uid(), type: 'adjust', ts: Date.now(), delta, note: 'Correction manuelle' });
    save();
    closeSheet();
    render();
    toast(`Stock ajusté à ${real}`);
  }
};

document.addEventListener('submit', (e) => {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  if (forms[f.dataset.form]) forms[f.dataset.form](f);
});

// Réglages et planning : enregistrés dès qu'un champ change
function setSchedule(sc) {
  S.settings.schedule = sc;
  save();
  render();
  toast('Planning enregistré');
}

document.addEventListener('change', (e) => {
  const inp = e.target;
  const slot = inp.closest('[data-slot]');
  if (slot && inp.dataset.plan) {
    const sc = schedule().map((p) => ({ ...p, days: [...p.days] }));
    const p = sc[Number(slot.dataset.slot)];
    if (!p) return;
    if (inp.dataset.plan === 'days') p.days = inp.value.split(',').map(Number);
    else if (/^\d{1,2}:\d{2}/.test(inp.value)) p[inp.dataset.plan] = inp.value.slice(0, 5);
    if (toMin(p.to) <= toMin(p.from)) { toast('L\'heure de fin doit être après le début.'); render(); return; }
    setSchedule(sc);
    return;
  }
  const f = inp.closest('form[data-form="settings"]');
  if (f) forms.settings(f);
});

function initialSheet() {
  openSheet('Stock de départ', `
    <form data-form="initial">
      <label>Sacs non ouverts au démarrage de l'appli<input type="number" name="n" step="1" min="0" inputmode="numeric" value="${Number(S.settings.initialStock) || 0}" required></label>
      <p class="hint">Le stock actuel est recalculé à partir de ce nombre, des livraisons, des ajustements et des sacs ouverts.</p>
      <button class="primary">Enregistrer</button>
    </form>`);
}

/* ------------------------------ Export / import ------------------------------ */
function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = String(v);
  return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const dec = (v) => (v == null ? '' : String(v).replace('.', ','));
const ymdhm = (ts) => toLocalInput(ts).replace('T', ' ');

function exportCSV() {
  const head = ['type', 'numero_sac', 'debut', 'fin', 'duree_heures', 'heures_chauffe', 'temp_ext_moy_c', 'dju18', 'prix_sac_eur', 'marque', 'temp_ext_c', 'temp_int_c', 'nb_sacs', 'montant_livraison_eur', 'note'];
  const map = new Map(computeStats().bl.map((b) => [b.ev.id, b]));
  const rows = [...S.events].sort((a, b) => a.ts - b.ts).map((e) => {
    if (e.type === 'open') {
      const b = map.get(e.id);
      return ['sac', b.n, ymdhm(e.ts), b.end ? ymdhm(b.end) : '', b.end ? dec(round((b.end - b.start) / HOUR, 2)) : '', dec(round(stoveMs(b.start, b.end || Date.now()) / HOUR, 2)), dec(round(b.t, 1)), dec(round(b.dju, 1)), dec(bagPrice(e)), e.brand || '', dec(e.tempExt), dec(e.tempInt), '', '', e.note || ''];
    }
    if (e.type === 'delivery') return ['livraison', '', ymdhm(e.ts), '', '', '', '', '', '', '', '', '', e.bags, dec(e.total), e.note || ''];
    return ['ajustement', '', ymdhm(e.ts), '', '', '', '', '', '', '', '', '', e.delta, '', e.note || ''];
  });
  const csv = '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(';')).join('\r\n');
  download(`pellets-${ymd(Date.now())}.csv`, csv, 'text/csv;charset=utf-8');
  toast('Fichier CSV exporté');
}

function exportJSON() {
  S.settings.lastBackup = Date.now();
  save();
  download(`pellets-sauvegarde-${ymd(Date.now())}.json`, JSON.stringify(S, null, 2), 'application/json');
  toast('Sauvegarde exportée');
}

$('#importFile').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const r = new FileReader();
  r.onload = () => {
    try {
      const d = JSON.parse(String(r.result));
      if (!d || !Array.isArray(d.events) || !d.settings) throw new Error('format');
      if (!confirm(`Remplacer les données actuelles par cette sauvegarde (${d.events.length} événements) ?`)) return;
      S = d;
      save();
      applyTheme();
      render();
      toast('Sauvegarde restaurée');
    } catch (err) {
      toast('Fichier invalide : sauvegarde non restaurée.');
    }
  };
  r.readAsText(file);
});

/* ------------------------------ Toast ------------------------------ */
function toast(msg, actions = [], ms = 4500) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${actions.map((a, i) => `<button data-toast="${i}">${esc(a.label)}</button>`).join('')}`;
  t._actions = actions;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ------------------------------ Clics ------------------------------ */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act],[data-tab],[data-edit],[data-toast],[data-hfilter],[data-chart]');
  if (!el) return;

  if (el.dataset.toast != null) {
    const t = $('#toast');
    const a = t._actions && t._actions[Number(el.dataset.toast)];
    t.classList.remove('show');
    if (a) a.fn();
    return;
  }
  if (el.dataset.tab) { tab = el.dataset.tab; render(); window.scrollTo(0, 0); if (tab === 'home') refreshWeather(); ensureWeather(); return; }
  if (el.dataset.hfilter) { hfilter = el.dataset.hfilter; render(); return; }
  if (el.dataset.chart) { chartMode = el.dataset.chart; render(); return; }
  if (el.dataset.edit) { editSheet(el.dataset.edit); return; }

  switch (el.dataset.act) {
    case 'open': addOpen(); break;
    case 'undo': undoLast(); break;
    case 'delivery': deliverySheet(); break;
    case 'adjust': adjustSheet(); break;
    case 'weather': toast('Actualisation de la météo…'); refreshWeather(true); break;
    case 'initial': initialSheet(); break;
    case 'plan-add': {
      const sc = schedule().map((p) => ({ ...p, days: [...p.days] }));
      sc.push({ days: [1, 2, 3, 4, 5], from: '08:00', to: '10:00', temp: 19 });
      setSchedule(sc);
      break;
    }
    case 'plan-del': {
      const sc = schedule().map((p) => ({ ...p, days: [...p.days] }));
      const i = Number(el.dataset.i);
      if (!confirm(`Supprimer le créneau ${daysLabel(sc[i].days)} ${sc[i].from} – ${sc[i].to} ?`)) break;
      sc.splice(i, 1);
      setSchedule(sc);
      break;
    }
    case 'close-sheet': closeSheet(); break;
    case 'delete': {
      const id = el.dataset.id;
      if (confirm('Supprimer cette entrée ? Le stock sera recalculé.')) {
        S.events = S.events.filter((x) => x.id !== id);
        save();
        closeSheet();
        render();
        toast('Entrée supprimée');
      }
      break;
    }
    case 'export-csv': exportCSV(); break;
    case 'export-json': exportJSON(); break;
    case 'import-json': $('#importFile').click(); break;
    case 'install':
      if (deferredInstall) {
        deferredInstall.prompt();
        deferredInstall.userChoice.finally(() => { deferredInstall = null; render(); });
      }
      break;
    case 'reset':
      if (confirm('Effacer TOUTES les données de ce téléphone ?') && confirm('Dernière confirmation : cette action est définitive.')) {
        localStorage.removeItem(KEY);
        localStorage.removeItem('pellets.wx');
        WX = { h: {}, recentAt: 0, clim: null };
        S = null;
        tab = 'home';
        render();
      }
      break;
  }
});

/* ------------------------------ Thème & cycle de vie ------------------------------ */
// Thème unique « Braise » (sombre) depuis la v5 ; le réglage de thème enregistré est conservé mais ignoré
function applyTheme() {
  document.documentElement.removeAttribute('data-theme');
}

function tick() {
  document.querySelectorAll('[data-since]').forEach((el) => {
    el.textContent = fmtDur(Date.now() - Number(el.dataset.since));
  });
}
setInterval(tick, 30000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S && !$('.sheet-wrap')) { render(); refreshWeather(); ensureWeather(); }
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  if (S && tab === 'settings') render();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

applyTheme();
render();
refreshWeather();
ensureWeather();

#!/usr/bin/env node
/**
 * HukukPro veri güncelleyici.
 *
 * Görevleri:
 *  1. Resmi kaynaklardan otomatik çekilebilen serileri indirir (TCMB: TÜFE, Yİ-ÜFE,
 *     reeskont/avans faizi, günlük döviz kurları).
 *  2. Her seriyi makullük kurallarına göre doğrular; şüpheli veri asla yazılmaz.
 *  3. İçerik değiştiyse sürüm numarasını artırır, eski sürümü data/history/ altına arşivler
 *     ve data/changelog.json'a "ne değişti" kaydı ekler (eski → yeni).
 *  4. Kurala bağlı türetilmiş değerleri üretir (7589 s. K.: kanuni faiz = önceki yıl sonu
 *     reeskont oranı × 0,80) ve "teyit bekliyor" olarak işaretler.
 *  5. data/manifest.json'ı (sürüm + içerik özeti + eskime durumu) yeniden üretir ve tüm veriyi
 *     public/data/ altına kopyalar. Uygulama açılışta manifest'i okuyup sürümü değişen veri setini
 *     indirir; böylece hiçbir cihaz eski veriyle kalmaz.
 *  6. Beklenen güncelleme tarihi geçmiş veri setlerini raporlar (--strict ile çıkış kodu 2).
 *
 * Kullanım:
 *   node scripts/update-data.mjs            # her şeyi güncelle
 *   node scripts/update-data.mjs --only=tufe,doviz
 *   node scripts/update-data.mjs --offline  # indirme yapmadan manifest/eskime denetimi
 *   node scripts/update-data.mjs --strict   # eskimiş veri varsa çıkış kodu 2 (CI uyarısı için)
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// HP_ROOT: betiğin çalışacağı depo kökü (uygulama deposu veya açık veri deposu)
const ROOT = process.env.HP_ROOT ? path.resolve(process.env.HP_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const HISTORY = path.join(DATA, 'history');
const PUBLIC_DATA = path.join(ROOT, 'public', 'data');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  }),
);
const ONLY = args.only ? String(args.only).split(',') : null;
const OFFLINE = !!args.offline;
const STRICT = !!args.strict;

const UA = 'Mozilla/5.0 (HukukPro veri guncelleyici)';
const TCMB = 'https://www.tcmb.gov.tr';
const FX_CODES = ['USD', 'EUR', 'GBP', 'CHF', 'JPY', 'SAR', 'AUD', 'CAD', 'DKK', 'SEK', 'NOK', 'KWD', 'RUB', 'CNY'];
const FX_BACKFILL_FROM = '2024-01-01';

const log = (...a) => console.log('[veri]', ...a);
const warn = (...a) => console.warn('[uyarı]', ...a);

// ---------------------------------------------------------------- yardımcılar
const nowTR = () => {
  const d = new Date(Date.now() + 3 * 3600_000);
  return d.toISOString().replace('Z', '+03:00').slice(0, 19) + '+03:00';
};
const versionNow = () => nowTR().replace(/[-:T]/g, '').slice(0, 12);
const todayISO = () => nowTR().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
const addMonths = (ym, n) => {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};

async function fetchText(url, { tries = 3, allow404 = false } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
      if (allow404 && r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
    }
  }
  throw new Error(`${url} indirilemedi: ${lastErr?.message}`);
}

const decodeHtml = (s) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .trim();

function htmlRows(html) {
  const rows = [];
  for (const m of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    rows.push([...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => decodeHtml(c[1])));
  }
  return rows;
}

const num = (s) => {
  if (s == null) return null;
  const t = String(s).trim();
  if (!t || t === '-') return null;
  const v = Number(t.replace(/\./g, (m, i, str) => (str.includes(',') ? '' : '.')).replace(',', '.'));
  return Number.isFinite(v) ? v : null;
};

/** Sıralı anahtarlarla kararlı JSON (hash için). */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
const CONTENT_SKIP = new Set(['version', 'updatedAt', 'nextExpectedUpdate', 'checkedAt']);
function contentHash(ds) {
  const c = Object.fromEntries(Object.entries(ds).filter(([k]) => !CONTENT_SKIP.has(k)));
  return createHash('sha256').update(stable(c)).digest('hex').slice(0, 16);
}

async function readJSON(file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}
const writeJSON = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8');

// ------------------------------------------------------- sürümleme + günlük
const changelog = { entries: [] };

/** Yeni içerik eskisinden farklıysa sürümü artırır, eskisini arşivler, günlüğe yazar. */
async function commitDataset(next, summarize) {
  const file = path.join(DATA, `${next.id}.json`);
  const prev = await readJSON(file);
  const nextHash = contentHash(next);
  if (prev && contentHash(prev) === nextHash) {
    // İçerik aynı: yalnızca denetim zamanını ve beklenen tarihi tazele.
    prev.checkedAt = nowTR();
    if (next.nextExpectedUpdate) prev.nextExpectedUpdate = next.nextExpectedUpdate;
    await writeJSON(file, prev);
    log(`${next.id}: değişiklik yok (${prev.version})`);
    return false;
  }
  if (prev) {
    const dir = path.join(HISTORY, next.id);
    await mkdir(dir, { recursive: true });
    await writeJSON(path.join(dir, `${prev.version}.json`), prev);
  }
  next.version = versionNow();
  next.updatedAt = nowTR();
  next.checkedAt = nowTR();
  await writeJSON(file, next);
  const changes = prev ? summarize(prev, next) : ['İlk yükleme'];
  changelog.entries.push({ id: next.id, title: next.title, from: prev?.version ?? null, to: next.version, at: next.updatedAt, changes });
  log(`${next.id}: GÜNCELLENDİ ${prev?.version ?? '-'} → ${next.version} (${changes.length} değişiklik)`);
  return true;
}

function diffMonths(prev, next, label) {
  const out = [];
  const keys = new Set([...Object.keys(prev.months ?? {}), ...Object.keys(next.months ?? {})]);
  for (const k of [...keys].sort()) {
    const a = prev.months?.[k];
    const b = next.months?.[k];
    if (!a && b) out.push(`${label} ${k} eklendi: aylık %${b.m ?? '-'}, yıllık %${b.y ?? '-'}`);
    else if (a && !b) out.push(`${label} ${k} kaldırıldı`);
    else if (a.m !== b.m || a.y !== b.y) out.push(`${label} ${k} revize: aylık %${a.m}→%${b.m}, yıllık %${a.y}→%${b.y}`);
  }
  return out;
}

function diffPeriods(prev, next, label) {
  const out = [];
  const pm = new Map((prev.periods ?? []).map((p) => [p.from, p]));
  for (const p of next.periods ?? []) {
    const o = pm.get(p.from);
    const val = (x) => (x.rate ?? JSON.stringify(x.value));
    if (!o) out.push(`${label}: ${p.from} itibarıyla yeni değer ${val(p)}`);
    else if (val(o) !== val(p)) out.push(`${label}: ${p.from} değeri ${val(o)} → ${val(p)}`);
    pm.delete(p.from);
  }
  for (const k of pm.keys()) out.push(`${label}: ${k} dönemi kaldırıldı`);
  return out;
}

// ----------------------------------------------------------------- doğrulama
function validateIndex(ds) {
  const errs = [];
  const keys = Object.keys(ds.months).sort();
  if (keys.length < 100) errs.push(`çok az ay (${keys.length})`);
  for (const k of keys) {
    const { m, y } = ds.months[k];
    if (m != null && (m < -15 || m > 40)) errs.push(`${k} aylık değişim makul değil: ${m}`);
    if (y != null && (y < -10 || y > 250)) errs.push(`${k} yıllık değişim makul değil: ${y}`);
  }
  // ardışık ay boşluğu
  for (let i = 1; i < keys.length; i++) if (addMonths(keys[i - 1], 1) !== keys[i]) errs.push(`ay boşluğu: ${keys[i - 1]} → ${keys[i]}`);
  return errs;
}

function validateRates(ds) {
  const errs = [];
  if (!ds.periods.length) errs.push('dönem yok');
  for (const p of ds.periods) if (!(p.rate >= 0 && p.rate <= 300)) errs.push(`${p.from} oranı makul değil: ${p.rate}`);
  return errs;
}

function guard(id, errs) {
  if (errs.length) {
    throw new Error(`${id} doğrulamadan geçemedi, YAZILMADI:\n  - ${errs.slice(0, 10).join('\n  - ')}`);
  }
}

// ------------------------------------------------------------ çekiciler (TCMB)
/** TÜİK genellikle her ayın 3'ünde bir önceki ayın enflasyonunu açıklar. */
function nextInflationRelease(latestMonth) {
  const target = addMonths(latestMonth, 2); // örn. 2026-10 verisi varken 2026-11 verisi 2026-12-03'te gelir
  return `${target}-03`;
}

async function updateTufe() {
  const html = await fetchText(`${TCMB}/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Tuketici+Fiyatlari`);
  const months = {};
  for (const r of htmlRows(html)) {
    const m = r[0]?.match(/^(\d{2})-(\d{4})$/);
    if (!m || r.length < 3) continue;
    months[`${m[2]}-${m[1]}`] = { m: num(r[2]), y: num(r[1]) };
  }
  const ds = {
    id: 'tufe',
    kind: 'index',
    title: 'TÜFE (Tüketici Fiyat Endeksi) — aylık ve yıllık % değişim',
    source: 'TCMB Enflasyon Verileri — Tüketici Fiyatları (kaynak: TÜİK)',
    sourceUrl: `${TCMB}/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Tuketici+Fiyatlari`,
    base: 'Aylık % değişimlerden zincirlenmiş endeks (ilk ay = 100). Yıllık oranlar yayımlanan değerdir.',
    months: Object.fromEntries(Object.entries(months).sort(([a], [b]) => a.localeCompare(b))),
  };
  guard('tufe', validateIndex(ds));
  const latest = Object.keys(ds.months).at(-1);
  ds.nextExpectedUpdate = nextInflationRelease(latest);
  return commitDataset(ds, (p, n) => diffMonths(p, n, 'TÜFE'));
}

async function updateUfe() {
  const html = await fetchText(`${TCMB}/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Uretici+Fiyatlari`);
  const months = {};
  for (const r of htmlRows(html)) {
    const m = r[0]?.match(/^(\d{2})-(\d{4})$/);
    if (!m || r.length < 5) continue;
    // Sütunlar: Ay | ÜFE yıllık | Yİ-ÜFE yıllık | ÜFE aylık | Yİ-ÜFE aylık
    // 2014 öncesi "ÜFE", sonrası "Yİ-ÜFE" olarak yayımlanır; ikisi aynı 2003=100 bazlı tek seridir.
    const y = num(r[2]) ?? num(r[1]);
    const mo = num(r[4]) ?? num(r[3]);
    if (y == null && mo == null) continue;
    months[`${m[2]}-${m[1]}`] = { m: mo, y };
  }
  const sorted = Object.fromEntries(Object.entries(months).sort(([a], [b]) => a.localeCompare(b)));
  const ds = {
    id: 'ufe',
    kind: 'index',
    title: 'Yİ-ÜFE / ÜFE (Üretici Fiyat Endeksi, 2003=100) — aylık ve yıllık % değişim',
    notes: '2014 öncesi ÜFE, 2014 ve sonrası Yİ-ÜFE değerleridir (TÜİK aynı seriyi yeniden adlandırmıştır).',
    source: 'TCMB Enflasyon Verileri — Üretici Fiyatları (kaynak: TÜİK)',
    sourceUrl: `${TCMB}/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Uretici+Fiyatlari`,
    base: 'Aylık % değişimlerden zincirlenmiş endeks (ilk ay = 100). Yıllık oranlar yayımlanan değerdir.',
    months: sorted,
  };
  guard('ufe', validateIndex(ds));
  ds.nextExpectedUpdate = nextInflationRelease(Object.keys(ds.months).at(-1));
  return commitDataset(ds, (p, n) => diffMonths(p, n, 'Yİ-ÜFE'));
}

async function updateTcmbRates() {
  const url = `${TCMB}/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Temel+Faaliyetler/Para+Politikasi/Reeskont+ve+Avans+Faiz+Oranlari`;
  const html = await fetchText(url);
  const reeskont = [];
  const avans = [];
  for (const r of htmlRows(html)) {
    const m = r[0]?.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (!m || r.length < 3) continue;
    const from = `${m[3]}-${m[2]}-${m[1]}`;
    const rr = num(r[1]);
    const ar = num(r[2]);
    if (rr != null) reeskont.push({ from, rate: rr, verified: true });
    if (ar != null) avans.push({ from, rate: ar, verified: true });
  }
  const sort = (a) => a.sort((x, y) => x.from.localeCompare(y.from));
  const common = { kind: 'rate', source: 'TCMB — Reeskont ve Avans Faiz Oranları', sourceUrl: url, nextExpectedUpdate: addDays(todayISO(), 7) };
  const avansDs = {
    id: 'avans-faizi',
    title: 'TCMB avans faiz oranı (ticari işlerde temerrüt faizi — 3095 s. K. m.2/2)',
    notes: 'Ticari işlerde temerrüt faizi, TCMB kısa vadeli avans faiz oranıdır. Oran, TCMB tebliğinin yürürlük tarihinden itibaren uygulanır.',
    ...common,
    periods: sort(avans),
  };
  const reeskontDs = { id: 'reeskont', title: 'TCMB reeskont (iskonto) faiz oranı', ...common, periods: sort(reeskont) };
  guard('avans-faizi', validateRates(avansDs));
  guard('reeskont', validateRates(reeskontDs));
  await commitDataset(avansDs, (p, n) => diffPeriods(p, n, 'Avans faizi'));
  await commitDataset(reeskontDs, (p, n) => diffPeriods(p, n, 'Reeskont'));
  await deriveYasalFaiz(reeskontDs);
}

/**
 * 7589 sayılı Kanun m.10 ile değişik 3095 s. K. m.1: kanuni faiz oranı, TCMB'nin bir önceki
 * yıl sonu itibarıyla geçerli reeskont oranının %80'idir. Yeni yıl başladığında oran türetilir
 * ve resmi duyuru ile teyit edilinceye kadar "verified: false" kalır (uygulamada uyarı gösterilir).
 */
async function deriveYasalFaiz(reeskontDs) {
  const file = path.join(DATA, 'yasal-faiz.json');
  const ds = await readJSON(file);
  if (!ds) return;
  const thisYear = Number(todayISO().slice(0, 4));
  const next = structuredClone(ds);
  let changed = false;
  for (let y = 2027; y <= thisYear; y++) {
    const from = `${y}-01-01`;
    if (next.periods.some((p) => p.from === from)) continue;
    const yearEnd = `${y - 1}-12-31`;
    const r = [...reeskontDs.periods].filter((p) => p.from <= yearEnd).at(-1);
    if (!r) continue;
    next.periods.push({ from, rate: Math.round(r.rate * 0.8 * 100) / 100, verified: false, source: `Türetildi: ${y - 1} yıl sonu reeskont %${r.rate} × 0,80 (7589 s. K.) — resmi teyit bekliyor` });
    changed = true;
  }
  next.periods.sort((a, b) => a.from.localeCompare(b.from));
  next.hasUnverified = next.periods.some((p) => p.verified === false);
  next.nextExpectedUpdate = `${thisYear + 1}-01-01`;
  if (changed) await commitDataset(next, (p, n) => diffPeriods(p, n, 'Kanuni faiz'));
}

function parseFxXml(xml) {
  const out = {};
  for (const m of xml.matchAll(/<Currency[^>]*CurrencyCode="([A-Z]{3})"[^>]*>([\s\S]*?)<\/Currency>/g)) {
    const code = m[1];
    if (!FX_CODES.includes(code)) continue;
    const g = (tag) => num(m[2].match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]);
    const fa = g('ForexBuying');
    const fs = g('ForexSelling');
    if (fa == null || fs == null) continue;
    out[code] = { u: g('Unit') ?? 1, fa, fs, ea: g('BanknoteBuying'), es: g('BanknoteSelling') };
  }
  return out;
}

async function updateFx() {
  const file = path.join(DATA, 'doviz.json');
  const prev = await readJSON(file);
  const days = { ...(prev?.days ?? {}) };
  const have = Object.keys(days).sort();
  // Son 7 günü her zaman yeniden doğrula (TCMB geç yayın / düzeltme ihtimali)
  let start = have.length ? addDays(have.at(-1), -7) : FX_BACKFILL_FROM;
  if (start < FX_BACKFILL_FROM) start = FX_BACKFILL_FROM;
  const end = todayISO();
  const dates = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const wd = new Date(d + 'T00:00:00Z').getUTCDay();
    if (wd !== 0 && wd !== 6) dates.push(d);
  }
  log(`doviz: ${dates.length} iş günü kontrol edilecek (${start} → ${end})`);
  const CONC = 4;
  let fetched = 0;
  for (let i = 0; i < dates.length; i += CONC) {
    await Promise.all(
      dates.slice(i, i + CONC).map(async (d) => {
        const [y, m, dd] = d.split('-');
        const xml = await fetchText(`${TCMB}/kurlar/${y}${m}/${dd}${m}${y}.xml`, { allow404: true }).catch((e) => {
          warn(`kur ${d}: ${e.message}`);
          return null;
        });
        if (!xml) return; // tatil / yayımlanmamış
        const rates = parseFxXml(xml);
        if (Object.keys(rates).length) {
          days[d] = rates;
          fetched++;
        }
      }),
    );
  }
  const sortedDays = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)));
  const errs = [];
  for (const [d, r] of Object.entries(sortedDays)) {
    for (const [c, v] of Object.entries(r)) if (!(v.fs > 0 && v.fa > 0 && v.fs >= v.fa * 0.9)) errs.push(`${d} ${c} kur makul değil`);
  }
  guard('doviz', errs);
  log(`doviz: ${fetched} gün indirildi`);
  const ds = {
    id: 'doviz',
    kind: 'fx',
    title: 'TCMB gösterge döviz kurları (günlük)',
    source: 'TCMB — Türkiye Cumhuriyet Merkez Bankası Kurları (15:30 bülteni)',
    sourceUrl: `${TCMB}/kurlar/today.xml`,
    notes: 'Bülten tarihi, kurların ilan edildiği gündür; ertesi iş günü işlemlerinde kullanılır. Hafta sonu ve tatillerde son iş günü kuru geçerlidir.',
    nextExpectedUpdate: addDays(todayISO(), 1),
    days: sortedDays,
  };
  return commitDataset(ds, (p, n) => {
    const added = Object.keys(n.days).filter((d) => !p.days?.[d]);
    const revised = Object.keys(n.days).filter((d) => p.days?.[d] && stable(p.days[d]) !== stable(n.days[d]));
    const out = [];
    if (added.length) out.push(`${added.length} yeni kur günü (${added[0]} … ${added.at(-1)})`);
    if (revised.length) out.push(`${revised.length} gün revize edildi: ${revised.slice(0, 5).join(', ')}`);
    return out;
  });
}

// ------------------------------------------------- TCMB EVDS: mevduat faizleri
/**
 * "Bankalarca / Kamu Bankalarınca Mevduatlara Fiilen Uygulanan Azami Faiz Oranları" (aylık).
 * EVDS ücretsiz bir API anahtarı ister: evds3.tcmb.gov.tr → üye ol → profil → API anahtarı.
 * Anahtar EVDS_API_KEY ortam değişkeninden (GitHub'da repository secret) okunur.
 */
const EVDS = 'https://evds3.tcmb.gov.tr/igmevdsms-dis';

async function evds(pathAndQuery) {
  const key = process.env.EVDS_API_KEY;
  const r = await fetch(`${EVDS}/${pathAndQuery}`, { headers: { key, 'User-Agent': UA }, signal: AbortSignal.timeout(45_000) });
  if (!r.ok) throw new Error(`EVDS HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}

async function updateMevduat() {
  if (!process.env.EVDS_API_KEY) {
    log('mevduat: EVDS_API_KEY tanımlı değil, atlandı (banka mevduat faizleri için gerekli)');
    return;
  }
  const groups = await evds('datagroups/mode=0&type=json');
  const list = Array.isArray(groups) ? groups : groups.items ?? [];
  const pick = (re) => list.find((g) => re.test(g.DATAGROUP_NAME ?? g.DATAGROUP_NAME_TR ?? ''));
  const hedef = [
    { grup: 'banka', g: pick(/^Bankalarca Mevduatlara Fiilen Uygulanan Azami Faiz/i) },
    { grup: 'kamu', g: pick(/Kamu Bankalar.*Fiilen Uygulanan Azami Faiz/i) },
  ];
  const series = {};
  const today = todayISO();
  const fmtD = (iso) => iso.split('-').reverse().join('-');
  for (const { grup, g } of hedef) {
    if (!g) throw new Error(`EVDS veri grubu bulunamadı: ${grup}`);
    const sl = await evds(`serieList/type=json&code=${g.DATAGROUP_CODE}`);
    for (const s of sl) {
      const ad = `${s.SERIE_NAME ?? ''}`;
      const vade = /1\s*Yıla\s*Kadar/i.test(ad) ? 'kisa' : /1\s*Yıl\s*(ve|veya)?\s*(Daha\s*)?Uzun|1\s*Yıldan\s*Uzun/i.test(ad) ? 'uzun' : null;
      const pb = /\b(TL|TRY|Türk Lirası)\b/i.test(ad) ? 'TRY' : /(USD|ABD\s*Doları|Dolar)/i.test(ad) ? 'USD' : /(EUR|Euro|Avro)/i.test(ad) ? 'EUR' : null;
      if (!vade || !pb) continue;
      const data = await evds(`series=${s.SERIE_CODE}&startDate=01-01-2010&endDate=${fmtD(today)}&type=json&frequency=5`);
      const col = s.SERIE_CODE.replace(/\./g, '_');
      const periods = (data.items ?? [])
        .map((it) => {
          const [y, m] = String(it.Tarih).split('-');
          const v = num(it[col]);
          return v == null ? null : { from: `${y}-${m.padStart(2, '0')}-01`, rate: v, verified: true };
        })
        .filter(Boolean);
      if (periods.length) series[`${grup}-${vade}-${pb}`] = periods;
    }
  }
  const keys = Object.keys(series);
  if (keys.length < 6) throw new Error(`mevduat: beklenen seriler bulunamadı (${keys.join(', ')}), YAZILMADI`);
  for (const [k, ps] of Object.entries(series)) for (const p of ps) if (!(p.rate >= 0 && p.rate < 200)) throw new Error(`mevduat ${k} ${p.from} oranı makul değil`);
  // EVDS'nin vermediği eski dönemler (UYAP tablolarından) korunur
  const onceki = await readJSON(path.join(DATA, 'mevduat-faizi.json'));
  for (const [k, eski] of Object.entries(onceki?.series ?? {})) {
    const ilk = series[k]?.[0]?.from ?? '9999';
    series[k] = [...eski.filter((p) => p.from < ilk), ...(series[k] ?? [])];
  }
  const ds = {
    id: 'mevduat-faizi',
    kind: 'mevduat',
    title: 'Bankalarca ve kamu bankalarınca mevduatlara uygulanan azami faiz oranları',
    source: 'TCMB Elektronik Veri Dağıtım Sistemi (EVDS)',
    sourceUrl: 'https://evds3.tcmb.gov.tr/',
    notes: 'Aylık seriler; ayın ilk gününden itibaren geçerli kabul edilir. 3095 s. K. m.4/a döviz alacakları için kamu bankalarının 1 yıl vadeli mevduat faizi esas alınır.',
    nextExpectedUpdate: addDays(todayISO(), 40),
    series: Object.fromEntries(Object.entries(series).sort()),
  };
  return commitDataset(ds, (p, n) => {
    const out = [];
    for (const [k, ps] of Object.entries(n.series)) {
      const old = p.series?.[k] ?? [];
      const yeni = ps.filter((x) => !old.some((o) => o.from === x.from));
      if (yeni.length) out.push(`${k}: ${yeni.length} yeni ay (son: ${yeni.at(-1).from} %${yeni.at(-1).rate})`);
    }
    return out;
  });
}

// ------------------------------------------------- Resmî Gazete izleyici
/**
 * Elle derlenen tarifelerin (AAÜT, harçlar, arabuluculuk, kıdem tavanı, asgari ücret, vergi dilimi,
 * kanuni faiz) yeni sürümünün yayımlanıp yayımlanmadığını Resmî Gazete fihristinden izler. Bulursa
 * data/alerts.json'a yazar; uygulama ilgili veri setini "güncelleme bekliyor" olarak gösterir ve CI
 * bakımcıya uyarı kaydı açar. (Tarife ekleri çoğu zaman taranmış görüntü olduğu için otomatik
 * ayrıştırılmaz; insan onayıyla işlenir.)
 */
const RG_KURALLARI = [
  { re: /Avukatl[ıi]k Asgari [ÜU]cret Tarifesi/i, ds: 'aaut' },
  { re: /Arabuluculuk Asgari [ÜU]cret Tarifesi/i, ds: 'arabuluculuk' },
  { re: /Harçlar Kanunu Genel Tebliği/i, ds: 'harclar' },
  { re: /Gelir Vergisi Genel Tebliği/i, ds: 'gelir-vergisi' },
  { re: /Bilirkişilik Asgari [ÜU]cret Tarifesi/i, ds: 'gider-avansi' },
  { re: /Asgari [ÜU]cret Tespit Komisyonu/i, ds: 'asgari-ucret' },
  { re: /Kanuni Faiz|3095 Sayılı/i, ds: 'yasal-faiz' },
  { re: /Mali ve Sosyal Haklar/i, ds: 'kidem-tavani' },
  { re: /Gider Avansı Tarifesi/i, ds: 'gider-avansi' },
];

async function updateRgIzleyici() {
  const file = path.join(DATA, 'alerts.json');
  const prev = (await readJSON(file)) ?? { lastScanned: null, alerts: [] };
  const today = todayISO();
  const start = prev.lastScanned ? addDays(prev.lastScanned, 1) : addDays(today, -7);
  const yeni = [];
  for (let d = start; d <= today; d = addDays(d, 1)) {
    const [y, m, dd] = d.split('-');
    const r = await fetch(`https://www.resmigazete.gov.tr/eskiler/${y}/${m}/${y}${m}${dd}.htm`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!r || !r.ok) continue;
    // Fihrist windows-1254 kodludur
    const dec = new TextDecoder('windows-1254').decode(await r.arrayBuffer());
    for (const mm of dec.matchAll(/href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      const baslik = decodeHtml(mm[2]).replace(/\s+/g, ' ').replace(/^[–-]+\s*/, '').trim();
      for (const k of RG_KURALLARI) {
        if (k.re.test(baslik) && !prev.alerts.some((a) => a.date === d && a.title === baslik)) {
          const url = mm[1].startsWith('http') ? mm[1] : `https://www.resmigazete.gov.tr/eskiler/${y}/${m}/${mm[1]}`;
          yeni.push({ date: d, title: baslik, url, dataset: k.ds, status: 'bekliyor' });
        }
      }
    }
  }
  const all = [...yeni, ...prev.alerts].slice(0, 200);
  // Veri setinde düzenleme tarihinden itibaren geçerli bir dönem varsa uyarı işlenmiş sayılır
  for (const a of all) {
    if (a.status !== 'bekliyor') continue;
    const ds = await readJSON(path.join(DATA, `${a.dataset}.json`));
    if ((ds?.periods ?? []).some((p) => p.from >= a.date)) a.status = 'islendi';
  }
  const next = { lastScanned: today, alerts: all };
  await writeJSON(file, next);
  if (yeni.length) {
    warn(`Resmî Gazete'de ilgili yeni düzenleme: ${yeni.map((a) => `${a.date} ${a.title}`).join(' | ')}`);
    rgUyarilari.push(...yeni);
  } else log(`rg: ${start} → ${today} tarandı, ilgili yeni düzenleme yok`);
}
const rgUyarilari = [];

// ------------------------------------------------------------- kanun metinleri
const KANUNLAR = [{ id: 'kanun-iik', no: '2004', tertip: '3', title: 'İcra ve İflas Kanunu (2004 sayılı)' }];

/** mevzuat.gov.tr HTML metnini maddelere ayırır. */
function parseKanun(html) {
  const body = html.slice(html.search(/<body/i));
  const paras = body
    .split(/<\/p>|<br\s*\/?>/i)
    .map((p) => decodeHtml(p.replace(/\s+/g, ' ')).replace(/\s+/g, ' ').replace(/\[\d+\]/g, '').trim())
    .filter(Boolean);
  const maddeler = [];
  let cur = null;
  const RE = /^((?:Ek|Geçici|EK|GEÇİCİ)\s+)?(?:Madde|MADDE)\s+(\d+(?:\s*\/\s*[a-zA-ZçğıöşüÇĞİÖŞÜ]+)?)\s*[-–—]\s*(.*)$/;
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    const m = p.match(RE);
    if (m) {
      let baslik = '';
      // Başlık, maddeden önceki ":" ile biten kısa paragraftır
      if (cur && cur.metin.length && /:\s*$/.test(cur.metin.at(-1)) && cur.metin.at(-1).length < 160) baslik = cur.metin.pop().replace(/:\s*$/, '');
      else if (!cur && i > 0 && /:\s*$/.test(paras[i - 1])) baslik = paras[i - 1].replace(/:\s*$/, '');
      const tur = m[1] ? (m[1].toLowerCase().startsWith('ek') ? 'ek' : 'gecici') : 'asil';
      const no = m[2].replace(/\s+/g, '');
      cur = { no: tur === 'asil' ? no : `${tur === 'ek' ? 'Ek ' : 'Geçici '}${no}`, tur, baslik, metin: m[3] ? [m[3]] : [] };
      maddeler.push(cur);
    } else if (cur) {
      cur.metin.push(p);
    }
  }
  return maddeler.map((x) => ({ no: x.no, tur: x.tur, baslik: x.baslik, metin: x.metin.join('\n') }));
}

async function updateKanunlar() {
  for (const k of KANUNLAR) {
    const url = `https://www.mevzuat.gov.tr/anasayfa/MevzuatFihristDetayIframe?MevzuatTur=1&MevzuatNo=${k.no}&MevzuatTertip=${k.tertip}`;
    const html = await fetchText(url);
    const maddeler = parseKanun(html);
    const asil = maddeler.filter((m) => m.tur === 'asil');
    if (asil.length < 300 || !asil.some((m) => m.no === '1') || !asil.some((m) => m.no === '80')) {
      throw new Error(`${k.id}: ayrıştırma şüpheli (${asil.length} asıl madde), YAZILMADI`);
    }
    const ds = {
      id: k.id,
      kind: 'kanun',
      title: k.title,
      source: 'Mevzuat Bilgi Sistemi (mevzuat.gov.tr) — Cumhurbaşkanlığı İdari İşler Başkanlığı',
      sourceUrl: `https://www.mevzuat.gov.tr/mevzuat?MevzuatNo=${k.no}&MevzuatTur=1&MevzuatTertip=${k.tertip}`,
      notes: 'Değişiklik notları metinde parantez içinde korunmuştur. Resmi metin için kaynağa bakınız.',
      nextExpectedUpdate: addDays(todayISO(), 31),
      maddeler,
    };
    await commitDataset(ds, (p, n) => {
      const pm = new Map((p.maddeler ?? []).map((m) => [m.no, m.metin]));
      const out = [];
      for (const m of n.maddeler) {
        if (!pm.has(m.no)) out.push(`Madde ${m.no} eklendi`);
        else if (pm.get(m.no) !== m.metin) out.push(`Madde ${m.no} değişti`);
      }
      return out.length ? out : ['Biçimsel güncelleme'];
    });
  }
}

// --------------------------------------------------------- manifest + eskime
const GRACE_DAYS = 3;

async function buildManifest() {
  const alerts = (await readJSON(path.join(DATA, 'alerts.json')))?.alerts ?? [];
  const bekleyen = new Set(alerts.filter((a) => a.status === 'bekliyor').map((a) => a.dataset));
  const files = (await readdir(DATA)).filter((f) => f.endsWith('.json') && !['manifest.json', 'changelog.json', 'alerts.json'].includes(f));
  const today = todayISO();
  const datasets = [];
  const stale = [];
  for (const f of files.sort()) {
    const ds = await readJSON(path.join(DATA, f));
    if (!ds?.id) continue;
    const raw = await readFile(path.join(DATA, f));
    const isStale = !!ds.nextExpectedUpdate && addDays(ds.nextExpectedUpdate, GRACE_DAYS) < today;
    if (isStale) stale.push(`${ds.id} (beklenen: ${ds.nextExpectedUpdate})`);
    const unverified =
      !!ds.hasUnverified || (ds.periods ?? []).some((p) => p.verified === false);
    datasets.push({
      id: ds.id,
      title: ds.title,
      kind: ds.kind,
      file: f,
      version: ds.version,
      hash: contentHash(ds),
      bytes: raw.length,
      updatedAt: ds.updatedAt,
      checkedAt: ds.checkedAt ?? null,
      nextExpectedUpdate: ds.nextExpectedUpdate ?? null,
      stale: isStale,
      unverified,
      pendingOfficial: bekleyen.has(ds.id),
      source: ds.source,
    });
  }
  const manifest = { schema: 1, generatedAt: nowTR(), datasets, alerts: alerts.filter((a) => a.status === 'bekliyor') };
  await writeJSON(path.join(DATA, 'manifest.json'), manifest);
  return { manifest, stale };
}

async function writeChangelog() {
  const file = path.join(DATA, 'changelog.json');
  const prev = await readJSON(file, { entries: [] });
  const entries = [...changelog.entries.reverse(), ...prev.entries].slice(0, 500);
  await writeJSON(file, { entries });
}

async function syncPublic() {
  // Açık veri deposunda public/ yoktur; Pages doğrudan data/ klasörünü sunar
  if (!existsSync(path.join(ROOT, 'public'))) return;
  await mkdir(PUBLIC_DATA, { recursive: true });
  for (const f of await readdir(DATA)) {
    if (f.endsWith('.json')) await copyFile(path.join(DATA, f), path.join(PUBLIC_DATA, f));
  }
}

// ---------------------------------------------------------------------- ana
const JOBS = {
  tufe: updateTufe,
  ufe: updateUfe,
  faiz: updateTcmbRates,
  doviz: updateFx,
  mevduat: updateMevduat,
  kanun: updateKanunlar,
  rg: updateRgIzleyici,
};

async function main() {
  await mkdir(HISTORY, { recursive: true });
  const failures = [];
  if (!OFFLINE) {
    for (const [name, job] of Object.entries(JOBS)) {
      if (ONLY && !ONLY.includes(name)) continue;
      try {
        await job();
      } catch (e) {
        failures.push(`${name}: ${e.message}`);
        warn(`${name} başarısız: ${e.message}`);
      }
    }
  }
  if (changelog.entries.length) await writeChangelog();
  else if (!existsSync(path.join(DATA, 'changelog.json'))) await writeJSON(path.join(DATA, 'changelog.json'), { entries: [] });
  const { manifest, stale } = await buildManifest();
  await syncPublic();

  log(`manifest: ${manifest.datasets.length} veri seti`);
  if (changelog.entries.length) log(`değişen: ${changelog.entries.map((e) => e.id).join(', ')}`);
  if (stale.length) warn(`ESKİMİŞ VERİ: ${stale.join('; ')}`);
  const unverified = manifest.datasets.filter((d) => d.unverified).map((d) => d.id);
  if (unverified.length) warn(`Teyit bekleyen kayıt içeren setler: ${unverified.join(', ')}`);
  if (failures.length) {
    warn(`Başarısız işler:\n  ${failures.join('\n  ')}`);
    process.exitCode = 1;
  }
  if (STRICT && stale.length) process.exitCode = 2;
  // CI için özet çıktı
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['## Veri güncelleme özeti', ''];
    for (const e of changelog.entries) lines.push(`- **${e.title}**: ${e.from ?? '-'} → ${e.to}`, ...e.changes.slice(0, 20).map((c) => `  - ${c}`));
    if (!changelog.entries.length) lines.push('Değişiklik yok.');
    if (stale.length) lines.push('', `⚠️ Eskimiş veri: ${stale.join(', ')}`);
    if (failures.length) lines.push('', `❌ Hatalar: ${failures.join('; ')}`);
    await writeFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n', { flag: 'a' });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

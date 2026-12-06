/**
 * Локализованные ссылки для WhatsApp: превью под URL берётся с целевой страницы (OG-теги).
 * Для EN — прокси /p/HZ123?lang=en с английскими og:title/description из каталога.
 */
function catalog() {
  return require('./property-catalog');
}

// RU/ES: /ru/property/… /es/property/… — EN: /property/… (без /en/, такого пути на сайте нет)
const PROPERTY_URL_RE =
  /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi;

/** Любая ссылка на housetenerife.eu (в т.ч. выдуманные /objekt/123). */
const ANY_HT_URL_RE =
  /https?:\/\/(?:www\.)?housetenerife\.eu\/[^\s<>\])"'{}]+/gi;

let urlIndex = null;
let slugIndex = null;

function getPublicBase() {
  const explicit = process.env.PUBLIC_BASE_URL || process.env.BOT_PUBLIC_URL;
  if (explicit) return String(explicit).replace(/\/$/, '');
  const railway = process.env.RAILWAY_PUBLIC_DOMAIN;
  if (railway) return `https://${railway.replace(/^https?:\/\//, '')}`;
  return null;
}

function propertySlugFromPath(pathname) {
  const m = String(pathname || '').match(/\/property\/([^/]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function normalizePropertyPath(url) {
  try {
    let pathname = new URL(url).pathname.replace(/\/+$/, '').toLowerCase();
    // На housetenerife.eu английская версия — /property/…, не /en/property/…
    if (pathname.startsWith('/en/property/')) {
      pathname = pathname.replace(/^\/en\/property\//, '/property/');
    }
    return pathname;
  } catch {
    return '';
  }
}

function rebuildUrlIndex() {
  urlIndex = new Map();
  slugIndex = new Map();
  const data = catalog().load();
  /** @type {Map<string, object[]>} */
  const byListingNum = new Map();
  for (const item of data.items) {
    const candidates = new Set([item.url, ...(item.urls ? Object.values(item.urls) : [])].filter(Boolean));
    for (const u of candidates) {
      const key = normalizePropertyPath(u);
      if (key) urlIndex.set(key, item);
      const slug = propertySlugFromPath(key);
      if (slug) {
        slugIndex.set(slug, item);
        const listingId = listingIdFromSlug(slug);
        if (listingId) {
          const arr = byListingNum.get(listingId) || [];
          arr.push(item);
          byListingNum.set(listingId, arr);
        }
      }
    }
    if (item.id) urlIndex.set(String(item.id).toUpperCase(), item);
  }
  // Число из slug (2545) → объект, только если однозначное совпадение
  for (const [num, items] of byListingNum.entries()) {
    const unique = [...new Map(items.map((it) => [String(it.id || it.url).toUpperCase(), it])).values()];
    if (unique.length === 1) urlIndex.set(num, unique[0]);
  }
}

function ensureIndex() {
  if (!urlIndex) rebuildUrlIndex();
}

function listingIdFromSlug(slug) {
  // …-2545, …-2545-2 (дубль), …-2545-ru / …-2545-cs (язык в slug)
  const m = String(slug || '').match(/-(\d{2,6})(?:-(?:\d+|[a-z]{2}))?$/i);
  return m ? m[1] : null;
}

function cleanHtPropertyUrl(raw) {
  const s = String(raw || '').trim();
  const m = s.match(
    /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[a-z0-9]+(?:-[a-z0-9]+)*/i
  );
  if (m) return m[0].replace(/\/+$/, '');
  return s.replace(/[.,;:!?)]+$/, '');
}

function findItemByUrl(url) {
  ensureIndex();
  const cleaned = cleanHtPropertyUrl(splitGluedUrlTail(url).url);
  const key = normalizePropertyPath(cleaned);
  if (key && urlIndex.has(key)) return urlIndex.get(key);
  const slug = propertySlugFromPath(key);
  if (slug && slugIndex.has(slug)) return slugIndex.get(slug);

  const listingId = listingIdFromSlug(slug);
  if (!listingId || !slugIndex) return null;
  const tokens = new Set(
    String(slug)
      .split('-')
      .filter((t) => t.length > 2 && !/^\d+$/.test(t))
  );
  let best = null;
  let bestN = 0;
  let unique = null;
  let uniqueCount = 0;
  for (const [s, item] of slugIndex.entries()) {
    if (listingIdFromSlug(s) !== listingId) continue;
    unique = item;
    uniqueCount += 1;
    const n = String(s)
      .split('-')
      .filter((t) => tokens.has(t)).length;
    if (n > bestN) {
      bestN = n;
      best = item;
    }
  }
  if (best && bestN >= 1) return best;
  if (uniqueCount === 1) return unique;
  return null;
}

/** Убирает несуществующий префикс /en/ (404 на сайте). */
function stripInvalidEnPrefix(url) {
  return String(url || '').replace(
    /^(https?:\/\/(?:www\.)?housetenerife\.eu)\/en(\/property\/)/i,
    '$1$2'
  );
}

function findItemByPropertyId(id) {
  ensureIndex();
  return urlIndex.get(String(id || '').toUpperCase()) || null;
}

function repairKnownUrlSpacing(text) {
  return String(text || '')
    .replace(/https?:\s*\/\/\s*/gi, (match) =>
      match.toLowerCase().startsWith('https') ? 'https://' : 'http://'
    )
    .replace(/www\s*\.\s*/gi, 'www.')
    .replace(/housetenerife\s*\.\s*eu/gi, 'housetenerife.eu')
    .replace(/(housetenerife\.eu)\s*\/\s*/gi, '$1/')
    // Только доклейка кусков slug у /property/…, не «objekt/123 closest»
    .replace(
      /(https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[a-z0-9-]*)\s+([a-z0-9-]+\/?)/gi,
      '$1$2'
    );
}

function hasEnglishCatalogCopy(item) {
  const t = item.titles?.en;
  const d = item.descriptions?.en;
  return Boolean(t && t.length > 2 && d && d.length > 40);
}

/**
 * URL для отправки клиенту (WhatsApp preview = OG целевой страницы).
 */
function getShareUrl(item, lang) {
  if (!item) return '';
  const { getLocalizedItem, normalizeLang } = catalog();
  const l = normalizeLang(lang);
  const base = getPublicBase();

  const localizedUrl = stripInvalidEnPrefix(
    getLocalizedItem(item, l).url || item.url || ''
  );
  // В чат-подборке предпочитаем канонический URL карточки на сайте —
  // short-link /p/HZ… ломает webchat-гарды и превью не хуже.
  if (/housetenerife\.eu\/(?:[a-z]{2}\/)?property\//i.test(localizedUrl)) {
    return localizedUrl;
  }

  if (l === 'en' && base && item.id && hasEnglishCatalogCopy(item)) {
    return `${base}/p/${encodeURIComponent(item.id)}?lang=en`;
  }

  return localizedUrl;
}

/**
 * Обрезает хвост, который модель приклеила к URL (…/slugWhichonefeels).
 */
function splitGluedUrlTail(rawUrl) {
  const original = String(rawUrl || '');
  const url = original.replace(/[.,;:!?)]+$/g, '');

  // …/objekt/11223Whichone → …/objekt/11223 + Whichone
  const gluedDigits = url.match(
    /^(https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?[a-z]+\/\d{2,})([A-Za-zА-Яа-яЁё].*)$/i
  );
  if (gluedDigits) {
    return { url: gluedDigits[1], tail: gluedDigits[2] };
  }

  // …/property/some-slug)Wilje  or …/slugWhichone  or …/slug/)Word
  const prop = original.match(
    /^(https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[a-z0-9-]+\/?)(?:\))([A-Za-zА-Яа-яЁё][\s\S]*)$/i
  );
  if (prop) {
    return { url: prop[1], tail: prop[2] };
  }
  const propCap = url.match(
    /^(https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[a-z0-9-]+\/?)\)?([A-ZА-ЯЁ][A-Za-zА-Яа-яЁё].*)$/
  );
  if (propCap) {
    return { url: propCap[1], tail: propCap[2] };
  }

  return { url, tail: '' };
}

function formatUrlTail(tail) {
  if (!tail) return '';
  let t = String(tail).trim();
  t = t
    .replace(/^Whichonefeels\b/i, 'Which one feels')
    .replace(/^Whichone\b/i, 'Which one')
    .replace(/^Какойвариант\b/i, 'Какой вариант');
  return /^[A-ZА-ЯЁ]/.test(t) ? `\n${t}` : ` ${t}`;
}

function isCatalogPropertyUrl(url) {
  ensureIndex();
  const item = findItemByUrl(url);
  if (item) return true;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    if (!/\/property\//i.test(pathname)) return false;
    // /en/property/… на сайте нет — но slug может быть валидным
    const normalized = pathname.replace(/^\/en\/property\//i, '/property/');
    return Boolean(findItemByUrl(`https://housetenerife.eu${normalized}/`));
  } catch {
    return false;
  }
}

function hasValidCatalogPropertyLinks(text) {
  if (!text) return false;
  ensureIndex();
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  const matches = String(text).match(re) || [];
  return matches.some((u) => isCatalogPropertyUrl(splitGluedUrlTail(u).url));
}

function hasInventedHtLinks(text) {
  if (!text) return false;
  ensureIndex();
  const re = new RegExp(ANY_HT_URL_RE.source, 'gi');
  const matches = String(text).match(re) || [];
  if (!matches.length) return false;
  return matches.some((raw) => {
    const { url } = splitGluedUrlTail(raw);
    if (/\/objekt\b|\/object\b|\/listing\b|\/id\/\d+/i.test(url)) return true;
    if (/\/property\//i.test(url)) return !isCatalogPropertyUrl(url);
    try {
      const path = new URL(url).pathname.replace(/\/+$/, '') || '/';
      if (path === '/' || path === '/ru' || path === '/es' || path === '/en') return false;
      return !/\/property\//i.test(path);
    } catch {
      return true;
    }
  });
}

/**
 * В подборке объектов оставляет только реальные карточки каталога House Tenerife
 * и внутренние proxy-ссылки /p/HZ… для локализованного preview.
 */
function stripNonCatalogUrls(text) {
  if (!text || typeof text !== 'string') return text;
  const publicBase = getPublicBase();
  let publicOrigin = '';
  try {
    publicOrigin = publicBase ? new URL(publicBase).origin : '';
  } catch {
    publicOrigin = '';
  }

  const isAllowed = (raw) => {
    const cleaned = String(raw || '').replace(/[.,;:!?)]+$/g, '');
    if (isCatalogPropertyUrl(cleaned)) return true;
    try {
      const parsed = new URL(cleaned);
      return (
        Boolean(publicOrigin) &&
        parsed.origin === publicOrigin &&
        /^\/p\/HZ[\w-]+/i.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  };

  const markdownUrlRe = /\[([^\]]+)\]\((https?:\/\/[^\s<>)]+)\)/gi;
  let out = String(text).replace(markdownUrlRe, (match, label, url) =>
    isAllowed(url) ? match : String(label || '').trim()
  );
  const anyUrlRe = /https?:\/\/[^\s<>\])"'{}]+/gi;
  out = out.replace(anyUrlRe, (raw) => (isAllowed(raw) ? raw : ''));
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function normalizeShareUrlKey(url) {
  try {
    const u = new URL(stripInvalidEnPrefix(url));
    return `${u.origin}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return String(url || '')
      .trim()
      .toLowerCase()
      .replace(/\/+$/, '');
  }
}

function extractPropertyUrlsFromText(text) {
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  return String(text || '').match(re) || [];
}

/** URL объектов, которые уже показывали в этом чате (чтобы не липнуть к одной ссылке). */
function collectRecentPropertyUrls(history, limit = 12) {
  const out = [];
  const seen = new Set();
  const msgs = [...(history || [])].reverse();
  for (const m of msgs) {
    if (m.sender !== 'assistant') continue;
    for (const raw of extractPropertyUrlsFromText(m.text)) {
      const key = normalizeShareUrlKey(splitGluedUrlTail(raw).url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(stripInvalidEnPrefix(splitGluedUrlTail(raw).url));
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Подменяет выдуманные / битые ссылки на реальные из каталога (preferredUrls).
 * Также локализует валидные /property/… ссылки.
 * @param {object} [options]
 * @param {string[]} [options.wantedTypes] — если задано, чужой тип (апартаменты при запросе вилл) заменяется
 * @param {string[]} [options.avoidUrls] — недавно показанные URL (подставлять в последнюю очередь)
 */
function repairPropertyUrlsInText(text, lang, preferredUrls = [], options = {}) {
  if (!text || typeof text !== 'string') return text;
  ensureIndex();

  const wantedTypes = Array.isArray(options.wantedTypes) ? options.wantedTypes : [];
  const avoidKeys = new Set(
    (options.avoidUrls || []).map((u) => normalizeShareUrlKey(u)).filter(Boolean)
  );
  const { itemMatchesPropertyTypes } = require('./property-types');

  const pool = [];
  const poolSeen = new Set();
  const pushPool = (u) => {
    const cleaned = stripInvalidEnPrefix(String(u || '').trim());
    if (!cleaned) return;
    const key = normalizeShareUrlKey(cleaned);
    if (poolSeen.has(key)) return;
    poolSeen.add(key);
    pool.push(cleaned);
  };
  // Сначала свежие из каталога, потом уже показанные (если больше нечего)
  const preferred = [...(preferredUrls || [])];
  const fresh = [];
  const reused = [];
  for (const u of preferred) {
    const key = normalizeShareUrlKey(u);
    if (avoidKeys.has(key)) reused.push(u);
    else fresh.push(u);
  }
  for (const u of fresh) pushPool(u);
  for (const u of reused) pushPool(u);

  let poolIdx = 0;
  const usedKeys = new Set();
  const nextPreferred = () => {
    while (poolIdx < pool.length) {
      const pref = pool[poolIdx++];
      const key = normalizeShareUrlKey(pref);
      if (usedKeys.has(key)) continue;
      usedKeys.add(key);
      return pref;
    }
    return null;
  };

  let out = repairKnownUrlSpacing(text);
  out = out.replace(new RegExp(ANY_HT_URL_RE.source, 'gi'), (raw) => {
    const { url: sliced, tail } = splitGluedUrlTail(raw);
    const item = findItemByUrl(sliced);
    const suffix = formatUrlTail(tail);

    if (item) {
      let share = getShareUrl(item, lang);
      const key = normalizeShareUrlKey(share);
      const typeOk =
        !wantedTypes.length || itemMatchesPropertyTypes(item, wantedTypes);
      const recentlyShown = avoidKeys.has(key);
      // Повтор / чужой тип / уже показывали в чате → следующая из каталога
      if (!typeOk || usedKeys.has(key) || recentlyShown) {
        const pref = nextPreferred();
        if (pref) return `${pref}${suffix}`;
        if (!typeOk || usedKeys.has(key)) return suffix.trimStart();
        // recentlyShown but no alternatives — keep once
        if (usedKeys.has(key)) return suffix.trimStart();
      }
      usedKeys.add(key);
      return `${share}${suffix}`;
    }

    const pref = nextPreferred();
    if (pref) return `${pref}${suffix}`;
    return suffix.trimStart();
  });

  // Схлопнуть подряд идущие одинаковые ссылки (копипаст / двойная вставка)
  out = collapseAdjacentDuplicateUrls(out);

  return out.replace(/[ \t]{2,}/g, ' ').replace(/ \n/g, '\n').trim();
}

/** Убирает подряд дублирующиеся housetenerife URL (часто при копировании). */
function collapseAdjacentDuplicateUrls(text) {
  if (!text) return text;
  const re = new RegExp(ANY_HT_URL_RE.source, 'gi');
  let lastKey = null;
  const cleaned = String(text).replace(re, (raw) => {
    const key = normalizeShareUrlKey(splitGluedUrlTail(raw).url);
    if (key && key === lastKey) return '';
    lastKey = key;
    return raw;
  });
  return cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ');
}

/** Есть ли в тексте повторяющиеся /property/… ссылки */
function hasDuplicatePropertyUrls(text) {
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  const matches = String(text || '').match(re) || [];
  if (matches.length < 2) return false;
  const keys = matches.map((u) => normalizeShareUrlKey(splitGluedUrlTail(u).url));
  return new Set(keys).size < keys.length;
}

/** Есть ли ссылки на объекты другого типа, чем запросил клиент */
function hasMismatchedPropertyTypeUrls(text, wantedTypes) {
  if (!wantedTypes?.length || !text) return false;
  const { itemMatchesPropertyTypes } = require('./property-types');
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  const matches = String(text).match(re) || [];
  for (const raw of matches) {
    const item = findItemByUrl(splitGluedUrlTail(raw).url);
    if (item && !itemMatchesPropertyTypes(item, wantedTypes)) return true;
  }
  return false;
}

function parseEuroNearText(chunk) {
  const re = /€\s*([\d][\d\s.,]{2,})|([\d][\d\s.,]{2,})\s*(?:€|eur|евро)/gi;
  let last = null;
  let m;
  while ((m = re.exec(String(chunk || '')))) {
    const digits = String(m[1] || m[2] || '').replace(/[^\d]/g, '');
    if (digits.length < 4) continue;
    const v = parseInt(digits, 10);
    if (Number.isFinite(v) && v >= 1000) last = v;
  }
  return last;
}

/**
 * Цена рядом со ссылкой не совпадает с каталогом — типичная галлюцинация
 * («бизнес €720k» + URL виллы за другую сумму).
 */
function hasMismatchedListingPrices(text) {
  if (!text) return false;
  ensureIndex();
  const { parseItemPriceEur } = catalog();
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  const s = String(text);
  let m;
  while ((m = re.exec(s))) {
    const item = findItemByUrl(splitGluedUrlTail(m[0]).url);
    if (!item) continue;
    const catalogPrice = parseItemPriceEur(item);
    if (!catalogPrice) continue;
    const start = Math.max(0, m.index - 220);
    const before = s.slice(start, m.index);
    const stated = parseEuroNearText(before);
    if (!stated) continue;
    const tol = Math.max(5000, Math.round(catalogPrice * 0.05));
    if (Math.abs(stated - catalogPrice) > tol) return true;
  }
  return false;
}

/**
 * В тексте «бизнес/ресторан», а URL — вилла/апартаменты (или наоборот).
 */
function hasMismatchedListingLabels(text) {
  if (!text) return false;
  ensureIndex();
  const re = new RegExp(PROPERTY_URL_RE.source, 'gi');
  const s = String(text);
  let m;
  while ((m = re.exec(s))) {
    const item = findItemByUrl(splitGluedUrlTail(m[0]).url);
    if (!item) continue;
    const { getItemPropertyCategories } = require('./property-types');
    const cats = getItemPropertyCategories(item);
    const start = Math.max(0, m.index - 220);
    const before = s.slice(start, m.index).toLowerCase();
    const labelBiz =
      /бизнес|ресторан|бар\b|кафе|торгов|отель|hotel|паб|аптека|negocio|business\s+center|готовый\s+бизнес/i.test(
        before
      );
    const labelRes =
      /вилл|апартамент|квартир|дуплекс|dupleks|таунхаус|пентхаус|студи/i.test(before);
    const itemBiz = cats.includes('business') || cats.includes('commercial');
    const itemRes = cats.some((c) => c === 'apartments' || c === 'villas' || c === 'houses');
    if (labelBiz && itemRes && !itemBiz) return true;
    if (labelRes && itemBiz && !itemRes) return true;
  }
  return false;
}

/**
 * Заменяет все ссылки housetenerife.eu/property/... на язык пользователя.
 */
function localizeUrlsInText(text, lang) {
  if (!text || typeof text !== 'string') return text;
  ensureIndex();
  return repairKnownUrlSpacing(text).replace(
    /(https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'{}]+)(\)?[A-Za-zА-Яа-яЁё][^\n]*)?/gi,
    (full, rawUrl, glued) => {
      const { url, tail } = splitGluedUrlTail(glued ? `${rawUrl}${glued}` : rawUrl);
      const item = findItemByUrl(url);
      const suffix = formatUrlTail(tail || '');
      if (item) return `${getShareUrl(item, lang)}${suffix}`;
      return suffix ? `${url}${suffix}` : url;
    }
  );
}

function invalidateUrlIndex() {
  urlIndex = null;
  slugIndex = null;
}

module.exports = {
  getPublicBase,
  getShareUrl,
  localizeUrlsInText,
  repairPropertyUrlsInText,
  stripNonCatalogUrls,
  hasValidCatalogPropertyLinks,
  hasInventedHtLinks,
  hasDuplicatePropertyUrls,
  hasMismatchedPropertyTypeUrls,
  hasMismatchedListingPrices,
  hasMismatchedListingLabels,
  collectRecentPropertyUrls,
  findItemByUrl,
  findItemByPropertyId,
  cleanHtPropertyUrl,
  splitGluedUrlTail,
  rebuildUrlIndex,
  invalidateUrlIndex,
  hasEnglishCatalogCopy
};

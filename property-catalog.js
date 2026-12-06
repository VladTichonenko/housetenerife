const fs = require('fs');
const path = require('path');
const { derivePriceTarget } = require('./dialog-context');
const { isListingAvailable } = require('./property-status');
const { detectFeatureWishes, scoreFeatureFit } = require('./property-features');
const {
  itemMatchesMicroAreas,
  scoreMicroAreaFit,
  detectMicroAreas,
  detectItemMicroAreas
} = require('./location-matching');
const {
  getItemPropertyCategories,
  itemMatchesPropertyTypes,
  scorePropertyTypeFit,
  formatDetectedTypes,
  expandSoftPropertyTypes,
  expandLastResortPropertyTypes
} = require('./property-types');
const {
  getPrimaryMacroRegion,
  itemMatchesRegions,
  scoreRegionFit,
  formatRegionLabel
} = require('./catalog-regions');
const {
  filterByBusinessSectors,
  scoreBusinessSectorFit,
} = require('./business-sectors');

function resolveCatalogPath() {
  if (process.env.PROPERTIES_PATH) return process.env.PROPERTIES_PATH;
  return path.join(__dirname, 'data', 'properties.json');
}

const DATA = resolveCatalogPath();
const SUPPORTED_LANGS = ['ru', 'en', 'es', 'de', 'fr', 'pl', 'nl', 'cs', 'it', 'pt', 'tr', 'uk'];

let cache = null;
let cacheMtimeMs = 0;

function load() {
  try {
    const st = fs.statSync(DATA);
    if (cache && st.mtimeMs === cacheMtimeMs) return cache;
    cacheMtimeMs = st.mtimeMs;
    const raw = fs.readFileSync(DATA, 'utf8');
    cache = JSON.parse(raw);
  } catch {
    cache = { items: [], syncedAt: null, count: 0 };
    cacheMtimeMs = 0;
  }
  if (!cache.items) cache.items = [];
  cache.items = cache.items.map(normalizeItem);
  return cache;
}

/** Сброс кэша после npm run sync-db при долгоживущем процессе */
function reload() {
  cache = null;
  cacheMtimeMs = 0;
  try {
    require('./property-share').invalidateUrlIndex();
  } catch {
    /* property-share optional at load */
  }
  return load();
}

function extractPropertyId(item) {
  const blob = [item.description, item.overview, item.title].join(' ');
  const m = blob.match(/\bHZ\d+\b/i);
  return m ? m[0].toUpperCase() : null;
}

/** Приводит старые записи (только RU) к мультиязычной структуре */
function normalizeItem(item) {
  if (item.titles && item.descriptions) {
    if (!item.id) item.id = extractPropertyId(item);
    return item;
  }
  const ruUrl = item.url || '';
  return {
    ...item,
    id: extractPropertyId(item),
    urls: item.urls || { ru: ruUrl },
    titles: item.titles || { ru: item.title || '' },
    descriptions: item.descriptions || { ru: item.description || '' },
    overviews: item.overviews || { ru: item.overview || '' }
  };
}

function normalizeLang(lang) {
  const l = String(lang || 'ru').toLowerCase().slice(0, 2);
  if (l === 'be') return 'ru';
  return SUPPORTED_LANGS.includes(l) ? l : 'en';
}

const FALLBACK_CHAIN = {
  ru: ['ru'],
  // У части объектов нет /es/ страницы на сайте — лучше EN, чем RU
  es: ['es', 'en', 'ru'],
  en: ['en', 'es', 'ru'],
  // DE/FR/PL/NL страницы есть на сайте; если в JSON ещё нет — fallback на EN
  de: ['de', 'en', 'es', 'ru'],
  fr: ['fr', 'en', 'es', 'ru'],
  pl: ['pl', 'en', 'es', 'ru'],
  nl: ['nl', 'en', 'es', 'ru'],
  cs: ['cs', 'en', 'es', 'ru'],
  it: ['it', 'en', 'es', 'ru'],
  pt: ['pt', 'en', 'es', 'ru'],
  tr: ['tr', 'en', 'es', 'ru'],
  uk: ['uk', 'en', 'ru']
};

function pickLocalized(map, langChain, { allowCyrillic = true, strict = false } = {}) {
  if (!map || typeof map !== 'object') return '';
  for (const code of langChain) {
    const v = map[code];
    if (v == null || !String(v).trim()) continue;
    if (!allowCyrillic && containsCyrillic(v)) continue;
    return String(v);
  }
  if (strict) return '';
  const rest = Object.values(map).find((v) => {
    if (v == null || !String(v).trim()) return false;
    if (!allowCyrillic && containsCyrillic(v)) return false;
    return true;
  });
  return rest ? String(rest) : '';
}

/** Заголовок из EN/ES slug, если в JSON нет локализованного titles.* */
function titleFromPropertyUrl(url) {
  try {
    const m = String(url || '').match(/\/property\/([^/?#]+)/i);
    if (!m) return '';
    const slug = decodeURIComponent(m[1])
      .replace(/\/+$/, '')
      .replace(/-\d{2,5}$/, '') // trailing listing id
      .replace(/[-_]+/g, ' ')
      .trim();
    if (!slug || /[а-яё]/i.test(slug)) return '';
    return slug.replace(/\b\w/g, (c) => c.toUpperCase());
  } catch {
    return '';
  }
}

function looksCyrillicHeavy(text) {
  const s = String(text || '');
  const cyr = (s.match(/[а-яё]/gi) || []).length;
  const lat = (s.match(/[a-z]/gi) || []).length;
  return cyr >= 8 && cyr > lat;
}

function containsCyrillic(text) {
  return /[а-яё]/i.test(String(text || ''));
}

const SLUG_TYPE_WORDS = {
  en: {
    apartments: 'Apartment',
    apartment: 'Apartment',
    apartamentos: 'Apartment',
    apartamenty: 'Apartment',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Parking',
    house: 'House',
    houses: 'House',
    casa: 'House',
    land: 'Land',
    plot: 'Plot',
    commercial: 'Commercial',
    penthouse: 'Penthouse',
    studio: 'Studio',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Restaurant',
  },
  es: {
    apartments: 'Apartamento',
    apartment: 'Apartamento',
    apartamentos: 'Apartamento',
    apartamenty: 'Apartamento',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Parking',
    house: 'Casa',
    houses: 'Casa',
    casa: 'Casa',
    land: 'Terreno',
    plot: 'Parcela',
    commercial: 'Comercial',
    penthouse: 'Ático',
    studio: 'Estudio',
    duplex: 'Dúplex',
    bar: 'Bar',
    restaurant: 'Restaurante',
  },
  de: {
    apartments: 'Apartment',
    apartment: 'Apartment',
    apartamentos: 'Apartment',
    apartamenty: 'Apartment',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Parkplatz',
    house: 'Haus',
    houses: 'Haus',
    casa: 'Haus',
    land: 'Grundstück',
    plot: 'Grundstück',
    commercial: 'Gewerbe',
    penthouse: 'Penthouse',
    studio: 'Studio',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Restaurant',
  },
  fr: {
    apartments: 'Appartement',
    apartment: 'Appartement',
    apartamentos: 'Appartement',
    apartamenty: 'Appartement',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Parking',
    house: 'Maison',
    houses: 'Maison',
    casa: 'Maison',
    land: 'Terrain',
    plot: 'Terrain',
    commercial: 'Commercial',
    penthouse: 'Penthouse',
    studio: 'Studio',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Restaurant',
  },
  pl: {
    apartments: 'Apartament',
    apartment: 'Apartament',
    apartamentos: 'Apartament',
    apartamenty: 'Apartament',
    villas: 'Willa',
    villa: 'Willa',
    parking: 'Parking',
    house: 'Dom',
    houses: 'Dom',
    casa: 'Dom',
    land: 'Działka',
    plot: 'Działka',
    commercial: 'Komercja',
    penthouse: 'Penthouse',
    studio: 'Kawalerka',
    duplex: 'Bliźniak',
    bar: 'Bar',
    restaurant: 'Restauracja',
  },
  nl: {
    apartments: 'Appartement',
    apartment: 'Appartement',
    apartamentos: 'Appartement',
    apartamenty: 'Appartement',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Parkeerplaats',
    house: 'Huis',
    houses: 'Huis',
    casa: 'Huis',
    land: 'Grond',
    plot: 'Kavel',
    commercial: 'Commercieel',
    penthouse: 'Penthouse',
    studio: 'Studio',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Restaurant',
  },
  it: {
    apartments: 'Appartamento',
    apartment: 'Appartamento',
    apartamentos: 'Appartamento',
    apartamenty: 'Appartamento',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Posto auto',
    house: 'Casa',
    houses: 'Casa',
    casa: 'Casa',
    land: 'Terreno',
    plot: 'Terreno',
    commercial: 'Commerciale',
    penthouse: 'Attico',
    studio: 'Monolocale',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Ristorante',
  },
  pt: {
    apartments: 'Apartamento',
    apartment: 'Apartamento',
    apartamentos: 'Apartamento',
    apartamenty: 'Apartamento',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Estacionamento',
    house: 'Casa',
    houses: 'Casa',
    casa: 'Casa',
    land: 'Terreno',
    plot: 'Terreno',
    commercial: 'Comercial',
    penthouse: 'Penthouse',
    studio: 'Estúdio',
    duplex: 'Duplex',
    bar: 'Bar',
    restaurant: 'Restaurante',
  },
  tr: {
    apartments: 'Daire',
    apartment: 'Daire',
    apartamentos: 'Daire',
    apartamenty: 'Daire',
    villas: 'Villa',
    villa: 'Villa',
    parking: 'Otopark',
    house: 'Ev',
    houses: 'Ev',
    casa: 'Ev',
    land: 'Arsa',
    plot: 'Arsa',
    commercial: 'Ticari',
    penthouse: 'Penthouse',
    studio: 'Stüdyo',
    duplex: 'Dubleks',
    bar: 'Bar',
    restaurant: 'Restoran',
  },
  uk: {
    apartments: 'Апартаменти',
    apartment: 'Апартаменти',
    apartamentos: 'Апартаменти',
    apartamenty: 'Апартаменти',
    villas: 'Вілла',
    villa: 'Вілла',
    parking: 'Паркінг',
    house: 'Будинок',
    houses: 'Будинок',
    casa: 'Будинок',
    land: 'Ділянка',
    plot: 'Ділянка',
    commercial: 'Комерція',
    penthouse: 'Пентхаус',
    studio: 'Студія',
    duplex: 'Дуплекс',
    bar: 'Бар',
    restaurant: 'Ресторан',
  },
};

const FACT_LABELS = {
  ru: {
    bed: 'спальня',
    beds: 'спальни',
    bath: 'ванная',
    baths: 'ванные',
    area: 'м²',
    land: 'участок',
    garage: 'гараж',
    terrace: 'терраса',
  },
  en: {
    bed: 'bedroom',
    beds: 'bedrooms',
    bath: 'bathroom',
    baths: 'bathrooms',
    area: 'm²',
    land: 'plot',
    garage: 'garage',
    terrace: 'terrace',
  },
  es: {
    bed: 'dormitorio',
    beds: 'dormitorios',
    bath: 'baño',
    baths: 'baños',
    area: 'm²',
    land: 'parcela',
    garage: 'garaje',
    terrace: 'terraza',
  },
  de: {
    bed: 'Schlafzimmer',
    beds: 'Schlafzimmer',
    bath: 'Bad',
    baths: 'Bäder',
    area: 'm²',
    land: 'Grundstück',
    garage: 'Garage',
    terrace: 'Terrasse',
  },
  fr: {
    bed: 'chambre',
    beds: 'chambres',
    bath: 'salle de bain',
    baths: 'salles de bain',
    area: 'm²',
    land: 'terrain',
    garage: 'garage',
    terrace: 'terrasse',
  },
  pl: {
    bed: 'sypialnia',
    beds: 'sypialnie',
    bath: 'łazienka',
    baths: 'łazienki',
    area: 'm²',
    land: 'działka',
    garage: 'garaż',
    terrace: 'taras',
  },
  nl: {
    bed: 'slaapkamer',
    beds: 'slaapkamers',
    bath: 'badkamer',
    baths: 'badkamers',
    area: 'm²',
    land: 'kavel',
    garage: 'garage',
    terrace: 'terras',
  },
  it: {
    bed: 'camera',
    beds: 'camere',
    bath: 'bagno',
    baths: 'bagni',
    area: 'm²',
    land: 'terreno',
    garage: 'garage',
    terrace: 'terrazza',
  },
  pt: {
    bed: 'quarto',
    beds: 'quartos',
    bath: 'casa de banho',
    baths: 'casas de banho',
    area: 'm²',
    land: 'terreno',
    garage: 'garagem',
    terrace: 'terraço',
  },
  tr: {
    bed: 'yatak odası',
    beds: 'yatak odası',
    bath: 'banyo',
    baths: 'banyo',
    area: 'm²',
    land: 'arsa',
    garage: 'garaj',
    terrace: 'teras',
  },
  uk: {
    bed: 'спальня',
    beds: 'спальні',
    bath: 'ванна',
    baths: 'ванні',
    area: 'м²',
    land: 'ділянка',
    garage: 'гараж',
    terrace: 'тераса',
  },
  cs: {
    bed: 'ložnice',
    beds: 'ložnice',
    bath: 'koupelna',
    baths: 'koupelny',
    area: 'm²',
    land: 'pozemek',
    garage: 'garáž',
    terrace: 'terasa',
  },
};

function parseIntLoose(raw) {
  const s = String(raw || '').replace(',', '.');
  const m = s.match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Структурные факты из overview/описания (кровати, ванны, м²) — язык-нейтрально.
 */
function parseListingFacts(item) {
  const blob = [
    item.overview,
    item.overviews?.en,
    item.overviews?.es,
    item.overviews?.ru,
    item.title,
    item.description,
    item.descriptions?.en,
    item.descriptions?.es,
    item.descriptions?.ru,
  ]
    .filter(Boolean)
    .join(' | ');
  const facts = {
    beds: null,
    baths: null,
    areaM2: null,
    landM2: null,
    garage: null,
    terrace: /терраса|terrace|terraza|terrasse|taras|terras\b/i.test(blob),
  };

  // Структурные поля из WP sync / live-fetch — приоритетнее regex по тексту
  if (item.bedrooms) facts.beds = String(item.bedrooms).replace(/\s+/g, '');
  if (item.bathrooms) facts.baths = String(item.bathrooms).replace(/\s+/g, '');
  if (item.areaSize) {
    const range = String(item.areaSize).match(
      /(\d+(?:[.,]\d+)?)\s*[-–]\s*(\d+(?:[.,]\d+)?)/
    );
    if (range) {
      facts.areaM2 = `${range[1].replace(',', '.')}-${range[2].replace(',', '.')}`;
    } else {
      const n = parseIntLoose(item.areaSize);
      if (n && n < 20000) facts.areaM2 = Math.round(n);
    }
  }
  if (item.landSize) {
    const n = parseIntLoose(item.landSize);
    if (n) facts.landM2 = Math.round(n);
  }
  if (item.garage) facts.garage = String(item.garage).replace(/\s+/g, '');

  if (!facts.beds) {
    const bedM =
      blob.match(/(\d+(?:\s*[-–]\s*\d+)?)\s*\|\s*(?:Bedroom|Bedrooms|Комнат\w*|Rooms?|Habitacion(?:es)?|Schlafzimmer)/i) ||
      blob.match(/(\d+)\s*(?:bedroom|bedrooms|спальн\w*|habitacion(?:es)?|schlafzimmer|chambre|sypialn\w*|slaapkamer)/i);
    if (bedM) facts.beds = String(bedM[1]).replace(/\s+/g, '');
  }

  if (!facts.baths) {
    const bathM =
      blob.match(/(\d+)\s*\|\s*(?:Bathroom|Bathrooms|Ванн\w*|Baños?|Badezimmer)/i) ||
      blob.match(/(\d+)\s*(?:bathroom|bathrooms|ванн\w*|baño|badezimmer|salle de bain|łazienk\w*|badkamer)/i);
    if (bathM) facts.baths = bathM[1];
  }

  if (!facts.areaM2) {
    const areaM =
      blob.match(/(\d+(?:[.,]\d+)?)\s*(?:m²|m2|м2|м²)\b/i) ||
      blob.match(/(\d+(?:[.,]\d+)?)\s*\|\s*Area Size/i);
    if (areaM) {
      const n = parseIntLoose(areaM[1]);
      if (n && n < 20000) facts.areaM2 = Math.round(n);
    }
  }

  if (!facts.landM2) {
    const landM = blob.match(/(\d+(?:[.,]\d+)?)\s*\|\s*Land Area/i);
    if (landM) {
      const n = parseIntLoose(landM[1]);
      if (n) facts.landM2 = Math.round(n);
    }
  }

  if (!facts.garage) {
    const garageM = blob.match(/(\d+)\s*\|\s*Garage/i);
    if (garageM) facts.garage = garageM[1];
  }

  return facts;
}

/**
 * Нормализует локацию карточки для промпта/поиска.
 * Чинит типичный баг WP: «La Caleta, Costa Adeje» в title, а address = Valverde (El Hierro, 38910).
 * И жёстко различает La Caleta (Adeje) vs Caletillas/Candelaria/Güímar.
 */
function resolveDisplayLocation(item) {
  const rawAddress = String(item?.address || '').trim();
  const titleBlob = [
    item?.title,
    ...(item?.titles ? Object.values(item.titles) : []),
    item?.url,
    ...(item?.urls ? Object.values(item.urls) : []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const claimsAdeje =
    /adeje|costa[\s-]?adeje|mirador\s+del\s+golf|adeje[\s-]?golf|barranco\s+del\s+ingl[eé]s|el\s+duque|playa\s+para[ií]so/.test(
      titleBlob
    );
  const claimsLaCaleta = /la[\s-]?caleta|ла[\s-]?калета/.test(titleBlob);
  const addrValverdeHierro = /valverde/i.test(rawAddress) && /38910/.test(rawAddress);
  const addrEastConfusion =
    /candelaria|caletillas|g[uü][ií]mar|valverde/i.test(rawAddress) &&
    (claimsAdeje || claimsLaCaleta);

  if ((claimsAdeje || claimsLaCaleta) && (addrValverdeHierro || addrEastConfusion)) {
    return {
      address: 'La Caleta, Costa Adeje, Tenerife, Spain',
      locationLabel: 'La Caleta (Costa Adeje)',
      addressUnreliable: true,
    };
  }

  if (claimsAdeje && claimsLaCaleta) {
    return {
      address: rawAddress || 'La Caleta, Costa Adeje, Tenerife',
      locationLabel: 'La Caleta (Costa Adeje)',
      addressUnreliable: false,
    };
  }

  if (/caletillas|candelaria|g[uü][ií]mar/i.test(rawAddress) && !claimsAdeje) {
    return {
      address: rawAddress,
      locationLabel: rawAddress.split(',').slice(0, 2).join(',').trim() || rawAddress.slice(0, 60),
      addressUnreliable: false,
    };
  }

  return {
    address: rawAddress || null,
    locationLabel: rawAddress ? rawAddress.split(',').slice(0, 3).join(',').trim() : null,
    addressUnreliable: false,
  };
}

function formatFactsLine(item, lang) {
  const l = FACT_LABELS[lang] ? lang : 'en';
  const labels = FACT_LABELS[l];
  const facts = parseListingFacts(item);
  const cats = getItemPropertyCategories(item);
  const typeCats = cats.includes('parking') ? ['parking'] : cats;
  const parts = [];
  if (typeCats.length) parts.push(formatDetectedTypes(typeCats, l));
  if (facts.beds) {
    const n = parseInt(String(facts.beds).replace(/[^\d].*/, ''), 10);
    const word = n === 1 ? labels.bed : labels.beds;
    parts.push(`${facts.beds} ${word}`);
  }
  if (facts.baths) {
    const n = parseInt(String(facts.baths).replace(/[^\d].*/, ''), 10);
    const word = n === 1 ? labels.bath : labels.baths;
    parts.push(`${facts.baths} ${word}`);
  }
  if (facts.areaM2 != null && facts.areaM2 !== '') {
    parts.push(`${facts.areaM2} ${item.areaUnit || labels.area}`);
  }
  if (facts.landM2) parts.push(`${labels.land} ${facts.landM2} ${labels.area}`);
  if (facts.garage) parts.push(`${facts.garage} ${labels.garage}`);
  if (facts.terrace) parts.push(labels.terrace);
  const loc = resolveDisplayLocation(item);
  if (loc.locationLabel && parts.length < 6) parts.push(String(loc.locationLabel).slice(0, 80));
  else if (loc.address && parts.length < 6) parts.push(String(loc.address).slice(0, 80));
  return parts.filter(Boolean).join(', ');
}

function localizeSlugTitle(slugTitle, lang) {
  const raw = String(slugTitle || '').trim();
  if (!raw) return '';
  const l = SLUG_TYPE_WORDS[lang] ? lang : 'en';
  const dict = SLUG_TYPE_WORDS[l];
  const inPrep = { de: 'in', fr: 'à', pl: 'w', nl: 'in', es: 'en', en: 'in', it: 'a', pt: 'em', tr: 'içinde', uk: 'в' }[l] || 'in';
  return raw
    .replace(/\b([A-Za-z]+)\b/g, (word) => {
      if (/^in$/i.test(word)) return inPrep;
      const mapped = dict[word.toLowerCase()];
      return mapped || word;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function pickNonCyrillicTitle(item, lang, url) {
  const fromSlug =
    titleFromPropertyUrl(item.urls?.[lang]) ||
    titleFromPropertyUrl(item.urls?.en) ||
    titleFromPropertyUrl(item.urls?.es) ||
    titleFromPropertyUrl(url) ||
    titleFromPropertyUrl(item.url);
  const allowCyr = lang === 'ru' || lang === 'uk';
  // Сначала родной title языка (cs/pl/de…), не EN-slug
  const native = item.titles?.[lang] && String(item.titles[lang]).trim();
  if (native && (allowCyr || !containsCyrillic(native))) return native;

  if (lang === 'en') {
    if (fromSlug) return localizeSlugTitle(fromSlug, 'en');
  }

  const chain = FALLBACK_CHAIN[lang] || ['en', 'es', 'ru'];
  let title = pickLocalized(item.titles, chain, { allowCyrillic: allowCyr }) || item.title || '';
  if (!allowCyr && containsCyrillic(title)) {
    return localizeSlugTitle(fromSlug, lang) || title.replace(/[а-яё]+/gi, '').replace(/\s{2,}/g, ' ').trim();
  }
  if (!title && fromSlug) return localizeSlugTitle(fromSlug, lang);
  return title;
}

function getLocalizedItem(item, lang) {
  const l = normalizeLang(lang);
  const allowCyr = l === 'ru' || l === 'uk';
  const chain = FALLBACK_CHAIN[l] || ['en', 'es', 'ru'];
  const url =
    pickLocalized(item.urls, chain, { allowCyrillic: true }) ||
    item.urls?.en ||
    item.urls?.es ||
    item.url ||
    '';
  let title = pickNonCyrillicTitle(item, l, url);
  const factsLine = formatFactsLine(item, l);
  const nativeDesc = pickLocalized(item.descriptions, [l], { allowCyrillic: allowCyr, strict: true }) || '';
  const nativeOverview = pickLocalized(item.overviews, [l], { allowCyrillic: allowCyr, strict: true }) || '';
  let description = nativeDesc;
  let overview = nativeOverview;

  if (l === 'ru') {
    description = nativeDesc || item.description || '';
    overview = nativeOverview || item.overview || '';
  } else {
    if (containsCyrillic(title)) {
      const fromSlug =
        titleFromPropertyUrl(item.urls?.en) ||
        titleFromPropertyUrl(item.urls?.es) ||
        titleFromPropertyUrl(url) ||
        titleFromPropertyUrl(item.url);
      title =
        localizeSlugTitle(fromSlug, l) ||
        title.replace(/[а-яё]+/gi, '').replace(/\s{2,}/g, ' ').trim();
    }
    // Не затираем нормальное локальное описание «фактами» overview —
    // боту нужен живой текст карточки на языке клиента.
    if (
      !description ||
      containsCyrillic(description) ||
      /DETALLES CLAVE|DESCRIPCIÓN DE PROPIEDAD|ОПИСАНИЕ\s*ОБЪЕКТА/i.test(description)
    ) {
      const fallbackDesc =
        pickLocalized(item.descriptions, chain.filter((c) => c !== 'ru' || allowCyr), {
          allowCyrillic: allowCyr,
        }) || '';
      description =
        fallbackDesc && !containsCyrillic(fallbackDesc) ? fallbackDesc : factsLine || fallbackDesc;
    }
    if (
      !overview ||
      containsCyrillic(overview) ||
      l === 'it' ||
      l === 'pt' ||
      l === 'tr' ||
      /DETALLES CLAVE|DESCRIPCIÓN DE PROPIEDAD|ОПИСАНИЕ/i.test(overview)
    ) {
      overview = factsLine;
    }
  }

  const { getItemPropertyCategories, formatDetectedTypes } = require('./property-types');
  const cats = getItemPropertyCategories(item);
  if (cats.includes('parking')) {
    const typeNote = formatDetectedTypes(['parking'], l);
    overview = [typeNote, factsLine].filter(Boolean).join(' — ');
    if (!description || /business|negocio|бизнес/i.test(description)) description = overview;
  }

  const loc = resolveDisplayLocation(item);
  return {
    ...item,
    url,
    title,
    description,
    overview,
    factsLine,
    address: loc.address || item.address || null,
    locationLabel: loc.locationLabel || null,
    addressUnreliable: Boolean(loc.addressUnreliable),
  };
}

function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-zà-ÿа-яё0-9€]+/gi, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function itemSearchBlob(item) {
  const loc = resolveDisplayLocation(item);
  const parts = [
    item.title,
    item.description,
    item.overview,
    item.price,
    item.url,
    item.id,
    // Не кормим поиск битым Valverde/38910 — только нормализованная локация
    loc.addressUnreliable ? loc.address : item.address,
    loc.locationLabel,
    item.bedrooms,
    item.areaSize,
  ];
  for (const lang of SUPPORTED_LANGS) {
    parts.push(item.titles?.[lang], item.descriptions?.[lang], item.overviews?.[lang], item.urls?.[lang]);
  }
  if (item.urls) parts.push(...Object.values(item.urls));
  return parts.filter(Boolean).join(' ');
}

function parseItemPriceEur(item) {
  const raw = String(item.price || item.overview || '');
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits) return null;
  let v = parseInt(digits, 10);
  if (!Number.isFinite(v)) return null;
  const lower = raw.toLowerCase();
  if (v < 10000 && /млн|million|millon/i.test(lower)) v *= 1000000;
  else if (v < 10000 && /тыс|\bk\b/i.test(lower)) v *= 1000;
  if (v < 50000) return null;
  return v;
}

function scoreLocation(item, contextText, microDetection) {
  const detection =
    microDetection ||
    (contextText ? detectMicroAreas(contextText) : { groupIds: [], broadIds: [], keywords: [] });
  return scoreMicroAreaFit(item, detection, itemSearchBlob);
}

function scorePriceFit(price, options = {}) {
  if (price == null) return 0;
  const { minPrice, maxPrice, priceTarget } = options;

  if (priceTarget) {
    const { floor, ceiling, anchor } = priceTarget;
    if (price < floor * 0.98) return -30;
    if (price > ceiling * 1.2) return -45;
    if (price > ceiling * 1.12) return -22;
    if (price >= floor && price <= ceiling) return 18;
    if (price > ceiling && price <= Math.round(ceiling * 1.12)) return 10;
    if (price >= Math.round(anchor * 0.92) && price < floor) return -12;
    return -8;
  }

  if (minPrice != null && maxPrice != null) {
    if (price >= minPrice && price <= maxPrice) return 12;
    if (price >= minPrice * 0.95 && price <= maxPrice * 1.1) return 6;
    if (price < minPrice * 0.9) return -20;
    return -4;
  }
  if (maxPrice != null) {
    if (price > maxPrice * 1.12) return -55;
    if (price >= maxPrice * 0.78 && price <= maxPrice * 1.08) return 20;
    if (price < maxPrice * 0.65) return -28;
    if (price <= maxPrice * 1.2) return 4;
    return -8;
  }
  if (minPrice != null) {
    if (price >= minPrice && price <= minPrice * 1.15) return 12;
    if (price < minPrice * 0.92) return -18;
    if (price >= minPrice * 0.95) return 4;
  }
  return 0;
}

function scoreItem(item, tokens, options = {}) {
  const blob = itemSearchBlob(item);
  const hay = tokenize(blob);
  let sc = scoreLocation(item, options.contextText, options.microDetection);

  for (const t of tokens) {
    if (t.length < 2) continue;
    if (blob.toLowerCase().includes(t)) sc += 3;
    for (const h of hay) {
      if (h === t) sc += 2;
      else if (h.includes(t) || t.includes(h)) sc += 1;
    }
  }

  const price = parseItemPriceEur(item);
  if (price != null) sc += scorePriceFit(price, options);

  if (options.propertyTypes?.length) {
    sc += scorePropertyTypeFit(item, options.propertyTypes);
  }

  if (options.macroRegions?.length) {
    sc += scoreRegionFit(item, options.macroRegions);
  }

  if (options.businessSectors?.length) {
    sc += scoreBusinessSectorFit(item, options.businessSectors);
  }

  // «вид на море», «бассейн», «первая линия» — мягкий буст
  if (options.featureWishes?.length) {
    sc += scoreFeatureFit(blob, options.featureWishes);
  }

  return sc;
}

function filterByMacroRegions(ranked, macroRegions) {
  if (!macroRegions?.length) return ranked;
  return ranked.filter((r) => itemMatchesRegions(r.item, macroRegions));
}

function filterByMicroAreas(ranked, microAreaGroupIds) {
  if (!microAreaGroupIds?.length) return ranked;
  // Без тихого fallback на весь остров — иначе Golf del Sur → Adeje
  return ranked.filter((r) =>
    itemMatchesMicroAreas(r.item, microAreaGroupIds, itemSearchBlob)
  );
}

function filterByPropertyTypes(ranked, propertyTypes) {
  if (!propertyTypes?.length) return ranked;
  return ranked.filter((r) => itemMatchesPropertyTypes(r.item, propertyTypes));
}

/**
 * Жёсткий тип → при пустоте мягкий fallback только внутри «семьи».
 * При allowLastResort — крайняя подмена жилья (апартаменты↔дома/виллы), если в регионе 0 точного типа.
 * Никогда не подмешивает бизнес к апартаментам/виллам и наоборот.
 */
function applyPropertyTypeFilter(ranked, propertyTypes, options = {}) {
  if (!propertyTypes?.length) {
    return { ranked, usedSoftFallback: false, usedLastResortTypeFallback: false };
  }
  const exact = filterByPropertyTypes(ranked, propertyTypes);
  if (exact.length) {
    return { ranked: exact, usedSoftFallback: false, usedLastResortTypeFallback: false };
  }

  const softTypes = expandSoftPropertyTypes(propertyTypes);
  if (softTypes.length) {
    const soft = filterByPropertyTypes(ranked, softTypes);
    if (soft.length) {
      return { ranked: soft, usedSoftFallback: true, usedLastResortTypeFallback: false };
    }
  }

  if (options.allowLastResort) {
    const lastTypes = expandLastResortPropertyTypes(propertyTypes);
    if (lastTypes.length) {
      const last = filterByPropertyTypes(ranked, lastTypes);
      if (last.length) {
        return { ranked: last, usedSoftFallback: true, usedLastResortTypeFallback: true };
      }
    }
  }

  return { ranked: [], usedSoftFallback: false, usedLastResortTypeFallback: false };
}

function locationBucketForItem(item) {
  const region = getPrimaryMacroRegion(item) || 'unknown';
  const micro = detectItemMicroAreas(item, itemSearchBlob);
  if (micro.groupIds.length) return `${region}:${micro.groupIds[0]}`;
  return region;
}

/**
 * Подборка из 3 ценовых уровней: дешевле / около бюджета / дороже (если есть).
 * Если кандидатов мало — дополняет ближайшими по цене.
 */
function pickPriceTierListings(ranked, limit, priceTarget) {
  if (!ranked?.length) return [];
  const want = Math.min(Math.max(limit || 3, 3), 5);
  if (!priceTarget?.anchor || ranked.length <= 3) {
    return pickDiverseListings(ranked, want);
  }

  const anchor = priceTarget.anchor;
  const withPrice = ranked
    .map((r) => ({ ...r, price: parseItemPriceEur(r.item) }))
    .filter((r) => r.price != null);
  if (withPrice.length < 3) return pickDiverseListings(ranked, want);

  const cheaper = withPrice
    .filter((r) => r.price < anchor * 0.97)
    .sort((a, b) => b.price - a.price);
  const mid = withPrice
    .filter((r) => r.price >= anchor * 0.97 && r.price <= anchor * 1.08)
    .sort((a, b) => Math.abs(a.price - anchor) - Math.abs(b.price - anchor));
  const dearer = withPrice
    .filter((r) => r.price > anchor * 1.08)
    .sort((a, b) => a.price - b.price);

  const picked = [];
  const seen = new Set();
  const take = (list) => {
    for (const entry of list) {
      const key = entry.item.url || entry.item.id || entry.item.title;
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(entry);
      return true;
    }
    return false;
  };

  take(cheaper);
  take(mid.length ? mid : withPrice.sort((a, b) => Math.abs(a.price - anchor) - Math.abs(b.price - anchor)));
  take(dearer);

  // Добить до 3–5 разными районами
  const rest = pickDiverseListings(
    ranked.filter((r) => !seen.has(r.item.url || r.item.id || r.item.title)),
    want
  );
  for (const entry of rest) {
    if (picked.length >= want) break;
    const key = entry.item.url || entry.item.id || entry.item.title;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(entry);
  }

  while (picked.length < Math.min(3, ranked.length)) {
    const next = ranked.find((r) => !seen.has(r.item.url || r.item.id || r.item.title));
    if (!next) break;
    seen.add(next.item.url || next.item.id || next.item.title);
    picked.push(next);
  }

  return picked.slice(0, want);
}

/** Разнообразие: не отдавать 5 объектов из одного района подряд */
function pickDiverseListings(ranked, limit) {
  const poolSize = Math.min(ranked.length, Math.max(limit * 6, 30));
  const pool = ranked.slice(0, poolSize);
  const picked = [];
  const usedBuckets = new Set();

  for (const entry of pool) {
    if (picked.length >= limit) break;
    const bucket = locationBucketForItem(entry.item) || entry.item.url || entry.item.id || '';
    if (bucket && usedBuckets.has(bucket) && picked.length < limit - 1) continue;
    if (bucket) usedBuckets.add(bucket);
    picked.push(entry);
  }

  for (const entry of pool) {
    if (picked.length >= limit) break;
    if (!picked.includes(entry)) picked.push(entry);
  }

  return picked.slice(0, limit);
}

function itemMatchesPriceTarget(item, priceTarget, relax = 0) {
  const p = parseItemPriceEur(item);
  if (p == null) return relax >= 2;
  const { floor, ceiling, anchor, hardMax, hardMin } = priceTarget;
  // Жёсткий потолок/пол — даже при relax не показывать 890к при бюджете «до 400к»
  if (hardMax != null && p > hardMax) return false;
  if (hardMin != null && relax < 2 && p < hardMin * 0.92) return false;

  const minP = Math.round(anchor * (0.88 - relax * 0.06));
  const maxP = Math.round(ceiling * (1.05 + relax * 0.05));
  const lo = Math.min(floor, minP);
  const hi = Math.max(ceiling, maxP);
  return p >= lo && p <= hi;
}

function filterByPriceTarget(ranked, priceTarget) {
  if (!priceTarget) return ranked;
  for (const relax of [0, 1, 2]) {
    const filtered = ranked.filter((r) => itemMatchesPriceTarget(r.item, priceTarget, relax));
    if (filtered.length >= 3) {
      return sortByPriceProximity(filtered, priceTarget.anchor);
    }
    if (filtered.length > 0 && relax === 2) {
      return sortByPriceProximity(filtered, priceTarget.anchor);
    }
  }
  const { hardMin, hardMax, anchor } = priceTarget;
  const hard = ranked.filter((r) => {
    const p = parseItemPriceEur(r.item);
    if (p == null) return false;
    if (hardMax != null && p > hardMax) return false;
    if (hardMin != null && p < hardMin * 0.85) return false;
    return true;
  });
  return sortByPriceProximity(hard.length ? hard : [], anchor);
}

function sortByPriceProximity(ranked, anchor) {
  if (!anchor || !ranked?.length) return ranked;
  return [...ranked].sort((a, b) => {
    const pa = parseItemPriceEur(a.item);
    const pb = parseItemPriceEur(b.item);
    if (pa == null && pb == null) return b.s - a.s;
    if (pa == null) return 1;
    if (pb == null) return -1;
    const da = Math.abs(pa - anchor);
    const db = Math.abs(pb - anchor);
    if (da !== db) return da - db;
    return b.s - a.s;
  });
}

/**
 * Подбор вокруг бюджета: сначала ±26%, если мало — постепенно расширяем
 * коридор в обе стороны (дешевле и дороже), сортируя по близости к якорю.
 * @returns {{ ranked: Array, usedBudgetFallback: boolean, expandedRatio: number|null }}
 */
function selectByBudgetCentered(ranked, priceTarget, options = {}) {
  if (!ranked?.length) {
    return { ranked: [], usedBudgetFallback: false, expandedRatio: null };
  }
  if (!priceTarget?.anchor) {
    return { ranked, usedBudgetFallback: false, expandedRatio: null };
  }

  const anchor = priceTarget.anchor;
  const baseRatio =
    Number.isFinite(priceTarget.ratio) && priceTarget.ratio > 0
      ? priceTarget.ratio
      : 0.26;
  const minWanted = Math.max(1, options.minWanted || 3);
  const allowExpand = options.allowBudgetFallback !== false;
  // 1 = строго ±26%; дальше — выход за коридор в обе стороны
  const multipliers = allowExpand ? [1, 1.35, 1.7, 2.2, 3] : [1];

  for (const mult of multipliers) {
    const r = baseRatio * mult;
    const floor = Math.round(anchor * (1 - r));
    const ceiling = Math.round(anchor * (1 + r));
    const filtered = ranked.filter((entry) => {
      const p = parseItemPriceEur(entry.item);
      if (p == null) return false;
      return p >= floor && p <= ceiling;
    });
    const enough =
      filtered.length >= minWanted ||
      (mult === multipliers[multipliers.length - 1] && filtered.length > 0);
    if (enough) {
      return {
        ranked: sortByPriceProximity(filtered, anchor),
        usedBudgetFallback: mult > 1,
        expandedRatio: r,
      };
    }
  }

  if (allowExpand) {
    return {
      ranked: sortByPriceProximity(ranked, anchor),
      usedBudgetFallback: true,
      expandedRatio: null,
    };
  }

  return { ranked: [], usedBudgetFallback: false, expandedRatio: null };
}

/** Жёсткий отсев по min/max бюджета (после soft priceTarget). */
function filterByHardBudget(ranked, budget) {
  if (!budget) return ranked;
  const { minPrice, maxPrice } = budget;
  if (minPrice == null && maxPrice == null) return ranked;
  const filtered = ranked.filter((r) => {
    const p = parseItemPriceEur(r.item);
    if (p == null) return false;
    if (maxPrice != null && p > maxPrice * 1.12) return false;
    if (minPrice != null && p < minPrice * 0.85) return false;
    return true;
  });
  return filtered.length ? filtered : ranked.filter((r) => {
    // Если совсем пусто — всё равно не отдаём объекты сильно выше max
    const p = parseItemPriceEur(r.item);
    if (p == null) return false;
    if (maxPrice != null && p > maxPrice * 1.12) return false;
    return true;
  });
}

const EMPTY_CATALOG_MSG = {
  ru: 'Локальный каталог пуст. Администратору: npm run sync-db. Пока направляй на https://housetenerife.eu/ru/',
  en: 'Local catalog is empty. Admin: run npm run sync-db. For now direct clients to https://housetenerife.eu/',
  es: 'Catálogo local vacío. Admin: ejecute npm run sync-db. Mientras tanto: https://housetenerife.eu/es/',
  de: 'Lokaler Katalog ist leer. Admin: npm run sync-db. Vorerst: https://housetenerife.eu/de/',
  fr: 'Catalogue local vide. Admin: npm run sync-db. En attendant: https://housetenerife.eu/fr/',
  pl: 'Lokalny katalog jest pusty. Admin: npm run sync-db. Na razie: https://housetenerife.eu/pl/',
  nl: 'Lokale catalogus is leeg. Admin: npm run sync-db. Voorlopig: https://housetenerife.eu/nl/'
};

const NO_MATCH_MSG = {
  ru: 'По этому запросу совпадений нет. Уточни бюджет и район; каталог: https://housetenerife.eu/ru/',
  en: 'No matches for this query. Ask for budget and area; catalog: https://housetenerife.eu/',
  es: 'Sin coincidencias. Pida presupuesto y zona; catálogo: https://housetenerife.eu/es/',
  de: 'Keine Treffer für diese Anfrage. Budget und Zone klären; Katalog: https://housetenerife.eu/de/',
  fr: 'Aucune correspondance. Précisez budget et zone; catalogue: https://housetenerife.eu/fr/',
  pl: 'Brak trafień dla tego zapytania. Uściślij budżet i strefę; katalog: https://housetenerife.eu/pl/',
  nl: 'Geen treffers voor deze zoekopdracht. Budget en zone verduidelijken; catalogus: https://housetenerife.eu/nl/'
};

const PRICE_FALLBACK = {
  ru: 'цена уточняется',
  en: 'price on request',
  es: 'precio a consultar',
  de: 'Preis auf Anfrage',
  fr: 'prix sur demande',
  pl: 'cena do ustalenia',
  nl: 'prijs op aanvraag'
};

/**
 * Подбор объектов из локального JSON для контекста модели.
 * @param {string} query
 * @param {number} limit
 * @param {{ minPrice?: number, maxPrice?: number, lang?: string }} options
 */
function searchForContext(query, limit = 8, options = {}) {
  if (typeof limit === 'object' && limit !== null) {
    options = limit;
    limit = options.limit ?? 8;
  }
  limit = Math.min(25, Math.max(1, parseInt(limit, 10) || 8));

  const lang = normalizeLang(options.lang);
  const data = load();
  // Проданные / зарезервированные / снятые объекты не рекомендуем (поиск, похожие, fallback).
  const availableItems = data.items.filter(isListingAvailable);
  const totalInDb = availableItems.length;
  if (!totalInDb) {
    return {
      found: false,
      text: EMPTY_CATALOG_MSG[lang] || EMPTY_CATALOG_MSG.ru,
      totalInDb: 0,
      urls: []
    };
  }
  const tokens = tokenize(query);
  const priceTarget =
    options.priceTarget ??
    derivePriceTarget({
      minPrice: options.minPrice ?? null,
      maxPrice: options.maxPrice ?? null
    });
  const propertyTypes = options.propertyTypes ?? [];
  const businessSectors = options.businessSectors ?? [];
  const macroRegions = options.macroRegions ?? [];
  const microAreaGroupIds = options.microAreaGroupIds ?? [];
  const microDetection =
    options.microDetection ||
    detectMicroAreas(options.contextText || query || '', lang);
  const scoreOpts = {
    minPrice: options.minPrice ?? null,
    maxPrice: options.maxPrice ?? null,
    priceTarget,
    propertyTypes,
    businessSectors,
    macroRegions,
    microDetection,
    contextText: options.contextText || query || '',
    featureWishes: detectFeatureWishes(options.contextText || query || '')
  };

  let ranked = availableItems.map((item) => ({ item, s: scoreItem(item, tokens, scoreOpts) }));
  let usedAreaFallback = false;
  let usedBudgetFallback = false;

  if (!tokens.length && (scoreOpts.minPrice || scoreOpts.maxPrice || priceTarget)) {
    ranked = ranked.filter((x) => x.s > 0);
  } else if (tokens.length) {
    const withScore = ranked.filter((x) => x.s > 0);
    if (withScore.length) ranked = withScore;
    else if (priceTarget || scoreOpts.minPrice || scoreOpts.maxPrice) {
      ranked = filterByPriceTarget(ranked, priceTarget || derivePriceTarget(scoreOpts));
      if (!ranked.length) {
        ranked = availableItems.map((item) => ({ item, s: scoreItem(item, tokens, scoreOpts) }));
      }
    }
  } else {
    ranked = availableItems
      .map((item) => ({ item, s: scoreItem(item, tokens, scoreOpts) }))
      .filter((x) => x.s > -15);
  }

  ranked = ranked.sort((a, b) => b.s - a.s);

  // Сначала регион, потом тип: точное совпадение типа обязательно, если есть;
  // пустой тип в регионе → мягкий fallback только внутри семьи (жильё↔жильё).
  if (macroRegions.length) {
    const regional = filterByMacroRegions(ranked, macroRegions);
    ranked = regional;
  }

  let usedSoftTypeFallback = false;
  let usedLastResortTypeFallback = false;
  const allowLastResortType =
    Boolean(options.allowBudgetFallback) || Boolean(options.allowTypeFamilyFallback);
  if (propertyTypes.length) {
    const typed = applyPropertyTypeFilter(ranked, propertyTypes, {
      allowLastResort: allowLastResortType
    });
    ranked = typed.ranked;
    usedSoftTypeFallback = typed.usedSoftFallback;
    usedLastResortTypeFallback = typed.usedLastResortTypeFallback;
  }

  if (businessSectors.length) {
    ranked = filterByBusinessSectors(ranked, businessSectors, {
      allowSectorFallback: Boolean(options.allowSectorFallback),
    });
    ranked = ranked.sort((a, b) => b.s - a.s);
  }

  if (microAreaGroupIds.length) {
    const regionalTypePool = ranked;
    const exactArea = filterByMicroAreas(ranked, microAreaGroupIds);
    if (exactArea.length) {
      ranked = exactArea;
    } else if (
      macroRegions.length &&
      !macroRegions.includes('tenerife') &&
      regionalTypePool.length
    ) {
      // Для небольших региональных выборок (Ibiza и др.) лучше показать
      // соседние зоны того же региона, чем оставить клиента без карточек.
      ranked = regionalTypePool;
      usedAreaFallback = true;
    } else {
      ranked = exactArea;
    }
    // После района тип мог «размыться» через soft micro fallback — снова зафиксировать тип
    if (propertyTypes.length && ranked.length) {
      const typedAgain = applyPropertyTypeFilter(ranked, propertyTypes, {
        allowLastResort: allowLastResortType
      });
      if (typedAgain.ranked.length) {
        ranked = typedAgain.ranked;
        usedSoftTypeFallback = usedSoftTypeFallback || typedAgain.usedSoftFallback;
        usedLastResortTypeFallback =
          usedLastResortTypeFallback || typedAgain.usedLastResortTypeFallback;
      }
    }
  }

  const budgetFallbackPool = ranked.slice();
  if (priceTarget) {
    const selected = selectByBudgetCentered(ranked, priceTarget, {
      allowBudgetFallback: Boolean(options.allowBudgetFallback),
      minWanted: Math.min(3, limit),
    });
    ranked = selected.ranked;
    usedBudgetFallback = selected.usedBudgetFallback;
  } else if (options.minPrice != null || options.maxPrice != null) {
    const hardBudget = {
      minPrice: options.minPrice ?? null,
      maxPrice: options.maxPrice ?? null,
    };
    const withinBudget = filterByHardBudget(ranked, hardBudget);
    if (withinBudget.length) {
      ranked = withinBudget;
    } else if (options.allowBudgetFallback && budgetFallbackPool.length) {
      ranked = sortByPriceProximity(
        budgetFallbackPool,
        options.maxPrice || options.minPrice
      );
      usedBudgetFallback = true;
    } else {
      ranked = [];
    }
  }

  ranked = pickPriceTierListings(ranked, limit, priceTarget);

  if (!ranked.length) {
    ranked = availableItems
      .map((item) => ({ item, s: scoreItem(item, tokens, scoreOpts) }))
      .sort((a, b) => b.s - a.s);
    if (macroRegions.length) {
      const regional = filterByMacroRegions(ranked, macroRegions);
      ranked = regional;
    }
    if (propertyTypes.length) {
      const typed = applyPropertyTypeFilter(ranked, propertyTypes, {
        allowLastResort: allowLastResortType
      });
      ranked = typed.ranked;
      usedSoftTypeFallback = typed.usedSoftFallback;
      usedLastResortTypeFallback = typed.usedLastResortTypeFallback;
    }
    if (businessSectors.length) {
      ranked = filterByBusinessSectors(ranked, businessSectors, {
        allowSectorFallback: Boolean(options.allowSectorFallback),
      });
      ranked = ranked.sort((a, b) => b.s - a.s);
    }
    if (microAreaGroupIds.length) {
      const regionalTypePool = ranked;
      const exactArea = filterByMicroAreas(ranked, microAreaGroupIds);
      if (exactArea.length) {
        ranked = exactArea;
      } else if (
        macroRegions.length &&
        !macroRegions.includes('tenerife') &&
        regionalTypePool.length
      ) {
        ranked = regionalTypePool;
        usedAreaFallback = true;
      } else {
        ranked = exactArea;
      }
    }
    if (propertyTypes.length && ranked.length) {
      const typedAgain = applyPropertyTypeFilter(ranked, propertyTypes, {
        allowLastResort: allowLastResortType
      });
      if (typedAgain.ranked.length) {
        ranked = typedAgain.ranked;
        usedSoftTypeFallback = usedSoftTypeFallback || typedAgain.usedSoftFallback;
        usedLastResortTypeFallback =
          usedLastResortTypeFallback || typedAgain.usedLastResortTypeFallback;
      }
    }
    if (priceTarget) {
      const selected = selectByBudgetCentered(ranked, priceTarget, {
        allowBudgetFallback: Boolean(options.allowBudgetFallback),
        minWanted: Math.min(3, limit),
      });
      ranked = selected.ranked;
      usedBudgetFallback = usedBudgetFallback || selected.usedBudgetFallback;
    } else if (options.minPrice != null || options.maxPrice != null) {
      const hardBudget = {
        minPrice: options.minPrice ?? null,
        maxPrice: options.maxPrice ?? null,
      };
      const beforeBudget = ranked.slice();
      const withinBudget = filterByHardBudget(ranked, hardBudget);
      if (withinBudget.length) {
        ranked = withinBudget;
      } else if (options.allowBudgetFallback && beforeBudget.length) {
        ranked = sortByPriceProximity(
          beforeBudget,
          options.maxPrice || options.minPrice
        );
        usedBudgetFallback = true;
      } else {
        ranked = [];
      }
    }
    ranked = ranked.slice(0, Math.max(limit, 1));
  }

  // Пожелание «вид на море / бассейн» — карточки с этим признаком выше (порядок ценовых уровней сохраняется)
  if (scoreOpts.featureWishes.length && ranked.length > 1) {
    const hasFeature = (r) =>
      scoreFeatureFit(itemSearchBlob(r.item), scoreOpts.featureWishes) > 0 ? 0 : 1;
    ranked = ranked
      .map((r, i) => ({ r, i }))
      .sort((a, b) => hasFeature(a.r) - hasFeature(b.r) || a.i - b.i)
      .map((x) => x.r);
  }

  if (!ranked.length) {
    return { found: false, text: NO_MATCH_MSG[lang] || NO_MATCH_MSG.en, totalInDb, urls: [] };
  }

  const resultTypeIds = [];
  for (const r of ranked) {
    for (const c of getItemPropertyCategories(r.item)) {
      if (!resultTypeIds.includes(c)) resultTypeIds.push(c);
    }
  }
  const resultTypeLabel = resultTypeIds.length ? formatDetectedTypes(resultTypeIds, lang) : '';
  let lines;
  const shareUrls = [];
  const { getShareUrl } = require('./property-share');
  try {
    lines = ranked.map((r, i) => {
      const loc = getLocalizedItem(r.item, lang);
      const desc = (loc.factsLine || loc.description || '').replace(/\s+/g, ' ').trim();
      const short = desc.length > 240 ? `${desc.slice(0, 240)}…` : desc;
      const priceLabel = loc.price || PRICE_FALLBACK[lang] || PRICE_FALLBACK.en;
      const shareUrl = getShareUrl(r.item, lang);
      if (shareUrl) shareUrls.push(shareUrl);
      const typeCats = getItemPropertyCategories(r.item);
      const typeNote = typeCats.length ? ` [${formatDetectedTypes(typeCats, lang)}]` : '';
      const regionId = getPrimaryMacroRegion(r.item);
      const regionNote = regionId ? ` · ${formatRegionLabel([regionId], lang)}` : '';
      return `${i + 1}. ${loc.title} — ${priceLabel}${typeNote}${regionNote}\n   ${shareUrl}\n   ${short}`;
    });
  } catch (e) {
    console.warn('⚠️ searchForContext format:', e.message);
    return { found: false, text: NO_MATCH_MSG[lang] || NO_MATCH_MSG.ru, totalInDb, urls: [] };
  }
  const priceHintMap = {
    ru: ' (внутренний фильтр: около бюджета клиента — ЗАПРЕЩЕНО говорить клиенту «±26%», «коридор €X–€Y» или что бюджет расширен).',
    en: ' (internal filter: near client budget — NEVER tell the client «±26%» or quote a €floor–€ceiling corridor aloud).',
    es: ' (filtro interno: cerca del presupuesto — NUNCA digas «±26%» ni cites un corredor €min–€max al cliente).',
    de: ' (interner Filter nah am Budget — NIE «±26%» oder einen €-Korridor dem Kunden nennen).',
    fr: ' (filtre interne près du budget — JAMAIS dire « ±26 % » ni un couloir €min–€max au client).',
    pl: ' (filtr wewnętrzny wokół budżetu — NIGDY nie mów klientowi o «±26%» ani korytarzu €min–€max).',
    nl: ' (interne filter rond budget — NOOIT «±26%» of een €-band hardop aan de klant noemen).',
  };
  const priceHint = priceTarget ? priceHintMap[lang] || priceHintMap.en : '';

  const sectorHintMap = {
    ru: ' ЖЁСТКИЙ фильтр по сфере — ниже только объекты выбранной клиентом сферы.',
    en: ' STRICT sector filter active — only listings matching the client sector below.',
    es: ' Filtro ESTRICTO de sector — solo fichas del sector elegido abajo.',
    de: ' STRIKTER Branchenfilter — nur Objekte der gewählten Branche.',
    fr: ' Filtre STRICT de secteur — uniquement les fiches du secteur choisi.',
    pl: ' ŚCISŁY filtr branży — tylko oferty wybranej branży.',
    nl: ' STRIKTE sectorfilter — alleen objecten van de gekozen sector.',
  };
  const sectorHint =
    businessSectors.length && !businessSectors.includes('other')
      ? sectorHintMap[lang] || sectorHintMap.en
      : '';

  const parkingTypeHint = resultTypeIds.includes('parking')
    ? lang === 'fr'
      ? ' TYPE RÉEL: parking / place de parking — NE PAS appeler cela un appartement.'
      : lang === 'es'
        ? ' TIPO REAL: parking / plaza — NO lo llames apartamento.'
        : lang === 'de'
          ? ' ECHTER TYP: Parkplatz — NICHT als Wohnung bezeichnen.'
          : lang === 'pl'
            ? ' PRAWDZIWY TYP: parking — NIE nazywaj tego mieszkaniem.'
            : lang === 'nl'
              ? ' ECHT TYPE: parkeerplaats — NOEM dit geen appartement.'
              : lang === 'ru'
                ? ' РЕАЛЬНЫЙ ТИП: паркинг — НЕ называй квартирой или апартаментами.'
                : ' REAL TYPE: parking space — do NOT call it an apartment.'
    : '';
  const typeHint =
    usedLastResortTypeFallback && lang === 'en'
      ? ' IMPORTANT: no exact property type in this region — showing nearest residential alternatives WITH catalog URLs. Say honestly that exact type is unavailable.'
      : usedLastResortTypeFallback && lang === 'es'
        ? ' IMPORTANTE: no hay el tipo exacto en esta región — alternativas residenciales cercanas CON enlaces del catálogo. Di con claridad que el tipo exacto no está disponible.'
        : usedLastResortTypeFallback && lang === 'de'
          ? ' WICHTIG: exakter Typ in dieser Region fehlt — nächste Wohn-Alternativen MIT Katalog-URLs. Klar sagen, dass der exakte Typ fehlt.'
          : usedLastResortTypeFallback && lang === 'fr'
            ? ' IMPORTANT: pas le type exact dans cette région — alternatives résidentielles proches AVEC URLs catalogue. Dire clairement que le type exact manque.'
            : usedLastResortTypeFallback && lang === 'pl'
              ? ' WAŻNE: brak dokładnego typu w regionie — najbliższe alternatywy mieszkaniowe Z URL katalogu. Jasno powiedz, że dokładnego typu brak.'
              : usedLastResortTypeFallback && lang === 'nl'
                ? ' BELANGRIJK: geen exact type in deze regio — dichtstbijzijnde woonalternatieven MET catalogus-URL’s. Zeg eerlijk dat het exacte type ontbreekt.'
                : usedLastResortTypeFallback
                  ? ' ВАЖНО: в этом регионе нет объектов нужного типа — ниже ближайшее жильё того же региона со ссылками из каталога. Честно скажи, что точного типа сейчас нет.'
                  : usedSoftTypeFallback && lang === 'en'
                    ? ' NOTE: exact type scarce here — close residential alternatives only (never mix business into homes). Tell the client briefly.'
                    : usedSoftTypeFallback && lang === 'es'
                      ? ' NOTA: poco stock del tipo exacto — solo alternativas residenciales cercanas (nunca mezclar negocio con vivienda). Dilo brevemente.'
                      : usedSoftTypeFallback && lang === 'de'
                        ? ' HINWEIS: wenig exakter Typ — nur nahe Wohn-Alternativen (nie Business unter Wohnungen mischen). Kurz erwähnen.'
                        : usedSoftTypeFallback && lang === 'fr'
                          ? ' NOTE: peu de stock du type exact — seulement alternatives résidentielles proches (jamais mélanger business et logement). À dire brièvement.'
                          : usedSoftTypeFallback && lang === 'pl'
                            ? ' UWAGA: mało dokładnego typu — tylko bliskie alternatywy mieszkaniowe (nigdy nie mieszaj biznesu z mieszkaniami). Krótko powiedz klientowi.'
                            : usedSoftTypeFallback && lang === 'nl'
                              ? ' LET OP: weinig exact type — alleen nabije woonalternatieven (nooit business met woningen mengen). Kort vermelden.'
                              : usedSoftTypeFallback
                                ? ' ВАЖНО: точного типа в зоне мало — только близкие жилые альтернативы (никогда не подмешивай бизнес к апартаментам/виллам). Кратко скажи клиенту.'
                                : '';

  const budgetFallbackHints = {
    ru: ' ВАЖНО: в точном коридоре ±26% мало/нет объектов — ниже ближайшие к бюджету клиента (и дешевле, и дороже). НЕ говори, что «все выше бюджета». Бюджет клиента — центральная точка. Не упоминай «±26%» вслух.',
    en: ' IMPORTANT: few/no listings in the exact ±26% band — below are the closest to the client budget (cheaper and dearer). Do NOT say they are all over budget. Keep their budget as the center. Do not mention “±26%” aloud.',
    es: ' IMPORTANTE: pocas/ninguna ficha en la banda ±26% — abajo las más cercanas al presupuesto (más baratas y más caras). NO digas que todas superan el presupuesto. El presupuesto es el centro. No menciones «±26%» en voz alta.',
    de: ' WICHTIG: wenig/keine Objekte im exakten ±26%-Korridor — unten die nächsten zum Budget (günstiger und teurer). NICHT sagen, alles liege darüber. Budget bleibt Zentrum. „±26%“ nicht aussprechen.',
    fr: ' IMPORTANT : peu/aucune fiche dans la bande ±26% — ci-dessous les plus proches du budget (moins cher et plus cher). NE PAS dire qu’elles dépassent toutes. Le budget reste le centre. Ne pas dire « ±26% ».',
    pl: ' WAŻNE: mało/brak ofert w pasmie ±26% — poniżej najbliższe budżetowi (tańsze i droższe). NIE mów, że wszystkie są powyżej. Budżet to punkt środkowy. Nie mów o „±26%”.',
    nl: ' BELANGRIJK: weinig/geen objecten in de ±26%-band — hieronder de dichtstbijzijnde bij het budget (goedkoper en duurder). Zeg NIET dat alles boven budget ligt. Budget blijft het midden. Geen “±26%” hardop.'
  };
  const areaFallbackHints = {
    ru: ' В точной зоне мало предложений; показаны соседние районы только того же региона.',
    en: ' Exact-area stock is scarce; nearby areas in the same region are shown.',
    es: ' La zona exacta tiene poca oferta; se muestran zonas cercanas dentro de la misma región.',
    de: ' In der exakten Zone gibt es wenig Angebot; gezeigt werden nahe Zonen derselben Region.',
    fr: ' Peu de biens dans la zone exacte ; les zones voisines de la même région sont affichées.',
    pl: ' W dokładnej strefie jest mało ofert; pokazano pobliskie strefy tego samego regionu.',
    nl: ' In de exacte zone is weinig aanbod; nabije zones binnen dezelfde regio worden getoond.'
  };
  const fallbackHint = usedBudgetFallback ? budgetFallbackHints[lang] || budgetFallbackHints.ru : '';
  const areaHint = usedAreaFallback ? areaFallbackHints[lang] || areaFallbackHints.ru : '';

  const paraphraseHint =
    lang === 'ru'
      ? ''
      : lang === 'es'
        ? ' Parafrasea al cliente en español; nunca copies ruso/cirílico.'
        : lang === 'de'
          ? ' Für den Kunden auf Deutsch umschreiben; niemals Russisch/Kyrillisch kopieren.'
          : lang === 'fr'
            ? ' Paraphraser en français pour le client ; ne jamais copier du russe/cyrillique.'
            : lang === 'pl'
              ? ' Parafrazuj po polsku; nigdy nie wklejaj rosyjskiego/cyrylicy.'
              : lang === 'nl'
                ? ' Parafraseer in het Nederlands; nooit Russisch/Cyrillisch plakken.'
                : ' Paraphrase in the client language; never paste Russian/Cyrillic.';
  const headerMap = {
    en: `[Full catalog: ${totalInDb} listings; search picked ${lines.length} diverse matches below — use only these URLs.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    es: `[Catálogo completo: ${totalInDb} anuncios; abajo ${lines.length} opciones variadas — solo estos enlaces.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    de: `[Vollständiger Katalog: ${totalInDb} Objekte; unten ${lines.length} passende Varianten — nur diese URLs verwenden.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    fr: `[Catalogue complet: ${totalInDb} annonces; ci-dessous ${lines.length} options — utiliser uniquement ces liens.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    pl: `[Pełny katalog: ${totalInDb} ofert; poniżej ${lines.length} dopasowanych wariantów — używaj tylko tych URL.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    nl: `[Volledige catalogus: ${totalInDb} objecten; hieronder ${lines.length} passende opties — gebruik alleen deze URL’s.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}${paraphraseHint}]`,
    ru: `[Полный каталог: ${totalInDb} объектов; ниже ${lines.length} разных вариантов по запросу — другие ссылки не выдумывай.${priceHint}${sectorHint}${typeHint}${parkingTypeHint}${fallbackHint}${areaHint}]`,
  };
  const header = headerMap[lang] || headerMap.en;

  return {
    found: true,
    text: `${header}\n\n${lines.join('\n\n')}`,
    syncedAt: data.syncedAt || null,
    totalInDb,
    urls: shareUrls,
    typeLabel: resultTypeLabel,
    typeIds: resultTypeIds,
    usedBudgetFallback,
    usedAreaFallback,
    usedSoftTypeFallback,
    usedLastResortTypeFallback
  };
}

function cleanDescription(s) {
  let d = String(s || '').replace(/\s+/g, ' ').trim();
  const cut = d.search(/\bDetails\b|\t{3,}/i);
  if (cut > 80) d = d.slice(0, cut).trim();
  if (d.length > 320) d = `${d.slice(0, 320)}…`;
  return d;
}

function extractPropertyType(overview) {
  const { extractPropertyTypeFromOverview } = require('./property-types');
  return extractPropertyTypeFromOverview(overview);
}

/**
 * Список объектов для админ-панели (поиск + пагинация).
 */
function listProperties({ q = '', page = 1, limit = 24, lang = 'ru' } = {}) {
  const data = load();
  const items = data.items || [];
  const query = String(q || '').trim().toLowerCase();
  let filtered = items;

  if (query) {
    const tokens = tokenize(query);
    filtered = items
      .map((item) => ({ item, s: scoreItem(item, tokens) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.item);
    if (!filtered.length) {
      filtered = items.filter((item) => itemSearchBlob(item).toLowerCase().includes(query));
    }
  } else {
    filtered = [...items].sort((a, b) =>
      String(a.title || '').localeCompare(String(b.title || ''), 'ru')
    );
  }

  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 24, 1), 100);
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const currentPage = Math.min(safePage, totalPages);
  const start = (currentPage - 1) * safeLimit;
  const slice = filtered.slice(start, start + safeLimit);
  const l = normalizeLang(lang);

  return {
    items: slice.map((item) => {
      const loc = getLocalizedItem(item, l);
      return {
        id: item.id,
        url: loc.url,
        urls: item.urls || null,
        title: loc.title || 'Без названия',
        price: loc.price || null,
        overview: loc.overview || null,
        propertyType: extractPropertyType(loc.overview),
        description: cleanDescription(loc.description),
        bedrooms: item.bedrooms || null,
        bathrooms: item.bathrooms || null,
        areaSize: item.areaSize || null,
        areaUnit: item.areaUnit || null,
        address: loc.address || item.address || null,
        locationLabel: loc.locationLabel || null,
        ogImage: item.ogImage || (item.images && item.images[0]) || null,
        images: Array.isArray(item.images) ? item.images.slice(0, 8) : [],
        imageCount: Array.isArray(item.images) ? item.images.length : 0,
      };
    }),
    total,
    page: currentPage,
    limit: safeLimit,
    totalPages,
    syncedAt: data.syncedAt || null,
    source: data.source || null,
    countInDb: data.count ?? items.length
  };
}

function getCatalogSiteUrl(lang) {
  const l = normalizeLang(lang);
  if (l === 'es') return 'https://housetenerife.eu/es/';
  if (l === 'en' || l === 'it' || l === 'pt' || l === 'tr') return 'https://housetenerife.eu/';
  if (l === 'de') return 'https://housetenerife.eu/de/';
  if (l === 'fr') return 'https://housetenerife.eu/fr/';
  if (l === 'pl') return 'https://housetenerife.eu/pl/';
  if (l === 'nl') return 'https://housetenerife.eu/nl/';
  if (l === 'uk') return 'https://housetenerife.eu/ru/';
  return 'https://housetenerife.eu/ru/';
}

module.exports = {
  load,
  reload,
  searchForContext,
  listProperties,
  getLocalizedItem,
  parseListingFacts,
  formatFactsLine,
  resolveDisplayLocation,
  containsCyrillic,
  normalizeItem,
  normalizeLang,
  getCatalogSiteUrl,
  cleanDescription,
  parseItemPriceEur,
  selectByBudgetCentered,
  sortByPriceProximity,
  SUPPORTED_LANGS
};

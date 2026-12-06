'use strict';

const fs = require('fs');
const path = require('path');
const { findItemByUrl, findItemByPropertyId, cleanHtPropertyUrl } = require('./property-share');
const { getLocalizedItem, normalizeLang } = require('./property-catalog');

function resolveStorePath() {
  if (process.env.PROPERTY_INTEREST_PATH) return process.env.PROPERTY_INTEREST_PATH;
  const sessionPath = process.env.SESSION_PATH;
  if (sessionPath && path.isAbsolute(sessionPath)) {
    return path.join(path.dirname(sessionPath), 'property-interests.json');
  }
  return path.join(__dirname, 'data', 'property-interests.json');
}

const STORE_PATH = resolveStorePath();

const INTEREST_RE =
  /(?:нрав|понрав|интересует|интересно|подходит|выбира|этот вариант|ближе|классн|отличн|беру|берём|хочу этот|смотрим этот|про этот)/i;
const INTEREST_EN_RE =
  /(?:like this|interested|i prefer|this one|closer|looks good|want this)/i;
const INTEREST_ES_RE = /(?:me gusta|interesa|prefiero|este)/i;
const INTEREST_PL_RE = /(?:podoba|interesuje|wybieram|ten wariant|bliższ|świetn|chcę t[eę]n)/i;
const INTEREST_NL_RE = /(?:leuk|interesse|deze|past beter|mooi|wil deze)/i;
const ORDINAL_RE =
  /(?:перв|1-?й|втор|2-?й|трет|3-?й|четв|4-?й|пят|5-?й|first|second|third|1st|2nd|3rd|pierwsz|drugi|derde|eerste|tweede|(?:^|[^\d])[1-5](?:\s*(?:-?й)?\s*(?:вариант|объект|option))?)/i;

const URL_PATTERNS = [
  /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi,
  /https?:\/\/[^\s]+\/p\/(HZ?[A-Za-z0-9][\w-]*)/gi
];

function ensureDataDir() {
  const dir = path.dirname(STORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadStore() {
  ensureDataDir();
  if (!fs.existsSync(STORE_PATH)) return { chats: {}, updatedAt: null };
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return {
      chats: raw.chats && typeof raw.chats === 'object' ? raw.chats : {},
      updatedAt: raw.updatedAt || null,
    };
  } catch (e) {
    console.warn('⚠️ property-interests.json:', e.message);
    return { chats: {}, updatedAt: null };
  }
}

function saveStore(store) {
  ensureDataDir();
  const next = { chats: store.chats, updatedAt: new Date().toISOString() };
  fs.writeFileSync(STORE_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function propertyToPublic(item, lang = 'ru', source = 'mentioned') {
  if (!item) return null;
  const l = normalizeLang(lang);
  const loc = getLocalizedItem(item, l);
  return {
    id: item.id,
    title: loc.title || item.title || item.id,
    price: loc.price || item.price || null,
    siteUrl: loc.url || item.url || '',
    overview: loc.overview || null,
    source,
    interestedAt: new Date().toISOString(),
  };
}

function resolvePropertyFromToken(token) {
  if (!token) return null;
  const t = String(token).replace(/[.,;:!?)]+$/, '');
  let item = findItemByPropertyId(t);
  if (item) return item;
  if (/^https?:\/\//i.test(t)) {
    item = findItemByUrl(t);
    if (item) return item;
  }
  item = findItemByUrl(`https://housetenerife.eu/property/${t}`);
  if (item) return item;
  item = findItemByUrl(`https://housetenerife.eu/ru/property/${t}`);
  return item || null;
}

function extractPropertyItemsFromText(text) {
  const items = [];
  const seen = new Set();
  const s = String(text || '');

  const propRe =
    /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi;
  let m;
  while ((m = propRe.exec(s))) {
    const item = findItemByUrl(cleanHtPropertyUrl(m[0]));
    if (!item) continue;
    const key = String(item.id || item.url || m[0]).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }

  const proxyRe = /https?:\/\/[^\s]+\/p\/(HZ?[A-Za-z0-9][\w-]*)/gi;
  while ((m = proxyRe.exec(s))) {
    const item = findItemByPropertyId(m[1]);
    if (!item) continue;
    const key = String(item.id || item.url).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }

  // Голый ID в тексте: HZ1234, MBP-2545 и т.п.
  const idRe = /\b((?:HZ\d{2,6}|[A-Z]{2,5}-\d{2,6}))\b/gi;
  while ((m = idRe.exec(s))) {
    const item = findItemByPropertyId(m[1]);
    if (!item) continue;
    const key = String(item.id).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }

  return items;
}

function extractPropertyIdsFromText(text) {
  return extractPropertyItemsFromText(text)
    .map((item) => item.id)
    .filter(Boolean)
    .map((id) => String(id).toUpperCase());
}

/**
 * Блок для промпта ИИ: карточка объекта, который клиент прислал ссылкой.
 */
/** Строка для промпта, если объект продан / зарезервирован (не рекомендовать). */
function unavailableNote(item) {
  try {
    const { getAvailability } = require('./property-status');
    const a = getAvailability(item);
    if (a === 'available') return null;
    return `   STATUS: ${a.toUpperCase()} — this listing is NOT available (shown as "${a}" on the website). Tell the client honestly it is no longer available and offer to find similar AVAILABLE options; never recommend it.`;
  } catch {
    return null;
  }
}

function formatPriceForPrompt(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[€$£]|eur|euro/i.test(s) && /[.,\s]\d{3}/.test(s)) return s.replace(/\s+/g, ' ');
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return s;
  const n = parseInt(digits, 10);
  if (!Number.isFinite(n) || n <= 0) return s;
  return `€${n.toLocaleString('de-DE')}`;
}

function inferAreaFromText(...parts) {
  const blob = parts.filter(Boolean).join(' ');
  const m = blob.match(/(\d+(?:[.,]\d+)?)\s*(?:m²|m2|м²|м2)\b/i);
  if (!m) return '';
  return `${m[1].replace(',', '.')} m²`;
}

function formatLinkedPropertiesForPrompt(items, lang = 'ru') {
  if (!items?.length) return '';
  const l = normalizeLang(lang);
  const { getShareUrl } = require('./property-share');
  const { getItemPropertyCategories, formatDetectedTypes } = require('./property-types');
  const { getPrimaryMacroRegion, formatRegionLabel } = require('./catalog-regions');
  const { detectMicroAreas } = require('./location-matching');

  const headerByLang = {
    ru: '**ОБЪЕКТ ПО ССЫЛКЕ КЛИЕНТА (данные каталога — расскажи разговорно, не списком, не выдумывай):**',
    es: '**OBJETO POR ENLACE DEL CLIENTE (datos del catálogo — cuéntalo en tono conversacional, no como lista, no inventes):**',
    en: '**PROPERTY FROM CLIENT LINK (catalog data — tell it conversationally, not as a bullet list, do not invent):**',
    de: '**OBJEKT AUS KUNDEN-LINK (Katalogdaten — locker erzählen, keine Stichpunktliste, nichts erfinden):**',
    fr: '**BIEN VIA LIEN CLIENT (données catalogue — raconter naturellement, pas en liste, ne pas inventer):**',
    pl: '**OFERTA Z LINKA KLIENTA (dane katalogu — opisz rozmownie, nie listą, nie wymyślaj):**',
    nl: '**OBJECT VIA KLANTLINK (catalogus — vertel het in gesprektoon, geen opsomming, niets verzinnen):**',
    cs: '**NEMOVITOST Z ODKAZU KLIENTA (data katalogu — popiš konverzačně, ne jako seznam, nevymýšlej):**',
    it: '**IMMOBILE DAL LINK DEL CLIENTE (dati catalogo — raccontalo in tono conversazionale, non a elenco, non inventare):**',
    pt: '**IMÓVEL DO LINK DO CLIENTE (dados do catálogo — conta de forma natural, não em lista, não inventes):**',
    uk: '**ОБʼЄКТ ЗА ПОСИЛАННЯМ КЛІЄНТА (дані каталогу — розкажи розмовно, не списком, не вигадуй):**',
  };
  const header = headerByLang[l] || headerByLang.en;

  const fieldLabels = {
    ru: {
      price: 'Цена',
      type: 'Тип',
      region: 'Регион',
      area: 'Район',
      address: 'Адрес',
      size: 'Площадь',
      beds: 'Спальни',
      baths: 'Ванные',
      photos: 'Фото',
      pitch: 'Суть для ответа',
      desc: 'Описание с сайта',
      key: 'Ключ (URL)',
    },
    es: {
      price: 'Precio',
      type: 'Tipo',
      region: 'Región',
      area: 'Zona',
      address: 'Dirección',
      size: 'Superficie',
      beds: 'Dormitorios',
      baths: 'Baños',
      photos: 'Fotos',
      pitch: 'Idea para la respuesta',
      desc: 'Descripción del sitio',
      key: 'Clave (URL)',
    },
    en: {
      price: 'Price',
      type: 'Type',
      region: 'Region',
      area: 'Area',
      address: 'Address',
      size: 'Size',
      beds: 'Bedrooms',
      baths: 'Bathrooms',
      photos: 'Photos',
      pitch: 'Talking points for reply',
      desc: 'Website description',
      key: 'Key (URL)',
    },
    de: {
      price: 'Preis',
      type: 'Typ',
      region: 'Region',
      area: 'Zone',
      address: 'Adresse',
      size: 'Fläche',
      beds: 'Schlafzimmer',
      baths: 'Bäder',
      photos: 'Fotos',
      pitch: 'Kern für die Antwort',
      desc: 'Beschreibung von der Website',
      key: 'Schlüssel (URL)',
    },
    fr: {
      price: 'Prix',
      type: 'Type',
      region: 'Région',
      area: 'Zone',
      address: 'Adresse',
      size: 'Surface',
      beds: 'Chambres',
      baths: 'Salles de bain',
      photos: 'Photos',
      pitch: 'Idée pour la réponse',
      desc: 'Description du site',
      key: 'Clé (URL)',
    },
    pl: {
      price: 'Cena',
      type: 'Typ',
      region: 'Region',
      area: 'Strefa',
      address: 'Adres',
      size: 'Metraż',
      beds: 'Sypialnie',
      baths: 'Łazienki',
      photos: 'Zdjęcia',
      pitch: 'Treść do odpowiedzi',
      desc: 'Opis ze strony',
      key: 'Klucz (URL)',
    },
    nl: {
      price: 'Prijs',
      type: 'Type',
      region: 'Regio',
      area: 'Gebied',
      address: 'Adres',
      size: 'Oppervlakte',
      beds: 'Slaapkamers',
      baths: 'Badkamers',
      photos: 'Foto’s',
      pitch: 'Kern voor antwoord',
      desc: 'Beschrijving van de site',
      key: 'Sleutel (URL)',
    },
    cs: {
      price: 'Cena',
      type: 'Typ',
      region: 'Region',
      area: 'Oblast',
      address: 'Adresa',
      size: 'Plocha',
      beds: 'Ložnice',
      baths: 'Koupelny',
      photos: 'Fotky',
      pitch: 'Podklad pro odpověď',
      desc: 'Popis z webu',
      key: 'Klíč (URL)',
    },
    it: {
      price: 'Prezzo',
      type: 'Tipo',
      region: 'Regione',
      area: 'Zona',
      address: 'Indirizzo',
      size: 'Superficie',
      beds: 'Camere',
      baths: 'Bagni',
      photos: 'Foto',
      pitch: 'Spunto per la risposta',
      desc: 'Descrizione dal sito',
      key: 'Chiave (URL)',
    },
    pt: {
      price: 'Preço',
      type: 'Tipo',
      region: 'Região',
      area: 'Zona',
      address: 'Morada',
      size: 'Área',
      beds: 'Quartos',
      baths: 'Casas de banho',
      photos: 'Fotos',
      pitch: 'Ideia para a resposta',
      desc: 'Descrição do site',
      key: 'Chave (URL)',
    },
    uk: {
      price: 'Ціна',
      type: 'Тип',
      region: 'Регіон',
      area: 'Район',
      address: 'Адреса',
      size: 'Площа',
      beds: 'Спальні',
      baths: 'Ванні',
      photos: 'Фото',
      pitch: 'Суть для відповіді',
      desc: 'Опис з сайту',
      key: 'Ключ (URL)',
    },
  };
  const F = fieldLabels[l] || fieldLabels.en;

  const lines = items.slice(0, 3).map((item, i) => {
    const loc = getLocalizedItem(item, l);
    const share = getShareUrl(item, l) || loc.url || item.url || '';
    const cats = getItemPropertyCategories(item);
    const typeNote = cats.length ? formatDetectedTypes(cats, l) : '';
    const regionId = getPrimaryMacroRegion(item);
    const regionNote = regionId ? formatRegionLabel([regionId], l) : '';
    const micro = detectMicroAreas(
      [loc.title, loc.overview, loc.factsLine, share, item.url, item.address, loc.description]
        .filter(Boolean)
        .join(' '),
      l
    );
    const areaNote = micro.hasSpecific ? micro.label : '';
    const desc = String(loc.description || item.description || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 700);
    const price = formatPriceForPrompt(loc.price || item.price);
    const size =
      (item.areaSize ? `${item.areaSize} ${item.areaUnit || 'm²'}` : '') ||
      inferAreaFromText(desc, loc.overview, loc.factsLine, item.overview);
    const beds = item.bedrooms || '';
    const baths = item.bathrooms || '';
    const photoCount = Array.isArray(item.images) ? item.images.length : 0;
    const photoUrls = (item.images || []).slice(0, 3).join(' | ');
    const title = loc.title || item.title || item.id || 'Object';
    const placeBits = [areaNote, regionNote].filter(Boolean).join(', ');
    const pitchParts = [
      title,
      typeNote || null,
      size || null,
      beds ? `${beds} ${F.beds.toLowerCase()}` : null,
      placeBits || null,
      price || null,
    ].filter(Boolean);
    // Короткая «суть» — модель перепишет в разговорный абзац, а не скопирует список
    const pitch = pitchParts.join(' · ');

    return [
      `${i + 1}. ${title}`,
      `   ID: ${item.id || '—'}`,
      price ? `   ${F.price}: ${price}` : null,
      typeNote ? `   ${F.type}: ${typeNote}` : null,
      beds ? `   ${F.beds}: ${beds}` : null,
      baths ? `   ${F.baths}: ${baths}` : null,
      size ? `   ${F.size}: ${size}` : null,
      item.address ? `   ${F.address}: ${item.address}` : null,
      regionNote ? `   ${F.region}: ${regionNote}` : null,
      areaNote ? `   ${F.area}: ${areaNote}` : null,
      `   ${F.pitch}: ${pitch}`,
      desc ? `   ${F.desc}: ${desc}${desc.length >= 700 ? '…' : ''}` : null,
      photoCount ? `   ${F.photos}: ${photoCount}${photoUrls ? ` — ${photoUrls}` : ''}` : null,
      unavailableNote(item),
      `   ${F.key}: ${share}`,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return `\n\n${header}\n${lines.join('\n\n')}\n`;
}

function userMessageHasPropertyLink(text) {
  return /housetenerife\.eu(?:\/[a-z]{2})?\/property\//i.test(String(text || '')) ||
    /\/p\/HZ?[A-Za-z0-9][\w-]*/i.test(String(text || '')) ||
    /\b(?:HZ\d{2,6}|[A-Z]{2,5}-\d{2,6})\b/i.test(String(text || ''));
}

function getLinkedPropertyStageInstruction(lang = 'ru') {
  const code = String(lang || 'ru').slice(0, 2).toLowerCase();
  const supported = ['ru', 'es', 'en', 'de', 'fr', 'pl', 'nl', 'cs', 'it', 'pt', 'uk'];
  if (!supported.includes(code)) {
    return getLinkedPropertyStageInstruction('en');
  }

  const byLang = {
    ru: `Клиент прислал ссылку / ID объекта (часто шаблон «интересует объект [название] URL»). В блоке «ОБЪЕКТ ПО ССЫЛКЕ» — данные каталога.
ОБЯЗАТЕЛЬНО: оставайся на ЭТОМ объекте; язык ответа = язык диалога; URL для клиента бери из «Ключ (URL)» блока.
Если отдельного вопроса нет (типичный первый интерес): 2–4 коротких предложения РАЗГОВОРНЫМ текстом — что за объект, где, примерно площадь/спальни если есть, цена. Не выводи список «Цена: / Спальни: / Площадь:». Потом ОДИН мягкий вопрос (просмотр, что важно, ипотека — по ситуации).
Если клиент УЖЕ спросил конкретно (парковка, животные, фото, цена, сравнение) — сначала ответь на вопрос, без подмены «нал или ипотека».
Цифры и факты ТОЛЬКО из блока. Нет в карточке — «в карточке этого нет, уточню», не выдумывай.
ЗАПРЕЩЕНО: подборка других объектов, «какой ближе», вопрос бюджета, машинный список полей.`,

    es: `El cliente envió un enlace / ID (a menudo «me interesa el objeto [título] URL»). El bloque «OBJETO POR ENLACE» tiene el catálogo.
OBLIGATORIO: quédate en ESTE inmueble; responde en el idioma del diálogo; copia el URL del bloque.
Sin pregunta concreta: 2–4 frases conversacionales (qué es, dónde, m²/dormitorios si hay, precio). PROHIBIDO responder como lista «Precio: / Dormitorios:». Luego UNA pregunta suave.
Si YA preguntó algo concreto — responde eso primero.
Datos solo del bloque; si falta: «no figura en la ficha, lo consulto».
PROHIBIDO: otra selección, preguntar presupuesto, estilo ficha técnica.`,

    en: `The client sent a property link / ID (often “I’m interested in [title] URL”). The «PROPERTY FROM CLIENT LINK» block has catalog data.
MUST: stay on THIS property; reply in the dialog language; use the Key (URL) from the block.
If no specific question: 2–4 short conversational sentences — what it is, where, size/beds if known, price. Do NOT reply as a field list (“Price: / Bedrooms:”). Then ONE gentle question.
If they already asked something specific — answer that first.
Facts only from the block; if missing: “not in the listing, I’ll check”.
FORBIDDEN: other shortlists, budget questions, machine-like bullet specs.`,

    de: `Der Kunde sandte einen Objekt-Link / eine ID. Im Block stehen Katalogdaten.
PFLICHT: bei DIESEM Objekt bleiben; Dialogsprache; URL aus dem Block.
Ohne konkrete Frage: 2–4 kurze Sätze im Gesprächston (was, wo, m²/Schlafzimmer falls vorhanden, Preis). KEINE Stichpunktliste «Preis: / Schlafzimmer:». Dann EINE sanfte Frage.
Bei konkreter Frage — zuerst die Frage beantworten.
Nur Fakten aus dem Block; sonst «steht nicht in der Anzeige, ich prüfe».
VERBOTEN: andere Auswahl, Budgetfrage, Techniklisten-Stil.`,

    fr: `Le client a envoyé un lien / ID. Le bloc catalogue est ci-dessous.
OBLIGATOIRE: rester sur CE bien; langue du dialogue; URL du bloc.
Sans question précise: 2–4 phrases naturelles (quoi, où, surface/chambres si dispo, prix). PAS de liste « Prix : / Chambres : ». Puis UNE question douce.
Si question déjà posée — y répondre d’abord.
Faits uniquement du bloc; sinon « pas dans l’annonce, je vérifie ».
INTERDIT: autre sélection, budget, style fiche technique.`,

    pl: `Klient wysłał link / ID oferty. Blok katalogu jest poniżej.
OBOWIĄZKOWO: zostań przy TYM obiekcie; język dialogu; URL z bloku.
Bez konkretnego pytania: 2–4 krótkie zdania rozmownie (co to, gdzie, metraż/sypialnie jeśli są, cena). NIE odpowiadaj listą «Cena: / Sypialnie:». Potem JEDNO łagodne pytanie.
Jeśli już zadał pytanie — najpierw na nie odpowiedz.
Tylko fakty z bloku; brak: «nie ma w ofercie, sprawdzę».
ZAKAZ: inna selekcja, pytanie o budżet, styl karty technicznej.`,

    nl: `De klant stuurde een objectlink / ID. Catalogusblok staat hieronder.
VERPLICHT: blijf bij DIT object; voertaal van het gesprek; URL uit het blok.
Zonder specifieke vraag: 2–4 korte zinnen in gesprektoon (wat, waar, m²/slaapkamers indien bekend, prijs). GEEN opsomming «Prijs: / Slaapkamers:». Daarna ÉÉN zachte vraag.
Bij concrete vraag — die eerst beantwoorden.
Alleen feiten uit het blok; anders «staat niet in de listing, ik check het».
VERBODEN: andere selectie, budgetvraag, technische checklist.`,

    cs: `Klient poslal odkaz / ID nemovitosti. Blok katalogu je níže.
POVINNĚ: zůstaň u TÉTO nemovitosti; jazyk dialogu; URL z bloku.
Bez konkrétní otázky: 2–4 krátké konverzační věty (co to je, kde, m²/ložnice pokud jsou, cena). NEODPOVÍDEJ seznamem «Cena: / Ložnice:». Pak JEDNU jemnou otázku.
Pokud už se zeptal konkrétně — nejdřív na to odpověz.
Jen fakta z bloku; chybí-li: «v inzerátu to není, ověřím».
ZAKÁZÁNO: jiný výběr, otázka na rozpočet, technický výčet.`,

    it: `Il cliente ha inviato un link / ID. Il blocco catalogo è sotto.
OBBLIGATORIO: resta su QUESTO immobile; lingua del dialogo; URL dal blocco.
Senza domanda specifica: 2–4 frasi conversazionali (cos’è, dove, mq/camere se ci sono, prezzo). NON rispondere a elenco «Prezzo: / Camere:». Poi UNA domanda soft.
Se ha già chiesto qualcosa — rispondi prima a quello.
Solo fatti dal blocco; se manca: «non è in scheda, verifico».
VIETATO: altra selezione, domanda sul budget, stile scheda tecnica.`,

    pt: `O cliente enviou um link / ID. O bloco do catálogo está abaixo.
OBRIGATÓRIO: fica NESTE imóvel; idioma do diálogo; URL do bloco.
Sem pergunta concreta: 2–4 frases naturais (o que é, onde, m²/quartos se houver, preço). NÃO respondas em lista «Preço: / Quartos:». Depois UMA pergunta suave.
Se já perguntou algo — responde primeiro a isso.
Só factos do bloco; se faltar: «não está no anúncio, confirmo».
PROIBIDO: outra seleção, pergunta de orçamento, estilo ficha técnica.`,

    uk: `Клієнт надіслав посилання / ID обʼєкта. У блоці — дані каталогу.
ОБОВʼЯЗКОВО: лишайся на ЦЬОМУ обʼєкті; мова діалогу; URL з блоку.
Якщо немає окремого питання: 2–4 короткі розмовні речення — що за обʼєкт, де, площа/спальні якщо є, ціна. Не відповідай списком «Ціна: / Спальні:». Потім ОДНЕ мʼяке питання.
Якщо вже спитав конкретно — спочатку відповідай на питання.
Факти лише з блоку; немає — «в картці цього немає, уточню».
ЗАБОРОНЕНО: підбірка інших, питання бюджету, машинний список полів.`,
  };

  return byLang[code] || byLang.en;
}

function refersToCurrentProperty(text) {
  const raw = String(text || '');
  if (/(?:фото|fotos?|photos?|bilder|zdj[eę]c|immagin|imagens?)/i.test(raw)) return true;
  return /(?:этот|этого|этой|данного|этим|\bthis\s+(?:one|property|listing|object|apartment|flat|piso)\b|\beste(?:\s+(?:piso|apartamento|objeto|inmueble))?\b|\bdiese[smn]?(?:\s+\w+)?\b|ce bien|cet appartement|dit object|tego obiektu|\bten apartament\b|dieze|seguimos con|continue with|volv[ií]|wróci[łl]?|torna|yesterday|ayer|wczoraj|gestern|island\s*village)/i.test(
    raw
  );
}

function userMessageHasExternalListingLink(text) {
  return /(?:idealista\.com|fotocasa\.es|habitaclia\.com|kyero\.com|thinkspain|rightmove\.|immowelt\.|seloger\.|zoopla\.|james-edition)/i.test(
    String(text || '')
  );
}

function userStartsFreshSearch(text) {
  const raw = String(text || '');
  if (userMessageHasPropertyLink(raw)) return false;
  if (refersToCurrentProperty(raw) && !userMessageHasExternalListingLink(raw)) return false;
  if (userAsksForOtherListings(raw)) return true;
  if (userMessageHasExternalListingLink(raw)) {
    return /similar|parecid|похож|vergleich|vergelijk|podobn|autre|altro|outro|adeje|cristianos|350|apartment|appart|mieszkan|piso/i.test(
      raw
    );
  }
  const looksNew =
    /(?:szukam|zoek|cherche|suche|cerco|procuro|busco|looking for|ищу|шукаю|zmieńmy język|passons au|passiamo all|agora em|now in |szukam\s+teraz|zoek\s+nu|nowe(?:go)?\s+mieszkan|nieuw\s+appartement|nuevo\s+(?:piso|apartamento)|neues?\s+(?:apartment|wohnung)|nouvel\s+appart)/i.test(
      raw
    ) ||
    /(?:na życie|para vivir|om te wonen|zum wohnen|per viverci|para viver|to live|zum leben)/i.test(raw) ||
    /(?:to\s+nie\s+parking|geen\s+parkeerplaats|nie\s+miejsca\s+parkingowe|not\s+parking|pas\s+un\s+parking|kein\s+parkplatz)/i.test(
      raw
    );
  const hasPlaceOrType =
    /(?:adeje|cristianos|tenerife|ibiza|marbella|dubai|mieszkan|apart|wohnung|appartement|villa|costa|piso)/i.test(
      raw
    );
  return looksNew && hasPlaceOrType;
}

/**
 * Клиент явно просит другие варианты / сравнение / подбор — не только текущий объект страницы.
 */
function userAsksForOtherListings(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  return /подбер|подборк|похож|сравн|альтернатив|другие\s+(?:вариант|объект|квартир|апартамент|опци)|друг(?:ой|ие)\s+(?:вариант|объект)|еще\s+(?:вариант|объект|опци)|ещё\s+(?:вариант|объект|опци)|покажи\s+(?:ещё|еще|другие|варианты)|similar|compare|comparison|other\s+(?:options?|listings?|apartments?|properties|villas?|flats?)|more\s+(?:options?|listings?|apartments?|properties)|alternatives?|shortlist|show\s+me\s+(?:other|more|similar)|find\s+me\s+(?:other|similar|more)|otras?\s+opcion|otros?\s+(?:pisos?|apartamentos?|inmuebles?|opciones?)|parecid|comparar|muéstrame|muestrame|vergleich|andere\s+(?:option|wohn|objekt|angebote)|ähnliche|montre[rz]?\s+(?:d['']?autres|plus)|autres?\s+(?:biens?|options?|appartements?)|porówn|podobn|inne\s+(?:oferty|opcje|mieszkania)|andere\s+(?:opties|objecten|woningen)/i.test(
    raw
  );
}

function getWebchatPagePropertyInstruction(lang = 'ru') {
  const code = String(lang || 'ru').slice(0, 2).toLowerCase();
  if (code === 'es') {
    return `CHAT DEL SITIO (ficha abierta): el cliente abrió el chat EN ESTA página de inmueble.
OBLIGATORIO: habla SOLO de ESTE inmueble (precio, gastos, hipoteca, vivir/inversión, visita).
PROHIBIDO: selección de 3–5 opciones, «¿cuál te encaja?», sugerir otros pisos/villas, cambiar de zona.
SOLO si pide claramente comparar / ver similares / otras opciones — entonces busca en el catálogo.
Idioma del diálogo, estilo WhatsApp, sin inventar cifras ausentes en la ficha.`;
  }
  if (code === 'en') {
    return `WEBSITE CHAT (open listing page): the client opened chat ON THIS property page.
MUST: discuss ONLY this listing (price, fees, mortgage, living vs investment, viewing).
FORBIDDEN: a 3–5 option shortlist, “which is closer?”, suggesting other apartments/villas, switching area.
ONLY if they clearly ask to compare / see similar / other options — then search the catalog.
Dialog language, WhatsApp style; never invent missing figures.`;
  }
  if (code === 'de') {
    return `WEBSITE-CHAT (offene Objektseite): Der Kunde öffnete den Chat AUF DIESER Objektseite.
PFLICHT: nur DIESES Objekt besprechen. VERBOTEN: 3–5er Auswahl, andere Objekte vorschlagen.
NUR wenn klar nach Vergleich / ähnlichen Optionen gefragt wird — dann Katalogsuche.
Dialogsprache, WhatsApp-Stil.`;
  }
  if (code === 'fr') {
    return `CHAT SITE (fiche ouverte): le client a ouvert le chat SUR CETTE fiche.
OBLIGATOIRE: parler UNIQUEMENT de ce bien. INTERDIT: sélection 3–5, suggérer d’autres biens.
SEULEMENT s’il demande clairement à comparer / voir des similaires — alors chercher au catalogue.
Langue du dialogue, style WhatsApp.`;
  }
  if (code === 'pl') {
    return `CZAT NA STRONIE (otwarta oferta): klient otworzył czat NA TEJ stronie obiektu.
OBOWIĄZKOWO: mów TYLKO o tym obiekcie. ZAKAZ: selekcja 3–5, inne oferty.
TYLKO gdy wyraźnie prosi o porównanie / podobne — wtedy katalog.
Język dialogu, styl WhatsApp.`;
  }
  if (code === 'nl') {
    return `WEBSITECHAT (open listing): de klant opende de chat OP DEZE objectpagina.
VERPLICHT: alleen DIT object. VERBODEN: selectie van 3–5, andere objecten voorstellen.
ALLEEN bij duidelijke vraag om te vergelijken / soortgelijke opties — dan catalogus.
Dialoogtaal, WhatsApp-stijl.`;
  }
  return `ЧАТ НА САЙТЕ (открыта карточка объекта): клиент открыл чат ИМЕННО на этой странице объекта.
ОБЯЗАТЕЛЬНО: говори ТОЛЬКО про этот объект (цена, расходы, ипотека, жизнь/инвестиция, просмотр).
ЗАПРЕЩЕНО: подборка 3–5 вариантов, «какой ближе?», предлагать другие квартиры/виллы, менять район.
ТОЛЬКО если клиент ЯВНО просит сравнить / подобрать похожие / другие варианты — тогда ищи в каталоге.
Язык диалога, стиль WhatsApp; цифры не из карточки не выдумывай.`;
}

const NAME_STOP_WORDS = new Set([
  'apart',
  'apartment',
  'apartments',
  'apartamento',
  'apartamentos',
  'villa',
  'villas',
  'house',
  'houses',
  'casa',
  'casas',
  'adeje',
  'tenerife',
  'property',
  'listing',
  'object',
  'venta',
  'vendre',
  'sale',
  'charming',
  'modern',
  'complex',
]);

function distinctiveNameTokens(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-zа-яё0-9]+/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !NAME_STOP_WORDS.has(w));
}

function itemMatchesNameMention(item, compactText) {
  if (!item || !compactText) return false;
  const titles = [
    item.title,
    item.titles?.en,
    item.titles?.es,
    item.titles?.ru,
    item.titles?.de,
    item.titles?.fr,
  ];
  const slugs = [...Object.values(item.urls || {}), item.url || ''].map((u) => {
    try {
      const slug = decodeURIComponent(String(u).split('/property/')[1] || '');
      return slug.replace(/-/g, ' ');
    } catch {
      return '';
    }
  });
  for (const name of [...titles, ...slugs]) {
    const tokens = distinctiveNameTokens(name);
    if (!tokens.length) continue;
    const phrase = tokens.join(' ');
    if (phrase.length >= 8 && compactText.includes(phrase)) return true;
    const hits = tokens.filter((t) => compactText.includes(t));
    if (tokens.length >= 2 && hits.length >= 2) return true;
    if (hits.some((t) => t.length >= 7)) return true;
  }
  return false;
}

function findItemsByNameMention(text, extraItems = []) {
  const compact = String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-zа-яё0-9]+/gi, ' ');
  if (compact.trim().length < 8) return [];
  const seen = new Set();
  const hits = [];
  const push = (item) => {
    if (!item) return;
    const key = String(item.id || item.url || '').toUpperCase();
    if (!key || seen.has(key)) return;
    if (!itemMatchesNameMention(item, compact)) return;
    seen.add(key);
    hits.push(item);
  };
  for (const item of extraItems) push(item);
  if (hits.length) return hits.slice(0, 3);
  try {
    const { load } = require('./property-catalog');
    for (const item of load().items || []) {
      push(item);
      if (hits.length >= 3) break;
    }
  } catch {
    /* ignore */
  }
  return hits.slice(0, 3);
}

function findItemsByLocationMention(text) {
  const compact = String(text || '').toLowerCase();
  if (!/island\s*village|[a-z]{5,}/i.test(compact)) return [];
  let needles = [];
  if (/island\s*village/i.test(compact)) needles.push('island village');
  try {
    const { detectMicroAreas } = require('./location-matching');
    const micro = detectMicroAreas(text, 'en');
    if (micro.hasSpecific && micro.label) needles.push(String(micro.label).toLowerCase());
  } catch {
    /* ignore */
  }
  needles = [...new Set(needles.filter((n) => n && n.length >= 8))];
  if (!needles.length) return [];
  const hits = [];
  const seen = new Set();
  try {
    const { load } = require('./property-catalog');
    for (const item of load().items || []) {
      const blob = [
        item.title,
        item.location,
        item.area,
        ...Object.values(item.titles || {}),
        ...Object.values(item.urls || {}),
        item.url,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!needles.some((n) => blob.includes(n))) continue;
      const key = String(item.id || item.url || '').toUpperCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      hits.push(item);
      if (hits.length >= 3) break;
    }
  } catch {
    /* ignore */
  }
  return hits;
}

function catalogItemsFromStore(chatId) {
  if (!chatId) return [];
  const state = getChatState(chatId);
  const out = [];
  const seen = new Set();
  for (const p of [...(state.interested || []), ...(state.recentSent || [])]) {
    const item = findItemByPropertyId(p.id);
    const key = String((item && item.id) || p.id || '').toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (item) out.push(item);
  }
  return out;
}

function clientTalksAboutLinkedProperty(text) {
  const raw = String(text || '');
  if (!userMessageHasPropertyLink(raw)) return false;
  const withoutUrls = raw
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bHZ\d{2,6}\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutUrls.length < 8) return false;
  return /[?¿]|как|есть|можно|сколько|парков|собак|коммунал|аренд|ипотек|смотр|фото|сравн|лучш|торг|рассроч|цена|что\s+лучше|what|how|can|parking|pet|fee|rent|visit|photo|compar|mejor|cu[aá]nt|hay|puedo|wann|gibt|appel|visite|precio|terraza|fotos/i.test(
    withoutUrls
  );
}

function resolveMentionedPropertyItems(text, history = [], opts = {}) {
  const fromText = extractPropertyItemsFromText(text);
  if (fromText.length) return fromText.slice(0, 3);

  const blob = String(text || '');
  if (userStartsFreshSearch(blob)) return [];
  if (userMessageHasExternalListingLink(blob) && !userMessageHasPropertyLink(blob)) return [];

  const storeItems = catalogItemsFromStore(opts.chatId);
  const named = findItemsByNameMention(blob, storeItems);
  if (named.length) return named.slice(0, 3);
  const located = findItemsByLocationMention(blob);
  if (located.length && (refersToCurrentProperty(blob) || opts.forceLast)) {
    return located.slice(0, 3);
  }

  const stay = refersToCurrentProperty(blob);
  const hist = Array.isArray(history) ? history : [];
  const histWindow = stay || opts.forceLast ? Math.max(hist.length, 24) : 8;
  for (let i = hist.length - 1; i >= 0 && i >= hist.length - histWindow; i--) {
    const items = extractPropertyItemsFromText(hist[i]?.text || '');
    if (!items.length) continue;
    const picked = pickByOrdinal(blob, items);
    if (picked) return [picked];
    if (stay) return items.slice(0, 1);
    if (opts.forceLast) return items.slice(0, 1);
  }
  if (stay && storeItems.length) return storeItems.slice(0, 1);
  if (opts.forceLast && storeItems.length) return storeItems.slice(0, 1);
  return [];
}

function clearChatPropertyInterest(chatId) {
  if (!chatId) return;
  const store = loadStore();
  const id = String(chatId);
  if (!store.chats[id]) return;
  delete store.chats[id];
  saveStore(store);
}

/**
 * Нормализовать URL объекта со страницы сайта (в т.ч. .com → .eu).
 */
function normalizeWebsitePropertyUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (!s) return '';
  s = s.replace(/housetenerife\.com/gi, 'housetenerife.eu');
  try {
    const u = new URL(s);
    if (!/housetenerife\.eu$/i.test(u.hostname.replace(/^www\./, ''))) return '';
    u.hash = '';
    u.search = '';
    let path = u.pathname.replace(/\/+$/, '');
    if (path.startsWith('/en/property/')) {
      path = path.replace(/^\/en\/property\//, '/property/');
    }
    if (!/^\/(?:(?:[a-z]{2})\/)?property\/[^/]+$/i.test(path)) return '';
    return `https://housetenerife.eu${path}`;
  } catch {
    return '';
  }
}

/**
 * Привязать объект со страницы webchat к чату и вернуть карточку + текст контекста.
 * Бот должен сразу понимать, о каком листинге говорит клиент.
 */
async function bindWebchatPageProperty(chatId, { pageUrl = '', pageTitle = '', language = 'ru' } = {}) {
  const url = normalizeWebsitePropertyUrl(pageUrl);
  if (!chatId || !url) {
    return { item: null, url: '', contextText: '', publicProp: null };
  }

  let item = findItemByUrl(url);
  if (!item) {
    try {
      const { resolvePropertyItemsFromText } = require('./property-live-fetch');
      const live = await resolvePropertyItemsFromText(url);
      item = live?.[0] || findItemByUrl(url);
    } catch (e) {
      console.warn('⚠️ bindWebchatPageProperty live-fetch:', e.message);
    }
  }

  const lang = normalizeLang(language);
  let publicProp = null;
  if (item) {
    publicProp = propertyToPublic(item, lang, 'webchat_page');
    if (publicProp) {
      upsertInterested(chatId, publicProp, 'webchat_page');
      addRecentSent(chatId, publicProp);
    }
  }

  const loc = item ? getLocalizedItem(item, lang) : null;
  const title =
    (loc && loc.title) ||
    (item && item.title) ||
    String(pageTitle || '').trim() ||
    'property';
  const price = (loc && loc.price) || (item && item.price) || '';
  const overview = String((loc && (loc.overview || loc.factsLine)) || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);
  const share =
    (item && (() => {
      try {
        return require('./property-share').getShareUrl(item, lang) || url;
      } catch {
        return url;
      }
    })()) ||
    url;

  const lines = [
    '[Website page property — current listing]',
    `Title: ${title}`,
    item?.id ? `ID: ${item.id}` : null,
    price ? `Price: ${price}` : null,
    overview ? `Overview: ${overview}` : null,
    item ? (unavailableNote(item) || '').trim() || null : null,
    `URL: ${share}`,
    'The client opened the website chat on THIS property page. Treat it as the selected listing unless they clearly ask for other options.',
  ].filter(Boolean);

  return {
    item: item || null,
    url: share,
    contextText: lines.join('\n'),
    publicProp,
  };
}

function hasInterestSignal(text) {
  const s = String(text || '');
  return INTEREST_RE.test(s) || INTEREST_EN_RE.test(s) || INTEREST_ES_RE.test(s) || INTEREST_PL_RE.test(s) || INTEREST_NL_RE.test(s);
}

function pickByOrdinal(text, recentList) {
  if (!recentList.length) return null;
  const s = String(text || '').toLowerCase();
  const ordinals = [
    [/перв|1-?й|(?:^|[^\d])1(?:\s*(?:вариант|option)|(?!\d))|first|1st/, 0],
    [/втор|2-?й|(?:^|[^\d])2(?:\s*(?:вариант|option)|(?!\d))|second|2nd/, 1],
    [/трет|3-?й|(?:^|[^\d])3(?:\s*(?:вариант|option)|(?!\d))|third|3rd/, 2],
    [/четв|4-?й|(?:^|[^\d])4(?:\s*(?:вариант|option)|(?!\d))|fourth|4th/, 3],
    [/пят|5-?й|(?:^|[^\d])5(?:\s*(?:вариант|option)|(?!\d))|fifth|5th/, 4],
  ];
  for (const [re, idx] of ordinals) {
    if (re.test(s) && recentList[idx]) return recentList[idx];
  }
  const numbered = s.match(/(?:вариант|объект|option|listing)\s*(?:№\s*|number\s*|no\.?\s*)?([1-5])/i);
  if (numbered) {
    const idx = parseInt(numbered[1], 10) - 1;
    if (recentList[idx]) return recentList[idx];
  }
  const bare = s.match(/(?:^|[^\d])([1-5])\s*(?:-?й)?\s*(?:вариант|объект|option)?/i);
  if (bare) {
    const idx = parseInt(bare[1], 10) - 1;
    if (recentList[idx]) return recentList[idx];
  }
  return null;
}

function matchTitleInText(text, recentList) {
  const s = String(text || '').toLowerCase();
  for (const p of [...recentList].reverse()) {
    const title = String(p.title || '').toLowerCase();
    if (title.length >= 6 && s.includes(title.slice(0, Math.min(24, title.length)))) {
      return p;
    }
  }
  return null;
}

function getChatState(chatId) {
  const store = loadStore();
  return store.chats[String(chatId)] || { recentSent: [], interested: [] };
}

function upsertInterested(chatId, prop, source) {
  const store = loadStore();
  const id = String(chatId);
  const chat = store.chats[id] || { recentSent: [], interested: [] };
  const key = String(prop.id).toUpperCase();
  const existing = chat.interested.find((x) => String(x.id).toUpperCase() === key);
  if (existing) {
    existing.interestedAt = new Date().toISOString();
    existing.source = source;
  } else {
    chat.interested.push({ ...prop, source, interestedAt: new Date().toISOString() });
  }
  chat.interested = chat.interested.slice(-20);
  store.chats[id] = chat;
  saveStore(store);
  syncHandoffProperties(chatId);
  return prop;
}

function addRecentSent(chatId, prop) {
  const store = loadStore();
  const id = String(chatId);
  const chat = store.chats[id] || { recentSent: [], interested: [] };
  const key = String(prop.id).toUpperCase();
  chat.recentSent = [{ ...prop, sentAt: new Date().toISOString() }, ...chat.recentSent.filter(
    (x) => String(x.id).toUpperCase() !== key
  )].slice(0, 8);
  store.chats[id] = chat;
  saveStore(store);
}

/**
 * @param {string} chatId
 * @param {'user'|'assistant'|'manager'} role
 * @param {string} text
 * @param {string} [lang]
 */
async function onConversationMessage(chatId, role, text, lang = 'ru') {
  if (!chatId || !text) return;

  let ids = extractPropertyIdsFromText(text);

  if (role === 'assistant' || role === 'manager') {
    for (const pid of ids) {
      const item = findItemByPropertyId(pid);
      const prop = propertyToPublic(item, lang, 'bot_sent');
      if (prop) addRecentSent(chatId, prop);
    }
    return;
  }

  if (role !== 'user') return;

  // Ссылка на объект, которого нет в каталоге — подтянуть с сайта
  if (userMessageHasPropertyLink(text) && !extractPropertyItemsFromText(text).length) {
    try {
      const { resolvePropertyItemsFromText } = require('./property-live-fetch');
      await resolvePropertyItemsFromText(text);
      ids = extractPropertyIdsFromText(text);
    } catch (e) {
      console.warn('⚠️ property live-fetch в onConversationMessage:', e.message);
    }
  }

  const state = getChatState(chatId);

  for (const pid of ids) {
    const item = findItemByPropertyId(pid);
    const prop = propertyToPublic(item, lang, 'user_link');
    if (prop) upsertInterested(chatId, prop, 'user_link');
  }

  // Также по полным URL (если id не извлекся)
  for (const item of extractPropertyItemsFromText(text)) {
    const prop = propertyToPublic(item, lang, 'user_link');
    if (prop) upsertInterested(chatId, prop, 'user_link');
  }

  if (!hasInterestSignal(text) && !ORDINAL_RE.test(text)) return;

  if (ids.length) return;

  const recent = state.recentSent || [];
  let picked =
    pickByOrdinal(text, recent) ||
    matchTitleInText(text, recent) ||
    (recent.length === 1 ? recent[0] : null);

  if (picked) {
    upsertInterested(chatId, picked, 'user_liked');
  }
}

function getInterestedProperties(chatId, lang = 'ru') {
  const state = getChatState(chatId);
  return (state.interested || []).map((p) => {
    const item = findItemByPropertyId(p.id);
    if (item) return propertyToPublic(item, lang, p.source) || p;
    return p;
  });
}

function getDiscussedProperties(chatId, lang = 'ru') {
  const state = getChatState(chatId);
  const map = new Map();
  const add = (p, source) => {
    if (!p) return;
    const item = p.id ? findItemByPropertyId(p.id) : null;
    const pub = item ? propertyToPublic(item, lang, source || p.source) : { ...p, source: source || p.source };
    const key = String(pub.id || pub.siteUrl || pub.title || '').toUpperCase();
    if (!key || map.has(key)) return;
    map.set(key, pub);
  };
  for (const p of state.interested || []) add(p, p.source || 'selected');
  for (const p of state.recentSent || []) add(p, p.source || 'discussed');
  return [...map.values()];
}

function syncHandoffProperties(chatId) {
  try {
    const { updateHandoffProperties } = require('./handoff-leads');
    updateHandoffProperties(chatId, getInterestedProperties(chatId));
  } catch {
    /* handoff module may load later */
  }
}

module.exports = {
  onConversationMessage,
  getInterestedProperties,
  getDiscussedProperties,
  extractPropertyIdsFromText,
  extractPropertyItemsFromText,
  formatLinkedPropertiesForPrompt,
  getLinkedPropertyStageInstruction,
  userMessageHasPropertyLink,
  clientTalksAboutLinkedProperty,
  resolveMentionedPropertyItems,
  pickByOrdinal,
  userStartsFreshSearch,
  userAsksForOtherListings,
  getWebchatPagePropertyInstruction,
  refersToCurrentProperty,
  findItemsByNameMention,
  userMessageHasExternalListingLink,
  clearChatPropertyInterest,
  bindWebchatPageProperty,
  normalizeWebsitePropertyUrl,
  STORE_PATH
};

'use strict';

/**
 * Загрузка карточек объектов через WordPress REST API housetenerife.eu.
 * Надёжнее HTML-парсинга: цена, м², спальни, адрес, галерея, ID.
 */

const axios = require('axios');

const BASE = 'https://housetenerife.eu';
const API = `${BASE}/wp-json/wp/v2`;
const USER_AGENT = 'HouseTenerifeBot/1.0 (property wp api; contact agency)';
const DEFAULT_TIMEOUT = Math.min(
  60000,
  Math.max(8000, parseInt(process.env.PROPERTY_WP_API_TIMEOUT_MS, 10) || 25000)
);

function metaFirst(meta, key) {
  if (!meta || typeof meta !== 'object') return '';
  const v = meta[key];
  if (Array.isArray(v)) return v[0] != null ? String(v[0]).trim() : '';
  if (v == null) return '';
  return String(v).trim();
}

function metaList(meta, key) {
  if (!meta || typeof meta !== 'object') return [];
  const v = meta[key];
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x).trim()).filter(Boolean);
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function langFromLink(link) {
  try {
    const p = new URL(link).pathname;
    const m = p.match(/^\/([a-z]{2})\/property\//i);
    if (m) return m[1].toLowerCase();
    if (/^\/property\//i.test(p)) return 'en';
  } catch {
    /* ignore */
  }
  return 'xx';
}

function normalizeListingId(raw, postId, slug) {
  const id = String(raw || '').trim();
  if (id) {
    if (/^HZ/i.test(id)) return id.toUpperCase();
    if (/^\d{2,6}$/.test(id)) return `HZ${id}`;
    return id.toUpperCase();
  }
  const fromSlug = String(slug || '').match(/-(\d{2,6})(?:-[a-z]{2})?$/i);
  if (fromSlug) return `HZ${fromSlug[1]}`;
  if (postId) return `WP${postId}`;
  return null;
}

function buildOverview(meta) {
  const parts = [];
  const typeHint = ''; // taxonomy names resolved separately when available
  const beds = metaFirst(meta, 'fave_property_bedrooms');
  const baths = metaFirst(meta, 'fave_property_bathrooms');
  const size = metaFirst(meta, 'fave_property_size');
  const sizeUnit = metaFirst(meta, 'fave_property_size_prefix') || 'm²';
  const land = metaFirst(meta, 'fave_property_land');
  const garage = metaFirst(meta, 'fave_property_garage');
  const year = metaFirst(meta, 'fave_property_year');
  if (beds) parts.push(`${beds} | Bedrooms`);
  if (baths) parts.push(`${baths} | Bathrooms`);
  if (size) parts.push(`${size} ${sizeUnit} | Area Size`);
  if (land) parts.push(`${land} | Land Area`);
  if (garage) parts.push(`${garage} | Garage`);
  if (year) parts.push(`${year} | Year`);
  if (typeHint) parts.unshift(typeHint);
  return parts.join(' | ');
}

function extractOgImage(post) {
  const meta = post.property_meta || {};
  const yoast =
    metaFirst(meta, '_yoast_wpseo_opengraph-image') ||
    metaFirst(meta, '_yoast_wpseo_twitter-image');
  if (yoast) return yoast;
  const j = post.yoast_head_json;
  if (j && typeof j === 'object') {
    if (j.og_image && Array.isArray(j.og_image) && j.og_image[0]?.url) {
      return j.og_image[0].url;
    }
  }
  return '';
}

/**
 * Превращает WP post в черновик языковой карточки (без резолва галереи).
 */
function draftFromWpPost(post) {
  const meta = post.property_meta || {};
  const link = String(post.link || '').replace(/\/+$/, '') + '/';
  const lang = metaFirst(meta, '_ht_property_translation_lang') || langFromLink(link);
  const title = stripHtml(post.title?.rendered || post.slug || '');
  const description = stripHtml(post.content?.rendered || '').slice(0, 6000);
  const priceRaw = metaFirst(meta, 'fave_property_price');
  const currency = metaFirst(meta, 'fave_currency');
  const price =
    priceRaw && currency && !/€|eur|aed|\$/i.test(priceRaw) && currency !== 'EUR'
      ? `${priceRaw} ${currency}`
      : priceRaw;
  const listingId = normalizeListingId(
    metaFirst(meta, 'fave_property_id'),
    post.id,
    post.slug
  );
  const translationSource =
    metaFirst(meta, '_ht_property_translation_source') || String(post.id);
  const overview = buildOverview(meta);
  const imageIds = metaList(meta, 'fave_property_images')
    .map((x) => parseInt(x, 10))
    .filter((n) => Number.isFinite(n));
  const featured = parseInt(metaFirst(meta, '_thumbnail_id') || post.featured_media, 10);
  if (Number.isFinite(featured) && featured > 0 && !imageIds.includes(featured)) {
    imageIds.unshift(featured);
  }

  return {
    listingId,
    translationSource,
    wpPostId: post.id,
    lang: lang === 'xx' ? langFromLink(link) : lang,
    url: link,
    title,
    price: price || '',
    overview,
    description,
    bedrooms: metaFirst(meta, 'fave_property_bedrooms'),
    bathrooms: metaFirst(meta, 'fave_property_bathrooms'),
    areaSize: metaFirst(meta, 'fave_property_size'),
    areaUnit: metaFirst(meta, 'fave_property_size_prefix') || 'm²',
    landSize: metaFirst(meta, 'fave_property_land'),
    garage: metaFirst(meta, 'fave_property_garage'),
    year: metaFirst(meta, 'fave_property_year'),
    address:
      metaFirst(meta, 'fave_property_map_address') ||
      metaFirst(meta, 'fave_property_address'),
    currency: currency || '',
    ogImage: extractOgImage(post),
    imageIds,
  };
}

function groupKey(draft) {
  if (draft.listingId) return `id:${String(draft.listingId).toUpperCase()}`;
  if (draft.translationSource) return `src:${draft.translationSource}`;
  return `wp:${draft.wpPostId}`;
}

function mergeDraftsToItem(drafts) {
  if (!drafts?.length) return null;
  const preferred =
    drafts.find((d) => d.lang === 'ru') ||
    drafts.find((d) => d.lang === 'en') ||
    drafts.find((d) => d.lang === 'es') ||
    drafts[0];

  const urls = {};
  const titles = {};
  const descriptions = {};
  const overviews = {};
  const wpPostIds = {};
  let imageIds = [];

  for (const d of drafts) {
    if (d.lang && d.lang !== 'xx') {
      urls[d.lang] = d.url;
      titles[d.lang] = d.title;
      if (d.description) descriptions[d.lang] = d.description;
      if (d.overview) overviews[d.lang] = d.overview;
      wpPostIds[d.lang] = d.wpPostId;
    }
    if (d.imageIds?.length && d.imageIds.length > imageIds.length) {
      imageIds = d.imageIds;
    }
  }

  return {
    id: preferred.listingId || `WP${preferred.wpPostId}`,
    url: preferred.url,
    title: preferred.title,
    price: preferred.price,
    overview: preferred.overview,
    description: preferred.description,
    urls,
    titles,
    descriptions,
    overviews,
    bedrooms: preferred.bedrooms || '',
    bathrooms: preferred.bathrooms || '',
    areaSize: preferred.areaSize || '',
    areaUnit: preferred.areaUnit || 'm²',
    landSize: preferred.landSize || '',
    garage: preferred.garage || '',
    year: preferred.year || '',
    address: preferred.address || '',
    currency: preferred.currency || '',
    ogImage: preferred.ogImage || '',
    images: preferred.ogImage ? [preferred.ogImage] : [],
    imageIds: imageIds.slice(0, 40),
    wpPostIds,
    translationSource: preferred.translationSource || null,
    source: 'wp-api',
  };
}

async function wpGet(url, opts = {}) {
  const res = await axios.get(url, {
    timeout: opts.timeout || DEFAULT_TIMEOUT,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    validateStatus: (s) => s >= 200 && s < 400,
    ...opts.axios,
  });
  return res;
}

/**
 * По URL страницы объекта → WP post (через link header или поиск по slug).
 */
async function fetchWpPostByPropertyUrl(propertyUrl) {
  const cleaned = String(propertyUrl || '').replace(/[.,;:!?)]+$/, '');
  if (!/housetenerife\.eu/i.test(cleaned)) return null;

  // 1) HEAD/GET HTML → Link: <.../wp/v2/properties/ID>
  try {
    const head = await axios.get(cleaned, {
      timeout: DEFAULT_TIMEOUT,
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 400,
    });
    const linkHdr = String(head.headers?.link || '');
    const m = linkHdr.match(/\/wp-json\/wp\/v2\/properties\/(\d+)/i);
    if (m) {
      const res = await wpGet(`${API}/properties/${m[1]}`);
      return res.data;
    }
    const html = String(head.data || '');
    const postid = html.match(/\bpostid-(\d{2,8})\b/i);
    if (postid) {
      const res = await wpGet(`${API}/properties/${postid[1]}`);
      return res.data;
    }
  } catch (e) {
    console.warn('⚠️ WP post by URL HTML:', e.message);
  }

  // 2) slug search
  try {
    const slug = new URL(cleaned).pathname.replace(/\/+$/, '').split('/').pop();
    if (!slug) return null;
    const res = await wpGet(`${API}/properties`, {
      axios: { params: { slug, per_page: 5 } },
    });
    const list = Array.isArray(res.data) ? res.data : [];
    return list[0] || null;
  } catch (e) {
    console.warn('⚠️ WP post by slug:', e.message);
    return null;
  }
}

async function resolveMediaUrls(ids, { max = 12 } = {}) {
  const unique = [...new Set((ids || []).map((n) => parseInt(n, 10)).filter((n) => n > 0))];
  const need = unique.slice(0, max);
  if (!need.length) return [];

  const out = new Map();
  const chunkSize = 50;
  for (let i = 0; i < need.length; i += chunkSize) {
    const chunk = need.slice(i, i + chunkSize);
    try {
      const res = await wpGet(`${API}/media`, {
        axios: {
          params: {
            include: chunk.join(','),
            per_page: chunk.length,
            _fields: 'id,source_url',
          },
        },
      });
      for (const m of res.data || []) {
        if (m?.id && m?.source_url) out.set(m.id, m.source_url);
      }
    } catch (e) {
      console.warn('⚠️ media batch:', e.message);
    }
  }
  return need.map((id) => out.get(id)).filter(Boolean);
}

/**
 * Полная карточка по URL страницы объекта (для live-fetch).
 */
async function fetchCatalogItemFromWpUrl(propertyUrl, { resolveImages = true } = {}) {
  const post = await fetchWpPostByPropertyUrl(propertyUrl);
  if (!post) return null;

  const draft = draftFromWpPost(post);
  // Подтянуть переводы той же карточки (по translation source / listing id)
  let drafts = [draft];
  try {
    const q = draft.listingId
      ? { search: draft.listingId, per_page: 20 }
      : { search: String(draft.translationSource), per_page: 20 };
    const res = await wpGet(`${API}/properties`, { axios: { params: q } });
    const list = Array.isArray(res.data) ? res.data : [];
    const related = list
      .map(draftFromWpPost)
      .filter((d) => {
        if (draft.listingId && d.listingId === draft.listingId) return true;
        if (draft.translationSource && d.translationSource === draft.translationSource) {
          return true;
        }
        return d.wpPostId === draft.wpPostId;
      });
    if (related.length) drafts = related;
  } catch {
    /* keep single draft */
  }

  const item = mergeDraftsToItem(drafts);
  if (!item) return null;

  if (resolveImages) {
    const urls = await resolveMediaUrls(item.imageIds, { max: 12 });
    if (urls.length) {
      item.images = urls;
      item.ogImage = item.ogImage || urls[0];
    }
  }
  delete item.imageIds;
  item.liveFetchedAt = new Date().toISOString();
  return item;
}

/**
 * Обходит все properties в WP REST и собирает уникальные объекты.
 */
async function fetchAllWpProperties({
  perPage = 100,
  maxPages = 0,
  onProgress = null,
  resolveImages = true,
  imagesPerItem = 8,
} = {}) {
  const first = await wpGet(`${API}/properties`, {
    axios: { params: { per_page: perPage, page: 1 } },
  });
  const totalPages = parseInt(first.headers['x-wp-totalpages'] || '1', 10) || 1;
  const totalPosts = parseInt(first.headers['x-wp-total'] || '0', 10) || 0;
  const pagesToFetch = maxPages > 0 ? Math.min(totalPages, maxPages) : totalPages;

  const draftsByKey = new Map();
  const ingest = (post) => {
    const d = draftFromWpPost(post);
    const key = groupKey(d);
    if (!draftsByKey.has(key)) draftsByKey.set(key, []);
    draftsByKey.get(key).push(d);
  };

  for (const post of first.data || []) ingest(post);
  if (onProgress) onProgress({ page: 1, pagesToFetch, totalPosts, unique: draftsByKey.size });

  for (let page = 2; page <= pagesToFetch; page++) {
    const res = await wpGet(`${API}/properties`, {
      axios: { params: { per_page: perPage, page } },
    });
    for (const post of res.data || []) ingest(post);
    if (onProgress) onProgress({ page, pagesToFetch, totalPosts, unique: draftsByKey.size });
  }

  let items = [...draftsByKey.values()].map(mergeDraftsToItem).filter(Boolean);

  if (resolveImages) {
    const allIds = [];
    for (const item of items) {
      for (const id of (item.imageIds || []).slice(0, imagesPerItem)) allIds.push(id);
    }
    const uniqueIds = [...new Set(allIds)];
    const urlById = new Map();
    const chunkSize = 50;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      try {
        const res = await wpGet(`${API}/media`, {
          axios: {
            params: {
              include: chunk.join(','),
              per_page: chunk.length,
              _fields: 'id,source_url',
            },
          },
        });
        for (const m of res.data || []) {
          if (m?.id && m?.source_url) urlById.set(m.id, m.source_url);
        }
      } catch (e) {
        console.warn('⚠️ media sync batch:', e.message);
      }
      if (onProgress) {
        onProgress({
          phase: 'media',
          done: Math.min(i + chunkSize, uniqueIds.length),
          total: uniqueIds.length,
          unique: items.length,
        });
      }
    }

    items = items.map((item) => {
      const urls = (item.imageIds || [])
        .slice(0, imagesPerItem)
        .map((id) => urlById.get(id))
        .filter(Boolean);
      const next = { ...item };
      if (urls.length) {
        next.images = urls;
        next.ogImage = next.ogImage || urls[0];
      } else if (next.ogImage) {
        next.images = [next.ogImage];
      } else {
        next.images = [];
      }
      delete next.imageIds;
      return next;
    });
  } else {
    items = items.map((item) => {
      const next = { ...item };
      if (next.ogImage) next.images = [next.ogImage];
      else next.images = [];
      delete next.imageIds;
      return next;
    });
  }

  return {
    items,
    totalPosts,
    pagesFetched: pagesToFetch,
    count: items.length,
  };
}

module.exports = {
  fetchWpPostByPropertyUrl,
  fetchCatalogItemFromWpUrl,
  fetchAllWpProperties,
  draftFromWpPost,
  mergeDraftsToItem,
  resolveMediaUrls,
  normalizeListingId,
  stripHtml,
};

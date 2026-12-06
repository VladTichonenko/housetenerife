/**
 * Полный синк каталога объектов через WordPress REST API.
 * Быстрее и точнее HTML-скрапинга: цена, м², спальни, адрес, фото, URL по языкам.
 *
 *   npm run sync-db:wp
 *   SYNC_WP_MAX_PAGES=5 npm run sync-db:wp   # тест на первых страницах
 *   SYNC_WP_IMAGES=0 npm run sync-db:wp      # без резолва галереи
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { fetchAllWpProperties } = require('../property-wp-api');

const outPath = process.env.PROPERTIES_PATH
  ? path.resolve(process.env.PROPERTIES_PATH)
  : path.join(__dirname, '..', 'data', 'properties.json');

async function main() {
  const maxPages = parseInt(process.env.SYNC_WP_MAX_PAGES, 10) || 0;
  const resolveImages = process.env.SYNC_WP_IMAGES !== '0';
  const imagesPerItem = parseInt(process.env.SYNC_WP_IMAGES_PER_ITEM, 10) || 8;

  console.log('🔄 WP REST sync →', outPath);
  console.log(
    `   maxPages=${maxPages || 'all'}, images=${resolveImages ? imagesPerItem : 'off'}`
  );

  const started = Date.now();
  const result = await fetchAllWpProperties({
    perPage: 100,
    maxPages,
    resolveImages,
    imagesPerItem,
    onProgress: (p) => {
      if (p.phase === 'media') {
        if (p.done % 200 === 0 || p.done === p.total) {
          console.log(`   media ${p.done}/${p.total}`);
        }
        return;
      }
      if (p.page === 1 || p.page % 5 === 0 || p.page === p.pagesToFetch) {
        console.log(
          `   page ${p.page}/${p.pagesToFetch} posts≈${p.totalPosts} unique=${p.unique}`
        );
      }
    },
  });

  const payload = {
    syncedAt: new Date().toISOString(),
    source: 'wp-api',
    count: result.count,
    totalWpPosts: result.totalPosts,
    pagesFetched: result.pagesFetched,
    langs: ['ru', 'en', 'es', 'de', 'fr', 'pl', 'nl', 'cs', 'it', 'pt'],
    items: result.items,
  };

  const dir = path.dirname(outPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');

  const sec = ((Date.now() - started) / 1000).toFixed(1);
  const withImg = result.items.filter((i) => (i.images || []).length > 0).length;
  const sample = result.items.find((i) => /mercedes|binghatti/i.test(JSON.stringify(i)));
  console.log(`✅ Saved ${result.count} unique objects (${withImg} with images) in ${sec}s`);
  if (sample) {
    console.log(
      `   sample: ${sample.id} | ${sample.title?.slice(0, 60)} | ${sample.price} | urls=${Object.keys(sample.urls || {}).join(',')}`
    );
  }
}

main().catch((e) => {
  console.error('❌ sync-properties-wp:', e.message);
  process.exit(1);
});

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

const PAGE_SIZE = 12;

function formatSyncedAt(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU');
  } catch {
    return iso;
  }
}

function formatPrice(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[€$£]|eur|euro/i.test(s) && /\d/.test(s)) return s;
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return s;
  const n = parseInt(digits, 10);
  if (!Number.isFinite(n) || n <= 0) return s;
  return `€${n.toLocaleString('ru-RU')}`;
}

function PropertyDetail({ item }) {
  if (!item) return null;
  const urls = item.urls && typeof item.urls === 'object' ? Object.entries(item.urls) : [];
  return (
    <div className="kb-property-detail">
      {item.ogImage && (
        <img src={item.ogImage} alt="" className="kb-property-detail__img" loading="lazy" />
      )}
      <div className="kb-property-detail__body">
        <h4 className="kb-property-detail__title">{item.title}</h4>
        <p className="kb-property-detail__meta">
          <span className="kb-property-detail__id">{item.id || '—'}</span>
          {item.price && <strong>{formatPrice(item.price)}</strong>}
        </p>
        <dl className="kb-property-detail__facts">
          {item.bedrooms && (
            <>
              <dt>Спальни</dt>
              <dd>{item.bedrooms}</dd>
            </>
          )}
          {item.bathrooms && (
            <>
              <dt>Ванные</dt>
              <dd>{item.bathrooms}</dd>
            </>
          )}
          {(item.areaSize || /\d+\s*m/i.test(item.description || '')) && (
            <>
              <dt>Площадь</dt>
              <dd>
                {item.areaSize
                  ? `${item.areaSize} ${item.areaUnit || 'm²'}`
                  : (String(item.description || '').match(/(\d+(?:[.,]\d+)?)\s*(?:m²|m2|м²|м2)/i) || [])[0] ||
                    '—'}
              </dd>
            </>
          )}
          {item.address && (
            <>
              <dt>Адрес</dt>
              <dd>{item.address}</dd>
            </>
          )}
          {item.imageCount > 0 && (
            <>
              <dt>Фото</dt>
              <dd>{item.imageCount}</dd>
            </>
          )}
        </dl>
        {item.description && <p className="kb-property-detail__desc">{item.description}</p>}
        <p className="kb-property-detail__key">
          <span className="kb-label">Ключ для бота (URL)</span>
          <a href={item.url} target="_blank" rel="noopener noreferrer">
            {item.url}
          </a>
        </p>
        {urls.length > 1 && (
          <ul className="kb-property-detail__langs">
            {urls.map(([lang, url]) =>
              url ? (
                <li key={lang}>
                  <span>{lang}</span>{' '}
                  <a href={url} target="_blank" rel="noopener noreferrer">
                    {url}
                  </a>
                </li>
              ) : null
            )}
          </ul>
        )}
      </div>
    </div>
  );
}

export default function KnowledgePropertiesTab() {
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState(null);
  const [meta, setMeta] = useState({
    total: 0,
    page: 1,
    totalPages: 1,
    syncedAt: null,
    countInDb: 0,
  });
  const [query, setQuery] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [error, setError] = useState('');
  const debounceRef = useRef(null);

  const fetchPage = useCallback(async (page, q) => {
    setLoading(true);
    setError('');
    try {
      const data = await api.getProperties({ page, limit: PAGE_SIZE, q });
      setItems(data.items || []);
      setMeta({
        total: data.total ?? 0,
        page: data.page ?? 1,
        totalPages: data.totalPages ?? 1,
        syncedAt: data.syncedAt,
        countInDb: data.countInDb ?? data.total ?? 0,
        source: data.source,
      });
      setSelected((prev) => {
        if (!prev) return data.items?.[0] || null;
        const still = (data.items || []).find((x) => x.id === prev.id || x.url === prev.url);
        return still || data.items?.[0] || null;
      });
    } catch (err) {
      setError(err.message || 'Не удалось загрузить объекты');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchPage(1, query);
  }, [query, fetchPage]);

  const onSearchChange = (value) => {
    setSearchInput(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setQuery(value.trim()), 350);
  };

  return (
    <div className="card">
      <h3 className="card__title">Объекты</h3>
      <p className="card__desc" style={{ marginBottom: 12 }}>
        Карточки с сайта — общий каталог для WhatsApp и чата на сайте. Когда клиент пишет
        «интересует объект [название] https://housetenerife.eu/…/property/…», бот берёт эту ссылку
        как ключ и отвечает по данным карточки (цена, описание, площадь, фото), не выдумывая.
      </p>
      <p className="card__desc" style={{ marginBottom: 16 }}>
        В каталоге: <strong>{meta.countInDb}</strong> объектов · синхронизация:{' '}
        {formatSyncedAt(meta.syncedAt)}
        {meta.source ? ` · источник: ${meta.source}` : ''}
      </p>

      <div className="catalog-search" style={{ marginBottom: 16 }}>
        <input
          type="search"
          className="input catalog-search__input"
          placeholder="Поиск по URL, названию, ID, району…"
          value={searchInput}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {searchInput && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              setSearchInput('');
              setQuery('');
            }}
          >
            Сбросить
          </button>
        )}
      </div>

      {error && <p className="form-error">{error}</p>}

      {loading && !items.length ? (
        <p className="kb-empty">Загрузка объектов…</p>
      ) : !error && items.length === 0 ? (
        <p className="kb-empty">Ничего не найдено. Запустите синк каталога: npm run sync-db:wp</p>
      ) : (
        <div className="kb-properties-layout">
          <ul className="kb-properties-list">
            {items.map((item) => {
              const active = selected && (selected.id === item.id || selected.url === item.url);
              return (
                <li key={item.url || item.id}>
                  <button
                    type="button"
                    className={`kb-properties-list__item${active ? ' is-active' : ''}`}
                    onClick={() => setSelected(item)}
                  >
                    <span className="kb-properties-list__title">{item.title}</span>
                    <span className="kb-properties-list__price">{formatPrice(item.price) || '—'}</span>
                    <span className="kb-properties-list__id">{item.id}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <PropertyDetail item={selected} />
        </div>
      )}

      {meta.totalPages > 1 && (
        <div className="catalog-pager" style={{ marginTop: 16 }}>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={meta.page <= 1}
            onClick={() => fetchPage(meta.page - 1, query)}
          >
            Назад
          </button>
          <span>
            {meta.page} / {meta.totalPages}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={meta.page >= meta.totalPages}
            onClick={() => fetchPage(meta.page + 1, query)}
          >
            Вперёд
          </button>
        </div>
      )}
    </div>
  );
}

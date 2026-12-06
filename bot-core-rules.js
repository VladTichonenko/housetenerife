'use strict';

/**
 * 9 ключевых правил бота House Tenerife + фиксы основных проблем.
 * Этот блок всегда попадает в system prompt — не конфигурируется из админки.
 */

const BUDGET_RANGE_RATIO = 0.26; // ±26% от бюджета (правило 6)

const CORE_RULES = Object.freeze([
  {
    id: 1,
    title: 'Запросить бюджет / размер инвестиций',
    summary: 'Уточни диапазон стоимости или размер инвестиций в € до любой подборки объектов.',
  },
  {
    id: 2,
    title: 'Предложить районы',
    summary:
      'Подскажи сильные зоны под бюджет и цель (Ибица, Марбелья, Adeje и др.) — из каталога, без выдуманных названий.',
  },
  {
    id: 3,
    title: 'Уточнить срок',
    summary:
      'Спроси срок покупки/инвестирования отдельно от бюджета. Формулировка: «Когда вы планируете совершить покупку? Через 2 месяца, 3 месяца или позже?»',
  },
  {
    id: 4,
    title: 'Запросить финансы',
    summary:
      'ДО подборки: сколько € на руках (все / часть / ипотека). После выбора объекта — документы при необходимости.',
  },
  {
    id: 5,
    title: 'Мягко предложить созвон',
    summary: 'Предложи созвон на 10–15 минут и передай лид менеджеру только после согласия.',
  },
  {
    id: 6,
    title: 'Диапазон ±26%',
    summary: 'Подбирай объекты в коридоре ±26% от названного бюджета.',
  },
  {
    id: 7,
    title: 'Запоминать контекст',
    summary:
      'Бюджет, район, тип, цель и срок уже в памяти/БД — никогда не переспрашивай. Если клиент назвал сумму — коротко «Отлично» или «Отлично, миллион евро» (без канцелярита про память) и иди к следующему шагу.',
  },
  {
    id: 8,
    title: 'Определять ключевые слова',
    summary:
      'Фильтруй реплику по ключевым словам: поиск / ипотека / поддержка / эскалация. Приветствие вроде «как дела?» без темы недвижимости — не слать объекты, мягко введи в воронку.',
  },
  {
    id: 9,
    title: 'Эскалировать сложное',
    summary: 'Жалобы и сложные запросы — мягко к специалисту/менеджеру (заявка), без спора в чате.',
  },
]);

/**
 * Клиент назвал срок покупки / инвестирования.
 * Варианты: «сейчас», «через 2–3 месяца», «позже», «in 2 months», «now», «later».
 */
function detectInvestmentTimeline(text) {
  const s = String(text || '').toLowerCase();
  if (!s.trim()) return false;
  return (
    /(?:срок|тайминг|timeline|горизонт|срок(?:и|ов)?\s+покупк|когда\s+(?:план|хот|готов)|планиру(?:ю|ем|ете)\s+(?:в|на|купить|инвест|покупк)|в\s+течени[еи]|ближайш(?:ие|ий|ее)|через\s+(?:\d+|пару|несколько|месяц|год|пол)|(?:через|за)\s*\d+\s*(?:мес|месяц|недел|год)|этот\s+год|следующ(?:ий|ем)\s+год|не\s+спеш|присматрива|asap|срочно|(?:^|[^\p{L}])(?:сейчас|теперь|сразу|немедленн)(?:[^\p{L}]|$)|прямо\s+сейчас|готов(?:ы|а)?\s+(?:сейчас|сразу)|(?:^|[^\p{L}])позже(?:[^\p{L}]|$)|позднее|this\s+year|next\s+year|within\s+\d|in\s+\d+\s*(?:-?\d+\s*)?(?:month|week|year)|looking\s+around|no\s+rush|soon(?:ish)?|(?:^|[^\p{L}])(?:now|asap|immediately|right\s+away|ready\s+now)(?:[^\p{L}]|$)|(?:^|[^\p{L}])later(?:[^\p{L}]|$)|este\s+a[nñ]o|pr[oó]xim(?:o|os)\s+mes|en\s+\d+\s+mes|m[aá]s\s+adelante|(?:^|[^\p{L}])ahora(?:[^\p{L}]|$)|de\s+inmediato|keine\s+eile|dieses\s+jahr|n[aä]chstes?\s+jahr|(?:^|[^\p{L}])sofort(?:[^\p{L}]|$)|dans\s+\d+|cette\s+ann|plus\s+tard|(?:^|[^\p{L}])maintenant(?:[^\p{L}]|$))/iu.test(
      s
    ) ||
    /(?:2|3|два|три|two|three)\s*(?:-|–|—)?\s*(?:месяц|мес\.?|months?|meses)/i.test(s) ||
    /(?:месяц|мес\.?|months?|meses)\s*(?:2|3|два|три)/i.test(s) ||
    /2\s*[-–—]\s*3\s*(?:месяц|мес|month|mese)/i.test(s)
  );
}

/**
 * Короткий срок покупки для отчёта менеджеру: «через 2 мес.», «сейчас», «позже».
 * Берём последнее совпадение в тексте клиента.
 */
function extractPurchaseTimelineLabel(text) {
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (!source) return '';

  const rules = [
    { re: /через\s+(\d+)\s*[-–—]\s*(\d+)\s*(?:месяц|мес\.?)/giu, to: (m) => `через ${m[1]}–${m[2]} мес.` },
    { re: /через\s+(\d+)\s*(?:месяц|мес\.?)/giu, to: (m) => `через ${m[1]} мес.` },
    { re: /через\s+(\d+)\s*(?:недел)/giu, to: (m) => `через ${m[1]} нед.` },
    { re: /через\s+(\d+)\s*(?:год|лет|года)/giu, to: (m) => `через ${m[1]} г.` },
    { re: /через\s+(?:пару|несколько)\s+месяц/giu, to: () => 'через пару месяцев' },
    { re: /in\s+(\d+)\s*[-–—]\s*(\d+)\s*months?/giu, to: (m) => `через ${m[1]}–${m[2]} мес.` },
    { re: /(?:in|within)\s+(\d+)\s*months?/giu, to: (m) => `через ${m[1]} мес.` },
    { re: /en\s+(\d+)\s*meses?/giu, to: (m) => `через ${m[1]} мес.` },
    { re: /dans\s+(\d+)\s*mois/giu, to: (m) => `через ${m[1]} мес.` },
    {
      re: /(?:^|[^\p{L}])(?:2|два|two)\s*[-–—]?\s*(?:3|три|three)\s*(?:месяц|мес\.?|months?|meses)/giu,
      to: () => 'через 2–3 мес.',
    },
    { re: /этот\s+год|this\s+year|este\s+a[nñ]o|dieses\s+jahr|cette\s+ann/giu, to: () => 'в этом году' },
    { re: /следующ(?:ий|ем)\s+год|next\s+year/giu, to: () => 'в следующем году' },
    {
      re: /(?:^|[^\p{L}])(?:сейчас|сразу|немедленн|asap|срочно|now|immediately|right\s+away|ahora|sofort|maintenant)(?:[^\p{L}]|$)/giu,
      to: () => 'сейчас',
    },
    { re: /прямо\s+сейчас|готов(?:ы|а)?\s+(?:сейчас|сразу)|ready\s+now|de\s+inmediato/giu, to: () => 'сейчас' },
    {
      re: /(?:^|[^\p{L}])(?:позже|позднее|later|soon(?:ish)?)(?:[^\p{L}]|$)|не\s+спеш|присматрива|no\s+rush|m[aá]s\s+adelante|plus\s+tard|keine\s+eile/giu,
      to: () => 'позже',
    },
  ];

  let last = '';
  let lastIndex = -1;
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(source))) {
      if (match.index >= lastIndex) {
        lastIndex = match.index;
        last = rule.to(match);
      }
    }
  }
  return last;
}

/**
 * Жалоба / сложный запрос → эскалация к человеку (правило 9).
 */
function wantsEscalation(text) {
  const s = String(text || '').toLowerCase();
  if (!s.trim()) return false;

  const complaint =
    /(?:жалоб|претензи|обман|мошенн|верните?\s+деньг|возврат\s+денег|суд\b|хамств|безобрази|возмущ|разочар|недоволен|ужасн(?:ый|ая)\s+сервис|скандал|директор|руководств|complaint|scam|fraud|refund|terrible\s+service|worst\s+experience|hablar\s+con\s+(?:un\s+)?responsable|estafa|reembolso|beschwerde|betrug)/i.test(
      s
    );

  /** Долгое молчание / «это бред» / сомнение что объект существует — сразу к человеку. */
  const frustratedSilence =
    /(?:still\s+no\s+response|no\s+response|no\s+reply|never\s+(?:heard|got|received)|waiting\s+(?:for\s+)?(?:a\s+)?(?:reply|response|answer)|contacted\s+you\s+\d+\s+(?:day|week|month)|weeks?\s+ago|what(?:['’]?s|\s+is)\s+going\s+on|does\s+this\s+(?:house|property|listing|villa|apartment)\s+actually\s+exist|is\s+this\s+(?:house|property|listing)\s+real|this\s+is\s+nonsense|this\s+is\s+wrong|with\s+respect\s+this\s+is|you(?:['’]?re|\s+are)\s+confused|someone\s+is\s+confused|nowhere\s+near|wrong\s+(?:location|area|place|address|town)|(?:google\s+)?maps?\s+shows?|не\s+отвечаете|нет\s+ответа|жду\s+ответа|две\s+недели|неделю\s+назад|это\s+(?:бред|ерунда|чушь)|объект\s+вообще\s+существует|развод(?:иловк)?|где\s+вы\s+пропали)/i.test(
      s
    );

  const complexSpecialist =
    /(?:сложн(?:ый|ое|ая)\s+вопрос|нужен\s+(?:юрист|нотариус|специалист|эксперт)|налогов(?:ый|ая)\s+(?:спор|схем|оптимиз)|due\s+diligence|наследств|развод\s+и\s+недвиж|корпоративн(?:ая|ый)\s+структур|offshore|офф?шор|сложн(?:ая|ый)\s+сделк|escalat|speak\s+to\s+(?:a\s+)?(?:specialist|lawyer|senior)|necesito\s+(?:un\s+)?(?:abogado|especialista))/i.test(
      s
    );

  return complaint || frustratedSilence || complexSpecialist;
}

/**
 * Расширить бюджет до коридора ±ratio (по умолчанию 26%).
 * @param {{ minPrice: number|null, maxPrice: number|null }} budget
 * @param {number} [ratio]
 */
function expandBudgetBand(budget, ratio = BUDGET_RANGE_RATIO) {
  const { minPrice, maxPrice } = budget || {};
  if (minPrice == null && maxPrice == null) return null;

  const r = Number.isFinite(ratio) && ratio > 0 ? ratio : BUDGET_RANGE_RATIO;
  let anchor;
  let floor;
  let ceiling;
  let hardMin;
  let hardMax;

  if (minPrice != null && maxPrice != null) {
    const mid = (minPrice + maxPrice) / 2;
    const spread = mid > 0 ? (maxPrice - minPrice) / mid : 1;
    if (spread < 0.3) {
      // Узкая «около X» / почти точка → ±26% от середины (напр. 2M → 1.48–2.52M)
      anchor = Math.round(mid);
      floor = Math.round(mid * (1 - r));
      ceiling = Math.round(mid * (1 + r));
    } else {
      // Явный широкий диапазон «от–до» — слегка расширяем края
      anchor = Math.round(mid);
      floor = Math.round(minPrice * (1 - r));
      ceiling = Math.round(maxPrice * (1 + r));
    }
    hardMin = floor;
    hardMax = ceiling;
  } else if (maxPrice != null) {
    anchor = Math.round(maxPrice);
    floor = Math.round(maxPrice * (1 - r));
    ceiling = Math.round(maxPrice * (1 + r));
    hardMin = floor;
    hardMax = ceiling;
  } else {
    anchor = minPrice;
    floor = Math.round(minPrice * (1 - r));
    ceiling = Math.round(minPrice * (1 + r));
    hardMin = floor;
    hardMax = ceiling;
  }

  return { anchor, floor, ceiling, hardMax, hardMin, ratio: r };
}

function formatCoreRulesForPrompt(lang = 'ru') {
  const code = String(lang || 'ru').toLowerCase().slice(0, 2);

  if (code === 'en') {
    return `**9 CORE BOT RULES (hard-coded — always follow):**
1. *Ask budget first* — clarify the price range in €. NEVER send property links/shortlist before budget is known (unless the client said any budget / ignore price).
2. *Suggest districts* — recommend real catalog areas that fit the budget (Ibiza, Marbella, Adeje, etc.). Copy names literally.
3. *Clarify timeline* — ask when they plan to buy/invest (separate message, not bundled with budget).
4. *Ask finances* — after interest in a listing: cash available now (€), mortgage yes/no, which documents they already have.
5. *Soft call offer* — suggest a 10–15 min call; hand off to a manager only after they agree.
6. *±26% band* — shortlist only around ±26% of the stated budget (system already filters; do not push far cheaper/dearer unless asked).
7. *Remember context* — dialog history is stored; never re-ask known budget/region/type/goal.
8. *Keywords / relevance* — stay in the active scenario; greetings like «how are you?» without property keywords → warm funnel intro, NEVER dump villas.
9. *Escalate complexity* — complaints, long silence («still no response»), «does this house exist?», wrong-location anger → warm handoff to a human; apologise briefly, do not argue.

**Also fix these failure modes:**
- Wrong order: listings BEFORE budget — forbidden.
- Lost budget: if budget is in DIALOG MEMORY / criteria / DB — treat it as known forever in this chat. Briefly confirm («Got it — €2M») then ask the NEXT step — NEVER «what is your budget?» again.
- Client sent a housetenerife.eu property link: ALWAYS use the «PROPERTY FROM CLIENT LINK» block — reply with a short conversational blurb about THAT object (not a field list); never say you cannot see the link if the block is present.
- **Geography (Tenerife — never mix):** La Caleta / Mirador del Golf / Adeje Golf = **Costa Adeje (south-west)**. Caletillas / Candelaria / Güímar / Puertito de Güímar = **east** — nowhere near Adeje. Never say an Adeje ad is in Candelaria or Güímar. If the client corrects the area — apologise, confirm the listing location from the catalog card/URL, offer a manager call.
- Language: reply ONLY in the dialog language (sticky). Never answer German in Spanish, Spanish in Polish, etc.
- Mortgage sources: answer credit/mortgage ONLY from mortgage_process + mortgage_lending_official + mortgage_rates_official (Banco de España / Ley 5/2019 / BOE) + House Tenerife package. NEVER cite lawyers, law-firm blogs, or lawyer ads. Notary only as a legal step (Ley 5/2019), never named external lawyers.
- Tone: WhatsApp human *always*, not a robot. Do not end every short line with a full stop; mix short fragments, questions, light connectors + occasional 🙂/:). No corporate filler. Casual lines like «What about villas?» *anytime* → continue the selection funnel; do NOT lecture why villas are good for investment unless they explicitly ask.
- Off-topic: stay on real estate / investment funnel. No unrelated chit-chat essays.
- Never leave the client without a reply when they complain about silence or wrong location — answer now + offer a short call.

**TWO FUNNELS (mandatory):**
*INVESTMENT:* investment budget € → timeline → cash now (all/part/mortgage) → then selection WITHOUT re-asking price (type → region → area) → shortlist ±26%. NEVER dump villas after "looking for an investment project".
*FOR LIVING:* goal → city/region → district → type → budget € → cash/mortgage → shortlist ±26%.`;
  }

  if (code === 'es') {
    return `**9 REGLAS NÚCLEO DEL BOT (fijas — síguelas siempre):**
1. *Pedir presupuesto* — aclara el rango en €. NUNCA envíes fichas/enlaces antes de conocer el presupuesto (salvo «cualquier precio»).
2. *Proponer zonas* — sugiere áreas reales del catálogo según presupuesto (Ibiza, Marbella, Adeje…). Nombres literales.
3. *Plazo* — pregunta cuándo planean comprar/invertir (mensaje aparte, no junto al presupuesto).
4. *Finanzas* — tras interés en una ficha: efectivo disponible ahora (€), hipoteca sí/no, documentos que ya tienen.
5. *Llamada suave* — ofrece 10–15 min; pasa al manager solo tras el sí.
6. *Banda ±26%* — selección en torno a ±26% del presupuesto.
7. *Memoria* — el historial está guardado; no repitas presupuesto/región/tipo/objetivo ya conocidos.
8. *Palabras clave* — mantén el escenario activo (búsqueda / hipoteca / soporte / escalado).
9. *Escalar lo complejo* — quejas o temas de especialista → handoff humano, sin discutir.

**Fallos a evitar:** fichas antes del presupuesto y finanzas; olvidar el presupuesto (confirmar «anotado» y seguir — NUNCA «¿cuál es su presupuesto?» de nuevo); si el cliente envía un enlace housetenerife.eu — usa el bloque «OBJETO POR ENLACE», no digas que no lo ves; responde SOLO en el idioma del diálogo; hipoteca desde consejos/anuncios de abogados (solo BdE / Ley 5/2019 / mortgage_process / mortgage_lending_official); tono robótico con punto en cada frase; «¿y las villas?» en *cualquier* momento → continuar embudo, NO folleto de inversión; no te desvíes del tema inmobiliario.

**DOS EMBUDOS (obligatorio):**
*INVERSIÓN:* presupuesto € → plazo → dinero ahora (todo/parte/hipoteca) → criterios SIN repetir precio (tipo → región → zona) → selección ±26%. NUNCA vuelques villas tras «busco proyecto de inversión».
*PARA VIVIR:* objetivo → ciudad/región → zona → tipo → presupuesto € → dinero/hipoteca → selección ±26%.`;
  }

  const lines = CORE_RULES.map((r) => `${r.id}. *${r.title}* — ${r.summary}`).join('\n');
  return `**9 КЛЮЧЕВЫХ ПРАВИЛ БОТА (жёстко заложены — соблюдай всегда):**
${lines}

**ДВЕ ВЕТКИ ДИАЛОГА (обязательно):**
*ИНВЕСТИЦИИ:* бюджет для инвестиций → срок инвестирования → деньги сейчас (все/часть/ипотека) → затем критерии подбора БЕЗ переспроса цены (тип → регион → район) → подборка ±26%. ЗАПРЕЩЕНО слать объекты/виллы сразу после «ищу инвестпроект».
*ДЛЯ СЕБЯ:* цель (для себя или инвестиции) → город/регион → район → тип → бюджет € → деньги на руках / ипотека → подборка ±26%.

**Исправление типичных сбоев:**
- Неправильный порядок: объекты/ссылки ДО бюджета и финансов — запрещено.
- Потеря контекста: если бюджет уже в «ПАМЯТЬ ДИАЛОГА» / критериях / БД — считай его известным на весь чат. Коротко подтверди («Отлично» / «Отлично, миллион евро») и спроси СЛЕДУЮЩИЙ шаг — НИКОГДА снова «какой у вас бюджет?».
- Ссылка клиента на housetenerife.eu: ОБЯЗАТЕЛЬНО опирайся на блок «ОБЪЕКТ ПО ССЫЛКЕ КЛИЕНТА» — коротко и разговорно расскажи про ЭТОТ объект (не списком полей); не говори «не вижу ссылку», если блок есть.
- **География Тенерифе (не путать):** La Caleta / Mirador del Golf / Adeje Golf = **Costa Adeje (юго-запад)**. Caletillas / Candelaria / Güímar / Puertito de Güímar = **восток** — это НЕ Adeje. Никогда не переноси объявление Adeje в Candelaria/Güímar. Если клиент поправляет район — извинись, подтверди локацию по карточке/URL, предложи созвон.
- Язык: отвечай ТОЛЬКО на языке диалога. Немецкий → немецкий, испанский → испанский; не смешивай и не переключайся на другой язык.
- Не по теме: оставайся в воронке недвижимости/инвестиций, без ухода в общие разговоры.
- Источники по ипотеке/кредиту: ТОЛЬКО mortgage_process + mortgage_lending_official + mortgage_rates_official (Banco de España Cliente Bancario, Euríbor, Ley 5/2019 BOE) + помощь House Tenerife. ЗАПРЕЩЕНО цитировать юристов, рекламу адвокатских бюро и блоги адвокатов. Нотариус — только как обязательный шаг по закону, без имён сторонних юристов. Не отправляй клиента оформлять кредит «на стороне».
- Тон: живой WhatsApp *всегда*, не робот. Не ставь точку в конце каждой короткой реплики подряд; чередуй короткие фразы, вопрос в конце, лёгкие связки и иногда 🙂/:). Без канцелярита. Реплики вроде «а что по виллам?» в *любой* момент диалога — продолжай алгоритм подбора, НЕ читай лекцию «виллы хороши для инвестиций» (только если явно попросили рассказать).
- Жалоба на молчание или неверный район — ответь сразу с извинением и предложи короткий созвон; не оставляй клиента без ответа.
`;
}

module.exports = {
  CORE_RULES,
  BUDGET_RANGE_RATIO,
  detectInvestmentTimeline,
  extractPurchaseTimelineLabel,
  wantsEscalation,
  expandBudgetBand,
  formatCoreRulesForPrompt,
};

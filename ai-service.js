const { chatCompletions, AI_MODEL, AI_API_KEY, resolveGptModel } = require('./ai-client');
const { searchForContext, getCatalogSiteUrl, getLocalizedItem } = require('./property-catalog');
const { webSearchSnippets, shouldAugmentWithWeb } = require('./web-search');
const { getBotConfig } = require('./bot-config');
const { getKnowledgeBaseForPrompt } = require('./knowledge-base');
const { getFileDocKnowledgeForPrompt } = require('./file-doc-knowledge');
const { getSalesPlaybookBlock } = require('./sales-playbook');
const {
  normalizeSalesLang,
  formatLocalizedDialogPath,
  buildSystemPromptBlocks,
  getCatalogHints,
  pickLocalizedPrompts,
  buildReplyLanguageRule
} = require('./sales-localization');
const {
  analyzeConversation,
  buildCatalogSearchQuery,
  extractBudgetRange,
  derivePriceTarget,
  formatBudgetLabel
} = require('./dialog-context');
const { maybeAddWarmSmiley, getWarmTonePromptBlock, softenRoboticPunctuation } = require('./reply-warmth');
const { formatHumanToneExamples, formatGlobalHumanChatRules } = require('./conversational-flow');
const {
  repairPropertyUrlsInText,
  hasValidCatalogPropertyLinks,
  hasInventedHtLinks,
  hasDuplicatePropertyUrls,
  hasMismatchedPropertyTypeUrls,
  hasMismatchedListingPrices,
  hasMismatchedListingLabels,
  collectRecentPropertyUrls,
  findItemByUrl,
  getShareUrl,
  stripNonCatalogUrls
} = require('./property-share');
const { itemMatchesPropertyTypes, typeFamilyFor } = require('./property-types');
const { isListingAvailable } = require('./property-status');
const {
  fixPhoneticTransliterations,
  replyMismatchesLanguage,
  languageRewriteInstruction,
  stripUnexpectedScripts
} = require('./reply-language');
const {
  mirrorUserEmojiInReply,
  isEmojiOnlyMessage,
  pickUserEmoji,
  limitEmojis
} = require('./emoji-react');
const {
  getUserProfile,
  updateUserProfileFromConversation,
  formatUserProfileForPrompt,
} = require('./user-profile');
const { evaluateIntentGate, formatIntentGateForPrompt } = require('./intent-gate');
const {
  prepareAndSaveTopicContext,
  recordTopicAssistantReply,
  formatTopicSummaryForPrompt,
} = require('./topic-memory');
const { formatCoreRulesForPrompt } = require('./bot-core-rules');
const {
  formatMortgageLiveBlock,
  getMortgageOpeningInstruction,
} = require('./bank-mortgage-data');

function truncateKnowledge(knowledge, maxChars) {
  const raw = JSON.stringify(knowledge, null, 2);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n…(truncated)`;
}

function localizeKnowledgeBase(kb, salesLang) {
  if (!kb || salesLang === 'ru') return kb;
  const next = { ...kb };
  if (salesLang === 'en' && kb.mortgage_process_en) {
    next.mortgage_process = kb.mortgage_process_en;
  }
  if (salesLang === 'es' && kb.mortgage_process_es) {
    next.mortgage_process = kb.mortgage_process_es;
  }
  return next;
}

async function buildPromptParts(
  conversationHistory,
  userLanguage,
  tier = 'full',
  runtimeContext = {}
) {
  const salesLang = normalizeSalesLang(userLanguage);
  const limitedHistory =
    tier === 'minimal' ? conversationHistory.slice(-8) : conversationHistory.slice(-16);
  const analysisHistory = Array.isArray(runtimeContext.analysisHistory)
    ? runtimeContext.analysisHistory
    : limitedHistory;
  const lastUserMessage = limitedHistory.filter((msg) => msg.sender === 'user').pop();
  const userQuery = lastUserMessage ? lastUserMessage.text : '';
  const fullHistoryForLinks = Array.isArray(runtimeContext.analysisHistory)
    ? runtimeContext.analysisHistory
    : Array.isArray(conversationHistory)
      ? conversationHistory
      : limitedHistory;

  const dialog = analyzeConversation(analysisHistory, userLanguage, {
    chatId: runtimeContext.chatId,
  });
  const catalogQuery = buildCatalogSearchQuery(analysisHistory) || userQuery;
  const budget = dialog.ignoreBudget
    ? { minPrice: null, maxPrice: null }
    : dialog.budget || extractBudgetRange(dialog.allUserText);
  const priceTarget = dialog.ignoreBudget ? null : derivePriceTarget(budget);
  const showingListings =
    !dialog.hasPropertyInterest &&
    !dialog.wantsPhotos &&
    (dialog.stage === 'SHOW_LISTINGS' ||
      (dialog.stage === 'REFINE' &&
        (dialog.hasBudget || dialog.ignoreBudget) &&
        Boolean(dialog.readyForListings || dialog.wantsListings || dialog.wantsMoreLikeThese)));

  const {
    extractPropertyItemsFromText,
    formatLinkedPropertiesForPrompt,
    getLinkedPropertyStageInstruction,
    userMessageHasPropertyLink,
    resolveMentionedPropertyItems,
    userStartsFreshSearch,
    userAsksForOtherListings,
    getWebchatPagePropertyInstruction,
    refersToCurrentProperty,
    clientTalksAboutLinkedProperty,
    userMessageHasExternalListingLink,
  } = require('./property-interest');
  const freshSearch =
    userStartsFreshSearch(userQuery) || userAsksForOtherListings(userQuery);
  const pageFocus = Boolean(runtimeContext.pagePropertyUrl) && !freshSearch;
  if (freshSearch && runtimeContext.chatId) {
    try {
      const { clearChatPropertyInterest } = require('./property-interest');
      clearChatPropertyInterest(runtimeContext.chatId);
    } catch {
      /* ignore */
    }
  }
  let linkedItems = extractPropertyItemsFromText(userQuery);
  if (!linkedItems.length && runtimeContext.pagePropertyUrl && !freshSearch) {
    linkedItems = extractPropertyItemsFromText(runtimeContext.pagePropertyUrl);
    if (!linkedItems.length) {
      try {
        const { resolvePropertyItemsFromText } = require('./property-live-fetch');
        linkedItems = await resolvePropertyItemsFromText(runtimeContext.pagePropertyUrl);
      } catch (e) {
        console.warn('⚠️ pagePropertyUrl live-fetch:', e.message);
      }
    }
  }
  if (!linkedItems.length && !freshSearch) {
    linkedItems = resolveMentionedPropertyItems(userQuery, fullHistoryForLinks, {
      chatId: runtimeContext.chatId,
      forceLast: Boolean(runtimeContext.pagePropertyUrl),
    });
  }
  const externalPortal = userMessageHasExternalListingLink(userQuery);
  if (!linkedItems.length && userMessageHasPropertyLink(userQuery)) {
    try {
      const { resolvePropertyItemsFromText } = require('./property-live-fetch');
      linkedItems = await resolvePropertyItemsFromText(userQuery);
      if (linkedItems.length) {
        console.log(
          `🔗 Объект по ссылке подгружен live: ${linkedItems.map((x) => x.id).join(', ')}`
        );
      }
    } catch (e) {
      console.warn('⚠️ resolvePropertyItemsFromText:', e.message);
    }
  }
  // Webchat: не теряем объект страницы, пока клиент явно не ушёл в подбор
  if (runtimeContext.pagePropertyUrl && !linkedItems.length && !freshSearch) {
    linkedItems = extractPropertyItemsFromText(runtimeContext.pagePropertyUrl);
  }
  // Страница объекта на сайте: если карточки нет в локальном каталоге — синтетическая,
  // чтобы бот не ушёл в подборку «3–5 вариантов».
  if (pageFocus && !linkedItems.length && runtimeContext.pagePropertyUrl) {
    linkedItems = [
      {
        id: 'WEBCHAT_PAGE',
        title: String(runtimeContext.pagePropertyTitle || '').trim() || 'Property',
        price: '',
        url: runtimeContext.pagePropertyUrl,
        urls: { en: runtimeContext.pagePropertyUrl },
      },
    ];
  }
  const hasLinkedProperty = linkedItems.length > 0;

  // Правило: без бюджета каталог не подмешиваем (кроме «любой бюджет»)
  // После выбора объекта / webchat на карточке — каталог не подмешиваем
  const maySearchCatalog =
    !pageFocus &&
    !dialog.hasPropertyInterest &&
    !hasLinkedProperty &&
    !dialog.offTopicChatter &&
    !dialog.wantsPhotos &&
    dialog.hasType &&
    dialog.hasPurpose &&
    (dialog.hasBudget || dialog.ignoreBudget) &&
    (dialog.financeReadyForListings || dialog.ignoreBudget || externalPortal) &&
    (showingListings ||
      externalPortal ||
      (tier !== 'full' && (dialog.hasBudget || dialog.ignoreBudget)));

  const catalogLimit =
    tier === 'minimal'
      ? 5
      : tier === 'compact'
        ? 10
        : showingListings
          ? 18
          : 8;

  let catalog = { found: false, text: '', totalInDb: 0, urls: [] };
  if (maySearchCatalog && !hasLinkedProperty && !dialog.wantsPhotos) {
    catalog = searchForContext(catalogQuery, catalogLimit, {
      minPrice: budget.minPrice,
      maxPrice: budget.maxPrice,
      priceTarget,
      propertyTypes: dialog.propertyTypes,
      businessSectors: dialog.businessSectors,
      macroRegions: dialog.macroRegions,
      microAreaGroupIds: dialog.microAreaGroupIds || [],
      microDetection: dialog.microAreas,
      lang: userLanguage,
      contextText: dialog.allUserText,
      allowBudgetFallback: showingListings && !externalPortal,
      allowTypeFamilyFallback: !externalPortal && (showingListings || dialog.wantsPropertyLinks)
    });
  } else {
    try {
      const { load } = require('./property-catalog');
      catalog.totalInDb = load().items?.length || 0;
    } catch {
      /* ignore */
    }
  }

  if (hasLinkedProperty) {
    const { getShareUrl } = require('./property-share');
    catalog.found = true;
    catalog.urls = linkedItems.map((it) => getShareUrl(it, userLanguage)).filter(Boolean);
  }

  const hints = getCatalogHints(salesLang);
  let catalogBlock = '';
  if (hasLinkedProperty) {
    catalogBlock = formatLinkedPropertiesForPrompt(linkedItems, userLanguage);
    if (!catalogBlock.trim()) {
      const missingLinkByLang = {
        ru: '\n\n(Клиент прислал ссылку housetenerife.eu, но объекта нет в локальном каталоге. Уточни район/тип или предложи созвон.)\n',
        es: '\n\n(El cliente envió un enlace housetenerife.eu, pero el objeto no está en el catálogo local. Pide la zona/tipo o ofrece llamada.)\n',
        en: '\n\n(Client sent a housetenerife.eu link, but it is not in the local catalog. Ask area/type or offer a call.)\n',
        de: '\n\n(Kunde sandte einen housetenerife.eu-Link, aber das Objekt ist nicht im lokalen Katalog. Zone/Typ fragen oder Anruf anbieten.)\n',
        fr: '\n\n(Le client a envoyé un lien housetenerife.eu, mais l’objet n’est pas dans le catalogue local. Demander zone/type ou proposer un appel.)\n',
        pl: '\n\n(Klient wysłał link housetenerife.eu, ale obiektu nie ma w lokalnym katalogu. Zapytaj o strefę/typ lub zaproponuj rozmowę.)\n',
        nl: '\n\n(Klant stuurde een housetenerife.eu-link, maar het object zit niet in de lokale catalogus. Vraag zone/type of bied een belletje aan.)\n',
      };
      catalogBlock = missingLinkByLang[salesLang] || missingLinkByLang.en;
    }
  } else if (
    !hasLinkedProperty &&
    !dialog.wantsPhotos &&
    !refersToCurrentProperty(userQuery) &&
    !dialog.hasPurpose &&
    tier === 'full'
  ) {
    const noPurposeFallback = {
      ru: '\n\n(Цель покупки не ясна — сначала один вопрос: для жизни/переезда или инвестиция? Без объектов и ссылок.)\n',
      es: '\n\n(Objetivo de compra poco claro — una pregunta: ¿para vivir o invertir? Sin fichas ni enlaces.)\n',
      en: '\n\n(Purchase goal unclear — one question first: living/relocation or investment? No listings or links.)\n',
      de: '\n\n(Kaufziel unklar — eine Frage zuerst: Wohnen/Umzug oder Investition? Keine Objekte oder Links.)\n',
      fr: '\n\n(Objectif d’achat flou — une question d’abord: habiter/déménager ou investir? Pas de fiches ni liens.)\n',
      pl: '\n\n(Cel zakupu niejasny — najpierw jedno pytanie: życie/przeprowadzka czy inwestycja? Bez ofert i linków.)\n',
      nl: '\n\n(Aankoopdoel onduidelijk — eerst één vraag: wonen/verhuizen of investeren? Geen objecten of links.)\n',
    };
    catalogBlock = hints?.noPurpose || noPurposeFallback[salesLang] || noPurposeFallback.en;
  } else if (
    !hasLinkedProperty &&
    !dialog.wantsPhotos &&
    !refersToCurrentProperty(userQuery) &&
    !dialog.hasBudget &&
    !dialog.ignoreBudget &&
    tier === 'full'
  ) {
    // Клиент просит объекты / любой этап без бюджета — каталог не даём, только запрос бюджета
    const noBudgetByLang = {
      ru: '\n\n(**БЮДЖЕТ НЕ ИЗВЕСТЕН — ЗАПРЕЩЕНО показывать объекты.** Клиент просит варианты или ещё не назвал бюджет. Поблагодари за интерес и спроси бюджет в €. Скажи, что после этого покажешь подходящие варианты. Без вилл, без цен 500k–9M, без ссылок, без фраз про «±26%» / коридор цен.)\n',
      es: '\n\n(**SIN PRESUPUESTO — PROHIBIDO mostrar fichas.** El cliente pidió ver opciones o aún no dijo presupuesto. Agradece el interés y pregunta el presupuesto en €. Di que luego mostrarás opciones adecuadas. Sin villas, sin precios, sin enlaces, sin mencionar ±26%.)\n',
      en: '\n\n(**NO BUDGET — FORBIDDEN to show listings.** Client asked to see options or has not stated a budget. Thank them and ask for budget in €. Say you’ll then show matching options. No villas, no prices, no links, no «±26%» talk.)\n',
      de: '\n\n(**KEIN BUDGET — VERBOTEN Objekte zu zeigen.** Kunde will Optionen sehen oder hat kein Budget genannt. Danke kurz und frage nach Budget in €. Danach passende Optionen. Keine Villen, Preise, Links, kein «±26%».)\n',
      fr: '\n\n(**PAS DE BUDGET — INTERDIT de montrer des fiches.** Le client demande des options ou n’a pas dit de budget. Remercie et demande le budget en €. Ensuite options adaptées. Pas de villas, prix, liens, ni «±26%».)\n',
      pl: '\n\n(**BRAK BUDŻETU — ZAKAZ pokazywania ofert.** Klient prosi o opcje lub nie podał budżetu. Podziękuj i zapytaj o budżet w €. Potem dopasowane opcje. Bez willi, cen, linków, bez «±26%».)\n',
      nl: '\n\n(**GEEN BUDGET — VERBODEN objecten te tonen.** Klant wil opties zien of noemde geen budget. Bedank kort en vraag budget in €. Daarna passende opties. Geen villa’s, prijzen, links, geen «±26%».)\n',
    };
    catalogBlock = noBudgetByLang[salesLang] || noBudgetByLang.en;
  } else if (!dialog.hasType && tier === 'full' && hints) {
    catalogBlock = hints.noType;
  } else if (!dialog.hasRegion && !dialog.hasLocation && tier === 'full' && hints) {
    catalogBlock =
      typeof hints.noRegion === 'function'
        ? hints.noRegion(dialog.regionOptions)
        : hints.noRegion;
  } else if (catalog.text) {
    const header = hints
      ? hints.listingsHeader(dialog.propertyTypeLabel)
      : `\n\n**LISTINGS:**\n`;
    catalogBlock = `${header}${catalog.text}\n`;
    if (tier === 'full' && !showingListings && hints) {
      catalogBlock += hints.waitForShortlist;
    }
    if (externalPortal) {
      catalogBlock =
        `\n\n(Client sent an external portal link — Idealista/Fotocasa/etc. Do not scrape it. Show House Tenerife catalog matches for the CURRENT type, budget and area. Never switch to business/pub unless they asked for a business.)\n` +
        catalogBlock;
    }
  } else if (showingListings || dialog.wantsPropertyLinks) {
    // Пустой каталог: запрет выдумывать объекты с ценами без URL
    const typePart = dialog.propertyTypeLabel || (salesLang === 'ru' ? 'тип' : 'type');
    const regionPart = dialog.regionLabel || (salesLang === 'ru' ? 'регион' : 'region');
    const emptyByLang = {
      ru: `\n\n**КАТАЛОГ ПУСТ по этим критериям** (${typePart} / ${regionPart}). ЗАПРЕЩЕНО выдумывать объекты, цены и названия. Честно скажи, что в каталоге House Tenerife сейчас нет карточек под эти параметры, и спроси что скорректировать (район/бюджет/тип). Без выдуманных ссылок.\n`,
      es: `\n\n**CATÁLOGO VACÍO para estos criterios** (${typePart} / ${regionPart}). PROHIBIDO inventar apartamentos, precios o nombres. Di honestamente que ahora no hay fichas en el catálogo House Tenerife para estos parámetros y pregunta qué ajustar (zona/presupuesto/tipo). Sin enlaces inventados.\n`,
      en: `\n\n**EMPTY CATALOG for these criteria** (${typePart} / ${regionPart}). NEVER invent apartments, prices or names. Honestly say there are no House Tenerife listings for these parameters now and ask what to adjust (area/budget/type). No invented links.\n`,
      de: `\n\n**LEERER KATALOG für diese Kriterien** (${typePart} / ${regionPart}). NIEMALS Objekte, Preise oder Namen erfinden. Sag ehrlich, dass es keine House-Tenerife-Karten gibt, und frage was anpassen (Zone/Budget/Typ). Keine erfundenen Links.\n`,
      fr: `\n\n**CATALOGUE VIDE pour ces critères** (${typePart} / ${regionPart}). INTERDIT d’inventer appartements, prix ou noms. Dis honnêtement qu’il n’y a pas de fiches House Tenerife, et demande quoi ajuster (zone/budget/type). Pas de liens inventés.\n`,
      pl: `\n\n**PUSTY KATALOG dla tych kryteriów** (${typePart} / ${regionPart}). ZAKAZ wymyślania ofert, cen i nazw. Powiedz szczerze, że nie ma kart House Tenerife, i zapytaj co skorygować (strefa/budżet/typ). Bez wymyślonych linków.\n`,
      nl: `\n\n**LEGE CATALOGUS voor deze criteria** (${typePart} / ${regionPart}). NOOIT appartementen, prijzen of namen verzinnen. Zeg eerlijk dat er geen House Tenerife-kaarten zijn, en vraag wat aan te passen (zone/budget/type). Geen verzonnen links.\n`,
    };
    catalogBlock = emptyByLang[salesLang] || emptyByLang.en;
  }

  let webBlock = '';
  if (tier === 'full' && !showingListings && shouldAugmentWithWeb(userQuery)) {
    const webSuffix = [
      dialog.regionLabel || '',
      salesLang === 'es'
        ? 'compra inmueble'
        : salesLang === 'en'
          ? 'property purchase'
          : salesLang === 'de'
            ? 'Immobilienkauf'
            : salesLang === 'fr'
              ? 'achat immobilier'
              : salesLang === 'pl'
                ? 'zakup nieruchomości'
                : salesLang === 'nl'
                  ? 'vastgoed kopen'
                  : 'покупка недвижимости'
    ]
      .filter(Boolean)
      .join(' ');
    const extra = await webSearchSnippets(`${userQuery} ${webSuffix}`);
    if (extra) {
      const webHeader =
        {
          ru: '**КРАТКАЯ ВЫДЕРЖКА ИЗ ВЕБ-ПОИСКА:**',
          es: '**EXTRACTO BREVE DE BÚSQUEDA WEB:**',
          en: '**BRIEF WEB SEARCH EXCERPT:**',
          de: '**KURZER WEB-SUCHAUSSCHNITT:**',
          fr: '**EXTRAIT COURT DE RECHERCHE WEB:**',
          pl: '**KRÓTKI FRAGMENT WYSZUKIWANIA WWW:**',
          nl: '**KORT WEBZOEK-FRAGMENT:**',
        }[salesLang] || '**BRIEF WEB SEARCH EXCERPT:**';
      webBlock = `\n\n${webHeader}\n${extra}\n`;
    }
  }

  const knowledgeQuery = [
    userQuery,
    dialog.allUserText,
    dialog.propertyTypeLabel,
    dialog.regionLabel,
    dialog.microAreaLabel,
  ]
    .filter(Boolean)
    .join(' ');
  const activeScenario = runtimeContext.intentGate?.scenario || 'general';
  const mortgageKnowledgeFocus =
    activeScenario === 'mortgage_docs' ||
    Boolean(dialog.wantsMortgageSteps) ||
    Boolean(dialog.needsMortgage) ||
    /ипотек|кредит|mortgage|hipoteca|eur[ií]bor|fein|fiae|nie|нотариус|notario/i.test(
      knowledgeQuery
    );
  const consultantKnowledgeRaw = getKnowledgeBaseForPrompt({
    query: knowledgeQuery,
    scenario: mortgageKnowledgeFocus ? 'mortgage_docs' : activeScenario,
    language: salesLang,
    maxSections: mortgageKnowledgeFocus
      ? tier === 'minimal'
        ? 5
        : 7
      : tier === 'minimal'
        ? 2
        : tier === 'compact'
          ? 3
          : 4,
  });
  const consultantKnowledge = localizeKnowledgeBase(consultantKnowledgeRaw, salesLang);
  const wantsMortgageKnowledge =
    Boolean(dialog.wantsMortgageSteps) || Boolean(dialog.needsMortgage) || mortgageKnowledgeFocus;
  const mortgageKnowledgeSlice = {
    disclaimer: consultantKnowledge.disclaimer,
    mortgage_process: consultantKnowledge.mortgage_process,
    mortgage_assistance: consultantKnowledge.mortgage_assistance,
    mortgage_lending_official: consultantKnowledge.mortgage_lending_official,
    mortgage_rates_official: consultantKnowledge.mortgage_rates_official,
    spain_mortgage_overview: consultantKnowledge.spain_mortgage_overview,
    purchase_documents: consultantKnowledge.purchase_documents,
    bank_mortgage_live: formatMortgageLiveBlock(salesLang),
  };
  const topicUserTurns = limitedHistory.filter((m) => m.sender === 'user').length;
  const mortgageOpeningInstruction =
    wantsMortgageKnowledge &&
    (Boolean(dialog.wantsMortgageSteps) ||
      activeScenario === 'mortgage_docs' ||
      topicUserTurns <= 2)
      ? getMortgageOpeningInstruction(salesLang, {
          isEarlyTopic: topicUserTurns <= 2 || Boolean(dialog.wantsMortgageSteps),
          force: Boolean(dialog.wantsMortgageSteps),
        })
      : '';
  const ck =
    tier === 'minimal'
      ? truncateKnowledge(
          wantsMortgageKnowledge
            ? mortgageKnowledgeSlice
            : {
                disclaimer: consultantKnowledge.disclaimer,
                contacts: consultantKnowledge.contacts,
                company: consultantKnowledge.company
              },
          wantsMortgageKnowledge ? 6500 : 2500
        )
      : tier === 'compact'
        ? truncateKnowledge(
            wantsMortgageKnowledge
              ? { ...consultantKnowledge, ...mortgageKnowledgeSlice }
              : consultantKnowledge,
            10000
          )
        : truncateKnowledge(
            wantsMortgageKnowledge
              ? { ...consultantKnowledge, ...mortgageKnowledgeSlice }
              : consultantKnowledge,
            14000
          );

  const botConfig = getBotConfig();
  const localized = pickLocalizedPrompts(salesLang, botConfig);
  const userProfileBlock = formatUserProfileForPrompt(runtimeContext.userProfile);
  const intentGateBlock = formatIntentGateForPrompt(runtimeContext.intentGate);
  const topicSummaryBlock = formatTopicSummaryForPrompt(runtimeContext.topicSummary);
  const dialogPathBlock =
    tier === 'minimal' ? '' : formatLocalizedDialogPath(salesLang, botConfig.dialogPath);
  const siteUrl = getCatalogSiteUrl(userLanguage);
  const blocks = buildSystemPromptBlocks(salesLang, dialog, budget);

  const mainPrompt =
    tier === 'minimal'
      ? localized.minimalPrompt ||
        `House Tenerife concierge. Reply in ${salesLang}, 2–4 lines. WhatsApp: *bold*, bullets • or 1.`
      : localized.mainPrompt;

  const extraConditions = tier === 'minimal' ? '' : localized.additionalConditions;

  const stageHeader =
    salesLang === 'ru'
      ? `**ТЕКУЩИЙ ЭТАП ДИАЛОГА (${dialog.stage}, сообщений клиента: ${dialog.userTurns}):**`
      : blocks
        ? blocks.stageHeader(dialog.stage, dialog.userTurns)
        : `**CURRENT STAGE (${dialog.stage}):**`;

  const criteriaBlock =
    salesLang === 'ru'
      ? `**СОБРАННЫЕ КРИТЕРИИ (из ВСЕЙ переписки — не спрашивай повторно то, что уже есть):**
- Ветка: ${dialog.isInvestment ? 'ИНВЕСТИЦИИ' : dialog.hasPurpose ? 'ДЛЯ СЕБЯ / ЖИЗНЬ' : 'цель ещё не ясна'}
- Цель (жизнь/инвестиция): ${dialog.hasPurpose ? 'да' : 'ещё нет'}
- Бюджет: ${dialog.hasBudget ? `да${dialog.budgetLabel || formatBudgetLabel(budget, 'ru') ? ` — ${dialog.budgetLabel || formatBudgetLabel(budget, 'ru')}` : ''}` : 'ещё нет'}
- Срок покупки/инвестиции: ${dialog.hasTimeline ? 'да' : dialog.isInvestment ? 'ещё нет (обязательно для инвестиций)' : 'ещё нет'}
- Деньги на руках / форма оплаты: ${dialog.hasFundsNow ? `да${dialog.fundsNowLabel ? ` — ${dialog.fundsNowLabel}` : ''}` : 'ещё нет'}
- Ипотека: ${dialog.hasMortgageAnswered ? (dialog.needsMortgage ? 'нужна' : 'не нужна') : 'ещё нет'}
- Регион: ${dialog.hasRegion ? `да (${dialog.regionLabel})` : `ещё нет — ${dialog.regionOptions}`}
- Район / зона: ${dialog.hasLocation ? `да (${dialog.microAreaLabel || 'уточнено'})` : dialog.needsMicroArea ? `ещё нет (примеры: ${dialog.areaOptionsPrompt || 'уточнить у клиента'})` : 'не требуется'}
- Тип объекта: ${dialog.hasType ? `да (${dialog.propertyTypeLabel})` : 'ещё нет'}
${dialog.hasBudget ? `- ⛔ Бюджет / размер инвестиций уже назван${dialog.budgetLabel ? ` (${dialog.budgetLabel})` : ''} — НЕ переспрашивай. Если клиент только что назвал сумму — коротко «Отлично» или «Отлично, миллион евро» (без канцелярита про память) и иди к следующему шагу.\n` : '- ⛔ Без бюджета / размера инвестиций объекты и ссылки НЕ отправляй. Если просят «покажи объекты» — сначала спроси размер инвестиций (инвест) или бюджет (для жизни), потом подборка.\n'}${!dialog.financeReadyForListings && !dialog.ignoreBudget ? '- ⛔ Без финансов (деньги на руках + ипотека да/нет) подборку НЕ отправляй.\n' : ''}${dialog.hasType && dialog.hasRegion && dialog.hasLocation ? '- ⛔ Тип, регион и район известны — не переспрашивай.\n' : ''}${dialog.needsEscalation ? '- ⚠️ Жалоба/сложный запрос — эскалируй к менеджеру (созвон 10–15 мин), не спорь.\n' : ''}`
      : blocks.criteria;

  const coreRulesBlock = formatCoreRulesForPrompt(salesLang);

  const conversationRules =
    salesLang === 'ru'
      ? `**ПРАВИЛА РАЗГОВОРА (обязательно):**
- Веди как опытный продавец-аналитик: сначала пойми человека, потом дай ценность (подборка), потом углубляй, потом мягко созвон.
- Не повторяй выбор клиента после каждого сообщения. Отражай его словами только если это снимает сомнение или помогает продать; чаще сразу переходи к следующему точному вопросу.
- Один понятный вопрос в конце (не три сразу).
- Не предлагай объекты, пока не ясны цель, тип и бюджет (для инвестиций — размер инвестиций).
- Никогда не переспрашивай то, что клиент уже сказал (бюджет/размер инвестиций, район, тип, цель, срок) — смотри блок «ПАМЯТЬ ДИАЛОГА» / собранные критерии. История диалога сохраняется в БД между сообщениями. Если назвали сумму — подтверди («Отлично» / «Отлично, миллион евро») и спроси следующий шаг, а не бюджет снова.
- На русском всегда на «Вы» (скажите / подскажите / ваш / Вам). Запрещено тыкать клиента: «скажи», «ты», «тебе», «давай» как обращение.
- Если клиент в *этом* сообщении написал «привет» / «здравствуйте» / «hello» (даже в середине чата, напр. «привет, хочу купить для себя») — ОБЯЗАТЕЛЬНО начни: «Приветствую! Максим, House Tenerife.» (или аналог на языке диалога), потом вопрос этапа. ЗАПРЕЩЕНО: «Спасибо за интерес», «Отлично» / «Понял» без представления.
- Первое сообщение в диалоге — тоже всегда «Приветствую! Максим, House Tenerife.» + вопрос этапа. Для инвестиций после приветствия: «Какой у вас размер инвестиций?»
- Если диалог уже идёт и клиент *не* поздоровался в текущем сообщении — НЕ пиши снова «Привет» / не представляйся заново.
- Никогда не обещай «пришлю через пару минут / позже / через 90 секунд». Если пора показывать объекты — показывай их в этом же ответе. Если рано — задай следующий вопрос.
- Названия районов и городов копируй БУКВАЛЬНО из блока критериев / каталога (латиница: Costa Adeje, Los Cristianos, Las Américas, Golf del Sur, El Médano, Sant Antoni). Не транслитерируй («Лос Кристианос», «Коста Адеже») и не искажай орфографию.
- География Тенерифе: La Caleta / Mirador del Golf / Adeje Golf = Costa Adeje (юг-запад). Caletillas / Candelaria / Güímar — восток острова, НЕ рядом с Adeje. Не путай эти места.
- Запрещено: «благодарим за обращение», «запрос передан», «уважаемый клиент», «чем могу помочь» без продолжения.
- 2–5 коротких строк + список объектов, когда пора.`
      : `**CONVERSATION RULES (mandatory):**
${blocks.conversation}`;

  const salesPlaybookBlock =
    tier === 'full' ? getSalesPlaybookBlock(salesLang) : '';

  const catalogRules =
    pageFocus || hasLinkedProperty
      ? salesLang === 'ru'
        ? pageFocus
          ? `**ЧАТ НА СТРАНИЦЕ ОБЪЕКТА:** Клиент на карточке ЭТОГО объекта. Отвечай только про него, разговорно (2–4 предложения), не списком полей. ЗАПРЕЩЕНО подборку других / «какой ближе?». Похожие — только если ЯВНО попросил. URL из блока.`
          : `**ОБЪЕКТ ПО ССЫЛКЕ:** Карточка ниже — по ссылке клиента. Если это просто «интересует объект [название] URL» — коротко и по-человечески расскажи про него (что это, где, ключевые факты, цена), без списка «Цена:/Спальни:/Площадь:». Не выдумывай. Другие объекты — только если попросит похожие. URL из блока.`
        : salesLang === 'es'
          ? pageFocus
            ? `**CHAT EN FICHA:** Responde solo sobre ESTA ficha, en tono conversacional (2–4 frases), no como lista. PROHIBIDO otra selección. Similares solo si lo pide. URL del bloque.`
            : `**ENLACE DEL CLIENTE:** Si es «me interesa [título] URL» — cuéntalo en 2–4 frases naturales (qué es, dónde, datos clave, precio), sin lista «Precio:/Dormitorios:». No inventes. Otras opciones solo si pide similares. URL del bloque.`
          : pageFocus
            ? `**WEBSITE LISTING CHAT:** Answer only about THIS property, conversationally (2–4 sentences), not as a field list. FORBIDDEN other shortlists. Similar only if clearly asked. Copy URL from the block.`
            : `**CLIENT LINK:** If the message is “interested in [title] URL” — reply with a short natural blurb (what/where/key facts/price), not a “Price:/Bedrooms:” list. Do not invent. Other listings only if they ask for similar. Copy URL from the block.`
      : salesLang === 'ru'
      ? `**КАТАЛОГ ОБЪЕКТОВ:**
Поиск идёт по всей базе (${catalog.totalInDb || 'все'} объектов на сайте); в блоке ниже — лучшие совпадения по критериям переписки. Если блок каталога не пустой — ЗАПРЕЩЕНО писать «нет объектов / ничего нет / в этом районе нет». Показывай то, что есть; если мало — предложи соседний бюджет/зону или сайт. Не утверждай, что «других нет» — предложи уточнить бюджет/район или каталог на сайте.
На этапах SHOW_LISTINGS / REFINE — покажи 3–5 РАЗНЫХ объектов из блока ниже (название, цена, ссылка, одна фраза почему подходит). Только тот регион (${dialog.regionLabel || 'из критериев'})${dialog.microAreaLabel ? ` и район (${dialog.microAreaLabel})` : ''}, что выбрал клиент сейчас — не подмешивай Тенерифе/Дубай/другие, если просили Ибицу (и наоборот). Не подмешивай Adeje, если просили Los Cristianos.
**Тип объекта:** строго соблюдай запрошенный тип (${dialog.propertyTypeLabel || 'из критериев'}). Если просили виллы — только виллы (не апартаменты и не «виллы и апартаменты»). Если просили апартаменты — не давай виллы и тем более бизнес/рестораны. Если просили готовый бизнес — только бизнес/ресторан/бар из каталога; ЗАПРЕЩЕНО подменять апартаментами «под аренду». Копируй из блока каталога пары «название + URL» как есть — не подставляй одну ссылку к разным объектам и не повторяй ссылку из предыдущих сообщений чата.
${dialog.hasBusinessSector && dialog.businessSectorLabel && !dialog.businessSectorIsOther ? `**Сфера бизнеса:** строго ${dialog.businessSectorLabel}. Блок каталога уже отфильтрован — показывай только объекты этой сферы, не подмешивай отели/авто/яхты и т.д., если клиент выбрал другое.` : ''}
**Цена:** ${
        dialog.ignoreBudget
          ? 'клиент снял ограничение по цене — показывай подходящие по типу и району объекты из блока без фильтра «около бюджета».'
          : 'держись около бюджета клиента (каталог уже отфильтрован). ЗАПРЕЩЕНО говорить клиенту про «±26%», «коридор €800k–€1.2M» и т.п. — просто покажи 3–5 вариантов.'
      }
**Ссылки:** копируй URL из блока каталога БУКВАЛЬНО (формат https://housetenerife.eu/…/property/slug/). Запрещено выдумывать /objekt/123, /object/ID и любые другие пути. Не давай ссылки на Idealista, Fotocasa, Habitaclia и любые внешние порталы — только карточки House Tenerife из блока.
Если клиент просит ссылки на объекты — ОБЯЗАТЕЛЬНО вставь в ответ URL из блока каталога по его параметрам (тип/регион/бюджет/район). Запрещено отвечать только «посмотрите на сайте / в разделе недвижимости» без конкретных карточек. Не описывай объекты без их URL.
На этапах FIRST_CONTACT / NEED_* — объекты не вываливай. Регионы каталога: ${dialog.regionOptions} (housetenerife.eu).
Подборка только когда ясны *цель*, тип, бюджет, регион и конкретная зона/район; ссылки только из блока ниже.
Никогда не пиши клиенту, что отправишь подборку позже. Системная задержка ссылок уже есть: твоя задача — сформировать подборку сразу в текущем ответе.
После подборки — один вопрос: какой вариант ближе или что скорректировать (бюджет/район).
**Ипотека/кредит:** House Tenerife *помогает оформить ипотеку* (NIE, счёт, документы, подбор банка) — всегда предлагай нашу помощь, не отправляй клиента заниматься этим самостоятельно. Шаги — из mortgage_process + mortgage_lending_official (FEIN/FiAE, Ley 5/2019). Ставки — из bank_mortgage_live (актуальные Euríbor/BdE + ориентиры крупных банков из блока) и mortgage_rates_official с оговоркой «финальная ставка у банка». В ответе клиенту ЗАПРЕЩЕНО называть Santander, CaixaBank, BBVA и другие банки по имени — говори «крупные банки», «рыночные ориентиры». При старте темы ипотеки — сначала представь House Tenerife и дай снимок текущей ситуации из bank_mortgage_live. Источники правды: Banco de España Cliente Bancario, BOE и официальные сайты банков (для тебя) — ЗАПРЕЩЕНО цитировать юристов, рекламу адвокатских бюро и блоги адвокатов. Нотариус — только как обязательный шаг по закону, без имён. Без гарантии одобрения и без выдуманных оферт.
**Конкретный объект:** если клиент выбрал вариант — уточни деньги *сейчас на руках*, нужна ли ипотека, какие документы уже есть; при ипотеке — шаги + наша помощь + созвон (да/нет).
**Связь с менеджером:** если клиент хочет человека / звонок / просмотр / жалоба / сложный запрос — тепло предложи короткий созвон 10–15 минут. Не проси писать слово «менеджер» и не давай телефон вместо заявки.`
      : `**PROPERTY CATALOG (${catalog.totalInDb || 'full'} listings on site; block below = best matches):**
${blocks.catalog}
**Pricing:** stay around budget or slightly above — not much cheaper unless they asked.
**Links:** copy URLs from the catalog block EXACTLY (https://housetenerife.eu/…/property/slug/). Never invent /objekt/123, /object/ID, or any other path. Never link Idealista, Fotocasa, Habitaclia, or other external portals in a listing response. If the client asks for links — you MUST paste catalog URLs matching their criteria in this reply; never only send them to a general website section without property cards. Never describe listings without their URLs.
${blocks.mortgage}
${blocks.propertyFinance}
${blocks.managerHandoff}`;

  const langRule = buildReplyLanguageRule(userLanguage);

  const disclaimerLabel =
    {
      ru: '**ДИСКЛЕЙМЕР:**',
      es: '**AVISO LEGAL:**',
      en: '**DISCLAIMER:**',
      de: '**HAFTUNGSAUSSCHLUSS:**',
      fr: '**AVERTISSEMENT:**',
      pl: '**ZASTRZEŻENIE:**',
      nl: '**DISCLAIMER:**',
    }[salesLang] || '**DISCLAIMER:**';
  const knowledgeLabel =
    {
      ru: '**БАЗА ЗНАНИЙ:**',
      es: '**BASE DE CONOCIMIENTO:**',
      en: '**KNOWLEDGE BASE:**',
      de: '**WISSENSDATENBANK:**',
      fr: '**BASE DE CONNAISSANCES:**',
      pl: '**BAZA WIEDZY:**',
      nl: '**KENNISBANK:**',
    }[salesLang] || '**KNOWLEDGE BASE:**';
  const siteLabel =
    {
      ru: '*Сайт каталога:*',
      es: '*Catálogo:*',
      en: '*Catalog site:*',
      de: '*Katalog-Website:*',
      fr: '*Site catalogue:*',
      pl: '*Strona katalogu:*',
      nl: '*Catalogussite:*',
    }[salesLang] || '*Catalog site:*';

  // file_doc часто содержит внешние/рекламные материалы — на ипотеке не подмешиваем
  const fileDocBlock =
    tier === 'full' && !mortgageKnowledgeFocus
      ? getFileDocKnowledgeForPrompt(knowledgeQuery, 12000, {
          scenario: activeScenario,
          maxDocs: 3,
        })
      : '';

  const lastUserText = lastUserMessage?.text || '';
  const lastRaw = String(lastUserText);
  const userEmoji = pickUserEmoji(lastUserText);
  const emojiReactByLang = {
    ru: `\n**СМАЙЛИК КЛИЕНТА:** Клиент прислал «${userEmoji}». Обязательно дублируй ЭТОТ же смайлик в ответе. Если сообщение только из смайлика — ответь им же + одна короткая фраза и следующий вопрос по этапу диалога.\n`,
    es: `\n**EMOJI DEL CLIENTE:** El cliente usó «${userEmoji}». Incluye el MISMO emoji en tu respuesta (duplícalo). Si el mensaje es solo emoji — responde con ese emoji + una frase corta y la siguiente pregunta del diálogo.\n`,
    en: `\n**CLIENT EMOJI:** The client used «${userEmoji}». Include the SAME emoji in your reply (mirror it). If the message is emoji-only — reply with that emoji + one short line and the next dialog question.\n`,
    de: `\n**KUNDEN-EMOJI:** Der Kunde nutzte «${userEmoji}». Verwende DASSELBE Emoji in der Antwort. Bei nur-Emoji: dieses Emoji + eine kurze Zeile + nächste Dialogfrage.\n`,
    fr: `\n**EMOJI DU CLIENT:** Le client a utilisé «${userEmoji}». Inclus le MÊME emoji dans ta réponse. Si message = emoji seul: cet emoji + une courte phrase + question suivante.\n`,
    pl: `\n**EMOJI KLIENTA:** Klient użył «${userEmoji}». Użyj TEGO SAMEGO emoji w odpowiedzi. Jeśli sama emoji — ta emoji + krótka fraza + następne pytanie.\n`,
    nl: `\n**KLANT-EMOJI:** De klant gebruikte «${userEmoji}». Gebruik DEZELFDE emoji in je antwoord. Bij alleen emoji: die emoji + korte zin + volgende vraag.\n`,
  };
  const emojiReactBlock = userEmoji
    ? emojiReactByLang[salesLang] || emojiReactByLang.en
    : '';

  const stayOnObject =
    pageFocus ||
    (hasLinkedProperty &&
      (clientTalksAboutLinkedProperty(lastRaw) ||
        refersToCurrentProperty(lastRaw) ||
        userMessageHasPropertyLink(lastRaw) ||
        dialog.wantsPhotos));
  const linkedStageBlock = pageFocus
    ? getWebchatPagePropertyInstruction(userLanguage)
    : hasLinkedProperty
      ? getLinkedPropertyStageInstruction(userLanguage)
      : '';
  const funnelGlueByLang = {
    ru: `(Дальше по воронке, после описания объекта: ${dialog.stageInstruction})`,
    es: `(Después, siguiendo el embudo tras describir el objeto: ${dialog.stageInstruction})`,
    en: `(Then continue the funnel after describing the property: ${dialog.stageInstruction})`,
    de: `(Dann Trichter fortsetzen nach Objektbeschreibung: ${dialog.stageInstruction})`,
    fr: `(Ensuite poursuivre l’entonnoir après la description: ${dialog.stageInstruction})`,
    pl: `(Następnie kontynuuj lejek po opisie obiektu: ${dialog.stageInstruction})`,
    nl: `(Daarna trechter voortzetten na objectbeschrijving: ${dialog.stageInstruction})`,
    it: `(Poi continua il funnel dopo la descrizione: ${dialog.stageInstruction})`,
    pt: `(Depois continua o funil após a descrição: ${dialog.stageInstruction})`,
  };
  const photoAskBlock = dialog.wantsPhotos
    ? userLanguage === 'es'
      ? '\n**FOTOS AHORA:** El cliente pide fotos de ESTE inmueble. No preguntes presupuesto ni hipoteca. En el texto: título, precio, enlace; el sistema envía las fotos por WhatsApp ahora.\n'
      : userLanguage === 'de'
        ? '\n**FOTOS JETZT:** Der Kunde will Fotos DIESES Objekts. Kein Budget-/Hypothekenfrage. VERBOTEN, eine neue Auswahl zu schicken. Im Text: Titel, Preis, Link DIESES Objekts; das System sendet die Fotos jetzt per WhatsApp.\n'
        : userLanguage === 'it'
          ? '\n**FOTO ORA:** Il cliente chiede le foto di QUESTO immobile. Non chiedere budget o mutuo. VIETATO una nuova selezione. Nel testo: titolo, prezzo, link di QUESTO oggetto; il sistema invia le foto su WhatsApp ora.\n'
          : userLanguage === 'pt'
            ? '\n**FOTOS AGORA:** O cliente pede fotos DESTE imóvel. Não perguntes orçamento nem hipoteca. No texto: título, preço, link; o sistema envia as fotos no WhatsApp agora.\n'
            : userLanguage === 'fr'
              ? '\n**PHOTOS MAINTENANT:** Le client veut les photos de CE bien. Pas de question budget/hypothèque. Dans le texte: titre, prix, lien; le système envoie les photos sur WhatsApp maintenant.\n'
              : userLanguage === 'pl'
                ? '\n**ZDJECIA TERAZ:** Klient chce zdjęcia TEGO obiektu. Bez pytania o budżet/hipotekę. W tekście: tytuł, cena, link; system wysyła zdjęcia na WhatsApp teraz.\n'
                : userLanguage === 'nl'
                  ? '\n**FOTO’S NU:** De klant wil foto’s van DIT object. Geen budget-/hypotheekvraag. In de tekst: titel, prijs, link; het systeem stuurt de foto’s nu via WhatsApp.\n'
                  : userLanguage === 'ru'
                    ? '\n**ФОТО СЕЙЧАС:** Клиент просит фото ЭТОГО объекта. Не спрашивай бюджет и ипотеку. В тексте: название, цена, ссылка; система отправит фото в WhatsApp сейчас.\n'
                    : '\n**PHOTOS NOW:** The client wants photos of THIS listing. Do not ask budget or mortgage. FORBIDDEN to dump a new shortlist or other objects. In text: title, price, link of THIS object only; the system sends the photos on WhatsApp now.\n'
    : '';
  const stageBlock = dialog.wantsPhotos
    ? `${linkedStageBlock}\n${photoAskBlock}`.trim()
    : pageFocus && linkedStageBlock
      ? linkedStageBlock
      : stayOnObject && linkedStageBlock
        ? linkedStageBlock
        : linkedStageBlock
          ? `${linkedStageBlock}\n\n${funnelGlueByLang[salesLang] || funnelGlueByLang.en}`
          : dialog.stageInstruction;

  const historyBlob = limitedHistory.map((m) => String(m?.text || '')).join('\n');
  const hasVisionNote =
    /\[описание фото\]|\[foto\]|\[photo description\]/i.test(lastRaw) ||
    /\[фото/i.test(lastRaw) ||
    /\[описание фото\]/i.test(historyBlob) ||
    /\[содержимое ссылки\]/i.test(historyBlob);
  const photoVisionBlock = hasVisionNote
    ? salesLang === 'es'
      ? '\n**FOTO/ENLACE DEL CLIENTE:** Usa bloques «описание фото» / «содержимое ссылки» como si hubieras visto la imagen o abierto el enlace. Relaciónalo con búsqueda; una pregunta clara.\n'
      : salesLang === 'en'
        ? '\n**CLIENT PHOTO/LINK:** Use «описание фото» / link-content blocks as if you saw the image or opened the link. Tie to property search; one clear question.\n'
        : '\n**ФОТО/ССЫЛКА КЛИЕНТА:** Опирайся на блоки «описание фото» и «содержимое ссылки» как на то, что ты реально увидел/открыл. Свяжи с поиском; один понятный вопрос.\n'
    : '';
  const catchUpCount = Math.max(0, parseInt(runtimeContext.catchUpPendingCount, 10) || 0);
  const catchUpBlock =
    catchUpCount > 1
      ? salesLang === 'es'
        ? `\n**CATCH-UP:** El cliente envió ${catchUpCount} mensajes seguidos sin respuesta. Da UNA sola respuesta de WhatsApp que tenga en cuenta TODOS (texto, fotos, enlaces). No respondas mensaje por mensaje.\n`
        : salesLang === 'en'
          ? `\n**CATCH-UP:** The client sent ${catchUpCount} messages in a row with no reply. Give ONE WhatsApp reply covering ALL of them (text, photos, links). Do not answer each separately.\n`
          : `\n**ДОГОН:** Клиент прислал ${catchUpCount} сообщений подряд без ответа. Дай ОДИН ответ в WhatsApp по ВСЕМ сообщениям сразу (текст, фото, ссылки). Не отвечай на каждое отдельно.\n`
      : '';
  const photoSendBlock =
    dialog.wantsPhotos || showingListings || hasLinkedProperty
      ? salesLang === 'es'
        ? '\n**FOTOS:** El sistema puede enviar fotos de portada de los objetos con enlace. En el texto pon título, precio y enlace; no digas que no puedes enviar fotos.\n'
        : salesLang === 'en'
          ? '\n**PHOTOS:** The system can send cover photos for listed properties. In text put title, price and link; do not say you cannot send photos.\n'
          : salesLang === 'de'
            ? '\n**FOTOS:** Das System kann Cover-Fotos zu verlinkten Objekten senden. Im Text: Titel, Preis, Link; sage nicht, du könntest keine Fotos senden.\n'
            : salesLang === 'nl'
              ? '\n**FOTO\'S:** Het systeem kan coverfoto\'s van objecten met link sturen. In tekst: titel, prijs, link; zeg niet dat je geen foto\'s kunt sturen.\n'
              : '\n**ФОТО:** Система может прислать обложки объектов со ссылками отдельно. В тексте укажи название, цену и ссылку; не говори, что не умеешь слать фото.\n'
      : '';

  const systemPrompt = `${mainPrompt}

${siteLabel} ${siteUrl}

${extraConditions}
${userProfileBlock}
${intentGateBlock}
${topicSummaryBlock}
${dialogPathBlock}

${coreRulesBlock}

${stageHeader}
${stageBlock}
${catchUpBlock}${photoVisionBlock}${photoSendBlock}
${mortgageOpeningInstruction ? `\n${mortgageOpeningInstruction}\n` : ''}

${criteriaBlock}

${dialog.financeSummaryBlock || ''}

${conversationRules}

${salesPlaybookBlock}

${getWritingQualityBlock(salesLang)}

${formatGlobalHumanChatRules(salesLang)}

${formatHumanToneExamples(salesLang)}

${getWarmTonePromptBlock(salesLang)}
${emojiReactBlock}
${langRule}

${disclaimerLabel}
${consultantKnowledge.disclaimer || 'Not a lawyer or tax adviser.'}

${knowledgeLabel}
${ck}

${catalogRules}
${catalogBlock}
${fileDocBlock ? `\n${fileDocBlock}\n` : ''}${webBlock}

**WHATSAPP:** *bold*, bullets • or 1. 🙂/:) rarely (max every 3–4 replies, see WARM TONE). Never two smileys in one message. If the client sent an emoji — mirror that same emoji.`;


  const messages = [
    { role: 'system', content: systemPrompt },
    ...limitedHistory.map((msg) => ({
      role: msg.sender === 'user' ? 'user' : 'assistant',
      content: msg.text
    }))
  ];

  return {
    messages,
    catalogUrls: Array.isArray(catalog.urls) ? catalog.urls : [],
    catalogFound: Boolean(catalog.found),
    catalogUsedBudgetFallback: Boolean(catalog.usedBudgetFallback),
    catalogUsedAreaFallback: Boolean(catalog.usedAreaFallback),
    catalogUsedLastResortTypeFallback: Boolean(catalog.usedLastResortTypeFallback)
  };
}

function apiErrorDetailFromResponse(error) {
  const data = error.response?.data;
  if (!data) return '';
  return data.error?.message || data.message || data.detail || '';
}

const URL_PLACEHOLDER_PREFIX = '__HT_URL_';

function protectUrls(text) {
  const urls = [];
  const protectedText = String(text || '').replace(
    /(?:https?:\/\/|www\.)[^\s<>\])"'}]+|housetenerife\.eu\/[^\s<>\])"'}]*/gi,
    (match) => {
      const token = `${URL_PLACEHOLDER_PREFIX}${urls.length}__`;
      urls.push(match);
      return token;
    }
  );
  return { protectedText, urls };
}

function restoreUrls(text, urls) {
  let s = String(text || '');
  urls.forEach((url, idx) => {
    s = s.replace(new RegExp(`${URL_PLACEHOLDER_PREFIX}${idx}__`, 'g'), url);
  });
  return s;
}

function repairKnownUrlSpacing(text) {
  return String(text || '')
    .replace(/https?:\s*\/\/\s*/gi, (match) => match.toLowerCase().startsWith('https') ? 'https://' : 'http://')
    .replace(/www\s*\.\s*/gi, 'www.')
    .replace(/housetenerife\s*\.\s*eu/gi, 'housetenerife.eu')
    .replace(/(housetenerife\.eu)\s*\/\s*/gi, '$1/')
    .replace(/(https?:\/\/(?:www\.)?housetenerife\.eu\/[^\s\n]*)\s+([a-z0-9-]+\/?)/gi, '$1$2');
}

function stripBrokenEmojiArtifacts(text) {
  // Убираем только «осиротевшие» ZWJ без пиктограммы — сами эмодзи не трогаем
  return String(text || '').replace(/\u200D(?!\p{Extended_Pictographic})/gu, '');
}

function polishReply(text) {
  if (!text || typeof text !== 'string') return text;
  // Раньше stripEmojis вырезал ВСЕ смайлики — из-за этого бот «не реагировал» на эмодзи клиента
  let s = repairKnownUrlSpacing(
    limitEmojis(stripBrokenEmojiArtifacts(text.replace(/\u00A0/g, ' ').replace(/\r\n/g, '\n')), 4)
  );
  const protected = protectUrls(s);
  s = protected.protectedText;
  // Склеенные слова: строчная + заглавная (латиница и кириллица)
  s = s.replace(/([a-zа-яё])([A-ZА-ЯЁ])/g, '$1 $2');
  // Пробел после знаков препинания, если модель его проглотила
  s = s.replace(/([.!?,:;])([^\s\n\d*🙂😊👍👋])/g, '$1 $2');
  s = restoreUrls(s, protected.urls);
  s = repairKnownUrlSpacing(s);
  s = s.replace(/ {2,}/g, ' ');
  s = s.replace(/ +\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function hasUnsupportedDelayedListingPromise(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return false;
  const hasLink = /(?:https?:\/\/|www\.|housetenerife\.eu)/i.test(s);
  if (hasLink) return false;
  return (
    /(?:через|в течение|спустя|за)\s+(?:пару|несколько|1-2|2|3|5|10|90)\s*(?:минут|мин|секунд|сек).{0,80}(?:пришлю|отправлю|скину|подберу|подборк|вариант|объект)/i.test(s) ||
    /(?:пришлю|отправлю|скину).{0,50}(?:позже|через|в течение|пару минут|вариант|подборк)/i.test(s) ||
    /(?:сейчас|уже)\s+(?:сформирую|подготовлю|подберу|соберу|сделаю)\s+подборк/i.test(s) ||
    /(?:сформирую|подготовлю|подберу|соберу)\s+подборк.{0,80}(?:минут|мин|секунд|сек|позже)/i.test(s) ||
    /(?:несколько|пару|пару|1-2|2|3|5)\s+минут(?:ы|у)?(?:\s*[,.]|\s+чтобы|\s+$)/i.test(s) ||
    /(?:i(?:'ll| will)|will)\s+(?:send|share|prepare).{0,80}(?:in|within|later|shortly|a few minutes|couple of minutes)/i.test(s) ||
    /(?:a\s+few|couple\s+of|several)\s+minutes/i.test(s) ||
    /(?:te\s+(?:envío|mando|paso)|enviaré|mandaré).{0,80}(?:en|dentro de|luego|unos minutos)/i.test(s) ||
    /(?:unos|un\s+par\s+de)\s+minutos/i.test(s)
  );
}

function sanitizeDelayedListingPromise(text) {
  if (!hasUnsupportedDelayedListingPromise(text)) return text;
  return polishReply(
    String(text)
      .replace(
        /(?:через|в течение|спустя|за)\s+(?:пару|несколько|1-2|2|3|5|10|90)\s*(?:минут|мин|секунд|сек)[^.!?\n]*/gi,
        ''
      )
      .replace(
        /(?:сейчас|уже)\s+(?:сформирую|подготовлю|подберу|соберу|сделаю)\s+подборк[^.!?\n]*/gi,
        ''
      )
      .replace(
        /(?:несколько|пару)\s+минут(?:ы|у)?(?:\s*[,.]|\s+чтобы)[^.!?\n]*/gi,
        ''
      )
      .replace(/(?:a\s+few|couple\s+of|several)\s+minutes[^.!?\n]*/gi, '')
      .replace(/(?:unos|un\s+par\s+de)\s+minutos[^.!?\n]*/gi, '')
      .replace(
        /(?:i(?:'ll| will)|will)\s+(?:send|share|prepare)[^.!?\n]*(?:in|within|later|shortly|a few minutes|couple of minutes)[^.!?\n]*/gi,
        ''
      )
      .replace(
        /(?:te\s+(?:envío|mando|paso)|enviaré|mandaré)[^.!?\n]*(?:en|dentro de|luego|unos minutos)[^.!?\n]*/gi,
        ''
      )
  );
}

/** Убирает шаблонный ярлык «Почему вам:» / Why for you / Por qué encaja из подборок. */
function sanitizeListingWhyLabels(text) {
  if (!text || typeof text !== 'string') return text;
  return String(text)
    .replace(
      /^[ \t]*(?:\*+)?\s*(?:почему\s+вам|why\s+(?:for\s+you|it\s+fits(?:\s+you)?)|por\s+qu[eé]\s+encaja(?:\s+contigo)?)\s*[:：\-–—]?\s*/gim,
      ''
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getWritingQualityBlock(salesLang) {
  if (salesLang === 'en') {
    return `**TEXT QUALITY (critical for sales):**
- Spelling/grammar OK — no typos, no glued words.
- Natural WhatsApp chat — short lines, fragments OK; NOT a formal letter or brochure.
- At most ONE emoji or :) every 3–4 messages — never every reply, never two in one.
- NEVER sound like: «I offer you the following investment options. A villa costs… It is suitable for…»
- DO sound like: «Great! Found a few around Marbella Villa for 2.5M — solid for long-term rental Want details?»
- Do not put a full stop at the end of every short line. Mix short phrases + a question. Light connectors (great / got it / then…).`;
  }
  if (salesLang === 'es') {
    return `**CALIDAD DEL TEXTO (crítico para ventas):**
- Ortografía correcta — sin faltas ni palabras pegadas.
- Chat WhatsApp natural — frases cortas; NO carta formal ni folleto.
- Un 🙂 o :) en etapas cálidas.
- NO: «Le ofrezco las siguientes opciones de inversión. Una villa cuesta…»
- SÍ: «Genial! Tengo opciones por Marbella Villa a 2,5M — buena para alquiler ¿Miramos?»
- No pongas punto al final de cada línea corta.`;
  }
  if (salesLang === 'de') {
    return `**TEXTQUALITÄT (kritisch für Verkauf):**
- Korrekte Rechtschreibung — keine Tippfehler.
- Natürlicher WhatsApp-Chat — kurze Zeilen, kein Behördendeutsch.
- Ein 🙂 oder :) in warmen Phasen.
- Kein Broschüren-Ton. Nicht nach jedem kurzen Satz einen Punkt. Frage am Ende.`;
  }
  if (salesLang === 'fr') {
    return `**QUALITÉ DU TEXTE (critique pour la vente):**
- Orthographe correcte — pas de fautes ni mots collés.
- Chat WhatsApp naturel — phrases courtes, pas une lettre formelle.
- Un 🙂 ou :) aux étapes chaleureuses.
- Pas de ton brochure. Pas de point à la fin de chaque courte ligne.`;
  }
  if (salesLang === 'pl') {
    return `**JAKOŚĆ TEKSTU (krytyczne dla sprzedaży):**
- Poprawna ortografia — bez literówek.
- Naturalny czat WhatsApp — krótkie linie, nie formalny list.
- Jeden 🙂 lub :) na ciepłych etapach.
- Bez tonu ulotki. Bez kropki na końcu każdej krótkiej linii.`;
  }
  if (salesLang === 'nl') {
    return `**TEKSTKWALITEIT (kritisch voor verkoop):**
- Correcte spelling — geen typfouten.
- Natuurlijke WhatsApp-chat — korte regels, geen formele brief.
- Eén 🙂 of :) in warme fasen.
- Geen brochure-toon. Geen punt aan het eind van elke korte regel.`;
  }
  return `**КАЧЕСТВО ТЕКСТА (критично для продаж):**
- Без орфографических ошибок и «склеенных» слов.
- Пиши НАСТОЯЩИМ русским — без транслита («баджет», «проперти» — нельзя).
- Тон WhatsApp с другом, НЕ робот и НЕ call-центр: короткие строки, обрывки норм; не ставь точку в конце каждой короткой реплики подряд.
- ПЛОХО: «Я предлагаю вам следующие варианты инвестиций. Вилла стоит 2.5 миллиона евро. Она подходит для долгосрочной аренды.»
- ХОРОШО: «Отлично! Нашёл варианты около Марбельи Вилла за 2.5М — сильный вариант под долгосрочную аренду Хотите подробнее?»
- На приветствии и редких ack («Отлично») — иногда один 🙂 или :), максимум раз в 3–4 ответа. Не в каждом сообщении. Лёгкие связки: отлично / понял / тогда…
- Не читай лекцию про «почему виллы для инвестиций», если клиент просто продолжает подбор.`;
}

function formatModelReply(data) {
  let messageContent = data.choices?.[0]?.message?.content || '';
  while (messageContent.includes('</think>')) {
    messageContent = messageContent.split('</think>').pop().trim();
  }
  messageContent = messageContent.replace(/<\/?redacted_reasoning>/g, '').trim();
  messageContent = messageContent.replace(/^#{1,6}\s+/gm, '');
  messageContent = messageContent.replace(/\*\*\*([^*]+)\*\*\*/g, '*$1*');
  messageContent = messageContent.replace(/\*\*([^*]+)\*\*/g, '*$1*');
  messageContent = messageContent.replace(/^\s*\*\s+/gm, '• ');
  messageContent = messageContent.replace(/^[-=]{3,}$/gm, '');
  return polishReply(messageContent);
}

async function callAI(messages, tierLabel) {
  const model = resolveGptModel(process.env.AI_MODEL || AI_MODEL);
  const temperature = Math.min(
    1,
    Math.max(0, parseFloat(process.env.AI_TEMPERATURE || '0.55') || 0.55)
  );
  const outerAttempts = Math.min(
    4,
    Math.max(1, parseInt(process.env.AI_CHAT_OUTER_RETRIES, 10) || 2)
  );
  let lastError;

  for (let attempt = 1; attempt <= outerAttempts; attempt++) {
    try {
      const response = await chatCompletions(
        {
          model,
          messages,
          // На повторе чуть короче — быстрее проходит при загруженном провайдере
          max_tokens: attempt === 1 ? 2048 : 1400,
          temperature
        },
        {
          purpose: 'chat',
          label: attempt === 1 ? tierLabel : `${tierLabel}-r${attempt}`,
          // Внутренние ретраи провайдера уже есть; здесь ловим empty reply
          maxAttempts: attempt === 1 ? undefined : 2,
        }
      );
      const text = formatModelReply(response.data);
      if (!text) {
        const emptyErr = new Error('empty model reply');
        emptyErr.code = 'AI_EMPTY_REPLY';
        throw emptyErr;
      }
      return text;
    } catch (err) {
      lastError = err;
      const status = err.response?.status;
      const retryable =
        err.code === 'AI_EMPTY_REPLY' ||
        err.code === 'AI_RATE_LIMIT' ||
        err.code === 'ECONNABORTED' ||
        err.code === 'ETIMEDOUT' ||
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        /timeout|socket hang up|empty model|Network Error/i.test(String(err.message || ''));
      if (!retryable || attempt >= outerAttempts) break;
      const waitMs = Math.min(6000, 700 * attempt + Math.floor(Math.random() * 500));
      console.warn(
        `⚠️ callAI [${tierLabel}] retry ${attempt}/${outerAttempts} in ${waitMs}ms (${err.code || status || err.message})`
      );
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastError;
}

function listingCopyLang(lang) {
  const l = String(lang || 'en').toLowerCase().slice(0, 2);
  if (['ru', 'en', 'es', 'de', 'fr', 'pl', 'nl', 'it', 'pt', 'tr', 'uk'].includes(l)) return l;
  return 'en';
}

function listingIntroForLang(lang, typeLabel, area, budgetNote) {
  const typeBit = typeLabel ? (
    lang === 'es' ? ` de ${typeLabel}` :
    lang === 'fr' ? ` (${typeLabel})` :
    lang === 'ru' || lang === 'uk' ? ` (${typeLabel})` :
    ` (${typeLabel})`
  ) : '';
  const areaBit = area ? (
    lang === 'es' ? ` en ${area}` :
    lang === 'fr' ? ` à ${area}` :
    lang === 'pl' ? ` w ${area}` :
    lang === 'pt' ? ` em ${area}` :
    lang === 'it' ? ` a ${area}` :
    lang === 'ru' || lang === 'uk' ? ` в ${area}` :
    ` in ${area}`
  ) : '';
  if (lang === 'es') return `Aquí tienes opciones${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'de') return `Hier sind passende Optionen${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'fr') return `Voici des options${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'pl') return `Oto opcje${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'nl') return `Hier zijn passende opties${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'it') return `Ecco alcune opzioni${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'pt') return `Aqui estão algumas opções${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'tr') return `İşte bazı seçenekler${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'uk') return `Ось варіанти${typeBit}${areaBit}${budgetNote}:`;
  if (lang === 'ru') return `Вот варианты${typeBit}${areaBit}${budgetNote}:`;
  return `Here are some options${typeBit}${areaBit}${budgetNote}:`;
}

function listingCloserForLang(lang) {
  if (lang === 'es') return '¿Cuál te encaja más o qué ajustamos?';
  if (lang === 'de') return 'Welcher passt besser, oder was sollen wir anpassen?';
  if (lang === 'fr') return 'Lequel vous convient le mieux, ou que faut-il ajuster ?';
  if (lang === 'pl') return 'Która bliższa, albo co skorygujemy?';
  if (lang === 'nl') return 'Welke past beter, of wat passen we aan?';
  if (lang === 'it') return 'Quale ti sta meglio, o cosa sistemiamo?';
  if (lang === 'pt') return 'Qual fica mais perto, ou o que ajustamos?';
  if (lang === 'tr') return 'Hangisi daha uygun, yoksa neyi değiştirelim?';
  if (lang === 'uk') return 'Який ближчий, або що підкоригуємо?';
  if (lang === 'ru') return 'Какой ближе, или что скорректируем?';
  return 'Which feels closest, or what should we adjust?';
}

/** Подборка строго из каталога, если модель снова путает тип или дублирует ссылки. */
function buildDeterministicListingsReply(urls, lang, dialog, avoidUrls = [], fallbackMeta = {}) {
  const copyLang = listingCopyLang(lang);
  const salesLang = copyLang;
  const wanted = dialog.propertyTypes || [];
  const avoidKeys = new Set(
    (avoidUrls || []).map((u) =>
      String(u || '')
        .toLowerCase()
        .replace(/\/+$/, '')
    )
  );

  /** Объекты, реально попавшие в последний собранный список (для заголовка «типы»). */
  let shownItems = [];
  const collectLines = (typeFilter) => {
    const lines = [];
    const seen = new Set();
    // Точный запрошенный тип (вилла) — выше «ближайших альтернатив» (дом/таунхаус)
    const exactRank = (raw) => {
      if (!wanted.length) return 0;
      const it = findItemByUrl(raw);
      return it && itemMatchesPropertyTypes(it, wanted) ? 0 : 1;
    };
    const ranked = [...(urls || [])].sort((a, b) => {
      const ex = exactRank(a) - exactRank(b);
      if (ex) return ex;
      const aAvoid = avoidKeys.has(String(a || '').toLowerCase().replace(/\/+$/, '')) ? 1 : 0;
      const bAvoid = avoidKeys.has(String(b || '').toLowerCase().replace(/\/+$/, '')) ? 1 : 0;
      return aAvoid - bAvoid;
    });
    shownItems = [];
    const { itemMatchesRegions } = require('./catalog-regions');
    const { itemMatchesBusinessSectors } = require('./business-sectors');
    const wantedRegions = dialog.macroRegions || [];

    for (const raw of ranked) {
      const item = findItemByUrl(raw);
      if (!item) continue;
      // Проданное / зарезервированное никогда не показываем
      if (!isListingAvailable(item)) continue;
      if (wantedRegions.length && !itemMatchesRegions(item, wantedRegions)) continue;
      if (typeFilter.length && !itemMatchesPropertyTypes(item, typeFilter)) continue;
      if (
        dialog.businessSectors?.length &&
        !dialog.businessSectorIsOther &&
        !itemMatchesBusinessSectors(item, dialog.businessSectors)
      ) {
        continue;
      }
      const localized = getLocalizedItem(item, lang);
      let share = fallbackMeta.canonicalSiteOnly
        ? localized.url || item.url || ''
        : getShareUrl(item, lang);
      if (share && !/^https?:\/\//i.test(share) && /^\/?(?:[a-z]{2}\/)?property\//i.test(share)) {
        share = `https://housetenerife.eu/${String(share).replace(/^\/+/, '')}`;
      }
      if (
        fallbackMeta.canonicalSiteOnly &&
        !/^https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?property\/[a-z0-9-]+\/?$/i.test(
          share
        )
      ) {
        // Fallback to share URL before skipping the card entirely.
        const alt = getShareUrl(item, lang);
        if (
          alt &&
          /^https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?property\/[a-z0-9-]+\/?$/i.test(alt)
        ) {
          share = alt;
        } else {
          continue;
        }
      }
      if (!share || seen.has(share)) continue;
      seen.add(share);
      const loc = localized;
      const desc = String(loc.factsLine || loc.description || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
      const price = loc.price || '';
      lines.push(
        `• *${loc.title || 'Object'}*${price ? ` — ${price}` : ''}\n${desc}${desc ? '\n' : ''}${share}`
      );
      shownItems.push(item);
      if (lines.length >= 5) break;
    }
    return lines;
  };

  let lines = collectLines(wanted);
  let usedTypeFamilyFallback = Boolean(fallbackMeta.usedLastResortTypeFallback);
  if (!lines.length && wanted.length) {
    const { expandLastResortPropertyTypes } = require('./property-types');
    const broadened = [
      ...wanted,
      ...expandLastResortPropertyTypes(wanted),
      ...require('./property-types').expandSoftPropertyTypes(wanted)
    ];
    lines = collectLines([...new Set(broadened)]);
    if (lines.length) usedTypeFamilyFallback = true;
  }
  if (!lines.length) {
    // Последний шаг — только «семья» запроса: вилла/дом/квартира не получают бизнес и землю
    lines = collectLines(typeFamilyFor(wanted));
  }

  if (!lines.length) return '';

  const { formatDetectedTypes, getItemPropertyCategories } = require('./property-types');
  // Заголовок описывает ТОЛЬКО показанные объекты (раньше брались все найденные URL)
  const resultCats = [];
  const wantedFamily = typeFamilyFor(wanted);
  for (const item of shownItems) {
    for (const c of getItemPropertyCategories(item)) {
      if (wantedFamily.length && !wantedFamily.includes(c)) continue;
      if (!resultCats.includes(c)) resultCats.push(c);
    }
    if (resultCats.length >= 4) break;
  }
  const typeLabel = resultCats.length
    ? formatDetectedTypes(resultCats, copyLang)
    : dialog.propertyTypeLabel || '';
  const area = dialog.microAreaLabel || dialog.regionLabel || '';
  const budgetNote = dialog.ignoreBudget
    ? copyLang === 'es'
      ? ' (sin límite de precio)'
      : copyLang === 'de'
        ? ' (ohne Preislimit)'
        : copyLang === 'fr'
          ? ' (sans limite de prix)'
          : copyLang === 'pl'
            ? ' (bez limitu ceny)'
            : copyLang === 'nl'
              ? ' (geen prijslimiet)'
              : copyLang === 'it'
                ? ' (senza limite di prezzo)'
                : copyLang === 'pt'
                  ? ' (sem limite de preço)'
                  : copyLang === 'ru' || copyLang === 'uk'
                    ? ' (без ограничения цены)'
                    : ' (any price)'
    : '';

  // Предупреждение «точного типа нет» — только если среди показанных реально нет точного типа
  if (wanted.length && shownItems.length) {
    usedTypeFamilyFallback = !shownItems.some((it) => itemMatchesPropertyTypes(it, wanted));
  }

  let intro = listingIntroForLang(copyLang, typeLabel, area, budgetNote);

  if (usedTypeFamilyFallback) {
    const typeWarn =
      salesLang === 'es'
        ? 'En esta región no hay fichas del tipo exacto pedido; estas son las alternativas residenciales más cercanas del catálogo:'
        : salesLang === 'en'
          ? 'There are no exact-type listings in this region; these are the nearest residential alternatives from the catalog:'
          : salesLang === 'de'
            ? 'In dieser Region gibt es keine Objekte des exakten Typs; dies sind die nächsten Wohn-Alternativen aus dem Katalog:'
            : salesLang === 'fr'
              ? 'Pas de fiches du type exact dans cette région ; voici les alternatives résidentielles les plus proches du catalogue :'
              : salesLang === 'pl'
                ? 'W tym regionie nie ma ofert dokładnego typu; to najbliższe alternatywy mieszkaniowe z katalogu:'
                : salesLang === 'nl'
                  ? 'In deze regio zijn er geen objecten van het exacte type; dit zijn de dichtstbijzijnde woonalternatieven uit de catalogus:'
                  : 'В этом регионе нет объектов точного запрошенного типа; вот ближайшее жильё из каталога:';
    intro = `${typeWarn}\n\n${intro}`;
  }

  if (fallbackMeta.usedBudgetFallback) {
    const warning =
      salesLang === 'es'
        ? 'Cerca de su presupuesto hay poca oferta exacta; estas son las opciones más cercanas (más baratas y más caras).'
        : salesLang === 'en'
          ? 'Exact matches around your budget are scarce; these are the closest options (both under and over).'
          : salesLang === 'de'
            ? 'Genau passend zu Ihrem Budget gibt es wenig; dies sind die nächsten Optionen (günstiger und teurer).'
            : salesLang === 'fr'
              ? 'Peu d’options exactes autour de votre budget ; voici les plus proches (moins cher et plus cher).'
              : salesLang === 'pl'
                ? 'Mało dokładnych opcji wokół budżetu; to najbliższe oferty (tańsze i droższe).'
                : salesLang === 'nl'
                  ? 'Weinig exacte opties rond uw budget; dit zijn de dichtstbijzijnde (goedkoper en duurder).'
                  : 'Точных вариантов вокруг вашего бюджета мало — вот ближайшие (и дешевле, и дороже).';
    intro = `${warning}\n\n${intro}`;
  }

  const closer = listingCloserForLang(copyLang);

  return `${intro}\n\n${lines.join('\n\n')}\n\n${closer}`;
}

function replyNeedsCatalogForce(reply, wantedTypes) {
  return (
    !hasValidCatalogPropertyLinks(reply) ||
    hasInventedHtLinks(reply) ||
    hasDuplicatePropertyUrls(reply) ||
    hasMismatchedPropertyTypeUrls(reply, wantedTypes) ||
    hasMismatchedListingPrices(reply) ||
    hasMismatchedListingLabels(reply)
  );
}

/** Для бизнеса/коммерции не доверяем модели связку title↔цена↔URL — только каталог. */
function wantsStrictCatalogListings(dialog) {
  const types = dialog?.propertyTypes || [];
  return types.some((t) => t === 'business' || t === 'commercial' || t === 'land');
}

function countValidCatalogPropertyLinks(text) {
  const re =
    /https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?property\/[a-z0-9\-]+\/?/gi;
  const matches = String(text || '').match(re) || [];
  return new Set(matches.map((u) => u.toLowerCase().replace(/\/+$/, ''))).size;
}

/** Считает только ссылки, которые реально разрешаются в запись локального каталога. */
function countKnownCatalogPropertyLinks(text) {
  const re =
    /https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?property\/[a-z0-9\-]+\/?/gi;
  const matches = String(text || '').match(re) || [];
  const ids = new Set();
  for (const url of matches) {
    const item = findItemByUrl(url);
    if (item) ids.add(String(item.id || url).toLowerCase());
  }
  return ids.size;
}

/**
 * В webchat подборка всегда пересобирается из каталога. Так модель не может
 * выдать выдуманные названия/цены, одну ссылку на несколько карточек или
 * подставить главную страницу вместо карточки объекта.
 */
function webchatListingsNeedCatalogReply(reply) {
  const described = countDescribedListingCards(reply);
  if (!described) return false;
  if (described >= 2) return true;

  const known = countKnownCatalogPropertyLinks(reply);
  const syntactic = countValidCatalogPropertyLinks(reply);
  const hasHomepageLink =
    /https?:\/\/(?:www\.)?housetenerife\.eu\/(?:[a-z]{2}\/)?(?=$|[\s),.;])/i.test(
      String(reply || '')
    );
  return (
    known < described ||
    syntactic !== known ||
    hasHomepageLink ||
    hasInventedHtLinks(reply) ||
    hasDuplicatePropertyUrls(reply) ||
    hasMismatchedListingPrices(reply) ||
    hasMismatchedListingLabels(reply)
  );
}

function extractRequestedBedroomCount(text) {
  const source = String(text || '').toLowerCase();
  const numeric = source.match(
    /\b([1-9])\s*[-–]?\s*(?:bed(?:room)?s?|спальн\w*|dormitorio\w*|schlafzimmer|chambre\w*|sypialni\w*|slaapkamer\w*)/i
  );
  if (numeric) return Number(numeric[1]);
  const englishWord = source.match(/\b(one|two|three|four|five)\s*[-–]?\s*bed(?:room)?s?\b/i);
  if (!englishWord) return null;
  return { one: 1, two: 2, three: 3, four: 4, five: 5 }[englishWord[1]] || null;
}

function getCatalogItemBedroomCount(item) {
  if (!item) return null;
  const explicitBlob = [item.title, item.description]
    .filter(Boolean)
    .join(' | ');
  const explicit = explicitBlob.match(
    /(\d+)\s*[-–]?\s*(?:bed(?:room)?s?|спальн\w*|dormitorio\w*|schlafzimmer|chambre\w*|sypialni\w*|slaapkamer\w*)/i
  );
  if (explicit) return Number(explicit[1]);

  const blob = [
    item.overview,
    ...(item.overviews ? Object.values(item.overviews) : []),
  ]
    .filter(Boolean)
    .join(' | ');
  const labeled = blob.match(
    /(\d+)\s*\|\s*(?:Rooms?|Bedrooms?|Комнат\w*|Habitacion(?:es)?|Schlafzimmer|Chambres?|Sypialni\w*|Slaapkamers?)/i
  );
  return labeled ? Number(labeled[1]) : null;
}

/**
 * Count listing cards described in a reply. A card is a line/block that has a
 * property-like label and a price. General budget sentences must not count.
 */
function countDescribedListingCards(text) {
  const blocks = String(text || '')
    .split(/\n\s*\n|\n(?=\s*(?:[•*\-]|\d+[.)]))/)
    .map((s) => s.trim())
    .filter(Boolean);
  const propertyHint =
    /apartament|апартамент|квартир|villa|вилл|piso|wohnung|appartement|maison|дом\b|house\b|penthouse|студи|duplex|дуплекс|townhouse|таунхаус/i;
  const priceHint = /(?:€\s*[\d.,]+|[\d.,]+\s*(?:€|eur)\b)/i;
  const cardMarker = /^(?:[•*\-]|\d+[.)])\s*/;
  return blocks.filter(
    (block) => priceHint.test(block) && (cardMarker.test(block) || propertyHint.test(block))
  ).length;
}

/**
 * A shortlist is invalid when it describes N catalog options but links fewer
 * than N of them. One valid URL somewhere in the answer is not enough.
 */
function shortlistMissesPerObjectLinks(reply, catalogUrls = []) {
  const described = countDescribedListingCards(reply);
  if (described < 2) return false;
  const available = new Set(
    (catalogUrls || [])
      .map((url) => String(url || '').trim().toLowerCase().replace(/\/+$/, ''))
      .filter(Boolean)
  ).size;
  if (!available) return false;
  const required = Math.min(described, available, 5);
  return countValidCatalogPropertyLinks(reply) < required;
}

function buildLanguageSafetyReply(lang) {
  const code = String(lang || '').toLowerCase().slice(0, 2);
  const byLang = {
    ru: 'Извините, я не смог корректно сформировать ответ. Повторите, пожалуйста, последний вопрос — отвечу только по-русски.',
    uk: 'Вибачте, я не зміг коректно сформувати відповідь. Повторіть, будь ласка, останнє запитання — відповім лише українською.',
    en: 'Sorry, I could not format that reply correctly. Please repeat your last question — I will reply in English only.',
    es: 'Perdón, no pude formular bien la respuesta. Repita su última pregunta; responderé únicamente en español.',
    de: 'Entschuldigung, ich konnte die Antwort nicht korrekt formulieren. Bitte wiederholen Sie Ihre letzte Frage; ich antworte nur auf Deutsch.',
    fr: 'Désolé, je n’ai pas pu formuler correctement la réponse. Répétez votre dernière question ; je répondrai uniquement en français.',
    pl: 'Przepraszam, nie udało mi się poprawnie przygotować odpowiedzi. Proszę powtórzyć ostatnie pytanie — odpowiem wyłącznie po polsku.',
    nl: 'Sorry, ik kon het antwoord niet correct formuleren. Herhaal uw laatste vraag; ik antwoord uitsluitend in het Nederlands.',
    it: 'Mi dispiace, non sono riuscito a formulare correttamente la risposta. Ripeta l’ultima domanda; risponderò solo in italiano.',
    pt: 'Desculpe, não consegui formular corretamente a resposta. Repita a última pergunta; responderei apenas em português.',
    tr: 'Teşekkür ederim. Lütfen son sorunuzu tekrarlayın; yalnızca Türkçe yanıt vereceğim.',
  };
  return byLang[code] || byLang.en;
}

/** Модель иногда копирует «коридор €800k–€1.2M / ±26%» из внутренних подсказок — вырезаем. */
function stripBudgetBandTalkFromReply(text) {
  let out = String(text || '');
  // «в коридоре €800,000—€1,200,000» / «в коридоре цены …»
  out = out.replace(
    /\s*в\s+коридор[еа]?\s*(?:цены\s*)?(?:±\s*\d+\s*%\s*)?€?[\d\s.,]+(?:\s*[—–−\-]\s*€?[\d\s.,]+)?/gi,
    ''
  );
  out = out.replace(
    /(?:±\s*\d+\s*%|banda\s*±\s*\d+\s*%|(?:price\s+)?band\s*(?:of\s*)?±\s*\d+\s*%|within\s+(?:about\s+)?±\s*\d+\s*%|around\s*±\s*\d+\s*%|en\s+torno\s+a\s*±\s*\d+\s*%|коридоре?\s*±\s*\d+\s*%)[^.!\n,]*/gi,
    ''
  );
  out = out.replace(
    /(?:Price band|Preiskorridor|Fourchette|Przedział|Prijsband|Rango)\s*~?€[\d\s.,]+(?:\s*[—–−\-]\s*€?[\d\s.,]+)?[^.!\n]*/gi,
    ''
  );
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+—\s+—/g, ' —');
  out = out.replace(/([^\s—])\s*—/g, '$1 —').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/** Подборка с ценами/типами жилья, но без реальных URL каталога — галлюцинация модели. */
function replyLooksLikeInventedListings(reply) {
  if (!reply || hasValidCatalogPropertyLinks(reply)) return false;
  const priceHits = (String(reply).match(/(?:€|eur)\s*[\d.,]+|[\d.,]+\s*(?:€|eur)/gi) || [])
    .length;
  const listingHints =
    /apartament|апартамент|квартир|villa|вилл|piso|wohnung|appartement|maison|дом\b|house\b|penthouse|студи/i.test(
      reply
    );
  return priceHits >= 2 && listingHints;
}

function buildHonestNoCatalogReply(lang, dialog) {
  const salesLang = normalizeSalesLang(lang);
  const typeLabel = dialog.propertyTypeLabel || '';
  const area = dialog.microAreaLabel || dialog.regionLabel || '';
  if (salesLang === 'es') {
    return (
      `Ahora mismo en el catálogo de House Tenerife no hay fichas${typeLabel ? ` de ${typeLabel}` : ''}` +
      `${area ? ` en ${area}` : ''} con enlace disponible bajo esos parámetros.\n\n` +
      `¿Ajustamos zona, presupuesto o tipo — o miramos otra región del catálogo?`
    );
  }
  if (salesLang === 'en') {
    return (
      `Right now the House Tenerife catalog has no${typeLabel ? ` ${typeLabel}` : ''} listings` +
      `${area ? ` in ${area}` : ''} with links for those parameters.\n\n` +
      `Shall we adjust area, budget or type — or look at another catalog region?`
    );
  }
  if (salesLang === 'de') {
    return (
      `Im House-Tenerife-Katalog gibt es derzeit keine${typeLabel ? ` ${typeLabel}-` : ' '}` +
      `Objekte${area ? ` in ${area}` : ''} mit Link zu diesen Parametern.\n\n` +
      `Zone, Budget oder Typ anpassen — oder eine andere Katalogregion ansehen?`
    );
  }
  if (salesLang === 'fr') {
    return (
      `Pour l’instant le catalogue House Tenerife n’a pas de fiches` +
      `${typeLabel ? ` (${typeLabel})` : ''}${area ? ` à ${area}` : ''} avec lien pour ces critères.\n\n` +
      `On ajuste zone, budget ou type — ou une autre région du catalogue ?`
    );
  }
  if (salesLang === 'pl') {
    return (
      `W katalogu House Tenerife nie ma teraz ofert` +
      `${typeLabel ? ` (${typeLabel})` : ''}${area ? ` w ${area}` : ''} z linkiem dla tych parametrów.\n\n` +
      `Skorygujemy strefę, budżet lub typ — albo inną region katalogu?`
    );
  }
  if (salesLang === 'nl') {
    return (
      `In de House Tenerife-catalogus zijn er nu geen` +
      `${typeLabel ? ` ${typeLabel}` : ''} objecten` +
      `${area ? ` in ${area}` : ''} met link voor die parameters.\n\n` +
      `Zone, budget of type aanpassen — of een andere catalogusregio bekijken?`
    );
  }
  return (
    `В каталоге House Tenerife сейчас нет карточек` +
    `${typeLabel ? ` (${typeLabel})` : ''}${area ? ` в ${area}` : ''} со ссылкой под эти параметры.\n\n` +
    `Скорректируем район, бюджет или тип — или посмотрим другой регион каталога?`
  );
}

function buildAskBudgetInsteadOfListingsReply(lang, dialog) {
  const salesLang = normalizeSalesLang(lang);
  const invest = dialog?.isInvestment;
  const needsGreeting =
    dialog?.stage === 'FIRST_CONTACT' ||
    dialog?.userTurns <= 1 ||
    Boolean(dialog?.needsGreeting);
  const byLang = {
    ru: invest
      ? needsGreeting
        ? 'Приветствую! Максим, House Tenerife. Какой у вас размер инвестиций?'
        : 'Какой у вас размер инвестиций?'
      : needsGreeting
        ? 'Приветствую! Максим, House Tenerife. На какой бюджет в € ориентируемся?'
        : 'На какой бюджет в € ориентируемся?',
    es: invest
      ? needsGreeting
        ? '¡Hola! Soy Maxim, House Tenerife. ¿Cuál es el tamaño de su inversión en €?'
        : '¿Cuál es el tamaño de su inversión en €?'
      : needsGreeting
        ? '¡Hola! Soy Maxim, House Tenerife. ¿En qué rango de presupuesto en € nos orientamos?'
        : '¿En qué rango de presupuesto en € nos orientamos?',
    en: invest
      ? needsGreeting
        ? 'Hi! I’m Maxim, House Tenerife. What’s your investment size in €?'
        : 'What’s your investment size in €?'
      : needsGreeting
        ? 'Hi! I’m Maxim, House Tenerife. What budget range in € should we use?'
        : 'What budget range in € should we use?',
    de: invest
      ? needsGreeting
        ? 'Hallo! Ich bin Maxim, House Tenerife. Welche Investitionshöhe in € haben Sie?'
        : 'Welche Investitionshöhe in € haben Sie?'
      : needsGreeting
        ? 'Hallo! Ich bin Maxim, House Tenerife. An welchem Budgetrahmen in € sollen wir uns orientieren?'
        : 'An welchem Budgetrahmen in € sollen wir uns orientieren?',
    fr: invest
      ? needsGreeting
        ? 'Bonjour! Je suis Maxim, House Tenerife. Quelle est la taille de votre investissement en €?'
        : 'Quelle est la taille de votre investissement en €?'
      : needsGreeting
        ? 'Bonjour! Je suis Maxim, House Tenerife. Sur quelle fourchette de budget en € nous orientons-nous?'
        : 'Sur quelle fourchette de budget en € nous orientons-nous?',
    pl: invest
      ? needsGreeting
        ? 'Dzień dobry! Nazywam się Maxim, House Tenerife. Jaki jest Państwa rozmiar inwestycji w €?'
        : 'Jaki jest Państwa rozmiar inwestycji w €?'
      : needsGreeting
        ? 'Dzień dobry! Nazywam się Maxim, House Tenerife. Na jaki budżet w € się orientujemy?'
        : 'Na jaki budżet w € się orientujemy?',
    nl: invest
      ? needsGreeting
        ? 'Hallo! Ik ben Maxim, House Tenerife. Wat is uw investeringsomvang in €?'
        : 'Wat is uw investeringsomvang in €?'
      : needsGreeting
        ? 'Hallo! Ik ben Maxim, House Tenerife. Welk budgetbereik in € gebruiken we?'
        : 'Welk budgetbereik in € gebruiken we?',
  };
  return byLang[salesLang] || byLang.en;
}

function replyRepeatsKnownBudgetQuestion(text) {
  const value = String(text || '');
  if (!/[?？]/.test(value)) return false;
  return /(?:what|which).{0,35}(?:budget|price range|investment size)|(?:budget|price range).{0,35}(?:should we use|are you considering|do you have)|какой.{0,30}(?:бюджет|размер инвестиц)|(?:бюджет|размер инвестиц).{0,30}(?:какой|уточните|подскажите)|(?:cu[aá]l|qu[eé]).{0,30}(?:presupuesto|inversi[oó]n)|(?:welch|wie hoch).{0,30}(?:budget|investitions)|(?:quelle|quel).{0,30}(?:budget|fourchette|investissement)|jaki.{0,30}(?:budżet|inwestycj)|welk.{0,30}(?:budget|prijsbereik)/i.test(value);
}

function buildNextQuestionAfterKnownBudget(lang, dialog) {
  const code = normalizeSalesLang(lang);
  const label = dialog?.budgetLabel || formatBudgetLabel(dialog?.budget, code) || '';
  const prefix = {
    ru: `Отлично${label ? ` — ориентир ${label}` : ', бюджет понятен'}.`,
    en: `Great${label ? ` — we’ll use ${label}` : ', the budget is clear'}.`,
    es: `Perfecto${label ? ` — tomamos ${label}` : ', el presupuesto está claro'}.`,
    de: `Perfekt${label ? ` — wir orientieren uns an ${label}` : ', der Budgetrahmen ist klar'}.`,
    fr: `Parfait${label ? ` — on part sur ${label}` : ', le budget est clair'}.`,
    pl: `Świetnie${label ? ` — przyjmujemy ${label}` : ', budżet jest jasny'}.`,
    nl: `Prima${label ? ` — we houden ${label} aan` : ', het budget is duidelijk'}.`,
  }[code] || `Great${label ? ` — we’ll use ${label}` : ', the budget is clear'}.`;
  const questions = {
    NEED_PURPOSE: {
      ru: 'Это для собственного проживания или как инвестиция?',
      en: 'Is this for your own stay, or as an investment?',
      es: '¿Es para vivir usted o como inversión?',
      de: 'Ist das für den Eigenbedarf oder als Investment?',
      fr: 'Est-ce pour y vivre ou comme investissement ?',
      pl: 'To zakup dla siebie czy jako inwestycja?',
      nl: 'Is dit voor eigen gebruik of als investering?',
    },
    NEED_REGION: {
      ru: 'Какой регион рассматриваете: Тенерифе, Дубай, Ибица, Марбелья или другой?',
      en: 'Which region should we focus on: Tenerife, Dubai, Ibiza, Marbella, or another one?',
      es: '¿En qué región nos centramos: Tenerife, Dubái, Ibiza, Marbella u otra?',
      de: 'Welche Region passt: Teneriffa, Dubai, Ibiza, Marbella oder eine andere?',
      fr: 'Quelle région visez-vous : Tenerife, Dubaï, Ibiza, Marbella ou une autre ?',
      pl: 'Na jakim regionie się skupiamy: Teneryfa, Dubaj, Ibiza, Marbella czy innym?',
      nl: 'Op welke regio richten we ons: Tenerife, Dubai, Ibiza, Marbella of een andere?',
    },
    NEED_PROPERTY_TYPE: {
      ru: 'Что предпочитаете: виллу, финку, дом или апартаменты?',
      en: 'What do you prefer: a villa, finca, house, or apartment?',
      es: '¿Qué prefiere: villa, finca, casa o apartamento?',
      de: 'Was bevorzugen Sie: Villa, Finca, Haus oder Apartment?',
      fr: 'Que préférez-vous : villa, finca, maison ou appartement ?',
      pl: 'Co Państwo wolą: willę, fincę, dom czy apartament?',
      nl: 'Wat heeft uw voorkeur: villa, finca, huis of appartement?',
    },
    NEED_FUNDS_NOW: {
      ru: 'Покупка полностью за свои средства или нужна ипотека?',
      en: 'Would this be fully cash-funded, or would you need a mortgage?',
      es: '¿La compra sería al contado o necesitaría hipoteca?',
      de: 'Erfolgt der Kauf aus Eigenmitteln oder benötigen Sie eine Finanzierung?',
      fr: 'L’achat serait comptant ou avec un prêt ?',
      pl: 'Zakup za środki własne czy z kredytem?',
      nl: 'Wordt het volledig uit eigen middelen betaald, of is een hypotheek nodig?',
    },
    NEED_TIMELINE: {
      ru: 'Когда планируете покупку?',
      en: 'When are you planning to buy?',
      es: '¿Cuándo planea comprar?',
      de: 'Wann planen Sie den Kauf?',
      fr: 'Quand prévoyez-vous d’acheter ?',
      pl: 'Kiedy planują Państwo zakup?',
      nl: 'Wanneer wilt u kopen?',
    },
  };
  const fallback = {
    ru: 'Какой следующий критерий для вас важнее всего?',
    en: 'Which remaining preference matters most to you?',
    es: '¿Qué criterio restante es el más importante para usted?',
    de: 'Welches weitere Kriterium ist Ihnen am wichtigsten?',
    fr: 'Quel autre critère est le plus important pour vous ?',
    pl: 'Które pozostałe kryterium jest dla Państwa najważniejsze?',
    nl: 'Welk ander criterium is voor u het belangrijkst?',
  };
  const question = questions[dialog?.stage]?.[code] || fallback[code] || fallback.en;
  return `${prefix}\n\n${question}`;
}

function stripPropertyLinksKeepText(text) {
  return String(text || '')
    .replace(
      /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi,
      ''
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildProfileAnalysisSeed(profile) {
  const criteria = profile?.lastCriteria;
  if (!criteria) return null;
  const parts = [];
  if (criteria.purpose === 'investment') parts.push('purpose: investment');
  else if (criteria.purpose === 'living') parts.push('purpose: live in');
  if (criteria.propertyTypes?.length) {
    parts.push(`property type: ${criteria.propertyTypes.join(', ')}`);
  }
  if (criteria.regions?.length) parts.push(`region: ${criteria.regions.join(', ')}`);
  const budget = criteria.budget;
  if (budget?.ignoreBudget) parts.push('any budget');
  else if (budget?.minPrice != null && budget?.maxPrice != null) {
    parts.push(`budget from ${budget.minPrice} to ${budget.maxPrice} EUR`);
  } else if (budget?.maxPrice != null) {
    parts.push(`budget up to ${budget.maxPrice} EUR`);
  } else if (budget?.minPrice != null) {
    parts.push(`budget from ${budget.minPrice} EUR`);
  }
  if (!parts.length) return null;
  return {
    sender: 'user',
    text: `[STRUCTURED USER PROFILE] ${parts.join('; ')}`,
    timestamp: 0,
    kind: 'profile_summary',
  };
}

/**
 * Один запрос к ИИ (без каскада 6× повторов). При 429 — сразу запасной ключ, если задан.
 * @param {Array<{sender:string,text:string}>} conversationHistory
 * @param {string} userLanguage
 * @param {{ chatId?: string, userProfile?: object }} [options]
 */
async function askAICore(conversationHistory, userLanguage = 'ru', options = {}) {
  const salesLangEarly = normalizeSalesLang(userLanguage);
  const dialogOpts = { chatId: options.chatId };
  let dialog = analyzeConversation(conversationHistory, userLanguage, dialogOpts);
  let userProfile = options.userProfile || null;
  let intentGate = null;
  let topicSummary = null;
  let analysisHistory = conversationHistory;
  if (options.chatId && !String(options.chatId).endsWith('@g.us')) {
    try {
      const previousProfile = getUserProfile(options.chatId);
      intentGate = evaluateIntentGate(
        conversationHistory,
        userLanguage,
        previousProfile?.topicObservation
      );
      const topicContext = prepareAndSaveTopicContext(
        options.chatId,
        conversationHistory,
        intentGate
      );
      conversationHistory = topicContext.history;
      analysisHistory = topicContext.analysisHistory;
      topicSummary = topicContext.summary;
      const profileSeed =
        intentGate.action !== 'new_topic' && intentGate.scenario !== 'support_other'
          ? buildProfileAnalysisSeed(previousProfile)
          : null;
      if (profileSeed) analysisHistory = [profileSeed, ...analysisHistory];
      // Критерии воронки — всегда по полной истории чата. analysisHistory может
      // быть урезан topic-memory (ложный start_topic) и тогда теряются villa/район.
      dialog = analyzeConversation(conversationHistory, userLanguage, dialogOpts);
      userProfile = updateUserProfileFromConversation(
        options.chatId,
        conversationHistory,
        dialog,
        userLanguage,
        { topicObservation: intentGate }
      );
      console.log(
        `🧭 Gate ${options.chatId}: ${intentGate.action} / ${intentGate.scenario} / ${intentGate.reason}`
      );
    } catch (e) {
      console.warn(`⚠️ Не удалось обновить профиль ${options.chatId}:`, e.message);
    }
  }
  const aiNotConfigured =
    salesLangEarly === 'es'
      ? 'El servicio de IA no está configurado: define AI_API_KEY y reinicia el bot.'
      : salesLangEarly === 'en'
        ? 'AI service is not configured: set AI_API_KEY and restart the bot.'
        : 'Сервис ИИ не настроен: задайте AI_API_KEY в Railway Variables и перезапустите бота.';

  if (!AI_API_KEY || !String(AI_API_KEY).trim()) {
    return aiNotConfigured;
  }

  try {
    const salesLang = normalizeSalesLang(userLanguage);
    const {
      messages,
      catalogUrls,
      catalogUsedBudgetFallback,
      catalogUsedAreaFallback,
      catalogUsedLastResortTypeFallback
    } = await buildPromptParts(
      conversationHistory,
      userLanguage,
      'full',
      {
        userProfile,
        intentGate,
        topicSummary,
        analysisHistory,
        chatId: options.chatId,
        pagePropertyUrl: options.pagePropertyUrl || '',
        pagePropertyTitle: options.pagePropertyTitle || '',
        catchUpPendingCount: options.catchUpPendingCount || 0,
      }
    );
    let reply = await callAI(messages, 'chat');
    if (dialog.stage === 'NEED_BUSINESS_SECTOR') {
      const {
        buildBusinessSectorAskReply,
        replySkipsBusinessSectorAsk,
      } = require('./business-sectors');
      if (replySkipsBusinessSectorAsk(reply)) {
        console.warn('⚠️ Этап сферы бизнеса — фиксированный вопрос со всеми направлениями');
        reply = buildBusinessSectorAskReply(salesLang);
      }
    }
    if (hasUnsupportedDelayedListingPromise(reply)) {
      console.warn('⚠️ AI обещал отправить подборку позже — переписываю ответ без отложенного обещания');
      reply = await callAI(
        [
          ...messages,
          { role: 'assistant', content: reply },
          {
            role: 'user',
            content:
              'Перепиши последний ответ. Нельзя обещать отправить варианты позже, через пару минут или через 90 секунд. Если критерии достаточны — дай подборку объектов прямо сейчас из доступного каталога. Если критериев недостаточно — задай один следующий вопрос. Кратко, WhatsApp-стиль. Весь ответ строго на языке диалога (без смеси языков). Копируй URL только из блока каталога (формат /property/slug/), никогда не выдумывай /objekt/ID.'
          }
        ],
        'chat-no-delay-rewrite'
      );
    }
    const { userAsksForOtherListings, userStartsFreshSearch } = require('./property-interest');
    const lastUserForFocus = String(
      [...conversationHistory].reverse().find((m) => m.sender === 'user')?.text || ''
    );
    const pageFocusAsk =
      Boolean(options.pagePropertyUrl) &&
      !userStartsFreshSearch(lastUserForFocus) &&
      !userAsksForOtherListings(lastUserForFocus);
    const listingStage =
      !pageFocusAsk &&
      !dialog.hasPropertyInterest &&
      !dialog.wantsPhotos &&
      (dialog.stage === 'SHOW_LISTINGS' ||
        ((dialog.wantsPropertyLinks ||
          (dialog.stage === 'REFINE' && dialog.wantsListings)) &&
          (dialog.hasBudget || dialog.ignoreBudget) &&
          Boolean(dialog.readyForListings || dialog.financeReadyForListings || dialog.ignoreBudget)));
    const postPickStage = Boolean(
      dialog.hasPropertyInterest &&
        /^(PROPERTY_SELECTED|NEED_FUNDS_NOW|NEED_MORTGAGE|FINANCE_DOCUMENTS|FINANCE_DOCUMENTS_CASH|OFFER_MANAGER_CALL|PROPERTY_CLOSING)$/i.test(
          String(dialog.stage || '')
        )
    );
    const recentUrls = collectRecentPropertyUrls(conversationHistory);
    let urlsForRepair = Array.isArray(catalogUrls) ? [...catalogUrls] : [];
    const fallbackMeta = {
      usedBudgetFallback: Boolean(catalogUsedBudgetFallback),
      usedAreaFallback: Boolean(catalogUsedAreaFallback),
      usedLastResortTypeFallback: Boolean(catalogUsedLastResortTypeFallback)
    };
    const replyHasPropertyLink = /housetenerife\.eu[^.\s]*\/property\//i.test(reply);
  // Чужой тип / дубли / выдумки / чужой регион — даже если этап ещё не SHOW_LISTINGS
    const replyHasWrongRegion =
      Boolean(dialog.macroRegions?.length) &&
      replyHasPropertyLink &&
      (() => {
        const { itemMatchesRegions } = require('./catalog-regions');
        const re = /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi;
        const urls = String(reply).match(re) || [];
        if (!urls.length) return false;
        return urls.some((u) => {
          const item = findItemByUrl(u);
          return item && !itemMatchesRegions(item, dialog.macroRegions);
        });
      })();

    const badTypeOrLinks =
      (Boolean(dialog.propertyTypes?.length) &&
        replyHasPropertyLink &&
        replyNeedsCatalogForce(reply, dialog.propertyTypes)) ||
      (wantsStrictCatalogListings(dialog) &&
        replyHasPropertyLink &&
        (hasMismatchedListingPrices(reply) ||
          hasMismatchedListingLabels(reply) ||
          hasMismatchedPropertyTypeUrls(reply, dialog.propertyTypes))) ||
      replyHasWrongRegion;

    // Готовый бизнес / коммерция: всегда пересобираем карточки из каталога (анти-галлюцинации)
    // НО после выбора конкретного объекта — не возвращаемся к новой подборке
    const forceStrictCatalog =
      !postPickStage &&
      wantsStrictCatalogListings(dialog) &&
      (listingStage || replyHasPropertyLink || dialog.wantsListings || dialog.wantsPropertyLinks);

    // «Дай ссылки» / подборка без карточек — нельзя отсылать только на общий сайт
    const websiteOnlyNoCards =
      (dialog.wantsPropertyLinks || listingStage) &&
      !hasValidCatalogPropertyLinks(reply) &&
      /(?:на\s+наш(?:ем)?\s+сайт|на\s+сайте|раздел\s+с\s+недвижим|housetenerife\.eu(?!\/(?:[a-z]{2}\/)?property)|look(?:ing)?\s+(?:at\s+)?(?:our\s+)?(?:web)?site|on\s+our\s+(?:web)?site|en\s+nuestro\s+sitio|auf\s+unserer\s+(?:web)?seite|sur\s+notre\s+site)/i.test(
        reply
      );

    const inventedListings =
      (listingStage || dialog.wantsPropertyLinks || dialog.wantsListings) &&
      replyLooksLikeInventedListings(reply);

    const admitsNoLinks =
      (dialog.wantsPropertyLinks || listingStage) &&
      !hasValidCatalogPropertyLinks(reply) &&
      /(?:no\s+dispongo|no\s+tengo\s+(?:fichas|enlaces)|sin\s+enlaces|don'?t\s+have\s+(?:the\s+)?links?|no\s+links?\s+available|нет\s+(?:точных\s+)?(?:ссылок|карточек)|не\s+могу\s+(?:дать|скинуть)\s+ссылк)/i.test(
        reply
      );

    if (
      (hasInventedHtLinks(reply) ||
        badTypeOrLinks ||
        forceStrictCatalog ||
        websiteOnlyNoCards ||
        inventedListings ||
        admitsNoLinks ||
        hasUnsupportedDelayedListingPromise(reply) ||
        ((listingStage || dialog.wantsPropertyLinks) && !urlsForRepair.length)) &&
      !urlsForRepair.length
    ) {
      const budget = dialog.ignoreBudget
        ? { minPrice: null, maxPrice: null }
        : dialog.budget && (dialog.budget.minPrice != null || dialog.budget.maxPrice != null)
          ? dialog.budget
          : extractBudgetRange(dialog.allUserText);
      const priceTarget = dialog.ignoreBudget ? null : derivePriceTarget(budget);
      const fallback = searchForContext(
        buildCatalogSearchQuery(conversationHistory) || dialog.allUserText,
        8,
        {
          minPrice: budget.minPrice,
          maxPrice: budget.maxPrice,
          priceTarget,
          propertyTypes: dialog.propertyTypes,
          businessSectors: dialog.businessSectors,
          macroRegions: dialog.macroRegions,
          microAreaGroupIds: dialog.microAreaGroupIds || [],
          microDetection: dialog.microAreas,
          lang: userLanguage,
          contextText: dialog.allUserText,
          allowBudgetFallback: true,
          allowTypeFamilyFallback: true
        }
      );
      urlsForRepair = Array.isArray(fallback.urls) ? fallback.urls : [];
      fallbackMeta.usedBudgetFallback = Boolean(fallback.usedBudgetFallback);
      fallbackMeta.usedAreaFallback = Boolean(fallback.usedAreaFallback);
      fallbackMeta.usedLastResortTypeFallback = Boolean(fallback.usedLastResortTypeFallback);
    }

    const catalogUrlCount = countValidCatalogPropertyLinks(reply);
    const tooFewListings =
      listingStage &&
      urlsForRepair.length >= 3 &&
      catalogUrlCount > 0 &&
      catalogUrlCount < Math.min(3, urlsForRepair.length);

    const missingRequiredLinks =
      (listingStage || dialog.wantsPropertyLinks) &&
      urlsForRepair.length > 0 &&
      (!hasValidCatalogPropertyLinks(reply) || hasUnsupportedDelayedListingPromise(reply));

    const needsListingLinks =
      urlsForRepair.length > 0 &&
      (missingRequiredLinks ||
        forceStrictCatalog ||
        ((listingStage ||
          badTypeOrLinks ||
          websiteOnlyNoCards ||
          inventedListings ||
          admitsNoLinks ||
          dialog.wantsPropertyLinks ||
          tooFewListings) &&
          (replyNeedsCatalogForce(reply, dialog.propertyTypes) ||
            replyHasWrongRegion ||
            inventedListings ||
            admitsNoLinks ||
            tooFewListings ||
            hasUnsupportedDelayedListingPromise(reply))));

    if (needsListingLinks) {
      const safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        fallbackMeta
      );
      if (safe) {
        console.warn(
          tooFewListings
            ? `⚠️ AI дал ${catalogUrlCount} ссылк(и), в каталоге ${urlsForRepair.length} — дополняю до 3–5`
            : '⚠️ AI подборка с битыми/чужими/дублирующими ссылками — ответ из каталога'
        );
        reply = safe;
      } else {
        console.warn(
          '⚠️ AI подборка с битыми/чужими/дублирующими ссылками — переписываю из каталога'
        );
        const urlList = urlsForRepair.slice(0, 5).join('\n');
        reply = await callAI(
          [
            ...messages,
            { role: 'assistant', content: reply },
            {
              role: 'user',
              content:
                `Rewrite: include 3–5 property options NOW. Copy ONLY these exact housetenerife.eu /property/… URLs from the catalog (never invent /objekt/123 or other paths). Each option MUST use a different URL. Keep the requested property type only (${dialog.propertyTypeLabel || 'as in criteria'}). Never substitute apartments for business/villas.\n${urlList}\nKeep the entire reply in the dialog language only (no language mixing). WhatsApp style.`
            }
          ],
          'chat-force-listings'
        );
      }
    } else if (
      (listingStage || dialog.wantsPropertyLinks || inventedListings || admitsNoLinks) &&
      !urlsForRepair.length &&
      (inventedListings ||
        admitsNoLinks ||
        dialog.wantsPropertyLinks ||
        (listingStage && !hasValidCatalogPropertyLinks(reply)))
    ) {
      console.warn('⚠️ Каталог пуст по критериям — честный ответ без выдуманных объектов');
      reply = buildHonestNoCatalogReply(userLanguage, dialog);
    }
    if (replyMismatchesLanguage(reply, userLanguage)) {
      console.warn(
        `⚠️ AI ответ не на языке диалога (${userLanguage}) или с транслитом — переписываю`
      );
      reply = await callAI(
        [
          ...messages,
          { role: 'assistant', content: reply },
          { role: 'user', content: languageRewriteInstruction(userLanguage) }
        ],
        'chat-lang-rewrite'
      );
    }
    // Страховка: убрать иероглифы, если модель снова вставила CJK
    reply = stripUnexpectedScripts(reply);
    const lastUserMsg =
      [...(conversationHistory || [])].reverse().find((m) => m.sender === 'user')?.text || '';
    reply = repairPropertyUrlsInText(
      fixPhoneticTransliterations(
        sanitizeListingWhyLabels(
          softenRoboticPunctuation(
            mirrorUserEmojiInReply(
              maybeAddWarmSmiley(
                stripBudgetBandTalkFromReply(sanitizeDelayedListingPromise(reply)),
                salesLang,
                dialog.stage,
                {
                  history: conversationHistory,
                }
              ),
              lastUserMsg,
              { force: isEmojiOnlyMessage(lastUserMsg) }
            ),
            dialog.stage
          )
        ),
        salesLang
      ),
      userLanguage,
      urlsForRepair,
      { wantedTypes: dialog.propertyTypes || [], avoidUrls: recentUrls }
    );
    // Жёсткий гард: без бюджета нельзя отдавать карточки/ссылки (даже если модель выдумала)
    if (!dialog.hasBudget && !dialog.ignoreBudget) {
      const clientSentOwnLink = /housetenerife\.eu[^.\s]*\/property\//i.test(lastUserMsg);
      if (!clientSentOwnLink) {
        const hadListingLeak =
          /housetenerife\.eu[^.\s]*\/property\//i.test(reply) ||
          replyLooksLikeInventedListings(reply);
        if (hadListingLeak) {
          console.warn('⚠️ Ответ с объектами без бюджета — вырезаю ссылки и прошу бюджет');
          reply = stripPropertyLinksKeepText(reply);
          const stillLooksLikeListings =
            replyLooksLikeInventedListings(reply) ||
            (/(?:€|eur)\s*[\d.,]+/i.test(reply) &&
              /(?:вилл|апартамент|объект|вариант|listing|villa|apartment)/i.test(reply));
          const alreadyAsksBudget =
            /(?:бюджет|размер инвестиций|budget|inversión|investissement)/i.test(reply) &&
            !/(?:housetenerife\.eu|http)/i.test(reply);
          if (stillLooksLikeListings && !alreadyAsksBudget) {
            reply = buildAskBudgetInsteadOfListingsReply(userLanguage, dialog);
          } else if (!alreadyAsksBudget && !/Максим|Maxim|House Tenerife/i.test(reply)) {
            reply = buildAskBudgetInsteadOfListingsReply(userLanguage, dialog);
          }
        }
      }
    }
    // После выбора объекта — запрет новой подборки (даже если модель/старый hint снова её выдал)
    if (postPickStage) {
      const linkCount = countValidCatalogPropertyLinks(reply);
      const looksLikeNewShortlist =
        linkCount >= 2 ||
        /выше бюджета|сверх бюджета|over budget|superan el presupuesto|Вот варианты|Here are the options|Estas son las opciones/i.test(
          reply
        );
      if (looksLikeNewShortlist) {
        console.warn('⚠️ После выбора объекта — вырезаю новую подборку, оставляю воронку покупки');
        reply = stripPropertyLinksKeepText(reply)
          .replace(
            /(?:В указанном бюджете|Точных вариантов|Exact matches|Cerca de su presupuesto)[^\n]*\n*/gi,
            ''
          )
          .replace(/(?:Вот варианты|Here are the options|Estas son las opciones)[^\n]*\n*/gi, '')
          .trim();
        if (!reply || reply.length < 40) {
          const confirm =
            salesLang === 'es'
              ? 'Perfecto, anoté su elección. ¿Le preparo el checklist de documentos o prefiere una llamada de 10–15 min con el manager para la visita y la solicitud?'
              : salesLang === 'en'
                ? 'Great — I’ve noted your pick. Shall I prepare the document checklist, or would you prefer a 10–15 min call with the manager for a viewing and purchase request?'
                : 'Отлично, зафиксировал ваш выбор. Подготовить чек-лист документов или удобнее созвон 10–15 мин с менеджером для просмотра и заявки на покупку?';
          reply = confirm;
        }
      }
    }

    // Абсолютный финальный гард: у КАЖДОЙ описанной карточки должна быть
    // отдельная ссылка. Раньше одна ссылка делала весь ответ «валидным».
    if (
      !postPickStage &&
      (dialog.hasBudget || dialog.ignoreBudget) &&
      shortlistMissesPerObjectLinks(reply, urlsForRepair)
    ) {
      const described = countDescribedListingCards(reply);
      const linked = countValidCatalogPropertyLinks(reply);
      const safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        fallbackMeta
      );
      if (safe) {
        console.warn(
          `⚠️ В подборке ${described} объектов, но только ${linked} ссылк(и) — заменяю на карточки «объект + URL»`
        );
        reply = safe;
      }
    }

    if (listingStage) {
      reply = stripNonCatalogUrls(reply);
    }

    // Финальный жёсткий гард для готового бизнеса: текст и ссылки не могут
    // расходиться со сферой, которую выбрал клиент.
    const replyHasWrongBusinessSector =
      Boolean(dialog.businessSectors?.length) &&
      !dialog.businessSectorIsOther &&
      (() => {
        const { itemMatchesBusinessSectors } = require('./business-sectors');
        const re =
          /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi;
        const urls = String(reply).match(re) || [];
        return urls.some((u) => {
          const item = findItemByUrl(u);
          return item && !itemMatchesBusinessSectors(item, dialog.businessSectors);
        });
      })();

    if (replyHasWrongBusinessSector && urlsForRepair.length) {
      const safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        fallbackMeta
      );
      if (safe) {
        console.warn('⚠️ Подборка заменена: ссылки не совпадали с выбранной сферой бизнеса');
        reply = safe;
      }
    }

    // Финальный предохранитель: тип/дубли/чужой регион/цены после починки
    if (
      urlsForRepair.length > 0 &&
      (listingStage ||
        badTypeOrLinks ||
        forceStrictCatalog ||
        websiteOnlyNoCards ||
        dialog.wantsPropertyLinks) &&
      (forceStrictCatalog ||
        replyHasWrongBusinessSector ||
        replyNeedsCatalogForce(reply, dialog.propertyTypes) ||
        (() => {
          if (!dialog.macroRegions?.length) return false;
          const { itemMatchesRegions } = require('./catalog-regions');
          const re =
            /https?:\/\/(?:www\.)?housetenerife\.eu(?:\/[a-z]{2})?\/property\/[^\s<>\])"'}]+/gi;
          const urls = String(reply).match(re) || [];
          return urls.some((u) => {
            const item = findItemByUrl(u);
            return item && !itemMatchesRegions(item, dialog.macroRegions);
          });
        })())
    ) {
      const safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        fallbackMeta
      );
      if (safe) {
        console.warn('⚠️ Подборка заменена на каталог (тип/дубли ссылок)');
        reply = safe;
      }
    }

    // Правило №1 перед самой отправкой: готовый ответ обязан быть на языке
    // клиента. Эта проверка идёт ПОСЛЕ всех каталоговых и текстовых правок.
    if (replyMismatchesLanguage(reply, userLanguage)) {
      console.warn(`⚠️ Финальный язык ответа не ${userLanguage} — блокирую отправку и переписываю`);
      try {
        const rewritten = await callAI(
          [
            ...messages,
            { role: 'assistant', content: reply },
            { role: 'user', content: languageRewriteInstruction(userLanguage) },
          ],
          'chat-final-language-guard'
        );
        reply = repairPropertyUrlsInText(
          fixPhoneticTransliterations(stripUnexpectedScripts(rewritten), userLanguage),
          userLanguage,
          urlsForRepair,
          { wantedTypes: dialog.propertyTypes || [], avoidUrls: recentUrls }
        );
      } catch (e) {
        console.warn('⚠️ Финальная языковая перезапись не удалась:', e.message);
      }
      if (replyMismatchesLanguage(reply, userLanguage)) {
        console.error(`🛑 Ответ на неверном языке заблокирован (${userLanguage})`);
        // Если воронка готова к подборке — лучше отдать каталог, чем «could not format».
        const readyForCatalogFallback =
          !postPickStage &&
          (dialog.hasBudget || dialog.ignoreBudget) &&
          (dialog.financeReadyForListings || dialog.ignoreBudget || listingStage);
        if (readyForCatalogFallback && !urlsForRepair.length) {
          const budget = dialog.ignoreBudget
            ? { minPrice: null, maxPrice: null }
            : dialog.budget && (dialog.budget.minPrice != null || dialog.budget.maxPrice != null)
              ? dialog.budget
              : extractBudgetRange(dialog.allUserText);
          const fallback = searchForContext(
            buildCatalogSearchQuery(conversationHistory) || dialog.allUserText,
            8,
            {
              minPrice: budget.minPrice,
              maxPrice: budget.maxPrice,
              priceTarget: dialog.ignoreBudget ? null : derivePriceTarget(budget),
              propertyTypes: dialog.propertyTypes,
              businessSectors: dialog.businessSectors,
              macroRegions: dialog.macroRegions,
              microAreaGroupIds: dialog.microAreaGroupIds || [],
              microDetection: dialog.microAreas,
              lang: userLanguage,
              contextText: dialog.allUserText,
              allowBudgetFallback: true,
              allowTypeFamilyFallback: true,
            }
          );
          urlsForRepair = Array.isArray(fallback.urls) ? fallback.urls : [];
          fallbackMeta.usedBudgetFallback = Boolean(fallback.usedBudgetFallback);
          fallbackMeta.usedAreaFallback = Boolean(fallback.usedAreaFallback);
          fallbackMeta.usedLastResortTypeFallback = Boolean(
            fallback.usedLastResortTypeFallback
          );
        }
        let catalogFallback =
          readyForCatalogFallback && urlsForRepair.length
            ? buildDeterministicListingsReply(
                urlsForRepair,
                userLanguage,
                dialog,
                recentUrls,
                { ...fallbackMeta, canonicalSiteOnly: true }
              )
            : '';
        if (!catalogFallback && readyForCatalogFallback && urlsForRepair.length) {
          catalogFallback = buildDeterministicListingsReply(
            urlsForRepair,
            userLanguage,
            dialog,
            recentUrls,
            { ...fallbackMeta, canonicalSiteOnly: false }
          );
        }
        // Детерминированная подборка на целевом языке — доверяем билдеру
        // (заголовки карточек могут содержать ES «Villa en…»).
        reply = catalogFallback || buildLanguageSafetyReply(userLanguage);
      }
    }

    // Модель не имеет права снова спрашивать уже названный бюджет.
    // Это финальный детерминированный guard, а не только рекомендация в prompt.
    if (dialog.hasBudget && replyRepeatsKnownBudgetQuestion(reply)) {
      console.warn('⚠️ Повторный вопрос о известном бюджете заменён следующим шагом воронки');
      reply = buildNextQuestionAfterKnownBudget(userLanguage, dialog);
    }

    // Перезапись языка тоже не имеет права оставить несколько карточек с
    // одной ссылкой.
    if (
      !postPickStage &&
      (dialog.hasBudget || dialog.ignoreBudget) &&
      shortlistMissesPerObjectLinks(reply, urlsForRepair)
    ) {
      const safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        fallbackMeta
      );
      if (safe && !replyMismatchesLanguage(safe, userLanguage)) {
        reply = safe;
      }
    }

    // Онлайн-чат: любая подборка из нескольких объектов формируется только из
    // реальных записей каталога. Промпт модели здесь не является защитой:
    // финальный ответ не может содержать выдуманные карточки или ссылку на главную.
    // Не форсируем «пустой каталог», пока воронка ещё не готова к подборке (нет бюджета/финансов).
    if (
      String(options.chatId || '').startsWith('web:') &&
      !postPickStage &&
      (dialog.hasBudget || dialog.ignoreBudget) &&
      (dialog.financeReadyForListings || dialog.ignoreBudget) &&
      webchatListingsNeedCatalogReply(reply)
    ) {
      const requestedBedrooms = extractRequestedBedroomCount(dialog.allUserText);
      if (!urlsForRepair.length || requestedBedrooms) {
        const budget = dialog.ignoreBudget
          ? { minPrice: null, maxPrice: null }
          : dialog.budget && (dialog.budget.minPrice != null || dialog.budget.maxPrice != null)
            ? dialog.budget
            : extractBudgetRange(dialog.allUserText);
        const fallback = searchForContext(
          buildCatalogSearchQuery(conversationHistory) || dialog.allUserText,
          requestedBedrooms ? 30 : 8,
          {
            minPrice: budget.minPrice,
            maxPrice: budget.maxPrice,
            priceTarget: dialog.ignoreBudget ? null : derivePriceTarget(budget),
            propertyTypes: dialog.propertyTypes,
            businessSectors: dialog.businessSectors,
            macroRegions: dialog.macroRegions,
            microAreaGroupIds: dialog.microAreaGroupIds || [],
            microDetection: dialog.microAreas,
            lang: userLanguage,
            contextText: dialog.allUserText,
            allowBudgetFallback: true,
            allowTypeFamilyFallback: true,
          }
        );
        urlsForRepair = Array.isArray(fallback.urls) ? fallback.urls : [];
        fallbackMeta.usedBudgetFallback = Boolean(fallback.usedBudgetFallback);
        fallbackMeta.usedAreaFallback = Boolean(fallback.usedAreaFallback);
        fallbackMeta.usedLastResortTypeFallback = Boolean(
          fallback.usedLastResortTypeFallback
        );
      }
      if (requestedBedrooms) {
        urlsForRepair = urlsForRepair.filter(
          (url) => getCatalogItemBedroomCount(findItemByUrl(url)) === requestedBedrooms
        );
      }

      let safe = buildDeterministicListingsReply(
        urlsForRepair,
        userLanguage,
        dialog,
        recentUrls,
        { ...fallbackMeta, canonicalSiteOnly: true }
      );
      // EN/локали без urls.en иногда дают relative/share URL — не режем всю подборку.
      if (!safe && urlsForRepair.length) {
        safe = buildDeterministicListingsReply(
          urlsForRepair,
          userLanguage,
          dialog,
          recentUrls,
          { ...fallbackMeta, canonicalSiteOnly: false }
        );
      }
      if (!safe) {
        const budget = dialog.ignoreBudget
          ? { minPrice: null, maxPrice: null }
          : dialog.budget && (dialog.budget.minPrice != null || dialog.budget.maxPrice != null)
            ? dialog.budget
            : extractBudgetRange(dialog.allUserText);
        const loose = searchForContext(
          buildCatalogSearchQuery(conversationHistory) || dialog.allUserText,
          8,
          {
            minPrice: budget.minPrice,
            maxPrice: budget.maxPrice,
            priceTarget: dialog.ignoreBudget ? null : derivePriceTarget(budget),
            propertyTypes: dialog.propertyTypes,
            businessSectors: dialog.businessSectors,
            macroRegions: dialog.macroRegions,
            microAreaGroupIds: [],
            microDetection: null,
            lang: userLanguage,
            contextText: dialog.allUserText,
            allowBudgetFallback: true,
            allowTypeFamilyFallback: true,
          }
        );
        const looseUrls = Array.isArray(loose.urls) ? loose.urls : [];
        if (looseUrls.length) {
          safe = buildDeterministicListingsReply(
            looseUrls,
            userLanguage,
            dialog,
            recentUrls,
            { ...fallbackMeta, canonicalSiteOnly: false, usedAreaFallback: true }
          );
        }
      }
      if (safe) {
        console.warn(
          '⚠️ Webchat-подборка заменена на проверенные карточки каталога с отдельной ссылкой у каждого объекта'
        );
        reply = safe;
      } else {
        console.warn('⚠️ Webchat-подборка заблокирована: нет реальных карточек каталога');
        reply = buildHonestNoCatalogReply(userLanguage, dialog);
      }
    }

    if (options.chatId) {
      try {
        recordTopicAssistantReply(options.chatId, reply);
      } catch (e) {
        console.warn(`⚠️ Не удалось сохранить ответ в теме ${options.chatId}:`, e.message);
      }
    }
    return reply;
  } catch (error) {
    const status = error.response?.status;
    console.error('ai-service:', status || error.code || error.message);

    if (error.code === 'AI_KEY_MISSING') {
      return aiNotConfigured;
    }
    if (status === 401) {
      return salesLangEarly === 'es'
        ? 'Error de autorización de IA: revisa AI_API_KEY.'
        : salesLangEarly === 'en'
          ? 'AI authorization error: check AI_API_KEY.'
          : 'Ошибка авторизации ИИ: проверьте AI_API_KEY в Railway Variables.';
    }
    if (status === 402) {
      return (
        salesLangEarly === 'es'
          ? 'Sin crédito en la cuenta de IA (402). Prueba OpenRouter free.'
          : salesLangEarly === 'en'
            ? 'AI account has no credit (402). Try OpenRouter free.'
            : 'На счёте ИИ нет средств (402). Пополните OpenRouter и проверьте AI_API_KEY / AI_MODEL=openai/gpt-4.1-mini в Railway Variables.'
      );
    }
    if (status === 429 || error.code === 'AI_RATE_LIMIT') {
      return salesLangEarly === 'es'
        ? 'Límite de peticiones a la IA (429). Espera un minuto.'
        : salesLangEarly === 'en'
          ? 'AI rate limit (429). Wait a minute or switch provider.'
          : 'Лимит запросов к ИИ (429). Подождите минуту или проверьте баланс OpenRouter (GPT).';
    }

    // При таймауте / сети / 5xx / пустом ответе — один компактный повтор
    const msg = String(error.message || '');
    const statusRetry = status === 500 || status === 502 || status === 503 || status === 504;
    if (
      error.code === 'ECONNABORTED' ||
      error.code === 'ETIMEDOUT' ||
      error.code === 'AI_EMPTY_REPLY' ||
      statusRetry ||
      msg.includes('timeout') ||
      msg.includes('empty model') ||
      msg.includes('socket hang up')
    ) {
      try {
        console.warn('⚠️ ai-service: compact retry after transient failure');
        const { messages, catalogUrls } = await buildPromptParts(
          conversationHistory,
          userLanguage,
          'compact',
          {
            userProfile,
            intentGate,
            topicSummary,
            analysisHistory,
            chatId: options.chatId,
            pagePropertyUrl: options.pagePropertyUrl || '',
            pagePropertyTitle: options.pagePropertyTitle || '',
          }
        );
        const retryReply = await callAI(messages, 'chat-retry');
        const salesLangRetry = normalizeSalesLang(userLanguage);
        const lastUserRetry =
          [...(conversationHistory || [])].reverse().find((m) => m.sender === 'user')?.text || '';
        let repairedRetry = repairPropertyUrlsInText(
          fixPhoneticTransliterations(
            sanitizeListingWhyLabels(
              softenRoboticPunctuation(
                mirrorUserEmojiInReply(
                  maybeAddWarmSmiley(
                    sanitizeDelayedListingPromise(stripUnexpectedScripts(retryReply)),
                    salesLangRetry,
                    dialog.stage,
                    { history: conversationHistory }
                  ),
                  lastUserRetry,
                  { force: isEmojiOnlyMessage(lastUserRetry) }
                ),
                dialog.stage
              )
            ),
            salesLangRetry
          ),
          userLanguage,
          catalogUrls,
          {
            wantedTypes: dialog.propertyTypes || []
          }
        );
        const retryRecentUrls = collectRecentPropertyUrls(conversationHistory);
        if (
          (dialog.hasBudget || dialog.ignoreBudget) &&
          shortlistMissesPerObjectLinks(repairedRetry, catalogUrls)
        ) {
          const safeRetry = buildDeterministicListingsReply(
            catalogUrls,
            userLanguage,
            dialog,
            retryRecentUrls
          );
          if (safeRetry) {
            console.warn(
              '⚠️ Retry описал несколько объектов без ссылки у каждого — заменяю на каталог'
            );
            repairedRetry = safeRetry;
          }
        }
        if (replyMismatchesLanguage(repairedRetry, userLanguage)) {
          console.error(`🛑 Retry на неверном языке заблокирован (${userLanguage})`);
          let retryUrls = Array.isArray(catalogUrls) ? [...catalogUrls] : [];
          if (
            !retryUrls.length &&
            (dialog.hasBudget || dialog.ignoreBudget) &&
            (dialog.financeReadyForListings || dialog.ignoreBudget)
          ) {
            const budget = dialog.ignoreBudget
              ? { minPrice: null, maxPrice: null }
              : dialog.budget && (dialog.budget.minPrice != null || dialog.budget.maxPrice != null)
                ? dialog.budget
                : extractBudgetRange(dialog.allUserText);
            const fallback = searchForContext(
              buildCatalogSearchQuery(conversationHistory) || dialog.allUserText,
              8,
              {
                minPrice: budget.minPrice,
                maxPrice: budget.maxPrice,
                priceTarget: dialog.ignoreBudget ? null : derivePriceTarget(budget),
                propertyTypes: dialog.propertyTypes,
                businessSectors: dialog.businessSectors,
                macroRegions: dialog.macroRegions,
                microAreaGroupIds: dialog.microAreaGroupIds || [],
                microDetection: dialog.microAreas,
                lang: userLanguage,
                contextText: dialog.allUserText,
                allowBudgetFallback: true,
                allowTypeFamilyFallback: true,
              }
            );
            retryUrls = Array.isArray(fallback.urls) ? fallback.urls : [];
          }
          const safeLangRetry = retryUrls.length
            ? buildDeterministicListingsReply(
                retryUrls,
                userLanguage,
                dialog,
                retryRecentUrls,
                { canonicalSiteOnly: true }
              )
            : '';
          repairedRetry = safeLangRetry || buildLanguageSafetyReply(userLanguage);
        }
        if (options.chatId) {
          try {
            recordTopicAssistantReply(options.chatId, repairedRetry);
          } catch (e) {
            console.warn(`⚠️ Не удалось сохранить retry в теме ${options.chatId}:`, e.message);
          }
        }
        return repairedRetry;
      } catch (retryErr) {
        console.error('ai-service retry:', retryErr.message);
      }
    }

    return salesLangEarly === 'es'
      ? 'No pude obtener respuesta de la IA. Inténtalo de nuevo en un minuto.'
      : salesLangEarly === 'en'
        ? 'Could not get an AI reply. Please try again in a minute.'
        : 'Не удалось получить ответ от ИИ. Попробуйте ещё раз через минуту.';
  }
}

/**
 * Публичная точка входа. Поверх askAICore:
 *  1) вопрос про язык («Do you speak English?») — отвечаем коротко и ДО воронки, без подборки;
 *  2) защитная live-проверка: ссылка на «Продано» не уходит клиенту (кэш, fail-open).
 */
async function askAI(conversationHistory, userLanguage = 'ru', options = {}) {
  const history = Array.isArray(conversationHistory) ? conversationHistory : [];
  let lastIdx = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.sender === 'user') {
      lastIdx = i;
      break;
    }
  }
  const lastText = lastIdx >= 0 ? String(history[lastIdx].text || '') : '';
  const {
    detectLanguageQuestion,
    buildLanguageAnswer,
    buildLanguageFollowUp,
    prependLanguageAnswer,
    stripListingDump,
  } = require('./language-question');
  const lq = lastIdx >= 0 ? detectLanguageQuestion(lastText) : { asked: false };

  let workHistory = history;
  let languageAnswer = '';
  let followUp = '';
  if (lq.asked) {
    languageAnswer = buildLanguageAnswer(userLanguage, { askedLangs: lq.askedLangs });
    // Воронка видит сообщение без фразы про язык
    workHistory = history.map((m, i) => (i === lastIdx ? { ...m, text: lq.rest } : m));
    let known = { hasType: false, hasBudget: false, hasPurpose: false };
    try {
      known = analyzeConversation(lq.only ? history.slice(0, lastIdx) : workHistory, userLanguage);
    } catch {
      /* ignore */
    }
    followUp = buildLanguageFollowUp(userLanguage, {
      hasCriteria: Boolean(known.hasType || known.hasBudget),
      hasPurpose: Boolean(known.hasPurpose),
    });
    if (lq.only) return prependLanguageAnswer(languageAnswer, followUp);
  }

  let reply = await askAICore(workHistory, userLanguage, options);

  if (lq.asked) {
    let body = reply;
    if (!lq.wantsListings) body = stripListingDump(body);
    // Пустой/только вводный ответ → мягкий следующий шаг воронки
    if (!String(body || '').trim()) body = followUp;
    return prependLanguageAnswer(languageAnswer, body);
  }

  try {
    reply = await guardUnavailableListings(reply, {
      lastUserText: lastText,
      pagePropertyUrl: options.pagePropertyUrl || '',
      userLanguage,
      rerun: () => askAICore(workHistory, userLanguage, options),
    });
  } catch (e) {
    console.warn('⚠️ guardUnavailableListings:', e.message);
  }
  return reply;
}

/** Убирает из ответа ссылки на проданные/зарезервированные объекты (кроме присланных клиентом). */
async function guardUnavailableListings(reply, ctx = {}) {
  const { extractPropertyUrls, dropListingBlocks } = require('./reply-guards');
  const { verifyListingUrlsAvailable } = require('./property-live-fetch');
  const urls = extractPropertyUrls(reply);
  if (!urls.length) return reply;

  const clientBlob = `${ctx.lastUserText || ''} ${ctx.pagePropertyUrl || ''}`.toLowerCase();
  const slugOf = (u) => (String(u).match(/\/property\/([^/?#\s]+)/i) || [])[1]?.toLowerCase() || '';
  const candidates = urls.filter((u) => {
    const slug = slugOf(u);
    return !(slug && clientBlob.includes(slug));
  });
  if (!candidates.length) return reply;

  const { blocked } = await verifyListingUrlsAvailable(candidates);
  if (!blocked.length) return reply;
  console.warn(
    `⚠️ В ответе были недоступные объекты (${blocked.map((b) => `${b.availability}:${b.url}`).join(', ')}) — убираю`
  );

  let cleaned = dropListingBlocks(reply, blocked.map((b) => b.url));
  if (!extractPropertyUrls(cleaned).length && ctx.rerun) {
    // Все карточки были проданы: runtime-пометка уже исключает их из поиска — пересобираем ответ
    try {
      const again = await ctx.rerun();
      const check = await verifyListingUrlsAvailable(
        extractPropertyUrls(again).filter((u) => {
          const slug = slugOf(u);
          return !(slug && clientBlob.includes(slug));
        })
      );
      cleaned = dropListingBlocks(again, check.blocked.map((b) => b.url));
    } catch (e) {
      console.warn('⚠️ guardUnavailableListings rerun:', e.message);
    }
  }
  if (!String(cleaned || '').trim()) {
    const { buildLanguageFollowUp } = require('./language-question');
    return buildLanguageFollowUp(ctx.userLanguage || 'en', { hasCriteria: true, hasPurpose: true });
  }
  return cleaned;
}

/** Короткая проверка для Telegram /ai и мониторинга. */
async function checkAIHealth() {
  const model = resolveGptModel(process.env.AI_MODEL || AI_MODEL);
  const apiKey = process.env.AI_API_KEY || AI_API_KEY;
  const started = Date.now();

  if (!apiKey || !String(apiKey).trim()) {
    return {
      ok: false,
      code: 'AI_KEY_MISSING',
      message: 'AI_API_KEY не задан',
      model,
      latencyMs: 0
    };
  }

  let lastEmpty = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await chatCompletions(
        {
          model,
          messages: [{ role: 'user', content: 'Reply with one word only: ok' }],
          max_tokens: 128,
          temperature: 0
        },
        { purpose: 'chat', label: 'health-check', maxAttempts: 1, timeout: 60000 }
      );
      const usedModel = response.data?.model || model;
      const sample = formatModelReply(response.data);
      if (sample) {
        return {
          ok: true,
          model: usedModel,
          latencyMs: Date.now() - started,
          sample: sample.slice(0, 80)
        };
      }
      lastEmpty = true;
    } catch (error) {
      const status = error.response?.status;
      return {
        ok: false,
        code: error.code || (status ? `HTTP_${status}` : 'error'),
        message: apiErrorDetailFromResponse(error) || error.message,
        model,
        status,
        latencyMs: Date.now() - started
      };
    }
  }

  return {
    ok: false,
    code: 'EMPTY_REPLY',
    message:
      'Модель вернула пустой ответ. Проверьте AI_MODEL=openai/gpt-4.1-mini и перезапустите сервис.',
    model,
    latencyMs: Date.now() - started
  };
}

module.exports = {
  askAI,
  checkAIHealth,
  hasUnsupportedDelayedListingPromise,
  buildAskBudgetInsteadOfListingsReply,
  replyRepeatsKnownBudgetQuestion,
  buildNextQuestionAfterKnownBudget,
  buildProfileAnalysisSeed,
  countDescribedListingCards,
  countKnownCatalogPropertyLinks,
  shortlistMissesPerObjectLinks,
  webchatListingsNeedCatalogReply,
  extractRequestedBedroomCount,
  getCatalogItemBedroomCount,
  buildDeterministicListingsReply,
  buildLanguageSafetyReply,
  guardUnavailableListings,
};

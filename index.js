require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { Client, LocalAuth, Message, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const axios = require('axios');
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { getLanguageFromPhone, getTranslation, getCountryFromPhone } = require('./phone-utils');
const { askAI } = require('./ai-service');
const { enqueueForChat } = require('./chat-queue');
const {
  classifyObservedState,
  isDefinitiveLogoutReason,
  deriveAdminSessionStatus,
} = require('./whatsapp-session-state');
const {
  scheduleReplyBatch,
  REPLY_WAIT_MS,
  REPLY_BATCH_WAIT_MS,
  isMessageQueuedInBatch,
} = require('./reply-batch');
const {
  detectLanguageFromText,
  getLanguageName,
  resolveConversationLanguage,
} = require('./language-detector');
const { getSearchingListingsMessage } = require('./sales-localization');
const { registerAdminRoutes } = require('./admin-api');
const { setupAdminPanel, getAdminPanelStatus } = require('./admin-panel');
const { registerWebchatRoutes } = require('./webchat-api');
const { registerChecklistLeadRoutes } = require('./checklist-lead');
const {
  resolveMessageText,
  isPermanentNonText,
  extractReactionEmoji,
  trackEmptyBodyRetry,
  clearEmptyBodyRetry,
  exceededEmptyBodyRetries,
  MAX_EMPTY_BODY_RETRIES,
} = require('./message-body');
const {
  isVoiceMessage,
  isImageMessage,
  isImageWithDescription,
  containsLink,
  wantsManagerHandoff,
  buildVoiceReply,
  buildHandoffAskName,
  buildHandoffNameInvalid,
  buildHandoffReply,
  connectWithManager,
  setRecordHandoff,
  detectAffirmativeResponse,
  detectNegativeResponse,
  isBareCallAcceptance,
  shouldTrackCallOfferAfterReply,
  startHandoffFromCallAcceptance,
  formatCustomerPhone,
} = require('./manager-handoff');
const {
  describeIncomingWhatsAppPhoto,
  formatPhotoUserLine,
} = require('./photo-vision');
const {
  wantsPropertyPhotos,
  preparePropertyPhotosForSend,
} = require('./property-images');
const {
  getPendingHandoff,
  clearPendingHandoff,
  extractClientName,
  getPendingCallOffer,
  setPendingCallOffer,
  clearPendingCallOffer,
} = require('./handoff-pending');
const { analyzeConversation } = require('./dialog-context');
const { wantsEscalation } = require('./bot-core-rules');
const { recordHandoff, HANDOFF_PATH, touchHandoffActivity } = require('./handoff-leads');
const { upsertPurchaseRequestFromDialog, markPurchaseRequestCallRequested } = require('./purchase-requests');
const { recordClientMessage, CLIENTS_PATH } = require('./clients-store');
const {
  recordMessage: persistMessage,
  getMessages: getPersistedMessages,
  clearMessages: clearPersistedMessages,
  hasWaMessageId,
  hasSimilarUserMessage,
  listChatsAwaitingBotReply,
} = require('./conversation-store');
const {
  markNeedsCatchUp,
  clearNeedsCatchUp,
  setLastSync,
  listMarkedCatchUp,
  getSyncMeta,
} = require('./missed-catchup');
const { hydrateConversationHistory } = require('./conversation-history');
const { getDb, DB_PATH } = require('./db');
const { migrateFromJsonIfNeeded } = require('./db-migrate');
const { ensureFreshMortgageData } = require('./bank-mortgage-data');
const {
  setManagerWhatsAppSender,
  queueManagerDialogReport,
  loadFullHistory,
  managerWhatsAppChatId,
  reportsEnabled,
} = require('./manager-dialog-report');
const {
  maybeNotifyWebchatLead,
  getWebchatPanelPreview,
} = require('./webchat-lead-notify');

try {
  getDb();
  migrateFromJsonIfNeeded();
  console.log(`🗄️ SQLite: ${DB_PATH}`);
} catch (dbErr) {
  console.error('❌ SQLite init:', dbErr.message);
}
const {
  isAiDisabled,
  getChatSettings,
  setAiDisabled,
  getStickyDialogLanguage,
  setStickyDialogLanguage,
  clearStickyDialogLanguage,
} = require('./chat-settings');
const { offerSoftCallViaAi } = require('./index-handoff');
const { localizeUrlsInText } = require('./property-share');
const propertyPreviewRouter = require('./property-preview');
const telegramNotify = require('./telegram-notify');
const {
  getPuppeteerLaunchOptions,
  logPuppeteerDiagnostics,
  isPuppeteerProtocolTimeout,
} = require('./puppeteer-env');

const REPLY_IN_GROUPS =
  process.env.WHATSAPP_REPLY_IN_GROUPS !== '0' &&
  process.env.WHATSAPP_REPLY_IN_GROUPS !== 'false';
const GROUP_ONLY_MENTION =
  process.env.WHATSAPP_GROUP_ONLY_MENTION === '1' ||
  process.env.WHATSAPP_GROUP_ONLY_MENTION === 'true';

const BOT_REPLY_DELAY_MS = Math.max(
  0,
  parseInt(process.env.BOT_REPLY_DELAY_MS, 10) || 0
);
/** Фиксированная пауза перед сообщением со ссылками (не рандом 90–180 с). Env: LINK_MESSAGE_DELAY_MS */
const LINK_MESSAGE_DELAY_MS = Math.max(
  0,
  parseInt(process.env.LINK_MESSAGE_DELAY_MS, 10) || 3000
);

setRecordHandoff(recordHandoff);
console.log(`📋 Лиды handoff (панель «Связь с менеджером»): ${HANDOFF_PATH}`);
console.log(`👤 Пользователи и чаты: SQLite (${DB_PATH}), legacy JSON: ${CLIENTS_PATH}`);
if (reportsEnabled()) {
  const mgrWa = managerWhatsAppChatId();
  console.log(
    mgrWa
      ? `📋 Отчёты главному менеджеру: WhatsApp ${mgrWa}`
      : '📋 Отчёты менеджеру: задайте MANAGER_REPORT_WHATSAPP в .env'
  );
} else {
  console.log('📋 Отчёты главному менеджеру выключены (MANAGER_DIALOG_REPORTS=0)');
}
if (telegramNotify.isConfigured()) {
  console.log('📱 Telegram: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID заданы (проверка при старте HTTP)');
} else {
  console.log('💡 Telegram: задайте TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID в .env');
}
if (REPLY_IN_GROUPS) {
  console.log(
    `💬 WhatsApp группы: ответы включены${GROUP_ONLY_MENTION ? ' (только @упоминание или reply)' : ''}`
  );
} else {
  console.log('💬 WhatsApp группы: ответы выключены (только личные сообщения)');
}
console.log(
  `⏱️ Ответ: ${REPLY_WAIT_MS / 1000} с после последнего сообщения (max пачка ${REPLY_BATCH_WAIT_MS / 1000} с); ссылки +${LINK_MESSAGE_DELAY_MS / 1000} с`
);


// Создаем Express сервер для API
const app = express();
// Как в bot_rassylka: на Railway только process.env.PORT (иначе прокси → 502)
const onRailway = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_PUBLIC_DOMAIN
);
const BOT_PORT = parseInt(
  onRailway ? process.env.PORT || '8080' : process.env.BOT_PORT || process.env.PORT || '3001',
  10
);
if (onRailway && process.env.BOT_PORT) {
  console.warn('⚠️ Railway: удалите BOT_PORT из Variables — прокси ходит только на PORT.');
}

app.use(cors());
app.use(express.json());
app.use(propertyPreviewRouter);

app.use((req, res, next) => {
  if (onRailway && req.path !== '/health') {
    res.on('finish', () => {
      console.log(`[HTTP] ${req.method} ${req.url} → ${res.statusCode}`);
    });
  }
  next();
});

// Флаг готовности бота
let botReady = false;
let currentQr = null;
let accountInfo = null;
let waWatchState = null;

function getConversationChatId(msg, chat) {
  return chat?.id?._serialized || msg.from;
}

function getMessageSenderId(msg, chat) {
  if (chat?.isGroup && msg.author) return msg.author;
  return msg.from;
}

/**
 * Когда Store не отдаёт чат (@lid / «r: r» / No LID) — минимальный объект, чтобы не зациклить retry.
 */
function buildFallbackChatFromMessage(msg) {
  const from = String(msg?.from || '');
  const isGroup = from.endsWith('@g.us');
  const [user, server] = from.split('@');
  return {
    id: {
      _serialized: from,
      user: user || from,
      server: server || 'c.us',
    },
    isGroup,
    isChannel: false,
    name: '',
    _fallback: true,
  };
}

/** CDP/Chromium временно «тупит» — не долбим getChats/getState параллельно. */
let chromiumSlowUntil = 0;
/** С какого момента CDP реально зависает (hard protocol timeout), не soft race. */
let cdpHangSince = 0;
let cdpHangCount = 0;
let cdpRecoveryInFlight = false;
/** Последняя живая активность WA (входящее/исходящее/ack) — getState может тупить при живой сессии. */
let lastWhatsAppActivityAt = 0;
/** Последнее входящее через события message/message_create (не polling). */
let lastIncomingEventAt = 0;
/** Глобальный mutex CDP: зависший getChats/getState блокирует новые evaluate до завершения. */
let cdpActiveOps = 0;
let cdpActiveLabel = '';
let cdpCooldownUntil = 0;
/** Soft-timeout подряд (не считаем hard hang — сессия обычно жива). */
let cdpSoftTimeoutStreak = 0;
let lastCdpSoftTimeoutAt = 0;
/**
 * Abandoned evaluate после soft-timeout ещё держит реальный CDP.
 * Пока не завершится — новые polling.evaluate нельзя (иначе стак зависаний).
 */
let cdpAbandonedWork = null;
let cdpAbandonedLabel = '';
/** Polling getChats сломан/висит — до рестарта процесса не долбим CDP. */
let pollingDisabledForProcess = false;
/** Не запускаем polling, пока найденное сообщение ждёт batch/AI/отправку. */
let pollingPauseUntil = 0;
/** Защита от цикла soft reload на каждом mid-session ready. */
let lastSoftReloadAt = 0;
let softReloadInFlight = false;

function pauseMessagePolling(ms = 120000) {
  pollingPauseUntil = Math.max(pollingPauseUntil, Date.now() + ms);
}

function resumeMessagePollingSoon(ms = 15000) {
  pollingPauseUntil = Date.now() + ms;
}

function touchWhatsAppActivity() {
  lastWhatsAppActivityAt = Date.now();
  if (cdpHangSince) clearCdpHang();
  cdpSoftTimeoutStreak = 0;
}

function touchIncomingEvent() {
  lastIncomingEventAt = Date.now();
  touchWhatsAppActivity();
}

function hasRecentWhatsAppActivity(withinMs = 120000) {
  return lastWhatsAppActivityAt > 0 && Date.now() - lastWhatsAppActivityAt < withinMs;
}

function isCdpCooldown() {
  return Date.now() < cdpCooldownUntil;
}

function isCdpBusy() {
  return cdpActiveOps > 0;
}

function armCdpCooldown(ms = 300000, label = '') {
  // Минимум 15с: короткий backoff после polling soft-timeout не должен блокировать reply на минуту.
  const pauseMs = Math.max(15000, Number(ms) || 300000);
  cdpCooldownUntil = Math.max(cdpCooldownUntil, Date.now() + pauseMs);
  markChromiumSlow(Math.min(pauseMs, 120000));
  if (label) cdpActiveLabel = label;
}

function isPollingGetChatsBrokenError(err) {
  const msg = String(err?.message || err || '');
  return (
    /reading ['"]getChats['"]/i.test(msg) ||
    /WWebJS is not defined/i.test(msg) ||
    /Cannot read properties of undefined \(reading ['"]getChats['"]\)/i.test(msg)
  );
}

function disablePollingForProcess(reason) {
  if (pollingDisabledForProcess) return;
  pollingDisabledForProcess = true;
  console.warn(
    `🛑 Polling отключён до рестарта (${reason}). Входящие только через события message/message_create.`
  );
  console.warn('   Включить снова: ENABLE_POLLING=1 и рестарт (на Railway обычно не нужно).');
}

function shouldUseMessagePolling() {
  if (pollingDisabledForProcess) return false;
  // По умолчанию ВЫКЛ: getChats на idle вешает CDP. События message — основной канал.
  // Включить резерв: ENABLE_POLLING=1
  const enabled =
    process.env.ENABLE_POLLING === '1' || process.env.ENABLE_POLLING === 'true';
  if (!enabled) return false;
  if (process.env.DISABLE_POLLING === '1' || process.env.DISABLE_POLLING === 'true') {
    return false;
  }
  // События message работают — polling только долбит getChats и вешает CDP.
  const autoOff = process.env.POLLING_AUTO_OFF !== '0' && process.env.POLLING_AUTO_OFF !== 'false';
  if (autoOff && lastIncomingEventAt > 0) {
    // 30 мин: после живых events не будим getChats — иначе idle soft-timeout → ложный reconnect.
    const quietMs = parseInt(process.env.POLLING_AUTO_OFF_QUIET_MS, 10) || 30 * 60 * 1000;
    if (Date.now() - lastIncomingEventAt < quietMs) return false;
  }
  return true;
}

function markChromiumSlow(ms = 60000) {
  const pauseMs = Math.max(15000, Number(ms) || 60000);
  chromiumSlowUntil = Math.max(chromiumSlowUntil, Date.now() + pauseMs);
}

function isChromiumSlow() {
  return Date.now() < chromiumSlowUntil || isCdpCooldown();
}

function clearCdpHang() {
  cdpHangSince = 0;
  cdpHangCount = 0;
}

function isBrowserConnected() {
  try {
    if (typeof client?.pupBrowser?.isConnected === 'function') {
      return client.pupBrowser.isConnected();
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Не ждём protocolTimeout (минуты): локальный race.
 * При soft-timeout сразу освобождаем mutex — иначе зависший evaluate
 * блокирует reply/send навсегда (бот «молчит», HTTP жив).
 */
async function withCdpSoftTimeout(promise, timeoutMs, code = 'WA_CDP_SOFT_TIMEOUT') {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${code} after ${timeoutMs}ms`);
          err.code = code;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isCdpSoftTimeout(err) {
  const code = String(err?.code || '');
  return (
    code === 'WA_CDP_SOFT_TIMEOUT' ||
    code === 'WA_GETCHATS_SOFT_TIMEOUT' ||
    code === 'WA_FETCH_MSGS_SOFT_TIMEOUT' ||
    code === 'WA_GETSTATE_SOFT_TIMEOUT' ||
    code === 'WA_WATCH_PROBE_TIMEOUT' ||
    code === 'WA_SEND_SOFT_TIMEOUT' ||
    code === 'WA_CDP_COOLDOWN' ||
    code === 'WA_CDP_BUSY'
  );
}

function hasAbandonedCdpWork() {
  return Boolean(cdpAbandonedWork);
}

async function runExclusiveCdp(label, fn, softTimeoutMs = 25000) {
  const isPollingOp = /^polling\.|^sync\./i.test(label);
  // Polling поверх abandoned evaluate = стак зависаний (логи: streak 1→2→3).
  if (isPollingOp && cdpAbandonedWork) {
    const err = new Error(
      `CDP draining abandoned (${cdpAbandonedLabel || 'unknown'}) before ${label}`
    );
    err.code = 'WA_CDP_BUSY';
    throw err;
  }
  if (isCdpCooldown()) {
    const err = new Error(`CDP cooldown (${label})`);
    err.code = 'WA_CDP_COOLDOWN';
    throw err;
  }
  if (cdpActiveOps > 0) {
    const err = new Error(`CDP busy: ${cdpActiveLabel || 'unknown'} (${label})`);
    err.code = 'WA_CDP_BUSY';
    throw err;
  }

  cdpActiveOps += 1;
  cdpActiveLabel = label;
  let released = false;
  let abandoned = false;
  const releaseMutex = () => {
    if (released) return;
    released = true;
    cdpActiveOps = Math.max(0, cdpActiveOps - 1);
    if (cdpActiveOps === 0 && !isCdpCooldown()) cdpActiveLabel = '';
  };

  const work = Promise.resolve().then(fn);
  // Поздний результат abandoned evaluate — только логируем, mutex уже свободен.
  work
    .then(() => {
      if (abandoned) {
        console.log(`ℹ️ CDP late-ok after soft-timeout (${label})`);
      }
    })
    .catch((err) => {
      if (abandoned) {
        console.warn(
          `ℹ️ CDP late-fail after soft-timeout (${label}): ${String(err?.message || err).slice(0, 120)}`
        );
      }
    })
    .finally(() => {
      if (cdpAbandonedWork === work) {
        cdpAbandonedWork = null;
        cdpAbandonedLabel = '';
      }
    });

  try {
    const result = await withCdpSoftTimeout(work, softTimeoutMs, 'WA_CDP_SOFT_TIMEOUT');
    cdpSoftTimeoutStreak = 0;
    releaseMutex();
    return result;
  } catch (err) {
    if (isCdpSoftTimeout(err)) {
      // Mutex отпускаем для reply, но polling ждёт drain abandoned work.
      abandoned = true;
      cdpAbandonedWork = work;
      cdpAbandonedLabel = label;
      releaseMutex();
      cdpSoftTimeoutStreak += 1;
      lastCdpSoftTimeoutAt = Date.now();
      const emergency = emergencyMsgPollingUntil > Date.now();
      const softCooldownMs = isPollingOp
        ? emergency
          ? Math.min(12000 * Math.pow(2, Math.min(cdpSoftTimeoutStreak - 1, 2)), 45000)
          : Math.min(15000 * Math.pow(2, Math.min(cdpSoftTimeoutStreak - 1, 3)), 90000)
        : Math.min(60000 * Math.pow(2, Math.min(cdpSoftTimeoutStreak - 1, 3)), 300000);
      if (!emergency || !isPollingOp) {
        armCdpCooldown(softCooldownMs, label);
        markChromiumSlow(Math.min(softCooldownMs, isPollingOp ? 30000 : 120000));
      } else {
        markChromiumSlow(Math.min(softCooldownMs, 20000));
      }
      if (isPollingOp) {
        // Ждём drain: не долбим CDP новой evaluate, пока висит abandoned.
        pauseMessagePolling(emergency ? Math.min(softCooldownMs, 20000) : Math.min(softCooldownMs, 45000));
      }
      console.warn(
        `⏳ CDP soft-timeout (${label}, streak ${cdpSoftTimeoutStreak}): пауза ${Math.round(softCooldownMs / 1000)}с${
          emergency ? ' [emergency]' : ''
        }, ждём drain abandoned, сессию не рвём`
      );
    } else if (isPuppeteerProtocolTimeout(err)) {
      releaseMutex();
      armCdpCooldown(300000, label);
      noteCdpHang(300000, { hard: true });
    } else {
      releaseMutex();
    }
    throw err;
  }
}

/**
 * Таймаут CDP. Soft — только backoff; hard (protocolTimeout / мёртвый browser) — копим для recovery.
 */
function noteCdpHang(pauseMs = 60000, { hard = false } = {}) {
  if (!hard) {
    // Soft: не копим hang-счётчик — иначе idle getChats каждые ~20 мин рвёт сессию.
    if (hasRecentWhatsAppActivity(15 * 60 * 1000)) {
      markChromiumSlow(Math.min(pauseMs, 45000));
    } else {
      markChromiumSlow(Math.min(Math.max(pauseMs, 60000), 180000));
    }
    return;
  }
  if (hasRecentWhatsAppActivity(15 * 60 * 1000)) {
    markChromiumSlow(Math.min(pauseMs, 45000));
    return;
  }
  markChromiumSlow(Math.max(pauseMs, 180000));
  if (!cdpHangSince) cdpHangSince = Date.now();
  cdpHangCount += 1;
}

function isCdpRecoveryEnabled() {
  // По умолчанию ВЫКЛ: destroy/reinit плодит вторую Chrome-сессию в телефоне.
  return process.env.WA_CDP_RECOVERY === '1' || process.env.WA_CDP_RECOVERY === 'true';
}

function getCdpRecoveryThresholdMs() {
  const configured = parseInt(process.env.WA_CDP_RECOVERY_MS, 10);
  // Минимум 15 мин hard-hang без ответа CDP.
  return Number.isFinite(configured) && configured >= 900000 ? configured : 900000;
}

function getCdpRecoveryIdleMs() {
  const configured = parseInt(process.env.WA_CDP_RECOVERY_IDLE_MS, 10);
  // Не рестартим, если за последние 20 мин были сообщения/ack.
  return Number.isFinite(configured) && configured >= 600000 ? configured : 20 * 60 * 1000;
}

function shouldRecoverFromCdpHang() {
  if (!isCdpRecoveryEnabled()) return false;
  if (!cdpHangSince || cdpRecoveryInFlight || isReconnecting || isManualLogoutInProgress) {
    return false;
  }
  if (hasRecentWhatsAppActivity(getCdpRecoveryIdleMs())) return false;

  const browserConnected = isBrowserConnected();
  // Браузер уже мёртв — reconnect имеет смысл сразу.
  if (!browserConnected) return true;

  // Soft-timeout сам по себе НЕ повод рвать сессию.
  const minHangs = Math.max(3, parseInt(process.env.WA_CDP_RECOVERY_MIN_HANGS, 10) || 3);
  return (
    cdpHangCount >= minHangs &&
    Date.now() - cdpHangSince >= getCdpRecoveryThresholdMs()
  );
}

/** Если destroy зависает на мёртвом CDP — убиваем процесс Chromium. */
async function forceCloseWhatsAppBrowser(timeoutMs = 15000) {
  try {
    await Promise.race([
      client.destroy(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`destroy timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);
    return;
  } catch (err) {
    console.warn(`⚠️ client.destroy(): ${err.message}`);
  }

  try {
    const browser = client.pupBrowser;
    const proc = typeof browser?.process === 'function' ? browser.process() : null;
    if (proc && !proc.killed) {
      console.warn('⚠️ Принудительно завершаем процесс Chromium (CDP не отвечает)');
      proc.kill('SIGKILL');
    } else if (browser && typeof browser.close === 'function') {
      await Promise.race([
        browser.close(),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    }
  } catch (killErr) {
    console.warn('⚠️ kill Chromium:', killErr.message);
  }
}

async function recoverFromCdpHang(reason) {
  if (cdpRecoveryInFlight || isReconnecting || isManualLogoutInProgress) return;
  // Soft-timeout — никогда не эскалируем в destroy/reconnect.
  if (/WA_CDP_SOFT_TIMEOUT|WA_GETCHATS_SOFT_TIMEOUT|WA_FETCH_MSGS_SOFT_TIMEOUT|WA_GETSTATE_SOFT_TIMEOUT|WA_WATCH_PROBE_TIMEOUT/i.test(
    String(reason || '')
  )) {
    console.warn(
      `⏳ CDP soft-timeout (${reason}) — recovery пропущен, сессию сохраняем`
    );
    markChromiumSlow(180000);
    armCdpCooldown(180000, 'soft-recovery-skip');
    return;
  }
  if (!shouldRecoverFromCdpHang() && isBrowserConnected()) {
    console.warn(`⏳ CDP recovery отложен (${reason}): критерии hard-hang не выполнены`);
    return;
  }
  cdpRecoveryInFlight = true;
  clearCdpHang();
  markChromiumSlow(30000);
  console.warn(
    `🔄 CDP/Chromium завис (${reason}) — перезапуск браузера, сессию LocalAuth сохраняем`
  );
  try {
    await telegramNotify.notifyWhatsAppConnection('disconnected', {
      reason: `cdp recovery: ${reason}`,
      force: true,
    });
  } catch (_) {
    /* ignore */
  }
  botReady = false;
  try {
    await reconnectClient();
  } finally {
    cdpRecoveryInFlight = false;
  }
}

function isTransientChatLookupError(err) {
  const msg = String(err?.message || err || '');
  return (
    msg === 'r' ||
    msg.includes('No LID') ||
    msg.includes('Lid is missing') ||
    msg.includes('getChat') ||
    msg.includes('Evaluation failed') ||
    isPuppeteerProtocolTimeout(err) ||
    isChatLoadError(err)
  );
}

async function resolveIncomingChat(msg) {
  if (!msg || typeof msg.getChat !== 'function') {
    return buildFallbackChatFromMessage(msg);
  }
  // getChat для новых @lid регулярно висит и не нужен для личного сообщения:
  // sender/chat id уже есть в Message.
  if (isLidChatId(msg.from || msg.id?.remote)) {
    return buildFallbackChatFromMessage(msg);
  }
  try {
    const chat = await Promise.race([
      msg.getChat(),
      new Promise((_, reject) =>
        setTimeout(() => {
          const err = new Error('getChat soft timeout');
          err.code = 'WA_SEND_SOFT_TIMEOUT';
          reject(err);
        }, 8000)
      ),
    ]);
    if (chat) return chat;
  } catch (err) {
    console.warn(
      `⚠️ getChat недоступен (${err.message || err}) — fallback для ${msg?.from || '?'}`
    );
  }
  return buildFallbackChatFromMessage(msg);
}

function isBotMentioned(msg) {
  const mentions = msg.mentionedIds;
  if (!mentions?.length) return false;
  const botPhone = accountInfo?.phone;
  if (!botPhone) return true;
  return mentions.some((id) => String(id).includes(botPhone));
}

async function shouldRespondInGroup(msg) {
  if (isBotMentioned(msg)) return true;
  if (msg.hasQuotedMsg) {
    try {
      const quoted = await msg.getQuotedMessage();
      if (quoted?.fromMe) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function isPollingChat(chat) {
  if (!chat?.id) return false;
  if (chat.isChannel) return false;
  if (chat.isGroup) {
    if (process.env.POLLING_INCLUDE_GROUPS !== '1') return false;
    return REPLY_IN_GROUPS;
  }
  return true;
}

/** @type {Map<string, number>} chatId → skip until timestamp */
const pollingSkipUntil = new Map();

function getChatPollingKey(chat) {
  if (!chat?.id) return '';
  return chat.id._serialized || String(chat.id.user || chat.id || '');
}

function isSafePollingChat(chat) {
  const key = getChatPollingKey(chat);
  if (!key || key === '0' || key.includes('status@broadcast')) return false;
  if (!isPollingChat(chat)) return false;
  const skipUntil = pollingSkipUntil.get(key);
  if (skipUntil && Date.now() < skipUntil) return false;
  if (skipUntil) pollingSkipUntil.delete(key);
  return true;
}

function isChatLoadError(err) {
  const msg = String(err?.message || err);
  return (
    msg === 'r' ||
    msg.includes('waitForChatLoading') ||
    msg.includes("reading 'waitForChatLoading'") ||
    msg.includes('Cannot read properties of undefined') ||
    msg.includes('No LID') ||
    msg.includes('Lid is missing') ||
    msg.includes('Evaluation failed') ||
    isPuppeteerProtocolTimeout(err)
  );
}

async function fetchChatMessagesSafe(chat) {
  const key = getChatPollingKey(chat);
  if (!key) return [];

  let target = chat;
  try {
    if (typeof client.getChatById === 'function') {
      target = await client.getChatById(key);
    }
  } catch {
    pollingSkipUntil.set(key, Date.now() + 30 * 60 * 1000);
    return [];
  }

  try {
    return await target.fetchMessages({ limit: 15 });
  } catch (err) {
    if (isChatLoadError(err)) {
      pollingSkipUntil.set(key, Date.now() + 20 * 60 * 1000);
      return [];
    }
    throw err;
  }
}

function isMarkedUnreadError(error) {
  const errorStr = error.message || error.toString() || '';
  return (
    errorStr.includes('markedUnread') ||
    errorStr.includes('sendSeen') ||
    errorStr.includes('Cannot read properties of undefined')
  );
}

// Безопасная отправка сообщений с обработкой ошибок markedUnread
function outboundContainsLink(text) {
  return /(?:https?:\/\/|www\.|housetenerife\.eu)/i.test(String(text || ''));
}

function getOutboundDelayMs(text) {
  let delayMs = BOT_REPLY_DELAY_MS;
  if (outboundContainsLink(text) && LINK_MESSAGE_DELAY_MS > 0) {
    delayMs = Math.max(delayMs, LINK_MESSAGE_DELAY_MS);
  }
  return delayMs;
}

const SEND_SOFT_TIMEOUT_MS = Math.max(
  8000,
  parseInt(process.env.WA_SEND_SOFT_TIMEOUT_MS, 10) || 25000
);
const SEND_SOFT_TIMEOUT_LID_MS = Math.max(
  12000,
  parseInt(process.env.WA_SEND_SOFT_TIMEOUT_LID_MS, 10) || 25000
);
const OUTBOUND_RETRY_MAX = Math.max(1, parseInt(process.env.WA_OUTBOUND_RETRY_MAX, 10) || 8);
/** @type {Map<string, { chatId: string, text: string, attempts: number, nextAt: number, enqueuedAt: number }>} */
const pendingOutbound = new Map();
/** Последнее входящее Message по чату — для reply-retry на @lid */
const lastInboundMsgByChat = new Map();
/** Подряд SEND soft-timeout → soft reload (иначе retry копит abandoned CDP). */
let sendSoftTimeoutStreak = 0;

function isLidChatId(chatId) {
  return /@lid$/i.test(String(chatId || ''));
}

function rememberInboundMessage(msg) {
  const chatId = msg?.from;
  if (!chatId || !msg) return;
  lastInboundMsgByChat.set(String(chatId), msg);
  if (lastInboundMsgByChat.size > 200) {
    const oldest = lastInboundMsgByChat.keys().next().value;
    if (oldest) lastInboundMsgByChat.delete(oldest);
  }
}

function outboundKey(chatId, text, mediaUrl = '') {
  if (mediaUrl) return `${chatId}::media::${String(mediaUrl).slice(0, 180)}`;
  return `${chatId}::${String(text || '').slice(0, 200)}`;
}

function isSendCdpFailure(err) {
  return (
    isPuppeteerProtocolTimeout(err) ||
    isCdpSoftTimeout(err) ||
    /WA_SEND_SOFT_TIMEOUT/i.test(String(err?.code || err?.message || ''))
  );
}

async function withSendSoftTimeout(promise, timeoutMs = SEND_SOFT_TIMEOUT_MS) {
  // Тот же drain, что у polling: иначе reply/send копят abandoned CDP и глушат бота.
  if (cdpAbandonedWork) {
    const err = new Error(
      `CDP draining abandoned (${cdpAbandonedLabel || 'unknown'}) before send`
    );
    err.code = 'WA_CDP_BUSY';
    throw err;
  }
  const work = Promise.resolve(promise);
  work
    .catch(() => {})
    .finally(() => {
      if (cdpAbandonedWork === work) {
        cdpAbandonedWork = null;
        cdpAbandonedLabel = '';
      }
    });
  try {
    const result = await withCdpSoftTimeout(work, timeoutMs, 'WA_SEND_SOFT_TIMEOUT');
    sendSoftTimeoutStreak = 0;
    return result;
  } catch (err) {
    if (err?.code === 'WA_SEND_SOFT_TIMEOUT' || isPuppeteerProtocolTimeout(err)) {
      cdpAbandonedWork = work;
      cdpAbandonedLabel = 'send';
      sendSoftTimeoutStreak += 1;
      pauseMessagePolling(30000);
      markChromiumSlow(20000);
      // @lid reply часто живёт дольше обычного sendMessage. Если он всё же
      // завис, очередь иначе ждёт abandoned CDP бесконечно и не может начать
      // вторую попытку. Сразу перезагружаем только вкладку WA, не весь процесс.
      if (isLidChatId(chatId)) {
        console.warn('⚠️ @lid reply timeout — soft reload WA для доставки сообщения из очереди');
        softReloadWhatsAppPage('LID reply soft-timeout', { force: true }).catch((e) =>
          console.warn('⚠️ softReload after LID send:', e.message)
        );
      } else if (sendSoftTimeoutStreak >= 2) {
        console.warn(
          `⚠️ Send soft-timeout ×${sendSoftTimeoutStreak} — force soft reload WhatsApp page`
        );
        softReloadWhatsAppPage('send soft-timeout streak', { force: true }).catch((e) =>
          console.warn('⚠️ softReload after send:', e.message)
        );
      }
    }
    throw err;
  }
}

function scheduleOutboundFlushSoon(delayMs = 2000) {
  const wait = Math.max(500, Number(delayMs) || 2000);
  if (typeof trackedSetTimeout === 'function') {
    trackedSetTimeout(() => {
      flushPendingOutbound().catch((err) =>
        console.warn('⚠️ flushPendingOutbound (soon):', err.message)
      );
    }, wait);
  } else {
    setTimeout(() => {
      flushPendingOutbound().catch((err) =>
        console.warn('⚠️ flushPendingOutbound (soon):', err.message)
      );
    }, wait);
  }
}

function enqueueOutboundRetry(chatId, text, { delayMs = 3000, mediaUrl = '', caption = '' } = {}) {
  if (!chatId || (!text && !mediaUrl)) return;
  const key = outboundKey(chatId, text, mediaUrl);
  const existing = pendingOutbound.get(key);
  if (existing) {
    existing.nextAt = Math.min(existing.nextAt, Date.now() + delayMs);
    scheduleOutboundFlushSoon(Math.min(delayMs, 2000));
    return;
  }
  if (pendingOutbound.size >= 50) {
    const oldest = [...pendingOutbound.entries()].sort(
      (a, b) => a[1].enqueuedAt - b[1].enqueuedAt
    )[0];
    if (oldest) pendingOutbound.delete(oldest[0]);
  }
  pendingOutbound.set(key, {
    chatId: String(chatId),
    text: String(text || ''),
    mediaUrl: String(mediaUrl || ''),
    caption: String(caption || ''),
    attempts: 0,
    nextAt: Date.now() + delayMs,
    enqueuedAt: Date.now(),
  });
  console.warn(
    `📬 Исходящее в очередь retry (${chatId}${mediaUrl ? ', фото' : ''}), повтор через ~${Math.round(delayMs / 1000)}с; в очереди: ${pendingOutbound.size}`
  );
  scheduleOutboundFlushSoon(Math.min(delayMs, 2000));
}

async function sendViaBestEffort(chatId, text, msg = null, timeoutMs = SEND_SOFT_TIMEOUT_MS, clientRef = null) {
  const lid = isLidChatId(chatId);
  const inbound = msg || lastInboundMsgByChat.get(String(chatId)) || null;
  const wa = clientRef || client;
  const lidMs = Math.min(timeoutMs, SEND_SOFT_TIMEOUT_LID_MS);

  // @lid: только reply — sendMessage(lid) часто висит минутами
  if (lid) {
    if (inbound && typeof inbound.reply === 'function') {
      await withSendSoftTimeout(inbound.reply(text), lidMs);
      return 'reply';
    }
    // Нет сохранённого msg — короткая попытка sendMessage, без долгого зависания
    await withSendSoftTimeout(wa.sendMessage(chatId, text, { sendSeen: false }), lidMs);
    return 'sendMessage';
  }

  await withSendSoftTimeout(
    wa.sendMessage(chatId, text, { sendSeen: false }),
    timeoutMs
  );
  return 'sendMessage';
}

async function flushPendingOutbound() {
  if (!botReady || isReconnecting || cdpRecoveryInFlight || softReloadInFlight) return;
  if (isCdpBusy() || hasAbandonedCdpWork()) return;
  if (!pendingOutbound.size) return;
  cancelInjectRecovery('flush исходящих');

  const now = Date.now();
  const due = [...pendingOutbound.entries()].filter(([, item]) => item.nextAt <= now);
  // По одному: параллельные send на мёртвом CDP только копят abandoned.
  for (const [key, item] of due.slice(0, 1)) {
    if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) break;
    // @lid не блокируем cooldown'ом — иначе 5 минут в очереди
    if ((isChromiumSlow() || isCdpCooldown()) && !isLidChatId(item.chatId)) {
      item.nextAt = Date.now() + 8000;
      pendingOutbound.set(key, item);
      continue;
    }
    pendingOutbound.delete(key);
    try {
      if (item.mediaUrl) {
        const inbound = lastInboundMsgByChat.get(String(item.chatId)) || null;
        const fakeMsg = inbound || { from: item.chatId };
        const sent = await sendMediaSafely(fakeMsg, item.mediaUrl, item.caption || '', client, {
          skipQueue: true,
        });
        if (sent?.skipped || sent?.error) {
          throw new Error(sent.error || 'CDP busy for media');
        }
        touchWhatsAppActivity();
        sendSoftTimeoutStreak = 0;
        console.log(`✅ Фото из очереди доставлено: ${item.chatId}`);
        continue;
      }
      const via = await sendViaBestEffort(
        item.chatId,
        item.text,
        null,
        isLidChatId(item.chatId) ? SEND_SOFT_TIMEOUT_LID_MS : SEND_SOFT_TIMEOUT_MS
      );
      touchWhatsAppActivity();
      sendSoftTimeoutStreak = 0;
      console.log(`✅ Исходящее из очереди доставлено (${via}): ${item.chatId}`);
    } catch (err) {
      if (isMarkedUnreadError(err)) {
        touchWhatsAppActivity();
        console.log(`⚠️ markedUnread на retry — считаем доставленным (${item.chatId})`);
        continue;
      }
      item.attempts += 1;
      if (item.attempts >= OUTBOUND_RETRY_MAX) {
        console.error(
          `❌ Исходящее сдано после ${item.attempts} попыток (${item.chatId}):`,
          err.message
        );
        continue;
      }
      const delayMs = Math.min(3000 * Math.pow(2, item.attempts - 1), 60000);
      item.nextAt = Date.now() + delayMs;
      pendingOutbound.set(key, item);
      if (isSendCdpFailure(err)) {
        markChromiumSlow(isLidChatId(item.chatId) ? 10000 : 20000);
        // Попытка 2+ на CDP timeout — не долбим, а reload (очередь не должна блокировать reload).
        if (item.attempts >= 2) {
          softReloadWhatsAppPage(`outbound retry ${item.attempts}× CDP fail`, {
            force: true,
          }).catch((e) => console.warn('⚠️ softReload outbound:', e.message));
        }
      }
      console.warn(
        `⏳ Retry исходящего не удался (${item.chatId}, попытка ${item.attempts}): ${err.message}; ещё через ${Math.round(delayMs / 1000)}с`
      );
      scheduleOutboundFlushSoon(delayMs);
    }
  }
}

function startOutboundRetryLoop() {
  if (global.outboundRetryInterval) return;
  global.outboundRetryInterval = trackedSetInterval(() => {
    flushPendingOutbound().catch((err) =>
      console.warn('⚠️ flushPendingOutbound:', err.message)
    );
  }, 5000);
  console.log('📬 Очередь исходящих: flush каждые 5 с + сразу после enqueue');
}

/**
 * Отправка без минутных зависаний.
 * @lid: только быстрый reply (sendMessage(lid) = типичный soft-timeout на 45–180с).
 */
async function sendMessageSafely(msg, text, clientRef = client) {
  const chatId = msg.from;
  const lid = isLidChatId(chatId);
  rememberInboundMessage(msg);
  cancelInjectRecovery('отправка ответа');
  // Короткая пауза polling на время send — не 3 мин (иначе при сбое send входящие тоже спят).
  pauseMessagePolling(20000);

  const delayMs = getOutboundDelayMs(text);
  if (delayMs > 0) {
    const hasLink = outboundContainsLink(text);
    console.log(
      `⏳ Пауза ${Math.round(delayMs / 1000)}с перед отправкой${hasLink ? ' (со ссылками)' : ''} (${chatId})`
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  // CDP занят / abandoned — не долбим reply поверх (иначе стак зависаний).
  if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) {
    console.warn(
      `⏳ CDP ${softReloadInFlight ? 'reload' : hasAbandonedCdpWork() ? 'drain' : 'busy'} (${cdpActiveLabel || cdpAbandonedLabel || 'op'}) — ответ ${chatId} в очередь`
    );
    enqueueOutboundRetry(chatId, text, { delayMs: 5000 });
    return { queued: true };
  }
  if (isCdpCooldown() && !lid) {
    console.warn(
      `⏳ CDP cooldown — ответ ${chatId} в очередь`
    );
    enqueueOutboundRetry(chatId, text, { delayMs: 4000 });
    return { queued: true };
  }

  if (isChromiumSlow() && !lid) {
    console.warn(`⏳ CDP медленный — ответ ${chatId} в очередь`);
    enqueueOutboundRetry(chatId, text, { delayMs: 3000 });
    return { queued: true };
  }

  const softMs = lid ? SEND_SOFT_TIMEOUT_LID_MS : SEND_SOFT_TIMEOUT_MS;

  // @lid: только reply. Второй sendMessage поверх soft-timeout только копит abandoned CDP.
  if (lid) {
    try {
      await withSendSoftTimeout(msg.reply(text), softMs);
      touchWhatsAppActivity();
      sendSoftTimeoutStreak = 0;
      return { queued: false };
    } catch (err) {
      if (isMarkedUnreadError(err)) {
        touchWhatsAppActivity();
        return { queued: false };
      }
      console.error(`❌ Ошибка отправки через reply (@lid):`, err.message || err);
    }
    markChromiumSlow(15000);
    enqueueOutboundRetry(chatId, text, { delayMs: 5000 });
    return { queued: true };
  }

  const attempts = [
    [
      'sendMessage',
      async () => clientRef.sendMessage(chatId, text, { sendSeen: false }),
    ],
    ['reply', async () => msg.reply(text)],
  ];

  let lastError = null;
  for (const [label, fn] of attempts) {
    if (isCdpBusy() && label !== 'reply') break;
    try {
      await withSendSoftTimeout(fn(), softMs);
      touchWhatsAppActivity();
      return { queued: false };
    } catch (err) {
      lastError = err;
      if (isMarkedUnreadError(err)) {
        console.log(`⚠️ markedUnread при ${label} — сообщение могло уйти`);
        touchWhatsAppActivity();
        return { queued: false };
      }
      console.error(`❌ Ошибка отправки через ${label}:`, err.message || err);
      if (isSendCdpFailure(err)) {
        markChromiumSlow(15000);
        continue;
      }
    }
  }

  markChromiumSlow(15000);
  enqueueOutboundRetry(chatId, text, { delayMs: 3000 });
  if (lastError && !isSendCdpFailure(lastError)) {
    console.error('❌ Все методы отправки не сработали:', lastError.message);
  }
  return { queued: true };
}

/**
 * Отправка фото (MessageMedia) с теми же soft-timeout правилами, что и текст.
 * @param {object} msg
 * @param {string} imageUrl
 * @param {string} [caption]
 * @param {object} [clientRef]
 */
async function mediaFromImageUrl(imageUrl) {
  try {
    const res = await axios.get(String(imageUrl), {
      responseType: 'arraybuffer',
      timeout: 15000,
      headers: { 'User-Agent': 'HouseTenerifeBot/1.0 (property image fetch)', Accept: 'image/*' },
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 400,
    });
    const mime = String(res.headers['content-type'] || 'image/jpeg').split(';')[0];
    if (mime && !/^image\//i.test(mime) && mime !== 'application/octet-stream') {
      throw new Error(`not an image: ${mime}`);
    }
    const b64 = Buffer.from(res.data).toString('base64');
    return new MessageMedia(mime && mime.startsWith('image/') ? mime : 'image/jpeg', b64, 'property.jpg');
  } catch (e) {
    console.warn(`🖼️ axios image: ${e.message}`);
  }
  try {
    return await MessageMedia.fromUrl(String(imageUrl), {
      unsafeMime: true,
      filename: 'property.jpg',
    });
  } catch (e) {
    console.warn(`🖼️ MessageMedia.fromUrl: ${e.message}`);
    return null;
  }
}

async function sendMediaSafely(msg, imageUrl, caption = '', clientRef = client, opts = {}) {
  if (!imageUrl) return { queued: false, skipped: true };
  const chatId = msg.from;
  const lid = isLidChatId(chatId);
  rememberInboundMessage(msg);
  pauseMessagePolling(25000);

  if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) {
    if (!opts.skipQueue) {
      enqueueOutboundRetry(chatId, '', {
        delayMs: 4000,
        mediaUrl: imageUrl,
        caption,
      });
    }
    console.warn(`⏳ CDP busy — фото ${chatId} в очередь`);
    return { queued: true, skipped: true };
  }

  const media = await mediaFromImageUrl(imageUrl);
  if (!media) {
    if (!opts.skipQueue) {
      enqueueOutboundRetry(chatId, '', { delayMs: 8000, mediaUrl: imageUrl, caption });
    }
    return { queued: !opts.skipQueue, error: 'no media' };
  }

  const softMs = lid ? SEND_SOFT_TIMEOUT_LID_MS : Math.max(SEND_SOFT_TIMEOUT_MS, 35000);
  const sendOpts = { caption: String(caption || '').slice(0, 900), sendSeen: false };

  try {
    if (lid) {
      await withSendSoftTimeout(msg.reply(media, undefined, sendOpts), softMs);
    } else {
      await withSendSoftTimeout(
        clientRef.sendMessage(chatId, media, sendOpts),
        softMs
      );
    }
    touchWhatsAppActivity();
    return { queued: false };
  } catch (err) {
    if (isMarkedUnreadError(err)) {
      touchWhatsAppActivity();
      return { queued: false };
    }
    console.warn(`🖼️ sendMedia ${chatId}:`, err.message || err);
    markChromiumSlow(12000);
    if (!opts.skipQueue) {
      enqueueOutboundRetry(chatId, '', { delayMs: 5000, mediaUrl: imageUrl, caption });
    }
    return { queued: !opts.skipQueue, error: err.message };
  }
}

async function waitForCdpIdle(maxMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (!isCdpBusy() && !hasAbandonedCdpWork() && !softReloadInFlight) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return !isCdpBusy() && !hasAbandonedCdpWork() && !softReloadInFlight;
}

/**
 * После текстового ответа — прислать обложки объектов (до PROPERTY_PHOTOS_MAX).
 */
async function maybeSendPropertyPhotos(msg, replyText, lang, opts = {}) {
  if (process.env.DISABLE_PROPERTY_PHOTOS === '1') return;
  try {
    const photos = await preparePropertyPhotosForSend(replyText, lang, {
      ...opts,
      chatId: opts.chatId || msg.from,
    });
    if (!photos.length) {
      if (opts.force) console.warn(`🖼️ Нет фото для отправки (${msg.from})`);
      return;
    }
    const idle = await waitForCdpIdle(opts.force ? 10000 : 6000);
    if (!idle) {
      console.warn(`🖼️ CDP ещё занят — фото ${msg.from} ставим в очередь`);
    }
    console.log(`🖼️ Отправка ${photos.length} фото объектов…`);
    for (const photo of photos) {
      await sendMediaSafely(msg, photo.imageUrl, photo.caption, client, {
        skipQueue: false,
      });
      await new Promise((r) => setTimeout(r, 700));
    }
  } catch (e) {
    console.warn('🖼️ maybeSendPropertyPhotos:', e.message);
  }
}

// Создание клиента WhatsApp
// Используем персистентное хранилище для сессии
// На Railway с Volume: SESSION_PATH=/data/.wwebjs_auth_ht
function resolveSessionPath() {
  if (process.env.SESSION_PATH) return process.env.SESSION_PATH;
  if (fs.existsSync('/data')) return '/data/.wwebjs_auth_ht';
  return './.wwebjs_auth_ht';
}

const sessionPath = resolveSessionPath();
console.log(`📁 Путь к сессии: ${sessionPath}`);
const isRailway = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
if (isRailway && !path.isAbsolute(sessionPath)) {
  console.warn(
    '⚠️ Railway: SESSION_PATH не на постоянном диске (нужен абсолютный путь на Volume). Сессия WhatsApp сотрётся после деплоя.'
  );
  console.warn('   Volume → mount /data; Variables → SESSION_PATH=/data/.wwebjs_auth_ht; затем один раз QR в панели.');
} else if (isRailway && sessionPath.startsWith('/data')) {
  console.log('💾 Railway Volume: сессия WhatsApp сохраняется на /data');
}

/**
 * После редеплоя на Railway контейнер меняет hostname, а Volume хранит старые
 * Singleton{Lock,Cookie,Socket} Chromium → «profile appears to be in use by another
 * Chromium process on another computer» и клиент не стартует. Перед запуском (когда
 * в этом контейнере Chromium ещё не работает) чистим эти файлы. Это симлинки — lstat/rm.
 */
function clearChromiumProfileLocks() {
  const dirs = [
    path.join(sessionPath, 'session-housetenerife-wa'),
    path.join(sessionPath, 'session-housetenerife-wa', 'Default')
  ];
  const names = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort'];
  let removed = 0;
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        fs.lstatSync(p);
        fs.rmSync(p, { force: true, recursive: true });
        removed++;
      } catch {
        /* нет файла */
      }
    }
  }
  if (removed) console.log(`🧹 Chromium: удалено lock-файлов профиля: ${removed}`);
  return removed;
}

logPuppeteerDiagnostics();
console.log(
  '🔧 WA runtime: cdp-mutex-v13 | drain-send | force-reload-on-send-fail | no dual Chrome'
);

/**
 * whatsapp-web.js вешает framenavigated → inject() без .catch().
 * После failed reinject сессия «жива» в UI, но Node больше не получает message.
 * По умолчанию: soft reinject (без destroy). Force reconnect — только WA_INJECT_RECOVERY=1.
 */
let injectRecoveryTimer = null;
let lastInjectFailAt = 0;
let injectInFlight = null;
let softReinjectAttempts = 0;
const SOFT_REINJECT_MAX = Math.max(
  1,
  parseInt(process.env.WA_SOFT_REINJECT_MAX, 10) || 3
);
/** Временный Store.Msg polling, пока события message молчат после inject fail. */
let emergencyMsgPollingUntil = 0;
/** Сколько раз уже был ready — повторный mid-session ready часто глушит Msg.add. */
let waReadyCount = 0;

function cancelInjectRecovery(reason = '') {
  if (!injectRecoveryTimer) return;
  clearTimeout(injectRecoveryTimer);
  injectRecoveryTimer = null;
  if (reason) {
    console.log(`✅ Inject-recovery отменён: ${reason}`);
  }
}

function enableEmergencyMsgPolling(ms = 10 * 60 * 1000, reason = '', { settleMs = 1500 } = {}) {
  const pauseMs = Math.max(60000, Number(ms) || 600000);
  emergencyMsgPollingUntil = Math.max(emergencyMsgPollingUntil, Date.now() + pauseMs);
  // После mid-session ready нужен settle (CDP занят inject/listeners).
  // Не ставим 1.5с — иначе первый poll ловит soft-timeout и глушит бота.
  const settle = Math.max(0, Number(settleMs) || 0);
  pollingPauseUntil = Math.max(pollingPauseUntil, Date.now() + settle);
  // Но если уже была длинная пауза (2–3 мин) — не держим дольше settle+короткий хвост.
  if (pollingPauseUntil > Date.now() + settle + 20000) {
    pollingPauseUntil = Date.now() + settle;
  }
  console.warn(
    `🛟 Emergency Store.Msg polling на ${Math.round(pauseMs / 1000)}с` +
      (settle ? ` (старт через ${Math.round(settle / 1000)}с)` : '') +
      (reason ? `: ${String(reason).slice(0, 100)}` : '')
  );
  try {
    if (!global.pollingInterval && typeof startMessagePolling === 'function') {
      startMessagePolling();
    }
  } catch (err) {
    console.warn('⚠️ Не удалось стартовать emergency polling:', err.message);
  }
}

function clearEmergencyMsgPolling(reason = '') {
  if (emergencyMsgPollingUntil <= 0) return;
  emergencyMsgPollingUntil = 0;
  softReinjectAttempts = 0;
  if (reason) {
    console.log(`✅ Emergency polling снят: ${reason}`);
  }
}

function scheduleSoftReinject(reason) {
  if (injectRecoveryTimer) return;
  if (typeof isReconnecting === 'boolean' && isReconnecting) return;
  if (cdpRecoveryInFlight) return;
  if (typeof isManualLogoutInProgress === 'boolean' && isManualLogoutInProgress) return;

  softReinjectAttempts += 1;
  lastInjectFailAt = Date.now();
  const attempt = softReinjectAttempts;
  const delayMs = Math.min(15000 * attempt, 60000);
  markChromiumSlow(Math.min(delayMs + 15000, 90000));
  // Короткий cooldown: не блокируем soft reinject на 90с.
  armCdpCooldown(Math.min(20000, delayMs), 'inject-soft-reinject');
  enableEmergencyMsgPolling(10 * 60 * 1000, reason);

  console.warn(
    `⚠️ WA inject fail — soft reinject ${attempt}/${SOFT_REINJECT_MAX} через ${Math.round(
      delayMs / 1000
    )}с (${String(reason).slice(0, 100)})`
  );

  injectRecoveryTimer = setTimeout(() => {
    injectRecoveryTimer = null;
    if (typeof isManualLogoutInProgress === 'boolean' && isManualLogoutInProgress) return;
    if (typeof isReconnecting === 'boolean' && isReconnecting) return;
    if (cdpRecoveryInFlight) return;

    const run = async () => {
      if (!client?.pupPage) {
        console.warn('⏳ Soft reinject: нет pupPage');
        return;
      }
      // Ждём текущий inject и вызываем original напрямую — обёртка глотает alreadyLive-ошибки.
      if (injectInFlight) {
        try {
          await injectInFlight;
        } catch {
          /* ignore */
        }
      }
      const reinjectPromise = (async () => {
        try {
          console.log(`🔄 Soft reinject попытка ${attempt}/${SOFT_REINJECT_MAX}…`);
          await originalClientInject.apply(client);
          // hasSynced уже true → change-событие не придёт, listeners не навесятся.
          try {
            const synced = await client.pupPage.evaluate(() => {
              try {
                return window.require('WAWebSocketModel').Socket.hasSynced === true;
              } catch {
                return false;
              }
            });
            if (synced) {
              await client.pupPage.evaluate(() => {
                if (typeof window.onAppStateHasSyncedEvent === 'function') {
                  return window.onAppStateHasSyncedEvent();
                }
              });
            }
          } catch (syncErr) {
            console.warn(
              `⚠️ Soft reinject: не удалось форсировать hasSynced: ${String(syncErr?.message || syncErr).slice(0, 100)}`
            );
          }
          softReinjectAttempts = 0;
          cdpCooldownUntil = 0;
          chromiumSlowUntil = 0;
          console.log('✅ Soft reinject успешен — слушатели WA восстановлены');
        } catch (err) {
          const msg = String(err?.message || err);
          console.warn(`⚠️ Soft reinject не удался: ${msg.slice(0, 120)}`);
          if (attempt < SOFT_REINJECT_MAX) {
            scheduleSoftReinject(msg);
            return;
          }
          if (process.env.WA_INJECT_RECOVERY === '1' || process.env.WA_INJECT_RECOVERY === 'true') {
            if (pendingOutbound.size > 0 || processingMessageIds.size > 0) {
              console.warn('⏳ Force reconnect отложен: есть исходящие/обработка');
              return;
            }
            console.warn('🔄 Soft reinject исчерпан — force reconnect (WA_INJECT_RECOVERY=1)');
            botReady = false;
            reconnectClient({ force: true }).catch((reconnectErr) =>
              console.error('❌ reconnect после inject fail:', reconnectErr.message)
            );
          } else {
            console.warn(
              '⏳ Soft reinject исчерпан без force reconnect. Emergency polling активен. WA_INJECT_RECOVERY=1 — полный reconnect.'
            );
            enableEmergencyMsgPolling(30 * 60 * 1000, 'soft reinject exhausted');
          }
        }
      })();
      injectInFlight = reinjectPromise;
      try {
        await reinjectPromise;
      } finally {
        if (injectInFlight === reinjectPromise) injectInFlight = null;
      }
    };
    run().catch((err) => console.error('❌ soft reinject:', err.message));
  }, delayMs);
}

function scheduleInjectRecovery(reason) {
  const reasonText = String(reason || '');
  // Soft-timeout / polling evaluate — Chromium жив, сессию не рвём.
  if (
    /WA_CDP_SOFT_TIMEOUT|WA_SEND_SOFT_TIMEOUT|WA_GETSTATE_SOFT_TIMEOUT|WA_WATCH_PROBE|polling Store\.Msg/i.test(
      reasonText
    )
  ) {
    console.warn(
      `⏳ CDP soft/polling timeout — reconnect не нужен (${reasonText.slice(0, 100)})`
    );
    markChromiumSlow(60000);
    armCdpCooldown(60000, 'soft-no-recovery');
    return;
  }

  // По умолчанию: soft reinject (без destroy / второй Chrome-сессии).
  scheduleSoftReinject(reasonText);
}

const originalClientInject = Client.prototype.inject;
Client.prototype.inject = async function housetenerifeSafeInject(...args) {
  // Сериализуем inject: параллельные framenavigated иначе рвут CDP.
  if (injectInFlight) {
    try {
      await injectInFlight;
    } catch {
      /* предыдущий fail обработает свой catch */
    }
  }

  const run = (async () => {
    try {
      const result = await originalClientInject.apply(this, args);
      softReinjectAttempts = 0;
      return result;
    } catch (err) {
      const errText = String(err?.message || err);
      const authTimeout = err === 'auth timeout' || errText === 'auth timeout';
      const readyTimeout = err === 'ready timeout' || errText === 'ready timeout';
      const cdpTimeout = isPuppeteerProtocolTimeout(err);
      if (!authTimeout && !readyTimeout && !cdpTimeout) throw err;

      const alreadyLive = Boolean(this.info?.wid) || botReady;
      const kind = cdpTimeout
        ? 'CDP/protocol timeout'
        : readyTimeout
          ? 'ready timeout'
          : 'auth timeout';
      console.warn(
        `⚠️ Client.inject: ${kind}${alreadyLive ? ' (navigation после ready)' : ' (старт)'}`
      );

      if (alreadyLive) {
        // Не пробрасываем — иначе unhandledRejection из framenavigated.
        noteCdpHang(180000, { hard: true });
        scheduleInjectRecovery(errText);
        return;
      }
      throw err;
    }
  })();

  injectInFlight = run;
  try {
    return await run;
  } finally {
    if (injectInFlight === run) injectInFlight = null;
  }
};

const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: sessionPath,
    clientId: 'housetenerife-wa',
    rmMaxRetries: 10
  }),
  puppeteer: getPuppeteerLaunchOptions(),
  authTimeoutMs: Math.max(
    60000,
    parseInt(process.env.WA_AUTH_TIMEOUT_MS, 10) || 90000
  ),
  // Имя в «Связанные устройства» — чтобы отличать бота от лишнего Chrome.
  deviceName: process.env.WA_DEVICE_NAME || 'House Tenerife Bot',
  browserName: process.env.WA_BROWSER_NAME || 'Chrome',
  restartOnAuthFail: true,
  // Не плодим вторую Web-сессию поверх первой при конфликте.
  takeoverOnConflict: true,
  takeoverTimeoutMs: 10000
});

// Хранилище истории сообщений для каждого пользователя
// Формат: { chatId: [{ sender: 'user'|'assistant', text: string, timestamp: number }] }
const conversationHistory = new Map();

// Хранилище для отслеживания первого сообщения от каждого пользователя
const firstMessageUsers = new Set();

// Дедупликация входящих сообщений (события message / message_create)
// Формат: Map<msgId, timestamp> - для возможности очистки старых записей
const processedMessageIds = new Map();
const processingMessageIds = new Set(); // уже в обработке (защита от дублей)
const deferredRetryIds = new Set(); // отложенный retry после пустого body
const MAX_PROCESSED_IDS = 10000; // Максимум ID в памяти
const PROCESSED_ID_TTL = 3600000; // 1 час - время хранения ID

// Функция очистки старых ID из processedMessageIds
function cleanupProcessedIds() {
  const now = Date.now();
  let cleaned = 0;
  
  for (const [msgId, timestamp] of processedMessageIds.entries()) {
    if (now - timestamp > PROCESSED_ID_TTL) {
      processedMessageIds.delete(msgId);
      cleaned++;
    }
  }
  
  // Если все еще слишком много записей, удаляем самые старые
  if (processedMessageIds.size > MAX_PROCESSED_IDS) {
    const sorted = Array.from(processedMessageIds.entries())
      .sort((a, b) => a[1] - b[1]);
    const toRemove = sorted.slice(0, processedMessageIds.size - MAX_PROCESSED_IDS);
    for (const [msgId] of toRemove) {
      processedMessageIds.delete(msgId);
      cleaned++;
    }
  }
  
  if (cleaned > 0) {
    console.log(`🧹 Очищено ${cleaned} старых ID из processedMessageIds. Осталось: ${processedMessageIds.size}`);
  }
}

function getMessageId(msg) {
  return msg.id._serialized || msg.id.id || JSON.stringify(msg.id);
}

function isMessageAlreadyHandled(msgId) {
  return (
    processedMessageIds.has(msgId) ||
    processingMessageIds.has(msgId) ||
    deferredRetryIds.has(msgId) ||
    isMessageQueuedInBatch(msgId)
  );
}

// Хранилище для всех активных интервалов и таймеров (для graceful shutdown)
const activeIntervals = new Set();
const activeTimeouts = new Set();

// Обертка для setInterval с отслеживанием
function trackedSetInterval(callback, delay) {
  const id = setInterval(async () => {
    try {
      const result = callback();
      // Если callback возвращает Promise, обрабатываем его
      if (result && typeof result.then === 'function') {
        await result;
      }
    } catch (error) {
      console.error('❌ Ошибка в интервале:', error);
    }
  }, delay);
  activeIntervals.add(id);
  return id;
}

// Обертка для setTimeout с отслеживанием
function trackedSetTimeout(callback, delay) {
  const id = setTimeout(async () => {
    activeTimeouts.delete(id);
    try {
      const result = callback();
      // Если callback возвращает Promise, обрабатываем его
      if (result && typeof result.then === 'function') {
        await result;
      }
    } catch (error) {
      console.error('❌ Ошибка в таймере:', error);
    }
  }, delay);
  activeTimeouts.add(id);
  return id;
}

function scheduleMessageRetry(msg, delayMs = 3000) {
  const msgId = getMessageId(msg);
  if (processedMessageIds.has(msgId) || deferredRetryIds.has(msgId)) return;
  deferredRetryIds.add(msgId);
  console.log(`⏳ [RETRY] Повторная обработка через ${delayMs} мс: ${msgId.substring(0, 24)}...`);
  const chatId = msg.from || msg.id?.remote || '?';
  trackedSetTimeout(() => {
    deferredRetryIds.delete(msgId);
    enqueueForChat(chatId, () => processIncomingMessage(msg, 'retry')).catch((err) => {
      console.error('❌ Ошибка повторной обработки:', err);
    });
  }, delayMs);
}

function startMessageMaintenance() {
  if (global.messageMaintenanceInterval) return;
  global.messageMaintenanceInterval = trackedSetInterval(() => {
    cleanupProcessedIds();
  }, 300000);
  console.log('🧹 Очистка кэша ID сообщений — каждые 5 мин');
  startOutboundRetryLoop();
}

function normalizeMsgTimestamp(ts) {
  if (!ts) return 0;
  return ts < 1000000000000 ? ts * 1000 : ts;
}

/** Старый getChats-polling оставлен только для справки; не запускается. */
function startLegacyMessagePolling() {
  if (global.pollingInterval) return;

  const pollingEnabled =
    process.env.ENABLE_POLLING === '1' || process.env.ENABLE_POLLING === 'true';
  if (!pollingEnabled) {
    console.log(
      '🔄 Polling выкл (по умолчанию). Входящие: события message/message_create. Включить резерв: ENABLE_POLLING=1'
    );
    return;
  }

  // Реже = меньше нагрузка на CDP. События message — основной канал.
  const pollMs = parseInt(process.env.POLLING_INTERVAL_MS, 10) || 15000;
  const maxAgeMs = parseInt(process.env.POLLING_MAX_AGE_MS, 10) || 600000;
  const getChatsSoftMs = Math.max(
    8000,
    parseInt(process.env.POLLING_GETCHATS_TIMEOUT_MS, 10) || 25000
  );
  const reconnectThreshold = 3;
  let pollingCounter = 0;
  let consecutivePollingErrors = 0;
  let lastPollingError = null;
  let pollingInFlight = false;
  let nextPollAt = 0;
  let softErrorStreak = 0;
  let lastSoftErrorLogAt = 0;

  console.log(
    `🔄 Polling входящих каждые ${pollMs / 1000} с (резерв ENABLE_POLLING=1; getChats soft ${getChatsSoftMs / 1000}с; только ЛС${process.env.POLLING_INCLUDE_GROUPS === '1' ? ', группы включены' : ''})`
  );

  global.pollingInterval = trackedSetInterval(async () => {
    if (!botReady) return;
    if (!shouldUseMessagePolling()) return;
    if (pollingInFlight || Date.now() < nextPollAt) return;
    if (isChromiumSlow() || isCdpBusy()) return;
    pollingInFlight = true;

    pollingCounter++;
    if (pollingCounter % 20 === 0) {
      console.log(`🔄 [POLLING] цикл ${pollingCounter}, ID в кэше: ${processedMessageIds.size}`);
      if (lastPollingError) {
        console.warn(`⚠️ [POLLING] последняя ошибка: ${lastPollingError.message}`);
      }
    }

    try {
      const chats = await runExclusiveCdp(
        'polling.getChats',
        () => client.getChats(),
        getChatsSoftMs
      );
      const activeChats = chats.filter(isSafePollingChat);
      let dispatched = 0;

      for (const chat of activeChats) {
        try {
          const messages = await runExclusiveCdp(
            `polling.fetchMessages:${getChatPollingKey(chat)}`,
            () => fetchChatMessagesSafe(chat),
            Math.min(getChatsSoftMs, 10000)
          );
          const sorted = [...messages].sort(
            (a, b) => normalizeMsgTimestamp(b.timestamp) - normalizeMsgTimestamp(a.timestamp)
          );

          for (const msg of sorted) {
            if (msg.fromMe) continue;
            const msgId = getMessageId(msg);
            if (
              processedMessageIds.has(msgId) ||
              processingMessageIds.has(msgId) ||
              isMessageQueuedInBatch(msgId)
            ) {
              continue;
            }

            const age = Date.now() - normalizeMsgTimestamp(msg.timestamp);
            if (age >= maxAgeMs) {
              processedMessageIds.set(msgId, Date.now());
              continue;
            }
            if (isMessageAlreadyHandled(msgId)) continue;

            dispatched++;
            console.log('📨 [POLLING] новое сообщение:', {
              from: msg.from,
              body: msg.body ? msg.body.slice(0, 50) : '(нет текста)',
              ageSec: Math.round(age / 1000)
            });
            dispatchIncomingMessage(msg, 'polling');
          }
        } catch (chatErr) {
          if (isPuppeteerProtocolTimeout(chatErr)) {
            noteCdpHang(180000, { hard: true });
            break;
          }
          if (isCdpSoftTimeout(chatErr)) {
            break;
          }
          if (!isChatLoadError(chatErr) && pollingCounter % 20 === 0) {
            console.warn(`⚠️ [POLLING] чат ${getChatPollingKey(chat)}:`, chatErr.message);
          }
        }
      }

      consecutivePollingErrors = 0;
      softErrorStreak = 0;
      nextPollAt = 0;
      lastPollingError = null;
      clearCdpHang();
      if (pollingCounter % 20 === 0 && dispatched > 0) {
        console.log(`📊 [POLLING] отправлено на обработку: ${dispatched}`);
      }
    } catch (pollError) {
      lastPollingError = pollError;
      consecutivePollingErrors++;
      if (isPollingGetChatsBrokenError(pollError)) {
        disablePollingForProcess(pollError.message);
        nextPollAt = Date.now() + 600000;
        consecutivePollingErrors = 0;
        return;
      }
      const soft =
        isChatLoadError(pollError) ||
        isTransientChatLookupError(pollError) ||
        isPuppeteerProtocolTimeout(pollError) ||
        isCdpSoftTimeout(pollError);
      if (soft) {
        softErrorStreak++;
        const cdpSlow =
          isPuppeteerProtocolTimeout(pollError) ||
          isCdpSoftTimeout(pollError) ||
          pollError?.code === 'WA_CDP_COOLDOWN' ||
          pollError?.code === 'WA_CDP_BUSY';
        if (cdpSlow) {
          const isSoft =
            isCdpSoftTimeout(pollError) && !isPuppeteerProtocolTimeout(pollError);
          const isBusyOrCooldown =
            pollError?.code === 'WA_CDP_BUSY' || pollError?.code === 'WA_CDP_COOLDOWN';
          if (isPuppeteerProtocolTimeout(pollError)) {
            noteCdpHang(300000, { hard: true });
          } else if (!isBusyOrCooldown && !isSoft) {
            noteCdpHang(180000);
          }
          if (!isSoft && !isBusyOrCooldown && shouldRecoverFromCdpHang()) {
            recoverFromCdpHang(pollError.message).catch((err) =>
              console.error('❌ CDP recovery после polling:', err.message)
            );
          }
        }
        if (softErrorStreak >= 3) {
          disablePollingForProcess(
            `getChats soft-timeout ${softErrorStreak}× подряд`
          );
        }
        const backoffMs = Math.min(
          Math.max(pollMs, cdpSlow ? 120000 : 5000) * Math.pow(2, Math.min(softErrorStreak - 1, 3)),
          cdpSlow ? 600000 : 60000
        );
        nextPollAt = Date.now() + backoffMs;
        const now = Date.now();
        const quietLog =
          pollError?.code === 'WA_CDP_BUSY' || pollError?.code === 'WA_CDP_COOLDOWN';
        if (!quietLog && (softErrorStreak === 1 || now - lastSoftErrorLogAt >= 5 * 60 * 1000)) {
          console.warn(
            `⚠️ [POLLING] ${cdpSlow ? 'Chromium/CDP медленный' : 'Store недоступен'} (${pollError.message}); повтор через ${Math.round(backoffMs / 1000)} с`
          );
          lastSoftErrorLogAt = now;
        }
        consecutivePollingErrors = 0;
      } else {
        console.error('❌ [POLLING]:', pollError.message);
      }

      if (!soft && consecutivePollingErrors >= reconnectThreshold) {
        let stillConnected = false;
        try {
          if (!isChromiumSlow()) {
            stillConnected = (await client.getState()) === 'CONNECTED';
          }
        } catch (stateErr) {
          if (isPuppeteerProtocolTimeout(stateErr)) {
            noteCdpHang(180000, { hard: true });
            stillConnected = true;
          }
        }
        if (stillConnected) {
          console.warn(
            `⚠️ [POLLING] ${consecutivePollingErrors} ошибок подряд, но сессия CONNECTED — reconnect пропускаем`
          );
          consecutivePollingErrors = 0;
        } else {
          console.warn(`⚠️ [POLLING] ${consecutivePollingErrors} ошибок подряд → переподключение`);
          consecutivePollingErrors = 0;
          botReady = false;
          reconnectClient().catch((err) =>
            console.error('❌ переподключение после polling:', err.message)
          );
        }
      }
    } finally {
      pollingInFlight = false;
    }

    if (pollingCounter % 100 === 0) {
      cleanupProcessedIds();
    }
  }, pollMs);
}

/**
 * Очень лёгкий polling: только хвост Store.Msg (без filter/sort всей истории).
 * Полный getModelsArray()+sort вешал CDP на 25с+ после mid-session ready.
 */
async function fetchRecentMessagesForPolling(limit = 30, maxAgeMs = 10 * 60 * 1000) {
  if (!client.pupPage) {
    throw Object.assign(new Error('WhatsApp page unavailable'), {
      code: 'WA_POLLING_PAGE_UNAVAILABLE',
    });
  }

  const rows = await client.pupPage.evaluate((maxItems, ageLimitMs) => {
    const collection = window.require?.('WAWebCollections')?.Msg;
    if (!collection || typeof collection.getModelsArray !== 'function') {
      throw new Error('WAWebCollections.Msg unavailable');
    }

    const normalizeId = (id) => {
      if (!id || typeof id !== 'object') return id;
      const normalized = { ...id };
      normalized._serialized = id._serialized ?? id.$1;
      if (id.remote && typeof id.remote === 'object') {
        normalized.remote =
          id.remote._serialized ?? id.remote.$1 ?? String(id.remote);
      }
      return normalized;
    };

    const cutoffSeconds = Math.floor((Date.now() - ageLimitMs) / 1000);
    const all = collection.getModelsArray();
    // Хвост массива ≈ свежие сообщения; не сортируем десятки тысяч моделей.
    const start = Math.max(0, all.length - Math.max(maxItems * 4, 80));
    const out = [];
    for (let i = all.length - 1; i >= start && out.length < maxItems; i -= 1) {
      const message = all[i];
      if (!message?.id || message.id.fromMe || message.isStatusV3) continue;
      const timestamp = Number(message.t || message.timestamp || 0);
      if (!timestamp || timestamp < cutoffSeconds) continue;
      const remote =
        message.id.remote?._serialized ??
        message.id.remote?.$1 ??
        message.id.remote ??
        '';
      if (
        typeof remote !== 'string' ||
        remote.includes('@broadcast') ||
        remote === 'status@broadcast'
      ) {
        continue;
      }
      try {
        const data = message.serialize();
        data.id = normalizeId(data.id);
        out.push(data);
      } catch {
        /* skip broken model */
      }
    }
    return out;
  }, limit, maxAgeMs);

  return rows.map((data) => new Message(client, data));
}

/**
 * Мягкий reload страницы WA Web — восстанавливает Msg.add / send без второго Chrome.
 * force=true: даже при непустой очереди исходящих (иначе при SEND timeout reload никогда не случится).
 */
async function softReloadWhatsAppPage(reason = '', { force = false } = {}) {
  if (softReloadInFlight || isReconnecting || cdpRecoveryInFlight) return false;
  if (typeof isManualLogoutInProgress === 'boolean' && isManualLogoutInProgress) return false;
  const minGapMs = Math.max(
    5 * 60 * 1000,
    parseInt(process.env.WA_SOFT_RELOAD_MIN_MS, 10) || 5 * 60 * 1000
  );
  if (lastSoftReloadAt && Date.now() - lastSoftReloadAt < minGapMs) {
    console.warn(
      `⏳ Soft reload пропущен (cooldown ${Math.round((minGapMs - (Date.now() - lastSoftReloadAt)) / 1000)}с)`
    );
    return false;
  }
  if (!client?.pupPage) return false;
  if (!force && (pendingOutbound.size > 0 || processingMessageIds.size > 0)) {
    console.warn(
      `⏳ Soft reload отложен: исходящие=${pendingOutbound.size}, processing=${processingMessageIds.size}`
    );
    return false;
  }

  softReloadInFlight = true;
  lastSoftReloadAt = Date.now();
  pauseMessagePolling(90000);
  // Отложить retry на время reload — не слать в мёртвый CDP.
  for (const [, item] of pendingOutbound) {
    item.nextAt = Math.max(item.nextAt, Date.now() + 45000);
  }
  console.warn(
    `🔄 Soft reload WhatsApp page (${String(reason).slice(0, 120)})` +
      (force ? ' [force]' : '') +
      ' — без dual Chrome'
  );
  try {
    // Не ждём abandoned forever — reload сбрасывает контекст.
    cdpAbandonedWork = null;
    cdpAbandonedLabel = '';
    cdpActiveOps = 0;
    cdpActiveLabel = '';
    cdpCooldownUntil = 0;
    sendSoftTimeoutStreak = 0;
    chromiumSlowUntil = Date.now() + 20000;
    await client.pupPage.reload({
      waitUntil: 'domcontentloaded',
      timeout: Math.max(60000, parseInt(process.env.WA_SOFT_RELOAD_TIMEOUT_MS, 10) || 90000),
    });
    // framenavigated → inject → ready; emergency polling подхватит дальше.
    enableEmergencyMsgPolling(20 * 60 * 1000, 'after soft reload', { settleMs: 30000 });
    scheduleOutboundFlushSoon(35000);
    console.log('✅ Soft reload WhatsApp page завершён');
    return true;
  } catch (err) {
    console.warn(`⚠️ Soft reload не удался: ${String(err?.message || err).slice(0, 120)}`);
    scheduleSoftReinject(`soft reload failed: ${err?.message || err}`);
    return false;
  } finally {
    softReloadInFlight = false;
  }
}

/**
 * Лёгкая проверка Store (только если включён polling).
 * hasSynced у WA Web часто вечно false при живой сессии — не ждём его.
 * Не долбим CDP в цикле: один-два быстрых probe, иначе abandoned evaluate вешает reply.
 */
let storeSyncWaitInFlight = null;

async function waitForWhatsAppStoreSync(timeoutMs = 20000) {
  if (!shouldUseStoreMsgPolling()) {
    return true; // polling выкл — событиям sync не нужен
  }
  if (storeSyncWaitInFlight) return storeSyncWaitInFlight;
  if (!client.pupPage) return false;

  storeSyncWaitInFlight = (async () => {
    const started = Date.now();
    let attempts = 0;
    const maxAttempts = 3;

    while (Date.now() - started < timeoutMs && attempts < maxAttempts) {
      if (isReconnecting || isManualLogoutInProgress) return false;
      if (isCdpBusy() || isCdpCooldown()) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      attempts += 1;
      try {
        const snap = await runExclusiveCdp(
          'sync.probe',
          () =>
            client.pupPage.evaluate(() => {
              try {
                const stream = window.require('WAWebStreamModel')?.Stream;
                const socket = window.require('WAWebSocketModel')?.Socket;
                const msg = window.require('WAWebCollections')?.Msg;
                return {
                  hasSynced: Boolean(stream?.hasSynced),
                  socketState: socket?.state || null,
                  hasMsgApi: typeof msg?.getModelsArray === 'function',
                  msgCount:
                    typeof msg?.getModelsArray === 'function'
                      ? msg.getModelsArray().length
                      : -1,
                };
              } catch (e) {
                return { error: String(e?.message || e) };
              }
            }),
          3500
        );

        // Достаточно живого Store + socket; hasSynced часто никогда не станет true
        const ready =
          snap?.hasMsgApi &&
          Number(snap.msgCount) >= 0 &&
          (snap.hasSynced === true ||
            snap.socketState === 'CONNECTED' ||
            Number(snap.msgCount) > 0);

        if (ready) {
          console.log(
            `✅ WA Store готов к polling (msgs≈${snap.msgCount}, synced=${snap.hasSynced}, socket=${snap.socketState})`
          );
          return true;
        }
        console.log('⏳ WA Store ещё не готов…', snap);
      } catch (err) {
        console.warn(`⏳ Sync probe: ${String(err?.message || err).slice(0, 100)}`);
        pauseMessagePolling(30000);
        break; // не долбим CDP после timeout
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
    console.warn(
      '⚠️ WA Store sync не подтверждён быстро — polling отложен, события message работают'
    );
    return false;
  })();

  try {
    return await storeSyncWaitInFlight;
  } finally {
    storeSyncWaitInFlight = null;
  }
}

/**
 * Store.Msg polling — страховка, когда events message «засыпают» после повторного ready.
 * Выключить: DISABLE_POLLING=1. Раньше выкл по умолчанию → бот глух после mid-session ready.
 */
function shouldUseStoreMsgPolling() {
  if (process.env.DISABLE_POLLING === '1' || process.env.DISABLE_POLLING === 'true') {
    return false;
  }
  // После inject fail / повторного ready — обязательно.
  if (emergencyMsgPollingUntil > Date.now()) {
    return true;
  }
  // Явное выключение только через DISABLE_POLLING; ENABLE_*=0 тоже гасит.
  if (
    process.env.ENABLE_MSG_POLLING === '0' ||
    process.env.ENABLE_MSG_POLLING === 'false' ||
    process.env.ENABLE_POLLING === '0' ||
    process.env.ENABLE_POLLING === 'false'
  ) {
    return false;
  }
  return true;
}

/** Резервный polling без getChats (Store.Msg). По умолчанию ВКЛ. */
function startMessagePolling() {
  if (global.pollingInterval) return;
  if (!shouldUseStoreMsgPolling()) {
    console.log(
      '🔄 Polling Store.Msg: выкл (DISABLE_POLLING/ENABLE_MSG_POLLING=0). Входящие только через события.'
    );
    return;
  }

  // ed83bc2 опрашивал каждые 3с через getChats; Store.Msg легче — 8с достаточно.
  const pollMs = Math.max(5000, parseInt(process.env.POLLING_INTERVAL_MS, 10) || 8000);
  const maxAgeMs = parseInt(process.env.POLLING_MAX_AGE_MS, 10) || 10 * 60 * 1000;
  const softTimeoutMs = Math.max(
    5000,
    parseInt(process.env.POLLING_MESSAGES_TIMEOUT_MS, 10) || 8000
  );
  const emergencySoftTimeoutMs = Math.max(
    softTimeoutMs,
    parseInt(process.env.POLLING_EMERGENCY_TIMEOUT_MS, 10) || 25000
  );
  let pollingInFlight = false;
  let nextPollAt = 0;
  let errorStreak = 0;
  let lastErrorLogAt = 0;

  console.log(
    `🔄 Polling последних сообщений каждые ${pollMs / 1000}с (Store.Msg, без getChats; emergency timeout ${Math.round(emergencySoftTimeoutMs / 1000)}с)`
  );

  global.pollingInterval = trackedSetInterval(async () => {
    if (!botReady || isReconnecting || cdpRecoveryInFlight || softReloadInFlight) return;
    if (!shouldUseStoreMsgPolling()) return;
    if (Date.now() < pollingPauseUntil) return;
    if (processingMessageIds.size > 0 || pendingOutbound.size > 0) return;
    if (pollingInFlight || Date.now() < nextPollAt) return;
    // Abandoned evaluate ещё в CDP — новые polling только усугубят зависание.
    if (hasAbandonedCdpWork()) return;
    // Emergency polling после inject fail — не блокируем коротким chromiumSlow/cooldown.
    const emergency = emergencyMsgPollingUntil > Date.now();
    if (!emergency && (isCdpBusy() || isCdpCooldown() || isChromiumSlow())) return;
    if (emergency && isCdpBusy()) return;
    pollingInFlight = true;

    try {
      const messages = await runExclusiveCdp(
        'polling.messages',
        () => fetchRecentMessagesForPolling(emergency ? 20 : 30, maxAgeMs),
        emergency ? emergencySoftTimeoutMs : softTimeoutMs
      );

      errorStreak = 0;
      nextPollAt = 0;
      for (const msg of messages) {
        const from = String(msg.from || msg.id?.remote || '');
        if (!from || msg.fromMe) continue;
        if (from.endsWith('@g.us') && process.env.POLLING_INCLUDE_GROUPS !== '1') continue;

        const msgId = getMessageId(msg);
        if (!msgId || isMessageAlreadyHandled(msgId)) continue;
        const age = Date.now() - normalizeMsgTimestamp(msg.timestamp);
        if (age < 0 || age > maxAgeMs) continue;

        console.log('📨 [POLLING] новое сообщение:', {
          from,
          body: msg.body ? msg.body.slice(0, 50) : '(нет текста)',
          ageSec: Math.round(age / 1000),
        });
        // pause задаёт dispatchIncomingMessage; не растягиваем на 2 мин.
        dispatchIncomingMessage(msg, 'polling');
        break;
      }
    } catch (err) {
      const emergencyNow = emergencyMsgPollingUntil > Date.now();
      const isBusy = err?.code === 'WA_CDP_BUSY' || err?.code === 'WA_CDP_COOLDOWN';
      const isSoft =
        isCdpSoftTimeout(err) || isPuppeteerProtocolTimeout(err);
      if (!isBusy) errorStreak += 1;
      // Emergency: не спамим evaluate; при 2 soft-timeout → soft reload страницы.
      const backoffMs = isBusy
        ? 5000
        : emergencyNow
          ? Math.min(15000 * 2 ** Math.min(Math.max(errorStreak - 1, 0), 2), 60000)
          : Math.min(20000 * 2 ** Math.min(Math.max(errorStreak - 1, 0), 3), 3 * 60 * 1000);
      nextPollAt = Date.now() + backoffMs;
      const now = Date.now();
      const errMsg = String(err?.message || err);
      if (!isBusy && (errorStreak === 1 || now - lastErrorLogAt >= 5 * 60 * 1000)) {
        const kind = isSoft
          ? 'soft-timeout'
          : /Msg unavailable|getModelsArray/i.test(errMsg)
            ? 'Store.Msg недоступен'
            : 'ошибка';
        console.warn(
          `⚠️ [POLLING] ${kind} (${errMsg.slice(0, 120)}); повтор через ${Math.round(backoffMs / 1000)}с`
        );
        lastErrorLogAt = now;
      }

      if (emergencyNow && isSoft && !isBusy && errorStreak >= 2) {
        pauseMessagePolling(60000);
        console.warn(
          '⚠️ Emergency polling 2× soft-timeout — soft reload WhatsApp page вместо спама CDP'
        );
        softReloadWhatsAppPage('emergency polling soft-timeout streak').catch((reloadErr) =>
          console.warn('⚠️ softReload:', reloadErr.message)
        );
        errorStreak = 0;
        return;
      }

      // Soft-timeout уже ставит pause внутри runExclusiveCdp — не удлиняем до минут.
      if (isSoft && !isBusy) {
        if (!emergencyNow) {
          pauseMessagePolling(Math.min(backoffMs, 60000));
        }
        return;
      }

      if (
        /Execution context was destroyed|WhatsApp page unavailable/i.test(errMsg)
      ) {
        scheduleInjectRecovery(`polling page destroyed: ${errMsg}`);
      }
    } finally {
      pollingInFlight = false;
    }
  }, pollMs);
}

async function withChatTyping(msg, work) {
  // Не трогаем CDP для typing, если Chromium уже медленный — иначе AI ждёт зависший getChat.
  if (isChromiumSlow() || isCdpBusy() || isLidChatId(msg?.from || msg?.id?.remote)) {
    return work();
  }
  let chat;
  try {
    chat = await Promise.race([
      msg.getChat(),
      new Promise((_, reject) =>
        setTimeout(() => {
          const err = new Error('typing getChat soft timeout');
          err.code = 'WA_SEND_SOFT_TIMEOUT';
          reject(err);
        }, 8000)
      ),
    ]);
    if (typeof chat.sendStateTyping === 'function') {
      await Promise.race([
        chat.sendStateTyping(),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  } catch {
    chat = null;
  }
  try {
    return await work();
  } finally {
    try {
      if (chat && typeof chat.clearState === 'function' && !isChromiumSlow()) {
        await Promise.race([
          chat.clearState(),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    } catch {
      /* ignore */
    }
  }
}

function dispatchIncomingMessage(msg, source) {
  if (msg.fromMe) return;
  cancelInjectRecovery('входящее сообщение');
  // НЕ глушим polling на 20с здесь: сообщение сначала идёт в debounce 2.5с,
  // и если events отвалятся в этом окне — polling должен подхватить дописку пользователя.
  // Пауза polling — только в flush/send (processReplyBatchFlush / sendMessageSafely).
  if (source === 'polling') {
    pauseMessagePolling(15000);
  }
  if (source === 'message' || source === 'message_create') {
    touchIncomingEvent();
    clearEmergencyMsgPolling('события message снова работают');
  } else {
    touchWhatsAppActivity();
  }
  const chatId = msg.from || msg.id?.remote || '?';
  enqueueForChat(chatId, () => processIncomingMessage(msg, source)).catch((error) => {
    console.error(`❌ Ошибка обработки сообщения (${source}):`, error.message);
  });
}

/** @returns {Promise<'processed'|'retry'|'skip'|'debounced'|null>} */
async function processIncomingMessage(msg, source = 'unknown', opts = {}) {
  const msgId = getMessageId(msg);
  if (processedMessageIds.has(msgId)) return null;
  if (isMessageQueuedInBatch(msgId)) {
    console.log(`⏭️ [DEDUP] Уже в пачке ожидания (${source}): ${msgId.substring(0, 24)}...`);
    return 'debounced';
  }
  if (processingMessageIds.has(msgId)) {
    console.log(`⏭️ [DEDUP] Сообщение уже обрабатывается (${source}): ${msgId.substring(0, 24)}...`);
    return null;
  }
  if (deferredRetryIds.has(msgId) && source !== 'retry') {
    console.log(`⏭️ [DEDUP] Ожидается отложенный retry (${source})`);
    return null;
  }

  if (!opts.skipReplyBatch) {
    const debounce = await shouldDebounceForReply(msg);
    if (debounce) {
      const queued = scheduleReplyBatch(
        debounce.chatId,
        debounce.msg,
        source,
        (chatId, messages, src) =>
          enqueueForChat(chatId, () => processReplyBatchFlush(chatId, messages, src)),
        trackedSetTimeout
      );
      if (queued === 'duplicate') {
        console.log(`⏭️ [DEDUP] Уже в пачке ожидания (${source}): ${msgId.substring(0, 24)}...`);
      }
      return 'debounced';
    }
  }

  processingMessageIds.add(msgId);
  try {
    const status = await handleIncomingMessage(msg, opts);
    if (status === 'retry') {
      scheduleMessageRetry(msg);
      return status;
    }
    if (status && status !== 'debounced') {
      processedMessageIds.set(msgId, Date.now());
    }
    return status;
  } finally {
    processingMessageIds.delete(msgId);
    resumeMessagePollingSoon(15000);
  }
}

async function processReplyBatchFlush(chatId, messages, source) {
  const pending = messages.filter((m) => !processedMessageIds.has(getMessageId(m)));
  if (!pending.length) return;

  // Пауза polling только на время AI/send — не на окно debounce 2.5с.
  pauseMessagePolling(Math.max(REPLY_WAIT_MS + 5000, 20000));
  for (const m of pending) {
    processingMessageIds.add(getMessageId(m));
  }
  try {
    await processBatchedIncomingMessages(pending, source);
    for (const m of pending) {
      processedMessageIds.set(getMessageId(m), Date.now());
    }
  } finally {
    for (const m of pending) {
      processingMessageIds.delete(getMessageId(m));
    }
    resumeMessagePollingSoon(8000);
  }
}

async function processBatchedIncomingMessages(messages, source) {
  if (!messages.length) return;

  // Уникальные сообщения по id (на случай гонки message / message_create)
  const byId = new Map();
  for (const m of messages) {
    const id = getMessageId(m);
    if (!id || byId.has(id)) continue;
    byId.set(id, m);
  }
  const uniqueMessages = Array.from(byId.values());

  const resolved = [];
  for (const m of uniqueMessages) {
    const r = await resolveMessageText(m);
    if (r.text || isImageMessage(r.msg)) {
      resolved.push({ msg: r.msg, text: r.text, msgId: getMessageId(r.msg) });
    }
  }
  if (!resolved.length) return;

  if (resolved.length === 1) {
    await handleIncomingMessage(resolved[0].msg, { skipReplyBatch: true });
    return;
  }

  console.log(
    `📦 Пачка ${resolved.length} сообщ. → один ответ: ${resolved.map((r) => r.text.slice(0, 50)).join(' | ')}`
  );

  // Фото без подписи не теряется из пачки. Если в пачке есть фото, оно становится
  // primary-сообщением для vision, а весь соседний текст передаётся как контекст.
  const primary = [...resolved].reverse().find((r) => isImageMessage(r.msg)) || resolved[resolved.length - 1];
  const prepend = resolved
    .filter((r) => r !== primary && String(r.text || '').trim())
    .map((r) => r.text);
  await handleIncomingMessage(primary.msg, {
    skipReplyBatch: true,
    prependUserTexts: prepend,
    batchMessages: resolved,
  });
}

// Максимальное количество сообщений в оперативной истории (после деплоя поднимается из SQLite)
const MAX_HISTORY_LENGTH = Math.max(
  20,
  parseInt(process.env.CONVERSATION_RUNTIME_LIMIT, 10) || 80
);

function ensureHistoryHydrated(chatId) {
  try {
    const result = hydrateConversationHistory(
      conversationHistory,
      chatId,
      getPersistedMessages,
      MAX_HISTORY_LENGTH
    );
    if (result.hydrated && result.count > 0) {
      console.log(`🧠 История ${chatId} восстановлена: ${result.count} сообщений`);
    }
    return result;
  } catch (e) {
    console.warn(`⚠️ Не удалось восстановить историю ${chatId}:`, e.message);
    if (!conversationHistory.has(String(chatId))) {
      conversationHistory.set(String(chatId), []);
    }
    return { hydrated: false, count: 0 };
  }
}

// Функция для добавления сообщения в историю
function persistChatMessage(chatId, role, text, extra = {}) {
  if (!chatId || !text) return;
  try {
    persistMessage(chatId, { role, text, ...extra });
    touchHandoffActivity(chatId);
    const { onConversationMessage } = require('./property-interest');
    Promise.resolve(onConversationMessage(chatId, role, text, extra.language || 'ru')).catch((err) => {
      console.warn('⚠️ onConversationMessage:', err.message);
    });
  } catch (e) {
    console.warn('⚠️ persistChatMessage:', e.message);
  }
}

function addToHistory(chatId, sender, text, { persist = true, language = null } = {}) {
  ensureHistoryHydrated(chatId);
  if (!conversationHistory.has(chatId)) {
    conversationHistory.set(chatId, []);
  }
  
  const history = conversationHistory.get(chatId);
  history.push({
    sender: sender,
    text: text,
    timestamp: Date.now()
  });
  
  // Ограничиваем размер истории
  if (history.length > MAX_HISTORY_LENGTH) {
    history.shift(); // Удаляем самое старое сообщение
  }

  if (!persist || !text) return;

  const extra = language ? { language } : {};
  if (sender === 'user') {
    persistChatMessage(chatId, 'user', text, extra);
  } else if (sender === 'assistant') {
    persistChatMessage(chatId, 'assistant', text, extra);
  }
}

// Функция для получения истории разговора (оперативная + гидратация из SQLite)
function pickIncomingDisplayName(msg, chat) {
  const names = [
    chat?.name,
    msg?._data?.notifyName,
    msg?.notifyName,
    msg?._data?.verifiedName,
    msg?._data?.pushname,
  ];
  for (const raw of names) {
    const n = String(raw || '').trim();
    if (!n || n === '(без имени)') continue;
    if (/^\+?\d[\d\s()-]{6,}$/.test(n)) continue;
    return n;
  }
  return '';
}

function getHistory(chatId) {
  ensureHistoryHydrated(chatId);
  return conversationHistory.get(chatId) || [];
}

/** Полная история из SQLite для отчётов менеджеру и handoff (не обрезается деплоем). */
function getHistoryForAnalysis(chatId) {
  const full = loadFullHistory(chatId);
  if (full.length) return full;
  return getHistory(chatId);
}

function queuePropertyInterestReport(chatId, dialogLanguage, preview, properties) {
  setImmediate(async () => {
    if (isLidChatId(chatId)) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const resolved = await ensureLidPhoneResolved(chatId);
          if (resolved?.phoneDisplay && !/whatsapp id/i.test(resolved.phoneDisplay)) break;
        } catch {
          /* retry below */
        }
        if (attempt < 2) {
          // Отчёт работает в фоне: даём завершиться текущему CDP send и повторяем LID→MSISDN.
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        }
      }
    }
    let clientName = '';
    try {
      const { getClient } = require('./clients-store');
      const c = getClient(chatId);
      if (c?.name) clientName = String(c.name).trim();
      const hist = getHistoryForAnalysis(chatId);
      for (let i = hist.length - 1; i >= 0; i--) {
        if (hist[i]?.sender !== 'user') continue;
        const spoken = extractClientName(hist[i].text || '');
        if (spoken) {
          clientName = spoken;
          break;
        }
      }
    } catch (e) {
      console.warn('⚠️ report clientName:', e.message);
    }
    let discussed = [];
    try {
      const { getDiscussedProperties } = require('./property-interest');
      discussed = getDiscussedProperties(chatId, dialogLanguage);
    } catch {
      discussed = [];
    }
    queueManagerDialogReport({
      chatId,
      trigger: 'property_interest',
      language: dialogLanguage,
      preview: String(preview || '').slice(0, 300),
      clientName,
      properties: properties || [],
      discussedProperties: discussed,
      conversationHistory: getHistoryForAnalysis(chatId),
    }).catch((err) => console.warn('⚠️ manager dialog report:', err.message));
  });
}

async function notifyIncomingTelegramWithResolvedPhone(payload = {}) {
  const chatId = String(payload.chatId || '');
  let phone = '';
  if (isLidChatId(chatId)) {
    for (let attempt = 0; attempt < 3 && !phone; attempt += 1) {
      try {
        const resolved = await ensureLidPhoneResolved(chatId, {
          notifyName: payload.chatName || '',
        });
        if (resolved?.phoneDisplay && !/whatsapp id/i.test(resolved.phoneDisplay)) {
          phone = resolved.phoneDisplay;
        }
      } catch {
        /* retry below */
      }
      if (!phone && attempt < 2) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    if (!phone) phone = 'Номер WhatsApp определяется';
  } else {
    const digits = String(payload.phone || formatCustomerPhone(chatId)).replace(/\D/g, '');
    phone = digits ? `+${digits}` : '';
  }
  return telegramNotify.notifyIncomingWhatsAppMessage({ ...payload, phone });
}

async function sendManagerMessage(chatId, text, { managerId = '', managerName = '' } = {}) {
  if (!botReady || !client) {
    return { success: false, status: 503, message: 'WhatsApp бот не готов' };
  }
  try {
    await client.sendMessage(chatId, text, { sendSeen: false });
    addToHistory(chatId, 'assistant', text, { persist: false });
    const message = persistMessage(chatId, {
      role: 'manager',
      text,
      managerId,
      managerName,
    });
    touchHandoffActivity(chatId);
    setAiDisabled(chatId, true);
    console.log(`👤 Менеджер ${managerName || managerId} → ${chatId}`);
    return {
      success: true,
      message,
      settings: getChatSettings(chatId),
    };
  } catch (e) {
    console.error('❌ sendManagerMessage:', e.message);
    return { success: false, status: 500, message: e.message || 'Не удалось отправить сообщение' };
  }
}

let missedSyncInFlight = null;
let catchUpInFlight = new Set();

/**
 * Снимок пропущенных входящих из Store без getChats().
 * Собирает НЕ только последнее: по каждому ЛС — пачка сообщений в окне age.
 */
async function fetchMissedInboundSnapshots({
  maxAgeMs,
  maxItems,
  perChatLimit = 80,
  focusChatId = '',
  focusChatIds = [],
  budgetMs = 45000,
}) {
  if (!client?.pupPage) {
    throw Object.assign(new Error('WhatsApp page unavailable'), {
      code: 'WA_POLLING_PAGE_UNAVAILABLE',
    });
  }

  const focusList = [
    ...new Set(
      [...(focusChatIds || []), focusChatId]
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    ),
  ];

  return client.pupPage.evaluate(
    async (ageLimitMs, maxTotal, perChat, focusIds, deadlineAt) => {
      const collections = window.require?.('WAWebCollections');
      if (!collections) throw new Error('WAWebCollections unavailable');

      const Msg = collections.Msg;
      const Chat = collections.Chat;
      if (!Msg || typeof Msg.getModelsArray !== 'function') {
        throw new Error('WAWebCollections.Msg unavailable');
      }

      const cutoffSeconds = Math.floor((Date.now() - ageLimitMs) / 1000);
      const seen = new Set();
      const out = [];
      const chatIds = new Set();
      const focusSet = new Set((focusIds || []).filter(Boolean));
      const hasFocus = focusSet.size > 0;

      const isDmRemote = (remote) =>
        typeof remote === 'string' &&
        /@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(remote);

      const phoneCache = new Map();
      const resolvePhoneDigits = (remote) => {
        if (!remote || typeof remote !== 'string') return null;
        if (phoneCache.has(remote)) return phoneCache.get(remote);
        let digits = null;
        try {
          if (remote.endsWith('@c.us') || remote.endsWith('@s.whatsapp.net')) {
            digits = remote.replace(/@.*$/, '').replace(/\D/g, '') || null;
          } else if (remote.endsWith('@lid')) {
            const WidFactory = window.require?.('WAWebWidFactory');
            const wid = WidFactory?.createWid?.(remote);
            let phone = null;
            try {
              const { toPn } = window.require('WAWebLidMigrationUtils') || {};
              const mapped = typeof toPn === 'function' ? toPn(wid) : null;
              phone = mapped?._serialized || mapped?.user || null;
            } catch {
              /* ignore */
            }
            if (!phone) {
              try {
                const phoneWid = window.require('WAWebApiContact')?.getPhoneNumber?.(wid);
                phone = phoneWid?._serialized || phoneWid?.user || null;
              } catch {
                /* ignore */
              }
            }
            if (!phone) {
              try {
                const contact = collections.Contact?.get?.(remote);
                const pn = contact?.phoneNumber || contact?.id;
                const serialized =
                  pn?._serialized ||
                  (pn?.user && pn?.server ? `${pn.user}@${pn.server}` : '') ||
                  '';
                if (/@c\.us$/i.test(serialized) || pn?.server === 'c.us') {
                  phone = serialized || pn.user;
                }
              } catch {
                /* ignore */
              }
            }
            if (phone) {
              digits = String(phone).replace(/@.*$/, '').replace(/\D/g, '') || null;
            }
          }
        } catch {
          digits = null;
        }
        if (digits && (digits.length < 8 || digits.length > 15)) digits = null;
        phoneCache.set(remote, digits);
        return digits;
      };

      const matchesFocus = (remote) => {
        if (!hasFocus) return true;
        if (focusSet.has(remote)) return true;
        const digits = resolvePhoneDigits(remote);
        if (!digits) return false;
        for (const focus of focusSet) {
          if (focus.endsWith('@c.us') || focus.endsWith('@s.whatsapp.net')) {
            if (focus.replace(/@.*$/, '').replace(/\D/g, '') === digits) return true;
          }
          if (focusSet.has(`${digits}@c.us`)) return true;
        }
        return false;
      };

      const extractBody = (message) => {
        const type = String(message?.type || 'chat');
        const raw =
          message?.body ||
          message?.caption ||
          message?.text ||
          message?.matchedText ||
          message?._data?.body ||
          message?._data?.caption ||
          message?._data?.matchedText ||
          (Array.isArray(message?.links) && (message.links[0]?.link || message.links[0]?.url)) ||
          (Array.isArray(message?._data?.links) &&
            (message._data.links[0]?.link || message._data.links[0]?.url)) ||
          '';
        const text = String(raw || '').trim();
        const compact = text.replace(/\s+/g, '');
        if (
          type !== 'chat' &&
          compact.length > 300 &&
          /^[a-z0-9+/=]+$/i.test(compact)
        ) {
          return `[${type}]`;
        }
        if (text) return text.slice(0, 4000);
        if (type && type !== 'chat') return `[${type}]`;
        return '';
      };

      const pushMsg = (message) => {
        if (!message?.id || message.isNotification || message.isStatusV3) return false;
        const timestamp = Number(message.t || message.timestamp || 0);
        if (!timestamp || timestamp < cutoffSeconds) return false;
        const remote =
          message.id.remote?._serialized ??
          message.id.remote?.$1 ??
          message.id.remote ??
          '';
        if (!isDmRemote(remote)) return false;
        if (!matchesFocus(remote)) return false;

        const serialized =
          message.id._serialized ||
          message.id.$1 ||
          `${message.id.fromMe ? 'true' : 'false'}_${remote}_${message.id.id || ''}`;
        if (!serialized || seen.has(serialized)) return false;
        seen.add(serialized);

        const body = extractBody(message);
        if (!body) return false;

        out.push({
          waMessageId: serialized,
          chatId: remote,
          body,
          timestamp,
          notifyName: String(
            message.notifyName || message._data?.notifyName || message.pushname || ''
          ).slice(0, 120),
          type: String(message.type || 'chat'),
          phoneDigits: resolvePhoneDigits(remote),
          fromMe: Boolean(message.id.fromMe || message.fromMe),
        });
        chatIds.add(remote);
        return true;
      };

      const collectFromChat = async (chat) => {
        if (!chat) return;
        const id =
          chat.id?._serialized ||
          chat.id?.$1 ||
          (typeof chat.id === 'string' ? chat.id : '');
        if (!isDmRemote(id)) return;
        if (!matchesFocus(id)) return;

        // Догружаем историю чата вглубь — без короткого Promise.race,
        // который раньше обрывал загрузку и оставлял только хвост.
        try {
          const loadEarlier =
            (typeof chat.loadEarlierMsgs === 'function' && chat.loadEarlierMsgs.bind(chat)) ||
            (chat.msgs && typeof chat.msgs.loadEarlierMsgs === 'function'
              ? chat.msgs.loadEarlierMsgs.bind(chat.msgs)
              : null);
          if (loadEarlier) {
            const countMsgs = () =>
              typeof chat.msgs?.getModelsArray === 'function'
                ? chat.msgs.getModelsArray().length
                : 0;
            const oldestT = () => {
              const arr =
                typeof chat.msgs?.getModelsArray === 'function' ? chat.msgs.getModelsArray() : [];
              let min = 0;
              for (const m of arr) {
                const t = Number(m?.t || m?.timestamp || 0);
                if (t && (!min || t < min)) min = t;
              }
              return min;
            };
            const maxPasses = hasFocus ? 40 : 16;
            for (let p = 0; p < maxPasses; p += 1) {
              if (Date.now() > deadlineAt) break;
              const oldest = oldestT();
              if (oldest && oldest <= cutoffSeconds) break;
              if (chat.msgs?.msgLoadState?.noEarlierMsgs) break;
              const before = countMsgs();
              try {
                // eslint-disable-next-line no-await-in-loop
                await loadEarlier();
              } catch {
                break;
              }
              // eslint-disable-next-line no-await-in-loop
              await new Promise((resolve) => setTimeout(resolve, 80));
              if (countMsgs() <= before) break;
            }
          }
        } catch {
          /* loadEarlier недоступен — берём что есть в msgs */
        }

        const msgs =
          typeof chat.msgs?.getModelsArray === 'function'
            ? chat.msgs.getModelsArray()
            : [];
        let taken = 0;
        for (let i = msgs.length - 1; i >= 0 && taken < perChat; i -= 1) {
          if (pushMsg(msgs[i])) taken += 1;
        }
      };

      // 1) Хвост глобального Msg — находим активные чаты
      const all = Msg.getModelsArray();
      const start = Math.max(0, all.length - Math.max(maxTotal * 8, 800));
      for (let i = all.length - 1; i >= start; i -= 1) {
        const message = all[i];
        if (!message?.id || message.isNotification || message.isStatusV3) continue;
        const remote =
          message.id.remote?._serialized ??
          message.id.remote?.$1 ??
          message.id.remote ??
          '';
        if (isDmRemote(remote) && matchesFocus(remote)) {
          chatIds.add(remote);
          pushMsg(message);
        }
      }

      // 2) ВСЕ личные чаты с активностью в окне (самые свежие — первыми)
      if (Chat && typeof Chat.getModelsArray === 'function') {
        const chatTime = (chat) =>
          Number(
            chat.t ||
              chat.lastReceivedKey?.t ||
              chat.msgs?.getModelsArray?.()?.slice?.(-1)?.[0]?.t ||
              0
          );
        const chats = [...Chat.getModelsArray()].sort((a, b) => chatTime(b) - chatTime(a));
        for (const chat of chats) {
          if (Date.now() > deadlineAt) break;
          try {
            const id =
              chat.id?._serialized ||
              chat.id?.$1 ||
              (typeof chat.id === 'string' ? chat.id : '');
            if (!isDmRemote(id)) continue;
            if (!matchesFocus(id)) continue;

            const unread = Number(chat.unreadCount || 0);
            const lastT = chatTime(chat);
            // Пропускаем только чаты, где точно нет активности в окне
            if (!hasFocus && lastT > 0 && lastT < cutoffSeconds && unread <= 0 && !chatIds.has(id)) {
              continue;
            }

            // eslint-disable-next-line no-await-in-loop
            await collectFromChat(chat);
          } catch {
            /* skip broken chat model */
          }
        }

        // Focus: Chat.get(id) для каждого alias, если не нашли в массиве
        if (hasFocus && Chat.get) {
          for (const focusId of focusSet) {
            try {
              const focused = Chat.get(focusId);
              if (focused) await collectFromChat(focused);
            } catch {
              /* ignore */
            }
          }
        }
      }

      // Если всё же больше лимита — оставляем САМЫЕ СВЕЖИЕ, а не самые старые
      const sorted = out.sort((a, b) => a.timestamp - b.timestamp);
      return sorted.length > maxTotal ? sorted.slice(-maxTotal) : sorted;
    },
    maxAgeMs,
    maxItems,
    perChatLimit,
    focusList,
    Date.now() + Math.max(5000, budgetMs)
  );
}

/** Импорт снимков в SQLite/клиентов без автоответа. */
function importMissedSnapshots(snapshots = []) {
  let imported = 0;
  const touched = new Map();
  const {
    updateClientResolvedPhone,
    resolveImportChatId,
    getChatAliases,
  } = require('./clients-store');
  const {
    mergeMessagesIntoChat,
    recomputeUserConversationMetadata,
  } = require('./conversation-store');

  // Даже для уже известных сообщений сохраняем найденный MSISDN у @lid.
  for (const snap of snapshots || []) {
    const rawChatId = String(snap.chatId || '');
    const phoneDigits = String(snap.phoneDigits || '').replace(/\D/g, '');
    if (!rawChatId || !phoneDigits) continue;
    try {
      const targetId = resolveImportChatId(rawChatId, phoneDigits);
      updateClientResolvedPhone(targetId, phoneDigits, {
        notifyName: snap.notifyName || '',
      });
      if (rawChatId !== targetId) {
        updateClientResolvedPhone(rawChatId, phoneDigits, {
          notifyName: snap.notifyName || '',
        });
      }
    } catch {
      /* ignore */
    }
  }

  for (const snap of snapshots || []) {
    const rawChatId = String(snap.chatId || '');
    const waMessageId = String(snap.waMessageId || '');
    if (!rawChatId || !waMessageId) continue;
    if (hasWaMessageId(waMessageId)) {
      processedMessageIds.set(waMessageId, Date.now());
      continue;
    }

    const chatId = resolveImportChatId(rawChatId, snap.phoneDigits || '');
    const fromMe = Boolean(snap.fromMe);
    const role = fromMe ? 'assistant' : 'user';
    const text =
      String(snap.body || '').trim() ||
      (snap.type && snap.type !== 'chat' ? `[${snap.type}]` : '');
    if (!text) continue;

    const atIso = new Date(
      snap.timestamp < 1000000000000 ? snap.timestamp * 1000 : snap.timestamp
    ).toISOString();

    if (!fromMe && hasSimilarUserMessage(chatId, text, atIso)) {
      processedMessageIds.set(waMessageId, Date.now());
      continue;
    }

    const stickyLanguage = getStickyDialogLanguage(chatId);
    const previousUserTexts = fromMe
      ? []
      : getPersistedMessages(chatId)
          .filter((m) => m.role === 'user')
          .map((m) => m.text);
    const detectedLang = fromMe
      ? stickyLanguage || ''
      : resolveConversationLanguage({
          sticky: stickyLanguage,
          currentText: text,
          historyTexts: previousUserTexts,
          fallback: 'en',
        });
    const languageName = getLanguageName(detectedLang);

    if (!fromMe) {
      try {
        recordClientMessage({
          chatId,
          senderId: chatId,
          chatName: snap.notifyName || '',
          messageText: text.slice(0, 500),
          language: detectedLang,
          languageLabel: languageName,
          country: '',
          isGroup: false,
          kind: snap.type && snap.type !== 'chat' ? snap.type : 'text',
          resolvedPhone: snap.phoneDigits || '',
        });
        setStickyDialogLanguage(chatId, detectedLang);
      } catch (e) {
        console.warn('⚠️ syncMissed client:', e.message);
      }
    }

    try {
      persistMessage(chatId, {
        role,
        text,
        kind: snap.type && snap.type !== 'chat' ? snap.type : 'text',
        language: detectedLang,
        waMessageId,
      });
      try {
        getDb()
          .prepare(`UPDATE messages SET created_at = ?, language = ? WHERE wa_message_id = ?`)
          .run(atIso, detectedLang, waMessageId);
      } catch {
        /* ignore timestamp patch errors */
      }
    } catch (e) {
      console.warn('⚠️ syncMissed persist:', e.message);
      continue;
    }

    processedMessageIds.set(waMessageId, Date.now());
    imported += 1;

    const prev = touched.get(chatId) || {
      count: 0,
      userCount: 0,
      lastText: '',
      lastAt: atIso,
      lastUserAt: null,
      name: '',
      language: detectedLang,
      texts: [],
    };
    const texts = fromMe
      ? prev.texts || []
      : [...(prev.texts || []), text].slice(-30);
    touched.set(chatId, {
      count: prev.count + 1,
      userCount: (prev.userCount || 0) + (fromMe ? 0 : 1),
      lastText: fromMe ? prev.lastText : text,
      lastAt: atIso,
      lastUserAt: fromMe ? prev.lastUserAt || null : atIso,
      name: fromMe ? prev.name || '' : snap.notifyName || prev.name || '',
      language: detectedLang || prev.language || '',
      texts,
    });
  }

  // Склеить разрозненные @lid / @c.us истории в один чат панели.
  for (const chatId of touched.keys()) {
    try {
      const aliases = getChatAliases(chatId);
      mergeMessagesIntoChat(chatId, aliases);
      recomputeUserConversationMetadata(chatId);
    } catch {
      /* ignore */
    }
  }

  for (const [chatId, info] of touched.entries()) {
    // «Ждёт ответа» только если последнее сообщение в чате — от клиента.
    // Старые пропуски внутри уже отвеченного диалога просто дописываются в историю.
    let lastRole = 'user';
    try {
      const all = getPersistedMessages(chatId);
      lastRole = all.length ? all[all.length - 1].role : 'user';
    } catch {
      /* ignore */
    }
    if (lastRole === 'user') {
      markNeedsCatchUp(chatId, {
        lastUserMessage: info.lastText,
        lastUserAt: info.lastUserAt || info.lastAt,
        importedDelta: info.userCount || 0,
        chatName: info.name,
        pendingTexts: info.texts,
      });
    }
    if (info.language) {
      try {
        setStickyDialogLanguage(chatId, info.language);
      } catch {
        /* ignore */
      }
    }
    if (conversationHistory.has(chatId)) {
      conversationHistory.delete(chatId);
    }
  }

  return { imported, touched };
}

/** In-memory кэш LID → MSISDN, чтобы не долбить Store на каждый refresh списка. */
const lidPhoneCache = new Map();
const lidPhoneResolveInFlight = new Map();

/**
 * Достать реальный телефон из WhatsApp Store для @lid чата.
 * @returns {Promise<string|null>} digits only
 */
async function resolveLidToPhoneNumber(chatId) {
  const id = String(chatId || '');
  if (!id || !isLidChatId(id) || !client?.pupPage || !botReady) return null;
  if (lidPhoneCache.has(id)) return lidPhoneCache.get(id) || null;
  if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) return null;

  try {
    const digits = await runExclusiveCdp(
      `lid.toPn:${id}`,
      () =>
        client.pupPage.evaluate(async (userId) => {
          const normalize = (value) => {
            const d = String(value || '')
              .replace(/@.*$/, '')
              .replace(/\D/g, '');
            return d.length >= 8 && d.length <= 15 ? d : null;
          };
          try {
            const WidFactory = window.require('WAWebWidFactory');
            const wid = WidFactory.createWid(userId);
            let phone = null;

            try {
              const { toPn } = window.require('WAWebLidMigrationUtils') || {};
              const mapped = typeof toPn === 'function' ? toPn(wid) : null;
              phone = mapped?._serialized || mapped?.user || null;
            } catch {
              /* ignore */
            }

            if (!phone) {
              try {
                const phoneWid = window.require('WAWebApiContact')?.getPhoneNumber?.(wid);
                phone = phoneWid?._serialized || phoneWid?.user || null;
              } catch {
                /* ignore */
              }
            }

            if (!phone && window.WWebJS?.enforceLidAndPnRetrieval) {
              try {
                const result = await window.WWebJS.enforceLidAndPnRetrieval(userId);
                phone = result?.phone?._serialized || result?.phone?.user || null;
              } catch {
                /* ignore */
              }
            }

            if (!phone) {
              try {
                const contact = window.require('WAWebCollections')?.Contact?.get?.(userId);
                const pn = contact?.phoneNumber || contact?.id;
                const serialized =
                  pn?._serialized ||
                  (pn?.user && pn?.server ? `${pn.user}@${pn.server}` : '') ||
                  '';
                if (/@c\.us$/i.test(serialized) || pn?.server === 'c.us') {
                  phone = serialized || pn.user;
                }
              } catch {
                /* ignore */
              }
            }

            return normalize(phone);
          } catch {
            return null;
          }
        }, id),
      10000
    );

    if (digits) lidPhoneCache.set(id, digits);
    return digits || null;
  } catch (e) {
    console.warn(`⚠️ lid→phone ${id}:`, e.message || e);
    return null;
  }
}

/**
 * Если у чата ещё нет MSISDN — резолвим через Store и пишем в users.
 */
async function ensureLidPhoneResolved(chatId, { notifyName = '' } = {}) {
  const id = String(chatId || '');
  if (!id) return null;

  const { getClient, updateClientResolvedPhone, normalizePhoneDigits } = require('./clients-store');
  const existing = getClient(id);
  const known =
    normalizePhoneDigits(existing?.waMeta?.resolvedPhone) ||
    normalizePhoneDigits(existing?.phone);
  if (known && existing?.phoneDisplay && !/whatsapp id/i.test(existing.phoneDisplay)) {
    return existing;
  }
  if (!isLidChatId(id)) {
    if (known) return existing;
    return existing;
  }
  if (lidPhoneResolveInFlight.has(id)) return lidPhoneResolveInFlight.get(id);

  const promise = (async () => {
    const digits = await resolveLidToPhoneNumber(id);
    if (!digits) return getClient(id);
    return updateClientResolvedPhone(id, digits, { notifyName });
  })().finally(() => {
    lidPhoneResolveInFlight.delete(id);
  });

  lidPhoneResolveInFlight.set(id, promise);
  return promise;
}

/** Фоном дотянуть телефоны для LID-чатов без resolvedPhone. */
async function resolveMissingLidPhones(chatIds = [], { limit = 25 } = {}) {
  const { getClient, normalizePhoneDigits } = require('./clients-store');
  const unique = [...new Set((chatIds || []).map((id) => String(id || '')).filter(Boolean))];
  let done = 0;
  for (const chatId of unique) {
    if (done >= limit) break;
    if (!isLidChatId(chatId)) continue;
    const clientInfo = getClient(chatId);
    const known =
      normalizePhoneDigits(clientInfo?.waMeta?.resolvedPhone) ||
      (clientInfo?.phoneDisplay && !/whatsapp id/i.test(clientInfo.phoneDisplay)
        ? normalizePhoneDigits(clientInfo.phone)
        : '');
    if (known) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await ensureLidPhoneResolved(chatId, { notifyName: clientInfo?.name || '' });
      done += 1;
    } catch {
      /* ignore */
    }
  }
  return done;
}

/**
 * Собрать сообщения, пришедшие пока сервер лежал: сохранить в БД, пометить «нужен догон».
 * Не отвечает клиенту автоматически.
 */
async function syncMissedChatsFromWhatsApp(opts = {}) {
  if (missedSyncInFlight) {
    return missedSyncInFlight;
  }
  if (!botReady || !client) {
    return { success: false, status: 503, message: 'WhatsApp бот не готов' };
  }
  if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) {
    return {
      success: false,
      status: 503,
      message: 'WhatsApp сейчас занят — повторите через минуту',
    };
  }

  const maxAgeMs = Math.max(
    60 * 60 * 1000,
    parseInt(opts.maxAgeMs, 10) ||
      parseInt(process.env.CATCHUP_MAX_AGE_MS, 10) ||
      30 * 24 * 60 * 60 * 1000
  );
  const maxItems = Math.min(
    5000,
    Math.max(
      50,
      parseInt(opts.maxItems, 10) ||
        parseInt(process.env.CATCHUP_MAX_ITEMS, 10) ||
        3000
    )
  );
  const perChatLimit = Math.min(
    400,
    Math.max(
      20,
      parseInt(opts.perChatLimit, 10) ||
        parseInt(process.env.CATCHUP_PER_CHAT_LIMIT, 10) ||
        200
    )
  );

  missedSyncInFlight = (async () => {
    const softTimeoutMs = Math.max(
      45000,
      parseInt(process.env.CATCHUP_SYNC_TIMEOUT_MS, 10) || 180000
    );
    try {
      pauseMessagePolling(Math.min(softTimeoutMs + 5000, 200000));
      let discoveredChatIds = [];
      // Discovery bootstrap: getChats гидратирует лениво загруженные новые чаты
      // в WA Store. Без этого первый snapshot видел только уже известные Msg/Chat,
      // а deep-sync не мог начать работу для совершенно нового chatId.
      try {
        const discoveredChats = await runExclusiveCdp(
          'sync.missed.discoverChats',
          () => client.getChats(),
          30000
        );
        const cutoffMs = Date.now() - maxAgeMs;
        discoveredChatIds = (discoveredChats || [])
          .map((chat) => {
            const id = String(chat?.id?._serialized || chat?.id || '');
            const timestamp = Number(chat?.timestamp || chat?.lastMessage?.timestamp || 0);
            return { id, timestamp: timestamp < 1000000000000 ? timestamp * 1000 : timestamp };
          })
          .filter(
            (chat) =>
              chat.id &&
              /@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(chat.id) &&
              (!chat.timestamp || chat.timestamp >= cutoffMs)
          )
          .sort((a, b) => b.timestamp - a.timestamp)
          .map((chat) => chat.id);
      } catch (e) {
        console.warn('⚠️ syncMissed chat discovery:', e.message || e);
      }
      const snapshots = await runExclusiveCdp(
        'admin.syncMissed',
        () =>
          fetchMissedInboundSnapshots({
            maxAgeMs,
            maxItems,
            perChatLimit,
            budgetMs: Math.min(60000, softTimeoutMs - 20000),
          }),
        Math.min(90000, softTimeoutMs)
      );

      let { imported, touched } = importMissedSnapshots(snapshots);

      // Также пометить чаты из БД, где последнее — от клиента
      try {
        const awaiting = listChatsAwaitingBotReply({ page: 1, limit: 100 });
        for (const item of awaiting.items || []) {
          markNeedsCatchUp(item.chatId, {
            lastUserMessage: item.lastMessage,
            lastUserAt: item.lastMessageAt,
            importedDelta: 0,
          });
        }
      } catch (e) {
        console.warn('⚠️ syncMissed awaiting list:', e.message);
      }

      try {
        const lidIds = [
          ...touched.keys(),
          ...(snapshots || []).map((s) => s.chatId),
        ].filter((id) => isLidChatId(id));
        const resolved = await resolveMissingLidPhones(lidIds, { limit: 40 });
        if (resolved > 0) {
          console.log(`📞 Resolved ${resolved} LID→phone after sync`);
        }
      } catch (e) {
        console.warn('⚠️ syncMissed lid phones:', e.message);
      }

      // Deep-sync: выгрузить полную историю не только для «ждут ответа», но и
      // для всех обнаруженных личных чатов в выбранном периоде. Так панель
      // восстанавливает обе стороны старых диалогов, даже если бот уже ответил.
      try {
        const { getChatAliases } = require('./clients-store');
        const pendingIds = [
          ...new Set([
            ...touched.keys(),
            ...listMarkedCatchUp().map((x) => x.chatId),
            ...discoveredChatIds,
          ]),
        ]
          .filter(Boolean)
          .slice(0, 80);

        let deepImported = 0;
        let deepScanned = 0;
        const deepBudgetUntil = Date.now() + Math.max(30000, softTimeoutMs - 20000);
        for (const chatId of pendingIds) {
          if (Date.now() > deepBudgetUntil) break;
          const aliases = getChatAliases(chatId);
          // eslint-disable-next-line no-await-in-loop
          const deepSnaps = await runExclusiveCdp(
            `admin.syncMissed.deep:${chatId}`,
            () =>
              fetchInboundHistoryForChatIds(aliases.length ? aliases : [chatId], {
                maxAgeMs,
                limit: perChatLimit,
              }),
            40000
          ).catch((e) => {
            console.warn(`⚠️ deep sync ${chatId}:`, e.message || e);
            return [];
          });
          deepScanned += (deepSnaps || []).length;
          const deepResult = importMissedSnapshots(deepSnaps || []);
          deepImported += deepResult.imported || 0;
          for (const [cid, info] of deepResult.touched.entries()) {
            const prev = touched.get(cid);
            touched.set(cid, {
              count: (prev?.count || 0) + (info.count || 0),
              userCount: (prev?.userCount || 0) + (info.userCount || 0),
              lastText: info.lastText || prev?.lastText || '',
              lastAt: info.lastAt || prev?.lastAt || null,
              lastUserAt: info.lastUserAt || prev?.lastUserAt || null,
              name: info.name || prev?.name || '',
              language: info.language || prev?.language || '',
              texts: [...new Set([...(prev?.texts || []), ...(info.texts || [])])].slice(-30),
            });
          }
        }
        imported += deepImported;
        console.log(
          `📥 Sync missed deep: chats=${pendingIds.length}, scanned=${deepScanned}, imported+=${deepImported}`
        );
      } catch (e) {
        console.warn('⚠️ syncMissed deep pass:', e.message);
      }

      const stats = {
        scanned: (snapshots || []).length,
        imported,
        chatsTouched: touched.size,
        maxAgeHours: Math.round(maxAgeMs / 3600000),
        perChatLimit,
      };
      setLastSync(stats);
      console.log(
        `📥 Sync missed: scanned=${stats.scanned}, imported=${stats.imported}, chats=${stats.chatsTouched}, perChat≤${perChatLimit}`
      );

      return {
        success: true,
        ...stats,
        pending: listMarkedCatchUp(),
        meta: getSyncMeta(),
        message:
          imported > 0
            ? `Импортировано ${imported} сообщ. в ${touched.size} чатах (полная история из WhatsApp). Можно догнать ботом.`
            : touched.size || listMarkedCatchUp().length
              ? 'Новых из WhatsApp нет, но есть чаты без ответа бота.'
              : 'Пропущенных сообщений не найдено.',
      };
    } catch (e) {
      setLastSync({
        scanned: 0,
        imported: 0,
        chatsTouched: 0,
        error: String(e?.message || e).slice(0, 200),
      });
      console.error('❌ syncMissedChatsFromWhatsApp:', e.message);
      return {
        success: false,
        status: 500,
        message: e.message || 'Не удалось собрать пропущенные сообщения',
      };
    } finally {
      resumeMessagePollingSoon(10000);
      missedSyncInFlight = null;
    }
  })();

  return missedSyncInFlight;
}

/**
 * Перед догоном — догрузить ВСЕ пропущенные входящие именно этого чата из WhatsApp.
 */
/**
 * Надёжная выгрузка входящих из конкретного чата через WAWebChatLoadMessages
 * (тот же путь, что Chat.fetchMessages в whatsapp-web.js).
 */
async function fetchInboundHistoryForChatIds(chatIds = [], { maxAgeMs, limit = 200 } = {}) {
  const ids = [...new Set((chatIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length || !client?.pupPage) return [];

  const ageMs = Math.max(60 * 60 * 1000, Number(maxAgeMs) || 30 * 24 * 60 * 60 * 1000);
  const cutoffSeconds = Math.floor((Date.now() - ageMs) / 1000);
  const perChat = Math.min(500, Math.max(20, Number(limit) || 200));

  return client.pupPage.evaluate(
    async (focusIds, cutoff, limitPerChat) => {
      const collections = window.require?.('WAWebCollections');
      if (!collections?.Chat) throw new Error('WAWebCollections.Chat unavailable');

      const seen = new Set();
      const out = [];

      const extractBody = (message) => {
        const type = String(message?.type || 'chat');
        const raw =
          message?.body ||
          message?.caption ||
          message?.text ||
          message?.matchedText ||
          message?._data?.body ||
          message?._data?.caption ||
          message?._data?.matchedText ||
          (Array.isArray(message?.links) && (message.links[0]?.link || message.links[0]?.url)) ||
          (Array.isArray(message?._data?.links) &&
            (message._data.links[0]?.link || message._data.links[0]?.url)) ||
          '';
        const text = String(raw || '').trim();
        const compact = text.replace(/\s+/g, '');
        if (
          type !== 'chat' &&
          compact.length > 300 &&
          /^[a-z0-9+/=]+$/i.test(compact)
        ) {
          return `[${type}]`;
        }
        if (text) return text.slice(0, 4000);
        if (type && type !== 'chat') return `[${type}]`;
        return '';
      };

      const resolvePhoneDigits = (remote) => {
        try {
          if (!remote) return null;
          if (String(remote).endsWith('@c.us') || String(remote).endsWith('@s.whatsapp.net')) {
            const d = String(remote).replace(/@.*$/, '').replace(/\D/g, '');
            return d.length >= 8 && d.length <= 15 ? d : null;
          }
          if (!String(remote).endsWith('@lid')) return null;
          const WidFactory = window.require('WAWebWidFactory');
          const wid = WidFactory.createWid(remote);
          let phone = null;
          try {
            const { toPn } = window.require('WAWebLidMigrationUtils') || {};
            const mapped = typeof toPn === 'function' ? toPn(wid) : null;
            phone = mapped?._serialized || mapped?.user || null;
          } catch {
            /* ignore */
          }
          if (!phone) {
            try {
              const phoneWid = window.require('WAWebApiContact')?.getPhoneNumber?.(wid);
              phone = phoneWid?._serialized || phoneWid?.user || null;
            } catch {
              /* ignore */
            }
          }
          if (!phone) return null;
          const d = String(phone).replace(/@.*$/, '').replace(/\D/g, '');
          return d.length >= 8 && d.length <= 15 ? d : null;
        } catch {
          return null;
        }
      };

      const getChatModel = async (chatId) => {
        try {
          if (window.WWebJS?.getChat) {
            const chat = await window.WWebJS.getChat(chatId, { getAsModel: false });
            if (chat) return chat;
          }
        } catch {
          /* ignore */
        }
        try {
          return collections.Chat.get(chatId) || null;
        } catch {
          return null;
        }
      };

      const msgFilter = (m) =>
        Boolean(m?.id) && !m.isNotification && !m.isStatusV3;

      for (const chatId of focusIds) {
        // eslint-disable-next-line no-await-in-loop
        let chat = await getChatModel(chatId);
        if (!chat) {
          const digits = resolvePhoneDigits(chatId);
          if (digits) {
            // eslint-disable-next-line no-await-in-loop
            chat = await getChatModel(`${digits}@c.us`);
          }
        }
        if (!chat) continue;

        let msgs = [];
        try {
          msgs = (chat.msgs?.getModelsArray?.() || []).filter(msgFilter);
        } catch {
          msgs = [];
        }

        // Правильный API WhatsApp Web (как в wwebjs Chat.fetchMessages)
        for (let pass = 0; pass < 50 && msgs.length < limitPerChat; pass += 1) {
          let loaded = null;
          try {
            // eslint-disable-next-line no-await-in-loop
            loaded = await window.require('WAWebChatLoadMessages').loadEarlierMsgs({ chat });
          } catch {
            try {
              if (typeof chat.loadEarlierMsgs === 'function') {
                // eslint-disable-next-line no-await-in-loop
                loaded = await chat.loadEarlierMsgs();
              } else if (typeof chat.msgs?.loadEarlierMsgs === 'function') {
                // eslint-disable-next-line no-await-in-loop
                loaded = await chat.msgs.loadEarlierMsgs();
              }
            } catch {
              loaded = null;
            }
          }
          if (!loaded || !loaded.length) break;
          const older = loaded.filter(msgFilter);
          msgs = [...older, ...msgs];
          let oldest = 0;
          for (const m of msgs) {
            const t = Number(m?.t || m?.timestamp || 0);
            if (t && (!oldest || t < oldest)) oldest = t;
          }
          if (oldest && oldest <= cutoff) break;
          if (chat.msgs?.msgLoadState?.noEarlierMsgs) break;
        }

        if (msgs.length > limitPerChat) {
          msgs = msgs
            .slice()
            .sort((a, b) => Number(a.t || 0) - Number(b.t || 0))
            .slice(-limitPerChat);
        }

        for (const message of msgs) {
          const timestamp = Number(message.t || message.timestamp || 0);
          if (!timestamp || timestamp < cutoff) continue;
          const remote =
            message.id?.remote?._serialized ??
            message.id?.remote?.$1 ??
            message.id?.remote ??
            chatId;
          const serialized =
            message.id?._serialized ||
            message.id?.$1 ||
            `${message.id?.fromMe ? 'true' : 'false'}_${remote}_${message.id?.id || ''}`;
          if (!serialized || seen.has(serialized)) continue;
          seen.add(serialized);
          const body = extractBody(message);
          if (!body) continue;
          out.push({
            waMessageId: serialized,
            chatId: remote || chatId,
            body,
            timestamp,
            notifyName: String(
              message.notifyName || message._data?.notifyName || message.pushname || ''
            ).slice(0, 120),
            type: String(message.type || 'chat'),
            phoneDigits: resolvePhoneDigits(remote || chatId),
            fromMe: Boolean(message.id?.fromMe || message.fromMe),
          });
        }
      }

      return out.sort((a, b) => a.timestamp - b.timestamp);
    },
    ids,
    cutoffSeconds,
    perChat
  );
}

async function syncOneChatMissedFromWhatsApp(chatId) {
  const id = String(chatId || '');
  if (!id || !botReady || !client?.pupPage) {
    return { imported: 0, scanned: 0 };
  }
  if (isCdpBusy() || hasAbandonedCdpWork() || softReloadInFlight) {
    return { imported: 0, scanned: 0, skipped: true };
  }

  const { getChatAliases, normalizePhoneDigits, getClient } = require('./clients-store');
  const { mergeMessagesIntoChat } = require('./conversation-store');
  if (isLidChatId(id)) {
    try {
      await ensureLidPhoneResolved(id);
    } catch {
      /* ignore */
    }
  }
  let focusIds = getChatAliases(id);
  const clientInfo = getClient(id);
  const digits =
    normalizePhoneDigits(clientInfo?.waMeta?.resolvedPhone) ||
    normalizePhoneDigits(clientInfo?.phone);
  if (digits) focusIds = [...new Set([...focusIds, `${digits}@c.us`])];

  const maxAgeMs = Math.max(
    60 * 60 * 1000,
    parseInt(process.env.CATCHUP_MAX_AGE_MS, 10) || 30 * 24 * 60 * 60 * 1000
  );
  const perChatLimit = Math.min(
    400,
    Math.max(40, parseInt(process.env.CATCHUP_PER_CHAT_LIMIT, 10) || 200)
  );
  const softTimeoutMs = Math.max(
    25000,
    parseInt(process.env.CATCHUP_SYNC_TIMEOUT_MS, 10) || 70000
  );

  pauseMessagePolling(Math.min(softTimeoutMs + 5000, 80000));
  try {
    let snapshots = [];
    try {
      snapshots = await runExclusiveCdp(
        `admin.syncChatHistory:${id}`,
        () =>
          fetchInboundHistoryForChatIds(focusIds, {
            maxAgeMs,
            limit: perChatLimit,
          }),
        softTimeoutMs
      );
    } catch (e) {
      console.warn(`⚠️ syncChatHistory primary failed (${id}):`, e.message || e);
      snapshots = await runExclusiveCdp(
        `admin.syncMissedChatFallback:${id}`,
        () =>
          fetchMissedInboundSnapshots({
            maxAgeMs,
            maxItems: perChatLimit * 2,
            perChatLimit,
            focusChatId: id,
            focusChatIds: focusIds,
            budgetMs: softTimeoutMs - 8000,
          }),
        softTimeoutMs
      );
    }

    const { imported } = importMissedSnapshots(snapshots || []);
    try {
      mergeMessagesIntoChat(id, getChatAliases(id));
    } catch {
      /* ignore */
    }
    if (conversationHistory.has(id)) conversationHistory.delete(id);
    console.log(
      `📥 Sync one chat ${id}: scanned=${(snapshots || []).length}, imported=${imported}, focus=${focusIds.join('|')}`
    );
    return { imported, scanned: (snapshots || []).length, focusIds };
  } finally {
    resumeMessagePollingSoon(8000);
  }
}

/**
 * Догнать клиента: сначала догружаем все пропущенные сообщения чата,
 * затем ИИ читает полную историю и отвечает в WhatsApp.
 */
/**
 * Скачать фото из WA в файлы панели (без vision) — для отображения в чате.
 */
async function downloadChatImagesForDisplay(chatId, { limit = 40 } = {}) {
  const id = String(chatId || '');
  if (!id || !client) return { images: 0 };

  const { getChatAliases } = require('./clients-store');
  const { updateMessageByWaId, findMessageByWaId } = require('./conversation-store');
  const { saveChatMedia } = require('./chat-media');

  const aliases = getChatAliases(id);
  let chat = null;
  for (const aid of aliases) {
    try {
      if (typeof client.getChatById === 'function') {
        // eslint-disable-next-line no-await-in-loop
        chat = await client.getChatById(aid);
        if (chat) break;
      }
    } catch {
      /* try next */
    }
  }
  if (!chat) return { images: 0 };

  let waMessages = [];
  try {
    waMessages = await chat.fetchMessages({ limit });
  } catch (e) {
    console.warn(`⚠️ download images fetchMessages ${id}:`, e.message);
    return { images: 0 };
  }

  let images = 0;
  for (const m of waMessages || []) {
    if (!m || m.fromMe) continue;
    const waId = m.id?._serialized || m.id;
    if (!waId) continue;
    const isImage = m.type === 'image' || (m.hasMedia && String(m.type || '') === 'image');
    if (!isImage) continue;
    const existing = findMessageByWaId(waId);
    if (existing?.media_path) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const media = await m.downloadMedia();
      if (!media?.data) continue;
      const saved = saveChatMedia(waId, media);
      if (!saved?.relPath) continue;
      const caption = String(m.body || m.caption || '').trim();
      if (existing) {
        updateMessageByWaId(waId, {
          text: existing.body || caption || '[image]',
          mediaPath: saved.relPath,
          kind: 'image',
        });
      } else {
        persistMessage(id, {
          role: 'user',
          text: caption || '[image]',
          kind: 'image',
          waMessageId: waId,
          mediaPath: saved.relPath,
        });
      }
      images += 1;
    } catch (e) {
      console.warn(`📷 download image ${waId}:`, e.message);
    }
  }
  if (images && conversationHistory.has(id)) conversationHistory.delete(id);
  return { images };
}

/**
 * Перед догоном: скачать фото из WA + vision, открыть ссылки и дописать контекст в историю.
 */
async function enrichChatMediaAndLinks(chatId, { lang = 'ru', limit = 40 } = {}) {
  const id = String(chatId || '');
  if (!id || !client) return { images: 0, links: 0 };

  const { getChatAliases } = require('./clients-store');
  const { updateMessageByWaId, findMessageByWaId } = require('./conversation-store');
  const { saveChatMedia, extractUrls, fetchLinkContext } = require('./chat-media');
  const {
    describePhotoWithVision,
    formatPhotoUserLine,
  } = require('./photo-vision');

  const aliases = getChatAliases(id);
  let chat = null;
  for (const aid of aliases) {
    try {
      if (typeof client.getChatById === 'function') {
        // eslint-disable-next-line no-await-in-loop
        chat = await client.getChatById(aid);
        if (chat) break;
      }
    } catch {
      /* try next alias */
    }
  }
  if (!chat) return { images: 0, links: 0 };

  let waMessages = [];
  try {
    waMessages = await chat.fetchMessages({ limit });
  } catch (e) {
    console.warn(`⚠️ enrich fetchMessages ${id}:`, e.message);
    return { images: 0, links: 0 };
  }

  let images = 0;
  let links = 0;
  const seenUrls = new Set();

  for (const m of waMessages || []) {
    if (!m || m.fromMe) continue;
    const waId = m.id?._serialized || m.id;
    if (!waId) continue;

    const isImage = m.type === 'image' || (m.hasMedia && m.type === 'image');
    if (isImage) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const media = await m.downloadMedia();
        if (media?.data) {
          const saved = saveChatMedia(waId, media);
          const existing = findMessageByWaId(waId);
          const caption = String(m.body || m.caption || '').trim();
          let nextBody = existing?.body || caption || '[image]';
          if (!/\[(?:описание фото|VISION_CONTEXT)\]/i.test(nextBody)) {
            // eslint-disable-next-line no-await-in-loop
            const vision = await describePhotoWithVision(media, caption, lang);
            if (vision) {
              nextBody = formatPhotoUserLine(caption, vision);
              images += 1;
            } else if (!/\[фото|\[image/i.test(nextBody)) {
              nextBody = formatPhotoUserLine(caption, '');
            }
          }
          if (existing) {
            updateMessageByWaId(waId, {
              text: nextBody,
              mediaPath: saved?.relPath || existing.media_path || null,
              kind: 'image',
            });
          } else {
            persistMessage(id, {
              role: 'user',
              text: nextBody,
              kind: 'image',
              language: lang,
              waMessageId: waId,
              mediaPath: saved?.relPath || null,
            });
            images += 1;
          }
        }
      } catch (e) {
        console.warn(`📷 enrich image ${waId}:`, e.message);
      }
    }

    const bodyText = String(m.body || m.caption || '');
    for (const url of extractUrls(bodyText)) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      // eslint-disable-next-line no-await-in-loop
      const summary = await fetchLinkContext(url);
      if (!summary) continue;
      const existing = findMessageByWaId(waId);
      const note = `[содержимое ссылки] ${summary.title || url}\n${summary.text || ''}`.slice(
        0,
        2800
      );
      if (existing) {
        if (/\[содержимое ссылки\]/i.test(existing.body || '')) continue;
        updateMessageByWaId(waId, {
          text: `${existing.body || bodyText}\n${note}`.slice(0, 4000),
        });
        links += 1;
      } else if (bodyText) {
        persistMessage(id, {
          role: 'user',
          text: `${bodyText}\n${note}`.slice(0, 4000),
          kind: 'text',
          language: lang,
          waMessageId: waId,
        });
        links += 1;
      }
    }
  }

  if (conversationHistory.has(id)) conversationHistory.delete(id);
  return { images, links };
}

async function catchUpBotReply(chatId) {
  const id = String(chatId || '');
  if (!id) {
    return { success: false, status: 400, message: 'chatId обязателен' };
  }
  if (!botReady || !client) {
    return { success: false, status: 503, message: 'WhatsApp бот не готов' };
  }
  if (catchUpInFlight.has(id)) {
    return { success: false, status: 409, message: 'Догон уже выполняется для этого чата' };
  }

  catchUpInFlight.add(id);
  try {
    if (isAiDisabled(id)) {
      setAiDisabled(id, false);
    }

    let deepSync = { imported: 0, scanned: 0 };
    try {
      deepSync = await syncOneChatMissedFromWhatsApp(id);
    } catch (e) {
      console.warn('⚠️ deep sync before catch-up:', e.message);
    }

    ensureHistoryHydrated(id);
    if (conversationHistory.has(id)) {
      conversationHistory.delete(id);
    }
    ensureHistoryHydrated(id);

    let history = getHistory(id);
    if (!history.length) {
      return {
        success: false,
        status: 404,
        message: 'Нет истории для этого чата. Сначала нажмите «Собрать пропущенные».',
      };
    }

    let lastUserIdx = -1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.sender === 'user' && String(history[i].text || '').trim()) {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) {
      return { success: false, status: 400, message: 'Нет сообщения клиента для ответа' };
    }
    const hasAssistantAfter = history
      .slice(lastUserIdx + 1)
      .some((m) => m.sender === 'assistant' && String(m.text || '').trim());
    if (hasAssistantAfter) {
      clearNeedsCatchUp(id);
      return {
        success: false,
        status: 409,
        message: 'Бот уже отвечал после последнего сообщения клиента',
      };
    }

    let pendingStart = lastUserIdx;
    while (pendingStart > 0) {
      const prev = history[pendingStart - 1];
      if (!prev || prev.sender === 'assistant' || prev.sender === 'manager') break;
      pendingStart -= 1;
    }
    let pendingUserMessages = history
      .slice(pendingStart, lastUserIdx + 1)
      .filter(
        (m) =>
          m.sender === 'user' &&
          String(m.text || '').trim() &&
          !/\[e2e_notification\]/i.test(String(m.text || ''))
      );
    let pendingCount = pendingUserMessages.length;

    const lastUserText = String(history[lastUserIdx].text || '');
    const dialogLanguage = resolveDialogLanguage(
      id,
      pendingUserMessages.map((m) => m.text).join('\n') || lastUserText
    );

    // Фото + ссылки: скачать, прочитать, дописать в историю до askAI
    let enrich = { images: 0, links: 0 };
    try {
      enrich = await enrichChatMediaAndLinks(id, { lang: dialogLanguage, limit: 50 });
      if (conversationHistory.has(id)) conversationHistory.delete(id);
      ensureHistoryHydrated(id);
      history = getHistory(id);
      lastUserIdx = -1;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.sender === 'user' && String(history[i].text || '').trim()) {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        pendingStart = lastUserIdx;
        while (pendingStart > 0) {
          const prev = history[pendingStart - 1];
          if (!prev || prev.sender === 'assistant' || prev.sender === 'manager') break;
          pendingStart -= 1;
        }
        pendingUserMessages = history
          .slice(pendingStart, lastUserIdx + 1)
          .filter(
            (m) =>
              m.sender === 'user' &&
              String(m.text || '').trim() &&
              !/\[e2e_notification\]/i.test(String(m.text || ''))
          );
        pendingCount = pendingUserMessages.length;
      }
    } catch (e) {
      console.warn('⚠️ enrich before catch-up:', e.message);
    }

    console.log(
      `↩️ Catch-up reply → ${id} (${dialogLanguage}): ${pendingCount} pending; vision=${enrich.images}, links=${enrich.links}; last=${lastUserText.slice(0, 80)}`
    );

    const aiResponse = await askAI(getHistory(id), dialogLanguage, {
      chatId: id,
      catchUpPendingCount: pendingCount,
    });
    const outgoing = localizeUrlsInText(aiResponse, dialogLanguage);
    if (!String(outgoing || '').trim()) {
      return { success: false, status: 500, message: 'ИИ вернул пустой ответ' };
    }

    await client.sendMessage(id, outgoing, { sendSeen: false });
    addToHistory(id, 'assistant', outgoing, { language: dialogLanguage });
    clearNeedsCatchUp(id);
    touchWhatsAppActivity();

    return {
      success: true,
      chatId: id,
      text: outgoing,
      language: dialogLanguage,
      pendingCount,
      deepImported: deepSync.imported || 0,
      enrichedImages: enrich.images || 0,
      enrichedLinks: enrich.links || 0,
      settings: getChatSettings(id),
      message:
        pendingCount > 1
          ? `Один ответ бота отправлен (учтено ${pendingCount} сообщ. клиента)`
          : 'Ответ бота отправлен',
    };
  } catch (e) {
    console.error('❌ catchUpBotReply:', e.message);
    return {
      success: false,
      status: 500,
      message: e.message || 'Не удалось отправить ответ бота',
    };
  } finally {
    catchUpInFlight.delete(id);
  }
}

function listCatchUpInbox({ page = 1, limit = 50, q = '', filter = 'pending' } = {}) {
  const query = String(q || '').trim().toLowerCase();
  const { getClient } = require('./clients-store');

  const marked = listMarkedCatchUp();
  const awaiting = listChatsAwaitingBotReply({ page: 1, limit: 1000, q: '' });
  const byId = new Map();

  for (const item of awaiting.items || []) {
    byId.set(item.chatId, {
      ...item,
      needsCatchUp: true,
      source: 'db',
    });
  }
  for (const item of marked) {
    const prev = byId.get(item.chatId) || {};
    byId.set(item.chatId, {
      ...prev,
      chatId: item.chatId,
      id: item.chatId,
      needsCatchUp: true,
      lastMessage: item.lastMessage || prev.lastMessage || '',
      lastMessageAt: item.lastMessageAt || prev.lastMessageAt || null,
      lastActivityAt:
        item.lastMessageAt ||
        prev.lastActivityAt ||
        prev.lastMessageAt ||
        null,
      chatName: item.chatName || prev.chatName || '',
      importedCount: item.importedCount || 0,
      source: prev.source === 'db' ? 'both' : 'sync',
    });
  }

  let items = [...byId.values()];

  if (filter === 'all') {
    const { listConversationChats } = require('./conversation-store');
    const all = listConversationChats({ page: 1, limit: 1000, q: '' });
    for (const c of all.items || []) {
      if (byId.has(c.chatId)) continue;
      items.push({
        ...c,
        needsCatchUp: false,
        source: 'history',
      });
    }
  }

  // Фоном подтянуть телефоны для LID в текущем списке (не блокируем ответ API).
  const lidsNeedingPhone = items
    .map((item) => String(item.chatId || ''))
    .filter((id) => isLidChatId(id));
  if (lidsNeedingPhone.length && botReady && client?.pupPage && !isCdpBusy()) {
    resolveMissingLidPhones(lidsNeedingPhone, { limit: 12 }).catch(() => {});
  }

  items = items.map((item) => {
    const clientInfo = getClient(item.chatId);
    const webchatPreview = String(item.chatId || '').startsWith('web:')
      ? getWebchatPanelPreview(item.chatId)
      : null;
    const lastText = String(item.lastMessage || clientInfo?.lastMessage || '').trim();
    let language = webchatPreview?.language || clientInfo?.language || '';
    // Sync раньше писал language=ru по умолчанию — чиним по тексту последнего сообщения
    if (lastText && (!language || language === 'ru')) {
      const detected = detectLanguageFromText(lastText);
      if (detected && detected !== 'ru') {
        language = detected;
        try {
          const { updateClientLanguage } = require('./clients-store');
          updateClientLanguage(item.chatId, detected);
          setStickyDialogLanguage(item.chatId, detected);
        } catch {
          /* ignore repair errors */
        }
      }
    }

    let pendingCount = Number(item.pendingCount || item.importedCount || 0);
    try {
      const msgs = getPersistedMessages(item.chatId);
      let count = 0;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const role = msgs[i]?.role;
        if (role === 'user') {
          if (String(msgs[i]?.text || '').trim()) count += 1;
          continue;
        }
        if (role === 'assistant' || role === 'manager') break;
      }
      if (count > 0) pendingCount = count;
    } catch {
      /* keep existing pendingCount */
    }

    const lastActivityAt =
      item.lastActivityAt ||
      item.lastMessageAt ||
      clientInfo?.lastSeenAt ||
      null;
    return {
      ...item,
      needsCatchUp: webchatPreview ? false : Boolean(item.needsCatchUp),
      sourceType: webchatPreview ? 'webchat' : 'whatsapp',
      sourceLabel: webchatPreview?.sourceLabel || 'WhatsApp',
      phoneDisplay: webchatPreview?.phoneDisplay || clientInfo?.phoneDisplay || '',
      name: webchatPreview?.name || clientInfo?.name || item.chatName || '',
      chatName: webchatPreview?.name || clientInfo?.name || item.chatName || '',
      language,
      languageLabel: language ? getLanguageName(language) : clientInfo?.languageLabel || '',
      leadPreview: webchatPreview?.preview || '',
      propertyTitle: webchatPreview?.propertyTitle || '',
      propertyUrl: webchatPreview?.propertyUrl || '',
      hasLeadCard: Boolean(webchatPreview?.hasLeadCard),
      aiDisabled: isAiDisabled(item.chatId),
      pendingCount: webchatPreview ? 0 : pendingCount,
      lastActivityAt,
      lastMessageAt: item.lastMessageAt || lastActivityAt,
    };
  });

  if (query) {
    items = items.filter((item) =>
      [
        item.chatId,
        item.phoneDisplay,
        item.name,
        item.chatName,
        item.lastMessage,
        item.leadPreview,
        item.propertyTitle,
        item.sourceLabel,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  // Как в WhatsApp: самые свежие чаты сверху по реальной активности,
  // а не «все ждут ответа» блоком над вчерашними отвеченными диалогами.
  items.sort((a, b) => {
    const aAt = String(a.lastActivityAt || a.lastMessageAt || '');
    const bAt = String(b.lastActivityAt || b.lastMessageAt || '');
    if (aAt !== bAt) return bAt.localeCompare(aAt);
    return Number(Boolean(b.needsCatchUp)) - Number(Boolean(a.needsCatchUp));
  });

  const p = Math.max(1, parseInt(page, 10) || 1);
  const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / lim));
  const start = (p - 1) * lim;

  return {
    items: items.slice(start, start + lim),
    total,
    page: p,
    totalPages,
    limit: lim,
    meta: getSyncMeta(),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Язык ответа: sticky на чат + сильный сигнал из текста.
 * Короткие ok/yes/да не переключают язык; пачка сообщений склеивается.
 */
function resolveDialogLanguage(chatId, currentMessageText, phoneFallback = null) {
  const sticky = getStickyDialogLanguage(chatId);
  const trimmed = String(currentMessageText || '').trim();

  if (/^\/(?:start|help|status|time|site|ping)\b/i.test(trimmed)) {
    return sticky || phoneFallback || 'en';
  }

  const userHistory = getHistory(chatId)
    .filter((m) => m.sender === 'user')
    .map((m) => m.text);
  const resolved = resolveConversationLanguage({
    sticky,
    currentText: trimmed,
    historyTexts: userHistory,
    fallback: phoneFallback,
  });
  if (sticky && resolved !== sticky) {
    console.log(`🌐 Язык диалога переключён ${sticky} → ${resolved} (${chatId})`);
  }
  setStickyDialogLanguage(chatId, resolved);
  return resolved;
}

// Хранилище для обработки команд (теперь с поддержкой языков)
const commandHandlers = {
  '/start': async (msg, _language, client) => {
    const chatId = msg.from;
    clearPendingHandoff(chatId);
    clearPendingCallOffer(chatId);
    clearStickyDialogLanguage(chatId);
    conversationHistory.set(String(chatId), []);
    try {
      clearPersistedMessages(chatId);
    } catch (e) {
      console.warn('⚠️ /start clear messages:', e.message);
    }
    try {
      require('./property-interest').clearChatPropertyInterest(chatId);
    } catch (e) {
      console.warn('⚠️ /start clear property interest:', e.message);
    }
    try {
      require('./topic-memory').clearChatTopicMemory(chatId);
    } catch (e) {
      console.warn('⚠️ /start clear topic memory:', e.message);
    }
    try {
      require('./user-profile').clearUserProfile(chatId);
    } catch (e) {
      console.warn('⚠️ /start clear profile:', e.message);
    }
    const phoneLang = getLanguageFromPhone(msg.from) || 'en';
    setStickyDialogLanguage(chatId, phoneLang);
    const text = getTranslation(phoneLang, 'start');
    await sendMessageSafely(msg, text, client);
    return text;
  },
  
  '/help': async (msg, language, client) => {
    const text = getTranslation(language, 'help');
    await sendMessageSafely(msg, text, client);
    return text;
  },
  
  '/status': async (msg, language, client) => {
    try {
      const info = await msg.getChat();
      const statusText = getTranslation(language, 'status');
      const salesLang = String(language || '').toLowerCase().slice(0, 2);
      const label =
        salesLang === 'ru' || salesLang === 'uk' || salesLang === 'be' ? 'Чат' : 'Chat';
      const response = `${statusText}\n\n${label}: ${info.name || info.id.user || msg.from}`;
      await sendMessageSafely(msg, response, client);
      return response;
    } catch (error) {
      console.error('Ошибка проверки статуса:', error);
      const statusText = getTranslation(language, 'status');
      await sendMessageSafely(msg, statusText, client);
      return statusText;
    }
  },
  
  '/time': async (msg, language, client) => {
    try {
      const now = new Date();
      // Определяем часовой пояс по стране
      const country = getCountryFromPhone(msg.from);
      const timeZone = getTimeZoneByCountry(country);
      
      const timeString = now.toLocaleString(
        language === 'ru'
          ? 'ru-RU'
          : language === 'es'
            ? 'es-ES'
            : language === 'de'
              ? 'de-DE'
              : language === 'fr'
                ? 'fr-FR'
                : 'en-US',
        {
        timeZone: timeZone,
        dateStyle: 'full',
        timeStyle: 'long'
      });
      
      const timeText = getTranslation(language, 'time');
      const response = `${timeText} ${timeString}`;
      
      // Используем безопасный метод отправки
      await sendMessageSafely(msg, response, client);
      return response;
    } catch (error) {
      console.error('Ошибка в команде /time:', error);
      throw error;
    }
  },
  
  '/site': async (msg, language, client) => {
    const siteText = getTranslation(language, 'site');
    const { getCatalogSiteUrl } = require('./property-catalog');
    const siteUrl = getCatalogSiteUrl(language);
    const response = `${siteText}\n\n${siteUrl}`;
    await sendMessageSafely(msg, response, client);
    return response;
  },
  '/ping': async (msg, language, client) => {
    const pong =
      language === 'ru'
        ? 'Понг! Бот вас видит.'
        : language === 'de'
          ? 'Pong! Der Bot sieht dich.'
          : language === 'fr'
            ? 'Pong! Le bot vous voit.'
            : language === 'es'
              ? '¡Pong! El bot te ve.'
              : 'Pong! Bot sees you.';
    await sendMessageSafely(msg, pong, client);
    return pong;
  },

};

async function shouldDebounceForReply(msg) {
  if (!botReady) return null;
  if (msg.fromMe) return null;
  if (msg.from === 'status@broadcast' || String(msg.from || '').includes('@broadcast')) return null;

  let chat;
  try {
    chat = await resolveIncomingChat(msg);
  } catch {
    chat = buildFallbackChatFromMessage(msg);
  }

  if (chat.isChannel) return null;
  if (chat.isGroup) {
    if (!REPLY_IN_GROUPS) return null;
    if (GROUP_ONLY_MENTION && !(await shouldRespondInGroup(msg))) return null;
  }

  const resolved = await resolveMessageText(msg);
  if (isVoiceMessage(resolved.msg)) return null;
  if (!resolved.text) return null;

  const chatId = getConversationChatId(resolved.msg, chat);
  const messageText = resolved.text;
  const trimmed = messageText.trim().toLowerCase();

  if (commandHandlers[trimmed]) return null;
  if (getPendingHandoff(chatId)) return null;

  const pendingCallOffer = getPendingCallOffer(chatId);
  if (pendingCallOffer && !commandHandlers[trimmed]) {
    if (
      isBareCallAcceptance(messageText) ||
      detectNegativeResponse(messageText) ||
      wantsManagerHandoff(messageText)
    ) {
      return null;
    }
  }

  if (wantsManagerHandoff(messageText)) return null;
  // Ссылки идут в общий батч → один ответ ИИ по пачке (с чтением URL)
  if (isImageWithDescription(resolved.msg, messageText)) return null;

  return { chatId, msg: resolved.msg };
}

// Функция для определения часового пояса по стране
function getTimeZoneByCountry(countryCode) {
  const timeZones = {
    'RU': 'Europe/Moscow',
    'KZ': 'Asia/Almaty',
    'BY': 'Europe/Minsk',
    'UA': 'Europe/Kyiv',
    'ES': 'Europe/Madrid',
    'MX': 'America/Mexico_City',
    'AR': 'America/Argentina/Buenos_Aires',
    'US': 'America/New_York',
    'GB': 'Europe/London',
    'DE': 'Europe/Berlin',
    'FR': 'Europe/Paris',
    'IT': 'Europe/Rome',
    // Добавьте больше по необходимости
  };
  
  return timeZones[countryCode] || 'UTC';
}

// Обработка QR-кода для авторизации
client.on('qr', (qr) => {
  currentQr = qr;
  accountInfo = null;
  botReady = false;
  telegramNotify.notifyWhatsAppConnection('qr_needed', { force: isManualLogoutInProgress });
  console.log('📱 Отсканируйте QR-код ниже для авторизации (или в веб-панели на сайте):');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => {
  currentQr = null;
});

// Обработка готовности клиента
client.on('ready', async () => {
  const isReready = waReadyCount > 0;
  waReadyCount += 1;
  console.log(
    isReready
      ? `✅ Бот готов к работе! (повторный ready #${waReadyCount} mid-session)`
      : '✅ Бот готов к работе!'
  );
  console.log('📱 WhatsApp бот запущен и готов получать сообщения');
  botReady = true;
  setManagerWhatsAppSender(async (targetChatId, text) => {
    if (!client || !botReady) throw new Error('WhatsApp не готов');
    await client.sendMessage(targetChatId, text, { sendSeen: false });
  });
  waWatchState = 'CONNECTED';
  cdpActiveOps = 0;
  cdpActiveLabel = '';
  cdpCooldownUntil = 0;
  chromiumSlowUntil = 0;
  softReinjectAttempts = 0;
  pollingDisabledForProcess = false;
  if (injectRecoveryTimer) {
    clearTimeout(injectRecoveryTimer);
    injectRecoveryTimer = null;
  }
  // Сбрасываем все счетчики при успешном подключении
  reconnectAttempts = 0;
  isReconnecting = false;
  disconnectCount = 0;
  lastReconnectTime = 0;
  lastDisconnectTime = 0;
  logoutHandled = false;
  if (logoutTimeout) {
    clearTimeout(logoutTimeout);
    logoutTimeout = null;
  }
  
  // Событие ready уже подтверждает готовность. Не вызываем здесь getState:
  // зависший getState занимал CDP раньше, чем запускался polling/ответы.
  try {
    console.log('📊 Состояние клиента подтверждено событием ready: CONNECTED');

    const messageListeners = client.listenerCount('message');
    const messageCreateListeners = client.listenerCount('message_create');
    const totalListeners = messageListeners + messageCreateListeners;
    console.log(
      `📝 Зарегистрировано обработчиков: message=${messageListeners}, message_create=${messageCreateListeners}, всего=${totalListeners}`
    );

    if (messageListeners === 0) {
      console.warn('⚠️ ВНИМАНИЕ: Обработчик message не зарегистрирован!');
      client.on('message', (m) => dispatchIncomingMessage(m, 'message'));
      console.log('✅ Обработчик message зарегистрирован заново');
    }

    try {
      const info = await client.info;
      accountInfo = {
        phone: info.wid?.user || null,
        name: info.pushname || null,
        platform: info.platform || null,
      };
      currentQr = null;
      console.log(
        `👤 Информация о клиенте: ${accountInfo.phone || 'неизвестно'} (${accountInfo.name || '—'})`
      );
      telegramNotify.notifyWhatsAppConnection('connected', {
        phone: accountInfo.phone,
        name: accountInfo.name,
      });
    } catch (infoError) {
      console.warn('⚠️ Не удалось получить информацию о клиенте:', infoError.message);
    }

    // Не вызываем getChats() на старте: при WA Web 2.3000 без патча это даёт «r»
    // и может забить CDP. Polling сам подхватит чаты после warmup.

    console.log('🔍 Диагностика завершена. Бот готов получать сообщения.');

    console.log(
      '📡 Входящие: события message + message_create + Store.Msg polling (выкл: DISABLE_POLLING=1), очередь по чату'
    );

    // Повторный ready после navigation: WWebJS может быть, а bridge message — нет.
    try {
      const bridgeOk = await Promise.race([
        client.pupPage.evaluate(() => typeof window.onAddMessageEvent === 'function'),
        new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      if (bridgeOk === false) {
        console.warn('⚠️ READY без onAddMessageEvent — запускаем soft reinject');
        scheduleSoftReinject('ready without message bridge');
      }
    } catch (bridgeErr) {
      console.warn(
        `⚠️ Проверка message bridge: ${String(bridgeErr?.message || bridgeErr).slice(0, 100)}`
      );
    }

    // Повторный ready mid-session — Msg.add часто отваливается.
    // Не долбим CDP polling сразу: settle + watchdog; при глухоте — soft reload страницы.
    if (isReready) {
      const readyAt = Date.now();
      console.warn(
        '⚠️ Повторный ready mid-session — settle 25с, затем лёгкий polling; при глухоте soft reload'
      );
      enableEmergencyMsgPolling(30 * 60 * 1000, 'mid-session ready', { settleMs: 25000 });
      // Через 55с: если events message так и не пришли — reload страницы (раз в 10 мин).
      setTimeout(() => {
        if (lastIncomingEventAt >= readyAt) return; // events ожили
        if (!botReady || isReconnecting || softReloadInFlight) return;
        if (pendingOutbound.size > 0 || processingMessageIds.size > 0) return;
        console.warn(
          '⚠️ После mid-session ready нет входящих events 55с — soft reload WhatsApp page'
        );
        softReloadWhatsAppPage('no events after mid-session ready').catch((err) =>
          console.warn('⚠️ softReload watchdog:', err.message)
        );
      }, 55000);
    }

    startMessageMaintenance();

    // Не долбим CDP sync-probe на старте: hasSynced часто вечно false,
    // abandoned evaluate вешает исходящие. События message работают сразу после ready.
    if (shouldUseStoreMsgPolling()) {
      if (isReready) {
        // settle уже выставлен enableEmergencyMsgPolling(20с)
        startMessagePolling();
      } else {
        pauseMessagePolling(8000);
        waitForWhatsAppStoreSync(20000)
          .then((ok) => {
            if (!ok) pauseMessagePolling(30000);
            else pauseMessagePolling(1000);
            startMessagePolling();
          })
          .catch((err) => {
            console.warn('⚠️ waitForWhatsAppStoreSync:', err.message);
            pauseMessagePolling(30000);
            startMessagePolling();
          });
      }
    } else {
      startMessagePolling(); // залогирует «выкл»
    }
  } catch (error) {
    console.warn('⚠️ Не удалось подтвердить состояние клиента:', error.message);
    startMessageMaintenance();
    if (isReready) {
      enableEmergencyMsgPolling(30 * 60 * 1000, 'ready handler error');
    }
    startMessagePolling();
  }
});

// Обработка изменения состояния клиента
client.on('change_state', async (state) => {
  console.log(`🔄 Изменение состояния клиента: ${state}`);

  const observed = classifyObservedState(state);
  if (observed === 'connected' && !botReady) {
    console.log('✅ Бот готов к работе! (определено через change_state)');
    console.log('📱 WhatsApp бот запущен и готов получать сообщения');
    botReady = true;
    waWatchState = 'CONNECTED';
    // Сбрасываем все счетчики при успешном подключении
    reconnectAttempts = 0;
    isReconnecting = false;
    disconnectCount = 0;
    lastReconnectTime = 0;
    lastDisconnectTime = 0;
    logoutHandled = false;
    if (logoutTimeout) {
      clearTimeout(logoutTimeout);
      logoutTimeout = null;
    }
  } else if (observed === 'transient') {
    // WhatsApp Web кратковременно отдаёт UNLAUNCHED/UNPAIRED при reload/injection.
    // Настоящий logout подтверждают событие disconnected: LOGOUT или новый QR.
    console.log(`⏳ Промежуточное состояние WhatsApp: ${state}, сессию не завершаем`);
  } else if (observed === 'disconnected') {
    botReady = false;
    telegramNotify.notifyWhatsAppConnection('disconnected', { reason: state });
    console.log('⚠️ Бот не готов к работе (состояние: ' + state + ')');
  }
});

// Обработка ошибок авторизации
client.on('auth_failure', (msg) => {
  console.error('❌ Ошибка авторизации:', msg);
  console.log('💡 Попробуйте:');
  console.log('   1. Удалить папку .wwebjs_auth');
  console.log('   2. Перезапустить бота');
  console.log('   3. Отсканировать QR-код заново');
});

// Флаги и счетчики для управления переподключениями
let isReconnecting = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;
let lastReconnectTime = 0;
const MIN_RECONNECT_INTERVAL = 60000; // Минимум 60 секунд между переподключениями
// После длительного простоя (например неделя без пользователей) сбрасываем счётчик, чтобы снова пытаться переподключиться
const RECONNECT_ATTEMPTS_RESET_AFTER_MS = 2 * 60 * 60 * 1000; // 2 часа
let lastDisconnectTime = 0;
/** Когда в последний раз исчерпали лимит попыток переподключения (для сброса после долгого простоя) */
let lastMaxAttemptsReachedAt = 0;
let disconnectCount = 0;
const MAX_DISCONNECTS_PER_MINUTE = 3; // Максимум 3 отключения в минуту
let logoutHandled = false; // Флаг для предотвращения множественной обработки LOGOUT
let logoutTimeout = null; // Таймер для обработки LOGOUT

// Функция переподключения
async function reconnectClient({ force = false } = {}) {
  if (isReconnecting) {
    console.log('⚠️ Переподключение уже выполняется, пропускаем...');
    return;
  }

  // Проверяем минимальный интервал
  const now = Date.now();
  const timeSinceLastReconnect = now - lastReconnectTime;
  if (timeSinceLastReconnect < MIN_RECONNECT_INTERVAL) {
    const waitTime = Math.ceil((MIN_RECONNECT_INTERVAL - timeSinceLastReconnect) / 1000);
    console.log(`⏳ Слишком рано для переподключения. Ждем ${waitTime} секунд...`);
    setTimeout(() => {
      reconnectClient({ force });
    }, MIN_RECONNECT_INTERVAL - timeSinceLastReconnect);
    return;
  }

  isReconnecting = true;
  reconnectAttempts++;
  lastReconnectTime = Date.now();

  if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
    // После долгого простоя даём ещё один шанс — иначе бот навсегда останется "мёртвым" при простое неделю
    const nowForReset = Date.now();
    if (lastMaxAttemptsReachedAt === 0) lastMaxAttemptsReachedAt = nowForReset;
    const timeSinceGiveUp = nowForReset - lastMaxAttemptsReachedAt;
    if (timeSinceGiveUp < RECONNECT_ATTEMPTS_RESET_AFTER_MS) {
      console.error('❌ Превышено максимальное количество попыток переподключения');
      console.log(`💡 Следующая автоматическая попытка через ${Math.ceil((RECONNECT_ATTEMPTS_RESET_AFTER_MS - timeSinceGiveUp) / 60000)} мин (при долгом простое)`);
      console.log('💡 Или перезапустите бота вручную');
      isReconnecting = false;
      return;
    }
    console.log('🔄 Долгий простой: сбрасываем счётчик попыток и пробуем переподключиться снова');
    reconnectAttempts = 0;
    lastMaxAttemptsReachedAt = 0;
  }

  // Экспоненциальная задержка: 10, 20, 40, 80, 160 секунд
  const delay = Math.min(10000 * Math.pow(2, reconnectAttempts - 1), 160000);
  console.log(`🔄 Попытка переподключения ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}...`);
  console.log(`⏳ Задержка перед переподключением: ${delay / 1000} секунд`);
  
  await new Promise(resolve => setTimeout(resolve, delay));
  
  try {
    // При force WWebJS/Store уже сломан: CONNECTED не означает исправный injection.
    if (!force) {
      try {
        const state = await Promise.race([
          client.getState(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('getState timeout')), 15000))
        ]);
        if (state === 'CONNECTED' || state === 'OPENING') {
          console.log('✅ Клиент уже подключен или подключается, отменяем переподключение');
          isReconnecting = false;
          reconnectAttempts = 0;
          lastMaxAttemptsReachedAt = 0;
          return;
        }
      } catch (stateError) {
        // Игнорируем ошибки проверки состояния.
      }
    }
    
    // Пытаемся безопасно закрыть клиент (с kill Chromium, если CDP мёртв)
    try {
      await forceCloseWhatsAppBrowser(20000);
      console.log('✅ Клиент успешно закрыт');
      await new Promise((resolve) => setTimeout(resolve, 5000));
    } catch (destroyError) {
      console.log('⚠️ Предупреждение при закрытии клиента (можно игнорировать):', destroyError.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    
    console.log('🔄 Инициализация клиента заново...');
    await client.initialize();
    
    isReconnecting = false;
    reconnectAttempts = 0; // Сбрасываем счетчик при успешном подключении
    lastMaxAttemptsReachedAt = 0;
    disconnectCount = 0; // Сбрасываем счетчик отключений
  } catch (error) {
    console.error('❌ Ошибка переподключения:', error.message);
    isReconnecting = false;
    
    // Экспоненциальная задержка перед следующей попыткой
    const retryDelay = Math.min(15000 * Math.pow(2, reconnectAttempts - 1), 300000);
    console.log(`⏳ Повторная попытка через ${retryDelay / 1000} секунд...`);
    setTimeout(() => {
      reconnectClient({ force });
    }, retryDelay);
  }
}

// Обработка отключения
client.on('disconnected', (reason) => {
  const now = Date.now();
  console.log('⚠️ Бот отключен:', reason);
  botReady = false;
  telegramNotify.notifyWhatsAppConnection(isDefinitiveLogoutReason(reason) ? 'logout' : 'disconnected', {
    reason: String(reason),
    force: isDefinitiveLogoutReason(reason)
  });
  
  // Проверяем частоту отключений
  if (now - lastDisconnectTime < 60000) {
    disconnectCount++;
  } else {
    disconnectCount = 1;
  }
  lastDisconnectTime = now;
  
  // Если слишком много отключений за короткое время - не переподключаемся автоматически
  if (disconnectCount > MAX_DISCONNECTS_PER_MINUTE) {
    console.error('❌ Слишком много отключений за короткое время!');
    console.log('💡 Автоматическое переподключение отключено для предотвращения LOGOUT');
    console.log('💡 Рекомендуется:');
    console.log('   1. Подождать несколько минут');
    console.log('   2. Проверить интернет-соединение');
    console.log('   3. Перезапустить бота вручную');
    return;
  }
  
  // Проверяем минимальный интервал между переподключениями
  const timeSinceLastReconnect = now - lastReconnectTime;
  if (timeSinceLastReconnect < MIN_RECONNECT_INTERVAL) {
    const waitTime = Math.ceil((MIN_RECONNECT_INTERVAL - timeSinceLastReconnect) / 1000);
    console.log(`⏳ Слишком рано для переподключения. Ждем ${waitTime} секунд...`);
    setTimeout(() => {
      handleDisconnect(reason);
    }, MIN_RECONNECT_INTERVAL - timeSinceLastReconnect);
    return;
  }
  
  handleDisconnect(reason);
});

// Функция обработки отключения
function handleDisconnect(reason) {
  if (reason === 'LOGOUT') {
    // Предотвращаем множественную обработку LOGOUT
    if (logoutHandled) {
      console.log('⚠️ LOGOUT уже обрабатывается, пропускаем...');
      return;
    }
    
    logoutHandled = true;
    console.log('⚠️ Обнаружен LOGOUT - требуется повторная авторизация');
    console.log('💡 Если это происходит часто, возможно:');
    console.log('   - WhatsApp разлогинивает из-за подозрительной активности');
    console.log('   - Проблемы с сохранением сессии');
    console.log('   - Нужно удалить папку .wwebjs_auth и авторизоваться заново');
    
    // При LOGOUT не пытаемся автоматически переподключаться
    console.log('⏳ При LOGOUT автоматическое переподключение отключено');
    console.log('💡 Рекомендуется:');
    console.log('   1. Подождать 1-2 минуты');
    console.log('   2. Перезапустить бота вручную (Ctrl+C, затем npm start)');
    console.log('   3. Или удалить папку .wwebjs_auth и авторизоваться заново');
    
    // Очищаем таймеры переподключения
    if (logoutTimeout) {
      clearTimeout(logoutTimeout);
    }
    
    // Пробуем переинициализировать через 2 минуты (только один раз)
    logoutTimeout = setTimeout(() => {
      console.log('🔄 Попытка переинициализации после LOGOUT...');
      reconnectClientAfterLogout();
    }, 120000); // Ждем 2 минуты
  } else {
    // Для других причин отключения пытаемся переподключиться с задержкой
    console.log('🔄 Пытаемся переподключиться через 15 секунд...');
    setTimeout(() => {
      reconnectClient();
    }, 15000);
  }
}

// Специальная функция для переподключения после LOGOUT
async function reconnectClientAfterLogout() {
  if (isReconnecting) {
    console.log('⚠️ Переподключение уже выполняется, пропускаем...');
    return;
  }

  isReconnecting = true;
  reconnectAttempts++;
  lastReconnectTime = Date.now();

  if (reconnectAttempts > 2) {
    // После LOGOUT делаем максимум 2 попытки
    console.error('❌ Превышено максимальное количество попыток переподключения после LOGOUT');
    console.log('💡 Рекомендуется:');
    console.log('   1. Остановить бота (Ctrl+C)');
    console.log('   2. Подождать 5-10 минут');
    console.log('   3. Удалить папку .wwebjs_auth');
    console.log('   4. Запустить бота заново: npm start');
    isReconnecting = false;
    logoutHandled = false; // Разблокируем для следующего LOGOUT
    return;
  }

  console.log(`🔄 Попытка переподключения после LOGOUT ${reconnectAttempts}/2...`);
  console.log('⏳ Ожидание освобождения ресурсов (30 секунд)...');
  
  // Ждем достаточно долго, чтобы файлы освободились
  await new Promise(resolve => setTimeout(resolve, 30000));
  
  try {
    // Проверяем состояние клиента
    try {
      const state = await client.getState();
      if (state === 'CONNECTED' || state === 'OPENING') {
        console.log('✅ Клиент уже подключен или подключается');
        isReconnecting = false;
        reconnectAttempts = 0;
        logoutHandled = false;
        return;
      }
    } catch (stateError) {
      // Игнорируем ошибки проверки состояния
    }
    
    // Пытаемся безопасно закрыть клиент, но игнорируем ошибки
    try {
      await client.destroy();
      console.log('✅ Клиент закрыт');
      await new Promise(resolve => setTimeout(resolve, 10000)); // Ждем еще 10 секунд
    } catch (destroyError) {
      // Игнорируем ошибки при destroy
      console.log('⚠️ Предупреждение при закрытии (можно игнорировать)');
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
    
    console.log('🔄 Переинициализация клиента...');
    // При LOGOUT просто переинициализируем - библиотека сама обработает сессию
    await client.initialize();
    
    isReconnecting = false;
    reconnectAttempts = 0;
    disconnectCount = 0;
    logoutHandled = false; // Разблокируем для следующего LOGOUT
  } catch (error) {
    console.error('❌ Ошибка переподключения:', error.message);
    
    // Если ошибка связана с заблокированными файлами - прекращаем попытки
    if (error.message.includes('EBUSY') || error.message.includes('locked') || 
        error.message.includes('ENOENT') || error.stack?.includes('LocalAuth')) {
      console.log('💡 Обнаружена проблема с файлами сессии');
      console.log('💡 Рекомендуется:');
      console.log('   1. Остановить бота (Ctrl+C)');
      console.log('   2. Подождать 1-2 минуты');
      console.log('   3. Удалить папку .wwebjs_auth');
      console.log('   4. Запустить бота заново: npm start');
      isReconnecting = false;
      logoutHandled = false;
      return;
    }
    
    isReconnecting = false;
    logoutHandled = false;
    
    // Больше не пытаемся автоматически - просим пользователя перезапустить
    console.log('💡 Автоматическое переподключение после LOGOUT не удалось');
    console.log('💡 Пожалуйста, перезапустите бота вручную');
  }
}

let isManualLogoutInProgress = false;

async function removeSessionDirWithRetries(dirPath, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true, maxRetries: 8 });
      return;
    } catch (err) {
      if (i >= attempts - 1) throw err;
      const waitMs = 2000 * (i + 1);
      console.log(`⏳ Папка сессии занята, повтор через ${waitMs / 1000} с…`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/** Выход из WhatsApp через админ-панель: закрыть браузер, удалить сессию, показать QR. */
async function logoutWhatsAppSession() {
  if (isManualLogoutInProgress) {
    return { success: false, message: 'Выход из сессии уже выполняется' };
  }
  if (isReconnecting) {
    return { success: false, message: 'Подождите завершения переподключения WhatsApp' };
  }

  isManualLogoutInProgress = true;
  botReady = false;
  accountInfo = null;
  currentQr = null;
  logoutHandled = true;

  telegramNotify
    .notifyWhatsAppConnection('logout', {
      reason: 'Выход из сессии (админ-панель)',
      force: true
    })
    .catch((err) => console.error('telegram-notify logout:', err.message));

  if (logoutTimeout) {
    clearTimeout(logoutTimeout);
    logoutTimeout = null;
  }

  const sessionDir = path.join(sessionPath, 'session-housetenerife-wa');
  console.log('🚪 Запрос выхода из WhatsApp-сессии (админ-панель)…');

  try {
    try {
      await client.logout();
      console.log('✅ WhatsApp logout выполнен');
    } catch (logoutErr) {
      console.warn('⚠️ client.logout():', logoutErr.message);
      try {
        await client.destroy();
        console.log('✅ Клиент закрыт через destroy');
      } catch (destroyErr) {
        console.warn('⚠️ client.destroy():', destroyErr.message);
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (fs.existsSync(sessionDir)) {
        await removeSessionDirWithRetries(sessionDir);
        console.log('✅ Папка сессии удалена вручную');
      }
    }

    reconnectAttempts = 0;
    disconnectCount = 0;
    lastMaxAttemptsReachedAt = 0;
    isReconnecting = false;

    console.log('🔄 Переинициализация после выхода из сессии…');
    await client.initialize();

    logoutHandled = false;
    return {
      success: true,
      message: 'Сессия WhatsApp завершена. Отсканируйте новый QR-код.'
    };
  } catch (error) {
    console.error('❌ Ошибка выхода из сессии:', error.message);
    logoutHandled = false;
    return {
      success: false,
      message: error.message || 'Не удалось выйти из сессии WhatsApp'
    };
  } finally {
    isManualLogoutInProgress = false;
  }
}

/** Актуальный статус для /status и Telegram — не только флаг botReady. */
async function getServiceStatus() {
  // Статус не должен сам обращаться к CDP: ready/change_state/disconnected
  // поддерживают этот кэш, а getState способен заблокировать отправку сообщений.
  const liveState = waWatchState || (botReady ? 'CONNECTED' : 'unknown');
  return {
    botReady: Boolean(botReady || liveState === 'CONNECTED'),
    clientState: liveState,
    accountPhone: accountInfo?.phone || null,
    processedIds: processedMessageIds.size,
    uptime: process.uptime(),
    stateCached: true,
  };
}

/** Один общий getState — админка/watchdog/входящие не плодят параллельные CDP. */
let getStateInFlight = null;

function requestClientState(softTimeoutMs = 8000) {
  if (isCdpCooldown() || isCdpBusy()) {
    return Promise.reject(
      Object.assign(new Error('CDP busy/cooldown (getState skipped)'), { code: 'WA_CDP_BUSY' })
    );
  }
  if (!getStateInFlight) {
    getStateInFlight = runExclusiveCdp('getState', () => client.getState(), softTimeoutMs).finally(
      () => {
        getStateInFlight = null;
      }
    );
  }
  return getStateInFlight;
}

/**
 * Быстрый снимок сессии для админки / входящих.
 * Никогда не ждёт CDP дольше timeoutMs — иначе UI «Проверка…» и очередь сообщений зависают.
 */
async function getClientStateFast(timeoutMs = 2500) {
  const cachedState = waWatchState || (botReady ? 'CONNECTED' : 'unknown');
  if (isChromiumSlow() || isManualLogoutInProgress || isReconnecting || isCdpBusy()) {
    return {
      state: cachedState,
      ready: botReady || cachedState === 'CONNECTED',
      cached: true,
    };
  }

  try {
    const state = await Promise.race([
      requestClientState(Math.max(timeoutMs, 5000)),
      new Promise((_, reject) => {
        setTimeout(() => {
          const err = new Error(`getState soft timeout after ${timeoutMs}ms`);
          err.code = 'WA_GETSTATE_SOFT_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
    if (state) waWatchState = state;
    if (state === 'CONNECTED' && !botReady) botReady = true;
    return {
      state: state || cachedState,
      // Свежий ответ getState важнее старого botReady. Иначе после удаления
      // связанного устройства UNPAIRED продолжал отображаться как CONNECTED.
      ready: state === 'CONNECTED',
      cached: false,
    };
  } catch (err) {
    if (err?.code === 'WA_CDP_BUSY' || err?.code === 'WA_CDP_COOLDOWN') {
      return {
        state: cachedState,
        ready: botReady || cachedState === 'CONNECTED',
        cached: true,
      };
    }
    if (err?.code === 'WA_GETSTATE_SOFT_TIMEOUT') {
      noteCdpHang(45000); // soft: только backoff
    } else if (isPuppeteerProtocolTimeout(err)) {
      noteCdpHang(45000, { hard: true });
    }
    return {
      state: cachedState,
      ready: botReady || cachedState === 'CONNECTED',
      cached: true,
      error: String(err?.message || err),
    };
  }
}

async function getAdminSessionSnapshot() {
  const snap = await getClientStateFast(3500);
  const state = snap.state || waWatchState || (botReady ? 'CONNECTED' : 'unknown');
  const ready = !snap.cached && snap.ready === true && state === 'CONNECTED';
  const sessionStatus = deriveAdminSessionStatus({
    state,
    cached: Boolean(snap.cached),
    ready,
  });
  return {
    // Закэшированный CONNECTED больше не выдаём за подтверждённую активную
    // сессию. UI покажет «проверяется», пока CDP не даст свежий ответ.
    ready,
    sessionStatus,
    clientState: state,
    stateCached: Boolean(snap.cached),
    hasQr: Boolean(currentQr),
    account: accountInfo,
  };
}

// Следим за сессией WhatsApp — если событие disconnected не пришло, алерт всё равно уйдёт
function startWhatsAppSessionWatchdog() {
  const intervalMs = parseInt(process.env.WA_SESSION_WATCH_MS, 10);
  // По умолчанию ВЫКЛ: getState только грузит CDP; disconnected/ready достаточно.
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    console.log('👁️ WhatsApp session watch: выкл (WA_SESSION_WATCH_MS=0, только события disconnected)');
    return;
  }
  const probeTimeoutMs = parseInt(process.env.WA_SESSION_PROBE_TIMEOUT_MS, 10) || 15000;
  let watchErrors = 0;
  const maxWatchErrors = parseInt(process.env.WA_SESSION_MAX_ERRORS, 10) || 3;
  let probeInFlight = null;
  let lastTransientLogAt = 0;

  trackedSetInterval(async () => {
    if (!botReady || isManualLogoutInProgress || isReconnecting || cdpRecoveryInFlight) return;
    // Не долбим getState, пока CDP уже медленный или недавно были сообщения.
    if (isChromiumSlow() || isCdpBusy()) {
      if (shouldRecoverFromCdpHang()) {
        recoverFromCdpHang('chromium slow too long').catch((reconnectError) =>
          console.error('❌ CDP recovery (slow):', reconnectError.message)
        );
      }
      return;
    }
    if (hasRecentWhatsAppActivity(300000)) {
      return;
    }
    if (probeInFlight) {
      return;
    }

    const stateProbe = requestClientState(probeTimeoutMs);
    probeInFlight = stateProbe;
    try {
      const state = await Promise.race([
        stateProbe,
        new Promise((_, reject) =>
          setTimeout(() => {
            const timeoutError = new Error(`watchdog probe timed out after ${probeTimeoutMs}ms`);
            timeoutError.code = 'WA_WATCH_PROBE_TIMEOUT';
            reject(timeoutError);
          }, probeTimeoutMs)
        ),
      ]);
      watchErrors = 0;
      clearCdpHang();

      if (state === 'CONNECTED' && !botReady) {
        botReady = true;
        console.log('👁️ WhatsApp session: CONNECTED, botReady синхронизирован');
      }

      if (waWatchState === null) {
        waWatchState = state;
        return;
      }
      if (state === waWatchState) return;

      const prev = waWatchState;
      waWatchState = state;
      console.log(`👁️ WhatsApp session: ${prev} → ${state}`);

      const wasOnline = botReady || prev === 'CONNECTED';
      const observed = classifyObservedState(state);
      if (observed === 'transient') {
        console.log(`👁️ Промежуточное состояние ${state}: ждём событие QR/disconnected`);
        return;
      }
      if (wasOnline && observed === 'disconnected') {
        await telegramNotify.notifyWhatsAppConnection('disconnected', { reason: state });
        botReady = false;
      }
    } catch (err) {
      const browserConnected =
        typeof client.pupBrowser?.isConnected === 'function'
          ? client.pupBrowser.isConnected()
          : true;
      const transientTimeout =
        err?.code === 'WA_WATCH_PROBE_TIMEOUT' || isPuppeteerProtocolTimeout(err);

      // Таймаут evaluate при живом Chromium — признак нагрузки/залипшего CDP,
      // но не доказательство отключения WhatsApp. Не отправляем ложный алерт.
      if (transientTimeout && browserConnected) {
        watchErrors = 0;
        if (hasRecentWhatsAppActivity(getCdpRecoveryIdleMs())) {
          markChromiumSlow(30000);
          const now = Date.now();
          if (now - lastTransientLogAt >= 10 * 60 * 1000) {
            console.log(
              `👁️ WhatsApp session watch: getState медленный, но сессия живая (activity ${Math.round((now - lastWhatsAppActivityAt) / 1000)}с назад)`
            );
            lastTransientLogAt = now;
          }
          return;
        }
        const hard = isPuppeteerProtocolTimeout(err);
        noteCdpHang(Math.max(probeTimeoutMs, 180000), { hard });
        const now = Date.now();
        if (now - lastTransientLogAt >= 5 * 60 * 1000) {
          console.warn(
            `👁️ WhatsApp session watch: медленный ответ Chromium (${err.message}), сессию не отключаем`
          );
          lastTransientLogAt = now;
        }
        // Soft probe timeout — не destroy. Hard protocolTimeout — только при накопленных hang.
        if (hard && shouldRecoverFromCdpHang()) {
          recoverFromCdpHang(err.message).catch((reconnectError) =>
            console.error('❌ CDP recovery (watchdog):', reconnectError.message)
          );
        }
        return;
      }

      watchErrors++;
      if (watchErrors >= maxWatchErrors && botReady) {
        console.warn(`👁️ WhatsApp session watch (${watchErrors}x):`, err.message);
        await telegramNotify.notifyWhatsAppConnection('disconnected', {
          reason: `watchdog: ${err.message}`,
          force: true
        });
        botReady = false;
        waWatchState = 'ERROR';
        watchErrors = 0;
        reconnectClient().catch((reconnectError) =>
          console.error('❌ Watchdog reconnect:', reconnectError.message)
        );
      } else if (watchErrors === 1) {
        console.warn('👁️ WhatsApp session watch (разовая ошибка, игнорируем):', err.message);
      }
    } finally {
      // После локального 30-секундного таймаута исходный CDP promise может ещё
      // выполняться. Снимаем блокировку только когда завершится именно он.
      stateProbe
        .finally(() => {
          if (probeInFlight === stateProbe) probeInFlight = null;
        })
        .catch(() => {});
    }
  }, intervalMs);
  console.log(
    `👁️ WhatsApp session watch каждые ${intervalMs / 1000} с, probe timeout ${probeTimeoutMs / 1000} с`
  );
}

// Функция обработки сообщения (вынесена для переиспользования)
async function handleIncomingMessage(msg, options = {}) {
  const { prependUserTexts = [], batchMessages = null } = options;
  const from = msg.from || '?';
  const body = msg.body ? (msg.body.length > 80 ? msg.body.substring(0, 80) + '...' : msg.body) : '(нет текста)';
  const fromMe = !!msg.fromMe;
  rememberInboundMessage(msg);
  console.log('📩 handleIncomingMessage вызван:', { from, fromMe, bodyPreview: body });
  
  // Логируем ВСЕ входящие сообщения для отладки
  console.log('📨 [DEBUG] Получено событие message:', {
    from: msg.from,
    fromMe: msg.fromMe,
    body: msg.body ? (msg.body.length > 50 ? msg.body.substring(0, 50) + '...' : msg.body) : '(нет текста)',
    type: msg.type,
    hasMedia: !!msg.hasMedia,
    timestamp: new Date().toISOString()
  });
  
  try {
    // Проверяем, готов ли бот к работе
    if (!botReady) {
      console.log('⚠️ [DEBUG] botReady = false, проверяем состояние клиента...');
      const snap = await getClientStateFast(2000);
      console.log(
        `📊 [DEBUG] Состояние клиента: ${snap.state}${snap.cached ? ' (кэш/soft)' : ''}`
      );
      if (snap.state === 'CONNECTED') {
        console.log('✅ Бот готов к работе! (определено при получении сообщения)');
        botReady = true;
      } else if (snap.cached && (accountInfo?.phone || waWatchState === 'CONNECTED')) {
        // CDP завис — не блокируем ответ клиенту, опираемся на ready/account
        botReady = true;
        console.warn('⚠️ botReady восстановлен из кэша при медленном Chromium');
      } else if (!snap.cached) {
        console.warn(`⚠️ Бот не готов к работе (состояние: ${snap.state}), отложим сообщение`);
        return 'retry';
      } else {
        console.warn('⚠️ Не удалось подтвердить CONNECTED, продолжаем обработку');
      }
    }
    
    // Пропускаем сообщения от самого бота
    if (msg.fromMe) {
      console.log('⏭️ [DEBUG] Пропущено сообщение от самого бота');
      return 'skip';
    }

    // Пропускаем статусы и broadcast сообщения
    if (msg.from === 'status@broadcast' || msg.from.includes('@broadcast')) {
      console.log('⏭️ [DEBUG] Пропущено broadcast сообщение');
      return 'skip';
    }

    // Получаем информацию о чате (для @lid getChatById часто падает — работаем с fallback)
    let chat;
    try {
      chat = await resolveIncomingChat(msg);
      console.log('💬 [DEBUG] Информация о чате:', {
        id: chat.id?._serialized || chat.id,
        isGroup: chat.isGroup,
        isChannel: chat.isChannel,
        name: chat.name || '(без имени)',
        fallback: Boolean(chat._fallback),
      });
    } catch (chatError) {
      console.error('❌ Ошибка получения информации о чате:', chatError);
      chat = buildFallbackChatFromMessage(msg);
    }

    const senderId = getMessageSenderId(msg, chat);

    // Группы: по умолчанию отвечаем; WHATSAPP_REPLY_IN_GROUPS=0 — только ЛС
    if (chat.isGroup) {
      if (!REPLY_IN_GROUPS) {
        console.log(`⚠️ Пропущено сообщение из группы: ${chat.name || chat.id.user}`);
        return 'skip';
      }
      if (GROUP_ONLY_MENTION && !(await shouldRespondInGroup(msg))) {
        console.log(`⏭️ Группа «${chat.name || chat.id.user}»: без @упоминания бота`);
        return 'skip';
      }
      console.log(`👥 Сообщение из группы «${chat.name || chat.id.user}»`);
    }

    // Пропускаем сообщения из каналов
    if (chat.isChannel) {
      console.log(`⚠️ Пропущено сообщение из канала: ${chat.name || chat.id.user}`);
      return 'skip';
    }

    const msgId = getMessageId(msg);
    const resolved = await resolveMessageText(msg);
    msg = resolved.msg;
    const messageText = resolved.text;

    const chatIdEarly = getConversationChatId(msg, chat);
    const earlyLang =
      getStickyDialogLanguage(chatIdEarly) ||
      getLanguageFromPhone(senderId) ||
      'en';

    if (isVoiceMessage(msg)) {
      const voiceReply = buildVoiceReply(earlyLang);
      try {
        recordClientMessage({
          chatId: getConversationChatId(msg, chat),
          senderId,
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          messageText: '[голосовое сообщение]',
          language: earlyLang,
          languageLabel: getLanguageName(earlyLang),
          country: getCountryFromPhone(senderId) || '',
          isGroup: chat.isGroup,
          kind: 'voice',
        });
        const voiceChatId = getConversationChatId(msg, chat);
        if (isLidChatId(voiceChatId)) {
          ensureLidPhoneResolved(voiceChatId, {
            notifyName: pickIncomingDisplayName(msg, chat),
          }).catch(() => {});
        }
      } catch (clientStoreErr) {
        console.warn('⚠️ Не удалось сохранить клиента:', clientStoreErr.message);
      }
      persistChatMessage(getConversationChatId(msg, chat), 'user', '[голосовое сообщение]', {
        kind: 'voice',
        language: earlyLang,
      });
      notifyIncomingTelegramWithResolvedPhone({
          msgId,
          chatId: getConversationChatId(msg, chat),
          preview: '[голосовое сообщение]',
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          phone: formatCustomerPhone(senderId),
          language: getLanguageName(earlyLang),
          isGroup: chat.isGroup,
          kind: 'voice'
        })
        .catch((err) => console.error('telegram-notify message:', err.message));
      await sendMessageSafely(msg, voiceReply, client);
      console.log('🎤 Голосовое сообщение — отправлена подсказка текст/менеджер');
      return 'processed';
    }

    if (!messageText) {
      if (msg.type === 'reaction') {
        const reactionEmoji = extractReactionEmoji(msg);
        if (reactionEmoji) {
          clearEmptyBodyRetry(msgId);
          const chatId = getConversationChatId(msg, chat);
          if (!isAiDisabled(chatId)) {
            await sendMessageSafely(msg, reactionEmoji, client);
            addToHistory(chatId, 'user', reactionEmoji);
            addToHistory(chatId, 'assistant', reactionEmoji);
            console.log(`😊 Реакция-сообщение — дублируем смайлик: ${reactionEmoji}`);
          }
          return 'processed';
        }
      }
      // Фото без подписи — не ciphertext: ниже vision + обычный диалог
      if (isImageMessage(msg)) {
        clearEmptyBodyRetry(msgId);
      } else if (isPermanentNonText(msg)) {
        clearEmptyBodyRetry(msgId);
        const kind = String(msg.type || 'media');
        const placeholder = `[${kind}]`;
        try {
          const lang =
            getStickyDialogLanguage(chatIdEarly) ||
            getLanguageFromPhone(senderId) ||
            'en';
          const replyText = getTranslation(lang, 'ciphertext_reply');
          recordClientMessage({
            chatId: chatIdEarly,
            senderId,
            chatName: chat.isGroup
              ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
              : pickIncomingDisplayName(msg, chat),
            messageText: placeholder,
            language: lang,
            languageLabel: getLanguageName(lang),
            country: getCountryFromPhone(senderId) || '',
            isGroup: chat.isGroup,
            kind,
          });
          persistChatMessage(chatIdEarly, 'user', placeholder, {
            kind,
            language: lang,
            waMessageId: msgId,
          });
          await sendMessageSafely(msg, replyText, client);
          persistChatMessage(chatIdEarly, 'assistant', replyText, {
            kind: 'text',
            language: lang,
          });
          notifyIncomingTelegramWithResolvedPhone({
            msgId,
            chatId: chatIdEarly,
            preview: placeholder,
            chatName: pickIncomingDisplayName(msg, chat),
            phone: formatCustomerPhone(senderId),
            language: getLanguageName(lang),
            isGroup: chat.isGroup,
            kind,
          }).catch((err) => console.error('telegram-notify message:', err.message));
          console.log(`📩 [DEBUG] Сообщение без текста (медиа/одноразовое), type=${msg.type}`);
        } catch (replyErr) {
          console.warn('⚠️ Не удалось отправить подсказку:', replyErr.message);
        }
        return 'processed';
      } else {
        const attempts = trackEmptyBodyRetry(msgId);
        if (exceededEmptyBodyRetries(msgId)) {
          clearEmptyBodyRetry(msgId);
          const unreadable = `[${String(msg.type || 'message')}: unreadable]`;
          try {
            recordClientMessage({
              chatId: chatIdEarly,
              senderId,
              chatName: pickIncomingDisplayName(msg, chat),
              messageText: unreadable,
              language: earlyLang,
              languageLabel: getLanguageName(earlyLang),
              country: getCountryFromPhone(senderId) || '',
              isGroup: chat.isGroup,
              kind: String(msg.type || 'unknown'),
            });
            persistChatMessage(chatIdEarly, 'user', unreadable, {
              kind: String(msg.type || 'unknown'),
              language: earlyLang,
              waMessageId: msgId,
            });
          } catch (persistErr) {
            console.warn('⚠️ Не удалось сохранить нечитаемое сообщение:', persistErr.message);
          }
          console.warn(`⚠️ [DEBUG] Не удалось прочитать текст после ${attempts} попыток (type=${msg.type})`);
          return 'skip';
        }
        console.log(`⏳ [DEBUG] Текст пока недоступен (type=${msg.type}), попытка ${attempts}/${MAX_EMPTY_BODY_RETRIES}`);
        return 'retry';
      }
    }
    clearEmptyBodyRetry(msgId);
    
    console.log('✅ [DEBUG] Сообщение прошло все проверки, начинаем обработку...');
    const chatId = getConversationChatId(msg, chat);
    ensureHistoryHydrated(chatId);
    
    // Проверяем, это первое сообщение от пользователя?
    const isFirstMessage = !firstMessageUsers.has(chatId);
    
    const phoneLanguage = getLanguageFromPhone(senderId);
    const batchLangText = [
      ...prependUserTexts,
      messageText,
    ]
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .join('\n');
    const dialogLanguage = resolveDialogLanguage(chatId, batchLangText, phoneLanguage);
    const userCountry = getCountryFromPhone(senderId);

    if (isFirstMessage) {
      firstMessageUsers.add(chatId);
    }
    const languageName = getLanguageName(dialogLanguage);

    // ── Фото: vision + обычный AI-диалог (с подписью или без) ──
    if (isImageMessage(msg)) {
      console.log(`📷 Фото от ${chatId} (caption=${Boolean(String(messageText || '').trim())})`);
      let visionText = null;
      let mediaPath = null;
      try {
        const { saveChatMedia } = require('./chat-media');
        const { describePhotoWithVision } = require('./photo-vision');
        visionText = await withChatTyping(msg, async () => {
          const media = await msg.downloadMedia();
          if (!media?.data) return null;
          try {
            const saved = saveChatMedia(msgId, media);
            mediaPath = saved?.relPath || null;
          } catch (saveErr) {
            console.warn('📷 saveChatMedia:', saveErr.message);
          }
          return describePhotoWithVision(media, messageText || '', dialogLanguage);
        });
      } catch (e) {
        console.warn('📷 vision:', e.message);
      }
      const userLine = formatPhotoUserLine(messageText, visionText);
      try {
        recordClientMessage({
          chatId,
          senderId,
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          messageText: userLine.slice(0, 500),
          language: dialogLanguage,
          languageLabel: languageName,
          country: userCountry || '',
          isGroup: chat.isGroup,
          kind: 'image',
        });
        if (isLidChatId(chatId)) {
          ensureLidPhoneResolved(chatId, {
            notifyName: pickIncomingDisplayName(msg, chat),
          }).catch(() => {});
        }
      } catch (clientStoreErr) {
        console.warn('⚠️ Не удалось сохранить клиента:', clientStoreErr.message);
      }
      notifyIncomingTelegramWithResolvedPhone({
          msgId,
          chatId,
          preview: userLine.slice(0, 400),
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          phone: formatCustomerPhone(senderId),
          language: languageName,
          isGroup: chat.isGroup,
          kind: 'image',
        })
        .catch((err) => console.error('telegram-notify message:', err.message));

      const persistPhoto = () => {
        addToHistory(chatId, 'user', userLine, { language: dialogLanguage, persist: false });
        persistChatMessage(chatId, 'user', userLine, {
          kind: 'image',
          language: dialogLanguage,
          waMessageId: msgId,
          mediaPath,
        });
      };

      if (isAiDisabled(chatId)) {
        persistPhoto();
        console.log(`🔇 AI отключён для ${chatId} — фото сохранено`);
        return 'processed';
      }

      try {
        for (const t of prependUserTexts) {
          addToHistory(chatId, 'user', t, { language: dialogLanguage });
        }
        persistPhoto();
        const history = getHistory(chatId).slice();
        let aiResponse = await withChatTyping(msg, () =>
          askAI(history, dialogLanguage, { chatId })
        );
        const outgoing = localizeUrlsInText(aiResponse, dialogLanguage);
        await sendMessageSafely(msg, outgoing, client);
        addToHistory(chatId, 'assistant', outgoing);
        await maybeSendPropertyPhotos(msg, outgoing, dialogLanguage, {
          force: wantsPropertyPhotos(messageText),
          userText: messageText,
          chatId,
          historyMessages: history,
          historyText: history.map((h) => h.text).join('\n'),
        });
        const dialog = analyzeConversation(getHistory(chatId), dialogLanguage, { chatId });
        if (dialog.hasPropertyInterest) {
          const { getInterestedProperties } = require('./property-interest');
          const properties = getInterestedProperties(chatId, dialogLanguage);
          upsertPurchaseRequestFromDialog({
            chatId,
            dialog,
            properties,
            language: dialogLanguage,
            preview: userLine.slice(0, 200),
          });
          queuePropertyInterestReport(chatId, dialogLanguage, userLine, properties);
        }
        if (shouldTrackCallOfferAfterReply(dialog, outgoing)) {
          setPendingCallOffer(chatId, {
            reasonKey: dialog.hasPropertyInterest ? 'purchase' : 'image',
            preview: userLine.slice(0, 200),
            language: dialogLanguage,
          });
        }
      } catch (aiError) {
        console.error('❌ Ошибка AI при фото:', aiError);
        await sendMessageSafely(msg, getTranslation(dialogLanguage, 'error'), client);
      }
      return 'processed';
    }

    const recordItems =
      batchMessages && batchMessages.length > 1
        ? batchMessages
        : [{ msg, text: messageText, msgId }];

    console.log(
      `📨 Получено сообщение от ${chatId} (${userCountry || 'неизвестно'}, язык: ${languageName} [${dialogLanguage}]): ${messageText}${prependUserTexts.length ? ` (+${prependUserTexts.length} в пачке)` : ''}`
    );

    for (const item of recordItems) {
      const preview = item.text;
      const itemMsgId = item.msgId || getMessageId(item.msg || msg);
      try {
        recordClientMessage({
          chatId,
          senderId,
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          messageText: preview,
          language: dialogLanguage,
          languageLabel: languageName,
          country: userCountry || '',
          isGroup: chat.isGroup,
          kind: 'text',
        });
        if (isLidChatId(chatId)) {
          ensureLidPhoneResolved(chatId, {
            notifyName: pickIncomingDisplayName(msg, chat),
          }).catch(() => {});
        }
      } catch (clientStoreErr) {
        console.warn('⚠️ Не удалось сохранить клиента:', clientStoreErr.message);
      }

      notifyIncomingTelegramWithResolvedPhone({
          msgId: itemMsgId,
          chatId,
          preview,
          chatName: chat.isGroup
            ? `${chat.name || 'группа'} (${formatCustomerPhone(senderId)})`
            : pickIncomingDisplayName(msg, chat),
          phone: formatCustomerPhone(senderId),
          language: languageName,
          isGroup: chat.isGroup,
          kind: 'text',
        })
        .catch((err) => console.error('telegram-notify message:', err.message));
    }

    if (isAiDisabled(chatId)) {
      for (const t of prependUserTexts) {
        addToHistory(chatId, 'user', t, { language: dialogLanguage });
      }
      addToHistory(chatId, 'user', messageText, { language: dialogLanguage });
      console.log(`🔇 AI отключён для ${chatId} — сообщение сохранено, ответ не отправляется`);
      return 'processed';
    }

    // Проверяем, является ли сообщение командой
    const trimmedMessage = messageText.toLowerCase();

    const pendingHandoff = getPendingHandoff(chatId);
    if (pendingHandoff) {
      const { userMessageHasPropertyLink } = require('./property-interest');
      if (commandHandlers[trimmedMessage]) {
        clearPendingHandoff(chatId);
      } else if (
        detectNegativeResponse(messageText) ||
        userMessageHasPropertyLink(messageText)
      ) {
        clearPendingHandoff(chatId);
        console.log(
          `👤 Сбор имени отменён (отказ или ссылка на объект): ${chatId}`
        );
      } else {
        const clientName = extractClientName(messageText);
        if (!clientName) {
          await sendMessageSafely(
            msg,
            buildHandoffNameInvalid(pendingHandoff.language || dialogLanguage),
            client
          );
          return 'processed';
        }
        const handoffLang = pendingHandoff.language || dialogLanguage;
        addToHistory(chatId, 'user', messageText, { language: handoffLang });
        clearPendingHandoff(chatId);
        console.log(`👤 Имя получено (${clientName}), передача менеджеру: ${chatId}`);
        await connectWithManager(msg, client, handoffLang, sendMessageSafely, {
          reasonKey: pendingHandoff.reasonKey,
          preview: pendingHandoff.preview,
          translationKey: pendingHandoff.translationKey,
          conversationHistory: getHistoryForAnalysis(chatId),
          clientName,
        });
        addToHistory(chatId, 'assistant', buildHandoffReply(handoffLang, 'manager_handoff', clientName));
        return 'processed';
      }
    }

    const pendingCallOffer = getPendingCallOffer(chatId);
    if (pendingCallOffer && !commandHandlers[trimmedMessage]) {
      const offerLang = pendingCallOffer.language || dialogLanguage;

      if (detectNegativeResponse(messageText)) {
        addToHistory(chatId, 'user', messageText, { language: offerLang });
        clearPendingCallOffer(chatId);
        console.log(`📞 Клиент отказался от созвона: ${chatId}`);
        try {
          const history = getHistory(chatId);
          const aiResponse = await withChatTyping(msg, () =>
            askAI(history, offerLang, { chatId })
          );
          const outgoing = localizeUrlsInText(aiResponse, offerLang);
          addToHistory(chatId, 'assistant', outgoing);
          await sendMessageSafely(msg, outgoing, client);
        } catch (e) {
          console.warn('⚠️ AI после отказа от созвона:', e.message);
        }
        return 'processed';
      }

      if (isBareCallAcceptance(messageText) || wantsManagerHandoff(messageText)) {
        addToHistory(chatId, 'user', messageText, { language: offerLang });
        clearPendingCallOffer(chatId);
        console.log(`📞 Клиент согласился на созвон: ${chatId}`);
        if (pendingCallOffer.reasonKey === 'purchase') {
          markPurchaseRequestCallRequested(chatId);
        }
        const result = await startHandoffFromCallAcceptance(
          msg,
          client,
          offerLang,
          sendMessageSafely,
          {
            reasonKey: pendingCallOffer.reasonKey || 'handoff',
            preview: pendingCallOffer.preview || messageText,
            conversationHistory: getHistoryForAnalysis(chatId),
            clientName: '',
            useHistoryName: false,
          }
        );
        if (result.action === 'connected') {
          addToHistory(
            chatId,
            'assistant',
            buildHandoffReply(offerLang, 'manager_handoff', result.clientName)
          );
        } else {
          addToHistory(chatId, 'assistant', buildHandoffAskName(offerLang));
        }
        return 'processed';
      }

      clearPendingCallOffer(chatId);
      console.log(`📞 Неясный ответ на предложение созвона — продолжаем диалог: ${chatId}`);
    }

    if (isImageWithDescription(msg, messageText)) {
      // Уже обработано выше в isImageMessage — сюда не должны попасть
      return 'processed';
    }

    if (wantsManagerHandoff(messageText)) {
      const reasonKey = wantsEscalation(messageText) ? 'escalation' : 'handoff';
      console.log(
        reasonKey === 'escalation'
          ? `⚠️ Эскалация (жалоба/сложный запрос) от ${chatId} — предложение через AI`
          : `👤 Запрос менеджера/созвона от ${chatId} — предложение через AI`
      );
      try {
        await offerSoftCallViaAi({
          msg,
          client,
          chatId,
          dialogLanguage,
          reasonKey,
          preview: messageText,
          messageText,
          userLine: messageText,
          sendMessageSafely,
          withChatTyping,
          askAI,
          getHistory,
          addToHistory,
          localizeUrlsInText,
        });
      } catch (aiError) {
        console.error('❌ Ошибка AI при запросе менеджера:', aiError);
        await sendMessageSafely(msg, getTranslation(dialogLanguage, 'error'), client);
      }
      return 'processed';
    }

    // Ссылки: открываем и читаем содержимое, затем обычный ответ ИИ (не soft-call).
    let effectiveMessageText = messageText;
    if (containsLink(messageText) && !commandHandlers[trimmedMessage]) {
      try {
        const { extractUrls, fetchLinkContext } = require('./chat-media');
        const urls = extractUrls(messageText);
        const notes = [];
        for (const url of urls) {
          // eslint-disable-next-line no-await-in-loop
          const summary = await fetchLinkContext(url);
          if (!summary) continue;
          notes.push(
            `[содержимое ссылки] ${summary.title || url}\n${String(summary.text || '').slice(0, 2200)}`
          );
        }
        if (notes.length) {
          effectiveMessageText = `${messageText}\n${notes.join('\n')}`.slice(0, 4000);
          console.log(`🔗 Прочитано ссылок: ${notes.length} для ${chatId}`);
        }
      } catch (linkErr) {
        console.warn('🔗 link enrich:', linkErr.message);
      }
    }

    if (commandHandlers[trimmedMessage]) {
      console.log(`⚡ Выполнение команды: ${trimmedMessage} (язык: ${dialogLanguage})`);
      const commandReply = await commandHandlers[trimmedMessage](msg, dialogLanguage, client);
      const commandLanguage = getStickyDialogLanguage(chatId) || dialogLanguage;
      addToHistory(chatId, 'user', messageText, { language: commandLanguage });
      if (commandReply) {
        addToHistory(chatId, 'assistant', commandReply, { language: commandLanguage });
      }
      console.log(`✅ Команда ${trimmedMessage} выполнена успешно`);
      return 'processed';
    } else {
      for (const t of prependUserTexts) {
        addToHistory(chatId, 'user', t, { language: dialogLanguage });
      }
      addToHistory(chatId, 'user', effectiveMessageText, { language: dialogLanguage });
      
      // Получаем ответ от AI
      console.log(`🤖 Запрос к AI для ${chatId} (язык диалога: ${dialogLanguage})`);
      try {
        const history = getHistory(chatId).slice();
        const preDialog = analyzeConversation(history, dialogLanguage, { chatId });
        const { userMessageHasPropertyLink } = require('./property-interest');
        const skipListingBridge =
          wantsPropertyPhotos(effectiveMessageText) ||
          userMessageHasPropertyLink(effectiveMessageText) ||
          preDialog.hasPropertyInterest ||
          preDialog.wantsPhotos;
        const willShowListings =
          !skipListingBridge &&
          (preDialog.stage === 'SHOW_LISTINGS' ||
            (preDialog.stage === 'REFINE' && Boolean(preDialog.readyForListings)));

        if (willShowListings) {
          const bridge = getSearchingListingsMessage(dialogLanguage);
          console.log(`💬 Промежуточное сообщение перед подборкой: ${chatId}`);
          await sendMessageSafely(msg, bridge, client);
          addToHistory(chatId, 'assistant', bridge);
        }

        let aiResponse = await withChatTyping(msg, () =>
          askAI(history, dialogLanguage, { chatId })
        );
        // Страховка: этап подборки не должен уходить клиенту без карточек/URL
        if (
          willShowListings &&
          !/housetenerife\.eu[^.\s]*\/property\//i.test(String(aiResponse || ''))
        ) {
          console.warn(
            `⚠️ Подборка без ссылок для ${chatId} — повторный запрос с явным требованием URL`
          );
          const forceHistory = [
            ...getHistory(chatId),
            {
              sender: 'user',
              text: 'дай ссылки на объекты прямо сейчас',
            },
          ];
          aiResponse = await withChatTyping(msg, () =>
            askAI(forceHistory, dialogLanguage, { chatId })
          );
        }
        const outgoing = localizeUrlsInText(aiResponse, dialogLanguage);

        // Отправляем ответ пользователю (история — только после успеха / постановки в очередь)
        console.log(`📤 Отправка ответа от AI на ${chatId}`);
        const sendResult = await sendMessageSafely(msg, outgoing, client);
        addToHistory(chatId, 'assistant', outgoing);
        if (sendResult?.queued) {
          console.log(`📬 Ответ AI для ${chatId} в очереди — доставим когда CDP оживёт`);
        } else {
          console.log(`✅ Ответ от AI отправлен успешно`);
        }

        const dialog = analyzeConversation(getHistory(chatId), dialogLanguage, { chatId });
        const replyHasListingLinks =
          /housetenerife\.eu[^.\s]*\/property\//i.test(String(outgoing || '')) ||
          /\bHZ\d{2,6}\b/i.test(String(outgoing || ''));
        if (
          replyHasListingLinks ||
          dialog.wantsPhotos ||
          wantsPropertyPhotos(messageText)
        ) {
          await maybeSendPropertyPhotos(msg, outgoing, dialogLanguage, {
            force: dialog.wantsPhotos || wantsPropertyPhotos(messageText),
            userText: messageText,
            chatId,
            historyMessages: getHistory(chatId),
            historyText: getHistory(chatId)
              .map((h) => h.text)
              .join('\n'),
          });
        }
        if (dialog.hasPropertyInterest) {
          const { getInterestedProperties } = require('./property-interest');
          const properties = getInterestedProperties(chatId, dialogLanguage);
          upsertPurchaseRequestFromDialog({
            chatId,
            dialog,
            properties,
            language: dialogLanguage,
            preview: messageText,
          });
          queuePropertyInterestReport(chatId, dialogLanguage, messageText, properties);
        }
        if (shouldTrackCallOfferAfterReply(dialog, outgoing)) {
          setPendingCallOffer(chatId, {
            reasonKey: dialog.hasPropertyInterest ? 'purchase' : 'handoff',
            preview: messageText,
            language: dialogLanguage,
          });
          console.log(`📞 Ожидание ответа на предложение созвона: ${chatId}`);
        }
      } catch (aiError) {
        console.error('❌ Ошибка при запросе к AI:', aiError);
        // CDP hang при отправке уже ставит сообщение в очередь — не шлём ещё и «error» в тот же CDP.
        if (isSendCdpFailure(aiError) || isChromiumSlow()) {
          console.warn(`⏳ Пропуск error-reply для ${chatId}: CDP медленный`);
          return 'processed';
        }
        const errorText = getTranslation(dialogLanguage, 'error');
        try {
          await sendMessageSafely(msg, errorText, client);
        } catch (sendErr) {
          console.error('❌ Не удалось отправить error-reply:', sendErr.message);
        }
      }
    }
    return 'processed';
  } catch (error) {
    console.error('❌ Ошибка обработки сообщения:', error);
    console.error('Детали ошибки:', error.message);
    console.error('Стек ошибки:', error.stack);
    
    // Не пытаемся отправлять ответ об ошибке, чтобы избежать зацикливания
    return 'retry';
  }
}

console.log('📝 Регистрация обработчиков входящих сообщений...');
client.on('message', (msg) => dispatchIncomingMessage(msg, 'message'));
client.on('message_create', (msg) => dispatchIncomingMessage(msg, 'message_create'));
console.log('✅ События message + message_create (дедуп по ID, очередь по чату)');

/** Реакция WhatsApp (тап по смайлику на сообщении) — дублируем тот же эмодзи. */
client.on('message_reaction', (reaction) => {
  enqueueForChat(`reaction:${reaction?.senderId || 'unknown'}`, () =>
    handleMessageReaction(reaction)
  ).catch((err) => console.warn('⚠️ message_reaction queue:', err.message));
});

async function handleMessageReaction(reaction) {
  try {
    if (!botReady || !reaction) return;
    const emoji = String(reaction.reaction || '').trim();
    if (!emoji) return; // сняли реакцию

    const myId = client.info?.wid?._serialized || '';
    const senderId = String(reaction.senderId || '');
    if (myId && senderId && (senderId === myId || senderId.startsWith(myId.split('@')[0]))) {
      return;
    }

    const parent = reaction.msgId || {};
    const chatId =
      parent.remote ||
      parent._serialized?.split('_').find((p) => /@(c\.us|g\.us|lid)$/.test(p)) ||
      senderId;
    if (!chatId) return;
    if (isAiDisabled(chatId)) return;

    await client.sendMessage(chatId, emoji, { sendSeen: false });
    addToHistory(chatId, 'user', emoji);
    addToHistory(chatId, 'assistant', emoji);
    console.log(`😊 Реакция WhatsApp — дублируем: ${emoji} → ${chatId}`);
  } catch (err) {
    console.warn('⚠️ handleMessageReaction:', err.message || err);
  }
}

// Обработка ошибок
client.on('error', (error) => {
  console.error('❌ Ошибка клиента:', error);
});

// Диагностика: ключевые события (без message_ack — их слишком много на каждое сообщение)
const debugEvents = [
  'loading_screen',
  'qr',
  'authenticated',
  'auth_failure',
  'ready',
  'disconnected',
  'change_state',
  'message',
  'message_create',
  'message_revoke_everyone',
  'message_revoke_me',
];
if (process.env.WA_DEBUG_ACK === '1') {
  debugEvents.push('message_ack');
}
debugEvents.forEach((eventName) => {
  client.on(eventName, (...args) => {
    if (eventName === 'message' || eventName === 'message_create') return;
    if (eventName === 'message_ack') {
      touchWhatsAppActivity();
    }
    const preview =
      args.length > 0
        ? typeof args[0] === 'object'
          ? JSON.stringify(args[0]).substring(0, 100)
          : args[0]
        : '';
    console.log(`🔔 [EVENT DEBUG] Событие "${eventName}" вызвано`, preview);
  });
});
// Ack без спама в лог — только метка «сессия живая»
client.on('message_ack', () => {
  touchWhatsAppActivity();
});

// ========== API ENDPOINTS ==========

function resolveWebchatLanguageFallback(chatId, text, pageHint) {
  // Только FALLBACK: если в сообщении ясный язык — он важнее телефона и страницы
  // (+34, но пишет по-русски → отвечаем по-русски).
  // Приоритет запасного: телефон клиента → язык страницы сайта.
  let phoneLang = null;
  try {
    const { extractPhoneFromText } = require('./webchat-lead-notify');
    const blobs = [
      text,
      ...getHistory(chatId)
        .filter((m) => m.sender === 'user')
        .map((m) => m.text)
        .reverse(),
    ];
    for (const blob of blobs) {
      const phone = extractPhoneFromText(blob);
      if (phone?.e164) {
        phoneLang = getLanguageFromPhone(phone.e164);
        if (phoneLang) break;
      }
    }
  } catch (e) {
    console.warn('webchat phone language:', e.message);
  }
  const page = String(pageHint || '')
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .slice(0, 2);
  const pageLang = page === 'be' ? 'ru' : page || null;
  return phoneLang || pageLang || null;
}

async function processWebMessage({ chatId, text, pageUrl, pageTitle, languageHint }) {
  if (isAiDisabled(chatId)) {
    const lang = resolveWebchatLanguageFallback(chatId, text, languageHint) || 'en';
    return { text: getTranslation(lang, 'error'), language: lang };
  }

  ensureHistoryHydrated(chatId);
  const languageFallback = resolveWebchatLanguageFallback(chatId, text, languageHint);
  const dialogLanguage = resolveDialogLanguage(chatId, text, languageFallback);
  const existing = getHistory(chatId);

  let pagePropertyUrl = '';
  try {
    const { bindWebchatPageProperty } = require('./property-interest');
    const bound = await bindWebchatPageProperty(chatId, {
      pageUrl,
      pageTitle,
      language: dialogLanguage,
    });
    pagePropertyUrl = bound.url || '';
    const alreadyHasPageContext = existing.some((m) =>
      /\[Website page property|I'm looking at this property:/i.test(String(m?.text || ''))
    );
    if (pagePropertyUrl && !alreadyHasPageContext) {
      addToHistory(chatId, 'user', bound.contextText || `I'm looking at this property: ${pagePropertyUrl}`, {
        language: dialogLanguage,
      });
      console.log(
        `🏠 Webchat page property: ${bound.item?.id || 'unknown'} | ${pagePropertyUrl}`
      );
    }
  } catch (e) {
    console.warn('webchat page property bind:', e.message);
    const { normalizeWebsitePropertyUrl } = require('./property-interest');
    const safePropertyUrl = normalizeWebsitePropertyUrl(pageUrl);
    if (safePropertyUrl && existing.length === 0) {
      const safeTitle = String(pageTitle || '').trim();
      const context = safeTitle
        ? `I'm looking at this property: [${safeTitle}] ${safePropertyUrl}`
        : `I'm looking at this property: ${safePropertyUrl}`;
      addToHistory(chatId, 'user', context, { language: dialogLanguage });
      pagePropertyUrl = safePropertyUrl;
    }
  }

  try {
    recordClientMessage({
      chatId,
      senderId: chatId,
      chatName: 'Website chat',
      messageText: String(text).slice(0, 500),
      language: dialogLanguage,
      languageLabel: getLanguageName(dialogLanguage),
      country: 'web',
      isGroup: false,
      kind: 'web',
    });
  } catch (e) {
    console.warn('webchat client store:', e.message);
  }

  addToHistory(chatId, 'user', text, { language: dialogLanguage });
  const history = getHistory(chatId).slice();

  const aiResponse = await askAI(history, dialogLanguage, {
    chatId,
    pagePropertyUrl,
    pagePropertyTitle: String(pageTitle || '').trim(),
  });
  const outgoing = localizeUrlsInText(aiResponse, dialogLanguage);
  addToHistory(chatId, 'assistant', outgoing);

  // Лид (телефон) — сразу; AI-выжимка — когда в диалоге уже есть смысл
  // (после ответа бота история полнее).
  try {
    maybeNotifyWebchatLead({
      chatId,
      text,
      pageUrl: pagePropertyUrl || pageUrl,
      pageTitle,
      language: dialogLanguage,
      history: getHistory(chatId).slice(),
    }).catch((e) => console.warn('webchat lead notify:', e.message));
  } catch (e) {
    console.warn('webchat lead notify:', e.message);
  }

  return { text: outgoing, language: dialogLanguage };
}

registerWebchatRoutes(app, { processWebMessage });

registerChecklistLeadRoutes(app, {
  sendWhatsApp: async (chatId, text) => {
    if (!botReady || !client) throw new Error('WhatsApp не готов');
    await client.sendMessage(chatId, text, { sendSeen: false });
  },
});

/**
 * GET /health — healthcheck Railway (синхронный, без Puppeteer)
 */
app.get('/health', (req, res) => {
  const memoryUsage = process.memoryUsage();
  const panel = getAdminPanelStatus();

  res.status(200).json({
    success: true,
    service: 'House Tenerife WhatsApp',
    adminUi: panel.adminUi,
    adminAssets: panel.adminAssets,
    ready: botReady,
    status: botReady ? 'ready' : 'initializing',
    port: BOT_PORT,
    uptime: Math.floor(process.uptime()),
    memory: {
      rss: Math.round(memoryUsage.rss / 1024 / 1024) + ' MB',
      heapUsed: Math.round(memoryUsage.heapUsed / 1024 / 1024) + ' MB',
      heapTotal: Math.round(memoryUsage.heapTotal / 1024 / 1024) + ' MB'
    },
    messages: {
      processedIds: processedMessageIds.size,
      mode: 'events+polling',
      pollingActive: Boolean(global.pollingInterval)
    },
    timestamp: new Date().toISOString()
  });
});

/**
 * GET /api/status - Проверка статуса бота
 */
app.get('/api/status', (req, res) => {
  res.json({
    success: true,
    ready: botReady,
    message: botReady 
      ? 'Бот готов к работе' 
      : 'Бот еще не готов. Дождитесь авторизации.'
  });
});

registerAdminRoutes(app, {
  get botReady() {
    return botReady;
  },
  get currentQr() {
    return currentQr;
  },
  get accountInfo() {
    return accountInfo;
  },
  get waWatchState() {
    return waWatchState;
  },
  client,
  getAdminSessionSnapshot,
  logoutWhatsAppSession,
  sendManagerMessage,
  syncMissedChatsFromWhatsApp,
  syncOneChatMissedFromWhatsApp,
  downloadChatImagesForDisplay,
  catchUpBotReply,
  listCatchUpInbox,
  ensureLidPhoneResolved,
  resolveMissingLidPhones,
});

// Веб-панель /admin — после API, чтобы /api не перехватывался
setupAdminPanel(app);

app.use((err, req, res, next) => {
  console.error('HTTP error:', req.method, req.path, err.message);
  if (!res.headersSent) {
    res.status(500).json({ success: false, message: 'Внутренняя ошибка сервера' });
  }
});

// Keep-alive механизм для предотвращения idle timeout на Railway
// Railway может перезапускать контейнеры, если нет активности
let keepAliveInterval = null;
function startKeepAlive() {
  // Отправляем периодические запросы к healthcheck endpoint
  // Это помогает Railway видеть, что сервис активен
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
  }
  
  keepAliveInterval = trackedSetInterval(async () => {
    try {
      // Делаем внутренний запрос к healthcheck endpoint
      const response = await axios.get(`http://localhost:${BOT_PORT}/health`, {
        timeout: 2000,
        validateStatus: () => true // Принимаем любой статус
      });
      // Логируем только при ошибках или раз в 10 минут
      if (response.status !== 200 && Math.random() < 0.1) {
        console.log(`💓 Keep-alive: статус ${response.status}`);
      }
    } catch (error) {
      // Игнорируем ошибки keep-alive (сервер может быть еще не готов)
      if (Math.random() < 0.01) { // Логируем только 1% ошибок
        console.log('💓 Keep-alive: ошибка (можно игнорировать)');
      }
    }
  }, 60000); // Каждую минуту
  
  console.log('💓 Keep-alive механизм запущен (каждую минуту)');
}

// Запускаем HTTP сервер СНАЧАЛА (чтобы Railway не убил процесс)
const server = app.listen(BOT_PORT, '0.0.0.0', async () => {
  const panel = getAdminPanelStatus();
  console.log(`🌐 HTTP сервер: 0.0.0.0:${BOT_PORT}`);
  if (process.env.RAILWAY_ENVIRONMENT) {
    console.log('🚂 Railway: не задавайте PORT в Variables — только ADMIN_CODE и AI_API_KEY');
  }
  console.log(
    `📡 Панель: GET / ${panel.adminUi ? '(OK)' : '(не собрана)'} | API /api/admin/* | health /health`
  );
  console.log(`✅ HTTP сервер готов, Railway может проверить healthcheck`);

  ensureFreshMortgageData().catch((e) =>
    console.warn('⚠️ Ипотечные ставки при старте:', e.message)
  );

  const telegramReady = await telegramNotify.startTelegram(app, getServiceStatus);
  if (telegramReady.ok) {
    const delivered = await telegramNotify.sendAlert(
      '🚀 <b>House Tenerife</b>: Telegram-алерты активны.\nСюда приходят выжимки диалогов, заявки, QR/сессия WhatsApp и ошибки — не каждое сообщение клиента.'
    );
    if (!delivered) {
      console.error('❌ Тестовый Telegram-алерт не доставлен — см. инструкции выше (/start → /whoami)');
    }
    telegramNotify.notifyBotStarted({
      port: BOT_PORT,
      railway: Boolean(process.env.RAILWAY_ENVIRONMENT)
    });
  }

  startWhatsAppSessionWatchdog();
  
  // Запускаем keep-alive механизм
  startKeepAlive();
  
  // Инициализация клиента после запуска HTTP сервера
  // Для Railway используем небольшую задержку, для локального - сразу
  const initDelay = process.env.PORT ? 1000 : 0; // Если есть PORT (Railway), добавляем задержку
  
  trackedSetTimeout(() => {
    console.log('🔄 Инициализация WhatsApp бота...');
    console.log('⏳ Это может занять некоторое время...');
    console.log('💡 HTTP сервер уже работает, Railway не завершит процесс');
    
    clearChromiumProfileLocks();
    client.initialize().catch(async error => {
      console.error('❌ Ошибка инициализации клиента:', error);
      if (/profile appears to be in use|SingletonLock|ProcessSingleton/i.test(String(error?.message || error))) {
        const n = clearChromiumProfileLocks();
        console.warn(`🔁 Повторный запуск WhatsApp после очистки lock-файлов (${n})`);
        try {
          await client.initialize();
          return;
        } catch (retryErr) {
          console.error('❌ Повторная инициализация не удалась:', retryErr);
        }
      }
      console.error('⚠️ HTTP сервер продолжает работать, но WhatsApp бот недоступен');
      console.error('💡 Проверьте логи выше для деталей ошибки');
      console.error('💡 Если это ошибка авторизации - отсканируйте QR-код через веб-интерфейс');
      // Не завершаем процесс, чтобы HTTP сервер продолжал работать
      // Railway сможет проверить healthcheck и увидит, что сервер работает
    });
  }, initDelay);
});

// Обработка ошибок сервера
server.on('error', (error) => {
  console.error('❌ Ошибка HTTP сервера:', error);
});

// Убеждаемся, что сервер слушает
server.on('listening', () => {
  const addr = server.address();
  console.log(`✅ Сервер успешно слушает на ${addr.address}:${addr.port}`);
});

// Функция graceful shutdown
let isShuttingDown = false;
async function gracefulShutdown(signal) {
  if (isShuttingDown) {
    console.log('⚠️ Завершение уже выполняется, принудительный выход...');
    process.exit(1);
    return;
  }
  
  isShuttingDown = true;
  console.log(`\n👋 Получен сигнал ${signal}, начинаем graceful shutdown...`);
  
  try {
    // Останавливаем все интервалы
    console.log('🛑 Остановка всех интервалов...');
    activeIntervals.forEach(id => {
      clearInterval(id);
    });
    activeIntervals.clear();
    
    // Очищаем все таймеры
    console.log('🛑 Очистка всех таймеров...');
    activeTimeouts.forEach(id => {
      clearTimeout(id);
    });
    activeTimeouts.clear();
    
    if (global.messageMaintenanceInterval) {
      clearInterval(global.messageMaintenanceInterval);
      global.messageMaintenanceInterval = null;
    }

    if (global.pollingInterval) {
      clearInterval(global.pollingInterval);
      global.pollingInterval = null;
      console.log('✅ Polling остановлен');
    }
    
    // Очищаем logout timeout
    if (logoutTimeout) {
      clearTimeout(logoutTimeout);
      logoutTimeout = null;
      console.log('✅ Logout timeout очищен');
    }
    
    // Останавливаем keep-alive
    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = null;
      console.log('✅ Keep-alive остановлен');
    }
    
    // Закрываем HTTP сервер
    console.log('🛑 Закрытие HTTP сервера...');
    await new Promise((resolve) => {
      server.close(() => {
        console.log('✅ HTTP сервер закрыт');
        resolve();
      });
      
      // Таймаут на закрытие сервера (10 секунд)
      setTimeout(() => {
        console.log('⚠️ Таймаут закрытия сервера, продолжаем...');
        resolve();
      }, 10000);
    });
    
    // Закрываем WhatsApp клиент
    console.log('🛑 Закрытие WhatsApp клиента...');
    try {
      await Promise.race([
        client.destroy(),
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Timeout')), 15000)
        )
      ]);
      console.log('✅ WhatsApp клиент закрыт');
    } catch (destroyError) {
      console.warn('⚠️ Ошибка при закрытии клиента (можно игнорировать):', destroyError.message);
    }
    
    console.log('✅ Graceful shutdown завершен');
    process.exit(0);
  } catch (error) {
    console.error('❌ Ошибка при graceful shutdown:', error);
    process.exit(1);
  }
}

// Обработка завершения процесса
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Обработка необработанных ошибок
process.on('uncaughtException', (error) => {
  console.error('❌ Необработанное исключение:', error);
  gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  if (isPuppeteerProtocolTimeout(reason)) {
    console.warn(
      `⏳ CDP protocol timeout (unhandledRejection): ${String(reason?.message || reason).slice(0, 160)} — процесс не роняем`
    );
    try {
      noteCdpHang(120000, { hard: false });
      armCdpCooldown(60000, 'unhandled-protocol');
      // Не reconnect из soft-abandoned evaluate: это и убивало сессию во время ответа.
    } catch (e) {
      console.warn('⚠️ handler unhandledRejection CDP:', e.message);
    }
    return;
  }
  console.error('❌ Необработанный rejection:', reason);
});

/**
 * MEDBOT bot assembly: startup, handler registration and the polling loop.
 *
 * Registration order is deliberate and mirrors the Python `main()`: the
 * isolated subsystems register their callback namespaces first, the general
 * router last. A module's callbacks therefore always win over the fallback.
 */

import * as db from '../db/index.js';
import * as archive from '../archive.js';
import * as newsDelivery from '../newsDelivery.js';
import * as ai from '../ai/index.js';
import * as messages from '../ui/messages.js';
import * as contributions from '../ui/contributions.js';
import * as library from '../ui/library.js';
import * as assistant from '../ui/assistant.js';
import * as topics from '../ui/topics.js';
import * as news from '../ui/news.js';
import * as visibility from '../visibility.js';
import * as adminManagement from '../ui/adminManagement.js';
import * as adminSettings from '../ui/adminSettings.js';
import * as adminFolders from '../ui/adminFolders.js';
import * as homeUi from '../ui/home.js';
import * as workflowModule from '../workflow.js';
import * as backup from './adminBackup.js';
import * as secrets from './adminSecrets.js';
import { buildFullBotBundle } from '../backup/fullBundle.js';
import { loadRuntimeSecrets } from '../security/secretVault.js';
import { restoreRemoteSnapshotIfEmpty } from '../db/backup.js';
import { AI_DAILY_LIMIT } from '../constants.js';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { btn, keyboard } from './ui.js';
import { TelegramTransport } from './client.js';
import {
  registerCommand,
  registerRoute,
  registerTextHandler,
  resetRouter,
  setCatchAll,
  setMediaHandler,
} from './router.js';
import { pollUpdates } from './adapter.js';
import {
  handleDualUploadCallback,
  handleDualUploadNewFolderText,
  hasActiveDualUploadTextPrompt,
  saveUploadSession,
  startInteractiveUploadWizard,
} from '../storage/dualUploadInteractive.js';
import {
  COLLEGE_SETUP_PREFIXES,
  PLATFORM_OWNER_PREFIXES,
  buildCollegeSetupMenu,
  buildPlatformOwnerHub,
  handleCollegeSetupCallback,
  handleCollegeSetupText,
  handlePlatformOwnerCallback,
  handlePlatformOwnerText,
  verifyUserPlatformMembership,
} from '../platform/index.js';
import {
  buildChannelsConfigScreen,
  buildContentManagerHome,
  handleContentManagerCallback,
  isStrictPlatformOwner,
  registerAuthorizedInputSource,
} from '../contentManager/index.js';

function getSqliteD1Adapter() {
  return {
    prepare(sql) {
      const normalizedSql = String(sql).replace(/\?(\d+)/g, '?');
      const runWithParams = (params = []) => {
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        return {
          async raw() {
            const conn = db.getConnection();
            const stmt = conn.prepare(normalizedSql);
            if (typeof stmt.setReturnArrays === 'function') {
              stmt.setReturnArrays(true);
              return stmt.all(...cleanParams);
            }
            return stmt.all(...cleanParams).map((row) => Object.values(row));
          },
          async all() {
            const conn = db.getConnection();
            const stmt = conn.prepare(normalizedSql);
            return { results: stmt.all(...cleanParams) };
          },
          async first() {
            const conn = db.getConnection();
            const stmt = conn.prepare(normalizedSql);
            return stmt.get(...cleanParams) ?? null;
          },
          async run() {
            const conn = db.getConnection();
            const stmt = conn.prepare(normalizedSql);
            const res = stmt.run(...cleanParams);
            return {
              success: true,
              meta: {
                changes: Number(res?.changes ?? 0),
                last_row_id: Number(res?.lastInsertRowid ?? 0),
              },
            };
          },
        };
      };
      return {
        bind(...params) {
          return runWithParams(params);
        },
        ...runWithParams([]),
      };
    },
  };
}

/**
 * Register every callback route, text handler and command.
 *
 * Idempotent via `resetRouter()`, so tests can re-register deterministically.
 */
export function registerHandlers() {
  resetRouter();

  // ---- Isolated subsystems (their callbacks must win) -------------
  for (const prefix of news.NEWS_CALLBACKS) {
    registerRoute({ name: `news:${prefix}`, prefixes: [prefix], handler: news.newsCallbackHandler });
  }
  registerRoute({
    name: 'adminManagement',
    prefixes: adminManagement.ADMIN_MGMT_PREFIXES,
    handler: adminManagement.adminManagementCallbackHandler,
  });
  registerRoute({
    name: 'adminSettings',
    prefixes: adminSettings.ADMIN_SETTINGS_PREFIXES,
    handler: adminSettings.adminSettingsCallbackHandler,
  });
  registerRoute({
    name: 'visibility',
    prefixes: visibility.VISIBILITY_PREFIXES,
    handler: visibility.visibilityCallbackHandler,
  });
  registerRoute({
    name: 'messages',
    prefixes: messages.MESSAGE_PREFIXES,
    handler: messages.messagesCallbackHandler,
  });
  registerRoute({
    name: 'contributions',
    prefixes: contributions.CONTRIBUTION_PREFIXES,
    handler: contributions.contributionsCallbackHandler,
  });
  registerRoute({
    name: 'topics',
    prefixes: topics.TOPIC_PREFIXES,
    handler: topics.topicsCallbackHandler,
  });
  registerRoute({
    name: 'assistant',
    prefixes: assistant.ASSISTANT_PREFIXES,
    handler: assistant.assistantCallbackHandler,
  });
  registerRoute({
    name: 'adminFolders',
    prefixes: adminFolders.ADMIN_FOLDER_PREFIXES,
    handler: adminFolders.adminFoldersCallbackHandler,
  });
  registerRoute({
    name: 'library',
    prefixes: library.LIBRARY_PREFIXES,
    handler: library.libraryCallbackHandler,
  });

  // ---- General router (always last) -------------------------------
  registerRoute({ name: 'admin', prefixes: ['admin'], handler: showAdminRoute });
  registerRoute({ name: 'home', prefixes: ['home'], handler: showHomeRoute });
  registerRoute({ name: 'language', prefixes: ['language', 'lang_set:'], handler: languageRoute });
  registerRoute({ name: 'account', prefixes: ['account'], handler: accountRoute });
  registerRoute({ name: 'about', prefixes: ['about'], handler: aboutRoute });
  registerRoute({ name: 'backup', prefixes: ['backup_menu', 'backup_chat', 'backup_channel'], handler: backupRoute });
  registerRoute({ name: 'dualUpload', prefixes: ['du_'], handler: dualUploadCallbackRoute });
  registerRoute({ name: 'contentManager', prefixes: ['cm_'], handler: contentManagerCallbackRoute });
  registerRoute({ name: 'collegeSetup', prefixes: COLLEGE_SETUP_PREFIXES, handler: collegeSetupCallbackRoute });
  registerRoute({ name: 'platformOwner', prefixes: PLATFORM_OWNER_PREFIXES, handler: platformOwnerCallbackRoute });
  registerRoute({ name: 'platformMembership', prefixes: ['verify_platform_sub'], handler: platformMembershipCallbackRoute });
  registerRoute({ name: 'secrets', prefixes: secrets.ADMIN_SECRET_PREFIXES, handler: secrets.handleSecretCallback });
  registerRoute({ name: 'bundle', prefixes: ['bundle_confirm'], handler: bundleRoute });
  registerRoute({ name: 'noop', prefixes: ['noop'], handler: noopRoute });

  setCatchAll(async (ctx) => {
    await ctx.answer();
    await ctx.editMessageText('⚠️ هذا الزر لم يعد صالحاً. استخدم 🏠 الرئيسية.', {
      reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
    });
  });

  // ---- Text handlers (workflow state consumers) -------------------
  // Order matters: the most specific armed workflow first, so a typed title is
  // never consumed by a broader flow.
  registerTextHandler('platformOwnerWizard', handlePlatformOwnerWizardText);
  registerTextHandler('collegeSetupWizard', handleCollegeSetupWizardText);
  registerTextHandler('contentManagerInput', handleContentManagerInputText);
  registerTextHandler('dualUploadWizard', handleDualUploadWizardText);
  registerTextHandler('news', news.handleNewsText);
  registerTextHandler('adminUploadCustomTitle', adminFolders.handleUploadCustomTitleText);
  registerTextHandler('adminFileRename', adminFolders.handleFileRenameText);
  registerTextHandler('adminFolderCreate', adminFolders.handleFolderCreateText);
  registerTextHandler('adminFolderRename', adminFolders.handleFolderRenameText);
  registerTextHandler('contributionTitle', contributions.handleContributionText);
  registerTextHandler('contributionResubmit', contributions.handleResubmitText);
  registerTextHandler('reviewNote', contributions.handleReviewNoteText);
  registerTextHandler('adminReply', messages.handleReplyText);
  registerTextHandler('contact', messages.handleMessageText);
  registerTextHandler('adminAdd', adminManagement.handleAddAdminText);
  registerTextHandler('settings', adminSettings.handleSettingText);
  registerTextHandler('secrets', secrets.handleSecretText);
  registerTextHandler('topicsCreate', topics.handleTopicsText);
  registerTextHandler('notifications', adminSettings.handleNotificationText);
  registerTextHandler('assistant', assistant.handleAssistantText);
  registerTextHandler('librarySearch', handleLibrarySearch);

  // ---- Media handler (uploads) ------------------------------------
  setMediaHandler(async (ctx) => {
    if (ctx.message?.is_automatic_forward) return;
    if (ctx.message?.chat?.type && ctx.message.chat.type !== 'private') return;
    if (ctx.userData?.restore_waiting && ctx.message?.document?.file_id) {
      if (backup.isOwnerForCommand(ctx.from.id)) {
        await backup.restoreFromUploadedFile(ctx, ctx.message.document.file_id);
      }
      delete ctx.userData.restore_waiting;
      return;
    }
    if (await adminFolders.handleUploadMedia(ctx)) return;
    if (await contributions.handleContributionMedia(ctx)) return;
    if (await contributions.handleResubmitMedia(ctx)) return;

    // Owner/Admins only: direct-forward or direct-send file upload to Bot & Archive Channel
    let isAdminCaller = false;
    try {
      isAdminCaller = db.isUserAdmin(ctx.from.id);
    } catch {
      isAdminCaller = false;
    }

    if (isAdminCaller) {
      const d1Adapter = getSqliteD1Adapter();
      const wiz = await startInteractiveUploadWizard({
        bot: ctx.bot,
        message: ctx.message,
        channelTarget: archive.channelForSend(),
        db: d1Adapter,
        env: process.env,
      });
      if (wiz.ok) {
        const sent = await ctx.reply(wiz.summaryText, {
          parse_mode: 'HTML',
          reply_markup: wiz.replyMarkup,
        });
        if (sent?.message_id && wiz.session) {
          wiz.session.statusMessageId = sent.message_id;
          await saveUploadSession(d1Adapter, wiz.session);
        }
        return;
      }
    }

    await ctx.reply('ℹ️ لا توجد عملية رفع جارية. ابدأ من 📤 مساهمات الطلاب.');
  });

  // ---- Commands ---------------------------------------------------
  registerCommand('start', startCommand);
  registerCommand('help', helpCommand);
  registerCommand('quota', quotaCommand);
  registerCommand('whoami', whoamiCommand);
  registerCommand('search', searchCommand);
  registerCommand('ask', askCommand);
  registerCommand('contact', messages.contactCommand);
  registerCommand('backup', backupCommand);
  registerCommand('restore', restoreCommand);
  registerCommand('secrets', secretsCommand);
  registerCommand('bundle', bundleCommand);
  registerCommand('platform', platformCommand);
  registerCommand('setup', setupCommand);
  registerCommand('content_ai', contentAiCommand);
  registerCommand('cancel', cancelCommand);
  registerCommand('text', unhandledText);
}

// ---------------------------------------------------------------------------
// General routes
// ---------------------------------------------------------------------------

async function showHomeRoute(ctx) {
  await ctx.answer();
  await homeUi.showHome(ctx);
}

async function showAdminRoute(ctx) {
  await ctx.answer();
  await adminFolders.showAdminPanel(ctx);
}

async function languageRoute(ctx) {
  await ctx.answer();
  const data = ctx.data ?? '';
  if (data.startsWith('lang_set:')) {
    await homeUi.setLanguage(ctx, data.split(':')[1]);
    return;
  }
  await homeUi.showLanguage(ctx);
}

async function accountRoute(ctx) {
  await ctx.answer();
  await homeUi.showAccount(ctx);
}

async function backupRoute(ctx) {
  await ctx.answer();
  const data = ctx.data ?? '';
  if (data === 'backup_menu') return backup.showBackupMenu(ctx);
  if (data === 'backup_chat') return backup.sendDatabaseBackup(ctx, { toChannel: false });
  if (data === 'backup_channel') return backup.sendDatabaseBackup(ctx, { toChannel: true });
}

async function dualUploadCallbackRoute(ctx) {
  let isAdminCaller = false;
  try {
    isAdminCaller = db.isUserAdmin(ctx.from.id);
  } catch {
    isAdminCaller = false;
  }
  if (!isAdminCaller) {
    await ctx.answer();
    await ctx.editMessageText('🔒 هذه الأداة مخصصة للمالك والمشرفين المعتمدين فقط.', {
      reply_markup: homeUi.homeKeyboard(),
    });
    return;
  }
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  await handleDualUploadCallback(wrappedCtx, ctx.data, ctx.bot, process.env);
}

async function handleDualUploadWizardText(ctx) {
  if (ctx.kind !== 'message') return false;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return false;
  let isAdminCaller = false;
  try {
    isAdminCaller = db.isUserAdmin(ctx.from.id);
  } catch {
    isAdminCaller = false;
  }
  if (!isAdminCaller) return false;
  const d1Adapter = getSqliteD1Adapter();
  const chatId = ctx.chatId ?? ctx.from?.id;
  if (!(await hasActiveDualUploadTextPrompt(d1Adapter, chatId, ctx.userData))) {
    return false;
  }
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId,
  });
  await handleDualUploadNewFolderText(wrappedCtx, text, ctx.bot, process.env);
  return true;
}

async function contentManagerCallbackRoute(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  await handleContentManagerCallback(wrappedCtx, ctx.bot, process.env);
}

async function collegeSetupCallbackRoute(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  await handleCollegeSetupCallback(wrappedCtx, ctx.bot, process.env);
}

async function platformOwnerCallbackRoute(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  await handlePlatformOwnerCallback(wrappedCtx, ctx.bot, process.env);
}

async function platformMembershipCallbackRoute(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const check = await verifyUserPlatformMembership({
    platformDb: d1Adapter,
    userId: ctx.from?.id,
    env: process.env,
    collegeBot: ctx.bot,
    forceRefresh: true,
  });
  await ctx.answer();
  if (!check.allowed) {
    await ctx.editMessageText(
      `⚠️ <b>لم يتم العثور على اشتراكك في القناة المركزية بعد!</b>\nيرجى الانضمام للقناة أولاً ثم الضغط على زر التحقق مرة أخرى.\n\n${check.text}`,
      { reply_markup: check.reply_markup, parse_mode: 'HTML' },
    );
    return;
  }
  await homeUi.showHome(ctx);
}

async function handlePlatformOwnerWizardText(ctx) {
  if (ctx.kind !== 'message') return false;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return false;
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  return handlePlatformOwnerText(wrappedCtx, ctx.bot, process.env);
}

async function handleCollegeSetupWizardText(ctx) {
  if (ctx.kind !== 'message') return false;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return false;
  const d1Adapter = getSqliteD1Adapter();
  const wrappedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    db: d1Adapter,
    chatId: ctx.chatId ?? ctx.from?.id,
  });
  return handleCollegeSetupText(wrappedCtx, ctx.bot, process.env);
}

async function platformCommand(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const hub = await buildPlatformOwnerHub(d1Adapter, ctx.from, process.env);
  await ctx.reply(hub.text, { reply_markup: hub.reply_markup, parse_mode: 'HTML' });
}

async function handleContentManagerInputText(ctx) {
  if (ctx.kind !== 'message' || !ctx.userData?.cm_waiting_input_channel) return false;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return false;
  const d1Adapter = getSqliteD1Adapter();
  if (!(await isStrictPlatformOwner(d1Adapter, ctx.from?.id, process.env))) return false;
  ctx.userData.cm_waiting_input_channel = false;
  const fwdChat =
    ctx.message?.forward_from_chat || ctx.message?.forward_origin?.chat || ctx.message?.sender_chat;
  const targetId = fwdChat?.id
    ? String(fwdChat.id)
    : fwdChat?.username
      ? `@${fwdChat.username}`
      : text;
  const res = await registerAuthorizedInputSource(d1Adapter, process.env, {
    ownerId: ctx.from.id,
    chatId: targetId,
    chatTitle: fwdChat?.title || null,
    chatType: fwdChat?.type || 'channel',
  });
  const menu = await buildChannelsConfigScreen(d1Adapter, ctx.from, process.env);
  await ctx.reply(`${res.text}\n\n${menu.text}`, {
    reply_markup: menu.reply_markup,
    parse_mode: 'HTML',
  });
  return true;
}

async function setupCommand(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const setupMenu = await buildCollegeSetupMenu(d1Adapter, d1Adapter, ctx.from, process.env);
  await ctx.reply(setupMenu.text, { reply_markup: setupMenu.reply_markup, parse_mode: 'HTML' });
}

async function contentAiCommand(ctx) {
  const d1Adapter = getSqliteD1Adapter();
  const screen = await buildContentManagerHome(d1Adapter, ctx.from, process.env);
  await ctx.reply(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
}

async function bundleRoute(ctx) {
  await ctx.answer();
  if (!db.isOwner(ctx.from.id)) return ctx.editMessageText('🔒 ملف البوت الكامل متاح للمالك فقط.');
  return bundleCommand(ctx);
}

async function aboutRoute(ctx) {
  await ctx.answer();
  await homeUi.showAbout(ctx);
}

async function noopRoute(ctx) {
  await ctx.answer();
}

/** A bare search query typed outside the assistant flow. */
async function handleLibrarySearch(ctx) {
  if (ctx.kind !== 'message') return false;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return false;

  // Only treat it as a search when the user armed the library search explicitly.
  if (!ctx.userData?.library_search) return false;

  ctx.userData.library_search = false;
  await library.runSearch(ctx, text);
  return true;
}

/**
 * Arm the standalone platform-search workflow.
 *
 * Both `/search` and the library screen's "🔎 بحث في الموارد" button set this
 * marker, which is what `handleLibrarySearch` consumes. Python keeps the same
 * `search_mode` flag for both entry points.
 */
function workflowArmSearch(ctx) {
  ctx.userData.library_search = true;
}

/**
 * Notify a caller that a feature is hidden, unless they are an admin.
 *
 * Commands reply with a fresh message (there is no message to edit), unlike the
 * callback handlers which edit in place. Returns true when the notice was sent
 * and the caller should stop.
 */
async function featureHiddenNotice(ctx, feature) {
  try {
    if (db.isUserAdmin(ctx.from.id)) return false;
    if (!db.isFeatureHidden(feature)) return false;
  } catch {
    return false;
  }

  await ctx.reply('🛠 هذا القسم غير متاح مؤقتاً للصيانة أو التحديث.', {
    reply_markup: homeUi.homeKeyboard(),
  });
  return true;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * The configured owner/admin Telegram id, or 0 when unset.
 *
 * Identity must come from explicit configuration: a missing/blank/zero
 * ADMIN_ID returns 0 and never promotes anyone, least of all the first user
 * who happens to send /start.
 */
function configuredAdminId() {
  const parsed = Number.parseInt(String(process.env.ADMIN_ID ?? '').trim(), 10);
  return Number.isNaN(parsed) || parsed <= 0 ? 0 : parsed;
}

/**
 * Honest note about when the daily allowance refills.
 *
 * The counter rolls over at midnight, so the wait is until the next local day
 * begins. No number about the limit itself is ever shown.
 */
function quotaResetText() {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setHours(24, 0, 0, 0);

  const totalMinutes = Math.max(1, Math.floor((tomorrow - now) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  let wait;
  if (hours && minutes) wait = `خلال ${hours} ساعة و${minutes} دقيقة`;
  else if (hours) wait = `خلال ${hours} ساعة`;
  else wait = `خلال ${minutes} دقيقة`;

  return (
    '⏳ <b>توقف مؤقت لا خطأ عندك.</b>\n' +
    'وصلت إلى الحد اليومي لاستخدام المساعد. ' +
    `سيتجدد العداد تلقائياً ${wait} (منتصف الليل بتوقيت الخادم)، ` +
    'ثم يمكنك المتابعة كالمعتاد.'
  );
}

async function startCommand(ctx) {
  db.registerUser(ctx.from.id, ctx.from.username, ctx.from.full_name ?? ctx.from.first_name);

  // Register the configured owner idempotently (a no-op without ADMIN_ID).
  const adminId = process.env.ADMIN_ID;
  if (adminId) {
    try {
      db.ensureConfiguredAdmin(Number.parseInt(adminId, 10), null);
    } catch {
      // Owner bootstrap is best-effort.
    }
  }

  // Register the configured admin ids (ADMIN_IDS="1,2,3").
  const adminIds = process.env.ADMIN_IDS;
  if (adminIds) {
    for (const part of adminIds.split(',')) {
      const parsed = Number.parseInt(part.trim(), 10);
      if (!Number.isNaN(parsed) && parsed > 0 && !db.isOwner(parsed)) {
        try {
          db.addSubAdmin(parsed, null);
        } catch {
          // Best-effort.
        }
      }
    }
  }

  await homeUi.showHome(ctx);
}

async function helpCommand(ctx) {
  const settings = homeUi.platformSettings();
  await ctx.reply(String(settings.help_text ?? '').trim() || 'استخدم الأزرار للتنقل.', {
    reply_markup: homeUi.buildMenu(ctx.from.id),
  });
}

/**
 * Report whether the caller can use the assistant right now.
 *
 * The figure shown is the shared AI_DAILY_LIMIT, and the same limiter runs
 * before generation, so the two can never disagree.
 */
async function quotaCommand(ctx) {
  db.registerUser(ctx.from.id, ctx.from.username, ctx.from.full_name ?? ctx.from.first_name);

  let remaining = 0;
  try {
    remaining = db.getRemainingQuota(ctx.from.id, AI_DAILY_LIMIT);
  } catch {
    remaining = 0;
  }

  const message = remaining > 0 ? '✅ يمكنك استخدام المساعد الآن.' : quotaResetText();
  await ctx.reply(message, { reply_markup: homeUi.buildMenu(ctx.from.id) });
}

/** The caller's Telegram id and current MEDBOT authorization status. */
async function whoamiCommand(ctx) {
  db.registerUser(ctx.from.id, ctx.from.username, ctx.from.full_name ?? ctx.from.first_name);

  let isAdmin = false;
  try {
    isAdmin = db.isUserAdmin(ctx.from.id);
  } catch {
    isAdmin = false;
  }

  const configured = configuredAdminId();
  let status;
  if (configured === 0) {
    status = 'ADMIN_ID غير مُهيّأ في البيئة.\nلن يُرقّى أي مستخدم تلقائياً، حتى أول مستخدم.';
  } else if (configured === ctx.from.id) {
    status = `أنت المالك المُهيّأ (ADMIN_ID=${configured}).`;
  } else {
    status = `ADMIN_ID مُهيّأ لمُعرّف آخر (${configured}).`;
  }

  await ctx.reply(
    `🆔 <b>مُعرّف Telegram الخاص بك:</b> <code>${ctx.from.id}</code>\n\n` +
      `🔐 صلاحية مشرف في MEDBOT: ${isAdmin ? 'نعم' : 'لا'}\n\n${status}`,
    { reply_markup: homeUi.buildMenu(ctx.from.id) },
  );
}

/**
 * Arm the standalone platform-search workflow (the `/search` command).
 *
 * Sets the library-search marker that the text chain consumes; without it the
 * prompt would be shown but the next message would go unanswered.
 */
async function searchCommand(ctx) {
  if (await featureHiddenNotice(ctx, 'assistant')) return;

  workflowArmSearch(ctx);
  await ctx.reply(
    '🔎 <b>MEDBOT Search</b>\n\n' +
      'اكتب اسم الكتاب أو المحاضرة أو الملف الذي تريد البحث عنه.\n\n' +
      'سيتم البحث فقط داخل الموارد المسجلة في MEDBOT.',
    { reply_markup: keyboard([[btn('❌ إلغاء البحث', 'home')]]) },
  );
}

/**
 * `/ask <question>` — explicit AI-chat entry point.
 *
 * With a question attached it is answered immediately in chat mode; without
 * one it opens the assistant menu, exactly like Python's handler. The typed
 * message is dispatched through the same text chain a manual message uses, so
 * `/ask` cannot diverge from the normal assistant path.
 */
async function askCommand(ctx) {
  db.registerUser(ctx.from.id, ctx.from.username, ctx.from.full_name ?? ctx.from.first_name);

  const query = String(ctx.text ?? '').replace(/^\/ask\b/i, '').trim();

  if (!query) {
    await ctx.reply(
      '🤖 <b>المساعد الذكي</b>\n\nاكتب سؤالك بعد الأمر مباشرة، مثل:\n<code>/ask ما هو CBC؟</code>',
      { reply_markup: keyboard([[btn('🤖 افتح المساعد', 'assistant')], [btn('🏠 الرئيسية', 'home')]]) },
    );
    return;
  }

  ctx.text = query;
  workflowModule.begin(ctx, assistant.ASSISTANT_WORKFLOW);
  ctx.userData.ai_mode = 'chat';
  await assistant.handleAssistantText(ctx);
}

async function secretsCommand(ctx) { await secrets.showSecrets(ctx); }

async function bundleCommand(ctx) {
  if (!db.isOwner(ctx.from.id)) { await ctx.reply('🔒 ملف البوت الكامل متاح للمالك فقط.'); return; }
  await ctx.reply('📦 جاري تجهيز ملف البوت الكامل… قد يستغرق ذلك حسب حجم المشروع.');
  let bundle = null;
  try {
    bundle=await buildFullBotBundle();
    if (bundle.size > 49 * 1024 * 1024) throw new Error(`bundle_too_large_for_telegram:${bundle.size}`);
    const bytes=await readFile(bundle.path);
    await ctx.bot.sendDocumentBytes(ctx.from.id,bytes,{filename:'MEDBOT-FULL.tar.gz',caption:`📦 <b>MEDBOT Full Deploy Bundle</b>\nالحجم: ${(bundle.size/1024/1024).toFixed(2)} MB\nيشمل الكود + قاعدة البيانات + الإعدادات + مخزن الأسرار المشفّر.`,parse_mode:'HTML'});
  } catch(error) {
    await ctx.reply(`❌ تعذر إنشاء الملف الكامل: ${error.message}\n\nإذا تجاوز 50MB سنحتاج مسار R2/تنزيل مباشر بدلاً من Telegram.`);
  } finally {
    if (bundle?.path) await rm(path.dirname(bundle.path), { recursive:true, force:true }).catch(()=>{});
  }
}

async function backupCommand(ctx) {
  await backup.sendDatabaseBackup(ctx);
}

async function restoreCommand(ctx) {
  if (!backup.isOwnerForCommand(ctx.from.id)) {
    await ctx.reply('🔒 استعادة البيانات متاحة للمالك فقط.');
    return;
  }
  ctx.userData.restore_waiting = true;
  await ctx.reply('♻️ أرسل الآن ملف MEDBOT Data Backup بصيغة JSON.\n\nلن يتم تعديل البيانات حتى يتم التحقق من الملف بالكامل.\n\nلإلغاء العملية أرسل /cancel.');
}

async function cancelCommand(ctx) {
  // Clear every armed workflow so no stale state consumes the next message.
  workflowModule.clearAll(ctx);
  await ctx.reply('❌ تم إلغاء العملية الجارية.', { reply_markup: homeUi.homeKeyboard() });
}

/** A message nothing consumed: never dead-end the student. */
async function unhandledText(ctx) {
  if (ctx.kind !== 'message') return;
  const text = String(ctx.text ?? '').trim();
  if (!text || text.startsWith('/')) return;

  await ctx.reply(
    '🤔 لم أفهم طلبك من هذه الرسالة.\n\n' +
      'استخدم الأزرار للتنقل، أو ابدأ من 🤖 المساعد لسؤال علمي أو للبحث في موارد المنصة.',
    { reply_markup: homeUi.buildMenu(ctx.from.id) },
  );
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

/**
 * Initialise the database, run migrations, register handlers and warm caches.
 *
 * Returns `{bot, ready}`; the caller decides whether to start polling (the tests
 * assemble everything without a token and never poll).
 */
export async function createBot({ token = null, transport = null } = {}) {
  db.setDbPath();
  db.initDb();

  // If the deployment recreated an empty filesystem, recover the latest durable
  // snapshot before handlers start serving users. Existing non-empty databases
  // are never overwritten.
  try {
    const result = await restoreRemoteSnapshotIfEmpty({
      url: process.env.MEDBOT_BACKUP_URL,
      token: process.env.MEDBOT_BACKUP_TOKEN,
    });
    if (result.restored) console.log(`MEDBOT restored durable state from ${result.exported_at ?? 'remote backup'}`);
  } catch (error) {
    console.error('MEDBOT durable restore skipped:', error.message);
  }

  // Hydrate only after durable restore: the restored SQLite snapshot may itself
  // contain the encrypted vault. This also ensures managed AI/backup secrets are
  // available before handlers and provider warm-up run.
  try {
    loadRuntimeSecrets();
  } catch (error) {
    console.error('MEDBOT secret vault hydration skipped:', error.message);
  }

  registerHandlers();

  // One non-secret line so a deploy can be diagnosed from the log: where the
  // SQLite file actually lives (an ephemeral path explains lost settings) and
  // whether the archive is wired up. No token, id or value is ever printed.
  try {
    console.log(
      `MEDBOT db: ${db.currentDbPath()} | archive: ${
        archive.isConfigured() ? 'configured' : 'not configured'
      }`,
    );
  } catch {
    // Diagnostics must never block startup.
  }

  const bot = transport ?? (token ? new TelegramTransport(token) : null);

  // Warm the AI pool once so the first student reply is not slowed by discovery.
  // Best-effort: a failure never blocks startup.
  ai.warmAiPool().catch(() => {});

  // Recover deliveries interrupted by a restart (non-blocking, one worker).
  if (bot) {
    newsDelivery.startRecovery(bot);
  }

  // Register the Telegram command list (best-effort).
  if (bot?.setMyCommands) {
    bot
      .setMyCommands([
        { command: 'start', description: 'بدء استخدام المنصة' },
        { command: 'quota', description: 'حالة استخدام المساعد اليومي' },
        { command: 'whoami', description: 'مُعرّفك وحالة صلاحيتك' },
        { command: 'search', description: 'البحث في موارد المنصة' },
        { command: 'ask', description: 'اسأل المساعد الذكي' },
        { command: 'contact', description: 'تواصل مع المنصة' },
        { command: 'cancel', description: 'إلغاء العملية الجارية' },
      ])
      .catch(() => {});
  }

  return { bot, ready: true };
}

// The single in-flight polling loop, so `runBot` cannot start a second one.
let activePolling = null;

/** How long a graceful shutdown may wait for the in-flight poll before exiting. */
export const SHUTDOWN_DRAIN_GRACE_MS = 8000;

/**
 * Run the bot: migrate, register and long-poll until stopped.
 *
 * Polling starts exactly once. A second call returns the in-flight loop instead
 * of starting a competing one: two long-poll loops would double-process updates
 * and race each other's offset. The function is intentionally not `async` so the
 * identity of the single loop is observable (and testable); it still returns a
 * promise callers can `await`/`catch`.
 */
export function runBot({ token = process.env.BOT_TOKEN, transport = null, shouldStop = null } = {}) {
  if (activePolling) return activePolling;

  activePolling = runPollingLoop({ token, transport, shouldStop }).finally(() => {
    activePolling = null;
  });
  return activePolling;
}

async function runPollingLoop({ token, transport, shouldStop = null }) {
  const { bot } = await createBot({ token, transport });
  if (!bot) throw new Error('BOT_TOKEN is required to run MEDBOT.');

  const me = await bot.getMe().catch(() => null);
  if (me?.username) {
    console.log(`MEDBOT running as @${me.username}`);
  }

  let stopping = false;
  let drainTimer = null;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('[MEDBOT] SHUTDOWN requested');
    // An in-flight long poll can take up to its 40s transport timeout to return,
    // but a host sends SIGKILL well before that (Render allows ~30s). Bound the
    // drain so the process always exits within the grace window instead of being
    // killed mid-write. The timer is cleared when the loop returns normally.
    drainTimer = setTimeout(() => {
      console.log('[MEDBOT] SHUTDOWN drain grace elapsed; exiting');
      process.exit(0);
    }, SHUTDOWN_DRAIN_GRACE_MS);
    drainTimer.unref?.();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  console.log('[MEDBOT] TELEGRAM_POLLING_STARTED');

  try {
    await pollUpdates(bot, {
      // An extra predicate lets a caller (a test, or a supervisor) end the loop
      // without a signal; the signal flag remains the production path.
      shouldStop: () => stopping || (typeof shouldStop === 'function' ? shouldStop() : false),
      // A polling failure is logged with a non-secret message and retried by the
      // loop's own backoff; it must never be swallowed into silence.
      onError: (error) => console.error(`[MEDBOT] TELEGRAM_POLLING_ERROR: ${safeErrorMessage(error)}`),
      onRetry: (error, waitSeconds) =>
        console.warn(
          `[MEDBOT] TELEGRAM_POLLING_RETRY in ${waitSeconds}s after: ${safeErrorMessage(error)}`,
        ),
    });
  } finally {
    if (drainTimer) clearTimeout(drainTimer);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    console.log('[MEDBOT] TELEGRAM_POLLING_STOPPED');
  }
}

/**
 * A log-safe rendering of an error.
 *
 * The transport embeds the bot token in the request URL, so an error message
 * that echoes a URL could leak it. Any `bot<token>` segment is masked before the
 * message reaches a log line; no environment value is ever printed.
 */
export function safeErrorMessage(error) {
  const detail = error?.message ?? String(error ?? 'unknown error');
  // Telegram bot tokens look like `<digits>:<alphanumeric>` and are embedded in
  // the request URL, so an error echoing that URL would otherwise leak the token.
  return detail
    .replace(/bot\d{4,}:[A-Za-z0-9_-]{5,}/g, 'bot<redacted>')
    .replace(/bot[0-9A-Za-z_-]{10,}/g, 'bot<redacted>');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBot().catch((error) => {
    console.error('Fatal startup error:', safeErrorMessage(error));
    process.exit(1);
  });
}

import { handleTelegramWebhook } from './telegram/webhook.js';
import { createD1TelegramIdempotencyStore, initTelegramWebhookStore } from './db/d1/telegramUpdates.js';
import { get, run } from './db/d1/core.js';
import { createR2Storage } from './storage/r2.js';

function isForwardedMessage(msg) {
  return Boolean(
    msg &&
      (msg.forward_date ||
        msg.forward_from ||
        msg.forward_from_chat ||
        msg.forward_sender_name ||
        msg.forward_origin),
  );
}
import { createWorkerTelegramDispatcher } from './telegram/workerDispatcher.js';
import { buildWorkerHome, buildWorkerAccount } from './telegram/workerHome.js';
import { buildWorkerLibraryRoot, buildWorkerFolder, findWorkerResources, buildWorkerFile } from './telegram/workerResources.js';
import {
  buildWorkerLanguage,
  applyWorkerLanguage,
  buildWorkerAbout,
  buildWorkerContact,
  submitWorkerContactMessage,
  buildWorkerNews,
  buildWorkerNewsDetail,
  buildWorkerMyContributions,
  buildWorkerUnsupported,
} from './telegram/workerParity.js';
import { buildWorkerTopics, buildWorkerTopic } from './telegram/workerTopics.js';
import { buildWorkerContributionStart, prepareWorkerContribution, handleWorkerContributionMedia } from './telegram/workerContributions.js';
import { answerWorkerAi } from './telegram/workerAi.js';
import {
  buildWorkerAdmin,
  buildWorkerAdminFolders,
  buildWorkerFolderTypePicker,
  createWorkerFolder,
  renameWorkerFolder,
  toggleWorkerFolderContributions,
  deleteWorkerFolder,
  buildWorkerAdminFile,
  deleteWorkerAdminFile,
  uploadWorkerAdminMedia,
  buildWorkerArchiveAdmin,
  syncWorkerArchiveAll,
  resolveWorkerArchiveChannelAsync,
  saveWorkerArchiveChannel,
  publishWorkerCloudBackupToArchive,
  restoreWorkerFromArchiveChannelAuto,
  importWorkerArchiveInput,
  buildWorkerPending,
  buildWorkerContributionReview,
  reviewWorkerContribution,
  buildWorkerMessages,
  buildWorkerMessageDetail,
  replyWorkerMessage,
  buildWorkerNewsAdmin,
  createWorkerNewsItem,
  deleteWorkerNewsItem,
  buildWorkerNotificationsAdmin,
  sendWorkerBroadcastNotification,
  buildWorkerTopicsAdmin,
  buildWorkerTopicAdminDetail,
  buildWorkerTopicLinkPicker,
  createWorkerTopicItem,
  toggleWorkerTopicItem,
  linkWorkerTopicFolderItem,
  deleteWorkerTopicItem,
  buildWorkerSettingsAdmin,
  saveWorkerSetting,
  buildWorkerVisibilityAdmin,
  toggleWorkerFeatureVisibility,
  buildWorkerAiAdmin,
  buildWorkerAdmins,
  addWorkerNewAdmin,
  buildWorkerAdminUser,
  applyWorkerAdminRole,
  toggleWorkerAdminPermission,
  deleteWorkerAdmin,
} from './telegram/workerAdmin.js';
import { ensureConfiguredAdmin, hasPermission } from './db/d1/admins.js';
import { D1_SCHEMA_STATEMENTS } from './db/d1/migrations.js';
import {
  extractFirstUrlFromMessage,
  handleDualUploadCallback,
  handleDualUploadNewFolderText,
  hasActiveDualUploadTextPrompt,
  saveUploadSession,
  startInteractiveUploadWizard,
} from './storage/dualUploadInteractive.js';
import { setSingleCollegeSecret } from './security/workerSecretVault.js';

import {
  buildAiConfigScreen,
  buildAuditLogsScreen,
  buildChannelsConfigScreen,
  buildContentManagerHome,
  buildContentManagerStatsScreen,
  buildDuplicatesReportScreen,
  buildFailedJobsScreen,
  buildPendingApprovalsScreen,
  buildUnauthorizedContentManagerNotice,
  ensureContentManagerSchema,
  handleContentManagerCallback,
  handleContentManagerChannelPost,
  handleContentManagerOwnerMessage,
  ingestTelegramAcademicMessage,
  isDedicatedContentManagerMode,
  isStrictPlatformOwner,
  registerAuthorizedInputSource,
} from './contentManager/index.js';

const initializedWebhookStores = new WeakSet();
let lastWorkerError = null;

async function ensureWorkerSchema(db) {
  if (!db || typeof db !== 'object' || initializedWebhookStores.has(db)) return;
  await initTelegramWebhookStore(db);
  if (typeof db.prepare === 'function' && typeof db.batch === 'function') {
    try {
      await db.batch(D1_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    } catch {
      // Ignore if test mock does not support full DDL batch
    }
  }
  await ensureContentManagerSchema(db).catch(() => {});
  initializedWebhookStores.add(db);
}

function json(data, status = 200) {
  return new globalThis.Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function backupEndpoint(request, env) {
  if (!env.FILES || !env.BACKUP_SECRET) return json({ ok: false, error: 'backup_not_configured' }, 503);
  if (request.headers.get('Authorization') !== `Bearer ${env.BACKUP_SECRET}`) return json({ ok: false, error: 'unauthorized' }, 401);
  if (request.method === 'PUT') {
    await env.FILES.put('backups/latest.json', request.body, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return json({ ok: true, stored: 'backups/latest.json' });
  }
  if (request.method === 'GET') {
    const object = await env.FILES.get('backups/latest.json');
    if (!object) return json({ ok: false, error: 'not_found' }, 404);
    return new globalThis.Response(object.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}

function healthResponse(env = {}) {
  return json({
    ok: true,
    service: 'MEDBOT',
    runtime: 'cloudflare-worker',
    phase: 11,
    telegram_webhook: 'adapter_enabled',
    telegram_domain_router: 'phase15-core-parity',
    database: env.DB ? 'd1-bound' : 'd1-missing',
    object_storage: env.FILES ? 'r2-bound' : 'r2-missing',
  });
}

function telegramBot(token) {
  if (!token) return null;
  async function call(method, payload) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      const desc = String(body?.description || '');
      if (method === 'editMessageText' && desc.includes('message is not modified')) return null;
      throw new Error(!response.ok ? `telegram_${method}_failed` : `telegram_${method}_rejected`);
    }
    return body.result;
  }
  return {
    sendMessage: (chatId, text, options = {}) => call('sendMessage', { parse_mode: 'HTML', chat_id: chatId, text, ...options }),
    editMessageText: (text, options = {}) => call('editMessageText', { parse_mode: 'HTML', text, ...options }),
    editMessageCaption: (chatId, messageId, caption, options = {}) =>
      call('editMessageCaption', { parse_mode: 'HTML', chat_id: chatId, message_id: messageId, caption, ...options }),
    deleteMessage: (chatId, messageId) => call('deleteMessage', { chat_id: chatId, message_id: messageId }),
    answerCallbackQuery: (id) => call('answerCallbackQuery', { callback_query_id: id }),
    sendDocument: (chatId, document, options = {}) => call('sendDocument', { chat_id: chatId, document, ...options }),
    sendPhoto: (chatId, photo, options = {}) => call('sendPhoto', { chat_id: chatId, photo, ...options }),
    sendVideo: (chatId, video, options = {}) => call('sendVideo', { chat_id: chatId, video, ...options }),
    sendAudio: (chatId, audio, options = {}) => call('sendAudio', { chat_id: chatId, audio, ...options }),
    getChat: (chatId) => call('getChat', { chat_id: chatId }),
    getMe: () => call('getMe', {}),
    setMyCommands: (commands, scope) => call('setMyCommands', { commands, ...(scope ? { scope } : {}) }),
    getChatMember: (chatId, userId) => call('getChatMember', { chat_id: chatId, user_id: userId }),
    pinChatMessage: (chatId, messageId, options = {}) =>
      call('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: true, ...options }),
    getFile: (fileId) => call('getFile', { file_id: fileId }),
    downloadFileText: async (fileId) => {
      const f = await call('getFile', { file_id: fileId });
      if (!f?.file_path) throw new Error('telegram_file_path_missing');
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
      if (!res.ok) throw new Error(`telegram_file_download_failed_${res.status}`);
      return res.text();
    },
    downloadFileBytes: async (fileId) => {
      const f = await call('getFile', { file_id: fileId });
      if (!f?.file_path) throw new Error('telegram_file_path_missing');
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
      if (!res.ok) throw new Error(`telegram_file_download_failed_${res.status}`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), filePath: f.file_path };
    },
    sendBufferDocument: async (chatId, filename, contentString, options = {}) => {
      const form = new globalThis.FormData();
      form.append('chat_id', String(chatId));
      if (options.caption) form.append('caption', String(options.caption));
      if (options.parse_mode) form.append('parse_mode', String(options.parse_mode));
      const blob = new globalThis.Blob([String(contentString ?? '')], { type: 'application/json; charset=utf-8' });
      form.append('document', blob, filename || 'medbot-cloud-backup.json');
      const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
        method: 'POST',
        body: form,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        throw new Error(body?.description || 'telegram_sendBufferDocument_failed');
      }
      return body.result;
    },
  };
}

function clearPendingStates(userData) {
  if (!userData) return;
  userData.ai_chat = false;
  userData.library_search = false;
  userData.contribution_folder = null;
  userData.contact_message = false;
  userData.admin_folder_new_parent = null;
  userData.admin_folder_new_name = null;
  userData.admin_folder_rename = null;
  userData.admin_upload_folder = null;
  userData.admin_msg_reply = null;
  userData.admin_news_new = false;
  userData.admin_notify_audience = null;
  userData.admin_topic_new = false;
  userData.admin_set_edit = null;
  userData.admin_add_new = false;
  userData.admin_archive_set_channel = false;
  userData.admin_archive_import = false;
  userData.du_new_folder_session = null;
  userData.du_new_folder_parent = null;
  userData.du_wizard_session = null;
  userData.du_wizard_mode = null;
  userData.cm_waiting_secret_name = null;
  userData.cm_waiting_input_channel = false;
}

async function isWorkerAdminOrOwner(db, userId, env = {}) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) return false;
  const configuredOwner = Number.parseInt(String(env?.ADMIN_ID ?? '').trim(), 10);
  if (Number.isSafeInteger(configuredOwner) && configuredOwner > 0 && uid === configuredOwner) {
    await ensureConfiguredAdmin(db, configuredOwner, null).catch(() => {});
    return true;
  }
  if (!db) return false;
  const row = await get(
    db,
    'SELECT 1 FROM admins WHERE telegram_id = ? AND role IN (?, ?, ?)',
    [uid, 'owner', 'admin', 'reviewer'],
  ).catch(() => null);
  return Boolean(row);
}

const PUBLIC_BOT_COMMANDS = [
  { command: 'start', description: 'القائمة الرئيسية' },
  { command: 'help', description: 'المساعدة ومعلومات المنصة' },
  { command: 'search', description: 'البحث في الموارد الأكاديمية' },
  { command: 'ask', description: 'المساعد الأكاديمي الذكي' },
  { command: 'contribute', description: 'إرسال مساهمة أكاديمية' },
  { command: 'quota', description: 'حسابي واستهلاك المساعد' },
  { command: 'cancel', description: 'إلغاء العملية الحالية' },
];

const ADMIN_BOT_COMMANDS = [
  ...PUBLIC_BOT_COMMANDS,
  { command: 'admin', description: 'لوحة الإدارة' },
];

const OWNER_BOT_COMMANDS = [
  ...ADMIN_BOT_COMMANDS,
  { command: 'content_ai', description: 'إدارة المحتوى بالذكاء الاصطناعي' },
  { command: 'approvals', description: 'طلبات موافقة المحتوى' },
];

/**
 * Keep Telegram's bottom command menu aligned with the caller's actual role.
 * Public commands are the default; admin/owner commands are exposed only in
 * that authorized user's private chat scope.
 */
async function syncTelegramCommandMenu(bot, db, user, chat, env = {}) {
  if (!bot?.setMyCommands || chat?.type !== 'private' || !user?.id) return;
  const ownerId = Number(env?.PLATFORM_OWNER_ID || env?.ADMIN_ID || 0);
  const isOwner = await isStrictPlatformOwner(db, user.id, env).catch(() => false);
  const isAdmin = isOwner || await isWorkerAdminOrOwner(db, user.id, env).catch(() => false);

  await bot.setMyCommands(PUBLIC_BOT_COMMANDS, { type: 'default' }).catch(() => null);
  if (isOwner) {
    await bot.setMyCommands(OWNER_BOT_COMMANDS, { type: 'chat', chat_id: Number(chat.id || user.id) }).catch(() => null);
  } else if (isAdmin) {
    await bot.setMyCommands(ADMIN_BOT_COMMANDS, { type: 'chat', chat_id: Number(chat.id || user.id) }).catch(() => null);
  } else {
    // Remove any previously cached privileged menu for this user.
    await bot.setMyCommands(PUBLIC_BOT_COMMANDS, { type: 'chat', chat_id: Number(chat.id || user.id) }).catch(() => null);
  }

  // Keep owner scope explicit even when a regular user starts the bot first.
  if (ownerId > 0 && ownerId !== Number(user.id)) {
    await bot.setMyCommands(OWNER_BOT_COMMANDS, { type: 'chat', chat_id: ownerId }).catch(() => null);
  }
}

async function sendMediaByType(bot, chatId, fileType, fileId, options = {}) {
  const normalized = String(fileType ?? '').toLowerCase();
  if ((normalized === 'link' || normalized === 'text') && typeof bot.sendMessage === 'function') {
    const cap = options.caption ? `${options.caption}\n\n` : '';
    const body =
      normalized === 'link'
        ? `${cap}🔗 <b>الرابط المباشر:</b>\n${String(fileId)}`
        : `${cap}${String(fileId)}`;
    return bot.sendMessage(chatId, body, { parse_mode: 'HTML' });
  }
  const primary = normalized === 'photo' || normalized === 'image'
    ? 'sendPhoto'
    : normalized === 'video'
      ? 'sendVideo'
      : normalized === 'audio'
        ? 'sendAudio'
        : 'sendDocument';
  const order = [primary, 'sendDocument', 'sendPhoto', 'sendVideo', 'sendAudio'].filter(
    (m, idx, arr) => arr.indexOf(m) === idx && typeof bot[m] === 'function',
  );
  let lastError = null;
  for (const method of order) {
    try {
      return await bot[method](chatId, fileId, options);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('telegram_media_send_failed');
}

async function dispatchTelegramUpdate(update, { env }) {
  const bot = telegramBot(env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN);
  if (!bot) throw new Error('telegram_bot_token_not_configured');

  // Support direct channel posts in configured Input Channels and Archive Channel.
  // Automatically handles /connect_archive, /connect_input, and AI-powered
  // academic content classification, auto-insertion, compact archiving, and
  // owner approval requests when no suitable existing section exists.
  const channelPost = update?.channel_post || update?.edited_channel_post;
  if (channelPost && channelPost.chat?.id) {
    await handleContentManagerChannelPost(update, { db: env.DB, bot, env });
    return null;
  }

  const handlers = {
    command: async (ctx) => {
      const proposalEditReply = /^\/cancel$/i.test(String(ctx.text || '').trim())
        ? await handleContentManagerOwnerMessage(ctx, bot, env)
        : null;
      if (proposalEditReply) return proposalEditReply;
      clearPendingStates(ctx.userData);

      const command = String(ctx.text).trim().split(/\s+/, 1)[0].split('@', 1)[0].slice(1);
      await ensureConfiguredAdmin(
        ctx.db,
        env.ADMIN_ID,
        ctx.from?.id === Number(env.ADMIN_ID) ? ctx.from?.username : null,
      ).catch(() => {});

      if (command === 'connect_input' || command === 'link_input') {
        if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
          const denied = buildUnauthorizedContentManagerNotice();
          return ctx.reply(denied.text, { parse_mode: 'HTML' });
        }
        const res = await registerAuthorizedInputSource(ctx.db, env, {
          ownerId: ctx.from.id,
          chatId: String(ctx.chatId),
          chatTitle: ctx.message?.chat?.title || null,
          chatType: ctx.message?.chat?.type || 'group',
        });
        return ctx.reply(res.text, { parse_mode: 'HTML' });
      }

      if (isDedicatedContentManagerMode(env)) {
        if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
          const denied = buildUnauthorizedContentManagerNotice();
          return ctx.reply(denied.text, { reply_markup: denied.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'stats') {
          const s = await buildContentManagerStatsScreen(ctx.db, ctx.from, env);
          return ctx.reply(s.text, { reply_markup: s.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'approvals') {
          const s = await buildPendingApprovalsScreen(ctx.db, ctx.from, env);
          return ctx.reply(s.text, { reply_markup: s.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'failed') {
          const s = await buildFailedJobsScreen(ctx.db, ctx.from, env);
          return ctx.reply(s.text, { reply_markup: s.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'duplicates') {
          const s = await buildDuplicatesReportScreen(ctx.db, ctx.from, env);
          return ctx.reply(s.text, { reply_markup: s.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'logs') {
          const s = await buildAuditLogsScreen(ctx.db, ctx.from, env);
          return ctx.reply(s.text, { reply_markup: s.reply_markup, parse_mode: 'HTML' });
        }
        if (command === 'cancel') {
          return ctx.reply('❌ تم إلغاء العملية الجارية.', {
            reply_markup: { inline_keyboard: [[{ text: '🏠 لوحة التحكم', callback_data: 'cm_home' }]] },
            parse_mode: 'HTML',
          });
        }
        const cmHome = await buildContentManagerHome(ctx.db, ctx.from, env);
        return ctx.reply(cmHome.text, { reply_markup: cmHome.reply_markup, parse_mode: 'HTML' });
      }

      if (command === 'start') {
        await syncTelegramCommandMenu(bot, ctx.db, ctx.from, ctx.message?.chat, env);
        const menu = await buildWorkerHome(ctx.db, ctx.from, env);
        return ctx.reply(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'help') {
        const menu = await buildWorkerAbout(ctx.db, ctx.from);
        return ctx.reply(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'quota') {
        const menu = await buildWorkerAccount(ctx.db, ctx.from);
        return ctx.reply(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'admin') {
        const menu = await buildWorkerAdmin(ctx.db, ctx.from, env);
        return ctx.reply(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'content_ai') {
        const cmHome = await buildContentManagerHome(ctx.db, ctx.from, env);
        return ctx.reply(cmHome.text, { reply_markup: cmHome.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'approvals') {
        const approvals = await buildPendingApprovalsScreen(ctx.db, ctx.from, env);
        return ctx.reply(approvals.text, { reply_markup: approvals.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'ask') {
        ctx.userData.ai_chat = true;
        return ctx.reply('🤖 <b>المساعد الذكي</b>\n\nاكتب سؤالك الطبي الآن.', { parse_mode: 'HTML' });
      }
      if (command === 'contribute') {
        const menu = await buildWorkerContributionStart(ctx.db, ctx.from);
        return ctx.reply(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (command === 'search') {
        ctx.userData.library_search = true;
        return ctx.reply('🔎 <b>بحث في موارد المنصة</b>\n\nاكتب اسم مادة أو قسم أو مورد.', {
          reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }
      if (command === 'cancel') {
        return ctx.reply('❌ تم إلغاء العملية الجارية.', {
          reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }
      const fallback = await buildWorkerHome(ctx.db, ctx.from, env);
      return ctx.reply(fallback.text, { reply_markup: fallback.reply_markup, parse_mode: 'HTML' });
    },

    callback: async (ctx) => {
      const isChannelAction = ctx.message?.chat?.type === 'channel';

      // Clear transient input flags on navigation unless selecting folder type
      if (!ctx.data.startsWith('admin_ftype:')) {
        clearPendingStates(ctx.userData);
      }

      if (ctx.data.startsWith('cm_')) {
        return handleContentManagerCallback(ctx, bot, env);
      }

      if (isDedicatedContentManagerMode(env)) {
        if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
          await ctx.answer();
          const denied = buildUnauthorizedContentManagerNotice();
          return ctx.editMessageText(denied.text, { reply_markup: denied.reply_markup, parse_mode: 'HTML' });
        }
        if (ctx.data === 'home' || ctx.data === 'admin') {
          const cmHome = await buildContentManagerHome(ctx.db, ctx.from, env);
          await ctx.answer();
          return ctx.editMessageText(cmHome.text, { reply_markup: cmHome.reply_markup, parse_mode: 'HTML' });
        }
        // Isolate and disable unrelated student/news/contribution/assistant features in Dedicated Content Manager Mode
        const disabledPrefixes = [
          'resources', 'library:', 'folder:', 'search', 'assistant', 'news',
          'contributions', 'contribute', 'contrib_folder:', 'my_contributions',
          'topics', 'topic:', 'contact', 'about', 'account', 'language', 'lang_set:',
          'admin_contribs', 'admin_cview:', 'admin_cok:', 'admin_cno:',
          'admin_msgs', 'admin_mview:', 'admin_mrep:', 'admin_mdone:',
          'admin_news', 'admin_nnew', 'admin_nview:', 'admin_npub:', 'admin_nhide:', 'admin_ndel:',
          'admin_notify', 'admin_not_aud:',
          'admin_topics', 'admin_tnew', 'admin_tview:', 'admin_ttoggle:', 'admin_tdel:',
          'admin_set', 'admin_sedit:', 'admin_vis', 'admin_vtoggle:',
          'admin_admins', 'admin_add', 'admin_arev:', 'admin_runtime',
        ];
        if (disabledPrefixes.some((p) => ctx.data === p || ctx.data.startsWith(p))) {
          const cmHome = await buildContentManagerHome(ctx.db, ctx.from, env);
          await ctx.answer();
          return ctx.editMessageText(cmHome.text, { reply_markup: cmHome.reply_markup, parse_mode: 'HTML' });
        }
      }

      if (ctx.data.startsWith('du_')) {
        if (!isChannelAction) {
          const isOwnerCaller = await isStrictPlatformOwner(ctx.db, ctx.from?.id, env);
          const canUpload =
            isOwnerCaller ||
            (await hasPermission(ctx.db, ctx.from?.id, 'can_content')) ||
            (await hasPermission(ctx.db, ctx.from?.id, 'can_folders'));
          if (!canUpload) {
            await ctx.answer();
            return ctx.editMessageText('🔒 هذه الأداة مخصصة للمالك أو المشرفين المخوّلين بإدارة المحتوى فقط.', {
              reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
              parse_mode: 'HTML',
            });
          }
        }
        return handleDualUploadCallback(ctx, ctx.data, bot, env);
      }

      if (ctx.data === 'language') {
        const menu = await buildWorkerLanguage(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('lang_set:')) {
        const ok = await applyWorkerLanguage(ctx.db, ctx.from.id, ctx.data.split(':')[1]);
        const menu = await buildWorkerHome(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(ok ? menu.text : '⚠️ لغة غير مدعومة.', { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'about') {
        const menu = await buildWorkerAbout(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'contact') {
        const menu = await buildWorkerContact(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'contact_send') {
        ctx.userData.contact_message = true;
        await ctx.answer();
        return ctx.editMessageText('✉️ <b>مراسلة إدارة المنصة</b>\n\nاكتب رسالتك أو اقتراحك الآن في رسالة نصية:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data === 'news') {
        const menu = await buildWorkerNews(ctx.db, ctx.from, 0);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('news_page:')) {
        const menu = await buildWorkerNews(ctx.db, ctx.from, Number(ctx.data.split(':')[1]) || 0);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('news:')) {
        const menu = await buildWorkerNewsDetail(ctx.db, ctx.from, Number(ctx.data.split(':')[1]));
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'my_contributions') {
        const menu = await buildWorkerMyContributions(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'topics') {
        const menu = await buildWorkerTopics(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('topic:')) {
        const menu = await buildWorkerTopic(ctx.db, ctx.from, Number(ctx.data.split(':')[1]));
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'contributions' || ctx.data === 'contribute') {
        const menu = await buildWorkerContributionStart(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('contrib_folder:')) {
        const folderId = Number(ctx.data.split(':')[1]);
        const result = await prepareWorkerContribution(ctx.db, ctx.from, folderId);
        if (result.ok) ctx.userData.contribution_folder = folderId;
        await ctx.answer();
        return ctx.editMessageText(result.text, {
          reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data === 'assistant') {
        ctx.userData.ai_chat = true;
        await ctx.answer();
        return ctx.editMessageText('🤖 <b>المساعد الذكي</b>\n\nاكتب سؤالك الطبي الآن.', {
          reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }

      // --- Admin Dashboard & Tools (Strict Owner/Admin Separation) ---
      const denyOwnerOnly = async () => {
        await ctx.answer();
        return ctx.editMessageText('🔒 هذه الأداة مخصصة لمالك المنصة فقط.', {
          reply_markup: {
            inline_keyboard: [[{ text: '⬅️ لوحة الإدارة', callback_data: 'admin' }, { text: '🏠 الرئيسية', callback_data: 'home' }]],
          },
          parse_mode: 'HTML',
        });
      };
      const requireStrictOwner = async () => isStrictPlatformOwner(ctx.db, ctx.from?.id, env);
      const requireAdminPerm = async (keys) => {
        if (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env)) return true;
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          if (await hasPermission(ctx.db, ctx.from?.id, k)) return true;
        }
        return false;
      };
      const denyAdminPerm = async () => {
        await ctx.answer();
        return ctx.editMessageText('🔒 لا تملك الصلاحية اللازمة لتنفيذ هذا الإجراء.', {
          reply_markup: {
            inline_keyboard: [[{ text: '⬅️ لوحة الإدارة', callback_data: 'admin' }, { text: '🏠 الرئيسية', callback_data: 'home' }]],
          },
          parse_mode: 'HTML',
        });
      };

      if (ctx.data === 'admin' || ctx.data.startsWith('admin_')) {
        await ensureConfiguredAdmin(ctx.db, env.ADMIN_ID, ctx.from.id === Number(env.ADMIN_ID) ? ctx.from.username : null).catch(() => {});
        if (!(await isWorkerAdminOrOwner(ctx.db, ctx.from?.id, env))) {
          await ctx.answer();
          return ctx.editMessageText('🔒 هذه المنطقة مخصصة للمشرفين المعتمدين فقط.', {
            reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
            parse_mode: 'HTML',
          });
        }
      }
      if (ctx.data === 'admin') {
        const menu = await buildWorkerAdmin(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_runtime') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const channel = await resolveWorkerArchiveChannelAsync(ctx.db, env);
        await ctx.answer();
        return ctx.editMessageText(
          `📊 <b>حالة التشغيل (Cloudflare Worker)</b>\n\n` +
          `🗄 قاعدة البيانات: ${env.DB ? '✅ D1 متصلة' : '⚠️ غير متصلة'}\n` +
          `📦 التخزين السحابي: ${env.FILES ? '✅ R2 متصل' : '⚠️ غير متصل'}\n` +
          `📡 قناة الأرشيف: ${channel ? `✅ ${channel}` : '⚠️ غير مضبوطة'}`,
          {
            reply_markup: { inline_keyboard: [[{ text: '⬅️ لوحة الإدارة', callback_data: 'admin' }, { text: '🏠 الرئيسية', callback_data: 'home' }]] },
            parse_mode: 'HTML',
          },
        );
      }

      // Admin Folders & Content
      if (ctx.data === 'admin_folders') {
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, 0);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_folder:')) {
        const fid = Number(ctx.data.split(':')[1]) || 0;
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, fid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_fnew:')) {
        if (!(await requireAdminPerm('can_folders'))) return denyAdminPerm();
        const pid = Number(ctx.data.split(':')[1]) || 0;
        ctx.userData.admin_folder_new_parent = pid;
        await ctx.answer();
        return ctx.editMessageText(
          pid ? '➕ <b>إنشاء قسم فرعي جديد</b>\n\nأرسل اسم القسم الفرعي الآن:' : '➕ <b>إنشاء مادة / قسم رئيسي جديد</b>\n\nأرسل اسم المادة أو القسم الآن:',
          {
            reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: pid ? `admin_folder:${pid}` : 'admin_folders' }]] },
            parse_mode: 'HTML',
          },
        );
      }
      if (ctx.data.startsWith('admin_ftype:')) {
        if (!(await requireAdminPerm('can_folders'))) return denyAdminPerm();
        const parts = ctx.data.split(':');
        const pid = Number(parts[1]) || 0;
        const nodeType = parts[2] || 'general';
        const name = ctx.userData?.admin_folder_new_name || 'قسم جديد';
        clearPendingStates(ctx.userData);
        const created = await createWorkerFolder(ctx.db, ctx.from, pid, name, nodeType);
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, created.ok ? created.folderId : pid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_frename:')) {
        if (!(await requireAdminPerm('can_folders'))) return denyAdminPerm();
        const fid = Number(ctx.data.split(':')[1]);
        ctx.userData.admin_folder_rename = fid;
        await ctx.answer();
        return ctx.editMessageText('✏️ <b>إعادة تسمية القسم</b>\n\nأرسل الاسم الجديد للقسم الآن:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: `admin_folder:${fid}` }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data.startsWith('admin_fcontrib:')) {
        if (!(await requireAdminPerm('can_folders'))) return denyAdminPerm();
        const fid = Number(ctx.data.split(':')[1]);
        await toggleWorkerFolderContributions(ctx.db, ctx.from, fid);
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, fid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_fdel:')) {
        if (!(await requireAdminPerm('can_folders'))) return denyAdminPerm();
        const fid = Number(ctx.data.split(':')[1]);
        const del = await deleteWorkerFolder(ctx.db, ctx.from, fid);
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, del.parentId || 0);
        await ctx.answer();
        return ctx.editMessageText(`${del.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_fupload:')) {
        if (!(await requireAdminPerm(['can_content', 'can_folders']))) return denyAdminPerm();
        const fid = Number(ctx.data.split(':')[1]);
        ctx.userData.admin_upload_folder = fid;
        await ctx.answer();
        return ctx.editMessageText(
          '📤 <b>رفع داتا / ملفات للقسم</b>\n\nأرسل الآن الملف (PDF، مستند، صورة، فيديو، أو مقطع صوتي). يمكنك كتابة عنوان المورد في وصف المرفق (Caption):',
          {
            reply_markup: { inline_keyboard: [[{ text: '⬅️ رجوع للقسم', callback_data: `admin_folder:${fid}` }]] },
            parse_mode: 'HTML',
          },
        );
      }
      if (ctx.data.startsWith('admin_ffile:')) {
        if (!(await requireAdminPerm(['can_content', 'can_folders']))) return denyAdminPerm();
        const cid = Number(ctx.data.split(':')[1]);
        const menu = await buildWorkerAdminFile(ctx.db, ctx.from, cid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_fdel_file:')) {
        if (!(await requireAdminPerm(['can_content', 'can_folders']))) return denyAdminPerm();
        const parts = ctx.data.split(':');
        const cid = Number(parts[1]);
        const fid = Number(parts[2]) || 0;
        await deleteWorkerAdminFile(ctx.db, ctx.from, cid);
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, fid);
        await ctx.answer();
        return ctx.editMessageText(`✅ تم حذف الملف.\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }

      // Admin Archive & Cloud Disaster Recovery (STRICT OWNER-ONLY)
      if (ctx.data === 'admin_archive') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerArchiveAdmin(ctx.db, ctx.from, env, bot);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_archive_sync') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        await ctx.answer();
        const result = await syncWorkerArchiveAll(ctx.db, ctx.from, bot, env);
        return ctx.editMessageText(result.text, { reply_markup: result.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_archive_backup') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        await ctx.answer();
        try {
          const res = await publishWorkerCloudBackupToArchive(ctx.db, bot, env, { pin: true });
          if (res.ok) {
            return ctx.editMessageText(
              `✅ <b>تم حفظ وتثبيت نسخة الاسترداد السحابية الشاملة في قناة الأرشيف بنجاح!</b>\n\n` +
              `📁 الأقسام والمستويات المحفوظة: ${res.counts?.folders ?? 0}\n` +
              `📄 الموارد والملفات المحفوظة: ${res.counts?.content ?? 0}\n` +
              `📌 تم تثبيت ملف النسخة في القناة لاسترداده تلقائياً في أي وقت بضغطة زر.`,
              {
                reply_markup: { inline_keyboard: [[{ text: '⬅️ أرشيف القناة', callback_data: 'admin_archive' }, { text: '🏠 الرئيسية', callback_data: 'home' }]] },
                parse_mode: 'HTML',
              },
            );
          }
          return ctx.editMessageText('⚠️ لم يتم ربط قناة الأرشيف بعد.', {
            reply_markup: { inline_keyboard: [[{ text: '⬅️ أرشيف القناة', callback_data: 'admin_archive' }]] },
            parse_mode: 'HTML',
          });
        } catch (err) {
          return ctx.editMessageText(`⚠️ تعذر رفع النسخة للقناة: <code>${String(err?.message || err).slice(0, 180)}</code>`, {
            reply_markup: { inline_keyboard: [[{ text: '⬅️ أرشيف القناة', callback_data: 'admin_archive' }]] },
            parse_mode: 'HTML',
          });
        }
      }
      if (ctx.data === 'admin_archive_restore_auto') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        await ctx.answer();
        const result = await restoreWorkerFromArchiveChannelAuto(ctx.db, ctx.from, bot, env);
        return ctx.editMessageText(result.text, { reply_markup: result.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_archive_export_chat') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        await ctx.answer();
        try {
          await publishWorkerCloudBackupToArchive(ctx.db, bot, env, { targetChatId: ctx.from.id, pin: false });
          return ctx.reply('✅ تم تصدير وإرسال ملف النسخة الاحتياطية الشاملة (<code>medbot-cloud-backup.json</code>) إلى محادثتك.', {
            reply_markup: { inline_keyboard: [[{ text: '⬅️ أرشيف القناة', callback_data: 'admin_archive' }]] },
            parse_mode: 'HTML',
          });
        } catch (err) {
          return ctx.reply(`⚠️ تعذر تصدير النسخة: ${String(err?.message || err).slice(0, 150)}`);
        }
      }
      if (ctx.data === 'admin_archive_import') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        ctx.userData.admin_archive_import = true;
        await ctx.answer();
        return ctx.editMessageText(
          `📥 <b>الاستيراد الشامل من قناة الأرشيف (بأي صيغة)</b>\n\n` +
          `يمكنك الآن استرداد واستيراد كافة البيانات بأي طريقة من الطرق التالية:\n` +
          `1️⃣ <b>توجيه (Forward) الرسائل والملفات من قناة الأرشيف:</b> حدد رسالة أو عدة رسائل (ملفات PDF، صور، فيديوهات، صوتيات، أو بطاقات أقسام) من القناة ووجّهها إلى هنا مباشرةً، وسيقوم البوت بقراءة بياناتها (المستوى، الترم، البلوك، المادة، القسم) وإعادة بناء الأقسام والموارد تلقائياً.\n` +
          `2️⃣ <b>إرسال ملف نسخة احتياطية:</b> أرسل ملف <code>.json</code> أو <code>.sql</code> أو <code>.txt</code> لاستعادة قاعدة البيانات بالكامل فوراً.`,
          {
            reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء والعودة للأرشيف', callback_data: 'admin_archive' }]] },
            parse_mode: 'HTML',
          },
        );
      }
      if (ctx.data === 'admin_archive_set_channel') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        ctx.userData.admin_archive_set_channel = true;
        await ctx.answer();
        return ctx.editMessageText(
          `⚙️ <b>ربط أو تغيير قناة الأرشيف والطوارئ</b>\n\n` +
          `قناة الأرشيف مفصولة تماماً عن قناة الإدخال وتُستخدم للأرشفة والنسخ الاحتياطي فقط.\n` +
          `تأكد أولاً من إضافة البوت كمشرف (<b>Admin</b>) داخل القناة، ثم اختر إحدى الطرق التالية:\n` +
          `• أرسل معرّف القناة العام مثل: <code>@my_archive_channel</code> أو رابطها <code>https://t.me/...</code>\n` +
          `• أو أرسل المعرّف الرقمي للقناة السرية مثل: <code>-1001234567890</code>\n` +
          `• أو قم بتوجيه (<b>Forward</b>) أي رسالة من القناة إلى هنا مباشرةً\n` +
          `• أو اكتب الأمر <code>/connect_archive</code> داخل القناة نفسها!`,
          {
            reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_archive' }]] },
            parse_mode: 'HTML',
          },
        );
      }

      // Admin Pending Contributions
      if (ctx.data === 'admin_pending') {
        const menu = await buildWorkerPending(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_contrib:')) {
        const menu = await buildWorkerContributionReview(ctx.db, ctx.from, Number(ctx.data.split(':')[1]));
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_preview_contrib:')) {
        if (!(await requireAdminPerm('can_contributions'))) return denyAdminPerm();
        const cid = Number(ctx.data.split(':')[1]);
        const row = await get(ctx.db, 'SELECT title, file_id, file_type FROM contributions WHERE id=?', [cid]);
        if (row) {
          const caption = `👁 <b>معاينة مساهمة #${cid}</b>\n📄 ${String(row[0]).replace(/</g, '&lt;').replace(/>/g, '&gt;')}`;
          await sendMediaByType(bot, ctx.from.id, row[2], row[1], { caption, parse_mode: 'HTML' });
        }
        await ctx.answer();
        return;
      }
      if (ctx.data.startsWith('admin_approve:') || ctx.data.startsWith('admin_reject:')) {
        const action = ctx.data.startsWith('admin_approve:') ? 'approve' : 'reject';
        const id = Number(ctx.data.split(':')[1]);
        const result = await reviewWorkerContribution(ctx.db, ctx.from, id, action, bot, env);
        await ctx.answer();
        return ctx.editMessageText(result.text, {
          reply_markup: { inline_keyboard: [[{ text: '📥 المساهمات', callback_data: 'admin_pending' }, { text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }

      // Admin Student Messages
      if (ctx.data === 'admin_messages') {
        const menu = await buildWorkerMessages(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_msg:')) {
        const menu = await buildWorkerMessageDetail(ctx.db, ctx.from, Number(ctx.data.split(':')[1]));
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_msg_reply:')) {
        if (!(await requireAdminPerm('can_messages'))) return denyAdminPerm();
        const mid = Number(ctx.data.split(':')[1]);
        ctx.userData.admin_msg_reply = mid;
        await ctx.answer();
        return ctx.editMessageText(`✍️ <b>الرد على رسالة الطالب #${mid}</b>\n\nاكتب نص الرد الآن ليتم إرساله للطالب مباشرة:`, {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: `admin_msg:${mid}` }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data.startsWith('admin_msg_close:')) {
        if (!(await requireAdminPerm('can_messages'))) return denyAdminPerm();
        const mid = Number(ctx.data.split(':')[1]);
        await run(ctx.db, "UPDATE messages SET status='CLOSED', updated_at=CURRENT_TIMESTAMP WHERE id=?", [mid]);
        const menu = await buildWorkerMessages(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }

      // Admin News & Broadcast Notifications
      if (ctx.data === 'admin_news') {
        const menu = await buildWorkerNewsAdmin(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_news_new') {
        if (!(await requireAdminPerm('can_news'))) return denyAdminPerm();
        ctx.userData.admin_news_new = true;
        await ctx.answer();
        return ctx.editMessageText('📰 <b>نشر خبر أو إعلان جديد للطلاب</b>\n\nاكتب عنوان الخبر في السطر الأول، وتفاصيل الخبر في الأسطر التالية:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_news' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data.startsWith('admin_news_del:')) {
        const nid = Number(ctx.data.split(':')[1]);
        await deleteWorkerNewsItem(ctx.db, ctx.from, nid);
        const menu = await buildWorkerNewsAdmin(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(`✅ تم حذف الخبر.\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_notifications') {
        const menu = await buildWorkerNotificationsAdmin(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_notify_all' || ctx.data === 'admin_notify_admins') {
        if (!(await requireAdminPerm('can_notifications'))) return denyAdminPerm();
        ctx.userData.admin_notify_audience = ctx.data === 'admin_notify_admins' ? 'admins' : 'all';
        await ctx.answer();
        return ctx.editMessageText('🔔 <b>إرسال إشعار جماعي</b>\n\nاكتب نص الإشعار الذي سيتم بثه الآن:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_notifications' }]] },
          parse_mode: 'HTML',
        });
      }

      // Admin Topics
      if (ctx.data === 'admin_topics') {
        const menu = await buildWorkerTopicsAdmin(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_topic_new') {
        if (!(await requireAdminPerm('can_topics'))) return denyAdminPerm();
        ctx.userData.admin_topic_new = true;
        await ctx.answer();
        return ctx.editMessageText('🧭 <b>إنشاء موضوع بحث جديد</b>\n\nاكتب اسم الموضوع في السطر الأول، ووصفه الاختياري في السطر الثاني:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_topics' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data.startsWith('admin_topic_item:')) {
        const tid = Number(ctx.data.split(':')[1]);
        const menu = await buildWorkerTopicAdminDetail(ctx.db, ctx.from, tid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_topic_toggle:')) {
        const tid = Number(ctx.data.split(':')[1]);
        await toggleWorkerTopicItem(ctx.db, ctx.from, tid);
        const menu = await buildWorkerTopicAdminDetail(ctx.db, ctx.from, tid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_topic_pick:')) {
        if (!(await requireAdminPerm('can_topics'))) return denyAdminPerm();
        const tid = Number(ctx.data.split(':')[1]);
        const menu = await buildWorkerTopicLinkPicker(ctx.db, ctx.from, tid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_topic_link:') || ctx.data.startsWith('admin_topic_unlink:')) {
        const unlink = ctx.data.startsWith('admin_topic_unlink:');
        const parts = ctx.data.split(':');
        const tid = Number(parts[1]);
        const fid = Number(parts[2]);
        await linkWorkerTopicFolderItem(ctx.db, ctx.from, tid, fid, unlink);
        const menu = await buildWorkerTopicAdminDetail(ctx.db, ctx.from, tid);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_topic_del:')) {
        const tid = Number(ctx.data.split(':')[1]);
        await deleteWorkerTopicItem(ctx.db, ctx.from, tid);
        const menu = await buildWorkerTopicsAdmin(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }

      // Admin Settings & Visibility (STRICT OWNER-ONLY)
      if (ctx.data === 'admin_settings') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerSettingsAdmin(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_set_edit:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const key = ctx.data.split(':')[1];
        ctx.userData.admin_set_edit = key;
        await ctx.answer();
        return ctx.editMessageText('✏️ <b>تحديث الإعداد</b>\n\nأرسل النص الجديد الآن:', {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_settings' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data === 'admin_vis') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerVisibilityAdmin(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_vis_toggle:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const feat = ctx.data.split(':')[1];
        await toggleWorkerFeatureVisibility(ctx.db, ctx.from, feat, env);
        const menu = await buildWorkerVisibilityAdmin(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }

      // Admin AI & Admins Management (STRICT OWNER-ONLY)
      if (ctx.data === 'admin_ai') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerAiAdmin(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_admins') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerAdmins(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'admin_add_new') {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        ctx.userData.admin_add_new = true;
        await ctx.answer();
        return ctx.editMessageText(
          '➕ <b>إضافة مشرف جديد</b>\n\n' +
          'أرسل الرقم التعريفي (Telegram ID) للمشرف الجديد، أو <code>@username</code> إذا كان مسجلاً في البوت، أو وجّه (Forward) أي رسالة منه إلى هنا مباشرةً:',
          {
            reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'admin_admins' }]] },
            parse_mode: 'HTML',
          },
        );
      }
      if (ctx.data.startsWith('admin_user:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const menu = await buildWorkerAdminUser(ctx.db, ctx.from, Number(ctx.data.split(':')[1]), env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_role:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const parts = ctx.data.split(':');
        const targetId = Number(parts[1]);
        const result = await applyWorkerAdminRole(ctx.db, ctx.from, targetId, parts[2], env);
        const menu = await buildWorkerAdminUser(ctx.db, ctx.from, targetId, env);
        await ctx.answer();
        return ctx.editMessageText(`${result.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_perm:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const parts = ctx.data.split(':');
        const targetId = Number(parts[1]);
        const result = await toggleWorkerAdminPermission(ctx.db, ctx.from, targetId, parts[2], env);
        const menu = await buildWorkerAdminUser(ctx.db, ctx.from, targetId, env);
        await ctx.answer();
        const prefix = result?.ok === false && result?.text ? `${result.text}\n\n` : '';
        return ctx.editMessageText(`${prefix}${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('admin_del_admin:')) {
        if (!(await requireStrictOwner())) return denyOwnerOnly();
        const targetId = Number(ctx.data.split(':')[1]);
        const result = await deleteWorkerAdmin(ctx.db, ctx.from, targetId, env);
        const menu = await buildWorkerAdmins(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(`${result.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }

      // --- Student Library Navigation ---
      if (ctx.data === 'resources') {
        const menu = await buildWorkerLibraryRoot(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'search') {
        ctx.userData.library_search = true;
        await ctx.answer();
        return ctx.editMessageText('🔎 <b>بحث في موارد المنصة</b>\n\nاكتب اسم مادة أو قسم أو مورد.', {
          reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
          parse_mode: 'HTML',
        });
      }
      if (ctx.data.startsWith('library:')) {
        const folderId = Number.parseInt(ctx.data.split(':')[1], 10) || 0;
        const menu = folderId ? await buildWorkerFolder(ctx.db, ctx.from, folderId) : await buildWorkerLibraryRoot(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('folder:')) {
        const folderId = Number.parseInt(ctx.data.split(':')[1], 10);
        const menu = await buildWorkerFolder(ctx.db, ctx.from, folderId);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data.startsWith('file:')) {
        const contentId = Number.parseInt(ctx.data.split(':')[1], 10);
        await ctx.answer();
        const file = await buildWorkerFile(ctx.db, contentId);
        if (!file) {
          return ctx.reply('⚠️ هذا المورد لم يعد موجوداً.', {
            reply_markup: { inline_keyboard: [[{ text: '📚 الموارد', callback_data: 'resources' }, { text: '🏠 الرئيسية', callback_data: 'home' }]] },
          });
        }
        const options = {
          caption: `📄 <b>${String(file.title).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</b>\n🗂 ${String(file.breadcrumb).replace(/</g, '&lt;').replace(/>/g, '&gt;')}`,
          parse_mode: 'HTML',
        };
        try {
          await sendMediaByType(bot, ctx.from.id, file.fileType, file.fileId, options);
        } catch {
          const canDeleteFile =
            (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env)) ||
            (await hasPermission(ctx.db, ctx.from?.id, 'can_content')) ||
            (await hasPermission(ctx.db, ctx.from?.id, 'can_folders'));
          const errRows = [[{ text: '⬅️ رجوع للقسم', callback_data: `folder:${file.folderId}` }, { text: '🏠 الرئيسية', callback_data: 'home' }]];
          if (canDeleteFile) {
            errRows.unshift([{ text: '🗑 حذف هذا المورد التالف من القسم', callback_data: `admin_fdel_file:${file.id}:${file.folderId}` }]);
          }
          await ctx.reply(
            `⚠️ <b>تعذّر إرسال هذا المورد من تيليجرام</b>\n\n📄 <b>${String(file.title).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</b>\n\nقد يكون هذا الملف مرفوعاً عبر توكن بوت قديم أو ببيانات تجريبية غير صالحة.`,
            { reply_markup: { inline_keyboard: errRows }, parse_mode: 'HTML' },
          );
        }
        return;
      }
      if (ctx.data === 'home') {
        await ensureConfiguredAdmin(ctx.db, env.ADMIN_ID, ctx.from.id === Number(env.ADMIN_ID) ? ctx.from.username : null).catch(() => {});
        const menu = await buildWorkerHome(ctx.db, ctx.from, env);
        await ctx.answer();
        return ctx.editMessageText(menu.text, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.data === 'account') {
        const account = await buildWorkerAccount(ctx.db, ctx.from);
        await ctx.answer();
        return ctx.editMessageText(account.text, { reply_markup: account.reply_markup, parse_mode: 'HTML' });
      }
      const unsupported = await buildWorkerUnsupported(ctx.db, ctx.from, ctx.data);
      await ctx.answer();
      return ctx.editMessageText(unsupported.text, { reply_markup: unsupported.reply_markup, parse_mode: 'HTML' });
    },
  };

  async function isConfiguredInputGroup(db, chat) {
    if (!chat?.id) return false;
    const cid = String(chat.id);
    const cname = chat.username ? `@${chat.username}`.toLowerCase() : '';
    const envInput = String(env?.INPUT_CHANNEL_ID || env?.MEDBOT_INPUT_CHANNEL || '').trim().toLowerCase();
    if (envInput && (envInput === cid || (cname && envInput === cname))) return true;
    const settingRow = await get(db, "SELECT value FROM settings WHERE key = 'input_channel_id' LIMIT 1").catch(() => null);
    const setVal = String(settingRow?.[0] || '').trim().toLowerCase();
    if (setVal && (setVal === cid || (cname && setVal === cname))) return true;
    const collegeId = String(env?.COLLEGE_ID || 'default');
    const srcRow = await get(
      db,
      'SELECT enabled FROM ingestion_sources WHERE college_id = ? AND (LOWER(chat_id) = ? OR LOWER(chat_id) = ?) LIMIT 1',
      [collegeId, cid.toLowerCase(), cname || '__none__'],
    ).catch(() => null);
    return Boolean(srcRow && Number(srcRow[0]) === 1);
  }

  handlers.message = async (ctx) => {
    const proposalEditReply = await handleContentManagerOwnerMessage(ctx, bot, env);
    if (proposalEditReply) return proposalEditReply;

    if (ctx.message?.chat?.type && ctx.message.chat.type !== 'private') {
      const forwardedOrigin = ctx.message?.forward_from_chat || ctx.message?.forward_origin?.chat || ctx.message?.forward_origin?.sender_chat || null;
      const configuredInput = isDedicatedContentManagerMode(env) || (await isConfiguredInputGroup(ctx.db, ctx.message.chat)) || (forwardedOrigin && (await isConfiguredInputGroup(ctx.db, forwardedOrigin)));
      if (configuredInput) {
        await ingestTelegramAcademicMessage({
          db: ctx.db,
          bot,
          env,
          message: ctx.message,
          updateId: update?.update_id ?? null,
          notifyOwnerChatOnAutoInsert: false,
        });
      } else if (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env)) {
        return ctx.reply(
          '⚠️ لم تتم معالجة هذا الملف لأن المجموعة الحالية غير مسجلة كمصدر إدخال. اربط المجموعة من إعدادات مدير المحتوى ثم أعد إرسال الملف.',
          { parse_mode: 'HTML' },
        );
      }
      return null;
    }

    if (isDedicatedContentManagerMode(env)) {
      if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
        const denied = buildUnauthorizedContentManagerNotice();
        return ctx.reply(denied.text, { reply_markup: denied.reply_markup, parse_mode: 'HTML' });
      }
    }

    const isAdminCaller = await isWorkerAdminOrOwner(ctx.db, ctx.from?.id, env);

    if (ctx.userData?.cm_waiting_secret_name && (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
      const secretName = ctx.userData.cm_waiting_secret_name;
      ctx.userData.cm_waiting_secret_name = null;
      if (ctx.message?.message_id && bot?.deleteMessage) {
        await bot.deleteMessage(ctx.chatId, ctx.message.message_id).catch(() => {});
      }
      try {
        const saved = await setSingleCollegeSecret(ctx.db, env, secretName, String(ctx.text || '').trim());
        const screen = await buildAiConfigScreen(ctx.db, ctx.from, env);
        return ctx.reply(
          `✅ <b>تم حفظ وتشفير مفتاح ${saved.name} بنجاح!</b> (<code>${saved.masked}</code>)\n\n${screen.text}`,
          { reply_markup: screen.reply_markup, parse_mode: 'HTML' },
        );
      } catch {
        return ctx.reply('⚠️ تعذر حفظ المفتاح؛ تأكد من أنه غير فارغ ثم حاول مرة أخرى.', {
          reply_markup: { inline_keyboard: [[{ text: '🤖 إعدادات الذكاء الاصطناعي', callback_data: 'cm_ai' }]] },
          parse_mode: 'HTML',
        });
      }
    }

    if (ctx.userData?.cm_waiting_input_channel && (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
      ctx.userData.cm_waiting_input_channel = false;
      const fwdChat =
        ctx.message?.forward_from_chat || ctx.message?.forward_origin?.chat || ctx.message?.forward_origin?.sender_chat || ctx.message?.sender_chat;
      const targetId = fwdChat?.id
        ? String(fwdChat.id)
        : fwdChat?.username
          ? `@${fwdChat.username}`
          : String(ctx.text || '').trim();
      const res = await registerAuthorizedInputSource(ctx.db, env, {
        ownerId: ctx.from.id,
        chatId: targetId,
        chatTitle: fwdChat?.title || null,
        chatType: fwdChat?.type || 'channel',
      });
      const menu = await buildChannelsConfigScreen(ctx.db, ctx.from, env);
      return ctx.reply(`${res.text}\n\n${menu.text}`, {
        reply_markup: menu.reply_markup,
        parse_mode: 'HTML',
      });
    }

    if (isAdminCaller && (await hasActiveDualUploadTextPrompt(ctx.db, ctx.chatId, ctx.userData))) {
      return handleDualUploadNewFolderText(ctx, ctx.text, bot, env);
    }
    if (!isDedicatedContentManagerMode(env)) {
      if (ctx.userData?.ai_chat) {
        ctx.userData.ai_chat = false;
        const result = await answerWorkerAi(ctx.db, ctx.from, ctx.text, env);
        return ctx.reply(result.text, { parse_mode: 'HTML' });
      }
      if (ctx.userData?.library_search) {
        ctx.userData.library_search = false;
        const result = await findWorkerResources(ctx.db, ctx.from, ctx.text);
        return ctx.reply(result.text, { reply_markup: result.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.contact_message) {
        ctx.userData.contact_message = false;
        const result = await submitWorkerContactMessage(ctx.db, ctx.from, ctx.text);
        return ctx.reply(result.text, { reply_markup: result.reply_markup, parse_mode: 'HTML' });
      }
    }

    if (isAdminCaller) {
      const isStrictOwner = await isStrictPlatformOwner(ctx.db, ctx.from?.id, env);

      if (ctx.userData?.admin_folder_new_parent !== undefined && ctx.userData?.admin_folder_new_parent !== null) {
        const pid = Number(ctx.userData.admin_folder_new_parent) || 0;
        const cleanName = String(ctx.text ?? '').trim();
        if (!cleanName) return ctx.reply('⚠️ يرجى إرسال اسم صالح للقسم.');
        ctx.userData.admin_folder_new_name = cleanName;
        const picker = buildWorkerFolderTypePicker(pid, cleanName);
        return ctx.reply(picker.text, { reply_markup: picker.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_folder_rename) {
        const fid = Number(ctx.userData.admin_folder_rename);
        ctx.userData.admin_folder_rename = null;
        await renameWorkerFolder(ctx.db, ctx.from, fid, ctx.text);
        const menu = await buildWorkerAdminFolders(ctx.db, ctx.from, fid);
        return ctx.reply(`✅ تم تحديث اسم القسم.\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_msg_reply) {
        const mid = Number(ctx.userData.admin_msg_reply);
        ctx.userData.admin_msg_reply = null;
        const res = await replyWorkerMessage(ctx.db, ctx.from, mid, ctx.text, bot);
        const menu = await buildWorkerMessages(ctx.db, ctx.from);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_news_new) {
        ctx.userData.admin_news_new = false;
        const res = await createWorkerNewsItem(ctx.db, ctx.from, ctx.text);
        const menu = await buildWorkerNewsAdmin(ctx.db, ctx.from);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_notify_audience) {
        const audience = ctx.userData.admin_notify_audience;
        ctx.userData.admin_notify_audience = null;
        const res = await sendWorkerBroadcastNotification(ctx.db, ctx.from, ctx.text, audience, bot);
        const menu = await buildWorkerNotificationsAdmin(ctx.db, ctx.from);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_topic_new) {
        ctx.userData.admin_topic_new = false;
        await createWorkerTopicItem(ctx.db, ctx.from, ctx.text);
        const menu = await buildWorkerTopicsAdmin(ctx.db, ctx.from);
        return ctx.reply(`✅ تم إنشاء الموضوع.\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_set_edit && isStrictOwner) {
        const key = ctx.userData.admin_set_edit;
        ctx.userData.admin_set_edit = null;
        await saveWorkerSetting(ctx.db, ctx.from, key, ctx.text, env);
        const menu = await buildWorkerSettingsAdmin(ctx.db, ctx.from, env);
        return ctx.reply(`✅ تم حفظ الإعداد.\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_add_new && isStrictOwner) {
        ctx.userData.admin_add_new = false;
        const res = await addWorkerNewAdmin(ctx.db, ctx.from, ctx.message || ctx.text, env);
        const menu = await buildWorkerAdmins(ctx.db, ctx.from, env);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_archive_set_channel && isStrictOwner) {
        ctx.userData.admin_archive_set_channel = false;
        const res = await saveWorkerArchiveChannel(ctx.db, ctx.from, ctx.message || ctx.text, bot, env);
        const menu = await buildWorkerArchiveAdmin(ctx.db, ctx.from, env, bot);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_archive_import && isStrictOwner) {
        const res = await importWorkerArchiveInput(ctx.db, ctx.from, ctx.message, bot, env);
        return ctx.reply(res.text, { reply_markup: res.reply_markup, parse_mode: 'HTML' });
      }

      // Owner: auto-ingest messages/posts forwarded from ANY external channel (even without bot admin membership)
      // or direct links / batch headers via the AI Content Management Pipeline
      const isBatchHeader = /^(?:#دفعة|#سياق|دفعة\s*:|سياق\s*:|batch\s*:)/i.test(String(ctx.text || '').trim());
      if (
        isStrictOwner &&
        (isDedicatedContentManagerMode(env) ||
          isForwardedMessage(ctx.message) ||
          extractFirstUrlFromMessage(ctx.message) ||
          isBatchHeader)
      ) {
        const ing = await ingestTelegramAcademicMessage({
          db: ctx.db,
          bot,
          env,
          message: ctx.message,
          updateId: update?.update_id ?? null,
          notifyOwnerChatOnAutoInsert: true,
        });
        if (ing?.status === 'batch_context_updated') {
          return ctx.reply(
            `📌 <b>تم ضبط السياق الأكاديمي للدفعة الحالية:</b>\n<code>${String(ing.contextText || '')}</code>\n\nأرسل أو وجّه ملفات الدفعة الآن ليتم تصنيفها وإدراجها تلقائياً وفق هذا التسلسل.`,
            { parse_mode: 'HTML' },
          );
        }
        if (ing?.status === 'duplicate') {
          return ctx.reply(`♻️ <b>تم تخطي مورد مكرر:</b> <code>${String(ing.existingTitle || '')}</code>`, {
            parse_mode: 'HTML',
          });
        }
        if (ing?.status === 'ignored_archive_self') {
          return ctx.reply(
            'ℹ️ هذا المنشور وارد من <b>قناة الأرشيف المفصولة</b>.\nقناة الأرشيف مخصصة للأرشفة والنسخ الاحتياطي فقط؛ لاسترداد محتواها افتح «🗄 أرشيف القناة ⬅️ 📥 استيراد من القناة».',
            { parse_mode: 'HTML' },
          );
        }
        return null;
      }

      // Secondary admins with content/folder permissions can use the manual upload wizard for forwards/links
      const canManualUpload =
        !isStrictOwner &&
        ((await hasPermission(ctx.db, ctx.from?.id, 'can_content')) ||
          (await hasPermission(ctx.db, ctx.from?.id, 'can_folders')));
      if (canManualUpload && (isForwardedMessage(ctx.message) || extractFirstUrlFromMessage(ctx.message))) {
        const channelTarget = await resolveWorkerArchiveChannelAsync(ctx.db, env);
        const wiz = await startInteractiveUploadWizard({
          bot,
          message: ctx.message,
          channelTarget,
          db: ctx.db,
          env,
        });
        if (wiz.ok) {
          const sent = await ctx.reply(wiz.summaryText, {
            parse_mode: 'HTML',
            reply_markup: wiz.replyMarkup,
          });
          if (sent?.message_id && wiz.session) {
            wiz.session.statusMessageId = sent.message_id;
            await saveUploadSession(ctx.db, wiz.session);
          }
          return sent;
        }
      }
    }

    return ctx.reply('ℹ️ استخدم أزرار MEDBOT للتنقل، أو /search للبحث داخل الموارد.', {
      reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
    });
  };

  handlers.media = async (ctx) => {
    if (ctx.message?.chat?.type && ctx.message.chat.type !== 'private') {
      const forwardedOrigin = ctx.message?.forward_from_chat || ctx.message?.forward_origin?.chat || ctx.message?.forward_origin?.sender_chat || null;
      const configuredInput = isDedicatedContentManagerMode(env) || (await isConfiguredInputGroup(ctx.db, ctx.message.chat)) || (forwardedOrigin && (await isConfiguredInputGroup(ctx.db, forwardedOrigin)));
      if (configuredInput) {
        await ingestTelegramAcademicMessage({
          db: ctx.db,
          bot,
          env,
          message: ctx.message,
          updateId: update?.update_id ?? null,
          notifyOwnerChatOnAutoInsert: false,
        });
      } else if (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env)) {
        return ctx.reply(
          '⚠️ لم تتم معالجة هذا الملف لأن المجموعة الحالية غير مسجلة كمصدر إدخال. اربط المجموعة من إعدادات مدير المحتوى ثم أعد إرسال الملف.',
          { parse_mode: 'HTML' },
        );
      }
      return null;
    }

    if (isDedicatedContentManagerMode(env)) {
      if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
        const denied = buildUnauthorizedContentManagerNotice();
        return ctx.reply(denied.text, { reply_markup: denied.reply_markup, parse_mode: 'HTML' });
      }
    }

    if (ctx.userData?.cm_waiting_input_channel && (await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) {
      ctx.userData.cm_waiting_input_channel = false;
      const fwdChat =
        ctx.message?.forward_from_chat || ctx.message?.forward_origin?.chat || ctx.message?.forward_origin?.sender_chat || ctx.message?.sender_chat;
      if (fwdChat?.id || fwdChat?.username) {
        const res = await registerAuthorizedInputSource(ctx.db, env, {
          ownerId: ctx.from.id,
          chatId: fwdChat.id ? String(fwdChat.id) : `@${fwdChat.username}`,
          chatTitle: fwdChat.title || null,
          chatType: fwdChat.type || 'channel',
        });
        const menu = await buildChannelsConfigScreen(ctx.db, ctx.from, env);
        return ctx.reply(`${res.text}\n\n${menu.text}`, {
          reply_markup: menu.reply_markup,
          parse_mode: 'HTML',
        });
      }
    }

    if (!isDedicatedContentManagerMode(env) && ctx.userData?.contribution_folder) {
      const result = await handleWorkerContributionMedia(ctx.db, ctx.from, ctx.message, ctx.userData.contribution_folder);
      ctx.userData.contribution_folder = null;
      return ctx.reply(result.text, { parse_mode: 'HTML' });
    }

    const isAdminCaller = await isWorkerAdminOrOwner(ctx.db, ctx.from?.id, env);
    if (isAdminCaller) {
      const isStrictOwner = await isStrictPlatformOwner(ctx.db, ctx.from?.id, env);

      if (ctx.userData?.admin_archive_set_channel && isStrictOwner) {
        ctx.userData.admin_archive_set_channel = false;
        const res = await saveWorkerArchiveChannel(ctx.db, ctx.from, ctx.message, bot, env);
        const menu = await buildWorkerArchiveAdmin(ctx.db, ctx.from, env, bot);
        return ctx.reply(`${res.text}\n\n${menu.text}`, { reply_markup: menu.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_archive_import && isStrictOwner) {
        const res = await importWorkerArchiveInput(ctx.db, ctx.from, ctx.message, bot, env);
        return ctx.reply(res.text, { reply_markup: res.reply_markup, parse_mode: 'HTML' });
      }
      if (ctx.userData?.admin_upload_folder) {
        const fid = Number(ctx.userData.admin_upload_folder);
        const result = await uploadWorkerAdminMedia(ctx.db, ctx.from, ctx.message, fid, bot, env);
        return ctx.reply(result.text, { reply_markup: result.reply_markup, parse_mode: 'HTML' });
      }

      // Owner: automatically ingest any uploaded or forwarded media (including from ANY external channel
      // where the bot is NOT an admin) via the AI Content Management Pipeline
      if (isStrictOwner) {
        const ing = await ingestTelegramAcademicMessage({
          db: ctx.db,
          bot,
          env,
          message: ctx.message,
          updateId: update?.update_id ?? null,
          notifyOwnerChatOnAutoInsert: true,
        });
        if (ing?.status === 'duplicate') {
          return ctx.reply(`♻️ <b>تم تخطي ملف مكرر:</b> <code>${String(ing.existingTitle || '')}</code>`, {
            parse_mode: 'HTML',
          });
        }
        if (ing?.status === 'ignored_archive_self') {
          return ctx.reply(
            'ℹ️ هذا الملف وارد من <b>قناة الأرشيف المفصولة</b>.\nلاسترداده إلى البوت افتح «🗄 أرشيف القناة ⬅️ 📥 استيراد من القناة».',
            { parse_mode: 'HTML' },
          );
        }
        return null;
      }

      // Secondary admins with content/folder permissions can use the manual upload wizard
      const canManualUpload =
        (await hasPermission(ctx.db, ctx.from?.id, 'can_content')) ||
        (await hasPermission(ctx.db, ctx.from?.id, 'can_folders'));
      if (canManualUpload) {
        const channelTarget = await resolveWorkerArchiveChannelAsync(ctx.db, env);
        const wiz = await startInteractiveUploadWizard({
          bot,
          message: ctx.message,
          channelTarget,
          db: ctx.db,
          env,
        });
        if (wiz.ok) {
          const sent = await ctx.reply(wiz.summaryText, {
            parse_mode: 'HTML',
            reply_markup: wiz.replyMarkup,
          });
          if (sent?.message_id && wiz.session) {
            wiz.session.statusMessageId = sent.message_id;
            await saveUploadSession(ctx.db, wiz.session);
          }
          return sent;
        }
      }
    }

    return ctx.reply('ℹ️ لرفع مساهمة طلابية، اختر أولاً «📤 المساهمات» من القائمة الرئيسية وحدد القسم المسموح، ثم أرسل الملف.', {
      reply_markup: { inline_keyboard: [[{ text: '🏠 الرئيسية', callback_data: 'home' }]] },
    });
  };

  const dispatch = createWorkerTelegramDispatcher({ bot, db: env.DB, handlers });
  try {
    return await dispatch(update);
  } catch (err) {
    lastWorkerError = String(err?.message || err);
    await run(
      env.DB,
      "INSERT INTO settings(key,value) VALUES('last_worker_error',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [lastWorkerError.slice(0, 500)],
    ).catch(() => {});
    // Acknowledge update so a transient handler error never blocks Telegram's webhook queue
    return null;
  }
}

async function webhookResponse(request, env) {
  if (!env.DB) return json({ ok: false, error: 'd1_not_configured' }, 503);
  try {
    await ensureWorkerSchema(env.DB);
  } catch (err) {
    lastWorkerError = `schema_init_failed: ${err?.message || err}`;
    return json({ ok: false, error: 'd1_schema_init_failed' }, 503);
  }
  const idempotency = createD1TelegramIdempotencyStore(env.DB);
  const runtimeEnv = {
    ...env,
    PLATFORM_DB: env.PLATFORM_DB || env.DB,
    COLLEGE_ID: env.COLLEGE_ID || 'default',
    REQUEST_URL: request.url,
  };
  return handleTelegramWebhook(request, { env: runtimeEnv, idempotency, dispatch: dispatchTelegramUpdate });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) return healthResponse(env);
    if (request.method === 'GET' && url.pathname === '/telegram/status') {
      let tables = 0;
      let d1Error = null;
      let storedError = lastWorkerError;
      if (env.DB) {
        try {
          await ensureWorkerSchema(env.DB);
          const row = await get(env.DB, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'");
          tables = Number(row?.[0] ?? 0);
          if (!storedError) {
            const errRow = await get(env.DB, "SELECT value FROM settings WHERE key = 'last_worker_error'").catch(() => null);
            if (errRow?.[0]) storedError = String(errRow[0]);
          }
        } catch (err) {
          d1Error = String(err?.message || err);
        }
      }
      return json({
        ok: Boolean(env.DB) && !d1Error,
        mode: isDedicatedContentManagerMode(env)
          ? 'dedicated_ai_content_manager'
          : 'single_college_medbot_with_ai_content_manager',
        bot_token_configured: Boolean(env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN),
        webhook_secret_configured: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        admin_id_configured: Boolean(env.ADMIN_ID),
        d1_tables: tables,
        d1_error: d1Error,
        last_error: storedError,
      });
    }
    if (url.pathname === '/backup/latest') return backupEndpoint(request, env);
    if (url.pathname === '/telegram/webhook') return webhookResponse(request, env);
    if (url.pathname === '/storage/status') {
      return json({
        ok: Boolean(env.FILES),
        storage: env.FILES ? 'r2' : 'unconfigured',
        adapter: env.FILES ? Boolean(createR2Storage(env.FILES)) : false,
      });
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },
};

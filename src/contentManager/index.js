/**
 * Dedicated AI Content Management System — Public Entrypoint & Update Router.
 */

import { get, run } from '../db/d1/core.js';
import {
  deleteSingleCollegeSecret,
  validateAiSecretName,
} from '../security/workerSecretVault.js';
import {
  assertOwnerStructureAuthorization,
  CONTENT_MANAGER_SCHEMA_STATEMENTS,
  ensureContentManagerSchema,
  isStrictPlatformOwner,
  normalizeAcademicToken,
  ownerCreateAcademicHierarchyChain,
  ownerDeleteAcademicFolder,
  ownerRenameAcademicFolder,
  recordContentManagerAudit,
  resolveOwnerTelegramId,
  StructurePermissionError,
} from './schema.js';
import {
  AUTO_INSERT_CONFIDENCE_THRESHOLD,
  BILINGUAL_ACADEMIC_LEXICON,
  buildCleanAcademicTitle,
  buildProposedHierarchySegments,
  classifyAcademicResource,
  classifyBatchWithAi,
  computeResourceContentHash,
  detectFileTypeFromNameAndMime,
  detectResourceSequenceAndRevision,
  extractBilingualAcademicFacets,
  extractTelegramResourceDescriptor,
  loadAuthoritativeFolderTree,
  matchExistingHierarchyDeterministically,
  toStorageFileType,
} from './classifier.js';
import {
  executeOwnerApprovalDecision,
  findDuplicateResource,
  ingestTelegramAcademicMessage,
  ingestTelegramBatch,
  insertAndArchiveClassifiedResource,
  isArchiveChannelChat,
  isAuthorizedInputSource,
  isOwnArchiveMessage,
  normalizeChatIdentifier,
  registerAuthorizedInputSource,
  resolveOrUpdateBatchContext,
  retryFailedIngestionJobs,
  sendOwnerApprovalNotification,
} from './pipeline.js';
import {
  buildAiConfigScreen,
  buildApprovalExistingFolderPicker,
  buildApprovalJobDetailScreen,
  buildAuditLogsScreen,
  buildAutoInsertedScreen,
  buildChannelsConfigScreen,
  buildContentManagerHome,
  buildContentManagerStatsScreen,
  buildDuplicatesReportScreen,
  buildFailedJobsScreen,
  buildPendingApprovalsScreen,
  buildUnauthorizedContentManagerNotice,
  getContentManagerStats,
} from './ui.js';

export {
  assertOwnerStructureAuthorization,
  AUTO_INSERT_CONFIDENCE_THRESHOLD,
  BILINGUAL_ACADEMIC_LEXICON,
  buildAiConfigScreen,
  buildApprovalExistingFolderPicker,
  buildApprovalJobDetailScreen,
  buildAuditLogsScreen,
  buildAutoInsertedScreen,
  buildChannelsConfigScreen,
  buildCleanAcademicTitle,
  buildContentManagerHome,
  buildContentManagerStatsScreen,
  buildDuplicatesReportScreen,
  buildFailedJobsScreen,
  buildPendingApprovalsScreen,
  buildProposedHierarchySegments,
  buildUnauthorizedContentManagerNotice,
  classifyAcademicResource,
  classifyBatchWithAi,
  computeResourceContentHash,
  CONTENT_MANAGER_SCHEMA_STATEMENTS,
  detectFileTypeFromNameAndMime,
  detectResourceSequenceAndRevision,
  ensureContentManagerSchema,
  executeOwnerApprovalDecision,
  extractBilingualAcademicFacets,
  extractTelegramResourceDescriptor,
  findDuplicateResource,
  getContentManagerStats,
  ingestTelegramAcademicMessage,
  ingestTelegramBatch,
  insertAndArchiveClassifiedResource,
  isArchiveChannelChat,
  isAuthorizedInputSource,
  isOwnArchiveMessage,
  isStrictPlatformOwner,
  loadAuthoritativeFolderTree,
  matchExistingHierarchyDeterministically,
  normalizeAcademicToken,
  normalizeChatIdentifier,
  ownerCreateAcademicHierarchyChain,
  ownerDeleteAcademicFolder,
  ownerRenameAcademicFolder,
  recordContentManagerAudit,
  registerAuthorizedInputSource,
  resolveOrUpdateBatchContext,
  resolveOwnerTelegramId,
  retryFailedIngestionJobs,
  sendOwnerApprovalNotification,
  StructurePermissionError,
  toStorageFileType,
};

/**
 * Determine whether the bot is operating in Dedicated Content Manager Mode
 * (exclusive mode without student menus).
 *
 * Defaults to `false` so the full MEDBOT platform (student interface, library,
 * AI assistant, news, contributions, multi-college architecture, and complete
 * admin dashboard) is active while the AI Content Management System is
 * integrated seamlessly into the Owner Dashboard and Input Channel pipeline.
 */
export function isDedicatedContentManagerMode(env = {}) {
  const flag = String(env?.DEDICATED_CONTENT_MANAGER ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1';
}

/**
 * Handle `channel_post` and `edited_channel_post` updates for the Content Manager.
 */
export async function handleContentManagerChannelPost(update, { db, bot, env = {} }) {
  await ensureContentManagerSchema(db);
  const channelPost = update?.channel_post || update?.edited_channel_post;
  if (!channelPost || !channelPost.chat?.id) return null;

  const postText = String(channelPost.text || channelPost.caption || '').trim();

  // 1. Support `/connect_archive` inside the Archive Channel (strictly separated from Input Channel)
  if (/^\/(connect_archive|link_archive)\b/i.test(postText)) {
    const chId = String(channelPost.chat.id);
    const chUser = channelPost.chat.username ? `@${channelPost.chat.username}`.toLowerCase() : '';
    const inputRow = await get(db, "SELECT value FROM settings WHERE key = 'input_channel_id' LIMIT 1").catch(() => null);
    const configuredInput = normalizeChatIdentifier(
      inputRow?.[0] || env?.INPUT_CHANNEL_ID || env?.MEDBOT_INPUT_CHANNEL || '',
    ).toLowerCase();
    if (configuredInput && (configuredInput === chId.toLowerCase() || (chUser && configuredInput === chUser))) {
      if (bot?.sendMessage) {
        await bot
          .sendMessage(
            channelPost.chat.id,
            '⚠️ <b>تعذر ربط هذه القناة كقناة أرشيف!</b>\nهذه القناة مربوطة حالياً كقناة إدخال داتا؛ يجب فصل قناة الأرشيف لتقوم بوظيفتها فقط.',
          )
          .catch(() => {});
      }
      return { ok: false, status: 'archive_input_conflict', channelId: chId };
    }
    await run(
      db,
      "INSERT INTO settings(key,value) VALUES('archive_channel_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [chId],
    ).catch(() => {});
    // Ensure archive channel is never listed as an ingestion source
    await run(db, 'DELETE FROM ingestion_sources WHERE LOWER(chat_id) = ?', [chId.toLowerCase()]).catch(() => {});
    if (bot?.sendMessage) {
      await bot
        .sendMessage(
          channelPost.chat.id,
          `✅ <b>تم ربط هذه القناة كقناة أرشيف واسترداد سحابي رسمية لبوت MEDBOT!</b>\n📡 معرّف القناة: <code>${chId}</code>\n\n🗄 <i>هذه القناة مخصصة للأرشفة والنسخ الاحتياطي فقط ولن تُستخدم كقناة إدخال داتا.</i>`,
        )
        .catch(() => {});
    }
    return { ok: true, status: 'archive_channel_connected', channelId: chId };
  }

  // 2. Support `/connect_input` inside an Input Channel (reject if it is the Archive Channel)
  if (/^\/(connect_input|link_input)\b/i.test(postText)) {
    const chId = String(channelPost.chat.id);
    if (await isArchiveChannelChat(db, channelPost.chat, env)) {
      if (bot?.sendMessage) {
        await bot
          .sendMessage(
            channelPost.chat.id,
            '⚠️ <b>لا يمكن ربط قناة الأرشيف كقناة إدخال!</b>\nقناة الأرشيف مخصصة للأرشفة والاسترداد فقط. استخدم قناة أخرى للاستقبال أو وجّه الملفات للبوت مباشرةً.',
          )
          .catch(() => {});
      }
      return { ok: false, status: 'archive_input_conflict', channelId: chId };
    }
    const ownerId = (await resolveOwnerTelegramId(db, env)) || Number(env?.ADMIN_ID || 1);
    const collegeId = String(env?.COLLEGE_ID || 'default');
    await run(
      db,
      `INSERT INTO ingestion_sources (college_id, chat_id, chat_title, chat_type, enabled, added_by)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(college_id, chat_id) DO UPDATE SET chat_title = excluded.chat_title, enabled = 1`,
      [collegeId, chId, channelPost.chat.title || null, channelPost.chat.type || 'channel', ownerId],
    ).catch(() => {});
    await run(
      db,
      "INSERT INTO settings(key, value) VALUES('input_channel_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [chId],
    ).catch(() => {});
    if (bot?.sendMessage) {
      await bot
        .sendMessage(
          channelPost.chat.id,
          `✅ <b>تم ربط هذه القناة كقناة إدخال واستقبال داتا أكاديمية لبوت MEDBOT!</b>\n📡 معرّف القناة: <code>${chId}</code>\n\nيمكنك الآن إرسال أو توجيه دفعات الملفات من أي قناة إلى هنا ليتم تصنيفها وإدراجها وأرشفتها تلقائياً.`,
        )
        .catch(() => {});
    }
    return { ok: true, status: 'input_channel_connected', channelId: chId };
  }

  // 3. Strict Archive Channel Isolation: NEVER ingest any post arriving inside the Archive Channel
  if (await isArchiveChannelChat(db, channelPost.chat, env)) {
    return { ok: false, status: 'ignored_archive_channel', reason: 'archive_channel_is_archive_only' };
  }

  // Ignore edited_channel_post to avoid duplicate re-ingestion on caption tweaks
  if (update?.edited_channel_post) {
    return { ok: true, status: 'ignored_edit' };
  }

  // 4. Ingest the channel post through the AI Content Management Pipeline
  return ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: channelPost,
    updateId: update?.update_id ?? null,
    notifyOwnerChatOnAutoInsert: false,
  });
}

/**
 * Handle Content Manager callback queries (`cm_*`).
 */
export async function handleContentManagerCallback(ctx, bot, env = {}) {
  const data = String(ctx.data || '');
  const db = ctx.db;

  if (!(await isStrictPlatformOwner(db, ctx.from?.id, env))) {
    await ctx.answer();
    const denied = buildUnauthorizedContentManagerNotice();
    return ctx.editMessageText(denied.text, {
      reply_markup: denied.reply_markup,
      parse_mode: 'HTML',
    });
  }

  if (data === 'cm_home') {
    const screen = await buildContentManagerHome(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_stats') {
    const screen = await buildContentManagerStatsScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_inserted') {
    const screen = await buildAutoInsertedScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_approvals' || data === 'cm_batch_queue') {
    const screen = await buildPendingApprovalsScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_view:')) {
    const jobId = Number(data.split(':')[1]);
    const screen = await buildApprovalJobDetailScreen(db, ctx.from, jobId, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_pick:')) {
    const parts = data.split(':');
    const jobId = Number(parts[1]);
    const parentId = Number(parts[2]) || 0;
    const screen = await buildApprovalExistingFolderPicker(db, ctx.from, jobId, parentId, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_route:')) {
    const parts = data.split(':');
    const jobId = Number(parts[1]);
    const folderId = Number(parts[2]);
    const res = await executeOwnerApprovalDecision(db, bot, env, {
      ownerId: ctx.from.id,
      jobId,
      action: 'route_existing',
      targetFolderId: folderId,
    });
    await ctx.answer();
    return ctx.editMessageText(res.text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '⏳ طابور الموافقات', callback_data: 'cm_approvals' }],
          [{ text: '🏠 لوحة التحكم', callback_data: 'cm_home' }],
        ],
      },
      parse_mode: 'HTML',
    });
  }

  if (
    data.startsWith('cm_app_create:') ||
    data.startsWith('cm_app_batch_create:') ||
    data.startsWith('cm_app_postpone:') ||
    data.startsWith('cm_app_reject:')
  ) {
    const jobId = Number(data.split(':')[1]);
    const action = data.startsWith('cm_app_batch_create:')
      ? 'approve_batch_create'
      : data.startsWith('cm_app_create:')
        ? 'approve_create'
        : data.startsWith('cm_app_postpone:')
          ? 'postpone'
          : 'reject';

    const res = await executeOwnerApprovalDecision(db, bot, env, {
      ownerId: ctx.from.id,
      jobId,
      action,
    });
    await ctx.answer();
    return ctx.editMessageText(res.text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '⏳ طابور الموافقات', callback_data: 'cm_approvals' }],
          [{ text: '🏠 لوحة التحكم', callback_data: 'cm_home' }],
        ],
      },
      parse_mode: 'HTML',
    });
  }

  if (data === 'cm_duplicates') {
    const screen = await buildDuplicatesReportScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_failed') {
    const screen = await buildFailedJobsScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_retry_failed') {
    const res = await retryFailedIngestionJobs(db, bot, env, { ownerId: ctx.from.id });
    const screen = await buildFailedJobsScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(`${res.text}\n\n${screen.text}`, {
      reply_markup: screen.reply_markup,
      parse_mode: 'HTML',
    });
  }

  if (data === 'cm_channels') {
    const screen = await buildChannelsConfigScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_set_input') {
    ctx.userData.cm_waiting_input_channel = true;
    await ctx.answer();
    return ctx.editMessageText(
      '📥 <b>ربط قناة أو مجموعة إدخال جديدة</b>\n\n' +
        'أرسل الآن معرّف القناة (مثل <code>@my_input_channel</code> أو <code>-1001234567890</code>)، أو قم بتوجيه (Forward) أي رسالة من قناة الإدخال إلى هنا مباشرةً:\n' +
        '<i>أو اكتب الأمر <code>/connect_input</code> داخل القناة نفسها.</i>',
      {
        reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'cm_channels' }]] },
        parse_mode: 'HTML',
      },
    );
  }

  if (data === 'cm_toggle_strict_input') {
    const row = await get(db, "SELECT value FROM settings WHERE key = 'input_strict_whitelist' LIMIT 1").catch(() => null);
    const next = String(row?.[0] ?? '0') === '1' ? '0' : '1';
    await run(
      db,
      "INSERT INTO settings(key, value) VALUES('input_strict_whitelist', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [next],
    );
    const screen = await buildChannelsConfigScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_ai') {
    const screen = await buildAiConfigScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_key_set:')) {
    const rawKeyName = data.slice('cm_key_set:'.length);
    try {
      const validName = validateAiSecretName(rawKeyName);
      ctx.userData.cm_waiting_secret_name = validName;
      await ctx.answer();
      return ctx.editMessageText(
        `🔑 <b>إعداد وتشفير مفتاح ${validName}</b>\n\n` +
          `أرسل الآن قيمة المفتاح في رسالة نصية مباشرة.\n` +
          `🛡 <i>سيتم حذف رسالتك تلقائياً وتشفير المفتاح بـ AES-256-GCM داخل قاعدة البيانات.</i>`,
        {
          reply_markup: { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'cm_ai' }]] },
          parse_mode: 'HTML',
        },
      );
    } catch {
      await ctx.answer();
      return null;
    }
  }

  if (data.startsWith('cm_key_del:')) {
    const rawKeyName = data.slice('cm_key_del:'.length);
    try {
      const validName = validateAiSecretName(rawKeyName);
      await deleteSingleCollegeSecret(db, validName);
    } catch {
      // Ignore invalid name
    }
    const screen = await buildAiConfigScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data === 'cm_logs') {
    const screen = await buildAuditLogsScreen(db, ctx.from, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  return null;
}

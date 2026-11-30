/**
 * Dedicated AI Content Management System — Ingestion Pipeline, Duplicate Guard,
 * Auto-Insertion, Archive Sync, and Owner Approval Executor.
 */

import { all, get, run } from '../db/d1/core.js';
import { addContent } from '../db/d1/registry.js';
import {
  decodeArchiveMeta,
  publishResourceToWorkerArchive,
  resolveWorkerArchiveChannel,
  resolveWorkerArchiveChannelAsync,
} from '../telegram/workerAdmin.js';
import {
  assertOwnerStructureAuthorization,
  ensureContentManagerSchema,
  isStrictPlatformOwner,
  normalizeAcademicToken,
  ownerCreateAcademicHierarchyChain,
  recordContentManagerAudit,
  resolveOwnerTelegramId,
} from './schema.js';
import {
  classifyAcademicResource,
  classifyBatchWithAi,
  computeResourceContentHash,
  detectResourceSequenceAndRevision,
  extractTelegramResourceDescriptor,
  loadAuthoritativeFolderTree,
  toStorageFileType,
} from './classifier.js';
import {
  buildMissingSegmentsFromParent,
  inferFolderSemanticRole,
  isGlobalReferenceResource,
  isMediaCompatibleWithFolder,
  resolveAcademicHierarchyFromTree,
} from './taxonomy.js';

function scopedBatchContextKey(collegeId, chatId) {
  const cid = String(collegeId || 'default');
  return cid === 'default' ? String(chatId) : `${cid}::${String(chatId)}`;
}

const BATCH_WINDOW_MS = 10 * 60 * 1000; // 10 minutes batch window

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// Telegram sendMessage has a 4096-character limit. Keep chunks below it and
// prefer line boundaries so long source captions remain readable and complete.
function splitTelegramText(value, maxLength = 3500) {
  let remaining = String(value ?? '').trim();
  const chunks = [];
  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf('\n', maxLength);
    if (cut < Math.floor(maxLength * 0.5)) cut = maxLength;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Normalize a Telegram channel/group identifier (`-100...` or `@username`).
 */
export function normalizeChatIdentifier(raw) {
  return resolveWorkerArchiveChannel({ MEDBOT_ARCHIVE_CHANNEL: String(raw ?? '').trim() });
}

/**
 * Check whether a Telegram chat object (or chatId/username) matches the
 * configured Archive Channel. The Archive Channel is strictly isolated to
 * archiving/backup/restore only and must never act as an input ingestion source.
 */
export async function isArchiveChannelChat(db, chat, env = {}) {
  if (!chat || typeof chat !== 'object') return false;
  const archiveChannel = (await resolveWorkerArchiveChannelAsync(db, env)).toLowerCase();
  if (!archiveChannel) return false;
  const chatId = String(chat.id ?? '').toLowerCase();
  const chatUsername = chat.username ? `@${chat.username}`.toLowerCase() : '';
  if (chatId && archiveChannel === chatId) return true;
  if (chatUsername && archiveChannel === chatUsername) return true;
  return false;
}

/**
 * Check if a message/post originated from the bot's own Archive Channel or carries
 * MEDBOT archive metadata (Self-Ingestion Loop Prevention).
 */
export async function isOwnArchiveMessage(db, message, env = {}) {
  if (!message || typeof message !== 'object') return false;
  const textAndCaption = `${message.text || ''}\n${message.caption || ''}`;
  if (decodeArchiveMeta(textAndCaption, message)) return true;
  if (/MEDBOT_META:|أرشيف موارد منصة MEDBOT|بطاقة فهرسة قسم دراسي — MEDBOT|medbot-cloud-backup\.json/i.test(textAndCaption)) {
    return true;
  }

  const archiveChannel = await resolveWorkerArchiveChannelAsync(db, env);
  if (!archiveChannel) return false;

  const chatId = String(message.chat?.id ?? '');
  const chatUsername = message.chat?.username ? `@${message.chat.username}`.toLowerCase() : '';
  const fwdChatId = String(
    message.forward_from_chat?.id ||
      message.forward_origin?.chat?.id ||
      message.forward_origin?.sender_chat?.id ||
      '',
  );
  const fwdUsername = (
    message.forward_from_chat?.username ||
    message.forward_origin?.chat?.username ||
    message.forward_origin?.sender_chat?.username ||
    ''
  ).toLowerCase();

  const normArchive = archiveChannel.toLowerCase();
  if (chatId && normArchive === chatId) return true;
  if (chatUsername && normArchive === chatUsername) return true;
  if (fwdChatId && normArchive === fwdChatId) return true;
  if (fwdUsername && normArchive === `@${fwdUsername}`) return true;

  return false;
}

/**
 * Check whether an incoming chat/channel is an authorized input source.
 *
 * Supports:
 *  - Platform Owner private chat (`chat.type === 'private'` and `from.id === ownerId`)
 *  - Configured primary input channel (`env.INPUT_CHANNEL_ID`, `env.MEDBOT_INPUT_CHANNEL`, `settings.input_channel_id`)
 *  - Explicitly registered channels/groups in `ingestion_sources`
 *  - Multi-channel/group mode (`allow_any_input_channel`, enabled by default unless `input_strict_whitelist === '1'` or an explicit `env.INPUT_CHANNEL_ID` is locked with `STRICT_INPUT_CHANNEL=1`).
 */
export async function isAuthorizedInputSource(db, { chat, from, forwardChat = null }, env = {}) {
  await ensureContentManagerSchema(db);
  const chatId = String(chat?.id ?? '');
  const chatUsername = chat?.username ? `@${chat.username}`.toLowerCase() : '';
  const chatType = String(chat?.type || 'private');
  const sourceChat = forwardChat && (forwardChat.id || forwardChat.username) ? forwardChat : chat;
  const sourceChatId = String(sourceChat?.id ?? chatId);
  const sourceChatUsername = sourceChat?.username ? `@${sourceChat.username}`.toLowerCase() : (forwardChat ? '' : chatUsername);

  // Never allow the Archive Channel either as the delivery chat or forwarded origin.
  const archiveChannel = (await resolveWorkerArchiveChannelAsync(db, env)).toLowerCase();
  if (
    archiveChannel &&
    [chatId, sourceChatId, chatUsername, sourceChatUsername].some((value) => value && archiveChannel === String(value).toLowerCase())
  ) return false;

  // Private chat: only the Platform Owner is authorized.
  if (chatType === 'private') return isStrictPlatformOwner(db, from?.id ?? chat?.id, env);

  // Automatic forwards arrive in a discussion group; authorize against the
  // original channel when that channel is a registered input source.
  const envInput = normalizeChatIdentifier(env?.INPUT_CHANNEL_ID || env?.MEDBOT_INPUT_CHANNEL || '').toLowerCase();
  const settingRow = await get(
    db,
    "SELECT value FROM settings WHERE key = 'input_channel_id' LIMIT 1",
  ).catch(() => null);
  const settingInput = normalizeChatIdentifier(settingRow?.[0] || '').toLowerCase();
  if (envInput && (envInput === sourceChatId.toLowerCase() || (sourceChatUsername && envInput === sourceChatUsername))) return true;
  if (settingInput && (settingInput === sourceChatId.toLowerCase() || (sourceChatUsername && settingInput === sourceChatUsername))) return true;

  const collegeId = String(env?.COLLEGE_ID || 'default');
  const rows = await all(
    db,
    'SELECT chat_id, enabled FROM ingestion_sources WHERE college_id = ?',
    [collegeId],
  ).catch(() => []);
  for (const [savedChatId, enabled] of rows) {
    const normalized = String(savedChatId || '').toLowerCase();
    if (
      normalized === sourceChatId.toLowerCase() ||
      (sourceChatUsername && normalized === sourceChatUsername) ||
      normalized === chatId.toLowerCase() ||
      (chatUsername && normalized === chatUsername)
    ) return Number(enabled) === 1;
  }

  const strictRow = await get(
    db,
    "SELECT value FROM settings WHERE key = 'input_strict_whitelist' LIMIT 1",
  ).catch(() => null);
  const isStrict =
    String(strictRow?.[0] ?? '') === '1' ||
    String(env?.STRICT_INPUT_CHANNEL ?? '') === '1' ||
    Boolean(envInput && String(env?.STRICT_INPUT_CHANNEL ?? '') !== '0' && rows.length === 0 && !settingInput && env?.STRICT_INPUT_CHANNEL !== undefined);
  if (isStrict) return false;
  return true;
}

/**
 * Add or update an authorized input channel/group. (Owner-only)
 */
export async function registerAuthorizedInputSource(
  db,
  env,
  { ownerId, chatId, chatTitle = null, chatType = 'channel', setAsPrimary = true },
) {
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: 'configure_input_channel',
    target: chatId,
  });
  await ensureContentManagerSchema(db);
  const normalized = normalizeChatIdentifier(chatId);
  if (!normalized) {
    return { ok: false, text: '⚠️ معرّف قناة الإدخال غير صالح.' };
  }

  // Strictly separate the Archive Channel from Input Channels
  const archiveChannel = (await resolveWorkerArchiveChannelAsync(db, env)).toLowerCase();
  if (archiveChannel && archiveChannel === normalized.toLowerCase()) {
    return {
      ok: false,
      error: 'archive_channel_conflict',
      text:
        '⚠️ <b>لا يمكن تعيين قناة الأرشيف كقناة إدخال!</b>\n\n' +
        'يجب فصل قناة الأرشيف لتقوم بوظيفة الأرشفة والنسخ الاحتياطي فقط؛ اختر قناة أو مجموعة أخرى للاستقبال، أو وجّه الملفات مباشرةً إلى البوت.',
    };
  }

  const collegeId = String(env?.COLLEGE_ID || 'default');
  await run(
    db,
    `INSERT INTO ingestion_sources (college_id, chat_id, chat_title, chat_type, enabled, added_by)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(college_id, chat_id) DO UPDATE SET
       chat_title = COALESCE(excluded.chat_title, ingestion_sources.chat_title),
       enabled = 1`,
    [collegeId, normalized, chatTitle, chatType, Number(ownerId)],
  );

  if (setAsPrimary) {
    await run(
      db,
      "INSERT INTO settings(key, value) VALUES('input_channel_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [normalized],
    );
  }

  await recordContentManagerAudit(db, {
    actorId: Number(ownerId),
    actorRole: 'owner',
    action: 'owner_config.set_input_channel',
    targetType: 'channel',
    targetId: normalized,
    details: { chatTitle, setAsPrimary },
  });

  return {
    ok: true,
    channel: normalized,
    text: `✅ <b>تم اعتماد قناة/مجموعة الإدخال بنجاح!</b>\n📡 المعرّف: <code>${esc(normalized)}</code>${chatTitle ? `\n🏷 الاسم: <b>${esc(chatTitle)}</b>` : ''}`,
  };
}

/**
 * Resolve or advance the batch context for a chat so a batch of files arriving
 * together shares a `batch_id`, preserves sequential `sequence_no`, and inherits
 * batch-level academic context captions.
 */
export async function resolveOrUpdateBatchContext(
  db,
  { chatId, collegeId = 'default', mediaGroupId = null, caption = '', isContextOnlyText = false, hintFolderId = null },
) {
  await ensureContentManagerSchema(db);
  const cid = String(collegeId || 'default');
  const key = scopedBatchContextKey(cid, chatId);
  const now = Date.now();
  const existing = await get(
    db,
    'SELECT batch_id, context_text, hint_folder_id, sequence_counter, updated_at FROM ingestion_batch_contexts WHERE chat_id = ? AND college_id = ?',
    [key, cid],
  ).catch(() => null);

  let batchId;
  let contextText = '';
  let resolvedHintFolderId = hintFolderId;
  let sequenceNo = 1;

  const isRecent = existing && now - Number(existing[4] || 0) <= BATCH_WINDOW_MS;
  if (mediaGroupId) {
    const mgBatchId = `mg_${key}_${mediaGroupId}`;
    const sameMediaGroup = isRecent && String(existing?.[0] || '') === mgBatchId;
    batchId = mgBatchId;
    if (sameMediaGroup) {
      contextText = String(existing[1] || '');
      resolvedHintFolderId = resolvedHintFolderId ?? existing[2] ?? null;
      sequenceNo = Number(existing[3] || 0) + 1;
    } else if (isRecent && String(existing?.[0] || '').startsWith(`ctx_${key}_`)) {
      // Preserve explicit `#دفعة` / `#سياق` header into subsequent album
      contextText = String(existing[1] || '');
      resolvedHintFolderId = resolvedHintFolderId ?? existing[2] ?? null;
    }
  } else if (isContextOnlyText) {
    batchId = `ctx_${key}_${now}`;
    sequenceNo = 0;
  } else if (isRecent) {
    batchId = String(existing[0]);
    // Only inherit chat-wide context if it originated from an explicit `#دفعة`/`#سياق` header
    if (String(existing?.[0] || '').startsWith(`ctx_${key}_`)) {
      contextText = String(existing[1] || '');
      resolvedHintFolderId = resolvedHintFolderId ?? existing[2] ?? null;
    }
    sequenceNo = Number(existing[3] || 0) + 1;
  } else {
    batchId = `batch_${key}_${now}`;
    sequenceNo = 1;
  }

  // Only explicit `#دفعة`/`#سياق` headers or same-album `mediaGroupId` captions populate shared contextText
  const cleanCaption = String(caption || '').trim();
  if (isContextOnlyText && cleanCaption) {
    contextText = cleanCaption.slice(0, 3500);
  } else if (mediaGroupId && cleanCaption && cleanCaption.length >= 6 && !contextText) {
    contextText = cleanCaption.slice(0, 3500);
  }

  await run(
    db,
    `INSERT INTO ingestion_batch_contexts (chat_id, college_id, batch_id, context_text, hint_folder_id, sequence_counter, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET
       batch_id = excluded.batch_id,
       context_text = excluded.context_text,
       hint_folder_id = excluded.hint_folder_id,
       sequence_counter = excluded.sequence_counter,
       updated_at = excluded.updated_at`,
    [key, collegeId, batchId, contextText || null, resolvedHintFolderId, sequenceNo, now],
  ).catch(() => {});

  return {
    batch_id: batchId,
    context_text: contextText,
    hint_folder_id: resolvedHintFolderId,
    sequence_no: Math.max(1, sequenceNo),
  };
}

/**
 * Check if a resource is a duplicate of an already-inserted content item or active job.
 * Allows explicit revisions (`v2`, `محدث`, `تعديل`) with new Telegram file IDs while
 * preventing exact file duplicates and identical normalized titles within the same folder.
 */
export async function findDuplicateResource(
  db,
  {
    collegeId = 'default',
    fileId,
    fileUniqueId,
    contentHash,
    folderId = null,
    cleanTitle = '',
    descriptor = null,
  },
) {
  // 1. Check `ingestion_jobs` by file_unique_id or content_hash or file_id
  if (fileUniqueId) {
    const jobByUid = await get(
      db,
      "SELECT id, content_id, clean_title, matched_folder_id FROM ingestion_jobs WHERE college_id = ? AND file_unique_id = ? AND status IN ('inserted', 'pending_approval') ORDER BY id ASC LIMIT 1",
      [collegeId, String(fileUniqueId)],
    ).catch(() => null);
    if (jobByUid) {
      return {
        isDuplicate: true,
        reason: 'duplicate_file_unique_id',
        duplicateOfJobId: Number(jobByUid[0]),
        duplicateOfContentId: jobByUid[1] ? Number(jobByUid[1]) : null,
        existingTitle: jobByUid[2],
      };
    }
  }

  if (fileId) {
    const contentByFid = await get(
      db,
      `SELECT c.id, c.title, c.folder_id
       FROM content c
       WHERE c.file_id = ?
         AND (
           EXISTS (SELECT 1 FROM ingestion_jobs j WHERE j.content_id = c.id AND j.college_id = ?)
           OR NOT EXISTS (SELECT 1 FROM ingestion_jobs j2 WHERE j2.content_id = c.id)
         )
       LIMIT 1`,
      [String(fileId), collegeId],
    ).catch(() => null);
    if (contentByFid) {
      return {
        isDuplicate: true,
        reason: 'duplicate_file_id',
        duplicateOfJobId: null,
        duplicateOfContentId: Number(contentByFid[0]),
        existingTitle: contentByFid[1],
      };
    }
  }

  if (contentHash) {
    const jobByHash = await get(
      db,
      "SELECT id, content_id, clean_title FROM ingestion_jobs WHERE college_id = ? AND content_hash = ? AND status IN ('inserted', 'pending_approval') ORDER BY id ASC LIMIT 1",
      [collegeId, String(contentHash)],
    ).catch(() => null);
    if (jobByHash) {
      return {
        isDuplicate: true,
        reason: 'duplicate_content_hash',
        duplicateOfJobId: Number(jobByHash[0]),
        duplicateOfContentId: jobByHash[1] ? Number(jobByHash[1]) : null,
        existingTitle: jobByHash[2],
      };
    }
  }

  // 2. Smart same-folder normalized title collision guard (skip if explicitly revised `v2`/`محدث`)
  if (folderId && cleanTitle) {
    const revInfo = detectResourceSequenceAndRevision(descriptor || {}, cleanTitle);
    const normIncoming = normalizeAcademicToken(cleanTitle);
    if (!revInfo.isRevision && normIncoming.length >= 6) {
      const existingRows = await all(
        db,
        'SELECT id, title FROM content WHERE folder_id = ? ORDER BY id DESC LIMIT 100',
        [Number(folderId)],
      ).catch(() => []);
      for (const [cid, cTitle] of existingRows) {
        if (normalizeAcademicToken(cTitle || '') === normIncoming) {
          return {
            isDuplicate: true,
            reason: 'duplicate_folder_title',
            duplicateOfJobId: null,
            duplicateOfContentId: Number(cid),
            existingTitle: cTitle,
          };
        }
      }
    }
  }

  return { isDuplicate: false };
}

/**
 * Format and send an immediate Owner Approval Notification when no existing
 * section matches or when AI proposes a new academic hierarchy path.
 */
export async function sendOwnerApprovalNotification(db, bot, env, { job, proposal, classification }) {
  const ownerId = await resolveOwnerTelegramId(db, env);
  if (!ownerId || !bot?.sendMessage) return null;

  const meta = classification.extractedMetadata || {};
  const facetsLines = [
    meta.level ? `🎓 المستوى: <b>${esc(meta.level)}</b>` : '',
    meta.term ? `📅 الفصل/الترم: <b>${esc(meta.term)}</b>` : '',
    meta.block ? `🧩 البلوك: <b>${esc(meta.block)}</b>` : '',
    meta.subject ? `📚 المادة: <b>${esc(meta.subject)}</b>` : '',
    meta.section ? `📂 القسم: <b>${esc(meta.section)}</b>` : '',
    meta.teachingMode ? `📖 نوع القسم: <b>${meta.teachingMode === 'practical' ? 'العملي' : 'النظري'}</b>` : '',
    meta.instructorName ? `👨‍🏫 الدكتور: <b>${esc(meta.instructorName)}</b>` : '',
    meta.contentProviderName ? `🧑‍🏫 مقدم الشروحات/المصدر: <b>${esc(meta.contentProviderName)}</b>` : '',
    meta.subjectConflict ? `⚠️ <b>تعارض المادة:</b> <b>${esc(meta.subjectConflict.explicitSubject)}</b> مقابل <b>${esc(meta.subjectConflict.pathSubject)}</b>` : '',
  ].filter(Boolean);

  const collegeId = String(env?.COLLEGE_ID || 'default');
  const batchCountRow = await get(
    db,
    "SELECT COUNT(*) FROM ingestion_jobs WHERE college_id = ? AND batch_id = ? AND status = 'pending_approval'",
    [collegeId, job.batchId],
  ).catch(() => [1]);
  const batchPendingCount = Number(batchCountRow?.[0] ?? 1);

  const text = [
    `🔔 <b>طلب موافقة المالك على تصنيف / إنشاء مسار أكاديمي (#${job.id})</b>`,
    '━━━━━━━━━━━━━━━━━━',
    `📎 <b>الملف الأصلي:</b> <code>${esc(job.originalFilename || 'بدون اسم')}</code>`,
    `📄 <b>العنوان المقترح:</b> <b>${esc(classification.cleanTitle)}</b>`,
    `🗂 <b>نوع الملف المكتشف:</b> <code>${esc(job.detectedType)}</code>`,
    job.caption ? '📝 <b>النص الكامل للملف:</b> سيصل في رسالة مستقلة دون اختصار.' : '',
    '',
    '🔎 <b>المعلومات الأكاديمية المستخرجة:</b>',
    facetsLines.length ? facetsLines.join('\n') : '• لم تتوفر مؤشرات كافية في الاسم',
    '',
    `🧭 <b>الوجهة المقترحة:</b>\n<code>${esc(proposal.proposedPathDisplay)}</code>`,
    `⚠️ <b>سبب إيقاف الإدراج التلقائي:</b>\n${esc(proposal.reason)}`,
    '🧭 إذا كانت المادة أو اسم الدكتور أو نوع الملف أو الوجهة غير صحيحة، اختر «استكمال المعلومات وتعديل الأسماء». سيطلب منك البوت كل معلومة على حدة، ولن ينشئ أي قسم قبل اعتمادك.',
    batchPendingCount > 1
      ? `\n📦 <b>دفعة نشطة:</b> يوجد <b>${batchPendingCount}</b> ملفات معلقة في هذه الدفعة.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const hasSafeProposal = Array.isArray(classification?.proposedSegments) && classification.proposedSegments.length > 0;
  const rows = [];
  if (hasSafeProposal) {
    rows.push([
      {
        text: '✅ اعتماد إنشاء المسار وإدراج الملف',
        callback_data: `cm_app_create:${job.id}`,
      },
    ]);
    rows.push([
      {
        text: '📦 اعتماد المسار وإدراج كل ملفات الدفعة المماثلة',
        callback_data: `cm_app_batch_create:${job.id}`,
      },
    ]);
  }
  rows.push([
    {
      text: '🧭 استكمال المعلومات وتعديل الأسماء',
      callback_data: `cm_app_edit:${job.id}`,
    },
    {
      text: '📂 اختيار قسم موجود',
      callback_data: `cm_app_pick:${job.id}:0`,
    },
  ]);
  rows.push([
    {
      text: '📋 قائمة الدفعات المعلقة',
      callback_data: 'cm_approvals',
    },
  ]);
  rows.push([
    {
      text: '⏳ تأجيل',
      callback_data: `cm_app_postpone:${job.id}`,
    },
    {
      text: '❌ رفض',
      callback_data: `cm_app_reject:${job.id}`,
    },
  ]);

  try {
    const sent = await bot.sendMessage(ownerId, text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: rows },
    });
    if (sent?.message_id) {
      await run(
        db,
        'UPDATE ingestion_jobs SET notification_message_id = ? WHERE id = ?',
        [Number(sent.message_id), Number(job.id)],
      ).catch(() => {});
    }

    // Send the complete original caption separately; never truncate it in the
    // owner review notification. Each chunk stays below Telegram's text limit.
    const fullDescription = String(job.caption || '').trim();
    if (fullDescription) {
      const chunks = splitTelegramText(fullDescription);
      for (let index = 0; index < chunks.length; index++) {
        const partLabel = chunks.length > 1 ? ` (${index + 1}/${chunks.length})` : '';
        await bot.sendMessage(
          ownerId,
          `📝 <b>النص الكامل للملف (#${job.id})${partLabel}</b>\n<pre>${esc(chunks[index])}</pre>`,
          { parse_mode: 'HTML' },
        ).catch(() => {});
      }
    }
    return sent;
  } catch {
    return null;
  }
}

/**
 * Perform the actual database insertion into `content` + deduplicated compact
 * Archive Channel publishing + audit log entry.
 */
export async function insertAndArchiveClassifiedResource(
  db,
  bot,
  env,
  {
    jobId,
    folderId,
    cleanTitle,
    fileId,
    detectedType,
    originalFilename,
    extractedMetadata = {},
    actorId = null,
    sourceType = 'ai_auto',
  },
) {
  const fid = Number(folderId);
  // Read-only verification that target folder exists in `folders`
  const folderRow = await get(db, 'SELECT id, name FROM folders WHERE id = ?', [fid]);
  if (!folderRow) {
    throw new Error(`Target folder #${fid} does not exist in authoritative hierarchy.`);
  }

  const storageType = toStorageFileType(detectedType);
  // Idempotency guard: avoid inserting a duplicate content row in the same folder
  const existingRow = fileId
    ? await get(
        db,
        'SELECT id FROM content WHERE folder_id = ? AND file_id = ? LIMIT 1',
        [fid, String(fileId)],
      ).catch(() => null)
    : null;
  const contentId = existingRow?.[0]
    ? Number(existingRow[0])
    : await addContent(
        db,
        fid,
        cleanTitle,
        fileId,
        storageType,
        sourceType,
        null,
        actorId ? Number(actorId) : null,
      );

  // Store original filename and extracted academic keywords on the content record
  const keywordsStr = [
    originalFilename,
    extractedMetadata?.level,
    extractedMetadata?.term,
    extractedMetadata?.block,
    extractedMetadata?.subject,
    extractedMetadata?.section,
    detectedType,
  ]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 400);

  await run(
    db,
    'UPDATE content SET description = ?, keywords = ? WHERE id = ?',
    [originalFilename ? `الملف الأصلي: ${originalFilename}` : null, keywordsStr || null, Number(contentId)],
  ).catch(() => {});

  // Publish immediately to the Archive Channel with compact hidden details & zero duplication
  let archiveMessageId = null;
  try {
    const arc = await publishResourceToWorkerArchive(db, bot, env, contentId, {
      skipAutoBackup: true,
      includeSectionHeader: false,
      originalFilename,
    });
    if (arc?.ok && arc.message_id) {
      archiveMessageId = Number(arc.message_id);
    }
  } catch {
    // Non-fatal if archive channel is not yet configured
  }

  if (jobId) {
    await run(
      db,
      `UPDATE ingestion_jobs
       SET status = 'inserted',
           status_reason = 'auto_inserted',
           matched_folder_id = ?,
           clean_title = ?,
           content_id = ?,
           archive_message_id = ?,
           error_message = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [fid, cleanTitle, Number(contentId), archiveMessageId, Number(jobId)],
    );
  }

  await recordContentManagerAudit(db, {
    actorId: actorId ? Number(actorId) : null,
    actorRole: sourceType === 'ai_auto' ? 'ai_classifier' : 'owner',
    action: sourceType === 'ai_auto' ? 'ai_content.auto_insert' : 'owner_content.approved_insert',
    targetType: 'content',
    targetId: contentId,
    details: {
      jobId,
      folderId: fid,
      cleanTitle,
      originalFilename,
      detectedType,
      archiveMessageId,
    },
  });

  return { contentId: Number(contentId), folderId: fid, archiveMessageId };
}

/**
 * Ingest a single Telegram message or `channel_post` (or an item inside a batch).
 *
 * Returns a structured summary `{ ok, status, jobId, contentId, folderId, cleanTitle, ... }`.
 */
export async function ingestTelegramAcademicMessage({
  db,
  bot = null,
  env = {},
  message,
  updateId = null,
  notifyOwnerChatOnAutoInsert = false,
}) {
  await ensureContentManagerSchema(db);
  if (!message || typeof message !== 'object') {
    return { ok: false, status: 'ignored', reason: 'empty_message' };
  }

  // 1. Self-Ingestion Loop Protection: Never process the bot's own archive posts
  if (await isOwnArchiveMessage(db, message, env)) {
    return { ok: false, status: 'ignored_archive_self', reason: 'own_archive_message' };
  }

  // 2. Source Authorization Check
  const chat = message.chat || {};
  const from = message.from || null;
  const forwardChat =
    message.forward_from_chat ||
    message.forward_origin?.chat ||
    message.forward_origin?.sender_chat ||
    null;
  const authorized = await isAuthorizedInputSource(db, { chat, from, forwardChat }, env);
  if (!authorized) {
    await recordContentManagerAudit(db, {
      actorId: from?.id ?? null,
      actorRole: 'unauthorized',
      action: 'security.unauthorized_input_source_ignored',
      targetType: 'chat',
      targetId: chat?.id ?? null,
      details: { chatTitle: chat?.title || null, chatType: chat?.type || null, messageId: message.message_id ?? null, updateId },
    });
    const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
    if (ownerId && bot?.sendMessage) {
      await bot.sendMessage(
        ownerId,
        `🔒 <b>وصلت رسالة من مصدر غير مسجل، ولم تتم معالجتها.</b>\\nالمصدر: <b>${esc(chat?.title || chat?.username || chat?.id || 'غير معروف')}</b>\\nرقم الرسالة: <code>${esc(message.message_id ?? 'غير متاح')}</code>\\nاربط القناة/المجموعة من إعدادات مصادر الإدخال ثم أعد إرسال الملف.`,
        { parse_mode: 'HTML' },
      ).catch(() => {});
    }
    return { ok: false, status: 'unauthorized_source', reason: 'unauthorized_channel_or_user' };
  }

  const collegeId = String(env?.COLLEGE_ID || 'default');
  const rawText = String(message.text || '').trim();

  // 3. Check if this is a pure batch-context header text (e.g. "#دفعة ..." or "دفعة: ...")
  const isMedia = Boolean(
    message.document ||
      (Array.isArray(message.photo) && message.photo.length) ||
      message.video ||
      message.video_note ||
      message.animation ||
      message.audio ||
      message.voice,
  );
  if (!isMedia && rawText && (/^(?:#دفعة|#سياق|دفعة\s*:|سياق\s*:|batch\s*:)/i.test(rawText))) {
    const cleanedCtx = rawText.replace(/^(?:#دفعة|#سياق|دفعة\s*:|سياق\s*:|batch\s*:)\s*/i, '').trim();
    const ctx = await resolveOrUpdateBatchContext(db, {
      chatId: chat.id,
      collegeId,
      caption: cleanedCtx,
      isContextOnlyText: true,
    });
    return {
      ok: true,
      status: 'batch_context_updated',
      batchId: ctx.batch_id,
      contextText: ctx.context_text,
    };
  }

  const descriptor = extractTelegramResourceDescriptor(message);
  if (descriptor) {
    descriptor.forwardChatTitle = String(forwardChat?.title || forwardChat?.username || '').trim();
    descriptor.text = String(message.text || descriptor.text || '').trim();
  }
  if (!descriptor) {
    const updateFields = Object.keys(message).filter((key) =>
      ['document', 'photo', 'video', 'video_note', 'animation', 'audio', 'voice', 'sticker', 'text', 'caption'].includes(key)
    );
    await recordContentManagerAudit(db, {
      actorId: from?.id ?? null,
      actorRole: 'system',
      action: 'ai_content.unsupported_update',
      targetType: 'telegram_message',
      targetId: message.message_id ?? updateId,
      details: {
        updateId,
        chatId: chat?.id ?? null,
        chatTitle: chat?.title || null,
        messageFields: updateFields,
      },
    });
    const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
    if (ownerId && bot?.sendMessage) {
      await bot.sendMessage(
        ownerId,
        `⚠️ <b>وصلت رسالة إلى قناة الإدخال ولم تُستوعب.</b>\nرقم الرسالة: <code>${esc(message.message_id ?? 'غير متاح')}</code>\nالحقول المكتشفة: <code>${esc(updateFields.join(', ') || 'غير معروف')}</code>\nلم يتم حذفها أو إدراجها. راجع نوع الرسالة أو أرسلها كملف (Document/Video/Audio).`,
        { parse_mode: 'HTML' },
      ).catch(() => {});
    }
    return { ok: false, status: 'ignored', reason: 'no_extractable_resource' };
  }
  const sourceDescription = [descriptor.caption, descriptor.text]
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join('\n')
    .trim();

  // 4. Resolve batch ID & sequence ordering
  const batchContext = await resolveOrUpdateBatchContext(db, {
    chatId: chat.id,
    collegeId,
    mediaGroupId: descriptor.mediaGroupId,
    caption: sourceDescription,
    isContextOnlyText: false,
  });

  // 5. Compute content hash & check duplicates
  const contentHash = await computeResourceContentHash(descriptor);
  const dup = await findDuplicateResource(db, {
    collegeId,
    fileId: descriptor.fileId,
    fileUniqueId: descriptor.fileUniqueId,
    contentHash,
  });

  if (dup.isDuplicate) {
    const dupInsert = await run(
      db,
      `INSERT INTO ingestion_jobs (
        college_id, batch_id, sequence_no, update_id, source_chat_id, source_chat_title,
        source_message_id, media_group_id, actor_id, file_id, file_unique_id, content_hash,
        original_filename, detected_type, mime_type, file_size, caption, clean_title,
        status, status_reason, duplicate_of_content_id, duplicate_of_job_id, attempts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'duplicate', ?, ?, ?, 1)`,
      [
        collegeId,
        batchContext.batch_id,
        batchContext.sequence_no,
        updateId,
        String(chat.id),
        chat.title || null,
        message.message_id || null,
        descriptor.mediaGroupId,
        from?.id ?? null,
        descriptor.fileId,
        descriptor.fileUniqueId,
        contentHash,
        descriptor.originalFilename,
        descriptor.detectedType,
        descriptor.mimeType,
        descriptor.fileSize,
        sourceDescription || null,
        dup.existingTitle || descriptor.originalFilename,
        dup.reason,
        dup.duplicateOfContentId,
        dup.duplicateOfJobId,
      ],
    );
    const dupJobId = Number(dupInsert?.lastInsertRowid ?? dupInsert?.meta?.last_row_id ?? 0);
    await recordContentManagerAudit(db, {
      actorId: from?.id ?? null,
      actorRole: 'system',
      action: 'ai_content.duplicate_skipped',
      targetType: 'ingestion_job',
      targetId: dupJobId,
      details: {
        originalFilename: descriptor.originalFilename,
        reason: dup.reason,
        duplicateOfContentId: dup.duplicateOfContentId,
      },
    });
    const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
    if (ownerId && bot?.sendMessage) {
      await bot.sendMessage(
        ownerId,
        `♻️ <b>تم استلام ملف لكنه صُنّف كمكرر.</b>\nالمهمة: <code>#${dupJobId}</code>\nالملف: <code>${esc(descriptor.originalFilename)}</code>\nالسبب: <code>${esc(dup.reason)}</code>\nالمورد السابق: <b>${esc(dup.existingTitle || 'غير محدد')}</b>\nلم يُدرج الملف مرة أخرى.`,
        { parse_mode: 'HTML' },
      ).catch(() => {});
    }
    return {
      ok: true,
      status: 'duplicate',
      jobId: dupJobId,
      reason: dup.reason,
      existingTitle: dup.existingTitle,
      duplicateOfContentId: dup.duplicateOfContentId,
    };
  }

  // 6. Create persistent `ingestion_jobs` record in `processing` state
  const jobInsert = await run(
    db,
    `INSERT INTO ingestion_jobs (
      college_id, batch_id, sequence_no, update_id, source_chat_id, source_chat_title,
      source_message_id, media_group_id, actor_id, file_id, file_unique_id, content_hash,
      original_filename, detected_type, mime_type, file_size, caption, status, attempts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', 1)`,
    [
      collegeId,
      batchContext.batch_id,
      batchContext.sequence_no,
      updateId,
      String(chat.id),
      chat.title || null,
      message.message_id || null,
      descriptor.mediaGroupId,
      from?.id ?? null,
      descriptor.fileId,
      descriptor.fileUniqueId,
      contentHash,
      descriptor.originalFilename,
      descriptor.detectedType,
      descriptor.mimeType,
      descriptor.fileSize,
      sourceDescription || null,
    ],
  );
  const jobId = Number(jobInsert?.lastInsertRowid ?? jobInsert?.meta?.last_row_id ?? 0);

  // 7. Classify via AI Content Classifier
  try {
    const classification = await classifyAcademicResource({
      db,
      env,
      bot,
      descriptor,
      batchContext,
    });

    await run(
      db,
      `UPDATE ingestion_jobs
       SET extracted_metadata = ?,
           clean_title = ?,
           confidence = ?,
           classification_source = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        JSON.stringify(classification.extractedMetadata || {}),
        classification.cleanTitle,
        classification.confidence,
        classification.classificationSource,
        jobId,
      ],
    );

    if (classification.status === 'matched' && classification.matchedFolderId) {
      // Check smart same-folder title duplicate guard before inserting
      const folderDup = await findDuplicateResource(db, {
        collegeId,
        folderId: classification.matchedFolderId,
        cleanTitle: classification.cleanTitle,
        descriptor,
      });
      if (folderDup.isDuplicate) {
        await run(
          db,
          `UPDATE ingestion_jobs
           SET status = 'duplicate',
               status_reason = ?,
               matched_folder_id = ?,
               duplicate_of_content_id = ?,
               clean_title = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [
            folderDup.reason,
            Number(classification.matchedFolderId),
            folderDup.duplicateOfContentId,
            folderDup.existingTitle || classification.cleanTitle,
            jobId,
          ],
        );
        const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
        if (ownerId && bot?.sendMessage) {
          await bot.sendMessage(
            ownerId,
            `♻️ <b>تم استلام ملف لكنه مطابق لمورد موجود في القسم.</b>\nالمهمة: <code>#${jobId}</code>\nالملف: <code>${esc(descriptor.originalFilename)}</code>\nالعنوان المطابق: <b>${esc(folderDup.existingTitle || classification.cleanTitle)}</b>`,
            { parse_mode: 'HTML' },
          ).catch(() => {});
        }
        return {
          ok: true,
          status: 'duplicate',
          jobId,
          reason: folderDup.reason,
          existingTitle: folderDup.existingTitle,
          duplicateOfContentId: folderDup.duplicateOfContentId,
        };
      }

      // Update batch hint_folder_id so subsequent generic files in the same burst inherit this section
      await run(
        db,
        'UPDATE ingestion_batch_contexts SET hint_folder_id = ? WHERE chat_id = ? AND college_id = ?',
        [Number(classification.matchedFolderId), scopedBatchContextKey(collegeId, chat.id), collegeId],
      ).catch(() => {});

      const inserted = await insertAndArchiveClassifiedResource(db, bot, env, {
        jobId,
        folderId: classification.matchedFolderId,
        cleanTitle: classification.cleanTitle,
        fileId: descriptor.fileId,
        detectedType: descriptor.detectedType,
        originalFilename: descriptor.originalFilename,
        extractedMetadata: classification.extractedMetadata,
        actorId: from?.id ?? null,
        sourceType: 'ai_auto',
      });

      if (notifyOwnerChatOnAutoInsert && chat.type === 'private' && bot?.sendMessage) {
        await bot
          .sendMessage(
            chat.id,
            `✅ <b>تم تصنيف وإدراج المورد تلقائياً!</b>\n` +
              `📄 <b>${esc(classification.cleanTitle)}</b>\n` +
              `🧭 المسار: <code>${esc(classification.matchedPath)}</code>\n` +
              (inserted.archiveMessageId ? `🗄 تم أرشفته بصيغة مختصرة ومخفية في قناة الأرشيف.` : ''),
            { parse_mode: 'HTML' },
          )
          .catch(() => {});
      }

      return {
        ok: true,
        status: 'inserted',
        jobId,
        batchId: batchContext.batch_id,
        sequenceNo: batchContext.sequence_no,
        contentId: inserted.contentId,
        folderId: inserted.folderId,
        matchedPath: classification.matchedPath,
        cleanTitle: classification.cleanTitle,
        archiveMessageId: inserted.archiveMessageId,
      };
    }

    // 8. Pause automatic insertion and enter Owner Approval Queue
    await run(
      db,
      `UPDATE ingestion_jobs
       SET status = 'pending_approval',
           status_reason = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [classification.reason, jobId],
    );

    const propInsert = await run(
      db,
      `INSERT INTO structure_proposals (
        college_id, job_id, batch_id, closest_parent_id, proposed_path_json,
        proposed_path_display, extracted_info_json, reason, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        collegeId,
        jobId,
        batchContext.batch_id,
        Number(classification.closestParentId || 0),
        JSON.stringify(classification.proposedSegments || []),
        classification.proposedPathDisplay || 'مسار مقترح جديد',
        JSON.stringify(classification.extractedMetadata || {}),
        classification.reason,
      ],
    );
    const proposalId = Number(propInsert?.lastInsertRowid ?? propInsert?.meta?.last_row_id ?? 0);

    await recordContentManagerAudit(db, {
      actorId: from?.id ?? null,
      actorRole: 'ai_classifier',
      action: 'ai_content.proposal_queued',
      targetType: 'structure_proposal',
      targetId: proposalId,
      details: {
        jobId,
        originalFilename: descriptor.originalFilename,
        proposedPath: classification.proposedPathDisplay,
        reason: classification.reason,
      },
    });

    await sendOwnerApprovalNotification(db, bot, env, {
      job: {
        id: jobId,
        batchId: batchContext.batch_id,
        originalFilename: descriptor.originalFilename,
        detectedType: descriptor.detectedType,
        caption: sourceDescription,
      },
      proposal: {
        id: proposalId,
        proposedPathDisplay: classification.proposedPathDisplay,
        reason: classification.reason,
      },
      classification,
    });

    return {
      ok: true,
      status: 'pending_approval',
      jobId,
      proposalId,
      batchId: batchContext.batch_id,
      sequenceNo: batchContext.sequence_no,
      cleanTitle: classification.cleanTitle,
      proposedPath: classification.proposedPathDisplay,
      reason: classification.reason,
    };
  } catch (err) {
    const errMsg = String(err?.message || err).slice(0, 400);
    await run(
      db,
      `UPDATE ingestion_jobs
       SET status = 'failed',
           error_message = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [errMsg, jobId],
    ).catch(() => {});

    await recordContentManagerAudit(db, {
      actorId: from?.id ?? null,
      actorRole: 'system',
      action: 'ai_content.ingestion_failed',
      targetType: 'ingestion_job',
      targetId: jobId,
      details: { error: errMsg },
    });

    const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
    if (ownerId && bot?.sendMessage) {
      await bot.sendMessage(
        ownerId,
        `❌ <b>فشلت معالجة ملف وارد ولم يتم إدراجه.</b>\nالمهمة: <code>#${jobId}</code>\nالملف: <code>${esc(descriptor.originalFilename)}</code>\nالخطأ: <code>${esc(errMsg)}</code>\nيمكنك مراجعة «المهام الفاشلة» وإعادة المحاولة.`,
        { parse_mode: 'HTML' },
      ).catch(() => {});
    }
    return {
      ok: false,
      status: 'failed',
      jobId,
      error: errMsg,
    };
  }
}

/**
 * Process a batch of Telegram messages/posts with high-speed concurrent AI classification
 * followed by strictly sequential DB insertion and Archive Channel publishing in exact
 * arrival order (`0 .. N-1`).
 */
export async function ingestTelegramBatch({
  db,
  bot = null,
  env = {},
  messages = [],
  concurrency = 4,
  notifyOwnerChatOnAutoInsert = false,
}) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  if (messages.length === 1) {
    return [
      await ingestTelegramAcademicMessage({
        db,
        bot,
        env,
        message: messages[0],
        notifyOwnerChatOnAutoInsert,
      }),
    ];
  }

  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');
  const results = new Array(messages.length);
  const candidates = [];

  // Phase 1 (Pre-screen in arrival order): auth checks, context headers, descriptor extraction, early exact dedupe
  const authCache = new Map();
  let activeChatContext = null;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || typeof message !== 'object') {
      results[i] = { ok: false, status: 'ignored', reason: 'empty_message' };
      continue;
    }

    if (await isOwnArchiveMessage(db, message, env)) {
      results[i] = { ok: false, status: 'ignored_archive_self', reason: 'own_archive_message' };
      continue;
    }

    const chat = message.chat || {};
    const from = message.from || null;
    const forwardChat =
      message.forward_from_chat ||
      message.forward_origin?.chat ||
      message.forward_origin?.sender_chat ||
      null;
    const fwdKey = forwardChat ? String(forwardChat.id ?? forwardChat.username ?? '') : '';
    const authKey = `${chat?.id ?? ''}:${from?.id ?? ''}:${chat?.type ?? ''}:${fwdKey}`;
    let authorized = authCache.get(authKey);
    if (authorized === undefined) {
      authorized = await isAuthorizedInputSource(db, { chat, from, forwardChat }, env);
      authCache.set(authKey, authorized);
    }
    if (!authorized) {
      await recordContentManagerAudit(db, {
        actorId: from?.id ?? null,
        actorRole: 'unauthorized',
        action: 'security.unauthorized_input_source_ignored',
        targetType: 'chat',
        targetId: chat?.id ?? null,
        details: { chatTitle: chat?.title || null, chatType: chat?.type || null },
      });
      results[i] = { ok: false, status: 'unauthorized_source', reason: 'unauthorized_channel_or_user' };
      continue;
    }

    const rawText = String(message.text || '').trim();
    const isMedia = Boolean(
      message.document ||
        (Array.isArray(message.photo) && message.photo.length) ||
        message.video ||
        message.video_note ||
        message.animation ||
        message.audio ||
        message.voice,
    );
    if (!isMedia && rawText && /^(?:#دفعة|#سياق|دفعة\s*:|سياق\s*:|batch\s*:)/i.test(rawText)) {
      const cleanedCtx = rawText.replace(/^(?:#دفعة|#سياق|دفعة\s*:|سياق\s*:|batch\s*:)\s*/i, '').trim();
      const ctx = await resolveOrUpdateBatchContext(db, {
        chatId: chat.id,
        collegeId,
        caption: cleanedCtx,
        isContextOnlyText: true,
      });
      activeChatContext = ctx;
      results[i] = {
        ok: true,
        status: 'batch_context_updated',
        batchId: ctx.batch_id,
        contextText: ctx.context_text,
      };
      continue;
    }

    const descriptor = extractTelegramResourceDescriptor(message);
    if (descriptor) {
      descriptor.forwardChatTitle = String(forwardChat?.title || forwardChat?.username || descriptor.forwardChatTitle || '').trim();
      descriptor.text = String(message.text || descriptor.text || '').trim();
    }
    if (!descriptor) {
      results[i] = { ok: false, status: 'ignored', reason: 'no_extractable_resource' };
      continue;
    }
    const sourceDescription = [descriptor.caption, descriptor.text]
      .filter(Boolean)
      .filter((value, index, values) => values.indexOf(value) === index)
      .join('\n')
      .trim();

    const batchContext = await resolveOrUpdateBatchContext(db, {
      chatId: chat.id,
      collegeId,
      mediaGroupId: descriptor.mediaGroupId,
      caption: sourceDescription,
      isContextOnlyText: false,
    });
    activeChatContext = batchContext;

    const contentHash = await computeResourceContentHash(descriptor);
    const dup = await findDuplicateResource(db, {
      collegeId,
      fileId: descriptor.fileId,
      fileUniqueId: descriptor.fileUniqueId,
      contentHash,
    });

    if (dup.isDuplicate) {
      const dupInsert = await run(
        db,
        `INSERT INTO ingestion_jobs (
          college_id, batch_id, sequence_no, update_id, source_chat_id, source_chat_title,
          source_message_id, media_group_id, actor_id, file_id, file_unique_id, content_hash,
          original_filename, detected_type, mime_type, file_size, caption, clean_title,
          status, status_reason, duplicate_of_content_id, duplicate_of_job_id, attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'duplicate', ?, ?, ?, 1)`,
        [
          collegeId,
          batchContext.batch_id,
          batchContext.sequence_no,
          null,
          String(chat.id),
          chat.title || null,
          message.message_id || null,
          descriptor.mediaGroupId,
          from?.id ?? null,
          descriptor.fileId,
          descriptor.fileUniqueId,
          contentHash,
          descriptor.originalFilename,
          descriptor.detectedType,
          descriptor.mimeType,
          descriptor.fileSize,
          sourceDescription || null,
          dup.existingTitle || descriptor.originalFilename,
          dup.reason,
          dup.duplicateOfContentId,
          dup.duplicateOfJobId,
        ],
      );
      const dupJobId = Number(dupInsert?.lastInsertRowid ?? dupInsert?.meta?.last_row_id ?? 0);
      results[i] = {
        ok: true,
        status: 'duplicate',
        jobId: dupJobId,
        reason: dup.reason,
        existingTitle: dup.existingTitle,
        duplicateOfContentId: dup.duplicateOfContentId,
      };
      continue;
    }

    candidates.push({
      index: i,
      message,
      chat,
      from,
      descriptor,
      sourceDescription,
      batchContext,
      contentHash,
    });
  }

  if (candidates.length === 0) {
    return results;
  }

  // Phase 2 (Parallel Bounded AI & Bilingual Classification with shared batch context)
  const classifications = await classifyBatchWithAi({
    db,
    env,
    bot,
    descriptors: candidates.map((c) => c.descriptor),
    batchContext: activeChatContext || candidates[0].batchContext,
    concurrency,
  });

  // Phase 3 (Strictly Sequential Ordered Persistence & Archive Sync in exact arrival order)
  for (let k = 0; k < candidates.length; k++) {
    const item = candidates[k];
    const classification = classifications[k];
    const { index, message, chat, from, descriptor, sourceDescription, batchContext, contentHash } = item;

    const jobInsert = await run(
      db,
      `INSERT INTO ingestion_jobs (
        college_id, batch_id, sequence_no, update_id, source_chat_id, source_chat_title,
        source_message_id, media_group_id, actor_id, file_id, file_unique_id, content_hash,
        original_filename, detected_type, mime_type, file_size, caption, extracted_metadata,
        clean_title, confidence, classification_source, status, attempts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', 1)`,
      [
        collegeId,
        batchContext.batch_id,
        batchContext.sequence_no,
        null,
        String(chat.id),
        chat.title || null,
        message.message_id || null,
        descriptor.mediaGroupId,
        from?.id ?? null,
        descriptor.fileId,
        descriptor.fileUniqueId,
        contentHash,
        descriptor.originalFilename,
        descriptor.detectedType,
        descriptor.mimeType,
        descriptor.fileSize,
        sourceDescription || null,
        JSON.stringify(classification.extractedMetadata || {}),
        classification.cleanTitle,
        classification.confidence,
        classification.classificationSource,
      ],
    );
    const jobId = Number(jobInsert?.lastInsertRowid ?? jobInsert?.meta?.last_row_id ?? 0);

    try {
      if (classification.status === 'matched' && classification.matchedFolderId) {
        const folderDup = await findDuplicateResource(db, {
          collegeId,
          folderId: classification.matchedFolderId,
          cleanTitle: classification.cleanTitle,
          descriptor,
        });
        if (folderDup.isDuplicate) {
          await run(
            db,
            `UPDATE ingestion_jobs
             SET status = 'duplicate',
                 status_reason = ?,
                 matched_folder_id = ?,
                 duplicate_of_content_id = ?,
                 clean_title = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [
              folderDup.reason,
              Number(classification.matchedFolderId),
              folderDup.duplicateOfContentId,
              folderDup.existingTitle || classification.cleanTitle,
              jobId,
            ],
          );
          results[index] = {
            ok: true,
            status: 'duplicate',
            jobId,
            reason: folderDup.reason,
            existingTitle: folderDup.existingTitle,
            duplicateOfContentId: folderDup.duplicateOfContentId,
          };
          continue;
        }

        await run(
          db,
          'UPDATE ingestion_batch_contexts SET hint_folder_id = ? WHERE chat_id = ? AND college_id = ?',
          [Number(classification.matchedFolderId), scopedBatchContextKey(collegeId, chat.id), collegeId],
        ).catch(() => {});

        const inserted = await insertAndArchiveClassifiedResource(db, bot, env, {
          jobId,
          folderId: classification.matchedFolderId,
          cleanTitle: classification.cleanTitle,
          fileId: descriptor.fileId,
          detectedType: descriptor.detectedType,
          originalFilename: descriptor.originalFilename,
          extractedMetadata: classification.extractedMetadata,
          actorId: from?.id ?? null,
          sourceType: 'ai_auto',
        });

        results[index] = {
          ok: true,
          status: 'inserted',
          jobId,
          batchId: batchContext.batch_id,
          sequenceNo: batchContext.sequence_no,
          contentId: inserted.contentId,
          folderId: inserted.folderId,
          matchedPath: classification.matchedPath,
          cleanTitle: classification.cleanTitle,
          archiveMessageId: inserted.archiveMessageId,
        };
      } else {
        await run(
          db,
          `UPDATE ingestion_jobs
           SET status = 'pending_approval',
               status_reason = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [classification.reason, jobId],
        );

        const propInsert = await run(
          db,
          `INSERT INTO structure_proposals (
            college_id, job_id, batch_id, closest_parent_id, proposed_path_json,
            proposed_path_display, extracted_info_json, reason, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            collegeId,
            jobId,
            batchContext.batch_id,
            Number(classification.closestParentId || 0),
            JSON.stringify(classification.proposedSegments || []),
            classification.proposedPathDisplay || 'مسار مقترح جديد',
            JSON.stringify(classification.extractedMetadata || {}),
            classification.reason,
          ],
        );
        const proposalId = Number(propInsert?.lastInsertRowid ?? propInsert?.meta?.last_row_id ?? 0);

        await sendOwnerApprovalNotification(db, bot, env, {
          job: {
            id: jobId,
            batchId: batchContext.batch_id,
            originalFilename: descriptor.originalFilename,
            detectedType: descriptor.detectedType,
            caption: sourceDescription,
          },
          proposal: {
            id: proposalId,
            proposedPathDisplay: classification.proposedPathDisplay,
            reason: classification.reason,
          },
          classification,
        });

        results[index] = {
          ok: true,
          status: 'pending_approval',
          jobId,
          proposalId,
          batchId: batchContext.batch_id,
          sequenceNo: batchContext.sequence_no,
          cleanTitle: classification.cleanTitle,
          proposedPath: classification.proposedPathDisplay,
          reason: classification.reason,
        };
      }
    } catch (err) {
      const errMsg = String(err?.message || err).slice(0, 400);
      await run(
        db,
        `UPDATE ingestion_jobs SET status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [errMsg, jobId],
      ).catch(() => {});
      await recordContentManagerAudit(db, {
        actorId: from?.id ?? null,
        actorRole: 'system',
        action: 'ai_content.ingestion_failed',
        targetType: 'ingestion_job',
        targetId: jobId,
        details: { error: errMsg },
      });
      const ownerId = await resolveOwnerTelegramId(db, env).catch(() => null);
      if (ownerId && bot?.sendMessage) {
        await bot.sendMessage(
          ownerId,
          `❌ <b>فشلت معالجة ملف ضمن الدفعة ولم يُدرج.</b>\nالمهمة: <code>#${jobId}</code>\nالملف: <code>${esc(descriptor.originalFilename)}</code>\nالخطأ: <code>${esc(errMsg)}</code>`,
          { parse_mode: 'HTML' },
        ).catch(() => {});
      }
      results[index] = { ok: false, status: 'failed', jobId, error: errMsg };
    }
  }

  return results;
}

/**
 * Execute an explicit Owner decision on a pending approval job / proposal.
 *
 * Actions:
 *   - `approve_create`: Owner authorizes creating the proposed hierarchy path and inserting the file.
 *   - `approve_batch_create`: Owner authorizes creating the proposed hierarchy path and inserting all pending files in the same batch (or with the same proposed path).
 *   - `route_existing`: Owner selects an existing `targetFolderId` and inserts the file without creating new structure.
 *   - `postpone`: Owner postpones the decision.
 *   - `reject`: Owner rejects the resource.
 */
export async function executeOwnerApprovalDecision(
  db,
  bot,
  env,
  { ownerId, jobId, action, targetFolderId = null },
) {
  await ensureContentManagerSchema(db);
  // Enforce strict Owner authorization
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: `owner_decision:${action}`,
    actorRole: 'owner',
    target: jobId,
  });

  const collegeId = String(env?.COLLEGE_ID || 'default');
  const jobRow = await get(
    db,
    `SELECT id, batch_id, file_id, original_filename, detected_type, clean_title, extracted_metadata, status, content_id
     FROM ingestion_jobs WHERE id = ? AND college_id = ?`,
    [Number(jobId), collegeId],
  );
  if (!jobRow) {
    return { ok: false, text: '⚠️ مهمة الاستيعاب غير موجودة.' };
  }

  const [id, batchId, fileId, originalFilename, detectedType, cleanTitle, rawMeta, jobStatus, existingContentId] = jobRow;
  if (action !== 'postpone' && ['inserted', 'duplicate', 'rejected'].includes(String(jobStatus || '').toLowerCase())) {
    return {
      ok: true,
      alreadyProcessed: true,
      status: String(jobStatus),
      contentId: existingContentId ? Number(existingContentId) : null,
      text: `ℹ️ تمت معالجة هذا الطلب (#${id}) مسبقاً بحالة: <code>${esc(jobStatus)}</code>.`,
    };
  }

  let extractedMetadata = {};
  try {
    extractedMetadata = rawMeta ? JSON.parse(rawMeta) : {};
  } catch {
    extractedMetadata = {};
  }

  const propRow = await get(
    db,
    `SELECT id, closest_parent_id, proposed_path_json, proposed_path_display
     FROM structure_proposals WHERE job_id = ? AND college_id = ? ORDER BY id DESC LIMIT 1`,
    [Number(id), collegeId],
  );

  const hasCompleteAcademicMetadata = (meta) => {
    const isGlobalBooks =
      isGlobalReferenceResource(meta?.section || '', meta) &&
      String(meta?.sectionNodeType || '').toLowerCase() === 'books';
    return Boolean(
      meta?.level &&
      meta?.term &&
      meta?.subject &&
      (isGlobalBooks ||
        (['theory', 'practical'].includes(String(meta?.teachingMode || '').toLowerCase()) &&
          (meta?.instructorName || meta?.contentProviderName))) &&
      meta?.section,
    );
  };

  const hasCompleteAcademicFolderPath = async (folderId) => {
    const chain = await all(
      db,
      `WITH RECURSIVE folder_chain(id, parent_id, name, node_type, keywords, depth) AS (
         SELECT id, parent_id, name, node_type, keywords, 0 FROM folders WHERE id = ?
         UNION ALL
         SELECT f.id, f.parent_id, f.name, f.node_type, f.keywords, fc.depth + 1
         FROM folders f JOIN folder_chain fc ON f.id = fc.parent_id
       )
       SELECT id, parent_id, name, node_type, keywords FROM folder_chain ORDER BY depth DESC`,
      [Number(folderId)],
    ).catch(() => []);
    if (!chain.length) return { ok: false, reason: '⚠️ القسم المختار غير موجود.' };
    const roles = new Set(
      chain.map((row) =>
        inferFolderSemanticRole({ id: row[0], parentId: row[1], name: row[2], nodeType: row[3], keywords: row[4] }),
      ),
    );
    const leafRow = chain[chain.length - 1];
    const leafNode = { id: leafRow[0], parentId: leafRow[1], name: leafRow[2], nodeType: leafRow[3], keywords: leafRow[4] };
    const leafRole = inferFolderSemanticRole(leafNode);
    if (!isMediaCompatibleWithFolder(detectedType, leafNode)) {
      return { ok: false, reason: `⚠️ نوع الملف (${detectedType}) لا يتناسب مع القسم المختار (${leafNode.name}). اختر قسماً مناسباً.` };
    }
    if (['year', 'term', 'block'].includes(leafRole)) {
      return { ok: false, reason: '⚠️ هذا المجلد يمثل مستوىً أو بلوكاً تجميعياً؛ استعرضه واختر المادة أو القسم الفرعي المطلوب.' };
    }
    const childRow = await get(db, 'SELECT COUNT(*) FROM folders WHERE parent_id = ?', [Number(folderId)]).catch(() => [0]);
    const isLeaf = Number(childRow?.[0] ?? 0) === 0;
    const hasSubject = roles.has('subject');
    if (hasSubject && (isLeaf || roles.has('category') || roles.has('doctor') || roles.has('content_provider'))) {
      return { ok: true };
    }
    if (isLeaf) return { ok: true };
    return {
      ok: false,
      reason: '⚠️ هذا المجلد يحتوي أقساماً فرعية؛ استعرضه واختر القسم الفرعي النهائي المطلوب إدراج الملف فيه.',
    };
  };

  if (action === 'postpone') {
    await run(
      db,
      "UPDATE ingestion_jobs SET status = 'pending_approval', status_reason = 'postponed_by_owner', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [Number(id)],
    );
    if (propRow) {
      await run(
        db,
        "UPDATE structure_proposals SET status = 'postponed', decided_by = ?, decided_at = CURRENT_TIMESTAMP WHERE id = ?",
        [Number(ownerId), Number(propRow[0])],
      );
    }
    await recordContentManagerAudit(db, {
      actorId: Number(ownerId),
      actorRole: 'owner',
      action: 'owner_structure.postpone',
      targetType: 'ingestion_job',
      targetId: id,
    });
    return { ok: true, status: 'postponed', text: `⏳ تم تأجيل البت في الملف (#${id}): <b>${esc(cleanTitle || originalFilename)}</b>.` };
  }

  if (action === 'reject') {
    await run(
      db,
      "UPDATE ingestion_jobs SET status = 'rejected', status_reason = 'rejected_by_owner', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [Number(id)],
    );
    if (propRow) {
      await run(
        db,
        "UPDATE structure_proposals SET status = 'rejected', decided_by = ?, decided_at = CURRENT_TIMESTAMP WHERE id = ?",
        [Number(ownerId), Number(propRow[0])],
      );
    }
    await recordContentManagerAudit(db, {
      actorId: Number(ownerId),
      actorRole: 'owner',
      action: 'owner_structure.reject',
      targetType: 'ingestion_job',
      targetId: id,
    });
    return { ok: true, status: 'rejected', text: `❌ تم رفض استيعاب الملف (#${id}): <b>${esc(cleanTitle || originalFilename)}</b>.` };
  }

  if (action === 'route_existing') {
    const fid = Number(targetFolderId);
    const folderRow = await get(db, 'SELECT id, name FROM folders WHERE id = ?', [fid]);
    if (!folderRow) {
      return { ok: false, text: '⚠️ القسم المختار غير موجود.' };
    }
    const destCheck = await hasCompleteAcademicFolderPath(fid);
    if (!destCheck.ok) {
      return { ok: false, status: 'incomplete_destination', text: destCheck.reason };
    }
    const inserted = await insertAndArchiveClassifiedResource(db, bot, env, {
      jobId: id,
      folderId: fid,
      cleanTitle: cleanTitle || originalFilename || 'مورد أكاديمي',
      fileId,
      detectedType,
      originalFilename,
      extractedMetadata,
      actorId: Number(ownerId),
      sourceType: 'owner_approved',
    });
    if (propRow) {
      await run(
        db,
        "UPDATE structure_proposals SET status = 'routed_existing', decided_by = ?, decided_at = CURRENT_TIMESTAMP, created_folder_id = ? WHERE id = ?",
        [Number(ownerId), fid, Number(propRow[0])],
      );
    }
    return {
      ok: true,
      status: 'inserted',
      folderId: fid,
      contentId: inserted.contentId,
      text:
        `✅ <b>تم توجيه وإدراج الملف في القسم الموجود بنجاح!</b>\n\n` +
        `📄 <b>${esc(cleanTitle || originalFilename)}</b>\n` +
        `📂 القسم: <b>${esc(folderRow[1])}</b> (#${fid})`,
    };
  }

  if (action === 'approve_create' || action === 'approve_batch_create') {
    if (!hasCompleteAcademicMetadata(extractedMetadata)) {
      return { ok: false, status: 'needs_owner_input', text: '⚠️ لا يمكن اعتماد هذا المسار بعد. أكمل اسم المادة، وحدد النظري/العملي، وأدخل اسم الدكتور أو مقدم الشروحات، وتأكد من تحديد فئة المحتوى.' };
    }

    // Reload authoritative live DB tree so any sections created since the proposal
    // was queued are reused atomically instead of recreated or duplicated.
    const liveTree = await loadAuthoritativeFolderTree(db);
    const liveResolution = resolveAcademicHierarchyFromTree(
      liveTree,
      extractedMetadata,
      { detectedType },
    );

    if (liveResolution.status === 'ambiguous') {
      return {
        ok: false,
        status: 'manual_routing_required',
        text: `⚠️ ${esc(liveResolution.reason || 'الوجهة غامضة نظراً لتطابق أكثر من قسم في قاعدة البيانات.')} استخدم «اختيار قسم موجود يدوياً» لحسم الوجهة.`,
      };
    }

    let closestParentId = liveResolution.closestParentId || 0;
    let segments = [];
    if (liveResolution.status === 'exact_match' && liveResolution.matchedFolderId) {
      segments = [];
    } else {
      const freshSegments = buildMissingSegmentsFromParent(liveTree, closestParentId, extractedMetadata);
      if (freshSegments.length > 0) {
        segments = freshSegments;
      } else {
        closestParentId = propRow ? Number(propRow[1] || 0) : 0;
        try {
          segments = propRow ? JSON.parse(propRow[2] || '[]') : [];
        } catch {
          segments = [];
        }
      }
      if (!segments.length) {
        return {
          ok: false,
          status: 'manual_routing_required',
          text: '⚠️ لا يمكن إنشاء مسار تلقائياً لأن التصنيف لا يحتوي على عقد مقترحة آمنة. استخدم «اختيار قسم موجود يدوياً» لحسم الوجهة أولاً.',
        };
      }
    }

    let siblingJobs = [];
    if (action === 'approve_batch_create') {
      siblingJobs = await all(
        db,
        `SELECT id, file_id, original_filename, detected_type, clean_title, extracted_metadata
         FROM ingestion_jobs
         WHERE college_id = ? AND batch_id = ? AND status = 'pending_approval' AND id != ?
         ORDER BY sequence_no ASC, id ASC`,
        [collegeId, String(batchId), Number(id)],
      );
      const incompleteSibling = siblingJobs.find((sJob) => {
        let siblingMeta = {};
        try { siblingMeta = sJob[5] ? JSON.parse(sJob[5]) : {}; } catch { siblingMeta = {}; }
        return !hasCompleteAcademicMetadata(siblingMeta) ||
          String(siblingMeta.level || '') !== String(extractedMetadata.level || '') ||
          String(siblingMeta.term || '') !== String(extractedMetadata.term || '') ||
          String(siblingMeta.block || '') !== String(extractedMetadata.block || '') ||
          String(siblingMeta.subject || '') !== String(extractedMetadata.subject || '') ||
          String(siblingMeta.teachingMode || '') !== String(extractedMetadata.teachingMode || '') ||
          String(siblingMeta.section || '') !== String(extractedMetadata.section || '') ||
          String(siblingMeta.instructorName || siblingMeta.contentProviderName || '') !== String(extractedMetadata.instructorName || extractedMetadata.contentProviderName || '');
      });
      if (incompleteSibling) {
        return { ok: false, status: 'batch_review_required', text: `⚠️ لا يمكن اعتماد الدفعة كلها لأن الملف #${incompleteSibling[0]} لا يملك بيانات أكاديمية مكتملة أو لا يطابق المستوى/الفصل/البلوك/المادة/النظري-العملي. اعتمد الملف الحالي منفرداً ثم راجع بقية الملفات.` };
      }
    }

    let leafFolderId;
    if (liveResolution.status === 'exact_match' && liveResolution.matchedFolderId) {
      leafFolderId = Number(liveResolution.matchedFolderId);
    } else {
      const created = await ownerCreateAcademicHierarchyChain(db, env, {
        ownerId: Number(ownerId),
        actorRole: 'owner',
        parentFolderId: closestParentId,
        segments,
      });
      leafFolderId = created.leafFolderId;
    }

    const inserted = await insertAndArchiveClassifiedResource(db, bot, env, {
      jobId: id,
      folderId: leafFolderId,
      cleanTitle: cleanTitle || originalFilename || 'مورد أكاديمي',
      fileId,
      detectedType,
      originalFilename,
      extractedMetadata,
      actorId: Number(ownerId),
      sourceType: 'owner_approved',
    });

    if (propRow) {
      const propStatus = liveResolution.status === 'exact_match' ? 'routed_existing' : 'approved';
      await run(
        db,
        'UPDATE structure_proposals SET status = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP, created_folder_id = ? WHERE id = ?',
        [propStatus, Number(ownerId), leafFolderId, Number(propRow[0])],
      );
    }

    let batchInsertedCount = 1;
    if (action === 'approve_batch_create') {
      for (const sJob of siblingJobs) {
        let sMeta = {};
        try {
          sMeta = sJob[5] ? JSON.parse(sJob[5]) : {};
        } catch {
          sMeta = {};
        }
        const sibDup = await findDuplicateResource(db, {
          collegeId,
          fileId: sJob[1],
          folderId: leafFolderId,
          cleanTitle: sJob[4] || sJob[2] || '',
        });
        if (sibDup.isDuplicate) {
          await run(
            db,
            "UPDATE ingestion_jobs SET status = 'duplicate', status_reason = ?, matched_folder_id = ?, duplicate_of_content_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [sibDup.reason, leafFolderId, sibDup.duplicateOfContentId, Number(sJob[0])],
          ).catch(() => {});
          continue;
        }
        await insertAndArchiveClassifiedResource(db, bot, env, {
          jobId: Number(sJob[0]),
          folderId: leafFolderId,
          cleanTitle: sJob[4] || sJob[2] || 'مورد أكاديمي',
          fileId: sJob[1],
          detectedType: sJob[3],
          originalFilename: sJob[2],
          extractedMetadata: sMeta,
          actorId: Number(ownerId),
          sourceType: 'owner_approved',
        });
        await run(
          db,
          "UPDATE structure_proposals SET status = 'approved', decided_by = ?, decided_at = CURRENT_TIMESTAMP, created_folder_id = ? WHERE job_id = ? AND college_id = ?",
          [Number(ownerId), leafFolderId, Number(sJob[0]), collegeId],
        ).catch(() => {});
        batchInsertedCount += 1;
      }
    }

    const pathRows = await all(
      db,
      `WITH RECURSIVE folder_chain(id, parent_id, name, depth) AS (
         SELECT id, parent_id, name, 0 FROM folders WHERE id = ?
         UNION ALL
         SELECT f.id, f.parent_id, f.name, fc.depth + 1
         FROM folders f JOIN folder_chain fc ON f.id = fc.parent_id
       )
       SELECT name FROM folder_chain ORDER BY depth DESC`,
      [Number(leafFolderId)],
    ).catch(() => []);
    const persistedPath = pathRows
      .map((row) => String(row?.[0] ?? '').trim())
      .filter((name) => name && !/^(undefined|null)$/i.test(name));
    const proposedPath = String(propRow?.[3] || '')
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part && !/^(undefined|null)$/i.test(part))
      .join(' / ');
    const pathDisplay = persistedPath.length
      ? persistedPath.join(' / ')
      : proposedPath || segments.map((s) => String(s?.name || '').trim()).filter(Boolean).join(' / ') || `القسم #${leafFolderId}`;
    return {
      ok: true,
      status: 'inserted',
      folderId: leafFolderId,
      contentId: inserted.contentId,
      batchInsertedCount,
      text:
        `✅ <b>تم اعتماد ${liveResolution.status === 'exact_match' ? 'الوجهة الموجودة' : 'إنشاء المسار الأكاديمي'} وإدراج ${batchInsertedCount > 1 ? `الدفعة (${batchInsertedCount} ملفات)` : 'الملف'} وأرشفتها بنجاح!</b>\n\n` +
        `🧭 المسار المعتمد: <code>${esc(pathDisplay)}</code> (#${leafFolderId})\n` +
        `📄 المورد: <b>${esc(cleanTitle || originalFilename)}</b>`,
    };
  }

  return { ok: false, text: '⚠️ إجراء غير معروف.' };
}

/**
 * Retry failed ingestion jobs (`status = 'failed'`).
 */
export async function retryFailedIngestionJobs(db, bot, env, { ownerId, jobId = null }) {
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: 'retry_failed_jobs',
    actorRole: 'owner',
  });
  await ensureContentManagerSchema(db);

  const collegeId = String(env?.COLLEGE_ID || 'default');
  const rows = jobId
    ? await all(
        db,
        "SELECT id, file_id, file_unique_id, original_filename, detected_type, mime_type, file_size, caption, batch_id FROM ingestion_jobs WHERE college_id = ? AND id = ? AND status = 'failed'",
        [collegeId, Number(jobId)],
      )
    : await all(
        db,
        "SELECT id, file_id, file_unique_id, original_filename, detected_type, mime_type, file_size, caption, batch_id FROM ingestion_jobs WHERE college_id = ? AND status = 'failed' ORDER BY id ASC LIMIT 25",
        [collegeId],
      );

  let retried = 0;
  let inserted = 0;
  let queuedForApproval = 0;

  for (const row of rows) {
    const [id, fileId, fileUniqueId, originalFilename, detectedType, mimeType, fileSize, caption, batchId] = row;
    retried += 1;
    await run(db, 'UPDATE ingestion_jobs SET attempts = attempts + 1 WHERE id = ?', [Number(id)]);

    const descriptor = {
      fileId,
      fileUniqueId,
      originalFilename: originalFilename || 'مورد أكاديمي',
      detectedType: detectedType || 'doc',
      telegramStorageType: toStorageFileType(detectedType),
      mimeType,
      fileSize,
      caption: caption || '',
      text: detectedType === 'text' ? fileId : '',
      forwardChatTitle: '',
      mediaGroupId: null,
    };

    try {
      const classification = await classifyAcademicResource({
        db,
        env,
        bot,
        descriptor,
      });

      if (classification.status === 'matched' && classification.matchedFolderId) {
        await insertAndArchiveClassifiedResource(db, bot, env, {
          jobId: Number(id),
          folderId: classification.matchedFolderId,
          cleanTitle: classification.cleanTitle,
          fileId,
          detectedType,
          originalFilename,
          extractedMetadata: classification.extractedMetadata,
          actorId: Number(ownerId),
          sourceType: 'ai_auto',
        });
        inserted += 1;
      } else {
        await run(
          db,
          "UPDATE ingestion_jobs SET status = 'pending_approval', status_reason = ?, clean_title = ?, error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          [classification.reason, classification.cleanTitle, Number(id)],
        );
        await run(
          db,
          `INSERT INTO structure_proposals (
            college_id, job_id, batch_id, closest_parent_id, proposed_path_json,
            proposed_path_display, extracted_info_json, reason, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            collegeId,
            Number(id),
            String(batchId || 'retry'),
            Number(classification.closestParentId || 0),
            JSON.stringify(classification.proposedSegments || []),
            classification.proposedPathDisplay || 'مسار مقترح جديد',
            JSON.stringify(classification.extractedMetadata || {}),
            classification.reason,
          ],
        );
        queuedForApproval += 1;
      }
    } catch (err) {
      await run(
        db,
        'UPDATE ingestion_jobs SET error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [String(err?.message || err).slice(0, 400), Number(id)],
      ).catch(() => {});
    }
  }

  return {
    ok: true,
    retried,
    inserted,
    queuedForApproval,
    text:
      `🔄 <b>اكتملت إعادة محاولة المهام الفاشلة</b>\n\n` +
      `• إجمالي المحاولات: <b>${retried}</b>\n` +
      `• تم إدراجها تلقائياً: <b>${inserted}</b>\n` +
      `• حُوّلت لطابور الموافقة: <b>${queuedForApproval}</b>`,
  };
}

/**
 * Dedicated AI Content Management System — Public Entrypoint & Update Router.
 */

import { all, get, run } from '../db/d1/core.js';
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
  normalizeInstructorName,
  toStorageFileType,
} from './classifier.js';
import {
  canonicalizeFacetEntry,
  doesFolderMatchFacet,
  inferFolderSemanticRole,
  isGlobalReferenceResource,
  resolveAcademicHierarchyFromTree,
} from './taxonomy.js';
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

const escapeContentManagerHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function loadProposalEditDraft(db, jobId, env = {}) {
  const collegeId = String(env?.COLLEGE_ID || 'default');
  return get(
    db,
    `SELECT j.id, j.clean_title, j.detected_type, j.extracted_metadata,
            p.id, p.closest_parent_id, p.proposed_path_json, p.proposed_path_display, p.reason
     FROM ingestion_jobs j
     LEFT JOIN structure_proposals p ON p.job_id = j.id
     WHERE j.id = ? AND j.college_id = ? ORDER BY p.id DESC LIMIT 1`,
    [Number(jobId), collegeId],
  );
}

async function buildProposalEditMenu(db, jobId, env = {}) {
  const row = await loadProposalEditDraft(db, jobId, env);
  if (!row) {
    return {
      text: '⚠️ طلب الإدراج غير موجود.',
      reply_markup: { inline_keyboard: [[{ text: '⬅️ الموافقات', callback_data: 'cm_approvals' }]] },
    };
  }
  let segments = [];
  let meta = {};
  try { segments = JSON.parse(row[6] || '[]'); } catch { segments = []; }
  try { meta = JSON.parse(row[3] || '{}'); } catch { meta = {}; }

  const tree = await loadAuthoritativeFolderTree(db);
  const liveResolution = resolveAcademicHierarchyFromTree(tree, meta, { detectedType: row[2] || 'doc' });
  const isExactExisting = liveResolution.status === 'exact_match' && Boolean(liveResolution.matchedNode);
  const isAmbiguous = liveResolution.status === 'ambiguous';

  const displayDestination = isExactExisting
    ? liveResolution.matchedNode.fullPath
    : isAmbiguous
      ? `⚠️ ملتبس (${(liveResolution.ambiguousCandidates || []).slice(0, 2).map((c) => c.fullPath).join(' | ')})`
      : (row[7] || 'بحاجة إلى استكمال');

  const lines = [
    `🧭 <b>مراجعة بيانات الملف (#${row[0]})</b>`,
    `📄 العنوان: <b>${escapeContentManagerHtml(row[1] || 'غير محدد')}</b>`,
    `🎓 المستوى: <b>${escapeContentManagerHtml(meta.level || 'غير محدد')}</b>`,
    `📅 الترم: <b>${escapeContentManagerHtml(meta.term || 'غير محدد')}</b>`,
    `🗂 النوع: <code>${escapeContentManagerHtml(row[2] || 'غير محدد')}</code>`,
    `📚 المادة: <b>${escapeContentManagerHtml(meta.subject || 'غير محددة')}</b>`,
    `🧩 البلوك: <b>${escapeContentManagerHtml(meta.block || 'مادة طولية / لا يوجد بلوك')}</b>`,
    `👨‍🏫 الدكتور: <b>${escapeContentManagerHtml(meta.instructorName || 'غير محدد')}</b>`,
    `🧑‍🏫 مقدم الشروحات/المصدر: <b>${escapeContentManagerHtml(meta.contentProviderName || 'غير محدد')}</b>`,
    `📖 المسار: <b>${meta.teachingMode === 'practical' ? 'العملي' : meta.teachingMode === 'theory' ? 'النظري' : 'غير محدد'}</b>`,
    `📂 القسم: <b>${escapeContentManagerHtml(meta.section || 'غير محدد')}</b>`,
    `${isExactExisting ? '✅ الوجهة الموجودة في القاعدة' : '🧱 المسار المقترح'}: <code>${escapeContentManagerHtml(displayDestination)}</code>`,
    '',
    isExactExisting
      ? 'القسم مطابق لمجلد موجود بالفعل في قاعدة البيانات — يمكنك إدراج الملف فيه مباشرة دون إنشاء أي قسم جديد.'
      : isAmbiguous
        ? 'توجد أكثر من وجهة مطابقة في القاعدة؛ حدد المعلومة الفارقة أو اختر الوجهة يدوياً.'
        : 'اختر عنصراً لتعديله. بعد كل تعديل ستعود إلى هذه القائمة لتكمل بقية البيانات بالتسلسل.',
  ];
  const keyboard = [
    [{ text: '✏️ المستوى الدراسي', callback_data: `cm_app_edit_field:${jobId}:level` }],
    [{ text: '✏️ الترم', callback_data: `cm_app_edit_field:${jobId}:term` }],
    [{ text: '✏️ اسم المادة', callback_data: `cm_app_edit_field:${jobId}:subject` }],
    [{ text: '✏️ البلوك (اختياري)', callback_data: `cm_app_edit_field:${jobId}:block` }],
    [{ text: '✏️ اسم الدكتور', callback_data: `cm_app_edit_field:${jobId}:instructor` }],
    [{ text: '✏️ مقدم الشروحات/المصدر', callback_data: `cm_app_edit_field:${jobId}:presenter` }],
    [{ text: '📖 تحديد نظري/عملي', callback_data: `cm_app_mode_menu:${jobId}` }],
    [{ text: '✏️ اسم القسم', callback_data: `cm_app_edit_field:${jobId}:section` }],
    [{ text: '✏️ عنوان الملف', callback_data: `cm_app_edit_field:${jobId}:title` }],
    [{ text: '🎞 تغيير نوع المحتوى', callback_data: `cm_app_type_menu:${jobId}` }],
  ];
  if (!isExactExisting && !isAmbiguous) {
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index] || {};
      keyboard.push([{
        text: `✏️ تعديل اسم: ${escapeContentManagerHtml(String(segment.name || 'قسم غير مسمى').slice(0, 30))}`,
        callback_data: `cm_app_edit_segment:${jobId}:${index}`,
      }]);
    }
  }
  const isGlobalBooks =
    isGlobalReferenceResource(meta.section || '', meta) &&
    String(meta.sectionNodeType || '').toLowerCase() === 'books';
  keyboard.push([{ text: '📂 اختيار وجهة موجودة', callback_data: `cm_app_pick:${jobId}:0` }]);
  if (isExactExisting) {
    keyboard.push([{ text: '✅ القسم موجود بالفعل — إدراج هنا الآن', callback_data: `cm_app_route:${jobId}:${liveResolution.matchedNode.id}` }]);
  } else if (
    !isAmbiguous &&
    segments.length &&
    meta.level &&
    meta.term &&
    meta.subject &&
    (isGlobalBooks || (meta.teachingMode && (meta.instructorName || meta.contentProviderName))) &&
    meta.section
  ) {
    keyboard.push([{ text: '✅ اعتماد إنشاء المسار وإدراج الملف', callback_data: `cm_app_create:${jobId}` }]);
  }
  keyboard.push([{ text: '⬅️ تفاصيل الطلب', callback_data: `cm_app_view:${jobId}` }]);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

function parseProposalSegments(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter((segment) => segment && typeof segment === 'object') : [];
  } catch {
    return [];
  }
}

async function buildProposalPathDisplay(db, parentId, segments) {
  const parentRows = Number(parentId) > 0
    ? await all(
        db,
        `WITH RECURSIVE folder_chain(id, parent_id, name, depth) AS (
           SELECT id, parent_id, name, 0 FROM folders WHERE id = ?
           UNION ALL
           SELECT f.id, f.parent_id, f.name, fc.depth + 1
           FROM folders f JOIN folder_chain fc ON f.id = fc.parent_id
         )
         SELECT name FROM folder_chain ORDER BY depth DESC`,
        [Number(parentId)],
      ).catch(() => [])
    : [];
  const parentNames = parentRows
    .map((row) => String(row?.[0] ?? '').trim())
    .filter((name) => name && !/^(undefined|null)$/i.test(name));
  const segmentNames = segments
    .map((segment) => String(segment?.name ?? '').trim())
    .filter((name) => name && !/^(undefined|null)$/i.test(name));
  return [...parentNames, ...segmentNames].join(' / ') || 'يلزم تحديد الوجهة';
}

async function reconcileProposalSegments(db, parentId, meta, detectedType, existingSegments = []) {
  const tree = await loadAuthoritativeFolderTree(db);
  const parentNode = Number(parentId) > 0 ? tree.byId.get(Number(parentId)) || null : null;
  const ancestorNodes = parentNode?.chain || [];
  const ancestorNames = new Set(ancestorNodes.map((n) => normalizeAcademicToken(n.name)));
  const ancestorRoles = new Set(ancestorNodes.map((n) => inferFolderSemanticRole(n, tree)).filter((r) => r !== 'general'));
  const existing = Array.isArray(existingSegments) ? existingSegments : [];
  const categoryTypes = ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','summaries','mcq','books','slides','transcripts','links'];
  const desired = [
    meta.level ? { name: meta.level, nodeType: 'year' } : null,
    meta.term ? { name: meta.term, nodeType: 'term' } : null,
    meta.block ? { name: meta.block, nodeType: 'block' } : null,
    meta.subject ? { name: meta.subject, nodeType: 'subject' } : null,
    meta.teachingMode ? { name: meta.teachingMode === 'practical' ? 'العملي' : 'النظري', nodeType: meta.teachingMode } : null,
    meta.instructorName ? { name: normalizeInstructorName(meta.instructorName) || meta.instructorName, nodeType: 'doctor' } : null,
    meta.contentProviderName ? { name: `مقدم الشروحات - ${meta.contentProviderName}`, nodeType: 'content_provider' } : null,
  ].filter(Boolean);

  // Keep AI-proposed custom academic groupings, but never let them replace the canonical spine.
  for (const segment of existing) {
    const nodeType = String(segment?.nodeType || 'general').toLowerCase();
    if (categoryTypes.includes(nodeType) || ['year','term','block','subject','theory','practical','doctor','content_provider'].includes(nodeType)) continue;
    if (!desired.some((item) => normalizeAcademicToken(item.name) === normalizeAcademicToken(segment?.name || ''))) {
      desired.push({ name: String(segment.name || '').trim(), nodeType });
    }
  }

  const section = meta.section
    ? { name: String(meta.section).trim(), nodeType: String(meta.sectionNodeType || detectedType || 'document').toLowerCase() }
    : existing.find((segment) => categoryTypes.includes(String(segment?.nodeType || '').toLowerCase()));
  if (section?.name) desired.push({ name: section.name, nodeType: section.nodeType || 'document' });

  const seenTypes = new Set(ancestorRoles);
  const seenNames = new Set(ancestorNames);
  return desired.filter((segment) => {
    const type = String(segment.nodeType || '').toLowerCase();
    const semanticType = categoryTypes.includes(type) ? 'category' : type;
    const name = String(segment.name || '').trim();
    const normName = normalizeAcademicToken(name);
    if (!name || !normName || seenTypes.has(semanticType) || seenNames.has(normName)) return false;
    // Also reject if any ancestor matches this segment via bilingual taxonomy equivalence
    const ancestorFacetMatch = ancestorNodes.some((anc) => {
      const ancRole = inferFolderSemanticRole(anc, tree);
      if (ancRole !== semanticType && ancRole !== 'general') return false;
      return doesFolderMatchFacet(anc, semanticType, name) > 0;
    });
    if (ancestorFacetMatch) return false;
    seenTypes.add(semanticType);
    seenNames.add(normName);
    return true;
  });
}

function canonicalAcademicFacet(value, group) {
  const raw = String(value || '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const matched = canonicalizeFacetEntry(group, raw);
  return matched ? { name: matched.canonical, nodeType: matched.nodeType } : { name: raw, nodeType: null };
}

async function resolveProposalDraftAgainstLiveTree(db, { meta, detectedType, currentParentId: _currentParentId = 0, existingSegments = [] }) {
  const tree = await loadAuthoritativeFolderTree(db);
  const liveResolution = resolveAcademicHierarchyFromTree(tree, meta, { detectedType });

  if (liveResolution.status === 'exact_match' && liveResolution.matchedNode) {
    return {
      parentId: Number(liveResolution.matchedNode.parentId || 0),
      segments: [],
      pathDisplay: liveResolution.matchedNode.fullPath,
      reason: liveResolution.reason,
      matchedFolderId: liveResolution.matchedNode.id,
      liveResolution,
    };
  }

  if (liveResolution.status === 'ambiguous') {
    return {
      parentId: Number(liveResolution.closestParentId || 0),
      segments: [],
      pathDisplay: `⚠️ ملتبس (${(liveResolution.ambiguousCandidates || []).slice(0, 2).map((c) => c.fullPath).join(' | ')})`,
      reason: liveResolution.reason,
      matchedFolderId: null,
      liveResolution,
    };
  }

  const nextParentId = liveResolution.closestParentId > 0
    ? Number(liveResolution.closestParentId)
    : 0;
  const segments = liveResolution.missingSegments.length > 0
    ? liveResolution.missingSegments
    : await reconcileProposalSegments(db, nextParentId, meta, detectedType, existingSegments);
  const pathDisplay = await buildProposalPathDisplay(db, nextParentId, segments);
  return {
    parentId: nextParentId,
    segments,
    pathDisplay,
    reason: liveResolution.reason || 'مسار بحاجة لموافقة المالك',
    matchedFolderId: null,
    liveResolution,
  };
}

async function saveProposalEdit(db, jobId, field, value, env = {}) {
  const row = await loadProposalEditDraft(db, jobId, env);
  if (!row) return { ok: false, message: 'لم أجد طلب الإدراج المرتبط بهذه الجلسة.' };
  const detectedType = String(row[2] || 'doc');
  const meta = (() => { try { return JSON.parse(row[3] || '{}'); } catch { return {}; } })();
  const proposalId = Number(row[4] || 0);
  let parentId = Number(row[5] || 0);
  let segments = parseProposalSegments(row[6]);
  const cleanValue = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!cleanValue) return { ok: false, message: 'الاسم فارغ. أرسل اسماً صحيحاً.' };

  if (field === 'level') {
    const normalizedLevel = canonicalAcademicFacet(cleanValue, 'levels').name;
    meta.level = normalizedLevel === cleanValue && /(?:^|\s)(?:1|first|one)(?:$|\s)/i.test(cleanValue) ? 'السنة الأولى'
      : normalizedLevel === cleanValue && /(?:^|\s)(?:2|second|two)(?:$|\s)/i.test(cleanValue) ? 'السنة الثانية'
      : normalizedLevel === cleanValue && /(?:^|\s)(?:3|third|three)(?:$|\s)/i.test(cleanValue) ? 'السنة الثالثة'
      : normalizedLevel === cleanValue && /(?:^|\s)(?:4|fourth|four)(?:$|\s)/i.test(cleanValue) ? 'السنة الرابعة'
      : normalizedLevel === cleanValue && /(?:^|\s)(?:5|fifth|five)(?:$|\s)/i.test(cleanValue) ? 'السنة الخامسة'
      : normalizedLevel === cleanValue && /(?:^|\s)(?:6|sixth|six)(?:$|\s)/i.test(cleanValue) ? 'السنة السادسة'
      : normalizedLevel;
  } else if (field === 'block') {
    meta.block = /^(?:بدون\s*بلوك|لا\s*يوجد|مادة\s*طولية|none|no\s*block)$/i.test(cleanValue)
      ? null
      : canonicalAcademicFacet(cleanValue, 'blocks').name;
  } else if (field === 'term') {
    const normalizedTerm = /(?:الثاني|second|2)/i.test(cleanValue) ? 'الفصل الثاني' : /(?:الأول|اول|first|1)/i.test(cleanValue) ? 'الفصل الأول' : cleanValue;
    meta.term = canonicalAcademicFacet(normalizedTerm, 'terms').name;
  } else if (field === 'title') {
    await run(db, 'UPDATE ingestion_jobs SET clean_title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [cleanValue, Number(jobId)]);
  } else if (field === 'subject') {
    meta.subject = canonicalAcademicFacet(cleanValue, 'subjects').name;
    meta.subjectConflict = null;
    const existing = segments.find((segment) => segment.nodeType === 'subject');
    if (existing) existing.name = cleanValue;
    else {
      const ancestors = parentId > 0 ? await all(
        db,
        `WITH RECURSIVE folder_chain(id, parent_id, name, node_type, depth) AS (
           SELECT id, parent_id, name, node_type, 0 FROM folders WHERE id = ?
           UNION ALL
           SELECT f.id, f.parent_id, f.name, f.node_type, fc.depth + 1
           FROM folders f JOIN folder_chain fc ON f.id = fc.parent_id
         ) SELECT name, node_type FROM folder_chain`,
        [parentId],
      ).catch(() => []) : [];
      const parentAlreadyHasSubject = ancestors.some((ancestor) => String(ancestor?.[1] || '').toLowerCase() === 'subject');
      if (!parentAlreadyHasSubject) segments.unshift({ name: cleanValue, nodeType: 'subject' });
    }
    if (meta.teachingMode && !segments.some((segment) => ['theory', 'practical'].includes(String(segment.nodeType || '').toLowerCase()))) {
      segments.push({ name: meta.teachingMode === 'practical' ? 'العملي' : 'النظري', nodeType: meta.teachingMode });
    }
    if (meta.instructorName && !segments.some((segment) => String(segment.nodeType || '').toLowerCase() === 'doctor')) {
      const resourceIndex = segments.findIndex((segment) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','slides','transcripts','links'].includes(String(segment.nodeType || '').toLowerCase()));
      segments.splice(resourceIndex < 0 ? segments.length : resourceIndex, 0, { name: normalizeInstructorName(meta.instructorName) || meta.instructorName, nodeType: 'doctor' });
    }
    if (meta.contentProviderName && !segments.some((segment) => String(segment.nodeType || '').toLowerCase() === 'content_provider')) {
      const resourceIndex = segments.findIndex((segment) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','summaries','mcq','books','slides','transcripts','links'].includes(String(segment.nodeType || '').toLowerCase()));
      segments.splice(resourceIndex < 0 ? segments.length : resourceIndex, 0, { name: `مقدم الشروحات - ${meta.contentProviderName}`, nodeType: 'content_provider' });
    }
    if (meta.section && !segments.some((segment) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','summaries','mcq','books','slides','transcripts','links'].includes(String(segment.nodeType || '').toLowerCase()))) {
      segments.push({ name: meta.section, nodeType: String(meta.sectionNodeType || detectedType || 'document') });
    }
  } else if (field === 'instructor') {
    const normalized = normalizeInstructorName(cleanValue);
    if (!normalized) return { ok: false, message: 'لم أستطع قراءة اسم الدكتور. أرسل الاسم فقط، مثال: عارف عبد المغني.' };
    meta.instructorName = normalized;
    const existing = segments.find((segment) => ['doctor', 'instructor', 'teacher'].includes(String(segment.nodeType || '').toLowerCase()));
    if (existing) {
      existing.name = normalized;
      existing.nodeType = 'doctor';
    } else {
      const resourceIndex = segments.findIndex((segment) => ['video', 'audio', 'photo', 'pdf', 'word', 'powerpoint', 'spreadsheet', 'document', 'general'].includes(String(segment.nodeType || '').toLowerCase()));
      segments.splice(resourceIndex < 0 ? segments.length : resourceIndex, 0, { name: normalized, nodeType: 'doctor' });
    }
  } else if (field === 'presenter') {
    meta.contentProviderName = cleanValue.replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '').trim();
    const existing = segments.find((segment) => String(segment.nodeType || '').toLowerCase() === 'content_provider');
    const name = `مقدم الشروحات - ${cleanValue}`;
    if (existing) existing.name = name;
    else {
      const resourceIndex = segments.findIndex((segment) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','summaries','mcq','books','slides','transcripts','links'].includes(String(segment.nodeType || '').toLowerCase()));
      segments.splice(resourceIndex < 0 ? segments.length : resourceIndex, 0, { name, nodeType: 'content_provider' });
    }
  } else if (field === 'section') {
    const canonicalSection = canonicalAcademicFacet(cleanValue, 'sections');
    meta.section = canonicalSection.name;
    const nodeType = String(canonicalSection.nodeType || meta.sectionNodeType || detectedType || 'document');
    meta.sectionNodeType = nodeType;
    const existing = segments.find((segment) => ['video', 'audio', 'photo', 'pdf', 'word', 'powerpoint', 'spreadsheet', 'document', 'general'].includes(String(segment.nodeType || '').toLowerCase()));
    if (existing) {
      existing.name = cleanValue;
      existing.nodeType = nodeType;
    } else {
      segments.push({ name: cleanValue, nodeType });
    }
  } else if (field.startsWith('segment:')) {
    const index = Number(field.split(':')[1]);
    if (!Number.isInteger(index) || index < 0 || index >= segments.length) return { ok: false, message: 'هذا القسم لم يعد موجوداً في المسار المقترح.' };
    const segment = segments[index];
    const nodeType = String(segment.nodeType || '').toLowerCase();
    if (nodeType === 'subject') meta.subject = cleanValue;
    else if (nodeType === 'year') meta.level = cleanValue;
    else if (nodeType === 'term') meta.term = cleanValue;
    else if (nodeType === 'block') meta.block = cleanValue;
    else if (nodeType === 'theory' || nodeType === 'practical') {
      meta.teachingMode = nodeType;
      segment.name = nodeType === 'practical' ? 'العملي' : 'النظري';
    } else if (nodeType === 'doctor') {
      meta.instructorName = normalizeInstructorName(cleanValue) || cleanValue;
    } else if (nodeType === 'content_provider') {
      meta.contentProviderName = cleanValue.replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '').trim();
    } else if (['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','general','summaries','mcq','books','slides','transcripts','links'].includes(nodeType)) {
      meta.section = cleanValue;
      meta.sectionNodeType = nodeType;
    } else {
      segment.name = cleanValue;
    }
  } else {
    return { ok: false, message: 'حقل التعديل غير معروف.' };
  }

  const resolved = await resolveProposalDraftAgainstLiveTree(db, {
    meta,
    detectedType,
    currentParentId: parentId,
    existingSegments: segments,
  });
  parentId = resolved.parentId;
  segments = resolved.segments;
  const pathDisplay = resolved.pathDisplay;

  await run(
    db,
    'UPDATE ingestion_jobs SET extracted_metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [JSON.stringify(meta), Number(jobId)],
  );
  if (proposalId) {
    await run(
      db,
      'UPDATE structure_proposals SET closest_parent_id = ?, proposed_path_json = ?, proposed_path_display = ?, extracted_info_json = ?, reason = COALESCE(?, reason) WHERE id = ?',
      [parentId, JSON.stringify(segments), pathDisplay, JSON.stringify(meta), resolved.reason || null, proposalId],
    );
  }
  return { ok: true, pathDisplay, matchedFolderId: resolved.matchedFolderId, parentId, segments };
}

/**
 * Consume the owner's sequential text answers while editing an ingestion proposal.
 */
export async function handleContentManagerOwnerMessage(ctx, bot, env = {}) {
  const session = ctx.userData?.cm_proposal_edit;
  if (!session?.jobId || !session?.field || ctx.message?.chat?.type !== 'private') return null;
  if (!(await isStrictPlatformOwner(ctx.db, ctx.from?.id, env))) return null;

  const answer = String(ctx.text || '').trim();
  if (answer.startsWith('/') && !/^\/cancel$/i.test(answer)) {
    return ctx.reply('أنت في وضع تعديل بيانات الملف. أرسل الاسم المطلوب أو اكتب /cancel للإلغاء.', { parse_mode: 'HTML' });
  }
  if (/^\/cancel$/i.test(answer) || /^(?:إلغاء|الغاء|cancel)$/i.test(answer)) {
    ctx.userData.cm_proposal_edit = null;
    return ctx.reply('تم إلغاء تعديل بيانات هذا الطلب. لم يتم إدراج الملف أو إنشاء أي قسم.', {
      reply_markup: { inline_keyboard: [[{ text: '📋 طلبات الموافقة', callback_data: 'cm_approvals' }]] },
      parse_mode: 'HTML',
    });
  }
  const result = await saveProposalEdit(ctx.db, Number(session.jobId), String(session.field), answer, env);
  if (!result.ok) return ctx.reply(`⚠️ ${result.message}\nأرسل الإجابة مجدداً أو اكتب /cancel للإلغاء.`, { parse_mode: 'HTML' });

  ctx.userData.cm_proposal_edit = { jobId: Number(session.jobId), field: null };
  const screen = await buildProposalEditMenu(ctx.db, Number(session.jobId), env);
  return ctx.reply(`✅ تم حفظ التعديل.\n🧭 المسار الحالي: <code>${result.pathDisplay || 'تم تحديث البيانات'}</code>\n\n${screen.text}`, {
    reply_markup: screen.reply_markup,
    parse_mode: 'HTML',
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

  if (data.startsWith('cm_app_caption:')) {
    const jobId = Number(data.split(':')[1]);
    const collegeId = String(env?.COLLEGE_ID || 'default');
    const row = await get(db, 'SELECT caption FROM ingestion_jobs WHERE id = ? AND college_id = ?', [jobId, collegeId]);
    const sourceText = String(row?.[0] || '').trim();
    await ctx.answer();
    if (!sourceText) return ctx.reply('ℹ️ لا يوجد نص أو وصف أصلي محفوظ لهذا الملف.');
    const chunks = [];
    let remaining = sourceText;
    while (remaining.length > 3500) {
      let cut = remaining.lastIndexOf('\n', 3500);
      if (cut < 1750) cut = 3500;
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).replace(/^\n+/, '');
    }
    if (remaining) chunks.push(remaining);
    for (let index = 0; index < chunks.length; index++) {
      const label = chunks.length > 1 ? ` (${index + 1}/${chunks.length})` : '';
      await ctx.reply(`📝 <b>النص الأصلي للملف #${jobId}${label}</b>\n<pre>${escapeContentManagerHtml(chunks[index])}</pre>`, { parse_mode: 'HTML' });
    }
    return null;
  }

  if (data.startsWith('cm_app_edit:')) {
    const jobId = Number(data.split(':')[1]);
    ctx.userData.cm_proposal_edit = { jobId, field: null };
    const screen = await buildProposalEditMenu(db, jobId, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_edit_field:') || data.startsWith('cm_app_edit_segment:')) {
    const parts = data.split(':');
    const jobId = Number(parts[1]);
    const field = data.startsWith('cm_app_edit_segment:') ? `segment:${parts[2]}` : parts[2];
    const prompts = {
      level: 'أرسل المستوى الدراسي (مثال: السنة الثانية).',
      term: 'أرسل الترم (الفصل الأول أو الفصل الثاني).',
      block: 'أرسل اسم البلوك (مثال: CVS BLOCK)، أو اكتب «بدون بلوك» إذا كانت المادة طولية وتتبع الترم مباشرة.',
      subject: 'أرسل اسم المادة الصحيح (مثال: Anatomy).',
      instructor: 'أرسل اسم الدكتور فقط (مثال: عارف عبد المغني). سيُحفظ بالصيغة الموحدة: د. عارف عبد المغني.',
      presenter: 'أرسل اسم مقدم الشروحات أو مصدر المحتوى (مثال: اللجنة العلمية دفعة 15). سيُنشأ له مجلد مستقل عن دكتور المادة.',
      section: 'أرسل اسم القسم المطلوب (مثال: فيديوهات أو محاضرات أو ملخصات).',
      title: 'أرسل عنوان الملف الصحيح.',
    };
    ctx.userData.cm_proposal_edit = { jobId, field };
    await ctx.answer();
    return ctx.editMessageText(
      `✏️ <b>تعديل بيانات الطلب #${jobId}</b>\n${prompts[field] || 'أرسل الاسم الجديد لهذا القسم.'}\n\nأرسل رسالة نصية واحدة. بعد حفظها ستعود إلى قائمة التعديلات لتكمل بالتسلسل. اكتب /cancel للإلغاء.`,
      { reply_markup: { inline_keyboard: [[{ text: '↩️ رجوع', callback_data: `cm_app_edit:${jobId}` }]] }, parse_mode: 'HTML' },
    );
  }

  if (data.startsWith('cm_app_mode_menu:')) {
    const jobId = Number(data.split(':')[1]);
    await ctx.answer();
    return ctx.editMessageText('📖 <b>حدد القسم الذي يتبعه المحتوى:</b>', {
      reply_markup: { inline_keyboard: [
        [{ text: '📘 النظري', callback_data: `cm_app_set_mode:${jobId}:theory` }],
        [{ text: '🧪 العملي', callback_data: `cm_app_set_mode:${jobId}:practical` }],
        [{ text: '⬅️ رجوع', callback_data: `cm_app_edit:${jobId}` }],
      ] },
      parse_mode: 'HTML',
    });
  }

  if (data.startsWith('cm_app_set_mode:')) {
    const [, jobIdRaw, mode] = data.split(':');
    const jobId = Number(jobIdRaw);
    if (!['theory', 'practical'].includes(mode)) {
      await ctx.answer();
      return ctx.editMessageText('⚠️ اختيار غير صالح.');
    }
    const row = await loadProposalEditDraft(db, jobId, env);
    if (!row) {
      await ctx.answer();
      return ctx.editMessageText('⚠️ الطلب غير موجود.');
    }
    const meta = (() => { try { return JSON.parse(row[3] || '{}'); } catch { return {}; } })();
    meta.teachingMode = mode;
    const resolved = await resolveProposalDraftAgainstLiveTree(db, {
      meta,
      detectedType: String(row[2] || 'doc'),
      currentParentId: Number(row[5] || 0),
      existingSegments: parseProposalSegments(row[6]),
    });
    await run(db, 'UPDATE ingestion_jobs SET extracted_metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [JSON.stringify(meta), jobId]);
    if (Number(row[4] || 0)) {
      await run(
        db,
        'UPDATE structure_proposals SET closest_parent_id = ?, proposed_path_json = ?, proposed_path_display = ?, extracted_info_json = ?, reason = COALESCE(?, reason) WHERE id = ?',
        [resolved.parentId, JSON.stringify(resolved.segments), resolved.pathDisplay, JSON.stringify(meta), resolved.reason || null, Number(row[4])],
      );
    }
    const screen = await buildProposalEditMenu(db, jobId, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_type_menu:')) {
    const jobId = Number(data.split(':')[1]);
    const types = [['video', '🎬 فيديو'], ['audio', '🎧 صوت'], ['pdf', '📕 PDF'], ['word', '📝 Word'], ['powerpoint', '📊 PowerPoint'], ['spreadsheet', '📈 جدول'], ['photo', '🖼 صورة'], ['doc', '📎 ملف']];
    const keyboard = types.map(([type, label]) => [{ text: label, callback_data: `cm_app_set_type:${jobId}:${type}` }]);
    keyboard.push([{ text: '⬅️ رجوع', callback_data: `cm_app_edit:${jobId}` }]);
    await ctx.answer();
    return ctx.editMessageText('🎞 <b>اختر نوع المحتوى الصحيح:</b>', { reply_markup: { inline_keyboard: keyboard }, parse_mode: 'HTML' });
  }

  if (data.startsWith('cm_app_set_type:')) {
    const [, jobIdRaw, type] = data.split(':');
    const jobId = Number(jobIdRaw);
    const typeNames = {
      video: { name: 'فيديوهات', nodeType: 'video' },
      audio: { name: 'تسجيلات صوتية', nodeType: 'audio' },
      pdf: { name: 'محاضرات', nodeType: 'document' },
      word: { name: 'محاضرات', nodeType: 'document' },
      powerpoint: { name: 'سلايدات وعروض تقديمية', nodeType: 'slides' },
      spreadsheet: { name: 'ملفات وجداول', nodeType: 'spreadsheet' },
      photo: { name: 'صور وفلاشات', nodeType: 'photo' },
      doc: { name: 'ملفات', nodeType: 'general' },
    };
    const row = await loadProposalEditDraft(db, jobId, env);
    if (!row) {
      await ctx.answer();
      return ctx.editMessageText('⚠️ الطلب غير موجود.');
    }
    const meta = (() => { try { return JSON.parse(row[3] || '{}'); } catch { return {}; } })();
    meta.section = typeNames[type]?.name || 'ملفات';
    meta.sectionNodeType = typeNames[type]?.nodeType || 'general';
    meta.sectionExplicit = true;
    const resolved = await resolveProposalDraftAgainstLiveTree(db, {
      meta,
      detectedType: type,
      currentParentId: Number(row[5] || 0),
      existingSegments: parseProposalSegments(row[6]),
    });
    await run(db, 'UPDATE ingestion_jobs SET detected_type = ?, extracted_metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [type, JSON.stringify(meta), jobId]);
    if (Number(row[4] || 0)) {
      await run(
        db,
        'UPDATE structure_proposals SET closest_parent_id = ?, proposed_path_json = ?, proposed_path_display = ?, extracted_info_json = ?, reason = COALESCE(?, reason) WHERE id = ?',
        [resolved.parentId, JSON.stringify(resolved.segments), resolved.pathDisplay, JSON.stringify(meta), resolved.reason || null, Number(row[4])],
      );
    }
    ctx.userData.cm_proposal_edit = { jobId, field: null };
    const screen = await buildProposalEditMenu(db, jobId, env);
    await ctx.answer();
    return ctx.editMessageText(screen.text, { reply_markup: screen.reply_markup, parse_mode: 'HTML' });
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

/**
 * Dedicated AI Content Management System — Minimal Owner-Only Telegram Control Interface.
 *
 * Exposes ONLY academic content management, batch ingestion statistics,
 * AI provider configuration, input/archive channel configuration,
 * pending structure approval queue, automatically inserted resources,
 * failed jobs, duplicate detection reports, and processing/audit logs.
 */

import { all, get } from '../db/d1/core.js';
import { aiRegistryGetAll, aiUsageStats } from '../db/d1/aiRegistry.js';
import { getFolders } from '../db/d1/registry.js';
import { hasKey } from '../ai/providers.js';
import {
  getSingleCollegeSecretsMap,
  listSingleCollegeSecrets,
} from '../security/workerSecretVault.js';
import { resolveWorkerArchiveChannelAsync } from '../telegram/workerAdmin.js';
import { ensureContentManagerSchema, isStrictPlatformOwner } from './schema.js';
import { normalizeChatIdentifier } from './pipeline.js';
import { loadAuthoritativeFolderTree } from './classifier.js';
import { inferFolderSemanticRole, isGlobalReferenceResource, resolveAcademicHierarchyFromTree } from './taxonomy.js';

const kb = (rows) => ({ inline_keyboard: rows });
const btn = (text, callback_data) => ({ text, callback_data });
const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

export function buildUnauthorizedContentManagerNotice() {
  return {
    text:
      '🔒 <b>نظام إدارة المحتوى الأكاديمي بالذكاء الاصطناعي</b>\n\n' +
      'هذه اللوحة مخصصة حصرياً لمالك المنصة لإدارة التصنيف والإدراج التلقائي للمحتوى الأكاديمي والموافقة على المسارات الجديدة.',
    reply_markup: kb([[btn('🏠 الرئيسية', 'home')]]),
  };
}

/**
 * Retrieve aggregate processing statistics for the owner dashboard.
 */
export async function getContentManagerStats(db, env = {}) {
  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const statusRows = await all(
    db,
    'SELECT status, COUNT(*) FROM ingestion_jobs WHERE college_id = ? GROUP BY status',
    [collegeId],
  ).catch(() => []);

  const counts = {
    inserted: 0,
    pending_approval: 0,
    duplicate: 0,
    failed: 0,
    rejected: 0,
    processing: 0,
    total: 0,
  };
  for (const [st, cnt] of statusRows) {
    const n = Number(cnt || 0);
    counts[String(st)] = n;
    counts.total += n;
  }

  const foldersRow = await get(db, 'SELECT COUNT(*) FROM folders').catch(() => [0]);
  const contentRow = await get(db, 'SELECT COUNT(*) FROM content').catch(() => [0]);
  const archiveRow = await get(
    db,
    "SELECT COUNT(*) FROM archive_sync WHERE status = 'published'",
  ).catch(() => [0]);

  const inputSetting = await get(
    db,
    "SELECT value FROM settings WHERE key = 'input_channel_id' LIMIT 1",
  ).catch(() => null);
  const inputChannel =
    normalizeChatIdentifier(inputSetting?.[0] || env?.INPUT_CHANNEL_ID || env?.MEDBOT_INPUT_CHANNEL || '') ||
    'جميع القنوات والمجموعات المضاف إليها البوت + محادثة المالك';

  const archiveChannel = (await resolveWorkerArchiveChannelAsync(db, env)) || 'غير مضبوطة';

  return {
    ...counts,
    totalFolders: Number(foldersRow?.[0] ?? 0),
    totalContent: Number(contentRow?.[0] ?? 0),
    totalArchived: Number(archiveRow?.[0] ?? 0),
    inputChannel,
    archiveChannel,
  };
}

/**
 * Main Owner-Only Control Interface (`/start`, `/admin`, `cm_home`, `home`, `admin`).
 */
export async function buildContentManagerHome(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const stats = await getContentManagerStats(db, env);

  const text = [
    '🤖 <b>نظام MEDBOT الذكي لإدارة واستيعاب المحتوى الأكاديمي</b>',
    '━━━━━━━━━━━━━━━━━━',
    '<i>المبدأ الأساسي: الذكاء الاصطناعي يصنف ويدير المحتوى؛ ومالك المنصة وحده يتحكم في الهيكل الأكاديمي.</i>',
    '',
    `📥 <b>مصدر الإدخال:</b> <code>${esc(stats.inputChannel)}</code>`,
    `🗄 <b>قناة الأرشيف:</b> <code>${esc(stats.archiveChannel)}</code>`,
    '',
    '📊 <b>ملخص المعالجة المباشر:</b>',
    `• ✅ مُدرج ومؤرشف تلقائياً: <b>${stats.inserted}</b> (إجمالي المحتوى: <b>${stats.totalContent}</b>)`,
    `• ⏳ طلبات موافقة معلقة: <b>${stats.pending_approval}</b>`,
    `• ♻️ تكرارات تم منعها: <b>${stats.duplicate}</b>`,
    `• ⚠️ مهام فاشلة: <b>${stats.failed}</b>`,
    `• 📁 الأقسام الأكاديمية المعتمدة: <b>${stats.totalFolders}</b>`,
    '',
    '💡 <b>طريقة العمل:</b> وجّه (Forward) أي ملفات أو دفعات من <b>أي قناة</b> (حتى لو لم يكن البوت مشرفاً فيها) إلى هذه المحادثة مباشرةً أو إلى قناة الإدخال الخاصة بالبوت ليتم فرزها وإدراجها وأرشفتها تلقائياً.',
  ].join('\n');

  const rows = [
    [
      btn(
        `⏳ طلبات الموافقة والدفعات (${stats.pending_approval})`,
        'cm_approvals',
      ),
    ],
    [
      btn(`✅ المُدرج تلقائياً (${stats.inserted})`, 'cm_inserted'),
      btn(`📊 إحصائيات المعالجة`, 'cm_stats'),
    ],
    [
      btn(`♻️ تقارير التكرار (${stats.duplicate})`, 'cm_duplicates'),
      btn(`⚠️ المهام الفاشلة (${stats.failed})`, 'cm_failed'),
    ],
    [
      btn('📥 قنوات الإدخال والاستقبال', 'cm_channels'),
      btn('🤖 مزودو الذكاء الاصطناعي', 'cm_ai'),
    ],
    [
      btn('🗂 إدارة الهيكل الأكاديمي (للمالك)', 'admin_folders'),
      btn('🛡 سجل التدقيق والعمليات', 'cm_logs'),
    ],
    [
      btn('⬅️ لوحة الإدارة', 'admin'),
      btn('🏠 الرئيسية', 'home'),
    ],
  ];

  return { text, reply_markup: kb(rows) };
}

/**
 * Detailed Processing Statistics Screen (`cm_stats`).
 */
export async function buildContentManagerStatsScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const stats = await getContentManagerStats(db, env);
  const aiStats = await aiUsageStats(db).catch(() => ({ total: 0, success: 0, avgLatency: 0 }));

  const text = [
    '📊 <b>إحصائيات معالجة واستيعاب المحتوى الأكاديمي</b>',
    '━━━━━━━━━━━━━━━━━━',
    `📦 إجمالي الملفات المستلمة: <b>${stats.total}</b>`,
    `✅ تم إدراجها تلقائياً في الأقسام: <b>${stats.inserted}</b>`,
    `⏳ بانتظار موافقة المالك على المسار: <b>${stats.pending_approval}</b>`,
    `♻️ ملفات مكررة تم حجبها: <b>${stats.duplicate}</b>`,
    `❌ ملفات مرفوضة من المالك: <b>${stats.rejected}</b>`,
    `⚠️ مهام فاشلة قابلة لإعادة المحاولة: <b>${stats.failed}</b>`,
    '',
    '🗄 <b>قاعدة البيانات والأرشيف:</b>',
    `• إجمالي الأقسام الأكاديمية: <b>${stats.totalFolders}</b>`,
    `• إجمالي الموارد المسجلة: <b>${stats.totalContent}</b>`,
    `• الموارد الموثقة في قناة الأرشيف: <b>${stats.totalArchived}</b>`,
    '',
    '🤖 <b>أداء محرك الذكاء الاصطناعي:</b>',
    `• طلبات التصنيف: <b>${aiStats.total ?? 0}</b> (ناجحة: <b>${aiStats.success ?? 0}</b>)`,
  ].join('\n');

  return {
    text,
    reply_markup: kb([
      [btn('🔄 تحديث الإحصائيات', 'cm_stats')],
      [btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')],
    ]),
  };
}

/**
 * Automatically Inserted Resources Screen (`cm_inserted`).
 */
export async function buildAutoInsertedScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const rows = await all(
    db,
    `SELECT j.id, j.clean_title, j.original_filename, j.detected_type, j.matched_folder_id,
            f.name, j.archive_message_id, j.created_at
     FROM ingestion_jobs j
     LEFT JOIN folders f ON f.id = j.matched_folder_id
     WHERE j.college_id = ? AND j.status = 'inserted'
     ORDER BY j.id DESC LIMIT 15`,
    [collegeId],
  ).catch(() => []);

  const lines = [
    '✅ <b>أحدث الموارد المُدرجة والمؤرشفة تلقائياً</b>',
    '━━━━━━━━━━━━━━━━━━',
  ];

  const btnRows = [];
  const seenFolderIds = new Set();
  if (!rows.length) {
    lines.push('لا توجد موارد مُدرجة تلقائياً بعد. أرسل أو وجّه ملفاتك إلى قناة الإدخال أو المحادثة للبدء.');
  } else {
    for (const [id, title, origName, dtype, fid, fname, arcMsgId] of rows) {
      const arcBadge = arcMsgId ? '🗄' : '';
      lines.push(
        `• <b>#${id}</b> [${esc(dtype)}] <b>${esc(title || origName)}</b>\n` +
          `  📂 القسم: ${esc(fname || `#${fid}`)} ${arcBadge}`,
      );
      if (fid && !seenFolderIds.has(Number(fid))) {
        seenFolderIds.add(Number(fid));
        btnRows.push([
          btn(`📂 فتح قسم: ${String(fname || fid).slice(0, 26)}`, `admin_folder:${fid}`),
        ]);
      }
    }
  }

  const uniqueFolderBtns = btnRows.slice(0, 5);
  uniqueFolderBtns.push([btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')]);

  return { text: lines.join('\n'), reply_markup: kb(uniqueFolderBtns) };
}

/**
 * Pending Owner Approval Requests & Batch Queue (`cm_approvals`).
 */
export async function buildPendingApprovalsScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const rows = await all(
    db,
    `SELECT j.id, j.batch_id, j.original_filename, j.detected_type, j.clean_title,
            p.proposed_path_display, p.reason
     FROM ingestion_jobs j
     LEFT JOIN structure_proposals p ON p.job_id = j.id
     WHERE j.college_id = ? AND j.status = 'pending_approval'
     ORDER BY j.sequence_no ASC, j.id ASC LIMIT 20`,
    [collegeId],
  ).catch(() => []);

  const lines = [
    '⏳ <b>طابور طلبات موافقة المالك والدفعات المعلقة</b>',
    '━━━━━━━━━━━━━━━━━━',
    '<i>لا يُسمح للذكاء الاصطناعي بإنشاء أي قسم دون تفويضك الصريح. يمكنك اعتماد الملف فردياً أو اعتماد الدفعة كاملة بضغطة واحدة:</i>',
    '',
  ];

  const kbRows = [];
  if (!rows.length) {
    lines.push('✅ لا توجد أي طلبات موافقة معلقة حالياً.');
  } else {
    for (const [jobId, , origName, dtype, cleanTitle, propPath] of rows) {
      lines.push(
        `🔹 <b>#${jobId}</b> | <code>${esc(origName || cleanTitle)}</code> (${esc(dtype)})\n` +
          `   🧭 المقترح: <code>${esc(propPath || 'مسار جديد')}</code>`,
      );
      kbRows.push([
        btn(`✅ اعتماد #${jobId}`, `cm_app_create:${jobId}`),
        btn(`📦 اعتماد دفعة #${jobId}`, `cm_app_batch_create:${jobId}`),
        btn(`🔍 تفاصيل #${jobId}`, `cm_app_view:${jobId}`),
      ]);
    }
  }

  kbRows.push([btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')]);
  return { text: lines.join('\n'), reply_markup: kb(kbRows) };
}

/**
 * Single Pending Job Detail Card (`cm_app_view:<jobId>`).
 */
export async function buildApprovalJobDetailScreen(db, user, jobId, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const collegeId = String(env?.COLLEGE_ID || 'default');
  const row = await get(
    db,
    `SELECT j.id, j.batch_id, j.original_filename, j.detected_type, j.clean_title, j.caption, j.extracted_metadata,
            p.proposed_path_display, p.reason
     FROM ingestion_jobs j
     LEFT JOIN structure_proposals p ON p.job_id = j.id
     WHERE j.id = ? AND j.college_id = ? LIMIT 1`,
    [Number(jobId), collegeId],
  );
  if (!row) {
    return {
      text: '⚠️ هذا الطلب لم يعد موجوداً.',
      reply_markup: kb([[btn('⬅️ طلبات الموافقة', 'cm_approvals')]]),
    };
  }
  const [id, , origName, dtype, cleanTitle, caption, rawMeta, propPath, reason] = row;
  let meta = {};
  try { meta = rawMeta ? JSON.parse(rawMeta) : {}; } catch { meta = {}; }

  const tree = await loadAuthoritativeFolderTree(db);
  const liveResolution = resolveAcademicHierarchyFromTree(tree, meta, { detectedType: dtype || 'doc' });
  const isExactExisting = liveResolution.status === 'exact_match' && Boolean(liveResolution.matchedNode);
  const isAmbiguous = liveResolution.status === 'ambiguous';

  const isGlobalBooks =
    isGlobalReferenceResource(meta.section || '', meta) &&
    String(meta.sectionNodeType || '').toLowerCase() === 'books';
  const canCreate = !isExactExisting && !isAmbiguous && Boolean(
    meta.level && meta.term && meta.subject &&
    (isGlobalBooks ||
      (['theory', 'practical'].includes(String(meta.teachingMode || '').toLowerCase()) &&
        (meta.instructorName || meta.contentProviderName))) &&
    meta.section
  );
  const livePathDisplay = isExactExisting
    ? liveResolution.matchedNode.fullPath
    : liveResolution.missingSegments?.length
      ? [
          ...(liveResolution.closestParentNode?.chain?.map((c) => c.name) || []),
          ...liveResolution.missingSegments.map((s) => s.name),
        ].join(' / ')
      : propPath;

  const text = [
    `🔔 <b>تفاصيل طلب الموافقة (#${id})</b>`,
    '━━━━━━━━━━━━━━━━━━',
    `📎 <b>الملف الأصلي:</b> <code>${esc(origName)}</code>`,
    `📄 <b>العنوان المقترح:</b> <b>${esc(cleanTitle)}</b>`,
    `🗂 <b>النوع المكتشف:</b> <code>${esc(dtype)}</code>`,
    `🎓 <b>المستوى:</b> ${esc(meta.level || 'غير محدد')}`,
    `📅 <b>الترم:</b> ${esc(meta.term || 'غير محدد')}`,
    `📚 <b>المادة:</b> ${esc(meta.subject || 'غير محددة')}`,
    `📖 <b>القسم:</b> ${esc(meta.teachingMode === 'practical' ? 'العملي' : meta.teachingMode === 'theory' ? 'النظري' : 'غير محدد')}`,
    `👨‍🏫 <b>المقدم:</b> ${esc(meta.instructorName || meta.contentProviderName || 'غير محدد')}`,
    `📂 <b>فئة المحتوى:</b> ${esc(meta.section || 'غير محددة')}`,
    caption ? '📝 <b>الوصف الكامل:</b> أُرسل النص الأصلي كاملاً في رسالة مستقلة مرتبطة بهذا الطلب.' : '',
    `${isExactExisting ? '✅ <b>القسم المطابق الموجود:</b>' : '🧭 <b>المسار المقترح:</b>'} <code>${esc(livePathDisplay)}</code>`,
    `⚠️ <b>السبب:</b> ${esc(isExactExisting ? liveResolution.reason : isAmbiguous ? liveResolution.reason : reason)}`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    text,
    reply_markup: kb([
      ...(isExactExisting ? [
        [btn('✅ القسم موجود بالفعل — إدراج هنا الآن', `cm_app_route:${id}:${liveResolution.matchedNode.id}`)],
      ] : []),
      ...(canCreate ? [
        [btn('✅ اعتماد إنشاء المسار وإدراج الملف', `cm_app_create:${id}`)],
        [btn('📦 اعتماد المسار وإدراج كل ملفات الدفعة', `cm_app_batch_create:${id}`)],
      ] : []),
      [btn('🧭 استكمال المعلومات وتعديل الأسماء', `cm_app_edit:${id}`)],
      ...(caption ? [[btn('📝 عرض النص الأصلي كاملاً', `cm_app_caption:${id}`)]] : []),
      [btn('📂 اختيار قسم موجود يدوياً', `cm_app_pick:${id}:0`)],
      [btn('⏳ تأجيل', `cm_app_postpone:${id}`), btn('❌ رفض', `cm_app_reject:${id}`)],
      [btn('⬅️ رجوع لطابور الموافقات', 'cm_approvals')],
    ]),
  };
}

/**
 * Interactive Existing-Folder Picker for routing a pending job (`cm_app_pick:<jobId>:<parentId>`).
 */
export async function buildApprovalExistingFolderPicker(db, user, jobId, parentId = 0, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const tree = await loadAuthoritativeFolderTree(db);
  const pid = Number(parentId) || 0;
  const children = await getFolders(db, pid);
  const rows = [];

  if (pid > 0) {
    const cur = tree.byId.get(pid) || null;
    const curRole = cur ? inferFolderSemanticRole(cur, tree) : 'general';
    if (!['year', 'term', 'block'].includes(curRole) && (cur?.isLeaf || ['subject', 'category', 'doctor', 'content_provider', 'theory', 'practical'].includes(curRole))) {
      rows.push([
        btn(`✅ إدراج الملف هنا في: ${String(cur?.name || pid).slice(0, 28)}`, `cm_app_route:${jobId}:${pid}`),
      ]);
    }
    if (cur?.parentId !== undefined) {
      rows.push([btn('⬆️ المستوى الأعلى', `cm_app_pick:${jobId}:${Number(cur.parentId || 0)}`)]);
    }
  }

  for (const [fid, fname] of children) {
    const node = tree.byId.get(Number(fid));
    const role = node ? inferFolderSemanticRole(node, tree) : 'general';
    const isContainer = ['year', 'term', 'block'].includes(role) || (node && !node.isLeaf && role === 'subject');
    if (isContainer) {
      rows.push([btn(`📁 استعراض: ${String(fname).slice(0, 32)}`, `cm_app_pick:${jobId}:${fid}`)]);
    } else if (node?.isLeaf) {
      rows.push([
        btn(`📥 إدراج في: ${String(fname).slice(0, 26)}`, `cm_app_route:${jobId}:${fid}`),
        btn(`📁`, `cm_app_pick:${jobId}:${fid}`),
      ]);
    } else {
      rows.push([
        btn(`📁 استعراض: ${String(fname).slice(0, 24)}`, `cm_app_pick:${jobId}:${fid}`),
        btn(`📥 إدراج هنا`, `cm_app_route:${jobId}:${fid}`),
      ]);
    }
  }

  rows.push([btn('⬅️ رجوع لتفاصيل الطلب', `cm_app_view:${jobId}`)]);
  return {
    text: `📂 <b>اختر القسم الموجود لإدراج الملف (#${jobId}) فيه:</b>`,
    reply_markup: kb(rows),
  };
}

/**
 * Duplicate Detection Reports Screen (`cm_duplicates`).
 */
export async function buildDuplicatesReportScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const rows = await all(
    db,
    `SELECT id, original_filename, detected_type, status_reason, duplicate_of_content_id, created_at
     FROM ingestion_jobs
     WHERE college_id = ? AND status = 'duplicate'
     ORDER BY id DESC LIMIT 20`,
    [collegeId],
  ).catch(() => []);

  const lines = [
    '♻️ <b>تقرير كشف ومنع الملفات المكررة</b>',
    '━━━━━━━━━━━━━━━━━━',
    '<i>يتم فحص كل ملف وارد بواسطة معرف الملف الفريد (file_unique_id) وبصمة المحتوى (SHA-256) لمنع تكرار الإدراج أو الأرشفة:</i>',
    '',
  ];

  if (!rows.length) {
    lines.push('✅ لم يتم رصد أي ملفات مكررة حتى الآن.');
  } else {
    for (const [id, origName, dtype, reason, dupContentId] of rows) {
      lines.push(
        `• <b>#${id}</b> <code>${esc(origName)}</code> [${esc(dtype)}] — السبب: <code>${esc(reason)}</code>` +
          (dupContentId ? ` (مطابق للمورد #${dupContentId})` : ''),
      );
    }
  }

  return {
    text: lines.join('\n'),
    reply_markup: kb([[btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')]]),
  };
}

/**
 * Failed Processing Jobs Screen (`cm_failed`).
 */
export async function buildFailedJobsScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  await ensureContentManagerSchema(db);
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const rows = await all(
    db,
    `SELECT id, original_filename, detected_type, attempts, error_message
     FROM ingestion_jobs
     WHERE college_id = ? AND status = 'failed'
     ORDER BY id DESC LIMIT 15`,
    [collegeId],
  ).catch(() => []);

  const lines = [
    '⚠️ <b>المهام الفاشلة وإعادة المحاولة</b>',
    '━━━━━━━━━━━━━━━━━━',
  ];
  const kbRows = [];

  if (!rows.length) {
    lines.push('✅ لا توجد أي مهام فاشلة حالياً.');
  } else {
    for (const [id, origName, dtype, attempts, errMsg] of rows) {
      lines.push(
        `• <b>#${id}</b> <code>${esc(origName)}</code> (${esc(dtype)}) | محاولات: ${attempts}\n` +
          `  الخطأ: <code>${esc(String(errMsg || '').slice(0, 100))}</code>`,
      );
    }
    kbRows.push([btn('🔄 إعادة محاولة جميع المهام الفاشلة الآن', 'cm_retry_failed')]);
  }

  kbRows.push([btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')]);
  return { text: lines.join('\n'), reply_markup: kb(kbRows) };
}

/**
 * Input Channel & Archive Channel Configuration Screen (`cm_channels`).
 */
export async function buildChannelsConfigScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const stats = await getContentManagerStats(db, env);
  const collegeId = String(env?.COLLEGE_ID || 'default');
  const sources = await all(
    db,
    'SELECT chat_id, chat_title, enabled FROM ingestion_sources WHERE college_id = ? ORDER BY id DESC',
    [collegeId],
  ).catch(() => []);

  const strictRow = await get(
    db,
    "SELECT value FROM settings WHERE key = 'input_strict_whitelist' LIMIT 1",
  ).catch(() => null);
  const isStrict = String(strictRow?.[0] ?? '0') === '1';

  const lines = [
    '📥 <b>إعدادات قنوات الإدخال واستقبال الداتا</b>',
    '━━━━━━━━━━━━━━━━━━',
    `📡 <b>قناة الإدخال الرئيسية:</b> <code>${esc(stats.inputChannel)}</code>`,
    `🗄 <b>قناة الأرشيف (مفصولة للأرشفة فقط):</b> <code>${esc(stats.archiveChannel)}</code>`,
    `🌐 <b>وضع الاستقبال:</b> ${isStrict ? '🔒 القنوات المسجلة + التحويل المباشر للبوت فقط' : '✅ مفتوح لأي قناة إدخال + التحويل المباشر من أي قناة خارجية'}`,
    '',
    '💡 <i>يمكنك توجيه (Forward) الداتا من أي قناة خارجية حتى لو لم يكن البوت مشرفاً فيها إلى البوت مباشرةً أو إلى قناة الإدخال، بينما تبقى قناة الأرشيف مفصولة للأرشفة والنسخ الاحتياطي فقط.</i>',
    '',
    '📋 <b>قنوات الإدخال المسجلة:</b>',
    sources.length
      ? sources.map(([cid, title, en]) => `• <code>${esc(cid)}</code> ${title ? `(${esc(title)})` : ''} — ${en ? '✅' : '⏸'}`).join('\n')
      : '• وجّه أي ملفات من أي قناة مباشرةً إلى البوت، أو اكتب <code>/connect_input</code> داخل قناة الإدخال المخصصة.',
  ];

  return {
    text: lines.join('\n'),
    reply_markup: kb([
      [btn('➕ ربط / تحديد قناة إدخال جديدة', 'cm_set_input')],
      [
        btn(
          isStrict ? '🌐 السماح بالاستقبال من أي قناة/مجموعة' : '🔒 حصر الاستقبال في القنوات المسجلة فقط',
          'cm_toggle_strict_input',
        ),
      ],
      [btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')],
    ]),
  };
}

/**
 * AI Provider Configuration & Diagnostics Screen (`cm_ai`).
 */
export async function buildAiConfigScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const secrets = await getSingleCollegeSecretsMap(db, env).catch(() => ({}));
  const storedSecrets = await listSingleCollegeSecrets(db, env).catch(() => []);
  const effectiveEnv = { ...env, ...secrets };

  const geminiOk = hasKey('google_gemini', effectiveEnv);
  const groqOk = hasKey('groq', effectiveEnv);
  const openrouterOk = hasKey('openrouter', effectiveEnv);
  const models = await aiRegistryGetAll(db).catch(() => []);

  const storedByName = new Map(storedSecrets.map((s) => [s.name, s.masked]));

  const lines = [
    '🤖 <b>إعدادات مزودي الذكاء الاصطناعي (AI Content Classifier)</b>',
    '━━━━━━━━━━━━━━━━━━',
    `• <b>Google Gemini:</b> ${geminiOk ? `✅ متصل ومفعل${storedByName.has('GEMINI_API_KEY') ? ` (<code>${esc(storedByName.get('GEMINI_API_KEY'))}</code>)` : ''}` : '⚪️ غير مضبوط'}`,
    `• <b>Groq Cloud:</b> ${groqOk ? `✅ متصل ومفعل${storedByName.has('GROQ_API_KEY') ? ` (<code>${esc(storedByName.get('GROQ_API_KEY'))}</code>)` : ''}` : '⚪️ غير مضبوط'}`,
    `• <b>OpenRouter:</b> ${openrouterOk ? `✅ متصل ومفعل${storedByName.has('OPENROUTER_API_KEY') ? ` (<code>${esc(storedByName.get('OPENROUTER_API_KEY'))}</code>)` : ''}` : '⚪️ غير مضبوط'}`,
    `• <b>القاموس الأكاديمي ثنائي اللغة (AR/EN):</b> ✅ نشط دائماً`,
    '',
    `📊 النماذج المسجلة في السجل: <b>${models.length}</b>`,
    ...models.slice(0, 6).map((m) => `  - <code>${esc(m[1])}/${esc(m[2])}</code> [${esc(m[4] || 'READY')}]`),
  ];

  const rows = [
    [
      btn('🔑 مفتاح Gemini', 'cm_key_set:GEMINI_API_KEY'),
      btn('🔑 مفتاح Groq', 'cm_key_set:GROQ_API_KEY'),
    ],
    [btn('🔑 مفتاح OpenRouter', 'cm_key_set:OPENROUTER_API_KEY')],
  ];
  if (storedSecrets.length > 0) {
    rows.push(
      storedSecrets.map((s) => btn(`🗑 حذف ${s.name.replace('_API_KEY', '')}`, `cm_key_del:${s.name}`)),
    );
  }
  rows.push([btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')]);

  return {
    text: lines.join('\n'),
    reply_markup: kb(rows),
  };
}

/**
 * Audit & Processing Logs Screen (`cm_logs`).
 */
export async function buildAuditLogsScreen(db, user, env = {}) {
  if (!(await isStrictPlatformOwner(db, user?.id, env))) {
    return buildUnauthorizedContentManagerNotice();
  }
  const rows = await all(
    db,
    'SELECT id, actor_role, action, target_type, target_id, details, created_at FROM audit_log ORDER BY id DESC LIMIT 20',
  ).catch(() => []);

  const lines = [
    '🛡 <b>سجل التدقيق والعمليات (Processing & Audit Logs)</b>',
    '━━━━━━━━━━━━━━━━━━',
  ];

  if (!rows.length) {
    lines.push('لا توجد سجلات عمليات بعد.');
  } else {
    for (const [id, role, action, targetType, targetId] of rows) {
      lines.push(
        `• <b>#${id}</b> [<code>${esc(role)}</code>] <b>${esc(action)}</b>` +
          (targetType ? ` -> ${esc(targetType)}#${esc(targetId ?? '')}` : ''),
      );
    }
  }

  return {
    text: lines.join('\n'),
    reply_markup: kb([
      [btn('🔄 تحديث السجل', 'cm_logs')],
      [btn('⬅️ لوحة التحكم الرئيسية', 'cm_home')],
    ]),
  };
}

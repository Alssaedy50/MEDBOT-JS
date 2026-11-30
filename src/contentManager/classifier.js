/**
 * Dedicated AI Content Management System — Bilingual Academic Classifier.
 *
 * Classifies incoming Telegram academic files/messages against the authoritative
 * database hierarchy using:
 *   1. Filename, extension, MIME type, caption, forward origin, and batch context.
 *   2. Bilingual (Arabic & English) academic taxonomy and hierarchy tree scorer.
 *   3. Multi-provider AI classification (Gemini, Groq, OpenRouter) via the
 *      existing provider infrastructure (`src/ai/providers.js`).
 *   4. Selective document content inspection ONLY when filename/caption metadata
 *      is insufficient to reach confident classification.
 *
 * SECURITY: Read-only access to `folders`. Never creates or modifies folders.
 */

import { all } from '../db/d1/core.js';
import {
  aiRegistryEnsure,
  aiRegistryGetHealthy,
  aiRegistryMarkFailure,
  aiRegistryMarkSuccess,
  aiUsageRecord,
} from '../db/d1/aiRegistry.js';
import {
  classifyError,
  discoverGeminiModels,
  discoverGroqModels,
  discoverOpenrouterModels,
  isModelSuitableForMedbot,
  request as callAiProvider,
} from '../ai/providers.js';
import { getSingleCollegeSecretsMap } from '../security/workerSecretVault.js';
import {
  BILINGUAL_ACADEMIC_LEXICON,
  buildMissingSegmentsFromParent,
  canonicalizeFacetEntry,
  doesFolderMatchFacet,
  extractBilingualAcademicFacets,
  inferFolderSemanticRole,
  isMediaCompatibleWithFolder,
  normalizeAcademicToken,
  normalizeContentProviderName,
  normalizeInstructorName,
  normalizeTeachingMode,
  resolveAcademicHierarchyFromTree,
} from './taxonomy.js';

export {
  BILINGUAL_ACADEMIC_LEXICON,
  extractBilingualAcademicFacets,
  normalizeInstructorName,
};

export const AUTO_INSERT_CONFIDENCE_THRESHOLD = 0.75;

/**
 * Extract normalized file details from a Telegram message or channel_post.
 */
export function extractTelegramResourceDescriptor(message) {
  if (!message || typeof message !== 'object') return null;

  const caption = String(message.caption || '').trim();
  const text = String(message.text || '').trim();
  const forwardChatTitle =
    message.forward_from_chat?.title ||
    message.forward_origin?.chat?.title ||
    message.forward_origin?.sender_chat?.title ||
    message.sender_chat?.title ||
    '';

  if (message.document) {
    const doc = message.document;
    const fileName = String(doc.file_name || 'document').trim();
    const mime = String(doc.mime_type || '').toLowerCase();
    const detectedType = detectFileTypeFromNameAndMime(fileName, mime, 'doc');
    return {
      fileId: doc.file_id,
      fileUniqueId: doc.file_unique_id || null,
      originalFilename: fileName,
      detectedType,
      telegramStorageType: 'doc',
      mimeType: mime || null,
      fileSize: Number(doc.file_size || 0) || null,
      caption,
      text,
      forwardChatTitle,
      mediaGroupId: message.media_group_id ? String(message.media_group_id) : null,
    };
  }

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const best = message.photo[message.photo.length - 1];
    return {
      fileId: best.file_id,
      fileUniqueId: best.file_unique_id || null,
      originalFilename: caption ? `${caption.slice(0, 60)}.jpg` : `photo_${message.message_id || Date.now()}.jpg`,
      detectedType: 'photo',
      telegramStorageType: 'photo',
      mimeType: 'image/jpeg',
      fileSize: Number(best.file_size || 0) || null,
      caption,
      text,
      forwardChatTitle,
      mediaGroupId: message.media_group_id ? String(message.media_group_id) : null,
    };
  }

  if (message.video || message.video_note || message.animation) {
    const vid = message.video || message.video_note || message.animation;
    const fileName = String(vid.file_name || (caption ? `${caption.slice(0, 60)}.mp4` : `video_${message.message_id || Date.now()}.mp4`)).trim();
    return {
      fileId: vid.file_id,
      fileUniqueId: vid.file_unique_id || null,
      originalFilename: fileName,
      detectedType: 'video',
      telegramStorageType: 'video',
      mimeType: String(vid.mime_type || 'video/mp4').toLowerCase(),
      fileSize: Number(vid.file_size || 0) || null,
      caption,
      text,
      forwardChatTitle,
      mediaGroupId: message.media_group_id ? String(message.media_group_id) : null,
    };
  }

  if (message.audio || message.voice) {
    const aud = message.audio || message.voice;
    const fallbackName = aud.title
      ? `${aud.performer ? `${aud.performer} - ` : ''}${aud.title}.mp3`
      : caption
        ? `${caption.slice(0, 60)}.mp3`
        : `audio_${message.message_id || Date.now()}.ogg`;
    const fileName = String(aud.file_name || fallbackName).trim();
    return {
      fileId: aud.file_id,
      fileUniqueId: aud.file_unique_id || null,
      originalFilename: fileName,
      detectedType: 'audio',
      telegramStorageType: 'audio',
      mimeType: String(aud.mime_type || 'audio/mpeg').toLowerCase(),
      fileSize: Number(aud.file_size || 0) || null,
      caption,
      text,
      forwardChatTitle,
      mediaGroupId: message.media_group_id ? String(message.media_group_id) : null,
    };
  }

  if (text && !text.startsWith('/')) {
    const urlMatch = text.match(/https?:\/\/[^\s<>"]+/i);
    return {
      fileId: urlMatch ? urlMatch[0] : text,
      fileUniqueId: null,
      originalFilename: text.split('\n')[0].trim().slice(0, 80) || 'ملاحظة نصية',
      detectedType: urlMatch ? 'link' : 'text',
      telegramStorageType: urlMatch ? 'link' : 'text',
      mimeType: 'text/plain',
      fileSize: text.length,
      caption: text,
      text,
      forwardChatTitle,
      mediaGroupId: null,
    };
  }

  return null;
}

export function detectFileTypeFromNameAndMime(fileName = '', mime = '', fallback = 'doc') {
  const lowerName = String(fileName || '').toLowerCase();
  const lowerMime = String(mime || '').toLowerCase();

  if (lowerName.endsWith('.pdf') || lowerMime.includes('pdf')) return 'pdf';
  if (/\.(docx?|rtf|odt)$/i.test(lowerName) || lowerMime.includes('word') || lowerMime.includes('officedocument.wordprocessingml')) return 'word';
  if (/\.(pptx?|key|odp)$/i.test(lowerName) || lowerMime.includes('powerpoint') || lowerMime.includes('presentation')) return 'powerpoint';
  if (/\.(xlsx?|csv|ods)$/i.test(lowerName) || lowerMime.includes('spreadsheet') || lowerMime.includes('excel')) return 'spreadsheet';
  if (/\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(lowerName) || lowerMime.startsWith('image/')) return 'photo';
  if (/\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(lowerName) || lowerMime.startsWith('audio/')) return 'audio';
  if (/\.(mp4|mkv|mov|avi|webm)$/i.test(lowerName) || lowerMime.startsWith('video/')) return 'video';
  if (/\.(txt|md|json|sql)$/i.test(lowerName) || lowerMime.startsWith('text/')) return 'text';
  return fallback;
}

/**
 * Map a rich detected file type to the canonical `content.file_type` stored in MEDBOT.
 */
export function toStorageFileType(detectedType) {
  const t = String(detectedType || 'doc').toLowerCase();
  if (t === 'photo' || t === 'image') return 'photo';
  if (t === 'video') return 'video';
  if (t === 'audio' || t === 'voice') return 'audio';
  if (t === 'link') return 'link';
  if (t === 'text') return 'text';
  if (t === 'pdf') return 'pdf';
  return 'doc';
}

/**
 * Compute a deterministic SHA-256 content hash using Web Crypto API.
 */
export async function computeResourceContentHash(descriptor, rawBytes = null) {
  const subtle = globalThis.crypto?.subtle;
  if (rawBytes && rawBytes.byteLength > 0 && subtle) {
    const digest = await subtle.digest('SHA-256', rawBytes);
    return bufferToHex(digest);
  }
  const seed = [
    descriptor?.fileUniqueId || descriptor?.fileId || '',
    descriptor?.detectedType || '',
    normalizeAcademicToken(descriptor?.originalFilename || ''),
    descriptor?.fileSize || '',
    descriptor?.detectedType === 'text' || descriptor?.detectedType === 'link'
      ? normalizeAcademicToken(descriptor?.text || descriptor?.caption || '')
      : '',
  ].join('|');

  if (subtle) {
    const encoded = new TextEncoder().encode(seed);
    const digest = await subtle.digest('SHA-256', encoded);
    return bufferToHex(digest);
  }
  // Fallback simple hash
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a_${(hash >>> 0).toString(16)}`;
}

function bufferToHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Generate a clean academic title without losing the original meaning.
 */
export function buildCleanAcademicTitle(descriptor, extracted = {}) {
  const rawCaption = String(descriptor?.caption || '').trim();
  const rawFile = String(descriptor?.originalFilename || '').trim();

  // Strip extension from filename
  const fileStem = rawFile
    .replace(/\.[A-Za-z0-9]{2,5}$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // If caption first line is a concise academic title (not a long paragraph or command)
  const firstCaptionLine = rawCaption
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && !l.startsWith('MEDBOT_META:') && l.length <= 120);

  let baseTitle = '';
  if (firstCaptionLine && firstCaptionLine.length >= 3 && (!fileStem || /^(doc|document|file|image|photo|video|audio|scan|img|vid)[\s_\d]*$/i.test(fileStem))) {
    baseTitle = firstCaptionLine;
  } else if (fileStem && fileStem.length >= 2) {
    baseTitle = fileStem;
  } else if (firstCaptionLine) {
    baseTitle = firstCaptionLine;
  } else {
    baseTitle = extracted.subject ? `${extracted.subject} - ${extracted.section || 'مورد'}` : 'مورد أكاديمي';
  }

  // Extract lecture number if present in caption or filename
  const combined = `${rawFile} ${rawCaption} ${descriptor?.text || ''}`;
  const lecMatch =
    combined.match(/(?:محاضره|محاضرة|lecture|lec)\s*#?\s*(\d{1,2})/i) ||
    combined.match(/\bL(\d{1,2})\b/i);
  if (lecMatch && !/(?:محاضره|محاضرة|lecture|lec|\bL\d)/i.test(baseTitle)) {
    baseTitle = `محاضرة ${lecMatch[1]} - ${baseTitle}`;
  }

  return baseTitle.slice(0, 140).trim();
}

/**
 * Build the complete folder tree from the authoritative `folders` table.
 */
export async function loadAuthoritativeFolderTree(db) {
  const rows = await all(
    db,
    'SELECT id, parent_id, name, node_type, description, keywords FROM folders ORDER BY COALESCE(parent_id, 0) ASC, id ASC',
  );
  const byId = new Map();
  for (const row of rows) {
    const id = Number(row[0]);
    byId.set(id, {
      id,
      parentId: row[1] === null || row[1] === undefined ? 0 : Number(row[1]),
      name: String(row[2] || '').trim(),
      nodeType: String(row[3] || 'general').trim(),
      description: String(row[4] || '').trim(),
      keywords: String(row[5] || '').trim(),
      childrenIds: [],
    });
  }
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId).childrenIds.push(node.id);
    }
  }

  const nodes = [];
  for (const node of byId.values()) {
    const chain = [];
    const visited = new Set();
    let cur = node;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    nodes.push({
      ...node,
      chain,
      fullPath: chain.map((c) => c.name).join(' / '),
      depth: chain.length,
      isLeaf: node.childrenIds.length === 0,
      normalizedChainTokens: chain.map((c) => normalizeAcademicToken(`${c.name} ${c.keywords || ''}`)),
    });
  }
  return { byId, nodes };
}

/**
 * Extract structured academic facets (level, term, block, subject, section, keywords)
 * from combined text using bilingual lexicon matching.
 */
function findLabeledSubject(text, labelPattern) {
  const source = String(text || '');
  const match = source.match(new RegExp(`(?:${labelPattern})\\s*[:：-]\\s*([^\\n\\r]+)`, 'i'));
  if (!match?.[1]) return null;
  const value = match[1]
    .split(/\s+(?=(?:رقم\s*المحاضرة|رقم\s*المحاضره|نوع\s*المحتوى|نوع\s*الداتا|اسم\s*المادة|اسم\s*الماده|المادة\s*الدراسية|الماده\s*الدراسيه|المسار|path)\s*[:：-])/i)[0]
    .trim();
  const candidates = labelPattern.includes('المسار') || labelPattern === 'المسار|path'
    ? value.split(/[/|›>]+/).map((part) => part.replace(/^#+/, '').trim())
    : [value.replace(/^#+/, '').trim()];
  for (const candidate of candidates) {
    const entry = canonicalizeFacetEntry('subjects', candidate);
    if (entry) return { canonical: entry.canonical, value: candidate };
  }
  return null;
}

/**
 * Deterministic parent-scoped hierarchy match against the live DB tree.
 * Avoids flat cross-parent scoring and prevents misfiling into wrong Year/Term/Doctor.
 */
export function matchExistingHierarchyDeterministically(tree, combinedText, facets, hintFolderId = null, detectedType = 'doc') {
  if (!tree?.nodes?.length) {
    return {
      matchedFolderId: null,
      confidence: 0,
      closestParentId: 0,
      matchedNode: null,
      status: 'missing_nodes',
      missingSegments: [],
      missingFacets: [],
      ambiguousCandidates: [],
      reason: null,
    };
  }

  const enrichedFacets = {
    ...facets,
    teachingMode: facets?.teachingMode || normalizeTeachingMode(combinedText),
    instructorName: facets?.instructorName || extractInstructorName(combinedText),
    contentProviderName: facets?.contentProviderName || extractContentProviderName(combinedText),
  };

  const resolution = resolveAcademicHierarchyFromTree(
    tree,
    enrichedFacets,
    { detectedType },
    { hintFolderId },
  );

  return {
    matchedFolderId: resolution.matchedFolderId,
    confidence: resolution.confidence,
    closestParentId: resolution.closestParentId || 0,
    matchedNode: resolution.matchedNode,
    status: resolution.status,
    missingSegments: resolution.missingSegments || [],
    missingFacets: resolution.missingFacets || [],
    ambiguousCandidates: resolution.ambiguousCandidates || [],
    reason: resolution.reason || null,
  };
}

/**
 * Detect multi-part numbering or explicit revision markers (e.g. `v2`, `محدث`, `تعديل`)
 * so revised uploads are merged smartly rather than blindly blocked or duplicated.
 */
export function detectResourceSequenceAndRevision(descriptor = {}, cleanTitle = '') {
  const combined = `${descriptor?.originalFilename || ''} ${descriptor?.caption || ''} ${cleanTitle || ''}`.trim();
  const revMatch = combined.match(/\b(v\d+|rev(?:ised)?|upd(?:ated)?|edition\s*\d+)\b|(محدث|محدّث|تعديل|معدل|معدّل|نسخة\s*جديدة|اصدار\s*\d+|إصدار\s*\d+)/i);
  const partMatch =
    combined.match(/(?:part|pt|lec(?:ture)?|محاضره|محاضرة|جزء|ج)\s*#?[-:_]?\s*(\d{1,3})/i) ||
    combined.match(/\bL(\d{1,2})\b/i);

  const strippedBase = normalizeAcademicToken(
    combined
      .replace(/\.[A-Za-z0-9]{2,5}$/, '')
      .replace(/\b(v\d+|rev(?:ised)?|upd(?:ated)?|new)\b|(محدث|محدّث|تعديل|معدل|معدّل|نسخة\s*جديدة)/gi, ' '),
  );

  return {
    isRevision: Boolean(revMatch),
    revisionTag: revMatch ? String(revMatch[0]).trim() : null,
    partNumber: partMatch ? Number(partMatch[1]) : null,
    baseKey: strippedBase,
  };
}

function extractPdfMetadataAndReadableText(rawContent) {
  const raw = String(rawContent || '');
  if (!raw) return '';

  const pdfMetaParts = [];
  for (const tag of ['Title', 'Subject', 'Keywords', 'Author']) {
    const m = raw.match(new RegExp(`/${tag}\\s*\\(([^()]{2,200})\\)`, 'i'));
    if (m?.[1]) {
      const cleanedTag = m[1].replace(/\\([()\\])/g, '$1').trim();
      if (cleanedTag) pdfMetaParts.push(cleanedTag);
    }
  }

  const readable = raw
    .replace(/[^\p{L}\p{N}\s.,:;()-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return [pdfMetaParts.join(' | '), readable].filter(Boolean).join('\n').trim().slice(0, 2200);
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (!arr.length) return '';
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return typeof globalThis.btoa === 'function' ? globalThis.btoa(binary) : '';
}

function dedupeProviderPool(items) {
  const dedup = new Map();
  for (const item of items) {
    if (!item || !isModelSuitableForMedbot(item)) continue;
    dedup.set(`${item.provider}|${item.model}|${item.endpoint || ''}`, item);
  }
  return [...dedup.values()];
}

/**
 * Discover and query configured AI providers (Gemini, Groq, OpenRouter) for
 * structured JSON classification against the authoritative hierarchy tree.
 */
async function classifyWithAiProviders(
  db,
  env,
  { descriptor, tree, facets, documentExcerpt = '', batchContextText = '', inlineImages = null },
) {
  const collegeSecrets = await getSingleCollegeSecretsMap(db, env).catch(() => ({}));
  const effectiveEnv = { ...env, ...collegeSecrets };

  const hasGemini = Boolean(effectiveEnv?.GEMINI_API_KEY?.trim());
  const hasGroq = Boolean(effectiveEnv?.GROQ_API_KEY?.trim());
  const hasOpenRouter = Boolean(effectiveEnv?.OPENROUTER_API_KEY?.trim());
  if (!hasGemini && !hasGroq && !hasOpenRouter) return null;

  const persisted = await aiRegistryGetHealthy(db).catch(() => []);
  const persistedPool = dedupeProviderPool(
    persisted.map((r) => ({
      id: r[0],
      provider: r[1],
      model: r[2],
      endpoint: r[3],
      availability: r[4],
      latency_ms: r[6],
      success_rate: r[7],
    })),
  );

  // Use healthy persisted models first to eliminate discovery latency on bursts.
  // Only discover from network APIs when no suitable healthy models are cached yet.
  let pool = persistedPool;
  if (inlineImages?.length && hasGemini) {
    pool = persistedPool.filter((m) => m.provider === 'google_gemini');
  }

  if (!pool.length) {
    const discovered = await Promise.allSettled([
      hasGemini ? discoverGeminiModels(fetch, effectiveEnv) : Promise.resolve([]),
      !inlineImages?.length && hasGroq ? discoverGroqModels(fetch, effectiveEnv) : Promise.resolve([]),
      !inlineImages?.length && hasOpenRouter ? discoverOpenrouterModels(fetch, effectiveEnv) : Promise.resolve([]),
    ]);
    const discoveredItems = [];
    for (const d of discovered) {
      if (d.status === 'fulfilled' && Array.isArray(d.value)) {
        discoveredItems.push(...d.value);
      }
    }
    pool = dedupeProviderPool([...persistedPool, ...discoveredItems]);
    if (inlineImages?.length && hasGemini && !pool.some((m) => m.provider === 'google_gemini')) {
      pool.unshift({
        provider: 'google_gemini',
        model: 'gemini-3.1-flash-lite',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
      });
    }
  }

  pool = pool.slice(0, 6);
  if (!pool.length) return null;

  for (const item of pool) {
    if (!item.id) {
      item.id = await aiRegistryEnsure(
        db,
        item.provider,
        item.model,
        item.endpoint,
        'DISCOVERED',
        null,
        'text_generation',
      ).catch(() => null);
    }
  }

  // Give the classifier the complete live academic tree, not an arbitrary first-page subset.
  // This prevents valid destination folders deeper in large hierarchies from being invisible to AI.
  const hierarchyLines = tree.nodes.map(
    (n) => `${n.id}|${n.fullPath}|${n.nodeType}|${n.isLeaf ? 1 : 0}`,
  );

  const systemPrompt = [
    'أنت محرك التصنيف الأكاديمي الذكي لمنصة MEDBOT. افهم المورد وسياقه قبل اختيار وجهته.',
    'اقرأ اسم الملف والوصف ومصدر إعادة التوجيه وسياق الدفعة والمقتطف المتاح، ثم قارنها بجميع المسارات الموجودة في الشجرة الأكاديمية الكاملة.',
    'لا تجعل امتداد الملف أو كونه PDF/كتاباً هو أساس اختيار القسم؛ امتداد الملف يحدد صيغة التخزين فقط، وليس مصدره الأكاديمي أو غرضه.',
    'ميّز بدقة بين مادة أو كتاب أعدّه/قدّمه مدرس المادة، وبين كتاب مرجعي أو مصدر عالمي مستقل، وبين المحاضرات والملخصات والأبحاث والاختبارات والوسائط التعليمية الأخرى.',
    'لا تصنف المورد على أنه كتاب الدكتور لمجرد أنه كتاب أو PDF. يجب أن توجد قرينة فعلية على نسبته إلى مدرس المادة، مثل اسم المدرس أو وصف صريح أو سياق موثوق.',
    'إذا دل الاسم أو المؤلف أو الناشر أو المنصة أو سياق الإرسال على أنه مرجع خارجي/عالمي، فاختر القسم الموجود الذي يعبر عن المراجع العالمية أو المراجع الخارجية، إن كان موجوداً.',
    'لا تفترض أسماء أقسام ثابتة ولا تفرض تصنيفاً مسبقاً؛ استخدم أسماء الأقسام ومساراتها الفعلية كما تظهر في الشجرة، واختر أدق قسم فرعي مناسب.',
    'قيّم المسار كاملاً من المستوى والترم والبلوك والمادة إلى القسم النهائي، ولا تختر قسماً لمجرد تطابق كلمة عامة إذا كان هناك قسم أدق وأكثر دلالة.',
    'الهيكل الأكاديمي المعتمد: المستوى الدراسي يحتوي ترمين؛ الترم يحتوي بلوكات و/أو مواد طولية؛ كل بلوك يضم مواد متعددة (مثل التشريح والأنسجة والفسيولوجيا والمرضيات والفارما والباطنة وطب المجتمع والكيمياء الحيوية والميكروبيولوجي وغيرها)، والمادة الطولية يمكن أن توجد مباشرة تحت الترم دون بلوك.'
    + ' كل مادة لها فرعان أساسيان: النظري والعملي. داخل كل فرع مجلد مستقل للدكتور/المدرس أو لمقدم الشروحات عند اختلافه، وداخل هذا المجلد تصنف الموارد إلى فيديوهات وتسجيلات صوتية وتفريغات وكتب ومراجع وسلايدات وملخصات ونماذج اختبارات وأسئلة وغيرها.'
    + ' إذا كان هناك مقدم شرح آخر أو مصدر بيانات مستقل، أنشئ مجلداً باسم مقدم الشروحات أو المصدر داخل فرع النظري/العملي، ولا تخلطه بمجلد دكتور المادة. إذا كان نوع البيانات أو اسم مقدمها جديداً، اقترح اسماً واضحاً ولا تفرض قائمة مغلقة لأنواع الموارد.'
    + ' لا تعتبر المادة مكتملة التصنيف إذا لم تحدد النظري/العملي واسم الدكتور/مقدم الشروحات. إذا غابت معلومة، أوقف الإدراج واطلب من المالك استكمالها بدلاً من التخمين.',
    'إذا كان القسم المناسب موجوداً، أرجع ID ذلك القسم الموجود فقط وثقة تعكس قوة الأدلة. لا تخترع معرفات أو مسارات موجودة بالفعل تحت اسم مختلف.',
    'إذا لم تستطع التمييز بثقة بين قسمين، أو لم تجد وجهة مناسبة، أرجع matchedFolderId: null وثقة منخفضة مع توضيح سبب الالتباس واقتراح المسار للمراجعة.',
    'ابحث أولاً عن أقرب عقدة موجودة وذات صلة في أي مستوى من الشجرة، ولا تشترط أن تكون المادة أو القسم النهائي موجوداً. استعمل أقرب أب صحيح ثم اقترح فقط العقد الناقصة تحته.',
    'استخرج اسم الدكتور/المدرس من اسم الملف والوصف والسياق ومحتوى الملف عند توفره. ميّز بين اسم المدرس وبين اسم المؤلف أو المرجع الخارجي، ولا تخترع اسماً عند غياب الدليل.',
    'حدّد ما إذا كان المورد تابعاً للمسار النظري أو العملي/المختبر/السريري عندما توجد قرينة. ضع هذا التصنيف في موضعه الصحيح داخل المادة، ثم أضف مجلد المدرس عند ثبوت الاسم، ثم نوع المحتوى.',
    'إذا غاب أي مستوى مطلوب مثل السنة أو الترم أو البلوك أو المادة أو النظري/العملي أو مجلد المدرس أو نوع المورد، اقترح إنشاء العقدة الناقصة فقط. لا تُنشئها ولا تُدرج المورد؛ كل المقترحات تنتظر موافقة المالك/المشرف.',
    'اتبع تسمية موحدة: السنوات بصيغة السنة الأولى/الثانية...؛ الفصول بصيغة الفصل الأول/الثاني؛ المواد باسم عربي واضح يتبعه الاسم الإنجليزي بين قوسين عند معرفته؛ المدرس بصيغة د. الاسم؛ مسارا التدريس بصيغة النظري والعملي؛ وأنواع الموارد بأسماء عربية جمع واضحة مثل محاضرات، ملخصات، فيديوهات، تسجيلات صوتية، صور وفلاشات، مراجع وكتب، وبنوك أسئلة واختبارات. لا تكرر المرادفات أو تنشئ اختلافات شكلية لنفس الاسم.',
    'أرجع proposedSegments مرتبة من أقرب عقدة موجودة إلى الورقة المطلوبة، ولا تعِد إدراج أي عقدة موجودة في المسار الأب. أرفق nodeType مناسباً لكل عقدة، واستخدم doctor للمدرس وtheory أو practical لمسار التدريس.',
    'تعامل مع الصور والصوت والفيديو والمستندات والروابط والنصوص وفق المعلومات والمحتوى المتاح فعلياً لكل وسيط؛ لا تستنتج محتوى غير متاح ولا تستبعد نوعاً من الموارد لمجرد اختلاف صيغته.',
    'أجب بصيغة JSON فقط بدون أي نص إضافي.',
  ].join('\n');

  const userPrompt = JSON.stringify({
    task: 'classify_academic_resource',
    existingHierarchy: hierarchyLines,
    resource: {
      originalFilename: descriptor.originalFilename,
      detectedType: descriptor.detectedType,
      mimeType: descriptor.mimeType,
      caption: descriptor.caption,
      text: descriptor.text || null,
      forwardSourceTitle: descriptor.forwardChatTitle,
      batchContext: batchContextText || null,
      documentExcerpt: documentExcerpt ? documentExcerpt.slice(0, 1500) : null,
      preExtractedFacets: facets,
    },
    outputSchema: {
      matchedFolderId: 'number or null (MUST be an existing ID from existingHierarchy if matched)',
      confidence: 'number between 0.0 and 1.0',
      cleanTitle: 'clean academic title in Arabic or English',
      college: 'string or null',
      level: 'string or null',
      term: 'string or null',
      block: 'string or null',
      subject: 'string or null',
      section: 'string or null',
      instructorName: 'verified lecturer/doctor name or null',
      contentProviderName: 'verified other explanation provider/source name or null',
      teachingMode: 'theory|practical|null',
      closestParentId: 'ID of the nearest relevant existing hierarchy node, or 0',
      proposedSegments: [{ name: 'only one missing folder name', nodeType: 'year|term|block|subject|theory|practical|doctor|content_provider|document|slides|transcripts|summaries|mcq|books|audio|video|photo|links|general' }],
      reason: 'Arabic explanation of why it matched or why a new section is needed',
    },
  });

  const tryPool = async (modelList) => {
    for (const item of modelList) {
      const started = Date.now();
      try {
        const raw = await callAiProvider({
          item,
          prompt: userPrompt,
          systemPrompt,
          fetchImpl: fetch,
          env: effectiveEnv,
          timeoutMs: 20000,
          temperature: 0.1,
          inlineImages: item.provider === 'google_gemini' ? inlineImages : null,
        });
        const latency = Date.now() - started;
        if (item.id) {
          await aiRegistryMarkSuccess(db, item.id, latency).catch(() => {});
          await aiUsageRecord(db, item.id, { userId: null, latencyMs: latency, success: true }).catch(() => {});
        }
        const parsed = parseAiJsonObject(raw);
        if (parsed && typeof parsed === 'object') {
          return { ...parsed, provider: item.provider, model: item.model };
        }
      } catch (error) {
        const [availability, auth, errorCategory] = classifyError(error);
        if (item.id) {
          await aiRegistryMarkFailure(db, item.id, errorCategory, availability, auth).catch(() => {});
          await aiUsageRecord(db, item.id, {
            userId: null,
            latencyMs: Date.now() - started,
            success: false,
            errorCategory,
          }).catch(() => {});
        }
      }
    }
    return null;
  };

  const firstAttempt = await tryPool(pool);
  if (firstAttempt) return firstAttempt;

  // Fallback: if all persisted models failed and we hadn't run discovery yet, discover once and retry new models
  if (persistedPool.length > 0) {
    const discovered = await Promise.allSettled([
      hasGemini ? discoverGeminiModels(fetch, effectiveEnv) : Promise.resolve([]),
      !inlineImages?.length && hasGroq ? discoverGroqModels(fetch, effectiveEnv) : Promise.resolve([]),
      !inlineImages?.length && hasOpenRouter ? discoverOpenrouterModels(fetch, effectiveEnv) : Promise.resolve([]),
    ]);
    const triedKeys = new Set(pool.map((m) => `${m.provider}|${m.model}|${m.endpoint || ''}`));
    const fresh = [];
    for (const d of discovered) {
      if (d.status === 'fulfilled' && Array.isArray(d.value)) {
        for (const item of d.value) {
          if (isModelSuitableForMedbot(item) && !triedKeys.has(`${item.provider}|${item.model}|${item.endpoint || ''}`)) {
            fresh.push(item);
          }
        }
      }
    }
    if (fresh.length) {
      return tryPool(fresh.slice(0, 4));
    }
  }
  return null;
}

function parseAiJsonObject(rawText) {
  const str = String(rawText ?? '').trim();
  if (!str) return null;
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : str;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

/**
 * Keep lecturer names consistent without changing the person's actual name.
 */
function extractInstructorName(text) {
  const source = String(text || '');
  const trailingDelimiter = /\s+(?=(?:نوع\s*المحتوى|اسم\s*المادة|اسم\s*الماده|رقم\s*المحاضرة|رقم\s*المحاضره|المسار|path|محاضرات|محاضرة|محاضره|فيديوهات|فيديو|تسجيلات|صوتيات|تفريغات|تفريغ|ملخصات|ملخص|سلايدات|سلايد|بنوك\s*أسئلة|بنك\s*اسئلة|امتحانات|اختبارات|مراجع|كتب|كراسات|روابط|النظري|العملي|نظري|عملي|الفصل|السنة|السنه|المستوى|مادة|بلوك|lecture|lectures|videos|video|recordings|recording|audio|transcripts|slides|summary|summaries|mcq|quiz|exam|theory|practical|semester|term|year)(?=\s|$))/iu;

  const explicit = source.match(/(?:دكتور\s*المادة|دكتور\s*الماده|اسم\s*الدكتور|اسم\s*الدكتورة|الدكتور\s*المسؤول|المحاضر|المحاضرة|مدرس\s*المادة|مدرس\s*الماده|lecturer|instructor)\s*[:：-]\s*([^\r\n]+)/iu);
  if (explicit?.[1]) {
    const candidate = explicit[1].split(trailingDelimiter)[0].trim();
    const normalized = normalizeInstructorName(candidate);
    if (normalized) return normalized;
  }
  for (const line of source.split(/\r?\n/)) {
    const startMatch = line.match(/^\s*(?:(?:دكتور|دكتورة|Dr\.?|Doctor)\s*[:：-]\s*|د\.\s*|د\s+)(.+)$/iu);
    if (startMatch?.[1]) {
      const candidate = startMatch[1].split(trailingDelimiter)[0].split(/[/|،,]+/)[0].trim();
      const normalized = normalizeInstructorName(candidate);
      if (normalized) return normalized;
    }
    const inlineMatch = line.match(/(?:^|[\s،,-])(?:د\.\s*|Dr\.?\s+)([^\r\n]+)/iu);
    if (inlineMatch?.[1]) {
      const candidate = inlineMatch[1].split(trailingDelimiter)[0].split(/[/|،,\n]+/)[0].trim();
      const words = candidate.split(/\s+/).filter(Boolean).slice(0, 4);
      const normalized = normalizeInstructorName(words.join(' '));
      if (normalized) return normalized;
    }
  }
  return null;
}

function extractContentProviderName(text) {
  const source = String(text || '');
  const explicit = source.match(/(?:مقدم\s*الشروحات|مقدم\s*الشرح|مصدر\s*المحتوى|جهة\s*المحتوى|content\s*provider|source\s*name)\s*[:：-]\s*([^\r\n]+)/iu);
  if (explicit?.[1]) return normalizeContentProviderName(explicit[1]);

  const tagged = source.match(/#((?:اللجنة_العلمية|مقدم_الشروحات|مصدر_المحتوى|المصدر)_[\p{L}\p{N}_-]+)/iu);
  if (tagged?.[1]) return normalizeContentProviderName(tagged[1].replace(/_/g, ' '));

  const committee = source.match(/(?:^|[\s#])(اللجنة\s+العلمية(?:\s+دفعة\s*\d+)?)(?=$|[\s،,])/iu);
  if (committee?.[1]) return normalizeContentProviderName(committee[1]);
  return null;
}

function normalizeProposedSegment(segment) {
  const rawName = String(segment?.name || '').replace(/\s+/g, ' ').trim();
  if (!rawName) return null;
  const nodeType = String(segment?.nodeType || 'general').toLowerCase();
  if (nodeType === 'doctor' || nodeType === 'instructor' || nodeType === 'teacher') {
    return { name: normalizeInstructorName(rawName) || rawName, nodeType: 'doctor' };
  }
  if (nodeType === 'theory') return { name: 'النظري', nodeType: 'theory' };
  if (nodeType === 'practical') return { name: 'العملي', nodeType: 'practical' };
  if (nodeType === 'content_provider') {
    const cp = normalizeContentProviderName(rawName);
    return cp ? { name: `مقدم الشروحات - ${cp}`, nodeType: 'content_provider' } : null;
  }
  const knownGroup = Object.values(BILINGUAL_ACADEMIC_LEXICON).flat();
  const matched = knownGroup.find((entry) =>
    entry.nodeType === nodeType &&
    [entry.canonical, ...entry.terms].some((term) => normalizeAcademicToken(term) === normalizeAcademicToken(rawName))
  );
  return { name: matched?.canonical || rawName, nodeType };
}

/**
 * Build proposed missing hierarchy segments strictly below `closestParentId`
 * without recreating ancestors OR already-existing children.
 */
export function buildProposedHierarchySegments(tree, closestParentId, facets, aiResult = null) {
  const desired = buildMissingSegmentsFromParent(tree, closestParentId, facets);
  const aiExtras = Array.isArray(aiResult?.proposedSegments)
    ? aiResult.proposedSegments.map(normalizeProposedSegment).filter(Boolean)
    : [];
  const parentNode = closestParentId
    ? tree?.nodes?.find((node) => Number(node.id) === Number(closestParentId)) || tree?.byId?.get(Number(closestParentId))
    : null;
  const ancestorNames = new Set((parentNode?.chain || []).map((n) => normalizeAcademicToken(n.name)));

  for (const extra of aiExtras) {
    if (ancestorNames.has(normalizeAcademicToken(extra.name))) continue;
    const duplicate = desired.some(
      (item) => normalizeAcademicToken(item.name) === normalizeAcademicToken(extra.name),
    );
    if (
      !duplicate &&
      !['year', 'term', 'block', 'subject', 'theory', 'practical', 'doctor', 'content_provider'].includes(extra.nodeType)
    ) {
      desired.splice(Math.max(0, desired.length - (facets?.section ? 1 : 0)), 0, extra);
    }
  }

  return desired;
}

function normalizeAiExtractedFacets(baseFacets, aiResult, explicitSubject) {
  if (!aiResult) return baseFacets;
  const normLevel = aiResult.level
    ? (canonicalizeFacetEntry('levels', aiResult.level)?.canonical || String(aiResult.level).trim())
    : null;
  const normTerm = aiResult.term
    ? (canonicalizeFacetEntry('terms', aiResult.term)?.canonical || String(aiResult.term).trim())
    : null;
  const normBlock = aiResult.block
    ? (canonicalizeFacetEntry('blocks', aiResult.block)?.canonical || String(aiResult.block).trim())
    : null;
  const normSubject = aiResult.subject
    ? (canonicalizeFacetEntry('subjects', aiResult.subject)?.canonical || String(aiResult.subject).trim())
    : null;
  const normSectionEntry = aiResult.section ? canonicalizeFacetEntry('sections', aiResult.section) : null;
  const normSection = normSectionEntry?.canonical || (aiResult.section ? String(aiResult.section).trim() : null);

  return {
    ...baseFacets,
    level: baseFacets.level || normLevel || null,
    term: baseFacets.term || normTerm || null,
    block: baseFacets.block || normBlock || null,
    subject: explicitSubject?.canonical || baseFacets.subject || normSubject || null,
    section: baseFacets.sectionExplicit ? baseFacets.section : (normSection || baseFacets.section || null),
    sectionExplicit: Boolean(baseFacets.sectionExplicit || aiResult.section),
    sectionNodeType: baseFacets.sectionExplicit
      ? baseFacets.sectionNodeType
      : (normSectionEntry?.nodeType || baseFacets.sectionNodeType),
    teachingMode: baseFacets.teachingMode || normalizeTeachingMode(aiResult.teachingMode),
    instructorName: baseFacets.instructorName || normalizeInstructorName(aiResult.instructorName),
    contentProviderName:
      baseFacets.contentProviderName || normalizeContentProviderName(aiResult.contentProviderName),
  };
}

function validateAiCandidateFolderAgainstFacets(candidateNode, facets, detectedType) {
  if (!candidateNode || !isMediaCompatibleWithFolder(detectedType, candidateNode)) return false;
  const chain = candidateNode.chain || [];
  let hasSubject = false;
  let hasCategory = false;

  for (const seg of chain) {
    const role = inferFolderSemanticRole(seg);
    if (role === 'year') {
      if (facets.level && doesFolderMatchFacet(seg, 'year', facets.level) <= 0) return false;
    } else if (role === 'term') {
      if (facets.term && doesFolderMatchFacet(seg, 'term', facets.term) <= 0) return false;
    } else if (role === 'block') {
      if (facets.block && doesFolderMatchFacet(seg, 'block', facets.block) <= 0) return false;
    } else if (role === 'subject') {
      hasSubject = true;
      if (facets.subject && doesFolderMatchFacet(seg, 'subject', facets.subject) <= 0) return false;
    } else if (role === 'theory' || role === 'practical') {
      if (facets.teachingMode && doesFolderMatchFacet(seg, facets.teachingMode, facets.teachingMode) <= 0) return false;
    } else if (role === 'doctor') {
      if (facets.instructorName && doesFolderMatchFacet(seg, 'doctor', facets.instructorName) <= 0) return false;
    } else if (role === 'content_provider') {
      if (facets.contentProviderName && doesFolderMatchFacet(seg, 'content_provider', facets.contentProviderName) <= 0) return false;
    } else if (role === 'category') {
      hasCategory = true;
      if (facets.sectionExplicit && doesFolderMatchFacet(seg, 'section', facets.section) <= 0) return false;
    }
  }
  return hasSubject && hasCategory;
}

/**
 * Main AI Content Classifier entrypoint.
 *
 * Step 1-5: Separates content classification (filename, caption, forward source, batch context, AI providers)
 *           from deterministic parent-scoped destination resolution against the live database tree.
 * Step 6: Inspects document/image bytes ONLY when initial classification cannot resolve uniquely.
 */
export async function classifyAcademicResource({
  db,
  env = {},
  bot = null,
  descriptor,
  batchContext = null,
  preloadedTree = null,
}) {
  const tree = preloadedTree || (await loadAuthoritativeFolderTree(db));
  const batchContextText = String(batchContext?.context_text || '').trim();
  const hintFolderId = batchContext?.hint_folder_id ? Number(batchContext.hint_folder_id) : null;
  const collegeId = String(env?.COLLEGE_ID || 'default');

  const buildFacetsFromCorpus = (itemText, explicitSubj, ctxText = '') => {
    const base = extractBilingualAcademicFacets(itemText, descriptor.detectedType);
    const itemMode = normalizeTeachingMode(itemText);
    const itemDoctor = extractInstructorName(itemText);
    const itemProvider = extractContentProviderName(itemText);

    const ctxBase = ctxText ? extractBilingualAcademicFacets(ctxText, descriptor.detectedType) : null;
    const ctxMode = ctxText ? normalizeTeachingMode(ctxText) : null;
    const ctxDoctor = ctxText ? extractInstructorName(ctxText) : null;
    const ctxProvider = ctxText ? extractContentProviderName(ctxText) : null;

    // Item-level explicit metadata ALWAYS wins; batchContext only backfills missing facets.
    const itemHasSubject = Boolean(explicitSubj?.canonical || base.subject);
    const sectionFromCtx =
      !itemHasSubject && !base.sectionExplicit && ctxBase?.sectionExplicit
        ? ctxBase.section
        : null;
    const sectionTypeFromCtx =
      !itemHasSubject && !base.sectionExplicit && ctxBase?.sectionExplicit
        ? ctxBase.sectionNodeType
        : null;

    return {
      ...base,
      level: base.level || ctxBase?.level || null,
      term: base.term || ctxBase?.term || null,
      block: base.block || ctxBase?.block || null,
      subject: explicitSubj?.canonical || base.subject || ctxBase?.subject || null,
      section: sectionFromCtx || base.section || null,
      sectionExplicit: Boolean(base.sectionExplicit || sectionFromCtx),
      sectionNodeType: sectionTypeFromCtx || base.sectionNodeType,
      teachingMode: itemMode || ctxMode || null,
      instructorName: itemDoctor || (!itemHasSubject ? ctxDoctor : null) || null,
      contentProviderName: itemProvider || (!itemHasSubject ? ctxProvider : null) || null,
    };
  };

  let itemCorpus = [
    descriptor.originalFilename,
    descriptor.caption,
    descriptor.text,
    descriptor.forwardChatTitle,
  ]
    .filter(Boolean)
    .join(' \n ');

  const conflictCorpus = itemCorpus || batchContextText;
  const explicitSubject = findLabeledSubject(
    conflictCorpus,
    'اسم\\s*المادة|اسم\\s*الماده|المادة\\s*الدراسية|الماده\\s*الدراسيه|subject',
  );
  const pathSubject = findLabeledSubject(conflictCorpus, 'المسار|path');
  const subjectConflict = Boolean(
    explicitSubject &&
      pathSubject &&
      normalizeAcademicToken(explicitSubject.canonical) !== normalizeAcademicToken(pathSubject.canonical),
  );

  let facets = buildFacetsFromCorpus(itemCorpus, explicitSubject, batchContextText);
  const effectiveHintFolderId = facets.subject ? null : hintFolderId;
  let resolution = subjectConflict
    ? {
        status: 'conflict',
        matchedFolderId: null,
        matchedNode: null,
        closestParentId: 0,
        closestParentNode: null,
        missingSegments: [],
        missingFacets: [],
        ambiguousCandidates: [],
        confidence: 0,
        reason: null,
      }
    : resolveAcademicHierarchyFromTree(tree, facets, descriptor, { hintFolderId: effectiveHintFolderId });

  // Phase 1b: Call AI providers ONLY for content facet identification / disambiguation
  // when deterministic tree resolution did not yield an exact match (or is missing facets/ambiguous).
  let aiResult = null;
  let classificationSource = subjectConflict
    ? 'metadata_conflict_review'
    : resolution.status === 'exact_match'
      ? 'deterministic_hierarchy'
      : 'heuristic';

  if (!subjectConflict && resolution.status !== 'exact_match') {
    aiResult = await classifyWithAiProviders(db, env, {
      descriptor,
      tree,
      facets,
      documentExcerpt: '',
      batchContextText,
    });
    if (aiResult) {
      facets = normalizeAiExtractedFacets(facets, aiResult, explicitSubject);
      // Re-resolve strictly against the live DB tree using enriched facets!
      resolution = resolveAcademicHierarchyFromTree(tree, facets, descriptor, { hintFolderId });
      if (resolution.status === 'exact_match') {
        classificationSource = `ai_resolved:${aiResult.provider || 'model'}`;
      } else if (
        resolution.status !== 'ambiguous' &&
        aiResult.matchedFolderId &&
        Number(aiResult.confidence || 0) >= AUTO_INSERT_CONFIDENCE_THRESHOLD &&
        tree.byId.has(Number(aiResult.matchedFolderId))
      ) {
        const aiCandidate =
          tree.nodes.find((n) => n.id === Number(aiResult.matchedFolderId)) ||
          tree.byId.get(Number(aiResult.matchedFolderId));
        if (validateAiCandidateFolderAgainstFacets(aiCandidate, facets, descriptor.detectedType)) {
          resolution = {
            ...resolution,
            status: 'exact_match',
            matchedFolderId: aiCandidate.id,
            matchedNode: aiCandidate,
            closestParentId: aiCandidate.parentId || 0,
            confidence: Number(aiResult.confidence),
            reason: `تطابق مؤكد مع القسم الموجود (${aiCandidate.fullPath})`,
          };
          classificationSource = `ai:${aiResult.provider || 'model'}`;
        }
      }
    }
  }

  // Step 6: Selective document / vision content inspection ONLY when still unresolved
  let inspectedContentExcerpt = '';
  if (
    !subjectConflict &&
    resolution.status !== 'exact_match' &&
    bot?.downloadFileText &&
    descriptor.fileId &&
    ['doc', 'pdf', 'word', 'text'].includes(descriptor.detectedType) &&
    (!descriptor.fileSize || descriptor.fileSize <= 2 * 1024 * 1024)
  ) {
    try {
      const rawContent = await bot.downloadFileText(descriptor.fileId);
      const readable = extractPdfMetadataAndReadableText(rawContent);
      if (readable.length >= 20) {
        inspectedContentExcerpt = readable;
        itemCorpus = `${itemCorpus}\n${readable}`;
        facets = buildFacetsFromCorpus(itemCorpus, explicitSubject, batchContextText);
        resolution = resolveAcademicHierarchyFromTree(tree, facets, descriptor, { hintFolderId: facets.subject ? null : effectiveHintFolderId });

        if (resolution.status === 'exact_match') {
          classificationSource = 'content_inspection_deterministic';
        } else {
          const secondAi = await classifyWithAiProviders(db, env, {
            descriptor,
            tree,
            facets,
            documentExcerpt: readable,
            batchContextText,
          });
          if (secondAi) {
            aiResult = secondAi;
            facets = normalizeAiExtractedFacets(facets, secondAi, explicitSubject);
            resolution = resolveAcademicHierarchyFromTree(tree, facets, descriptor, { hintFolderId: facets.subject ? null : effectiveHintFolderId });
            if (resolution.status === 'exact_match') {
              classificationSource = `ai_content_inspection:${secondAi.provider || 'model'}`;
            } else if (
              resolution.status !== 'ambiguous' &&
              secondAi.matchedFolderId &&
              Number(secondAi.confidence || 0) >= AUTO_INSERT_CONFIDENCE_THRESHOLD &&
              tree.byId.has(Number(secondAi.matchedFolderId))
            ) {
              const aiCandidate = tree.nodes.find((n) => n.id === Number(secondAi.matchedFolderId));
              if (validateAiCandidateFolderAgainstFacets(aiCandidate, facets, descriptor.detectedType)) {
                resolution = {
                  ...resolution,
                  status: 'exact_match',
                  matchedFolderId: aiCandidate.id,
                  matchedNode: aiCandidate,
                  closestParentId: aiCandidate.parentId || 0,
                  confidence: Number(secondAi.confidence || 0.8),
                  reason: `تطابق مؤكد مع القسم الموجود (${aiCandidate.fullPath})`,
                };
                classificationSource = `ai_content_inspection:${secondAi.provider || 'model'}`;
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal in offline/test mode
    }
  } else if (
    !subjectConflict &&
    resolution.status !== 'exact_match' &&
    descriptor.detectedType === 'photo' &&
    bot?.downloadFileBytes &&
    descriptor.fileId &&
    (!descriptor.fileSize || descriptor.fileSize <= 4 * 1024 * 1024)
  ) {
    try {
      const downloaded = await bot.downloadFileBytes(descriptor.fileId);
      const rawBytes = downloaded?.bytes ?? downloaded;
      const base64Data = bytesToBase64(rawBytes);
      if (base64Data) {
        const visionAi = await classifyWithAiProviders(db, env, {
          descriptor,
          tree,
          facets,
          documentExcerpt: '',
          batchContextText,
          inlineImages: [{ mimeType: descriptor.mimeType || 'image/jpeg', base64Data }],
        });
        if (visionAi) {
          aiResult = visionAi;
          inspectedContentExcerpt = '[vision_scan]';
          facets = normalizeAiExtractedFacets(facets, visionAi, explicitSubject);
          resolution = resolveAcademicHierarchyFromTree(tree, facets, descriptor, { hintFolderId });
          if (resolution.status === 'exact_match') {
            classificationSource = `ai_vision:${visionAi.provider || 'model'}`;
          } else if (
            resolution.status !== 'ambiguous' &&
            visionAi.matchedFolderId &&
            Number(visionAi.confidence || 0) >= AUTO_INSERT_CONFIDENCE_THRESHOLD &&
            tree.byId.has(Number(visionAi.matchedFolderId))
          ) {
            const aiCandidate = tree.nodes.find((n) => n.id === Number(visionAi.matchedFolderId));
            if (validateAiCandidateFolderAgainstFacets(aiCandidate, facets, descriptor.detectedType)) {
              resolution = {
                ...resolution,
                status: 'exact_match',
                matchedFolderId: aiCandidate.id,
                matchedNode: aiCandidate,
                closestParentId: aiCandidate.parentId || 0,
                confidence: Number(visionAi.confidence || 0.82),
                reason: `تطابق مؤكد مع القسم الموجود (${aiCandidate.fullPath})`,
              };
              classificationSource = `ai_vision:${visionAi.provider || 'model'}`;
            }
          }
        }
      }
    } catch {
      // Non-fatal in offline/test mode
    }
  }

  const mergedFacets = {
    college: collegeId,
    level: facets.level || null,
    term: facets.term || null,
    block: facets.block || null,
    subject: explicitSubject?.canonical || facets.subject || null,
    subjectConflict: subjectConflict
      ? { explicitSubject: explicitSubject.canonical, pathSubject: pathSubject.canonical }
      : null,
    section: facets.section || null,
    instructorName: facets.instructorName || null,
    contentProviderName: facets.contentProviderName || null,
    teachingMode: facets.teachingMode || null,
    sectionNodeType: facets.sectionNodeType || toStorageFileType(descriptor.detectedType),
    inspectedContent: Boolean(inspectedContentExcerpt),
    ambiguousPaths: Array.isArray(resolution.ambiguousCandidates)
      ? resolution.ambiguousCandidates.map((c) => ({ id: c.id, path: c.fullPath }))
      : [],
  };

  const cleanTitle =
    (aiResult?.cleanTitle && String(aiResult.cleanTitle).trim().slice(0, 140)) ||
    buildCleanAcademicTitle(descriptor, mergedFacets);

  // Backfill facets from matched leaf chain (when filename/caption omitted e.g. term or mode or doctor on unique leaf)
  if (!subjectConflict && resolution.status === 'exact_match' && resolution.matchedNode) {
    const matchedNode = resolution.matchedNode;
    const matchedChain = matchedNode.chain || [];
    for (const seg of matchedChain) {
      const role = inferFolderSemanticRole(seg, tree);
      if (role === 'year' && !mergedFacets.level) mergedFacets.level = seg.name;
      else if (role === 'term' && !mergedFacets.term) mergedFacets.term = seg.name;
      else if (role === 'block' && !mergedFacets.block) mergedFacets.block = seg.name;
      else if (role === 'subject' && !mergedFacets.subject) mergedFacets.subject = seg.name;
      else if ((role === 'theory' || role === 'practical') && !mergedFacets.teachingMode) mergedFacets.teachingMode = role;
      else if (role === 'doctor' && !mergedFacets.instructorName) {
        mergedFacets.instructorName = normalizeInstructorName(seg.name);
      } else if (role === 'content_provider' && !mergedFacets.contentProviderName) {
        mergedFacets.contentProviderName = normalizeContentProviderName(seg.name);
      } else if (role === 'category' && !mergedFacets.section) {
        mergedFacets.section = seg.name;
        mergedFacets.sectionNodeType = String(seg.nodeType || mergedFacets.sectionNodeType).toLowerCase();
      }
    }

    return {
      status: 'matched',
      matchedFolderId: matchedNode.id,
      matchedPath: matchedNode.fullPath,
      cleanTitle,
      confidence: resolution.confidence || 0.9,
      classificationSource,
      extractedMetadata: mergedFacets,
      closestParentId: matchedNode.parentId || 0,
      proposedSegments: [],
      reason: resolution.reason || `تطابق مؤكد مع القسم الموجود (${matchedNode.fullPath})`,
    };
  }

  // Otherwise prepare a structure proposal for Owner Approval (NO automatic folder creation!)
  const closestParentId = subjectConflict ? 0 : Number(resolution.closestParentId || 0);
  const parentNode = closestParentId
    ? tree.nodes.find((node) => Number(node.id) === closestParentId) || tree.byId.get(closestParentId)
    : null;

  if (parentNode?.chain) {
    for (const seg of parentNode.chain) {
      const role = inferFolderSemanticRole(seg, tree);
      if (role === 'year' && !mergedFacets.level) mergedFacets.level = seg.name;
      else if (role === 'term' && !mergedFacets.term) mergedFacets.term = seg.name;
      else if (role === 'block' && !mergedFacets.block) mergedFacets.block = seg.name;
      else if (role === 'subject' && !mergedFacets.subject) mergedFacets.subject = seg.name;
      else if ((role === 'theory' || role === 'practical') && !mergedFacets.teachingMode) mergedFacets.teachingMode = role;
      else if (role === 'doctor' && !mergedFacets.instructorName) {
        mergedFacets.instructorName = normalizeInstructorName(seg.name);
      } else if (role === 'content_provider' && !mergedFacets.contentProviderName) {
        mergedFacets.contentProviderName = normalizeContentProviderName(seg.name);
      }
    }
  }

  const isAmbiguous = !subjectConflict && resolution.status === 'ambiguous';
  const hasStudyLevelContext = Boolean(mergedFacets.level);
  const hasTermContext = Boolean(mergedFacets.term);
  const hasSubjectContext = Boolean(mergedFacets.subject);
  const hasTeachingMode = Boolean(mergedFacets.teachingMode);
  const hasPresenter = Boolean(mergedFacets.instructorName || mergedFacets.contentProviderName);

  const proposedSegments =
    subjectConflict ||
    isAmbiguous ||
    !hasStudyLevelContext ||
    !hasTermContext ||
    !hasSubjectContext ||
    !hasTeachingMode ||
    !hasPresenter
      ? []
      : buildProposedHierarchySegments(tree, closestParentId, mergedFacets, aiResult);

  const parentPathSegments = String(parentNode?.fullPath || '')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && !/^(undefined|null)$/i.test(part));

  const proposedPathDisplay = subjectConflict
    ? `تعارض في اسم المادة: ${explicitSubject.canonical} مقابل ${pathSubject.canonical} — يلزم اختيار المادة الصحيحة`
    : isAmbiguous
      ? `وجهة غامضة (${resolution.ambiguousCandidates.slice(0, 3).map((c) => c.fullPath).join(' | ')}) — يلزم التحديد`
      : [...parentPathSegments, ...proposedSegments.map((segment) => String(segment?.name || '').trim())]
          .filter((part) => part && !/^(undefined|null)$/i.test(part))
          .join(' / ') || 'يلزم استكمال الوجهة';

  const reason = subjectConflict
    ? `تعارضت المادة المحددة صراحةً (${explicitSubject.canonical}) مع المادة المذكورة في المسار (${pathSubject.canonical}). أُوقف الإدراج والإنشاء التلقائيان حتى يختار المالك القسم الصحيح.`
    : isAmbiguous
      ? resolution.reason
      : !hasStudyLevelContext
        ? 'لم يتم تحديد المستوى الدراسي. أدخل اسم المستوى أولاً أو اختر مساراً موجوداً تحت مستوى صحيح.'
        : !hasTermContext
          ? 'لم يتم تحديد الترم. اختر الفصل الأول أو الفصل الثاني قبل إنشاء المسار أو إدراج الملف.'
          : !hasSubjectContext
            ? 'لم يتمكن النموذج من تحديد المادة أو الوصول إلى مجلد مادة مؤكد. أدخل اسم المادة أولاً أو اختر وجهة موجودة؛ لن يتم إنشاء مسار تخميني.'
            : !hasTeachingMode
              ? 'لم يتم تحديد ما إذا كان المحتوى نظرياً أم عملياً. اختر أحد الفرعين قبل إنشاء المسار أو إدراج الملف.'
              : !hasPresenter
                ? 'لم يتم تحديد دكتور المادة أو مقدم الشروحات. أدخل الاسم أو اختر مصدراً واضحاً قبل إنشاء المسار أو إدراج الملف.'
                : !tree.nodes.length
                  ? 'قاعدة البيانات لا تحتوي على أي أقسام أكاديمية مسجلة بعد؛ يتطلب موافقة المالك لإنشاء المسار.'
                  : proposedSegments.length > 0 && parentNode
                    ? `الوجهة الأب (${parentNode.fullPath}) موجودة، ولكن الأقسام الفرعية المطلوبة (${proposedSegments.map((s) => s.name).join(' / ')}) غير موجودة وتنتظر موافقة المالك.`
                    : aiResult?.reason ||
                      (resolution.confidence > 0
                        ? `درجة الثقة (${Math.round(resolution.confidence * 100)}%) أقل من الحد الآمن للإدراج التلقائي أو أن القسم الفرعي غير موجود.`
                        : 'لم يتم العثور على قسم مطابق في الهيكل الأكاديمي الحالي.');

  return {
    status: 'needs_owner_approval',
    matchedFolderId: null,
    matchedPath: null,
    cleanTitle,
    confidence: resolution.confidence || 0,
    classificationSource: isAmbiguous ? 'ambiguous_hierarchy_review' : classificationSource,
    extractedMetadata: mergedFacets,
    closestParentId,
    proposedSegments,
    proposedPathDisplay,
    isAmbiguous,
    requiresManualRouting: subjectConflict || isAmbiguous,
    requiresManualInput:
      !hasStudyLevelContext ||
      !hasTermContext ||
      !hasSubjectContext ||
      !hasTeachingMode ||
      !hasPresenter ||
      subjectConflict ||
      isAmbiguous,
    reason,
  };
}

/**
 * Concurrently classify a batch of extracted descriptors.
 * Only inherits shared batch-level facets that are UNAMBIGUOUS across the batch
 * (e.g., all items in one course upload), never polluting items with conflicting sibling subjects!
 */
export async function classifyBatchWithAi({
  db,
  env = {},
  bot = null,
  descriptors = [],
  batchContext = null,
  concurrency = 4,
}) {
  if (!Array.isArray(descriptors) || descriptors.length === 0) return [];
  const tree = await loadAuthoritativeFolderTree(db);

  const levelSet = new Set();
  const termSet = new Set();
  const blockSet = new Set();
  const subjectSet = new Set();

  for (const desc of descriptors) {
    const text = [desc?.originalFilename, desc?.caption, desc?.forwardChatTitle].filter(Boolean).join(' ');
    const f = extractBilingualAcademicFacets(text, desc?.detectedType);
    if (f.level) levelSet.add(f.level);
    if (f.term) termSet.add(f.term);
    if (f.block) blockSet.add(f.block);
    if (f.subject) subjectSet.add(f.subject);
  }

  const sharedContextParts = [];
  if (subjectSet.size <= 1 && batchContext?.context_text) {
    sharedContextParts.push(String(batchContext.context_text).trim());
  }
  // Only share batch-level facet across items when all tagged batch items agree on a single value
  if (levelSet.size === 1) sharedContextParts.push([...levelSet][0]);
  if (termSet.size === 1) sharedContextParts.push([...termSet][0]);
  if (blockSet.size === 1) sharedContextParts.push([...blockSet][0]);
  if (subjectSet.size === 1) sharedContextParts.push([...subjectSet][0]);

  const enrichedBatchContext = {
    ...(batchContext || {}),
    context_text: [...new Set(sharedContextParts.filter(Boolean))].join(' | ').slice(0, 500),
    hint_folder_id:
      subjectSet.size <= 1 && batchContext?.hint_folder_id ? Number(batchContext.hint_folder_id) : null,
  };

  const results = new Array(descriptors.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 4, descriptors.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < descriptors.length) {
      const idx = cursor++;
      const descriptor = descriptors[idx];
      results[idx] = await classifyAcademicResource({
        db,
        env,
        bot,
        descriptor,
        batchContext: enrichedBatchContext,
        preloadedTree: tree,
      });
    }
  });

  await Promise.all(workers);
  return results;
}

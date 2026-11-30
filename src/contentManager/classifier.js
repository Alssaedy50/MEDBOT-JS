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
import { normalizeAcademicToken } from './schema.js';

export const AUTO_INSERT_CONFIDENCE_THRESHOLD = 0.75;

/**
 * Bilingual dictionary mapping canonical academic concepts to Arabic/English synonyms.
 */
export const BILINGUAL_ACADEMIC_LEXICON = {
  levels: [
    { canonical: 'السنة الأولى', nodeType: 'year', terms: ['السنة الاولى', 'سنة اولى', 'المستوى الاول', 'مستوى اول', 'اولى طب', 'year 1', '1st year', 'first year', 'level 1', 'y1', 'l1'] },
    { canonical: 'السنة الثانية', nodeType: 'year', terms: ['السنة الثانية', 'سنة ثانية', 'المستوى الثاني', 'مستوى ثاني', 'ثانية طب', 'year 2', '2nd year', 'second year', 'level 2', 'y2', 'l2'] },
    { canonical: 'السنة الثالثة', nodeType: 'year', terms: ['السنة الثالثة', 'سنة ثالثة', 'المستوى الثالث', 'مستوى ثالث', 'ثالثة طب', 'year 3', '3rd year', 'third year', 'level 3', 'y3', 'l3'] },
    { canonical: 'السنة الرابعة', nodeType: 'year', terms: ['السنة الرابعة', 'سنة رابعة', 'المستوى الرابع', 'مستوى رابع', 'رابعة طب', 'year 4', '4th year', 'fourth year', 'level 4', 'y4', 'l4'] },
    { canonical: 'السنة الخامسة', nodeType: 'year', terms: ['السنة الخامسة', 'سنة خامسة', 'المستوى الخامس', 'مستوى خامس', 'خامسة طب', 'year 5', '5th year', 'fifth year', 'level 5', 'y5', 'l5'] },
    { canonical: 'السنة السادسة', nodeType: 'year', terms: ['السنة السادسة', 'سنة سادسة', 'المستوى السادس', 'مستوى سادس', 'سادسة طب', 'امتياز', 'year 6', '6th year', 'sixth year', 'level 6', 'internship', 'y6', 'l6'] },
  ],
  terms: [
    { canonical: 'الفصل الأول', nodeType: 'term', terms: ['الفصل الاول', 'الترم الاول', 'ترم اول', 'فصل اول', 'سيميستر 1', 'semester 1', 'term 1', '1st semester', 'first semester', 'first term', 'sem 1'] },
    { canonical: 'الفصل الثاني', nodeType: 'term', terms: ['الفصل الثاني', 'الترم الثاني', 'ترم ثاني', 'فصل ثاني', 'سيميستر 2', 'semester 2', 'term 2', '2nd semester', 'second semester', 'second term', 'sem 2'] },
  ],
  blocks: [
    { canonical: 'بلوك القلب والأوعية الدموية (CVS)', nodeType: 'block', terms: ['القلب والاوعية', 'بلوك القلب', 'جهاز القلب', 'cardiovascular', 'cvs', 'cardio', 'cardiology block', 'heart block'] },
    { canonical: 'بلوك الجهاز التنفسي (Respiratory)', nodeType: 'block', terms: ['الجهاز التنفسي', 'بلوك التنفسي', 'تنفسي', 'respiratory', 'resp', 'pulmonary', 'chest'] },
    { canonical: 'بلوك الجهاز الهضمي (GIT)', nodeType: 'block', terms: ['الجهاز الهضمي', 'بلوك الهضمي', 'هضمي', 'gastrointestinal', 'git', 'gastro', 'digestive'] },
    { canonical: 'بلوك الجهاز العصبي (CNS)', nodeType: 'block', terms: ['الجهاز العصبي', 'بلوك العصبي', 'اعصاب', 'عصبي', 'cns', 'neuroscience', 'neurology', 'neuro', 'nervous system'] },
    { canonical: 'بلوك الكلى والمسالك (Renal)', nodeType: 'block', terms: ['الجهاز البولي', 'بلوك الكلى', 'كلى ومسالك', 'renal', 'urology', 'urinary', 'nephrology'] },
    { canonical: 'بلوك الغدد الصماء (Endocrine)', nodeType: 'block', terms: ['الغدد الصماء', 'بلوك الغدد', 'غدد', 'endocrine', 'endocrinology', 'metabolism'] },
    { canonical: 'بلوك الجهاز العضلي الهيكلي (MSK)', nodeType: 'block', terms: ['العضلي الهيكلي', 'بلوك العضلي', 'عظام وعضلات', 'musculoskeletal', 'msk', 'locomotor'] },
    { canonical: 'بلوك الدم والمناعة (Hematology)', nodeType: 'block', terms: ['بلوك الدم', 'الدم والمناعة', 'دم ومناعة', 'hematology', 'heme', 'blood', 'immunology block'] },
    { canonical: 'بلوك التناسلية (Reproductive)', nodeType: 'block', terms: ['الجهاز التناسلي', 'بلوك التناسلي', 'تناسلي', 'reproductive', 'repro', 'genitourinary'] },
    { canonical: 'العلوم الأساسية (Foundation)', nodeType: 'block', terms: ['العلوم الاساسية', 'بلوك الاساسيات', 'مقدمة', 'foundation', 'basic sciences', 'introductory'] },
  ],
  subjects: [
    { canonical: 'التشريح (Anatomy)', nodeType: 'subject', terms: ['تشريح', 'التشريح', 'علم التشريح', 'anatomy', 'gross anatomy', 'neuroanatomy', 'anat'] },
    { canonical: 'علم وظائف الأعضاء (Physiology)', nodeType: 'subject', terms: ['فسيولوجي', 'الفسيولوجي', 'فسيولوجيا', 'وظائف الاعضاء', 'physiology', 'physio'] },
    { canonical: 'علم الأمراض (Pathology)', nodeType: 'subject', terms: ['باثولوجي', 'الباثولوجي', 'علم الامراض', 'امراض', 'pathology', 'patho', 'histopathology'] },
    { canonical: 'علم الأدوية (Pharmacology)', nodeType: 'subject', terms: ['فارما', 'الفارما', 'فارماكولوجي', 'علم الادوية', 'ادوية', 'pharmacology', 'pharma', 'pharm'] },
    { canonical: 'الأحياء الدقيقة (Microbiology)', nodeType: 'subject', terms: ['ميكرو', 'الميكرو', 'ميكروبيولوجي', 'احياء دقيقة', 'بكتيريا', 'فيروسات', 'microbiology', 'micro', 'bacteriology', 'virology'] },
    { canonical: 'الطفيليات (Parasitology)', nodeType: 'subject', terms: ['بارا', 'البارا', 'طفيليات', 'علم الطفيليات', 'parasitology', 'parasito', 'parasites'] },
    { canonical: 'الكيمياء الحيوية (Biochemistry)', nodeType: 'subject', terms: ['بايو', 'كيمياء حيوية', 'الكيمياء الحيوية', 'بيوكيمستري', 'biochemistry', 'biochem'] },
    { canonical: 'علم الأنسجة (Histology)', nodeType: 'subject', terms: ['هستولوجي', 'الهستولوجي', 'علم الانسجة', 'انسجة', 'histology', 'histo'] },
    { canonical: 'علم الأجنة (Embryology)', nodeType: 'subject', terms: ['امبريولوجي', 'علم الاجنة', 'اجنة', 'embryology', 'embryo'] },
    { canonical: 'المناعة (Immunology)', nodeType: 'subject', terms: ['مناعة', 'علم المناعة', 'المناعة', 'immunology', 'immuno'] },
    { canonical: 'الباطنة (Internal Medicine)', nodeType: 'subject', terms: ['باطنة', 'الباطنة', 'طب باطني', 'امراض باطنة', 'internal medicine', 'medicine', 'im'] },
    { canonical: 'الجراحة (Surgery)', nodeType: 'subject', terms: ['جراحة', 'الجراحة', 'جراحة عامة', 'surgery', 'general surgery', 'surg'] },
    { canonical: 'طب الأطفال (Pediatrics)', nodeType: 'subject', terms: ['اطفال', 'الاطفال', 'طب الاطفال', 'pediatrics', 'paediatrics', 'peds'] },
    { canonical: 'النساء والتوليد (OBGYN)', nodeType: 'subject', terms: ['نساء وتوليد', 'توليد', 'النساء والولادة', 'نساء', 'obstetrics', 'gynecology', 'obgyn', 'obs'] },
    { canonical: 'طب المجتمع (Community Medicine)', nodeType: 'subject', terms: ['طب مجتمع', 'صحة عامة', 'وبائيات', 'احصاء حيوي', 'community medicine', 'public health', 'epidemiology', 'biostatistics'] },
    { canonical: 'الطب الشرعي والسموم (Forensic & Toxicology)', nodeType: 'subject', terms: ['طب شرعي', 'سموم', 'الطب الشرعي', 'forensic', 'toxicology', 'forensic medicine'] },
    { canonical: 'الأشعة (Radiology)', nodeType: 'subject', terms: ['اشعة', 'الاشعة', 'تصوير طبي', 'radiology', 'imaging', 'xray'] },
    { canonical: 'العيون (Ophthalmology)', nodeType: 'subject', terms: ['عيون', 'طب العيون', 'العيون', 'ophthalmology', 'ophtha', 'eye'] },
    { canonical: 'الأنف والأذن والحنجرة (ENT)', nodeType: 'subject', terms: ['انف واذن', 'انف واذن وحنجرة', 'ent', 'otolaryngology'] },
    { canonical: 'الجلدية (Dermatology)', nodeType: 'subject', terms: ['جلدية', 'الجلدية', 'امراض جلدية', 'dermatology', 'derma'] },
    { canonical: 'الطب النفسي (Psychiatry)', nodeType: 'subject', terms: ['نفسية', 'الطب النفسي', 'طب نفسي', 'psychiatry', 'psych'] },
    { canonical: 'العظام (Orthopedics)', nodeType: 'subject', terms: ['عظام', 'جراحة العظام', 'orthopedics', 'ortho'] },
  ],
  sections: [
    { canonical: 'محاضرات', nodeType: 'document', terms: ['محاضره', 'محاضرة', 'محاضرات', 'lecture', 'lectures', 'lec'] },
    { canonical: 'سلايدات وعروض تقديمية', nodeType: 'slides', terms: ['سلايدات', 'سلايد', 'بوربوينت', 'عروض', 'slides', 'ppt', 'presentation', 'powerpoint'] },
    { canonical: 'تفريغات نصية', nodeType: 'transcripts', terms: ['تفريغ', 'تفريغات', 'تفريغ صوتي', 'transcript', 'transcripts', 'transcription'] },
    { canonical: 'روابط ومصادر إلكترونية', nodeType: 'links', terms: ['روابط', 'رابط', 'مصادر إلكترونية', 'مواقع', 'links', 'url', 'website', 'websites'] },
    { canonical: 'عملي', nodeType: 'document', terms: ['عملي', 'معمل', 'مختبر', 'سيميوليشن', 'سريري', 'لاب', 'practical', 'lab', 'laboratory', 'clinical', 'osce', 'ospe'] },
    { canonical: 'ملخصات', nodeType: 'summaries', terms: ['ملخص', 'ملخصات', 'تحديد', 'تحديدات', 'مراجعة', 'شيت', 'شيتات', 'دفتر', 'summary', 'summaries', 'notes', 'review', 'handout', 'sheet'] },
    { canonical: 'بنوك أسئلة واختبارات', nodeType: 'mcq', terms: ['اسئلة', 'بنك اسئلة', 'بنوك', 'امتحان', 'امتحانات', 'اختبار', 'اختبارات', 'تجميعات', 'كويز', 'mcq', 'mcqs', 'quiz', 'exam', 'exams', 'past papers', 'questions', 'qbank'] },
    { canonical: 'مراجع وكتب', nodeType: 'books', terms: ['كتاب', 'كتب', 'مرجع', 'مراجع', 'اطلس', 'book', 'books', 'textbook', 'reference', 'atlas'] },
    { canonical: 'تسجيلات صوتية', nodeType: 'audio', terms: ['تسجيل', 'تسجيلات', 'صوت', 'صوتيات', 'ريكورد', 'audio', 'recording', 'recordings', 'voice', 'podcast'] },
    { canonical: 'فيديوهات', nodeType: 'video', terms: ['فيديو', 'فيديوهات', 'شرح فيديو', 'مرئي', 'video', 'videos', 'watch', 'mp4'] },
    { canonical: 'صور وفلاشات', nodeType: 'photo', terms: ['صورة', 'صور', 'انفوجرافيك', 'مخطط', 'image', 'images', 'photo', 'diagram', 'figure'] },
  ],
};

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
    descriptor?.fileUniqueId || '',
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
  // Stop at the next labelled field in compact metadata lines.
  const value = match[1]
    .split(/\s+(?=(?:رقم\s*المحاضرة|رقم\s*المحاضره|نوع\s*المحتوى|نوع\s*الداتا|اسم\s*المادة|اسم\s*الماده|المادة\s*الدراسية|الماده\s*الدراسيه|المسار|path)\s*[:：-])/i)[0]
    .trim();
  const candidates = labelPattern.includes('المسار') || labelPattern === 'المسار|path'
    ? value.split(/[/|›>]+/).map((part) => part.replace(/^#+/, '').trim())
    : [value.replace(/^#+/, '').trim()];
  const entries = BILINGUAL_ACADEMIC_LEXICON.subjects;
  for (const candidate of candidates) {
    const normalized = normalizeAcademicToken(candidate);
    if (!normalized) continue;
    const entry = entries.find((item) =>
      [item.canonical, ...item.terms].some((term) => normalizeAcademicToken(term) === normalized)
    );
    if (entry) return { canonical: entry.canonical, value: candidate };
  }
  return null;
}
export function extractBilingualAcademicFacets(combinedText, detectedType = 'doc') {
  const norm = normalizeAcademicToken(combinedText);
  const findFacet = (entries) => {
    let best = null;
    let bestLen = 0;
    for (const entry of entries) {
      for (const term of entry.terms) {
        const nt = normalizeAcademicToken(term);
        if (!nt) continue;
        // Match whole token boundary for short terms (<= 3 chars), substring for longer terms
        const matched =
          nt.length <= 3
            ? new RegExp(`(?:^|\\s)${nt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`).test(norm)
            : norm.includes(nt);
        if (matched && nt.length > bestLen) {
          best = entry;
          bestLen = nt.length;
        }
      }
    }
    return best;
  };

  const levelMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.levels);
  const termMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.terms);
  const blockMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.blocks);
  const subjectMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.subjects);
  let sectionMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.sections);

  if (!sectionMatch) {
    if (detectedType === 'audio') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'audio');
    } else if (detectedType === 'video') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'video');
    } else if (detectedType === 'photo') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'photo');
    } else if (detectedType === 'powerpoint') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'slides');
    } else if (detectedType === 'pdf' || detectedType === 'word') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.canonical === 'محاضرات');
    }
  }

  return {
    level: levelMatch?.canonical || null,
    term: termMatch?.canonical || null,
    block: blockMatch?.canonical || null,
    subject: subjectMatch?.canonical || null,
    section: sectionMatch?.canonical || null,
    sectionNodeType: sectionMatch?.nodeType || toStorageFileType(detectedType),
  };
}

/**
 * Score existing hierarchy nodes against the input text and extracted facets.
 */
export function matchExistingHierarchyDeterministically(tree, combinedText, facets, hintFolderId = null) {
  if (!tree?.nodes?.length) {
    return { matchedFolderId: null, confidence: 0, closestParentId: 0, matchedNode: null };
  }

  const normInput = normalizeAcademicToken(combinedText);
  const inputWords = new Set(normInput.split(/\s+/).filter((w) => w.length >= 2));

  // Build bilingual synonym expansion for the input text so an English filename
  // like "Anatomy_Lecture_1.pdf" matches an Arabic folder "التشريح / محاضرات"!
  const expandedTerms = new Set([normInput]);
  for (const group of Object.values(BILINGUAL_ACADEMIC_LEXICON)) {
    for (const entry of group) {
      const hit = entry.terms.some((t) => {
        const nt = normalizeAcademicToken(t);
        return nt.length <= 3
          ? inputWords.has(nt)
          : normInput.includes(nt);
      });
      if (hit) {
        expandedTerms.add(normalizeAcademicToken(entry.canonical));
        for (const syn of entry.terms) expandedTerms.add(normalizeAcademicToken(syn));
      }
    }
  }
  const expandedCorpus = [...expandedTerms].join(' ');

  let bestNode = null;
  let bestRawScore = 0;
  let closestParentId = 0;
  let closestParentScore = 0;

  for (const node of tree.nodes) {
    let matchedSegments = 0;
    let totalScore = 0;
    let leafSegmentMatched = false;

    for (let i = 0; i < node.chain.length; i++) {
      const seg = node.chain[i];
      const segNorm = normalizeAcademicToken(seg.name);
      if (!segNorm) continue;

      const segWords = segNorm
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !['قسم', 'مادة', 'بلوك', 'السنة', 'الفصل'].includes(w));
      const exactMatch = expandedCorpus.includes(segNorm);
      const wordOverlap =
        segWords.length > 0
          ? segWords.filter((w) => expandedCorpus.includes(w)).length / segWords.length
          : 0;

      if (exactMatch) {
        matchedSegments += 1;
        totalScore += i === node.chain.length - 1 ? 0.45 : 0.3;
        if (i === node.chain.length - 1) leafSegmentMatched = true;
      } else if (wordOverlap >= 0.5) {
        matchedSegments += wordOverlap;
        totalScore += wordOverlap * (i === node.chain.length - 1 ? 0.38 : 0.25);
        if (i === node.chain.length - 1) leafSegmentMatched = true;
      }
    }

    // Bonus if the node's own nodeType matches the detected resource section/storage type
    if (
      node.isLeaf &&
      facets?.sectionNodeType &&
      node.nodeType === facets.sectionNodeType &&
      matchedSegments >= 1
    ) {
      totalScore += 0.28;
      leafSegmentMatched = true;
    }

    // Bonus if node matches the hint folder from batch context (only when no conflicting leaf matched)
    if (
      hintFolderId &&
      !leafSegmentMatched &&
      (node.id === Number(hintFolderId) || node.chain.some((c) => c.id === Number(hintFolderId)))
    ) {
      totalScore += node.id === Number(hintFolderId) ? 0.22 : 0.1;
    }

    // Strongly prefer leaf folders over non-leaf container folders (year/term/block/subject)
    if (node.isLeaf && matchedSegments >= Math.min(2, node.chain.length)) {
      totalScore += 0.25;
    } else if (!node.isLeaf) {
      // Penalize non-leaf containers so a child leaf section always wins when matched
      totalScore *= 0.65;
    } else if (node.chain.length === 1 && matchedSegments === 1 && node.isLeaf) {
      totalScore += 0.35;
    }

    if (totalScore > bestRawScore) {
      bestRawScore = totalScore;
      bestNode = node;
    }

    if (matchedSegments >= 1 && totalScore > closestParentScore) {
      closestParentScore = totalScore;
      closestParentId = node.id;
    }
  }

  const bestScore = Math.min(0.98, bestRawScore);

  if (bestNode && bestNode.isLeaf && bestScore >= AUTO_INSERT_CONFIDENCE_THRESHOLD) {
    return {
      matchedFolderId: bestNode.id,
      confidence: Number(bestScore.toFixed(2)),
      closestParentId: bestNode.parentId || 0,
      matchedNode: bestNode,
    };
  }

  return {
    matchedFolderId: null,
    confidence: Number(bestScore.toFixed(2)),
    closestParentId: bestNode ? bestNode.id : closestParentId,
    matchedNode: bestNode,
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
export function normalizeInstructorName(value) {
  let clean = String(value || '')
    .replace(/[_]+/g, ' ')
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  for (let i = 0; i < 4; i++) {
    const next = clean.replace(/^(?:(?:الدكتور|الدكتورة|دكتور|دكتورة|doctor|dr\.?|professor|prof\.?)\s+|د\.\s*|د\s+)/i, '').trim();
    if (next === clean) break;
    clean = next;
  }
  clean = clean.replace(/\s+#[^\s]+.*$/, '').trim();
  if (!clean || /^(المادة|الماده|course|subject)$/i.test(clean)) return null;
  return `د. ${clean}`.slice(0, 100);
}

function extractInstructorName(text) {
  const source = String(text || '');
  const explicit = source.match(/(?:دكتور\s*المادة|دكتور\s*الماده|اسم\s*الدكتور|اسم\s*الدكتورة|الدكتور\s*المسؤول|المحاضر|المحاضرة|مدرس\s*المادة|مدرس\s*الماده|lecturer|instructor)\s*[:：-]\s*([^\r\n]+)/iu);
  if (explicit?.[1]) {
    const candidate = explicit[1]
      .split(/\s+(?=(?:نوع\s*المحتوى|اسم\s*المادة|رقم\s*المحاضرة|المسار|path|محاضرات|فيديوهات|تسجيلات|تفريغات|ملخصات|سلايدات|بنوك\s*أسئلة|lecture|lectures|videos|recordings|transcripts|slides|mcq|quiz|exam)(?=\s|$))/iu)[0]
      .trim();
    const normalized = normalizeInstructorName(candidate);
    if (normalized) return normalized;
  }
  // Require a delimiter after a generic title; never parse "دكتور المادة" as a name.
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:(?:دكتور|دكتورة|Dr\.?|Doctor)\s*[:：-]\s*|د\.\s*|د\s+)(.+)$/iu);
    if (match?.[1]) {
      const normalized = normalizeInstructorName(match[1]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function normalizeContentProviderName(value) {
  return String(value || '')
    .replace(/[_]+/g, ' ')
    .replace(/^#+/, '')
    .replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '')
    .replace(/^مقدم\s*الشرح\s*[-:：]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || null;
}

function extractContentProviderName(text) {
  const source = String(text || '');
  const explicit = source.match(/(?:مقدم\s*الشروحات|مقدم\s*الشرح|مصدر\s*المحتوى|جهة\s*المحتوى|content\s*provider|source\s*name)\s*[:：-]\s*([^\r\n]+)/iu);
  if (explicit?.[1]) return normalizeContentProviderName(explicit[1]);

  // Source/committee hashtags are useful provenance, but ordinary academic
  // tags such as #CVS or #Anatomy must never be mistaken for a presenter.
  const tagged = source.match(/#((?:اللجنة_العلمية|مقدم_الشروحات|مصدر_المحتوى|المصدر)_[\p{L}\p{N}_-]+)/iu);
  if (tagged?.[1]) return normalizeContentProviderName(tagged[1].replace(/_/g, ' '));

  const committee = source.match(/(?:^|[\s#])(اللجنة\s+العلمية(?:\s+دفعة\s*\d+)?)(?=$|[\s،,])/iu);
  if (committee?.[1]) return normalizeContentProviderName(committee[1]);
  return null;
}

function normalizeTeachingMode(value) {
  const raw = normalizeAcademicToken(value);
  if (!raw) return null;
  if (/\b(practical|lab|laboratory|clinical|osce|ospe)\b|عملي|مختبر|معمل|سريري/.test(raw)) return 'practical';
  if (/\b(theory|theoretical|lecture)\b|نظري/.test(raw)) return 'theory';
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
  if (nodeType === 'content_provider') return { name: `مقدم الشروحات - ${normalizeContentProviderName(rawName) || rawName}`, nodeType: 'content_provider' };
  const knownGroup = Object.values(BILINGUAL_ACADEMIC_LEXICON).flat();
  const matched = knownGroup.find((entry) =>
    entry.nodeType === nodeType &&
    [entry.canonical, ...entry.terms].some((term) => normalizeAcademicToken(term) === normalizeAcademicToken(rawName))
  );
  return { name: matched?.canonical || rawName, nodeType };
}

/**
 * Build the proposed missing hierarchy segments starting from `closestParentId`.
 */
export function buildProposedHierarchySegments(tree, closestParentId, facets, aiResult = null) {
  const parentNode = closestParentId
    ? tree.nodes.find((node) => Number(node.id) === Number(closestParentId)) || tree.byId.get(Number(closestParentId))
    : null;
  const ancestors = parentNode?.chain || [];
  const existingNames = new Set(ancestors.map((node) => normalizeAcademicToken(node.name)));
  const existingTypes = new Set(ancestors.map((node) => String(node.nodeType || '').toLowerCase()));
  const has = (nodeType, name) =>
    existingTypes.has(String(nodeType).toLowerCase()) ||
    (name && existingNames.has(normalizeAcademicToken(name)));

  // Canonical MEDBOT academic hierarchy:
  // year -> term -> optional block -> subject -> theory/practical
  // -> doctor/content provider -> resource category.
  const desired = [
    facets.level ? { name: facets.level, nodeType: 'year' } : null,
    facets.term ? { name: facets.term, nodeType: 'term' } : null,
    facets.block ? { name: facets.block, nodeType: 'block' } : null,
    facets.subject ? { name: facets.subject, nodeType: 'subject' } : null,
    facets.teachingMode
      ? { name: facets.teachingMode === 'practical' ? 'العملي' : 'النظري', nodeType: facets.teachingMode }
      : null,
    facets.instructorName
      ? { name: normalizeInstructorName(facets.instructorName) || facets.instructorName, nodeType: 'doctor' }
      : null,
    facets.contentProviderName
      ? { name: `مقدم الشروحات - ${facets.contentProviderName}`, nodeType: 'content_provider' }
      : null,
    facets.section ? { name: facets.section, nodeType: facets.sectionNodeType || 'document' } : null,
  ].filter(Boolean);

  const aiExtras = Array.isArray(aiResult?.proposedSegments)
    ? aiResult.proposedSegments.map(normalizeProposedSegment).filter(Boolean)
    : [];
  for (const extra of aiExtras) {
    const duplicate = desired.some((item) =>
      normalizeAcademicToken(item.name) === normalizeAcademicToken(extra.name)
    );
    if (!duplicate && !['year', 'term', 'block', 'subject', 'theory', 'practical', 'doctor'].includes(extra.nodeType)) {
      desired.splice(Math.max(0, desired.length - (facets.section ? 1 : 0)), 0, extra);
    }
  }

  return desired.filter((item) => !has(item.nodeType, item.name));
}

/**
 * Main AI Content Classifier entrypoint.
 *
 * Step 1-5: Evaluates filename, extension, caption, forward source, and batch context.
 * Step 6: Downloads and inspects document content or scanned image ONLY when metadata is insufficient.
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

  let metadataCorpus = [
    descriptor.originalFilename,
    descriptor.caption,
    descriptor.text,
    descriptor.forwardChatTitle,
    batchContextText,
  ]
    .filter(Boolean)
    .join(' \n ');

  let facets = extractBilingualAcademicFacets(metadataCorpus, descriptor.detectedType);
  const explicitSubject = findLabeledSubject(
    metadataCorpus,
    'اسم\\s*المادة|اسم\\s*الماده|المادة\\s*الدراسية|الماده\\s*الدراسيه|subject'
  );
  const pathSubject = findLabeledSubject(metadataCorpus, 'المسار|path');
  const subjectConflict = Boolean(
    explicitSubject &&
    pathSubject &&
    normalizeAcademicToken(explicitSubject.canonical) !== normalizeAcademicToken(pathSubject.canonical)
  );
  // The explicitly labelled subject is authoritative, but a conflict with the
  // path must never be resolved by guessing or automatic insertion.
  if (explicitSubject) facets.subject = explicitSubject.canonical;
  let detMatch = subjectConflict
    ? { matchedFolderId: null, confidence: 0, closestParentId: 0, matchedNode: null }
    : matchExistingHierarchyDeterministically(tree, metadataCorpus, facets, hintFolderId);

  // Step 1: Try AI provider classification if deterministic confidence is below threshold
  let aiResult = null;
  if (!subjectConflict && detMatch.confidence < AUTO_INSERT_CONFIDENCE_THRESHOLD) {
    aiResult = await classifyWithAiProviders(db, env, {
      descriptor,
      tree,
      facets,
      documentExcerpt: '',
      batchContextText,
    });
  }

  // Validate AI result against authoritative hierarchy
  let resolvedFolderId = subjectConflict ? null : detMatch.matchedFolderId;
  let resolvedConfidence = subjectConflict ? 0 : detMatch.confidence;
  let classificationSource = subjectConflict
    ? 'metadata_conflict_review'
    : detMatch.matchedFolderId ? 'deterministic_hierarchy' : 'heuristic';

  if (!subjectConflict && aiResult && aiResult.matchedFolderId && tree.byId.has(Number(aiResult.matchedFolderId))) {
    const aiConf = Number(aiResult.confidence || 0);
    if (aiConf >= resolvedConfidence) {
      resolvedFolderId = Number(aiResult.matchedFolderId);
      resolvedConfidence = aiConf;
      classificationSource = `ai:${aiResult.provider || 'model'}`;
    }
  }

  // Step 6 (Selective Content Inspection): Read actual document content ONLY when
  // metadata and filenames are insufficient to confidently classify.
  let inspectedContentExcerpt = '';
  if (
    (!resolvedFolderId || resolvedConfidence < AUTO_INSERT_CONFIDENCE_THRESHOLD) &&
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
        const enrichedCorpus = `${metadataCorpus}\n${readable}`;
        metadataCorpus = enrichedCorpus;
        facets = extractBilingualAcademicFacets(enrichedCorpus, descriptor.detectedType);
        detMatch = matchExistingHierarchyDeterministically(tree, enrichedCorpus, facets, hintFolderId);

        if (detMatch.matchedFolderId && detMatch.confidence >= AUTO_INSERT_CONFIDENCE_THRESHOLD) {
          resolvedFolderId = detMatch.matchedFolderId;
          resolvedConfidence = detMatch.confidence;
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
            if (secondAi.matchedFolderId && tree.byId.has(Number(secondAi.matchedFolderId))) {
              resolvedFolderId = Number(secondAi.matchedFolderId);
              resolvedConfidence = Number(secondAi.confidence || 0.8);
              classificationSource = `ai_content_inspection:${secondAi.provider || 'model'}`;
            }
          }
        }
      }
    } catch {
      // Non-fatal if binary file cannot be downloaded or decoded in test/offline mode
    }
  } else if (
    (!resolvedFolderId || resolvedConfidence < AUTO_INSERT_CONFIDENCE_THRESHOLD) &&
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
          if (visionAi.matchedFolderId && tree.byId.has(Number(visionAi.matchedFolderId))) {
            resolvedFolderId = Number(visionAi.matchedFolderId);
            resolvedConfidence = Number(visionAi.confidence || 0.82);
            classificationSource = `ai_vision:${visionAi.provider || 'model'}`;
          }
        }
      }
    } catch {
      // Non-fatal in offline/test mode
    }
  }

  const mergedFacets = {
    college: 'default',
    level: aiResult?.level || facets.level || null,
    term: aiResult?.term || facets.term || null,
    block: aiResult?.block || facets.block || null,
    subject: explicitSubject?.canonical || aiResult?.subject || facets.subject || null,
    subjectConflict: subjectConflict ? {
      explicitSubject: explicitSubject.canonical,
      pathSubject: pathSubject.canonical,
    } : null,
    section: aiResult?.section || facets.section || null,
    instructorName: extractInstructorName(metadataCorpus) || normalizeInstructorName(aiResult?.instructorName),
    contentProviderName: extractContentProviderName(metadataCorpus) || (aiResult?.contentProviderName ? normalizeContentProviderName(aiResult.contentProviderName) : null),
    teachingMode: normalizeTeachingMode(aiResult?.teachingMode || metadataCorpus),
    sectionNodeType: facets.sectionNodeType || toStorageFileType(descriptor.detectedType),
    inspectedContent: Boolean(inspectedContentExcerpt),
  };

  const cleanTitle =
    (aiResult?.cleanTitle && String(aiResult.cleanTitle).trim().slice(0, 140)) ||
    buildCleanAcademicTitle(descriptor, mergedFacets);

  // Verify the matched folder truly exists in the authoritative hierarchy.
  // A media item must not silently fall into a semantically incompatible leaf
  // (for example, a video recording inside a "books" folder) merely because
  // its parent path contains the correct subject/teacher names.
  let matchedNode = resolvedFolderId
    ? tree.nodes.find((node) => Number(node.id) === Number(resolvedFolderId)) || tree.byId.get(Number(resolvedFolderId))
    : null;
  const leafName = String(matchedNode?.chain?.[matchedNode.chain.length - 1]?.name || matchedNode?.name || '');
  const leafType = String(matchedNode?.nodeType || '').toLowerCase();
  const normalizedLeaf = normalizeAcademicToken(leafName);
  const videoResource = descriptor.detectedType === 'video';
  const audioResource = descriptor.detectedType === 'audio';
  const photoResource = descriptor.detectedType === 'photo';
  const leafWords = normalizedLeaf.split(/\s+/);
  const isBookOrReferenceFolder =
    leafWords.some((word) => ['book', 'books', 'textbook', 'reference', 'references'].includes(word)) ||
    /كتاب|كتب|مراجع|مرجع/.test(normalizedLeaf) ||
    ['book', 'books', 'reference', 'references'].includes(leafType);
  const isVideoOnlyFolder =
    leafWords.some((word) => ['video', 'videos', 'recording', 'recordings'].includes(word)) ||
    /فيديو|فيديوهات|تسجيلات مرئية/.test(normalizedLeaf) ||
    ['video', 'videos'].includes(leafType);
  const isAudioOnlyFolder =
    leafWords.some((word) => ['audio', 'recordings', 'podcast'].includes(word)) ||
    /صوت|صوتيات|تسجيلات صوتية/.test(normalizedLeaf) ||
    ['audio', 'recordings'].includes(leafType);

  const incompatibleMediaDestination =
    (videoResource && (isBookOrReferenceFolder || isAudioOnlyFolder)) ||
    (audioResource && (isBookOrReferenceFolder || isVideoOnlyFolder)) ||
    (photoResource && (isBookOrReferenceFolder || isAudioOnlyFolder || isVideoOnlyFolder));

  if (subjectConflict) {
    matchedNode = null;
    resolvedFolderId = null;
    resolvedConfidence = 0;
    classificationSource = 'metadata_conflict_review';
  }

  if (incompatibleMediaDestination) {
    matchedNode = null;
    resolvedFolderId = null;
    resolvedConfidence = 0;
    classificationSource = 'media_destination_safety_review';
  }

  const matchedChain = matchedNode?.chain || [];
  const matchedYearNode = matchedChain.find((node) => String(node.nodeType || '').toLowerCase() === 'year');
  const matchedTermNode = matchedChain.find((node) => String(node.nodeType || '').toLowerCase() === 'term');
  const matchedSubjectNode = matchedChain.find((node) => String(node.nodeType || '').toLowerCase() === 'subject');
  if (!mergedFacets.level && matchedYearNode?.name) mergedFacets.level = matchedYearNode.name;
  if (!mergedFacets.term && matchedTermNode?.name) mergedFacets.term = matchedTermNode.name;
  if (!mergedFacets.subject && matchedSubjectNode?.name) mergedFacets.subject = matchedSubjectNode.name;
  const matchedModeNode = matchedChain.find((node) => ['theory', 'practical'].includes(String(node.nodeType || '').toLowerCase()));
  const matchedDoctorNode = matchedChain.find((node) => String(node.nodeType || '').toLowerCase() === 'doctor');
  const matchedProviderNode = matchedChain.find((node) => String(node.nodeType || '').toLowerCase() === 'content_provider');
  const matchedResourceNode = [...matchedChain].reverse().find((node) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','summaries','mcq','books','slides','transcripts','links','general'].includes(String(node.nodeType || '').toLowerCase()));
  if (!mergedFacets.teachingMode && matchedModeNode) mergedFacets.teachingMode = String(matchedModeNode.nodeType).toLowerCase();
  if (!mergedFacets.instructorName && matchedDoctorNode?.name) mergedFacets.instructorName = normalizeInstructorName(matchedDoctorNode.name);
  if (!mergedFacets.contentProviderName && matchedProviderNode?.name) mergedFacets.contentProviderName = String(matchedProviderNode.name).replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '').trim();
  if (!mergedFacets.section && matchedResourceNode?.name) {
    mergedFacets.section = matchedResourceNode.name;
    mergedFacets.sectionNodeType = String(matchedResourceNode.nodeType || mergedFacets.sectionNodeType).toLowerCase();
  }
  const matchedHasYear = matchedChain.some((node) => String(node.nodeType || '').toLowerCase() === 'year');
  const matchedHasTerm = matchedChain.some((node) => String(node.nodeType || '').toLowerCase() === 'term');
  const matchedHasSubject = matchedChain.some((node) => String(node.nodeType || '').toLowerCase() === 'subject');
  const matchedHasTeachingMode = matchedChain.some((node) => ['theory', 'practical'].includes(String(node.nodeType || '').toLowerCase()));
  const matchedHasPresenter = matchedChain.some((node) => ['doctor', 'instructor', 'teacher', 'content_provider'].includes(String(node.nodeType || '').toLowerCase()));
  const matchedHasResourceCategory = matchedChain.some((node) => ['video', 'audio', 'photo', 'pdf', 'word', 'powerpoint', 'spreadsheet', 'document', 'summaries', 'mcq', 'books', 'slides', 'transcripts', 'links', 'general'].includes(String(node.nodeType || '').toLowerCase()));
  const expectedPresenterFolders = [
    mergedFacets.instructorName
      ? { name: normalizeInstructorName(mergedFacets.instructorName) || mergedFacets.instructorName, nodeType: 'doctor' }
      : null,
    mergedFacets.contentProviderName
      ? { name: `مقدم الشروحات - ${mergedFacets.contentProviderName}`, nodeType: 'content_provider' }
      : null,
  ].filter(Boolean);
  const yearChildren = matchedYearNode
    ? tree.nodes.filter((node) => Number(node.parentId) === Number(matchedYearNode.id) && String(node.nodeType || '').toLowerCase() === 'term')
    : [];
  const subjectChildren = matchedSubjectNode
    ? tree.nodes.filter((node) => Number(node.parentId) === Number(matchedSubjectNode.id))
    : [];
  const hasBothTerms = yearChildren.length >= 2;
  const hasTheory = subjectChildren.some((node) => String(node.nodeType || '').toLowerCase() === 'theory');
  const hasPractical = subjectChildren.some((node) => String(node.nodeType || '').toLowerCase() === 'practical');
  const modeChildren = subjectChildren.filter((node) => ['theory', 'practical'].includes(String(node.nodeType || '').toLowerCase()));
  const hasPresenterFoldersInBothModes = expectedPresenterFolders.length > 0 && modeChildren.length >= 2 &&
    expectedPresenterFolders.every((presenter) => modeChildren.every((mode) =>
      tree.nodes.some((node) =>
        Number(node.parentId) === Number(mode.id) &&
        String(node.nodeType || '').toLowerCase() === presenter.nodeType &&
        normalizeAcademicToken(node.name) === normalizeAcademicToken(presenter.name)
      )
    ));
  const completeAcademicPath = matchedHasYear && matchedHasTerm && hasBothTerms && matchedHasSubject && hasTheory && hasPractical && matchedHasTeachingMode && matchedHasPresenter && matchedHasResourceCategory && hasPresenterFoldersInBothModes;

  if (matchedNode && resolvedConfidence >= AUTO_INSERT_CONFIDENCE_THRESHOLD && completeAcademicPath) {
    return {
      status: 'matched',
      matchedFolderId: matchedNode.id,
      matchedPath: matchedNode.fullPath,
      cleanTitle,
      confidence: resolvedConfidence,
      classificationSource,
      extractedMetadata: mergedFacets,
      closestParentId: matchedNode.parentId || 0,
      proposedSegments: [],
      reason: aiResult?.reason || `تطابق مؤكد مع القسم الموجود (${matchedNode.fullPath})`,
    };
  }

  // Otherwise prepare a structure proposal for Owner Approval (NO automatic folder creation!)
  const closestParentId =
    (aiResult?.closestParentId && tree.byId.has(Number(aiResult.closestParentId))
      ? Number(aiResult.closestParentId)
      : detMatch.closestParentId) || 0;
  const parentNode = closestParentId
    ? tree.nodes.find((node) => Number(node.id) === Number(closestParentId)) || tree.byId.get(closestParentId)
    : null;
  const parentYearNode = parentNode?.chain?.find((node) => String(node.nodeType || '').toLowerCase() === 'year') || null;
  const parentTermNode = parentNode?.chain?.find((node) => String(node.nodeType || '').toLowerCase() === 'term') || null;
  const parentSubjectNode = parentNode?.chain?.find((node) => String(node.nodeType || '').toLowerCase() === 'subject') || null;
  if (!mergedFacets.level && parentYearNode?.name) mergedFacets.level = parentYearNode.name;
  if (!mergedFacets.term && parentTermNode?.name) mergedFacets.term = parentTermNode.name;
  const parentHasSubject = Boolean(parentSubjectNode);
  if (!mergedFacets.subject && parentSubjectNode?.name) mergedFacets.subject = parentSubjectNode.name;
  const parentModeNode = parentNode?.chain?.find((node) => ['theory', 'practical'].includes(String(node.nodeType || '').toLowerCase()));
  const parentDoctorNode = parentNode?.chain?.find((node) => String(node.nodeType || '').toLowerCase() === 'doctor');
  const parentProviderNode = parentNode?.chain?.find((node) => String(node.nodeType || '').toLowerCase() === 'content_provider');
  const parentResourceNode = [...(parentNode?.chain || [])].reverse().find((node) => ['video','audio','photo','pdf','word','powerpoint','spreadsheet','document','summaries','mcq','books','slides','transcripts','links','general'].includes(String(node.nodeType || '').toLowerCase()));
  if (!mergedFacets.teachingMode && parentModeNode) mergedFacets.teachingMode = String(parentModeNode.nodeType).toLowerCase();
  if (!mergedFacets.instructorName && parentDoctorNode?.name) mergedFacets.instructorName = normalizeInstructorName(parentDoctorNode.name);
  if (!mergedFacets.contentProviderName && parentProviderNode?.name) mergedFacets.contentProviderName = String(parentProviderNode.name).replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '').trim();
  if (!mergedFacets.section && parentResourceNode?.name) {
    mergedFacets.section = parentResourceNode.name;
    mergedFacets.sectionNodeType = String(parentResourceNode.nodeType || mergedFacets.sectionNodeType).toLowerCase();
  }
  const hasStudyLevelContext = Boolean(mergedFacets.level || parentYearNode);
  const hasTermContext = Boolean(mergedFacets.term || parentTermNode);
  const hasSubjectContext = Boolean(mergedFacets.subject || parentHasSubject);
  const hasTeachingMode = Boolean(mergedFacets.teachingMode || parentNode?.chain?.some((node) => ['theory', 'practical'].includes(String(node.nodeType || '').toLowerCase())));
  const hasPresenter = Boolean(mergedFacets.instructorName || mergedFacets.contentProviderName || parentNode?.chain?.some((node) => ['doctor', 'instructor', 'teacher', 'content_provider'].includes(String(node.nodeType || '').toLowerCase())));
  const proposedSegments = subjectConflict || !hasStudyLevelContext || !hasTermContext || !hasSubjectContext || !hasTeachingMode || !hasPresenter
    ? []
    : buildProposedHierarchySegments(tree, closestParentId, mergedFacets, aiResult);
  const parentPathSegments = String(parentNode?.fullPath || '')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && !/^(undefined|null)$/i.test(part));
  const proposedPathDisplay = subjectConflict
    ? `تعارض في اسم المادة: ${explicitSubject.canonical} مقابل ${pathSubject.canonical} — يلزم اختيار المادة الصحيحة`
    : [...parentPathSegments, ...proposedSegments.map((segment) => String(segment?.name || '').trim())]
        .filter((part) => part && !/^(undefined|null)$/i.test(part))
        .join(' / ') || 'يلزم استكمال الوجهة';

  const reason = subjectConflict
    ? `تعارضت المادة المحددة صراحةً (${explicitSubject.canonical}) مع المادة المذكورة في المسار (${pathSubject.canonical}). أُوقف الإدراج والإنشاء التلقائيان حتى يختار المالك القسم الصحيح.`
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
      : aiResult?.reason ||
        (resolvedConfidence > 0
          ? `درجة الثقة (${Math.round(resolvedConfidence * 100)}%) أقل من الحد الآمن للإدراج التلقائي أو أن القسم الفرعي غير موجود.`
          : 'لم يتم العثور على قسم مطابق في الهيكل الأكاديمي الحالي.');

  return {
    status: 'needs_owner_approval',
    matchedFolderId: null,
    matchedPath: null,
    cleanTitle,
    confidence: resolvedConfidence,
    classificationSource,
    extractedMetadata: mergedFacets,
    closestParentId,
    proposedSegments,
    proposedPathDisplay,
    requiresManualRouting: subjectConflict,
    requiresManualInput: !hasStudyLevelContext || !hasTermContext || !hasSubjectContext || !hasTeachingMode || !hasPresenter || subjectConflict,
    reason,
  };
}

/**
 * Concurrently classify a batch of extracted descriptors while sharing batch-level
 * academic context (level, term, block, subject) across sibling items.
 * Preserves exact input order in the returned array.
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

  // Pass 1: Extract shared batch academic hints from captions/filenames across the burst
  const sharedContextParts = [];
  if (batchContext?.context_text) sharedContextParts.push(String(batchContext.context_text).trim());
  let inferredHintFolderId = batchContext?.hint_folder_id ? Number(batchContext.hint_folder_id) : null;

  for (const desc of descriptors) {
    const text = [desc?.originalFilename, desc?.caption, desc?.forwardChatTitle].filter(Boolean).join(' ');
    const f = extractBilingualAcademicFacets(text, desc?.detectedType);
    for (const val of [f.level, f.term, f.block, f.subject]) {
      if (val && !sharedContextParts.includes(val)) {
        sharedContextParts.push(val);
      }
    }
    if (!inferredHintFolderId) {
      const m = matchExistingHierarchyDeterministically(tree, text, f, null);
      if (m.matchedFolderId && m.confidence >= AUTO_INSERT_CONFIDENCE_THRESHOLD) {
        inferredHintFolderId = m.matchedFolderId;
      }
    }
  }

  const enrichedBatchContext = {
    ...(batchContext || {}),
    context_text: sharedContextParts.join(' | ').slice(0, 500),
    hint_folder_id: inferredHintFolderId,
  };

  // Pass 2: Classify items concurrently in bounded worker pool while preserving exact indices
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

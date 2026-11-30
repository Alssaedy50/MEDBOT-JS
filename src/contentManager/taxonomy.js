/**
 * Dedicated AI Content Management System — Bilingual Academic Taxonomy &
 * Deterministic Parent-Scoped Hierarchy Resolver.
 *
 * Pure JavaScript (zero `node:*` imports) for Cloudflare Worker & Node runtime parity.
 *
 * Hierarchy contract enforced:
 *   Year → Term → Optional Block → Subject → Theory/Practical → Doctor/Provider → Resource Category
 * Longitudinal subjects directly under Term (without a Block) are first-class.
 */

export const CATEGORY_NODE_TYPES = new Set([
  'video',
  'audio',
  'photo',
  'pdf',
  'word',
  'powerpoint',
  'spreadsheet',
  'document',
  'summaries',
  'mcq',
  'books',
  'slides',
  'transcripts',
  'links',
  'general',
]);

export function normalizeAcademicToken(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\p{Mn}\u0640]/gu, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[_\-./\\()[\]{}:;,،؟?!#@]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const BILINGUAL_ACADEMIC_LEXICON = {
  levels: [
    {
      canonical: 'السنة الأولى',
      nodeType: 'year',
      number: 1,
      terms: [
        'السنة الاولى', 'سنة اولى', 'المستوى الاول', 'مستوى اول', 'الفرقة الاولى',
        'فرقة اولى', 'اولى طب', 'سنة 1', 'السنة 1', 'مستوى 1', 'المستوى 1',
        'year 1', '1st year', 'first year', 'level 1', 'year one', 'grade 1', 'y1', 'l1',
      ],
    },
    {
      canonical: 'السنة الثانية',
      nodeType: 'year',
      number: 2,
      terms: [
        'السنة الثانية', 'سنة ثانية', 'سنة تانية', 'المستوى الثاني', 'مستوى ثاني', 'المستوى التاني',
        'الفرقة الثانية', 'فرقة ثانية', 'ثانية طب', 'تانية طب', 'سنة 2', 'السنة 2', 'مستوى 2', 'المستوى 2',
        'year 2', '2nd year', 'second year', 'level 2', 'year two', 'grade 2', 'y2', 'l2',
      ],
    },
    {
      canonical: 'السنة الثالثة',
      nodeType: 'year',
      number: 3,
      terms: [
        'السنة الثالثة', 'سنة ثالثة', 'سنة تالتة', 'المستوى الثالث', 'مستوى ثالث',
        'الفرقة الثالثة', 'فرقة ثالثة', 'ثالثة طب', 'سنة 3', 'السنة 3', 'مستوى 3', 'المستوى 3',
        'year 3', '3rd year', 'third year', 'level 3', 'year three', 'grade 3', 'y3', 'l3',
      ],
    },
    {
      canonical: 'السنة الرابعة',
      nodeType: 'year',
      number: 4,
      terms: [
        'السنة الرابعة', 'سنة رابعة', 'المستوى الرابع', 'مستوى رابع',
        'الفرقة الرابعة', 'فرقة رابعة', 'رابعة طب', 'سنة 4', 'السنة 4', 'مستوى 4', 'المستوى 4',
        'year 4', '4th year', 'fourth year', 'level 4', 'year four', 'grade 4', 'y4', 'l4',
      ],
    },
    {
      canonical: 'السنة الخامسة',
      nodeType: 'year',
      number: 5,
      terms: [
        'السنة الخامسة', 'سنة خامسة', 'المستوى الخامس', 'مستوى خامس',
        'الفرقة الخامسة', 'فرقة خامسة', 'خامسة طب', 'سنة 5', 'السنة 5', 'مستوى 5', 'المستوى 5',
        'year 5', '5th year', 'fifth year', 'level 5', 'year five', 'grade 5', 'y5', 'l5',
      ],
    },
    {
      canonical: 'السنة السادسة',
      nodeType: 'year',
      number: 6,
      terms: [
        'السنة السادسة', 'سنة سادسة', 'المستوى السادس', 'مستوى سادس',
        'الفرقة السادسة', 'فرقة سادسة', 'سادسة طب', 'سنة 6', 'السنة 6', 'مستوى 6', 'المستوى 6',
        'امتياز', 'year 6', '6th year', 'sixth year', 'level 6', 'year six', 'internship', 'y6', 'l6',
      ],
    },
    {
      canonical: 'السنة السابعة',
      nodeType: 'year',
      number: 7,
      terms: [
        'السنة السابعة', 'سنة سابعة', 'المستوى السابع', 'مستوى سابع',
        'سنة 7', 'السنة 7', 'مستوى 7', 'المستوى 7',
        'year 7', '7th year', 'seventh year', 'level 7', 'y7', 'l7',
      ],
    },
  ],
  terms: [
    {
      canonical: 'الفصل الأول',
      nodeType: 'term',
      number: 1,
      terms: [
        'الفصل الاول', 'فصل اول', 'الترم الاول', 'ترم اول', 'سمستر اول', 'سيميستر اول',
        'سيميستر 1', 'سمستر 1', 'فصل 1', 'ترم 1', 'الفصل 1', 'الترم 1',
        'semester 1', 'term 1', '1st semester', '1st term', 'first semester', 'first term',
        'semester one', 'term one', 'sem 1', 's1', 't1',
      ],
    },
    {
      canonical: 'الفصل الثاني',
      nodeType: 'term',
      number: 2,
      terms: [
        'الفصل الثاني', 'فصل ثاني', 'الترم الثاني', 'ترم ثاني', 'سمستر ثاني', 'سيميستر ثاني',
        'سيميستر 2', 'سمستر 2', 'فصل 2', 'ترم 2', 'الفصل 2', 'الترم 2',
        'semester 2', 'term 2', '2nd semester', '2nd term', 'second semester', 'second term',
        'semester two', 'term two', 'sem 2', 's2', 't2',
      ],
    },
  ],
  blocks: [
    { canonical: 'بلوك القلب والأوعية الدموية (CVS)', nodeType: 'block', terms: ['القلب والاوعية', 'القلب والاوعية الدموية', 'بلوك القلب', 'جهاز القلب', 'cardiovascular', 'cardiovascular system', 'cvs block', 'cvs', 'cardio', 'cardiology block', 'heart block'] },
    { canonical: 'بلوك الجهاز التنفسي (Respiratory)', nodeType: 'block', terms: ['الجهاز التنفسي', 'بلوك التنفسي', 'تنفسي', 'respiratory', 'respiratory system', 'respiratory block', 'resp', 'pulmonary', 'chest'] },
    { canonical: 'بلوك الجهاز الهضمي (GIT)', nodeType: 'block', terms: ['الجهاز الهضمي', 'بلوك الهضمي', 'هضمي', 'gastrointestinal', 'git block', 'git', 'gastro', 'digestive'] },
    { canonical: 'بلوك الجهاز العصبي (CNS)', nodeType: 'block', terms: ['الجهاز العصبي', 'بلوك العصبي', 'اعصاب', 'عصبي', 'cns block', 'cns', 'neuroscience', 'neurology', 'nervous system'] },
    { canonical: 'بلوك الكلى والمسالك (Renal)', nodeType: 'block', terms: ['الجهاز البولي', 'بلوك الكلى', 'كلى ومسالك', 'renal block', 'renal', 'urology', 'urinary', 'nephrology'] },
    { canonical: 'بلوك الغدد الصماء (Endocrine)', nodeType: 'block', terms: ['الغدد الصماء', 'بلوك الغدد', 'غدد', 'endocrine block', 'endocrine', 'endocrinology', 'metabolism'] },
    { canonical: 'بلوك الجهاز العضلي الهيكلي (MSK)', nodeType: 'block', terms: ['العضلي الهيكلي', 'بلوك العضلي', 'عظام وعضلات', 'musculoskeletal', 'msk block', 'msk', 'locomotor'] },
    { canonical: 'بلوك الدم والمناعة (Hematology)', nodeType: 'block', terms: ['بلوك الدم', 'الدم والمناعة', 'دم ومناعة', 'hematology block', 'hematology', 'heme', 'blood', 'immunology block'] },
    { canonical: 'بلوك التناسلية (Reproductive)', nodeType: 'block', terms: ['الجهاز التناسلي', 'بلوك التناسلي', 'تناسلي', 'reproductive block', 'reproductive', 'repro', 'genitourinary'] },
    { canonical: 'العلوم الأساسية (Foundation)', nodeType: 'block', terms: ['العلوم الاساسية', 'بلوك الاساسيات', 'فاونديشن', 'foundation block', 'foundation', 'basic sciences', 'introductory'] },
    { canonical: 'بلوك الرأس والعنق (Head & Neck)', nodeType: 'block', terms: ['الراس والعنق', 'بلوك الراس والعنق', 'head and neck', 'head & neck', 'h&n'] },
  ],
  subjects: [
    { canonical: 'التشريح (Anatomy)', nodeType: 'subject', terms: ['تشريح', 'التشريح', 'علم التشريح', 'anatomy', 'gross anatomy', 'neuroanatomy', 'anat'] },
    { canonical: 'علم وظائف الأعضاء (Physiology)', nodeType: 'subject', terms: ['فسيولوجي', 'الفسيولوجي', 'فسيولوجيا', 'وظائف الاعضاء', 'علم وظائف الاعضاء', 'physiology', 'physio'] },
    { canonical: 'علم الأمراض (Pathology)', nodeType: 'subject', terms: ['باثولوجي', 'الباثولوجي', 'علم الامراض', 'المرضيات', 'امراض', 'pathology', 'patho', 'histopathology'] },
    { canonical: 'علم الأدوية (Pharmacology)', nodeType: 'subject', terms: ['فارما', 'الفارما', 'فارماكولوجي', 'علم الادوية', 'ادوية', 'pharmacology', 'pharma', 'pharm'] },
    { canonical: 'الأحياء الدقيقة (Microbiology)', nodeType: 'subject', terms: ['ميكرو', 'الميكرو', 'ميكروبيولوجي', 'احياء دقيقة', 'الاحياء الدقيقة', 'بكتيريا', 'فيروسات', 'microbiology', 'micro', 'bacteriology', 'virology'] },
    { canonical: 'الطفيليات (Parasitology)', nodeType: 'subject', terms: ['بارا', 'البارا', 'طفيليات', 'الطفيليات', 'علم الطفيليات', 'parasitology', 'parasito', 'parasites'] },
    { canonical: 'الكيمياء الحيوية (Biochemistry)', nodeType: 'subject', terms: ['بايو', 'بيوكيمستري', 'كيمياء حيوية', 'الكيمياء الحيوية', 'biochemistry', 'biochem'] },
    { canonical: 'علم الأنسجة (Histology)', nodeType: 'subject', terms: ['هستولوجي', 'الهستولوجي', 'علم الانسجة', 'الانسجة', 'انسجة', 'histology', 'histo'] },
    { canonical: 'علم الأجنة (Embryology)', nodeType: 'subject', terms: ['امبريولوجي', 'الامبريولوجي', 'علم الاجنة', 'الاجنة', 'اجنة', 'embryology', 'embryo'] },
    { canonical: 'المناعة (Immunology)', nodeType: 'subject', terms: ['مناعة', 'علم المناعة', 'المناعة', 'immunology', 'immuno'] },
    { canonical: 'الوراثة الطبية (Genetics)', nodeType: 'subject', terms: ['وراثة', 'الوراثة', 'الوراثة الطبية', 'علم الوراثة', 'genetics', 'medical genetics'] },
    { canonical: 'الباطنة (Internal Medicine)', nodeType: 'subject', terms: ['باطنة', 'الباطنة', 'طب باطني', 'امراض باطنة', 'internal medicine', 'medicine', 'im'] },
    { canonical: 'الجراحة (Surgery)', nodeType: 'subject', terms: ['جراحة', 'الجراحة', 'جراحة عامة', 'surgery', 'general surgery', 'surg'] },
    { canonical: 'طب الأطفال (Pediatrics)', nodeType: 'subject', terms: ['اطفال', 'الاطفال', 'طب الاطفال', 'pediatrics', 'paediatrics', 'peds'] },
    { canonical: 'النساء والتوليد (OBGYN)', nodeType: 'subject', terms: ['نساء وتوليد', 'توليد', 'النساء والولادة', 'النساء والتوليد', 'نساء', 'obstetrics', 'gynecology', 'obgyn', 'obs'] },
    { canonical: 'طب المجتمع (Community Medicine)', nodeType: 'subject', terms: ['طب مجتمع', 'طب المجتمع', 'صحة عامة', 'وبائيات', 'احصاء حيوي', 'community medicine', 'public health', 'epidemiology', 'biostatistics'] },
    { canonical: 'الطب الشرعي والسموم (Forensic & Toxicology)', nodeType: 'subject', terms: ['طب شرعي', 'سموم', 'الطب الشرعي', 'الطب الشرعي والسموم', 'forensic', 'toxicology', 'forensic medicine'] },
    { canonical: 'الأشعة (Radiology)', nodeType: 'subject', terms: ['اشعة', 'الاشعة', 'تصوير طبي', 'radiology', 'imaging', 'xray'] },
    { canonical: 'العيون (Ophthalmology)', nodeType: 'subject', terms: ['عيون', 'طب العيون', 'العيون', 'ophthalmology', 'ophtha', 'eye'] },
    { canonical: 'الأنف والأذن والحنجرة (ENT)', nodeType: 'subject', terms: ['انف واذن', 'انف واذن وحنجرة', 'الأنف والأذن والحنجرة', 'ent', 'otolaryngology'] },
    { canonical: 'الجلدية (Dermatology)', nodeType: 'subject', terms: ['جلدية', 'الجلدية', 'امراض جلدية', 'dermatology', 'derma'] },
    { canonical: 'الطب النفسي (Psychiatry)', nodeType: 'subject', terms: ['نفسية', 'الطب النفسي', 'طب نفسي', 'psychiatry', 'psych'] },
    { canonical: 'العظام (Orthopedics)', nodeType: 'subject', terms: ['عظام', 'العظام', 'جراحة العظام', 'orthopedics', 'ortho'] },
  ],
  sections: [
    { canonical: 'محاضرات', nodeType: 'document', terms: ['محاضره', 'محاضرة', 'محاضرات', 'lecture', 'lectures', 'lec'] },
    { canonical: 'سلايدات وعروض تقديمية', nodeType: 'slides', terms: ['سلايدات', 'سلايد', 'بوربوينت', 'عروض', 'عروض تقديمية', 'slides', 'slide', 'ppt', 'pptx', 'presentation', 'powerpoint'] },
    { canonical: 'تفريغات نصية', nodeType: 'transcripts', terms: ['تفريغ', 'تفريغات', 'تفريغات نصية', 'تفريغ صوتي', 'transcript', 'transcripts', 'transcription'] },
    { canonical: 'روابط ومصادر إلكترونية', nodeType: 'links', terms: ['روابط', 'رابط', 'روابط ومصادر الكترونية', 'مصادر الكترونية', 'مواقع', 'links', 'link', 'url', 'website', 'websites'] },
    { canonical: 'كراسات ومذكرات العملي', nodeType: 'document', terms: ['معمل', 'مختبر', 'سيميوليشن', 'كراسة عملي', 'ملزمة عملي', 'laboratory manual', 'lab manual', 'osce', 'ospe'] },
    { canonical: 'ملخصات', nodeType: 'summaries', terms: ['ملخص', 'ملخصات', 'تحديد', 'تحديدات', 'مراجعة', 'شيت', 'شيتات', 'دفتر', 'summary', 'summaries', 'notes', 'review', 'handout', 'sheet'] },
    { canonical: 'بنوك أسئلة واختبارات', nodeType: 'mcq', terms: ['اسئلة', 'بنك اسئلة', 'بنوك اسئلة', 'بنوك اسئلة واختبارات', 'بنوك', 'امتحان', 'امتحانات', 'اختبار', 'اختبارات', 'تجميعات', 'كويز', 'mcq', 'mcqs', 'quiz', 'exam', 'exams', 'past papers', 'questions', 'qbank'] },
    { canonical: 'مراجع وكتب', nodeType: 'books', terms: ['كتاب', 'كتب', 'مرجع', 'مراجع', 'مراجع وكتب', 'مراجع عالمية', 'مراجع خارجية', 'اطلس', 'book', 'books', 'textbook', 'textbooks', 'reference', 'references', 'international references', 'handbook', 'atlas'] },
    { canonical: 'تسجيلات صوتية', nodeType: 'audio', terms: ['تسجيل', 'تسجيلات', 'تسجيلات صوتية', 'صوت', 'صوتيات', 'ريكورد', 'audio', 'recording', 'recordings', 'voice', 'podcast'] },
    { canonical: 'فيديوهات', nodeType: 'video', terms: ['فيديو', 'فيديوهات', 'فيديوهات تعليمية', 'شرح فيديو', 'مرئي', 'video', 'videos', 'watch', 'mp4'] },
    { canonical: 'صور وفلاشات', nodeType: 'photo', terms: ['صورة', 'صور', 'صور وفلاشات', 'انفوجرافيك', 'مخطط', 'image', 'images', 'photo', 'photos', 'diagram', 'figure', 'flashcards'] },
  ],
};

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizedTextContainsTerm(normText, normTerm) {
  if (!normText || !normTerm) return false;
  if (normTerm.length <= 3 || /^[a-z0-9\s]+$/.test(normTerm)) {
    return new RegExp(`(?:^|\\s)${escapeRegex(normTerm)}(?:\\s|$)`).test(normText);
  }
  // Also enforce boundary around short Arabic words (e.g., "عملي", "نظري", "امراض")
  if (normTerm.split(/\s+/).length === 1 && normTerm.length <= 5) {
    return new RegExp(`(?:^|\\s)${escapeRegex(normTerm)}(?:\\s|$)`).test(normText);
  }
  return normText.includes(normTerm);
}

export function canonicalizeFacetEntry(group, value) {
  const norm = normalizeAcademicToken(value);
  if (!norm) return null;
  const entries = BILINGUAL_ACADEMIC_LEXICON[group] || [];
  let best = null;
  let bestScore = 0;

  for (const entry of entries) {
    const candidates = [entry.canonical, ...(entry.terms || [])];
    for (const candidate of candidates) {
      const cn = normalizeAcademicToken(candidate);
      if (!cn) continue;
      if (norm === cn) {
        return entry;
      }
      if (normalizedTextContainsTerm(norm, cn)) {
        const score = cn.length + 100;
        if (score > bestScore) {
          bestScore = score;
          best = entry;
        }
      }
    }
  }
  return best;
}

export function normalizeInstructorName(value) {
  let clean = String(value || '')
    .replace(/[_]+/g, ' ')
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  for (let i = 0; i < 4; i++) {
    const next = clean
      .replace(/^(?:(?:الدكتور|الدكتورة|دكتور|دكتورة|doctor|dr\s*[./\\-]?|professor|prof\s*[./\\-]?)\s*|د\s*[./\\-]\s*|د\s+)/i, '')
      .trim();
    if (next === clean) break;
    clean = next;
  }
  clean = clean.replace(/\s+#[^\s]+.*$/, '').trim();
  if (!clean || /^(المادة|الماده|course|subject|غير\s*محدد)$/i.test(clean)) return null;
  return `د. ${clean}`.slice(0, 100);
}

export function stripInstructorTitle(value) {
  let clean = normalizeAcademicToken(value);
  for (let i = 0; i < 4; i++) {
    const next = clean
      .replace(/^(?:الدكتور|الدكتورة|دكتور|دكتوره|doctor|dr|professor|prof|د)\s+/i, '')
      .trim();
    if (next === clean) break;
    clean = next;
  }
  return clean;
}

export function normalizeContentProviderName(value) {
  const clean = String(value || '')
    .replace(/[_]+/g, ' ')
    .replace(/^#+/, '')
    .replace(/^مقدم\s*الشروحات\s*[-:：]?\s*/i, '')
    .replace(/^مقدم\s*الشرح\s*[-:：]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  if (!clean || /^(غير\s*محدد|none|null)$/i.test(clean)) return null;
  return clean;
}

/**
 * Normalize teachingMode ('theory' | 'practical' | null).
 * Uses strict Arabic/English token boundaries to avoid substring false positives
 * (e.g., "العملية" -> 'practical', "نظرية" -> 'theory').
 * Returns `null` when BOTH theory and practical appear ambiguously without an
 * explicit labeled override.
 */
export function normalizeTeachingMode(value) {
  const rawStr = String(value || '');
  if (!rawStr.trim()) return null;

  // Check explicit labelled line first (`القسم: النظري` / `المسار: عملي` / `mode: theory`)
  const explicit = rawStr.match(/(?:القسم|المسار|الفرع|نوع\s*القسم|teaching\s*mode|mode)\s*[:：-]\s*([^\r\n]+)/iu);
  if (explicit?.[1]) {
    const explicitNorm = normalizeAcademicToken(explicit[1]);
    const expPractical = /(?:^|\s)(?:ال)?(?:عملي|معمل|مختبر|سريري|لاب|practical|lab|laboratory|clinical|osce|ospe)(?=\s|$)/i.test(explicitNorm);
    const expTheory = /(?:^|\s)(?:ال)?(?:نظري|theory|theoretical)(?=\s|$)/i.test(explicitNorm);
    if (expPractical && !expTheory) return 'practical';
    if (expTheory && !expPractical) return 'theory';
  }

  const raw = normalizeAcademicToken(rawStr);
  if (!raw) return null;
  const hasPractical = /(?:^|\s)(?:ال)?(?:عملي|معمل|مختبر|سريري|لاب|practical|lab|laboratory|clinical|osce|ospe)(?=\s|$)/i.test(raw);
  const hasTheory = /(?:^|\s)(?:ال)?(?:نظري|theory|theoretical)(?=\s|$)/i.test(raw);
  if (hasPractical && hasTheory) return null; // Ambiguous!
  if (hasPractical) return 'practical';
  if (hasTheory) return 'theory';
  return null;
}

export function inferFolderSemanticRole(node, tree = null) {
  const explicitType = String(node?.nodeType || node?.node_type || 'general').toLowerCase();
  if (explicitType === 'instructor' || explicitType === 'teacher') return 'doctor';
  if (
    ['year', 'term', 'block', 'subject', 'theory', 'practical', 'doctor', 'content_provider'].includes(
      explicitType,
    )
  ) {
    return explicitType;
  }
  if (explicitType !== 'general' && CATEGORY_NODE_TYPES.has(explicitType)) {
    return 'category';
  }

  // Fallback for folders created manually with `node_type = 'general'`
  const rawName = String(node?.name || '').trim();
  const nameCorpus = [rawName, node?.keywords].filter(Boolean).join(' ');
  const normName = normalizeAcademicToken(nameCorpus);
  if (!normName) return 'general';

  if (canonicalizeFacetEntry('levels', nameCorpus)) return 'year';
  if (canonicalizeFacetEntry('terms', nameCorpus)) return 'term';
  if (/^(?:د\s*[./\\-]|د\s+|دكتور|دكتورة|dr\s*[./\\-]|dr\b|doctor\b|prof\b)/i.test(rawName)) {
    return 'doctor';
  }
  if (/^(?:مقدم\s*الشروحات|مقدم\s*الشرح|اللجنة\s*العلمية)/i.test(rawName)) {
    return 'content_provider';
  }
  // Check category before block/subject so folders like "فيديوهات CVS" or "مراجع عالمية"
  // classify as category unless they explicitly declare a block ("CVS BLOCK", "بلوك ...").
  if (
    canonicalizeFacetEntry('sections', nameCorpus) &&
    !/(?:^|\s)(?:بلوك|block)(?=\s|$)/i.test(normName)
  ) {
    return 'category';
  }
  const teachingMode = normalizeTeachingMode(rawName);
  if (teachingMode) return teachingMode;
  if (
    canonicalizeFacetEntry('blocks', nameCorpus) ||
    /(?:^|\s)(?:بلوك|block)(?=\s|$)/i.test(normName)
  ) {
    return 'block';
  }
  if (canonicalizeFacetEntry('subjects', nameCorpus)) return 'subject';

  // Positional inference from parent/children if tree context is available
  if (tree?.byId && node?.parentId) {
    const parent = tree.byId.get(Number(node.parentId));
    if (parent) {
      const parentRole = inferFolderSemanticRole(parent, null);
      if (parentRole === 'theory' || parentRole === 'practical') {
        const hasChildren = Array.isArray(node.childrenIds) && node.childrenIds.length > 0;
        if (hasChildren) return 'doctor';
      }
      if ((parentRole === 'doctor' || parentRole === 'content_provider') && (!node.childrenIds || node.childrenIds.length === 0)) {
        return 'category';
      }
    }
  }
  return 'general';
}

function extractNumbers(norm) {
  return [...String(norm || '').matchAll(/\b\d+\b/g)].map((m) => m[0]);
}

export function doesFolderMatchFacet(node, role, facetValue, { allowPartialDoctor = true } = {}) {
  if (!node || !facetValue) return 0; // 0 = no match, >0 = score, -1 = hard conflict
  const nodeName = String(node.name || '').trim();
  const nodeCorpus = [nodeName, node.keywords].filter(Boolean).join(' ');
  const normNodeName = normalizeAcademicToken(nodeName);
  const normNodeCorpus = normalizeAcademicToken(nodeCorpus);
  const normFacet = normalizeAcademicToken(facetValue);
  if (!normNodeCorpus || !normFacet) return 0;

  if (role === 'theory' || role === 'practical') {
    const nodeMode = inferFolderSemanticRole(node);
    const facetMode = String(facetValue).toLowerCase();
    if (nodeMode === facetMode) return 10;
    if (nodeMode === 'theory' || nodeMode === 'practical') return -1;
    return 0;
  }

  if (role === 'doctor') {
    const cleanNode = stripInstructorTitle(nodeName);
    const cleanFacet = stripInstructorTitle(facetValue);
    if (!cleanNode || !cleanFacet) return 0;
    if (cleanNode === cleanFacet) return 10;
    if (allowPartialDoctor) {
      const nw = cleanNode.split(/\s+/).filter(Boolean);
      const fw = cleanFacet.split(/\s+/).filter(Boolean);
      const shorter = fw.length <= nw.length ? fw : nw;
      const longer = fw.length <= nw.length ? nw : fw;
      if (shorter.length > 0 && shorter.every((w) => longer.includes(w))) {
        return 6;
      }
    }
    return -1;
  }

  if (role === 'content_provider') {
    const cleanNode = normalizeAcademicToken(normalizeContentProviderName(nodeName) || nodeName);
    const cleanFacet = normalizeAcademicToken(normalizeContentProviderName(facetValue) || facetValue);
    if (!cleanNode || !cleanFacet) return 0;
    if (cleanNode === cleanFacet) return 10;
    if (cleanNode.includes(cleanFacet) || cleanFacet.includes(cleanNode)) return 6;
    return -1;
  }

  const groupMap = {
    year: 'levels',
    term: 'terms',
    block: 'blocks',
    subject: 'subjects',
    category: 'sections',
    section: 'sections',
  };
  const lexGroup = groupMap[role];

  if (normNodeName === normFacet) return 10;

  // Number divergence check (e.g., Anatomy 1 vs Anatomy 2, Year 1 vs Year 2, Term 1 vs Term 2)
  const nodeEntry = lexGroup ? canonicalizeFacetEntry(lexGroup, nodeCorpus) : null;
  const facetEntry = lexGroup ? canonicalizeFacetEntry(lexGroup, facetValue) : null;

  if (nodeEntry && facetEntry) {
    if (nodeEntry.canonical === facetEntry.canonical) {
      // Check differentiating numeric suffixes on subjects/blocks (e.g. "Anatomy 1" vs "Anatomy 2")
      if (role === 'subject' || role === 'block') {
        const nNums = extractNumbers(normNodeName);
        const fNums = extractNumbers(normFacet);
        if (nNums.length && fNums.length && nNums.join(',') !== fNums.join(',')) {
          return -1;
        }
      }
      return normNodeName === normalizeAcademicToken(nodeEntry.canonical) ? 9 : 8;
    }
    return -1;
  }

  // Exact keyword overlap inside folder keywords field
  if (node.keywords) {
    const kwList = String(node.keywords)
      .split(/[,|،;]+/)
      .map((k) => normalizeAcademicToken(k))
      .filter(Boolean);
    if (kwList.includes(normFacet)) return 8;
    if (facetEntry && kwList.some((k) => canonicalizeFacetEntry(lexGroup, k)?.canonical === facetEntry.canonical)) {
      return 8;
    }
  }

  if (role === 'subject' || role === 'block' || role === 'category' || role === 'section') {
    const nNums = extractNumbers(normNodeName);
    const fNums = extractNumbers(normFacet);
    if (nNums.length && fNums.length && nNums.join(',') !== fNums.join(',')) {
      return -1;
    }
    // Check clean substring containment for non-lexicon custom subjects/categories (len >= 4)
    if (
      normFacet.length >= 4 &&
      normNodeName.length >= 4 &&
      !nodeEntry &&
      !facetEntry &&
      (normNodeName.includes(normFacet) || normFacet.includes(normNodeName))
    ) {
      return 6;
    }
  }

  return nodeEntry || facetEntry ? -1 : 0;
}

export function isMediaCompatibleWithFolder(detectedType, node) {
  if (!node) return true;
  const leafName = String(node.name || '');
  const leafType = String(node.nodeType || '').toLowerCase();
  const normalizedLeaf = normalizeAcademicToken(leafName);
  const leafWords = normalizedLeaf.split(/\s+/);
  const dtype = String(detectedType || '').toLowerCase();

  const isBookOrReferenceFolder =
    leafWords.some((w) => ['book', 'books', 'textbook', 'reference', 'references'].includes(w)) ||
    /كتاب|كتب|مراجع|مرجع/.test(normalizedLeaf) ||
    ['book', 'books', 'reference', 'references'].includes(leafType);
  const isVideoOnlyFolder =
    leafWords.some((w) => ['video', 'videos', 'recording', 'recordings'].includes(w)) ||
    /فيديو|فيديوهات|تسجيلات مرئية/.test(normalizedLeaf) ||
    ['video', 'videos'].includes(leafType);
  const isAudioOnlyFolder =
    leafWords.some((w) => ['audio', 'recordings', 'podcast'].includes(w)) ||
    /صوت|صوتيات|تسجيلات صوتية/.test(normalizedLeaf) ||
    ['audio', 'recordings'].includes(leafType);

  const isDocumentLike = ['pdf', 'word', 'doc', 'powerpoint', 'spreadsheet', 'text'].includes(dtype);

  if (dtype === 'video' && (isBookOrReferenceFolder || isAudioOnlyFolder)) return false;
  if (dtype === 'audio' && (isBookOrReferenceFolder || isVideoOnlyFolder)) return false;
  if (dtype === 'photo' && (isBookOrReferenceFolder || isAudioOnlyFolder || isVideoOnlyFolder)) return false;
  if (isDocumentLike && (isAudioOnlyFolder || isVideoOnlyFolder)) return false;
  return true;
}

export function isGlobalReferenceResource(text = '', facets = {}) {
  if (String(facets?.sectionNodeType || '').toLowerCase() === 'books') return true;
  const raw = String(text || '');
  return /(?:مرجع|مراجع|كتاب|أطلس|اطلس|robbins|robbin|essential\s+pathology|guyton|hall|gray'?s\s+anatomy|first\s+aid|pathoma|sketchy|netter|snell|katzung|lippincott|harrison|davidson|langman|junqueira|kumar|atlas|textbook|edition)/i.test(
    raw,
  );
}

/**
 * Extract structured academic facets deterministically from combined bilingual text.
 */
export function extractBilingualAcademicFacets(combinedText, detectedType = 'doc') {
  const norm = normalizeAcademicToken(combinedText);
  const findFacet = (entries, skipCanonicals = new Set()) => {
    let best = null;
    let bestLen = 0;
    for (const entry of entries) {
      if (skipCanonicals.has(entry.canonical)) continue;
      for (const term of entry.terms) {
        const nt = normalizeAcademicToken(term);
        if (!nt) continue;
        const matched = normalizedTextContainsTerm(norm, nt);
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
  const blockExplicit = Boolean(
    blockMatch &&
      /(?:^|\s)(?:بلوك|وحدة|موديول|block|module|unit|cvs|git|cns|msk)(?=\s|$)/i.test(norm),
  );
  const subjectMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.subjects);
  let sectionMatch = findFacet(BILINGUAL_ACADEMIC_LEXICON.sections);
  let sectionExplicit = Boolean(sectionMatch);

  if (!sectionMatch) {
    if (detectedType === 'audio') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'audio');
    } else if (detectedType === 'video') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'video');
    } else if (detectedType === 'photo') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'photo');
    } else if (detectedType === 'powerpoint') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'slides');
    } else if (detectedType === 'link') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'links');
    } else if (['pdf', 'word', 'doc'].includes(detectedType) && isGlobalReferenceResource(combinedText)) {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.nodeType === 'books');
      sectionExplicit = true;
    } else if (detectedType === 'pdf' || detectedType === 'word' || detectedType === 'doc') {
      sectionMatch = BILINGUAL_ACADEMIC_LEXICON.sections.find((s) => s.canonical === 'محاضرات');
    }
  }

  return {
    level: levelMatch?.canonical || null,
    term: termMatch?.canonical || null,
    block: blockMatch?.canonical || null,
    blockExplicit,
    subject: subjectMatch?.canonical || null,
    section: sectionMatch?.canonical || null,
    sectionExplicit,
    sectionNodeType: sectionMatch?.nodeType || (detectedType === 'pdf' || detectedType === 'word' ? 'document' : detectedType),
  };
}

function getChainRoles(node, tree) {
  const roles = {
    year: null,
    term: null,
    block: null,
    subject: null,
    mode: null,
    doctor: null,
    content_provider: null,
    category: null,
  };
  for (const seg of node.chain || []) {
    const role = inferFolderSemanticRole(seg, tree);
    if (role === 'year' && !roles.year) roles.year = seg;
    else if (role === 'term' && !roles.term) roles.term = seg;
    else if (role === 'block' && !roles.block) roles.block = seg;
    else if (role === 'subject' && !roles.subject) roles.subject = seg;
    else if ((role === 'theory' || role === 'practical') && !roles.mode) roles.mode = seg;
    else if (role === 'doctor' && !roles.doctor) roles.doctor = seg;
    else if (role === 'content_provider' && !roles.content_provider) roles.content_provider = seg;
    else if (role === 'category') roles.category = seg;
  }
  return roles;
}

function findMatchingChildren(tree, parentId, role, facetValue, filterFn = null) {
  const parent = Number(parentId) || 0;
  const children = tree.nodes.filter((n) => Number(n.parentId || 0) === parent);
  const scored = [];
  for (const child of children) {
    if (filterFn && !filterFn(child)) continue;
    const childRole = inferFolderSemanticRole(child, tree);
    // Do not match a term/year/subject if the child unambiguously belongs to another distinct tier
    if (
      role === 'year' &&
      childRole !== 'year' &&
      childRole !== 'general'
    ) {
      continue;
    }
    if (role === 'term' && childRole !== 'term' && childRole !== 'general') continue;
    if (role === 'block' && childRole !== 'block' && childRole !== 'general') continue;
    if (role === 'subject' && childRole !== 'subject' && childRole !== 'general') continue;
    if ((role === 'theory' || role === 'practical') && childRole !== role && childRole !== 'general') continue;
    if (role === 'doctor' && childRole !== 'doctor' && childRole !== 'general') continue;
    if (role === 'content_provider' && childRole !== 'content_provider' && childRole !== 'general') continue;
    if (role === 'category' && childRole !== 'category' && childRole !== 'general') continue;

    const score = doesFolderMatchFacet(child, role, facetValue);
    if (score > 0) {
      scored.push({ node: child, score });
    }
  }
  // Prefer exact normalized matches if both exact (score === 10) and partial exist
  const maxScore = scored.reduce((m, s) => Math.max(m, s.score), 0);
  if (maxScore >= 10) {
    return scored.filter((s) => s.score >= 9).map((s) => s.node);
  }
  return scored.map((s) => s.node);
}

/**
 * Build missing segments starting strictly below `closestParentId` without ever
 * duplicating ancestors OR existing direct children beneath `closestParentId`.
 */
export function buildMissingSegmentsFromParent(tree, closestParentId, facets = {}) {
  const parentNode = closestParentId
    ? tree?.nodes?.find((n) => Number(n.id) === Number(closestParentId)) || tree?.byId?.get(Number(closestParentId))
    : null;
  const chainRoles = parentNode ? getChainRoles(parentNode, tree) : {};

  const missing = [];
  const hasInChain = (roleKey, facetVal) => {
    const existing = chainRoles[roleKey];
    if (!existing) return false;
    if (!facetVal) return true;
    return doesFolderMatchFacet(existing, roleKey, facetVal) > 0;
  };

  if (facets.level && !hasInChain('year', facets.level)) {
    const canonLevel = canonicalizeFacetEntry('levels', facets.level)?.canonical || facets.level;
    missing.push({ name: canonLevel, nodeType: 'year' });
  }
  if (facets.term && !hasInChain('term', facets.term)) {
    const canonTerm = canonicalizeFacetEntry('terms', facets.term)?.canonical || facets.term;
    missing.push({ name: canonTerm, nodeType: 'term' });
  }
  if (facets.block && !hasInChain('block', facets.block)) {
    const canonBlock = canonicalizeFacetEntry('blocks', facets.block)?.canonical || facets.block;
    missing.push({ name: canonBlock, nodeType: 'block' });
  }
  if (facets.subject && !hasInChain('subject', facets.subject)) {
    const canonSubject = canonicalizeFacetEntry('subjects', facets.subject)?.canonical || facets.subject;
    missing.push({ name: canonSubject, nodeType: 'subject' });
  }
  const globalRefNoPresenter =
    isGlobalReferenceResource(facets.section || '', facets) &&
    !facets.teachingMode &&
    !facets.instructorName &&
    !facets.contentProviderName;

  if (!globalRefNoPresenter && facets.teachingMode && !chainRoles.mode) {
    missing.push({
      name: facets.teachingMode === 'practical' ? 'العملي' : 'النظري',
      nodeType: facets.teachingMode,
    });
  }
  if (!globalRefNoPresenter && facets.instructorName && !chainRoles.doctor) {
    missing.push({
      name: normalizeInstructorName(facets.instructorName) || facets.instructorName,
      nodeType: 'doctor',
    });
  }
  if (!globalRefNoPresenter && facets.contentProviderName && !chainRoles.content_provider) {
    const cp = normalizeContentProviderName(facets.contentProviderName) || facets.contentProviderName;
    missing.push({
      name: `مقدم الشروحات - ${cp}`,
      nodeType: 'content_provider',
    });
  }
  if (facets.section && !chainRoles.category) {
    const canonSec = canonicalizeFacetEntry('sections', facets.section);
    missing.push({
      name: canonSec?.canonical || facets.section,
      nodeType: String(canonSec?.nodeType || facets.sectionNodeType || 'document').toLowerCase(),
    });
  }

  return missing;
}

/**
 * Authoritative Parent-Scoped Hierarchy Resolution:
 *   1. Searches complete canonical leaf paths under strict non-contradiction
 *      and media safety rules (handles both English/Arabic/general-typed folders).
 *   2. Returns `ambiguous` if 2+ valid destinations match (never guesses!).
 *   3. Otherwise walks top-down parent-by-parent from root (`0`) to anchor
 *      `closestParentId` at the deepest valid existing node in DB and computes
 *      only genuinely missing descendant segments or missing required facets.
 */
export function resolveAcademicHierarchyFromTree(
  tree,
  facets = {},
  descriptor = {},
  { hintFolderId = null } = {},
) {
  const baseResult = {
    status: 'missing_nodes', // 'exact_match' | 'ambiguous' | 'missing_nodes' | 'missing_facets'
    matchedFolderId: null,
    matchedNode: null,
    closestParentId: 0,
    closestParentNode: null,
    missingSegments: [],
    missingFacets: [],
    ambiguousCandidates: [],
    ambiguousTier: null,
    confidence: 0,
    reason: null,
  };

  const detectedType = descriptor?.detectedType || 'doc';

  if (!tree?.nodes?.length) {
    const missingFacets = [];
    if (!facets.level) missingFacets.push('level');
    if (!facets.term) missingFacets.push('term');
    if (!facets.subject) missingFacets.push('subject');
    if (!facets.teachingMode) missingFacets.push('teachingMode');
    if (!facets.instructorName && !facets.contentProviderName) missingFacets.push('presenter');
    const missingSegments = missingFacets.length === 0 ? buildMissingSegmentsFromParent(tree, 0, facets) : [];
    return {
      ...baseResult,
      status: missingFacets.length ? 'missing_facets' : 'missing_nodes',
      missingFacets,
      missingSegments,
    };
  }

  // Step A: Scan ALL academic leaf/destination folders beneath a Subject.
  // Supports BOTH full 7-level paths AND real-world compact paths (e.g.
  // `Subject -> مراجع عالمية`, `Subject -> فيديوهات CVS`, `Subject -> د/ امين عقبة`,
  // `Subject -> قسم العملي Patho.CVS`) without breaking parent/mode/doctor isolation.
  const candidates = [];
  const docLikeTypes = new Set(['pdf', 'word', 'doc', 'powerpoint']);

  for (const node of tree.nodes) {
    if (!isMediaCompatibleWithFolder(detectedType, node)) continue;

    const roles = getChainRoles(node, tree);
    if (!roles.subject) continue;

    const lastSeg = node.chain[node.chain.length - 1];
    const lastRole = lastSeg ? inferFolderSemanticRole(lastSeg, tree) : 'general';
    const isLeafNode = Boolean(node.isLeaf);

    // Determine whether this node represents a genuine destination folder
    let depthKind = 0; // 4=full category, 3=compact category, 2=flat doctor/provider leaf, 1=flat mode leaf
    if (roles.category && lastSeg?.id === roles.category.id && (isLeafNode || !node.childrenIds?.length)) {
      depthKind = roles.mode && (roles.doctor || roles.content_provider) ? 4 : 3;
    } else if ((roles.doctor || roles.content_provider) && lastSeg?.id === (roles.doctor?.id || roles.content_provider?.id) && isLeafNode) {
      const compactPresenterWithoutMode =
        !roles.mode &&
        (!facets.sectionExplicit ||
          Boolean(facets.instructorName || facets.contentProviderName) ||
          ['document', 'slides', 'summaries', 'transcripts'].includes(String(facets.sectionNodeType || '').toLowerCase()));
      if (Number(node.fileCount || 0) > 0 || compactPresenterWithoutMode) {
        depthKind = 2;
      } else {
        continue;
      }
    } else if (roles.mode && lastSeg?.id === roles.mode.id && isLeafNode && !facets.instructorName && !facets.contentProviderName) {
      // Flat Subject -> Practical/Theory leaf (e.g. `قسم العملي Patho.CVS`) with no child doctor/category structure
      depthKind = 1;
    } else if (
      lastRole === 'general' &&
      isLeafNode &&
      (roles.doctor || roles.content_provider || Number(node.fileCount || 0) > 0)
    ) {
      depthKind = 3;
    } else {
      continue;
    }

    let score = depthKind * 4;
    let contradicted = false;

    const checkFacet = (role, facetVal, weight, requiredIfPresent = true) => {
      if (!facetVal) return true;
      const targetNode = roles[role];
      if (!targetNode) {
        if (requiredIfPresent) contradicted = true;
        return false;
      }
      const matchScore = doesFolderMatchFacet(targetNode, role, facetVal);
      if (matchScore <= 0) {
        contradicted = true;
        return false;
      }
      score += matchScore * weight;
      return true;
    };

    checkFacet('year', facets.level, 3, Boolean(roles.year));
    if (facets.level && !roles.year) contradicted = true;
    checkFacet('term', facets.term, 3, Boolean(roles.term));
    if (facets.term && !roles.term) contradicted = true;

    if (facets.block) {
      if (roles.block) {
        const blkScore = doesFolderMatchFacet(roles.block, 'block', facets.block);
        if (blkScore > 0) {
          score += blkScore * 2.5;
        } else if (facets.blockExplicit) {
          contradicted = true;
        }
      } else if (facets.blockExplicit) {
        contradicted = true;
      }
    }

    checkFacet('subject', facets.subject, 4);

    if (facets.teachingMode) {
      if (roles.mode) {
        const modeScore = doesFolderMatchFacet(roles.mode, facets.teachingMode, facets.teachingMode);
        if (modeScore <= 0) contradicted = true;
        else score += modeScore * 2.5;
      } else if (depthKind < 3 || !['books', 'photo'].includes(String(roles.category?.nodeType || '').toLowerCase())) {
        // If user explicitly requested النظري/العملي, only a category like `مراجع عالمية` (books) bypasses mode;
        // ordinary lectures must not silently drop into a Subject-level folder if Subject also has mode branches.
        const subjectNode = roles.subject;
        const subjectHasModeBranches = tree.nodes.some(
          (c) => Number(c.parentId) === Number(subjectNode.id) && ['theory', 'practical'].includes(inferFolderSemanticRole(c, tree)),
        );
        if (subjectHasModeBranches) contradicted = true;
      }
    }

    if (facets.instructorName) {
      if (roles.doctor) {
        const docScore = doesFolderMatchFacet(roles.doctor, 'doctor', facets.instructorName);
        if (docScore <= 0) contradicted = true;
        else score += docScore * 2.5;
      } else {
        contradicted = true;
      }
    }

    if (facets.contentProviderName) {
      if (roles.content_provider) {
        const cpScore = doesFolderMatchFacet(roles.content_provider, 'content_provider', facets.contentProviderName);
        if (cpScore <= 0) contradicted = true;
        else score += cpScore * 2.5;
      } else {
        contradicted = true;
      }
    }

    // Category check
    if (roles.category && facets.section) {
      const secScore = doesFolderMatchFacet(roles.category, 'section', facets.section);
      const storageNodeTypeMatches =
        !facets.sectionExplicit &&
        String(roles.category.nodeType || '').toLowerCase() === String(facets.sectionNodeType || '').toLowerCase();
      if (secScore <= 0 && !storageNodeTypeMatches) {
        // Check if incoming type is generic doc/pdf and target is explicit `books` when global ref wasn't flagged, vs clear mismatch
        if (facets.sectionExplicit) {
          contradicted = true;
        } else if (docLikeTypes.has(detectedType) && String(roles.category.nodeType || '').toLowerCase() === 'document') {
          score += 5;
        } else {
          contradicted = true;
        }
      } else {
        score += (secScore > 0 ? secScore : 6) * 2;
      }
    } else if (!roles.category && facets.sectionExplicit) {
      // User explicitly asked for e.g. `تسجيلات صوتية` or `مراجع وكتب` (`sectionExplicit`), whereas node is `doctor` or `practical` leaf
      const leafMode = lastRole;
      const explicitSecEntry = canonicalizeFacetEntry('sections', facets.section);
      const explicitSecType = String(explicitSecEntry?.nodeType || facets.sectionNodeType || '').toLowerCase();
      const isPracticalMemoInPracticalFolder = leafMode === 'practical' && explicitSecType === 'document';
      const isPresenterAcceptingStandardDocs =
        depthKind === 2 &&
        Boolean(
          facets.instructorName ||
            facets.contentProviderName ||
            ['document', 'slides', 'summaries', 'transcripts'].includes(explicitSecType),
        );
      if (!isPracticalMemoInPracticalFolder && !isPresenterAcceptingStandardDocs) {
        contradicted = true;
      }
    }

    if (contradicted) continue;

    // Require at least `subject` match (or batch hintFolderId matching this branch when metadata was sparse)
    const hintMatched = hintFolderId && (node.id === Number(hintFolderId) || node.chain.some((c) => c.id === Number(hintFolderId)));
    if (!facets.subject && !hintMatched) continue;
    if (!facets.level && !facets.subject && !hintMatched) continue;

    if (hintMatched) score += 8;

    candidates.push({ node, roles, score, depthKind });
  }

  if (candidates.length === 1) {
    const win = candidates[0];
    return {
      ...baseResult,
      status: 'exact_match',
      matchedFolderId: win.node.id,
      matchedNode: win.node,
      closestParentId: win.node.parentId || 0,
      closestParentNode: win.node.parentId ? tree.byId.get(win.node.parentId) || null : null,
      confidence: Math.min(0.98, Math.max(0.84, Number((win.score / 100).toFixed(2)) || 0.9)),
      reason: `تطابق مؤكد مع القسم الموجود (${win.node.fullPath})`,
    };
  }

  if (candidates.length > 1) {
    candidates.sort((a, b) => b.score - a.score);
    if (hintFolderId) {
      const hinted = candidates.filter((c) => c.node.id === Number(hintFolderId));
      if (hinted.length === 1 && hinted[0].score >= candidates[0].score) {
        return {
          ...baseResult,
          status: 'exact_match',
          matchedFolderId: hinted[0].node.id,
          matchedNode: hinted[0].node,
          closestParentId: hinted[0].node.parentId || 0,
          closestParentNode: hinted[0].node.parentId ? tree.byId.get(hinted[0].node.parentId) || null : null,
          confidence: 0.9,
          reason: `تطابق مؤكد مع القسم الموجود (${hinted[0].node.fullPath})`,
        };
      }
    }
    // If top candidate is an ancestor/branch of a single more-specific descendant with identical facets, prefer the deeper exact category
    if (
      candidates[0].depthKind > candidates[1].depthKind &&
      candidates[0].score - candidates[1].score >= 8
    ) {
      const win = candidates[0];
      return {
        ...baseResult,
        status: 'exact_match',
        matchedFolderId: win.node.id,
        matchedNode: win.node,
        closestParentId: win.node.parentId || 0,
        closestParentNode: win.node.parentId ? tree.byId.get(win.node.parentId) || null : null,
        confidence: Math.min(0.96, Math.max(0.84, Number((win.score / 100).toFixed(2)) || 0.88)),
        reason: `تطابق مؤكد مع القسم الموجود (${win.node.fullPath})`,
      };
    }
    return {
      ...baseResult,
      status: 'ambiguous',
      ambiguousTier: 'destination',
      ambiguousCandidates: candidates.slice(0, 6).map((c) => c.node),
      closestParentId: findCommonAncestorId(candidates.map((c) => c.node)),
      confidence: 0.55,
      reason: `يوجد أكثر من قسم مطابق (${candidates.slice(0, 3).map((c) => c.node.fullPath).join(' | ')})؛ يلزم اختيار الوجهة أو تحديد المعلومة الفارقة.`,
    };
  }

  // Step B: Top-Down Parent-Scoped Resolution to find deepest valid existing parent
  let currentParentId = 0;
  let currentParentNode = null;

  const missingFacets = [];
  const abortMissingFacet = (facetKey, msg) => {
    missingFacets.push(facetKey);
    return {
      ...baseResult,
      status: 'missing_facets',
      closestParentId: currentParentId,
      closestParentNode: currentParentNode,
      missingFacets,
      missingSegments: [],
      confidence: currentParentId > 0 ? 0.55 : 0.25,
      reason: msg,
    };
  };

  const abortAmbiguous = (tier, nodes, msg) => ({
    ...baseResult,
    status: 'ambiguous',
    ambiguousTier: tier,
    ambiguousCandidates: nodes.slice(0, 6),
    closestParentId: currentParentId,
    closestParentNode: currentParentNode,
    missingSegments: [],
    confidence: 0.5,
    reason: msg,
  });

  // 1. Year tier (under root 0), with unique-Subject anchoring fallback when Year is omitted
  let anchorSubjectFromUniqueTreeMatch = null;
  if (!facets.level) {
    if (facets.subject) {
      const allSubjectMatches = tree.nodes.filter((n) => {
        if (inferFolderSemanticRole(n, tree) !== 'subject') return false;
        if (doesFolderMatchFacet(n, 'subject', facets.subject) <= 0) return false;
        const r = getChainRoles(n, tree);
        if (facets.term && r.term && doesFolderMatchFacet(r.term, 'term', facets.term) <= 0) return false;
        if (facets.blockExplicit && facets.block) {
          if (!r.block || doesFolderMatchFacet(r.block, 'block', facets.block) <= 0) return false;
        }
        return true;
      });
      if (allSubjectMatches.length === 1) {
        anchorSubjectFromUniqueTreeMatch = allSubjectMatches[0];
      } else if (allSubjectMatches.length > 1) {
        return abortAmbiguous(
          'year',
          allSubjectMatches,
          `توجد المادة (${facets.subject}) في أكثر من مسار (${allSubjectMatches.slice(0, 3).map((n) => n.fullPath).join(' | ')})؛ حدد المستوى الدراسي أو الوجهة.`,
        );
      }
    }
    if (!anchorSubjectFromUniqueTreeMatch) {
      return abortMissingFacet(
        'level',
        'لم يتم تحديد المستوى الدراسي. أدخل اسم المستوى أولاً أو اختر مساراً موجوداً تحت مستوى صحيح.',
      );
    }
  }

  let currentYearParentNode = null;
  let subjectNode = null;
  if (anchorSubjectFromUniqueTreeMatch) {
    subjectNode = anchorSubjectFromUniqueTreeMatch;
    currentParentNode = subjectNode;
    currentParentId = subjectNode.id;
  } else {
    const matchedYears = findMatchingChildren(tree, 0, 'year', facets.level);
    if (matchedYears.length > 1) {
      return abortAmbiguous(
        'year',
        matchedYears,
        `تطابقت أكثر من عقدة للمستوى الدراسي (${matchedYears.map((n) => n.name).join(' ، ')})؛ يلزم التحديد.`,
      );
    }
    if (matchedYears.length === 0) {
      return {
        ...baseResult,
        status: 'missing_nodes',
        closestParentId: 0,
        missingSegments: buildMissingSegmentsFromParent(tree, 0, facets),
      };
    }
    currentYearParentNode = matchedYears[0];
    currentParentNode = currentYearParentNode;
    currentParentId = currentYearParentNode.id;

    // 2. Term tier (under resolved Year)
    let termNode = null;
    if (facets.term) {
      const matchedTerms = findMatchingChildren(tree, currentParentId, 'term', facets.term);
      if (matchedTerms.length > 1) {
        return abortAmbiguous(
          'term',
          matchedTerms,
          `تطابق أكثر من فصل دراسي تحت ${currentParentNode.name}؛ يلزم التحديد.`,
        );
      }
      if (matchedTerms.length === 0) {
        const isGlobalRefNoPresenter =
          isGlobalReferenceResource(facets.section || '', facets) &&
          !facets.teachingMode &&
          !facets.instructorName &&
          !facets.contentProviderName;
        const missingFacetsAfter = [];
        if (!facets.subject) missingFacetsAfter.push('subject');
        if (!isGlobalRefNoPresenter && !facets.teachingMode) missingFacetsAfter.push('teachingMode');
        if (!isGlobalRefNoPresenter && !facets.instructorName && !facets.contentProviderName) missingFacetsAfter.push('presenter');
        return {
          ...baseResult,
          status: missingFacetsAfter.length ? 'missing_facets' : 'missing_nodes',
          closestParentId: currentParentId,
          closestParentNode: currentParentNode,
          missingFacets: missingFacetsAfter,
          missingSegments: missingFacetsAfter.length ? [] : buildMissingSegmentsFromParent(tree, currentParentId, facets),
        };
      }
      termNode = matchedTerms[0];
    } else {
      // If term was omitted, check if `subject` exists uniquely under ONE term (and optional block) of this Year
      if (facets.subject) {
        const yearSubjHits = [];
        const yearChildren = tree.nodes.filter((n) => Number(n.parentId) === currentParentId);
        for (const tc of yearChildren) {
          if (inferFolderSemanticRole(tc, tree) !== 'term') continue;
          if (facets.block) {
            const blkHits = findMatchingChildren(tree, tc.id, 'block', facets.block);
            for (const b of blkHits) {
              for (const s of findMatchingChildren(tree, b.id, 'subject', facets.subject)) {
                yearSubjHits.push({ term: tc, parentForSubj: b, subject: s });
              }
            }
          } else {
            for (const s of findMatchingChildren(tree, tc.id, 'subject', facets.subject)) {
              yearSubjHits.push({ term: tc, parentForSubj: tc, subject: s });
            }
            const blocksUnderTerm = tree.nodes.filter(
              (n) => Number(n.parentId) === tc.id && inferFolderSemanticRole(n, tree) === 'block',
            );
            for (const b of blocksUnderTerm) {
              for (const s of findMatchingChildren(tree, b.id, 'subject', facets.subject)) {
                yearSubjHits.push({ term: tc, parentForSubj: b, subject: s });
              }
            }
          }
        }
        if (yearSubjHits.length === 1) {
          termNode = yearSubjHits[0].term;
        } else if (yearSubjHits.length > 1) {
          return abortAmbiguous(
            'term',
            yearSubjHits.map((h) => h.subject),
            `توجد المادة في أكثر من فصل/بلوك تحت ${currentParentNode.name} (${yearSubjHits.map((h) => h.subject.fullPath).join(' | ')})؛ يلزم تحديد الفصل أو الوجهة.`,
          );
        }
      }
      if (!termNode) {
        return abortMissingFacet(
          'term',
          'لم يتم تحديد الترم. اختر الفصل الأول أو الفصل الثاني قبل إنشاء المسار أو إدراج الملف.',
        );
      }
    }

    currentParentNode = termNode;
    currentParentId = termNode.id;

    // 3 & 4. Optional Block + Subject tier (under resolved Term)
    if (!facets.subject) {
      if (facets.block) {
        const matchedBlocks = findMatchingChildren(tree, currentParentId, 'block', facets.block);
        if (matchedBlocks.length === 1) {
          currentParentNode = matchedBlocks[0];
          currentParentId = currentParentNode.id;
        }
      }
      return abortMissingFacet(
        'subject',
        'لم يتمكن النموذج من تحديد المادة أو الوصول إلى مجلد مادة مؤكد. أدخل اسم المادة أولاً أو اختر وجهة موجودة؛ لن يتم إنشاء مسار تخميني.',
      );
    }

    const isGlobalRefNoPresenter =
      isGlobalReferenceResource(facets.section || '', facets) &&
      !facets.teachingMode &&
      !facets.instructorName &&
      !facets.contentProviderName;

    if (facets.block) {
      const matchedBlocks = findMatchingChildren(tree, currentParentId, 'block', facets.block);
      if (matchedBlocks.length > 1) {
        return abortAmbiguous('block', matchedBlocks, `تطابق أكثر من بلوك تحت ${currentParentNode.name}.`);
      }
      if (matchedBlocks.length === 0) {
        const directLongitudinal = !facets.blockExplicit
          ? findMatchingChildren(tree, currentParentId, 'subject', facets.subject)
          : [];
        if (directLongitudinal.length === 1) {
          subjectNode = directLongitudinal[0];
        } else {
          const missingFacetsAfter = [];
          if (!isGlobalRefNoPresenter && !facets.teachingMode) missingFacetsAfter.push('teachingMode');
          if (!isGlobalRefNoPresenter && !facets.instructorName && !facets.contentProviderName) missingFacetsAfter.push('presenter');
          return {
            ...baseResult,
            status: missingFacetsAfter.length ? 'missing_facets' : 'missing_nodes',
            closestParentId: currentParentId,
            closestParentNode: currentParentNode,
            missingFacets: missingFacetsAfter,
            missingSegments: missingFacetsAfter.length ? [] : buildMissingSegmentsFromParent(tree, currentParentId, facets),
          };
        }
      } else {
        currentParentNode = matchedBlocks[0];
        currentParentId = currentParentNode.id;
        const matchedSubjects = findMatchingChildren(tree, currentParentId, 'subject', facets.subject);
        if (matchedSubjects.length > 1) {
          return abortAmbiguous('subject', matchedSubjects, `تطابقت أكثر من مادة تحت ${currentParentNode.name}.`);
        }
        if (matchedSubjects.length === 0) {
          const missingFacetsAfter = [];
          if (!isGlobalRefNoPresenter && !facets.teachingMode) missingFacetsAfter.push('teachingMode');
          if (!isGlobalRefNoPresenter && !facets.instructorName && !facets.contentProviderName) missingFacetsAfter.push('presenter');
          return {
            ...baseResult,
            status: missingFacetsAfter.length ? 'missing_facets' : 'missing_nodes',
            closestParentId: currentParentId,
            closestParentNode: currentParentNode,
            missingFacets: missingFacetsAfter,
            missingSegments: missingFacetsAfter.length ? [] : buildMissingSegmentsFromParent(tree, currentParentId, facets),
          };
        }
        subjectNode = matchedSubjects[0];
      }
    } else {
      const directLongitudinal = findMatchingChildren(tree, currentParentId, 'subject', facets.subject);
      const blockChildren = tree.nodes.filter(
        (n) => Number(n.parentId) === currentParentId && inferFolderSemanticRole(n, tree) === 'block',
      );
      const inBlockSubjects = [];
      for (const blk of blockChildren) {
        for (const s of findMatchingChildren(tree, blk.id, 'subject', facets.subject)) {
          inBlockSubjects.push(s);
        }
      }
      const allSubjMatches = [...directLongitudinal, ...inBlockSubjects];
      if (allSubjMatches.length > 1) {
        return abortAmbiguous(
          'subject',
          allSubjMatches,
          `توجد المادة (${facets.subject}) في أكثر من موضع تحت ${currentParentNode.name} (${allSubjMatches.map((s) => s.fullPath).join(' | ')})؛ حدد البلوك أو الوجهة.`,
        );
      }
      if (allSubjMatches.length === 0) {
        const missingFacetsAfter = [];
        if (!isGlobalRefNoPresenter && !facets.teachingMode) missingFacetsAfter.push('teachingMode');
        if (!isGlobalRefNoPresenter && !facets.instructorName && !facets.contentProviderName) missingFacetsAfter.push('presenter');
        return {
          ...baseResult,
          status: missingFacetsAfter.length ? 'missing_facets' : 'missing_nodes',
          closestParentId: currentParentId,
          closestParentNode: currentParentNode,
          missingFacets: missingFacetsAfter,
          missingSegments: missingFacetsAfter.length ? [] : buildMissingSegmentsFromParent(tree, currentParentId, facets),
        };
      }
      subjectNode = allSubjMatches[0];
    }

    currentParentNode = subjectNode;
    currentParentId = subjectNode.id;
  }

  // 5. Teaching Mode tier (`theory` | `practical`) under Subject (or compact direct layout)
  const isGlobalRefNoPresenterAtSubject =
    isGlobalReferenceResource(facets.section || '', facets) &&
    !facets.teachingMode &&
    !facets.instructorName &&
    !facets.contentProviderName;

  if (isGlobalRefNoPresenterAtSubject) {
    if (facets.section) {
      const directBooks = findMatchingChildren(
        tree,
        currentParentId,
        'category',
        facets.section,
        (child) => isMediaCompatibleWithFolder(detectedType, child),
      );
      if (directBooks.length === 1) {
        const win = directBooks[0];
        return {
          ...baseResult,
          status: 'exact_match',
          matchedFolderId: win.id,
          matchedNode: win,
          closestParentId: currentParentId,
          closestParentNode: currentParentNode,
          confidence: 0.94,
          reason: `تطابق مؤكد مع القسم الموجود (${win.fullPath})`,
        };
      }
    }
    return {
      ...baseResult,
      status: 'missing_nodes',
      closestParentId: currentParentId,
      closestParentNode: currentParentNode,
      missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
    };
  }

  const subjectChildren = tree.nodes.filter((n) => Number(n.parentId) === currentParentId);
  const subjectHasTheoryBranch = subjectChildren.some((n) => inferFolderSemanticRole(n, tree) === 'theory');
  const compactDirectPresenterChildren =
    !subjectHasTheoryBranch &&
    !facets.teachingMode &&
    subjectChildren.some((n) => ['doctor', 'content_provider'].includes(inferFolderSemanticRole(n, tree)));

  if (!facets.teachingMode) {
    if (compactDirectPresenterChildren && (facets.instructorName || facets.contentProviderName)) {
      // Allow jumping directly to Tier 6 presenter resolution beneath compact Subject
    } else {
      return abortMissingFacet(
        'teachingMode',
        'لم يتم تحديد ما إذا كان المحتوى نظرياً أم عملياً. اختر أحد الفرعين قبل إنشاء المسار أو إدراج الملف.',
      );
    }
  } else {
    const matchedModes = findMatchingChildren(tree, currentParentId, facets.teachingMode, facets.teachingMode);
    if (matchedModes.length > 1) {
      return abortAmbiguous('mode', matchedModes, `تطابق أكثر من فرع (${facets.teachingMode}) تحت ${currentParentNode.name}.`);
    }
    if (matchedModes.length === 0) {
      const missingFacetsAfter = [];
      if (!facets.instructorName && !facets.contentProviderName) missingFacetsAfter.push('presenter');
      return {
        ...baseResult,
        status: missingFacetsAfter.length ? 'missing_facets' : 'missing_nodes',
        closestParentId: currentParentId,
        closestParentNode: currentParentNode,
        missingFacets: missingFacetsAfter,
        missingSegments: missingFacetsAfter.length ? [] : buildMissingSegmentsFromParent(tree, currentParentId, facets),
      };
    }
    currentParentNode = matchedModes[0];
    currentParentId = currentParentNode.id;
  }

  // 6. Presenter tier (`doctor` / `content_provider`) under Mode
  if (!facets.instructorName && !facets.contentProviderName) {
    return abortMissingFacet(
      'presenter',
      'لم يتم تحديد دكتور المادة أو مقدم الشروحات. أدخل الاسم أو اختر مصدراً واضحاً قبل إنشاء المسار أو إدراج الملف.',
    );
  }
  if (facets.contentProviderName) {
    const matchedProvidersUnderMode = findMatchingChildren(tree, currentParentId, 'content_provider', facets.contentProviderName);
    if (matchedProvidersUnderMode.length > 1) {
      return abortAmbiguous(
        'content_provider',
        matchedProvidersUnderMode,
        `تطابق اسم مقدم الشروحات مع أكثر من مجلد تحت ${currentParentNode.fullPath}.`,
      );
    }
    if (matchedProvidersUnderMode.length === 1) {
      currentParentNode = matchedProvidersUnderMode[0];
      currentParentId = currentParentNode.id;
    } else if (facets.instructorName) {
      const matchedDoctors = findMatchingChildren(tree, currentParentId, 'doctor', facets.instructorName);
      if (matchedDoctors.length > 1) {
        return abortAmbiguous(
          'doctor',
          matchedDoctors,
          `تطابق اسم الدكتور مع أكثر من مجلد تحت ${currentParentNode.fullPath} (${matchedDoctors.map((d) => d.name).join(' ، ')})؛ يلزم التحديد.`,
        );
      }
      if (matchedDoctors.length === 0) {
        return {
          ...baseResult,
          status: 'missing_nodes',
          closestParentId: currentParentId,
          closestParentNode: currentParentNode,
          missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
        };
      }
      currentParentNode = matchedDoctors[0];
      currentParentId = currentParentNode.id;
      const nestedProviders = findMatchingChildren(tree, currentParentId, 'content_provider', facets.contentProviderName);
      if (nestedProviders.length === 1) {
        currentParentNode = nestedProviders[0];
        currentParentId = currentParentNode.id;
      } else {
        return {
          ...baseResult,
          status: 'missing_nodes',
          closestParentId: currentParentId,
          closestParentNode: currentParentNode,
          missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
        };
      }
    } else {
      return {
        ...baseResult,
        status: 'missing_nodes',
        closestParentId: currentParentId,
        closestParentNode: currentParentNode,
        missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
      };
    }
  } else if (facets.instructorName) {
    const matchedDoctors = findMatchingChildren(tree, currentParentId, 'doctor', facets.instructorName);
    if (matchedDoctors.length > 1) {
      return abortAmbiguous(
        'doctor',
        matchedDoctors,
        `تطابق اسم الدكتور مع أكثر من مجلد تحت ${currentParentNode.fullPath} (${matchedDoctors.map((d) => d.name).join(' ، ')})؛ يلزم التحديد.`,
      );
    }
    if (matchedDoctors.length === 0) {
      return {
        ...baseResult,
        status: 'missing_nodes',
        closestParentId: currentParentId,
        closestParentNode: currentParentNode,
        missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
      };
    }
    currentParentNode = matchedDoctors[0];
    currentParentId = currentParentNode.id;
  }

  // 7. Resource Category tier under Presenter
  if (facets.section) {
    const matchedCategories = findMatchingChildren(
      tree,
      currentParentId,
      'category',
      facets.section,
      (child) => isMediaCompatibleWithFolder(detectedType, child),
    );
    if (matchedCategories.length > 1) {
      return abortAmbiguous(
        'category',
        matchedCategories,
        `تطابق أكثر من قسم محتوى (${matchedCategories.map((c) => c.name).join(' ، ')}) تحت ${currentParentNode.fullPath}.`,
      );
    }
    if (matchedCategories.length === 1) {
      const win = matchedCategories[0];
      return {
        ...baseResult,
        status: 'exact_match',
        matchedFolderId: win.id,
        matchedNode: win,
        closestParentId: currentParentId,
        closestParentNode: currentParentNode,
        confidence: 0.94,
        reason: `تطابق مؤكد مع القسم الموجود (${win.fullPath})`,
      };
    }
  }

  return {
    ...baseResult,
    status: 'missing_nodes',
    closestParentId: currentParentId,
    closestParentNode: currentParentNode,
    missingSegments: buildMissingSegmentsFromParent(tree, currentParentId, facets),
  };
}

function findCommonAncestorId(nodes = []) {
  if (!nodes.length) return 0;
  let commonChain = nodes[0].chain || [];
  for (let i = 1; i < nodes.length; i++) {
    const chain = nodes[i].chain || [];
    let j = 0;
    while (j < commonChain.length && j < chain.length && commonChain[j].id === chain[j].id) {
      j += 1;
    }
    commonChain = commonChain.slice(0, j);
  }
  return commonChain.length ? commonChain[commonChain.length - 1].id : 0;
}

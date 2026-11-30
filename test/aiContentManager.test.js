/* global Request, Response */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import worker from '../src/worker.js';
import { getD1SchemaSql } from '../src/db/d1/migrations.js';
import { all, get, run } from '../src/db/d1/core.js';
import { addFolder, getFiles } from '../src/db/d1/registry.js';
import { decodeArchiveMeta } from '../src/telegram/workerAdmin.js';
import { buildProposedHierarchySegments, extractTelegramResourceDescriptor } from '../src/contentManager/classifier.js';
import {
  ensureContentManagerSchema,
  executeOwnerApprovalDecision,
  ingestTelegramAcademicMessage,
  ingestTelegramBatch,
  ownerCreateAcademicHierarchyChain,
  ownerDeleteAcademicFolder,
  ownerRenameAcademicFolder,
  registerAuthorizedInputSource,
  retryFailedIngestionJobs,
  StructurePermissionError,
} from '../src/contentManager/index.js';

function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(getD1SchemaSql());

  function createPrepared(sql, boundParams = []) {
    return {
      bind(...params) {
        return createPrepared(sql, params.map((p) => (p === undefined ? null : p)));
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...boundParams);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        return { results: stmt.all(...boundParams) };
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundParams);
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const res = stmt.run(...boundParams);
        return {
          success: true,
          meta: {
            changes: Number(res.changes ?? 0),
            last_row_id: Number(res.lastInsertRowid ?? 0),
          },
          results: [],
        };
      },
    };
  }

  return {
    _sqlite: sqlite,
    prepare(sql) {
      return createPrepared(sql);
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 1 };
    },
    async batch(statements) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.run());
      }
      return out;
    },
  };
}

function createFakeBot({ fileContentsById = {} } = {}) {
  const calls = [];
  let nextMsgId = 500;
  let downloadCalls = 0;

  async function record(method, payload) {
    const message_id = ++nextMsgId;
    calls.push({ method, payload, message_id });
    return { message_id };
  }

  return {
    calls,
    getDownloadCalls: () => downloadCalls,
    sendMessage: (chatId, text, options = {}) =>
      record('sendMessage', { chat_id: chatId, text, ...options }),
    editMessageText: (text, options = {}) =>
      record('editMessageText', { text, ...options }),
    answerCallbackQuery: (id, options = {}) =>
      record('answerCallbackQuery', { callback_query_id: id, ...options }),
    sendDocument: (chatId, document, options = {}) =>
      record('sendDocument', { chat_id: chatId, document, ...options }),
    sendPhoto: (chatId, photo, options = {}) =>
      record('sendPhoto', { chat_id: chatId, photo, ...options }),
    sendVideo: (chatId, video, options = {}) =>
      record('sendVideo', { chat_id: chatId, video, ...options }),
    sendAudio: (chatId, audio, options = {}) =>
      record('sendAudio', { chat_id: chatId, audio, ...options }),
    getChat: async (chatId) => ({ id: chatId, title: 'Archive Channel', type: 'channel' }),
    downloadFileText: async (fileId) => {
      downloadCalls += 1;
      if (fileContentsById[fileId]) return fileContentsById[fileId];
      throw new Error('file_not_mocked');
    },
  };
}

test('Legacy hierarchy repair: owner approval adds the missing term, teaching branch, and mirrored doctor folder', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const year = await addFolder(db, 0, 'السنة الثانية', 'year');
  const term = await addFolder(db, year, 'الفصل الأول', 'term');
  const subject = await addFolder(db, term, 'التشريح (Anatomy)', 'subject');
  const theory = await addFolder(db, subject, 'النظري', 'theory');
  const doctor = await addFolder(db, theory, 'د. عارف عبد المغني', 'doctor');

  await ownerCreateAcademicHierarchyChain(db, env, {
    ownerId: 1001,
    actorRole: 'owner',
    parentFolderId: doctor,
    segments: [{ name: 'فيديوهات', nodeType: 'video' }],
  });

  const terms = await all(db, 'SELECT name FROM folders WHERE parent_id = ? AND node_type = ?', [year, 'term']);
  assert.equal(terms.length, 2);
  const modes = await all(db, 'SELECT id, node_type FROM folders WHERE parent_id = ?', [subject]);
  assert.deepEqual(modes.map((row) => row[1]).sort(), ['practical', 'theory']);
  const practical = modes.find((row) => row[1] === 'practical');
  const practicalDoctor = await get(db, 'SELECT id FROM folders WHERE parent_id = ? AND node_type = ? AND name = ?', [Number(practical[0]), 'doctor', 'د. عارف عبد المغني']);
  assert.ok(practicalDoctor, 'The existing teacher is mirrored under the practical branch');
});

test('Academic taxonomy: AI suggestions cannot bypass the canonical subject → teaching mode → presenter → resource path', () => {
  const subject = {
    id: 10,
    name: 'التشريح (Anatomy)',
    nodeType: 'subject',
    chain: [
      { id: 1, name: 'السنة الثانية', nodeType: 'year' },
      { id: 2, name: 'الفصل الثاني', nodeType: 'term' },
      { id: 3, name: 'CVS BLOCK', nodeType: 'block' },
      { id: 10, name: 'التشريح (Anatomy)', nodeType: 'subject' },
    ],
  };
  const tree = { byId: new Map([[10, subject]]), nodes: [subject] };
  const segments = buildProposedHierarchySegments(
    tree,
    10,
    {
      teachingMode: 'theory',
      instructorName: 'د. عارف عبد المغني',
      section: 'فيديوهات',
      sectionNodeType: 'video',
    },
    { proposedSegments: [{ name: 'فيديوهات', nodeType: 'video' }] },
  );
  assert.deepEqual(segments, [
    { name: 'النظري', nodeType: 'theory' },
    { name: 'د. عارف عبد المغني', nodeType: 'doctor' },
    { name: 'فيديوهات', nodeType: 'video' },
  ]);
});

test('Academic taxonomy: other explanation providers get a separate presenter folder', () => {
  const subject = {
    id: 20,
    name: 'علم الأنسجة (Histology)',
    nodeType: 'subject',
    chain: [{ id: 20, name: 'علم الأنسجة (Histology)', nodeType: 'subject' }],
  };
  const tree = { byId: new Map([[20, subject]]), nodes: [subject] };
  const segments = buildProposedHierarchySegments(tree, 20, {
    teachingMode: 'practical',
    contentProviderName: 'اللجنة العلمية دفعة 15',
    section: 'تفريغات نصية',
    sectionNodeType: 'transcripts',
  });
  assert.deepEqual(segments, [
    { name: 'العملي', nodeType: 'practical' },
    { name: 'مقدم الشروحات - اللجنة العلمية دفعة 15', nodeType: 'content_provider' },
    { name: 'تفريغات نصية', nodeType: 'transcripts' },
  ]);
});

test('Telegram animation media is recognized as a video resource', () => {
  const descriptor = extractTelegramResourceDescriptor({
    message_id: 901,
    animation: {
      file_id: 'animation_file_id',
      file_unique_id: 'animation_unique_id',
      file_name: 'lecture_animation.mp4',
      mime_type: 'video/mp4',
      file_size: 1024,
    },
    chat: { id: -100123, type: 'channel' },
    caption: 'النظري دكتور المادة: د. عارف عبد المغني',
  });
  assert.equal(descriptor.detectedType, 'video');
  assert.equal(descriptor.telegramStorageType, 'video');
  assert.equal(descriptor.fileId, 'animation_file_id');
});

test('1. Strict Academic Structure Permissions: blocks AI and non-owners at the DB/service level while allowing the Platform Owner', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };

  // 1. AI attempt to mutate academic structure MUST throw StructurePermissionError
  await assert.rejects(
    () =>
      ownerCreateAcademicHierarchyChain(db, env, {
        ownerId: 1001,
        actorRole: 'ai',
        parentFolderId: 0,
        segments: [{ name: 'قسم أنشأه الذكاء الاصطناعي', nodeType: 'subject' }],
      }),
    (err) =>
      err instanceof StructurePermissionError &&
      err.code === 'AI_STRUCTURE_MUTATION_FORBIDDEN',
  );

  // 2. Non-owner user attempt to create structure MUST throw StructurePermissionError
  await assert.rejects(
    () =>
      ownerCreateAcademicHierarchyChain(db, env, {
        ownerId: 9999,
        actorRole: 'admin',
        parentFolderId: 0,
        segments: [{ name: 'قسم غير مصرح', nodeType: 'subject' }],
      }),
    (err) =>
      err instanceof StructurePermissionError &&
      err.code === 'OWNER_AUTHORIZATION_REQUIRED',
  );

  // 3. Non-owner attempt to rename or delete folder MUST throw
  await assert.rejects(
    () =>
      ownerRenameAcademicFolder(db, env, {
        ownerId: 9999,
        folderId: 1,
        newName: 'اسم مخترق',
      }),
    StructurePermissionError,
  );
  await assert.rejects(
    () =>
      ownerDeleteAcademicFolder(db, env, {
        ownerId: 'ai',
        actorRole: 'ai',
        folderId: 1,
      }),
    StructurePermissionError,
  );

  // Verify zero folders were created by unauthorized attempts and audit_log recorded the blocks
  const foldersCount = await get(db, 'SELECT COUNT(*) FROM folders');
  assert.equal(Number(foldersCount[0]), 0);

  const securityLogs = await all(
    db,
    "SELECT action FROM audit_log WHERE action LIKE 'security.%'",
  );
  assert.ok(securityLogs.length >= 3);

  // 4. Platform Owner (1001) CAN create academic structure
  const created = await ownerCreateAcademicHierarchyChain(db, env, {
    ownerId: 1001,
    actorRole: 'owner',
    parentFolderId: 0,
    segments: [
      { name: 'السنة الثانية', nodeType: 'year' },
      { name: 'الفصل الأول', nodeType: 'term' },
      { name: 'بلوك القلب والأوعية الدموية (CVS)', nodeType: 'block' },
      { name: 'علم الأمراض (Pathology)', nodeType: 'subject' },
      { name: 'النظري', nodeType: 'theory' },
      { name: 'د. محمود الصالحي', nodeType: 'doctor' },
      { name: 'محاضرات', nodeType: 'document' },
    ],
  });
  assert.ok(created.leafFolderId > 0);
  assert.equal(created.createdFolders.length, 10, 'A study level provisions both terms, and a subject provisions both teaching branches and teacher folders');
  const teachingBranches = await all(db, 'SELECT name, node_type FROM folders WHERE parent_id = (SELECT id FROM folders WHERE node_type = ? LIMIT 1) ORDER BY name', ['subject']);
  assert.deepEqual(teachingBranches.map((row) => row[1]).sort(), ['practical', 'theory']);
  const academicTerms = await all(db, 'SELECT name, node_type FROM folders WHERE parent_id = (SELECT id FROM folders WHERE node_type = ? LIMIT 1) ORDER BY name', ['year']);
  assert.deepEqual(academicTerms.map((row) => row[0]).sort(), ['الفصل الأول', 'الفصل الثاني']);
});

test('2. Bilingual AI Classification, Auto-Insertion, Batch Sequential Ordering & Compact Hidden-Detail Archive Sync', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = {
    DB: db,
    ADMIN_ID: '1001',
    PLATFORM_OWNER_ID: '1001',
    MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
  };

  // Seed authoritative academic hierarchy
  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const t1 = await addFolder(db, y2, 'الفصل الأول', 'term');
  await addFolder(db, y2, 'الفصل الثاني', 'term');
  const cvs = await addFolder(db, t1, 'بلوك القلب والأوعية الدموية (CVS)', 'block');
  const patho = await addFolder(db, cvs, 'علم الأمراض (Pathology)', 'subject');
  const pathoTheory = await addFolder(db, patho, 'النظري', 'theory');
  const pathoPractical = await addFolder(db, patho, 'العملي', 'practical');
  const pathoDoctor = await addFolder(db, pathoTheory, 'د. محمود الصالحي', 'doctor');
  await addFolder(db, pathoPractical, 'د. محمود الصالحي', 'doctor');
  const pathoLectures = await addFolder(db, pathoDoctor, 'محاضرات', 'document');
  const pathoMcq = await addFolder(db, pathoDoctor, 'بنوك أسئلة واختبارات', 'mcq');
  const anat = await addFolder(db, cvs, 'التشريح (Anatomy)', 'subject');
  const anatTheory = await addFolder(db, anat, 'النظري', 'theory');
  const anatPractical = await addFolder(db, anat, 'العملي', 'practical');
  const anatDoctor = await addFolder(db, anatTheory, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, anatPractical, 'د. عارف عبد المغني', 'doctor');
  const anatAudio = await addFolder(db, anatDoctor, 'تسجيلات صوتية', 'audio');

  const bot = createFakeBot({
    fileContentsById: {
      file_ambiguous_scan: 'Second Year Semester 1 Cardiovascular Block Pathology theory Lecturer: د. محمود الصالحي Lecture 4 Myocardial Infarction',
    },
  });

  // Send a batch of 5 diverse items (English PDF, Arabic PPTX, Audio, MCQ Word doc, and an ambiguous scan requiring content inspection)
  const batchMessages = [
    {
      message_id: 101,
      chat: { id: -100111222333, title: 'قناة إدخال الدفعات', type: 'channel' },
      document: {
        file_id: 'file_patho_lec1_pdf',
        file_unique_id: 'uid_patho_lec1',
        file_name: 'CVS_Pathology_Lecture_1_Atherosclerosis.pdf',
        mime_type: 'application/pdf',
        file_size: 102400,
      },
      caption: 'Year 2 Semester 1 Cardiovascular Pathology النظري دكتور المادة: د. محمود الصالحي Lecture 1',
    },
    {
      message_id: 102,
      chat: { id: -100111222333, title: 'قناة إدخال الدفعات', type: 'channel' },
      document: {
        file_id: 'file_patho_lec2_pptx',
        file_unique_id: 'uid_patho_lec2',
        file_name: 'محاضرة_2_باثولوجي_بلوك_القلب_سنة_ثانية.pptx',
        mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        file_size: 204800,
      },
      caption: 'السنة الثانية الفصل الأول بلوك القلب باثولوجي النظري دكتور المادة: د. محمود الصالحي محاضرات',
    },
    {
      message_id: 103,
      chat: { id: -100111222333, title: 'قناة إدخال الدفعات', type: 'channel' },
      audio: {
        file_id: 'file_anat_audio1',
        file_unique_id: 'uid_anat_audio1',
        file_name: 'Heart_Anatomy_Recording_1.mp3',
        mime_type: 'audio/mpeg',
        file_size: 512000,
      },
      caption: 'تسجيل تشريح القلب السنة الثانية الفصل الأول بلوك القلب النظري دكتور المادة: د. عارف عبد المغني',
    },
    {
      message_id: 104,
      chat: { id: -100111222333, title: 'قناة إدخال الدفعات', type: 'channel' },
      document: {
        file_id: 'file_patho_mcq_docx',
        file_unique_id: 'uid_patho_mcq1',
        file_name: 'CVS_Pathology_MCQ_Bank_Final.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        file_size: 84000,
      },
      caption: 'بنك أسئلة باثولوجي بلوك القلب السنة الثانية الفصل الأول النظري دكتور المادة: د. محمود الصالحي',
    },
    {
      message_id: 105,
      chat: { id: -100111222333, title: 'قناة إدخال الدفعات', type: 'channel' },
      document: {
        file_id: 'file_ambiguous_scan',
        file_unique_id: 'uid_ambiguous_scan',
        file_name: 'scan_0004.pdf',
        mime_type: 'application/pdf',
        file_size: 64000,
      },
      caption: '',
    },
  ];

  // Clear batch hint before testing the ambiguous scan alone, or run the first 4 as a batch
  const batchResults = await ingestTelegramBatch({
    db,
    bot,
    env,
    messages: batchMessages.slice(0, 4),
  });

  assert.equal(batchResults.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(batchResults[i].ok, true);
    assert.equal(batchResults[i].status, 'inserted');
    assert.equal(batchResults[i].sequenceNo, i + 1, 'Batch items must preserve sequential order');
  }

  assert.equal(batchResults[0].folderId, pathoLectures);
  assert.equal(batchResults[1].folderId, pathoLectures);
  assert.equal(batchResults[2].folderId, anatAudio);
  assert.equal(batchResults[3].folderId, pathoMcq);

  // Verify the first 4 files did NOT trigger document content download (metadata was sufficient)
  assert.equal(bot.getDownloadCalls(), 0);

  // Now test Step 6: Selective Document Content Reading when filename/caption are insufficient
  const differentChatAmbiguousMsg = {
    ...batchMessages[4],
    chat: { id: -100777888999, title: 'General Scans', type: 'channel' },
  };
  const scanRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: differentChatAmbiguousMsg,
  });
  assert.equal(bot.getDownloadCalls(), 1, 'Must inspect document text when filename/caption are ambiguous');
  assert.equal(scanRes.status, 'inserted');
  assert.equal(scanRes.folderId, pathoLectures);

  // Verify Compact Hidden-Detail Archive Channel posts:
  // 1. Sent to Archive Channel (-100888999000)
  // 2. First line is ONLY the file icon + clean title (no long visible notes)
  // 3. All academic details + MEDBOT_META are hidden inside `<blockquote expandable>...</blockquote>`
  const archiveCalls = bot.calls.filter(
    (c) => String(c.payload.chat_id) === '-100888999000',
  );
  assert.equal(archiveCalls.length, 5, 'Each of the 5 inserted items is archived exactly once');

  const firstArchiveCaption = archiveCalls[0].payload.caption;
  const captionLines = firstArchiveCaption.split('\n');
  assert.match(captionLines[0], /^📄 <b>.+<\/b>/, 'Top visible line must only show the clean title');
  assert.match(firstArchiveCaption, /<blockquote expandable>[\s\S]+<\/blockquote>/, 'Details must be hidden inside expandable blockquote');
  const decoded = decodeArchiveMeta(firstArchiveCaption);
  assert.ok(decoded, 'Archive post must carry recoverable MEDBOT_META');
  assert.equal(decoded.c[0][0], 'السنة الثانية');
  assert.equal(decoded.c[3][0], 'علم الأمراض (Pathology)');
  assert.equal(decoded.c[4][0], 'النظري');
  assert.equal(decoded.c[5][0], 'د. محمود الصالحي');
  assert.equal(decoded.c[6][0], 'محاضرات');
});

test('3. Duplicate Prevention & Self-Archive Loop Protection', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = {
    DB: db,
    ADMIN_ID: '1001',
    PLATFORM_OWNER_ID: '1001',
    MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
  };

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const sem1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  await addFolder(db, y1, 'الفصل الثاني', 'term');
  const anat = await addFolder(db, sem1, 'التشريح (Anatomy)', 'subject');
  const anatTheory = await addFolder(db, anat, 'النظري', 'theory');
  const anatPractical = await addFolder(db, anat, 'العملي', 'practical');
  const anatDoctor = await addFolder(db, anatTheory, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, anatPractical, 'د. عارف عبد المغني', 'doctor');
  const lectures = await addFolder(db, anatDoctor, 'محاضرات', 'document');

  const bot = createFakeBot();

  const msg = {
    message_id: 201,
    chat: { id: -100111222333, title: 'Input Channel', type: 'channel' },
    document: {
      file_id: 'file_anat_1',
      file_unique_id: 'unique_anat_1',
      file_name: 'Year_1_Anatomy_Lecture_1.pdf',
      mime_type: 'application/pdf',
      file_size: 50000,
    },
    caption: 'السنة الأولى الفصل الأول التشريح النظري دكتور المادة: د. عارف عبد المغني محاضرات',
  };

  // First ingestion -> inserted & archived
  const res1 = await ingestTelegramAcademicMessage({ db, bot, env, message: msg });
  assert.equal(res1.status, 'inserted');
  assert.equal(res1.folderId, lectures);

  const archiveCountAfterFirst = bot.calls.filter(
    (c) => String(c.payload.chat_id) === '-100888999000',
  ).length;
  assert.equal(archiveCountAfterFirst, 1);

  // Second ingestion of the same file -> detected as duplicate, NOT re-inserted or re-archived
  const res2 = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: { ...msg, message_id: 202 },
  });
  assert.equal(res2.status, 'duplicate');
  assert.equal(res2.duplicateOfContentId, res1.contentId);

  const filesInFolder = await getFiles(db, lectures);
  assert.equal(filesInFolder.length, 1, 'Duplicate file must not be inserted twice');

  const archiveCountAfterSecond = bot.calls.filter(
    (c) => String(c.payload.chat_id) === '-100888999000',
  ).length;
  assert.equal(archiveCountAfterSecond, 1, 'Duplicate file must not be sent to Archive Channel twice');

  // Self-Archive Loop Protection: message coming from the Archive Channel itself is strictly ignored
  const archiveSelfPost = {
    message_id: 301,
    chat: { id: -100888999000, title: 'Archive Channel', type: 'channel' },
    document: {
      file_id: 'file_from_archive',
      file_unique_id: 'unique_from_archive',
      file_name: 'Year_1_Anatomy_Lecture_2.pdf',
      mime_type: 'application/pdf',
    },
    caption: '📄 <b>محاضرة 2</b>\n<blockquote expandable>🔖 <code>MEDBOT_META:eyJjIjpbXX0</code></blockquote>',
  };
  const selfRes = await ingestTelegramAcademicMessage({ db, bot, env, message: archiveSelfPost });
  assert.equal(selfRes.status, 'ignored_archive_self');
});

test('4. Owner Approval Workflow: pauses when destination is missing, notifies Owner, and executes batch approval only on Owner authorization', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = {
    DB: db,
    ADMIN_ID: '1001',
    PLATFORM_OWNER_ID: '1001',
    MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
  };
  const bot = createFakeBot();

  // Database has NO folders yet -> AI cannot create folders independently; must pause and send Owner approval request
  const batchOfNewSubject = [
    {
      message_id: 401,
      chat: { id: -100444555666, title: 'Input Channel', type: 'channel' },
      document: {
        file_id: 'file_pharma_1',
        file_unique_id: 'uid_pharma_1',
        file_name: 'Year_3_Pharmacology_Lecture_1_Autonomic.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثالثة الفصل الأول علم الأدوية النظري دكتور المادة: د. أحمد الحكيمي محاضرات 1',
    },
    {
      message_id: 402,
      chat: { id: -100444555666, title: 'Input Channel', type: 'channel' },
      document: {
        file_id: 'file_pharma_2',
        file_unique_id: 'uid_pharma_2',
        file_name: 'Year_3_Pharmacology_Lecture_2_Cholinergic.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثالثة الفصل الأول علم الأدوية النظري دكتور المادة: د. أحمد الحكيمي محاضرات 2',
    },
  ];

  const results = await ingestTelegramBatch({ db, bot, env, messages: batchOfNewSubject });
  assert.equal(results[0].status, 'pending_approval');
  assert.equal(results[1].status, 'pending_approval');

  // Verify NO folders and NO content were created without Owner approval
  const foldersBefore = await get(db, 'SELECT COUNT(*) FROM folders');
  const contentBefore = await get(db, 'SELECT COUNT(*) FROM content');
  assert.equal(Number(foldersBefore[0]), 0);
  assert.equal(Number(contentBefore[0]), 0);

  // Verify Owner (1001) received immediate Telegram notification with approval buttons
  const ownerAlerts = bot.calls.filter(
    (c) => c.method === 'sendMessage' && Number(c.payload.chat_id) === 1001,
  );
  const approvalCards = ownerAlerts.filter((c) => /طلب موافقة المالك/.test(c.payload.text));
  const fullCaptionMessages = ownerAlerts.filter((c) => /<pre>/.test(c.payload.text));
  assert.equal(approvalCards.length, 2);
  assert.ok(fullCaptionMessages.length >= 2, 'Every pending resource must deliver its complete original text, possibly in multiple Telegram-safe chunks');
  assert.match(approvalCards[0].payload.text, /Year_3_Pharmacology_Lecture_1_Autonomic\.pdf/);

  // Verify non-owner cannot approve the proposal
  await assert.rejects(
    () =>
      executeOwnerApprovalDecision(db, bot, env, {
        ownerId: 9999,
        jobId: results[0].jobId,
        action: 'approve_create',
      }),
    StructurePermissionError,
  );

  // Platform Owner (1001) approves the batch (`approve_batch_create`)
  const approvalRes = await executeOwnerApprovalDecision(db, bot, env, {
    ownerId: 1001,
    jobId: results[0].jobId,
    action: 'approve_batch_create',
  });
  assert.equal(approvalRes.ok, true);
  assert.equal(approvalRes.status, 'inserted');
  assert.equal(approvalRes.batchInsertedCount, 2);

  // Verify hierarchy was created and both files in the batch were inserted in sequential order and archived
  const contentAfter = await all(db, 'SELECT id, title, folder_id FROM content ORDER BY id ASC');
  assert.equal(contentAfter.length, 2);
  assert.equal(contentAfter[0][2], approvalRes.folderId);
  assert.equal(contentAfter[1][2], approvalRes.folderId);

  const archivePosts = bot.calls.filter(
    (c) => String(c.payload.chat_id) === '-100888999000',
  );
  assert.equal(archivePosts.length, 2);
});

test('5. Restored Full MEDBOT Platform + Integrated Owner AI Content Manager + Input Channel Webhook', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const webhookSecret = 'cm-webhook-secret-2026';
  const botToken = '123456789:AAH_content_manager_test_token_12345';
  const env = {
    DB: db,
    ADMIN_ID: '1001',
    PLATFORM_OWNER_ID: '1001',
    BOT_TOKEN: botToken,
    TELEGRAM_WEBHOOK_SECRET: webhookSecret,
    MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
  };

  // Seed a target section so channel_post auto-ingestion can be tested end-to-end
  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const sem1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  await addFolder(db, y1, 'الفصل الثاني', 'term');
  const anat = await addFolder(db, sem1, 'التشريح (Anatomy)', 'subject');
  const anatTheory = await addFolder(db, anat, 'النظري', 'theory');
  const anatPractical = await addFolder(db, anat, 'العملي', 'practical');
  const anatDoctor = await addFolder(db, anatTheory, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, anatPractical, 'د. عارف عبد المغني', 'doctor');
  const anatLectures = await addFolder(db, anatDoctor, 'محاضرات', 'document');

  // Intercept outgoing Telegram API calls
  const sentMessages = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const urlStr = String(url);
    const match = urlStr.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/([A-Za-z0-9_]+)/);
    if (!match) return originalFetch(url, options);
    const [, , method] = match;
    const payload = options.body ? JSON.parse(String(options.body)) : {};
    sentMessages.push({ method, payload });
    return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length + 10 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const postWebhook = (body) =>
    worker.fetch(
      new Request('https://medbot.example.workers.dev/telegram/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': webhookSecret,
        },
        body: JSON.stringify(body),
      }),
      env,
      {},
    );

  try {
    // 1. Regular student (8888) sends /start -> receives the FULL restored MEDBOT student menu
    const studentRes = await postWebhook({
      update_id: 7001,
      message: {
        message_id: 1,
        from: { id: 8888, first_name: 'Student' },
        chat: { id: 8888, type: 'private' },
        text: '/start',
      },
    });
    assert.equal(studentRes.status, 200);
    // Other test cases may issue Telegram calls concurrently; assert against this recipient.
    const studentMenuMessage = sentMessages.find(
      (message) => message.method === 'sendMessage' && Number(message.payload.chat_id) === 8888,
    );
    assert.ok(studentMenuMessage, 'Student must receive the main menu');
    const studentCallbacks = studentMenuMessage.payload.reply_markup.inline_keyboard
      .flat()
      .map((b) => b.callback_data);
    assert.ok(studentCallbacks.includes('resources'), 'Student library must be restored');
    assert.ok(studentCallbacks.includes('assistant'), 'Medical AI assistant must be restored');
    assert.ok(studentCallbacks.includes('topics'), 'Topics must be restored');
    assert.ok(studentCallbacks.includes('news'), 'News must be restored');
    assert.ok(studentCallbacks.includes('contribute'), 'Student contributions must be restored');
    assert.ok(!studentCallbacks.includes('admin'), 'Student must not see admin button');
    assert.ok(!studentCallbacks.includes('cm_home'), 'Student must not see AI Content Manager');

    // 2. Non-owner attempting to open cm_home callback is strictly blocked
    sentMessages.length = 0;
    await postWebhook({
      update_id: 7002,
      callback_query: {
        id: 'cb_student_cm',
        from: { id: 8888, first_name: 'Student' },
        message: { message_id: 1, chat: { id: 8888, type: 'private' } },
        data: 'cm_home',
      },
    });
    const studentDenyMsg = sentMessages.find((m) => m.method === 'editMessageText');
    assert.ok(studentDenyMsg);
    assert.match(studentDenyMsg.payload.text, /مخصصة حصرياً لمالك المنصة/);

    // 3. Platform Owner (1001) sends /start -> receives FULL MEDBOT main menu including Admin Dashboard
    sentMessages.length = 0;
    const ownerStartRes = await postWebhook({
      update_id: 7003,
      message: {
        message_id: 2,
        from: { id: 1001, first_name: 'Owner' },
        chat: { id: 1001, type: 'private' },
        text: '/start',
      },
    });
    assert.equal(ownerStartRes.status, 200);
    const ownerStartMessage = sentMessages.find((message) => message.method === 'sendMessage' && Number(message.payload.chat_id) === 1001);
    assert.ok(ownerStartMessage?.payload.reply_markup?.inline_keyboard, `Owner start message missing inline keyboard: ${JSON.stringify(sentMessages)}`);
    const ownerStartCbs = ownerStartMessage.payload.reply_markup.inline_keyboard
      .flat()
      .map((b) => b.callback_data);
    assert.ok(ownerStartCbs.includes('resources'), 'Owner keeps full student/platform main menu');
    assert.ok(ownerStartCbs.includes('admin'), 'Owner sees complete administration dashboard button');

    // 4. Platform Owner opens /admin -> sees ALL original admin tools PLUS integrated AI Content Manager (`cm_home`)
    sentMessages.length = 0;
    await postWebhook({
      update_id: 7004,
      message: {
        message_id: 3,
        from: { id: 1001, first_name: 'Owner' },
        chat: { id: 1001, type: 'private' },
        text: '/admin',
      },
    });
    const adminCbs = sentMessages[0].payload.reply_markup.inline_keyboard
      .flat()
      .map((b) => b.callback_data);
    assert.ok(adminCbs.includes('cm_home'), 'Owner Dashboard must include AI Content Manager button');
    assert.ok(adminCbs.includes('admin_folders'), 'Owner Dashboard must keep Folders & Content');
    assert.ok(adminCbs.includes('admin_pending'), 'Owner Dashboard must keep Contributions');
    assert.ok(adminCbs.includes('admin_archive'), 'Owner Dashboard must keep Archive Channel');
    assert.ok(adminCbs.includes('admin_settings'), 'Owner Dashboard must keep Platform Settings');
    assert.ok(adminCbs.includes('admin_ai'), 'Owner Dashboard must keep AI Logs');

    // 5. Platform Owner opens `cm_home` -> sees full AI Content Manager controls + back to admin & home
    sentMessages.length = 0;
    await postWebhook({
      update_id: 7005,
      callback_query: {
        id: 'cb_owner_cm',
        from: { id: 1001, first_name: 'Owner' },
        message: { message_id: 3, chat: { id: 1001, type: 'private' } },
        data: 'cm_home',
      },
    });
    const cmEdit = sentMessages.find((m) => m.method === 'editMessageText');
    assert.ok(cmEdit);
    assert.match(cmEdit.payload.text, /نظام MEDBOT الذكي لإدارة واستيعاب المحتوى الأكاديمي/);
    const cmCbs = cmEdit.payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(cmCbs.includes('cm_approvals'));
    assert.ok(cmCbs.includes('cm_inserted'));
    assert.ok(cmCbs.includes('cm_duplicates'));
    assert.ok(cmCbs.includes('cm_failed'));
    assert.ok(cmCbs.includes('cm_channels'));
    assert.ok(cmCbs.includes('cm_ai'));
    assert.ok(cmCbs.includes('cm_logs'));
    assert.ok(cmCbs.includes('admin'), 'AI Content Manager must link back to full Admin Dashboard');
    assert.ok(cmCbs.includes('home'), 'AI Content Manager must link back to Main Menu');

    // 6. Configure authorized input channel + strict whitelist -> channel_post automatically ingests & archives!
    await registerAuthorizedInputSource(db, env, {
      ownerId: 1001,
      chatId: '-100123456',
      chatTitle: 'Authorized Input Channel',
    });
    await run(
      db,
      "INSERT INTO settings(key, value) VALUES('input_strict_whitelist', '1') ON CONFLICT(key) DO UPDATE SET value='1'",
    );

    sentMessages.length = 0;
    const chRes = await postWebhook({
      update_id: 7006,
      channel_post: {
        message_id: 55,
        chat: { id: -100123456, title: 'Authorized Input Channel', type: 'channel' },
        document: {
          file_id: 'file_webhook_anat_1',
          file_unique_id: 'uid_webhook_anat_1',
          file_name: 'Year_1_Anatomy_Lecture_3.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'السنة الأولى التشريح محاضرات',
      },
    });
    assert.equal(chRes.status, 200);
    const insertedFiles = await getFiles(db, anatLectures);
    assert.equal(insertedFiles.length, 1, 'Authorized input channel post must auto-insert into existing section');
    assert.ok(
      sentMessages.some((m) => String(m.payload.chat_id) === '-100888999000'),
      'Auto-inserted resource must be archived to Archive Channel',
    );

    // 7. Unauthorized channel post is ignored when strict whitelist is active
    const unauthorizedPost = await ingestTelegramAcademicMessage({
      db,
      env,
      message: {
        message_id: 99,
        chat: { id: -100999999, title: 'Unauthorized Channel', type: 'channel' },
        document: { file_id: 'f_unauth', file_unique_id: 'u_unauth', file_name: 'Anatomy.pdf' },
      },
    });
    assert.equal(unauthorizedPost.status, 'unauthorized_source');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('6. Retry Engine recovers failed processing jobs', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const sem1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  await addFolder(db, y1, 'الفصل الثاني', 'term');
  const physio = await addFolder(db, sem1, 'علم وظائف الأعضاء (Physiology)', 'subject');
  const physioTheory = await addFolder(db, physio, 'النظري', 'theory');
  const physioPractical = await addFolder(db, physio, 'العملي', 'practical');
  const physioDoctor = await addFolder(db, physioTheory, 'د. أحمد الحكيمي', 'doctor');
  await addFolder(db, physioPractical, 'د. أحمد الحكيمي', 'doctor');
  const lectures = await addFolder(db, physioDoctor, 'محاضرات', 'document');

  // Insert a simulated failed job
  await run(
    db,
    `INSERT INTO ingestion_jobs (
      college_id, batch_id, sequence_no, source_chat_id, file_id, file_unique_id,
      content_hash, original_filename, detected_type, caption, status, attempts, error_message
    ) VALUES ('default', 'b_fail_1', 1, '-100111', 'file_physio_retry', 'uid_physio_retry', 'hash_retry_1', 'Year_1_Physiology_Lecture_1.pdf', 'pdf', 'السنة الأولى الفصل الأول فسيولوجي النظري دكتور المادة: د. أحمد الحكيمي محاضرات', 'failed', 1, 'temporary_ai_timeout')`,
  );

  const retryRes = await retryFailedIngestionJobs(db, bot, env, { ownerId: 1001 });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.retried, 1);
  assert.equal(retryRes.inserted, 1);

  const files = await getFiles(db, lectures);
  assert.equal(files.length, 1);
});

test('7. Cloudflare Worker bundle graph has zero static node:* imports and valid deploy schema exports', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { CONTENT_MANAGER_SCHEMA_STATEMENTS } = await import('../src/contentManager/schema.js');
  const { D1_SCHEMA_STATEMENTS } = await import('../src/db/d1/migrations.js');
  assert.ok(Array.isArray(CONTENT_MANAGER_SCHEMA_STATEMENTS) && CONTENT_MANAGER_SCHEMA_STATEMENTS.length >= 3);
  assert.ok(Array.isArray(D1_SCHEMA_STATEMENTS) && D1_SCHEMA_STATEMENTS.length >= 10);

  // Walk transitive relative imports starting from src/worker.js
  const rootDir = process.cwd();
  const visited = new Set();
  const queue = [path.join(rootDir, 'src', 'worker.js')];

  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file) || !fs.existsSync(file)) continue;
    visited.add(file);
    const code = fs.readFileSync(file, 'utf8');

    // Ensure no static `import ... from 'node:...'` exists in Worker graph
    const staticNodeImport = code.match(/^\s*import\s+[^;]*from\s+['"]node:[^'"]+['"]/m);
    assert.equal(
      staticNodeImport,
      null,
      `Cloudflare Worker module ${path.relative(rootDir, file)} must not contain static node:* import: ${staticNodeImport?.[0] || ''}`,
    );

    const importRegex = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = importRegex.exec(code)) !== null) {
      const resolved = path.resolve(path.dirname(file), m[1]);
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }

  assert.ok(visited.size >= 15, 'Should inspect full transitive Worker dependency graph');
});

test('8. Single-college secret vault + AI config UI supports cm_key_set and cm_key_del cleanly', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner']);

  const {
    setSingleCollegeSecret,
    getSingleCollegeSecretsMap,
    deleteSingleCollegeSecret,
  } = await import('../src/security/workerSecretVault.js');
  const { buildAiConfigScreen, handleContentManagerCallback } = await import('../src/contentManager/index.js');

  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001', COLLEGE_SECRET_KEY: 'unit-test-secret' };
  await setSingleCollegeSecret(db, env, 'GEMINI_API_KEY', 'AIzaTestSecret123456');

  const secretsMap = await getSingleCollegeSecretsMap(db, env);
  assert.equal(secretsMap.GEMINI_API_KEY, 'AIzaTestSecret123456');

  const aiScreen = await buildAiConfigScreen(db, { id: 1001 }, env);
  const cbs = aiScreen.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(cbs.includes('cm_key_set:GEMINI_API_KEY'));
  assert.ok(cbs.includes('cm_key_del:GEMINI_API_KEY'));
  assert.ok(!cbs.some((c) => c.startsWith('cs_') || c.startsWith('pf_')));

  // Simulate cm_key_del:GEMINI_API_KEY callback
  let editedText = '';
  const fakeCtx = {
    data: 'cm_key_del:GEMINI_API_KEY',
    db,
    from: { id: 1001 },
    userData: {},
    answer: async () => {},
    editMessageText: async (txt) => {
      editedText = txt;
    },
  };
  assert.ok(aiScreen.text.includes('AIza'));
  await handleContentManagerCallback(fakeCtx, null, env);
  assert.ok(editedText.includes('Google Gemini'));
  assert.ok(!editedText.includes('AIza'));

  await deleteSingleCollegeSecret(db, 'GEMINI_API_KEY');
  const afterMap = await getSingleCollegeSecretsMap(db, env);
  assert.equal(afterMap.GEMINI_API_KEY, undefined);
});

test('9. Concurrent batch classification + strictly sequential insertion & same-folder duplicate/revision guard', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const sem1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  await addFolder(db, y1, 'الفصل الثاني', 'term');
  const pharm = await addFolder(db, sem1, 'علم الأدوية (Pharmacology)', 'subject');
  const pharmTheory = await addFolder(db, pharm, 'النظري', 'theory');
  const pharmPractical = await addFolder(db, pharm, 'العملي', 'practical');
  const pharmDoctor = await addFolder(db, pharmTheory, 'د. أحمد الحكيمي', 'doctor');
  await addFolder(db, pharmPractical, 'د. أحمد الحكيمي', 'doctor');
  const lec = await addFolder(db, pharmDoctor, 'محاضرات', 'document');

  // Batch burst: item 1 carries context ("السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات"), items 2 & 3 rely on shared batch context
  const batchRes = await ingestTelegramBatch({
    db,
    bot,
    env,
    concurrency: 3,
    messages: [
      {
        message_id: 1,
        chat: { id: -100555, type: 'channel', title: 'Input Ch' },
        document: {
          file_id: 'f_ph_1',
          file_unique_id: 'u_ph_1',
          file_name: 'Pharmacology_Lecture_1.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات',
      },
      {
        message_id: 2,
        chat: { id: -100555, type: 'channel', title: 'Input Ch' },
        document: {
          file_id: 'f_ph_2',
          file_unique_id: 'u_ph_2',
          file_name: 'Pharmacology_Lecture_2.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات',
      },
      {
        message_id: 3,
        chat: { id: -100555, type: 'channel', title: 'Input Ch' },
        document: {
          file_id: 'f_ph_3',
          file_unique_id: 'u_ph_3',
          file_name: 'Pharmacology_Lecture_3.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات',
      },
    ],
  });

  assert.equal(batchRes.length, 3);
  assert.deepEqual(batchRes.map((r) => r.status), ['inserted', 'inserted', 'inserted']);

  // Verify DB content order strictly matches arrival order (1 -> 2 -> 3)
  const files = await getFiles(db, lec);
  assert.equal(files.length, 3);
  const orderedIds = files.map((f) => f[0]).sort((a, b) => a - b);
  const rowsById = new Map(files.map((f) => [f[0], f[1]]));
  assert.ok(rowsById.get(orderedIds[0]).includes('1'));
  assert.ok(rowsById.get(orderedIds[1]).includes('2'));
  assert.ok(rowsById.get(orderedIds[2]).includes('3'));

  // Re-upload of exact same title under a new file_id is caught as duplicate_folder_title
  const titleDup = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 4,
      chat: { id: -100555, type: 'channel', title: 'Input Ch' },
      document: {
        file_id: 'f_ph_1_reupload',
        file_unique_id: 'u_ph_1_reupload',
        file_name: 'Pharmacology_Lecture_1.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات',
    },
  });
  assert.equal(titleDup.status, 'duplicate');
  assert.equal(titleDup.reason, 'duplicate_folder_title');

  // Explicit revision (v2 / محدث) with new file_id is allowed into the folder
  const revUpload = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 5,
      chat: { id: -100555, type: 'channel', title: 'Input Ch' },
      document: {
        file_id: 'f_ph_1_v2',
        file_unique_id: 'u_ph_1_v2',
        file_name: 'Pharmacology_Lecture_1_v2_محدث.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الأولى الفصل الأول فارما النظري دكتور المادة: د. أحمد الحكيمي محاضرات محدث',
    },
  });
  assert.equal(revUpload.status, 'inserted');
});

test('10. Removed multi-college & platform portal endpoints return 404 while single-college Worker health passes', async () => {
  const db = createSqliteD1();
  const env = { DB: db, ADMIN_ID: '1001', BOT_TOKEN: '123:abc' };

  const healthRes = await worker.fetch(new Request('https://medbot.example.com/health'), env);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  const statusRes = await worker.fetch(new Request('https://medbot.example.com/telegram/status'), env);
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.mode, 'single_college_medbot_with_ai_content_manager');

  for (const removedPath of ['/dashboard', '/api/platform/overview', '/platform/status', '/telegram/webhook/college-2']) {
    const res = await worker.fetch(new Request(`https://medbot.example.com${removedPath}`), env);
    assert.equal(res.status, 404, `Removed route ${removedPath} must return 404`);
  }
});

test('11. Strict Owner isolation: Owner-only options never appear to users or secondary admins and are enforced server-side', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001', BOT_TOKEN: '123:abc' };
  const bot = createFakeBot();

  const {
    buildWorkerAdmin,
    buildWorkerAdmins,
    buildWorkerSettingsAdmin,
    buildWorkerArchiveAdmin,
    buildWorkerAiAdmin,
    buildWorkerVisibilityAdmin,
    addWorkerNewAdmin,
    applyWorkerAdminRole,
    deleteWorkerAdmin,
  } = await import('../src/telegram/workerAdmin.js');
  const { buildContentManagerHome } = await import('../src/contentManager/index.js');

  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner_boss']);
  await addWorkerNewAdmin(db, { id: 1001 }, '2002', env);
  await addWorkerNewAdmin(db, { id: 1001 }, '3003', env);
  await applyWorkerAdminRole(db, { id: 1001 }, 3003, 'reviewer', env);

  const OWNER_ONLY_CBS = [
    'cm_home',
    'admin_admins',
    'admin_archive',
    'admin_settings',
    'admin_vis',
    'admin_ai',
    'admin_runtime',
  ];

  // 1. Owner sees ALL Owner-only buttons
  const ownerDash = await buildWorkerAdmin(db, { id: 1001 }, env);
  const ownerCbs = ownerDash.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  for (const cb of OWNER_ONLY_CBS) {
    assert.ok(ownerCbs.includes(cb), `Owner dashboard should include ${cb}`);
  }

  // 2. Secondary admin sees ONLY operational buttons, ZERO Owner-only buttons
  const subAdminDash = await buildWorkerAdmin(db, { id: 2002 }, env);
  const subAdminCbs = subAdminDash.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(subAdminCbs.includes('admin_folders'));
  assert.ok(subAdminCbs.includes('admin_pending'));
  for (const cb of OWNER_ONLY_CBS) {
    assert.ok(!subAdminCbs.includes(cb), `Secondary admin MUST NOT see owner button ${cb}`);
  }

  // 3. Reviewer sees ONLY contribution review, ZERO Owner-only buttons
  const reviewerDash = await buildWorkerAdmin(db, { id: 3003 }, env);
  const reviewerCbs = reviewerDash.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(reviewerCbs.includes('admin_pending'));
  assert.ok(!reviewerCbs.includes('admin_folders'));
  for (const cb of OWNER_ONLY_CBS) {
    assert.ok(!reviewerCbs.includes(cb), `Reviewer MUST NOT see owner button ${cb}`);
  }

  // 4. Regular user sees denied screen with ZERO admin buttons
  const userDash = await buildWorkerAdmin(db, { id: 9999 }, env);
  assert.match(userDash.text, /مخصصة للمشرفين/);
  const userCbs = userDash.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(userCbs, ['home']);

  // 5. Server-side enforcement: secondary admin calling Owner-only screens/actions directly is blocked
  for (const actor of [{ id: 2002 }, { id: 3003 }, { id: 9999 }]) {
    const rAdmins = await buildWorkerAdmins(db, actor, env);
    assert.match(rAdmins.text, /لمالك المنصة فقط/);
    const rSettings = await buildWorkerSettingsAdmin(db, actor, env);
    assert.match(rSettings.text, /لمالك المنصة فقط/);
    const rArchive = await buildWorkerArchiveAdmin(db, actor, env, bot);
    assert.match(rArchive.text, /لمالك المنصة فقط/);
    const rAi = await buildWorkerAiAdmin(db, actor, env);
    assert.match(rAi.text, /لمالك المنصة فقط/);
    const rVis = await buildWorkerVisibilityAdmin(db, actor, env);
    assert.match(rVis.text, /لمالك المنصة فقط/);
    const rCm = await buildContentManagerHome(db, actor, env);
    assert.match(rCm.text, /لمالك المنصة/);
    const rAdd = await addWorkerNewAdmin(db, actor, '4004', env);
    assert.equal(rAdd.ok, false);
    const rRole = await applyWorkerAdminRole(db, actor, 2002, 'none', env);
    assert.equal(rRole.ok, false);
    const rDel = await deleteWorkerAdmin(db, actor, 2002, env);
    assert.equal(rDel.ok, false);
  }
});

test('12. Admin management lifecycle: add (ID/@username/forward), promote, demote, operational perms, permanent delete & owner immutability', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };

  const {
    addWorkerNewAdmin,
    buildWorkerAdminUser,
    applyWorkerAdminRole,
    toggleWorkerAdminPermission,
    deleteWorkerAdmin,
  } = await import('../src/telegram/workerAdmin.js');
  const { getAdminRecord, hasPermission } = await import('../src/db/d1/admins.js');

  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner_root']);
  await run(db, 'INSERT INTO users(user_id, username, full_name) VALUES (?, ?, ?)', [5005, 'dr_sara', 'Dr Sara']);

  // 1. Add by numeric ID
  const addId = await addWorkerNewAdmin(db, { id: 1001 }, '4004', env);
  assert.equal(addId.ok, true);
  assert.equal((await getAdminRecord(db, 4004)).role, 'admin');

  // 2. Add by @username
  const addUser = await addWorkerNewAdmin(db, { id: 1001 }, '@dr_sara', env);
  assert.equal(addUser.ok, true);
  assert.equal((await getAdminRecord(db, 5005)).role, 'admin');

  // 3. Add by forwarded message
  const addFwd = await addWorkerNewAdmin(
    db,
    { id: 1001 },
    { forward_from: { id: 6006, username: 'dr_ali', first_name: 'Ali' } },
    env,
  );
  assert.equal(addFwd.ok, true);
  assert.equal((await getAdminRecord(db, 6006)).username, 'dr_ali');

  // 4. Demote admin -> reviewer, then promote reviewer -> admin, then revoke -> none
  const toRev = await applyWorkerAdminRole(db, { id: 1001 }, 4004, 'reviewer', env);
  assert.equal(toRev.ok, true);
  assert.equal((await getAdminRecord(db, 4004)).role, 'reviewer');
  assert.equal(await hasPermission(db, 4004, 'can_folders'), false);
  assert.equal(await hasPermission(db, 4004, 'can_contributions'), true);

  const toAdmin = await applyWorkerAdminRole(db, { id: 1001 }, 4004, 'admin', env);
  assert.equal(toAdmin.ok, true);
  assert.equal((await getAdminRecord(db, 4004)).role, 'admin');
  assert.equal(await hasPermission(db, 4004, 'can_folders'), true);
  // Secondary admin must NEVER hold Owner-only permissions
  for (const ownerKey of ['can_admins', 'can_archive', 'can_settings', 'can_visibility', 'can_ai']) {
    assert.equal(await hasPermission(db, 4004, ownerKey), false, `Secondary admin must not hold ${ownerKey}`);
  }

  // 5. Toggle operational permission works; attempting to grant Owner-only permission is rejected
  const toggleNews = await toggleWorkerAdminPermission(db, { id: 1001 }, 4004, 'can_news', env);
  assert.equal(toggleNews.ok, true);
  const toggleOwnerKey = await toggleWorkerAdminPermission(db, { id: 1001 }, 4004, 'can_admins', env);
  assert.equal(toggleOwnerKey.ok, false);
  assert.equal(await hasPermission(db, 4004, 'can_admins'), false);

  // 6. Owner immutability: cannot overwrite, demote, toggle, or delete Owner
  const overwriteOwner = await addWorkerNewAdmin(db, { id: 1001 }, '1001', env);
  assert.equal(overwriteOwner.ok, false);
  const demoteOwner = await applyWorkerAdminRole(db, { id: 1001 }, 1001, 'reviewer', env);
  assert.equal(demoteOwner.ok, false);
  const deleteOwner = await deleteWorkerAdmin(db, { id: 1001 }, 1001, env);
  assert.equal(deleteOwner.ok, false);
  assert.equal((await getAdminRecord(db, 1001)).role, 'owner');

  const ownerCard = await buildWorkerAdminUser(db, { id: 1001 }, 1001, env);
  const ownerCardCbs = ownerCard.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(!ownerCardCbs.some((c) => c.startsWith('admin_role:') || c.startsWith('admin_del_admin:') || c.startsWith('admin_perm:')));

  // 7. Permanent deletion removes secondary admin from DB cleanly
  const delRes = await deleteWorkerAdmin(db, { id: 1001 }, 6006, env);
  assert.equal(delRes.ok, true);
  assert.equal(await getAdminRecord(db, 6006), null);
});

test('13. External channel forwarding works even when bot is NOT an admin in the source channel (via bot private chat & input channel)', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);

  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const sem1 = await addFolder(db, y2, 'الفصل الأول', 'term');
  await addFolder(db, y2, 'الفصل الثاني', 'term');
  const anat = await addFolder(db, sem1, 'علم التشريح (Anatomy)', 'subject');
  const anatTheory = await addFolder(db, anat, 'النظري', 'theory');
  const anatPractical = await addFolder(db, anat, 'العملي', 'practical');
  const anatDoctor = await addFolder(db, anatTheory, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, anatPractical, 'د. عارف عبد المغني', 'doctor');
  const lec = await addFolder(db, anatDoctor, 'محاضرات', 'document');

  const sentMessages = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const payload = init.body ? JSON.parse(String(init.body)) : {};
    sentMessages.push({ method, payload });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 400 + sentMessages.length } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const env = {
      DB: db,
      BOT_TOKEN: '123456:TESTTOKEN',
      TELEGRAM_WEBHOOK_SECRET: 'sec-fwd',
      ADMIN_ID: '1001',
      PLATFORM_OWNER_ID: '1001',
      MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
    };

    await registerAuthorizedInputSource(db, env, {
      ownerId: 1001,
      chatId: '-100123456',
      chatTitle: 'MEDBOT Input Channel',
    });

    const postWebhook = async (update) =>
      worker.fetch(
        new Request('https://medbot.example.com/telegram/webhook', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': 'sec-fwd',
          },
          body: JSON.stringify(update),
        }),
        env,
      );

    // 1. Owner forwards a PDF from an external channel (-100999888777) where bot is NOT a member/admin -> directly to bot private chat
    const r1 = await postWebhook({
      update_id: 9101,
      message: {
        message_id: 10,
        from: { id: 1001, first_name: 'Owner' },
        chat: { id: 1001, type: 'private' },
        forward_from_chat: { id: -100999888777, type: 'channel', title: 'السنة الثانية الفصل الأول - علم التشريح النظري دكتور المادة: د. عارف عبد المغني محاضرات' },
        forward_date: 1700000000,
        document: {
          file_id: 'file_ext_ch_1',
          file_unique_id: 'uid_ext_ch_1',
          file_name: 'Thorax_Lecture_1.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'النظري دكتور المادة: د. عارف عبد المغني',
      },
    });
    assert.equal(r1.status, 200);
    let files = await getFiles(db, lec);
    assert.equal(files.length, 1, 'Forward from external non-member channel to bot private chat must auto-insert');

    // 2. Owner forwards another PDF from another external channel (-100777666555, using Bot API 7 forward_origin) into the bot's Input Channel
    const r2 = await postWebhook({
      update_id: 9102,
      channel_post: {
        message_id: 20,
        chat: { id: -100123456, type: 'channel', title: 'MEDBOT Input Channel' },
        forward_origin: {
          type: 'channel',
          chat: { id: -100777666555, type: 'channel', title: 'السنة الثانية الفصل الأول علم التشريح النظري دكتور المادة: د. عارف عبد المغني محاضرات' },
          message_id: 77,
          date: 1700000050,
        },
        document: {
          file_id: 'file_ext_ch_2',
          file_unique_id: 'uid_ext_ch_2',
          file_name: 'Abdomen_Lecture_2.pdf',
          mime_type: 'application/pdf',
        },
        caption: 'النظري دكتور المادة: د. عارف عبد المغني',
      },
    });
    assert.equal(r2.status, 200);
    files = await getFiles(db, lec);
    assert.equal(files.length, 2, 'Forward from external non-member channel into Input Channel must auto-insert');

    // Both resources were archived to the separated Archive Channel
    const archivedPosts = sentMessages.filter((m) => String(m.payload.chat_id) === '-100888999000');
    assert.equal(archivedPosts.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('14. Strict Archive Channel separation: archive channel never ingests posts and cannot conflict with input channel', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = {
    DB: db,
    ADMIN_ID: '1001',
    PLATFORM_OWNER_ID: '1001',
    MEDBOT_ARCHIVE_CHANNEL: '-100888999000',
  };
  const bot = createFakeBot();

  const { saveWorkerArchiveChannel } = await import('../src/telegram/workerAdmin.js');
  const { handleContentManagerChannelPost } = await import('../src/contentManager/index.js');

  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner']);

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const anat = await addFolder(db, y1, 'التشريح', 'subject');
  const lec = await addFolder(db, anat, 'محاضرات', 'document');

  // 1. Registering the Archive Channel as an Input Channel is strictly rejected
  const regConflict = await registerAuthorizedInputSource(db, env, {
    ownerId: 1001,
    chatId: '-100888999000',
    chatTitle: 'Archive Channel',
  });
  assert.equal(regConflict.ok, false);
  assert.equal(regConflict.error, 'archive_channel_conflict');

  // 2. Sending /connect_input inside the Archive Channel is rejected
  const connectInputConflict = await handleContentManagerChannelPost(
    {
      update_id: 9201,
      channel_post: {
        message_id: 1,
        chat: { id: -100888999000, type: 'channel', title: 'Archive Channel' },
        text: '/connect_input',
      },
    },
    { db, bot, env },
  );
  assert.equal(connectInputConflict.ok, false);
  assert.equal(connectInputConflict.status, 'archive_input_conflict');

  // 3. Any normal file posted directly inside the Archive Channel is strictly ignored (archive-only)
  const postInArchive = await handleContentManagerChannelPost(
    {
      update_id: 9202,
      channel_post: {
        message_id: 2,
        chat: { id: -100888999000, type: 'channel', title: 'Archive Channel' },
        document: {
          file_id: 'file_in_archive_only',
          file_unique_id: 'uid_in_archive_only',
          file_name: 'Year_1_Anatomy_Lecture_1.pdf',
        },
        caption: 'السنة الأولى التشريح محاضرات',
      },
    },
    { db, bot, env },
  );
  assert.equal(postInArchive.ok, false);
  assert.equal(postInArchive.status, 'ignored_archive_channel');
  assert.equal((await getFiles(db, lec)).length, 0, 'Archive channel posts must never be ingested as new academic data');

  // 4. Register a separate Input Channel, then attempt to bind that same Input Channel as Archive Channel -> rejected
  const regInput = await registerAuthorizedInputSource(db, env, {
    ownerId: 1001,
    chatId: '-100111222333',
    chatTitle: 'Input Channel',
  });
  assert.equal(regInput.ok, true);

  const archiveConflict = await saveWorkerArchiveChannel(db, { id: 1001 }, '-100111222333', bot, env);
  assert.equal(archiveConflict.ok, false);
  assert.equal(archiveConflict.error, 'archive_input_conflict');
});

test('15. Duplicate prevention on manual/interactive uploads and zero duplicate callback buttons across UI screens', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const {
    buildWorkerAdmin,
    buildWorkerSettingsAdmin,
    buildWorkerAdminUser,
    addWorkerNewAdmin,
    uploadWorkerAdminMedia,
  } = await import('../src/telegram/workerAdmin.js');
  const {
    buildContentManagerHome,
    buildAutoInsertedScreen,
    buildChannelsConfigScreen,
  } = await import('../src/contentManager/index.js');

  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner']);
  await addWorkerNewAdmin(db, { id: 1001 }, '2002', env);

  const f1 = await addFolder(db, 0, 'السنة الأولى', 'year');

  // 1. Manual admin upload deduplicates by file_id and by normalized title in the same folder
  const up1 = await uploadWorkerAdminMedia(
    db,
    { id: 1001 },
    { document: { file_id: 'manual_f1', file_unique_id: 'manual_u1', file_name: 'Lecture_Intro.pdf' }, caption: 'محاضرة المقدمة' },
    f1,
    bot,
    env,
  );
  assert.equal(up1.ok, true);
  assert.equal(Boolean(up1.duplicate), false);

  const upDupFile = await uploadWorkerAdminMedia(
    db,
    { id: 1001 },
    { document: { file_id: 'manual_f1', file_unique_id: 'manual_u1', file_name: 'Lecture_Intro.pdf' }, caption: 'محاضرة المقدمة' },
    f1,
    bot,
    env,
  );
  assert.equal(upDupFile.duplicate, true);

  const upDupTitle = await uploadWorkerAdminMedia(
    db,
    { id: 1001 },
    { document: { file_id: 'manual_f2_different', file_unique_id: 'manual_u2', file_name: 'Lecture_Intro.pdf' }, caption: 'محاضرة المقدمة' },
    f1,
    bot,
    env,
  );
  assert.equal(upDupTitle.duplicate, true);
  assert.equal((await getFiles(db, f1)).length, 1, 'Manual upload must not insert duplicate file_id or duplicate title');

  // 2. Verify zero duplicate callback_data buttons across key screens
  const assertNoDuplicateButtons = (screenName, view) => {
    const cbs = (view?.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data);
    const unique = new Set(cbs);
    assert.equal(
      cbs.length,
      unique.size,
      `Screen ${screenName} contains duplicate callback_data buttons: ${JSON.stringify(cbs)}`,
    );
  };

  // Seed two auto-inserted jobs into the same folder to verify buildAutoInsertedScreen deduplicates folder links
  await run(
    db,
    `INSERT INTO ingestion_jobs (college_id, batch_id, sequence_no, source_chat_id, file_id, content_hash, original_filename, clean_title, detected_type, matched_folder_id, status)
     VALUES ('default', 'b1', 1, '-1001', 'f_a', 'h_a', 'a.pdf', 'A', 'pdf', ?, 'inserted'),
            ('default', 'b1', 2, '-1001', 'f_b', 'h_b', 'b.pdf', 'B', 'pdf', ?, 'inserted')`,
    [f1, f1],
  );

  assertNoDuplicateButtons('buildWorkerAdmin(owner)', await buildWorkerAdmin(db, { id: 1001 }, env));
  assertNoDuplicateButtons('buildWorkerAdmin(subadmin)', await buildWorkerAdmin(db, { id: 2002 }, env));
  assertNoDuplicateButtons('buildWorkerSettingsAdmin', await buildWorkerSettingsAdmin(db, { id: 1001 }, env));
  assertNoDuplicateButtons('buildWorkerAdminUser(subadmin)', await buildWorkerAdminUser(db, { id: 1001 }, 2002, env));
  assertNoDuplicateButtons('buildWorkerAdminUser(owner)', await buildWorkerAdminUser(db, { id: 1001 }, 1001, env));
  assertNoDuplicateButtons('buildContentManagerHome', await buildContentManagerHome(db, { id: 1001 }, env));
  assertNoDuplicateButtons('buildAutoInsertedScreen', await buildAutoInsertedScreen(db, { id: 1001 }, env));
  assertNoDuplicateButtons('buildChannelsConfigScreen', await buildChannelsConfigScreen(db, { id: 1001 }, env));
});

test('16. Existing structure reuse: Arabic & English manual general folders (Second Year / Term 1 / Anatomy / Theory / Dr) are reused without duplication', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  // Manually created English tree with `node_type = 'general'` (simulating existing pre-audit hierarchy)
  const y2 = await addFolder(db, 0, 'Second Year', 'general');
  const t1 = await addFolder(db, y2, 'Term 1', 'general');
  const t2 = await addFolder(db, y2, 'Term 2', 'general');
  const subj = await addFolder(db, t1, 'Anatomy', 'general');
  const th = await addFolder(db, subj, 'Theory', 'general');
  await addFolder(db, subj, 'Practical', 'general');
  const doc = await addFolder(db, th, 'Dr. Aref Abdulmughni', 'general');
  const lec = await addFolder(db, doc, 'Lectures', 'general');

  // Incoming Arabic caption referencing Year 2 -> Term 1 -> Anatomy -> Theory -> Dr Aref -> Lectures
  const res = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 201,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: {
        file_id: 'f_y2_anat_en_reuse',
        file_unique_id: 'u_y2_anat_en_reuse',
        file_name: 'Thorax_Anatomy_Lec_1.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثانية الفصل الأول مادة التشريح النظري د. Aref Abdulmughni محاضرات',
    },
  });

  assert.equal(res.status, 'inserted', 'Must auto-insert into existing English general hierarchy instead of proposing Year 2 recreation');
  assert.equal(res.folderId, lec);

  // Also test schema.js & workerAdmin.js sibling deduplication when Arabic "السنة الثانية" is created next to existing "Second Year"
  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner']);
  const { createWorkerFolder } = await import('../src/telegram/workerAdmin.js');
  const manualDup = await createWorkerFolder(db, { id: 1001 }, 0, 'السنة الثانية', 'year');
  assert.equal(manualDup.ok, true);
  assert.equal(manualDup.folderId, y2, 'createWorkerFolder must reuse bilingual equivalent Second Year folder');

  const chainReuse = await ownerCreateAcademicHierarchyChain(db, env, {
    ownerId: 1001,
    parentFolderId: 0,
    segments: [
      { name: 'السنة الثانية', nodeType: 'year' },
      { name: 'الفصل الأول', nodeType: 'term' },
      { name: 'التشريح (Anatomy)', nodeType: 'subject' },
      { name: 'النظري', nodeType: 'theory' },
      { name: 'د. عارف', nodeType: 'doctor' },
      { name: 'ملخصات', nodeType: 'summaries' },
    ],
  });
  const rootFolders = await all(db, 'SELECT id, name FROM folders WHERE COALESCE(parent_id, 0) = 0');
  assert.equal(rootFolders.length, 1, 'Must NEVER create a second root Year folder for Second Year');
  assert.equal(rootFolders[0][0], y2);
  assert.ok(t2 > 0 && chainReuse.leafFolderId > 0);
});

test('17. Partial match anchoring & stale proposal live DB refresh: never proposes recreating Year 2 and is idempotent on double approve', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const t1 = await addFolder(db, y2, 'الفصل الأول', 'term');
  await addFolder(db, y2, 'الفصل الثاني', 'term');
  const anat = await addFolder(db, t1, 'التشريح (Anatomy)', 'subject');
  const th = await addFolder(db, anat, 'النظري', 'theory');
  await addFolder(db, anat, 'العملي', 'practical');
  const doc = await addFolder(db, th, 'د. عارف عبد المغني', 'doctor');

  // Missing only the final leaf category `تسجيلات صوتية` under existing `د. عارف عبد المغني`
  const ing = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 301,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      audio: {
        file_id: 'f_audio_partial_y2',
        file_unique_id: 'u_audio_partial_y2',
        file_name: 'Lecture_3_Heart.mp3',
        mime_type: 'audio/mpeg',
      },
      caption: 'السنة الثانية الفصل الأول مادة التشريح النظري د. عارف عبد المغني تسجيلات صوتية',
    },
  });

  assert.equal(ing.status, 'pending_approval');
  const propRow = await get(
    db,
    'SELECT closest_parent_id, proposed_path_json, proposed_path_display FROM structure_proposals WHERE id = ?',
    [ing.proposalId],
  );
  assert.equal(Number(propRow[0]), doc, 'closest_parent_id must anchor at deepest existing parent (doctor)');
  const segs = JSON.parse(propRow[1]);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].nodeType, 'audio');
  assert.ok(!segs.some((s) => s.nodeType === 'year' || s.nodeType === 'term' || s.nodeType === 'subject'));

  // Simulate another batch/owner creating `تسجيلات صوتية` BEFORE clicking details or approving the stale proposal
  const existingAudio = await addFolder(db, doc, 'تسجيلات صوتية', 'audio');

  const { buildApprovalJobDetailScreen } = await import('../src/contentManager/index.js');
  const detail = await buildApprovalJobDetailScreen(db, { id: 1001 }, ing.jobId, env);
  const detailCbs = detail.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(detailCbs.includes(`cm_app_route:${ing.jobId}:${existingAudio}`), 'Detail view must detect newly existing folder and offer direct routing');
  assert.ok(!detailCbs.includes(`cm_app_create:${ing.jobId}`), 'Must not offer folder creation when live destination already exists');

  // Executing approve_create on stale proposal reuses existing folder instead of creating a duplicate
  const app1 = await executeOwnerApprovalDecision(db, bot, env, {
    ownerId: 1001,
    jobId: ing.jobId,
    action: 'approve_create',
  });
  assert.equal(app1.ok, true);
  assert.equal(app1.folderId, existingAudio);
  const docChildren = await all(db, 'SELECT id FROM folders WHERE parent_id = ?', [doc]);
  assert.equal(docChildren.length, 1, 'Must NOT duplicate audio folder under doctor');

  // Second approve_create is strictly idempotent and must NOT re-insert content
  const app2 = await executeOwnerApprovalDecision(db, bot, env, {
    ownerId: 1001,
    jobId: ing.jobId,
    action: 'approve_create',
  });
  assert.equal(app2.alreadyProcessed, true);
  assert.equal((await getFiles(db, existingAudio)).length, 1);
});

test('18. Parent-scoped disambiguation: identical subject/doctor across Year 1 vs Year 2 and Theory vs Practical never misfile', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  // Year 1 branch
  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const y1t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const y1Anat = await addFolder(db, y1t1, 'التشريح (Anatomy)', 'subject');
  const y1Th = await addFolder(db, y1Anat, 'النظري', 'theory');
  const y1Doc = await addFolder(db, y1Th, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, y1Doc, 'محاضرات', 'document');

  // Year 2 branch with identical subject/doctor/category AND both theory & practical
  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const y2t1 = await addFolder(db, y2, 'الفصل الأول', 'term');
  const y2Anat = await addFolder(db, y2t1, 'التشريح (Anatomy)', 'subject');
  const y2Th = await addFolder(db, y2Anat, 'النظري', 'theory');
  const y2Pr = await addFolder(db, y2Anat, 'العملي', 'practical');
  const y2DocTh = await addFolder(db, y2Th, 'د. عارف عبد المغني', 'doctor');
  const y2DocPr = await addFolder(db, y2Pr, 'د. عارف عبد المغني', 'doctor');
  await addFolder(db, y2DocTh, 'محاضرات', 'document');
  const y2LecPr = await addFolder(db, y2DocPr, 'محاضرات', 'document');

  const resY2Pr = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 401,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: {
        file_id: 'f_y2_pr',
        file_unique_id: 'u_y2_pr',
        file_name: 'Lab_Dissection_1.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثانية الفصل الأول مادة التشريح العملي د. عارف عبد المغني محاضرات',
    },
  });

  assert.equal(resY2Pr.status, 'inserted');
  assert.equal(resY2Pr.folderId, y2LecPr, 'Must route to Year 2 -> Practical -> Dr Aref -> Lectures (never Year 1 or Theory)');

  // Missing Year 3 with same doctor name must NEVER misfile into Year 1 or Year 2!
  const resY3 = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 402,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: {
        file_id: 'f_y3_missing',
        file_unique_id: 'u_y3_missing',
        file_name: 'Y3_Anatomy.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثالثة الفصل الأول مادة التشريح النظري د. عارف عبد المغني محاضرات',
    },
  });
  assert.equal(resY3.status, 'pending_approval', 'Year 3 does not exist so it must NOT cross-parent into Year 1 or Year 2');
});

test('19. Longitudinal subjects directly under Term (without a Block) auto-insert and create cleanly on approval', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const t2 = await addFolder(db, y2, 'الفصل الثاني', 'term');
  const pharm = await addFolder(db, t2, 'علم الأدوية (Pharmacology)', 'subject'); // directly under Term!
  const th = await addFolder(db, pharm, 'النظري', 'theory');
  const doc = await addFolder(db, th, 'د. سالم الحمادي', 'doctor');
  const lec = await addFolder(db, doc, 'محاضرات', 'document');

  const res = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 501,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: {
        file_id: 'f_long_pharm',
        file_unique_id: 'u_long_pharm',
        file_name: 'ANS_Pharmacology_1.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'السنة الثانية الفصل الثاني علم الأدوية النظري د. سالم الحمادي محاضرات',
    },
  });
  assert.equal(res.status, 'inserted');
  assert.equal(res.folderId, lec);
});

test('20. Ambiguity protection & Arabic word-boundary precision: refuses guessing on partial doctor, dual-block subject, or "العملية"', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const anat = await addFolder(db, t1, 'التشريح (Anatomy)', 'subject');
  const th = await addFolder(db, anat, 'النظري', 'theory');
  const pr = await addFolder(db, anat, 'العملي', 'practical');

  // Two distinct doctors sharing first name `د. أحمد` under Theory
  const doc1 = await addFolder(db, th, 'د. أحمد الحكيمي', 'doctor');
  const doc2 = await addFolder(db, th, 'د. أحمد السالم', 'doctor');
  await addFolder(db, doc1, 'محاضرات', 'document');
  await addFolder(db, doc2, 'محاضرات', 'document');
  await addFolder(db, await addFolder(db, pr, 'د. أحمد الحكيمي', 'doctor'), 'محاضرات', 'document');

  // 1. Partial first-name match `د. أحمد` matches BOTH doctors -> MUST pause as pending_approval
  const partialDocRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 601,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: { file_id: 'f_amb_doc', file_unique_id: 'u_amb_doc', file_name: 'Lec_1.pdf', mime_type: 'application/pdf' },
      caption: 'السنة الأولى الفصل الأول التشريح النظري د. أحمد محاضرات',
    },
  });
  assert.equal(partialDocRes.status, 'pending_approval', 'Ambiguous partial doctor name must NOT guess and auto-insert');

  // 2. Sentence containing "العملية التعليمية" (noun "process", NOT practical mode!) with mode omitted -> MUST NOT assume practical!
  const processWordRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 602,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: { file_id: 'f_process_word', file_unique_id: 'u_process_word', file_name: 'Lec_2.pdf', mime_type: 'application/pdf' },
      caption: 'السنة الأولى الفصل الأول التشريح شرح العملية التعليمية د. أحمد الحكيمي محاضرات',
    },
  });
  assert.equal(processWordRes.status, 'pending_approval', '"العملية" must NOT be mistaken for "العملي" practical mode');
});

test('21. Owner interactive edits & mode setter re-anchor against live DB hierarchy without duplicating existing ancestors', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  // Year 1 also has Physiology + Dr Nabil -> initial message without Year or Mode is genuinely ambiguous
  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const y1t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const y1Phys = await addFolder(db, y1t1, 'علم وظائف الأعضاء (Physiology)', 'subject');
  const y1Th = await addFolder(db, y1Phys, 'النظري', 'theory');
  await addFolder(db, await addFolder(db, y1Th, 'د. نبيل شرف', 'doctor'), 'محاضرات', 'document');

  const y2 = await addFolder(db, 0, 'السنة الثانية', 'year');
  const t1 = await addFolder(db, y2, 'الفصل الأول', 'term');
  const phys = await addFolder(db, t1, 'علم وظائف الأعضاء (Physiology)', 'subject');
  const th = await addFolder(db, phys, 'النظري', 'theory');
  const pr = await addFolder(db, phys, 'العملي', 'practical');
  const doc = await addFolder(db, th, 'د. نبيل شرف', 'doctor');
  const docPr = await addFolder(db, pr, 'د. نبيل شرف', 'doctor');
  const lec = await addFolder(db, doc, 'محاضرات', 'document');
  await addFolder(db, docPr, 'محاضرات', 'document');

  // Ingestion starts without Year/Mode so multiple leaves match -> pauses in pending_approval
  const ing = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 701,
      chat: { id: -100111222333, type: 'channel', title: 'Input' },
      document: { file_id: 'f_edit_live', file_unique_id: 'u_edit_live', file_name: 'Cardio_Physio_1.pdf', mime_type: 'application/pdf' },
      caption: 'الفصل الأول علم وظائف الأعضاء د. نبيل شرف محاضرات',
    },
  });
  assert.equal(ing.status, 'pending_approval');

  const { handleContentManagerCallback, handleContentManagerOwnerMessage } = await import('../src/contentManager/index.js');
  const sessionData = {};
  const replies = [];
  const makeCtx = (overrides = {}) => ({
    db,
    from: { id: 1001 },
    chatId: 1001,
    userData: sessionData,
    message: { chat: { id: 1001, type: 'private' } },
    answer: async () => {},
    reply: async (text, opts = {}) => { replies.push({ text, opts }); return { message_id: 90 }; },
    editMessageText: async (text, opts = {}) => { replies.push({ text, opts }); return { message_id: 90 }; },
    ...overrides,
  });

  // Owner opens edit for `level` and replies "Second Year" (English equivalent of existing "السنة الثانية")
  await handleContentManagerCallback(makeCtx({ data: `cm_app_edit_field:${ing.jobId}:level` }), bot, env);
  await handleContentManagerOwnerMessage(makeCtx({ text: 'Second Year' }), bot, env);

  const propAfterLevel = await get(db, 'SELECT closest_parent_id, proposed_path_json FROM structure_proposals WHERE job_id = ?', [ing.jobId]);
  assert.equal(Number(propAfterLevel[0]), phys, 'Editing level to Second Year must narrow & anchor at Year 2 Physiology (not Year 1 or root 0) while Mode is still unpicked');

  // Owner selects teaching mode `theory` -> resolves through النظري -> د. نبيل شرف -> محاضرات (`lec`)!
  await handleContentManagerCallback(makeCtx({ data: `cm_app_set_mode:${ing.jobId}:theory` }), bot, env);
  const lastReplyCbs = replies[replies.length - 1].opts.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(lastReplyCbs.includes(`cm_app_route:${ing.jobId}:${lec}`), 'After completing fields that match existing DB leaf, edit menu must offer direct routing');
  assert.ok(!lastReplyCbs.includes(`cm_app_create:${ing.jobId}`), 'Must NOT offer creating a new folder chain when exact DB leaf matches');
  assert.ok(doc > 0);
});

test('22. Diverse Telegram inputs (forward_origin.sender_chat, animation, video, powerpoint, link, text) ingest & dedupe reliably', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const histo = await addFolder(db, t1, 'علم الأنسجة (Histology)', 'subject');
  const th = await addFolder(db, histo, 'النظري', 'theory');
  const doc = await addFolder(db, th, 'د. سعاد علي', 'doctor');
  const lecFolder = await addFolder(db, doc, 'محاضرات', 'document');
  const vidFolder = await addFolder(db, doc, 'فيديوهات', 'video');
  const linkFolder = await addFolder(db, doc, 'روابط ومصادر إلكترونية', 'links');

  const commonPrefix = 'السنة الأولى الفصل الأول هستولوجي النظري د. سعاد علي';

  const rAnim = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 801,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      forward_origin: { type: 'channel', sender_chat: { id: -100901, type: 'channel', title: `${commonPrefix} فيديوهات` } },
      animation: { file_id: 'anim_1', file_unique_id: 'u_anim_1', file_name: 'Cell_Mitosis.mp4', mime_type: 'video/mp4' },
    },
  });
  assert.equal(rAnim.status, 'inserted');
  assert.equal(rAnim.folderId, vidFolder);

  const rPptx = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 802,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      document: { file_id: 'pptx_1', file_unique_id: 'u_pptx_1', file_name: 'Epithelium.pptx', mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
      caption: `${commonPrefix} محاضرات`,
    },
  });
  assert.equal(rPptx.status, 'inserted');
  assert.equal(rPptx.folderId, lecFolder);

  const rLink = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 803,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      text: `${commonPrefix} روابط https://med.example.edu/histo-atlas`,
    },
  });
  assert.equal(rLink.status, 'inserted');
  assert.equal(rLink.folderId, linkFolder);

  // Captionless re-upload with exact same file_unique_id MUST dedupe reliably!
  const rDupAnim = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 804,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      animation: { file_id: 'anim_1_new_ref', file_unique_id: 'u_anim_1', file_name: 'Cell_Mitosis.mp4', mime_type: 'video/mp4' },
    },
  });
  assert.equal(rDupAnim.status, 'duplicate');
  assert.equal(rDupAnim.reason, 'duplicate_file_unique_id');
});

test('23. College isolation preserves multi-college boundaries in batch contexts, duplicates, approvals, and retries', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const bot = createFakeBot();

  const envA = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001', COLLEGE_ID: 'college_a' };
  const envB = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001', COLLEGE_ID: 'college_b' };

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const subj = await addFolder(db, t1, 'الكيمياء الحيوية (Biochemistry)', 'subject');
  const th = await addFolder(db, subj, 'النظري', 'theory');
  const doc = await addFolder(db, th, 'د. فهد مصلح', 'doctor');
  await addFolder(db, doc, 'محاضرات', 'document');

  const msgSameFile = {
    message_id: 901,
    chat: { id: 1001, type: 'private' },
    from: { id: 1001 },
    document: { file_id: 'shared_fid', file_unique_id: 'shared_uid', file_name: 'Bio_1.pdf', mime_type: 'application/pdf' },
    caption: 'السنة الأولى الفصل الأول كيمياء حيوية النظري د. فهد مصلح محاضرات',
  };

  const insA = await ingestTelegramAcademicMessage({ db, bot, env: envA, message: msgSameFile });
  assert.equal(insA.status, 'inserted');

  // Pending job in college_a must NOT be approvable or retryable under college_b
  const failJobRes = await run(
    db,
    `INSERT INTO ingestion_jobs (college_id, batch_id, sequence_no, source_chat_id, file_id, content_hash, original_filename, detected_type, status)
     VALUES ('college_a', 'b_a', 1, '1001', 'f_fail_a', 'h_fail_a', 'missing.pdf', 'pdf', 'failed')`,
  );
  const failJobId = Number(failJobRes.lastInsertRowid);
  const retryB = await retryFailedIngestionJobs(db, bot, envB, { ownerId: 1001 });
  assert.equal(retryB.retried, 0, 'college_b must not retry college_a failed jobs');

  const propJobRes = await run(
    db,
    `INSERT INTO ingestion_jobs (college_id, batch_id, sequence_no, source_chat_id, file_id, content_hash, original_filename, detected_type, status)
     VALUES ('college_a', 'b_a2', 2, '1001', 'f_prop_a', 'h_prop_a', 'p.pdf', 'pdf', 'pending_approval')`,
  );
  const crossApprove = await executeOwnerApprovalDecision(db, bot, envB, {
    ownerId: 1001,
    jobId: Number(propJobRes.lastInsertRowid),
    action: 'reject',
  });
  assert.equal(crossApprove.ok, false, 'college_b must not mutate college_a approval jobs');
  assert.ok(failJobId > 0);
});

test('24. Live Screenshot scenario: compact existing folders under Subject reuse accurately and Owner route_existing succeeds without hierarchy error', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };
  const bot = createFakeBot();

  // Exact structure from live Telegram screenshots (`general` node_type)
  const y2 = await addFolder(db, 0, 'مستوى ثاني', 'general');
  const t2 = await addFolder(db, y2, 'ترم ثاني', 'general');
  const cvs = await addFolder(db, t2, 'CVS BLOCK', 'general');
  const patho = await addFolder(db, cvs, 'PATHOLOGY', 'general');
  const drAmin = await addFolder(db, patho, 'د/ امين عقبة', 'general');
  const globalRefs = await addFolder(db, patho, 'مراجع عالمية', 'general');
  const cvsVideos = await addFolder(db, patho, 'فيديوهات CVS', 'general');
  const practicalPatho = await addFolder(db, patho, 'قسم العملي Patho.CVS', 'general');

  // 1. Exact forwarded file from screenshot: Robbins Essential Pathology 2021.pdf (82.1 MB)
  const robbinsRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 2401,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      forward_origin: {
        type: 'channel',
        chat: { id: -100555444333, type: 'channel', title: 'FoundMed | Documents (Wail Al-duais)' },
      },
      document: {
        file_id: 'f_robbins_2021',
        file_unique_id: 'u_robbins_2021',
        file_name: 'Robbins Essential Pathology 2021.pdf',
        mime_type: 'application/pdf',
        file_size: 86088089,
      },
      caption: 'مرجع روبن Robbin Essenials المختصر لأهم المعلومات (330 صفحة).\n#FoundMed\n#Pathology',
    },
  });
  assert.equal(robbinsRes.status, 'inserted', 'Must match existing مراجع عالمية under PATHOLOGY instead of proposing a new hierarchy');
  assert.equal(robbinsRes.folderId, globalRefs);

  // 2. Lecture mentioning `د/ امين عقبة`
  const drRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 2402,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      document: {
        file_id: 'f_amin_lec1',
        file_unique_id: 'u_amin_lec1',
        file_name: 'Heart_Failure_Pathology.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'باثولوجي CVS محاضرة د/ امين عقبة',
    },
  });
  assert.equal(drRes.status, 'inserted');
  assert.equal(drRes.folderId, drAmin);

  // 3. Video file for CVS Pathology -> `فيديوهات CVS` (never into PDF folders)
  const vidRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 2403,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      video: {
        file_id: 'f_cvs_vid1',
        file_unique_id: 'u_cvs_vid1',
        file_name: 'CVS_Pathology_Intro.mp4',
        mime_type: 'video/mp4',
      },
      caption: 'فيديو شرح Pathology CVS',
    },
  });
  assert.equal(vidRes.status, 'inserted');
  assert.equal(vidRes.folderId, cvsVideos);

  // 4. Practical lab handout -> `قسم العملي Patho.CVS`
  const prRes = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 2404,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      document: {
        file_id: 'f_cvs_lab1',
        file_unique_id: 'u_cvs_lab1',
        file_name: 'Patho_CVS_Lab_1.pdf',
        mime_type: 'application/pdf',
      },
      caption: 'مذكرة عملي باثولوجي CVS',
    },
  });
  assert.equal(prRes.status, 'inserted');
  assert.equal(prRes.folderId, practicalPatho);

  // 5. Manual Owner routing (`route_existing`) into `مراجع عالمية` succeeds (Screenshot 2 regression fix),
  // while blocking only top-level structural Year containers (`مستوى ثاني`)
  const pendJob = await run(
    db,
    `INSERT INTO ingestion_jobs (college_id, batch_id, sequence_no, source_chat_id, file_id, content_hash, original_filename, detected_type, clean_title, status)
     VALUES ('default', 'b_manual', 1, '1001', 'f_manual_ref', 'h_manual_ref', 'Other_Book.pdf', 'pdf', 'Other Book', 'pending_approval')`,
  );
  const jobId = Number(pendJob.lastInsertRowid);

  const blockedYear = await executeOwnerApprovalDecision(db, bot, env, {
    ownerId: 1001,
    jobId,
    action: 'route_existing',
    targetFolderId: y2,
  });
  assert.equal(blockedYear.ok, false, 'Top-level Year container should still reject direct file insertion');

  const routeOk = await executeOwnerApprovalDecision(db, bot, env, {
    ownerId: 1001,
    jobId,
    action: 'route_existing',
    targetFolderId: globalRefs,
  });
  assert.equal(routeOk.ok, true, `Owner manual route_existing into مراجع عالمية must succeed: ${routeOk.text}`);
  assert.equal(routeOk.status, 'inserted');
  assert.equal(routeOk.folderId, globalRefs);
});

test('25. Strongest AI model ranking, full DB bot knowledge context, and multimodal PDF byte inspection', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  await run(db, 'INSERT INTO admins(telegram_id, role, username) VALUES (?, ?, ?)', [1001, 'owner', 'owner']);

  const y2 = await addFolder(db, 0, 'مستوى ثاني', 'year');
  const t2 = await addFolder(db, y2, 'ترم ثاني', 'term');
  const cvs = await addFolder(db, t2, 'CVS BLOCK', 'block');
  const patho = await addFolder(db, cvs, 'PATHOLOGY', 'subject');
  const globalRefs = await addFolder(db, patho, 'مراجع عالمية', 'books');

  // Seed existing file + topic + historical route so loadAuthoritativeFolderTree & loadBotKnowledgeContext expose rich DB knowledge
  const { addContent } = await import('../src/db/d1/registry.js');
  await addContent(db, globalRefs, 'Pathoma Review Book', 'f_prev_ref', 'pdf', 'owner', null, 1001);
  await run(db, 'INSERT INTO topics(id, name, description) VALUES (1, ?, ?)', ['أمراض القلب CVS', 'مواضيع الباثولوجي']);
  await run(db, 'INSERT INTO topic_folders(topic_id, folder_id) VALUES (1, ?)', [patho]);
  await run(
    db,
    `INSERT INTO ingestion_jobs (college_id, batch_id, sequence_no, source_chat_id, source_chat_title, file_id, content_hash, original_filename, clean_title, detected_type, matched_folder_id, status)
     VALUES ('default', 'b_hist', 1, '-1001', 'FoundMed | Documents', 'f_prev_ref', 'h_prev_ref', 'Pathoma.pdf', 'Pathoma Review Book', 'pdf', ?, 'inserted')`,
    [globalRefs],
  );

  // Seed cached weak & strong models in ai_registry
  await run(
    db,
    `INSERT INTO ai_registry (provider, model, endpoint, availability, capabilities)
     VALUES ('google_gemini', 'gemini-2.0-flash-lite', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-lite:generateContent', 'AVAILABLE', 'text_generation'),
            ('google_gemini', 'gemini-2.5-pro', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent', 'AVAILABLE', 'text_generation')`,
  );

  const calledModels = [];
  const capturedPayloads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const modelMatch = u.match(/models\/([^:]+):generateContent/);
    if (modelMatch) {
      const modelName = modelMatch[1];
      calledModels.push(modelName);
      const parsedBody = JSON.parse(String(init.body || '{}'));
      capturedPayloads.push(parsedBody);
      const hasPdfInline = parsedBody?.contents?.[0]?.parts?.some((p) => p?.inline_data?.mime_type === 'application/pdf');
      // Return null match on metadata-only round so Step 6 triggers binary PDF download, then match via inline PDF!
      const replyObj = hasPdfInline
        ? {
            matchedFolderId: globalRefs,
            confidence: 0.95,
            cleanTitle: 'Braunwald Cardiovascular Pathology Reference',
            level: 'مستوى ثاني',
            term: 'ترم ثاني',
            block: 'CVS BLOCK',
            subject: 'PATHOLOGY',
            section: 'مراجع وكتب',
            teachingMode: null,
            instructorName: null,
            reason: 'تمت قراءة محتوى ملف الـ PDF وتحديد أنه مرجع باثولوجي عالمي يطابق قسم مراجع عالمية.',
          }
        : {
            matchedFolderId: null,
            confidence: 0.25,
            cleanTitle: 'Unknown Document',
            reason: 'الاسم والميتاداتا غير كافيين؛ يلزم فحص محتوى الملف.',
          };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(replyObj) }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(url, init);
  };

  try {
    const bot = {
      ...createFakeBot(),
      downloadFileBytes: async () => ({
        bytes: new TextEncoder().encode('%PDF-1.4\n/Title (Cardio Ref)\n%%EOF'),
        filePath: 'documents/doc_99.pdf',
      }),
    };
    const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001', GEMINI_API_KEY: 'test-gemini-key' };

    const res = await ingestTelegramAcademicMessage({
      db,
      bot,
      env,
      message: {
        message_id: 2501,
        chat: { id: 1001, type: 'private' },
        from: { id: 1001 },
        document: {
          file_id: 'f_unlabeled_pdf',
          file_unique_id: 'u_unlabeled_pdf',
          file_name: 'document_8831.pdf',
          mime_type: 'application/pdf',
          file_size: 250000,
        },
        caption: '',
      },
    });

    assert.equal(res.status, 'inserted');
    assert.equal(res.folderId, globalRefs);
    assert.ok(calledModels.length >= 2);
    assert.equal(calledModels[0], 'gemini-2.5-pro', 'Strongest model (gemini-2.5-pro) MUST be prioritized before flash-lite');

    // Verify full bot DB context was sent to AI
    const firstUserText = capturedPayloads[0].contents[0].parts.find((p) => p.text).text;
    assert.ok(firstUserText.includes('Pathoma Review Book'), 'AI prompt must include existing sample files in folders');
    assert.ok(firstUserText.includes('أمراض القلب CVS'), 'AI prompt must include bot topics knowledge');
    assert.ok(firstUserText.includes('FoundMed | Documents'), 'AI prompt must include historical approved routes');

    // Verify Step 6 passed raw PDF bytes as inline_data to Gemini
    const secondParts = capturedPayloads[capturedPayloads.length - 1].contents[0].parts;
    assert.ok(secondParts.some((p) => p?.inline_data?.mime_type === 'application/pdf'), 'Step 6 must inspect real PDF bytes via Gemini inline_data');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('26. OOXML (.docx) ZIP decompression reads internal XML text with zero node:* imports', async () => {
  const db = createSqliteD1();
  await ensureContentManagerSchema(db);
  const env = { DB: db, ADMIN_ID: '1001', PLATFORM_OWNER_ID: '1001' };

  const y1 = await addFolder(db, 0, 'السنة الأولى', 'year');
  const t1 = await addFolder(db, y1, 'الفصل الأول', 'term');
  const anat = await addFolder(db, t1, 'التشريح (Anatomy)', 'subject');
  const th = await addFolder(db, anat, 'النظري', 'theory');
  const doc = await addFolder(db, th, 'د. عارف عبد المغني', 'doctor');
  const lec = await addFolder(db, doc, 'محاضرات', 'document');

  // Build minimal valid DEFLATE-compressed ZIP with `word/document.xml` using Web CompressionStream('deflate-raw')
  const fileNameBytes = new TextEncoder().encode('word/document.xml');
  const xmlBytes = new TextEncoder().encode(
    '<w:document><w:body><w:p><w:r><w:t>السنة الأولى الفصل الأول مادة التشريح النظري د. عارف عبد المغني محاضرات Upper Limb</w:t></w:r></w:p></w:body></w:document>',
  );
  const compressedBuf = await new globalThis.Response(
    new globalThis.Blob([xmlBytes]).stream().pipeThrough(new globalThis.CompressionStream('deflate-raw')),
  ).arrayBuffer();
  const compBytes = new Uint8Array(compressedBuf);

  const lfh = new Uint8Array(30 + fileNameBytes.length);
  const lfhView = new DataView(lfh.buffer);
  lfhView.setUint32(0, 0x04034b50, true);
  lfhView.setUint16(4, 20, true);
  lfhView.setUint16(8, 8, true); // deflate
  lfhView.setUint32(18, compBytes.length, true);
  lfhView.setUint32(22, xmlBytes.length, true);
  lfhView.setUint16(26, fileNameBytes.length, true);
  lfh.set(fileNameBytes, 30);

  const cdOffset = lfh.length + compBytes.length;
  const cd = new Uint8Array(46 + fileNameBytes.length);
  const cdView = new DataView(cd.buffer);
  cdView.setUint32(0, 0x02014b50, true);
  cdView.setUint16(4, 20, true);
  cdView.setUint16(6, 20, true);
  cdView.setUint16(10, 8, true);
  cdView.setUint32(20, compBytes.length, true);
  cdView.setUint32(24, xmlBytes.length, true);
  cdView.setUint16(28, fileNameBytes.length, true);
  cdView.setUint32(42, 0, true);
  cd.set(fileNameBytes, 46);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, cd.length, true);
  eocdView.setUint32(16, cdOffset, true);

  const zipBytes = new Uint8Array(lfh.length + compBytes.length + cd.length + eocd.length);
  zipBytes.set(lfh, 0);
  zipBytes.set(compBytes, lfh.length);
  zipBytes.set(cd, cdOffset);
  zipBytes.set(eocd, cdOffset + cd.length);

  const bot = {
    ...createFakeBot(),
    downloadFileBytes: async () => ({ bytes: zipBytes, filePath: 'documents/file.docx' }),
  };

  const res = await ingestTelegramAcademicMessage({
    db,
    bot,
    env,
    message: {
      message_id: 2601,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001 },
      document: {
        file_id: 'f_ooxml_doc',
        file_unique_id: 'u_ooxml_doc',
        file_name: 'file_9981.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        file_size: zipBytes.length,
      },
      caption: '',
    },
  });

  assert.equal(res.status, 'inserted', 'OOXML DOCX internal content must be extracted and routed automatically');
  assert.equal(res.folderId, lec);
});

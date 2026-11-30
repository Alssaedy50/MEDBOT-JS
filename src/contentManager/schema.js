/**
 * Dedicated AI Content Management System — Schema & Strict Structure Permission Guard.
 *
 * Works seamlessly with Cloudflare D1 (async `prepare`/`batch`) and Node SQLite
 * adapters wrapped in the D1 interface.
 */

import { all, get, run } from '../db/d1/core.js';
import { addFolder, updateFolderName } from '../db/d1/registry.js';
import {
  doesFolderMatchFacet,
  inferFolderSemanticRole,
  normalizeAcademicToken,
} from './taxonomy.js';

export { normalizeAcademicToken };

export const CONTENT_MANAGER_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS ingestion_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    college_id TEXT NOT NULL DEFAULT 'default',
    chat_id TEXT NOT NULL,
    chat_title TEXT DEFAULT NULL,
    chat_type TEXT DEFAULT 'channel',
    enabled INTEGER NOT NULL DEFAULT 1,
    added_by INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(college_id, chat_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ingestion_batch_contexts (
    chat_id TEXT PRIMARY KEY,
    college_id TEXT NOT NULL DEFAULT 'default',
    batch_id TEXT NOT NULL,
    context_text TEXT DEFAULT NULL,
    hint_folder_id INTEGER DEFAULT NULL,
    sequence_counter INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ingestion_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    college_id TEXT NOT NULL DEFAULT 'default',
    batch_id TEXT NOT NULL,
    sequence_no INTEGER NOT NULL DEFAULT 1,
    update_id INTEGER DEFAULT NULL,
    source_chat_id TEXT NOT NULL,
    source_chat_title TEXT DEFAULT NULL,
    source_message_id INTEGER DEFAULT NULL,
    media_group_id TEXT DEFAULT NULL,
    actor_id INTEGER DEFAULT NULL,
    file_id TEXT DEFAULT NULL,
    file_unique_id TEXT DEFAULT NULL,
    content_hash TEXT NOT NULL,
    original_filename TEXT DEFAULT NULL,
    detected_type TEXT NOT NULL DEFAULT 'doc',
    mime_type TEXT DEFAULT NULL,
    file_size INTEGER DEFAULT NULL,
    caption TEXT DEFAULT NULL,
    extracted_metadata TEXT DEFAULT NULL,
    matched_folder_id INTEGER DEFAULT NULL,
    clean_title TEXT DEFAULT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    classification_source TEXT DEFAULT 'ai',
    status TEXT NOT NULL DEFAULT 'queued',
    status_reason TEXT DEFAULT NULL,
    content_id INTEGER DEFAULT NULL,
    archive_message_id INTEGER DEFAULT NULL,
    duplicate_of_content_id INTEGER DEFAULT NULL,
    duplicate_of_job_id INTEGER DEFAULT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    error_message TEXT DEFAULT NULL,
    notification_message_id INTEGER DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS structure_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    college_id TEXT NOT NULL DEFAULT 'default',
    job_id INTEGER NOT NULL,
    batch_id TEXT NOT NULL,
    closest_parent_id INTEGER NOT NULL DEFAULT 0,
    proposed_path_json TEXT NOT NULL,
    proposed_path_display TEXT NOT NULL,
    extracted_info_json TEXT DEFAULT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by INTEGER DEFAULT NULL,
    decided_at TIMESTAMP DEFAULT NULL,
    created_folder_id INTEGER DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (job_id) REFERENCES ingestion_jobs(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ing_jobs_status ON ingestion_jobs(college_id, status, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_ing_jobs_batch ON ingestion_jobs(batch_id, sequence_no ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_ing_jobs_hash ON ingestion_jobs(college_id, content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_ing_jobs_fuid ON ingestion_jobs(college_id, file_unique_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ing_jobs_fid ON ingestion_jobs(college_id, file_id)`,
  `CREATE INDEX IF NOT EXISTS idx_struct_prop_status ON structure_proposals(college_id, status, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_struct_prop_job ON structure_proposals(job_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_folders_parent_name ON folders(COALESCE(parent_id, 0), LOWER(TRIM(name)))`,
];

const initializedDbs = new WeakSet();

export async function ensureContentManagerSchema(db) {
  if (!db || typeof db !== 'object') return;
  if (initializedDbs.has(db)) return;
  if (typeof db.prepare === 'function' && typeof db.batch === 'function') {
    try {
      await db.batch(CONTENT_MANAGER_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
      initializedDbs.add(db);
      return;
    } catch {
      // Fallback to sequential execution
    }
  }
  if (typeof db.prepare === 'function') {
    for (const sql of CONTENT_MANAGER_SCHEMA_STATEMENTS) {
      await run(db, sql).catch(() => {});
    }
    initializedDbs.add(db);
  }
}

/**
 * Custom security error thrown whenever a non-owner or AI attempts to mutate
 * academic hierarchy structure.
 */
export class StructurePermissionError extends Error {
  constructor(message = 'Only the platform owner can authorize academic structure changes.', code = 'AI_STRUCTURE_MUTATION_FORBIDDEN') {
    super(message);
    this.name = 'StructurePermissionError';
    this.code = code;
  }
}

/**
 * Resolve the authoritative Platform Owner Telegram ID.
 */
export async function resolveOwnerTelegramId(db, env = {}) {
  const envOwner = Number.parseInt(
    String(env?.PLATFORM_OWNER_ID || env?.ADMIN_ID || '').trim(),
    10,
  );
  if (Number.isSafeInteger(envOwner) && envOwner > 0) {
    return envOwner;
  }
  if (db) {
    const settingRow = await get(
      db,
      "SELECT value FROM settings WHERE key = 'owner_id' LIMIT 1",
    ).catch(() => null);
    const fromSetting = Number.parseInt(String(settingRow?.[0] ?? '').trim(), 10);
    if (Number.isSafeInteger(fromSetting) && fromSetting > 0) return fromSetting;

    const adminRow = await get(
      db,
      "SELECT telegram_id FROM admins WHERE role = 'owner' ORDER BY added_at ASC LIMIT 1",
    ).catch(() => null);
    const fromAdmin = Number.parseInt(String(adminRow?.[0] ?? '').trim(), 10);
    if (Number.isSafeInteger(fromAdmin) && fromAdmin > 0) return fromAdmin;
  }
  return null;
}

/**
 * Check if `userId` is strictly the Platform Owner.
 */
export async function isStrictPlatformOwner(db, userId, env = {}) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) return false;
  const ownerId = await resolveOwnerTelegramId(db, env);
  if (ownerId && uid === ownerId) return true;
  if (db) {
    const row = await get(
      db,
      "SELECT 1 FROM admins WHERE telegram_id = ? AND role = 'owner' LIMIT 1",
      [uid],
    ).catch(() => null);
    if (row) return true;
  }
  return false;
}

/**
 * Record an audit log entry in `audit_log`.
 */
export async function recordContentManagerAudit(
  db,
  { actorId = null, actorRole = 'system', action, targetType = null, targetId = null, details = null },
) {
  if (!db) return;
  const detailsText =
    details && typeof details === 'object' ? JSON.stringify(details) : String(details ?? '');
  await run(
    db,
    `INSERT INTO audit_log (actor_id, actor_role, action, target_type, target_id, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      actorId !== null && actorId !== undefined ? Number(actorId) : null,
      String(actorRole || 'system'),
      String(action),
      targetType ? String(targetType) : null,
      targetId !== null && targetId !== undefined ? String(targetId) : null,
      detailsText.slice(0, 1000),
    ],
  ).catch(() => {});
}

/**
 * CRITICAL SECURITY REQUIREMENT (#5):
 * Enforce at the database/service operation level that ONLY the platform owner
 * can create, rename, delete, or modify academic hierarchy entities.
 *
 * The AI (`actorRole === 'ai'` or `source === 'ai'`) or any non-owner user is
 * strictly blocked and logged in `audit_log`.
 */
export async function assertOwnerStructureAuthorization(
  db,
  actorId,
  env = {},
  { operation = 'mutate_structure', actorRole = 'owner', target = null } = {},
) {
  const roleStr = String(actorRole || '').toLowerCase();
  if (roleStr === 'ai' || roleStr === 'ai_auto' || roleStr === 'classifier' || actorId === 'ai') {
    await recordContentManagerAudit(db, {
      actorId: null,
      actorRole: 'ai',
      action: 'security.ai_structure_mutation_blocked',
      targetType: 'folder',
      targetId: target,
      details: { operation, reason: 'AI is strictly forbidden from mutating academic structure' },
    });
    throw new StructurePermissionError(
      'محظور أمنياً: لا يُسمح للذكاء الاصطناعي بإنشاء أو تعديل أو حذف الأقسام الأكاديمية تلقائياً.',
      'AI_STRUCTURE_MUTATION_FORBIDDEN',
    );
  }

  const isOwner = await isStrictPlatformOwner(db, actorId, env);
  if (!isOwner) {
    await recordContentManagerAudit(db, {
      actorId: Number.isSafeInteger(Number(actorId)) ? Number(actorId) : null,
      actorRole: roleStr || 'unauthorized',
      action: 'security.unauthorized_structure_mutation_blocked',
      targetType: 'folder',
      targetId: target,
      details: { operation, actorId },
    });
    throw new StructurePermissionError(
      'محظور أمنياً: فقط مالك المنصة يملك صلاحية إنشاء أو تعديل أو حذف الهيكل الأكاديمي.',
      'OWNER_AUTHORIZATION_REQUIRED',
    );
  }
  return true;
}

/**
 * Owner-authorized creation of a single folder or an entire missing hierarchy chain.
 * Enforces `assertOwnerStructureAuthorization` before touching the `folders` table.
 */
export async function ownerCreateAcademicHierarchyChain(
  db,
  env,
  { ownerId, actorRole = 'owner', parentFolderId = 0, segments = [] },
) {
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: 'create_academic_hierarchy',
    actorRole,
    target: segments.map((s) => s.name || s).join(' / '),
  });

  let currentParentId = Number(parentFolderId) || 0;
  let currentYearId = null;
  let currentSubjectId = null;
  let currentTeachingModeId = null;
  let ancestorNodes = [];
  const createdFolders = [];

  // Recover subject/mode context when the proposal starts below an existing subject.
  if (currentParentId > 0) {
    ancestorNodes = await all(
      db,
      `WITH RECURSIVE folder_chain(id, parent_id, name, node_type, depth) AS (
         SELECT id, parent_id, name, node_type, 0 FROM folders WHERE id = ?
         UNION ALL
         SELECT f.id, f.parent_id, f.name, f.node_type, fc.depth + 1
         FROM folders f JOIN folder_chain fc ON f.id = fc.parent_id
       )
       SELECT id, node_type, name FROM folder_chain ORDER BY depth ASC`,
      [currentParentId],
    ).catch(() => []);
    currentYearId = Number(ancestorNodes.find((row) => inferFolderSemanticRole({ id: row?.[0], nodeType: row?.[1], name: row?.[2] }) === 'year')?.[0] || 0) || null;
    currentSubjectId = Number(ancestorNodes.find((row) => inferFolderSemanticRole({ id: row?.[0], nodeType: row?.[1], name: row?.[2] }) === 'subject')?.[0] || 0) || null;
    currentTeachingModeId = Number(ancestorNodes.find((row) => ['theory', 'practical'].includes(inferFolderSemanticRole({ id: row?.[0], nodeType: row?.[1], name: row?.[2] })))?.[0] || 0) || null;
  }

  const mapNodeTypeToRole = (nodeType, cleanName) => {
    const nt = String(nodeType || 'general').toLowerCase();
    if (['year', 'term', 'block', 'subject', 'theory', 'practical', 'doctor', 'content_provider'].includes(nt)) {
      return nt;
    }
    return inferFolderSemanticRole({ nodeType: nt, name: cleanName });
  };

  const ensureChild = async (parentId, name, nodeType) => {
    const pid = Number(parentId) || 0;
    const semanticRole = mapNodeTypeToRole(nodeType, name);
    const findSibling = async () => {
      const siblings = await all(
        db,
        'SELECT id, name, node_type, keywords FROM folders WHERE COALESCE(parent_id, 0) = ?',
        [pid],
      );
      return siblings.find((row) => {
        if (normalizeAcademicToken(row[1]) === normalizeAcademicToken(name)) return true;
        if (semanticRole && semanticRole !== 'general') {
          const siblingNode = {
            id: Number(row[0]),
            parentId: pid,
            name: String(row[1] || ''),
            nodeType: String(row[2] || 'general'),
            keywords: String(row[3] || ''),
          };
          const siblingRole = inferFolderSemanticRole(siblingNode);
          if (siblingRole === semanticRole || siblingRole === 'general') {
            return doesFolderMatchFacet(siblingNode, semanticRole, name, { allowPartialDoctor: false }) >= 8;
          }
        }
        return false;
      });
    };

    const existing = await findSibling();
    if (existing) return Number(existing[0]);

    try {
      const id = Number(await addFolder(db, pid, name, nodeType, 0));
      createdFolders.push({ id, name, nodeType, parentId: pid });
      return id;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/unique|constraint/i.test(msg)) {
        const retryExisting = await findSibling();
        if (retryExisting) return Number(retryExisting[0]);
      }
      throw err;
    }
  };

  if (currentYearId) {
    await ensureChild(currentYearId, 'الفصل الأول', 'term');
    await ensureChild(currentYearId, 'الفصل الثاني', 'term');
  }

  if (currentSubjectId) {
    const theoryId = await ensureChild(currentSubjectId, 'النظري', 'theory');
    const practicalId = await ensureChild(currentSubjectId, 'العملي', 'practical');
    const presenterAncestors = ancestorNodes
      .filter((row) => ['doctor', 'content_provider'].includes(inferFolderSemanticRole({ id: row?.[0], nodeType: row?.[1], name: row?.[2] })))
      .reverse();
    for (const presenter of presenterAncestors) {
      const presenterName = String(presenter?.[2] || '').trim();
      const presenterType = inferFolderSemanticRole({ id: presenter?.[0], nodeType: presenter?.[1], name: presenterName });
      if (!presenterName) continue;
      await ensureChild(theoryId, presenterName, presenterType);
      await ensureChild(practicalId, presenterName, presenterType);
    }
  }

  for (const seg of segments) {
    const rawName = typeof seg === 'string' ? seg : seg?.name;
    const nodeType = (typeof seg === 'object' && seg?.nodeType) ? String(seg.nodeType).toLowerCase() : 'general';
    const cleanName = String(rawName ?? '').trim();
    if (!cleanName) continue;

    if (nodeType === 'theory' || nodeType === 'practical') {
      // Every subject must expose both teaching branches, even if the first
      // uploaded resource belongs to only one of them.
      const theoryId = await ensureChild(currentParentId, 'النظري', 'theory');
      const practicalId = await ensureChild(currentParentId, 'العملي', 'practical');
      currentTeachingModeId = nodeType === 'theory' ? theoryId : practicalId;
      currentParentId = currentTeachingModeId;
      continue;
    }

    if (['doctor', 'content_provider'].includes(nodeType)) {
      const presenterParentId = currentTeachingModeId || currentParentId;
      const presenterId = await ensureChild(presenterParentId, cleanName, nodeType);
      currentParentId = presenterId;
      if (currentSubjectId) {
        const subjectChildren = await all(
          db,
          'SELECT id, name, node_type FROM folders WHERE parent_id = ?',
          [currentSubjectId],
        ).catch(() => []);
        const modeRows = subjectChildren.filter((r) =>
          ['theory', 'practical'].includes(inferFolderSemanticRole({ id: r[0], name: r[1], nodeType: r[2] })),
        );
        for (const modeRow of modeRows) {
          const siblingModeId = Number(modeRow[0]);
          if (siblingModeId === presenterParentId) continue;
          await ensureChild(siblingModeId, cleanName, nodeType);
        }
      }
      continue;
    }

    const childId = await ensureChild(currentParentId, cleanName, nodeType);
    currentParentId = childId;
    if (nodeType === 'year') {
      currentYearId = childId;
      await ensureChild(currentYearId, 'الفصل الأول', 'term');
      await ensureChild(currentYearId, 'الفصل الثاني', 'term');
    }
    if (nodeType === 'subject') {
      currentSubjectId = childId;
      currentTeachingModeId = null;
      // Create both required teaching branches whenever a new/existing subject
      // enters an owner-approved hierarchy, even before its first resource is filed.
      await ensureChild(currentSubjectId, 'النظري', 'theory');
      await ensureChild(currentSubjectId, 'العملي', 'practical');
    }


  }

  if (createdFolders.length > 0) {
    await recordContentManagerAudit(db, {
      actorId: Number(ownerId),
      actorRole: 'owner',
      action: 'owner_structure.create_hierarchy',
      targetType: 'folder',
      targetId: currentParentId,
      details: { createdFolders },
    });
  }

  return { leafFolderId: currentParentId, createdFolders };
}
export async function ownerRenameAcademicFolder(
  db,
  env,
  { ownerId, actorRole = 'owner', folderId, newName },
) {
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: 'rename_academic_folder',
    actorRole,
    target: folderId,
  });
  const clean = String(newName ?? '').trim();
  if (!clean) throw new Error('Folder name cannot be empty');
  await updateFolderName(db, Number(folderId), clean);
  await recordContentManagerAudit(db, {
    actorId: Number(ownerId),
    actorRole: 'owner',
    action: 'owner_structure.rename_folder',
    targetType: 'folder',
    targetId: folderId,
    details: { newName: clean },
  });
  return true;
}

export async function ownerDeleteAcademicFolder(
  db,
  env,
  { ownerId, actorRole = 'owner', folderId },
) {
  await assertOwnerStructureAuthorization(db, ownerId, env, {
    operation: 'delete_academic_folder',
    actorRole,
    target: folderId,
  });
  const fid = Number(folderId);
  await run(db, 'DELETE FROM folders WHERE id = ?', [fid]);
  await recordContentManagerAudit(db, {
    actorId: Number(ownerId),
    actorRole: 'owner',
    action: 'owner_structure.delete_folder',
    targetType: 'folder',
    targetId: fid,
  });
  return true;
}

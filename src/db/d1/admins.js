import { all, get, run } from './core.js';
import {
  PERMISSION_KEYS,
  ROLE_ASSIGNABLE,
  ROLE_PERMISSION_PRESETS,
  defaultPermissions,
  permissionsFromString,
  permissionsToString,
} from '../../constants.js';

export const OWNER_ONLY_PERMISSION_KEYS = Object.freeze([
  'can_admins',
  'can_archive',
  'can_settings',
  'can_visibility',
  'can_ai',
]);

export const SECONDARY_ADMIN_PERMISSION_KEYS = Object.freeze(
  PERMISSION_KEYS.filter((k) => !OWNER_ONLY_PERMISSION_KEYS.includes(k)),
);

function resolveConfiguredOwnerId(env = {}) {
  const parsed = Number.parseInt(
    String(env?.PLATFORM_OWNER_ID || env?.ADMIN_ID || '').trim(),
    10,
  );
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export async function getAdminRecord(db, id) {
  const r = await get(
    db,
    'SELECT telegram_id,username,added_at,role,permissions FROM admins WHERE telegram_id=?',
    [Number(id)],
  );
  if (!r) return null;
  return {
    telegram_id: r[0],
    username: r[1],
    added_at: r[2],
    role: r[3] || 'admin',
    permissions: permissionsFromString(r[4]),
  };
}

export async function isAdmin(db, id) {
  const r = await get(
    db,
    "SELECT role FROM admins WHERE telegram_id=? AND (role IS NULL OR role!='none')",
    [Number(id)],
  );
  return Boolean(r);
}

export async function isOwner(db, id) {
  const r = await get(
    db,
    "SELECT role FROM admins WHERE telegram_id=? AND role='owner'",
    [Number(id)],
  );
  return Boolean(r);
}

export async function hasPermission(db, id, key) {
  if (!PERMISSION_KEYS.includes(key)) return false;
  const r = await get(
    db,
    'SELECT role,permissions FROM admins WHERE telegram_id=?',
    [Number(id)],
  );
  if (!r || r[0] === 'none') return false;
  if (r[0] === 'owner') return true;
  return Boolean(permissionsFromString(r[1])[key]);
}

export async function getAdminsFullRecords(db) {
  const rows = await all(
    db,
    'SELECT telegram_id,username,added_at,role,permissions FROM admins ORDER BY CASE WHEN role=\'owner\' THEN 0 WHEN role=\'admin\' THEN 1 WHEN role=\'reviewer\' THEN 2 ELSE 3 END, added_at ASC',
  );
  return rows.map((r) => ({
    telegram_id: r[0],
    username: r[1],
    added_at: r[2],
    role: r[3] || 'admin',
    permissions: permissionsFromString(r[4]),
  }));
}

export async function ensureConfiguredAdmin(db, id, username = null) {
  if (!id || Number(id) <= 0) return false;
  const existing = await get(
    db,
    'SELECT role FROM admins WHERE telegram_id=?',
    [Number(id)],
  );
  if (!existing) {
    await run(
      db,
      'INSERT INTO admins(telegram_id,username,role,permissions) VALUES(?,?,?,?)',
      [Number(id), username, 'owner', permissionsToString(defaultPermissions())],
    );
    return true;
  }
  if (username) {
    await run(db, 'UPDATE admins SET username=? WHERE telegram_id=?', [
      username,
      Number(id),
    ]);
  }
  if (!(await isOwner(db, id))) {
    await run(
      db,
      "UPDATE admins SET role='admin' WHERE role='owner' AND telegram_id!=?",
      [Number(id)],
    );
    await run(
      db,
      "UPDATE admins SET role='owner',permissions=? WHERE telegram_id=?",
      [permissionsToString(defaultPermissions()), Number(id)],
    );
  }
  return true;
}

export function buildSecondaryPresetPermissions(role) {
  const base = { ...(ROLE_PERMISSION_PRESETS[role] || ROLE_PERMISSION_PRESETS.none) };
  for (const ownerKey of OWNER_ONLY_PERMISSION_KEYS) {
    base[ownerKey] = false;
  }
  return base;
}

export async function upsertSubAdmin(db, telegramId, username = null, role = 'admin', env = {}) {
  const targetId = Number(telegramId);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) return { ok: false, reason: 'invalid_id' };
  const safeRole = role === 'reviewer' ? 'reviewer' : 'admin';
  const configuredOwner = resolveConfiguredOwnerId(env);
  if ((configuredOwner && targetId === configuredOwner) || (await isOwner(db, targetId))) {
    return { ok: false, reason: 'cannot_modify_owner' };
  }
  const perms = permissionsToString(buildSecondaryPresetPermissions(safeRole));
  await run(
    db,
    `INSERT INTO admins(telegram_id, username, role, permissions)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = COALESCE(excluded.username, admins.username),
       role = excluded.role,
       permissions = excluded.permissions`,
    [targetId, username, safeRole, perms],
  );
  return { ok: true, targetId, role: safeRole };
}

export async function setAdminRole(db, id, role, env = {}) {
  const targetId = Number(id);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) return false;
  if (!ROLE_ASSIGNABLE.includes(role)) return false;
  const configuredOwner = resolveConfiguredOwnerId(env);
  if ((configuredOwner && targetId === configuredOwner) || (await isOwner(db, targetId))) {
    return false;
  }
  const perms = permissionsToString(buildSecondaryPresetPermissions(role));
  return (
    (
      await run(
        db,
        'UPDATE admins SET role=?,permissions=? WHERE telegram_id=?',
        [role, perms, targetId],
      )
    ).changes > 0
  );
}

export async function deleteAdmin(db, id, env = {}) {
  const targetId = Number(id);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) return false;
  const configuredOwner = resolveConfiguredOwnerId(env);
  if ((configuredOwner && targetId === configuredOwner) || (await isOwner(db, targetId))) {
    return false;
  }
  await run(db, 'DELETE FROM admin_scopes WHERE admin_id = ?', [targetId]).catch(() => {});
  const res = await run(db, 'DELETE FROM admins WHERE telegram_id = ?', [targetId]);
  return Number(res?.changes ?? 0) > 0;
}


import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveDbPath, withDb } from '../db/core.js';
import { TelegramTransport } from '../telegram/client.js';

const EXCLUDES = [
  '.git','node_modules','.wrangler','coverage','backups','.agent_tmp',
  '*.sqlite3','*.sqlite3-wal','*.sqlite3-shm','.env','.env.*'
];

function run(command,args) {
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{stdio:['ignore','pipe','pipe']});
    let stderr=''; child.stderr.on('data',(d)=>{stderr+=d.toString();});
    child.on('error',reject); child.on('close',(code)=>code===0?resolve():reject(new Error(stderr||`command_failed:${code}`)));
  });
}
export async function buildFullBotBundle() {
  const root=process.cwd();
  const temp=await fsp.mkdtemp(path.join(os.tmpdir(),'medbot-full-'));
  const tarPath=path.join(temp,'MEDBOT-FULL.tar');
  const outPath=path.join(temp,'MEDBOT-FULL.tar.gz');
  const dbPath=resolveDbPath();
  const dbName=path.basename(dbPath);
  const snapshotDb=path.join(temp,dbName);
  const manifest={
    format:'medbot-full-deploy-bundle',
    version:1,
    created_at:new Date().toISOString(),
    project:'MEDBOT-JS',
    includes:['source','package configuration','SQLite data','encrypted runtime secret vault','deployment configuration'],
    excludes:EXCLUDES,
    database_path:dbName,
    secret_note:'Runtime secrets are encrypted inside the database. The source BOT_TOKEN is never included; use restore:secrets with OLD_BOT_TOKEN and the destination BOT_TOKEN when changing bot identity.',
    resource_note:'Registered Telegram file_ids remain in the database. Telegram file_ids belong to the current bot and cannot be transferred to another bot; a future resource-export step should upload source files to durable object storage for true cross-bot portability.',
  };
  const resourceDir=path.join(temp,'resources');
  await fsp.mkdir(resourceDir,{recursive:true});
  const resourceResults=[];
  if (process.env.BOT_TOKEN) {
    const bot=new TelegramTransport(process.env.BOT_TOKEN);
    const rows=withDb((db)=>db.prepare('SELECT id,title,file_id,file_type FROM content ORDER BY id ASC').all());
    for (const row of rows) {
      const [id,title,fileId,fileType]=row;
      try {
        const info=await bot.getFile(fileId);
        const size=Number(info?.file_size??0);
        if (size>20*1024*1024) throw new Error('telegram_download_limit_20mb');
        const bytes=await bot.downloadFile(info.file_path);
        const safe=(String(info.file_path||title||id).split('/').pop()||String(id)).replace(/[^A-Za-z0-9._-]/g,'_');
        const filename=`${id}_${safe}`;
        await fsp.writeFile(path.join(resourceDir,filename),bytes);
        resourceResults.push({id,title,file_type:fileType,original_file_id:fileId,path:`resources/${filename}`,included:true,size:bytes.length});
      } catch(error) {
        resourceResults.push({id,title,file_type:fileType,original_file_id:fileId,included:false,error:error.message});
      }
    }
  }
  manifest.resource_files=resourceResults;
  manifest.resource_note='Registered resources are embedded when Telegram permits downloading them (currently up to 20MB per file). Files above that limit are reported as not_embedded; the official Bot API cannot download them from a bot. Included resources must be uploaded again to the destination bot during restore because file_id values belong to the original bot.';
  // SQLite runs in WAL mode in production. VACUUM INTO creates a consistent,
  // self-contained snapshot instead of copying only the main file while a WAL
  // sidecar may still contain committed pages.
  if (fs.existsSync(dbPath)) {
    const db=await import('node:sqlite');
    const connection=new db.DatabaseSync(dbPath);
    try {
      const escaped=snapshotDb.replace(/'/g,"''");
      connection.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      connection.close();
    }
    manifest.database_snapshot='consistent_sqlite_snapshot';
  } else {
    manifest.database_snapshot='not_found';
  }
  await fsp.writeFile(path.join(temp,'BUNDLE-MANIFEST.json'),JSON.stringify(manifest,null,2));
  // Source/config/data. Runtime-only directories and plaintext .env are excluded.
  const excludeArgs=EXCLUDES.flatMap((x)=>['--exclude',x]);
  const excludedDirectoryNames = new Set(['.git', 'node_modules', '.wrangler', 'coverage', 'backups', '.agent_tmp']);
  const sourceEntries = [];
  const collectSourceEntries = async (absoluteDir, relativeDir = '') => {
    const entries = await fsp.readdir(absoluteDir, { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;
      if (excludedDirectoryNames.has(entry.name) || /^\.env(?:\.|$)/i.test(entry.name) || /\.sqlite3(?:-wal|-shm)?$/i.test(entry.name)) continue;
      const absolutePath = path.join(absoluteDir, entry.name);
      if (entry.isDirectory()) {
        await collectSourceEntries(absolutePath, relativePath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        sourceEntries.push(relativePath);
      }
    }
  };
  await collectSourceEntries(root);
  const sourceListPath = path.join(temp, 'SOURCE-FILES.list');
  await fsp.writeFile(sourceListPath, sourceEntries.join('\n') + (sourceEntries.length ? '\n' : ''));
  // Pass a stable file list instead of archiving ".". Parallel test/build jobs
  // may create temporary files and change the root directory mtime while tar runs.
  await run('tar',['-cf',tarPath,...excludeArgs,'-C',root,'-T',sourceListPath]);
  if (fs.existsSync(snapshotDb)) {
    await run('tar',['-rf',tarPath,'-C',temp,dbName]);
  }
  await run('tar',['-rf',tarPath,'-C',temp,'BUNDLE-MANIFEST.json','resources']);
  await run('gzip',['-9','-f',tarPath]);
  await fsp.rename(`${tarPath}.gz`,outPath);
  return {path:outPath, size:(await fsp.stat(outPath)).size, manifest};
}

import { DatabaseSync, backup } from 'node:sqlite';
import { openSync, closeSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const [source, destination] = process.argv.slice(2);
if (!source || !destination || !path.isAbsolute(source) || !path.isAbsolute(destination) || source === destination) {
  throw new Error('用法：node backup.mjs <源数据库绝对路径> <不存在的备份文件绝对路径>');
}
const original = new DatabaseSync(source, { readOnly: true });
let created = false;
try {
  closeSync(openSync(destination, 'wx'));
  created = true;
  await backup(original, destination);
  const copy = new DatabaseSync(destination, { readOnly: true });
  try {
    if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('备份完整性检查失败');
    if (copy.prepare('PRAGMA foreign_key_check').all().length) throw new Error('备份外键检查失败');
  } finally { copy.close(); }
  console.log('备份完成，完整性和外键检查通过。请在独立路径恢复并验证书稿。');
} catch (error) {
  if (created) unlinkSync(destination);
  throw error;
} finally { original.close(); }

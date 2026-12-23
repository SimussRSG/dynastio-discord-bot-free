import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const TARGET_DIRS = ['src', 'tests', 'scripts'];

function collectMjsFiles(dir) {
  const fullDir = path.join(ROOT, dir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const fullPath = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMjsFiles(path.join(dir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      results.push(fullPath);
    }
  }
  return results;
}

const files = TARGET_DIRS.flatMap(collectMjsFiles);
let failed = false;

for (const file of files) {
  const rel = path.relative(ROOT, file);
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    console.error(`[SYNTAX ERROR] ${rel}`);
    console.error(err.stderr?.toString() || err.message);
    failed = true;
    continue;
  }

  const content = fs.readFileSync(file, 'utf8');
  if (/\b(MT|OD|Nz)[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}\b/.test(content)) {
    console.error(`[SECRET CHECK] Potential hardcoded Discord token in ${rel}`);
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}

console.log(`Lint passed (${files.length} ESM files verified).`);

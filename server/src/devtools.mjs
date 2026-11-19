import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path, { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isPathAllowed, resolveAllowedDirectory } from './workspaces.mjs';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
const MAX_DIFF_BYTES = 200 * 1024;
const MAX_EDITOR_FILE_BYTES = 512 * 1024;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_EXPORT_FILES = 250;
const MAX_EXPORT_BYTES = 40 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 4096;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const EXPORT_IGNORED_NAMES = new Set(['node_modules', '.git', 'dist']);

const IGNORED_SEARCH_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.gradle',
]);

const ARTIFACT_MIME_MAP = {
  '.md': { mimeType: 'text/markdown; charset=utf-8', isBinary: false },
  '.txt': { mimeType: 'text/plain; charset=utf-8', isBinary: false },
  '.json': { mimeType: 'application/json; charset=utf-8', isBinary: false },
  '.svg': { mimeType: 'image/svg+xml; charset=utf-8', isBinary: false },
  '.png': { mimeType: 'image/png', isBinary: true },
  '.jpg': { mimeType: 'image/jpeg', isBinary: true },
  '.jpeg': { mimeType: 'image/jpeg', isBinary: true },
  '.webp': { mimeType: 'image/webp', isBinary: true },
};

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isContained(realRoot, realTarget) {
  const normRoot = normalizeCompare(realRoot);
  const normTarget = normalizeCompare(realTarget);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget.startsWith(prefix);
}

function toPosixRel(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  if (!rel || rel === '.') return '';
  return rel.split(path.sep).join('/');
}

function validateRelativeInput(relPath, { allowEmpty = false } = {}) {
  if (relPath === undefined || relPath === null) {
    if (allowEmpty) return '';
    throw createHttpError(400, 'Relative path is required');
  }
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw createHttpError(400, 'Invalid relative path');
  }
  const trimmed = relPath.trim();
  if (!trimmed || trimmed === '.') {
    if (allowEmpty) return '';
    throw createHttpError(400, 'Relative path cannot be empty');
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw createHttpError(403, 'Absolute paths are not allowed');
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '..') {
      throw createHttpError(403, 'Path traversal is not allowed');
    }
  }
  return segments.join(path.sep);
}

function findDeepestExistingAncestor(targetPath, realWorkspace) {
  let current = targetPath;
  const trailing = [];
  while (!existsSync(current)) {
    if (normalizeCompare(current) === normalizeCompare(realWorkspace)) {
      break;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw createHttpError(403, 'Path escapes workspace');
    }
    trailing.unshift(basename(current));
    current = parent;
  }
  const realAncestor = realpathSync(current);
  if (!isContained(realWorkspace, realAncestor)) {
    throw createHttpError(403, 'Path escapes workspace via symlink or junction');
  }
  return trailing.length > 0 ? join(realAncestor, ...trailing) : realAncestor;
}

export function createDevTools({ getAllowedRoots, brainDir } = {}) {
  const resolvedBrainDir = brainDir || join(homedir(), '.gemini', 'antigravity-cli', 'brain');

  function getRoots() {
    return typeof getAllowedRoots === 'function' ? getAllowedRoots() : [];
  }

  function requireWorkspace(workspacePath) {
    const realWorkspace = resolveAllowedDirectory(workspacePath, getRoots());
    if (!realWorkspace) {
      throw createHttpError(403, 'Workspace is not allowed or does not exist');
    }
    return realWorkspace;
  }

  function resolveWorkspaceFile(workspacePath, relPath = '', { mustExist = true, allowRoot = false } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    const cleanedRel = validateRelativeInput(relPath, { allowEmpty: allowRoot });
    const candidate = cleanedRel ? resolve(realWorkspace, cleanedRel) : realWorkspace;

    const relCheck = path.relative(realWorkspace, candidate);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw createHttpError(403, 'Path escapes workspace');
    }

    if (existsSync(candidate)) {
      let realTarget;
      try {
        realTarget = realpathSync(candidate);
      } catch {
        throw createHttpError(404, 'File or directory not found');
      }
      if (!isContained(realWorkspace, realTarget) || !isPathAllowed(realTarget, getRoots())) {
        throw createHttpError(403, 'Target resolves outside allowed workspace');
      }
      return {
        realWorkspace,
        targetPath: realTarget,
        relPath: toPosixRel(realWorkspace, realTarget),
      };
    }

    if (mustExist) {
      throw createHttpError(404, 'File or directory not found');
    }

    const safeTarget = findDeepestExistingAncestor(candidate, realWorkspace);
    return {
      realWorkspace,
      targetPath: safeTarget,
      relPath: toPosixRel(realWorkspace, safeTarget),
    };
  }

  async function runGit(realWorkspace, args) {
    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd: realWorkspace,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      });
      return { stdout: stdout || '', stderr: stderr || '' };
    } catch (err) {
      const stderr = String(err?.stderr || '').trim();
      const stdout = String(err?.stdout || '').trim();
      const detail = stderr || stdout || err?.message || 'Git command failed';
      const wrapped = createHttpError(400, detail);
      wrapped.stderr = stderr;
      wrapped.stdout = stdout;
      wrapped.code = err?.code;
      throw wrapped;
    }
  }

  function parseGitBranchHeader(headerLine) {
    const body = headerLine.replace(/^##\s*/, '');
    let branch = null;
    let upstream = null;
    let ahead = 0;
    let behind = 0;

    const unbornMatch = body.match(/^No commits yet on (.+)$/i) || body.match(/^Initial commit on (.+)$/i);
    if (unbornMatch) {
      return { branch: unbornMatch[1].trim(), upstream: null, ahead: 0, behind: 0 };
    }

    if (body.startsWith('HEAD (no branch)')) {
      return { branch: 'HEAD (detached)', upstream: null, ahead: 0, behind: 0 };
    }

    let refPart = body;
    const bracketMatch = body.match(/\s+\[([^\]]+)\]$/);
    if (bracketMatch) {
      refPart = body.slice(0, bracketMatch.index);
      const aheadMatch = bracketMatch[1].match(/ahead\s+(\d+)/);
      const behindMatch = bracketMatch[1].match(/behind\s+(\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
    }

    const dotsIdx = refPart.indexOf('...');
    if (dotsIdx >= 0) {
      branch = refPart.slice(0, dotsIdx).trim() || null;
      upstream = refPart.slice(dotsIdx + 3).trim() || null;
    } else {
      branch = refPart.trim() || null;
    }

    return { branch, upstream, ahead, behind };
  }

  async function getGitStatus(workspacePath) {
    const realWorkspace = requireWorkspace(workspacePath);
    let stdout;
    try {
      ({ stdout } = await runGit(realWorkspace, ['status', '--porcelain=v1', '-b', '-z']));
    } catch (err) {
      if (/not a git repository/i.test(err.message)) {
        return {
          isGit: false,
          branch: null,
          upstream: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
        };
      }
      throw err;
    }

    const tokens = stdout.split('\0');
    const header = tokens[0] || '';
    const { branch, upstream, ahead, behind } = parseGitBranchHeader(header);

    const staged = [];
    const unstaged = [];
    const untracked = [];

    for (let i = 1; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const filePath = entry.slice(3);

      // In -z mode, rename/copy entries emit an extra NUL-terminated source path.
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        i += 1;
      }

      if (x === '?' && y === '?') {
        untracked.push(filePath);
        continue;
      }
      if (x !== ' ' && x !== '?') {
        staged.push({ path: filePath, status: x });
      }
      if (y !== ' ' && y !== '?') {
        unstaged.push({ path: filePath, status: y });
      }
    }

    return {
      isGit: true,
      branch,
      upstream,
      ahead,
      behind,
      staged,
      unstaged,
      untracked,
    };
  }

  async function getGitDiff(workspacePath, { file, staged = false } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    const args = ['diff', '--no-color'];
    if (staged) args.push('--cached');
    if (file) {
      const resolved = resolveWorkspaceFile(realWorkspace, file, { mustExist: false });
      if (resolved.relPath) {
        args.push('--', resolved.relPath);
      }
    }

    const { stdout } = await runGit(realWorkspace, args);
    const buf = Buffer.from(stdout, 'utf8');
    if (buf.length <= MAX_DIFF_BYTES) {
      return { diff: stdout, truncated: false };
    }
    return {
      diff: buf.subarray(0, MAX_DIFF_BYTES).toString('utf8'),
      truncated: true,
    };
  }

  function validateGitFileList(realWorkspace, files) {
    if (!Array.isArray(files) || files.length === 0) return [];
    const safeFiles = [];
    for (const f of files) {
      const resolved = resolveWorkspaceFile(realWorkspace, f, { mustExist: false });
      if (resolved.relPath) safeFiles.push(resolved.relPath);
    }
    return safeFiles;
  }

  async function stageFiles(workspacePath, files) {
    const realWorkspace = requireWorkspace(workspacePath);
    const safeFiles = validateGitFileList(realWorkspace, files);
    const args = safeFiles.length > 0 ? ['add', '--', ...safeFiles] : ['add', '-A'];
    await runGit(realWorkspace, args);
    return { ok: true };
  }

  async function unstageFiles(workspacePath, files) {
    const realWorkspace = requireWorkspace(workspacePath);
    const safeFiles = validateGitFileList(realWorkspace, files);
    const args = safeFiles.length > 0 ? ['reset', 'HEAD', '--', ...safeFiles] : ['reset', 'HEAD'];
    try {
      await runGit(realWorkspace, args);
    } catch (err) {
      // Unborn HEAD (no commits yet) requires `git rm --cached` instead of `git reset HEAD`.
      if (/ambiguous argument 'HEAD'|unknown revision/i.test(err.message)) {
        const fallbackArgs = safeFiles.length > 0
          ? ['rm', '--cached', '-r', '--', ...safeFiles]
          : ['rm', '--cached', '-r', '.'];
        await runGit(realWorkspace, fallbackArgs);
      } else {
        throw err;
      }
    }
    return { ok: true };
  }

  async function commitChanges(workspacePath, { message, files } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    if (typeof message !== 'string' || !message.trim()) {
      throw createHttpError(400, 'Commit message is required');
    }
    if (Array.isArray(files) && files.length > 0) {
      await stageFiles(realWorkspace, files);
    }
    const { stdout, stderr } = await runGit(realWorkspace, ['commit', '-m', message.trim()]);
    let hash = null;
    try {
      const rev = await runGit(realWorkspace, ['rev-parse', '--short', 'HEAD']);
      hash = rev.stdout.trim() || null;
    } catch {
      hash = null;
    }
    return {
      ok: true,
      output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n'),
      hash,
    };
  }

  async function pushChanges(workspacePath) {
    const realWorkspace = requireWorkspace(workspacePath);
    const { stdout, stderr } = await runGit(realWorkspace, ['push']);
    return {
      ok: true,
      output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n'),
    };
  }

  async function discardChanges(workspacePath, { file } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    if (file) {
      const resolved = resolveWorkspaceFile(realWorkspace, file, { mustExist: false });
      await runGit(realWorkspace, ['checkout', '--', resolved.relPath]);
    } else {
      await runGit(realWorkspace, ['checkout', '--', '.']);
    }
    return { ok: true };
  }

  async function listDirectory(workspacePath, relPath = '') {
    const { realWorkspace, targetPath, relPath: normRel } = resolveWorkspaceFile(workspacePath, relPath, {
      mustExist: true,
      allowRoot: true,
    });
    const dirStat = statSync(targetPath);
    if (!dirStat.isDirectory()) {
      throw createHttpError(400, 'Target path is not a directory');
    }

    const dirEntries = readdirSync(targetPath, { withFileTypes: true });
    const entries = [];

    for (const entry of dirEntries) {
      if (entry.name === '.git') continue;
      const fullEntry = join(targetPath, entry.name);
      let realEntry;
      let st;
      try {
        realEntry = realpathSync(fullEntry);
        if (!isContained(realWorkspace, realEntry)) continue;
        st = statSync(realEntry);
      } catch {
        continue;
      }

      const type = st.isDirectory() ? 'dir' : 'file';
      entries.push({
        name: entry.name,
        relPath: toPosixRel(realWorkspace, fullEntry),
        type,
        size: type === 'file' ? st.size : 0,
        updatedAt: new Date(st.mtimeMs).toISOString(),
      });
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    return { relPath: normRel, entries };
  }

  async function readFileContent(workspacePath, relPath) {
    const { targetPath, relPath: normRel } = resolveWorkspaceFile(workspacePath, relPath, {
      mustExist: true,
      allowRoot: false,
    });
    const st = statSync(targetPath);
    if (!st.isFile()) {
      throw createHttpError(400, 'Target path is not a file');
    }
    if (st.size > MAX_EDITOR_FILE_BYTES) {
      throw createHttpError(413, 'File exceeds 512KB limit');
    }

    const buf = readFileSync(targetPath);
    const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
    if (buf.subarray(0, sniffLen).includes(0)) {
      throw createHttpError(400, 'Binary files cannot be opened in the text editor');
    }

    return {
      relPath: normRel,
      content: buf.toString('utf8'),
      size: st.size,
      updatedAt: new Date(st.mtimeMs).toISOString(),
    };
  }

  async function writeFileContent(workspacePath, relPath, content) {
    if (typeof content !== 'string') {
      throw createHttpError(400, 'File content must be a string');
    }
    const buf = Buffer.from(content, 'utf8');
    if (buf.length > MAX_EDITOR_FILE_BYTES) {
      throw createHttpError(413, 'Content exceeds 512KB limit');
    }

    const { targetPath, relPath: normRel } = resolveWorkspaceFile(workspacePath, relPath, {
      mustExist: false,
      allowRoot: false,
    });

    if (existsSync(targetPath) && statSync(targetPath).isDirectory()) {
      throw createHttpError(400, 'Cannot overwrite a directory');
    }

    const parent = dirname(targetPath);
    mkdirSync(parent, { recursive: true });

    const tmpPath = join(parent, `.${basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
    try {
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }

    return {
      ok: true,
      relPath: normRel,
      size: buf.length,
    };
  }

  async function searchFiles(workspacePath, query = '', limit = 60) {
    const realWorkspace = requireWorkspace(workspacePath);
    const maxResults = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 60));
    const needle = String(query || '').trim().toLowerCase();

    const results = [];
    const visitedDirs = new Set([normalizeCompare(realWorkspace)]);
    const queue = [realWorkspace];

    while (queue.length > 0 && results.length < maxResults) {
      const dir = queue.shift();
      let dirEntries;
      try {
        dirEntries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        if (results.length >= maxResults) break;
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;

        const fullPath = join(dir, entry.name);
        let realEntry;
        let st;
        try {
          const lst = lstatSync(fullPath);
          if (lst.isSymbolicLink()) {
            realEntry = realpathSync(fullPath);
            if (!isContained(realWorkspace, realEntry)) continue;
            st = statSync(realEntry);
          } else {
            realEntry = fullPath;
            st = lst;
          }
        } catch {
          continue;
        }

        if (st.isDirectory()) {
          const key = normalizeCompare(realEntry);
          if (!visitedDirs.has(key)) {
            visitedDirs.add(key);
            queue.push(fullPath);
          }
          continue;
        }

        if (st.isFile()) {
          const rel = toPosixRel(realWorkspace, fullPath);
          if (!needle || rel.toLowerCase().includes(needle)) {
            results.push(rel);
          }
        }
      }
    }

    return results;
  }

  async function saveUpload(workspacePath, { filename, mimeType, base64 } = {}) {
    const realWorkspace = requireWorkspace(workspacePath);
    if (typeof base64 !== 'string' || !base64.trim()) {
      throw createHttpError(400, 'Upload base64 payload is required');
    }

    const stripped = base64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    const estimatedBytes = Math.floor((stripped.length * 3) / 4);
    if (estimatedBytes > MAX_UPLOAD_BYTES + 4) {
      throw createHttpError(413, 'Upload exceeds 10MB limit');
    }

    const buf = Buffer.from(stripped, 'base64');
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw createHttpError(413, 'Upload exceeds 10MB limit');
    }

    const rawBase = basename(String(filename || 'upload.bin'));
    const safeBase = rawBase
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 120) || 'upload.bin';

    const uploadDirInfo = resolveWorkspaceFile(realWorkspace, '.pocket-uploads', {
      mustExist: false,
      allowRoot: false,
    });
    mkdirSync(uploadDirInfo.targetPath, { recursive: true });

    const finalName = `${Date.now()}-${safeBase}`;
    const destPath = join(uploadDirInfo.targetPath, finalName);
    writeFileSync(destPath, buf);

    return {
      ok: true,
      relativePath: `.pocket-uploads/${finalName}`,
      absolutePath: destPath,
      size: buf.length,
      mimeType: typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : 'application/octet-stream',
    };
  }

  function resolveArtifactDir(conversationId) {
    if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) {
      throw createHttpError(400, 'Invalid conversationId');
    }
    const baseReal = existsSync(resolvedBrainDir) ? realpathSync(resolvedBrainDir) : resolve(resolvedBrainDir);
    const convDir = join(baseReal, conversationId);
    if (!existsSync(convDir)) {
      return { baseReal, convDir: null };
    }
    const realConvDir = realpathSync(convDir);
    if (!isContained(baseReal, realConvDir) || !statSync(realConvDir).isDirectory()) {
      throw createHttpError(403, 'Invalid artifact directory');
    }
    return { baseReal, convDir: realConvDir };
  }

  async function listArtifacts(conversationId) {
    const { convDir } = resolveArtifactDir(conversationId);
    if (!convDir) return [];

    const entries = readdirSync(convDir, { withFileTypes: true });
    const artifacts = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const ext = extname(entry.name).toLowerCase();
      const meta = ARTIFACT_MIME_MAP[ext];
      if (!meta) continue;

      const fullPath = join(convDir, entry.name);
      let realFile;
      let st;
      try {
        realFile = realpathSync(fullPath);
        if (!isContained(convDir, realFile)) continue;
        st = statSync(realFile);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      artifacts.push({
        filename: entry.name,
        mimeType: meta.mimeType,
        isBinary: meta.isBinary,
        size: st.size,
        updatedAt: new Date(st.mtimeMs).toISOString(),
      });
    }

    artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return artifacts;
  }

  async function readArtifact(conversationId, filename) {
    if (
      typeof filename !== 'string'
      || !filename
      || filename.includes('\0')
      || filename.includes('/')
      || filename.includes('\\')
      || filename.includes('..')
      || filename.startsWith('.')
    ) {
      throw createHttpError(400, 'Invalid artifact filename');
    }

    const ext = extname(filename).toLowerCase();
    const meta = ARTIFACT_MIME_MAP[ext];
    if (!meta) {
      throw createHttpError(400, 'Unsupported artifact file type');
    }

    const { convDir } = resolveArtifactDir(conversationId);
    if (!convDir) {
      throw createHttpError(404, 'Conversation artifact directory not found');
    }

    const target = join(convDir, filename);
    if (!existsSync(target)) {
      throw createHttpError(404, 'Artifact not found');
    }

    const realTarget = realpathSync(target);
    if (!isContained(convDir, realTarget)) {
      throw createHttpError(403, 'Artifact escapes conversation directory');
    }

    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw createHttpError(404, 'Artifact not found');
    }

    const buf = readFileSync(realTarget);
    return {
      filename,
      mimeType: meta.mimeType,
      isBinary: meta.isBinary,
      content: meta.isBinary ? buf : buf.toString('utf8'),
      size: st.size,
    };
  }

  async function getPackageScripts(workspacePath) {
    const realWorkspace = requireWorkspace(workspacePath);
    const pkgCandidate = join(realWorkspace, 'package.json');
    if (!existsSync(pkgCandidate)) {
      return { ok: true, hasPackageJson: false, scripts: [] };
    }

    const { targetPath } = resolveWorkspaceFile(realWorkspace, 'package.json', {
      mustExist: true,
      allowRoot: false,
    });
    const st = statSync(targetPath);
    if (!st.isFile()) {
      return { ok: true, hasPackageJson: false, scripts: [] };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
    } catch {
      return { ok: true, hasPackageJson: true, scripts: [] };
    }

    const scriptsObj = parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null
      ? parsed.scripts
      : {};
    const scripts = [];
    for (const [name, command] of Object.entries(scriptsObj)) {
      if (typeof command === 'string') {
        scripts.push({ name, command });
      }
    }
    return { ok: true, hasPackageJson: true, scripts };
  }

  async function resolveDownloadFile(workspacePath, filePath) {
    const { targetPath } = resolveWorkspaceFile(workspacePath, filePath, {
      mustExist: true,
      allowRoot: false,
    });
    const st = statSync(targetPath);
    if (!st.isFile()) {
      throw createHttpError(400, 'Target path is not a regular file');
    }
    if (st.size > MAX_DOWNLOAD_BYTES) {
      throw createHttpError(413, 'File exceeds 50MB download limit');
    }
    return {
      fullPath: targetPath,
      filename: basename(targetPath),
      size: st.size,
    };
  }

  function isIgnoredExportSegment(entryName, relPosix) {
    if (EXPORT_IGNORED_NAMES.has(entryName)) return true;
    const norm = relPosix.toLowerCase();
    return norm === 'android/build' || norm.endsWith('/android/build');
  }

  async function createExportZip({ workspacePath, mode = 'changed', subPath = '' } = {}) {
    if (mode !== 'changed' && mode !== 'folder') {
      throw createHttpError(400, 'Export mode must be "changed" or "folder"');
    }
    const realWorkspace = requireWorkspace(workspacePath);
    const items = [];
    let totalBytes = 0;

    if (mode === 'changed') {
      const { stdout } = await runGit(realWorkspace, ['status', '--porcelain=v1', '-z', '-uall']);
      const tokens = stdout.split('\0');
      const seen = new Set();

      for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const x = entry[0];
        const y = entry[1];
        const rel = entry.slice(3);
        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
          i += 1;
        }
        if (x === 'D' || y === 'D') continue;

        let resolved;
        try {
          resolved = resolveWorkspaceFile(realWorkspace, rel, { mustExist: true, allowRoot: false });
        } catch {
          continue;
        }
        const st = statSync(resolved.targetPath);
        if (!st.isFile()) continue;

        const key = normalizeCompare(resolved.targetPath);
        if (seen.has(key)) continue;
        seen.add(key);

        if (items.length >= MAX_EXPORT_FILES) break;
        if (totalBytes + st.size > MAX_EXPORT_BYTES) {
          if (items.length === 0) {
            throw createHttpError(413, 'Export exceeds 40MB size limit');
          }
          break;
        }

        items.push({ sourcePath: resolved.targetPath, relPosix: resolved.relPath });
        totalBytes += st.size;
      }

      if (items.length === 0) {
        throw createHttpError(400, 'No changed files to export');
      }
    } else {
      const { targetPath: baseDir, relPath: baseRel } = resolveWorkspaceFile(
        realWorkspace,
        subPath || '',
        { mustExist: true, allowRoot: true },
      );
      if (!statSync(baseDir).isDirectory()) {
        throw createHttpError(400, 'Export subPath must be a directory');
      }

      const visitedDirs = new Set([normalizeCompare(baseDir)]);
      const queue = [baseDir];

      while (queue.length > 0 && items.length < MAX_EXPORT_FILES) {
        const dir = queue.shift();
        let dirEntries;
        try {
          dirEntries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const entry of dirEntries) {
          if (items.length >= MAX_EXPORT_FILES) break;
          const fullPath = join(dir, entry.name);
          const relFromWs = toPosixRel(realWorkspace, fullPath);
          if (isIgnoredExportSegment(entry.name, relFromWs)) continue;

          let realEntry;
          let st;
          try {
            const lst = lstatSync(fullPath);
            if (lst.isSymbolicLink()) {
              realEntry = realpathSync(fullPath);
              if (!isContained(realWorkspace, realEntry) || !isPathAllowed(realEntry, getRoots())) {
                continue;
              }
              st = statSync(realEntry);
            } else {
              realEntry = fullPath;
              st = lst;
            }
          } catch {
            continue;
          }

          if (st.isDirectory()) {
            const key = normalizeCompare(realEntry);
            if (!visitedDirs.has(key)) {
              visitedDirs.add(key);
              queue.push(fullPath);
            }
            continue;
          }

          if (st.isFile()) {
            if (totalBytes + st.size > MAX_EXPORT_BYTES) {
              if (items.length === 0) {
                throw createHttpError(413, 'Export exceeds 40MB size limit');
              }
              break;
            }
            const relInsideStage = toPosixRel(baseDir, fullPath);
            if (!relInsideStage) continue;
            items.push({ sourcePath: realEntry, relPosix: relInsideStage });
            totalBytes += st.size;
          }
        }
      }

      if (items.length === 0) {
        throw createHttpError(400, baseRel ? `No files to export in "${baseRel}"` : 'No files to export');
      }
    }

    const tmpRoot = mkdtempSync(join(tmpdir(), 'agp-export-'));
    const stageDir = join(tmpRoot, 'stage');
    const cleanWsName = basename(realWorkspace).replace(/[^a-zA-Z0-9._-]/g, '_') || 'workspace';
    const cleanMode = mode === 'changed' ? 'changed' : (basename(subPath || '') || 'folder').replace(/[^a-zA-Z0-9._-]/g, '_');
    const filename = `${cleanWsName}-${cleanMode}.zip`;
    const zipPath = join(tmpRoot, filename);

    function cleanup() {
      try {
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }

    try {
      mkdirSync(stageDir, { recursive: true });
      for (const item of items) {
        const dest = join(stageDir, ...item.relPosix.split('/'));
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(item.sourcePath, dest);
      }

      if (process.platform === 'win32') {
        const srcB64 = Buffer.from(stageDir, 'utf8').toString('base64');
        const dstB64 = Buffer.from(zipPath, 'utf8').toString('base64');
        const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${srcB64}'))
$dst = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${dstB64}'))
[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false)
`;
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        await execFileAsync(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { shell: false, timeout: 30_000, windowsHide: true, encoding: 'utf8' },
        );
      } else {
        await execFileAsync('zip', ['-r', zipPath, '.'], {
          cwd: stageDir,
          shell: false,
          timeout: 30_000,
          encoding: 'utf8',
        });
      }

      return {
        zipPath,
        filename,
        fileCount: items.length,
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  return {
    resolveWorkspaceFile,
    getGitStatus,
    getGitDiff,
    stageFiles,
    unstageFiles,
    commitChanges,
    pushChanges,
    discardChanges,
    listDirectory,
    readFileContent,
    writeFileContent,
    searchFiles,
    saveUpload,
    listArtifacts,
    readArtifact,
    getPackageScripts,
    resolveDownloadFile,
    createExportZip,
  };
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExecAllowEntry, ExecValidateResult } from './exec-plugin.js';

/** Host-selected policy, never derived from model-supplied identity or paths. */
export function socialUploadAllowlist(agentId: string, agentDir: string, entries: ExecAllowEntry[]): ExecAllowEntry[] {
  if (agentId !== 'social') return entries;
  const roots = ['knower', 'social'].map(id => path.join(path.dirname(agentDir), id, 'media'));
  return entries.map(entry => {
    if (entry.bin !== 'agent-browser' || entry.pin?.join(' ') !== '--cdp 9240') return entry;
    return { ...entry, uploadMediaRoots: roots, validate(rest, deps): ExecValidateResult {
      // Only these optional global flags may precede the upload command.
      let i = 0;
      while (i < rest.length) {
        if (rest[i] === '--json') { i++; continue; }
        if (rest[i] === '--session' && /^[A-Za-z0-9._-]{1,32}$/.test(rest[i + 1] ?? '')) { i += 2; continue; }
        break;
      }
      if (rest[i] !== 'upload') return entry.validate ? entry.validate(rest, deps) : {error: 'refused: unsupported browser operation'};
      const args = rest.slice(i + 1);
      if (args.length !== 2 || !/^(?!-)[\s\S]{1,300}$/.test(args[0])) return {error: 'refused: upload expects one selector and one media file (no extra flags)'};
      const file = validateMedia(args[1], roots);
      if (!file) return {error: 'refused: upload requires a real supported media file contained in knower/media or social/media (no symlinks or hardlinks)'};
      return {args: [...rest.slice(0, i), 'upload', args[0], file]};
    }};
  });
}

function validateMedia(input: string, roots: string[]): string | null {
  if (!path.isAbsolute(input) || input.includes('\0') || input.split(path.sep).includes('..')) return null;
  try {
    const file = path.resolve(input);
    const root = roots.find(r => file.startsWith(path.resolve(r) + path.sep));
    if (!root) return null;
    // Reject symlinked roots and every descendant component; do not follow a link outside scope.
    if (fs.realpathSync(root) !== path.resolve(root)) return null;
    let current = path.resolve(root);
    for (const part of path.relative(root, file).split(path.sep)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    }
    const st = fs.statSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > 512 * 1024 * 1024) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const header = Buffer.alloc(16);
    try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
    const ext = path.extname(file).toLowerCase();
    const match = (['.jpg', '.jpeg'].includes(ext) && header.subarray(0, 3).equals(Buffer.from([255,216,255])))
      || (ext === '.png' && header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
      || (ext === '.gif' && /^GIF8[79]a$/.test(header.toString('ascii',0,6)))
      || (ext === '.webp' && header.toString('ascii',0,4) === 'RIFF' && header.toString('ascii',8,12) === 'WEBP')
      || (['.mp4','.mov','.m4v'].includes(ext) && header.toString('ascii',4,8) === 'ftyp')
      || (ext === '.webm' && header.subarray(0,4).equals(Buffer.from([26,69,223,163])));
    return match ? fs.realpathSync(file) : null;
  } catch { return null; }
}

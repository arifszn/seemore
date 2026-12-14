import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cacheDir, resolveContentRoot } from '../src/node/paths.js';

function tmp(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'seemore-paths-')));
}

describe('resolveContentRoot', () => {
  it('uses the folder the command runs in when no dir is given', () => {
    const cwd = tmp();
    expect(resolveContentRoot(cwd)).toBe(realpathSync.native(cwd));
  });

  it('does not probe docs/ or content/ — standing in a repo root means serving the repo root', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs', 'readme.md'), '# docs');
    expect(resolveContentRoot(cwd)).toBe(realpathSync.native(cwd));
  });

  it('resolves an explicit dir against the cwd', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, 'docs'));
    mkdirSync(join(cwd, 'nested/dir'), { recursive: true });
    expect(resolveContentRoot(cwd, 'docs')).toBe(join(realpathSync.native(cwd), 'docs'));
    expect(resolveContentRoot(cwd, './nested/dir')).toBe(join(realpathSync.native(cwd), 'nested/dir'));
  });

  it('canonicalises the result through the filesystem', () => {
    // tmpdir() is a symlink on macOS; the resolved root is the real spelling.
    const dir = tmp();
    expect(resolveContentRoot('/tmp', dir)).toBe(realpathSync.native(dir));
  });
});

describe('cacheDir', () => {
  it('gives each seemore version its own cache, so an upgrade never reuses old pre-bundled deps', () => {
    const root = tmp();
    expect(cacheDir(root, '2.4.1')).not.toBe(cacheDir(root, '2.4.3'));
    expect(cacheDir(root, '2.4.3')).toBe(cacheDir(root, '2.4.3'));
    expect(cacheDir(root, '2.4.3')).not.toBe(cacheDir(tmp(), '2.4.3'));
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Root } from 'fumadocs-core/page-tree';
import { createSource } from '../src/node/content/source.js';
import { scan } from '../src/node/content/scan.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'seemore-tree-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** Names of a tree level, in order, folders included. */
function names(nodes: Root['children']): string[] {
  return nodes.map((node) => String(node.name));
}

function folder(tree: Root, name: string) {
  const node = tree.children.find((child) => child.type === 'folder' && String(child.name) === name);
  if (node === undefined || node.type !== 'folder') throw new Error(`no folder ${name} in ${names(tree.children)}`);
  return node;
}

describe('page tree', () => {
  it('nests directories', async () => {
    const dir = fixture({
      'index.md': '---\ntitle: Home\n---\n',
      'guide/index.md': '---\ntitle: Guide\n---\n',
      'guide/deep/page.md': '---\ntitle: Deep\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    const guide = folder(tree, 'Guide');
    expect(names(guide.children)).toContain('Deep');
  });

  it('honours meta.json order ahead of everything else', async () => {
    const dir = fixture({
      'guide/a.md': '---\ntitle: Alpha\norder: 1\n---\n',
      'guide/b.md': '---\ntitle: Beta\norder: 2\n---\n',
      'guide/c.md': '---\ntitle: Gamma\n---\n',
      'guide/meta.json': JSON.stringify({ title: 'Guide', pages: ['c', 'b', 'a'] }),
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)).toEqual(['Gamma', 'Beta', 'Alpha']);
  });

  it('honours frontmatter order when there is no meta.json', async () => {
    const dir = fixture({
      'guide/a.md': '---\ntitle: Alpha\norder: 3\n---\n',
      'guide/b.md': '---\ntitle: Beta\norder: 1\n---\n',
      'guide/c.md': '---\ntitle: Gamma\norder: 2\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)).toEqual(['Beta', 'Gamma', 'Alpha']);
  });

  it('sorts unordered pages after ordered ones, alphabetically by title', async () => {
    const dir = fixture({
      'guide/z.md': '---\ntitle: Zebra\norder: 1\n---\n',
      'guide/m.md': '---\ntitle: Mango\n---\n',
      'guide/a.md': '---\ntitle: Apple\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)[0]).toBe('Zebra');
  });

  it('falls back to alphabetical order with no ordering hints at all', async () => {
    const dir = fixture({
      'guide/b.md': '---\ntitle: Beta\n---\n',
      'guide/a.md': '---\ntitle: Alpha\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)).toEqual(['Alpha', 'Beta']);
  });

  it('derives a title from the filename when frontmatter has none', async () => {
    const dir = fixture({ 'getting-started.md': '# hi\n' });
    const [page] = scan({ contentRoot: dir }).pages;
    expect(page!.data.title).toBe('Getting Started');
  });

  it('titles a root index page with the site title', async () => {
    const dir = fixture({ 'index.md': '# hi\n' });
    const [page] = scan({ contentRoot: dir, siteTitle: 'My Docs' }).pages;
    expect(page!.data.title).toBe('My Docs');
  });
});

describe('excludes', () => {
  it('skips node_modules, dotfiles, dist and dependency dirs by default', () => {
    const dir = fixture({
      'ok.md': '# ok\n',
      'node_modules/pkg/readme.md': '# no\n',
      'dist/out.md': '# no\n',
      '.hidden/secret.md': '# no\n',
      'venv/lib/pkg/README.md': '# no\n',
      'deps/pkg/README.md': '# no\n',
      'Pods/Pkg/README.md': '# no\n',
      'bower_components/pkg/README.md': '# no\n',
    });
    expect(scan({ contentRoot: dir }).pages.map((p) => p.file)).toEqual(['ok.md']);
  });

  it('scans CHANGELOG like any other markdown file', () => {
    const dir = fixture({ 'CHANGELOG.md': '# changelog\n' });
    expect(scan({ contentRoot: dir }).pages.map((p) => p.file)).toEqual(['CHANGELOG.md']);
  });

  it('appends user excludes rather than replacing the defaults', () => {
    const dir = fixture({
      'ok.md': '# ok\n',
      'drafts/wip.md': '# no\n',
      'node_modules/pkg/readme.md': '# no\n',
    });
    const files = scan({ contentRoot: dir, exclude: ['drafts/**'] }).pages.map((p) => p.file);
    expect(files).toEqual(['ok.md']);
  });

  it('brings back folders the defaults skip when include names them', () => {
    const dir = fixture({
      'ok.md': '# ok\n',
      '.drafts/wip.md': '# wip\n',
      '.drafts/sub/deeper.mdx': '# deeper\n',
      '.drafts/meta.json': '{ "title": "Drafts" }',
      '.drafts/notes.txt': 'not markdown\n',
      'build/notes/a.md': '# a\n',
      '.other/no.md': '# no\n',
    });
    const result = scan({ contentRoot: dir, include: ['.drafts', 'build/notes/**'] });
    expect(result.pages.map((p) => p.file).sort()).toEqual([
      '.drafts/sub/deeper.mdx',
      '.drafts/wip.md',
      'build/notes/a.md',
      'ok.md',
    ]);
    expect(result.pages.find((p) => p.file === '.drafts/wip.md')!.url).toBe('/drafts/wip');
    expect(result.files.some((f) => f.type === 'meta' && f.path === '.drafts/meta.json')).toBe(true);
  });

  it('lets exclude win over include', () => {
    const dir = fixture({
      '.drafts/wip.md': '# wip\n',
      '.drafts/private/secret.md': '# no\n',
    });
    const files = scan({ contentRoot: dir, include: ['.drafts/**'], exclude: ['.drafts/private/**'] }).pages;
    expect(files.map((p) => p.file)).toEqual(['.drafts/wip.md']);
  });

  it('scans a content root that is itself inside a dot folder', () => {
    const dir = fixture({ '.github/docs/index.md': '# hi\n', '.github/docs/guide.md': '# guide\n' });
    const files = scan({ contentRoot: join(dir, '.github', 'docs') }).pages.map((p) => p.file);
    expect(files.sort()).toEqual(['guide.md', 'index.md']);
  });

  it('drops draft pages from a build but keeps them in dev', () => {
    const dir = fixture({ 'a.md': '---\ndraft: true\n---\n' });
    expect(scan({ contentRoot: dir }).pages).toHaveLength(0);
    expect(scan({ contentRoot: dir, includeDrafts: true }).pages).toHaveLength(1);
  });
});

describe('refresh', () => {
  it('picks up a new file without recreating the source', async () => {
    const dir = fixture({ 'a.md': '---\ntitle: A\n---\n' });
    const source = createSource({ contentRoot: dir });
    expect(names((await source.getPageTree()).children)).toEqual(['A']);

    writeFileSync(join(dir, 'b.md'), '---\ntitle: B\n---\n');
    source.refresh();
    expect(names((await source.getPageTree()).children)).toEqual(['A', 'B']);
  });

  it('reflects a frontmatter title change without recreating the source', async () => {
    const dir = fixture({ 'a.md': '---\ntitle: Before\n---\n' });
    const source = createSource({ contentRoot: dir });
    expect(names((await source.getPageTree()).children)).toEqual(['Before']);

    writeFileSync(join(dir, 'a.md'), '---\ntitle: After\n---\n');
    source.refresh();
    expect(names((await source.getPageTree()).children)).toEqual(['After']);
  });
});

describe('index ordering', () => {
  it('puts a directory index ahead of its siblings', async () => {
    const dir = fixture({
      'guide/index.md': '---\ntitle: Guide overview\n---\n',
      'guide/alpha.md': '---\ntitle: Alpha\n---\n',
      'guide/zulu.md': '---\ntitle: Zulu\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)).toEqual(['Guide overview', 'Alpha', 'Zulu']);
  });

  it('lets an explicit order override the index', async () => {
    const dir = fixture({
      'guide/index.md': '---\ntitle: Overview\norder: 2\n---\n',
      'guide/alpha.md': '---\ntitle: Alpha\norder: 1\n---\n',
    });
    const tree = await createSource({ contentRoot: dir }).getPageTree();
    expect(names(folder(tree, 'Guide').children)).toEqual(['Alpha', 'Overview']);
  });
});

describe('icons', () => {
  /** The serialized tree is what the browser renders: icon React elements arrive as SVG HTML. */
  async function serializedIcons(files: Record<string, string>): Promise<Record<string, string | undefined>> {
    const dir = fixture(files);
    const source = createSource({ contentRoot: dir });
    const serialized = (await source.serializeTree()) as { data: string };
    const icons: Record<string, string | undefined> = {};
    const visit = (nodes: { name?: unknown; icon?: string; children?: unknown[] }[]): void => {
      for (const node of nodes) {
        icons[String(node.name)] = node.icon;
        if (node.children) visit(node.children as typeof nodes);
      }
    };
    visit([JSON.parse(serialized.data) as { name?: unknown; icon?: string; children?: unknown[] }]);
    return icons;
  }

  it('resolves frontmatter icon names to Lucide icons instead of leaking the name as text', async () => {
    const icons = await serializedIcons({ 'index.md': '---\ntitle: Home\nicon: Rocket\n---\n' });
    expect(icons.Home).toContain('<svg');
    expect(icons.Home).toContain('lucide-rocket');
  });

  it('resolves a renamed icon by its old name, which lucide keeps only as an alias', async () => {
    const icons = await serializedIcons({ 'index.md': '---\ntitle: Home\nicon: History\n---\n' });
    expect(icons.Home).toContain('<svg');
  });

  it('does not take a non-icon export for an icon', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const name of ['createLucideIcon', 'Icon', 'LucideProvider']) {
        const icons = await serializedIcons({ 'index.md': `---\ntitle: Home\nicon: ${name}\n---\n` });
        expect(icons.Home).toBeUndefined();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('resolves a folder icon from its meta.json', async () => {
    const icons = await serializedIcons({
      'guide/index.md': '---\ntitle: Guide\n---\n',
      'guide/meta.json': JSON.stringify({ title: 'Guide', icon: 'BookOpen' }),
    });
    expect(icons.Guide).toContain('lucide-book-open');
  });

  it('leaves the icon empty for an unknown name rather than rendering the name as text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const icons = await serializedIcons({ 'index.md': '---\ntitle: Home\nicon: NotAnIcon\n---\n' });
      expect(icons.Home).toBeUndefined();
      expect(warn).toHaveBeenCalledWith('[seemore] Unknown icon "NotAnIcon": use a lucide icon name, such as BookOpen.');
    } finally {
      warn.mockRestore();
    }
  });
});

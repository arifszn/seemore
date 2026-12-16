import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { load } from 'cheerio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runBuild } from '../src/cli/build.js';
import { applyTemplate } from '../src/node/prerender/emit.js';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'site');

function read(outDir: string, relative: string): string {
  return readFileSync(join(outDir, relative), 'utf8');
}

/** Every href/src an emitted page contains, ignoring hashes and external URLs. */
function localUrls(html: string): string[] {
  const $ = load(html);
  const urls: string[] = [];
  $('[href], [src]').each((_, element) => {
    for (const attribute of ['href', 'src']) {
      const value = $(element).attr(attribute);
      if (value === undefined || value === '' || value.startsWith('#')) continue;
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(value)) continue;
      urls.push(value);
    }
  });
  return urls;
}

describe('seemore build', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'seemore-build-'));
    await runBuild({ cwd: FIXTURE, outDir });
  }, 300_000);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it("leaks no path from the build machine's filesystem", () => {
    // A published site is public: the author's directory layout, and usually their username,
    // have no business in it. Dev-only features resolve content-relative paths server-side.
    const root = realpathSync(FIXTURE);
    const leaks = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => readFileSync(path).includes(root));
    expect(leaks).toEqual([]);
  });

  it('ships each page as Markdown for the copy action', () => {
    // `remark-llms` writes the page's Markdown into that page's own compiled module, so the
    // source travels with the chunk the router already loads. Scoped to that one chunk: the
    // assertions below are about this page, not about whatever a vendor chunk happens to say.
    const chunk = readdirSync(join(outDir, 'assets'))
      .filter((name) => name.endsWith('.js'))
      .map((name) => read(outDir, join('assets', name)))
      // Held in a template literal, so its fences arrive escaped.
      .map((code) => code.replaceAll('\\`', '`'))
      .find((code) => code.includes('Install it, point it at a folder, done.'));

    expect(chunk).toBeDefined();
    // The fence stays a fence: the copy predates the plugin that rewrites it to <Mermaid>.
    expect(chunk).toContain('```mermaid');
    // Frontmatter is metadata, and never reaches the copy.
    expect(chunk).not.toContain('order: 1');
  });

  it('emits one directory-style HTML file per route', () => {
    for (const file of [
      'index.html',
      'getting-started/index.html',
      'guide/index.html',
      'guide/deep-dive/index.html',
      'guide/nested/page/index.html',
      'reference/page/index.html',
      'guía/página-uno/index.html',
      '404.html',
      '200.html',
      '_redirects',
      '.nojekyll',
      'api/search.json',
    ]) {
      expect(existsSync(join(outDir, file)), `missing ${file}`).toBe(true);
    }
  });

  /**
   * The acceptance test. Reading the bytes proves more than a headless browser
   * with JS disabled, and proves it faster.
   */
  it('prerenders a deep route with its full page text in the HTML', () => {
    const $ = load(read(outDir, 'guide/nested/page/index.html'));
    const text = $('article').text();
    expect(text).toContain('NESTED SENTINEL TEXT');
    expect(text).toContain('A page two directories down');
    expect($('h1').text()).toContain('Nested page');
  });

  it('prerenders the root README as the home page', () => {
    const text = load(read(outDir, 'index.html'))('article').text();
    expect(text).toContain('THE FULL PAGE TEXT IS PRESENT');
  });

  it('prerenders a unicode route', () => {
    const text = load(read(outDir, 'guía/página-uno/index.html'))('article').text();
    expect(text).toContain('UNICODE SENTINEL TEXT');
  });

  it('renders the sidebar into every page, so navigation works before hydration', () => {
    const $ = load(read(outDir, 'guide/deep-dive/index.html'));
    const hrefs = $('aside a').map((_, a) => $(a).attr('href')).get();
    expect(hrefs).toContain('/getting-started');
    expect(hrefs).toContain('/guide/deep-dive');
  });

  it('renders GFM tables', () => {
    expect(load(read(outDir, 'guide/deep-dive/index.html'))('article table').length).toBe(1);
  });

  it("renders GitHub's alert syntax as a callout, not a blockquote", () => {
    // `> [!NOTE]` is what repositories actually contain; fumadocs ships `:::note`.
    const $ = load(read(outDir, 'guide/deep-dive/index.html'));
    expect($('article').text()).not.toContain('[!NOTE]');
    expect($('article').text()).toContain('An admonition');
    expect($('article blockquote').length).toBe(0);
  });

  it('highlights code at build time, shipping no highlighter to the browser', () => {
    const $ = load(read(outDir, 'getting-started/index.html'));
    const code = $('article pre code');
    expect(code.length).toBeGreaterThan(0);
    // Shiki emits per-token spans with inline colours; an unhighlighted block has none.
    expect(code.find('span[style]').length).toBeGreaterThan(0);
    expect(code.text()).toContain('export default');
  });

  it('resolves relative markdown links to routes', () => {
    const $ = load(read(outDir, 'guide/index.html'));
    const hrefs = $('article a').map((_, a) => $(a).attr('href')).get();
    expect(hrefs).toContain('/');
  });

  it('resolves wikilinks, and renders a dead one as plain text', () => {
    const $ = load(read(outDir, 'index.html'));
    const hrefs = $('article a').map((_, a) => $(a).attr('href')).get();
    expect(hrefs).toContain('/guide/deep-dive');
    // Ambiguous `[[page]]` resolves to the shallowest match, deterministically.
    expect(hrefs).toContain('/reference/page');
    expect(hrefs).not.toContain(undefined);
    expect($('.seemore-broken-wikilink').text()).toContain('No Such Page');
  });

  it('produces a search index containing every page', () => {
    const index = read(outDir, 'api/search.json');
    for (const url of ['/guide/deep-dive', '/getting-started', '/reference/page']) {
      expect(index).toContain(url);
    }
  });

  it('writes the fallback conventions each host looks for', () => {
    // Netlify and Cloudflare Pages.
    expect(read(outDir, '_redirects')).toContain('/*');
    // Surge.
    expect(read(outDir, '200.html')).toContain('<div id="root">');
  });

  it('keeps GitHub Pages from running the output through Jekyll', () => {
    // Jekyll drops every path beginning with `_`, so without this file a page that builds
    // correctly 404s once deployed.
    expect(existsSync(join(outDir, '.nojekyll'))).toBe(true);
    expect(existsSync(join(outDir, '_internal', 'notes', 'index.html'))).toBe(true);
    expect(load(read(outDir, '_internal/notes/index.html'))('article').text()).toContain(
      'UNDERSCORE SENTINEL TEXT',
    );
  });

  it('inlines a sibling image as a hashed asset', () => {
    const src = load(read(outDir, 'index.html'))('article img').attr('src');
    expect(src).toBeDefined();
    expect(src).toMatch(/^\/assets\/diagram-[\w-]+\.svg$/);
  });

  it('renders a sibling PDF in the browser viewer', () => {
    const $ = load(read(outDir, 'index.html'));
    const embed = $('article embed[type="application/pdf"]');
    expect(embed.length).toBe(1);
    expect(embed.attr('src')).toMatch(/^\/assets\/spec-[\w-]+\.pdf$/);
  });

  it('emits hashed assets rather than referencing source paths', () => {
    const assets = readdirSync(join(outDir, 'assets'));
    expect(assets.some((file) => file.endsWith('.js'))).toBe(true);
    expect(assets.some((file) => file.endsWith('.css'))).toBe(true);
  });
});

describe('the generated index page', () => {
  it('lists every page at / when no index or README claims it', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-toc-'));
    const outDir = join(contentRoot, 'dist');
    writeFileSync(
      join(contentRoot, 'beta.md'),
      '---\ntitle: Beta\ndescription: "The beta docs. Use <b> & co."\n---\n\n# Beta\n',
    );
    // `History` is a renamed lucide icon, kept only as an alias export.
    writeFileSync(join(contentRoot, 'alpha.md'), '---\ntitle: Alpha\nicon: History\n---\n\n# Alpha\n');
    mkdirSync(join(contentRoot, 'guide'));
    writeFileSync(join(contentRoot, 'guide/index.md'), '---\ntitle: Guide overview\n---\n\n# Guide\n');
    writeFileSync(join(contentRoot, 'guide/deep.md'), '---\ntitle: Deep\n---\n\n# Deep\n');
    writeFileSync(join(contentRoot, 'guide/2026-11-17.md'), '# Notes\n');

    const result = await runBuild({ cwd: contentRoot, outDir });

    const $ = load(readFileSync(join(outDir, 'index.html'), 'utf8'));
    // The full shell, sidebar included — the generated page is laid out like any other.
    expect($('aside.seemore-sidebar').length).toBe(1);
    const hrefs = $('article a').map((_, a) => $(a).attr('href')).get();
    // Every page is listed, in the order the sidebar shows.
    expect(hrefs).toEqual(['/alpha', '/beta', '/guide', '/guide/2026-11-17', '/guide/deep']);
    // A folder's index page is its heading's link, not a card of its own.
    expect($('.seemore-overview-section-title a').attr('href')).toBe('/guide');
    const cards = $('.seemore-overview-card').map((_, a) => $(a).attr('href')).get();
    expect(cards).toEqual(['/alpha', '/beta', '/guide/2026-11-17', '/guide/deep']);
    // A description is text: markup in it shows as written instead of becoming elements.
    const betaDescription = $('.seemore-overview-card[href="/beta"] .seemore-overview-card-description');
    expect(betaDescription.text()).toBe('The beta docs. Use <b> & co.');
    expect(betaDescription.find('b').length).toBe(0);
    expect($('article').text()).not.toContain('Page not found');
    // A frontmatter icon sits beside the title; a page without one has none.
    expect($('.seemore-overview-card[href="/alpha"] .seemore-overview-card-title svg').length).toBe(1);
    expect($('.seemore-overview-card[href="/beta"] svg').length).toBe(0);
    // A date-named page reads as a date here; the page itself keeps the title from the file name.
    expect($('.seemore-overview-card[href="/guide/2026-11-17"]').text()).toContain('17 Nov 2026');
    const datePage = load(readFileSync(join(outDir, 'guide/2026-11-17/index.html'), 'utf8'));
    expect(datePage('title').text()).toBe('2026 11 17 · Docs');
    // The generated page is counted with the rest.
    expect(result.routes).toBe(6);

    rmSync(contentRoot, { recursive: true, force: true });
  }, 300_000);

  it('groups folders into sections, folding folders that only hold folders', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-toc-folders-'));
    const outDir = join(contentRoot, 'dist');
    const write = (file: string, text: string): void => {
      mkdirSync(dirname(join(contentRoot, file)), { recursive: true });
      writeFileSync(join(contentRoot, file), text);
    };
    write('intro.md', '# Intro\n');
    write('later.md', '# Later\n');
    write('meta.json', JSON.stringify({ pages: ['intro', 'notes', 'later'] }));
    write('notes/README.md', '---\ntitle: Notes\ndescription: Weekly notes.\n---\n\n# Notes\n');
    write('notes/week-1.md', '# Week 1\n');
    write('notes/archive/2025/q4/retro.md', '# Retro\n');
    write('notes/archive/2024/meta.json', JSON.stringify({ description: 'Last year.' }));
    write('notes/archive/2024/q1/plan.md', '# Plan\n');

    await runBuild({ cwd: contentRoot, outDir });

    const $ = load(readFileSync(join(outDir, 'index.html'), 'utf8'));
    const titles = $('.seemore-overview-section-title')
      .map((_, h) => $(h).text().replace(/\s+/g, ' ').trim())
      .get();
    // "Archive" holds only folders, so it folds into its children's headings; so does "2025".
    // "2024" has a description, so it keeps a section of its own.
    expect(titles).toEqual(['Notes', 'Archive /2024', 'Q1', 'Archive /2025 /Q4']);
    // A README.md leads its folder like an index.md: it is the heading link, and its
    // description is the section's.
    expect($('.seemore-overview-section-title a').attr('href')).toBe('/notes');
    expect($('.seemore-overview-section-description').first().text()).toBe('Weekly notes.');
    // A folder with a description keeps its own section rather than being folded.
    expect($('.seemore-overview-section-description').text()).toContain('Last year.');
    // Without a description, a card shows its address.
    expect($('.seemore-overview-card[href="/intro"] .seemore-overview-card-url').text()).toBe('/intro');
    // Pages after a folder are set apart from it.
    expect($('.seemore-overview-grid-separated .seemore-overview-card').attr('href')).toBe('/later');

    rmSync(contentRoot, { recursive: true, force: true });
  }, 300_000);
});

/** `/sub` and `/sub/...` are both under the base; anything else at the root is a leak. */
function isBased(url: string): boolean {
  if (!url.startsWith('/')) return true;
  return url === '/sub' || url.startsWith('/sub/');
}

describe('base path handling', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'seemore-base-'));
    await runBuild({ cwd: FIXTURE, outDir, base: '/sub/' });
  }, 300_000);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it('leaks no absolute-root URLs into any emitted page', () => {
    const pages = ['index.html', 'guide/index.html', 'guide/nested/page/index.html', '404.html'];
    for (const page of pages) {
      for (const url of localUrls(read(outDir, page))) {
        expect(isBased(url), `${page} leaks ${url}`).toBe(true);
      }
    }
  });

  it('prefixes every internal link with the base', () => {
    const $ = load(read(outDir, 'guide/index.html'));
    const hrefs = $('a[href^="/"]').map((_, a) => $(a).attr('href')).get();
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(isBased(href), `unbased link ${href}`).toBe(true);
  });

  it('points the search index fetch at the based URL', () => {
    // The fetch URL lives in the bundle, not in the markup: the client reads it from
    // `virtual:seemore/config`.
    const bundle = readdirSync(join(outDir, 'assets'))
      .filter((file) => file.endsWith('.js'))
      .map((file) => read(outDir, join('assets', file)))
      .join('');
    expect(bundle).toContain('/sub/api/search.json');
  });

  it('bases the host fallbacks too', () => {
    expect(read(outDir, '_redirects')).toContain('/sub/*');
  });

  it('still prerenders the full page text', () => {
    expect(load(read(outDir, 'guide/nested/page/index.html'))('article').text()).toContain('NESTED SENTINEL TEXT');
  });
});

describe('failure policy', () => {
  it('fails the build on a duplicate slug, listing every colliding file', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-dupe-'));
    writeFileSync(join(contentRoot, 'Deep Dive.md'), '---\ntitle: One\n---\n');
    writeFileSync(join(contentRoot, 'deep-dive.md'), '---\ntitle: Two\n---\n');

    await expect(runBuild({ cwd: contentRoot, outDir: join(contentRoot, 'dist') })).rejects.toThrow(
      /Deep Dive\.md[\s\S]*deep-dive\.md/,
    );
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('fails the build on invalid frontmatter, naming the file and the field', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-frontmatter-'));
    writeFileSync(join(contentRoot, 'bad.md'), '---\ntitle: 42\norder: soon\n---\n');

    await expect(runBuild({ cwd: contentRoot, outDir: join(contentRoot, 'dist') })).rejects.toThrow(
      /bad\.md[\s\S]*order/,
    );
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('fails the build when the content root holds no Markdown at all', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-empty-'));
    await expect(runBuild({ cwd: contentRoot, outDir: join(contentRoot, 'dist') })).rejects.toThrow(
      /No Markdown files found/,
    );
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('only warns about a missing image, because the page is visibly wrong on its own', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-image-'));
    const outDir = join(contentRoot, 'dist');
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n\n![gone](./nope.png)\n');

    await expect(runBuild({ cwd: contentRoot, outDir })).resolves.toMatchObject({ routes: 1 });
    expect(load(readFileSync(join(outDir, 'index.html'), 'utf8'))('article').text()).toContain('Home');
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('fails the build on a page that throws, naming the file and the component', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-render-'));
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');
    writeFileSync(join(contentRoot, 'bad.mdx'), '---\ntitle: Bad\n---\n\n# Bad\n\n<Nope />\n');

    // React replaces a subtree that throws with its Suspense fallback and carries on, so
    // without the prerender check this shipped an empty page and reported success.
    await expect(runBuild({ cwd: contentRoot, outDir: join(contentRoot, 'dist') })).rejects.toThrow(
      /bad\.mdx failed to render[\s\S]*`<Nope>` is not one of the components seemore provides[\s\S]*import it from a local file/,
    );
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('renders a fence in a language Shiki has no grammar for as plain code', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-lang-'));
    const outDir = join(contentRoot, 'dist');
    writeFileSync(
      join(contentRoot, 'index.md'),
      '---\ntitle: Home\n---\n\n# Home\n\n```made-up-lang\nx -> y: depends\n```\n',
    );

    // Without the fallback this throws `Language 'made-up-lang' not found` and the page never renders.
    await expect(runBuild({ cwd: contentRoot, outDir })).resolves.toMatchObject({ routes: 1 });
    expect(load(readFileSync(join(outDir, 'index.html'), 'utf8'))('article pre code').text()).toContain(
      'x -> y: depends',
    );
    rmSync(contentRoot, { recursive: true, force: true });
  });
});

describe('applyTemplate', () => {
  it('treats page content as text, not as a replacement pattern', () => {
    const template = '<html><head><!--seemore-head--></head><body><!--seemore-app--></body></html>';
    // `$&`, `` $` `` and `$1` are substitution patterns to `String.replace`.
    const html = "<p>Use $& in sed, $` for the prefix, and $1 for a group.</p>";

    const out = applyTemplate(template, { html, head: '<title>$&</title>' });

    expect(out).toContain(html);
    expect(out).toContain('<title>$&</title>');
    expect(out).not.toContain('seemore-app');
  });
});

describe('the GitHub Pages base warning', () => {
  const previous = { ...process.env };

  afterAll(() => {
    process.env = previous;
  });

  it('names the exact config line to add, and never guesses the base itself', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-ghpages-'));
    const outDir = join(contentRoot, 'dist');
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');

    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_REPOSITORY = 'someone/my-repo';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    let printed = '';
    try {
      await runBuild({ cwd: contentRoot, outDir });
    } finally {
      // Read the calls before restoring: `mockRestore` clears them.
      printed = warn.mock.calls.map((call) => String(call[0])).join('\n');
      warn.mockRestore();
      delete process.env.GITHUB_ACTIONS;
      delete process.env.GITHUB_REPOSITORY;
    }

    expect(printed).toContain("base: '/my-repo/'");

    // Warned about, never applied: the site still builds at the root.
    const src = load(readFileSync(join(outDir, 'index.html'), 'utf8'))('script[src]').attr('src');
    expect(src?.startsWith('/assets/')).toBe(true);

    rmSync(contentRoot, { recursive: true, force: true });
  });
});

describe('output directory safety', () => {
  it('refuses to build into a directory that contains the project', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-outdir-'));
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');

    // `--out .` would empty the very directory being documented.
    await expect(runBuild({ cwd: contentRoot, outDir: '.' })).rejects.toThrow(/Refusing to build into/);
    await expect(runBuild({ cwd: contentRoot, outDir: '..' })).rejects.toThrow(/Refusing to build into/);

    expect(existsSync(join(contentRoot, 'index.md'))).toBe(true);
    rmSync(contentRoot, { recursive: true, force: true });
  });
});

describe('stylesheet composition', () => {
  it('keeps the fumadocs preset and puts the user stylesheet last', async () => {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-css-'));
    const outDir = join(contentRoot, 'out');
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');
    writeFileSync(join(contentRoot, 'custom.css'), '.seemore-article { --seemore-user-marker: 1; }\n');
    writeFileSync(
      join(contentRoot, 'seemore.config.ts'),
      "export default { title: 'Themed', theme: 'ocean', css: './custom.css' };",
    );

    await runBuild({ cwd: contentRoot, outDir });

    const css = readdirSync(join(outDir, 'assets'))
      .filter((file) => file.endsWith('.css'))
      .map((file) => readFileSync(join(outDir, 'assets', file), 'utf8'))
      .join('');

    // Inlining user CSS above the `@import` chain would silently drop the whole preset.
    expect(css).toContain('--color-fd-background');
    expect(css).toContain('--seemore-user-marker');
    // And it has to land after our own rules, or it cannot override them.
    expect(css.indexOf('--seemore-user-marker')).toBeGreaterThan(css.indexOf('.seemore-header'));

    rmSync(contentRoot, { recursive: true, force: true });
  });
});

describe('a configured favicon', () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
  let contentRoot: string;
  let outDir: string;

  beforeAll(async () => {
    contentRoot = mkdtempSync(join(tmpdir(), 'seemore-favicon-'));
    outDir = join(contentRoot, 'out');
    writeFileSync(join(contentRoot, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');
    writeFileSync(join(contentRoot, 'guide.md'), '---\ntitle: Guide\n---\n\n# Guide\n');
    writeFileSync(join(contentRoot, 'favicon.svg'), SVG);
    writeFileSync(
      join(contentRoot, 'seemore.config.ts'),
      "export default { title: 'Icon', favicon: './favicon.svg', base: '/sub/' };",
    );
    await runBuild({ cwd: contentRoot, outDir });
  }, 300_000);

  afterAll(() => {
    rmSync(contentRoot, { recursive: true, force: true });
  });

  it('is the one icon link on every page, and the file it names is in the output', () => {
    for (const page of ['index.html', 'guide/index.html', '404.html', '200.html']) {
      const icons = load(read(outDir, page))('link[rel="icon"]');
      expect(icons.length, page).toBe(1);
      const href = icons.attr('href') ?? '';
      expect(href, page).toBe('/sub/favicon.svg');
      expect(read(outDir, href.slice('/sub/'.length))).toBe(SVG);
    }
  });

  it('warns, naming the path, and keeps the default icon when the file is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'seemore-favicon-missing-'));
    const out = join(root, 'out');
    writeFileSync(join(root, 'index.md'), '---\ntitle: Home\n---\n\n# Home\n');
    writeFileSync(join(root, 'seemore.config.ts'), "export default { title: 'Icon', favicon: './gone.svg' };");
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runBuild({ cwd: root, outDir: out });
      // Matched by name: on Windows the config folder is the long form of the temp path, not `root`'s short one.
      expect(warn.mock.calls.flat().join('\n')).toMatch(/favicon` was not found: .*gone\.svg/);
      const icons = load(read(out, 'index.html'))('link[rel="icon"]');
      expect(icons.length).toBe(1);
      expect(icons.attr('href')).toMatch(/^data:/);
    } finally {
      warn.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('the code copy button', () => {
  const MARKDOWN = [
    '---',
    'title: Fences',
    '---',
    '',
    '```js',
    'const plain = 1;',
    '```',
    '',
    '```js noCopy',
    'const quiet = 2;',
    '```',
    '',
  ].join('\n');

  /** How many of the page's two fences ended up with a copy button. */
  async function copyButtons(features: string): Promise<number> {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-copy-'));
    const outDir = join(contentRoot, 'out');
    writeFileSync(join(contentRoot, 'index.md'), MARKDOWN);
    writeFileSync(join(contentRoot, 'seemore.config.ts'), `export default { title: 'Fences', features: ${features} };`);

    await runBuild({ cwd: contentRoot, outDir });
    const $ = load(read(outDir, 'index.html'));
    // fumadocs-ui names the button with a visually hidden span, not `aria-label`.
    const count = $('figure button').filter((_, el) => /copy/i.test($(el).attr('aria-label') ?? $(el).text())).length;

    rmSync(contentRoot, { recursive: true, force: true });
    return count;
  }

  it('is on by default, except on the fence that opted out with noCopy', async () => {
    expect(await copyButtons('{}')).toBe(1);
  });

  it('is gone from every fence when the flag is off', async () => {
    expect(await copyButtons("{ 'content.code.copy': false }")).toBe(0);
  });
});

describe('HTML written in a Markdown file', () => {
  /** Renders one content file and returns the emitted page. */
  async function render(name: string, source: string): Promise<string> {
    const contentRoot = mkdtempSync(join(tmpdir(), 'seemore-raw-'));
    const outDir = join(contentRoot, 'out');
    writeFileSync(join(contentRoot, name), source);
    writeFileSync(join(contentRoot, 'seemore.config.ts'), `export default { title: 'Raw' };`);

    await runBuild({ cwd: contentRoot, outDir });
    const html = read(outDir, 'index.html');

    rmSync(contentRoot, { recursive: true, force: true });
    return html;
  }

  // A README's centred header is one raw HTML block to CommonMark, blank-line-free from the
  // opening tag to the closing one. Before `rehype-raw` the whole block was dropped, taking
  // the logo, the badges and the tagline with it — on seemore's own README, among others.
  it('renders a block of HTML, rather than dropping it', async () => {
    const html = await render(
      'index.md',
      [
        '# Title',
        '',
        '<p align="center">',
        '  <img src="https://example.com/logo.png" alt="logo" width="280">',
        '  <h4 align="center">Tagline text</h4>',
        '</p>',
        '',
        'Body paragraph.',
        '',
      ].join('\n'),
    );

    const $ = load(html);
    expect($('img[src="https://example.com/logo.png"]')).toHaveLength(1);
    expect($('h4').text()).toContain('Tagline text');
    expect($('[align="center"]').length).toBeGreaterThan(0);
  });

  it('renders an inline tag as an element, not as bare text', async () => {
    const $ = load(await render('index.md', '# Title\n\nInline <b>bold</b> here.\n'));
    expect($('b').text()).toBe('bold');
  });

  // `rehype-toc` serialises headings to JSX and throws on a `raw` node, which failed the page.
  it('renders HTML inside a heading', async () => {
    const $ = load(await render('index.md', '# Title\n\n### Pick a date, not an <input type="date"> or <domain>\n\nBody.\n'));
    expect($('h3 input[type="date"]')).toHaveLength(1);
    expect($('body').text()).toContain('Body.');
  });

  it.each([
    ['unclosed tag', '### Open <b>bold'],
    ['stray closer', '### Close </span> here'],
    ['comment', '### Title <!-- note --> end'],
    ['only a tag', '### <br>'],
    ['setext', 'Setext <kbd>K</kbd>\n======'],
    ['inside emphasis', '### *em <b>x</b>*'],
    ['in a table', '| a |\n|---|\n| <b>x</b> |'],
    ['in a list', '- item <i>x</i>\n- ## head <u>y</u>'],
    ['in a blockquote', '> ### quoted <code>x</code>'],
    ['with toc-only tag', '### Hidden <b>x</b> [toc]'],
    ['with no-toc tag', '### Skipped <b>x</b> [!toc]'],
  ])('survives heading HTML: %s', async (_name, md) => {
    const $ = load(await render('index.md', `# Title\n\n${md}\n\nBody.\n`));
    expect($('body').text()).toContain('Body.');
  });

  // `.mdx` parses HTML as JSX, so it has no raw nodes to reparse. `rehype-raw` must leave it
  // alone: its tree still carries MDX nodes that a reparse would mangle.
  it('leaves an .mdx page to the JSX parser', async () => {
    const $ = load(await render('index.mdx', '# Title\n\n<Callout>Boxed</Callout>\n\nBody.\n'));
    expect($('body').text()).toContain('Boxed');
    expect($('body').text()).toContain('Body.');
  });
});

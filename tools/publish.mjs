// Publishes a state of the repository (main by default) to GitHub Pages (branch gh-pages).
//
//   npm run publish:pages            # main
//   npm run publish:pages -- <ref>   # another state, for trying things out
//
// The build runs in a clean worktree of its own under .cache/, never in the working folder:
// only what is in Git goes in (no lab/ pages). The checkout takes the LFS files
// (stones, textures, icons) from the local LFS storage; in the result they are real files,
// since Pages does not serve LFS pointers. gh-pages has no .gitattributes on purpose: the
// files lie there as ordinary blobs.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const ref = process.argv[2] ?? 'main';
const work = join(root, '.cache', 'publish');
const src = join(work, 'src');
const site = join(work, 'site');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const run = (cmd, args, cwd, opts = {}) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: cmd === npm && process.platform === 'win32', ...opts });
const out = (args, cwd = root) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const git = (args, cwd = root) => run('git', args, cwd);
const step = (s) => console.log(`\n== ${s}`);

const sha = out(['rev-parse', '--verify', `${ref}^{commit}`]);
const short = sha.slice(0, 7);
const subject = out(['log', '-1', '--format=%s', sha]);
const remote = out(['remote', 'get-url', 'origin']);

function cleanup() {
  for (const dir of [src, site]) {
    if (!existsSync(dir)) continue;
    try { git(['worktree', 'remove', '--force', dir]); } catch { rmSync(dir, { recursive: true, force: true }); }
  }
  git(['worktree', 'prune']);
}

try {
  cleanup();
  mkdirSync(work, { recursive: true });

  step(`Build: ${ref} (${short}) ${subject}`);
  git(['worktree', 'add', '--detach', src, sha]);
  run(npm, ['ci', '--no-audit', '--no-fund'], src);
  run(npm, ['run', 'build'], src);
  const dist = join(src, 'dist');

  step('Check');
  const files = [];
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  })(dist);
  const pointers = files.filter((f) => statSync(f).size < 400 && readFileSync(f, 'latin1').startsWith('version https://git-lfs'));
  if (pointers.length) throw new Error(`LFS pointers instead of files (git lfs pull?):\n${pointers.join('\n')}`);
  const stray = files.filter((f) => /[\\/]lab[\\/]/.test(f.slice(dist.length)));
  if (stray.length) throw new Error(`Unwanted files in the build:\n${stray.join('\n')}`);
  if (!existsSync(join(dist, 'index.html'))) throw new Error('dist/index.html is missing');
  console.log(`${files.length} files, no LFS pointers, no lab/.`);

  step('Prepare gh-pages');
  let remoteHasBranch = true;
  try { git(['fetch', 'origin', '+refs/heads/gh-pages:refs/remotes/origin/gh-pages']); } catch { remoteHasBranch = false; }
  if (remoteHasBranch) git(['worktree', 'add', '--detach', site, 'refs/remotes/origin/gh-pages']);
  else {
    git(['worktree', 'add', '--detach', site, sha]);
    git(['checkout', '--orphan', 'gh-pages-new'], site);
  }
  for (const e of readdirSync(site)) if (e !== '.git') rmSync(join(site, e), { recursive: true, force: true });
  cpSync(dist, site, { recursive: true });
  writeFileSync(join(site, '.nojekyll'), '');
  git(['-c', 'core.autocrlf=false', 'add', '-A'], site);

  if (out(['status', '--porcelain'], site) === '') {
    console.log('Nothing new: gh-pages already holds this state.');
  } else {
    step('Publish');
    git(['-c', 'user.name=' + (out(['config', 'user.name']) || 'swash'), '-c', 'user.email=' + (out(['config', 'user.email']) || 'swash@users.noreply.github.com'),
      'commit', '-q', '-m', `Published: ${short} ${subject}`], site);
    git(['push', 'origin', 'HEAD:refs/heads/gh-pages'], site);
  }

  const m = /github\.com[:/]([^/]+)\/([^/.]+)/.exec(remote);
  if (m) console.log(`\nDone. Address: https://${m[1].toLowerCase()}.github.io/${m[2]}/ (up to date after a minute or two)`);
} finally {
  cleanup();
}

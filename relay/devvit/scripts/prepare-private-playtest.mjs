// Local only. No CLI auth, network, installation, upload or publication.
// Output is intentionally ignored by Git because it contains exact fixture IDs.
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { parsePrivateFixture } from '../.build/private-playtest.js';
import {
  queuePath,
  mailPath,
  installPath,
  previewName,
  closePath,
} from '../.build/private-playtest-menu.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = (v) => JSON.stringify(v, null, 2) + '\n';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const outputRoot = join(repo, '.playtest-build');
export const artifactFiles = Object.freeze([
  'devvit.json',
  'package.json',
  'dist/server/index.cjs',
  'README.txt',
  'fixture-binding.sha256',
]);
export const candidatePackage = (fixture) => ({
  name: fixture.appSlug,
  version: '0.0.1',
  private: true,
  type: 'commonjs',
  dependencies: { '@devvit/web': '0.15.9' },
});

export function candidateConfig(config) {
  const f = parsePrivateFixture(config);
  if (!f) throw Error('valid explicitly enabled private fixture required');
  const raw = {
    $schema: 'https://developers.reddit.com/schema/config-file.v1.json',
    name: f.appSlug,
    server: { dir: 'dist/server', entry: 'index.cjs' },
    permissions: {
      http: { enable: false },
      redis: true,
      reddit: { enable: true, scope: 'moderator', asUser: [] },
      media: false,
      payments: false,
      realtime: false,
      blob: false,
      journeys: false,
      chromeless: false,
      canBypassLinkInterstitial: false,
    },
    menu: {
      items: [
        {
          label: 'QA: Check queue fixture',
          description: 'Verify the fixed synthetic queue post',
          forUserType: 'moderator',
          location: ['subreddit'],
          endpoint: queuePath,
        },
        {
          label: 'QA: Check modmail fixture',
          description: 'Verify the fixed synthetic modmail thread',
          forUserType: 'moderator',
          location: ['subreddit'],
          endpoint: mailPath,
        },
      ],
    },
    triggers: { onAppInstall: installPath },
    forms: { [previewName]: closePath },
    dev: { subreddit: f.subredditName },
  };
  const parsed = parseAppConfigJson(raw, false);
  const p = parsed.permissions;
  if (
    p.http.enable ||
    p.externalEndpoints ||
    p.journeys ||
    p.media ||
    p.payments ||
    p.realtime ||
    p.blob ||
    p.chromeless ||
    p.canBypassLinkInterstitial ||
    p.hideUserFromContext ||
    p.settings ||
    !p.redis ||
    !p.menu ||
    !p.triggers ||
    !p.reddit.enable ||
    p.reddit.asUser.length ||
    Object.keys(parsed.triggers).length !== 1 ||
    Object.keys(parsed.forms ?? {}).length !== 1 ||
    parsed.forms[previewName] !== closePath ||
    parsed.server.externalEndpoints ||
    parsed.post ||
    parsed.scheduler
  )
    throw Error('unexpected SDK config permission');
  return raw;
}

export async function prepareCandidate(configuration) {
  const fixture = parsePrivateFixture(configuration);
  if (!fixture) throw Error('valid explicitly enabled private fixture required');
  const config = candidateConfig(fixture);
  await mkdir(outputRoot, { mode: 0o700, recursive: true });
  if (!(await lstat(outputRoot)).isDirectory()) throw Error('invalid local output directory');
  const dir = await mkdtemp(join(outputRoot, 'candidate-'));
  let bundle;
  try {
    const server = join(dir, 'dist/server');
    await mkdir(server, { recursive: true, mode: 0o700 });
    // Strictly validated JSON literal only. No arbitrary code in configuration.
    const virtual = 'private-playtest-entry';
    const resolved = '\0' + virtual;
    const entrySource =
      'import { startPrivatePlaytestApp } from ' +
      JSON.stringify(join(repo, '.build/private-playtest-app.js')) +
      ';\n' +
      'startPrivatePlaytestApp(' +
      JSON.stringify(fixture) +
      ');\n';
    bundle = await rolldown({
      input: virtual,
      cwd: repo,
      platform: 'node',
      plugins: [
        {
          name: 'private-playtest-entry',
          resolveId(id) {
            if (id === virtual) return resolved;
          },
          load(id) {
            if (id === resolved) return entrySource;
          },
        },
      ],
      external: (id) => id.startsWith('node:') || builtinModules.includes(id),
      onwarn(warning, defaultHandler) {
        // Unresolved packages would make the .cjs unsuitable for a serverless
        // app. Do not silently externalize imports. Other warnings are surfaced.
        if (warning.code === 'UNRESOLVED_IMPORT') throw Error('unresolved server dependency');
        defaultHandler(warning);
      },
    });
    const output = await bundle.write({
      dir: server,
      format: 'cjs',
      entryFileNames: 'index.cjs',
      codeSplitting: false,
      sourcemap: false,
      minify: false,
    });
    if (
      output.output.length !== 1 ||
      output.output[0].type !== 'chunk' ||
      output.output[0].fileName !== 'index.cjs' ||
      output.output[0].imports.some(
        (id) => !id.startsWith('node:') && !builtinModules.includes(id),
      ) ||
      output.output[0].dynamicImports.length
    )
      throw Error('server bundle not a single self-contained CommonJS entry');
    await bundle.close();
    bundle = undefined;
    await writeFile(join(dir, 'devvit.json'), json(config), { mode: 0o600, flag: 'wx' });
    await writeFile(join(dir, 'package.json'), json(candidatePackage(fixture)), {
      mode: 0o600,
      flag: 'wx',
    });
    const notice =
      [
        'Private synthetic playtest candidate, not a registered or installed app.',
        'Do not upload, publish or playtest until the operator confirms the dedicated private',
        'subreddit, app slug, exact seed IDs, account access and current Reddit requirements.',
        'Use the repository playtest runbook; never run the server on a public listener.',
        'The compiled bundle contains private test fixture IDs; do not commit or share it.',
      ].join('\n') + '\n';
    await writeFile(join(dir, 'README.txt'), notice, { mode: 0o600, flag: 'wx' });
    // Include all canonical seed IDs and the installation epoch in the binding
    // digest, even though devvit.json itself contains only app/subreddit names.
    await writeFile(join(dir, 'fixture-binding.sha256'), digest(json(fixture)) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    const manifest = {};
    for (const path of artifactFiles) manifest[path] = digest(await readFile(join(dir, path)));
    await writeFile(join(dir, 'sha256.json'), json(manifest), { mode: 0o600, flag: 'wx' });
    if ((await readdir(server)).join(',') !== 'index.cjs') throw Error('unexpected server file');
    return { directory: dir, manifest };
  } catch (err) {
    try {
      await bundle?.close();
    } catch {
      /* preserve failure */
    }
    // Only remove the freshly created, owned build directory. Never overwrite
    // or remove an existing candidate or the user's actual project.
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function main() {
  if (process.argv.length !== 3)
    throw Error('usage: npm run prepare:playtest -- /path/to/local-fixture.json');
  const f = process.argv[2];
  const s = await lstat(f);
  if (!s.isFile() || s.size > 4096) throw Error('invalid local fixture file');
  // Parse locally, report no config values or source paths on error.
  const result = await prepareCandidate(JSON.parse(await readFile(f, 'utf8')));
  console.log('Local-only candidate prepared: ' + relative(repo, result.directory));
  console.log('Server SHA-256: ' + result.manifest['dist/server/index.cjs']);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  main().catch(() => {
    console.error('Private playtest build failed; check the runbook and local fixture schema.');
    process.exitCode = 1;
  });

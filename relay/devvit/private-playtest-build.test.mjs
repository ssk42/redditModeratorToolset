import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { candidateConfig, prepareCandidate } from './scripts/prepare-private-playtest.mjs';
import {
  queuePath,
  mailPath,
  installPath,
  previewName,
  closePath,
} from './.build/private-playtest-menu.js';

const config = Object.freeze({
  enabled: true,
  appSlug: 'qa-app',
  installationKey: 'qa-install',
  epoch: 'qa-v1',
  subredditId: 't5_fixture',
  subredditName: 'Fixture',
  queuePostId: 't3_seed',
  mailConversationId: 'mailseed',
});
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('pinned Devvit config exactly matches the private two-menu + close/installation routes', () => {
  const raw = candidateConfig(config),
    parsed = parseAppConfigJson(raw, false);
  assert.equal(parsed.name, config.appSlug);
  assert.equal(parsed.dev.subreddit, config.subredditName);
  assert.deepEqual(parsed.server, { dir: 'dist/server', entry: 'index.cjs' });
  assert.deepEqual(
    parsed.menu.items.map(({ endpoint, forUserType, location }) => ({
      endpoint,
      forUserType,
      location,
    })),
    [
      { endpoint: queuePath, forUserType: 'moderator', location: ['subreddit'] },
      { endpoint: mailPath, forUserType: 'moderator', location: ['subreddit'] },
    ],
  );
  assert.deepEqual(parsed.triggers, { onAppInstall: installPath });
  assert.deepEqual(parsed.forms, { [previewName]: closePath });
  assert.deepEqual(parsed.permissions.http, { enable: false, domains: [] });
  assert.equal(parsed.permissions.externalEndpoints, false);
  assert.equal(parsed.permissions.redis, true);
  assert.equal(parsed.permissions.reddit.enable, true);
  assert.deepEqual(parsed.permissions.reddit.asUser, []);
  assert.equal(parsed.scheduler, undefined);
  assert.equal(parsed.post, undefined);
});
test('invalid/disabled local config neither generates nor relaxes the scope', async () => {
  for (const invalid of [
    null,
    { ...config, enabled: false },
    { ...config, token: 'PRIVATE' },
    { ...config, appSlug: '../foo' },
  ]) {
    assert.throws(() => candidateConfig(invalid), /explicitly enabled/);
    await assert.rejects(prepareCandidate(invalid), /explicitly enabled/);
  }
});
test('reproducible isolated output: same input same hashes, complete CJS, no path or live credentials', async () => {
  const a = await prepareCandidate(config);
  let b;
  try {
    b = await prepareCandidate(config);
    assert.notEqual(a.directory, b.directory);
    assert.deepEqual(a.manifest, b.manifest);
    for (const c of [a, b]) {
      assert.ok(c.directory.startsWith(resolve('.playtest-build') + '/candidate-'));
      assert.equal((await stat(c.directory)).mode & 0o777, 0o700);
      assert.deepEqual((await readdir(c.directory)).sort(), [
        'README.txt',
        'devvit.json',
        'dist',
        'fixture-binding.sha256',
        'package.json',
        'sha256.json',
      ]);
      assert.deepEqual(await readdir(join(c.directory, 'dist/server')), ['index.cjs']);
      assert.deepEqual(
        JSON.parse(await readFile(join(c.directory, 'sha256.json'), 'utf8')),
        c.manifest,
      );
      for (const [path, digest] of Object.entries(c.manifest))
        assert.equal(hash(await readFile(join(c.directory, path))), digest);
      const server = join(c.directory, 'dist/server/index.cjs');
      const check = spawnSync(process.execPath, ['--check', server], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
      const text = await readFile(server, 'utf8');
      assert.ok(text.includes(queuePath));
      assert.ok(text.includes(mailPath));
      assert.ok(text.includes('markRead: false'));
      assert.ok(!text.includes(c.directory));
      assert.doesNotMatch(text, /private-fixture\.local\.json/);
    }
  } finally {
    await rm(a.directory, { recursive: true, force: true });
    if (b) await rm(b.directory, { recursive: true, force: true });
  }
});

import { ESBuildPack } from '@devvit/build-pack/esbuild/ESBuildPack.js';
import { LOCAL_HOSTNAME } from '@devvit/shared-types/HostnameUtil.js';
import { ACTOR_SRC_PRIMARY_NAME } from '@devvit/shared-types/constants.js';
import {
  assertUiResponse,
  formKeyMap,
  handleUiResponse,
} from '@devvit/build-pack/esbuild/templatizer/blocks.template.js';
import { Devvit } from '@devvit/public-api';
import { UIClient } from '@devvit/public-api/apis/ui/UIClient.js';
import { playtestUiResponse } from './.build/private-playtest-menu.js';
import { queueTitle, queueBody, mailSubject, mailBody } from './.build/private-playtest.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';

test('actual pinned CLI BuildPack admits exact server bytes and only expected actor surfaces', async () => {
  const built = await prepareCandidate(config);
  const tmp = await mkdtemp(join(tmpdir(), 'devvit-build-pack-fixture-'));
  const old = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  const pack = new ESBuildPack({ hostname: LOCAL_HOSTNAME });
  try {
    const raw = JSON.parse(await readFile(join(built.directory, 'devvit.json'), 'utf8'));
    const parsed = parseAppConfigJson(raw, false);
    const result = await pack.compile({
      config: parsed,
      root: built.directory,
      minify: 'None',
      info: { name: ACTOR_SRC_PRIMARY_NAME, owner: 'fixtureowner', version: '0.0.1' },
    });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.bundles.length, 1);
    const b = result.bundles[0];
    assert.equal(hash(b.server.code), built.manifest['dist/server/index.cjs']);
    assert.equal(b.server.sourceMap, '');
    assert.equal(b.buildInfo.dependencies['@devvit/web'], '0.15.9');
    assert.deepEqual(b.dependencies.provides.map((p) => p.definition.fullName).sort(), [
      'devvit.actor.automation.v1alpha.OnAppInstall',
      'devvit.actor.reddit.ContextAction',
      'devvit.actor.webbit.WebbitServer',
      'devvit.ui.events.v1alpha.UIEventHandler',
    ]);
    const uses = b.dependencies.uses.map((u) => u.typeName ?? '');
    assert.ok(uses.some((x) => x.endsWith('.Moderation')));
    assert.ok(uses.some((x) => x.endsWith('.NewModmail')));
    assert.ok(uses.some((x) => /Redis/i.test(x)));
    assert.ok(
      !uses.some((x) => /\.HTTP$|ExternalEndpoints|Payments|Scheduler|Notifications/.test(x)),
      JSON.stringify(uses),
    );
  } finally {
    await pack.dispose();
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    await rm(tmp, { recursive: true, force: true });
    await rm(built.directory, { recursive: true, force: true });
  }
});
test('actual SDK actor UI transformer turns success into a read-only form and failures into neutral toasts', () => {
  const key = Devvit.createForm({ fields: [] }, async () => {
    throw Error('must not execute form in transformer test');
  });
  formKeyMap[previewName] = key;
  try {
    for (const [source, label, title, body, path] of [
      ['queue', 'Queue', queueTitle, queueBody, queuePath],
      ['modmail', 'Modmail', mailSubject, mailBody, mailPath],
    ]) {
      const r = playtestUiResponse(source, 'verified');
      assert.doesNotThrow(() => assertUiResponse(path, r));
      const ui = new UIClient();
      handleUiResponse(ui, r);
      assert.equal(ui.__effects.length, 1);
      const form = ui.__effects[0].showForm.form;
      assert.equal(form.id, key);
      assert.equal(form.title, label + ' fixture verified');
      assert.equal(form.acceptLabel, 'Close');
      assert.match(form.shortDescription, /completeness remains unknown/);
      assert.deepEqual(
        form.fields.map((f) => [f.fieldId, f.disabled, f.defaultValue.stringValue]),
        [
          ['fixtureTitle', true, title],
          ['fixtureBody', true, body],
        ],
      );
      assert.equal(form.fields[1].fieldConfig.paragraphConfig.lineHeight, 3);
      for (const status of ['denied', 'not-configured', 'unavailable']) {
        const response = playtestUiResponse(source, status);
        assert.doesNotThrow(() => assertUiResponse(path, response));
        const errorUi = new UIClient();
        handleUiResponse(errorUi, response);
        assert.equal(errorUi.__effects.length, 1);
        assert.ok(errorUi.__effects[0].showToast.toast.text);
        assert.doesNotMatch(errorUi.__effects[0].showToast.toast.text, /empty|fixture verified/);
        assert.equal(errorUi.__effects[0].showForm, undefined);
      }
    }
    // Close response is accepted by the real actor and produces no UI effect.
    const ui = new UIClient();
    assertUiResponse(closePath, {});
    handleUiResponse(ui, {});
    assert.equal(ui.__effects.length, 0);
  } finally {
    delete formKeyMap[previewName];
  }
});

import { verifyCandidate } from './scripts/verify-private-playtest.mjs';
import { writeFile, unlink, symlink } from 'node:fs/promises';
test('candidate preflight checks independent config, exact contents and dangerous CLI overrides', async () => {
  const built = await prepareCandidate(config);
  try {
    assert.deepEqual(await verifyCandidate(built.directory, config, {}), {
      serverSha: built.manifest['dist/server/index.cjs'],
    });
    for (const env of [{ DEVVIT_APP_NAME: 'other-app' }, { DEVVIT_SUBREDDIT: 'other' }])
      await assert.rejects(verifyCandidate(built.directory, config, env), /clear Devvit/);
    await assert.rejects(
      verifyCandidate(built.directory, { ...config, subredditName: 'Other' }, {}),
      /configuration mismatch/,
    );
    for (const changed of [
      { queuePostId: 't3_other' },
      { mailConversationId: 'other' },
      { epoch: 'qa-v2' },
      { installationKey: 'other' },
      { subredditId: 't5_other' },
    ])
      await assert.rejects(
        verifyCandidate(built.directory, { ...config, ...changed }, {}),
        /configuration mismatch/,
      );
    await assert.rejects(verifyCandidate(resolve('.'), config, {}), /not a generated/);
    const extra = join(built.directory, '.env');
    await writeFile(extra, 'DEVVIT_SUBREDDIT=other\n');
    await assert.rejects(verifyCandidate(built.directory, config, {}), /unexpected files/);
    await unlink(extra);
    const note = join(built.directory, 'README.txt'),
      original = await readFile(note);
    await writeFile(note, 'tampered');
    await assert.rejects(verifyCandidate(built.directory, config, {}), /hash mismatch/);
    await unlink(note);
    await symlink(join(built.directory, 'package.json'), note);
    await assert.rejects(verifyCandidate(built.directory, config, {}), /hash mismatch/);
    await unlink(note);
    await writeFile(note, original);
    assert.deepEqual(await verifyCandidate(built.directory, config, {}), {
      serverSha: built.manifest['dist/server/index.cjs'],
    });
  } finally {
    await rm(built.directory, { recursive: true, force: true });
  }
});

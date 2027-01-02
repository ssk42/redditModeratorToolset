// Local-only preflight for an *untouched* generated candidate. The manifest
// catches accidental changes, not a malicious rewrite of both data and hashes.
// Regenerate from reviewed source before any future authorized private upload.
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parsePrivateFixture } from '../.build/private-playtest.js';
import {
  artifactFiles,
  candidateConfig,
  candidatePackage,
  outputRoot,
} from './prepare-private-playtest.mjs';

const json = (v) => JSON.stringify(v, null, 2) + '\n';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const exactNames = (actual, expected) =>
  actual.length === expected.length && expected.every((k) => actual.includes(k));

export async function verifyCandidate(directory, configuration, env = process.env) {
  const fixture = parsePrivateFixture(configuration);
  if (!fixture) throw Error('invalid private fixture');
  // The pinned CLI checks these before the config and even its subreddit arg.
  if (env.DEVVIT_APP_NAME?.trim() || env.DEVVIT_SUBREDDIT?.trim())
    throw Error('clear Devvit app/subreddit environment overrides');
  const dir = resolve(directory);
  if (
    dirname(dir) !== outputRoot ||
    !/^candidate-[A-Za-z0-9]+$/.test(basename(dir)) ||
    !(await lstat(outputRoot)).isDirectory() ||
    !(await lstat(dir)).isDirectory() ||
    (await realpath(dir)) !== dir
  )
    throw Error('not a generated local candidate');
  if (
    !exactNames(await readdir(dir), [
      'README.txt',
      'devvit.json',
      'dist',
      'fixture-binding.sha256',
      'package.json',
      'sha256.json',
    ]) ||
    !(await lstat(join(dir, 'dist'))).isDirectory() ||
    !exactNames(await readdir(join(dir, 'dist')), ['server']) ||
    !(await lstat(join(dir, 'dist/server'))).isDirectory() ||
    !exactNames(await readdir(join(dir, 'dist/server')), ['index.cjs'])
  )
    throw Error('candidate contains unexpected files');
  const manifestPath = join(dir, 'sha256.json');
  if (!(await lstat(manifestPath)).isFile()) throw Error('invalid candidate manifest');
  const hashes = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (
    !hashes ||
    typeof hashes !== 'object' ||
    Array.isArray(hashes) ||
    !exactNames(Object.keys(hashes), artifactFiles)
  )
    throw Error('invalid candidate manifest');
  for (const path of artifactFiles) {
    const p = join(dir, path);
    if (
      !(await lstat(p)).isFile() ||
      !/^[a-f0-9]{64}$/.test(hashes[path]) ||
      digest(await readFile(p)) !== hashes[path]
    )
      throw Error('candidate hash mismatch');
  }
  if (
    (await readFile(join(dir, 'devvit.json'), 'utf8')) !== json(candidateConfig(fixture)) ||
    (await readFile(join(dir, 'package.json'), 'utf8')) !== json(candidatePackage(fixture)) ||
    (await readFile(join(dir, 'fixture-binding.sha256'), 'utf8')) !== digest(json(fixture)) + '\n'
  )
    throw Error('candidate configuration mismatch');
  const check = spawnSync(process.execPath, ['--check', join(dir, 'dist/server/index.cjs')], {
    encoding: 'utf8',
  });
  if (check.status !== 0) throw Error('candidate server syntax invalid');
  return { serverSha: hashes['dist/server/index.cjs'] };
}

async function main() {
  if (process.argv.length !== 4)
    throw Error('usage: npm run verify:playtest -- <candidate directory> <local fixture JSON>');
  const data = process.argv[3],
    s = await lstat(data);
  if (!s.isFile() || s.size > 4096) throw Error('invalid local fixture file');
  const result = await verifyCandidate(process.argv[2], JSON.parse(await readFile(data, 'utf8')));
  console.log('Candidate hashes and exact private-scope configuration verified locally.');
  console.log('Server SHA-256: ' + result.serverSha);
  console.log('No Reddit account, registration, or installation has been checked.');
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  main().catch((err) => {
    if (err instanceof Error && err.message === 'clear Devvit app/subreddit environment overrides')
      console.error('Unset DEVVIT_APP_NAME and DEVVIT_SUBREDDIT before verifying.');
    else console.error('Candidate verification failed. Regenerate it from reviewed source.');
    process.exitCode = 1;
  });

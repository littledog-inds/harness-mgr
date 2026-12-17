import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GITIGNORE_PATH = path.join(REPO_ROOT, '.gitignore');

const HARDENED_PATTERNS = [
  '.hermes.md',
  '.metadata_never_index',
  '.gitignore.tokenade-original',
  'AGENTS.override.md',
  'CLAUDE.override.md',
  '*.override.md',
  'auth.json',
  'oauth_creds.json',
  '*credentials*.json',
];

function gitEnv(globalConfigPath) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    XDG_CONFIG_HOME: path.dirname(globalConfigPath),
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function runRepoGit(cwd, args, input) {
  return spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function runGit(cwd, globalConfigPath, args, input) {
  return spawnSync('git', ['-c', 'core.excludesfile=', ...args], {
    cwd,
    input,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: gitEnv(globalConfigPath),
  });
}

function withIsolatedGitRepo(gitignoreContent, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-gitignore-1009-'));
  try {
    // Use an empty regular file rather than os.devNull: on Windows os.devNull is
    // "\\.\nul", which Git for Windows rejects with "unable to access '\\.\nul': Invalid argument".
    const emptyGitConfig = path.join(tmpRoot, 'empty.gitconfig');
    fs.writeFileSync(emptyGitConfig, '', 'utf8');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir);
    const runIsolatedGit = (args, input) => runGit(repoDir, emptyGitConfig, args, input);
    const init = runIsolatedGit(['init', '-q', '--template=']);
    assert.equal(init.status, 0, init.stderr || init.stdout);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), gitignoreContent, 'utf8');
    return fn(runIsolatedGit);
  } finally {
    rmTemp(tmpRoot);
  }
}

test('#1009: harness-mgr .gitignore includes and enforces hardened ignore patterns without over-matching', () => {
  const content = fs.readFileSync(GITIGNORE_PATH, 'utf8');
  const lines = new Set(content.split(/\r?\n/).map((line) => line.trim()));

  for (const pattern of HARDENED_PATTERNS) {
    assert.ok(lines.has(pattern), `.gitignore must contain pattern "${pattern}"`);
  }

  withIsolatedGitRepo(content, (runIsolatedGit) => {
    const mustIgnore = [
      '.hermes.md',
      'nested/.hermes.md',
      '.metadata_never_index',
      'sub/.metadata_never_index',
      '.gitignore.tokenade-original',
      'AGENTS.override.md',
      'CLAUDE.override.md',
      'CUSTOM.override.md',
      'docs/local.override.md',
      'auth.json',
      'config/auth.json',
      'oauth_creds.json',
      'secrets/oauth_creds.json',
      'credentials.json',
      'google-credentials.json',
      'my_credentials_prod.json',
      'nested/aws-credentials-dev.json',
      '.env',
      '.env.local',
      'private.pem',
      'server.key',
      '.DS_Store',
      'Thumbs.db',
      'desktop.ini',
      'downloaded.Zone.Identifier',
      '.tokenade/index.db',
    ];

    for (const relPath of mustIgnore) {
      const quietRes = runIsolatedGit(['check-ignore', '--no-index', '-q', '--', relPath]);
      assert.equal(quietRes.status, 0, `expected "${relPath}" to be ignored by .gitignore`);
      const verboseRes = runIsolatedGit(['check-ignore', '--no-index', '-v', '--', relPath]);
      assert.equal(verboseRes.status, 0, verboseRes.stderr || verboseRes.stdout);
      assert.ok(
        verboseRes.stdout.includes('.gitignore:') && !verboseRes.stdout.includes(':!'),
        `expected positive .gitignore rule match for "${relPath}", got: ${verboseRes.stdout}`
      );
    }

    const mustNotIgnore = [
      '.env.example',
      '.vscode/extensions.json',
      'package.json',
      'README.md',
      'src/cli.js',
      'src/auth.js',
      'catalog/registry.json',
      'docs/guide.md',
    ];

    for (const relPath of mustNotIgnore) {
      const res = runIsolatedGit(['check-ignore', '--no-index', '-q', '--', relPath]);
      assert.equal(res.status, 1, `expected "${relPath}" NOT to be ignored`);
    }
  });
});

test('#1009: newly added .gitignore patterns cause zero tracked-file regressions', () => {
  const lsRes = runRepoGit(REPO_ROOT, ['ls-files', '-z']);
  assert.equal(lsRes.status, 0, lsRes.stderr || lsRes.stdout);
  const trackedFiles = lsRes.stdout.split('\0').filter(Boolean);
  assert.ok(trackedFiles.length > 0, 'expected tracked files in repository');

  withIsolatedGitRepo(`${HARDENED_PATTERNS.join('\n')}\n`, (runIsolatedGit) => {
    const checkRes = runIsolatedGit(
      ['check-ignore', '--no-index', '-v', '--stdin', '-z'],
      `${trackedFiles.join('\0')}\0`
    );
    // Exit code 1 means none of the tracked files matched the new ignore patterns.
    assert.equal(
      checkRes.status,
      1,
      `expected zero tracked-file regressions from new .gitignore patterns, but matched: ${checkRes.stdout.replace(/\0/g, ' | ')}`
    );
  });
});

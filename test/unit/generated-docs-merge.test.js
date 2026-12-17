import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { generateManPage } from '../../scripts/generate-man.mjs';
import { checkTrustIndex, runGenerateTrustIndexCli } from '../../scripts/generate-trust-index.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

test('#788 independent boundary and CLI edits merge into byte-exact generated docs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm docs merge '));
  t.after(() => rmTemp(root));
  // A fixture commit must use its own index, identity and config, even inside a Git hook.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(root, 'empty.gitconfig');
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', shell: false, windowsHide: true });
  git('init', '--quiet', '-b', 'base');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text eol=lf\n*.js text eol=crlf\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'man'));

  const names = ['alpha', 'beta'];
  function writeSource(name, changed = false) {
    const entries = changed ? [name, `${name}Added`] : [name];
    const declarations = entries.map((symbol) => [
      '/**', ' * @feature network', ` * @boundary Reads ${symbol} metadata.`, ' */', `export function ${symbol}() {}`,
    ].join('\r\n'));
    fs.writeFileSync(path.join(root, 'src', `${name}.js`), declarations.join('\r\n') + '\r\n');
    const metadata = { name, description: `Read ${changed ? 'updated ' : ''}${name} metadata.` };
    fs.writeFileSync(path.join(root, `${name}.json`), JSON.stringify(metadata) + '\n');
  }
  function manual() {
    const specs = names.map((name) => JSON.parse(fs.readFileSync(path.join(root, `${name}.json`), 'utf8')));
    return generateManPage({
      commandSpecs: specs.map(({ name }) => ({ name, allowedFlags: ['--alpha', '--beta'] })),
      flagDescriptions: Object.fromEntries(specs.map(({ name, description }) => [`--${name}`, description])),
    });
  }
  const manPath = path.join(root, 'man', 'hm.1');
  function commitDocs(label) {
    const generated = runGenerateTrustIndexCli([], { repoRoot: root });
    assert.equal(generated.exitCode, 0, generated.stderr);
    fs.writeFileSync(manPath, manual());
    git('add', '.');
    git('commit', '--quiet', '-m', label);
  }

  for (const name of names) writeSource(name);
  commitDocs('Base');
  for (const name of names) {
    git('checkout', '--quiet', '-b', name, 'base');
    writeSource(name, true);
    commitDocs(name);
    const docs = git('diff', '--name-only', 'base', 'HEAD', '--', 'docs', 'man').trim().split(/\r?\n/);
    assert.deepEqual(docs, ['docs/trust-index.md', 'man/hm.1']);
  }

  git('merge', '--quiet', '--no-edit', 'alpha');
  const trust = checkTrustIndex({ repoRoot: root });
  assert.equal(trust.ok, true, trust.errors.join('\n'));
  assert.equal(trust.entryCount, 4);
  const mergedManual = fs.readFileSync(manPath, 'utf8');
  assert.equal(mergedManual, manual());
  for (const name of names) assert.ok(mergedManual.includes(`Read updated ${name} metadata.`));
});

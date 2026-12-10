// Fixture inventory for `hm remote spawn --sandbox` (#443). Every path here is simulated.

const HARNESSES = [
  ['claude', 'Claude Code', 'Anthropic', '2.1.0', '@anthropic-ai/claude-code', 'anthropics/claude-code'],
  ['codex', 'OpenAI Codex CLI', 'OpenAI', '0.100.0', '@openai/codex', 'openai/codex'],
  ['opencode', 'OpenCode', 'Anomaly', '1.0.0', 'opencode-ai', 'sst/opencode'],
];

export function sandboxHarnesses() {
  return HARNESSES.map(([id, name, vendor, version, pkg, githubRepo]) => ({
    id,
    name,
    vendor,
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: version,
    latestVersion: null,
    updateStatus: 'unknown',
    latestSource: { type: 'npm', pkg },
    githubRepo,
    source: 'sandbox fixture',
    activePath: `~/.local/bin/${id}`,
    duplicates: [],
    updateAction: { label: `${id} update`, cmd: id, args: ['update'] },
  }));
}

function utility(id, overrides = {}) {
  return {
    id,
    name: id,
    vendor: 'Community',
    category: 'Utility',
    kind: 'utility',
    type: 'UTIL',
    installed: true,
    version: '1.0.0',
    latestVersion: null,
    outdated: false,
    activePath: `~/.local/bin/${id}`,
    activeDir: '~/.local/bin',
    inPath: true,
    source: 'sandbox fixture',
    bundledByHarnessId: null,
    bundledByHarnessName: null,
    npmPkg: null,
    githubRepo: null,
    homepage: null,
    description: `Sandbox fixture utility ${id}.`,
    worksWith: [],
    worksWithLabel: '',
    install: null,
    installWin: null,
    installMac: null,
    updateAction: null,
    updateWithheldReason: null,
    ...overrides,
  };
}

function bundled(id, harnessId, harnessName, label, activeDir) {
  return utility(id, {
    source: `bundled (${label})`,
    bundledByHarnessId: harnessId,
    bundledByHarnessName: harnessName,
    activeDir,
    activePath: `${activeDir}/${id}`,
    inPath: false,
    updateWithheldReason: `Bundled with ${harnessName}; update ${harnessName} to update this copy.`,
  });
}

function missingInstaller(id, cmd) {
  return utility(id, {
    source: cmd,
    updateWithheldReason: `Installed with ${cmd}, but ${cmd} was not found on PATH.`,
  });
}

const UTILITIES = {
  'bundled-utils': () => [
    bundled('fd', 'pi', 'Pi Coding Agent', 'Pi', '~/.pi/agent/bin'),
    bundled('uv', 'hermes', 'Hermes Agent', 'Hermes', '~/.hermes/bin'),
  ],
  'shadowed-path': () => [
    utility('bat', {
      source: 'system (/usr/local/bin)',
      activeDir: '/usr/local/bin',
      activePath: '/usr/local/bin/bat',
      updateWithheldReason: '/usr/local/bin/bat shadows ~/.cargo/bin/bat on PATH; remove one copy first.',
    }),
    missingInstaller('eza', 'cargo'),
    missingInstaller('jq', 'brew'),
    missingInstaller('delta', 'winget'),
  ],
  'dense-200': () =>
    Array.from({ length: 200 }, (_, i) => {
      const id = `tool-${String(i + 1).padStart(3, '0')}`;
      return utility(id, { version: `1.${i % 20}.0` });
    }),
};

export function sandboxUtilities(scenario) {
  if (Object.hasOwn(UTILITIES, scenario ?? '')) return UTILITIES[scenario]();
  return ['ripgrep', 'fd', 'gh'].map((id) => utility(id, { githubRepo: `sandbox-fixture/${id}` }));
}

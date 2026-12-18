// Deterministic offline fixtures & modal seeders for the UX QA pipeline (#755).
// Builds on scripts/lib/sample-state.mjs without touching host files, PATH, or network.
// Zero runtime dependencies (Node >= 20, ESM).

import { groupMcpServers } from '../../src/ecosystem/mcp.js';
import { createAdvisorModalState } from '../../src/tui/advisor.js';
import { createWelcomeModalState } from '../../src/tui/welcome.js';
import { buildSampleState } from './sample-state.mjs';
import { UX_FIXTURES } from './ux-surfaces.mjs';

export { UX_FIXTURES };

const FIXTURE_SET = new Set(UX_FIXTURES);

/**
 * Create a deterministic 50-item harness list for scroll/digit-cap/stress coverage.
 */
function buildFiftyHarnesses() {
  const vendors = ['Anthropic', 'OpenAI', 'Google', 'Block', 'Nous Research', 'xAI', 'SST', 'Cursor'];
  const categories = ['CLI Agent', 'Multi-Model', 'Autonomous', 'Agent TUI'];
  return Array.from({ length: 50 }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const outdated = idx % 5 === 2;
    const managed = idx % 7 === 4;
    const installedVersion = outdated ? '1.2.0' : '2.0.0';
    const latestVersion = managed ? null : '2.0.0';
    return {
      id: `agent-${num}`,
      name: `Sample Agent ${num}`,
      vendor: vendors[idx % vendors.length],
      category: categories[idx % categories.length],
      installed: true,
      inPath: true,
      installedVersion,
      latestVersion,
      managedByApp: managed ? 'Desktop app' : null,
      updateStatus: managed ? 'managed' : outdated ? 'outdated' : 'up-to-date',
      source: 'native (~/.local/bin)',
      activePath: `~/.local/bin/agent-${num}`,
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 18_000_000 + idx * 1_000_000,
      dataBytes: 2_500_000,
      cacheBytes: 0,
      runtime: { running: idx < 3, pidCount: idx < 3 ? 1 : 0, ramBytes: idx < 3 ? 64_000_000 : 0 },
      duplicates: [],
      updateAction: managed
        ? { label: 'Auto-updates via desktop app', cmd: null, args: [] }
        : { label: `agent-${num} update`, cmd: `agent-${num}`, args: ['update'] },
    };
  });
}

function applyEmptyFixture(state) {
  state.harnesses = state.harnesses.filter((h) => !h.installed);
  state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
  state.artifacts = [];
  state.ecosystem = {
    configs: [],
    mcpServers: [],
    mcpGroups: [],
    skills: [],
    lsps: [],
    rules: [],
  };
  state.doctorDiagnostics = {
    items: [],
    summary: {
      total: 0,
      errors: 0,
      warnings: 0,
      info: 0,
      configsChecked: 0,
      configsInvalid: 0,
      configsSkipped: 0,
      toolchainsReady: 8,
      toolchainsTotal: 8,
      deadPathDirs: 0,
      duplicatePathDirs: 0,
      unprobedPathDirs: 0,
      nativeDoctorTargets: 0,
      byKind: {},
    },
    configSyntax: [],
    pathHygiene: { deadDirs: [], duplicates: [] },
    toolchains: [],
    authPresence: [],
    nativeDoctorTargets: [],
  };
  state.noticeHistory = [];
  state.notice = null;
  state.processInfo = {
    available: true,
    wslVm: { running: false, ramBytes: 0 },
    totalAiRamBytes: 0,
    activeProcesses: [],
  };
  return state;
}

function applyErrorFixture(state) {
  state.errorInboxUnfiled = 2;
  state.notice = {
    level: 'error',
    text: 'Config parse error in ~/.claude.json (line 4: trailing comma)',
  };
  state.doctorDiagnostics = {
    ...state.doctorDiagnostics,
    items: [
      {
        key: 'config-syntax:claude',
        kind: 'config-syntax',
        severity: 'error',
        fixTier: 'auto-fix',
        title: 'Invalid JSON in ~/.claude.json',
        summary: 'Trailing comma at line 4 prevents Claude Code from loading MCP servers',
        path: '~/.claude.json',
        harnessId: 'claude',
      },
      {
        key: 'auth:codex',
        kind: 'auth',
        severity: 'error',
        fixTier: 'manual-guided',
        title: 'Codex CLI authentication expired',
        summary: 'Run codex login or ask an installed agent for guided recovery',
        harnessId: 'codex',
      },
    ],
    summary: {
      ...state.doctorDiagnostics.summary,
      total: 2,
      errors: 2,
      warnings: 0,
      info: 0,
      configsInvalid: 1,
      byKind: { 'config-syntax': 1, auth: 1 },
    },
  };
  return state;
}

function applyFiftyItemFixture(state) {
  const uninstalled = state.harnesses.filter((h) => !h.installed);
  state.harnesses = [...buildFiftyHarnesses(), ...uninstalled];
  return state;
}

function applyBloatedSkillFixture(state) {
  const bloatedSkill = {
    id: 'mega-context-skill',
    name: 'mega-context-skill',
    description: 'Oversized skill with drifted override copies across harnesses',
    path: '~/.agents/skills/mega-context-skill/SKILL.md',
    paths: [
      '~/.agents/skills/mega-context-skill/SKILL.md',
      '~/.claude/skills/mega-context-skill/SKILL.md',
      '~/.codex/skills/mega-context-skill/SKILL.md',
    ],
    scopes: ['Universal', 'Claude Code', 'OpenAI Codex'],
    sizeBytes: 184_320,
    estimatedTokens: 46_080,
    duplicateStatus: 'override',
    copyHashes: [
      { path: '~/.agents/skills/mega-context-skill/SKILL.md', scope: 'Universal', version: '2.1.0', hash: 'aaa11111', lockSource: 'bundled', isSymlink: false, isDanglingSymlink: false },
      { path: '~/.claude/skills/mega-context-skill/SKILL.md', scope: 'Claude Code', version: '1.9.0', hash: 'bbb22222', isSymlink: false, isDanglingSymlink: false },
      { path: '~/.codex/skills/mega-context-skill/SKILL.md', scope: 'OpenAI Codex', version: '2.1.0', hash: 'aaa11111', isSymlink: true, isDanglingSymlink: false },
    ],
  };
  state.ecosystem.skills = [bloatedSkill, ...state.ecosystem.skills];
  state.ecosystem.mcpGroups = groupMcpServers(
    state.ecosystem.mcpServers,
    state.ecosystem.configs.map((c) => c.id)
  );
  // Give the first installed harness duplicate installs so dedupe picker is realistic.
  if (state.harnesses[0]) {
    state.harnesses[0] = {
      ...state.harnesses[0],
      duplicates: [
        { source: 'npm global', activePath: '~/.npm-global/bin/claude', path: '~/.npm-global/bin/claude', version: '2.0.91', role: 'SHADOWED' },
      ],
    };
  }
  state.doctorDiagnostics = {
    ...state.doctorDiagnostics,
    items: [
      {
        key: 'skill-override:mega-context-skill',
        kind: 'skill-override',
        severity: 'warn',
        fixTier: 'auto-fix',
        title: 'Drifted skill override: mega-context-skill (46k tokens)',
        summary: 'Claude Code copy (v1.9.0) diverges from canonical Universal copy (v2.1.0)',
        skill: bloatedSkill,
      },
      ...state.doctorDiagnostics.items,
    ],
    summary: {
      ...state.doctorDiagnostics.summary,
      total: state.doctorDiagnostics.items.length + 1,
      warnings: (state.doctorDiagnostics.summary?.warnings || 0) + 1,
    },
  };
  return state;
}

function applyOutdatedRuntimeFixture(state) {
  state.harnesses = state.harnesses.map((h) => {
    if (h.id === 'claude') {
      return { ...h, installedVersion: '2.0.10', latestVersion: '2.1.337', updateStatus: 'outdated' };
    }
    if (h.id === 'codex') {
      return { ...h, installedVersion: '0.160.0', latestVersion: '0.174.0', updateStatus: 'outdated' };
    }
    return h;
  });
  state.doctorDiagnostics = {
    ...state.doctorDiagnostics,
    items: [
      {
        key: 'node-runtime:outdated',
        kind: 'node-runtime',
        severity: 'warn',
        fixTier: 'auto-fix',
        title: 'Node.js runtime v18.20.0 is below recommended v22 LTS',
        summary: 'Upgrade Node.js via nvm to keep CLI harnesses and MCP servers supported',
        nodeRuntime: {
          current: '18.20.0',
          recommended: '22.14.0',
          manager: { id: 'nvm', label: 'nvm' },
        },
      },
      {
        key: 'hm-shadowed:npm-vs-brew',
        kind: 'hm-shadowed',
        severity: 'warn',
        fixTier: 'manual-guided',
        title: 'Shadowed hm binary earlier on PATH',
        summary: 'Two hm installations exist; older npm copy shadows newer standalone install',
      },
      ...state.doctorDiagnostics.items,
    ],
    summary: {
      ...state.doctorDiagnostics.summary,
      total: state.doctorDiagnostics.items.length + 2,
      warnings: (state.doctorDiagnostics.summary?.warnings || 0) + 2,
    },
  };
  return state;
}

/**
 * Seed a deterministic offline modal object onto `state` for modals that cannot be reached
 * without host filesystem/subprocess side effects.
 * @param {Record<string, any>} state
 * @param {string | null} seedModal
 */
export function applySeedModal(state, seedModal) {
  if (!seedModal) return state;
  switch (seedModal) {
    case 'welcome':
      state.welcomeModal = createWelcomeModalState({
        mode: 'first-run',
        config: state.config,
      });
      break;
    case 'advisor':
      state.advisorModal = createAdvisorModalState({
        config: {
          ...state.config,
          autoBackupEnabled: false,
          autoSyncSkills: false,
          theme: 'copper-slate',
        },
        env: { platform: 'darwin', isWsl: false, TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' },
        onlyNew: false,
        includeDecided: false,
        version: state.appVersion,
      });
      break;
    case 'processes':
      state.processInfo = {
        available: true,
        wslVm: { running: false, ramBytes: 0 },
        totalAiRamBytes: 783_700_000,
        activeProcesses: [
          { pid: 1001, name: 'claude', harnessId: 'claude', harnessName: 'Claude Code', ramBytes: 660_400_000, cpuPct: 1.4, command: 'claude --session sample' },
          { pid: 1002, name: 'codex', harnessId: 'codex', harnessName: 'OpenAI Codex CLI', ramBytes: 123_300_000, cpuPct: 0.6, command: 'codex --session sample' },
        ],
      };
      state.psModal = true;
      state.psScroll = 0;
      break;
    case 'text':
      state.textModal = {
        title: 'Preview · CLAUDE.md',
        subtitle: '~/.claude/CLAUDE.md',
        url: null,
        scrollOffset: 0,
        lines: [
          '# Workspace Instructions',
          '',
          '- Keep changes small and verified with unit tests.',
          '- Never log credentials or host user paths.',
        ],
      };
      break;
    case 'runLog':
      state.modal = {
        title: 'Update · OpenCode',
        commandLabel: 'npm install @opencode/cli@latest',
        running: false,
        ok: false,
        cancelled: false,
        exitCode: 1,
        signal: null,
        scrollOffset: 0,
        lines: [
          '$ npm install @opencode/cli@latest',
          'npm ERR! EACCES permission denied on global prefix',
          'Tip: press [a] to troubleshoot with an installed AI agent.',
        ],
      };
      break;
    case 'diff':
      state.diffModal = {
        title: 'Diff · mega-context-skill',
        subtitle: '~/.agents/skills vs ~/.claude/skills',
        scrollOffset: 0,
        lines: [
          '--- ~/.agents/skills/mega-context-skill/SKILL.md',
          '+++ ~/.claude/skills/mega-context-skill/SKILL.md',
          '@@ -1,4 +1,4 @@',
          ' name: mega-context-skill',
          '-version: 2.1.0',
          '+version: 1.9.0',
          ' description: Shared instructions',
        ],
      };
      break;
    case 'skillDrift': {
      const skill = state.ecosystem?.skills?.[0] || {
        name: 'mega-context-skill',
        copies: [
          { path: '~/.agents/skills/mega-context-skill/SKILL.md', scope: 'Universal', version: '2.1.0', canonical: true },
          { path: '~/.claude/skills/mega-context-skill/SKILL.md', scope: 'Claude Code', version: '1.9.0', canonical: false },
        ],
      };
      state.skillDriftModal = {
        item: {
          kind: 'skill-override',
          title: 'mega-context-skill',
          skill,
        },
        selected: 0,
        scroll: 0,
      };
      break;
    }
    case 'pathShadow':
      state.pathShadowModal = {
        found: {
          active: { installType: 'npm', version: '2.13.0', execPath: '~/.npm-global/bin/hm', stale: true },
          shadowed: [{ installType: 'standalone', version: state.appVersion, execPath: '~/.local/bin/hm', stale: false }],
        },
        selected: 0,
        scroll: 0,
      };
      break;
    case 'picker': {
      const target = state.harnesses?.[0] || { id: 'claude', name: 'Claude Code' };
      state.picker = {
        harness: target,
        title: `Deduplicate · ${target.name}`,
        copies: [
          { role: 'ACTIVE', source: 'native (~/.local/bin)', path: '~/.local/bin/claude', version: '2.1.337', sizeBytes: 124_500_000, recommended: true },
          { role: 'SHADOWED', source: 'npm global', path: '~/.npm-global/bin/claude', version: '2.0.91', sizeBytes: 98_200_000, recommended: false },
        ],
        selected: 0,
      };
      break;
    }
    case 'askAgentPicker':
      state.actionMenu = {
        title: 'Troubleshoot with Agent',
        subtitle: 'Pick an agent, then review & press Ctrl+V inside it to paste',
        selected: 0,
        actions: [
          { label: 'Claude Code', hint: 'interactive · redacted handoff', run: () => {} },
          { label: 'OpenAI Codex CLI', hint: 'interactive · redacted handoff', run: () => {} },
          { label: 'Hermes Agent', hint: 'interactive · redacted handoff', run: () => {} },
          { label: 'Set chosen agent as default Ask Agent: OFF', hint: 'change later in Settings › Ask Agent Default', run: () => {} },
        ],
      };
      break;
    case 'errorInbox':
      state.bugReportModal = {
        view: 'errors',
        errorInbox: {
          selected: 0,
          scrollOffset: 0,
          statusMessage: null,
          entries: [
            {
              id: 'E-01',
              count: 2,
              lastSeen: '2026-12-06T19:55:00Z',
              subcommand: 'doctor',
              kind: 'config',
              code: 'JSON_PARSE',
              message: 'Trailing comma in ~/.claude.json (line 4)',
              status: 'unfiled',
              issueNumber: null,
              issueUrl: null,
              issueMilestone: null,
              issueLabels: [],
            },
            {
              id: 'E-02',
              count: 1,
              lastSeen: '2026-12-06T19:58:00Z',
              subcommand: 'update',
              kind: 'updater',
              code: 'EACCES',
              message: 'Permission denied updating @opencode/cli',
              status: 'unfiled',
              issueNumber: null,
              issueUrl: null,
              issueMilestone: null,
              issueLabels: [],
            },
          ],
        },
      };
      break;
    case 'compare':
      state.compareModal = {
        view: 'list',
        loading: false,
        error: null,
        statusMessage: null,
        targetLabel: 'https://192.168.1.50:45821',
        activeTarget: null,
        isWsl: false,
        wslDistro: null,
        targets: [],
        selectedTarget: 0,
        statusFilter: 'all',
        categoryFilter: 'all',
        selectedIdx: 0,
        scrollOffset: 0,
        diffScroll: 0,
        checkedIds: new Set(),
        report: {
          local: { label: 'macOS Local' },
          remote: { label: 'Windows Remote', target: 'https://192.168.1.50:45821' },
          summary: { total: 2, drifted: 1, remoteOnly: 1, localOnly: 0, inSync: 0 },
          items: [
            {
              id: 'rules:~/.claude/claude.md',
              category: 'rules',
              categoryLabel: 'Global Rules',
              key: '~/.claude/claude.md',
              name: 'CLAUDE.md',
              displayPath: '~/.claude/CLAUDE.md',
              status: 'drifted',
              driftReason: 'content',
              localSummary: '#aaa11111 (24B)',
              remoteSummary: '#bbb22222 (42B)',
              hasDiff: true,
              diff: { identical: false, added: 1, removed: 0, truncated: false, unifiedLines: ['--- local:~/.claude/CLAUDE.md', '+++ remote:~/.claude/CLAUDE.md', '@@ -1 +1,2 @@', ' # Rules', '+Always run tests.'] },
            },
            {
              id: 'harnesses:gemini',
              category: 'harnesses',
              categoryLabel: 'Harnesses',
              key: 'gemini',
              name: 'Gemini CLI',
              displayPath: null,
              status: 'remote-only',
              driftReason: null,
              localSummary: null,
              remoteSummary: 'v0.9.0',
              hasDiff: false,
              diff: null,
            },
          ],
        },
      };
      break;
    default:
      throw new Error(`Unknown seedModal "${seedModal}".`);
  }
  return state;
}

/**
 * Build deterministic offline TUI state for a named UX fixture.
 * @param {string} [fixtureName]
 * @param {{ viewMode?: string, themeId?: string, seedModal?: string | null }} [opts]
 */
export function buildUxFixtureState(fixtureName = 'default', { viewMode = 'full', themeId = 'copper-slate', seedModal = null } = {}) {
  const name = String(fixtureName || 'default');
  if (!FIXTURE_SET.has(name)) {
    throw new Error(`Unknown UX fixture "${name}". Valid: ${UX_FIXTURES.join(', ')}`);
  }
  const state = buildSampleState({ viewMode, themeId });
  // Keeps this machine's OS and Node versions out of bug-report previews.
  state.config = { ...state.config, shareSystemInfo: false };

  switch (name) {
    case 'empty':
      applyEmptyFixture(state);
      break;
    case 'error':
      applyErrorFixture(state);
      break;
    case '50-item':
      applyFiftyItemFixture(state);
      break;
    case 'bloated-skill':
      applyBloatedSkillFixture(state);
      break;
    case 'outdated-runtime':
      applyOutdatedRuntimeFixture(state);
      break;
    case 'default':
    default:
      break;
  }

  return applySeedModal(state, seedModal);
}

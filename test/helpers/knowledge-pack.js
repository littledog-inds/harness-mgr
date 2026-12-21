// Keep engine tests independent of the published snapshot's row order, gates and formatting.
export function knowledgePack() {
  return {
    schemaVersion: 1, dataVersion: '2026.01.01', updatedAt: '2026-01-01T00:00:00Z', minHmVersion: '3.0.0',
    harnesses: [{ id: 'demo' }], desktopApps: [{ id: 'demo-app' }],
    doctor: {
      advisories: [{ id: 'notice', title: 'Example', remediation: 'Check version' }],
      authEnvVars: [{ name: 'DEMO_AUTH', label: 'Example', harnessId: 'demo' }],
      providerOverrideEnvVars: [{ name: 'DEMO_PROVIDER', label: 'Example' }],
      limits: [{ id: 'size', warnThreshold: 10 }],
      deprecatedConfigKeys: [{ id: 'old', harnessId: 'demo', keyPath: 'old' }],
    },
    deprecations: [{ id: 'legacy', message: 'Example' }],
    runtimeRequirements: [{ id: 'demo', minVersion: '1.0.0', platforms: ['win32', 'darwin', 'linux', 'wsl'] }],
  };
}

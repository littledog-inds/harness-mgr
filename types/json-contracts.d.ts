/**
 * Versioned machine-readable JSON schema contracts and runtime validators for
 * Harness Manager (`hm`) CLI `--json` outputs and programmatic ESM API envelopes.
 *
 * Zero runtime dependencies, zero I/O or stdout/stderr side effects on import.
 */
/** Current version of the `--json` contracts and API envelopes. */
export declare const JSON_SCHEMA_VERSION = 1;
/**
 * Canonical CLI `--json` contract metadata keyed by command name.
 * @type {Readonly<Record<string, Readonly<{
 *   command: string,
 *   aliases: readonly string[],
 *   schemaVersion: number,
 *   rootType: 'object' | 'array' | 'object|array',
 *   versionedField: boolean,
 *   summary: string,
 *   variants: readonly string[],
 * }>>>}
 */
export declare const CLI_JSON_CONTRACTS: Readonly<Record<string, Readonly<{
    command: string;
    aliases: readonly string[];
    schemaVersion: number;
    rootType: 'object' | 'array' | 'object|array';
    versionedField: boolean;
    summary: string;
    variants: readonly string[];
}>>>;
/** Canonical command names that have a `--json` contract. */
export declare const CLI_JSON_COMMAND_NAMES: readonly string[];
/**
 * Resolve a CLI command name or alias to its canonical JSON contract key.
 *
 * @param {string} command
 * @returns {string | null}
 */
export declare function resolveCliJsonContractName(command: string): string | null;
/**
 * Validate a parsed CLI `--json` payload against its versioned schema contract.
 *
 * @param {string} command - CLI subcommand name (e.g. `'status'`, `'doctor'`, `'backup'`, `'error'`) or alias.
 * @param {unknown} payload - Parsed JSON value emitted by the CLI command.
 * @returns {{ ok: boolean, command: string, schemaVersion: number, errors: string[] }}
 */
export declare function validateCliJsonPayload(command: string, payload: unknown): {
    ok: boolean;
    command: string;
    schemaVersion: number;
    errors: string[];
};
/**
 * Validate a programmatic ESM API response envelope (`{ ok, schemaVersion, data | error }`).
 *
 * @param {unknown} envelope
 * @returns {{ ok: boolean, schemaVersion: number, errors: string[] }}
 */
export declare function validateApiEnvelope(envelope: unknown): {
    ok: boolean;
    schemaVersion: number;
    errors: string[];
};

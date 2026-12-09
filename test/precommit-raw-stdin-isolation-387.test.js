// Regression test for #387: scan_dir_raw_stdin in .githooks/pre-commit must scan each raw blob in
// isolation. Gitleaks prefilters rules by keyword per stdin chunk, so one concatenated stream let
// a keyword in one blob arm a rule that matched unrelated bytes in the next blob.
//
// Every secret-shaped value below is built at runtime so this file itself stays clean.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hookPath = path.join(repoRoot, ".githooks", "pre-commit");
const hasGitleaks = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;
const skip = hasGitleaks ? false : "gitleaks is not installed";

// The node program that scan_dir_raw_stdin runs, taken verbatim from the hook.
function extractScanScript() {
  const hook = fs.readFileSync(hookPath, "utf8");
  const fnStart = hook.indexOf("scan_dir_raw_stdin() {");
  assert.notEqual(fnStart, -1, "scan_dir_raw_stdin not found in .githooks/pre-commit");
  const open = "node --input-type=module -e '\n";
  const scriptStart = hook.indexOf(open, fnStart) + open.length;
  const scriptEnd = hook.indexOf("\n    ' \"$SCAN_DIR\" \"$CFG_TMP\" \"$IGN_TMP\"", scriptStart);
  assert.ok(scriptStart > fnStart && scriptEnd > scriptStart, "scan script not found in scan_dir_raw_stdin");
  return hook.slice(scriptStart, scriptEnd);
}

const gitleaksArgs = (cfg, ign) => [
  "stdin", "--redact", "--no-banner", "--ignore-gitleaks-allow", "--config", cfg, "--gitleaks-ignore-path", ign,
];

function makeFixture(t, blobs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hm-raw-stdin-387-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scanDir = path.join(dir, "raw");
  fs.mkdirSync(scanDir);
  for (const [name, content] of Object.entries(blobs)) fs.writeFileSync(path.join(scanDir, name), content);
  const ign = path.join(dir, "gitleaksignore");
  fs.writeFileSync(ign, "");
  return { dir, scanDir, cfg: path.join(repoRoot, ".gitleaks.toml"), ign };
}

function runScan({ dir, scanDir, cfg, ign }) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", extractScanScript(), scanDir, cfg, ign],
    { cwd: dir, encoding: "utf8" },
  );
}

const fakeSha = createHash("sha1").update("issue-387").digest("hex");
const keywordBlob = `export const pkg = "@sourcegraph/amp";\n`;
const shaBlob = `const commit = "${fakeSha}";\n`;
const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const fakeToken = "ghp_" + Array.from({ length: 36 }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join("");

test("#387: adjacent blobs do not bleed keywords into each other", { skip }, (t) => {
  const fx = makeFixture(t, { "0001": keywordBlob, "0002": shaBlob });

  // Premise: the same two blobs in ONE stdin stream (the old behavior) are a false positive.
  const prefix = "gitleaks-raw-scan\n" + ".".repeat(4096) + "\n";
  const joined = spawnSync("gitleaks", gitleaksArgs(fx.cfg, fx.ign), {
    cwd: fx.dir, encoding: "utf8", input: `${prefix}\n\n${keywordBlob}\n\n${shaBlob}\n`,
  });
  assert.equal(joined.status, 1, `expected the concatenated stream to false-positive:\n${joined.stderr}`);

  const res = runScan(fx);
  assert.equal(res.status, 0, `isolated blobs must be clean:\n${res.stdout}${res.stderr}`);
});

test("#387: a real secret inside one blob is still caught, also after %PDF magic bytes", { skip }, (t) => {
  const fx = makeFixture(t, {
    "0001": keywordBlob,
    "0002": Buffer.concat([Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1"), Buffer.from(`token = "${fakeToken}"\n`)]),
    "0003": shaBlob,
  });
  const res = runScan(fx);
  assert.equal(res.status, 1, `expected the secret to fail the scan:\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /raw blob 0002: gitleaks stdin exited with code 1/);
  assert.match(res.stderr, /1 of 3 raw blob\(s\) failed/);
  assert.ok(!res.stderr.includes(fakeToken), "the secret must stay redacted");
});

test("#387: a secret that straddles a gitleaks chunk boundary inside one blob is still caught", { skip }, (t) => {
  // Gitleaks reads stdin in ~100 kB chunks. Put the token across several candidate boundaries,
  // with no newline near it, in a blob that is larger than two chunks.
  const prefixLen = "gitleaks-raw-scan\n".length + 4096 + 3;
  const blobs = {};
  for (const boundary of [64 * 1024, 100 * 1000, 100 * 1024]) {
    const lead = boundary - prefixLen - 20;
    blobs[`b${boundary}`] = "x ".repeat(lead / 2) + `token = "${fakeToken}" ` + "y ".repeat(110 * 1000);
  }
  const res = runScan(makeFixture(t, blobs));
  assert.equal(res.status, 1, `expected the split secret to fail the scan:\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /3 of 3 raw blob\(s\) failed/);
});

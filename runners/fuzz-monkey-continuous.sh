#!/usr/bin/env bash
# Optional continuous Fuzz Monkey runner for a dedicated macOS / Mac Studio workstation (#727).
#
# Runs `scripts/fuzz-monkey-downlevel-qa.mjs --rounds infinite` (or chunked batches when
# HM_QA_PUBLISH=1 so ledger batches and replay tapes flush to littledog-inds/hm-qa periodically).
# Zero hardcoded user paths or tokens; stop cleanly with Ctrl+C (SIGINT) or SIGTERM.
#
# Environment variables:
#   HM_QA_OUT_DIR      Output directory for ledger.jsonl and failing replay tapes (default: mktemp)
#   HM_QA_STEPS        Walk steps per round (default: 14)
#   HM_QA_BATCH_ROUNDS Rounds per publish batch when HM_QA_PUBLISH=1 (default: 10; 0 = --rounds infinite)
#   HM_QA_PROFILE      Optional package-manager profile override (e.g. brew, npm-only, polyglot)
#   HM_QA_PLATFORM     Platform label for ledger/fingerprints (default: darwin-studio)
#   HM_QA_PUBLISH      Set to 1 to run scripts/qa-history-publish.mjs after each batch (needs QA_HISTORY_TOKEN)
#   HM_QA_REPO         Target companion ledger repo (default: littledog-inds/hm-qa)

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

STEPS="${HM_QA_STEPS:-14}"
BATCH_ROUNDS="${HM_QA_BATCH_ROUNDS:-0}"
PLATFORM_LABEL="${HM_QA_PLATFORM:-darwin-studio}"
QA_REPO="${HM_QA_REPO:-littledog-inds/hm-qa}"
PUBLISH="${HM_QA_PUBLISH:-0}"
PROFILE="${HM_QA_PROFILE:-}"

if [ -n "${HM_QA_OUT_DIR:-}" ]; then
  mkdir -p "${HM_QA_OUT_DIR}"
  OUT_DIR="$(cd -- "${HM_QA_OUT_DIR}" && pwd)"
else
  OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-fuzz-monkey-studio.XXXXXX")"
fi

STOP_REQUESTED=0
on_stop() {
  STOP_REQUESTED=1
  printf '\n[fuzz-monkey-continuous] Stop requested; finishing current batch...\n' >&2
}
trap on_stop INT TERM

cd "${REPO_ROOT}"

EXTRA_ARGS=()
if [ -n "${PROFILE}" ]; then
  EXTRA_ARGS+=(--profile "${PROFILE}")
fi

if [ "${PUBLISH}" != "1" ] && [ "${BATCH_ROUNDS}" = "0" ]; then
  printf '[fuzz-monkey-continuous] Starting continuous --rounds infinite (steps=%s, out=%s)\n' "${STEPS}" "${OUT_DIR}"
  exec node scripts/fuzz-monkey-downlevel-qa.mjs \
    --rounds infinite \
    --steps "${STEPS}" \
    --platform-label "${PLATFORM_LABEL}" \
    --out "${OUT_DIR}" \
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

if [ "${BATCH_ROUNDS}" = "0" ]; then
  BATCH_ROUNDS=10
fi

printf '[fuzz-monkey-continuous] Starting batch loop (batch=%s, steps=%s, publish=%s, out=%s)\n' \
  "${BATCH_ROUNDS}" "${STEPS}" "${PUBLISH}" "${OUT_DIR}"

while [ "${STOP_REQUESTED}" -eq 0 ]; do
  BATCH_DIR="${OUT_DIR}/batch-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "${BATCH_DIR}"
  set +e
  node scripts/fuzz-monkey-downlevel-qa.mjs \
    --rounds "${BATCH_ROUNDS}" \
    --steps "${STEPS}" \
    --platform-label "${PLATFORM_LABEL}" \
    --out "${BATCH_DIR}" \
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
  RUN_RC=$?
  set -e
  if [ "${RUN_RC}" -eq 2 ]; then
    printf '[fuzz-monkey-continuous] Usage error (exit 2); stopping.\n' >&2
    exit 2
  fi
  if [ "${RUN_RC}" -ne 0 ] && [ ! -f "${BATCH_DIR}/ledger.jsonl" ]; then
    printf '[fuzz-monkey-continuous] Startup failure (exit %s, no rounds executed); stopping.\n' "${RUN_RC}" >&2
    exit "${RUN_RC}"
  fi
  if [ "${PUBLISH}" = "1" ]; then
    PUBLISHED=0
    for DELAY in 5 15 30; do
      if node scripts/qa-history-publish.mjs --input "${BATCH_DIR}" --repo "${QA_REPO}"; then
        PUBLISHED=1
        break
      fi
      printf '[fuzz-monkey-continuous] Publish failed for %s; retrying in %ss...\n' "${BATCH_DIR}" "${DELAY}" >&2
      sleep "${DELAY}"
    done
    if [ "${PUBLISHED}" -ne 1 ]; then
      printf '[fuzz-monkey-continuous] Publish failed after retries; batch preserved at %s\n' "${BATCH_DIR}" >&2
      exit 1
    fi
  fi
done

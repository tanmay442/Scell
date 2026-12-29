#!/usr/bin/env bash
# check-isolate-pure.sh — the machine-free gate.
#
# The agent core (shell, VFS, python, node runtime, skills) must run on
# nothing but V8: no node: imports (static or dynamic), no bare builtin
# specifiers, no host globals, no Worker spawning outside the two
# documented loaders, and no imports reaching into server/ or scripts/.
# Anything that needs a machine lives in server/ or scripts/ and may
# never be imported by agent code. CI runs this; it fails the build.
#
# Known limits (documented, not checkable with grep): eval/Function
# laundering, worker-alias indirection (`new o()`), whitespace-obfuscated
# member access (`process .env`), dynamic import variables. Reviews must
# eyeball for these; the gate catches the direct spellings.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail=0
flag() { echo "ISOLATE-GATE: $1"; fail=1; }

# Sanctioned single site (ISOLATE-ALLOW marker): agent.ts hostMetaKey reads
# a dev-machine key through a dynamic, guarded hint — never required.
ALLOW_RE='ISOLATE-ALLOW'
ISOLATE_DIRS=(src/shell src/vfs src/python src/node src/isolate src/preview src/lang)

# 1. node: imports — static, dynamic, and bare builtin specifiers
if grep -rn --include="*.ts" -E "from ['\"](node:|(fs|path|os|child_process|worker_threads|cluster|vm|net|tls|dgram|dns|http|https|http2|inspector)(['\"/]|$))|require\(['\"](node:|(fs|path|os|child_process|worker_threads|cluster|vm|net|tls|dgram|dns|http|https|http2|inspector)(['\"/]|$))|import\(['\"]node:" "${ISOLATE_DIRS[@]}" 2>/dev/null | grep -v '\.test\.ts' | grep -vE "^[^:]+:[0-9]+:\s*//" | grep -v "$ALLOW_RE"; then
  flag "node: import in isolate code (see above)"
fi

# 2. host globals — optional chaining, bracket access, and qualified forms
if grep -rn --include="*.ts" -E "(^|[^a-zA-Z0-9_$])process(\?\.[ \t]*env|\.env|\[['\"]env['\"]\])|Deno(\.|\[)|Bun(\.|\[)" "${ISOLATE_DIRS[@]}" 2>/dev/null | grep -v '\.test\.ts' | grep -vE "^[^:]+:[0-9]+:\s*//" | grep -v "$ALLOW_RE"; then
  flag "host global in isolate code (see above)"
fi

# 3. Worker spawning — every spelling except alias indirection (documented
# residual). Each real site needs an ISOLATE-GATE marker explaining the
# Workers path; unmarked sites fail.
if grep -rn --include="*.ts" -E "new[[:space:]]*(\(Worker\)|globalThis\.Worker|self\.Worker|Worker)[[:space:]]*\(" "${ISOLATE_DIRS[@]}" 2>/dev/null | grep -v '\.test\.ts' | grep -vE "^[^:]+:[0-9]+:\s*//" > /dev/null; then
  while IFS= read -r line; do
    file="${line%%:*}"
    if ! grep -q "ISOLATE-GATE" "$file"; then
      flag "unmarked Worker spawning in $file"
    fi
  done < <(grep -rln --include="*.ts" -E "new[[:space:]]*(\(Worker\)|globalThis\.Worker|self\.Worker|Worker)[[:space:]]*\(" "${ISOLATE_DIRS[@]}" 2>/dev/null | grep -v '\.test\.ts' || true)
fi

# 4. the seam itself: agent code must never import server/ or scripts/
if grep -rn --include="*.ts" -E "from ['\"]\.\./\.\./server/|from ['\"]\.\./server/|from ['\"]\.\./scripts/|from ['\"]\.\./\.\./scripts/|import\(['\"]\.\./" "${ISOLATE_DIRS[@]}" 2>/dev/null | grep -v '\.test\.ts' | grep -vE "^[^:]+:[0-9]+:\s*//" | grep -v "$ALLOW_RE"; then
  flag "agent code imports server/scripts or dynamic parent import (see above)"
fi

# 5. test files are trusted by name only — verify the trust: any *.test.ts
# with a node: import must also import from vitest (real tests always do)
bad_tests="$(grep -rln --include="*.test.ts" -E "from ['\"]node:|require\(['\"]node:" "${ISOLATE_DIRS[@]}" 2>/dev/null | while IFS= read -r f; do grep -L "from 'vitest'" "$f"; done || true)"
if [ -n "$bad_tests" ]; then
  echo "$bad_tests"
  flag "test file with node: import but no vitest import (see above)"
fi

# 6. vendored-wheel pins agree: every wheel filename and sha256 pinned
# in runner.ts (VENDOR_WHEELS + VENDOR_WHEEL_HASHES) must appear verbatim
# in vendor-public.mjs. Drift fails closed at runtime (hash mismatch
# refuses install), but a silent mismatch kills the offline path —
# catch it here instead.
for wheel in $(grep -oE "[a-z0-9_]+-[0-9][a-zA-Z0-9_.!+-]*-py[23](\.py3)?-none-any\.whl" src/python/runner.ts | sort -u); do
  if ! grep -q "$wheel" scripts/vendor-public.mjs; then
    flag "wheel $wheel pinned in runner.ts but missing from vendor-public.mjs"
  fi
done
for sha in $(grep -oE "'[0-9a-f]{64}'" src/python/runner.ts | tr -d "'" | sort -u); do
  if ! grep -q "$sha" scripts/vendor-public.mjs; then
    flag "wheel sha256 ${sha:0:12}… pinned in runner.ts but missing from vendor-public.mjs"
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "ISOLATE-GATE: FAILED — agent core must stay machine-free (see docs/ISOLATE_SEAM.md)"
  exit 1
fi
echo "ISOLATE-GATE: PASS — agent core is machine-free"

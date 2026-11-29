#!/usr/bin/env bash
# Toolchain check for the séance worker image (design DD5; Requirements 14.2, 14.3,
# 20.13, 27.15). Run by the image build and by measure.sh as the unprivileged
# user (uid 10001). It verifies that forge, solc 0.4.19, solc 0.8.28 and forge-std
# are readable and executable (forge-std: readable) but NOT writable for the
# running uid, and that the home directory is not writable.
#
# Prints one PASS or FAIL line per check. Exits 1 if any check failed, else 0.
# No `set -e`: failures are counted explicitly so every check always runs.
#
# Environment overrides (used only by tests; defaults match the image):
#   CHECK_HOME           home directory holding .svm / .local/share/svm and the
#                        write probe (default: $HOME, else /home/exhume)
#   CHECK_FORGE_STD_DIR  forge-std checkout (default: /opt/forge-std)
# `forge` is looked up on PATH.

CHECK_HOME="${CHECK_HOME:-${HOME:-/home/exhume}}"
CHECK_FORGE_STD_DIR="${CHECK_FORGE_STD_DIR:-/opt/forge-std}"
SOLC_VERSIONS="0.4.19 0.8.28"

failures=0

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }

# check_exec_file <label> <path>: readable, executable, not writable.
check_exec_file() {
  local label="$1" path="$2"
  if [ ! -f "$path" ]; then
    fail "$label: not a file: $path"
    return
  fi
  if [ ! -r "$path" ]; then
    fail "$label: not readable: $path"
    return
  fi
  if [ ! -x "$path" ]; then
    fail "$label: not executable: $path"
    return
  fi
  if [ -w "$path" ]; then
    fail "$label: writable (must not be): $path"
    return
  fi
  pass "$label: $path readable, executable, not writable"
}

# forge on PATH
forge_path="$(command -v forge 2>/dev/null)"
if [ -z "$forge_path" ]; then
  fail "forge: not found on PATH"
else
  check_exec_file "forge" "$forge_path"
fi

# solc binaries under the two svm roots
for v in $SOLC_VERSIONS; do
  found=""
  for root in "$CHECK_HOME/.svm" "$CHECK_HOME/.local/share/svm"; do
    if [ -e "$root/$v/solc-$v" ]; then
      found="$root/$v/solc-$v"
      break
    fi
  done
  if [ -z "$found" ]; then
    fail "solc-$v: not found under $CHECK_HOME/.svm/$v/ or $CHECK_HOME/.local/share/svm/$v/"
  else
    check_exec_file "solc-$v" "$found"
  fi
done

# forge-std
if [ -r "$CHECK_FORGE_STD_DIR/src/Test.sol" ]; then
  pass "forge-std: $CHECK_FORGE_STD_DIR/src/Test.sol readable"
else
  fail "forge-std: $CHECK_FORGE_STD_DIR/src/Test.sol missing or not readable"
fi
if [ ! -d "$CHECK_FORGE_STD_DIR" ]; then
  fail "forge-std dir: not a directory: $CHECK_FORGE_STD_DIR"
elif [ -w "$CHECK_FORGE_STD_DIR" ]; then
  fail "forge-std dir: writable (must not be): $CHECK_FORGE_STD_DIR"
else
  pass "forge-std dir: $CHECK_FORGE_STD_DIR not writable"
fi

# the home directory must not be writable: the probe must fail
probe="$CHECK_HOME/.probe"
if touch "$probe" 2>/dev/null; then
  rm -f "$probe" 2>/dev/null
  fail "home: $CHECK_HOME is writable (touch .probe succeeded)"
else
  pass "home: $CHECK_HOME not writable (touch .probe failed)"
fi

if [ "$failures" -ne 0 ]; then
  printf 'check-toolchain: %s check(s) failed\n' "$failures"
  exit 1
fi
printf 'check-toolchain: all checks passed\n'
exit 0

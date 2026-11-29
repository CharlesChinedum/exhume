#!/bin/bash
# Measurement Run script (Requirement 27; design "Measurement first", DD7).
# Installed at /app/measure.sh in the `measure` image target and run as uid 10001.
# Needs sampler-lib.sh next to it (/app/sampler-lib.sh in the image).
#
# Output is key=value lines on stdout (exact keys listed in the summary below).
# Exit status: the exit status of the séance CLI (`cli_exit`); 2 if refused to run.
# Environment: MEASURE_TIMEOUT_S (default 900) kills a hung séance (cli_exit=124).
# No `set -e`: every step is checked explicitly so the summary always prints.

set -u

if [ "$(id -u)" != 10001 ]; then
  echo "FAIL: not uid 10001" >&2
  exit 2
fi

export HOME=/home/exhume
export PATH="/home/exhume/.foundry/bin:$PATH"
export SEANCE_FORGE_STD_DIR=/opt/forge-std
unset SVM_HOME XDG_DATA_HOME

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -r "$SELF_DIR/sampler-lib.sh" ]; then
  echo "FAIL: $SELF_DIR/sampler-lib.sh not found" >&2
  exit 2
fi
# shellcheck source=sampler-lib.sh
. "$SELF_DIR/sampler-lib.sh"

MEASURE_TIMEOUT_S="${MEASURE_TIMEOUT_S:-900}"
case "$MEASURE_TIMEOUT_S" in
  '' | *[!0-9]* | 0) MEASURE_TIMEOUT_S=900 ;;
esac

OUT=/tmp/measure
STATE="$OUT/sampler"
rm -rf "$OUT" /tmp/gy
mkdir -p "$OUT" "$STATE"

# /app is read-only; the CLI writes the report next to its input.
cp -r /app/graveyard /tmp/gy

up=""
if [ -r /proc/uptime ]; then
  read -r up _ < /proc/uptime
fi
echo "machine_uptime_s=${up:-NA}"

# (a) Requirement 27.15: the same check script as the image build, plus the templates.
/opt/check-toolchain.sh
echo "check_toolchain_exit=$?"
templates_ok=yes
for t in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do
  if [ -s "/app/dist/templates/$t" ]; then
    echo "ok   template $t"
  else
    echo "FAIL template $t"
    templates_ok=no
  fi
done
echo "templates_ok=$templates_ok"

# (b) sampler every 0.5 s in the background (Requirement 27.13)
sampler_loop "$STATE" 0.5 > /dev/null 2>&1 &
SAMPLER=$!

# (c) the séance; the bash `time` keyword covers the forge and solc children (27.12).
# The time report goes to the group's stderr (time.txt), the CLI's own stdout and
# stderr go to report.json and stderr.txt.
TIMEFORMAT='wall_s=%R user_s=%U sys_s=%S'
echo "report_json=$OUT/report.json"
echo "stderr_txt=$OUT/stderr.txt"
{
  time timeout -k 10 "$MEASURE_TIMEOUT_S" node /app/dist/cli.js run \
    --graveyard bec --graveyard-root /tmp/gy --tmp-root /tmp \
    > "$OUT/report.json" 2> "$OUT/stderr.txt"
} 2> "$OUT/time.txt"
cli_exit=$?
echo "cli_exit=$cli_exit"

# Take a last sample, then stop the sampler.
sampler_step "$STATE"
kill "$SAMPLER" 2> /dev/null
wait "$SAMPLER" 2> /dev/null

# Summary. Keys:
#   wall_s user_s sys_s cpu_s (user_s+sys_s, one decimal)
#   mem_total_kb swap_total_kb min_mem_available_kb min_swap_free_kb (and *_mb)
#   samples peak_memory_mb swap_used_mb
#   vmhwm pid=<pid> name=<name> mb=<MB>      per observed forge/solc*/node process
#   vmhwm_max name=<name> mb=<MB>            per process name
#   report_valid=yes|no                      `jq -e .counts` on report.json
#   measure_done
time_line=""
if [ -r "$OUT/time.txt" ]; then
  time_line="$(grep -m1 '^wall_s=' "$OUT/time.txt" 2> /dev/null)"
fi
user_s="$(time_field "$time_line" user_s)"
sys_s="$(time_field "$time_line" sys_s)"
echo "wall_s=$(time_field "$time_line" wall_s)"
echo "user_s=$user_s"
echo "sys_s=$sys_s"
if [ -n "$user_s" ] && [ -n "$sys_s" ]; then
  echo "cpu_s=$(cpu_seconds "$user_s" "$sys_s")"
else
  echo "cpu_s=NA"
fi

summary_lines "$STATE"

if command -v jq > /dev/null 2>&1 && jq -e .counts "$OUT/report.json" > /dev/null 2>&1; then
  echo "report_valid=yes"
else
  echo "report_valid=no"
fi

echo "measure_done"
exit "$cli_exit"

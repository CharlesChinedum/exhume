#!/usr/bin/env bash
# worker/smoke-test.sh: smoke and acceptance test of a deployed (or locally started) Exhume Worker.
# Requirement 24. Needs only bash (3.2 or later), curl and jq. No secret, no authentication.
#
# Usage:
#   worker/smoke-test.sh BASE_URL [--full] [--origin ORIGIN] [--container NAME | --host-forge]
#
#   BASE_URL           Base URL of the Worker, for example http://localhost:8080 or https://exhume-worker.fly.dev
#   (no flag)          Read-only mode (Requirement 24.2 to 24.4): GET /healthz, GET /readyz, GET /entries and
#                      GET /entries/:id/report for both entries. It sends no POST, so it consumes no Run and none
#                      of the starts of the Client_IP, and it may run at any time (24.15).
#   --full             Adds the full mode (24.5 to 24.12): the `bec` Run and the `bec-planted` Run through the
#                      Event_Stream, the Busy check, the three bad-body checks and the CORS checks. It sends two
#                      accepted POST /seances, so it consumes 2 Runs of the Daily_Run_Budget and 2 of the
#                      RATE_LIMIT_STARTS_PER_HOUR starts of the Client_IP. Run it no earlier than 30 minutes after
#                      the Machine reports ready (24.15).
#   --origin ORIGIN    The allowed origin used by the CORS preflight check. Default: $SMOKE_ALLOWED_ORIGIN, or
#                      http://localhost:3000 (the default of ALLOWED_ORIGIN in the Worker).
#   --container NAME   Local only. After the full mode, check that no `forge` process remains inside the local
#                      Docker container NAME (`docker exec`). Also read from $SMOKE_CONTAINER.
#   --host-forge       Local only. Same check against the processes of this host, for a Worker started without
#                      Docker. Not automatic: a developer's unrelated `forge` would make it fail.
#                      Without either option the "no forge process remains" step prints SKIP (it is not a failure).
#
# Environment:
#   SEANCE_TIMEOUT_SECONDS  The Worker's value (default 300). Bounds the wait for each `done` event
#                           (SEANCE_TIMEOUT_SECONDS + 30) and the whole script (2 x SEANCE_TIMEOUT_SECONDS + 120).
#
# Output: one line per step: `[PASS] NN name - detail`, `[FAIL] NN name - reason` or `[SKIP] name - reason`.
# Exit status: 0 only if every step passed (SKIP lines do not count as failures), 1 if any step failed or the
# time budget was exceeded, 2 on a usage error or a missing tool.

set -u -o pipefail

BASE=""
FULL=0
ORIGIN="${SMOKE_ALLOWED_ORIGIN:-http://localhost:3000}"
CONTAINER="${SMOKE_CONTAINER:-}"
HOST_FORGE=0

usage() {
  sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//' >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --full) FULL=1 ;;
    --origin) shift; [ $# -gt 0 ] || { echo "smoke-test: --origin needs a value" >&2; exit 2; }; ORIGIN="$1" ;;
    --container) shift; [ $# -gt 0 ] || { echo "smoke-test: --container needs a value" >&2; exit 2; }; CONTAINER="$1" ;;
    --host-forge) HOST_FORGE=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "smoke-test: unknown option: $1" >&2; usage; exit 2 ;;
    *) if [ -z "$BASE" ]; then BASE="$1"; else echo "smoke-test: unexpected argument: $1" >&2; exit 2; fi ;;
  esac
  shift
done

if [ -z "$BASE" ]; then echo "smoke-test: BASE_URL is required" >&2; usage; exit 2; fi
case "$BASE" in http://*|https://*) ;; *) echo "smoke-test: BASE_URL must start with http:// or https://" >&2; exit 2 ;; esac
BASE="${BASE%/}"
for tool in curl jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "smoke-test: $tool is required" >&2; exit 2; }
done

T="${SEANCE_TIMEOUT_SECONDS:-300}"
case "$T" in ''|*[!0-9]*) echo "smoke-test: SEANCE_TIMEOUT_SECONDS must be an integer" >&2; exit 2 ;; esac
BUDGET=$((2 * T + 120))
START=$(date +%s)

TMP="$(mktemp -d "${TMPDIR:-/tmp}/exhume-smoke.XXXXXX")" || { echo "smoke-test: cannot create a temp directory" >&2; exit 2; }
trap 'rm -rf "$TMP"' EXIT

N=0; PASSED=0; FAILED=0; SKIPPED=0

pass() { N=$((N + 1)); PASSED=$((PASSED + 1)); printf '[PASS] %02d %s - %s\n' "$N" "$1" "${2:-ok}"; }
fail() { N=$((N + 1)); FAILED=$((FAILED + 1)); printf '[FAIL] %02d %s - %s\n' "$N" "$1" "${2:-failed}"; }
skip() { SKIPPED=$((SKIPPED + 1)); printf '[SKIP] %s - %s\n' "$1" "${2:-skipped}"; }

remaining() { echo $((START + BUDGET - $(date +%s))); }

# http METHOD PATH [curl args...]
# Sets CODE (000 on a transport error or an exhausted budget), writes headers to $TMP/h and the body to $TMP/b.
CODE=000
http() {
  local method="$1" path="$2" left mt
  shift 2
  : >"$TMP/h"; : >"$TMP/b"
  left=$(remaining)
  if [ "$left" -lt 1 ]; then CODE=000; return; fi
  mt=30; if [ "$left" -lt "$mt" ]; then mt="$left"; fi
  CODE=$(curl -sS -o "$TMP/b" -D "$TMP/h" -w '%{http_code}' --max-time "$mt" -X "$method" "$@" "$BASE$path" 2>"$TMP/curl.err") || CODE=000
  tr -d '\r' <"$TMP/h" >"$TMP/h.x" && mv "$TMP/h.x" "$TMP/h"
}

# hdr NAME: value of the first header with that name (case-insensitive) in $TMP/h, empty if absent.
hdr() { grep -i "^$1:" "$TMP/h" | head -n 1 | sed 's/^[^:]*:[[:space:]]*//; s/[[:space:]]*$//'; }
has_hdr() { grep -qi "^$1:" "$TMP/h"; }

errcode() { jq -r '.error.code // empty' "$TMP/b" 2>/dev/null; }

# ---------------------------------------------------------------------------
# Report_Schema shape check (engine/src/seance/schemas/seance-report.schema.json) in jq.
# `report_problems` yields the names of the failed checks, empty for a valid report.
# ---------------------------------------------------------------------------
JQ_REPORT_DEFS='
def ok(f): ((try (f) catch false) == true);
def isnn: type == "number" and . == floor and . >= 0;
def hex: type == "string" and test("^0x([0-9a-fA-F]{2})*$");
def addr: type == "string" and test("^0x[0-9a-fA-F]{40}$");
def wei: type == "string" and test("^(0|[1-9][0-9]*)$");
def callrec:
  type == "object"
  and ((keys - ["success","data","logs","stateHash","stateFields"]) == [])
  and ((["success","data","logs","stateHash"] - keys) == [])
  and (.success | type == "boolean") and (.data | hex) and (.stateHash | hex)
  and (.logs | type == "array" and all(.[]; type == "object" and (.data | hex)
       and (.topics | type == "array" and all(.[]; hex)) and (.emitter == "SELF" or (.emitter | addr))))
  and ((has("stateFields") | not) or (.stateFields | type == "object" and all(.[]; type == "string")));
def preceding:
  type == "object" and ((keys | sort) == ["calldata","function","sender","value"])
  and (.function | type == "string") and (.calldata | hex) and (.sender | addr) and (.value | wei);
def finding:
  type == "object"
  and ((keys - ["function","classification","calldata","sender","value","precedingCalls","originalLength",
                "unshrunk","unshrunkReason","site","legacy","port","differingFields"]) == [])
  and ((["function","classification","calldata","sender","value","precedingCalls"] - keys) == [])
  and (.function | type == "string") and (.classification | IN("exorcised","port-bug"))
  and (.calldata | hex) and (.sender | addr) and (.value | wei)
  and (.precedingCalls | type == "array" and all(.[]; preceding))
  and ( (has("originalLength") and (.originalLength | isnn) and (has("unshrunk") | not) and (has("unshrunkReason") | not))
        or (.unshrunk == true and (.unshrunkReason | IN("witness-not-failed","replay-mismatch","witness-cap","deadline","setup"))
            and (has("originalLength") | not)) )
  and ( if .classification == "port-bug"
        then (.legacy | callrec) and (.port | callrec) and (.differingFields | type == "array" and all(.[]; type == "string"))
        else (has("legacy") | not) and (has("port") | not) and (has("differingFields") | not) end )
  and ((has("site") | not) or .site == "unattributed"
       or (.site | type == "object" and (.id | type == "string" and length > 0) and (.location.line | isnn) and (.location.column | isnn)));
def report_problems:
  if type != "object" then ["not-an-object"] else
  {
    top_keys: ok((keys | sort) == (["schemaVersion","contract","seed","runs","depth","totalCalls","counts","taintedCalls",
        "setupCalls","firstExorcismFuzzOrdinal","exorcisms","portBugs","sequenceResults","shrinking","unreachableSites",
        "skippedFunctions"] | sort)),
    schemaVersion: ok(.schemaVersion == "1"),
    contract: ok(.contract | type == "string" and length > 0),
    seed: ok(.seed | type == "string"),
    integers: ok((.runs | isnn) and (.depth | isnn) and (.totalCalls | isnn) and (.taintedCalls | isnn) and (.setupCalls | isnn)),
    counts: ok((.counts | keys | sort) == ["exorcised","match","port-bug","reason-modernised"] and all(.counts[]; isnn)),
    counts_sum: ok(([.counts[]] | add) == .totalCalls),
    first_ordinal: ok(.firstExorcismFuzzOrdinal == null or ((.firstExorcismFuzzOrdinal | isnn) and .firstExorcismFuzzOrdinal >= 1)),
    exorcisms: ok(.exorcisms | type == "array" and all(.[]; finding)),
    portBugs: ok(.portBugs | type == "array" and all(.[]; finding)),
    sequenceResults: ok((.sequenceResults | keys | sort) == ["endedExorcised","exorcisedAtIndex","total"]
        and (.sequenceResults.total | isnn) and (.sequenceResults.endedExorcised | isnn)
        and (.sequenceResults.exorcisedAtIndex | type == "array" and all(.[]; isnn))),
    shrinking: ok((.shrinking | keys | sort) == ["deadlineReached","pairsFound","pairsOverCap","pairsSetup","pairsShrunk","pairsUnshrunk","witnessCap"]
        and .shrinking.witnessCap == 10 and (.shrinking.deadlineReached | type == "boolean")
        and (.shrinking.pairsFound | isnn)
        and .shrinking.pairsFound == (.shrinking.pairsSetup + .shrinking.pairsShrunk + .shrinking.pairsUnshrunk + .shrinking.pairsOverCap)),
    unreachableSites: ok(.unreachableSites | type == "array" and all(.[]; type == "string")),
    skippedFunctions: ok(.skippedFunctions | type == "array"
        and all(.[]; type == "object" and ((keys | sort) == ["name","reason"]) and (.name | type == "string" and length > 0) and .reason == "stack"))
  } | to_entries | map(select(.value != true) | .key)
  end;
def bec_acceptance_problems:
  {
    first_ordinal: ok(.firstExorcismFuzzOrdinal != null and .firstExorcismFuzzOrdinal <= 2000),
    no_port_bug: ok(.counts["port-bug"] == 0),
    batchTransfer: ok(any(.exorcisms[]; .function == "batchTransfer" and .classification == "exorcised" and (has("unshrunk") | not)))
  } | to_entries | map(select(.value != true) | .key);
def planted_acceptance_problems:
  {
    transferFrom: ok(any(.portBugs[]; .function == "transferFrom" and .classification == "port-bug"
                          and (has("unshrunk") | not) and (.precedingCalls | length) <= 3))
  } | to_entries | map(select(.value != true) | .key);
'

# report_check FILE JQPATH: prints the failed checks comma-separated; succeeds only when none failed.
report_check() {
  local out
  out=$(jq -r "$JQ_REPORT_DEFS $2 | report_problems | join(\",\")" "$1" 2>/dev/null) || { echo "unparseable"; return 1; }
  if [ -n "$out" ]; then echo "$out"; return 1; fi
  return 0
}

# ---------------------------------------------------------------------------
# Read-only steps (24.2 to 24.4)
# ---------------------------------------------------------------------------
step_get_200() {
  local path="$1"
  http GET "$path"
  if [ "$CODE" = "200" ]; then pass "GET $path" "HTTP 200"; else fail "GET $path" "expected HTTP 200, got $CODE"; fi
}

readonly_steps() {
  step_get_200 /healthz
  step_get_200 /readyz

  http GET /entries
  local name="GET /entries both entries available"
  if [ "$CODE" != "200" ]; then
    fail "$name" "expected HTTP 200, got $CODE"
  elif jq -e '(.entries | type == "array")
        and ([.entries[] | select(.lastReport.available == true) | .id] | sort) == ["bec","bec-planted"]' "$TMP/b" >/dev/null 2>&1; then
    pass "$name" "bec and bec-planted have lastReport.available = true"
  else
    fail "$name" "bec and bec-planted must both have lastReport.available = true"
  fi

  local id problems
  for id in bec bec-planted; do
    http GET "/entries/$id/report"
    name="GET /entries/$id/report matches Report_Schema"
    if [ "$CODE" != "200" ]; then
      fail "$name" "expected HTTP 200, got $CODE"
    elif ! jq -e --arg id "$id" '.entryId == $id' "$TMP/b" >/dev/null 2>&1; then
      fail "$name" "entryId in the response is not $id"
    elif problems=$(report_check "$TMP/b" ".report"); then
      pass "$name" "report valid"
    else
      fail "$name" "failed checks: $problems"
    fi
  done
}

# ---------------------------------------------------------------------------
# Full-mode helpers
# ---------------------------------------------------------------------------
RUN_ID=""

# start_run ENTRY: POST /seances, require 202. Sets RUN_ID (empty on failure).
start_run() {
  local entry="$1" name="POST /seances $1 -> 202"
  RUN_ID=""
  http POST /seances -H 'Content-Type: application/json' --data "{\"entryId\":\"$entry\"}"
  if [ "$CODE" != "202" ]; then
    fail "$name" "expected HTTP 202, got $CODE ($(errcode))"
    return 1
  fi
  local id
  id=$(jq -r '.id // empty' "$TMP/b" 2>/dev/null)
  case "$id" in
    ????????????????????????????????) ;;
    *) fail "$name" "response has no 32-character run id"; return 1 ;;
  esac
  RUN_ID="$id"
  pass "$name" "run $RUN_ID"
}

# stream_run ENTRY: follow the Event_Stream to `done` and run the checks of 24.5 and 24.8.
# Leaves the done event's JSON in $TMP/done.json (empty if none).
stream_run() {
  local entry="$1" left wait_s rc started elapsed
  : >"$TMP/done.json"
  if [ -z "$RUN_ID" ]; then
    fail "stream $entry: done succeeded" "no run to follow"
    fail "stream $entry: phase order and progress" "no run to follow"
    return 1
  fi
  left=$(remaining)
  wait_s=$((T + 30)); if [ "$left" -lt "$wait_s" ]; then wait_s="$left"; fi
  if [ "$wait_s" -lt 1 ]; then wait_s=1; fi
  started=$(date +%s)
  curl -sS -N --max-time "$wait_s" -H 'Accept: text/event-stream' -o "$TMP/stream.raw" "$BASE/seances/$RUN_ID/events" 2>"$TMP/curl.err"
  rc=$?
  elapsed=$(( $(date +%s) - started ))
  tr -d '\r' <"$TMP/stream.raw" | awk '/^event: /{e=substr($0,8)} /^data: /{print e "\t" substr($0,7)}' >"$TMP/events.tsv"

  local name="stream $entry: done succeeded"
  awk -F'\t' '$1 == "done" { sub(/^[^\t]*\t/, ""); print; exit }' "$TMP/events.tsv" >"$TMP/done.json"
  if [ ! -s "$TMP/done.json" ]; then
    fail "$name" "no done event within $((T + 30))s (curl exit $rc after ${elapsed}s)"
  else
    local status
    status=$(jq -r '.status // empty' "$TMP/done.json" 2>/dev/null)
    if [ "$status" = "succeeded" ] && jq -e --arg id "$RUN_ID" '.runId == $id' "$TMP/done.json" >/dev/null 2>&1; then
      pass "$name" "status succeeded after ${elapsed}s"
    else
      fail "$name" "done status is '$status' (error: $(jq -c '.error' "$TMP/done.json" 2>/dev/null))"
    fi
  fi

  name="stream $entry: phase order and progress"
  local phases progress_n problem rank prev_rank=-1 saw_witness=0 phase seq=""
  phases=$(awk -F'\t' '$1 == "phase" { print $2 }' "$TMP/events.tsv" | jq -r '.phase // empty' 2>/dev/null)
  progress_n=$(awk -F'\t' '$1 == "progress"' "$TMP/events.tsv" | wc -l | tr -d ' ')
  problem=""
  if [ -z "$phases" ]; then problem="no phase event"; fi
  if [ "${progress_n:-0}" -lt 1 ]; then problem="${problem:+$problem; }no progress event"; fi
  for phase in $phases; do
    case "$phase" in
      building) rank=0 ;;
      discovery) rank=1 ;;
      witness) rank=2; saw_witness=1 ;;
      replay) rank=2
        if [ "$saw_witness" -eq 0 ]; then problem="${problem:+$problem; }replay before witness"; fi ;;
      *) problem="${problem:+$problem; }unknown phase '$phase'"; continue ;;
    esac
    if [ "$rank" -lt "$prev_rank" ]; then problem="${problem:+$problem; }phase '$phase' out of order"; fi
    prev_rank="$rank"
    if [ -z "$seq" ]; then seq="$phase"; elif [ "${seq##* }" != "$phase" ]; then seq="$seq $phase"; fi
  done
  if [ -z "$problem" ]; then
    pass "$name" "phases: $(echo "$seq" | sed 's/ / > /g'); $progress_n progress events"
  else
    fail "$name" "$problem (phases: ${seq:-none})"
  fi
}

# ---------------------------------------------------------------------------
# Full mode (24.5 to 24.12)
# ---------------------------------------------------------------------------
full_steps() {
  # 24.5 to 24.6, 24.8, 24.9: bec Run, with the Busy check while it is active.
  local bec_ok=0 busy_name="busy: second POST while a Run is active" problems
  if start_run bec; then bec_ok=1; fi
  local first_id="$RUN_ID"

  if [ "$bec_ok" -eq 1 ]; then
    http POST /seances -H 'Content-Type: application/json' --data '{"entryId":"bec"}'
    local ra
    ra=$(hdr Retry-After)
    if [ "$CODE" != "429" ]; then
      fail "$busy_name" "expected HTTP 429, got $CODE ($(errcode))"
    elif [ "$(errcode)" != "BUSY" ]; then
      fail "$busy_name" "expected error.code BUSY, got '$(errcode)'"
    elif [ -z "$ra" ]; then
      fail "$busy_name" "Retry-After header missing"
    elif ! jq -e --arg id "$first_id" '.busy.runId == $id' "$TMP/b" >/dev/null 2>&1; then
      fail "$busy_name" "busy.runId is not the first run id $first_id"
    elif ! problems=$(report_check "$TMP/b" ".cachedReport.report"); then
      fail "$busy_name" "cachedReport.report failed checks: $problems"
    else
      pass "$busy_name" "429 BUSY, Retry-After $ra, busy.runId $first_id, cachedReport valid"
    fi
  else
    fail "$busy_name" "first Run did not start"
  fi

  stream_run bec
  local name="bec: report satisfies the BEC acceptance conditions"
  if [ ! -s "$TMP/done.json" ]; then
    fail "$name" "no done event"
  elif ! problems=$(report_check "$TMP/done.json" ".report"); then
    fail "$name" "report failed Report_Schema checks: $problems"
  else
    problems=$(jq -r "$JQ_REPORT_DEFS .report | bec_acceptance_problems | join(\",\")" "$TMP/done.json" 2>/dev/null)
    if [ -z "$problems" ]; then
      pass "$name" "firstExorcismFuzzOrdinal $(jq -r '.report.firstExorcismFuzzOrdinal' "$TMP/done.json"), port-bug 0, batchTransfer exorcised and shrunk"
    else
      fail "$name" "failed: $problems"
    fi
  fi

  # 24.7, 24.8: bec-planted Run.
  start_run bec-planted
  stream_run bec-planted
  name="bec-planted: report has a shrunk transferFrom port-bug"
  if [ ! -s "$TMP/done.json" ]; then
    fail "$name" "no done event"
  elif ! problems=$(report_check "$TMP/done.json" ".report"); then
    fail "$name" "report failed Report_Schema checks: $problems"
  else
    problems=$(jq -r "$JQ_REPORT_DEFS .report | planted_acceptance_problems | join(\",\")" "$TMP/done.json" 2>/dev/null)
    if [ -z "$problems" ]; then
      pass "$name" "transferFrom port-bug, shrunk, at most 3 preceding calls"
    else
      fail "$name" "failed: $problems"
    fi
  fi

  # 24.10: bad bodies.
  bad_body "POST /seances unknown entry -> 400 UNKNOWN_ENTRY" 400 UNKNOWN_ENTRY '{"entryId":"does-not-exist"}'
  bad_body "POST /seances extra field -> 400 INVALID_REQUEST" 400 INVALID_REQUEST '{"entryId":"bec","legacySource":"x"}'
  local big
  big=$(printf 'a%.0s' $(seq 1 2000))
  bad_body "POST /seances 2000-byte body -> 413 PAYLOAD_TOO_LARGE" 413 PAYLOAD_TOO_LARGE "$big"

  # 24.11: CORS.
  name="CORS: disallowed origin -> 403 without Access-Control-Allow-Origin"
  http GET /healthz -H 'Origin: https://exhume-smoke-disallowed.invalid'
  if [ "$CODE" != "403" ]; then
    fail "$name" "expected HTTP 403, got $CODE"
  elif has_hdr Access-Control-Allow-Origin; then
    fail "$name" "Access-Control-Allow-Origin is present"
  else
    pass "$name" "HTTP 403, header absent"
  fi
  name="CORS: preflight from $ORIGIN -> 204 with matching Access-Control-Allow-Origin"
  http OPTIONS /seances -H "Origin: $ORIGIN" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type'
  local acao
  acao=$(hdr Access-Control-Allow-Origin)
  if [ "$CODE" != "204" ]; then
    fail "$name" "expected HTTP 204, got $CODE (is --origin the Worker's ALLOWED_ORIGIN?)"
  elif [ "$acao" != "$ORIGIN" ]; then
    fail "$name" "Access-Control-Allow-Origin is '$acao'"
  else
    pass "$name" "HTTP 204, Access-Control-Allow-Origin $acao"
  fi

  # 24.13 (local only): no forge process remains.
  forge_check
}

# bad_body NAME STATUS CODE BODY
bad_body() {
  local name="$1" want_status="$2" want_code="$3" body="$4"
  http POST /seances -H 'Content-Type: application/json' --data-binary "$body"
  if [ "$CODE" != "$want_status" ]; then
    fail "$name" "expected HTTP $want_status, got $CODE ($(errcode))"
  elif [ "$(errcode)" != "$want_code" ]; then
    fail "$name" "expected error.code $want_code, got '$(errcode)'"
  else
    pass "$name" "HTTP $want_status $want_code"
  fi
}

forge_check() {
  local name="no forge process remains" i count=""
  if [ -n "$CONTAINER" ]; then
    command -v docker >/dev/null 2>&1 || { fail "$name" "docker is required for --container"; return; }
    # Poll for up to 15 seconds: the process tree is stopped just after the `done` event.
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      count=$(docker exec "$CONTAINER" sh -c 'cat /proc/[0-9]*/comm 2>/dev/null | grep -cx forge' 2>/dev/null)
      count="${count:-error}"
      if [ "$count" = "0" ]; then pass "$name" "container $CONTAINER: 0 forge processes"; return; fi
      if [ "$count" = "error" ]; then fail "$name" "cannot inspect container $CONTAINER"; return; fi
      sleep 1
    done
    fail "$name" "container $CONTAINER still has $count forge process(es) after 15s"
  elif [ "$HOST_FORGE" -eq 1 ]; then
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      if ! pgrep -x forge >/dev/null 2>&1; then pass "$name" "host: 0 forge processes"; return; fi
      sleep 1
    done
    fail "$name" "host still has a forge process after 15s"
  else
    skip "$name" "not a local run (use --container NAME or --host-forge)"
  fi
}

# ---------------------------------------------------------------------------
echo "Exhume Worker smoke test: $BASE ($([ "$FULL" -eq 1 ] && echo full || echo read-only) mode, budget ${BUDGET}s)"
readonly_steps
if [ "$FULL" -eq 1 ]; then full_steps; fi

ELAPSED=$(( $(date +%s) - START ))
if [ "$ELAPSED" -gt "$BUDGET" ]; then
  fail "total time within 2 x SEANCE_TIMEOUT_SECONDS + 120" "took ${ELAPSED}s, budget ${BUDGET}s"
fi
echo "Summary: $PASSED passed, $FAILED failed, $SKIPPED skipped, ${ELAPSED}s (budget ${BUDGET}s)"
[ "$FAILED" -eq 0 ]

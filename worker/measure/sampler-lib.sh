#!/usr/bin/env bash
# Sampler and parsing functions for worker/measure/measure.sh (Requirement 27.13, 27.14).
# This file is SOURCED. It defines functions only and runs nothing on load.
#
# The /proc root is overridable with PROC_ROOT (default /proc) so that tests can
# point at canned files. Only files under the /proc root are read (nothing under /sys).
# No `set -e`: a missing, unreadable, or truncated file yields empty output and
# status 0 so the sampler never stops.
#
# Pure parsing functions (print a value, or nothing when it cannot be read):
#   meminfo_field <file> <Key>      value in kB of "<Key>:   N kB", else empty
#   status_vmhwm_kb <file>          VmHWM in kB from a /proc/<pid>/status file, else empty
#   status_name <file>              "Name:" field of a status file, else empty
#   proc_comm <pid-dir>             contents of <pid-dir>/comm, else the Name of <pid-dir>/status
#   is_tracked_comm <comm>          status 0 for forge, solc*, node; else status 1
#   min_update <current> <new>      smaller of two kB values; an empty/non-numeric side is ignored
#   max_update <current> <new>      larger of two kB values; same rule
#   kb_to_mb <kb>                   kB to whole MB, rounded UP (conservative); empty for non-numeric
#   time_field <line> <key>         value of key=VALUE in a TIMEFORMAT line (wall_s, user_s, sys_s)
#   cpu_seconds <user_s> <sys_s>    sum with one decimal
# Sampler (state kept in files under a state directory):
#   sampler_step <state-dir>        one sample of meminfo and of every tracked process
#   sampler_loop <state-dir> [interval_s]   sampler_step every interval (default 0.5) until killed
#   summary_lines <state-dir>       the summary key=value lines (format in measure.sh)

PROC_ROOT="${PROC_ROOT:-/proc}"

_is_uint() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

meminfo_field() {
  local file="$1" key="$2" line rest
  [ -n "$file" ] && [ -n "$key" ] && [ -r "$file" ] || return 0
  {
    while IFS= read -r line; do
      case "$line" in
        "$key":*)
          rest="${line#*:}"
          # shellcheck disable=SC2086
          set -- $rest
          # Require "<digits> kB": a line cut mid-number has no unit and is rejected.
          if _is_uint "$1" && [ "${2:-}" = "kB" ]; then
            printf '%s\n' "$1"
          fi
          return 0
          ;;
      esac
    done < "$file"
  } 2>/dev/null
  return 0
}

status_vmhwm_kb() {
  meminfo_field "$1" VmHWM
}

status_name() {
  local file="$1" line
  [ -n "$file" ] && [ -r "$file" ] || return 0
  {
    while IFS= read -r line; do
      case "$line" in
        Name:*)
          line="${line#Name:}"
          line="${line#"${line%%[![:space:]]*}"}"
          printf '%s\n' "$line"
          return 0
          ;;
      esac
    done < "$file"
  } 2>/dev/null
  return 0
}

proc_comm() {
  local dir="$1" comm=""
  [ -n "$dir" ] || return 0
  if [ -r "$dir/comm" ]; then
    IFS= read -r comm < "$dir/comm" 2>/dev/null
  fi
  if [ -z "$comm" ]; then
    comm="$(status_name "$dir/status")"
  fi
  [ -n "$comm" ] && printf '%s\n' "$comm"
  return 0
}

is_tracked_comm() {
  case "$1" in
    forge | node | solc*) return 0 ;;
    *) return 1 ;;
  esac
}

min_update() {
  local cur="$1" new="$2"
  if ! _is_uint "$new"; then
    printf '%s\n' "$cur"
  elif ! _is_uint "$cur"; then
    printf '%s\n' "$new"
  elif [ "$new" -lt "$cur" ]; then
    printf '%s\n' "$new"
  else
    printf '%s\n' "$cur"
  fi
}

max_update() {
  local cur="$1" new="$2"
  if ! _is_uint "$new"; then
    printf '%s\n' "$cur"
  elif ! _is_uint "$cur"; then
    printf '%s\n' "$new"
  elif [ "$new" -gt "$cur" ]; then
    printf '%s\n' "$new"
  else
    printf '%s\n' "$cur"
  fi
}

kb_to_mb() {
  _is_uint "$1" || return 0
  printf '%s\n' $((($1 + 1023) / 1024))
}

time_field() {
  local line="$1" key="$2" tok
  for tok in $line; do
    case "$tok" in
      "$key"=*)
        printf '%s\n' "${tok#*=}"
        return 0
        ;;
    esac
  done
  return 0
}

cpu_seconds() {
  # bash prints decimals with a "." for TIMEFORMAT; LC_ALL=C keeps awk consistent.
  LC_ALL=C awk -v u="${1:-0}" -v s="${2:-0}" 'BEGIN { printf "%.1f\n", u + s }'
}

# One sample. State files under <state-dir>:
#   memtotal_kb swaptotal_kb min_memavailable_kb min_swapfree_kb samples
#   procs/<pid>   one line "<name> <max VmHWM kB>"
sampler_step() {
  local state="$1" root="${PROC_ROOT:-/proc}" v cur dir pid comm hwm name prev prevkb
  [ -n "$state" ] && [ -d "$state" ] || return 0
  mkdir -p "$state/procs" 2>/dev/null

  for v in MemTotal SwapTotal; do
    cur="$(meminfo_field "$root/meminfo" "$v")"
    if [ -n "$cur" ]; then
      case "$v" in
        MemTotal) printf '%s\n' "$cur" > "$state/memtotal_kb" ;;
        SwapTotal) printf '%s\n' "$cur" > "$state/swaptotal_kb" ;;
      esac
    fi
  done

  cur="$(meminfo_field "$root/meminfo" MemAvailable)"
  if [ -n "$cur" ]; then
    prev=""
    [ -r "$state/min_memavailable_kb" ] && IFS= read -r prev < "$state/min_memavailable_kb"
    min_update "$prev" "$cur" > "$state/min_memavailable_kb"
    prev=""
    [ -r "$state/samples" ] && IFS= read -r prev < "$state/samples"
    _is_uint "$prev" || prev=0
    printf '%s\n' $((prev + 1)) > "$state/samples"
  fi

  cur="$(meminfo_field "$root/meminfo" SwapFree)"
  if [ -n "$cur" ]; then
    prev=""
    [ -r "$state/min_swapfree_kb" ] && IFS= read -r prev < "$state/min_swapfree_kb"
    min_update "$prev" "$cur" > "$state/min_swapfree_kb"
  fi

  for dir in "$root"/[0-9]*; do
    [ -d "$dir" ] || continue
    pid="${dir##*/}"
    _is_uint "$pid" || continue
    comm="$(proc_comm "$dir")"
    [ -n "$comm" ] || continue
    is_tracked_comm "$comm" || continue
    hwm="$(status_vmhwm_kb "$dir/status")"
    [ -n "$hwm" ] || continue
    name="" prevkb=""
    if [ -r "$state/procs/$pid" ]; then
      read -r name prevkb < "$state/procs/$pid"
    fi
    printf '%s %s\n' "$comm" "$(max_update "$prevkb" "$hwm")" > "$state/procs/$pid"
  done
  return 0
}

sampler_loop() {
  local state="$1" interval="${2:-0.5}"
  trap 'exit 0' TERM INT
  while :; do
    sampler_step "$state"
    sleep "$interval"
  done
}

# Summary lines, exact keys (all values are integers unless noted):
#   mem_total_kb, swap_total_kb, min_mem_available_kb, min_swap_free_kb,
#   mem_total_mb, swap_total_mb, min_mem_available_mb, min_swap_free_mb,
#   samples, peak_memory_mb, swap_used_mb,
#   vmhwm pid=<pid> name=<name> mb=<MB>        (one line per observed process, by pid)
#   vmhwm_max name=<name> mb=<MB>              (one line per process name, the maximum over pids)
# A value that was never sampled is printed as NA.
_mb_or_na() { if _is_uint "$1"; then kb_to_mb "$1"; else echo NA; fi; }

summary_lines() {
  local state="$1" f mt st ma sf d pid name kb mb files
  _rd() { local x=""; [ -r "$state/$1" ] && IFS= read -r x < "$state/$1"; _is_uint "$x" && printf '%s' "$x"; }
  mt="$(_rd memtotal_kb)"
  st="$(_rd swaptotal_kb)"
  ma="$(_rd min_memavailable_kb)"
  sf="$(_rd min_swapfree_kb)"
  f="$(_rd samples)"
  printf 'mem_total_kb=%s\n' "${mt:-NA}"
  printf 'swap_total_kb=%s\n' "${st:-NA}"
  printf 'min_mem_available_kb=%s\n' "${ma:-NA}"
  printf 'min_swap_free_kb=%s\n' "${sf:-NA}"
  printf 'mem_total_mb=%s\n' "$(_mb_or_na "$mt")"
  printf 'swap_total_mb=%s\n' "$(_mb_or_na "$st")"
  printf 'min_mem_available_mb=%s\n' "$(_mb_or_na "$ma")"
  printf 'min_swap_free_mb=%s\n' "$(_mb_or_na "$sf")"
  printf 'samples=%s\n' "${f:-0}"
  if [ -n "$mt" ] && [ -n "$ma" ] && [ "$mt" -ge "$ma" ]; then
    printf 'peak_memory_mb=%s\n' "$(kb_to_mb $((mt - ma)))"
  else
    printf 'peak_memory_mb=NA\n'
  fi
  if [ -n "$st" ] && [ -n "$sf" ] && [ "$st" -ge "$sf" ]; then
    printf 'swap_used_mb=%s\n' "$(kb_to_mb $((st - sf)))"
  else
    printf 'swap_used_mb=NA\n'
  fi

  files=""
  for d in "$state"/procs/[0-9]*; do
    [ -r "$d" ] || continue
    pid="${d##*/}"
    read -r name kb < "$d"
    _is_uint "$kb" || continue
    printf 'vmhwm pid=%s name=%s mb=%s\n' "$pid" "$name" "$(kb_to_mb "$kb")"
    files="$files $name:$kb"
  done
  # per-name maxima, sorted by name
  local seen="" entry n k best
  for entry in $files; do
    n="${entry%%:*}"
    case " $seen " in *" $n "*) continue ;; esac
    seen="$seen $n"
    best=""
    for k in $files; do
      [ "${k%%:*}" = "$n" ] && best="$(max_update "$best" "${k#*:}")"
    done
    printf 'vmhwm_max name=%s mb=%s\n' "$n" "$(kb_to_mb "$best")"
  done | sort
  return 0
}

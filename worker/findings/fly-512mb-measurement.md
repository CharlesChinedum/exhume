# Fly 512 MB measurement: BEC séance on shared-cpu-1x

Source of the figures: `worker/findings/fly-512mb-measurement.raw.txt` (no headings in that file; this file only restructures it). The raw capture has no `fly deploy`, `fly status`, `fly machine list` or `/proc/meminfo` output and no report counts. See "Figures reported by the user that are NOT in the raw capture".

## Date and commit

- Date: Sun Nov 29 09:49:56 UTC 2026 (start timestamp as printed in the raw capture). The capture ends at Sun Nov 29 09:50:52 UTC 2026.
- Commit: be18afffbd0f98827ae3e3dbec620df06ccbd836 (HEAD of the worktree when this file was written). The tree was dirty, so this is uncommitted work: the commit hash does not identify the exact files that were measured.

## Machine

- Per the user: `shared-cpu-1x`, 512 MB RAM, 512 MB swap, region `iad`, 1 vCPU. Not in the raw capture.
- Measured in the raw capture: MemTotal 462 MB usable (472,532 kB), SwapTotal 512 MB (524,284 kB).
- Uptime at the start: 953.11 s (`machine_uptime_s`).
- Run as: uid 10001 (user `exhume`), through `fly ssh console -u exhume -C /app/measure.sh`, per the user. `measure.sh` refuses other uids. The uid is not printed in the raw capture.

## Measurement

| Item | Value |
| --- | --- |
| Wall time | 40.116 s |
| CPU seconds | user 28.512 + sys 1.844 = 30.356 s (printed as 30.4) |
| Peak memory (MemTotal minus min MemAvailable) | 308 MB (min MemAvailable 155 MB, MemTotal 462 MB) |
| Swap use (SwapTotal minus min SwapFree) | 0 MB of 512 MB (min SwapFree 512 MB) |
| Samples | 66 |
| CLI exit | `cli_exit=0` |
| SSH exit | `SSH_EXIT=0` |
| Report valid | `report_valid=yes` |

### Per-process VmHWM (MB)

| pid | name | VmHWM MB |
| --- | --- | --- |
| 634 | node | 16 |
| 966 | forge | 31 |
| 1471 | solc-0.8.28 | 7 |
| 1725 | forge | 65 |
| 1746 | solc-0.8.28 | 81 |
| 1858 | solc-0.8.28 | 157 |
| 5155 | forge | 63 |
| 5176 | solc-0.8.28 | 102 |
| 5263 | solc-0.8.28 | 170 |
| 5768 | forge | 53 |
| 5789 | solc-0.8.28 | 163 |
| 5962 | solc-0.8.28 | 183 |

Per-name maxima: forge 65, node 16, solc-0.8.28 183.

### OOM kill observed

None. `dmesg` was available (read as root) and printed `no-oom-lines`. `cli_exit=0` and `SSH_EXIT=0`.

### Toolchain permission checks (`check-toolchain`, all passed, `check_toolchain_exit=0`)

- forge: `/home/exhume/.foundry/bin/forge` readable, executable, not writable.
- solc-0.4.19: `/home/exhume/.svm/0.4.19/solc-0.4.19` readable, executable, not writable.
- solc-0.8.28: `/home/exhume/.svm/0.8.28/solc-0.8.28` readable, executable, not writable.
- forge-std: `/opt/forge-std/src/Test.sol` readable; `/opt/forge-std` not writable.
- home: `/home/exhume` not writable (`touch .probe` failed).

### svm location of solc

`/home/exhume/.svm/<v>/solc-<v>` (here `0.4.19` and `0.8.28`).

### Templates at `dist/templates`

5 files present (`templates_ok=yes`): Handler.sol, Classifier.sol, Seance.t.sol, Witness.t.sol, Replay.t.sol.

## Figures reported by the user that are NOT in the raw capture

Each item is reported by the user, not verified from the raw capture.

- Report counts: 7,466 total calls, 203 exorcised, 0 port bugs, `firstExorcismFuzzOrdinal` 50. (The raw capture only says `report_valid=yes`.)
- Machine size, region and swap configuration from `fly machine list`: `shared-cpu-1x`, 512 MB, swap 512 MB, `iad`, 1 vCPU. (The raw capture confirms only MemTotal and SwapTotal.)
- Deploy hang: the first full deploy hung for over 30 minutes after "pushing layer"; a retry with the builder cache took about a minute.
- Fly path rule: `dockerfile` and `ignorefile` in the TOML resolve relative to the folder of the TOML file.

## Observations

- Wall time 40.1 s against CPU 30.4 s: about 10 s was waiting, I/O or other non-CPU time. CPU was 76% of wall time (30.356 / 40.116). There is no sign of throttling at 953 s uptime, because the burst balance had accrued.
- The run is a single séance.
- Swap was untouched (0 MB used).
- Headroom: 155 MB MemAvailable at the minimum.
- The 30-minute smoke wait: two séances cost about 60 CPU-s. 15 minutes of idle earns about 56 s of burst.
- Rounding note: from the kB values, MemTotal minus min MemAvailable is 314,648 kB = 307.3 MB. The script prints 308 (rounds up). Subtracting the rounded MB values (462 - 155) gives 307. All three are far below the limit.
- Figures that differ from what the user stated: none for wall, CPU, peak memory and swap (wall 40.1 vs 40.1, CPU 30.4 vs 30.4, peak 308 vs 308 of 462, swap 0 vs 0).

## Result (Requirement 27.5)

- Time: PASS (wall time 40.1 s <= 300 s).
- Memory: PASS (no OOM kill; peak memory 308 MB + swap use 0 MB = 308 MB <= 1,024 MB).

Result: PASS (time)
Result: PASS (memory)

Cleanup: the throwaway app exhume-measure was destroyed on 29 Nov 2026 `fly apps destroy exhume-measure --yes`; `fly apps list` then showed no apps).

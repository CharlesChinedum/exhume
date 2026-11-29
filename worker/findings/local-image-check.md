# Local image check (task 8.3)

This is an emulated local run and is not the Measurement Run.

Host: Apple Silicon, Docker Desktop, linux/amd64 under emulation. The container's `/proc/meminfo` shows the Docker Desktop VM (about 7.8 GB RAM, 1 GB swap), not 512 MB. No number here belongs in `fly-512mb-measurement.md`.

## Build

`docker build --platform linux/amd64 --target measure -f worker/Dockerfile -t exhume-measure .` exited 0.

- Build time: not measured. An earlier build of the same Dockerfile, run before this session's final re-run, had already filled the cache, so the final run took about 4 s with every layer CACHED. The first (uncached) build time was not recorded.
- Build checks passed (build steps toolchain 12/12, bundle checks, measure-stage template checks). The `check-toolchain.sh` lines, re-run as uid 10001 in the final image:
  ```
  PASS forge: /home/exhume/.foundry/bin/forge readable, executable, not writable
  PASS solc-0.4.19: /home/exhume/.svm/0.4.19/solc-0.4.19 readable, executable, not writable
  PASS solc-0.8.28: /home/exhume/.svm/0.8.28/solc-0.8.28 readable, executable, not writable
  PASS forge-std: /opt/forge-std/src/Test.sol readable
  PASS forge-std dir: /opt/forge-std not writable
  PASS home: /home/exhume not writable (touch .probe failed)
  check-toolchain: all checks passed
  ```
- svm location of solc: `/home/exhume/.svm/<version>/solc-<version>` (under HOME, root-owned, read-only for uid 10001).
- Writable directory under HOME needed by forge: none. `HOME=/home/exhume` is not writable and forge build/test and the séance run fine, so the Dockerfile opens no directory.
- PATH: set by `ENV PATH=/home/exhume/.foundry/bin:$PATH`; `forge` is found as uid 10001.
- Image size: 303 MB (`docker images`).

## CLI run as uid 10001 (emulated)

`docker run --rm --platform linux/amd64 --user 10001 exhume-measure bash -c 'cp -r /app/graveyard /tmp/gy && cd /tmp && time node /app/dist/cli.js run --graveyard bec --graveyard-root /tmp/gy --tmp-root /tmp'`

- Exit code: 0. The bundled CLI found `dist/templates/`.
- totalCalls 8081; counts match 7830, reason-modernised 57, exorcised 194, port-bug 0 (sum 8081 = totalCalls); portBugs empty.
- firstExorcismFuzzOrdinal: 5.
- Exorcism findings: function `batchTransfer` only. Shrinking: pairsFound 1, pairsShrunk 1, pairsUnshrunk 0, deadlineReached false.
- Durations (emulated): real 22.9 s, user 22.4 s, sys 1.3 s.

## `/app/measure.sh` as uid 10001 (emulated)

Exit 0. Output:

```
machine_uptime_s=7233.17
PASS forge: /home/exhume/.foundry/bin/forge readable, executable, not writable
PASS solc-0.4.19: /home/exhume/.svm/0.4.19/solc-0.4.19 readable, executable, not writable
PASS solc-0.8.28: /home/exhume/.svm/0.8.28/solc-0.8.28 readable, executable, not writable
PASS forge-std: /opt/forge-std/src/Test.sol readable
PASS forge-std dir: /opt/forge-std not writable
PASS home: /home/exhume not writable (touch .probe failed)
check-toolchain: all checks passed
check_toolchain_exit=0
ok   template Handler.sol
ok   template Classifier.sol
ok   template Seance.t.sol
ok   template Witness.t.sol
ok   template Replay.t.sol
templates_ok=yes
report_json=/tmp/measure/report.json
stderr_txt=/tmp/measure/stderr.txt
cli_exit=0
wall_s=23.635
user_s=22.806
sys_s=1.796
cpu_s=24.6
mem_total_kb=8025424
swap_total_kb=1048572
min_mem_available_kb=6652148
min_swap_free_kb=1048572
mem_total_mb=7838
swap_total_mb=1024
min_mem_available_mb=6497
min_swap_free_mb=1024
samples=44
peak_memory_mb=1342
swap_used_mb=0
vmhwm pid=1010 name=solc-0.8.28 mb=190
vmhwm pid=121 name=solc-0.4.19 mb=8
vmhwm pid=122 name=solc-0.8.28 mb=12
vmhwm pid=150 name=forge mb=250
vmhwm pid=20 name=node mb=14
vmhwm pid=248 name=solc-0.8.28 mb=102
vmhwm pid=291 name=solc-0.8.28 mb=42
vmhwm pid=48 name=forge mb=184
vmhwm pid=656 name=forge mb=237
vmhwm pid=763 name=solc-0.8.28 mb=163
vmhwm pid=806 name=solc-0.8.28 mb=192
vmhwm pid=860 name=forge mb=220
vmhwm pid=967 name=solc-0.8.28 mb=170
vmhwm_max name=forge mb=250
vmhwm_max name=node mb=14
vmhwm_max name=solc-0.4.19 mb=8
vmhwm_max name=solc-0.8.28 mb=192
report_valid=yes
measure_done
```

`peak_memory_mb` here is the Docker Desktop VM's usage (MemTotal minus min MemAvailable), not the 512 MB Machine's.

## Dockerfile / script changes

- `worker/Dockerfile`, `measure` stage: added `COPY --chown=root:root worker/measure/sampler-lib.sh /app/sampler-lib.sh` after the `measure.sh` COPY. The existing `chmod -R go-w,a+rX /app` makes it readable. `measure.sh` sources `$SELF_DIR/sampler-lib.sh`, where `SELF_DIR` comes from `BASH_SOURCE[0]`, so `/app/measure.sh` finds `/app/sampler-lib.sh`.
- No other Dockerfile or script change was needed. `measure.sh` and `sampler-lib.sh` ran end to end unchanged.

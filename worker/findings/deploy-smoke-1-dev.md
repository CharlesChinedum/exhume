# Deploy smoke test 1: first deploy, version "dev"

Worker app `exhume-worker`, version `dev` (a build made before `WORKER_VERSION` was baked into the image). Run on 30 Nov 2026 at 23:33 UTC against the remote Fly URL.

## Command

```sh
worker/smoke-test.sh https://exhume-worker.fly.dev --full
```

## Result

19 passed, 0 failed, 1 skipped.

The skipped step is "no forge process remains". It is the opt-in check that needs `--container NAME` or `--host-forge`, which inspect local processes. Neither can run against a remote URL, so the script prints `[SKIP]` (see `worker/smoke-test.sh`, the "no forge process remains" step). A SKIP does not count as a failure.

The step-by-step output (the per-step `[PASS]` lines) was not saved here. No capture of this run exists in `worker/findings/` or `/tmp`. Only the summary above was provided.

## Other facts from this run

- `bec` live séance: about 40 s.
- `bec-planted` live séance: about 97 s.
- Séance timeout: 300 s.
- About 60 progress events per run, at most 2 per second.
- A stream opened late can start mid-run with no `building` phase. The phases seen were discovery, then witness, then replay.

Not recorded: total script time, the per-step names and details.

## Second full smoke result

See `deploy-smoke-2-1702e38.md` (version `1702e38`, 1 Dec 2026).

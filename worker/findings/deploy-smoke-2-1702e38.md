# Deploy smoke test 2: version 1702e38, with the Vercel origin

Worker app `exhume-worker`, version `1702e38`. Run on 1 Dec 2026 at 09:08 UTC against the remote Fly URL, with the production web origin as the CORS origin.

## Command

```sh
worker/smoke-test.sh https://exhume-worker.fly.dev --full --origin https://exhume-ecru.vercel.app
```

## Result

19 passed, 0 failed, 1 skipped. Total time 145 s.

The skipped step is "no forge process remains". It is the opt-in check that needs `--container NAME` or `--host-forge`, which inspect local processes. Neither can run against a remote URL, so the script prints `[SKIP]` (see `worker/smoke-test.sh`, the "no forge process remains" step). A SKIP does not count as a failure. This is the same skip as in smoke test 1.

The step-by-step output (the per-step `[PASS]` lines) was not saved here. No capture of this run exists in `worker/findings/` or `/tmp`. Only the summary above was provided.

## Other facts from this run

- `bec` live séance: 34 s.
- `bec-planted` live séance: 100 s.
- CORS preflight from `https://exhume-ecru.vercel.app` returned 204.

Not recorded: the per-step names and details.

Previous run: `deploy-smoke-1-dev.md` (version `dev`, 30 Nov 2026, no `--origin`).

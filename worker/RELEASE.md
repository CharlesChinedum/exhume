# Séance worker release procedure

These are instructions for you to run by hand. The automation never runs `fly`.

App name: `exhume-worker` (see `worker/fly.toml`).

## 1. Build and deploy

Run from the repository root. The build context is the repository root.

```sh
fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)
```

`--ha=false` keeps a single Machine. `--build-arg WORKER_VERSION=...` bakes the short commit SHA into the image, and the Worker reports it as `version` in `/healthz`.

The working tree must be clean and everything committed before you deploy, so that the SHA identifies exactly what is deployed. Check with `git status --short` (it must print nothing).

### Stalled push rule

If the image push stays at "pushing layer" for more than 10 minutes, cancel the deploy (Ctrl-C) and rerun the same command. The first full deploy hung for over 30 minutes after "pushing layer". A retry with the builder cache took about a minute.

## 2. Verify

```sh
fly config show -a exhume-worker
fly machine status <machine-id> -a exhume-worker
curl https://exhume-worker.fly.dev/healthz
```

Check that the Machine is `started`, the config matches `worker/fly.toml`, and the `version` in the `/healthz` response equals `git rev-parse --short HEAD`.

## 3. Wait before the full smoke test

Wait 30 minutes after the Machine is ready before running the full smoke test. One séance costs about 30 CPU-seconds, and 15 idle minutes earn about 56 s of burst balance. Two back-to-back séances therefore need about 30 minutes of accrued balance.

## 4. Roll back

```sh
fly releases -a exhume-worker
fly deploy --image <previous-image> --ha=false -a exhume-worker
```

Take `<previous-image>` from the release you want to return to.

## 5. Weekly billing check

Open the Fly Billing page once a week.

- Expected fixed accrual: `$3.69 × elapsed days ÷ 30` for the month to date.
- If the month-to-date bill exceeds that figure by more than $0.50, act:
  1. Investigate outbound transfer.
  2. Set `DAILY_RUN_BUDGET` to `0` and deploy.
  3. Or stop the Machine.
- The expected bill is about $3.79 a month (cost table above). If the Fly Billing page shows more than that plus $0.50, follow the action above.

### Cost table

| Item | Monthly |
| --- | --- |
| Machine | $3.69 |
| Outbound transfer | $0.10 |
| **Total** | **$3.79** (under the $4.00 ceiling) |

## 6. Probe schedule and the 60-day inactivity rule

GitHub disables scheduled workflows after 60 days without repository activity. **Push a commit by 15 Jan 2027** so the probe schedule stays enabled, and repeat before each 60-day window ends.

The probe workflow needs only the repository variable `WORKER_URL`. It needs no secret.

### Two failed probes in a row

Check `fly status -a exhume-worker` and `fly logs -a exhume-worker`. Redeploy or roll back within 24 hours.

## 7. Allowed origin

Add the production Vercel origin to `ALLOWED_ORIGIN` by configuration (`worker/fly.toml` `[env]`, then redeploy). Do not add preview origins. Do not use a wildcard.

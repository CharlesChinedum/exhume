# Exhume

Dig up a dead pre-0.8 Solidity contract, port it to 0.8, and hold a séance that proves the port fixes what killed it and changes nothing else.

[Live site](https://exhume-ecru.vercel.app) · Kiroween 2026, Resurrection category · [MIT licence](LICENSE)

## The story in one paragraph

In April 2018 the BeautyChain token (BEC, `0xC5d105E63711398aF9bbff092d4B6769C82F793D`) died when `batchTransfer` overflowed. Line 257 of its source, `uint256 amount = uint256(cnt) * _value;`, multiplies without an overflow check, so a huge `_value` wraps `amount` to a small number, the balance check passes, and each receiver is credited `_value` tokens that never existed. Solidity 0.8 checks arithmetic by default. Exhume takes the original mainnet bytecode and a hand-written 0.8 port of the source, runs both side by side on the same inputs, and shows every place they differ. The only differences should be the ones that 0.8's checks cause.

## How it works

1. **Autopsy.** List the legacy patterns in the source, such as unchecked arithmetic, unchecked `send`/`call`, `tx.origin` auth and misnamed constructors.
2. **Resurrection.** Port the source to 0.8 without changing logic. Bug fixes may come only from 0.8's built-in checks.
3. **Séance.** Differential fuzzing with Foundry. The original runtime bytecode and the port get the same call sequences, and each divergence is classified:

| Class | Meaning |
|---|---|
| `match` | Same behaviour. |
| `reason-modernised` | Both revert, with different revert data. |
| `exorcised` | The original succeeds and the port reverts with `Panic(0x11)`. This is the old bug being caught by 0.8. |
| `port bug` | Any other divergence. |

`bec-planted` is a control. It is the BEC port with one statement removed: the allowance decrement in `transferFrom` (`engine/src/seance/planting.ts`). The séance must report this as a `port bug`, and it does. The stored report (`worker/seeds/bec-planted.json`) has 35 port-bug divergences. The recorded finding (`portBugs` holds one entry) is on `transferFrom`, with `state.allowance(3,0)` differing. So a clean séance on `bec` means something: the same séance does flag a port that changes behaviour.

Autopsy-driven inputs: plain fuzzing missed BEC's overflow in 16k calls (see `.kiro/steering/solidity-legacy.md`). The input generator (`engine/src/seance/input-generator.ts`) reads each unchecked arithmetic site from the autopsy report and, for a product `x * k`, generates values in a window around `ceil(2^N / k)`. For array length times value, as in `batchTransfer`, it pairs each length from 2 to 24 with `ceil(2^N / length)`.

## What runs live and what is hand-checked

- The autopsy (`graveyard/bec/autopsy.json`) and the port (`graveyard/bec/port.golden.sol`) are hand-checked golden files. There is no automated autopsy or codemod in this repository. The code in `engine/` is the séance. Do not read a séance result as proof that an automated port is correct. It shows how this one port behaves against the original bytecode.
- The original source, compiled with solc 0.4.19 (optimizer off), is compared with the mainnet runtime code in `graveyard/bec/runtime.hex` before any fuzzing. A mismatch stops the run.
- The worker runs only the two curated entries, `bec` and `bec-planted`. It never accepts Solidity from a user.
- The site ships saved reports. When a worker URL is configured, the séance button starts a live run on the worker.

Details: `worker/README.md`, section 1.

## Repository layout

| Path | Content |
|---|---|
| `engine/` | The séance engine (`engine/src/seance`): input generator, project generator, classifier, report, CLI. Tests in `engine/test`, Docker test environment in `engine/test/docker`. |
| `worker/` | HTTP service that runs séances, its Dockerfile, Fly config, seed report and smoke test. See `worker/README.md`. |
| `web/` | Next.js App Router site, deployed on Vercel. |
| `graveyard/bec/` | BEC: verified source, metadata, ABI, mainnet runtime code, autopsy, golden port, precomputed report. |
| `.kiro/` | Kiro steering files and the three specs. |
| `.github/workflows/probe.yml` | Read-only check of the deployed worker every 6 hours. |

## Built with Kiro

The project was built spec-first with Kiro. `.kiro/steering/` holds four files that are always included:

- `product.md`: the four-stage flow, the four divergence classes, the first graveyard entry and the hackathon context.
- `tech.md`: pnpm workspace, strict TypeScript on Node 24, vitest and fast-check, Foundry, the linux/amd64 worker image, Next.js on Vercel.
- `structure.md`: what goes in `engine/`, `worker/`, `web/` and `graveyard/<name>/`.
- `solidity-legacy.md`: the hard rule of no logic change when porting, rewrite rules R1 to R7, and the rule that séance inputs target each unchecked arithmetic site.

`.kiro/specs/` holds three specs, each with `requirements.md`, `design.md` and `tasks.md`: `seance-engine`, `seance-worker` and `web-ui`. Each design lists correctness properties. Tests derived from them use fast-check, and some carry tags such as `Feature: web-ui, Property 1` or `Property 13`. 28 test files across `engine/`, `worker/` and `web/` import fast-check.

## Run it locally

Prerequisites: Node 24 (`engines` is `>=24 <25`), pnpm 11.25.0 (`packageManager`; `corepack enable` provides it), and Foundry 1.5.1 for the séance.

```sh
pnpm install
pnpm --filter @exhume/engine test
```

The engine tests passed on the author's machine: 44 test files passed and 2 were skipped (908 tests passed, 2 skipped), in about 40 seconds. The skipped tests are gated on environment, for example the planted-bug Docker test needs `SEANCE_DOCKER=1`. Package names are `@exhume/engine`, `@exhume/worker` and `web`; the other test commands are `pnpm --filter web test` and `pnpm --filter @exhume/worker test`.

**Séance on BEC.** The séance needs a forge-std checkout at the tag in `engine/test/docker/FORGE_STD_PIN` (v1.9.4). The Docker image has it at `/opt/forge-std`, which is the default. Locally, clone it and pass the path. The command writes `<graveyard-root>/bec/seance-report.json`, so point `--graveyard-root` at a copy to keep the committed report unchanged:

```sh
git clone https://github.com/foundry-rs/forge-std /tmp/forge-std
git -C /tmp/forge-std checkout v1.9.4
cp -R graveyard /tmp/gy
pnpm --filter @exhume/engine seance run --graveyard bec \
  --graveyard-root /tmp/gy --forge-std-dir /tmp/forge-std
```

On the author's machine this exited 0 after about 12 seconds, printed one JSON report on stdout, and wrote `/tmp/gy/bec/seance-report.json`. Exit codes are listed in `engine/src/seance/cli.ts`. The CLI has no option for `bec-planted`. That report is produced by `worker/scripts/make-planted-seed.sh`, which needs Docker and is described in `worker/README.md`, section 9.

**Apple Silicon.** solc 0.4.19 has no native arm64 macOS build. On the author's arm64 Mac, Foundry's solc directory (`~/Library/Application Support/svm/0.4.19`) holds an x86_64 binary, and the séance above ran with it. If it does not work on your machine, the Docker image under `worker/` (`worker/Dockerfile`: Foundry 1.5.1, solc 0.4.19 and 0.8.28) is the reference environment.

**Web.**

```sh
pnpm --filter web dev
```

`NEXT_PUBLIC_WORKER_URL` sets the worker the browser calls.

- Unset, in dev: static-only mode. The page uses the build-time data, shows "Live séances are unavailable. The counts shown are from build-time data.", and has no séance button.
- `next build` fails if it is unset or does not start with `https://`.
- Set (for example `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web dev`): the browser calls the worker directly. The worker's CORS allow-list must contain the page origin. The deployed worker allows `http://localhost:3000` and `https://exhume-ecru.vercel.app` (`worker/fly.toml`). Use port 3000 to try a local page against it.

`next dev` returned HTTP 200 for `/` both with the variable unset and set. Live runs from a local page were not tried.

**Worker.** API, Docker and Fly deployment are in `worker/README.md`.

## Availability

The public worker, `https://exhume-worker.fly.dev`, is a demonstration service with no authentication. It is meant to stay up until at least 29 Jan 2027, with no guarantee after that date. A GitHub Actions probe checks its read-only routes every 6 hours. If the worker is unreachable, the site shows the saved report that was built into the site, and the note "Live séances are unavailable".

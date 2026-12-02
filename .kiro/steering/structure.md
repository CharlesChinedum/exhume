---
inclusion: always
---

# Repository structure

- `engine/`: the séance engine (`engine/src/seance`: input generator, project generator, classifier, report, CLI).
- `worker/`: HTTP service that runs séances.
- `web/`: web app.
- `graveyard/<name>/`: one directory per dead contract, holding its source, metadata, and precomputed report. For each entry, the autopsy (`autopsy.json`) and the 0.8 port (`port.golden.sol`) are hand-checked files in `graveyard/<name>/`.
- An automated fetcher, autopsy, and codemod are future work.

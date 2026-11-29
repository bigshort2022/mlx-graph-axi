---
status: done
depends: [local-graph-workflow]
specs:
  - specs/corpus.md
  - specs/architecture.md
---

# Plan: Pilot corpus

## Scope

Phase 0 of the pilot roadmap: freeze the pilot graphs as a committed manifest that any checkout rebuilds byte-for-byte. In scope: `corpus/manifest.json`, the build and freeze tooling, `.corpus/` as the git-ignored cache, and npm scripts. Out of scope: measurement gates (plan `measurement-gate`), Elliptic all-features (165-column) variants, and any change to the CLI.

## Implements

- `specs/corpus.md` — Manifest, Graphs, Build.
- `specs/architecture.md` — development tooling is unshipped and is the only code that downloads.

## Approach

1. Pure recipe functions in `scripts/corpus/lib.mjs`, written test-first in `test/corpus.test.ts`: float32-identical number text, symmetrization, TU disjoint union, Elliptic step split, serialization, and comparison of results with the manifest.
2. `scripts/corpus.mjs build|freeze`: download through the cache with hash checks (system `unzip -p` for the archives), build every graph, and validate each with the CLI's own `loadGraph` from `dist/`.
3. Freeze the manifest once, then prove reproducibility by rebuilding into an empty cache and output directory.

## Validation

- [x] `npm test` covers the recipe functions, including the float32 text invariant and the symmetrization rules.
- [x] `npm run corpus:freeze` writes source hashes, graph hashes, and expected `inspect` results for 100 graphs (2 TU + 98 Elliptic).
- [x] A clean rebuild (empty `.corpus/`) with `npm run corpus:build` exits 0, matching every source and graph hash.
- [x] A changed source hash or graph result in the manifest makes `corpus:build` exit 1 and name the mismatch. (A tampered *built file* is not a meaningful case: every build rewrites the files from sources.)
- [x] The packed npm tarball contains neither `corpus/` nor `scripts/`.

## Risks / unknowns

- **Source availability.** The PyG mirrors for Twitch and LastFM Asia already resolve to nothing. If a source disappears, the build fails on that download; finding a replacement is a deliberate manifest change, never a silent substitution.
- **Large intermediate.** The Elliptic features CSV is about 660 MB uncompressed; it is streamed, not unpacked to disk.
- **`unzip` dependency.** Present on macOS and the Linux CI image; only the build needs it, not the unit tests.

## Notes

- Freeze (2026-11-28, M4 Pro): 4 sources downloaded (152.8 MB in total), 100 graphs built in 35 s. 50 graphs are benchmark-eligible: `mutag-188` (3,371 nodes, 7,442 edges, 7 features), `proteins-128` (7,265 / 27,320 / 3), and `elliptic-t02…t49-symmetrized`. All 49 directed Elliptic graphs are ineligible only for missing reverse edges, except `t01`. Both `t01` files exceed 8 MiB (8,725,220 and 8,811,496 bytes). This matches the pilot run exactly, including the TU file sizes (123,494 and 322,274 bytes).
- Reproducibility: after moving `.corpus/` aside, `npm run corpus:build` downloaded all 4 sources again, exited 0, and produced 100 graph files byte-identical (`shasum -a 256`) to the frozen build.
- Tamper checks: changing one hex digit of the `tu-mutag` source hash made the build exit 1 with `source tu-mutag: sha256 expected …, got …`. Changing `proteins-128`'s graph hash and its `benchmarkEligible` made it exit 1 with both mismatches named. After restoring, the build exited 0 and the manifest was byte-identical.
- `npm pack --dry-run`: 0 files under `corpus/`, `scripts/`, or `.corpus/`.
- Unit tests: `test/corpus.test.ts`, 16 tests. They failed first on the missing module, then passed.

## Follow-ups

- Deferred to plan `measurement-gate`: correctness and repeatability gates over the 50 eligible graphs.
- Deferred to the roadmap's phase 2: Elliptic all-features (165-column) graphs, now within the 1,024-column input limit. The pilot froze the 93 local features it actually measured.

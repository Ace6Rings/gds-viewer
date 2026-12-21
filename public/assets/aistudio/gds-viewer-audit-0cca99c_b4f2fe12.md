# GDS Viewer — Code Quality and Integrity Audit

**Reviewed revision:** [`0cca99c1b12f8a94a4da9b7638cf8864ee7f861f`](https://github.com/Ace6Rings/gds-viewer/commit/0cca99c1b12f8a94a4da9b7638cf8864ee7f861f)

## Executive summary

The preceding static review assessed this revision as advanced beta quality (8.5/10, qualitative). Dependency reproducibility, parser validation, hierarchy limits, GPU accounting and CI configuration have improved substantially. No new critical-severity defects were identified in the reviewed changes. Independent geometric verification remains outstanding.

## Previous findings

| ID | Finding | Status from preceding review |
|---|---|---|
| GDS-001 | Documentation mismatch | Fixed |
| GDS-002 | Automated verification | Partially fixed |
| GDS-003 | Worker cancellation | Previously mitigated |
| GDS-004 | Fragile HTML construction | Not reassessed |
| GDS-005 | Dependency reproducibility | Fixed |
| GDS-006 | Application state coupling | Not reassessed |
| GDS-007 | Network exposure | Previously mitigated |
| GDS-008 | Build and lint quality | Improved |
| GDS-009 | Positional layer arrays | Partially fixed |
| GDS-010 | Licensing | Previously fixed |
| GDS-011 | Negative PATH widths | Fixed at source level |
| GDS-012 | Unsupported transformations | Warning implemented |
| GDS-013 | Unbounded decompression | Fixed |
| GDS-014 | Binary record validation | Substantially fixed |
| GDS-015 | GPU memory budgets | Substantially fixed |
| GDS-016 | Nondeterministic sampling | Previously fixed |
| GDS-017 | Absolute PATH bounds | Substantially fixed |
| GDS-018 | Unbounded hierarchy traversal | Substantially fixed |
| GDS-019 | Parser state validation | Partially fixed |
| GDS-020 | Memoized hierarchy depth | Fixed |

## Residual findings

### GDS-021 — PATH join geometry and bounding boxes (Medium)

[Source: local-worker.js, lines 438–448](https://github.com/Ace6Rings/gds-viewer/blob/0cca99c1b12f8a94a4da9b7638cf8864ee7f861f/assets/local-worker.js#L438-L448); [drawing code](https://github.com/Ace6Rings/gds-viewer/blob/0cca99c1b12f8a94a4da9b7638cf8864ee7f861f/assets/local-worker.js#L610-L622).

Canvas miter joins may extend beyond half-width padding, especially at acute angles. This could cause incorrect bounds or viewport culling.

**Recommendation:** Define explicit PATH join semantics and compute matching conservative bounds.

**Acceptance criteria:** Acute-angle, reflected and magnified PATH fixtures match KLayout geometry within a documented tolerance; viewport culling never removes visible join geometry.

### GDS-022 — Incomplete library grammar validation (Medium)

[Source: local-worker.js, lines 217–268](https://github.com/Ace6Rings/gds-viewer/blob/0cca99c1b12f8a94a4da9b7638cf8864ee7f861f/assets/local-worker.js#L217-L268).

Individual records are validated, but complete mandatory library ordering and presence rules may not be enforced.

**Recommendation:** Introduce an explicit parser state machine consistent with the supported GDSII grammar.

**Acceptance criteria:** Missing, duplicated and out-of-order mandatory records are rejected deterministically; valid optional records remain supported.

### GDS-023 — PATH type aliasing (Medium)

Bitmask-based PATH type normalization can alias unsupported values to supported cap styles. PATHTYPE 4 receives a warning, but other unsupported values should also be handled explicitly.

**Recommendation:** Validate against an explicit supported-value set.

**Acceptance criteria:** Every supported PATH type has a fixture; unsupported values generate a clear warning or rejection rather than silent substitution.

### GDS-024 — Spatial bin key precision (Low)

[Source: local-worker.js, lines 451–454](https://github.com/Ace6Rings/gds-viewer/blob/0cca99c1b12f8a94a4da9b7638cf8864ee7f861f/assets/local-worker.js#L451-L454).

Numeric packing with a multiplier of 2^32 may exceed JavaScript safe integer precision for large bin coordinates. The expected risk is collisions and degraded spatial indexing performance.

**Recommendation:** Use tuple strings or nested maps, or prove the numeric key range is safe.

**Acceptance criteria:** Distinct supported bin coordinates never collide, including negative and extreme coordinates.

### GDS-025 — WASM allocation ceiling (Low)

Exponential memory growth can allocate more than the decompressed input limit. The input limit is not a hard process-memory ceiling.

**Recommendation:** Enforce a separate WASM allocation ceiling and account for temporary allocations and parser metadata.

**Acceptance criteria:** Growth requests beyond the configured ceiling fail cleanly; boundary tests cover allocation growth and cancellation.

## Resource limits reported in the preceding review

| Resource | Limit |
|---|---:|
| Decompressed input | 512 MiB |
| Records | 20,000,000 |
| Hierarchy depth | 128 |
| Instances per array | 1,000,000 |
| Elements per cell | 20,000,000 |
| Traversal visits | 2,000,000 |
| Render shapes | 10,000,000 |

These limits require runtime benchmarking. Centralized GPU accounting now covers full-layer, spatial-bin, resident-preview, region, streaming and static buffers according to the preceding review; actual GPU consumption remains unmeasured.

## Prioritized remediation checklist

- [ ] P1 — Verify PATH joins and acute-angle bounds against KLayout.
- [ ] P1 — Enforce strict library grammar.
- [ ] P1 — Reject or warn on unsupported PATH types.
- [ ] P1 — Establish independent differential geometry tests.
- [ ] P1 — Verify CI execution on Node.js 20 and 22.
- [ ] P1 — Add browser integration, worker cancellation and GPU stress tests.
- [ ] P2 — Use collision-free spatial bin keys.
- [ ] P2 — Enforce separate WASM allocation ceilings.
- [ ] P2 — Rebuild WASM from source in CI and verify reproducibility.
- [ ] P2 — Replace syntax-only linting with semantic analysis.

## Verification commands

Run in a clean checkout of the reviewed revision:

```sh
git rev-parse HEAD
npm ci
npm test
npm run lint
npm run build
```

Check the commit-specific CI results and WASM checksum workflow separately. Add differential geometry comparisons, malformed-input fuzz tests and large-layout benchmarks before claiming production readiness.

## Quality scorecard (qualitative)

| Category | Score / 10 |
|---|---:|
| Architecture | 8.5 |
| Performance engineering | 9 |
| Maintainability | 7 |
| Defensive programming | 8.5 |
| Documentation | 9 |
| Build reproducibility | 9 |
| Testing infrastructure | 8.5 |
| Licensing transparency | 8 |
| Overall assessment | 8.5 |

## Conclusion and limitations

Prioritize demonstrated correctness over additional architectural complexity. The project is promising for educational and internal engineering visualization, with public beta suitability conditional on runtime verification. Precision geometry verification is not established; DRC and tape-out sign-off are outside its intended scope.

This document consolidates the preceding commit-pinned static review; no new repository retrieval or execution was performed during document creation. Tests, CI success, WASM rebuild equivalence and residual edge cases were not independently verified at runtime. Findings are hypotheses requiring regression tests, and scores are subjective engineering judgments rather than certification results. No repository files were modified.

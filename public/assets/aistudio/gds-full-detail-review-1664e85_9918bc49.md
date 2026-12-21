# GDS Viewer — Full-detail preparation review

**Commit:** `1664e852dbd180de52a2de8e29ff095e119a5606`  
**Repository:** https://github.com/Ace6Rings/gds-viewer  
**Priority:** High

## Reported defect

**The GDS layout gets stuck at `Preparing full detail · 3/8`.** The user reports that preparation does not advance beyond this point. The counter indicates three of eight layer preparations have completed; it is not a time-weighted progress estimate. The fourth layer may be processing, retrying, packing or waiting for another stage. A deadlock, worker failure or resource exhaustion has not been ruled out.

Expected behavior: preparation advances to completion or explicitly reports a bounded failure, cancellation or reduced-detail fallback. The preview should remain responsive throughout.

## Source-level findings

These findings consolidate the preceding static review of the pinned revision. They are not runtime-confirmed diagnoses of the reported stall.

| ID | Severity | Finding |
|---|---|---|
| GDS-030 | High | Adaptive extraction can repeat hierarchy traversal up to seven times per layer. |
| GDS-031 | High | Worker geometry budget is not aligned with available GPU capacity. |
| GDS-032 | High | Rejecting pending promises may not stop active worker computation. |
| GDS-033 | Medium | Layer-only progress hides extraction, retry and packing activity. |
| GDS-034 | Medium | Packing may temporarily duplicate geometry storage. |
| GDS-035 | Medium | Long full-detail jobs can block queued viewport requests. |
| GDS-036 | Medium | Adaptive filtering and traversal limits can make full detail lossy or incomplete. |

### Repeated extraction

[Worker: adaptive packing](https://github.com/Ace6Rings/gds-viewer/blob/1664e852dbd180de52a2de8e29ff095e119a5606/assets/local-worker.js#L1102-L1122)

The previous review identified retry thresholds of 0, 0.25, 0.60, 1.25, 2.50, 5 and 10 normalized scene units. A dense layer can require multiple extraction attempts, discarding previous work on overflow. Eight layers could therefore require up to 56 attempts, although failed attempts may terminate early. This is a plausible explanation for the stall, not a confirmed root cause.

### Memory accounting

[Worker: preparation loop](https://github.com/Ace6Rings/gds-viewer/blob/1664e852dbd180de52a2de8e29ff095e119a5606/assets/local-worker.js#L1123-L1138)

The previously reviewed worker budget of 160 million floats corresponds to 610.35 MiB, compared with GPU budgets of 256 or 512 MiB. These budgets cover different allocation scopes; the worker should negotiate an appropriate preparation allowance with the renderer. A minimum per-layer allowance can also undermine the aggregate worker ceiling. Packing can temporarily retain both source blocks and contiguous output arrays. For example, 80 MB of rectangle data could require roughly 160 MB during packing, excluding other allocations.

### Cancellation and responsiveness

Verify that switching to Performance mode actually interrupts the active computation, rather than merely rejecting its promise. Use bounded work batches with cooperative cancellation, or terminate the worker when necessary. Avoid spawning additional workers that independently parse large layouts without aggregate memory accounting.

### Geometry integrity

Do not label filtered or truncated output as exact full detail. Report exact, simplified, incomplete and failed states separately. Preserve the original hierarchy and geometry for subsequent visible-region refinement.

## Recommended remediation

### P0 — Diagnose and resolve the reported 3/8 stall

- [ ] Reproduce with the affected GDS file and eight selected layers.
- [ ] Log layer ID, datatype, stage, attempt, elapsed time, visited instances, generated shapes, allocated bytes and remaining budget.
- [ ] Record worker errors, message errors, termination, transfer completion and GPU upload outcomes.
- [ ] Add periodic progress heartbeats during traversal and packing; distinguish slow work from a stalled worker.
- [ ] Enforce cumulative time/work and allocation budgets, including retries and temporary buffers.
- [ ] Ensure cancellation stops active computation and releases resources.
- [ ] Provide a clear error or reduced-detail fallback rather than leaving the UI indefinitely at 3/8.

### P1 — Improve preparation architecture

- [ ] Estimate layer complexity before extraction.
- [ ] Negotiate CPU preparation and GPU residency budgets before allocating geometry.
- [ ] Replace repeated full-chip extraction with bounded progressive extraction and reusable cell geometry.
- [ ] Stream spatial chunks and prioritize visible regions.
- [ ] Keep viewport requests responsive during background preparation.
- [ ] Eliminate unnecessary packing copies where feasible.
- [ ] Expose geometry fidelity and truncation explicitly.

## Suggested progress display

```text
Preparing detailed geometry · 3/8 layers
Current layer: <layer/datatype>
Stage: <traversal | packing | transfer | upload>
Attempt: <current>/<maximum>
Elapsed: <seconds>
Visited instances: <count>
Generated shapes: <count>
Allocated bytes: <bytes>/<budget>
Quality: <exact | adaptive | incomplete>
```

Use measured counters, not fabricated percentages or estimated completion times without a reliable workload estimate.

## Acceptance criteria

1. The affected layout no longer remains indefinitely at 3/8: it completes, cancels or reports an actionable bounded failure.
2. Per-layer telemetry identifies the stage and cause of any slow or failed preparation.
3. Preparation respects aggregate allocation and traversal limits, including retry and packing overhead.
4. Cancellation demonstrably stops active computation; stale messages cannot update a new layout.
5. Preview navigation remains responsive during preparation.
6. Exact and reduced-detail outputs are clearly distinguished; geometry fidelity is independently checked against KLayout where applicable.
7. Regression tests cover dense fourth-layer geometry, budget overflow, worker failure, cancellation and GPU allocation failure. Benchmark the actual affected file and representative large layouts.

## Conclusion

The main architectural concern is repeated expansion of hierarchical GDS geometry into full-chip buffers. Prefer parsing once, preserving hierarchy, reusing cell geometry and streaming visible detail. Instrument the current stall before committing to a major refactor.

## Audit limitations

This document consolidates the previous commit-pinned static review and the user's report that the GDS gets stuck at 3/8. The affected layout was not supplied or profiled. The stall has not been independently reproduced; no tests, CI runs or memory measurements were performed for this document. Root cause and performance improvements remain hypotheses pending telemetry. No repository files were modified.

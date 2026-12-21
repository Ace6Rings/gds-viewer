# GDS Viewer — Code Quality and Integrity Review

**Repository:** [Ace6Rings/gds-viewer](https://github.com/Ace6Rings/gds-viewer)  
**Reviewed commit:** [`ab8ff20bd84a4512c5c1757a2e916da838ae866b`](https://github.com/Ace6Rings/gds-viewer/commit/ab8ff20bd84a4512c5c1757a2e916da838ae866b)  
**Review type:** Static source review; runtime verification pending.

## Executive summary

The reviewed revision represents a substantial improvement over the initial implementation. Defensive parsing, deterministic sampling, worker lifecycle management, adaptive GPU budgets, regression tests and clearer documentation support a provisional beta-quality assessment. Preserve the specialized rendering architecture and prioritize geometric correctness, resource accounting and independent verification rather than a wholesale rewrite.

**Provisional quality score: 7.6/10.** This is a subjective engineering assessment, not a measured certification. Geometric correctness is excluded because it has not been independently verified.

## Quality scorecard

| Category | Score / 10 |
|---|---:|
| Architecture | 8 |
| Performance engineering | 8.5 |
| Maintainability | 6.5 |
| Defensive programming | 7.5 |
| Documentation accuracy | 9 |
| Build reproducibility | 6 |
| Testing infrastructure | 7.5 |
| Licensing transparency | 8 |

## Original findings — remediation status

| ID | Finding | Status |
|---|---|---|
| GDS-001 | Documentation mismatch | Fixed |
| GDS-002 | Automated verification | Partially fixed; independent oracle needed |
| GDS-003 | Worker cancellation | Substantially fixed |
| GDS-004 | Fragile HTML construction | Unresolved |
| GDS-005 | Dependency reproducibility | Pending verification |
| GDS-006 | Application state coupling | Partially fixed |
| GDS-007 | Network exposure | Mitigated and documented |
| GDS-008 | Build and lint quality | Partially fixed |
| GDS-009 | Positional layer arrays | Unresolved |
| GDS-010 | Licensing | GPLv3 license present |
| GDS-011 | Negative PATH widths | Drawing corrected; bounds concern remains |
| GDS-012 | Unsupported STRANS flags | Warning mechanism implemented; semantics still unsupported |
| GDS-013 | Unbounded decompression | Explicit input limit implemented |
| GDS-014 | Binary record validation | Substantially improved |
| GDS-015 | GPU memory budgets | Adaptive budgets implemented; accounting incomplete |
| GDS-016 | Nondeterministic sampling | Seeded PRNG implemented |

## Remaining findings

### GDS-017 — Absolute PATH width bounding-box inconsistency

**Severity:** High · Geometric correctness  
**Source:** [assets/local-worker.js, lines 294–338](https://github.com/Ace6Rings/gds-viewer/blob/ab8ff20bd84a4512c5c1757a2e916da838ae866b/assets/local-worker.js#L294-L338)

The drawing code distinguishes absolute and relative widths:

```javascript
ctx.lineWidth = width * (isAbs ? baseScale : Math.hypot(a,b));
```

Hierarchical bounds may still scale absolute-width geometry with reference magnification. For example, a 100 DBU absolute-width PATH under MAG=0.5 must retain its 100 DBU width, not a 50 DBU bounding width. Local padding may not protect ancestor or array-reference culling.

**Impact:** Potential clipping, omitted geometry and inaccurate extents.

**Recommendation:** Propagate absolute-width metadata and calculate conservative magnification-aware bounds throughout hierarchy traversal and spatial indexing.

**Acceptance criteria:** Regression fixtures for magnification below and above one, nested references, arrays, rotation, reflection and viewport-edge culling agree with KLayout.

### GDS-018 — Insufficient cumulative hierarchy expansion limits

**Severity:** High · Resource exhaustion  
**Source:** [assets/local-worker.js](https://github.com/Ace6Rings/gds-viewer/blob/ab8ff20bd84a4512c5c1757a2e916da838ae866b/assets/local-worker.js)

The reviewed implementation defines limits of 512 MiB decompressed input, 20 million records, hierarchy depth 128 and one million instances per AREF. Per-reference limits do not bound cumulative traversal: two nested million-instance arrays can represent a trillion leaf instances. The declared `maxElementsPerCell` limit also appeared unenforced in the reviewed parsing loop.

**Recommendation:** Enforce per-cell element limits, cumulative traversal and allocation budgets, render work limits and cancellation checkpoints. Clearly report truncated or incomplete previews.

**Acceptance criteria:** Adversarial nested-array fixtures terminate predictably within configured budgets without freezing the UI or silently claiming complete geometry.

### GDS-019 — Incomplete parser state validation

**Severity:** Medium · Input integrity

Default-valued attributes may mask missing mandatory records. Review missing LAYER, missing COLROW, record data-type validation, polygon closure and SNAME reset behavior.

**Recommendation:** Track record presence and element state explicitly; validate mandatory fields and record payloads before accepting each element. Distinguish missing attributes from valid zero values.

**Acceptance criteria:** Malformed fixtures are rejected with deterministic, actionable diagnostics; valid zero-valued attributes remain accepted.

### GDS-020 — Memoized hierarchy depth validation

**Severity:** Medium · Parser integrity

The hierarchy measurement routine skips previously processed cells using `cell.done`. In a shared-cell DAG, a cell visited first through a shallow path may subsequently be reached through a deeper path without its descendants being rechecked.

**Recommendation:** Memoize maximum descendant depth and validate combined depth on every reference traversal, while retaining cycle detection.

**Acceptance criteria:** A shared-cell fixture with shallow and deep paths produces the same depth-limit result regardless of traversal order.

### Additional concern — GPU allocation accounting

**Severity:** Medium · Resource management  
**Source:** [assets/prisms.js](https://github.com/Ace6Rings/gds-viewer/blob/ab8ff20bd84a4512c5c1757a2e916da838ae866b/assets/prisms.js)

Adaptive combined buffer budgets of 256/512 MiB improve on the earlier 1 GiB budget. Resident and region buffers may not be included in the same accounting, so the configured budget should not be treated as a hard ceiling on total GPU consumption.

**Recommendation:** Centralize accounting for all application-managed GPU allocations, including temporary allocations, eviction and context-loss cleanup.

## Strengths to preserve

- Web Workers and WebAssembly coordinate decoding.
- Hierarchical geometry representation and spatial culling.
- WebGL2 instancing and typed-array storage.
- Deterministic preview sampling and explicit resource constraints.
- Improved worker cancellation and defensive parsing.
- Clear documentation of unsupported features and visualization limitations.
- Automated parser regression fixtures and GPLv3 licensing.

## Prioritized remediation checklist

### P0 — Correctness and reliability

- [ ] Correct absolute PATH width bounds throughout the hierarchy.
- [ ] Enforce cumulative traversal budgets and per-cell element limits.
- [ ] Implement mandatory record and data-type validation.

### P1 — Verification and production readiness

- [ ] Correct memoized hierarchy depth validation.
- [ ] Add independent KLayout differential geometry tests using normalized integer-coordinate Boolean XOR where exact geometry is available.
- [ ] Account for all application-managed GPU buffer allocations.
- [ ] Verify dependency lockfile and automated CI.
- [ ] Add browser integration and worker cancellation tests.

### P2 — Maintainability and reproducibility

- [ ] Remove obsolete desktop integration code and fragile template manipulation.
- [ ] Replace positional process-layer arrays with named fields.
- [ ] Document reproducible WASM compilation and verify binary provenance.

## Suggested verification commands

Run from a clean checkout of the reviewed commit:

```bash
git rev-parse HEAD
git status --short
npm ci
npm test
npm run lint
npm run build
```

`npm ci` requires a committed compatible lockfile. Record the commit SHA, Node.js version, test output and CI results. Syntax checks alone do not establish runtime correctness.

## Final assessment

Credible beta-quality semiconductor visualization software, with strong performance-oriented architecture. Suitable for exploratory visualization subject to documented limitations; not established as a precision geometry verification or tape-out sign-off tool. The highest-value next step is independent geometry verification coupled with bounded traversal and allocation behavior.

## Review limitations

This document consolidates the preceding commit-pinned static review; it is not a new repository fetch or test run. The complete repository tree and dependency lockfile were not verified. Tests, CI, WASM binary equivalence, memory benchmarks and KLayout comparisons were not executed. New findings describe potential source-level defects requiring reproduction. Severity, priorities and numerical scores are reviewer judgments. No repository files were modified. Earlier stale-snapshot predictions are superseded by this review.

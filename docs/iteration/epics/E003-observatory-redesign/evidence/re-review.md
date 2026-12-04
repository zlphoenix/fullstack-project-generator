# Scoped independent re-review

Reviewed the five original findings in `/tmp/fpg-final-review.md` against current source and covering regressions. No implementation edits and no unchanged test rerun. Parent supplied fresh full-suite evidence: 113 pass, 0 fail, 513 assertions.

1. **ADDRESSED — manual association replacement.** `telemetry/src/insights.ts:346` resolves the latest manual link before checking task membership; imported refs remain in the artifact. `telemetry/test/observatory.test.ts:459` covers removing the old task and adding the corrected task without destroying provenance.
2. **ADDRESSED — incremental CI linkage.** `telemetry/src/integrations.ts:65` seeds SHA associations from retained artifacts; `syncProject` passes only same-project, same-repository artifacts at line 109. Two-sync regression at `telemetry/test/integrations.test.ts:50` checks pipeline/job/test-report links with no unchanged MR/commit in the second batch.
3. **ADDRESSED — explicit task_refs in weekly reports.** `telemetry/src/reviews.ts:28` reuses validated `taskRefs`, forms exactly-one task identity, and leaves shared references unallocated; explicit legacy Story fallback remains. `telemetry/test/improvement.test.ts:162` covers completion, attribution, cohort cost and duration, plus shared-reference handling.
4. **ADDRESSED — duplicate check names.** `telemetry/src/benchmarks.ts:55` rejects duplicate frozen names; line 69 rejects duplicate run evidence names. Tests at `telemetry/test/improvement.test.ts:167` and `:178` cover duplicate case checks and contradictory evidence.
5. **ADDRESSED — frozen config ID.** `telemetry/src/improvement-api.ts:53` rejects changed project/config_id snapshots using stable object comparison. `telemetry/src/benchmarks.ts:100` excludes historical mixed IDs from paired conclusions, retaining all-attempt diagnostics. Regression at `telemetry/test/improvement.test.ts:170` covers both behaviors.

Additional scoped checks: matching repository default branch now uses repository ID or normalized repository URL; safeKinds includes weekly supplemental notes and read-only sync diagnostics; runner output is persisted before upload, retries the same request on network/429/5xx, and retains the completed result on upload failure. Their covering regressions are present.

**Verdict:** all five requested fixes addressed. No new P1/P2 breakage identified in the fix wave. Spec/quality re-review approved within this scope. Remote credentials, OS sandboxing and container operation remain the documented verification boundaries.

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_CONDITIONS = [
  'new_category',
  'different_angle',
  'same_shape_diff_color',
  'same_color_diff_shape',
  'absent',
  'blur',
  'occlusion'
];

function finiteNonNegative(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];
}

function conditionSet(query) {
  const conditions = uniqueStrings([
    ...(Array.isArray(query.conditions) ? query.conditions : []),
    ...(query.condition ? [query.condition] : [])
  ]);
  return conditions;
}

/**
 * Evaluate a completed blind test record.
 *
 * The score is descriptive only. `acceptance.passed` is true only for a real
 * 90-item archive with all required conditions and protocol checks satisfied.
 */
export function scoreBlindTest(record) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.queries)) {
    throw new Error('Blind-test record must be an object with a queries array');
  }

  const queries = record.queries.map((query, index) => {
    if (!query || typeof query !== 'object') {
      throw new Error(`Query ${index + 1} is not an object`);
    }
    const isAnswerable = query.isAnswerable === true;
    const targetItemIds = uniqueStrings(query.targetItemIds);
    const returnedTop20 = uniqueStrings(query.returnedTop20);
    if (isAnswerable && targetItemIds.length === 0) {
      throw new Error(`Answerable query ${query.id || index + 1} has no targetItemIds`);
    }
    if (!isAnswerable && targetItemIds.length > 0) {
      throw new Error(`Empty query ${query.id || index + 1} must not have targetItemIds`);
    }
    if (returnedTop20.length > 20) {
      throw new Error(`Query ${query.id || index + 1} returned more than 20 candidates`);
    }
    const returnedSet = new Set(returnedTop20);
    const hits = targetItemIds.filter((itemId) => returnedSet.has(itemId));
    const querySeconds = Number(query.querySeconds);
    const manualSearchSeconds = Number(query.manualSearchSeconds);
    const falseConfirmedRaw = query.falseConfirmedCount ?? query.confirmedWrongCount;
    const falseConfirmedCount = falseConfirmedRaw === null || falseConfirmedRaw === undefined
      ? null
      : finiteNonNegative(falseConfirmedRaw, NaN);
    return {
      id: String(query.id || `Q${String(index + 1).padStart(2, '0')}`),
      isAnswerable,
      conditions: conditionSet(query),
      targetCount: targetItemIds.length,
      hitCount: hits.length,
      hits,
      recallAt20: targetItemIds.length ? hits.length / targetItemIds.length : null,
      reviewOutcome: query.reviewOutcome || null,
      humanReviewed: query.humanReviewed === true,
      returnedListProvided: Array.isArray(query.returnedTop20),
      falseConfirmedCount: Number.isFinite(falseConfirmedCount) ? falseConfirmedCount : null,
      querySeconds: Number.isFinite(querySeconds) && querySeconds > 0 ? querySeconds : null,
      manualSearchSeconds: Number.isFinite(manualSearchSeconds) && manualSearchSeconds > 0
        ? manualSearchSeconds
        : null
    };
  });

  const answerable = queries.filter((query) => query.isAnswerable);
  const empty = queries.filter((query) => !query.isAnswerable);
  const totalTargets = answerable.reduce((sum, query) => sum + query.targetCount, 0);
  const totalHits = answerable.reduce((sum, query) => sum + query.hitCount, 0);
  const top20Recall = totalTargets > 0 ? totalHits / totalTargets : 0;

  const reviewedEmpty = empty.filter((query) => query.humanReviewed);
  const emptyNoMatchConfirmed = empty.filter((query) =>
    query.humanReviewed && query.reviewOutcome === 'no_match'
  ).length;
  const emptyErrorCountsComplete = empty.every((query) => query.falseConfirmedCount != null);
  const falseConfirmedEmptyCount = emptyErrorCountsComplete
    ? empty.reduce((sum, query) => sum + query.falseConfirmedCount, 0)
    : null;
  const archivedItems = finiteNonNegative(record.archiveItemCount);

  const duplicateQueryIds = queries
    .map((query) => query.id)
    .filter((id, index, values) => values.indexOf(id) !== index);
  const timed = queries.filter((query) => query.querySeconds != null && query.manualSearchSeconds != null);
  const missingTimingQueryIds = queries
    .filter((query) => query.querySeconds == null || query.manualSearchSeconds == null)
    .map((query) => query.id);
  const missingReturnedListQueryIds = queries
    .filter((query) => !query.returnedListProvided)
    .map((query) => query.id);
  const missingReviewQueryIds = queries
    .filter((query) => !query.humanReviewed)
    .map((query) => query.id);
  const missingErrorCountQueryIds = queries
    .filter((query) => query.falseConfirmedCount == null)
    .map((query) => query.id);
  const totalQuerySeconds = timed.reduce((sum, query) => sum + query.querySeconds, 0);
  const totalManualSeconds = timed.reduce((sum, query) => sum + query.manualSearchSeconds, 0);
  const efficiencyImprovement = totalManualSeconds > 0
    ? 1 - totalQuerySeconds / totalManualSeconds
    : null;

  const errorsBefore = finiteNonNegative(record.errors?.beforeReview, NaN);
  const errorsAfter = finiteNonNegative(record.errors?.afterReview, NaN);
  const errorCountsProvided = Number.isFinite(errorsBefore) && Number.isFinite(errorsAfter);
  const errorCountNonIncreasing = errorCountsProvided ? errorsAfter <= errorsBefore : null;
  const finalErrorRate = errorCountsProvided && archivedItems > 0 ? errorsAfter / archivedItems : null;

  const baseline = record.manualBaseline && typeof record.manualBaseline === 'object'
    ? record.manualBaseline
    : null;
  const baselineErrors = finiteNonNegative(baseline?.errors, NaN);
  const baselineSampleSize = finiteNonNegative(baseline?.sampleSize, NaN);
  const providedBaselineRate = baseline?.errorRate === null || baseline?.errorRate === undefined
    ? NaN
    : Number(baseline.errorRate);
  const derivedBaselineRate = Number.isFinite(baselineErrors) && baselineSampleSize > 0
    ? baselineErrors / baselineSampleSize
    : NaN;
  const manualBaselineErrorRate = finiteNonNegative(providedBaselineRate, derivedBaselineRate);
  const baselineRateConsistent = !Number.isFinite(providedBaselineRate)
    || (Number.isFinite(derivedBaselineRate)
      && Math.abs(providedBaselineRate - derivedBaselineRate) <= 0.00005);
  const baselineOperator = String(baseline?.operator || '').trim();
  const baselineCompletedAt = Date.parse(baseline?.completedAt || '');
  const baselineTraceable = Boolean(
    baseline
    && baseline.independent === true
    && baseline.kind === 'independent_manual_baseline'
    && baselineOperator.length >= 2
    && Number.isFinite(baselineCompletedAt)
    && String(baseline.method || '').trim().length >= 10
    && Number.isFinite(baselineErrors)
    && Number.isFinite(baselineSampleSize)
    && baselineSampleSize > 0
    && baselineErrors <= baselineSampleSize
    && Number.isFinite(manualBaselineErrorRate)
    && manualBaselineErrorRate >= 0
    && manualBaselineErrorRate <= 1
    && baselineRateConsistent
  );
  const finalErrorRateCompared = Number.isFinite(finalErrorRate)
    && baselineTraceable
    && finalErrorRate <= manualBaselineErrorRate;

  const observedConditions = new Set(queries.flatMap((query) => query.conditions));
  const missingConditions = REQUIRED_CONDITIONS.filter((condition) => !observedConditions.has(condition));

  const duplicateCheck = record.workflowChecks?.duplicateUploadIdempotent === true;
  const manualEntryCheck = record.workflowChecks?.aiOmissionManualSupplement === true;

  const placementSeconds = finiteNonNegative(record.costs?.placementSeconds, NaN);
  const photoSeconds = finiteNonNegative(record.costs?.photoSeconds, NaN);
  const archiveSeconds = finiteNonNegative(record.costs?.archiveSeconds, NaN);
  const costsComplete = [placementSeconds, photoSeconds, archiveSeconds].every(Number.isFinite);
  const extraFieldCostSeconds = costsComplete
    ? placementSeconds + photoSeconds + archiveSeconds
    : null;

  const archiveSizeOk = archivedItems === 90;
  const batchCountOk = finiteNonNegative(record.archiveBatchCount) === 10;
  const realData = record.sampleSource === 'real_physical_items';
  const operators = record.operators && typeof record.operators === 'object' ? record.operators : {};
  const archiveBuilder = String(operators.archiveBuilder || '').trim();
  const independentQuerySetter = String(operators.independentQuerySetter || '').trim();
  const reviewer = String(operators.reviewer || '').trim();
  const executedAtValid = Number.isFinite(Date.parse(record.executedAt || ''));
  const archiveManifestValid = /^[a-f0-9]{64}$/i.test(String(record.archiveManifestSha256 || ''));
  const traceabilityComplete = Boolean(
    record.protocolVersion === 'tidetrace-blind-v1'
    && String(record.recordId || '').trim().length >= 8
    && executedAtValid
    && archiveBuilder.length >= 2
    && independentQuerySetter.length >= 2
    && reviewer.length >= 2
    && archiveBuilder !== independentQuerySetter
    && String(record.model || '').trim().length >= 2
    && archiveManifestValid
    && duplicateQueryIds.length === 0
    && missingReturnedListQueryIds.length === 0
    && missingReviewQueryIds.length === 0
    && missingErrorCountQueryIds.length === 0
  );
  const hasAnswerable = answerable.length > 0;
  const hasEmpty = empty.length > 0;
  const emptyReviewComplete = empty.length > 0 && emptyNoMatchConfirmed === empty.length
    && emptyErrorCountsComplete;
  const timingComplete = queries.length > 0 && missingTimingQueryIds.length === 0;
  const recallGoalMet = totalTargets > 0 && top20Recall >= 0.8;
  const efficiencyGoalMet = timingComplete && efficiencyImprovement != null && efficiencyImprovement >= 0.3;
  const emptyErrorGoalMet = hasEmpty && emptyReviewComplete && falseConfirmedEmptyCount === 0;

  const gates = {
    realPhysicalData: realData,
    archive90ItemsIn10Batches: archiveSizeOk && batchCountOk,
    requiredConditionsCovered: missingConditions.length === 0,
    answerableQueriesPresent: hasAnswerable,
    emptyQueriesPresentAndReviewed: emptyReviewComplete,
    timingCompleteForEveryQuery: timingComplete,
    top20RecallAtLeast80Percent: recallGoalMet,
    emptyTasksHaveZeroFalseConfirmations: emptyErrorGoalMet,
    efficiencyImprovedAtLeast30Percent: efficiencyGoalMet,
    finalErrorsNotIncreased: errorCountNonIncreasing === true,
    independentManualBaselineTraceable: baselineTraceable,
    finalErrorRateNotAboveManualBaseline: finalErrorRateCompared,
    acceptanceDataTraceable: traceabilityComplete,
    fieldCostsComplete: costsComplete,
    duplicateUploadIdempotent: duplicateCheck,
    aiOmissionManualSupplementVerified: manualEntryCheck
  };

  return {
    protocolVersion: record.protocolVersion || 'unknown',
    sampleSource: record.sampleSource || 'unknown',
    archiveItemCount: archivedItems,
    archiveBatchCount: finiteNonNegative(record.archiveBatchCount),
    counts: {
      queries: queries.length,
      answerableQueries: answerable.length,
      emptyQueries: empty.length,
      timedQueries: timed.length,
      missingTimingQueryIds,
      missingReturnedListQueryIds,
      missingReviewQueryIds,
      missingErrorCountQueryIds
    },
    retrieval: {
      targetItems: totalTargets,
      targetItemsRecoveredInTop20: totalHits,
      recallAt20: top20Recall,
      recallPercent: Number((top20Recall * 100).toFixed(2)),
      goalPercent: 80,
      perQuery: answerable.map((query) => ({
        id: query.id,
        targetCount: query.targetCount,
        hitCount: query.hitCount,
        recallAt20: query.recallAt20,
        hits: query.hits
      }))
    },
    emptyTasks: {
      count: empty.length,
      humanReviewed: reviewedEmpty.length,
      markedNoMatch: emptyNoMatchConfirmed,
      falseConfirmedCount: falseConfirmedEmptyCount
    },
    efficiency: {
      timedQueries: timed.length,
      querySeconds: Number(totalQuerySeconds.toFixed(2)),
      manualSearchSeconds: Number(totalManualSeconds.toFixed(2)),
      improvement: efficiencyImprovement,
      improvementPercent: efficiencyImprovement == null
        ? null
        : Number((efficiencyImprovement * 100).toFixed(2)),
      complete: timingComplete,
      goalPercent: 30
    },
    errors: {
      beforeReview: errorCountsProvided ? errorsBefore : null,
      afterReview: errorCountsProvided ? errorsAfter : null,
      nonIncreasing: errorCountNonIncreasing,
      finalErrorRate,
      independentManualBaseline: baselineTraceable ? {
        errors: baselineErrors,
        sampleSize: baselineSampleSize,
        errorRate: manualBaselineErrorRate,
        operator: baselineOperator,
        completedAt: baseline.completedAt,
        method: baseline.method
      } : null,
      finalErrorRateNotAboveBaseline: finalErrorRateCompared
    },
    traceability: {
      complete: traceabilityComplete,
      protocolVersion: record.protocolVersion || null,
      recordId: record.recordId || null,
      executedAt: record.executedAt || null,
      model: record.model || null,
      archiveManifestSha256: record.archiveManifestSha256 || null,
      duplicateQueryIds,
      missingReturnedListQueryIds,
      missingReviewQueryIds,
      missingErrorCountQueryIds
    },
    conditionCoverage: {
      required: REQUIRED_CONDITIONS,
      observed: [...observedConditions].sort(),
      missing: missingConditions
    },
    workflowChecks: {
      duplicateUploadIdempotent: duplicateCheck,
      aiOmissionManualSupplement: manualEntryCheck
    },
    costs: {
      placementSeconds: Number.isFinite(placementSeconds) ? placementSeconds : null,
      photoSeconds: Number.isFinite(photoSeconds) ? photoSeconds : null,
      archiveSeconds: Number.isFinite(archiveSeconds) ? archiveSeconds : null,
      complete: costsComplete,
      totalExtraFieldCostSeconds: extraFieldCostSeconds,
      perArchivedItemSeconds: extraFieldCostSeconds != null && archivedItems > 0
        ? Number((extraFieldCostSeconds / archivedItems).toFixed(2))
        : null
    },
    acceptance: {
      gates,
      passed: Object.values(gates).every(Boolean),
      note: 'A pass requires real physical items, independent third-party queries, and complete human review. Synthetic fixtures are not valid evidence.'
    }
  };
}

function printSummary(result, outputPath) {
  const { retrieval, emptyTasks, efficiency, errors, costs, acceptance } = result;
  console.log(`TideTrace blind-test score: ${acceptance.passed ? 'PASS' : 'NOT ACCEPTED'}`);
  console.log(`Archive: ${result.archiveItemCount} items / ${result.archiveBatchCount} batches (${result.sampleSource})`);
  console.log(`Top-20 recall: ${retrieval.targetItemsRecoveredInTop20}/${retrieval.targetItems} (${retrieval.recallPercent}%)`);
  console.log(`Empty tasks: ${emptyTasks.markedNoMatch}/${emptyTasks.count} reviewed no-match; false confirmations=${emptyTasks.falseConfirmedCount}`);
  console.log(`Efficiency: ${efficiency.improvementPercent == null ? 'not measured' : `${efficiency.improvementPercent}%`}`);
  console.log(`Errors before/after: ${errors.beforeReview ?? 'n/a'} -> ${errors.afterReview ?? 'n/a'}`);
  console.log(`Extra field cost: ${costs.totalExtraFieldCostSeconds}s total / ${costs.perArchivedItemSeconds ?? 'n/a'}s per item`);
  const failed = Object.entries(acceptance.gates).filter(([, value]) => !value).map(([key]) => key);
  if (failed.length) console.log(`Unmet gates: ${failed.join(', ')}`);
  if (outputPath) console.log(`Result written: ${outputPath}`);
}

function parseArgs(argv) {
  const input = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;
  const outputIndex = argv.indexOf('--output');
  return {
    input,
    output: outputIndex >= 0 ? argv[outputIndex + 1] || null : null,
    strict: argv.includes('--strict'),
    json: argv.includes('--json')
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    console.error('Usage: node scripts/blind-test-score.mjs <result.json> [--output scored.json] [--strict] [--json]');
    process.exit(2);
  }
  try {
    const inputPath = path.resolve(args.input);
    const record = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    const result = scoreBlindTest(record);
    if (args.output) {
      const outputPath = path.resolve(args.output);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
    }
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else printSummary(result, args.output ? path.resolve(args.output) : null);
    if (args.strict && !result.acceptance.passed) process.exit(1);
  } catch (error) {
    console.error(`Blind-test scoring failed: ${error.message}`);
    process.exit(2);
  }
}

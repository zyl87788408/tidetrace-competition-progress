import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_CONDITIONS, scoreBlindTest } from '../scripts/blind-test-score.mjs';

test('blind-test scorer computes protocol metrics without treating a fixture as acceptance evidence', () => {
  const record = {
    protocolVersion: 'tidetrace-blind-v1',
    sampleSource: 'engineering_fixture_not_field_data',
    archiveItemCount: 90,
    archiveBatchCount: 10,
    queries: [
      {
        id: 'Q01',
        isAnswerable: true,
        conditions: ['new_category', 'different_angle'],
        targetItemIds: ['a', 'b'],
        returnedTop20: ['a', 'x'],
        querySeconds: 20,
        manualSearchSeconds: 50
      },
      {
        id: 'Q02',
        isAnswerable: true,
        conditions: ['same_shape_diff_color', 'same_color_diff_shape', 'blur', 'occlusion'],
        targetItemIds: ['c', 'd'],
        returnedTop20: ['c', 'd'],
        querySeconds: 10,
        manualSearchSeconds: 30
      },
      {
        id: 'Q03',
        isAnswerable: false,
        conditions: ['absent'],
        targetItemIds: [],
        returnedTop20: ['a'],
        humanReviewed: true,
        reviewOutcome: 'no_match',
        falseConfirmedCount: 0,
        querySeconds: 10,
        manualSearchSeconds: 30
      }
    ],
    errors: { beforeReview: 2, afterReview: 2 },
    workflowChecks: { duplicateUploadIdempotent: true, aiOmissionManualSupplement: true },
    costs: { placementSeconds: 90, photoSeconds: 180, archiveSeconds: 270 }
  };

  const result = scoreBlindTest(record);
  assert.deepEqual(result.conditionCoverage.missing, []);
  assert.equal(REQUIRED_CONDITIONS.length, 7);
  assert.equal(result.retrieval.targetItems, 4);
  assert.equal(result.retrieval.targetItemsRecoveredInTop20, 3);
  assert.equal(result.retrieval.recallPercent, 75);
  assert.equal(result.emptyTasks.falseConfirmedCount, 0);
  assert.equal(result.efficiency.improvementPercent, 63.64);
  assert.equal(result.costs.perArchivedItemSeconds, 6);
  assert.equal(result.acceptance.gates.realPhysicalData, false);
  assert.equal(result.acceptance.gates.top20RecallAtLeast80Percent, false);
  assert.equal(result.acceptance.gates.acceptanceDataTraceable, false);
  assert.equal(result.acceptance.passed, false);
});

test('blind-test scorer keeps partial timing descriptive but never passes an incompletely timed protocol', () => {
  const result = scoreBlindTest({
    sampleSource: 'engineering_fixture_not_field_data',
    archiveItemCount: 90,
    archiveBatchCount: 10,
    queries: [
      {
        isAnswerable: true,
        targetItemIds: ['a'],
        returnedTop20: ['a'],
        querySeconds: 10,
        manualSearchSeconds: 50
      },
      {
        isAnswerable: true,
        targetItemIds: ['b'],
        returnedTop20: ['b'],
        querySeconds: 999
      }
    ]
  });

  assert.equal(result.efficiency.timedQueries, 1);
  assert.equal(result.efficiency.querySeconds, 10);
  assert.equal(result.efficiency.manualSearchSeconds, 50);
  assert.equal(result.efficiency.improvementPercent, 80);
  assert.equal(result.efficiency.complete, false);
  assert.deepEqual(result.counts.missingTimingQueryIds, ['Q02']);
  assert.equal(result.acceptance.gates.timingCompleteForEveryQuery, false);
  assert.equal(result.acceptance.gates.efficiencyImprovedAtLeast30Percent, false);
  assert.equal(result.acceptance.passed, false);
});

test('blind-test scorer never turns a missing false-confirmation count into zero', () => {
  const missing = scoreBlindTest({
    sampleSource: 'engineering_fixture_not_field_data',
    archiveItemCount: 90,
    archiveBatchCount: 10,
    queries: [{
      id: 'EMPTY-1',
      isAnswerable: false,
      targetItemIds: [],
      returnedTop20: ['a'],
      humanReviewed: true,
      reviewOutcome: 'no_match',
      querySeconds: 4,
      manualSearchSeconds: 9
    }]
  });
  const zero = scoreBlindTest({
    sampleSource: 'engineering_fixture_not_field_data',
    archiveItemCount: 90,
    archiveBatchCount: 10,
    queries: [{
      id: 'EMPTY-1',
      isAnswerable: false,
      targetItemIds: [],
      returnedTop20: ['a'],
      humanReviewed: true,
      reviewOutcome: 'no_match',
      falseConfirmedCount: 0,
      querySeconds: 4,
      manualSearchSeconds: 9
    }]
  });

  assert.equal(missing.emptyTasks.falseConfirmedCount, null);
  assert.equal(missing.acceptance.gates.emptyQueriesPresentAndReviewed, false);
  assert.equal(missing.acceptance.gates.emptyTasksHaveZeroFalseConfirmations, false);
  assert.equal(zero.emptyTasks.falseConfirmedCount, 0);
  assert.equal(zero.acceptance.gates.emptyQueriesPresentAndReviewed, true);
});

test('blind-test scorer requires an independent, traceable manual error-rate baseline', () => {
  const record = {
    protocolVersion: 'engineering_fixture',
    sampleSource: 'engineering_fixture_not_field_data',
    archiveItemCount: 90,
    archiveBatchCount: 10,
    queries: [],
    errors: { beforeReview: 2, afterReview: 1 }
  };
  const missing = scoreBlindTest(record);
  const baseline = scoreBlindTest({
    ...record,
    manualBaseline: {
      kind: 'independent_manual_baseline',
      independent: true,
      errors: 2,
      sampleSize: 90,
      errorRate: 2 / 90,
      operator: 'independent-reviewer',
      completedAt: '2026-12-30T09:00:00Z',
      method: 'visual search without TideTrace ranking'
    }
  });

  assert.equal(missing.acceptance.gates.independentManualBaselineTraceable, false);
  assert.equal(missing.acceptance.gates.finalErrorRateNotAboveManualBaseline, false);
  assert.equal(baseline.acceptance.gates.independentManualBaselineTraceable, true);
  assert.equal(baseline.acceptance.gates.finalErrorRateNotAboveManualBaseline, true);
  assert.equal(baseline.errors.finalErrorRate, 1 / 90);
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runStatusLabel, runStatusTone } from '@/lib/run-status';
import { taskStatusLabel, taskStatusTone } from '@/lib/task-status';

/**
 * The status vocabulary (Phase 6A, step 7 — the honest degradation).
 *
 * The words are what keeps the app honest: a task that has **not started** is
 * not "running", a queued run is not "working", and a failure is never
 * dressed up as a success.
 */
describe('the task statuses', () => {
  it('says when a task has not started', () => {
    assert.equal(taskStatusLabel('pending'), 'Not started');
  });

  it('says that a task waits for the user', () => {
    assert.equal(taskStatusLabel('awaiting_approval'), 'Awaiting your approval');
    assert.equal(taskStatusLabel('awaiting_review'), 'Awaiting your review');
  });

  it('never dresses a failure up as a success', () => {
    assert.equal(taskStatusLabel('failed'), 'Failed');
    assert.equal(taskStatusTone('failed'), 'danger');
    assert.equal(taskStatusLabel('completed'), 'Completed');
    assert.equal(taskStatusTone('completed'), 'success');
  });

  it('says that a task was stopped or skipped', () => {
    assert.equal(taskStatusLabel('cancelled'), 'Stopped');
    assert.equal(taskStatusLabel('skipped'), 'Skipped');
  });
});

describe('the run statuses', () => {
  it('says that a run is queued — not that it is working', () => {
    assert.equal(runStatusLabel('queued'), 'Queued');
    assert.equal(runStatusTone('queued'), 'neutral');
  });

  it('says that a run is paused', () => {
    assert.equal(runStatusLabel('paused'), 'Paused');
  });

  it('says that a run waits for the user', () => {
    assert.equal(runStatusLabel('awaiting_approval'), 'Awaiting your approval');
    assert.equal(runStatusTone('awaiting_approval'), 'warning');
  });

  it('never dresses a failure up as a success', () => {
    assert.equal(runStatusLabel('failed'), 'Failed');
    assert.equal(runStatusTone('failed'), 'danger');
    assert.equal(runStatusLabel('succeeded'), 'Succeeded');
    assert.equal(runStatusTone('succeeded'), 'success');
  });
});

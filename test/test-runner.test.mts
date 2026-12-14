import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coupledOptions } from '../scripts/test-coupled.mts';
import { removeSharedMongo } from './helpers/coupled-mongo.mts';

test('coupled runner bounds aggregate file concurrency and rejects unknown flags', () => {
  for (const value of ['0', '7', '-1', '1.5', 'Infinity', '2junk'])
    assert.throws(() => coupledOptions(['--workers', value]));
  assert.throws(() => coupledOptions(['--test-concurrency', '20']));
  assert.throws(() => coupledOptions(['--workers']));
  assert.throws(() => coupledOptions(['--mongo', 'development']));
  assert.throws(() => coupledOptions(['../other.test.mts']));
  assert.throws(
    () => coupledOptions(['test/harness/coupled.test.mts']),
    'nested runners must not bypass the worker limit'
  );
  assert.equal(coupledOptions(['--workers', '6']).workers, 6);
});

test('the go-v1 and launch coupled suites need different servers and never share a run', () => {
  assert.equal(coupledOptions([]).suite, 'go-v1');
  assert.deepEqual(coupledOptions(['--suite', 'launch']), {
    workers: 6,
    profile: undefined,
    pattern: undefined,
    files: [],
    suite: 'launch',
  });
  const launch = coupledOptions(['test/coupled-launch/service.test.mts']);
  assert.deepEqual([launch.suite, launch.files], ['launch', ['test/coupled-launch/service.test.mts']]);
  assert.throws(
    () => coupledOptions(['test/coupled-launch/service.test.mts', 'test/coupled/resume-start.test.mts']),
    /separately/
  );
  assert.throws(() => coupledOptions(['--suite', 'go-v1', 'test/coupled-launch/service.test.mts']), /separately/);
  for (const file of ['test/coupled/resume-start.test.mts', 'test/harness/lifecycle-fixture.mts'])
    assert.throws(() => coupledOptions(['--suite', 'launch', file]), /separately/, 'a requested file is never dropped');
  assert.throws(() => coupledOptions(['--suite', 'other']));
  assert.throws(() => coupledOptions(['test/coupled-launch/../coupled/x.test.mts']));
});

test('fixture cleanup refuses a non-owned container or volume before contacting Docker', async () => {
  await assert.rejects(
    removeSharedMongo({
      token: 'foreign',
      container: 'coldharvest-dev',
      volume: 'normal-data',
      port: 27018,
      directory: '/tmp',
    }),
    /Refusing cleanup/
  );
  const token = 'a'.repeat(24);
  await assert.rejects(
    removeSharedMongo({
      token,
      container: `ch-client-test-${token}`,
      volume: 'normal-data',
      port: 27018,
      directory: '/tmp',
    }),
    /Refusing cleanup/
  );
});

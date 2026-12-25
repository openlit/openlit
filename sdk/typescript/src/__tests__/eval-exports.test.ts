import openlit, { isPassed, getFailedEvals, isAllPassed, getPassRate } from '../index';
import * as evals from '../evals';

// The docs import these helpers from the package root:
//   import openlit, { isPassed, getFailedEvals, isAllPassed, getPassRate } from 'openlit';
describe('eval helpers are exported from the package root', () => {
  test('the documented helpers are the evals implementations', () => {
    expect(isPassed).toBe(evals.isPassed);
    expect(getFailedEvals).toBe(evals.getFailedEvals);
    expect(isAllPassed).toBe(evals.isAllPassed);
    expect(getPassRate).toBe(evals.getPassRate);
  });

  test('openlit.eval and openlit.evalBatch are still available on the default export', () => {
    expect(typeof (openlit as any).eval).toBe('function');
    expect(typeof (openlit as any).evalBatch).toBe('function');
  });
});

export interface OfflineEvaluation {
  type: string;
  score: number;
  verdict: string;
  classification: string;
  explanation: string;
}

export interface ContextInfo {
  ruleMatched: boolean;
  matchingRuleIds: string[];
  contextEntityIds: string[];
  userContextsCount: number;
}

export interface OfflineEvalResult {
  success: boolean;
  evaluations: OfflineEvaluation[];
  contextApplied?: ContextInfo;
  metadata?: Record<string, any>;
  error?: string;
}

export interface EvalType {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  isCustom: boolean;
  thresholdScore?: number;
}

export interface BatchEvalResult {
  results: OfflineEvalResult[];
  runId?: string;
}

export interface EvalOptions {
  prompt: string;
  response: string;
  contexts?: string[];
  evalTypes?: string[];
  attributes?: Record<string, string | number | boolean>;
  thresholdScore?: number;
  storeResults?: boolean;
  runId?: string;
  metadata?: Record<string, string>;
  openlitApiKey?: string;
  openlitUrl?: string;
  printResults?: boolean;
}

export interface EvalBatchOptions {
  dataset: Array<{
    prompt: string;
    response: string;
    contexts?: string[];
    evalTypes?: string[];
    attributes?: Record<string, string | number | boolean>;
    thresholdScore?: number;
    metadata?: Record<string, string>;
  }>;
  evalTypes?: string[];
  attributes?: Record<string, string | number | boolean>;
  thresholdScore?: number;
  storeResults?: boolean;
  runId?: string;
  maxConcurrent?: number | null;
  openlitApiKey?: string;
  openlitUrl?: string;
  printResults?: boolean;
}

export interface EvalTypesOptions {
  openlitApiKey?: string;
  openlitUrl?: string;
}

/**
 * True only if the evaluation succeeded and every evaluation returned 'no'.
 * An empty `evaluations` list, or a verdict other than 'yes'/'no' (missing,
 * 'error', ...), is not a pass: nothing was verified.
 */
export function isPassed(result: OfflineEvalResult): boolean {
  if (!result.success || result.evaluations.length === 0) return false;
  return result.evaluations.every(e => (e.verdict || '').toLowerCase() === 'no');
}

export function getFailedEvals(result: OfflineEvalResult): OfflineEvaluation[] {
  return result.evaluations.filter(e => (e.verdict || '').toLowerCase() === 'yes');
}

/** Evaluations whose verdict is neither 'yes' nor 'no' (nothing was decided). */
export function getInconclusiveEvals(result: OfflineEvalResult): OfflineEvaluation[] {
  return result.evaluations.filter(e => !['yes', 'no'].includes((e.verdict || '').toLowerCase()));
}

/** A result that ran but neither passed nor returned a 'yes' verdict. */
export function isInconclusive(result: OfflineEvalResult): boolean {
  return result.success && !isPassed(result) && getFailedEvals(result).length === 0;
}

export function isAllPassed(batch: BatchEvalResult): boolean {
  return batch.results.length > 0 && batch.results.every(r => isPassed(r));
}

export function getPassRate(batch: BatchEvalResult): number {
  if (batch.results.length === 0) return 0;
  return batch.results.filter(r => isPassed(r)).length / batch.results.length;
}

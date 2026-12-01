// Only program-owned labels, closed reason codes and numeric statuses may reach Actions logs.
// Keep the original exception for caller control flow without formatting its message or stack.
const stages = new WeakMap();
const internal = new WeakMap();
const systemCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EACCES',
  'EPERM', 'ENOENT', 'ENOSPC', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
const knownReasons = new Set([
  'WAIT_AUTH', 'WAIT_QUOTA', 'RESPONSE_UNKNOWN', 'QUALITY_TOKEN_SCOPE',
  'RELEASE_APP_IDENTITY', 'RELEASE_INSTALLATION_IDENTITY', 'RELEASE_APP_BOT_IDENTITY', 'RELEASE_INSTALLATION_TOKEN',
  'RELEASE_CENTRAL_STATE_IDENTITY', 'RELEASE_CENTRAL_STATE_UNAVAILABLE', 'RELEASE_STATE_UNAVAILABLE',
  'RELEASE_STATE_FILE_UNAVAILABLE', 'RELEASE_STATE_MOVED', 'RELEASE_STATE_IDENTITY', 'RELEASE_BOOTSTRAP_REQUIRED',
  ...('ANNOTATION_COUNT ANNOTATION_SCHEMA CACHE_CONFLICT CACHE_IDENTITY CACHE_KEY CACHE_SCHEMA CHECK_AMBIGUOUS '+
    'CHECK_IDENTITY CHECK_UNCONFIRMED CONTEXT INPUT_LIMIT MARKDOWN_POSITION OUTPUT_COVERAGE OUTPUT_IDENTITY '+
    'OUTPUT_LANGUAGE OUTPUT_LIMIT OUTPUT_SCHEMA PAGINATION PR_CHANGED SOURCE_BODY SOURCE_CHECK SOURCE_COMMIT SOURCE_CONFIG '+
    'SOURCE_CONFIG_PENDING SOURCE_DUPLICATE SOURCE_ID_CHANGED SOURCE_PR SOURCE_SCHEMA SOURCE_SET_CHANGED SOURCE_URL STORE_COMMIT')
    .split(' ').map(code=>'QUALITY_'+code),
  ...('REQUESTS REQUEST_REMOVED FIELDS SCOPE IDENTITY SOURCE OBSERVATION JOBS JOB MATRIX MARKERS DUPLICATE_JOB '+
    'REQUEST RESPONSE_STATE').split(' ').map(code=>'MAINTENANCE_'+code),
  ...['writer protection read unavailable', 'central maintenance effective rules', 'central maintenance rules',
    'protected writer rules', 'single App writer required', 'writer protection identity', 'ref moved',
    'validation or local operation failed', 'writer update parameters unavailable', 'incomplete history',
    ...['fetch','push','commit','checkout','update-ref','rev-parse','add','ls-tree','cat-file','-c']
      .map(command=>'Git operation unavailable ('+command+')')].map(code=>'RELEASE_RECORD: '+code),
]);

export function workflowError(code) {
  const error = new Error(code);
  internal.set(error,code);
  return error;
}

export async function atStep(stage, operation) {
  try {
    return await operation();
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error();
    const nested = stages.get(error);
    stages.set(error, nested ? stage + '/' + nested : stage);
    throw error;
  }
}

function reason(error) {
  if (internal.has(error)) return internal.get(error);
  const status = error?.status;
  if (Number.isInteger(status) && status >= 400 && status <= 599) return 'HTTP_' + status;
  if (knownReasons.has(error?.message)) return error.message;
  for (const code of [error?.code, error?.cause?.code]) {
    if (systemCodes.has(code)) return code;
  }
  if (error?.name === 'TimeoutError' || error?.killed === true) return 'TIMEOUT';
  if (error?.name === 'AbortError') return 'ABORTED';
  if (Number.isInteger(error?.code) && error.code > 0 && error.code < 256) {
    // Classify common Git failures locally. The remote can put arbitrary text in stderr.
    const stderr = typeof error.stderr === 'string' || Buffer.isBuffer(error.stderr)
      ? error.stderr.toString().slice(-4096) : '';
    const status = /The requested URL returned error: ([45][0-9]{2})(?:\s|$)/.exec(stderr);
    if (status) return 'HTTP_' + Number(status[1]);
    if (/fatal: Authentication failed|could not read Username/i.test(stderr)) return 'GIT_AUTH_FAILED';
    if (/could not resolve host/i.test(stderr)) return 'GIT_DNS_FAILED';
    if (/non-fast-forward|cannot lock ref/i.test(stderr)) return 'GIT_REF_CONFLICT';
    return 'PROCESS_EXIT_' + error.code;
  }
  if (error instanceof SyntaxError) return 'INVALID_SYNTAX';
  return 'UNCLASSIFIED';
}

export function diagnostic(error, fallbackStage) {
  return {stage: stages.get(error) ?? fallbackStage, reason: reason(error)};
}

// Retain a safe description across an existing error-sanitizing boundary.
export function sanitizedFailure(message, error, fallbackStage) {
  const replacement = new Error(message);
  const failure = diagnostic(error, fallbackStage);
  stages.set(replacement, failure.stage);
  internal.set(replacement, failure.reason === 'UNCLASSIFIED' ? message : failure.reason);
  return replacement;
}

// Retry a caller-supplied replay-safe operation once, only for a transient transport failure.
export async function retryTransient(operation, stage) {
  try {
    return await operation();
  } catch (error) {
    const failure = diagnostic(error, stage);
    if (!['HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'TIMEOUT', 'RELEASE_STATE_MOVED', 'REMOTE_READ_UNAVAILABLE',
      'RETRY_FROM_PRESERVED_COMMIT', 'DEFAULT_REF_UNAVAILABLE'].includes(failure.reason)) throw error;
    console.warn(JSON.stringify({action:'retry', ...failure}));
    return operation();
  }
}

// The Git writer can return an inconclusive result without throwing. Its reason is useful,
// but only known protocol values may be emitted by the public diagnostic.
export function confirmStateWrite(result, fallback) {
  if (['APPLIED','UNCHANGED'].includes(result.status)) return;
  const reasons=['REMOTE_READ_UNAVAILABLE','DEFAULT_REF_UNAVAILABLE','STATE_REF_DISAPPEARED','DEFAULT_BRANCH_REQUIRED',
    'STATE_HISTORY_CHANGED','ADOPTED_BYTES_CHANGED','OWN_PATH_CHANGED','RETRY_FROM_PRESERVED_COMMIT'];
  throw workflowError(reasons.includes(result.reason) ? result.reason : fallback);
}

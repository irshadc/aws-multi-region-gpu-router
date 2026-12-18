// AWS CLI runner: aws(region, service, command, ...args) -> parsed JSON output. No shell is involved,
// so argument values are passed as-is. Tests inject a fake with the same signature.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as config from './config.js';

const run = promisify(execFile);

export function makeAws(awsCli = config.awsCli()) {
  return async (region, ...args) => {
    const { stdout } = await run(awsCli, [...args, '--region', region, '--output', 'json'],
      { maxBuffer: config.AWS_MAX_OUTPUT_BYTES, timeout: config.AWS_CALL_TIMEOUT_MS });
    return JSON.parse(stdout || 'null');
  };
}

// Short error text for snapshots and logs: the CLI's stderr when there is one.
export const awsErrorText = error => (error?.stderr?.trim() || error?.message || String(error)).slice(0, config.ERROR_TEXT_MAX);

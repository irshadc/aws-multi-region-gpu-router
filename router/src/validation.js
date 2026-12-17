// Input validation at the HTTP boundary for the router's own JSON bodies.

export class ValidationError extends Error {}

export function rejectUnknown(input, allowed) {
  const unknown = Object.keys(input).filter(key => !allowed.includes(key));
  if (unknown.length) throw new ValidationError(`unknown fields: ${unknown.join(', ')}`);
}

export function object(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('body must be a JSON object');
  return input;
}

export function parseAsgSizes(input) {
  object(input);
  rejectUnknown(input, ['min', 'desired', 'max', 'confirm_terminate']);
  const confirmTerminate = input.confirm_terminate ?? false;
  if (typeof confirmTerminate !== 'boolean') throw new ValidationError('confirm_terminate: boolean');
  // ranges are checked by resizeAsg
  return { min: input.min, desired: input.desired, max: input.max, confirmTerminate };
}

// The range (1..maxPerMachine of the service) is checked by the services store.
export function parseStreamLimit(input) {
  object(input);
  rejectUnknown(input, ['max_streams']);
  if (!Number.isInteger(input.max_streams)) throw new ValidationError('max_streams: integer');
  return input.max_streams;
}

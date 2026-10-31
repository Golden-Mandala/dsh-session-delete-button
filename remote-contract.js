/** Pure, shared wire contract. The Client build embeds this exact function. */
export function makeRemoteContribution() {
  const packageName = 'dsh-session-delete-button';
  const closedRequest = fields => ({
    parse(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Request must be a JSON object.');
      const keys = Object.keys(input);
      if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) throw new TypeError('Unexpected or missing request fields.');
      const result = {};
      for (const field of fields) {
        if (typeof input[field] !== 'string' || !input[field].length || input[field].length > 512 || input[field].includes('\0')) {
          throw new TypeError(`${field} must be a non-empty bounded string.`);
        }
        result[field] = input[field];
      }
      return result;
    },
  });
  const jsonObject = {
    parse(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Result must be a JSON object.');
      const seen = new Set();
      const visit = (value, depth) => {
        if (depth > 40) throw new TypeError('JSON result is too deeply nested.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
        if (typeof value === 'number' && Number.isFinite(value)) return;
        if (!value || typeof value !== 'object' || seen.has(value)) throw new TypeError('Result must contain only acyclic JSON values.');
        if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
          throw new TypeError('Result must contain plain JSON objects.');
        }
        seen.add(value);
        for (const child of Object.values(value)) visit(child, depth + 1);
        seen.delete(value);
      };
      visit(input, 0);
      return input;
    },
  };
  const codec = (name, schema) => ({ mode: 'strict', typeSymbol: `${packageName}#${name}`, create: () => schema });
  const fields = { prepare: ['sessionId'], delete: ['sessionId', 'token'] };
  const descriptors = Object.entries(fields).map(([method, requestFields]) => ({
    id: `${packageName}#sessionRecords/${method}`,
    service: 'sessionRecords', namespace: 'sessionRecords', method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${method}Request`, closedRequest(requestFields)) }],
    result: codec('JsonObject', jsonObject),
  }));
  return { package: packageName, descriptors };
}

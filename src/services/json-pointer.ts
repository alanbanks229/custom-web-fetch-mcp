import { WebFetchError } from './errors.js';

/**
 * RFC 6901 JSON Pointer resolution.
 *
 * Kept dependency-free on purpose: the spec is small, and the alternative is
 * pulling a package in to do string splitting.
 */
export function parsePointer(pointer: string): string[] {
  if (pointer === '') {
    return [];
  }

  if (!pointer.startsWith('/')) {
    throw new WebFetchError(
      'PARSE_ERROR',
      `Invalid JSON Pointer: ${pointer} (must be empty or start with "/")`
    );
  }

  // Unescape ~1 before ~0. Reversing the order corrupts "~01", which must
  // decode to "~1" rather than "/".
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export function resolvePointer(document: unknown, pointer: string): unknown {
  const segments = parsePointer(pointer);
  let current = document;

  for (const [index, segment] of segments.entries()) {
    const traversed = `/${segments.slice(0, index + 1).join('/')}`;

    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
        throw new WebFetchError(
          'POINTER_NOT_FOUND',
          `JSON Pointer ${traversed} indexes an array with a non-numeric token: ${segment}`
        );
      }

      const arrayIndex = Number.parseInt(segment, 10);
      if (arrayIndex >= current.length) {
        throw new WebFetchError(
          'POINTER_NOT_FOUND',
          `JSON Pointer ${traversed} is out of range for an array of length ${current.length}`
        );
      }

      current = current[arrayIndex];
      continue;
    }

    if (current !== null && typeof current === 'object') {
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, segment)) {
        throw new WebFetchError('POINTER_NOT_FOUND', `JSON Pointer ${traversed} did not match any value`);
      }

      current = record[segment];
      continue;
    }

    throw new WebFetchError(
      'POINTER_NOT_FOUND',
      `JSON Pointer ${traversed} cannot traverse into a ${current === null ? 'null' : typeof current} value`
    );
  }

  return current;
}

/**
 * Resolves `pointer` against a JSON document and re-serializes the match.
 *
 * The result is indented: a pointer match is small by construction, so
 * readability beats byte count here. This is the one place where JSON is
 * deliberately re-serialized rather than passed through verbatim.
 */
export function selectJsonPointer(body: string, pointer: string): string {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch (error) {
    throw new WebFetchError('PARSE_ERROR', 'Response body is not valid JSON, so jsonPointer cannot be applied', {
      cause: error
    });
  }

  const selected = resolvePointer(document, pointer);
  if (selected === undefined) {
    throw new WebFetchError('POINTER_NOT_FOUND', `JSON Pointer ${pointer} did not match any value`);
  }

  return JSON.stringify(selected, null, 2);
}

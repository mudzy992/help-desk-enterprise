import { configPackageStructureLimits } from './config-package.constants';

/**
 * W3.65 (`BA-config-versioning-13`): a shape guard that runs **before** the semantic
 * parser.
 *
 * The upload cap bounds bytes; it does not bound work. A 5 MB adversarial document —
 * ten thousand `routing.rules` entries, a template body repeated in a million keys, a
 * hundred-deep nesting — used to reach `parseConfigPackage`, allocate the whole
 * resolution plan, produce an unbounded validation list and an audit row that carries
 * all of it. The ceilings below are walked on the already-parsed value, so they cost a
 * single traversal and fail with the same `ConfigPackageFormatError` the rest of the
 * parser throws.
 *
 * They are deliberately generous: the largest package an installation exports is a few
 * hundred kilobytes with a few hundred references, and template bodies are the only
 * long strings.
 */
export class ConfigPackageStructureError extends Error {
  constructor(readonly path: string, readonly limit: string) {
    super(`Config package exceeds ${limit} at ${path}`);
  }
}

type Counter = {
  nodes: number;
  depth: number;
};

export function assertConfigPackageStructure(value: unknown): void {
  const limits = configPackageStructureLimits;
  const counter: Counter = { nodes: 0, depth: 0 };

  const walk = (node: unknown, path: string, depth: number): void => {
    counter.nodes += 1;
    if (counter.nodes > limits.maxNodes) throw new ConfigPackageStructureError(path, 'maxNodes');
    if (depth > limits.maxDepth) throw new ConfigPackageStructureError(path, 'maxDepth');
    if (typeof node === 'string') {
      if (node.length > limits.maxStringLength) {
        throw new ConfigPackageStructureError(path, 'maxStringLength');
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      if (node.length > limits.maxArrayLength) {
        throw new ConfigPackageStructureError(path, 'maxArrayLength');
      }
      node.forEach((item, index) => {
        walk(item, `${path}[${index}]`, depth + 1);
      });
      return;
    }
    for (const key of Object.keys(node as Record<string, unknown>)) {
      walk((node as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
    }
  };

  // The path prefix matches the semantic parser's (`$` root, `$.content.settings`).
  walk(value, '$', 0);
}

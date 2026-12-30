// wrangler.jsonc is parsed last-key-wins, so a repeated key drops the earlier
// value without an error. e636282 added a second top-level "services" and the
// Worker config lost its SITE binding that way.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const file = join(import.meta.dir, '../../wrangler.jsonc');

/** Paths of keys that appear more than once in the same object, at any depth. */
function duplicateKeys(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node, path: string) => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set<string>();
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name)) continue;
        const key = path ? `${path}.${prop.name.text}` : prop.name.text;
        if (seen.has(key)) found.push(key);
        seen.add(key);
        visit(prop.initializer, key);
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((element, i) => visit(element, `${path}[${i}]`));
    }
  };
  const root = ts.parseJsonText('wrangler.jsonc', text).statements[0];
  if (root) visit(root.expression, '');
  return found;
}

describe('wrangler.jsonc', () => {
  const text = readFileSync(file, 'utf8');

  test('no key is repeated within an object', () => {
    expect(duplicateKeys(text)).toEqual([]);
  });

  test('the duplicate check sees repeated keys, top-level and nested', () => {
    expect(duplicateKeys('{ "a": [1], /* c */ "b": { "x": 1, "x": 2 }, // c\n "a": [2] }')).toEqual(['b.x', 'a']);
    expect(duplicateKeys('{ "a": [{ "x": 1 }, { "x": 2 }] }')).toEqual([]);
  });

  test('the parsed config binds every service the Worker reads (src/cf/env.ts)', () => {
    const { config, error } = ts.parseConfigFileTextToJson(file, text);
    expect(error).toBeUndefined();
    expect(config.services).toEqual([
      { binding: 'SITE', service: 'slashloop-site' },
      { binding: 'REEL_REMOTION', service: 'reel-remotion' },
    ]);
  });
});

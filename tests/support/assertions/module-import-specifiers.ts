/**
 * The module specifiers a browser module imports through static
 * `import`/`export ... from`, side-effect imports or literal dynamic imports.
 * Shared by the served-module loader and the extension browser boundary check
 * so both see the same import forms.
 */
export function moduleImportSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  for (const pattern of [
    /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.add(specifier);
    }
  }
  return [...specifiers];
}

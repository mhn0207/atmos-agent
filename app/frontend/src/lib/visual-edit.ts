import { parse, type parseExpression } from '@babel/parser';
import { isEditableAppFile } from './capabilities';
import type { FileMap } from './gitws';

type JsxElement = Extract<ReturnType<typeof parseExpression>, { type: 'JSXElement' }>;

export const SELECTION_ATTRIBUTE = 'data-atoms-source';

export interface SelectionSite {
  id: string;
  path: string;
  tag: string;
  line: number;
  column: number;
}

function inspectSource(path: string, source: string) {
  if (!isEditableAppFile(path) || !path.endsWith('.tsx')) return null;
  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(source, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript'] });
  } catch {
    return null;
  }

  const elements: { at: number; site: SelectionSite }[] = [];
  function visit(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object' || !('type' in value)) return;
    if (value.type === 'JSXElement') {
      const { openingElement, start, loc } = value as JsxElement;
      const { name, attributes } = openingElement;
      const reserved = attributes.some((prop) => prop.type === 'JSXAttribute'
        && prop.name.type === 'JSXIdentifier' && prop.name.name === SELECTION_ATTRIBUTE);
      // Custom components and member expressions do not necessarily forward DOM attributes.
      if (name.type === 'JSXIdentifier' && /^[a-z]/.test(name.name) && !reserved && start != null && loc) {
        const at = attributes.at(-1)?.end ?? name.end;
        if (at != null) elements.push({
          at, site: {
            id: path + ':' + start, path, tag: name.name,
            line: loc.start.line, column: loc.start.column + 1,
          },
        });
      }
    }
    Object.values(value).forEach(visit);
  }
  visit(ast.program);
  return { ast, elements };
}

/** Instrument only the copy sent to the preview bundler. All coordinates refer to the Git snapshot. */
export function instrumentSelection(files: FileMap, previewFiles: FileMap) {
  const sites = new Map<string, SelectionSite>();
  for (const [path, content] of Object.entries(files)) {
    const result = inspectSource(path, content);
    if (!result?.elements.length) continue;
    let cursor = 0;
    const chunks: string[] = [];
    for (const { at, site } of result.elements.sort((a, b) => a.at - b.at)) {
      sites.set(site.id, site);
      chunks.push(content.slice(cursor, at), ` ${SELECTION_ATTRIBUTE}="${site.id}"`);
      cursor = at;
    }
    previewFiles[path] = chunks.join('') + content.slice(cursor);
  }
  return sites;
}

export function selectionContext(files: FileMap, id: string) {
  const path = id.slice(0, id.lastIndexOf(':'));
  const content = files[path];
  const result = typeof content === 'string' ? inspectSource(path, content) : null;
  const site = result?.elements.find((item) => item.site.id === id)?.site;
  if (!result || !site) throw new Error('选中的元素已失效，请在当前版本重新圈选。');

  // The runner imports this global sheet. Also include CSS imported by the selected file.
  const styles = new Set(['/src/styles.css']);
  for (const statement of result.ast.program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const specifier = statement.source.value;
    if (/^(?:\.\.?\/|\/)[\w./-]+\.css$/.test(specifier)) {
      styles.add(new URL(specifier, 'https://snapshot.invalid' + path).pathname);
    }
  }
  const sources: FileMap = { [path]: content };
  for (const style of styles) {
    if (isEditableAppFile(style) && typeof files[style] === 'string') sources[style] = files[style];
  }
  return { site, sources };
}

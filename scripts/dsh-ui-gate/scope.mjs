import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const composition = 'packages/dsh-web-composition';
const web = 'apps/web';
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.css'];
export const ownSource = (file) =>
  /^(?:apps\/web\/|packages\/(?:dsh-web-composition|ui)\/src\/)/.test(file) &&
  !/(?:\/(?:dsh-upstream|tests?|fixtures|dist|node_modules)\/|\.(?:test|spec|fixture)\.)/.test(
    file,
  ) &&
  extensions.some((ext) => file.endsWith(ext));

export function sourceFile(path, source) {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
}

export function visitNodes(root, visitor) {
  function visit(node) {
    visitor(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
}

export function productionRoots(root) {
  const routeDir = `${web}/app/chatflow/4.0`;
  function routes(directory) {
    return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
      (entry) => {
        const file = `${directory}/${entry.name}`;
        if (entry.isDirectory()) return routes(file);
        return /^(?:page|layout|route|loading|error|not-found|template|default)\.tsx?$/.test(
          entry.name,
        )
          ? [file]
          : [];
      },
    );
  }
  const build = readFileSync(join(root, composition, 'build.mjs'), 'utf8');
  const contributions = [
    ...build.matchAll(/export \* as \w+ from '\.\/(src\/[^']+)'/g),
  ].map((match) => `${composition}/${match[1]}`);
  if (!contributions.length)
    throw Error('Missing managed profile contribution entry points');
  return [
    ...routes(routeDir),
    ...contributions,
    `${composition}/src/client.cjs`,
    `${composition}/src/employee-product-entry.ts`,
    `${web}/app/layout.tsx`,
    `${web}/app/chatflow/layout.tsx`,
  ];
}

export function createResolver(root) {
  const config = JSON.parse(
    readFileSync(join(root, 'tsconfig.base.json'), 'utf8'),
  );
  return (path, specifier) => {
    const candidates = specifier.startsWith('.')
      ? [resolve(root, dirname(path), specifier)]
      : (config.compilerOptions.paths[specifier] ?? []).map((name) =>
          resolve(root, name),
        );
    for (const candidate of candidates) {
      const implicit = extensions.flatMap((ext) => [
        candidate + ext,
        join(candidate, 'index' + ext),
      ]);
      const asTypeScript = candidate.replace(/\.jsx?$/, '.ts');
      const target = [candidate, asTypeScript, ...implicit].find(
        (file) => existsSync(file) && statSync(file).isFile(),
      );
      if (target) return relative(root, target);
    }
  };
}

export function importsOf(source) {
  const imports = new Set();
  visitNodes(source, (node) => {
    let specifier;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier))
      imports.add(specifier.text);
  });
  return imports;
}

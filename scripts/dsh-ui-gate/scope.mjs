import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { workbenchEntry } from './workbench.mjs';
import { assertWorkbenchPolicy } from './workbench-policy.mjs';

const composition = 'packages/dsh-web-composition';
const web = 'apps/web';
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.css'];
export const traceableSource = (file) =>
  /^(?:apps\/web\/|packages\/(?:dsh-web-composition|ui)\/src\/)/.test(file) &&
  !/(?:\/(?:tests?|fixtures|dist|node_modules)\/|\.(?:test|spec|fixture)\.)/.test(
    file,
  ) &&
  extensions.some((ext) => file.endsWith(ext));
export function ownedSource(root) {
  const ledger = JSON.parse(
    readFileSync(join(root, web, 'app/dsh-upstream/upstream.json'), 'utf8'),
  );
  const synchronized = new Set(
    ledger.componentSets.flatMap((component) =>
      [...component.files, ...(component.excerpts ?? [])].map(
        (file) => file.target,
      ),
    ),
  );
  return (file) => traceableSource(file) && !synchronized.has(file);
}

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

export function productionGraph(root) {
  const routeRoot = `${web}/app/chatflow`;
  function routes(directory) {
    return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
      (entry) => {
        const file = `${directory}/${entry.name}`;
        if (entry.isDirectory()) return routes(file);
        return /^(?:page|layout|route|loading|error|not-found|template|default)\.[jt]sx?$/.test(
          entry.name,
        )
          ? [file]
          : [];
      },
    );
  }
  const buildFile = `${composition}/build.mjs`;
  const build = sourceFile(
    buildFile,
    readFileSync(join(root, buildFile), 'utf8'),
  );
  const contributions = new Set();
  visitNodes(build, (node) => {
    if (
      !ts.isPropertyAssignment(node) ||
      node.name.getText(build) !== 'contents' ||
      !ts.isStringLiteralLike(node.initializer)
    )
      return;
    const bundle = sourceFile('contributions.ts', node.initializer.text);
    for (const value of importsOf(bundle)) {
      if (value.startsWith('./src/'))
        contributions.add(`${composition}/${value.slice(2)}`);
    }
  });
  if (!contributions.size)
    throw Error('Missing managed profile contribution entry points');
  const webBuildFile = `${composition}/build-web-entry.mjs`;
  const webBuild = sourceFile(
    webBuildFile,
    readFileSync(join(root, webBuildFile), 'utf8'),
  );
  const kernels = new Set();
  visitNodes(webBuild, (node) => {
    if (
      !ts.isPropertyAssignment(node) ||
      node.name.getText(webBuild) !== 'entryPoints' ||
      !ts.isObjectLiteralExpression(node.initializer)
    )
      return;
    for (const item of node.initializer.properties)
      if (
        ts.isPropertyAssignment(item) &&
        ts.isStringLiteralLike(item.initializer) &&
        item.initializer.text.startsWith('src/')
      )
        kernels.add(`${composition}/${item.initializer.text}`);
  });
  if (!kernels.size) throw Error('Missing managed Web entry points');
  const legacyRoots = [
    ...readdirSync(join(root, routeRoot), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^4\.\d+$/.test(entry.name))
      .flatMap((entry) => routes(`${routeRoot}/${entry.name}`)),
    ...contributions,
    `${composition}/src/client.cjs`,
    `${composition}/src/employee-product-entry.ts`,
    `${web}/app/layout.tsx`,
    `${web}/app/chatflow/layout.tsx`,
  ];
  return {
    roots: [...new Set([...legacyRoots, ...kernels])],
    legacyRoots,
    graph: {
      resolveLocal: createResolver(root, ['.ts', '.tsx']),
      isOwned: ownedSource(root),
      traceableSource,
      sourceFile,
      importsOf,
      visitNodes,
    },
  };
}

export function productionRoots(root) {
  const { roots, legacyRoots, graph } = productionGraph(root);
  const args = process.argv.slice(2);
  const flag = args.indexOf('--base');
  const base = flag < 0 ? undefined : args[flag + 1];
  if (flag >= 0 && !/^[a-f0-9]{40}$/.test(base ?? ''))
    throw Error('Expected an exact base commit');
  assertWorkbenchPolicy(root, roots, graph, productionGraph, base);
  return [...legacyRoots, workbenchEntry];
}

export function createResolver(root, jsxSourceForms = ['.ts']) {
  const config = JSON.parse(
    readFileSync(join(root, 'tsconfig.base.json'), 'utf8'),
  );
  const workspaceExports = new Map();
  for (const directory of [composition, 'packages/ui']) {
    const { name, exports } = JSON.parse(
      readFileSync(join(root, directory, 'package.json'), 'utf8'),
    );
    for (const [key, file] of Object.entries(exports)) {
      if (typeof file !== 'string') continue;
      workspaceExports.set(name + key.slice(1), [join(directory, file)]);
    }
  }
  return (path, specifier) => {
    const cssRelative =
      path.endsWith('.css') && !/^(?:[a-z][a-z\d+.-]*:|[/#])/i.test(specifier);
    const workspace =
      config.compilerOptions.paths[specifier] ??
      workspaceExports.get(specifier) ??
      [];
    const candidates = [
      ...workspace.map((name) => resolve(root, name)),
      ...(specifier.startsWith('.') || cssRelative
        ? [resolve(root, dirname(path), specifier)]
        : []),
    ];
    for (const candidate of candidates) {
      const implicit = extensions.flatMap((ext) => [
        candidate + ext,
        join(candidate, 'index' + ext),
      ]);
      const sourceForms = /\.jsx?$/.test(candidate)
        ? jsxSourceForms.map((ext) => candidate.replace(/\.jsx?$/, ext))
        : [];
      const target = [candidate, ...sourceForms, ...implicit].find(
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

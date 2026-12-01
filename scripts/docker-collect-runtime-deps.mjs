/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BUILTIN_MODULES = new Set(builtinModules.map((mod) => (mod.startsWith('node:') ? mod.slice(5) : mod)));
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

// Packages loaded dynamically or via filesystem paths rather than static ES/CJS imports
const EXPLICIT_SEEDS = [
	'@misskey-dev/emoji-assets',
	'slacc',
];

const MANDATORY_RUNTIME_DEPS = [
	'pg',
	'typeorm',
	'ioredis',
	're2',
	'sharp',
	'reflect-metadata',
	'@misskey-dev/emoji-assets',
	'js-yaml',
];

/**
 * Recursively collects all JS files under a directory.
 */
function listJsFiles(dir) {
	if (!fs.existsSync(dir)) return [];
	const files = [];
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop();
		for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
			const fullPath = path.join(cur, ent.name);
			if (ent.isDirectory()) {
				stack.push(fullPath);
			} else if (JS_EXTENSIONS.has(path.extname(ent.name))) {
				files.push(fullPath);
			}
		}
	}
	return files;
}

/**
 * Traverses an ESTree AST node tree and invokes visitor for every node.
 */
function walkAst(node, visitor) {
	if (node == null || typeof node !== 'object') return;
	visitor(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) {
				if (item != null && typeof item === 'object' && 'type' in item) {
					walkAst(item, visitor);
				}
			}
		} else if (value != null && typeof value === 'object' && 'type' in value) {
			walkAst(value, visitor);
		}
	}
}

/**
 * Extracts a static string from a string Literal or zero-expression TemplateLiteral.
 */
function getStaticString(node) {
	if (node == null) return null;
	if (node.type === 'Literal' && typeof node.value === 'string') {
		return node.value;
	}
	if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
		return node.quasis[0].value.cooked ?? null;
	}
	return null;
}

/**
 * Converts an import/require specifier to its npm package name, or null if relative/builtin.
 */
function toPackageName(specifier) {
	if (
		typeof specifier !== 'string' ||
		specifier === '' ||
		specifier.startsWith('.') ||
		specifier.startsWith('/') ||
		specifier.startsWith('node:') ||
		specifier.startsWith('\0')
	) {
		return null;
	}
	const pkg = specifier.startsWith('@')
		? specifier.split('/').slice(0, 2).join('/')
		: specifier.split('/')[0];
	if (BUILTIN_MODULES.has(specifier) || BUILTIN_MODULES.has(pkg)) {
		return null;
	}
	return pkg;
}

/**
 * Detects which exported identifier in rolldown-runtime-*.js holds the createRequire(import.meta.url) shim.
 */
function detectRolldownRequireExports(builtFiles, parseAst) {
	const runtimeRequireExports = new Map();
	for (const file of builtFiles) {
		const base = path.basename(file);
		if (!base.startsWith('rolldown-runtime-') || !base.endsWith('.js')) continue;

		const ast = parseAst(fs.readFileSync(file, 'utf8'));
		let createRequireLocal = null;
		const requireShimLocals = new Set();
		const exportedNames = new Set();

		for (const node of ast.body) {
			if (node.type === 'ImportDeclaration' && node.source?.value === 'node:module') {
				for (const spec of node.specifiers) {
					if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'createRequire') {
						createRequireLocal = spec.local.name;
					}
				}
			}
			if (node.type === 'VariableDeclaration' && createRequireLocal != null) {
				for (const decl of node.declarations) {
					if (
						decl.id?.type === 'Identifier' &&
						decl.init?.type === 'CallExpression' &&
						decl.init.callee?.type === 'Identifier' &&
						decl.init.callee.name === createRequireLocal
					) {
						requireShimLocals.add(decl.id.name);
					}
				}
			}
			if (node.type === 'ExportNamedDeclaration') {
				for (const spec of node.specifiers ?? []) {
					if (spec.local?.type === 'Identifier' && requireShimLocals.has(spec.local.name)) {
						exportedNames.add(spec.exported.name);
					}
				}
			}
		}

		if (exportedNames.size > 0) {
			runtimeRequireExports.set(`./${base}`, exportedNames);
		}
	}
	return runtimeRequireExports;
}

/**
 * Collects external npm package names referenced by a JS file's AST.
 */
function collectFileSpecifiers(filePath, parseAst, runtimeRequireExports) {
	const code = fs.readFileSync(filePath, 'utf8');
	const ast = parseAst(code);
	const rolldownRequireLocals = new Set();

	for (const node of ast.body) {
		if (node.type !== 'ImportDeclaration' || typeof node.source?.value !== 'string') continue;
		const exportedRequireSet = runtimeRequireExports.get(node.source.value);
		if (!exportedRequireSet) continue;
		for (const spec of node.specifiers) {
			if (spec.type === 'ImportSpecifier' && exportedRequireSet.has(spec.imported?.name)) {
				rolldownRequireLocals.add(spec.local.name);
			}
		}
	}

	const packages = new Set();
	walkAst(ast, (node) => {
		let spec = null;
		if (
			(node.type === 'ImportDeclaration' ||
				node.type === 'ExportNamedDeclaration' ||
				node.type === 'ExportAllDeclaration') &&
			node.source != null
		) {
			spec = node.source.value;
		} else if (node.type === 'ImportExpression') {
			spec = getStaticString(node.source);
		} else if (node.type === 'CallExpression' && node.arguments?.length > 0) {
			const callee = node.callee;
			const isDirectRequire =
				callee?.type === 'Identifier' &&
				(callee.name === 'require' || callee.name === '__require' || rolldownRequireLocals.has(callee.name));
			const isRequireResolve =
				callee?.type === 'MemberExpression' &&
				!callee.computed &&
				callee.object?.type === 'Identifier' &&
				callee.object.name === 'require' &&
				callee.property?.type === 'Identifier' &&
				callee.property.name === 'resolve';
			if (isDirectRequire || isRequireResolve) {
				spec = getStaticString(node.arguments[0]);
			}
		}

		const pkg = toPackageName(spec);
		if (pkg != null) {
			packages.add(pkg);
		}
	});

	return packages;
}

async function main() {
	const outputPath = path.resolve(process.argv[2] ?? '/misskey/runtime-deps.json');
	const backendPkgPath = path.resolve('packages/backend/package.json');
	const backendPkg = JSON.parse(fs.readFileSync(backendPkgPath, 'utf8'));

	const require = createRequire(backendPkgPath);
	const { parseAst } = await import(pathToFileURL(require.resolve('rolldown/parseAst')).href);

	const builtFiles = listJsFiles(path.resolve('packages/backend/built'));
	const runtimeRequireExports = detectRolldownRequireExports(builtFiles, parseAst);

	const filesToScan = [
		...builtFiles,
		...listJsFiles(path.resolve('packages/backend/migration')),
		path.resolve('packages/backend/ormconfig.js'),
		path.resolve('packages/backend/scripts/check_connect.js'),
		path.resolve('scripts/start.mjs'),
	].filter((file) => fs.existsSync(file));

	const detected = new Set(EXPLICIT_SEEDS);
	for (const optDep of Object.keys(backendPkg.optionalDependencies ?? {})) {
		detected.add(optDep);
	}
	for (const file of filesToScan) {
		for (const pkg of collectFileSpecifiers(file, parseAst, runtimeRequireExports)) {
			detected.add(pkg);
		}
	}

	const declaredBackendDeps = {
		...(backendPkg.dependencies ?? {}),
		...(backendPkg.optionalDependencies ?? {}),
	};

	const runtimeDeps = [...detected]
		.filter((pkg) => {
			const version = declaredBackendDeps[pkg];
			return typeof version === 'string' && !version.startsWith('workspace:');
		})
		.sort();

	const runtimeDepSet = new Set(runtimeDeps);
	const missingMandatory = MANDATORY_RUNTIME_DEPS.filter((pkg) => !runtimeDepSet.has(pkg));
	if (missingMandatory.length > 0) {
		throw new Error(`Missing mandatory runtime dependencies in AST scan: ${missingMandatory.join(', ')}`);
	}

	fs.mkdirSync(path.dirname(outputPath), { recursive: true });
	fs.writeFileSync(outputPath, `${JSON.stringify(runtimeDeps, null, 2)}\n`, 'utf8');
	console.log(`Collected ${runtimeDeps.length} external runtime dependencies -> ${outputPath}`);
	console.log(runtimeDeps.join(', '));
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

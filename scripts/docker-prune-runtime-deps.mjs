/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import fs from 'node:fs';
import path from 'node:path';

const ARCH_MAP = new Map([
	['amd64', 'x64'],
	['x64', 'x64'],
	['arm64', 'arm64'],
]);

const STRIPPED_FILE_SUFFIXES = ['.map', '.d.ts', '.d.mts', '.d.cts'];

/**
 * Parses CLI flags for the runtime dependency pruning script.
 */
function parseArgs(argv) {
	const args = {
		src: '/src',
		out: '/runtime',
		manifest: '/misskey/runtime-deps.json',
		packageJson: '/misskey/packages/backend/package.json',
		targetArch: process.arch === 'x64' ? 'amd64' : process.arch,
	};

	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (value == null) {
			throw new Error(`Missing value for argument ${flag}`);
		}
		switch (flag) {
			case '--src':
				args.src = value;
				i++;
				break;
			case '--out':
				args.out = value;
				i++;
				break;
			case '--manifest':
				args.manifest = value;
				i++;
				break;
			case '--package-json':
				args.packageJson = value;
				i++;
				break;
			case '--target-arch':
				args.targetArch = value;
				i++;
				break;
			default:
				throw new Error(`Unknown argument: ${flag}`);
		}
	}

	const nodeArch = ARCH_MAP.get(args.targetArch);
	if (nodeArch == null) {
		throw new Error(`Unsupported target architecture: ${args.targetArch}`);
	}

	return {
		...args,
		src: path.resolve(args.src),
		out: path.resolve(args.out),
		manifest: path.resolve(args.manifest),
		packageJson: path.resolve(args.packageJson),
		nodeArch,
	};
}

/**
 * Lists unscoped and @scope/name entries inside a node_modules directory.
 */
function listNodeModulesEntries(nmDir) {
	if (!fs.existsSync(nmDir)) return [];
	const results = [];
	for (const name of fs.readdirSync(nmDir)) {
		if (name.startsWith('.')) continue;
		const fullPath = path.join(nmDir, name);
		const stat = fs.lstatSync(fullPath);
		if (name.startsWith('@') && stat.isDirectory() && !stat.isSymbolicLink()) {
			for (const sub of fs.readdirSync(fullPath)) {
				results.push({
					name: `${name}/${sub}`,
					entryPath: path.join(fullPath, sub),
				});
			}
		} else {
			results.push({
				name,
				entryPath: fullPath,
			});
		}
	}
	return results;
}

/**
 * Extracts the top-level .pnpm store entry name from a resolved realpath.
 */
function getPnpmEntryName(realPath, pnpmDir) {
	const prefix = pnpmDir.endsWith(path.sep) ? pnpmDir : `${pnpmDir}${path.sep}`;
	if (!realPath.startsWith(prefix)) return null;
	return realPath.slice(prefix.length).split(path.sep)[0] || null;
}

/**
 * Determines whether a directory or file inside a kept .pnpm package is build/dev bloat safe to strip.
 */
function shouldStripPath(entryName, relPosix, isDirectory, nodeArch) {
	if (isDirectory) {
		if (
			entryName.startsWith('re2@') &&
			(relPosix === 'node_modules/re2/vendor' || relPosix === 'node_modules/re2/build/Release/obj.target')
		) {
			return true;
		}
		return false;
	}

	for (const suffix of STRIPPED_FILE_SUFFIXES) {
		if (relPosix.endsWith(suffix)) {
			return true;
		}
	}

	if (
		entryName.startsWith('@sentry+node-cpu-profiler@') &&
		relPosix.startsWith('node_modules/@sentry/node-cpu-profiler/lib/')
	) {
		const fileName = path.posix.basename(relPosix);
		if (
			fileName.startsWith('sentry_cpu_profiler-') &&
			fileName.endsWith('.node') &&
			!fileName.startsWith(`sentry_cpu_profiler-linux-${nodeArch}-glibc-`)
		) {
			return true;
		}
	}

	return false;
}

/**
 * Recursively sums file sizes under a directory (without following symlinks).
 */
function measureDirBytes(dirPath) {
	let total = 0;
	const stack = [dirPath];
	while (stack.length > 0) {
		const cur = stack.pop();
		const stat = fs.lstatSync(cur);
		if (stat.isSymbolicLink()) continue;
		if (stat.isDirectory()) {
			for (const name of fs.readdirSync(cur)) {
				stack.push(path.join(cur, name));
			}
		} else {
			total += stat.size;
		}
	}
	return total;
}

/**
 * Recursively copies a .pnpm store entry while preserving symlinks/permissions and stripping bloat.
 */
function copyPnpmEntry(srcRoot, destRoot, entryName, nodeArch) {
	const stats = { copiedBytes: 0, strippedBytes: 0 };

	function copyNode(srcPath, destPath, relPosix) {
		const stat = fs.lstatSync(srcPath);
		if (stat.isSymbolicLink()) {
			fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
			return;
		}
		if (stat.isDirectory()) {
			if (relPosix !== '' && shouldStripPath(entryName, relPosix, true, nodeArch)) {
				stats.strippedBytes += measureDirBytes(srcPath);
				return;
			}
			fs.mkdirSync(destPath, { recursive: true });
			for (const child of fs.readdirSync(srcPath)) {
				const childRel = relPosix === '' ? child : `${relPosix}/${child}`;
				copyNode(path.join(srcPath, child), path.join(destPath, child), childRel);
			}
			return;
		}
		if (shouldStripPath(entryName, relPosix, false, nodeArch)) {
			stats.strippedBytes += stat.size;
			return;
		}
		fs.copyFileSync(srcPath, destPath);
		fs.chmodSync(destPath, stat.mode & 0o777);
		stats.copiedBytes += stat.size;
	}

	copyNode(srcRoot, destRoot, '');
	return stats;
}

/**
 * Verifies symlinks and critical runtime files inside the pruned output tree.
 */
function verifyOutput({ out, outPnpmDir, srcPnpmDir, keptEntries, backendLinks }) {
	const outBackendNm = path.join(out, 'packages/backend/node_modules');
	const outPnpmPrefix = `${outPnpmDir}${path.sep}`;

	for (const { pkg } of backendLinks) {
		const linkPath = path.join(outBackendNm, pkg);
		if (!fs.existsSync(linkPath)) {
			throw new Error(`Pruned symlink does not resolve: ${linkPath}`);
		}
		const resolved = fs.realpathSync(linkPath);
		if (!resolved.startsWith(outPnpmPrefix)) {
			throw new Error(`Pruned symlink escapes .pnpm store: ${linkPath} -> ${resolved}`);
		}
	}

	// Ensure every symlink inside kept .pnpm entries that existed in source still resolves in output
	for (const entry of keptEntries) {
		const srcNm = path.join(srcPnpmDir, entry, 'node_modules');
		const outNm = path.join(outPnpmDir, entry, 'node_modules');
		for (const { name, entryPath } of listNodeModulesEntries(outNm)) {
			const stat = fs.lstatSync(entryPath);
			if (!stat.isSymbolicLink()) continue;
			const srcLink = path.join(srcNm, name);
			if (fs.existsSync(srcLink) && !fs.existsSync(entryPath)) {
				throw new Error(`Broken transitive symlink after pruning: ${entryPath}`);
			}
		}
	}

	const criticalPaths = [
		're2/build/Release/re2.node',
		'@misskey-dev/emoji-assets/built/fluent-emoji',
		'@misskey-dev/emoji-assets/built/twemoji',
		'typeorm/cli.js',
	];
	for (const rel of criticalPaths) {
		const target = path.join(outBackendNm, rel);
		if (!fs.existsSync(target)) {
			throw new Error(`Critical runtime artifact missing after pruning: ${target}`);
		}
	}
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const manifest = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
	const backendPkg = JSON.parse(fs.readFileSync(opts.packageJson, 'utf8'));

	const srcPnpmDir = path.join(opts.src, 'node_modules/.pnpm');
	const srcBackendNm = path.join(opts.src, 'packages/backend/node_modules');
	const outPnpmDir = path.join(opts.out, 'node_modules/.pnpm');
	const outBackendNm = path.join(opts.out, 'packages/backend/node_modules');

	const optionalSet = new Set(Object.keys(backendPkg.optionalDependencies ?? {}));
	const srcBackendEntries = new Map(
		listNodeModulesEntries(srcBackendNm).map((item) => [item.name, item.entryPath]),
	);

	const keptEntries = new Set();
	const queue = [];
	const backendLinks = [];

	for (const pkg of manifest) {
		const entryPath = srcBackendEntries.get(pkg);
		if (entryPath == null || !fs.existsSync(entryPath)) {
			if (optionalSet.has(pkg)) {
				continue;
			}
			throw new Error(`Required runtime dependency missing in target-deps: ${pkg}`);
		}

		const stat = fs.lstatSync(entryPath);
		if (!stat.isSymbolicLink()) {
			throw new Error(`Expected symlink in packages/backend/node_modules for ${pkg}`);
		}

		const realPath = fs.realpathSync(entryPath);
		const pnpmEntry = getPnpmEntryName(realPath, srcPnpmDir);
		if (pnpmEntry == null) {
			throw new Error(`Dependency ${pkg} resolves outside .pnpm store: ${realPath}`);
		}

		backendLinks.push({
			pkg,
			linkTarget: fs.readlinkSync(entryPath),
		});

		if (!keptEntries.has(pnpmEntry)) {
			keptEntries.add(pnpmEntry);
			queue.push(pnpmEntry);
		}
	}

	// BFS over transitive dependencies in .pnpm/<entry>/node_modules
	while (queue.length > 0) {
		const entry = queue.shift();
		const nmDir = path.join(srcPnpmDir, entry, 'node_modules');
		for (const { entryPath } of listNodeModulesEntries(nmDir)) {
			if (!fs.existsSync(entryPath)) {
				// Uninstalled optional platform dependency symlink (e.g. slacc-*)
				continue;
			}
			const realPath = fs.realpathSync(entryPath);
			const depEntry = getPnpmEntryName(realPath, srcPnpmDir);
			if (depEntry != null && !keptEntries.has(depEntry)) {
				keptEntries.add(depEntry);
				queue.push(depEntry);
			}
		}
	}

	fs.rmSync(opts.out, { recursive: true, force: true });
	fs.mkdirSync(outPnpmDir, { recursive: true });
	fs.mkdirSync(outBackendNm, { recursive: true });

	let totalCopiedBytes = 0;
	let totalStrippedBytes = 0;
	for (const entry of [...keptEntries].sort()) {
		const { copiedBytes, strippedBytes } = copyPnpmEntry(
			path.join(srcPnpmDir, entry),
			path.join(outPnpmDir, entry),
			entry,
			opts.nodeArch,
		);
		totalCopiedBytes += copiedBytes;
		totalStrippedBytes += strippedBytes;
	}

	for (const { pkg, linkTarget } of backendLinks) {
		const destLink = path.join(outBackendNm, pkg);
		fs.mkdirSync(path.dirname(destLink), { recursive: true });
		fs.symlinkSync(linkTarget, destLink);
	}

	verifyOutput({
		out: opts.out,
		outPnpmDir,
		srcPnpmDir,
		keptEntries,
		backendLinks,
	});

	const totalSrcEntries = fs.readdirSync(srcPnpmDir).filter((name) => name !== 'node_modules').length;
	const toMB = (bytes) => (bytes / 1048576).toFixed(1);
	console.log(
		`Pruned .pnpm entries: ${totalSrcEntries} -> ${keptEntries.size} ` +
		`(copied ${toMB(totalCopiedBytes)} MB, stripped ${toMB(totalStrippedBytes)} MB bloat, target=${opts.nodeArch})`,
	);
}

main();

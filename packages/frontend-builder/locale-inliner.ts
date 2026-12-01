/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import MagicString from 'magic-string';
import { collectModifications } from './locale-inliner/collect-modifications.js';
import { applyWithLocale } from './locale-inliner/apply-with-locale.js';
import { blankLogger } from './logger.js';
import { detectI18nFacadeChunk } from './locale-inliner/facade-chunk-detection.js';
import type { Logger } from './logger.js';
import type { Locale } from 'i18n';
import type { Manifest as ViteManifest } from 'vite';

export class LocaleInliner {
	outputDir: string;
	scriptsDir: string;
	i18nFile: string;
	i18nFileName: string;
	i18nSymbol: string;
	logger: Logger;
	chunks: ScriptChunk[];

	static async create(options: {
		outputDir: string,
		scriptsDir: string,
		i18nFile: string,
		logger: Logger,
	}): Promise<LocaleInliner> {
		const manifest: ViteManifest = JSON.parse(await fs.readFile(`${options.outputDir}/manifest.json`, 'utf-8'));
		return new LocaleInliner({ ...options, manifest });
	}

	constructor(options: {
		outputDir: string,
		scriptsDir: string,
		i18nFile: string,
		manifest: ViteManifest,
		logger: Logger,
	}) {
		this.outputDir = options.outputDir;
		this.scriptsDir = options.scriptsDir;
		this.i18nFile = options.i18nFile;
		this.i18nFileName = this.stripScriptDir(options.manifest[this.i18nFile].file);
		this.logger = options.logger;
		this.i18nSymbol = 'i18n';
		this.chunks = Object.values(options.manifest).filter(chunk => this.isScriptFile(chunk.file)).map(chunk => ({
			fileName: this.stripScriptDir(chunk.file),
			src: chunk.src,
			chunkName: chunk.name,
		}));
	}

	async loadFiles() {
		await Promise.all(this.chunks.map(async chunk => {
			const filePath = path.join(this.outputDir, this.scriptsDir, chunk.fileName);
			chunk.sourceCode = await fs.readFile(filePath, 'utf-8');
		}));
	}

	collectsModifications() {
		this.#detectI18nFacadeChunk();

		for (const chunk of this.chunks) {
			if (chunk.sourceCode == null) {
				throw new Error(`Source code for ${chunk.fileName} is not loaded.`);
			}
			if (chunk.isFacadeOfI18n) {
				chunk.modifications = [];
				continue;
			}
			const fileLogger = this.logger.prefixed(`${chunk.fileName} (${chunk.chunkName}): `);
			chunk.modifications = collectModifications(chunk.sourceCode, chunk.fileName, fileLogger, this);
		}

		if (!this.chunks.flatMap(x => x.modifications ?? []).some(x => x.type === 'localized')) {
			throw new Error('No localizations are inlined! this should mean locale inliner is not working well!');
		}
	}

	#detectI18nFacadeChunk() {
		// For some reason, even with `preserveEntrySignatures: 'allow-extension'`, rolldown may generate facade chunk
		// This method detects facade chunk and replace i18nFile / i18nFileName with correct file name
		const chunk = this.chunks.find(x => x.fileName === this.i18nFileName);
		if (chunk == null) throw new Error(`i18n script file '${this.i18nFile}' not found`);
		if (chunk.sourceCode == null) throw new Error(`Source code for '${this.i18nFile}' not loaded`);
		const fileLogger = this.logger.prefixed(`${chunk.fileName} (${chunk.chunkName}): `);
		const facadeInfo = detectI18nFacadeChunk(chunk.sourceCode, chunk.fileName, fileLogger);
		if (facadeInfo != null) {
			const i18nSymbol = facadeInfo.nameMap[this.i18nSymbol];
			if (i18nSymbol == null) throw new Error(`Facade module for i18n file does not map ${this.i18nSymbol}. mapping: ${JSON.stringify(facadeInfo.nameMap)}`);
			this.logger.info(`We detected ${this.i18nFileName} is facade chunk maps ${facadeInfo.fileName} with ${i18nSymbol} as ${this.i18nSymbol}`);
			chunk.isFacadeOfI18n = true;
			this.i18nFileName = facadeInfo.fileName;
			this.i18nSymbol = i18nSymbol;
		}
	}

	async saveAllLocales(locales: Record<string, Locale>) {
		const localeNames = Object.keys(locales);
		await Promise.all(localeNames.map(localeName => fs.mkdir(path.join(this.outputDir, localeName), { recursive: true })));

		this.logger.info(`Creating bundles for ${localeNames.length} locales`);

		let nextIndex = 0;
		const concurrency = Math.min(16, this.chunks.length);
		const workers = Array.from({ length: concurrency }, async () => {
			while (nextIndex < this.chunks.length) {
				const chunk = this.chunks[nextIndex++];
				await this.#saveChunkAcrossLocales(chunk, localeNames, locales);
			}
		});
		await Promise.all(workers);

		this.logger.info('Done');
	}

	async saveLocale(localeName: string, localeJson: Locale) {
		// create directory
		await fs.mkdir(path.join(this.outputDir, localeName), { recursive: true });
		const localeLogger = localeName === 'ja-JP' ? this.logger : blankLogger; // we want to log for single locale only
		for (const chunk of this.chunks) {
			if (chunk.sourceCode == null || !chunk.modifications) {
				throw new Error(`Source code or modifications for ${chunk.fileName} is not available.`);
			}
			const destPath = path.join(this.outputDir, localeName, chunk.fileName);
			if (chunk.modifications.length === 0) {
				await linkOrCopyFile(path.join(this.outputDir, this.scriptsDir, chunk.fileName), destPath);
				continue;
			}
			const fileLogger = localeLogger.prefixed(`${chunk.fileName} (${chunk.chunkName}): `);
			const magicString = new MagicString(chunk.sourceCode);
			applyWithLocale(magicString, chunk.modifications, localeName, localeJson, fileLogger);

			await fs.writeFile(destPath, magicString.toString());
		}
	}

	async #saveChunkAcrossLocales(chunk: ScriptChunk, localeNames: string[], locales: Record<string, Locale>) {
		if (chunk.sourceCode == null || !chunk.modifications) {
			throw new Error(`Source code or modifications for ${chunk.fileName} is not available.`);
		}
		const srcPath = path.join(this.outputDir, this.scriptsDir, chunk.fileName);
		if (chunk.modifications.length === 0) {
			for (const localeName of localeNames) {
				await linkOrCopyFile(srcPath, path.join(this.outputDir, localeName, chunk.fileName));
			}
			return;
		}

		// Deduplicate chunks whose emitted JS is identical across multiple locales (e.g. fallback locales)
		const writtenByHash = new Map<string, string>([
			[hashContent(chunk.sourceCode), srcPath],
		]);

		for (const localeName of localeNames) {
			const localeLogger = localeName === 'ja-JP' ? this.logger : blankLogger; // we want to log for single locale only
			const fileLogger = localeLogger.prefixed(`${chunk.fileName} (${chunk.chunkName}): `);
			const magicString = new MagicString(chunk.sourceCode);
			applyWithLocale(magicString, chunk.modifications, localeName, locales[localeName], fileLogger);
			const output = magicString.toString();
			const contentHash = hashContent(output);
			const destPath = path.join(this.outputDir, localeName, chunk.fileName);
			const existingPath = writtenByHash.get(contentHash);
			if (existingPath != null) {
				await linkOrCopyFile(existingPath, destPath);
			} else {
				await fs.writeFile(destPath, output);
				writtenByHash.set(contentHash, destPath);
			}
		}
	}

	isScriptFile(fileName: string) {
		return fileName.startsWith(this.scriptsDir + '/') && fileName.endsWith('.js');
	}

	stripScriptDir(fileName: string) {
		if (!fileName.startsWith(this.scriptsDir + '/')) {
			throw new Error(`${fileName} does not start with ${this.scriptsDir}/`);
		}
		return fileName.slice(this.scriptsDir.length + 1);
	}
}

interface ScriptChunk {
	fileName: string;
	chunkName?: string;
	sourceCode?: string;
	isFacadeOfI18n?: true;
	modifications?: TextModification[];
}

export type TextModification = {
	type: 'delete';
	begin: number;
	end: number;
	localizedOnly: boolean;
} | {
	// can be used later to insert '../scripts' for common files
	type: 'insert';
	begin: number;
	text: string;
	localizedOnly: boolean;
} | {
	type: 'replace';
	begin: number;
	end: number;
	text: string;
	localizedOnly: boolean;
} | {
	type: 'localized';
	begin: number;
	end: number;
	localizationKey: string[];
	localizedOnly: true;
} | {
	type: 'parameterized-function';
	begin: number;
	end: number;
	localizationKey: string[];
	localizedOnly: true;
} | {
	type: 'locale-name';
	begin: number;
	end: number;
	literal: boolean;
	localizedOnly: true;
} | {
	type: 'locale-json';
	begin: number;
	end: number;
	localizedOnly: true;
};

const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'EMLINK', 'EACCES']);

/**
 * Computes a SHA-256 hex digest for deduplicating identical localized chunk outputs.
 */
function hashContent(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

/**
 * Hardlinks src to dest when supported, falling back to copying if hardlinking is unavailable.
 */
async function linkOrCopyFile(src: string, dest: string, allowReplace = true): Promise<void> {
	try {
		await fs.link(src, dest);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (allowReplace && code === 'EEXIST') {
			await fs.rm(dest, { force: true });
			await linkOrCopyFile(src, dest, false);
			return;
		}
		if (code != null && LINK_FALLBACK_CODES.has(code)) {
			await fs.copyFile(src, dest);
			return;
		}
		throw err;
	}
}

import { openSync, closeSync, readSync, statSync, fsyncSync, createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DEFAULT_MAX_OUTPUT_BYTES, MAX_LOG_BYTES } from './types.ts';

export interface BoundedReadResult {
	text: string;
	totalBytes: number;
	readBytes: number;
	truncated: boolean;
}

export function resolveMaxOutputBytes(): number {
	const raw = process.env['PI_BG_MAX_OUTPUT_BYTES'];
	if (!raw) return DEFAULT_MAX_OUTPUT_BYTES;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 1024) return DEFAULT_MAX_OUTPUT_BYTES;
	return Math.floor(parsed);
}

export function sanitizeSessionDirName(sessionId: string): string {
	const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
	return cleaned || 'session';
}

export async function ensureTaskDir(cwd: string, sessionId: string): Promise<string> {
	const dir = join(cwd, '.pi', 'tasks', `${sanitizeSessionDirName(sessionId)}-${process.pid}`);
	await mkdir(dir, { recursive: true });
	return dir;
}

export function taskLogPaths(cwd: string, taskDir: string, taskId: string): { outputAbsPath: string; outputPath: string } {
	const outputAbsPath = join(taskDir, `${taskId}.log`);
	const rel = relative(cwd, outputAbsPath);
	const outputPath = rel && !rel.startsWith('..') ? rel : outputAbsPath;
	return { outputAbsPath, outputPath };
}

export function openLogStream(absPath: string): WriteStream {
	return createWriteStream(absPath, { flags: 'a' });
}

export async function closeAndFsyncStream(stream: WriteStream | undefined, absPath: string): Promise<void> {
	if (stream && !stream.closed && !stream.destroyed) {
		await new Promise<void>((resolve) => {
			stream.end(() => resolve());
		});
	}
	try {
		const fd = openSync(absPath, 'r');
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// File may not exist if spawn failed before any write.
	}
}

export function boundedRead(absPath: string, maxBytes: number, tail = true): BoundedReadResult {
	const cap = Math.max(1, Math.min(Math.floor(maxBytes), 512 * 1024));
	let totalBytes = 0;
	try {
		totalBytes = statSync(absPath).size;
	} catch {
		return { text: '', totalBytes: 0, readBytes: 0, truncated: false };
	}
	if (totalBytes === 0) {
		return { text: '', totalBytes: 0, readBytes: 0, truncated: false };
	}

	const toRead = Math.min(totalBytes, cap);
	const start = tail ? totalBytes - toRead : 0;
	const buf = Buffer.allocUnsafe(toRead);
	const fd = openSync(absPath, 'r');
	let bytesRead = 0;
	try {
		bytesRead = readSync(fd, buf, 0, toRead, start);
	} finally {
		closeSync(fd);
	}

	let slice = buf.subarray(0, bytesRead);
	// When tail-reading from the middle of a UTF-8 file, drop any partial leading line/sequence.
	if (tail && start > 0) {
		const nl = slice.indexOf(0x0a);
		if (nl !== -1 && nl + 1 < slice.length) {
			slice = slice.subarray(nl + 1);
		}
	}

	return {
		text: slice.toString('utf8'),
		totalBytes,
		readBytes: slice.length,
		truncated: totalBytes > toRead,
	};
}

export function clampModelLogBytes(requested: number | undefined, fallback: number): number {
	if (requested === undefined || !Number.isFinite(requested) || requested < 1) return fallback;
	return Math.min(Math.floor(requested), MAX_LOG_BYTES);
}

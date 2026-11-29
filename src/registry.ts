import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
	boundedRead,
	clampModelLogBytes,
	closeAndFsyncStream,
	ensureTaskDir,
	openLogStream,
	resolveMaxOutputBytes,
	taskLogPaths,
	type BoundedReadResult,
} from './logs.ts';
import {
	claimReloadTasks,
	clearReloadStash,
	makeReloadKey,
	stashReloadTasks,
} from './reload-hub.ts';
import {
	DEFAULT_LOG_BYTES,
	MAX_RECENT_TASKS,
	type BgTaskRecord,
	type BgTaskSnapshot,
	type KillKind,
	type StartTaskOptions,
} from './types.ts';

const KILL_GRACE_MS = 3_000;
const KILL_VERIFY_MS = 1_500;
const KILL_POLL_MS = 25;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RegistryCallbacks {
	onChange?: () => void;
	onNotify?: (snapshot: BgTaskSnapshot) => void;
}

export interface RegistryOptions {
	callbacks?: RegistryCallbacks;
	maxOutputBytes?: number;
	killGraceMs?: number;
	killVerifyMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPosixGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === 'EPERM';
	}
}

function signalPosixGroup(pgid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pgid, signal);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ESRCH') return false;
		throw err;
	}
}

export function snapshotTask(task: BgTaskRecord): BgTaskSnapshot {
	return {
		id: task.id,
		name: task.name,
		command: task.command,
		cwd: task.cwd,
		status: task.status,
		pid: task.pid,
		exitCode: task.exitCode,
		signal: task.signal,
		startTime: task.startTime,
		endTime: task.endTime,
		outputPath: task.outputPath,
		outputAbsPath: task.outputAbsPath,
		outputBytes: task.outputBytes,
		outputTruncated: task.outputTruncated,
		timeoutSeconds: task.timeoutSeconds,
		surviveReload: task.surviveReload,
		notify: task.notify,
		killKind: task.killKind,
		error: task.error,
	};
}

export class TaskRegistry {
	private readonly tasks = new Map<string, BgTaskRecord>();
	private readonly callbacks: RegistryCallbacks;
	private readonly maxOutputBytes: number;
	private readonly killGraceMs: number;
	private readonly killVerifyMs: number;
	private shuttingDown = false;

	constructor(options: RegistryOptions = {}) {
		this.callbacks = options.callbacks ?? {};
		this.maxOutputBytes = options.maxOutputBytes ?? resolveMaxOutputBytes();
		this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
		this.killVerifyMs = options.killVerifyMs ?? KILL_VERIFY_MS;
	}

	isShuttingDown(): boolean {
		return this.shuttingDown;
	}

	allTasks(): BgTaskSnapshot[] {
		return Array.from(this.tasks.values()).map(snapshotTask);
	}

	runningCount(): number {
		let count = 0;
		for (const t of this.tasks.values()) {
			if (t.status === 'running') count++;
		}
		return count;
	}

	resolveTask(idOrPrefix: string): BgTaskRecord {
		const query = idOrPrefix.trim();
		if (!query) throw new Error('Task ID is required.');
		const exact = this.tasks.get(query);
		if (exact) return exact;

		const matches: BgTaskRecord[] = [];
		for (const task of this.tasks.values()) {
			if (task.id.startsWith(query)) matches.push(task);
		}
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) {
			throw new Error(
				`Ambiguous task ID prefix "${query}" (matches: ${matches.map((m) => m.id).join(', ')}).`,
			);
		}
		if (UUID_RE.test(query)) {
			throw new Error(
				`Unknown background task ID "${query}". That looks like a pi-subagents run UUID — use subagent / bg_wait for subagent runs.`,
			);
		}
		throw new Error(`Unknown background task ID "${query}".`);
	}

	async startTask(
		cwd: string,
		sessionId: string,
		command: string,
		options: StartTaskOptions,
	): Promise<BgTaskSnapshot> {
		if (this.shuttingDown) {
			throw new Error('Cannot start background task during session shutdown.');
		}
		const trimmedCmd = command.trim();
		if (!trimmedCmd) throw new Error('Command must not be empty.');

		const taskDir = await ensureTaskDir(cwd, sessionId);
		const id = this.generateId();
		const { outputAbsPath, outputPath } = taskLogPaths(cwd, taskDir, id);
		const stream = openLogStream(outputAbsPath);

		const task: BgTaskRecord = {
			id,
			name: options.name.trim() || trimmedCmd.slice(0, 40),
			command: trimmedCmd,
			cwd,
			status: 'running',
			exitCode: null,
			startTime: Date.now(),
			outputPath,
			outputAbsPath,
			outputBytes: 0,
			outputTruncated: false,
			timeoutSeconds: options.timeoutSeconds,
			surviveReload: options.surviveReload ?? false,
			notify: options.notify ?? 'wake',
			stream,
			finalized: false,
			notified: false,
			pendingNotification: false,
			streamClosed: false,
		};

		this.bindTaskCallbacks(task);
		this.tasks.set(id, task);
		this.pruneRecent();

		const child = spawn('/bin/bash', ['-c', trimmedCmd], {
			cwd,
			detached: process.platform !== 'win32',
			stdio: ['ignore', 'pipe', 'pipe'],
			env: process.env,
		});

		task.child = child;
		if (typeof child.pid === 'number') {
			task.pid = child.pid;
			task.pgid = child.pid;
		}

		const onChunk = (chunk: Buffer) => this.appendOutput(task, chunk);
		child.stdout?.on('data', onChunk);
		child.stderr?.on('data', onChunk);

		child.once('error', (err) => {
			task.error = `Spawn failed: ${err.message}`;
			void this.finalizeTask(task, null, null, true);
		});

		child.once('close', (code, signal) => {
			void this.finalizeTask(task, code, signal, false);
		});

		if (task.timeoutSeconds !== undefined) {
			task.timeoutTimer = setTimeout(() => {
				if (task.finalized || task.status !== 'running') return;
				this.writeNotice(task, `\n[bgtask] Timed out after ${task.timeoutSeconds}s; terminating.\n`);
				void this.stopTaskRecord(
					task,
					'timeout',
					`Timed out after ${task.timeoutSeconds}s`,
				);
			}, task.timeoutSeconds * 1000);
			task.timeoutTimer.unref();
		}

		task.onChange?.();
		return snapshotTask(task);
	}

	async stopTask(idOrPrefix: string, kind: KillKind = 'user', reason?: string): Promise<BgTaskSnapshot> {
		const task = this.resolveTask(idOrPrefix);
		if (task.status !== 'running') {
			throw new Error(`Task "${task.name}" (${task.id}) is already ${task.status}, not running.`);
		}
		await this.stopTaskRecord(task, kind, reason);
		return snapshotTask(task);
	}

	async stopAllRunning(kind: KillKind = 'user', reason?: string): Promise<number> {
		const running = Array.from(this.tasks.values()).filter((t) => t.status === 'running');
		await Promise.allSettled(running.map((t) => this.stopTaskRecord(t, kind, reason)));
		return running.length;
	}

	readLogs(
		idOrPrefix: string,
		options: { maxBytes?: number; tail?: boolean; clampModelCap?: boolean } = {},
	): { task: BgTaskSnapshot; logs: BoundedReadResult } {
		const task = this.resolveTask(idOrPrefix);
		const maxBytes =
			options.clampModelCap === false
				? (options.maxBytes ?? DEFAULT_LOG_BYTES)
				: clampModelLogBytes(options.maxBytes, DEFAULT_LOG_BYTES);
		const logs = boundedRead(task.outputAbsPath, maxBytes, options.tail ?? true);
		return { task: snapshotTask(task), logs };
	}

	adoptReloadTasks(sessionId: string, cwd: string): { adopted: number; seenIds: Set<string> } {
		const key = makeReloadKey(sessionId, cwd);
		const claimed = claimReloadTasks(key);
		if (!claimed) return { adopted: 0, seenIds: new Set() };

		const pendingToFlush: BgTaskRecord[] = [];
		for (const task of claimed.tasks) {
			this.bindTaskCallbacks(task);
			this.tasks.set(task.id, task);
			if (task.pendingNotification && !task.notified && task.status !== 'running') {
				pendingToFlush.push(task);
			}
		}
		this.pruneRecent();

		for (const task of pendingToFlush) {
			task.pendingNotification = false;
			this.emitNotification(task);
		}
		this.callbacks.onChange?.();
		return { adopted: claimed.tasks.length, seenIds: claimed.seenIds };
	}

	async shutdown(reason: string, sessionId: string, cwd: string, seenIds: Set<string>): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;

		const key = makeReloadKey(sessionId, cwd);
		const isReload = reason === 'reload';

		const toKill: BgTaskRecord[] = [];
		const toStash: BgTaskRecord[] = [];

		for (const task of this.tasks.values()) {
			if (isReload && task.surviveReload) {
				toStash.push(task);
			} else if (task.status === 'running') {
				toKill.push(task);
			}
		}

		if (isReload && toStash.length > 0) {
			stashReloadTasks(key, toStash, seenIds, (orphans) => {
				for (const orphan of orphans) {
					if (orphan.status === 'running') {
						void this.stopTaskRecord(orphan, 'shutdown', 'Reload handoff expired');
					}
				}
			});
		} else if (!isReload) {
			const stale = clearReloadStash(key);
			for (const task of stale) {
				if (task.status === 'running') toKill.push(task);
			}
		}

		if (toKill.length > 0) {
			await Promise.allSettled(
				toKill.map((task) =>
					this.stopTaskRecord(task, 'shutdown', `Killed during Pi session shutdown (${reason})`),
				),
			);
		}
	}

	private bindTaskCallbacks(task: BgTaskRecord): void {
		task.onChange = () => this.callbacks.onChange?.();
		task.onNotify = (t) => this.callbacks.onNotify?.(snapshotTask(t));
	}

	private generateId(): string {
		for (let i = 0; i < 8; i++) {
			const id = randomBytes(4).toString('hex');
			if (!this.tasks.has(id)) return id;
		}
		return randomBytes(6).toString('hex');
	}

	private appendOutput(task: BgTaskRecord, chunk: Buffer): void {
		if (task.finalized || task.streamClosed || !task.stream) return;
		const remaining = this.maxOutputBytes - task.outputBytes;
		if (remaining <= 0) return;

		if (chunk.length <= remaining) {
			task.outputBytes += chunk.length;
			task.stream.write(chunk);
			return;
		}

		// Overflow: write up to the cap, mark truncated, and kill task.
		const head = chunk.subarray(0, remaining);
		task.outputBytes += head.length;
		task.outputTruncated = true;
		task.stream.write(head);
		this.writeNotice(
			task,
			`\n[bgtask] Output exceeded ${this.maxOutputBytes} byte cap; terminating.\n`,
		);
		void this.stopTaskRecord(
			task,
			'output_cap',
			`Output exceeded ${this.maxOutputBytes} byte cap`,
		);
	}

	private writeNotice(task: BgTaskRecord, text: string): void {
		if (!task.stream || task.streamClosed || task.stream.closed || task.stream.destroyed) return;
		try {
			task.stream.write(text);
		} catch {
			// Ignore stream write errors during teardown.
		}
	}

	private async stopTaskRecord(task: BgTaskRecord, kind: KillKind, reason?: string): Promise<void> {
		if (task.killPromise) return task.killPromise;

		task.killKind = kind;
		if (reason && !task.error) task.error = reason;

		const run = async () => {
			const pgid = task.pgid;
			if (process.platform !== 'win32' && pgid !== undefined) {
				if (signalPosixGroup(pgid, 'SIGTERM')) {
					const deadline = Date.now() + this.killGraceMs;
					while (Date.now() < deadline && !task.finalized && isPosixGroupAlive(pgid)) {
						await sleep(KILL_POLL_MS);
					}
					if (isPosixGroupAlive(pgid)) {
						signalPosixGroup(pgid, 'SIGKILL');
						const verifyDeadline = Date.now() + this.killVerifyMs;
						while (Date.now() < verifyDeadline && isPosixGroupAlive(pgid)) {
							await sleep(KILL_POLL_MS);
						}
						if (isPosixGroupAlive(pgid)) {
							task.error = `Process group -${pgid} did not exit after SIGKILL (descendants may have leaked)`;
						}
					}
				}
			} else if (task.child && !task.child.killed) {
				task.child.kill('SIGTERM');
				const deadline = Date.now() + this.killGraceMs;
				while (Date.now() < deadline && !task.finalized) {
					await sleep(KILL_POLL_MS);
				}
				if (!task.finalized) task.child.kill('SIGKILL');
			}

			// Wait briefly for child 'close' to finalize, or force-finalize if needed.
			const closeDeadline = Date.now() + 500;
			while (!task.finalized && Date.now() < closeDeadline) {
				await sleep(KILL_POLL_MS);
			}
			if (!task.finalized) {
				await this.finalizeTask(task, null, 'SIGKILL', false);
			}
		};

		task.killPromise = run();
		try {
			await task.killPromise;
		} finally {
			task.killPromise = undefined;
		}
	}

	private async finalizeTask(
		task: BgTaskRecord,
		exitCode: number | null,
		signal: NodeJS.Signals | null,
		spawnFailed: boolean,
	): Promise<void> {
		if (task.finalized) return;
		task.finalized = true;

		if (task.timeoutTimer) {
			clearTimeout(task.timeoutTimer);
			task.timeoutTimer = undefined;
		}

		task.exitCode = exitCode;
		task.signal = signal;
		task.endTime = Date.now();

		// Ensure no stray descendants remain if the lead shell exited while a kill was requested.
		if (
			process.platform !== 'win32' &&
			task.pgid !== undefined &&
			task.killKind !== undefined &&
			isPosixGroupAlive(task.pgid)
		) {
			signalPosixGroup(task.pgid, 'SIGKILL');
		}

		task.streamClosed = true;
		await closeAndFsyncStream(task.stream, task.outputAbsPath);
		task.stream = undefined;
		task.child = undefined;

		if (spawnFailed) {
			task.status = 'failed';
		} else if (task.killKind === 'timeout' || task.killKind === 'output_cap') {
			task.status = 'failed';
		} else if (task.killKind === 'user' || task.killKind === 'shutdown') {
			task.status = task.error?.includes('did not exit after SIGKILL') ? 'failed' : 'killed';
		} else if (exitCode === 0) {
			task.status = 'completed';
		} else {
			task.status = 'failed';
			if (!task.error) {
				task.error =
					signal !== null
						? `Exited with signal ${signal}`
						: `Exited with code ${String(exitCode)}`;
			}
		}

		task.onChange?.();
		this.emitNotification(task);
	}

	private emitNotification(task: BgTaskRecord): void {
		if (task.notified) return;
		if (task.notify === 'none') return;
		if (task.killKind === 'shutdown') return;

		if (!task.onNotify) {
			// Task finished while detached mid-reload; buffer for the new activation.
			task.pendingNotification = true;
			return;
		}
		task.notified = true;
		try {
			task.onNotify(task);
		} catch {
			task.notified = false;
		}
	}

	private pruneRecent(): void {
		if (this.tasks.size <= MAX_RECENT_TASKS) return;
		const finished = Array.from(this.tasks.values())
			.filter((t) => t.status !== 'running')
			.sort((a, b) => (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime));
		for (const t of finished) {
			if (this.tasks.size <= MAX_RECENT_TASKS) break;
			this.tasks.delete(t.id);
		}
	}
}

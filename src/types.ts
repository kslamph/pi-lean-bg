import type { ChildProcess } from 'node:child_process';
import type { WriteStream } from 'node:fs';

export type TaskStatus = 'running' | 'completed' | 'failed' | 'killed';
export type KillKind = 'user' | 'shutdown' | 'timeout' | 'output_cap';
export type NotifyMode = 'wake' | 'silent' | 'none';

export const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_LOG_BYTES = 16 * 1024; // 16 KiB
export const MAX_LOG_BYTES = 50 * 1024; // 50 KiB
export const MAX_RECENT_TASKS = 100;

export interface BgTaskSnapshot {
	id: string;
	name: string;
	command: string;
	cwd: string;
	status: TaskStatus;
	pid?: number;
	exitCode: number | null;
	signal?: NodeJS.Signals | null;
	startTime: number;
	endTime?: number;
	outputPath: string;
	outputAbsPath: string;
	outputBytes: number;
	outputTruncated: boolean;
	timeoutSeconds?: number;
	surviveReload: boolean;
	notify: NotifyMode;
	killKind?: KillKind;
	error?: string;
}

export interface BgTaskRecord extends BgTaskSnapshot {
	child?: ChildProcess;
	pgid?: number;
	stream?: WriteStream;
	timeoutTimer?: NodeJS.Timeout;
	killPromise?: Promise<void>;
	finalized: boolean;
	notified: boolean;
	pendingNotification: boolean;
	streamClosed: boolean;
	onChange?: () => void;
	onNotify?: (task: BgTaskRecord) => void;
}

export interface StartTaskOptions {
	name: string;
	timeoutSeconds?: number;
	surviveReload?: boolean;
	notify?: NotifyMode;
}

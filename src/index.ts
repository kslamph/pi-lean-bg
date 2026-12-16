import type { ExtensionAPI, ExtensionContext, ThemeColor } from '@earendil-works/pi-coding-agent';
import { Text, type KeyId } from '@earendil-works/pi-tui';
import { BgTaskDock } from './dock.ts';
import {
	formatBytes,
	formatLaunchReceipt,
	formatNotificationXml,
	formatStatusLine,
	formatStatusList,
} from './format.ts';
import { TaskRegistry } from './registry.ts';
import {
	BgKillParams,
	BgLogsParams,
	BgRunParams,
	BgStatusParams,
	type BgKillParamsValue,
	type BgLogsParamsValue,
	type BgRunParamsValue,
	type BgStatusParamsValue,
} from './schemas.ts';
import { DEFAULT_LOG_BYTES, type BgTaskSnapshot, type NotifyMode } from './types.ts';

const STATUS_KEY = 'bgtask';
const NOTIFY_CUSTOM_TYPE = 'background-task-notification';
const STATUS_INTERVAL_MS = 1000;
const NOTIFY_RETRY_ATTEMPTS = 3;
const NOTIFY_RETRY_DELAY_MS = 100;
const LIGHT_BLUE_BG = '\x1b[48;2;183;223;255m';
const LIGHT_BLUE_FG = '\x1b[38;2;11;70;110m';
const ANSI_RESET = '\x1b[0m';

const ALLOWED_BG_RUN_KEYS = new Set(['name', 'command', 'timeoutSeconds', 'surviveReload', 'notify']);

function lightBlue(text: string): string {
	return `${LIGHT_BLUE_BG}${LIGHT_BLUE_FG}${text}${ANSI_RESET}`;
}

function parseBgCommandArgs(raw: string): { command: string; name?: string; surviveReload: boolean } {
	let rest = raw.trim();
	let surviveReload = false;
	let name: string | undefined;

	while (rest.startsWith('--')) {
		if (rest === '--survive-reload' || rest.startsWith('--survive-reload ')) {
			surviveReload = true;
			rest = rest.slice('--survive-reload'.length).trimStart();
			continue;
		}
		if (rest.startsWith('--name ')) {
			rest = rest.slice('--name '.length).trimStart();
			if (rest.startsWith('"') || rest.startsWith("'")) {
				const quote = rest[0]!;
				const end = rest.indexOf(quote, 1);
				if (end === -1) throw new Error('Unterminated quote in --name');
				name = rest.slice(1, end).trim();
				rest = rest.slice(end + 1).trimStart();
			} else {
				const sp = rest.search(/\s/);
				if (sp === -1) throw new Error('Missing command after --name');
				name = rest.slice(0, sp).trim();
				rest = rest.slice(sp + 1).trimStart();
			}
			continue;
		}
		break;
	}

	if (!rest) throw new Error('Usage: /bg [--survive-reload] [--name "Label"] <command>');
	return { command: rest, name, surviveReload };
}

function getSessionId(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId() || 'default';
	} catch {
		return 'default';
	}
}

export default function bgTaskExtension(pi: ExtensionAPI): void {
	let currentCtx: ExtensionContext | undefined;
	let statusTimer: NodeJS.Timeout | undefined;
	let dockOpen = false;
	let disposed = false;
	const seenIds = new Set<string>();

	const deliverNotification = (task: BgTaskSnapshot, attempt = 1): void => {
		if (disposed) return;
		const content = formatNotificationXml(task);
		try {
			pi.sendMessage(
				{
					customType: NOTIFY_CUSTOM_TYPE,
					content,
					display: true,
					details: task,
				},
				{
					deliverAs: 'followUp',
					triggerTurn: task.notify === 'wake',
				},
			);
		} catch {
			if (attempt < NOTIFY_RETRY_ATTEMPTS && !disposed) {
				setTimeout(() => deliverNotification(task, attempt + 1), NOTIFY_RETRY_DELAY_MS).unref();
			}
		}
	};

	const syncStatusTimer = (): void => {
		const hasRunning = registry.runningCount() > 0;
		if (hasRunning && !statusTimer && !disposed) {
			statusTimer = setInterval(() => updateUi(), STATUS_INTERVAL_MS);
			statusTimer.unref();
		} else if (!hasRunning && statusTimer) {
			clearInterval(statusTimer);
			statusTimer = undefined;
		}
	};

	const updateUi = (ctx = currentCtx): void => {
		if (disposed || registry.isShuttingDown() || !ctx?.hasUI) return;
		syncStatusTimer();

		const tasks = registry.allTasks();
		const running = tasks.filter((t) => t.status === 'running').length;
		const unseenFailed = tasks.filter((t) => t.status === 'failed' && !seenIds.has(t.id)).length;
		const unseenStopped = tasks.filter((t) => t.status === 'killed' && !seenIds.has(t.id)).length;
		const unseenDone = tasks.filter((t) => t.status === 'completed' && !seenIds.has(t.id)).length;
		const unseenFinished = unseenFailed + unseenStopped + unseenDone;

		if (running === 0 && unseenFinished === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		const parts: string[] = [];
		if (running > 0) parts.push(`${running} running`);
		if (unseenFailed > 0) parts.push(`${unseenFailed} failed`);
		if (unseenStopped > 0) parts.push(`${unseenStopped} stopped`);
		if (unseenDone > 0) parts.push(`${unseenDone} done`);
		parts.push(dockOpen ? 'focused' : 'Shift↓');

		ctx.ui.setStatus(STATUS_KEY, lightBlue(` bg ${parts.join(' · ')} `));
	};

	const registry = new TaskRegistry({
		callbacks: {
			onChange: () => updateUi(),
			onNotify: (task) => {
				deliverNotification(task);
				updateUi();
			},
		},
	});

	const openDock = async (ctx: ExtensionContext): Promise<void> => {
		currentCtx = ctx;
		if (!ctx.hasUI) {
			ctx.ui.notify(formatStatusList(registry.allTasks()), 'info');
			return;
		}
		dockOpen = true;
		updateUi(ctx);
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) =>
					new BgTaskDock(tui, theme, () => done(undefined), {
						getTasks: () => registry.allTasks(),
						stopTask: async (id) => {
							await registry.stopTask(id, 'user');
							updateUi(ctx);
						},
						rerunTask: async (task) => {
							const started = await registry.startTask(
								ctx.cwd,
								getSessionId(ctx),
								task.command,
								{
									name: task.name,
									timeoutSeconds: task.timeoutSeconds,
									surviveReload: task.surviveReload,
									notify: 'silent',
								},
							);
							updateUi(ctx);
							return started;
						},
						isSeen: (id) => seenIds.has(id),
						markSeen: (id) => {
							seenIds.add(id);
							updateUi(ctx);
						},
						markAllFinishedSeen: () => {
							for (const t of registry.allTasks()) {
								if (t.status !== 'running') seenIds.add(t.id);
							}
							updateUi(ctx);
						},
					}),
				{
					overlay: true,
					overlayOptions: {
						anchor: 'bottom-center',
						width: '96%',
						minWidth: 64,
						maxHeight: '60%',
						margin: { bottom: 1, left: 1, right: 1 },
					},
				},
			);
		} finally {
			dockOpen = false;
			updateUi(ctx);
		}
	};

	// --- Message renderer ---
	pi.registerMessageRenderer<BgTaskSnapshot>(NOTIFY_CUSTOM_TYPE, (message, _options, theme) => {
		const task = message.details;
		const status = task?.status ?? 'completed';
		const color: ThemeColor =
			status === 'completed'
				? 'success'
				: status === 'failed'
					? 'error'
					: status === 'killed'
						? 'warning'
						: 'accent';
		const name = task?.name ?? 'Background task';
		const id = task?.id ?? '';
		const output = task?.outputPath ? `\n${theme.fg('dim', `Output: ${task.outputPath}`)}` : '';
		const err = task?.error ? `\n${theme.fg('error', task.error)}` : '';
		return new Text(
			`${theme.fg(color, `[bg ${status}]`)} ${theme.fg('accent', name)} ${theme.fg('dim', `(${id})`)}${output}${err}`,
			0,
			0,
		);
	});

	// --- Lifecycle hooks ---
	pi.on('session_start', (_event, ctx) => {
		if (disposed) return;
		currentCtx = ctx;
		const { seenIds: restoredSeen } = registry.adoptReloadTasks(getSessionId(ctx), ctx.cwd);
		for (const id of restoredSeen) seenIds.add(id);
		updateUi(ctx);
	});

	pi.on('session_shutdown', async (event, ctx) => {
		disposed = true;
		if (statusTimer) {
			clearInterval(statusTimer);
			statusTimer = undefined;
		}
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		await registry.shutdown(event.reason, getSessionId(ctx), ctx.cwd, seenIds);
	});

	// --- Shortcut & commands ---
	pi.registerShortcut('shift+down' satisfies KeyId, {
		description: 'Open background task dock',
		handler: async (ctx) => openDock(ctx),
	});

	pi.registerCommand('bg', {
		description: 'Start a background shell command: /bg [--survive-reload] [--name "Label"] <command>',
		handler: async (args, ctx) => {
			try {
				currentCtx = ctx;
				const parsed = parseBgCommandArgs(args);
				const task = await registry.startTask(ctx.cwd, getSessionId(ctx), parsed.command, {
					name: parsed.name ?? parsed.command.slice(0, 40),
					surviveReload: parsed.surviveReload,
					notify: 'silent',
				});
				updateUi(ctx);
				ctx.ui.notify(formatLaunchReceipt(task), 'info');
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
			}
		},
	});

	pi.registerCommand('jobs', {
		description: 'Open background task dock (or list tasks)',
		handler: async (_args, ctx) => openDock(ctx),
	});

	// --- Tools ---
	pi.registerTool<typeof BgRunParams, BgTaskSnapshot>({
		name: 'bg_run',
		label: 'Background Run',
		description:
			'Run a long-running shell command in the background via /bin/bash -c. Returns task ID and log path immediately; terminal <background-task-notification> wakes a follow-up turn by default.',
		promptSnippet: 'Start a background bash command; terminal notification wakes you automatically',
		promptGuidelines: [
			'Use bg_run for long-running shell commands; terminal <background-task-notification> wakes you automatically — do not poll bg_status/bg_logs to wait.',
			'Use bg_logs only when output is needed; use bg_kill to stop unneeded tasks.',
		],
		parameters: BgRunParams,
		prepareArguments(raw): BgRunParamsValue {
			if (!raw || typeof raw !== 'object') throw new Error('bg_run expects an object.');
			const input = raw as Record<string, unknown>;
			for (const key of Object.keys(input)) {
				if (!ALLOWED_BG_RUN_KEYS.has(key)) {
					const hint = key === 'timeout' ? ' (did you mean "timeoutSeconds"?)' : '';
					throw new Error(`Unknown bg_run parameter "${key}"${hint}.`);
				}
			}
			if (typeof input['command'] !== 'string' || !input['command'].trim()) {
				throw new Error('bg_run requires a non-empty "command" string.');
			}
			const name =
				typeof input['name'] === 'string' && input['name'].trim()
					? input['name'].trim()
					: input['command'].trim().slice(0, 40);
			const out: BgRunParamsValue = { name, command: input['command'] };
			if (input['timeoutSeconds'] !== undefined) {
				if (typeof input['timeoutSeconds'] !== 'number' || !Number.isFinite(input['timeoutSeconds']) || input['timeoutSeconds'] < 1) {
					throw new Error('bg_run "timeoutSeconds" must be a number >= 1.');
				}
				out.timeoutSeconds = input['timeoutSeconds'];
			}
			if (input['surviveReload'] !== undefined) {
				if (typeof input['surviveReload'] !== 'boolean') {
					throw new Error('bg_run "surviveReload" must be a boolean.');
				}
				out.surviveReload = input['surviveReload'];
			}
			if (input['notify'] !== undefined) {
				if (input['notify'] !== 'wake' && input['notify'] !== 'silent' && input['notify'] !== 'none') {
					throw new Error('bg_run "notify" must be "wake", "silent", or "none".');
				}
				out.notify = input['notify'] as NotifyMode;
			}
			return out;
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const task = await registry.startTask(ctx.cwd, getSessionId(ctx), params.command, {
				name: params.name,
				timeoutSeconds: params.timeoutSeconds,
				surviveReload: params.surviveReload,
				notify: params.notify ?? 'wake',
			});
			updateUi(ctx);
			return {
				content: [{ type: 'text', text: formatLaunchReceipt(task) }],
				details: task,
			};
		},
	});

	pi.registerTool<typeof BgStatusParams, { tasks: BgTaskSnapshot[] }>({
		name: 'bg_status',
		label: 'Background Status',
		description: 'Inspect status of one background task or list all tasks in this session.',
		promptSnippet: 'Inspect background task status (not a polling loop)',
		parameters: BgStatusParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			if (params.taskId) {
				const task = registry.resolveTask(params.taskId);
				const snap = registry.allTasks().find((t) => t.id === task.id)!;
				return {
					content: [{ type: 'text', text: formatStatusLine(snap) }],
					details: { tasks: [snap] },
				};
			}
			const tasks = registry.allTasks();
			return {
				content: [{ type: 'text', text: formatStatusList(tasks) }],
				details: { tasks },
			};
		},
	});

	pi.registerTool<typeof BgLogsParams, { task: BgTaskSnapshot; truncated: boolean; totalBytes: number }>({
		name: 'bg_logs',
		label: 'Background Logs',
		description: 'Read bounded tail (default) or head of a background task log file (max 50 KiB).',
		promptSnippet: 'Read bounded output from a background task',
		parameters: BgLogsParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const { task, logs } = registry.readLogs(params.taskId, {
				maxBytes: params.maxBytes ?? DEFAULT_LOG_BYTES,
				tail: params.tail ?? true,
			});
			const exit = task.exitCode !== null ? ` exit=${task.exitCode}` : '';
			const wake = task.status === 'running' && task.notify === 'wake' ? ' · completion will wake you; don\'t poll' : '';
			const header = `${task.name} (${task.id}) [${task.status}${exit}]${wake} · showing ${formatBytes(logs.readBytes)} / ${formatBytes(logs.totalBytes)}${logs.truncated ? ` (truncated; full log: ${task.outputPath})` : ''}`;
			const body = logs.text ? `${header}\n---\n${logs.text}` : `${header}\n(no output)`;
			return {
				content: [{ type: 'text', text: body }],
				details: { task, truncated: logs.truncated, totalBytes: logs.totalBytes },
			};
		},
	});

	pi.registerTool<typeof BgKillParams, BgTaskSnapshot>({
		name: 'bg_kill',
		label: 'Background Kill',
		description: 'Stop a running background task and its process group.',
		promptSnippet: 'Stop a running background task by ID',
		parameters: BgKillParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const was = registry.resolveTask(params.taskId).status;
			const task = await registry.stopTask(params.taskId, 'user');
			updateUi(ctx);
			const text =
				was === 'running'
					? `Stopped "${task.name}" (${task.id}). Output: ${task.outputPath}`
					: `Already ${task.status} (exit=${task.exitCode ?? 'null'}): "${task.name}" (${task.id}). Output: ${task.outputPath}`;
			return {
				content: [{ type: 'text', text }],
				details: task,
			};
		},
	});
}

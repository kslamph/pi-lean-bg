import type { BgTaskSnapshot } from './types.ts';

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const min = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	if (min < 60) return `${min}m${sec}s`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return `${hr}h${remMin}m`;
}

export function taskDuration(task: BgTaskSnapshot, now = Date.now()): string {
	return formatDuration((task.endTime ?? now) - task.startTime);
}

export function compactCommand(cmd: string, maxLen = 80): string {
	const oneLine = cmd.replace(/\s+/g, ' ').trim();
	if (oneLine.length <= maxLen) return oneLine;
	return `${oneLine.slice(0, maxLen - 1)}…`;
}

export function formatLaunchReceipt(task: BgTaskSnapshot): string {
	const flags: string[] = [];
	if (task.timeoutSeconds !== undefined) flags.push(`timeout=${task.timeoutSeconds}s`);
	if (task.surviveReload) flags.push('surviveReload=true');
	if (task.notify !== 'wake') flags.push(`notify=${task.notify}`);
	const extra = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
	return [
		`Started "${task.name}" (${task.id})${extra}`,
		`Output: ${task.outputPath}`,
	].join('\n');
}

export function formatStatusLine(task: BgTaskSnapshot, now = Date.now()): string {
	const exit = task.exitCode !== null ? ` exit=${task.exitCode}` : '';
	const reload = task.surviveReload ? ' [reload]' : '';
	const err = task.error ? ` — ${task.error}` : '';
	const wake = task.status === 'running' && task.notify === 'wake' ? ' · completion will wake you; don\'t poll' : '';
	return `${task.id} [${task.status}${exit}] "${task.name}" (${taskDuration(task, now)}, ${formatBytes(task.outputBytes)})${reload} · ${task.outputPath}${err}${wake}`;
}

export function formatStatusList(tasks: BgTaskSnapshot[], now = Date.now()): string {
	if (tasks.length === 0) return 'No background tasks in this session.';
	return tasks.map((t) => formatStatusLine(t, now)).join('\n');
}

export function formatNotificationXml(task: BgTaskSnapshot): string {
	const lines = [
		'<background-task-notification>',
		`<task-id>${task.id}</task-id>`,
		`<name>${escapeXml(task.name)}</name>`,
		`<status>${task.status}</status>`,
		`<duration>${taskDuration(task)}</duration>`,
		`<exit-code>${task.exitCode === null ? 'null' : String(task.exitCode)}</exit-code>`,
		`<output-path>${escapeXml(task.outputPath)}</output-path>`,
		`<output-bytes>${task.outputBytes}</output-bytes>`,
	];
	if (task.error) lines.push(`<error>${escapeXml(task.error)}</error>`);
	lines.push('</background-task-notification>');
	return lines.join('\n');
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

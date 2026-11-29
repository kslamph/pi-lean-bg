import type { Theme } from '@earendil-works/pi-coding-agent';
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
} from '@earendil-works/pi-tui';
import { compactCommand, formatBytes, taskDuration } from './format.ts';
import { boundedRead } from './logs.ts';
import type { BgTaskSnapshot } from './types.ts';

const DETAIL_TAIL_BYTES = 128 * 1024;
const LIST_ROWS = 12;
const DETAIL_ROWS = 14;
const REFRESH_MS = 1000;
const BLUE_BORDER = '\x1b[38;2;83;160;215m';
const RESET = '\x1b[0m';

export interface DockOptions {
	getTasks: () => BgTaskSnapshot[];
	stopTask: (id: string) => Promise<void>;
	rerunTask: (task: BgTaskSnapshot) => Promise<BgTaskSnapshot>;
	isSeen: (id: string) => boolean;
	markSeen: (id: string) => void;
	markAllFinishedSeen: () => void;
}

function padRight(text: string, width: number): string {
	return text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
}

function border(text: string): string {
	return `${BLUE_BORDER}${text}${RESET}`;
}

function statusBadge(theme: Theme, status: BgTaskSnapshot['status']): string {
	switch (status) {
		case 'completed':
			return theme.fg('success', 'done   ');
		case 'failed':
			return theme.fg('error', 'error  ');
		case 'killed':
			return theme.fg('warning', 'stopped');
		case 'running':
			return theme.fg('accent', 'running');
	}
}

function sortTasks(tasks: BgTaskSnapshot[]): BgTaskSnapshot[] {
	return [...tasks].sort((a, b) => {
		const aRun = a.status === 'running' ? 0 : 1;
		const bRun = b.status === 'running' ? 0 : 1;
		if (aRun !== bRun) return aRun - bRun;
		return b.startTime - a.startTime;
	});
}

function splitOutputLines(text: string): string[] {
	const raw = text.replace(/\r/g, '').split('\n');
	if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
	return raw;
}

export class BgTaskDock implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly done: () => void;
	private readonly opts: DockOptions;

	private view: 'list' | 'detail' = 'list';
	private selectedId: string | undefined;
	private scrollOffset = 0;
	private followTail = true;
	private statusMessage = '';
	private timer: NodeJS.Timeout | undefined;
	private busy = false;

	constructor(tui: TUI, theme: Theme, done: () => void, opts: DockOptions) {
		this.tui = tui;
		this.theme = theme;
		this.done = done;
		this.opts = opts;

		const initial = sortTasks(this.opts.getTasks());
		if (initial[0]) this.selectedId = initial[0].id;

		this.timer = setInterval(() => {
			this.tui.requestRender();
		}, REFRESH_MS);
		this.timer.unref();
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	invalidate(): void {
		// Stateless per-render.
	}

	handleInput(data: string): void {
		const tasks = sortTasks(this.opts.getTasks());
		this.ensureValidSelection(tasks);
		const current = tasks.find((t) => t.id === this.selectedId);

		if (data === 'q' || data === 'Q') {
			this.close();
			return;
		}

		if (this.view === 'detail') {
			if (matchesKey(data, 'escape') || matchesKey(data, 'left')) {
				this.view = 'list';
				this.statusMessage = '';
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, 'up') || data === 'k') {
				this.scrollDetail(1, current);
				return;
			}
			if (matchesKey(data, 'down') || data === 'j') {
				this.scrollDetail(-1, current);
				return;
			}
			if (matchesKey(data, 'pageUp')) {
				this.scrollDetail(DETAIL_ROWS - 2, current);
				return;
			}
			if (matchesKey(data, 'pageDown')) {
				this.scrollDetail(-(DETAIL_ROWS - 2), current);
				return;
			}
			if (data === 'G' || data === 'g') {
				this.followTail = true;
				this.scrollOffset = 0;
				this.tui.requestRender();
				return;
			}
			if (data === 'x' && current) {
				void this.handleKill(current);
				return;
			}
			if (data === 'r' && current) {
				void this.handleRerun(current);
				return;
			}
			return;
		}

		// List view
		if (matchesKey(data, 'escape')) {
			this.close();
			return;
		}
		if (matchesKey(data, 'up') || data === 'k') {
			this.moveSelection(tasks, -1);
			return;
		}
		if (matchesKey(data, 'down') || data === 'j') {
			this.moveSelection(tasks, 1);
			return;
		}
		if (matchesKey(data, 'pageUp')) {
			this.moveSelection(tasks, -LIST_ROWS);
			return;
		}
		if (matchesKey(data, 'pageDown')) {
			this.moveSelection(tasks, LIST_ROWS);
			return;
		}
		if ((matchesKey(data, 'return') || matchesKey(data, 'right')) && current) {
			this.opts.markSeen(current.id);
			this.view = 'detail';
			this.followTail = true;
			this.scrollOffset = 0;
			this.statusMessage = '';
			this.tui.requestRender();
			return;
		}
		if (data === 'x' && current) {
			void this.handleKill(current);
			return;
		}
		if (data === 'r' && current) {
			void this.handleRerun(current);
			return;
		}
		if (data === 'c') {
			this.opts.markAllFinishedSeen();
			this.statusMessage = 'Cleared finished notices.';
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const innerWidth = Math.max(40, width - 4);
		const tasks = sortTasks(this.opts.getTasks());
		this.ensureValidSelection(tasks);

		const body =
			this.view === 'detail'
				? this.renderDetail(tasks.find((t) => t.id === this.selectedId), innerWidth)
				: this.renderList(tasks, innerWidth);

		const top = border(`╭${'─'.repeat(innerWidth + 2)}╮`);
		const bottom = border(`╰${'─'.repeat(innerWidth + 2)}╯`);
		const framed = body.map((line) => {
			const clipped = truncateToWidth(line, innerWidth);
			return `${border('│')} ${padRight(clipped, innerWidth)} ${border('│')}`;
		});
		return [top, ...framed, bottom];
	}

	private close(): void {
		this.dispose();
		this.done();
	}

	private ensureValidSelection(tasks: BgTaskSnapshot[]): void {
		if (tasks.length === 0) {
			this.selectedId = undefined;
			return;
		}
		if (!this.selectedId || !tasks.some((t) => t.id === this.selectedId)) {
			this.selectedId = tasks[0]!.id;
		}
	}

	private moveSelection(tasks: BgTaskSnapshot[], delta: number): void {
		if (tasks.length === 0) return;
		const idx = Math.max(0, tasks.findIndex((t) => t.id === this.selectedId));
		const next = Math.max(0, Math.min(tasks.length - 1, idx + delta));
		this.selectedId = tasks[next]!.id;
		this.statusMessage = '';
		this.tui.requestRender();
	}

	private scrollDetail(linesUp: number, task: BgTaskSnapshot | undefined): void {
		if (!task) return;
		const totalLines = splitOutputLines(boundedRead(task.outputAbsPath, DETAIL_TAIL_BYTES, true).text).length;
		const maxOffset = Math.max(0, totalLines - DETAIL_ROWS);
		const next = Math.max(0, Math.min(maxOffset, this.scrollOffset + linesUp));
		this.scrollOffset = next;
		this.followTail = next === 0;
		this.tui.requestRender();
	}

	private async handleKill(task: BgTaskSnapshot): Promise<void> {
		if (this.busy) return;
		if (task.status !== 'running') {
			this.statusMessage = `Task ${task.id} is already ${task.status}.`;
			this.tui.requestRender();
			return;
		}
		this.busy = true;
		this.statusMessage = `Stopping ${task.name} (${task.id})…`;
		this.tui.requestRender();
		try {
			await this.opts.stopTask(task.id);
			this.statusMessage = `Stopped ${task.name} (${task.id}).`;
		} catch (err) {
			this.statusMessage = `Kill failed: ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}

	private async handleRerun(task: BgTaskSnapshot): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.statusMessage = `Rerunning ${task.name}…`;
		this.tui.requestRender();
		try {
			const next = await this.opts.rerunTask(task);
			this.selectedId = next.id;
			this.followTail = true;
			this.scrollOffset = 0;
			this.statusMessage = `Started ${next.name} (${next.id}).`;
		} catch (err) {
			this.statusMessage = `Rerun failed: ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}

	private renderList(tasks: BgTaskSnapshot[], width: number): string[] {
		const running = tasks.filter((t) => t.status === 'running').length;
		const failed = tasks.filter((t) => t.status === 'failed').length;
		const done = tasks.filter((t) => t.status === 'completed').length;
		const summary = [
			`${running} running`,
			failed > 0 ? `${failed} failed` : null,
			done > 0 ? `${done} done` : null,
		]
			.filter(Boolean)
			.join(' · ');

		const lines: string[] = [
			`${this.theme.fg('accent', 'Background Tasks')}  ${this.theme.fg('dim', summary)}`,
			this.theme.fg('dim', '─'.repeat(width)),
		];

		if (tasks.length === 0) {
			lines.push(this.theme.fg('dim', 'No background tasks in this session. Use bg_run or /bg <cmd>.'));
		} else {
			const selectedIdx = Math.max(0, tasks.findIndex((t) => t.id === this.selectedId));
			const start = Math.max(0, Math.min(selectedIdx - Math.floor(LIST_ROWS / 2), tasks.length - LIST_ROWS));
			const visible = tasks.slice(start, start + LIST_ROWS);

			for (const task of visible) {
				const selected = task.id === this.selectedId;
				const cursor = selected ? this.theme.fg('accent', '›') : ' ';
				const unseen = task.status !== 'running' && !this.opts.isSeen(task.id) ? this.theme.fg('warning', '•') : ' ';
				const badge = statusBadge(this.theme, task.status);
				const reload = task.surviveReload ? this.theme.fg('accent', ' [reload]') : '';
				const exit = task.exitCode !== null && task.status !== 'running' ? ` exit=${task.exitCode}` : '';
				const meta = this.theme.fg(
					'dim',
					`${task.id} · ${taskDuration(task)} · ${formatBytes(task.outputBytes)}${exit}`,
				);
				const title = selected ? this.theme.fg('accent', task.name) : task.name;
				lines.push(`${cursor}${unseen} ${badge} ${title}${reload}  ${meta}`);
			}

			const current = tasks[selectedIdx];
			if (current) {
				lines.push(this.theme.fg('dim', '─'.repeat(width)));
				lines.push(this.theme.fg('dim', `$ ${compactCommand(current.command, Math.max(20, width - 2))}`));
				if (current.error) lines.push(this.theme.fg('error', current.error));
			}
		}

		if (this.statusMessage) {
			lines.push(this.theme.fg('warning', this.statusMessage));
		}
		lines.push(
			this.theme.fg(
				'dim',
				'↑/↓ select · Enter logs · x stop · r rerun · c clear notices · Esc/q close',
			),
		);
		return lines;
	}

	private renderDetail(task: BgTaskSnapshot | undefined, width: number): string[] {
		if (!task) {
			this.view = 'list';
			return this.renderList(sortTasks(this.opts.getTasks()), width);
		}
		const pid = task.pid !== undefined ? ` · pid ${task.pid}` : '';
		const exit = task.exitCode !== null ? ` · exit ${task.exitCode}` : '';
		const reload = task.surviveReload ? ' · surviveReload' : '';

		const lines: string[] = [
			`${statusBadge(this.theme, task.status)} ${this.theme.fg('accent', task.name)} ${this.theme.fg('dim', `(${task.id}${pid}${exit}${reload})`)}`,
			this.theme.fg('dim', `${taskDuration(task)} · ${formatBytes(task.outputBytes)} · ${task.outputPath}`),
			this.theme.fg('dim', `$ ${compactCommand(task.command, Math.max(20, width - 2))}`),
		];
		if (task.error) lines.push(this.theme.fg('error', task.error));
		lines.push(this.theme.fg('dim', '─'.repeat(width)));

		const { text } = boundedRead(task.outputAbsPath, DETAIL_TAIL_BYTES, true);
		const allLines = splitOutputLines(text);
		if (allLines.length === 0) {
			lines.push(this.theme.fg('dim', '(no output yet)'));
		} else {
			const maxOffset = Math.max(0, allLines.length - DETAIL_ROWS);
			const offset = this.followTail ? 0 : Math.min(this.scrollOffset, maxOffset);
			const end = allLines.length - offset;
			const start = Math.max(0, end - DETAIL_ROWS);
			for (const outLine of allLines.slice(start, end)) {
				lines.push(outLine);
			}
		}

		lines.push(this.theme.fg('dim', '─'.repeat(width)));
		if (this.statusMessage) lines.push(this.theme.fg('warning', this.statusMessage));
		const tailState = this.followTail ? 'live tail' : `paused (+${this.scrollOffset} lines)`;
		lines.push(
			this.theme.fg(
				'dim',
				`${tailState} · ↑/↓/PgUp/PgDn scroll · G live · x stop · r rerun · Esc back · q close`,
			),
		);
		return lines;
	}
}

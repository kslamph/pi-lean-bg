import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { boundedRead } from '../src/logs.ts';
import { TaskRegistry } from '../src/registry.ts';
import type { BgTaskSnapshot } from '../src/types.ts';

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), 'bgtask-test-'));
}

function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 25): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() >= deadline) return reject(new Error('waitFor timed out'));
			setTimeout(tick, stepMs);
		};
		tick();
	});
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

describe('TaskRegistry', () => {
	it('runs a command to completion, captures output, and notifies', async () => {
		const cwd = makeTempDir();
		try {
			const notifications: BgTaskSnapshot[] = [];
			const reg = new TaskRegistry({
				callbacks: { onNotify: (t) => notifications.push(t) },
			});

			const started = await reg.startTask(cwd, 'sess1', 'echo hello; echo err >&2', {
				name: 'echo test',
			});
			assert.equal(started.status, 'running');
			assert.equal(started.id.length, 8);

			await waitFor(() => notifications.length === 1);
			const done = notifications[0]!;
			assert.equal(done.status, 'completed');
			assert.equal(done.exitCode, 0);

			const { logs } = reg.readLogs(done.id);
			assert.match(logs.text, /hello/);
			assert.match(logs.text, /err/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('marks non-zero exit as failed with exit code', async () => {
		const cwd = makeTempDir();
		try {
			const notifications: BgTaskSnapshot[] = [];
			const reg = new TaskRegistry({
				callbacks: { onNotify: (t) => notifications.push(t) },
			});

			await reg.startTask(cwd, 'sess1', 'echo nope && exit 7', { name: 'fail test' });
			await waitFor(() => notifications.length === 1);

			assert.equal(notifications[0]!.status, 'failed');
			assert.equal(notifications[0]!.exitCode, 7);
			assert.match(notifications[0]!.error ?? '', /7/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('enforces timeoutSeconds and kills process group', async () => {
		const cwd = makeTempDir();
		try {
			const notifications: BgTaskSnapshot[] = [];
			const reg = new TaskRegistry({
				callbacks: { onNotify: (t) => notifications.push(t) },
				killGraceMs: 200,
				killVerifyMs: 500,
			});

			await reg.startTask(cwd, 'sess1', 'sleep 30', {
				name: 'timeout test',
				timeoutSeconds: 0.3,
			});
			await waitFor(() => notifications.length === 1, 4000);

			const done = notifications[0]!;
			assert.equal(done.status, 'failed');
			assert.equal(done.killKind, 'timeout');
			assert.match(done.error ?? '', /Timed out/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('enforces output byte cap and kills runaway output', async () => {
		const cwd = makeTempDir();
		try {
			const notifications: BgTaskSnapshot[] = [];
			const reg = new TaskRegistry({
				callbacks: { onNotify: (t) => notifications.push(t) },
				maxOutputBytes: 4096,
				killGraceMs: 200,
				killVerifyMs: 500,
			});

			await reg.startTask(cwd, 'sess1', 'yes "0123456789abcdef" | head -n 5000', {
				name: 'cap test',
			});
			await waitFor(() => notifications.length === 1, 4000);

			const done = notifications[0]!;
			assert.equal(done.status, 'failed');
			assert.equal(done.outputTruncated, true);
			assert.equal(done.killKind, 'output_cap');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('kills entire process group including backgrounded child', async () => {
		const cwd = makeTempDir();
		try {
			const reg = new TaskRegistry({ killGraceMs: 300, killVerifyMs: 500 });
			const pidFile = join(cwd, 'child.pid');
			const started = await reg.startTask(
				cwd,
				'sess1',
				`sleep 60 & echo $! > "${pidFile}"; wait`,
				{ name: 'tree kill' },
			);

			await waitFor(() => boundedRead(pidFile, 64, false).text.trim().length > 0, 3000);
			const childPid = Number(boundedRead(pidFile, 64, false).text.trim());
			assert.ok(Number.isInteger(childPid) && childPid > 0);
			assert.equal(isPidAlive(childPid), true);

			const stopped = await reg.stopTask(started.id, 'user');
			assert.equal(stopped.status, 'killed');
			assert.equal(isPidAlive(childPid), false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('survives /reload for surviveReload:true tasks and kills non-surviving tasks', async () => {
		const cwd = makeTempDir();
		try {
			const reg1 = new TaskRegistry({ killGraceMs: 200, killVerifyMs: 500 });
			const ephemeral = await reg1.startTask(cwd, 'sess-reload', 'sleep 30', {
				name: 'ephemeral',
				surviveReload: false,
			});
			const survivor = await reg1.startTask(
				cwd,
				'sess-reload',
				'sleep 0.4 && echo survived_ok',
				{
					name: 'survivor',
					surviveReload: true,
				},
			);

			// Reload shutdown: kills ephemeral, stashes survivor.
			await reg1.shutdown('reload', 'sess-reload', cwd, new Set());
			assert.equal(isPidAlive(ephemeral.pid!), false);
			assert.equal(isPidAlive(survivor.pid!), true);

			// New registry after reload adopts survivor and receives its completion notification.
			const reg2Notifications: BgTaskSnapshot[] = [];
			const reg2 = new TaskRegistry({
				callbacks: { onNotify: (t) => reg2Notifications.push(t) },
				killGraceMs: 200,
				killVerifyMs: 500,
			});
			const { adopted } = reg2.adoptReloadTasks('sess-reload', cwd);
			assert.equal(adopted, 1);

			await waitFor(() => reg2Notifications.length === 1, 4000);
			assert.equal(reg2Notifications[0]!.id, survivor.id);
			assert.equal(reg2Notifications[0]!.status, 'completed');
			assert.match(reg2.readLogs(survivor.id).logs.text, /survived_ok/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('buffers notification if surviveReload task completes mid-reload gap', async () => {
		const cwd = makeTempDir();
		try {
			const reg1 = new TaskRegistry({ killGraceMs: 200, killVerifyMs: 500 });
			const survivor = await reg1.startTask(cwd, 'sess-gap', 'sleep 0.15 && echo gap_done', {
				name: 'gap survivor',
				surviveReload: true,
			});

			await reg1.shutdown('reload', 'sess-gap', cwd, new Set());
			// Wait until task finishes while detached in hub.
			await new Promise((r) => setTimeout(r, 400));

			const reg2Notifications: BgTaskSnapshot[] = [];
			const reg2 = new TaskRegistry({
				callbacks: { onNotify: (t) => reg2Notifications.push(t) },
			});
			const { adopted } = reg2.adoptReloadTasks('sess-gap', cwd);
			assert.equal(adopted, 1);
			assert.equal(reg2Notifications.length, 1);
			assert.equal(reg2Notifications[0]!.id, survivor.id);
			assert.equal(reg2Notifications[0]!.status, 'completed');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('kills surviveReload tasks on real non-reload shutdown', async () => {
		const cwd = makeTempDir();
		try {
			const reg = new TaskRegistry({ killGraceMs: 200, killVerifyMs: 500 });
			const survivor = await reg.startTask(cwd, 'sess-exit', 'sleep 30', {
				name: 'survivor exit',
				surviveReload: true,
			});
			assert.equal(isPidAlive(survivor.pid!), true);

			await reg.shutdown('exit', 'sess-exit', cwd, new Set());
			assert.equal(isPidAlive(survivor.pid!), false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('points to the Started id / bg_status for unknown ids', () => {
		const reg = new TaskRegistry();
		assert.throws(
			() => reg.resolveTask('91ea3111-1234-4567-89ab-0123456789ab'),
			/Unknown background task ID.*bg_status/,
		);
	});
});

describe('boundedRead & prompt footprint', () => {
	it('reads tail and head slices without loading entire file', () => {
		const cwd = makeTempDir();
		try {
			const file = join(cwd, 'sample.log');
			const lines = Array.from({ length: 200 }, (_, i) => `line-${String(i).padStart(3, '0')}\n`).join('');
			writeFileSync(file, lines);

			const tail = boundedRead(file, 64, true);
			assert.equal(tail.truncated, true);
			assert.match(tail.text, /line-199/);
			assert.doesNotMatch(tail.text, /line-000/);

			const head = boundedRead(file, 64, false);
			assert.equal(head.truncated, true);
			assert.match(head.text, /line-000/);
			assert.doesNotMatch(head.text, /line-199/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('formats compact launch receipts and XML notifications', async () => {
		const { formatLaunchReceipt, formatNotificationXml } = await import('../src/format.ts');
		const sample: BgTaskSnapshot = {
			id: 'a1b2c3d4',
			name: 'build project',
			command: 'npm run build',
			cwd: '/tmp',
			status: 'completed',
			exitCode: 0,
			startTime: 1000,
			endTime: 6000,
			outputPath: '.pi/tasks/s-1/a1b2c3d4.log',
			outputAbsPath: '/tmp/.pi/tasks/s-1/a1b2c3d4.log',
			outputBytes: 1024,
			outputTruncated: false,
			surviveReload: true,
			notify: 'wake',
		};
		const receipt = formatLaunchReceipt(sample);
		assert.ok(receipt.length < 160, `Expected compact receipt, got ${receipt.length} chars`);
		assert.match(receipt, /surviveReload=true/);

		const xml = formatNotificationXml(sample);
		assert.ok(xml.length < 320, `Expected compact XML, got ${xml.length} chars`);
		assert.match(xml, /<background-task-notification>/);
		assert.match(xml, /<status>completed<\/status>/);
	});
});

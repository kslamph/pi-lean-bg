import { realpathSync } from 'node:fs';
import type { BgTaskRecord } from './types.ts';

const HUB_SYMBOL = Symbol.for('pi-bgtask.reload-hub.v1');
const DEFAULT_HANDOFF_TIMEOUT_MS = 30_000;

interface StashedEntry {
	tasks: BgTaskRecord[];
	seenIds: Set<string>;
	orphanTimer: NodeJS.Timeout;
}

type HubMap = Map<string, StashedEntry>;

function getHub(): HubMap {
	const g = globalThis as Record<symbol, unknown>;
	let hub = g[HUB_SYMBOL] as HubMap | undefined;
	if (!hub) {
		hub = new Map<string, StashedEntry>();
		g[HUB_SYMBOL] = hub;
	}
	return hub;
}

export function makeReloadKey(sessionId: string, cwd: string): string {
	let realCwd = cwd;
	try {
		realCwd = realpathSync(cwd);
	} catch {
		// Fall back to raw cwd if path cannot be resolved.
	}
	return `${sessionId}\0${realCwd}`;
}

export function stashReloadTasks(
	key: string,
	tasks: BgTaskRecord[],
	seenIds: Set<string>,
	onOrphanExpire: (tasks: BgTaskRecord[]) => void,
	timeoutMs = DEFAULT_HANDOFF_TIMEOUT_MS,
): void {
	if (tasks.length === 0) return;
	const hub = getHub();
	const existing = hub.get(key);
	if (existing) {
		clearTimeout(existing.orphanTimer);
		hub.delete(key);
	}

	for (const task of tasks) {
		task.onChange = undefined;
		task.onNotify = undefined;
	}

	const orphanTimer = setTimeout(() => {
		const current = hub.get(key);
		if (!current) return;
		hub.delete(key);
		onOrphanExpire(current.tasks);
	}, timeoutMs);
	orphanTimer.unref();

	hub.set(key, { tasks, seenIds: new Set(seenIds), orphanTimer });
}

export function claimReloadTasks(key: string): { tasks: BgTaskRecord[]; seenIds: Set<string> } | undefined {
	const hub = getHub();
	const entry = hub.get(key);
	if (!entry) return undefined;
	clearTimeout(entry.orphanTimer);
	hub.delete(key);
	return { tasks: entry.tasks, seenIds: entry.seenIds };
}

export function clearReloadStash(key: string): BgTaskRecord[] {
	const hub = getHub();
	const entry = hub.get(key);
	if (!entry) return [];
	clearTimeout(entry.orphanTimer);
	hub.delete(key);
	return entry.tasks;
}

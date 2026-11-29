import { Type, type Static } from 'typebox';
import { MAX_LOG_BYTES } from './types.ts';

export const BgRunParams = Type.Object(
	{
		name: Type.String({ description: '2-6 word label for the task dock.' }),
		command: Type.String({ description: 'Bash command run via /bin/bash -c.' }),
		timeoutSeconds: Type.Optional(
			Type.Number({ minimum: 1, description: 'Kill and mark failed after N seconds.' }),
		),
		surviveReload: Type.Optional(
			Type.Boolean({ description: 'Keep running across Pi /reload (default false).' }),
		),
		notify: Type.Optional(
			Type.Union([Type.Literal('wake'), Type.Literal('silent'), Type.Literal('none')], {
				description: 'Completion mode: wake (default), silent (notify only), or none.',
			}),
		),
	},
	{ additionalProperties: false },
);
export type BgRunParamsValue = Static<typeof BgRunParams>;

export const BgStatusParams = Type.Object(
	{
		taskId: Type.Optional(Type.String({ description: 'Task ID or prefix; omit to list all.' })),
	},
	{ additionalProperties: false },
);
export type BgStatusParamsValue = Static<typeof BgStatusParams>;

export const BgLogsParams = Type.Object(
	{
		taskId: Type.String({ description: 'Task ID or prefix.' }),
		tail: Type.Optional(Type.Boolean({ description: 'Read tail (default true) or head (false).' })),
		maxBytes: Type.Optional(
			Type.Number({
				minimum: 1,
				maximum: MAX_LOG_BYTES,
				description: 'Max bytes (default 16 KiB, max 50 KiB).',
			}),
		),
	},
	{ additionalProperties: false },
);
export type BgLogsParamsValue = Static<typeof BgLogsParams>;

export const BgKillParams = Type.Object(
	{
		taskId: Type.String({ description: 'Task ID or prefix to stop.' }),
	},
	{ additionalProperties: false },
);
export type BgKillParamsValue = Static<typeof BgKillParams>;

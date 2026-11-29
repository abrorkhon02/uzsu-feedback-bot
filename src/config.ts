import { readFileSync } from 'node:fs';
import { z } from 'zod';

// Environment and routing configuration, both validated at boot. A failed
// validation stops the process before the bot connects to Telegram.

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export const envSchema = z.object({
  BOT_TOKEN: z
    .string()
    .regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, 'BOT_TOKEN must look like a Telegram bot token'),
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgresql:// URL'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

export type Env = z.infer<typeof envSchema>;

const userIdListSchema = z
  .array(z.number().int().positive('a Telegram user id is a positive number'))
  .min(1, 'must list at least one Telegram user id')
  .max(50)
  .refine((ids) => new Set(ids).size === ids.length, 'must not list an id twice');

const departmentSchema = z
  .object({
    key: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/, 'department key must be UPPER_SNAKE_CASE'),
    label: z.string().trim().min(1).max(64),
    regions: z.array(z.string().trim().min(1).max(48)).min(1).max(20).optional(),
  })
  .strict();

/** A forum topic of a group: where a route's cards are posted. */
const groupTopicSchema = z
  .object({
    chatId: z.number().int().refine((n) => n < 0, 'chatId must be a group chat id (negative number)'),
    // The forum topic. Required: reviewers act only from it.
    topicId: z.number().int().positive(),
  })
  .strict();

/**
 * Routing:
 * - IDEA and FEEDBACK cases of every department go to one forum topic of
 *   the team group (`team`), where `managers` may act on them.
 * - PERSON and COMPLIANCE cases go to one forum topic of the confidential
 *   group (`sensitive`), where `sensitiveReviewers` may act on them; without
 *   `sensitive`, or while the group fails its membership check, they go by
 *   private message to each of `sensitiveReviewers`. With "UzSU Global
 *   only" they go by private message to each of `globalReviewers`.
 *   Nothing about them reaches the team chat.
 * An id may appear in both reviewer lists: one person can hold both roles.
 */
export const routingSchema = z
  .object({
    team: groupTopicSchema,
    // The confidential group's topic. Optional: without it confidential cases go by private message.
    sensitive: groupTopicSchema.optional(),
    departments: z.array(departmentSchema).min(1).max(20),
    managers: userIdListSchema,
    sensitiveReviewers: userIdListSchema,
    globalReviewers: userIdListSchema,
    privacyContact: z.string().trim().min(3).max(200),
    // Groups the bot stays in without acting there, for example the previous
    // team chat while another one is tried. Updates from them are ignored.
    standbyChats: z
      .array(z.number().int().refine((n) => n < 0, 'standbyChats holds group chat ids (negative numbers)'))
      .max(10)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.sensitive) {
      if (value.sensitive.chatId === value.team.chatId) {
        ctx.addIssue({ code: 'custom', path: ['sensitive', 'chatId'], message: 'must not be the team chat' });
      }
      if (value.standbyChats?.includes(value.sensitive.chatId)) {
        ctx.addIssue({ code: 'custom', path: ['sensitive', 'chatId'], message: 'must not be listed in standbyChats' });
      }
    }
    const keys = new Set<string>();
    value.departments.forEach((dept, index) => {
      if (keys.has(dept.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['departments', index, 'key'],
          message: `duplicate department key ${dept.key}`,
        });
      }
      keys.add(dept.key);
      if (dept.regions && new Set(dept.regions).size !== dept.regions.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['departments', index, 'regions'],
          message: 'duplicate region',
        });
      }
    });
  });

export type RoutingConfig = z.infer<typeof routingSchema>;
export type Department = RoutingConfig['departments'][number];

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Lists each invalid path and message, without echoing any value. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) throw new ConfigError(`invalid environment: ${describeIssues(result.error)}`);
  return result.data;
}

export function parseRouting(raw: unknown): RoutingConfig {
  const result = routingSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`invalid routing config: ${describeIssues(result.error)}`);
  }
  return result.data;
}

export function loadRouting(path: string): RoutingConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ConfigError('routing config is missing or is not valid JSON');
  }
  return parseRouting(raw);
}

// Route keys stored on a case.
export const TEAM_ROUTE = 'team';
export const SENSITIVE_ROUTE = 'sensitive';
export const GLOBAL_ROUTE = 'global';
export type RouteKey = typeof TEAM_ROUTE | typeof SENSITIVE_ROUTE | typeof GLOBAL_ROUTE;

export function findDepartment(routing: RoutingConfig, key: string): Department | undefined {
  return routing.departments.find((d) => d.key === key);
}

/** Users who may act on cases of a route; empty for an unknown route. */
export function allowedActors(routing: RoutingConfig, routeKey: string): readonly number[] {
  if (routeKey === TEAM_ROUTE) return routing.managers;
  if (routeKey === SENSITIVE_ROUTE) return routing.sensitiveReviewers;
  if (routeKey === GLOBAL_ROUTE) return routing.globalReviewers;
  return [];
}

/** A group topic the bot works in, with the route whose cards it holds and who may act there. */
export interface WorkGroup {
  routeKey: typeof TEAM_ROUTE | typeof SENSITIVE_ROUTE;
  chatId: number;
  topicId: number;
  /** Users who may act in the topic: `managers`, or `sensitiveReviewers`. */
  actors: readonly number[];
}

/** The groups the bot works in: the team chat, and the confidential group when configured. */
export function workGroups(routing: RoutingConfig): WorkGroup[] {
  const groups: WorkGroup[] = [{ routeKey: TEAM_ROUTE, ...routing.team, actors: routing.managers }];
  if (routing.sensitive) groups.push({ routeKey: SENSITIVE_ROUTE, ...routing.sensitive, actors: routing.sensitiveReviewers });
  return groups;
}

/** The work group with this chat id, or undefined for any other chat. */
export function workGroupOf(routing: RoutingConfig, chatId: number | undefined): WorkGroup | undefined {
  return workGroups(routing).find((g) => g.chatId === chatId);
}

/** The work group whose topic holds a route's cards; undefined for a route delivered by private message. */
export function workGroupFor(routing: RoutingConfig, routeKey: string): WorkGroup | undefined {
  return workGroups(routing).find((g) => g.routeKey === routeKey);
}

/** Reviewers who receive a DM card for a route; empty for the team route. */
export function dmRecipients(routing: RoutingConfig, routeKey: string): readonly number[] {
  if (routeKey === SENSITIVE_ROUTE) return routing.sensitiveReviewers;
  if (routeKey === GLOBAL_ROUTE) return routing.globalReviewers;
  return [];
}

/**
 * Users whose private chat with the bot has its own switches (/takeanap,
 * /wakeup, /shutup, /speak, /vibecheck): managers, sensitive reviewers and
 * global reviewers. A private chat id is the user's id.
 */
export function isSwitchUser(routing: RoutingConfig, userId: number): boolean {
  return (
    routing.managers.includes(userId) ||
    routing.sensitiveReviewers.includes(userId) ||
    routing.globalReviewers.includes(userId)
  );
}

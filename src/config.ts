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

const chatIdSchema = z
  .number()
  .int()
  .refine((n) => n < 0, 'chatId must be a group chat id (negative number)');

const routeSchema = z
  .object({
    chatId: chatIdSchema,
    topicId: z.number().int().positive().optional(),
  })
  .strict();

const departmentSchema = routeSchema
  .extend({
    key: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/, 'department key must be UPPER_SNAKE_CASE'),
    label: z.string().trim().min(1).max(64),
    regions: z.array(z.string().trim().min(1).max(48)).min(1).max(20).optional(),
  })
  .strict();

export const routingSchema = z
  .object({
    departments: z.array(departmentSchema).min(1).max(20),
    sensitive: routeSchema,
    global: routeSchema,
    privacyContact: z.string().trim().min(3).max(200),
  })
  .strict()
  .superRefine((value, ctx) => {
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
    // PERSON and COMPLIANCE cases must never land in a department group, and
    // "Send to UzSU Global instead" exists for cases about the sensitive
    // group itself, so the two must be separate chats.
    const departmentChats = new Set(value.departments.map((d) => d.chatId));
    if (departmentChats.has(value.sensitive.chatId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['sensitive', 'chatId'],
        message: 'the sensitive chat must not be a department chat',
      });
    }
    if (departmentChats.has(value.global.chatId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['global', 'chatId'],
        message: 'the global chat must not be a department chat',
      });
    }
    if (value.sensitive.chatId === value.global.chatId) {
      ctx.addIssue({
        code: 'custom',
        path: ['global', 'chatId'],
        message: 'the global chat must differ from the sensitive chat',
      });
    }
  });

export type RoutingConfig = z.infer<typeof routingSchema>;
export type Department = RoutingConfig['departments'][number];

export interface Route {
  chatId: number;
  topicId?: number | undefined;
}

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

// Route keys stored on a case: "dept:<KEY>", "sensitive" or "global".
export const SENSITIVE_ROUTE = 'sensitive';
export const GLOBAL_ROUTE = 'global';

export function departmentRouteKey(key: string): string {
  return `dept:${key}`;
}

export function findDepartment(routing: RoutingConfig, key: string): Department | undefined {
  return routing.departments.find((d) => d.key === key);
}

/** Current chat and topic for a stored route key; undefined if unknown. */
export function resolveRoute(routing: RoutingConfig, routeKey: string): Route | undefined {
  if (routeKey === SENSITIVE_ROUTE) return routing.sensitive;
  if (routeKey === GLOBAL_ROUTE) return routing.global;
  if (routeKey.startsWith('dept:')) {
    const dept = findDepartment(routing, routeKey.slice('dept:'.length));
    return dept ? { chatId: dept.chatId, topicId: dept.topicId } : undefined;
  }
  return undefined;
}

/** Whether a chat is the chat that owns a route key. */
export function chatOwnsRoute(routing: RoutingConfig, routeKey: string, chatId: number): boolean {
  const route = resolveRoute(routing, routeKey);
  return route !== undefined && route.chatId === chatId;
}

/** Whether a chat is any configured reviewer chat. */
export function isReviewerChat(routing: RoutingConfig, chatId: number): boolean {
  return (
    routing.sensitive.chatId === chatId ||
    routing.global.chatId === chatId ||
    routing.departments.some((d) => d.chatId === chatId)
  );
}

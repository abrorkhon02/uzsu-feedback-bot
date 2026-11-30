import type { z } from 'zod';
import type { SENSITIVE_ROUTE, TEAM_ROUTE, envSchema, routingSchema } from './config';

export type Env = z.infer<typeof envSchema>;

export type RoutingConfig = z.infer<typeof routingSchema>;

export type Department = RoutingConfig['departments'][number];

export interface WorkGroup {
  routeKey: typeof TEAM_ROUTE | typeof SENSITIVE_ROUTE;
  chatId: number;
  topicId: number;
  /** Users who may act in the topic: `managers`, or `sensitiveReviewers`. */
  actors: readonly number[];
}

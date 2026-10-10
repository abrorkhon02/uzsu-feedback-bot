import type { z } from 'zod';
import type { envSchema, routingSchema } from './config';

export type Env = z.infer<typeof envSchema>;

export type RoutingConfig = z.infer<typeof routingSchema>;

export type Department = RoutingConfig['departments'][number];

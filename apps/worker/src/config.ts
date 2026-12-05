import { baseEnvSchema, loadEnv } from '@fena/core';
import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1).default(0);

export const workerEnvSchema = baseEnvSchema.extend({
  SMTP_HOST: z.string().default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().default(1025),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default('Fena Shop <orders@shop.local>'),
  APP_BASE_URL: z.url().default('http://localhost:5173'),
  EMAIL_FAILURE_RATE: rate,
  REFUND_FAILURE_RATE: rate,
  EXPIRY_SWEEP_CRON: z.string().default('* * * * *'),
});

export type WorkerConfig = z.infer<typeof workerEnvSchema>;
export const loadWorkerConfig = (env: NodeJS.ProcessEnv = process.env): WorkerConfig => loadEnv(workerEnvSchema, env);

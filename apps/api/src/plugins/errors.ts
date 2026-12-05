import type { ProblemDetails } from '@fena/contracts';
import { isDomainError } from '@fena/core';
import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

const PROBLEM_TYPE_BASE = 'https://errors.fena.local/';

function problem(status: number, code: string, title: string, extra: Partial<ProblemDetails> = {}): ProblemDetails {
  return { type: `${PROBLEM_TYPE_BASE}${code.toLowerCase().replaceAll('_', '-')}`, title, status, code, ...extra };
}

/** Maps every error to RFC 9457 Problem Details. Never leaks stack traces or SQL to clients. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | Error, request, reply) => {
    let body: ProblemDetails;

    if (isDomainError(err)) {
      body = problem(err.status, err.code, err.message, err.details ? { detail: JSON.stringify(err.details) } : {});
    } else if (err instanceof ZodError) {
      body = problem(400, 'VALIDATION_FAILED', 'The request is invalid', {
        errors: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    } else if ('statusCode' in err && typeof err.statusCode === 'number' && err.statusCode < 500) {
      // Framework-level client errors: malformed JSON, body too large, rate limited, etc.
      const code = err.statusCode === 429 ? 'RATE_LIMITED' : (err.code ?? 'BAD_REQUEST');
      body = problem(err.statusCode, code, err.statusCode === 429 ? 'Too many requests, please slow down' : err.message);
    } else {
      request.log.error({ err }, 'unhandled error');
      body = problem(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again later.');
    }

    if (body.status < 500) request.log.info({ code: body.code, status: body.status }, 'request rejected');
    return reply.status(body.status).type('application/problem+json').send(body);
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).type('application/problem+json').send(problem(404, 'NOT_FOUND', 'Resource not found')),
  );
}

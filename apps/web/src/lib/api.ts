import type {
  CreatedOrderDto,
  CreateOrderRequest,
  Currency,
  OrderDto,
  OrderListDto,
  PaymentStatus,
  ProblemDetails,
  ProductDto,
  QuoteDto,
} from '@fena/contracts';
import { IDEMPOTENCY_HEADER, ORDER_TOKEN_HEADER } from '@fena/contracts';

const BASE = import.meta.env.VITE_API_URL ?? '';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors: { path: string; message: string }[];

  constructor(problem: ProblemDetails) {
    super(problem.title);
    this.status = problem.status;
    this.code = problem.code;
    this.fieldErrors = problem.errors ?? [];
  }
}

/** Credentials for order endpoints: the customer's capability token, or the admin key. */
export interface OrderAuth {
  token?: string | undefined;
  adminKey?: string | undefined;
}

function authHeaders(auth: OrderAuth): Record<string, string> {
  const h: Record<string, string> = {};
  if (auth.token) h[ORDER_TOKEN_HEADER] = auth.token;
  if (auth.adminKey) h.authorization = `Bearer ${auth.adminKey}`;
  return h;
}

async function request<T>(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  if (!res.ok) {
    let problem: ProblemDetails;
    try {
      problem = (await res.json()) as ProblemDetails;
    } catch {
      problem = { type: 'about:blank', title: `Request failed (${res.status})`, status: res.status, code: 'HTTP_ERROR' };
    }
    throw new ApiError(problem);
  }
  return (await res.json()) as T;
}

export const api = {
  products: (currency: Currency) => request<{ items: ProductDto[] }>(`/api/v1/products?currency=${currency}`),

  quote: (body: CreateOrderRequest) => request<QuoteDto>('/api/v1/orders/quote', { method: 'POST', body: JSON.stringify(body) }),

  createOrder: (body: CreateOrderRequest, idempotencyKey: string) =>
    request<CreatedOrderDto>('/api/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
    }),

  order: (id: string, auth: OrderAuth) => request<OrderDto>(`/api/v1/orders/${encodeURIComponent(id)}`, { headers: authHeaders(auth) }),

  pay: (id: string, outcome: 'success' | 'failure', auth: OrderAuth, idempotencyKey: string) =>
    request<OrderDto>(`/api/v1/orders/${encodeURIComponent(id)}/payments`, {
      method: 'POST',
      body: JSON.stringify({ outcome }),
      headers: { ...authHeaders(auth), [IDEMPOTENCY_HEADER]: idempotencyKey },
    }),

  refund: (id: string, auth: OrderAuth, idempotencyKey: string) =>
    request<OrderDto>(`/api/v1/orders/${encodeURIComponent(id)}/refund`, {
      method: 'POST',
      body: '{}',
      headers: { ...authHeaders(auth), [IDEMPOTENCY_HEADER]: idempotencyKey },
    }),

  listOrders: (adminKey: string, params: { cursor?: string | null; paymentStatus?: PaymentStatus | '' }) => {
    const q = new URLSearchParams({ limit: '20' });
    if (params.cursor) q.set('cursor', params.cursor);
    if (params.paymentStatus) q.set('paymentStatus', params.paymentStatus);
    return request<OrderListDto>(`/api/v1/orders?${q}`, { headers: authHeaders({ adminKey }) });
  },
};

export const newIdempotencyKey = () => crypto.randomUUID();

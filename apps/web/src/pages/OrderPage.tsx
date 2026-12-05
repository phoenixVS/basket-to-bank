import type { OrderDto } from '@fena/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { ErrorBox, money, OrderStatusText, PageTitle, PaymentBadge, shortRef, Spinner } from '../components/ui';
import { api, ApiError, newIdempotencyKey, type OrderAuth } from '../lib/api';
import { getAdminKey, saveOrder, tokenFor } from '../lib/storage';
import { Totals } from './CheckoutPage';

/** Token from the email link's URL fragment (never sent to servers), then remembered locally. */
function useOrderAuth(orderId: string): OrderAuth {
  return useMemo(() => {
    const hashToken = new URLSearchParams(window.location.hash.slice(1)).get('token');
    if (hashToken) {
      saveOrder({ id: orderId, token: hashToken, createdAt: new Date().toISOString() });
      history.replaceState(null, '', window.location.pathname); // keep it out of history/screenshots
    }
    return { token: hashToken ?? tokenFor(orderId), adminKey: getAdminKey() ?? undefined };
  }, [orderId]);
}

const LIVE_STATUSES = new Set(['pending', 'failed', 'refund_pending']);

function needsPolling(order: OrderDto | undefined) {
  if (!order) return false;
  return LIVE_STATUSES.has(order.paymentStatus) || order.notifications.some((n) => n.status === 'pending');
}

function Countdown({ order, fetchedAt }: { order: OrderDto; fetchedAt: number }) {
  // Use the server clock: offset between server time and the local clock at fetch time.
  const offset = new Date(order.serverTime).getTime() - fetchedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const remaining = Math.max(0, new Date(order.expiresAt).getTime() - (now + offset));
  const mm = Math.floor(remaining / 60000);
  const ss = Math.floor((remaining % 60000) / 1000);
  if (remaining === 0) return <p className="text-sm text-slate-600">Payment window closed. Finalising…</p>;
  return (
    <p className="text-sm text-amber-800" aria-live="off">
      Complete payment within{' '}
      <span className="font-semibold tabular-nums">
        {mm}:{ss.toString().padStart(2, '0')}
      </span>
    </p>
  );
}

const EVENT_LABELS: Record<string, string> = {
  'order.created': 'Order created',
  'payment.failed': 'Payment attempt failed',
  'payment.succeeded': 'Payment successful',
  'order.expired': 'Order expired (unpaid)',
  'refund.requested': 'Refund requested',
  'refund.completed': 'Refund completed',
  'refund.needs_attention': 'Refund needs manual attention',
};

export function OrderPage() {
  const { id = '' } = useParams();
  const auth = useOrderAuth(id);
  const queryClient = useQueryClient();
  const [confirmRefund, setConfirmRefund] = useState(false);

  const query = useQuery({
    queryKey: ['order', id],
    queryFn: () => api.order(id, auth),
    enabled: Boolean(auth.token || auth.adminKey),
    refetchInterval: (q) => (needsPolling(q.state.data) ? 2000 : false),
  });

  const onOrder = (order: OrderDto) => queryClient.setQueryData(['order', id], order);
  const payment = useMutation({
    mutationFn: (outcome: 'success' | 'failure') => api.pay(id, outcome, auth, newIdempotencyKey()),
    onSuccess: onOrder,
    onError: () => queryClient.invalidateQueries({ queryKey: ['order', id] }),
  });
  const refund = useMutation({
    mutationFn: () => api.refund(id, auth, newIdempotencyKey()),
    onSuccess: (order) => {
      setConfirmRefund(false);
      onOrder(order);
    },
  });

  if (!auth.token && !auth.adminKey) {
    return (
      <div className="card">
        <h1 className="text-lg font-semibold">Order not available</h1>
        <p className="mt-1 text-sm text-slate-600">Open this order using the link in your confirmation email.</p>
      </div>
    );
  }
  if (query.isPending) return <Spinner label="Loading order" />;
  if (query.error) {
    return query.error instanceof ApiError && query.error.status === 404 ? (
      <div className="card">
        <h1 className="text-lg font-semibold">Order not found</h1>
        <Link to="/orders" className="btn-secondary mt-4">
          My orders
        </Link>
      </div>
    ) : (
      <ErrorBox error={query.error} />
    );
  }

  const order = query.data;
  const m = (v: number) => money(v, order.currency);
  const busy = payment.isPending || refund.isPending;
  const canPay = order.availableActions.includes('pay');
  const canRefund = order.availableActions.includes('refund');

  return (
    <>
      <PageTitle action={<PaymentBadge status={order.paymentStatus} />}>Order {shortRef(order.id)}</PageTitle>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {(canPay || canRefund || order.paymentStatus === 'refund_pending') && (
            <section className="card space-y-3" aria-labelledby="actions-heading">
              <h2 id="actions-heading" className="font-semibold">
                {canPay ? 'Payment' : 'Actions'}
              </h2>
              {canPay && (
                <>
                  <Countdown order={order} fetchedAt={query.dataUpdatedAt} />
                  {order.paymentStatus === 'failed' && (
                    <p className="text-sm text-rose-700">Your last payment attempt was declined. You can try again.</p>
                  )}
                  <p className="text-xs text-slate-500">Payment is simulated: choose the outcome to test both paths.</p>
                  <div className="flex flex-wrap gap-2">
                    <button className="btn-primary" disabled={busy} onClick={() => payment.mutate('success')}>
                      Pay {m(order.totals.totalMinor)} (simulate success)
                    </button>
                    <button className="btn-secondary" disabled={busy} onClick={() => payment.mutate('failure')}>
                      Simulate failed payment
                    </button>
                  </div>
                </>
              )}
              {canRefund &&
                (confirmRefund ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm">Refund {m(order.totals.totalMinor)} in full?</span>
                    <button className="btn-danger" disabled={busy} onClick={() => refund.mutate()}>
                      Yes, refund
                    </button>
                    <button className="btn-secondary" disabled={busy} onClick={() => setConfirmRefund(false)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button className="btn-secondary" onClick={() => setConfirmRefund(true)}>
                    Request full refund
                  </button>
                ))}
              {order.paymentStatus === 'refund_pending' && (
                <p className="text-sm text-sky-800">Your refund is being processed. This page updates automatically.</p>
              )}
              <ErrorBox error={payment.error ?? refund.error} />
            </section>
          )}

          <section className="card" aria-labelledby="items-heading">
            <h2 id="items-heading" className="mb-3 font-semibold">
              Items
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500 uppercase">
                  <tr>
                    <th className="py-2 pr-2 font-medium">Product</th>
                    <th className="px-2 py-2 text-right font-medium">Unit (excl. VAT)</th>
                    <th className="px-2 py-2 text-right font-medium">Qty</th>
                    <th className="py-2 pl-2 text-right font-medium">Line</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {order.lines.map((l) => (
                    <tr key={l.productId}>
                      <td className="py-2 pr-2">
                        {l.productName}
                        {l.lineDiscountMinor > 0 && <span className="block text-xs text-emerald-700">−{m(l.lineDiscountMinor)} discount</span>}
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums">{m(l.unitPriceNetMinor)}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{l.quantity}</td>
                      <td className="py-2 pl-2 text-right tabular-nums">{m(l.lineNetMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 border-t border-slate-100 pt-4">
              <Totals quote={order} paidLabel={order.paidAt ? 'Total paid' : 'Total payable'} />
            </div>
          </section>
        </div>

        <aside className="space-y-6">
          <section className="card text-sm">
            <h2 className="mb-3 font-semibold">Details</h2>
            <dl className="space-y-2">
              <Row label="Order status"><OrderStatusText status={order.status} /></Row>
              <Row label="Customer">{order.customer.name}</Row>
              <Row label="Email"><span className="break-all">{order.customer.email}</span></Row>
              <Row label="Delivery">{order.deliveryCountry === 'GB' ? 'United Kingdom' : 'Ireland'}</Row>
              <Row label="Placed">{new Date(order.createdAt).toLocaleString()}</Row>
            </dl>
          </section>

          {order.notifications.length > 0 && (
            <section className="card text-sm">
              <h2 className="mb-3 font-semibold">Emails</h2>
              <ul className="space-y-2">
                {order.notifications.map((n) => (
                  <li key={n.type} className="flex justify-between gap-2">
                    <span>{n.type === 'order_confirmation' ? 'Order confirmation' : 'Refund confirmation'}</span>
                    <span className={n.status === 'sent' ? 'text-emerald-700' : n.status === 'failed' ? 'text-rose-700' : 'text-amber-700'}>
                      {n.status === 'pending' && n.attempts > 0 ? `retrying (${n.attempts})` : n.status}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="card text-sm">
            <h2 className="mb-3 font-semibold">Timeline</h2>
            <ol className="space-y-2 border-l border-slate-200 pl-4">
              {order.events.map((e, i) => (
                <li key={i}>
                  <p>{EVENT_LABELS[e.type] ?? e.type}</p>
                  <p className="text-xs text-slate-500">{new Date(e.at).toLocaleString()}</p>
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-slate-500">{label}</dt>
      <dd className="text-right">{children}</dd>
    </div>
  );
}

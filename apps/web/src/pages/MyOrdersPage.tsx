import { useQueries } from '@tanstack/react-query';
import { Link } from 'react-router';
import { money, PageTitle, PaymentBadge, shortRef } from '../components/ui';
import { api } from '../lib/api';
import { useSavedOrders } from '../lib/storage';

/** Orders placed from this browser (customer accounts are out of scope). */
export function MyOrdersPage() {
  const saved = useSavedOrders();
  const orders = useQueries({
    queries: saved.map((s) => ({
      queryKey: ['order', s.id],
      queryFn: () => api.order(s.id, { token: s.token }),
    })),
  });

  return (
    <>
      <PageTitle>My orders</PageTitle>
      {saved.length === 0 ? (
        <div className="card text-center text-slate-600">
          <p>You haven't placed any orders from this device yet.</p>
          <Link to="/" className="btn-primary mt-4">
            Start shopping
          </Link>
        </div>
      ) : (
        <ul className="space-y-3">
          {saved.map((s, i) => {
            const q = orders[i];
            const order = q?.data;
            return (
              <li key={s.id}>
                <Link to={`/orders/${s.id}`} className="card flex flex-wrap items-center justify-between gap-3 hover:border-indigo-300">
                  <div>
                    <p className="font-medium">Order {shortRef(s.id)}</p>
                    <p className="text-xs text-slate-500">{new Date(s.createdAt).toLocaleString()}</p>
                  </div>
                  {order ? (
                    <div className="flex items-center gap-3">
                      <span className="tabular-nums">{money(order.totals.totalMinor, order.currency)}</span>
                      <PaymentBadge status={order.paymentStatus} />
                    </div>
                  ) : (
                    <span className="text-sm text-slate-500">{q?.isError ? 'Unavailable' : 'Loading…'}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

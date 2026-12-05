import { PAYMENT_STATUSES, type PaymentStatus } from '@fena/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { ErrorBox, money, OrderStatusText, PageTitle, PaymentBadge, shortRef, Spinner } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { setAdminKey, useAdminKey } from '../lib/storage';

/** Back-office order management. Protected by the admin API key (stand-in for staff SSO). */
export function AdminOrdersPage() {
  const adminKey = useAdminKey();
  const [filter, setFilter] = useState<PaymentStatus | ''>('');

  const list = useInfiniteQuery({
    queryKey: ['admin-orders', filter, adminKey],
    queryFn: ({ pageParam }) => api.listOrders(adminKey!, { cursor: pageParam, paymentStatus: filter }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: Boolean(adminKey),
    refetchInterval: 5000,
  });

  if (!adminKey || (list.error instanceof ApiError && list.error.status === 401)) {
    return <AdminLogin invalid={Boolean(adminKey)} />;
  }

  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageTitle
        action={
          <div className="flex items-center gap-2">
            <label className="sr-only" htmlFor="status-filter">
              Filter by payment status
            </label>
            <select id="status-filter" className="input w-auto" value={filter} onChange={(e) => setFilter(e.target.value as PaymentStatus | '')}>
              <option value="">All statuses</option>
              {PAYMENT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replace('_', ' ')}
                </option>
              ))}
            </select>
            <button className="btn-secondary" onClick={() => setAdminKey(null)}>
              Sign out
            </button>
          </div>
        }
      >
        All orders
      </PageTitle>

      {list.isPending && <Spinner label="Loading orders" />}
      <ErrorBox error={list.error} />

      {list.data && rows.length === 0 && <div className="card text-center text-slate-600">No orders yet.</div>}

      {rows.length > 0 && (
        <>
          {/* Table on larger screens, cards on mobile */}
          <div className="card hidden overflow-x-auto p-0 md:block">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-left text-xs text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Placed</th>
                  <th className="px-4 py-3 font-medium">Customer</th>
                  <th className="px-4 py-3 text-right font-medium">Total</th>
                  <th className="px-4 py-3 font-medium">Order status</th>
                  <th className="px-4 py-3 font-medium">Payment</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((o) => (
                  <tr key={o.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <Link className="font-medium text-indigo-700 hover:underline" to={`/orders/${o.id}`}>
                        {shortRef(o.id)}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{new Date(o.createdAt).toLocaleString()}</td>
                    <td className="px-4 py-3">{o.customerEmail}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(o.totalMinor, o.currency)}</td>
                    <td className="px-4 py-3"><OrderStatusText status={o.status} /></td>
                    <td className="px-4 py-3"><PaymentBadge status={o.paymentStatus} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="space-y-3 md:hidden">
            {rows.map((o) => (
              <li key={o.id}>
                <Link to={`/orders/${o.id}`} className="card block space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{shortRef(o.id)}</span>
                    <PaymentBadge status={o.paymentStatus} />
                  </div>
                  <p className="text-sm break-all text-slate-600">{o.customerEmail}</p>
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-500">{new Date(o.createdAt).toLocaleString()}</span>
                    <span className="tabular-nums">{money(o.totalMinor, o.currency)}</span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
          {list.hasNextPage && (
            <div className="mt-4 text-center">
              <button className="btn-secondary" disabled={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>
                {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function AdminLogin({ invalid }: { invalid: boolean }) {
  const [value, setValue] = useState('');
  return (
    <div className="mx-auto max-w-md">
      <PageTitle>Back office</PageTitle>
      <form
        className="card space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) setAdminKey(value.trim());
        }}
      >
        <div>
          <label htmlFor="admin-key" className="label">
            Admin API key
          </label>
          <input id="admin-key" type="password" autoComplete="off" className="input" value={value} onChange={(e) => setValue(e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">Local stand-in for staff sign-in. See ADMIN_API_KEY in your .env.</p>
        </div>
        {invalid && (
          <p role="alert" className="text-sm text-rose-700">
            That key was not accepted.
          </p>
        )}
        <button className="btn-primary w-full" type="submit">
          Continue
        </button>
      </form>
    </div>
  );
}

import { NavLink, Outlet } from 'react-router';
import { useCart } from '../lib/storage';

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `rounded-md px-3 py-2 text-sm font-medium ${isActive ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:text-slate-900'}`;

export function Layout() {
  const cart = useCart();
  const count = Object.values(cart).reduce((a, b) => a + b, 0);
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/90 backdrop-blur">
        <nav className="mx-auto flex max-w-6xl flex-wrap items-center gap-1 px-4 py-2" aria-label="Main">
          <NavLink to="/" className="mr-auto text-lg font-semibold text-indigo-700">
            Fena Shop
          </NavLink>
          <NavLink to="/" end className={linkClass}>
            Shop
          </NavLink>
          <NavLink to="/checkout" className={linkClass}>
            Cart{count > 0 && <span className="ml-1 rounded-full bg-indigo-600 px-1.5 text-xs text-white">{count}</span>}
          </NavLink>
          <NavLink to="/orders" end className={linkClass}>
            My orders
          </NavLink>
          <NavLink to="/admin/orders" className={linkClass}>
            Back office
          </NavLink>
        </nav>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6 sm:py-10">
        <Outlet />
      </main>
    </div>
  );
}

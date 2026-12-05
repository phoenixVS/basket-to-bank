import { Link } from 'react-router';

export function NotFoundPage() {
  return (
    <div className="card text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <Link to="/" className="btn-secondary mt-4">
        Back to the shop
      </Link>
    </div>
  );
}

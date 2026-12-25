import { OrdersPanel } from "@/app/orders/orders-panel";
import { PageHeader } from "@/components/ui";
import { ordersSnapshot } from "@/lib/orders/snapshot";

export const metadata = { title: "Orders · Litwalls Studio" };

// Reads the disk and the live queue every time.
export const dynamic = "force-dynamic";

/**
 * Customer orders, printed in jobs.
 *
 * Studio does not watch Shopify. "Check new orders" looks once; the orders
 * chosen for a job are then prepared together, put on 12 × 18 and 13 × 19
 * sheets together, and downloaded as a PDF per paper size for the print
 * provider.
 */
export default async function OrdersPage() {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-8">
      <PageHeader
        title="Orders"
        meta="Group orders into a job, make its sheets, and download them for your print provider."
      />
      <div className="mt-6">
        <OrdersPanel initial={await ordersSnapshot()} />
      </div>
    </main>
  );
}

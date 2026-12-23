import { OrdersPanel } from "@/app/orders/orders-panel";
import { PageHeader } from "@/components/ui";
import { ordersSnapshot } from "@/lib/orders/snapshot";

export const metadata = { title: "Orders · Litwalls Studio" };

// Reads the disk and the live queue every time.
export const dynamic = "force-dynamic";

/**
 * Customer orders that came with their own photos.
 *
 * Studio does not watch Shopify. Pressing "Check new orders" looks once;
 * "Start preparing" then prepares what was found at the size the customer bought
 * and files it to Drive, order by order. Retro and mini prints wait here until "Make sheets"
 * puts them on 11.5 × 17.5 sheets, several orders to a sheet.
 */
export default async function OrdersPage() {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-8">
      <PageHeader
        title="Orders"
        meta="Customer photos, prepared at the size each customer bought and filed to Google Drive."
      />
      <div className="mt-6">
        <OrdersPanel initial={await ordersSnapshot()} />
      </div>
    </main>
  );
}

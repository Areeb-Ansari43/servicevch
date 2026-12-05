import { createFileRoute } from "@tanstack/react-router";
import { FleetShell } from "@/routes/index";

export const Route = createFileRoute("/card-payments")({
  head: () => ({
    meta: [
      { title: "Card Payments — Virtual Car Hire Fleet Tracker" },
      { name: "description", content: "Take payments on the Teya card machine from the CRM." },
    ],
  }),
  component: () => <FleetShell view="card-payments" />,
});

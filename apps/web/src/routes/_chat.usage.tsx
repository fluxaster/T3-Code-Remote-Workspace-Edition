import { createFileRoute } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: (search): { metric?: "limits" } =>
    search.metric === "limits" ? { metric: "limits" } : {},
  component: UsageRoute,
});

function UsageRoute() {
  const { metric } = Route.useSearch();
  return <UsagePage initialMetric={metric} />;
}

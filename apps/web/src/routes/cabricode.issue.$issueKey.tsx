import { createFileRoute, redirect } from "@tanstack/react-router";

// The address of an issue in notifications. The cloud redirects the same one where a proxy sends it there.
export const Route = createFileRoute("/cabricode/issue/$issueKey")({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/issues",
      search: { who: "all", status: "all", host: "cabricode", q: params.issueKey },
      replace: true,
    });
  },
});

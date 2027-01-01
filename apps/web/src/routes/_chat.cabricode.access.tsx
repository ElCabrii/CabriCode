import { createFileRoute, redirect } from "@tanstack/react-router";

import { MACHINE_ACCESS_SECTION_ID } from "../components/settings/CabriCodeMachineAccess";

/** Where a notification about access to one's machine leads. */
export const Route = createFileRoute("/_chat/cabricode/access")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/access", hash: MACHINE_ACCESS_SECTION_ID, replace: true });
  },
});

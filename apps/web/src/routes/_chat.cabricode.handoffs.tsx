import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";

import { useCabriCodeAuth } from "../cloud/cabricodeAuth";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { Handoffs } from "../components/sidebar/CabriCodeHandoffInbox";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";

/** Where a notification or mail about a handoff leads. The sidebar shows the same list. */
function HandoffsPage() {
  return (
    <SidebarInset
      {...workspaceAreaProps("handoffs", 1)}
      role="main"
      className="h-dvh min-h-0 overflow-y-auto scrollbar-gutter-both"
    >
      <WorkspacePageHeader electron={isElectron} />
      <div className="mx-auto w-full max-w-2xl px-4 pb-8">
        {hasCloudPublicConfig() ? <SignedInHandoffs /> : null}
      </div>
    </SidebarInset>
  );
}

function SignedInHandoffs() {
  const { status, user, openSignIn } = useCabriCodeAuth();
  if (user !== null) {
    return (
      <Handoffs
        title={
          <h1 className="font-medium text-base">
            <T>Handoffs</T>
          </h1>
        }
      />
    );
  }
  if (status === "loading") return null;
  return (
    <div className="flex flex-col items-start gap-3 text-sm">
      <p>
        <T>Sign in to CabriCode Cloud to see handoffs.</T>
      </p>
      <Button size="sm" onClick={() => void openSignIn()}>
        <T>Sign in</T>
      </Button>
    </div>
  );
}

export const Route = createFileRoute("/_chat/cabricode/handoffs")({ component: HandoffsPage });

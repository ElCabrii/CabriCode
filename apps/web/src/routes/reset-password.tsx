import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { PasswordResetSurface } from "../components/auth/PasswordReset";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/reset-password")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: PasswordResetSurface,
});

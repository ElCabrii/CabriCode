import {
  CABRICODE_MFA_COMPLETE_PATH,
  CabriCodeMfaChallenge,
} from "@t3tools/contracts/cabricodeSignIn";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { type ComponentProps, type SubmitEvent, useState } from "react";

import { authClient, authProblem, recheckSession } from "../lib/auth";
import { requestPasswordReset } from "../lib/adminApi";
import { text } from "../lib/formFields";
import { passwordResetQuery, signInProvidersQuery } from "../lib/queries";
import { forgetSsoProblem, ssoProblem, startSso } from "../lib/sso";
import { CenteredPage } from "./CenteredPage";
import { ErrorNotice } from "./QueryState";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, Input } from "./ui/field";

const isChallenge = Schema.is(CabriCodeMfaChallenge);

/** Sends one form at a time, and keeps what the server refused it with. */
function useAttempt(initialProblem?: string) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState(initialProblem);
  const attempt = async (run: () => Promise<string | undefined>) => {
    setPending(true);
    forgetSsoProblem();
    setProblem(undefined);
    setProblem(await run());
    setPending(false);
  };
  return { pending, problem, attempt };
}

function Problem({ children }: { readonly children: string | undefined }) {
  return (
    children && (
      <Alert role="alert" tone="error">
        {children}
      </Alert>
    )
  );
}

/** The password was right; the account also wants a code. */
export function TwoFactorStep({
  challengeToken,
  onCancel,
}: {
  readonly challengeToken: string;
  readonly onCancel: () => void;
}) {
  const [withBackupCode, setWithBackupCode] = useState(false);
  const { pending, problem, attempt } = useAttempt();
  const verify = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = text(new FormData(event.currentTarget), "code");
    void attempt(async () => {
      const refused = await authProblem(
        authClient.$fetch(`${window.location.origin}${CABRICODE_MFA_COMPLETE_PATH}`, {
          method: "POST",
          body: { challengeToken, code },
        }),
      );
      if (refused === undefined) recheckSession();
      return refused;
    });
  };
  const input: ComponentProps<typeof Input> = withBackupCode
    ? { placeholder: "XXXX-XXXX", maxLength: 16, autoComplete: "off", autoCapitalize: "characters" }
    : {
        inputMode: "numeric",
        placeholder: "123456",
        maxLength: 7,
        pattern: String.raw`\s*\d{3}\s?\d{3}\s*`,
        title: "The six digits that your app shows",
        autoComplete: "one-time-code",
      };
  return (
    <CenteredPage>
      <title>Two-factor verification | CabriCode Admin</title>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl leading-tight font-semibold">Two-factor verification</h1>
        <p className="text-muted-foreground">
          {withBackupCode
            ? "Enter one of the backup codes you saved. Each works once."
            : "Enter the code that your authenticator app shows for CabriCode."}
        </p>
      </div>
      <Problem>{problem}</Problem>
      <form onSubmit={verify} className="flex flex-col gap-4">
        <Field label={withBackupCode ? "Backup code" : "Authentication code"}>
          <Input
            key={String(withBackupCode)}
            name="code"
            className="font-mono"
            required
            autoFocus
            spellCheck={false}
            {...input}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? "Verifying…" : "Verify"}
          </Button>
          <Button variant="ghost" onClick={() => setWithBackupCode(!withBackupCode)}>
            {withBackupCode ? "Use the app instead" : "Use a backup code"}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Start over
          </Button>
        </div>
      </form>
    </CenteredPage>
  );
}

/** Asks for the mail with the link, or says who can help on a server that sends none. */
export function ForgotPassword({ onBack }: { readonly onBack: () => void }) {
  // When this answer fails, sending the form says what is wrong.
  const { data: sendsEmail = true } = useQuery(passwordResetQuery);
  const request = useMutation({ mutationFn: requestPasswordReset });
  const back = (
    <Button variant="ghost" onClick={onBack}>
      Back to sign in
    </Button>
  );
  return (
    <CenteredPage>
      <title>Forgot password | CabriCode Admin</title>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl leading-tight font-semibold">
          {request.isSuccess ? "Check your email" : "Forgot your password?"}
        </h1>
        <p className="text-muted-foreground">
          {request.isSuccess
            ? "If that address has an account with a password, a link to choose a new one is on its way. It works for 30 minutes."
            : sendsEmail
              ? "Enter your email and we send you a link to choose a new one."
              : "This server cannot send email. Ask a superadmin to set a new password for you. If you are the only superadmin, whoever runs the server can print a reset link with the reset-link command."}
        </p>
      </div>
      {request.isError && <ErrorNotice error={request.error} />}
      {request.isSuccess || !sendsEmail ? (
        <div>{back}</div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            request.mutate(text(new FormData(event.currentTarget), "email"));
          }}
        >
          <Field label="Email">
            <Input name="email" type="email" autoComplete="username" required autoFocus />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={request.isPending}>
              {request.isPending ? "Sending…" : "Send link"}
            </Button>
            {back}
          </div>
        </form>
      )}
    </CenteredPage>
  );
}

export function SignIn() {
  // The password works without this answer, so there is nothing to report when it fails.
  const { data: sso } = useQuery(signInProvidersQuery);
  const [challengeToken, setChallengeToken] = useState<string>();
  const [forgotten, setForgotten] = useState(false);
  const { pending, problem, attempt } = useAttempt(ssoProblem());
  const signIn = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void attempt(() =>
      authProblem(
        authClient.signIn
          .email({
            email: String(fields.get("email")),
            password: String(fields.get("password")),
          })
          .then((answer) => {
            // Better Auth's types know of no such answer.
            const data: unknown = answer.data;
            if (isChallenge(data)) setChallengeToken(data.challengeToken);
            return answer;
          }),
      ),
    );
  };
  const continueWith = (provider: Parameters<typeof startSso>[1]) =>
    void attempt(() =>
      startSso(sso?.authOrigin ?? window.location.origin, provider).then(
        () => undefined,
        () => "This browser cannot use single sign-on here. Open the dashboard over HTTPS.",
      ),
    );
  if (challengeToken !== undefined) {
    return (
      <TwoFactorStep
        challengeToken={challengeToken}
        onCancel={() => setChallengeToken(undefined)}
      />
    );
  }
  if (forgotten) return <ForgotPassword onBack={() => setForgotten(false)} />;
  const providers = sso?.providers ?? [];
  return (
    <CenteredPage>
      <title>Sign in | CabriCode Admin</title>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl leading-tight font-semibold">Sign in</h1>
        <p className="text-muted-foreground">
          Use your CabriCode account. You need to be a superadmin, or an owner or admin of an
          organization.
        </p>
      </div>
      <Problem>{problem}</Problem>
      {providers.length > 0 && (
        <>
          <div className="flex flex-col gap-2">
            {providers.map((provider) => (
              <Button
                key={provider.providerId}
                className="w-full"
                disabled={pending}
                onClick={() => continueWith(provider)}
              >
                <span className="truncate">Continue with {provider.displayName}</span>
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span aria-hidden className="h-px flex-1 bg-border" />
            or sign in with password
            <span aria-hidden className="h-px flex-1 bg-border" />
          </div>
        </>
      )}
      <form onSubmit={signIn} className="flex flex-col gap-4">
        <Field label="Email">
          <Input name="email" type="email" autoComplete="username" required />
        </Field>
        <Field label="Password">
          <Input name="password" type="password" autoComplete="current-password" required />
        </Field>
        {providers.length > 0 && (
          <p className="text-xs text-muted-foreground">
            If your organization requires single sign-on, only superadmins can use a password here,
            to get back in when a provider is down.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? "Signing in…" : "Sign in"}
          </Button>
          <Button variant="ghost" onClick={() => setForgotten(true)}>
            Forgot password?
          </Button>
        </div>
      </form>
    </CenteredPage>
  );
}

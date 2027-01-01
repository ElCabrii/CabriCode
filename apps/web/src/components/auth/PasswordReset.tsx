import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import {
  completePasswordReset,
  readPasswordResetAvailability,
  requestPasswordReset,
} from "../../cloud/cabricodeCloudApi";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthField, AuthForm, NEW_PASSWORD_LIMITS, useAuthSubmit } from "./CloudAuthForm";

/** Asks for the mail with the link, or says who can help on a server that sends none. */
export function RequestPasswordReset({
  initialEmail = "",
  onBack,
}: {
  readonly initialEmail?: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const submit = useAuthSubmit();
  const [email, setEmail] = useState(initialEmail);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [sendsMail, setSendsMail] = useState<boolean | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the cloud once whether it can send mail
  useEffect(() => {
    // The form says what went wrong when it is sent, so a read that fails shows it as well.
    readPasswordResetAvailability().then(setSendsMail, () => setSendsMail(true));
  }, []);

  const back = (
    <Button variant="outline" disabled={submit.pending} onClick={onBack}>
      <T>Back to sign in</T>
    </Button>
  );
  if (sendsMail === false || sentTo !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={sentTo === null ? gt`Forgot your password?` : gt`Check your email`}
          description={
            sentTo === null ? (
              <T>
                This server cannot send email. Ask one of its administrators to set a new password
                for you.
              </T>
            ) : (
              <T>
                If <Var>{sentTo}</Var> has an account with a password, a link to choose a new one is
                on its way. It works for 30 minutes. If your organization uses single sign-on, sign
                in with that instead.
              </T>
            )
          }
        />
        <div className="mt-6">{back}</div>
      </StandalonePage>
    );
  }
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Forgot your password?`}
        description={gt`Enter your email and we send you a link to choose a new one.`}
      />
      <AuthForm
        submit={submit}
        submitLabel={submit.pending ? gt`Sending…` : gt`Send link`}
        onSubmit={async () => {
          const address = email.trim();
          await requestPasswordReset(address);
          setSentTo(address);
        }}
        secondaryAction={back}
      >
        <AuthField
          label={gt`Email`}
          type="email"
          autoComplete="username"
          autoFocus
          value={email}
          onChange={(event) => setEmail(event.currentTarget.value)}
        />
      </AuthForm>
    </StandalonePage>
  );
}

const openSignInPage = () => window.location.assign("/sign-in");

/** What the link in the mail opens. Without its token, this asks for a mail. */
export function PasswordResetSurface() {
  const gt = useGT();
  const submit = useAuthSubmit();
  const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("token"));
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the one-time token out of the address bar and the history
  useEffect(() => {
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  if (token === null) return <RequestPasswordReset onBack={openSignInPage} />;
  if (done) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Password changed`}
          description={gt`You were signed out everywhere and your API keys were revoked. Sign in with your new password, here or in your app.`}
        />
        <div className="mt-6">
          <Button onClick={openSignInPage}>
            <T>Sign in</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Choose a new password`}
        description={gt`This signs you out everywhere and revokes your API keys.`}
      />
      <AuthForm
        submit={submit}
        submitLabel={submit.pending ? gt`Changing password…` : gt`Change password`}
        onSubmit={async () => {
          await completePasswordReset({ token, newPassword: password });
          setDone(true);
        }}
      >
        <AuthField
          label={gt`New password (at least 8 characters)`}
          type="password"
          autoComplete="new-password"
          autoFocus
          {...NEW_PASSWORD_LIMITS}
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
        />
      </AuthForm>
    </StandalonePage>
  );
}

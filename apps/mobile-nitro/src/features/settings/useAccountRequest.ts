import { errorDisplayMessage, errorI18nMessage } from "@t3tools/client-runtime/errors";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { m as mNow } from "../../i18n/messages.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Runs one request at a time and says in an alert why it failed. */
export function useAccountRequest() {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const run = async (failureTitle: string, request: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    try {
      await request();
    } catch (error) {
      void showAlert(
        failureTitle,
        (errorI18nMessage(error) === undefined ? null : errorDisplayMessage(error)) ??
          sharedThreadErrorMessage(error, mNow),
        [{ title: mNow(msg("OK")), style: "cancel" }],
      );
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  return { pending, run };
}

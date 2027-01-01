import { makeCabriCodeAccountSource, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { launchIsSettled } from "../../lib/launchSettled";
import { appAtomRegistry } from "../../state/atom-registry";
import { storeOrgDefaults } from "../../state/cabricodeOrgDefaults";
import {
  activateCloudRelayAccount,
  changeCloudAddress,
  changeOrganization,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { reloadAppAsync } from "expo";
import { signOut } from "./cabricodeAuth";
import { clearStoredSession, cloudAddress } from "./cabricodeCloudAddress";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("./cabricodeAuth", () => ({ getJwt: vi.fn(async () => null), signOut: vi.fn() }));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("expo-secure-store", () => ({
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  deleteItemAsync: vi.fn(async () => undefined),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: vi.fn(),
  settleAsyncResult: vi.fn(async () => AsyncResult.success(undefined)),
}));
vi.mock("../../state/cabricodeOrgDefaults", () => ({ storeOrgDefaults: vi.fn() }));
vi.mock("../../state/relay", () => ({
  relayEnvironmentDiscovery: { refreshAfterMutation: "refresh" },
}));
vi.mock("./managedRelayState", () => ({ refreshManagedRelayEnvironments: vi.fn() }));
vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: "remove" }));
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("expo", () => ({ reloadAppAsync: vi.fn() }));
vi.mock("./cabricodeCloudAddress", () => ({
  clearStoredSession: vi.fn(async () => undefined),
  cloudAddress: { save: vi.fn() },
}));
vi.mock("./publicConfig", () => ({
  hasCloudPublicConfig: () => true,
  resolveCloudPublicConfig: () => ({ relay: { url: "https://old.example" } }),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

function fakeSessionPort() {
  let userId: string | null = null;
  let onChange = () => {};
  const source = makeCabriCodeAccountSource({
    getSession: async () => {
      if (userId === null) throw new Error("No answer yet.");
      return { user: { id: userId } };
    },
    subscribe: (next) => {
      onChange = next;
      return () => {};
    },
  });
  const signIn = (next: string) => {
    userId = next;
    onChange();
  };
  return { source, signIn };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { source, signIn } = fakeSessionPort();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(source) };

    signIn("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // The first answer already had this account, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it.each([
    ["succeeds", AsyncResult.success(undefined)],
    ["fails", AsyncResult.failure(Cause.fail(new Error("Disk full.")))],
  ])("starts the session over on an organization change whose cleanup %s", async (_, cleanup) => {
    const { source, signIn } = fakeSessionPort();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(source) };
    signIn("account-1");
    const accountId = () => appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null;
    await vi.waitFor(() => expect(accountId()).toBe("account-1"));
    expect(vi.mocked(storeOrgDefaults)).not.toHaveBeenCalled();

    const steps: Array<readonly [string, string | null]> = [];
    vi.mocked(runAtomCommand).mockImplementation(async (_registry, command) => {
      steps.push([String(command), accountId()]);
      return (String(command) === "remove" ? cleanup : AsyncResult.success(undefined)) as never;
    });
    const changed = changeOrganization(async () => void steps.push(["change", accountId()]));
    if (cleanup._tag === "Success") await changed;
    else await expect(changed).rejects.toThrow("Disk full.");

    expect(steps).toEqual([
      ["change", "account-1"],
      ["remove", null],
      ["refresh", "account-1"],
    ]);
    expect(vi.mocked(storeOrgDefaults)).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("removes another account's machines during the launch, before the list shows them", async () => {
    vi.mocked(getComposerCloudAccountId).mockResolvedValueOnce("account-1");
    vi.mocked(runAtomCommand).mockResolvedValue(AsyncResult.success(undefined));
    const { source, signIn } = fakeSessionPort();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(source) };

    const activated = Promise.withResolvers<void>();
    using _session = {
      [Symbol.dispose]: appAtomRegistry.subscribe(managedRelaySessionAtom, (session) => {
        if (session?.accountId === "account-2") activated.resolve();
      }),
    };

    // Nothing in this test ends the launch.
    signIn("account-2");
    await activated.promise;
    expect(launchIsSettled()).toBe(false);
    expect(vi.mocked(runAtomCommand).mock.calls[0]?.slice(1, 3)).toEqual(["remove", "account-1"]);
  });
});

describe("changeCloudAddress", () => {
  const health = (body: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(body)),
    );
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the account when the address is not a cloud", async () => {
    health({ ok: true });
    expect(await changeCloudAddress("other.example")).toBe("not-cloud");
    expect(await changeCloudAddress("http://other.example")).toBe("invalid");
    expect(vi.mocked(signOut)).not.toHaveBeenCalled();
    expect(vi.mocked(cloudAddress.save)).not.toHaveBeenCalled();
  });

  it("drops everything of the old cloud before it saves the new one and restarts", async () => {
    health({ cabricode: { webOrigin: "https://app.new.example" } });
    vi.mocked(runAtomCommand).mockResolvedValue(AsyncResult.success(undefined));
    expect(await changeCloudAddress("new.example")).toBeNull();

    const order = [signOut, storeOrgDefaults, runAtomCommand, clearStoredSession].map(
      (step) => vi.mocked(step).mock.invocationCallOrder[0] ?? Infinity,
    );
    const saved = vi.mocked(cloudAddress.save).mock.invocationCallOrder[0]!;
    expect(order).toEqual(order.toSorted((left, right) => left - right));
    expect(order.at(-1)).toBeLessThan(saved);
    expect(vi.mocked(cloudAddress.save).mock.calls[0]?.[0]).toMatchObject({
      relayUrl: "https://new.example",
      hostedAppUrl: "https://app.new.example",
    });
    expect(vi.mocked(reloadAppAsync).mock.invocationCallOrder[0]).toBeGreaterThan(saved);
  });

  it("stays on the old cloud when its environments could not be removed", async () => {
    health({ cabricode: { webOrigin: "https://new.example" } });
    vi.mocked(runAtomCommand).mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Disk full."))),
    );
    await expect(changeCloudAddress("new.example")).rejects.toThrow("Disk full.");
    expect(vi.mocked(cloudAddress.save)).not.toHaveBeenCalled();
    expect(vi.mocked(reloadAppAsync)).not.toHaveBeenCalled();
  });
});

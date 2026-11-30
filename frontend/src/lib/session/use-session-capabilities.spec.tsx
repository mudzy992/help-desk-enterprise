// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { permissionKeys } from "@/lib/session/permission-keys";
import { useSessionCapabilities } from "@/lib/session/use-session-capabilities";
import { getCurrentSession, type CurrentSessionResponse } from "@/services/session-api";
import { writeStoredSession } from "@/services/session-store";

vi.mock("@/services/session-api", () => ({
  getCurrentSession: vi.fn(),
}));

const principal = {
  subjectId: "user-1",
  email: "agent@example.test",
  displayName: "Agent",
  isLocalOnly: true,
};

const session: CurrentSessionResponse = {
  principal,
  isSuperAdmin: false,
  roleKeys: ["AGENT"],
  permissionKeys: [permissionKeys.onCallRead, permissionKeys.settingsWrite],
  globalPermissionKeys: [permissionKeys.onCallRead],
  organizationalUnitId: null,
  organizationalUnitName: null,
};

function CapabilityProbe() {
  const capabilities = useSessionCapabilities();
  return (
    <p>
      {`scoped:${capabilities.hasPermission(permissionKeys.settingsWrite) ? "yes" : "no"}`}
      {` global:${capabilities.hasGlobalPermission(permissionKeys.settingsWrite) ? "yes" : "no"}`}
      {` oncall:${capabilities.hasGlobalPermission(permissionKeys.onCallRead) ? "yes" : "no"}`}
    </p>
  );
}

function Consumer({ label }: { readonly label: string }) {
  const capabilities = useSessionCapabilities();
  return (
    <p>
      {label}:{capabilities.isLoading ? "loading" : capabilities.session ? "ready" : "none"}
    </p>
  );
}

describe("useSessionCapabilities", () => {
  beforeEach(() => {
    window.localStorage.clear();
    writeStoredSession({ expiresAt: Date.now() + 3_600_000, principal });
    vi.mocked(getCurrentSession).mockReset();
    vi.mocked(getCurrentSession).mockResolvedValue(session);
  });

  afterEach(() => {
    cleanup();
  });

  it("shares one /auth/session request between all consumers ", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Consumer label="shell" />
        <Consumer label="sidebar" />
        <Consumer label="header" />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText("header:ready")).toBeTruthy());
    expect(getCurrentSession).toHaveBeenCalledTimes(1);
  });

  /*
    W2.54 (`BA-authorization-05`): the two questions a screen can ask about the
    same permission. `settings.write` arrives scoped to one organizational unit:
    usable somewhere (`hasPermission`), not usable installation-wide
    (`hasGlobalPermission`).
  */
  it("separates a scoped permission from a global capability", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CapabilityProbe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText(/oncall:yes/)).toBeTruthy());
    expect(screen.getByText(/scoped:yes/)).toBeTruthy();
    expect(screen.getByText(/global:no/)).toBeTruthy();
  });

  it("fails closed when the backend does not report the global set", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue({
      ...session,
      globalPermissionKeys: undefined,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CapabilityProbe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText(/scoped:yes/)).toBeTruthy());
    // Absent means unknown; the screen does not fall back to the union.
    expect(screen.getByText(/global:no/)).toBeTruthy();
    expect(screen.getByText(/oncall:no/)).toBeTruthy();
  });
});

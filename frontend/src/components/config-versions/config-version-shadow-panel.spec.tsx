// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import { describe, expect, it, vi } from "vitest";
import { ConfigVersionShadowPanel } from "@/components/config-versions/config-version-shadow-panel";
import type { ConfigVersion } from "@/services/config-versions-types";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

function version(overrides: Partial<ConfigVersion> = {}): ConfigVersion {
  return {
    id: "v-1",
    version: 7,
    status: "VALIDATED",
    releaseNotes: null,
    createdByUserId: null,
    activatedAt: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    rollbackOfVersion: null,
    shadow: null,
    ...overrides,
  };
}

const recorded = {
  sampleSize: 200,
  routingGroupMismatches: 3,
  slaRuleMismatches: 2,
  ticketsWithMismatch: 4,
  mismatchRatio: 0.02,
  maxMismatchRatio: 0.1,
  policyVersion: 1,
  accepted: true,
  reason: "accepted" as const,
  runAt: "2026-12-07T09:00:00.000Z",
  actorUserId: "user-1",
};

/*
 * W3.64 (`BA-config-versioning-12`): the panel used to show only the run this tab
 * performed, so a reload - or an activation - erased the evidence.
 */
describe("ConfigVersionShadowPanel", () => {
  it("renders the recorded run without a fresh one in this tab", () => {
    render(
      <ConfigVersionShadowPanel
        version={version({ status: "ACTIVE", shadow: recorded })}
        canWrite={false}
        isBusy={false}
        isLoading={false}
        result={null}
        onShadow={vi.fn()}
      />,
    );

    expect(screen.getByText("configVersions.shadowAccepted")).toBeTruthy();
    expect(screen.getByText("configVersions.shadowThresholdResult")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says so when the recorded run was over the threshold", () => {
    render(
      <ConfigVersionShadowPanel
        version={version({
          status: "SHADOW",
          shadow: { ...recorded, accepted: false, reason: "mismatch-ratio", mismatchRatio: 0.3 },
        })}
        canWrite
        isBusy={false}
        isLoading={false}
        result={null}
        onShadow={vi.fn()}
      />,
    );

    expect(screen.getByText("configVersions.shadowNotAccepted")).toBeTruthy();
  });

  it("offers the run while the version can still be shadowed", () => {
    const onShadow = vi.fn();
    render(
      <ConfigVersionShadowPanel
        version={version()}
        canWrite
        isBusy={false}
        isLoading={false}
        result={null}
        onShadow={onShadow}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "configVersions.shadowRun" }));
    expect(onShadow).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when there is neither evidence nor a way to produce it", () => {
    render(
      <ConfigVersionShadowPanel
        version={version({ status: "ROLLED_BACK", shadow: null })}
        canWrite
        isBusy={false}
        isLoading={false}
        result={null}
        onShadow={vi.fn()}
      />,
    );

    expect(screen.getByText("configVersions.shadowUnavailable")).toBeTruthy();
  });
});

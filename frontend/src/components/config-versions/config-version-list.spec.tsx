// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigVersionList } from "@/components/config-versions/config-version-list";
import type { ConfigVersion } from "@/services/config-versions-types";

// `ScrollRegion` measures itself; jsdom has no ResizeObserver to do it with.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

/*
 * W3.68 (`BA-config-versioning-16`): the retention policy empties the snapshot of an
 * expired version but keeps the row, because the row *is* the audit trail of the change.
 * The list therefore has to label it — a retained row and an expired one look identical
 * otherwise, and an operator would read the empty configuration as the one that ran.
 */
function version(overrides: Partial<ConfigVersion> = {}): ConfigVersion {
  return {
    id: "v-1",
    version: 7,
    status: "ROLLED_BACK",
    releaseNotes: null,
    createdByUserId: null,
    activatedAt: "2026-10-14T10:00:00.000Z",
    createdAt: "2026-10-14T09:00:00.000Z",
    updatedAt: "2026-10-14T10:00:00.000Z",
    rollbackOfVersion: null,
    ...overrides,
  };
}

describe("ConfigVersionList", () => {
  it("marks only the versions whose snapshot the retention policy emptied", () => {
    render(
      <ConfigVersionList
        versions={[
          version({ id: "v-8", version: 8 }),
          version({
            id: "v-7",
            version: 7,
            releaseNotes: "[redacted]",
            snapshotRedactedAt: "2028-02-02T02:30:00.000Z",
          }),
        ]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getAllByText("configVersions.snapshotRedacted")).toHaveLength(1);
    // The row still lists its number, so the audit trail stays readable.
    expect(screen.getByRole("button", { name: "v7" })).toBeTruthy();
  });

  it("shows no retention label while every snapshot is retained in full", () => {
    render(
      <ConfigVersionList
        versions={[version(), version({ id: "v-8", version: 8, snapshotRedactedAt: null })]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.queryByText("configVersions.snapshotRedacted")).toBeNull();
  });
});

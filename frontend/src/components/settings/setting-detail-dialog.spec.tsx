// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingDetailDialog } from "@/components/settings/setting-detail-dialog";
import { getSettingDependentsPreview, type SettingRegistryEntry } from "@/services/settings-api";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/services/settings-api", () => ({
  getSettingDependentsPreview: vi.fn(),
}));

const preview = vi.mocked(getSettingDependentsPreview);

/*
  IN18: the install wizard's keys are readable but not editable from the registry
  screen — the wizard rewrites them on its next run, so an editor here would only
  produce a write that disappears. The spec pins both halves: the read-only note
  replaces the editor, and an ordinary key keeps its editor.
*/

function entry(overrides: Partial<SettingRegistryEntry> = {}): SettingRegistryEntry {
  return {
    key: "private.install.profile",
    description: "Package chosen in the install wizard",
    titleKey: "settings.registry.keys.private.install.profile",
    helpKey: "settings.registry.help.private.install.profile",
    group: null,
    requires: [],
    categoryId: "private.install",
    categoryIcon: "wand",
    categoryPriority: 90,
    valueType: "boolean",
    visibility: "private",
    isRequired: false,
    defaultValue: false,
    value: false,
    isSet: false,
    readOnly: true,
    ...overrides,
  };
}

function renderDialog(target: SettingRegistryEntry, onSave = vi.fn()) {
  render(
    <SettingDetailDialog
      open
      onOpenChange={() => {}}
      entry={target}
      entries={[target]}
      canWrite
      pending={false}
      onSave={onSave}
    />,
  );
  return onSave;
}

beforeEach(() => {
  preview.mockReset();
  preview.mockResolvedValue({ items: [], revision: 1, token: "t" });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingDetailDialog (IN18)", () => {
  it("explains why a wizard-owned key cannot be edited here", () => {
    renderDialog(entry());

    expect(screen.getByTestId("setting-detail-readonly")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "private.install.profile" })).toHaveProperty(
      "disabled",
      true,
    );
    // No reason field and no save path: nothing to submit.
    expect(screen.queryByTestId("setting-detail-reason")).toBeNull();
  });

  it("keeps the editor for a key the settings screen owns", () => {
    renderDialog(
      entry({
        key: "private.auth.mfa.requiredForAdmins",
        readOnly: false,
        titleKey: "settings.registry.keys.private.auth.mfa.requiredForAdmins",
      }),
    );

    expect(screen.queryByTestId("setting-detail-readonly")).toBeNull();
    const control = screen.getByRole("switch", {
      name: "private.auth.mfa.requiredForAdmins",
    });
    expect(control).toHaveProperty("disabled", false);

    fireEvent.click(control);
    expect(screen.getByTestId("setting-detail-reason")).toBeTruthy();
  });
});

/*
  W3.59 (`BA-settings-09`): switching a key off resets the settings that depend on
  it. The administrator confirms that plan; the save then has to prove it is
  executing *that* plan, not one the server would build a moment later. The token
  from the preview is what carries the proof, and it must reach `onSave` unchanged
  — a plan confirmed without its token is exactly the write the backend now refuses.
*/
describe("SettingDetailDialog dependents preview token", () => {
  const parent = {
    key: "private.smtp.enabled",
    readOnly: false,
    visibility: "public" as const,
    value: true,
    defaultValue: false,
    titleKey: "settings.registry.keys.private.smtp.enabled",
    helpKey: "settings.registry.help.private.smtp.enabled",
  };
  const child = {
    key: "private.smtp.host",
    readOnly: false,
    visibility: "public" as const,
    value: "mail.example",
    defaultValue: "",
    requires: [{ key: "private.smtp.enabled", equals: true }],
    categoryId: "private.smtp",
    titleKey: "settings.registry.keys.private.smtp.host",
    helpKey: "settings.registry.help.private.smtp.host",
  };

  function renderWithDependents() {
    const target = entry(parent);
    const dependent = entry(child);
    const onSave = vi.fn().mockResolvedValue({ updatedKeys: [], resetDependents: [] });
    render(
      <SettingDetailDialog
        open
        onOpenChange={() => {}}
        entry={target}
        entries={[target, dependent]}
        canWrite
        pending={false}
        onSave={onSave}
      />,
    );
    return onSave;
  }

  it("sends the confirmed plan's token with the save", async () => {
    preview.mockResolvedValue({
      items: [
        {
          key: "private.smtp.host",
          action: "reset_to_default",
          value: "",
          causedBy: "private.smtp.enabled",
        },
      ],
      revision: 12,
      token: "preview-token-12",
    });
    const onSave = renderWithDependents();

    fireEvent.click(screen.getByRole("switch", { name: "private.smtp.enabled" }));
    fireEvent.change(screen.getByTestId("setting-detail-reason"), {
      target: { value: "turn mail off" },
    });
    fireEvent.click(screen.getByTestId("setting-detail-save"));

    await waitFor(() => expect(screen.getByTestId("setting-dependents-confirm")).toBeTruthy());
    fireEvent.click(screen.getByTestId("setting-dependents-confirm"));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      key: "private.smtp.enabled",
      value: false,
      resetDependents: true,
      previewToken: "preview-token-12",
    });
  });

  it("saves directly, without a token, when nothing depends on the key", async () => {
    const onSave = renderWithDependents();

    fireEvent.click(screen.getByRole("switch", { name: "private.smtp.enabled" }));
    fireEvent.change(screen.getByTestId("setting-detail-reason"), {
      target: { value: "turn mail off" },
    });
    fireEvent.click(screen.getByTestId("setting-detail-save"));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("previewToken");
  });
});

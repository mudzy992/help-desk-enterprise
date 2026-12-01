// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrganizationalUnitTreeEditForm } from "@/components/organizational-units/organizational-unit-tree-edit-form";
import { ApiError } from "@/services/api";
import {
  updateOrganizationalUnit,
  type OrganizationalUnitTreeNode,
} from "@/services/organizational-units-api";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "bs" },
    t: (key: string, options?: Record<string, unknown>) =>
      options?.path === undefined ? key : `${key}:${String(options.path)}`,
  }),
}));

vi.mock("@/services/organizational-units-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/organizational-units-api")>();
  return { ...actual, updateOrganizationalUnit: vi.fn() };
});

const tree: readonly OrganizationalUnitTreeNode[] = [
  {
    id: "ou-korisnici",
    name: "Korisnici",
    ouPath: "/Korisnici",
    distinguishedName: "OU=Korisnici,DC=local",
    type: "DIRECTORATE",
    parentId: null,
    children: [
      {
        id: "ou-prodaja",
        name: "Prodaja",
        ouPath: "/Korisnici/Prodaja",
        distinguishedName: "OU=Prodaja,OU=Korisnici,DC=local",
        type: "BRANCH",
        parentId: "ou-korisnici",
        children: [],
      },
      {
        id: "ou-ogranak",
        name: "Ogranak",
        ouPath: "/Korisnici/Ogranak",
        distinguishedName: "OU=Ogranak,OU=Korisnici,DC=local",
        type: "BRANCH",
        parentId: "ou-korisnici",
        children: [
          {
            id: "ou-tim",
            name: "Tim",
            ouPath: "/Korisnici/Ogranak/Tim",
            distinguishedName: "OU=Tim,OU=Ogranak,OU=Korisnici,DC=local",
            type: "SERVICE",
            parentId: "ou-ogranak",
            children: [],
          },
        ],
      },
    ],
  },
];

const branch = tree[0]!.children.find((node) => node.id === "ou-ogranak")!;

function renderForm(options?: {
  readonly unit?: OrganizationalUnitTreeNode;
  readonly onUpdated?: (value: unknown) => Promise<void>;
}) {
  const onUpdated = options?.onUpdated ?? vi.fn(async () => {});
  render(
    <OrganizationalUnitTreeEditForm
      tree={tree}
      unit={options?.unit ?? branch}
      onCancel={() => {}}
      onUpdated={onUpdated as never}
    />,
  );
  return { onUpdated };
}

describe("OrganizationalUnitTreeEditForm (W2.37c)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it("opens prefilled with the unit the tree shows", () => {
    renderForm();

    expect((screen.getByLabelText("directory.ouNamePlaceholder") as HTMLInputElement).value).toBe(
      "Ogranak",
    );
    expect(
      (screen.getByLabelText("directory.ouParentTreePlaceholder") as HTMLSelectElement).value,
    ).toBe("ou-korisnici");
    expect(screen.getByTestId("ou-dn-preview").textContent).toBe(
      "OU=Ogranak,OU=Korisnici,DC=local",
    );
  });

  it("never offers the unit itself or its subtree as a parent", () => {
    renderForm();

    const parent = screen.getByLabelText("directory.ouParentTreePlaceholder") as HTMLSelectElement;
    const values = [...parent.options].map((option) => option.value);
    expect(values).not.toContain("ou-ogranak");
    expect(values).not.toContain("ou-tim");
    expect(values).toContain("ou-korisnici");
  });

  it("sends name, parent and type to the tree route — never a distinguished name", async () => {
    const updated = {
      id: "ou-ogranak",
      name: "Podrška",
      type: "BRANCH",
      ouPath: "/Korisnici/Podrška",
      distinguishedName: "OU=Podrška,OU=Korisnici,DC=local",
      parentId: "ou-korisnici",
    };
    vi.mocked(updateOrganizationalUnit).mockResolvedValue(updated);
    const { onUpdated } = renderForm();

    fireEvent.change(screen.getByLabelText("directory.ouNamePlaceholder"), {
      target: { value: "  Podrška  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "directory.ouSave" }));

    await waitFor(() => {
      expect(updateOrganizationalUnit).toHaveBeenCalledWith("ou-ogranak", {
        name: "Podrška",
        parentId: "ou-korisnici",
        type: "BRANCH",
      });
    });
    expect(onUpdated).toHaveBeenCalledWith(updated);
  });

  it("reports a duplicate path in the reader's language, not the backend sentence", async () => {
    vi.mocked(updateOrganizationalUnit).mockRejectedValue(
      new ApiError(409, "DUPLICATE_OU_PATH", "Organizational unit path already exists", null, {
        organizationalUnitPath: "/Korisnici/Prodaja",
      }),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText("directory.ouNamePlaceholder"), {
      target: { value: "Podrška" },
    });
    fireEvent.click(screen.getByRole("button", { name: "directory.ouSave" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        "directory.ouUpdateDuplicate:/Korisnici/Prodaja",
      );
    });
  });

  it("explains a missing namespace instead of an unexplained failure", async () => {
    vi.mocked(updateOrganizationalUnit).mockRejectedValue(
      new ApiError(
        400,
        "DIRECTORY_NAMESPACE_UNKNOWN",
        "The organizational unit tree has no directory namespace (DC=…) to place the unit in",
        null,
      ),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText("directory.ouNamePlaceholder"), {
      target: { value: "Podrška" },
    });
    fireEvent.click(screen.getByRole("button", { name: "directory.ouSave" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("directory.ouUpdateNamespaceUnknown");
    });
  });

  it("asks for a reload when another writer changed the branch first (W2.59)", async () => {
    vi.mocked(updateOrganizationalUnit).mockRejectedValue(
      new ApiError(
        409,
        "STALE_HIERARCHY_SNAPSHOT",
        "The organizational unit hierarchy changed since this edit was prepared; reload and retry",
        null,
      ),
    );
    renderForm();

    fireEvent.change(screen.getByLabelText("directory.ouNamePlaceholder"), {
      target: { value: "Podrška" },
    });
    fireEvent.click(screen.getByRole("button", { name: "directory.ouSave" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("directory.ouUpdateStale");
    });
  });

  it("blocks a name that would duplicate a sibling before any request", () => {
    renderForm();

    fireEvent.change(screen.getByLabelText("directory.ouNamePlaceholder"), {
      target: { value: "Prodaja" },
    });

    expect(screen.getByRole("alert").textContent).toBe("directory.ouNameProblem.duplicate_path");
    expect(
      (screen.getByRole("button", { name: "directory.ouSave" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

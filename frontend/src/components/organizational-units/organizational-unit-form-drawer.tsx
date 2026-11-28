import { useTranslation } from "react-i18next";
import { OrganizationalUnitTreeCreateForm } from "@/components/organizational-units/organizational-unit-tree-create-form";
import { OrganizationalUnitTreeEditForm } from "@/components/organizational-units/organizational-unit-tree-edit-form";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { OrganizationalUnitFormMode } from "@/lib/directory/organizational-unit-form-mode";
import type { CreateOrganizationalUnitFromTreeResponse } from "@/services/directory-sync-api";
import type {
  OrganizationalUnitTreeNode,
  OrganizationalUnitUpdateResponse,
} from "@/services/organizational-units-api";

interface OrganizationalUnitFormDrawerProperties {
  readonly open: boolean;
  readonly mode: OrganizationalUnitFormMode;
  /** W2.37c: the unit being edited is a tree node, not a catalogue row. */
  readonly editingUnit: OrganizationalUnitTreeNode | null;
  /** W2.36c: the parent list of both forms is the real tree. */
  readonly tree: readonly OrganizationalUnitTreeNode[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onUpdated: (unit: OrganizationalUnitUpdateResponse) => Promise<void>;
  readonly onCreated: (created: CreateOrganizationalUnitFromTreeResponse) => Promise<void>;
}

export function OrganizationalUnitFormDrawer({
  open,
  mode,
  editingUnit,
  tree,
  onOpenChange,
  onUpdated,
  onCreated,
}: OrganizationalUnitFormDrawerProperties) {
  const { t } = useTranslation();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full max-w-md flex-col p-0">
        <div className="border-b border-border/70 px-5 py-4">
          <SheetTitle>
            {mode === "edit" ? t("directory.ouEditTitle") : t("directory.ouAddTitle")}
          </SheetTitle>
          <SheetDescription className="mt-1 text-[12px] text-muted-foreground">
            {t("directory.ouFormHint")}
          </SheetDescription>
        </div>
        {open ? (
          mode === "create" ? (
            /* W2.36c: name + tree parent only; the DN is derived by the server. */
            <OrganizationalUnitTreeCreateForm
              key="create-tree"
              tree={tree}
              onCancel={() => onOpenChange(false)}
              onCreated={async (created) => {
                await onCreated(created);
                onOpenChange(false);
              }}
            />
          ) : editingUnit !== null ? (
            /* W2.37c: the edit form posts to the tree route; the server derives the
               DN and realigns the catalogue mirror in the same transaction. */
            <OrganizationalUnitTreeEditForm
              key={editingUnit.id}
              tree={tree}
              unit={editingUnit}
              onCancel={() => onOpenChange(false)}
              onUpdated={async (unit) => {
                await onUpdated(unit);
                onOpenChange(false);
              }}
            />
          ) : null
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

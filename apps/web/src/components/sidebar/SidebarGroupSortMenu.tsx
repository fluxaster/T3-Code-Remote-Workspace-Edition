import { T, useGT } from "gt-react";
import { ListFilterIcon, PlusIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useUiStateStore } from "~/uiStateStore";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function Option({ value, label }: { value: string; label: string }) {
  return (
    <MenuRadioItem value={value}>
      <span className="flex items-center justify-between gap-3">
        {label}
        <MenuRadioItemIndicator />
      </span>
    </MenuRadioItem>
  );
}

export function SidebarGroupSortMenu() {
  const gt = useGT();
  const view = useUiStateStore((state) => state.sidebarViewMode ?? "projects");
  const setView = useUiStateStore((state) => state.setSidebarViewMode);
  const projectOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  const threadOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const label = gt`Group & Sort`;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={label}
            data-testid="sidebar-view-mode-toggle"
          />
        }
      >
        <ListFilterIcon />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <MenuGroup>
          <MenuGroupLabel>{label}</MenuGroupLabel>
          <MenuRadioGroup
            value={view}
            onValueChange={(value) => {
              if (value === "projects" || value === "inbox") setView(value);
            }}
          >
            <Option value="projects" label={gt`Group by project`} />
            <Option value="inbox" label={gt`Inbox`} />
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{gt`Project order`}</MenuGroupLabel>
          <MenuRadioGroup
            value={projectOrder}
            onValueChange={(value) => {
              if (value === "manual" || value === "created_at" || value === "updated_at")
                void updateClientSettings({ sidebarProjectSortOrder: value });
            }}
          >
            <Option value="updated_at" label={gt`Last user message`} />
            <Option value="created_at" label={gt`Created at`} />
            <Option value="manual" label={gt`Manual`} />
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{gt`Session order`}</MenuGroupLabel>
          <MenuRadioGroup
            value={threadOrder}
            onValueChange={(value) => {
              if (value === "created_at" || value === "updated_at")
                void updateClientSettings({ sidebarThreadSortOrder: value });
            }}
          >
            <Option value="updated_at" label={gt`Last user message`} />
            <Option value="created_at" label={gt`Created at`} />
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

export function SidebarSessionSectionHeader({
  projects,
  onAdd,
}: {
  readonly projects: boolean;
  readonly onAdd: () => void;
}) {
  const gt = useGT();
  return (
    <li
      data-testid="sidebar-projects-header"
      className="group/section-header mt-2 mb-0.5 flex h-7 list-none items-center justify-between px-2 first:mt-0"
    >
      <span className="text-xs font-medium text-sidebar-muted-foreground">
        {projects ? <T>Projects</T> : <T>Sessions</T>}
      </span>
      <span className="flex items-center gap-0.5">
        <SharedTooltipTrigger
          side="top"
          label={gt`Add project`}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="sidebar-add-project-button"
              aria-label={gt`Add project`}
              onClick={onAdd}
            />
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
        <SidebarGroupSortMenu />
      </span>
    </li>
  );
}

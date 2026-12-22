// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { PrivateCopyNotice } from "../src/renderer/components/private-copy-notice.tsx";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from "../src/renderer/components/ui/alert-dialog.tsx";
import { Dialog, DialogContent, DialogTitle } from "../src/renderer/components/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/renderer/components/ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../src/renderer/components/ui/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "../src/renderer/components/ui/select.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../src/renderer/components/ui/tooltip.tsx";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
} from "../src/renderer/components/ui/trigger-menu.tsx";
import { noCaptureClass } from "../src/renderer/lib/noCapture.ts";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();
afterEach(cleanup);

/** Each layer that opens over the page, open, with "Secret plans" in it. */
const layers: Readonly<Record<string, ReactElement>> = {
  dialog: (
    <Dialog open>
      <DialogContent>
        <DialogTitle>Secret plans</DialogTitle>
      </DialogContent>
    </Dialog>
  ),
  "alert dialog": (
    <AlertDialog open>
      <AlertDialogContent>
        <AlertDialogTitle>Secret plans</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>
  ),
  popover: (
    <Popover open>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent>Secret plans</PopoverContent>
    </Popover>
  ),
  menu: (
    <DropdownMenu open>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Secret plans</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ),
  select: (
    <Select open>
      <SelectTrigger>Open</SelectTrigger>
      <SelectContent>
        <SelectItem value="plans">Secret plans</SelectItem>
      </SelectContent>
    </Select>
  ),
  tooltip: (
    <Tooltip open>
      <TooltipTrigger>Open</TooltipTrigger>
      <TooltipContent>Secret plans</TooltipContent>
    </Tooltip>
  ),
};

const nothing = () => undefined;

describe("Session replay", () => {
  it("leaves out the suggestions a trigger opens", () => {
    render(
      <TriggerMenu triggers={[{ char: "@" }]}>
        <TriggerMenuInput aria-label="Message" />
        <TriggerMenuContent keepMounted>
          <TriggerMenuList>
            <TriggerMenuItem value="plans" label="plans">
              Secret plans
            </TriggerMenuItem>
          </TriggerMenuList>
        </TriggerMenuContent>
      </TriggerMenu>,
    );
    expect(screen.getByText("Secret plans").closest(`.${noCaptureClass}`)).not.toBeNull();
  });

  it("leaves out the toast that names a private copy", () => {
    render(
      <PrivateCopyNotice
        copy={{
          status: { step: "saved", fileId: "file-1", displayName: "Secret plans" },
          noun: "sheet",
          ask: nothing,
          take: nothing,
          takeWithout: nothing,
          dismiss: nothing,
        }}
        docKind="sheets"
        title="Secret plans"
        spaceName={null}
      />,
    );
    expect(screen.getByText("Secret plans").closest(`.${noCaptureClass}`)).not.toBeNull();
  });

  it.each(Object.entries(layers))("leaves out an open %s", async (_name, layer) => {
    render(layer);
    const shown = await screen.findAllByText("Secret plans");
    for (const element of shown) {
      expect(element.closest(`.${noCaptureClass}`)).not.toBeNull();
    }
  });
});

import { Drawer } from "@mui/material";
import { SideMenuContent, type SideMenuContentProps } from "./SideMenu";

export interface SideMenuMobileProps extends SideMenuContentProps {
  open: boolean;
  onClose: () => void;
}

/** Temporary left Drawer for narrow (< md) viewports. */
export function SideMenuMobile({ open, onClose, ...contentProps }: SideMenuMobileProps) {
  return (
    <Drawer
      anchor="left"
      variant="temporary"
      open={open}
      onClose={onClose}
      ModalProps={{ keepMounted: false }}
      data-testid="side-menu-mobile"
      slotProps={{
        paper: {
          sx: {
            width: 280,
            maxWidth: "86vw",
            boxSizing: "border-box",
            borderRight: "1px solid var(--cb-palette-divider)",
          },
        },
      }}
    >
      <SideMenuContent {...contentProps} />
    </Drawer>
  );
}

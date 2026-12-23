import {
  ActionIcon,
  Alert,
  Button,
  Card,
  Collapse,
  Loader,
  Menu,
  Modal,
  Paper,
  PasswordInput,
  Popover,
  SegmentedControl,
  Select,
  TextInput,
  Textarea,
  Tooltip,
  createTheme,
} from "@mantine/core";
import { PROFILE_CARD_FONT } from "@maimai-score-hub/shared";
import { MshBarsLoader } from "./components/BrandLoader";

export const CARD_RADIUS = "lg" as const;
export const PANEL_RADIUS = "md" as const;
export const CONTROL_RADIUS = "sm" as const;
export const MSH_ENTER_DURATION_MS = 180;
export const MSH_MOTION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

const appFontFamily = `'Inter Variable', 'MiSans', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', ${PROFILE_CARD_FONT}`;

export const appTheme = createTheme({
  fontFamily: appFontFamily,
  headings: { fontFamily: appFontFamily },
  // Strict 4px spacing scale (inner tight, outer loose)
  spacing: {
    xs: "0.5rem", // 8px
    sm: "0.75rem", // 12px
    md: "1rem", // 16px
    lg: "1.5rem", // 24px
    xl: "2rem", // 32px
  },
  // Concentric radius ladder: 16px card -> 12px panel -> 8px control -> 4px chip
  radius: {
    xs: "0.25rem", // 4px
    sm: "0.5rem", // 8px
    md: "0.75rem", // 12px
    lg: "1rem", // 16px
    xl: "1.5rem", // 24px
  },
  defaultRadius: CONTROL_RADIUS,
  components: {
    Card: Card.extend({
      defaultProps: { radius: CARD_RADIUS, shadow: "none" },
      styles: { root: { boxShadow: "none" } },
    }),
    Paper: Paper.extend({ defaultProps: { radius: PANEL_RADIUS } }),
    Alert: Alert.extend({ defaultProps: { radius: PANEL_RADIUS } }),
    Button: Button.extend({
      defaultProps: { radius: CONTROL_RADIUS, loaderProps: { type: "oval" } },
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: { radius: CONTROL_RADIUS, loaderProps: { type: "oval" } },
    }),
    TextInput: TextInput.extend({
      defaultProps: { radius: CONTROL_RADIUS },
    }),
    PasswordInput: PasswordInput.extend({
      defaultProps: { radius: CONTROL_RADIUS },
    }),
    Textarea: Textarea.extend({
      defaultProps: { radius: CONTROL_RADIUS },
    }),
    Select: Select.extend({
      defaultProps: { radius: CONTROL_RADIUS },
    }),
    SegmentedControl: SegmentedControl.extend({
      defaultProps: { radius: CONTROL_RADIUS },
    }),
    Modal: Modal.extend({
      defaultProps: {
        radius: CARD_RADIUS,
        transitionProps: {
          transition: "fade-up",
          duration: MSH_ENTER_DURATION_MS,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Menu: Menu.extend({
      defaultProps: {
        radius: PANEL_RADIUS,
        transitionProps: {
          transition: "fade",
          duration: 150,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Popover: Popover.extend({
      defaultProps: {
        radius: PANEL_RADIUS,
        transitionProps: {
          transition: "fade",
          duration: 150,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Tooltip: Tooltip.extend({
      defaultProps: {
        radius: CONTROL_RADIUS,
        transitionProps: {
          transition: "fade",
          duration: 120,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Collapse: Collapse.extend({
      defaultProps: {
        transitionDuration: MSH_ENTER_DURATION_MS,
        transitionTimingFunction: MSH_MOTION_EASING,
      },
    }),
    Loader: Loader.extend({
      defaultProps: {
        loaders: {
          ...Loader.defaultLoaders,
          "msh-bars": MshBarsLoader,
        },
        type: "msh-bars",
      },
    }),
  },
});

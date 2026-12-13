import {
  ActionIcon,
  Button,
  Card,
  Collapse,
  Loader,
  Menu,
  Modal,
  Paper,
  Popover,
  Tooltip,
  createTheme,
} from "@mantine/core";
import { PROFILE_CARD_FONT } from "@maimai-score-hub/shared";
import { MshBarsLoader } from "./components/BrandLoader";

export const CARD_RADIUS = "md" as const;
export const MSH_ENTER_DURATION_MS = 180;
export const MSH_MOTION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

const appFontFamily = `'Inter Variable', 'MiSans', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', ${PROFILE_CARD_FONT}`;

export const appTheme = createTheme({
  fontFamily: appFontFamily,
  headings: { fontFamily: appFontFamily },
  components: {
    Card: Card.extend({
      defaultProps: { radius: CARD_RADIUS, shadow: "none" },
      styles: { root: { boxShadow: "none" } },
    }),
    Paper: Paper.extend({ defaultProps: { radius: CARD_RADIUS } }),
    Button: Button.extend({
      defaultProps: { loaderProps: { type: "oval" } },
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: { loaderProps: { type: "oval" } },
    }),
    Modal: Modal.extend({
      defaultProps: {
        transitionProps: {
          transition: "fade-up",
          duration: MSH_ENTER_DURATION_MS,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Menu: Menu.extend({
      defaultProps: {
        transitionProps: {
          transition: "fade",
          duration: 150,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Popover: Popover.extend({
      defaultProps: {
        transitionProps: {
          transition: "fade",
          duration: 150,
          timingFunction: MSH_MOTION_EASING,
        },
      },
    }),
    Tooltip: Tooltip.extend({
      defaultProps: {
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

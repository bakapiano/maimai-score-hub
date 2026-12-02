import { ActionIcon, Button, Card, Loader, Paper, createTheme } from "@mantine/core";
import { PROFILE_CARD_FONT } from "@maimai-score-hub/shared";
import { MshBarsLoader } from "./components/BrandLoader";

export const CARD_RADIUS = "md" as const;

const systemSans = PROFILE_CARD_FONT;

export const appTheme = createTheme({
  fontFamily: systemSans,
  headings: { fontFamily: systemSans },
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

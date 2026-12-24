import { Card, type CardProps } from "@mantine/core";

import classes from "./AppCard.module.css";

type ManagedCardProp =
  | "p"
  | "padding"
  | "px"
  | "py"
  | "pt"
  | "pr"
  | "pb"
  | "pl"
  | "radius"
  | "shadow"
  | "withBorder";

export type AppCardProps = Omit<CardProps, ManagedCardProp> & {
  compact?: boolean;
};

/** Standard page-level card. Fixed 16px (md) padding across all pages and viewports. */
export function AppCard({
  compact = false,
  className,
  ...props
}: AppCardProps) {
  void compact;
  return (
    <Card
      {...props}
      className={
        className
          ? `${classes.card} msh-card-enter ${className}`
          : `${classes.card} msh-card-enter`
      }
      withBorder
      shadow="none"
      p="md"
    />
  );
}

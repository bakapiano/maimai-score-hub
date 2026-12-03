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

/** Standard page-level card. Outer spacing belongs here, not to its content. */
export function AppCard({
  compact = false,
  className,
  ...props
}: AppCardProps) {
  return (
    <Card
      {...props}
      className={className ? `${classes.card} ${className}` : classes.card}
      withBorder
      shadow="none"
      p={compact ? "md" : { base: "md", sm: "lg" }}
    />
  );
}

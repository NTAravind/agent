import { createElement } from 'react';

/**
 * The `lucide-react-native` stub for the component tests.
 *
 * The real package pulls in `react-native-svg`, which needs the native
 * runtime. The icons only need to exist and to carry a `displayName`
 * (the SF Symbols lookup reads it), so a `<span>` is enough.
 */

export type LucideIcon = (props: {
  size?: number;
  color?: string;
  strokeWidth?: number;
  style?: unknown;
}) => unknown;

function icon(name: string): LucideIcon {
  const Component = () => createElement('span', { 'data-icon': name });
  Component.displayName = name;
  return Component as unknown as LucideIcon;
}

export const AlertTriangle = icon('AlertTriangle');
export const ShieldAlert = icon('ShieldAlert');
export const Check = icon('Check');
export const X = icon('X');
export const Activity = icon('Activity');
export const Bell = icon('Bell');
export const ChevronRight = icon('ChevronRight');
export const CircleCheck = icon('CircleCheck');
export const Clock = icon('Clock');
export const FolderOpen = icon('FolderOpen');
export const Inbox = icon('Inbox');
export const Info = icon('Info');
export const ListChecks = icon('ListChecks');
export const MessageSquare = icon('MessageSquare');
export const Search = icon('Search');
export const Trash = icon('Trash');
export const Users = icon('Users');
export const Zap = icon('Zap');

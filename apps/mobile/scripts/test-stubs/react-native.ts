import { createElement, type ReactNode } from 'react';

/**
 * The `react-native` stub for the component tests.
 *
 * React Native cannot be imported in Node (its sources are Flow), so the
 * tests alias `react-native` to this module (see `tsconfig.test.json`).
 * The components render as plain DOM elements, and every `Pressable`
 * records its handler so a test can press a button the way a user does.
 */

export type StubPress = {
  label?: string;
  onPress?: () => void | Promise<void>;
  disabled?: boolean;
};

type Registry = { presses: StubPress[] };

const REGISTRY_KEY = '__mobileComponentTestPresses';

function registry(): Registry {
  const globals = globalThis as unknown as Record<string, Registry | undefined>;
  if (!globals[REGISTRY_KEY]) globals[REGISTRY_KEY] = { presses: [] };
  return globals[REGISTRY_KEY] as Registry;
}

/** Every pressable rendered since the last reset, in render order. */
export function recordedPresses(): StubPress[] {
  return registry().presses;
}

/** Forgets the recorded presses (call before each render). */
export function resetRecordedPresses(): void {
  registry().presses.length = 0;
}

/** The pressable with this accessibility label (the first one). */
export function pressWithLabel(label: string): StubPress {
  const found = registry().presses.find((press) => press.label === label);
  if (!found) {
    const labels = registry().presses.map((press) => press.label).join(', ');
    throw new Error(`No pressable labelled "${label}". Rendered: ${labels}`);
  }
  return found;
}

type StubProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  onPress?: () => void | Promise<void>;
  disabled?: boolean;
  style?: unknown;
};

export const View = ({ children }: StubProps) => createElement('div', null, children);

export const Text = ({ children }: StubProps) => createElement('span', null, children);

export const Pressable = (props: StubProps) => {
  registry().presses.push({
    label: props.accessibilityLabel,
    onPress: props.onPress,
    disabled: props.disabled,
  });
  return createElement(
    'button',
    { 'aria-label': props.accessibilityLabel, disabled: props.disabled },
    props.children,
  );
};

export const ScrollView = ({ children }: StubProps) => createElement('div', null, children);

export const StyleSheet = {
  create: <T,>(styles: T) => styles,
  hairlineWidth: 1,
  flatten: <T,>(style: T) => style,
};

export const Platform = {
  OS: 'android' as const,
  select: <T,>(spec: { android?: T; ios?: T; default?: T }) =>
    spec.android ?? spec.default,
};

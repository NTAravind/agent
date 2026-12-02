import { createElement } from 'react';

/**
 * The `expo-symbols` stub for the component tests.
 *
 * `SymbolIcon` falls back to Lucide on Android and web, so the stub only
 * has to exist — the tests never render an SF Symbol.
 */

export const SymbolView = () => createElement('span', { 'data-symbol': true });
export type SFSymbol = string;

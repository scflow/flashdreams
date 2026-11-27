// SPDX-License-Identifier: Apache-2.0
export function readGamepads(): readonly (Gamepad | null)[] {
  if (globalThis.isSecureContext === false) return [];
  try {
    return navigator.getGamepads?.() ?? [];
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error;
    return [];
  }
}

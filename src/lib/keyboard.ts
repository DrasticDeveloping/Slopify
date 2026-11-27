import { useSyncExternalStore } from "react";

/*
 * Whether this session has seen a hardware keyboard. A touch screen hides the keyboard shortcuts (there's usually no
 * keyboard to use them with), but an iPad or iPhone can have one attached. The on-screen keyboard only types into a
 * text field, so the first key pressed anywhere else can only have come from a real keyboard, and the shortcuts
 * (which already work on touch screens) are shown from then on.
 */
let seen = false;
const listeners = new Set<() => void>();

/** A field the on-screen keyboard types into: its keys say nothing about a hardware keyboard. */
function editable(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return Boolean(el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)));
}

/** Notes the first key pressed outside a text field (exported for tests; the listener below calls it). */
export function noteKeydown(e: KeyboardEvent) {
  // "Process" and "Unidentified" come from input methods composing text, not from a key.
  if (seen || editable(e.target) || e.isComposing || e.key === "Process" || e.key === "Unidentified") return;
  seen = true;
  document.removeEventListener("keydown", noteKeydown, true);
  for (const listener of listeners) listener();
}

// Captured at the document, so the key that opens a menu or the shortcuts ("?") is counted before it's handled.
if (typeof document !== "undefined") document.addEventListener("keydown", noteKeydown, true);

export function hardwareKeyboardSeen() {
  return seen;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-renders once a hardware keyboard is first used. */
export function useHardwareKeyboard() {
  return useSyncExternalStore(subscribe, hardwareKeyboardSeen, () => false);
}

/** Whether keyboard shortcuts are worth offering: anything but a touch screen that has never had a keyboard. */
export function shortcutsUsable(touch = window.matchMedia("(hover: none) and (pointer: coarse)").matches, keyboard = seen) {
  return !touch || keyboard;
}

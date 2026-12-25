import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  previewStreamModifiers,
  type PreviewStreamClient,
  type PreviewStreamControl,
  type PreviewStreamInput,
  type PreviewStreamPointer,
  type PreviewStreamViewport,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import type { PreviewStreamConfiguration, PreviewStreamMessage } from "./preview-stream-document";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

interface PresentationVideo extends HTMLVideoElement {
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture") => void;
  webkitPresentationMode?: string;
}

type WheelInput = Extract<PreviewStreamInput, { type: "wheel" }>;
type MouseInput = Extract<PreviewStreamInput, { type: "mouse" }>;
const mouseButton = (button: number): MouseInput["button"] =>
  button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";

const RESIZE_DEBOUNCE_MS = 150;
// An Android IME can resize the layout viewport before React Native reports the keyboard.
// Waiting longer on a pure height shrink gives that report time to cancel the resize.
const KEYBOARD_GUARD_MS = 700;
const KEYBOARD_FOCUS_RATIO = 0.38;
const TAP_SLOP_PX = 8;
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const WHEEL_LINE_PX = 16;
const SCROLL_REPORT_PX = 24;
const MAX_PIXEL_RATIO = 2;
// Reuse nearby probe answers so a repeat tap opens the keyboard without waiting on the server.
const PROBE_REUSE_PX = 24;
const PROBE_REUSE_MS = 4_000;
// A sentinel makes backspace fire input; Gboard keydown supplies only keyCode 229.
const SENTINEL = "\u200b";
const AGENT_CURSOR_ACTIVE_MS = 700;
const AGENT_CURSOR_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="#fff" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/></svg>';

interface Viewer {
  readonly stop: () => void;
  readonly command: (input: PreviewStreamInput) => void;
  readonly armTouchDrag: () => void;
  readonly togglePictureInPicture: () => void;
  readonly setKeyboard: (height: number) => void;
  readonly showKeyboard: () => void;
  readonly hideKeyboard: () => void;
  readonly resetProbes: () => void;
}

let activeViewer: Viewer | null = null;

export function stop() {
  activeViewer?.stop();
  activeViewer = null;
}

export function command(input: PreviewStreamInput) {
  activeViewer?.command(input);
}

export function armTouchDrag() {
  activeViewer?.armTouchDrag();
}

export function pictureInPicture() {
  activeViewer?.togglePictureInPicture();
}

export function setKeyboard(height: number) {
  activeViewer?.setKeyboard(height);
}

export function showKeyboard() {
  activeViewer?.showKeyboard();
}

export function hideKeyboard() {
  activeViewer?.hideKeyboard();
}

export function resetProbes() {
  activeViewer?.resetProbes();
}

export function start(configuration: PreviewStreamConfiguration) {
  stop();
  const post = (message: PreviewStreamMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge takes one string.
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  };
  const { interactive } = configuration;
  document.body.style.background = configuration.background;
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", configuration.labels.page);
  const agentCursor = document.createElement("div");
  agentCursor.className = "agent-cursor";
  agentCursor.setAttribute("aria-hidden", "true");
  agentCursor.innerHTML = AGENT_CURSOR_SVG;
  container.append(canvas, agentCursor);
  const input = document.createElement("textarea");
  input.setAttribute("aria-label", configuration.labels.pageInput);
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  input.disabled = true;
  document.body.replaceChildren(container, ...(interactive ? [input] : []));

  let stopped = false;
  let streaming = false;
  let viewport: PreviewStreamViewport | null = null;
  let size: { width: number; height: number } | null = null;
  let cap: { width: number; height: number } | null = null;
  let client: PreviewStreamClient | null = null;
  let control: PreviewStreamControl | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelFrame: number | null = null;
  let pendingWheel: WheelInput | null = null;
  let mouseFrame: number | null = null;
  let pendingMouse: MouseInput | null = null;
  let mouseButtons = 0;
  const mouseClicks = { left: 1, middle: 1, right: 1, none: 1 };
  let injectedKeyboardHeight = 0;
  let keyboardHeight = 0;
  let pageKeyboard = false;
  // The container size while no keyboard is up; the remote page keeps this viewport while typing.
  let fullSize: { width: number; height: number } | null = null;
  let pageTap: { x: number; y: number } | null = null;
  let lastFocusRequest = 0;
  let laidOutCanvasWidth = 0;
  let laidOutCanvasHeight = 0;
  let pagePlacement: { left: number; top: number; width: number; height: number } | null = null;
  let probe: {
    readonly x: number;
    readonly y: number;
    editable: boolean | null;
    end: "touching" | "acted" | "late" | "panned";
  } | null = null;
  let probeCache: {
    readonly x: number;
    readonly y: number;
    readonly editable: boolean;
    readonly time: number;
  } | null = null;
  let keySent = false;
  let touchDragArmed = false;
  let drag: PointerEvent | null = null;
  let touch: {
    start: PointerEvent;
    last: PointerEvent;
    readonly startedInPage: boolean;
    panning: boolean;
  } | null = null;
  let lastTap: {
    time: number;
    x: number;
    y: number;
    count: number;
    button: MouseInput["button"];
  } | null = null;

  const reportStatus = (status: "connecting" | "streaming") => {
    streaming = status === "streaming";
    post({ type: "status", status });
  };
  const painter = createPreviewFramePainter(canvas, () => {
    if (canvas.width !== laidOutCanvasWidth || canvas.height !== laidOutCanvasHeight) {
      laidOutCanvasWidth = canvas.width;
      laidOutCanvasHeight = canvas.height;
      layoutPage();
    }
    if (!streaming && !stopped) reportStatus("streaming");
    sendPictureInPictureFrame();
  });
  const send = (message: PreviewStreamInput) => client?.send(message) ?? false;
  const invalidateTaps = () => {
    probe = null;
    probeCache = null;
    pageTap = null;
    lastTap = null;
  };
  const clearInput = () => {
    if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
    if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
    wheelFrame = mouseFrame = null;
    pendingWheel = pendingMouse = null;
    mouseButtons = 0;
    Object.assign(mouseClicks, { left: 1, middle: 1, right: 1, none: 1 });
    probe = probeCache = touch = lastTap = drag = null;
    pageTap = null;
    pageKeyboard = false;
    touchDragArmed = false;
    keySent = false;
    input.value = SENTINEL;
    input.disabled = true;
    input.blur();
    if (interactive) layoutPage();
  };

  const visualKeyboardHeight = () => {
    const vv = window.visualViewport;
    return vv ? Math.max(0, Math.round(window.innerHeight - vv.height)) : 0;
  };
  // iOS and edge-to-edge Android shrink only the visual viewport; React Native reports the IME
  // for layouts that resize the whole WebView.
  const syncKeyboard = () => {
    if (!interactive) return;
    const next = Math.max(injectedKeyboardHeight, visualKeyboardHeight());
    if (next === keyboardHeight) {
      applyViewport();
      layoutPage();
      return;
    }
    const wasOpen = keyboardHeight > 0;
    keyboardHeight = next;
    if (next > 0) {
      if (!wasOpen && resizeTimer !== null) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
    } else {
      pageKeyboard = false;
      pageTap = null;
      scheduleMeasure(RESIZE_DEBOUNCE_MS);
    }
    applyViewport();
    layoutPage();
  };
  const applyViewport = () => {
    if (!interactive) return;
    const vv = window.visualViewport;
    if (keyboardHeight > 0) {
      const height =
        fullSize !== null ? fullSize.height - keyboardHeight : (vv?.height ?? window.innerHeight);
      container.style.top = "0px";
      container.style.height = `${Math.max(1, height)}px`;
      return;
    }
    container.style.top = `${Math.max(0, vv?.offsetTop ?? 0)}px`;
    container.style.height = `${Math.max(1, vv?.height ?? window.innerHeight)}px`;
  };
  // Keep the remote page at its pre-keyboard scale while typing. The local canvas narrows to
  // the visible area and pans the tapped field above the keyboard instead of reflowing the page.
  const layoutPage = () => {
    if (canvas.width === 0 || canvas.height === 0) return;
    const rect = container.getBoundingClientRect();
    const cw = rect.width;
    const ch = rect.height;
    if (cw < 1 || ch < 1) return;
    // A height-cropped container is the keyboard (or an IME resize before RN reports it).
    // Keep the pre-keyboard scale and crop or pan locally instead of reflowing the page.
    const cropped =
      fullSize !== null &&
      (keyboardHeight > 0 ||
        (Math.abs(cw - fullSize.width) <= 1 && ch < fullSize.height - 1));
    const reference = cropped && fullSize !== null ? fullSize : { width: cw, height: ch };
    let scale = Math.min(reference.width / canvas.width, reference.height / canvas.height);
    scale = Math.min(scale, cw / canvas.width);
    const width = canvas.width * scale;
    const height = canvas.height * scale;
    const left = (cw - width) / 2;
    let top = (ch - height) / 2;
    if (cropped && height > ch) {
      if (keyboardHeight > 0 && pageKeyboard && pageTap !== null && viewport !== null) {
        const previousTop = pagePlacement?.top ?? 0;
        const previousHeight = pagePlacement?.height ?? height;
        const screenY = previousTop + (pageTap.y / viewport.height) * previousHeight;
        if (screenY < 0 || screenY > ch * 0.82) {
          const anchorY = (pageTap.y / viewport.height) * height;
          top = Math.min(0, Math.max(ch - height, ch * KEYBOARD_FOCUS_RATIO - anchorY));
        } else {
          top = Math.min(0, Math.max(ch - height, previousTop));
        }
      } else {
        const previousTop = pagePlacement?.top ?? 0;
        top = Math.min(0, Math.max(ch - height, previousTop));
      }
    }
    if (
      pagePlacement !== null &&
      pagePlacement.left === left &&
      pagePlacement.top === top &&
      pagePlacement.width === width &&
      pagePlacement.height === height
    ) {
      return;
    }
    pagePlacement = { left, top, width, height };
    canvas.style.left = `${left}px`;
    canvas.style.top = `${top}px`;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  };
  const focusInput = (force = false) => {
    if (!interactive || control?.controller !== "you") return;
    const now = performance.now();
    if (
      document.activeElement === input &&
      (force || (keyboardHeight === 0 && now - lastFocusRequest > 600))
    ) {
      input.blur();
    }
    input.focus({ preventScroll: true });
    lastFocusRequest = now;
  };
  const blurPageInput = () => {
    pageTap = null;
    input.blur();
    post({ type: "pageBlur" });
  };

  const connect = () => {
    if (client) reportStatus("connecting");
    client?.stop();
    control = null;
    clearInput();
    if (!cap || stopped) return;
    const next = createPreviewStreamClient(
      {
        access: configuration.access,
        threadId: configuration.threadId,
        tabId: configuration.tabId,
        maxWidth: cap.width,
        maxHeight: cap.height,
        interactive,
      },
      {
        onFrame: (jpeg) => painter.paint(jpeg),
        onPointer: showAgentCursor,
        onClipboard: (text) => post({ type: "clipboard", text }),
        onDownload: (download) => post({ type: "download", ...download }),
        onFileChooser: (chooser) => post({ type: "fileChooser", chooser }),
        onSelectMenu: (menu) => post({ type: "selectMenu", menu }),
        onViewport: (page) => {
          if (viewport?.width === page.width && viewport.height === page.height) return;
          viewport = page;
          post({ type: "viewport", width: page.width, height: page.height });
          layoutPage();
        },
        onProbe: (result) => {
          if (control?.controller !== "you") return;
          const current = probe;
          if (!current || current.x !== result.x || current.y !== result.y) return;
          if (current.end === "panned") {
            probe = null;
            return;
          }
          probeCache = {
            x: current.x,
            y: current.y,
            editable: result.editable,
            time: performance.now(),
          };
          if (current.end === "touching") {
            current.editable = result.editable;
            return;
          }
          probe = null;
          if (current.end === "acted" && current.editable === result.editable) return;
          if (result.editable) focusInput();
          else blurPageInput();
        },
        onControl: (nextControl) => {
          const previous = control;
          control = nextControl;
          if (previous?.controller !== nextControl.controller) invalidateTaps();
          // An HTTP challenge can pause the page before it draws the first frame.
          if (nextControl.dialog?.type === "auth" && !streaming && !stopped)
            reportStatus("streaming");
          post({ type: "control", ...nextControl });
          if (nextControl.controller === "you") agentCursor.style.opacity = "0";
          if (nextControl.controller !== "you") clearInput();
          else {
            input.disabled = !interactive;
            if (interactive && size && previous?.controller !== "you")
              next.send({ type: "resize", ...size });
          }
        },
        onConnectedChange: (connected) => {
          if (!connected) {
            control = null;
            clearInput();
            if (streaming) reportStatus("connecting");
            return;
          }
        },
        onUnauthorized: () => post({ type: "unauthorized" }),
        onGone: () => post({ type: "gone" }),
        onHostSetup: (setup) => post({ type: "hostSetup", ...setup }),
        onUnavailable: (reason) => post({ type: "status", status: "error", detail: reason }),
      },
    );
    client = next;
  };

  const measure = () => {
    resizeTimer = null;
    if (keyboardHeight > 0 && size !== null) return;
    const rect = container.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
    if (keyboardHeight === 0 && interactive) fullSize = next;
    if (interactive) layoutPage();
    if (size?.width === next.width && size.height === next.height) return;
    size = next;
    invalidateTaps();
    if (interactive) send({ type: "resize", ...next });
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const side = Math.max(next.width, next.height);
    const width = Math.round((interactive ? next.width : side) * ratio);
    const height = Math.round((interactive ? next.height : side) * ratio);
    if (cap && cap.width >= width && cap.height >= height) return;
    cap = { width: Math.max(width, cap?.width ?? 0), height: Math.max(height, cap?.height ?? 0) };
    // Reconnecting makes this a new viewer and drops the control it holds; older servers need it.
    if (!client?.setFrameCap(cap.width, cap.height)) connect();
  };
  const scheduleMeasure = (delay: number) => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(measure, delay);
  };
  const observer = new ResizeObserver(() => {
    layoutPage();
    const rect = container.getBoundingClientRect();
    const nextWidth = Math.round(rect.width);
    const nextHeight = Math.round(rect.height);
    if (size === null) scheduleMeasure(0);
    else if (nextWidth === size.width && nextHeight < size.height)
      scheduleMeasure(KEYBOARD_GUARD_MS);
    else scheduleMeasure(RESIZE_DEBOUNCE_MS);
  });
  observer.observe(container);

  // iOS and edge-to-edge Android shrink only the visual viewport for the keyboard.
  const visualViewport = window.visualViewport;
  const followVisualViewport = () => {
    if (!interactive) return;
    syncKeyboard();
  };
  if (interactive) {
    visualViewport?.addEventListener("resize", followVisualViewport);
    visualViewport?.addEventListener("scroll", followVisualViewport);
    window.addEventListener("resize", followVisualViewport);
    applyViewport();
  }

  let agentCursorTimer: ReturnType<typeof setTimeout> | null = null;
  const showAgentCursor = (pointer: PreviewStreamPointer) => {
    if (!viewport || canvas.width === 0 || canvas.height === 0 || control?.controller === "you")
      return;
    const rect = canvas.getBoundingClientRect();
    const box = container.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    const left = rect.left - box.left + (pointer.x * rect.width) / viewport.width;
    const top = rect.top - box.top + (pointer.y * rect.height) / viewport.height;
    agentCursor.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    agentCursor.style.opacity = "1";
    if (pointer.phase === "click") {
      agentCursor.querySelector(".ping")?.remove();
      const ping = document.createElement("span");
      ping.className = "ping";
      agentCursor.prepend(ping);
    }
    if (agentCursorTimer !== null) clearTimeout(agentCursorTimer);
    agentCursorTimer = setTimeout(() => {
      agentCursor.style.opacity = control?.controller === "agent" ? "0.35" : "0";
    }, AGENT_CURSOR_ACTIVE_MS);
  };

  const pagePoint = (clientX: number, clientY: number, clamp: boolean) => {
    if (!viewport || canvas.width === 0 || canvas.height === 0 || control?.controller !== "you")
      return null;
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const scale = viewport.width / rect.width;
    const x = (clientX - rect.left) * scale;
    const y = (clientY - rect.top) * (viewport.height / rect.height);
    const inside = x >= 0 && y >= 0 && x <= viewport.width && y <= viewport.height;
    if (!inside && !clamp) return null;
    return {
      x: Math.min(Math.max(x, 0), viewport.width),
      y: Math.min(Math.max(y, 0), viewport.height),
      scale,
    };
  };

  let scrolled = 0;
  const flushWheel = () => {
    if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
    wheelFrame = null;
    const wheel = pendingWheel;
    pendingWheel = null;
    if (!wheel) return;
    send(wheel);
    // The app shrinks its bar while the page scrolls down, so it only needs the direction.
    scrolled =
      Math.sign(scrolled) === Math.sign(wheel.deltaY) ? scrolled + wheel.deltaY : wheel.deltaY;
    if (Math.abs(scrolled) < SCROLL_REPORT_PX) return;
    post({ type: "scroll", direction: scrolled > 0 ? "down" : "up" });
    scrolled = 0;
  };
  const queueWheel = (point: { x: number; y: number }, deltaX: number, deltaY: number) => {
    pendingWheel = {
      type: "wheel",
      x: point.x,
      y: point.y,
      deltaX: (pendingWheel?.deltaX ?? 0) + deltaX,
      deltaY: (pendingWheel?.deltaY ?? 0) + deltaY,
      modifiers: 0,
    };
    wheelFrame ??= requestAnimationFrame(flushWheel);
  };

  const flushMouse = () => {
    if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
    mouseFrame = null;
    if (pendingMouse) send(pendingMouse);
    pendingMouse = null;
  };
  const countClick = (event: PointerEvent, button: MouseInput["button"]) => {
    const last = lastTap;
    const count =
      last &&
      last.button === button &&
      event.timeStamp - last.time < MULTI_CLICK_MS &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < MULTI_CLICK_SLOP_PX
        ? last.count + 1
        : 1;
    lastTap = { time: event.timeStamp, x: event.clientX, y: event.clientY, count, button };
    return count;
  };
  const mouseInput = (
    event: PointerEvent,
    point: { x: number; y: number },
    action: MouseInput["action"],
    button: MouseInput["button"],
    buttons = event.buttons,
    clickCount = mouseClicks[button],
  ): MouseInput => ({
    type: "mouse",
    action,
    x: point.x,
    y: point.y,
    button,
    buttons,
    clickCount,
    modifiers: previewStreamModifiers(event),
  });
  const onPointerDown = (event: PointerEvent) => {
    if (control?.controller !== "you") return;
    if (!event.isPrimary || drag !== null) return;
    event.preventDefault();
    if (event.pointerType !== "touch") {
      const point = pagePoint(event.clientX, event.clientY, false);
      if (!point) return;
      container.setPointerCapture(event.pointerId);
      focusInput();
      flushMouse();
      flushWheel();
      mouseButtons = event.buttons & 7;
      const button = mouseButton(event.button);
      mouseClicks[button] = countClick(event, button);
      send(mouseInput(event, point, "down", button));
      return;
    }
    const point = pagePoint(event.clientX, event.clientY, false);
    if (point && touchDragArmed && mouseButtons === 0) {
      touchDragArmed = false;
      drag = event;
      probe = null;
      container.setPointerCapture(event.pointerId);
      flushMouse();
      flushWheel();
      send(mouseInput(event, point, "down", "left", 1, 1));
      return;
    }
    touch = { start: event, last: event, startedInPage: point !== null, panning: false };
    if (!point) {
      probe = null;
      return;
    }
    const cached = probeCache;
    const reuse =
      cached !== null &&
      performance.now() - cached.time < PROBE_REUSE_MS &&
      Math.hypot(point.x - cached.x, point.y - cached.y) <= PROBE_REUSE_PX;
    probe = {
      x: point.x,
      y: point.y,
      editable: reuse ? cached.editable : null,
      end: "touching",
    };
    send({ type: "probe", x: point.x, y: point.y });
  };
  const onPointerMove = (event: PointerEvent) => {
    if (control?.controller !== "you") return;
    if (event.pointerType !== "touch") {
      const point = pagePoint(event.clientX, event.clientY, mouseButtons !== 0);
      if (!point) return;
      // Chorded presses and releases arrive as pointermove while another button is held.
      const changed = mouseButtons ^ (event.buttons & 7);
      if (mouseButtons !== 0 && changed !== 0) {
        flushMouse();
        flushWheel();
        for (const bit of [1, 2, 4]) {
          if (!(changed & bit)) continue;
          const button = bit === 1 ? "left" : bit === 2 ? "right" : "middle";
          const down = (event.buttons & bit) !== 0;
          mouseButtons ^= bit;
          if (down) mouseClicks[button] = countClick(event, button);
          send(mouseInput(event, point, down ? "down" : "up", button, mouseButtons));
        }
      }
      const button =
        mouseButtons & 1
          ? "left"
          : mouseButtons & 2
            ? "right"
            : mouseButtons & 4
              ? "middle"
              : "none";
      pendingMouse = mouseInput(event, point, "move", button, event.buttons, 0);
      mouseFrame ??= requestAnimationFrame(flushMouse);
      return;
    }
    if (drag?.pointerId === event.pointerId) {
      drag = event;
      const point = pagePoint(event.clientX, event.clientY, true);
      if (point) {
        pendingMouse = mouseInput(event, point, "move", "left", 1, 0);
        mouseFrame ??= requestAnimationFrame(flushMouse);
      }
      return;
    }
    if (!touch || touch.start.pointerId !== event.pointerId) return;
    if (
      !touch.panning &&
      Math.hypot(event.clientX - touch.start.clientX, event.clientY - touch.start.clientY) <
        TAP_SLOP_PX
    ) {
      return;
    }
    if (!touch.panning) {
      invalidateTaps();
      if (!pageKeyboard) post({ type: "pageBlur" });
    }
    touch.panning = true;
    const point = pagePoint(event.clientX, event.clientY, true);
    if (point) {
      queueWheel(
        point,
        (touch.last.clientX - event.clientX) * point.scale,
        (touch.last.clientY - event.clientY) * point.scale,
      );
    }
    touch.last = event;
  };
  const releaseMouse = (event: PointerEvent, cancelled: boolean) => {
    let buttons = mouseButtons;
    if (buttons === 0) return;
    mouseButtons = cancelled ? 0 : event.buttons & 7;
    flushMouse();
    flushWheel();
    const point = pagePoint(event.clientX, event.clientY, true);
    if (!point) return;
    for (const bit of [1, 2, 4]) {
      if (!(buttons & bit) || (mouseButtons & bit) !== 0) continue;
      buttons &= ~bit;
      const button = bit === 1 ? "left" : bit === 2 ? "right" : "middle";
      send(mouseInput(event, point, "up", button, buttons));
    }
  };
  const endDrag = (event: PointerEvent) => {
    const last = drag;
    drag = null;
    flushMouse();
    const point = pagePoint(event.clientX, event.clientY, true);
    if (!point) return;
    if (last && (event.clientX !== last.clientX || event.clientY !== last.clientY)) {
      send(mouseInput(event, point, "move", "left", 1, 0));
    }
    send(mouseInput(event, point, "up", "left", 0, 1));
  };
  const onPointerEnd = (event: PointerEvent) => {
    const cancelled = event.type === "pointercancel";
    if (event.pointerType !== "touch") {
      releaseMouse(event, cancelled);
      return;
    }
    if (drag?.pointerId === event.pointerId) {
      endDrag(cancelled ? drag : event);
      return;
    }
    const ended = touch;
    if (!ended || ended.start.pointerId !== event.pointerId) return;
    touch = null;
    const answered = probe;
    // A release can land past the slop with no pointermove before it.
    const moved =
      Math.hypot(event.clientX - ended.start.clientX, event.clientY - ended.start.clientY) >=
      TAP_SLOP_PX;
    if (cancelled || ended.panning || moved) {
      if (answered) answered.end = "panned";
      return;
    }
    if (!ended.startedInPage) {
      blurPageInput();
      return;
    }
    const point = pagePoint(event.clientX, event.clientY, false);
    if (!point) return;
    pageTap = { x: point.x, y: point.y };
    if (answered?.editable === true) focusInput();
    else if (answered?.editable === false) blurPageInput();
    if (answered) answered.end = answered.editable === null ? "late" : "acted";
    flushWheel();
    const clickCount = countClick(event, "left");
    const at = { x: point.x, y: point.y, modifiers: 0 };
    send({ type: "mouse", action: "move", ...at, button: "none", buttons: 0, clickCount: 0 });
    send({ type: "mouse", action: "down", ...at, button: "left", buttons: 1, clickCount });
    send({ type: "mouse", action: "up", ...at, button: "left", buttons: 0, clickCount });
  };
  const onWheel = (event: WheelEvent) => {
    const point = pagePoint(event.clientX, event.clientY, false);
    if (!point) return;
    event.preventDefault();
    invalidateTaps();
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? WHEEL_LINE_PX
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? (viewport?.height ?? 0)
          : 1;
    queueWheel(point, event.deltaX * unit, event.deltaY * unit);
  };
  const preventDefault = (event: Event) => event.preventDefault();

  const onKey = (action: "down" | "up", event: KeyboardEvent) => {
    if (control?.controller !== "you") return;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process" ||
      event.key === "Unidentified"
    ) {
      return;
    }
    const shortcut = event.ctrlKey || event.metaKey;
    if (shortcut && event.key.toLowerCase() === "v") return;
    if (event.shiftKey && event.key === "Insert") return;
    // Enter carries "\r" like Puppeteer's key table, so forms submit and textareas break lines.
    const text = shortcut
      ? undefined
      : [...event.key].length === 1
        ? event.key
        : event.key === "Enter"
          ? "\r"
          : undefined;
    send({
      type: "key",
      action,
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ...(action === "down" && text !== undefined ? { text } : {}),
      modifiers: previewStreamModifiers(event),
    });
    // Some Android keyboards edit the textarea even when keydown is prevented.
    keySent =
      action === "down" &&
      !shortcut &&
      (text !== undefined || event.key === "Backspace" || event.key === "Delete");
    if (!shortcut) event.preventDefault();
  };
  const resetInput = () => {
    input.value = SENTINEL;
    input.setSelectionRange(SENTINEL.length, SENTINEL.length);
  };
  const pressKey = (key: "Backspace" | "Delete", keyCode: number) => {
    for (const action of ["down", "up"] as const) {
      send({ type: "key", action, key, code: key, keyCode, modifiers: 0 });
    }
  };
  const onInput = (event: Event) => {
    if (event instanceof InputEvent && event.isComposing) return;
    const inputType = event instanceof InputEvent ? event.inputType : "";
    if (keySent) keySent = false;
    else if (inputType === "deleteContentBackward") pressKey("Backspace", 8);
    else if (inputType === "deleteContentForward") pressKey("Delete", 46);
    else {
      const value = input.value;
      const text = value.startsWith(SENTINEL) ? value.slice(SENTINEL.length) : value;
      if (text) send({ type: "text", text });
    }
    resetInput();
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    const text = event.data.startsWith(SENTINEL) ? event.data.slice(SENTINEL.length) : event.data;
    if (text) send({ type: "text", text });
    resetInput();
  };
  const onBlur = () => {
    if (drag) endDrag(drag);
    touchDragArmed = false;
    probe = null;
    pageKeyboard = false;
    layoutPage();
  };

  if (interactive) {
    window.addEventListener("blur", onBlur);
    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerEnd);
    container.addEventListener("pointercancel", onPointerEnd);
    container.addEventListener("wheel", onWheel, { passive: false });
    container.addEventListener("mousedown", preventDefault);
    container.addEventListener("contextmenu", preventDefault);
    input.addEventListener("keydown", (event) => onKey("down", event));
    input.addEventListener("keyup", (event) => onKey("up", event));
    input.addEventListener("input", onInput);
    input.addEventListener("compositionend", onCompositionEnd);
    input.addEventListener("focus", () => {
      pageKeyboard = true;
      resetInput();
      layoutPage();
      post({ type: "pageFocus" });
    });
    input.addEventListener("blur", () => {
      pageKeyboard = false;
      layoutPage();
    });
    // Copying the input would put its sentinel on this device's clipboard.
    input.addEventListener("copy", preventDefault);
    input.addEventListener("cut", preventDefault);
    resetInput();
  }

  // WebKit reports no support on a video that has not loaded yet; check the prototype.
  const videoPrototype: PresentationVideo = HTMLVideoElement.prototype;
  const pictureInPictureSupported =
    interactive &&
    typeof canvas.captureStream === "function" &&
    typeof CanvasCaptureMediaStreamTrack === "function" &&
    ((document.pictureInPictureEnabled === true &&
      typeof videoPrototype.requestPictureInPicture === "function") ||
      typeof videoPrototype.webkitSetPresentationMode === "function");
  // WebKit revokes activation after return; start picture in picture before awaiting. Prepare paused video before the tap.
  let video: PresentationVideo | null = null;
  let track: CanvasCaptureMediaStreamTrack | null = null;
  const pictureInPictureActive = () =>
    video !== null &&
    (document.pictureInPictureElement === video ||
      video.webkitPresentationMode === "picture-in-picture");
  const reportPictureInPicture = (detail?: string) =>
    post({
      type: "pictureInPicture",
      supported: pictureInPictureSupported,
      active: pictureInPictureActive(),
      ...(detail ? { detail } : {}),
    });
  // Called after each paint. A frame drawn before the player attached is lost, so retry.
  const sendPictureInPictureFrame = () => {
    if (video && (video.readyState === HTMLMediaElement.HAVE_NOTHING || pictureInPictureActive())) {
      track?.requestFrame();
    }
  };
  if (pictureInPictureSupported) {
    const stream = canvas.captureStream(0);
    const [captured] = stream.getVideoTracks();
    const element: PresentationVideo = document.createElement("video");
    element.muted = true;
    element.playsInline = true;
    // Under the canvas at full size: WebKit pauses muted video it considers off screen.
    element.srcObject = stream;
    for (const name of [
      "enterpictureinpicture",
      "leavepictureinpicture",
      "webkitpresentationmodechanged",
    ]) {
      element.addEventListener(name, () => {
        if (!pictureInPictureActive()) element.pause();
        reportPictureInPicture();
      });
    }
    container.prepend(element);
    canvas.style.background = configuration.background;
    video = element;
    track = captured instanceof CanvasCaptureMediaStreamTrack ? captured : null;
  }
  const togglePictureInPicture = () => {
    const element = video;
    if (!element) return;
    if (pictureInPictureActive()) {
      if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
      else element.webkitSetPresentationMode?.("inline");
      return;
    }
    if (element.readyState === HTMLMediaElement.HAVE_NOTHING) {
      reportPictureInPicture(configuration.labels.pictureInPictureNotReady);
      return;
    }
    // The page may have changed since the video's last frame. WebKit captures only on a draw.
    track?.requestFrame();
    canvas.getContext("2d")?.drawImage(canvas, 0, 0);
    const fail = (error: unknown) => {
      element.pause();
      reportPictureInPicture(
        error instanceof Error ? error.message : configuration.labels.pictureInPictureUnavailable,
      );
    };
    if (document.pictureInPictureEnabled) {
      const entering = element.requestPictureInPicture();
      void Promise.all([entering, element.play()]).catch(fail);
    } else {
      element.webkitSetPresentationMode?.("picture-in-picture");
      void element.play().catch(fail);
    }
  };

  activeViewer = {
    stop: () => {
      stopped = true;
      observer.disconnect();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", followVisualViewport);
      visualViewport?.removeEventListener("resize", followVisualViewport);
      visualViewport?.removeEventListener("scroll", followVisualViewport);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
      if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
      if (agentCursorTimer !== null) clearTimeout(agentCursorTimer);
      painter.stop();
      client?.stop();
      client = null;
      track?.stop();
      if (video) video.srcObject = null;
    },
    command: (message) => {
      probe = null;
      if (
        message.type === "navigate" ||
        message.type === "history" ||
        message.type === "reload" ||
        message.type === "stopLoading"
      ) {
        invalidateTaps();
      }
      send(message);
    },
    armTouchDrag: () => {
      if (control?.controller === "you") touchDragArmed = true;
    },
    togglePictureInPicture,
    setKeyboard: (height) => {
      if (!interactive) return;
      const next = Number.isFinite(height) ? Math.max(0, Math.round(height)) : 0;
      if (injectedKeyboardHeight === next) return;
      injectedKeyboardHeight = next;
      syncKeyboard();
    },
    showKeyboard: () => {
      focusInput(true);
    },
    hideKeyboard: () => {
      input.blur();
    },
    resetProbes: () => {
      probe = null;
      invalidateTaps();
    },
  };
  window.addEventListener("pagehide", stop, { once: true });
  reportStatus("connecting");
  if (interactive) reportPictureInPicture();
}

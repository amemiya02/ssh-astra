import { LigaturesAddon } from "@xterm/addon-ligatures";
import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal as XTerm } from "@xterm/xterm";
import { showToast } from "@/features/toasts/toastStore";
import { onWindowReturn } from "@/lib/ipc/windows";

/** Context losses this close together are one incident: a GPU reset takes every shown Terminal's at once. */
const incidentGap = 1_000;
/** Up to `rebuildLimit` incidents within this long are rebuilt; one more ends acceleration for the run. */
const lossWindow = 60_000;
const rebuildLimit = 2;

interface Renderer {
  /** WebGL is loaded only while shown: hidden Terminals hold no graphics context. */
  setVisible(visible: boolean): void;
  setLigatures(ligatures: boolean): void;
  dispose(): void;
}

/**
 * Graphics acceleration for the whole app run. A lost context is rebuilt, but a third incident within a
 * minute turns acceleration off for every Terminal until the app restarts, said once by a toast.
 */
const acceleration = {
  on: true,
  incidents: [] as number[],
  renderers: new Set<{ dropWebgl(): void; refreshGlyphs(): void }>(),
  /** Records a context loss; whether the Terminal may build a new one. */
  lost(): boolean {
    if (!this.on) return false;
    const now = Date.now();
    const last = this.incidents.at(-1);
    if (last !== undefined && now - last >= 0 && now - last < incidentGap) return true;
    this.incidents = [...this.incidents.filter((time) => now - time >= 0 && now - time < lossWindow), now];
    if (this.incidents.length <= rebuildLimit) return true;
    this.on = false;
    this.renderers.forEach((renderer) => renderer.dropWebgl());
    showToast((t) => t("terminal.renderer.fallback"));
    return false;
  },
};

let stopWindowWatch: (() => void) | undefined;

/** A Window back from the background or a full-screen change can hold a corrupt glyph texture. */
function watchWindow() {
  const refresh = () => acceleration.renderers.forEach((renderer) => renderer.refreshGlyphs());
  const onVisibility = () => { if (document.visibilityState === "visible") refresh(); };
  document.addEventListener("visibilitychange", onVisibility);
  const stopWindow = onWindowReturn(refresh);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    stopWindow();
  };
}

/**
 * Ligatures (if wanted), then WebGL while the Terminal is shown: the WebGL atlas must be built after the
 * ligatures addon sets its font features. Either can fail; xterm's own renderer is slower but correct,
 * and a font without ligatures simply shows none. Swapping renderers keeps every decoration, since
 * xterm holds them apart from the renderer that draws them.
 */
export function attachTerminalRenderer(xterm: XTerm, options: { ligatures: boolean; visible: boolean }): Renderer {
  let { ligatures, visible } = options;
  let ligaturesAddon: LigaturesAddon | undefined;
  let webgl: WebglAddon | undefined;

  const dropWebgl = () => {
    const addon = webgl;
    webgl = undefined;
    addon?.dispose();
  };
  const loadWebgl = () => {
    if (webgl || !visible || !acceleration.on) return;
    let addon: WebglAddon | undefined;
    try {
      addon = new WebglAddon();
      const loaded = addon;
      loaded.onContextLoss(() => {
        if (webgl !== loaded) return;
        dropWebgl();
        if (acceleration.lost()) loadWebgl();
      });
      xterm.loadAddon(loaded);
      webgl = loaded;
    } catch {
      // WebGL unavailable: xterm's own renderer takes over. The next show tries again.
      addon?.dispose();
    }
  };
  const loadLigatures = () => {
    if (!ligatures) return;
    try {
      const addon = new LigaturesAddon();
      xterm.loadAddon(addon);
      ligaturesAddon = addon;
    } catch {
      // No font access: plain glyphs.
    }
  };

  const renderer = { dropWebgl, refreshGlyphs: () => webgl?.clearTextureAtlas() };
  acceleration.renderers.add(renderer);
  stopWindowWatch ??= watchWindow();
  loadLigatures();
  loadWebgl();

  return {
    setVisible(next) {
      visible = next;
      if (visible) loadWebgl();
      else dropWebgl();
    },
    setLigatures(next) {
      if (next === ligatures) return;
      ligatures = next;
      dropWebgl();
      ligaturesAddon?.dispose();
      ligaturesAddon = undefined;
      loadLigatures();
      loadWebgl();
    },
    dispose() {
      dropWebgl();
      ligaturesAddon?.dispose();
      acceleration.renderers.delete(renderer);
      if (acceleration.renderers.size === 0) {
        stopWindowWatch?.();
        stopWindowWatch = undefined;
      }
    },
  };
}

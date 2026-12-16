import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

const AUTO_KEY = "vram_purge_auto";
const AUTO_OPTIONS = ["off", "soft", "deep"] as const;
type AutoMode = (typeof AUTO_OPTIONS)[number];

interface PurgeSnapshot {
  used_gb?: number | null;
  error?: string;
}

interface PurgeResponse {
  before?: PurgeSnapshot[];
  after?: PurgeSnapshot[];
  backend?: string;
  context_reset?: [string, string];
  driver?: { free_gb: number; total_gb: number };
}

function formatUsed(snap?: PurgeSnapshot[]): string {
  if (!snap || !snap.length) return "?";
  const d = snap[0];
  if (d.used_gb != null) return `${d.used_gb} GB`;
  return d.error ? `error: ${d.error}` : "?";
}

async function purgeVRAM(deep: boolean, silent: boolean): Promise<void> {
  const label = deep ? "Purge VRAM (deep)" : "Purge VRAM";
  const detail = deep
    ? "This unloads all models AND destroys the CUDA context, so ComfyUI is fully out of VRAM. The context is re-created on the next generation."
    : "This unloads all models and frees cached VRAM. The CUDA context (a few hundred MB) stays resident.";
  if (!silent && !window.confirm(`${label}\n\n${detail}`)) return;

  try {
    let res = await api.fetchApi("/vram_purge/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deep }),
    });
    if (res && typeof res.json === "function") {
      res = await res.json();
    }
    const data = res as PurgeResponse;
    console.log("VRAM purge response:", data);

    if (silent) {
      console.log(`Auto-purge done. Used: ${formatUsed(data.before)} -> ${formatUsed(data.after)}`);
      return;
    }

    const lines = [
      "Purged VRAM.",
      `Backend: ${data.backend || "?"}`,
      `Used: ${formatUsed(data.before)} -> ${formatUsed(data.after)}`,
    ];
    if (data.context_reset) {
      lines.push(`Context reset: ${data.context_reset[1]}`);
    }
    if (data.driver) {
      lines.push(`Driver free: ${data.driver.free_gb} / ${data.driver.total_gb} GB`);
    }
    if ((!data.before || !data.before.length) && (!data.after || !data.after.length)) {
      lines.push("(no device snapshot) raw: " + JSON.stringify(data));
    }
    window.alert(lines.join("\n"));
  } catch (e) {
    console.error("VRAM purge failed:", e);
    if (!silent) window.alert(`VRAM purge failed: ${e}`);
  }
}

app.registerExtension({
  name: "VRAMPurge.Purge",
  commands: [
    {
      id: "VRAMPurge.Purge",
      label: "Purge VRAM",
      menubarLabel: "Purge VRAM",
      icon: "pi pi-trash",
      function: () => purgeVRAM(false, false),
    },
    {
      id: "VRAMPurge.PurgeDeep",
      label: "Purge VRAM (deep)",
      menubarLabel: "Purge VRAM (deep)",
      icon: "pi pi-trash",
      function: () => purgeVRAM(true, false),
    },
  ],
  menuCommands: [
    {
      path: [],
      commands: ["VRAMPurge.Purge", "VRAMPurge.PurgeDeep"],
    },
  ],
});

// --- Auto-purge on queue drain (event-driven, zero polling) ---
//
// ComfyUI's server broadcasts a `status` websocket event on every queue
// transition (prompt added, popped, completed, wiped, deleted) with payload
// { status: { exec_info: { queue_remaining: N } } }. queue_remaining counts
// queued + currently running items, so a >0 -> 0 transition is exactly
// "the queue has fully drained". We listen for that instead of polling /queue.

function getAutoMode(): AutoMode {
  const v = localStorage.getItem(AUTO_KEY);
  return AUTO_OPTIONS.includes(v as AutoMode) ? (v as AutoMode) : "off";
}

let autoSel: HTMLSelectElement | null = null;
let purging = false;
let prevRemaining: number | null = null;

function ensureAutoPurgeUI(): void {
  if (autoSel && autoSel.isConnected) return;
  const anchor = document.querySelector('[data-testid="queue-button"]');
  if (!anchor || !anchor.parentElement) return;
  if (!autoSel) {
    autoSel = document.createElement("select");
    autoSel.dataset.vramAuto = "true";
    autoSel.title = "Auto purge VRAM when queue completes";
    autoSel.style.cssText =
      "margin-left:8px;padding:2px 4px;border-radius:4px;border:1px solid #555;background:#333;color:#eee;font-size:11px;";
    for (const opt of AUTO_OPTIONS) {
      const o = document.createElement("option");
      o.value = opt;
      o.textContent = "Purge: " + opt;
      autoSel.appendChild(o);
    }
    autoSel.value = getAutoMode();
    autoSel.addEventListener("change", () => {
      localStorage.setItem(AUTO_KEY, autoSel?.value ?? "off");
    });
  }
  // Re-insert if ComfyUI re-rendered the top bar and dropped us.
  anchor.parentElement.appendChild(autoSel);
}

function onQueueStatus(e: Event): void {
  const detail = (e as CustomEvent).detail as
    | { exec_info?: { queue_remaining?: unknown }; status?: { exec_info?: { queue_remaining?: unknown } } }
    | undefined;
  // The new ComfyUI frontend dispatches detail as the inner status object
  // (t.data.status); older builds wrapped it as { status: ... }. Accept both.
  const n =
    detail?.exec_info?.queue_remaining ??
    detail?.status?.exec_info?.queue_remaining ??
    (detail as { data?: { exec_info?: { queue_remaining?: unknown }; status?: { exec_info?: { queue_remaining?: unknown } } } })?.data?.exec_info?.queue_remaining ??
    (detail as { data?: { exec_info?: { queue_remaining?: unknown }; status?: { exec_info?: { queue_remaining?: unknown } } } })?.data?.status?.exec_info?.queue_remaining;
  if (typeof n !== "number") {
    console.debug("vram auto: status detail without queue_remaining", detail);
    return;
  }
  console.debug("vram auto: queue_remaining", n, "prev", prevRemaining);
  const wasNonEmpty = prevRemaining !== null && prevRemaining > 0;
  prevRemaining = n;
  if (!wasNonEmpty || n !== 0) return;
  if (document.hidden) return;
  const mode = getAutoMode();
  if (mode === "off" || purging) return;
  purging = true;
  purgeVRAM(mode === "deep", true).finally(() => {
    purging = false;
  });
}

ensureAutoPurgeUI();
// Re-anchor the select when ComfyUI re-renders the top bar. Handler is O(1):
// one isConnected read per mutation batch.
new MutationObserver(() => {
  if (autoSel && autoSel.isConnected) return;
  ensureAutoPurgeUI();
}).observe(document.body, { childList: true, subtree: true });

if (typeof api.addEventListener === "function") {
  api.addEventListener("status", onQueueStatus);
}

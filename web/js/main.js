import { app } from "/scripts/app.js";
import { ComfyWidgets } from "/scripts/widgets.js";
import { registerSettings, refreshAvailableFiles, settingValues, persistSetting, isComfyThemeLight, logDebug } from "./settings.js";
import { TagCompleteEngine } from "./autocomplete.js";
import { formatTextareaOnBlur, setupFormattingControllerNodeHooks, isKeepUnderscoresTextarea, getNodeForFormattingElement, syncFormattingControllerWidgetState } from "./auto-formatter.js";
import { setupPromptExpansionInterceptor } from "./prompt-expander.js";
import { attachHotkeysToTextarea } from "./hotkeys.js";
import { setupDictionariesControllerComponent, setupDictionariesControllerNodeHooks, isDictionariesControllerTextarea, getNodeForDictionariesElement, syncDictionariesControllerWidgetState } from "./dictionaries-controller.js";
import { refreshCivitaiHost, fetchLMSyntaxFormat } from "./lora-manager-provider.js";

const extensionId = "ComfyUI.AutocompletePlusPlus";
const extensionName = "Autocomplete++";

const attachedElements = new WeakSet();
let engine = null;

export function getTagCompleteEngine() {
    return engine;
}

function loadCSS(url) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = url;
    document.head.appendChild(link);
}

export function isNodeDefaultExcluded(node) {
    if (!node) return false;
    const nodeType = String(node.type || node.comfyClass || "").trim().toLowerCase();
    if (nodeType === "note") return true;
    return false;
}

export function isNodeIgnored(node) {
    if (!node) return false;
    const rawList = settingValues.ignoredNodeTypes || "";
    const patterns = rawList
        .split(/[,\n]/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

    if (patterns.length === 0) return false;

    const nodeType = String(node.type || node.comfyClass || "").toLowerCase();
    if (!nodeType) return false;

    return patterns.some(pattern => nodeType.includes(pattern));
}

export function toggleIgnoredNodeType(typeStr) {
    if (!typeStr) return;
    const cleanType = String(typeStr).trim();
    const cleanTypeLower = cleanType.toLowerCase();

    let currentList = (settingValues.ignoredNodeTypes || "")
        .split(/[,\n]/)
        .map(s => s.trim())
        .filter(Boolean);

    const index = currentList.findIndex(item => item.toLowerCase() === cleanTypeLower);
    if (index >= 0) {
        currentList.splice(index, 1);
    } else {
        currentList.push(cleanType);
    }

    const newString = currentList.join(", ");
    settingValues.ignoredNodeTypes = newString;
    persistSetting("IgnoredNodeTypes", newString);

    window.dispatchEvent(new CustomEvent("tagcomplete-ignored-nodes-updated", { detail: newString }));
}

export function isNodeOverridden(node) {
    if (!node) return false;
    const rawList = settingValues.overrideNodeTypes || "";
    const patterns = rawList
        .split(/[,\n]/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

    if (patterns.length === 0) return false;

    const nodeType = String(node.type || node.comfyClass || "").toLowerCase();
    if (!nodeType) return false;

    return patterns.some(pattern => nodeType.includes(pattern));
}

export function toggleOverrideNodeType(typeStr) {
    if (!typeStr) return;
    const cleanType = String(typeStr).trim();
    const cleanTypeLower = cleanType.toLowerCase();

    let currentList = (settingValues.overrideNodeTypes || "")
        .split(/[,\n]/)
        .map(s => s.trim())
        .filter(Boolean);

    const index = currentList.findIndex(item => item.toLowerCase() === cleanTypeLower);
    if (index >= 0) {
        currentList.splice(index, 1);
    } else {
        currentList.push(cleanType);
    }

    const newString = currentList.join(", ");
    settingValues.overrideNodeTypes = newString;
    persistSetting("OverrideNodeTypes", newString);

    window.dispatchEvent(new CustomEvent("tagcomplete-override-nodes-updated", { detail: newString }));
}

export function isOverriddenTarget(element) {
    if (!element) return false;
    const node = getNodeForElement(element);
    if (node) {
        if (node.properties && node.properties.ac_enabled === false) return false;
        if (node.properties && node.properties.ac_enabled === true) return true;
        return isNodeOverridden(node);
    }
    return false;
}

export const CONTROLLER_TYPES = new Set([
    "AutocompletePlusController",
    "AutocompletePlusFormattingController",
    "AutocompletePlusIntegrationsController",
    "AutocompletePlusDictionariesController"
]);

export function isInternalControllerNodeType(name) {
    if (!name) return false;
    return CONTROLLER_TYPES.has(name);
}

export let activeApp = null;

export function getAppGraph() {
    if (activeApp?.graph) return activeApp.graph;
    if (activeApp?.rootGraph) return activeApp.rootGraph;
    if (activeApp?.canvas?.graph) return activeApp.canvas.graph;
    if (typeof app !== "undefined" && app?.graph) return app.graph;
    if (typeof app !== "undefined" && app?.rootGraph) return app.rootGraph;
    if (typeof app !== "undefined" && app?.canvas?.graph) return app.canvas.graph;
    if (typeof window !== "undefined" && window.app?.graph) return window.app.graph;
    if (typeof window !== "undefined" && window.app?.rootGraph) return window.app.rootGraph;
    if (typeof window !== "undefined" && window.app?.canvas?.graph) return window.app.canvas.graph;
    if (typeof window !== "undefined" && window.comfyAPI?.app?.app?.graph) return window.comfyAPI.app.app.graph;
    return null;
}

const lastActiveNodeIdByType = new Map();

export function notifyControllerInteracted(node) {
    if (!node) return;
    const typeName = node.type || node.comfyClass;
    if (typeName && CONTROLLER_TYPES.has(typeName)) {
        lastActiveNodeIdByType.set(typeName, node.id);
        scheduleControllerBadgeSync(true);
    }
}

export function getActiveControllerNode(controllerTypeName) {
    const graph = getAppGraph();
    if (!graph || !graph._nodes) return null;

    // Exclude muted (mode 2) and bypassed (mode 4) controllers
    const validNodes = graph._nodes.filter(
        n => n && (n.type === controllerTypeName || n.comfyClass === controllerTypeName) && n.mode !== 2 && n.mode !== 4
    );

    if (validNodes.length === 0) return null;
    if (validNodes.length === 1) return validNodes[0];

    const lastId = lastActiveNodeIdByType.get(controllerTypeName);
    if (lastId !== undefined) {
        const matched = validNodes.find(n => n.id === lastId);
        if (matched) return matched;
    }

    validNodes.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
    return validNodes[0];
}

const LEGACY_BADGE_WIDGET_NAME = "__ac_controller_status_badge";
const LEGACY_BADGE_TOP_GAP = 8;
const LEGACY_BADGE_PILL_HEIGHT = 22;
const LEGACY_BADGE_BOTTOM_GAP = 2;
const LEGACY_BADGE_WIDGET_HEIGHT = LEGACY_BADGE_TOP_GAP + LEGACY_BADGE_PILL_HEIGHT + LEGACY_BADGE_BOTTOM_GAP;
const LEGACY_BADGE_ROW_DELTA = LEGACY_BADGE_WIDGET_HEIGHT + 4;

let controllerBadgeSyncRaf = 0;
let controllerBadgeSyncMicrotask = false;

function scheduleControllerBadgeSync(preferImmediate = false) {
    if (preferImmediate && !controllerBadgeSyncMicrotask) {
        controllerBadgeSyncMicrotask = true;
        queueMicrotask(() => {
            controllerBadgeSyncMicrotask = false;
            syncControllerStatusBadges();
        });
    }
    if (!controllerBadgeSyncRaf) {
        controllerBadgeSyncRaf = requestAnimationFrame(() => {
            controllerBadgeSyncRaf = 0;
            syncControllerStatusBadges();
        });
    }
}

function findPropertyDescriptor(obj, prop) {
    let current = obj;
    while (current) {
        const desc = Object.getOwnPropertyDescriptor(current, prop);
        if (desc) return { desc, owner: current };
        current = Object.getPrototypeOf(current);
    }
    return null;
}

function installControllerModeWatcher(node) {
    if (!node || node.__acModeWatched) return;
    try {
        const ownDesc = Object.getOwnPropertyDescriptor(node, "mode");
        if (ownDesc && ownDesc.configurable === false) return;

        const found = ownDesc
            ? { desc: ownDesc, owner: node }
            : findPropertyDescriptor(Object.getPrototypeOf(node), "mode");

        let backingValue = node.mode;
        const hasAccessor = !!(found && (found.desc.get || found.desc.set));

        Object.defineProperty(node, "mode", {
            configurable: true,
            enumerable: found ? !!found.desc.enumerable : true,
            get() {
                if (hasAccessor && found.desc.get) {
                    return found.desc.get.call(this);
                }
                return backingValue;
            },
            set(nextVal) {
                const prevVal =
                    hasAccessor && found.desc.get
                        ? found.desc.get.call(this)
                        : backingValue;
                if (hasAccessor && found.desc.set) {
                    found.desc.set.call(this, nextVal);
                } else {
                    backingValue = nextVal;
                }
                if (prevVal !== nextVal) {
                    scheduleControllerBadgeSync(true);
                }
            }
        });
        node.__acModeWatched = true;
    } catch (_) {
        // Fall back to MutationObserver and periodic sync if mode cannot be redefined
    }
}

function findControllerBadgeHost(node) {
    if (!node || node.id === undefined || node.id === null) return null;
    const raw = String(node.id);
    const escaped = (typeof CSS !== "undefined" && typeof CSS.escape === "function") ? CSS.escape(raw) : raw;

    const directBody = document.querySelector(`[data-testid="node-body-${escaped}"]`);
    if (directBody) return directBody;

    const nodeContainer = document.querySelector(`.lg-node[data-node-id="${escaped}"], [data-node-id="${escaped}"]`);
    if (nodeContainer) {
        const innerBody = nodeContainer.querySelector('[data-part="node-body"], [data-testid^="node-body-"]');
        if (innerBody) return innerBody;
    }

    const widgetsGridBody = document
        .querySelector(`[data-widgets-grid-node-id="${escaped}"]`)
        ?.closest('[data-testid^="node-body-"], [data-part="node-body"]');
    if (widgetsGridBody) return widgetsGridBody;

    return null;
}

export function isVueNodesMode(node = null) {
    try {
        const settings =
            activeApp?.ui?.settings ||
            app?.ui?.settings ||
            activeApp?.extensionManager?.setting ||
            app?.extensionManager?.setting;
        if (settings) {
            const val =
                typeof settings.getSettingValue === "function"
                    ? settings.getSettingValue("Comfy.VueNodes.Enabled")
                    : typeof settings.get === "function"
                        ? settings.get("Comfy.VueNodes.Enabled")
                        : undefined;
            if (typeof val === "boolean") return val;
        }
    } catch (_) {}

    if (node && findControllerBadgeHost(node)) return true;
    return !!document.querySelector('[data-testid^="node-body-"], .lg-node[data-node-id]');
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, w, h, radius);
        return;
    }
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
}

function isPointInRect(pos, rect) {
    if (!pos || !rect) return false;
    return (
        pos[0] >= rect.x &&
        pos[0] <= rect.x + rect.w &&
        pos[1] >= rect.y &&
        pos[1] <= rect.y + rect.h
    );
}

function getLiteGraphCanvasElement(graphCanvas = null) {
    return graphCanvas?.canvas || activeApp?.canvas?.canvas || app?.canvas?.canvas || window.app?.canvas?.canvas || null;
}

function clearLegacyBadgeCanvasFeedback(canvasEl = null) {
    const el = canvasEl || getLiteGraphCanvasElement();
    if (!el) return;
    if (el.dataset?.acBadgeCursorOwned === "true") {
        el.style.cursor = "";
        delete el.dataset.acBadgeCursorOwned;
    }
    if (el.dataset?.acBadgeTitleOwned === "true") {
        el.title = "";
        delete el.dataset.acBadgeTitleOwned;
    }
}

function findLegacyControllerBadgeWidget(node) {
    if (!node || !Array.isArray(node.widgets)) return null;
    return node.widgets.find(w => w && w.name === LEGACY_BADGE_WIDGET_NAME) || null;
}

function handleLegacyControllerBadgeClick(node, widget, event) {
    if (!node || !widget) return false;
    if (event) {
        if (widget.__acLastClickEvent === event) return true;
        widget.__acLastClickEvent = event;
    }

    if (node.mode !== 2 && node.mode !== 4) {
        notifyControllerInteracted(node);
        syncControllerStatusBadges();
        if (node.setDirtyCanvas) node.setDirtyCanvas(true, true);
        const graph = getAppGraph();
        if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
    }
    return true;
}

function createLegacyControllerBadgeWidget(node) {
    return {
        name: LEGACY_BADGE_WIDGET_NAME,
        type: "ac_status_badge",
        value: "",
        serialize: false,
        options: { serialize: false, canvasOnly: true },
        computedHeight: LEGACY_BADGE_WIDGET_HEIGHT,
        last_y: 0,
        __acControllerCbBound: true,
        __acDictCbBound: true,
        __acFmtCbBound: true,
        __acText: "Inactive",
        __acTooltip: "",
        __acState: "inactive",
        __acMuted: false,
        __acHovered: false,
        __acPillRect: null,
        __acLastClickEvent: null,

        computeSize(width) {
            return [width, LEGACY_BADGE_WIDGET_HEIGHT];
        },

        draw(ctx, targetNode, widgetWidth, y) {
            const rowH = LEGACY_BADGE_WIDGET_HEIGHT;
            this.last_y = y;
            this.computedHeight = rowH;

            if (!targetNode || targetNode.flags?.collapsed) {
                this.__acPillRect = null;
                return;
            }

            const width =
                typeof widgetWidth === "number" && widgetWidth > 0
                    ? widgetWidth
                    : (targetNode.size?.[0] || 220);
            const label = this.__acText || "Inactive";
            const isActive = this.__acState === "active";
            const isMuted = !!this.__acMuted;
            const isHovered = !!this.__acHovered && !isMuted;
            const isLight = isComfyThemeLight();

            ctx.save();
            ctx.font = '600 11px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
            const textWidth = ctx.measureText(label).width;
            const padX = 9;
            const marginX = 15;
            const pillH = LEGACY_BADGE_PILL_HEIGHT;
            const maxPillW = Math.max(44, width - marginX * 2);
            const pillW = Math.min(Math.max(54, Math.ceil(textWidth) + padX * 2), maxPillW);
            const pillX = Math.max(marginX, Math.round(width - marginX - pillW));
            const pillY = Math.round(y + LEGACY_BADGE_TOP_GAP);

            this.__acPillRect = { x: pillX, y: pillY, w: pillW, h: pillH };

            let bgColor;
            let borderColor;
            let textColor;

            if (isActive) {
                if (isLight) {
                    bgColor = isHovered ? "rgba(16, 185, 129, 0.24)" : "rgba(16, 185, 129, 0.14)";
                    borderColor = isHovered ? "rgba(5, 150, 105, 0.65)" : "rgba(5, 150, 105, 0.45)";
                    textColor = "#059669";
                } else {
                    bgColor = isHovered ? "rgba(16, 185, 129, 0.25)" : "rgba(16, 185, 129, 0.15)";
                    borderColor = isHovered ? "rgba(16, 185, 129, 0.7)" : "rgba(16, 185, 129, 0.45)";
                    textColor = "#34d399";
                }
            } else {
                if (isLight) {
                    bgColor = isHovered ? "rgba(245, 158, 11, 0.24)" : "rgba(245, 158, 11, 0.14)";
                    borderColor = isHovered ? "rgba(217, 119, 6, 0.65)" : "rgba(217, 119, 6, 0.45)";
                    textColor = "#b45309";
                } else {
                    bgColor = isHovered ? "rgba(245, 158, 11, 0.25)" : "rgba(245, 158, 11, 0.15)";
                    borderColor = isHovered ? "rgba(245, 158, 11, 0.7)" : "rgba(245, 158, 11, 0.45)";
                    textColor = "#fbbf24";
                }
            }

            if (isMuted) {
                ctx.globalAlpha *= 0.72;
            } else if (!isActive && !isHovered) {
                ctx.globalAlpha *= 0.88;
            }

            drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
            ctx.fillStyle = bgColor;
            ctx.fill();
            ctx.lineWidth = 1;
            ctx.strokeStyle = borderColor;
            ctx.stroke();

            ctx.fillStyle = textColor;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 0.5);

            ctx.restore();
        },

        mouse(event, pos, targetNode) {
            if (!event || !pos || !this.__acPillRect) return false;
            const owner = targetNode || node;
            if (!owner || owner.flags?.collapsed || isVueNodesMode(owner)) return false;

            const isDown = event.type === "pointerdown" || event.type === "mousedown";
            if (!isDown) return false;
            if (typeof event.button === "number" && event.button !== 0) return false;
            if (!isPointInRect(pos, this.__acPillRect)) return false;

            return handleLegacyControllerBadgeClick(owner, this, event);
        }
    };
}

function ensureLegacyNodeMinHeight(node, newlyAttached) {
    if (!node || !Array.isArray(node.size)) return;
    if (node.flags?.collapsed) {
        node.__acPendingSizeSync = true;
        return;
    }
    node.__acPendingSizeSync = false;

    const prevW = node.size[0];
    const prevH = node.size[1];
    const minSize = typeof node.computeSize === "function" ? node.computeSize([prevW, prevH]) : null;
    const minW = Array.isArray(minSize) ? (Number(minSize[0]) || 0) : 0;
    const minH = Array.isArray(minSize) ? (Number(minSize[1]) || 0) : 0;

    let targetH = Math.max(prevH, minH);
    const shouldGrowLive =
        newlyAttached &&
        (!node.__acConfiguredFromWorkflow || node.__acLegacyBadgeShown === false);
    if (shouldGrowLive) {
        targetH = Math.max(prevH + LEGACY_BADGE_ROW_DELTA, minH);
        node.__acBadgeHeightDelta = targetH - prevH;
    } else if (targetH > prevH) {
        node.__acBadgeHeightDelta = Math.max(node.__acBadgeHeightDelta || 0, targetH - prevH);
    }

    const targetW = Math.max(prevW, minW);
    if (targetW !== prevW || targetH !== prevH) {
        if (typeof node.setSize === "function") {
            node.setSize([targetW, targetH]);
        } else {
            node.size[0] = targetW;
            node.size[1] = targetH;
        }
    }
}

function renderLegacyControllerStatusBadge(node, text, tooltip, state, isMuted) {
    if (!node) return;
    if (!Array.isArray(node.widgets)) node.widgets = [];

    let widget = findLegacyControllerBadgeWidget(node);
    let newlyAttached = false;
    let changed = false;

    if (!widget) {
        widget = createLegacyControllerBadgeWidget(node);
        node.widgets.push(widget);
        newlyAttached = true;
        changed = true;
    } else {
        const idx = node.widgets.indexOf(widget);
        if (idx !== -1 && idx !== node.widgets.length - 1) {
            node.widgets.splice(idx, 1);
            node.widgets.push(widget);
            changed = true;
        }
    }

    if (widget.__acText !== text) {
        widget.__acText = text;
        changed = true;
    }
    if (widget.__acTooltip !== tooltip) {
        widget.__acTooltip = tooltip;
    }
    if (widget.__acState !== state) {
        widget.__acState = state;
        changed = true;
    }
    if (widget.__acMuted !== isMuted) {
        widget.__acMuted = isMuted;
        changed = true;
    }

    if (newlyAttached || node.__acPendingSizeSync) {
        ensureLegacyNodeMinHeight(node, newlyAttached);
    }
    node.__acLegacyBadgeShown = true;

    if (changed && node.setDirtyCanvas) {
        node.setDirtyCanvas(true, true);
    }
}

function removeLegacyControllerStatusBadge(node) {
    if (!node) return;
    if (!Array.isArray(node.widgets)) {
        node.__acLegacyBadgeShown = false;
        return;
    }

    const idx = node.widgets.findIndex(w => w && w.name === LEGACY_BADGE_WIDGET_NAME);
    if (idx === -1) {
        node.__acLegacyBadgeShown = false;
        return;
    }

    const widget = node.widgets[idx];
    if (widget?.__acHovered) {
        clearLegacyBadgeCanvasFeedback();
    }
    node.widgets.splice(idx, 1);
    node.__acPendingSizeSync = false;

    if (Array.isArray(node.size) && !node.flags?.collapsed) {
        const prevW = node.size[0];
        const prevH = node.size[1];
        const minSize = typeof node.computeSize === "function" ? node.computeSize([prevW, prevH]) : null;
        const minH = Array.isArray(minSize) ? (Number(minSize[1]) || 0) : 0;
        const delta = node.__acBadgeHeightDelta > 0 ? node.__acBadgeHeightDelta : LEGACY_BADGE_ROW_DELTA;
        const targetH = Math.max(minH, prevH - delta);
        if (targetH !== prevH) {
            if (typeof node.setSize === "function") {
                node.setSize([prevW, targetH]);
            } else {
                node.size[1] = targetH;
            }
        }
    }

    node.__acBadgeHeightDelta = 0;
    node.__acLegacyBadgeShown = false;

    if (node.setDirtyCanvas) {
        node.setDirtyCanvas(true, true);
    }
}

function updateLegacyBadgeHover(node, pos, graphCanvas) {
    const widget = findLegacyControllerBadgeWidget(node);
    const canvasEl = getLiteGraphCanvasElement(graphCanvas);
    if (!widget || !widget.__acPillRect || node.flags?.collapsed || isVueNodesMode(node)) {
        if (widget && widget.__acHovered) {
            widget.__acHovered = false;
            if (node.setDirtyCanvas) node.setDirtyCanvas(true, false);
        }
        clearLegacyBadgeCanvasFeedback(canvasEl);
        return;
    }

    const hovered = isPointInRect(pos, widget.__acPillRect);
    if (widget.__acHovered !== hovered) {
        widget.__acHovered = hovered;
        if (node.setDirtyCanvas) node.setDirtyCanvas(true, false);
    }

    if (canvasEl) {
        if (hovered) {
            if (!widget.__acMuted) {
                canvasEl.style.cursor = "pointer";
                canvasEl.dataset.acBadgeCursorOwned = "true";
            } else if (canvasEl.dataset?.acBadgeCursorOwned === "true") {
                canvasEl.style.cursor = "";
                delete canvasEl.dataset.acBadgeCursorOwned;
            }
            if (widget.__acTooltip) {
                canvasEl.title = widget.__acTooltip;
                canvasEl.dataset.acBadgeTitleOwned = "true";
            }
        } else {
            clearLegacyBadgeCanvasFeedback(canvasEl);
        }
    }
}

function renderVueControllerStatusBadge(node, text, tooltip, state, isMuted) {
    if (!node || node.id === undefined) return;

    if (node.flags?.collapsed) {
        removeVueControllerStatusBadge(node);
        return;
    }

    const nodeBody = findControllerBadgeHost(node);
    if (!nodeBody) return;

    nodeBody.querySelectorAll(".ac-controller-status-badge").forEach(el => {
        if (!el.closest(".ac-controller-status-footer")) {
            el.remove();
        }
    });

    let footer = nodeBody.querySelector(":scope > .ac-controller-status-footer");
    if (!footer) {
        footer = document.createElement("div");
        footer.className = "ac-controller-status-footer";
        nodeBody.appendChild(footer);
    } else if (nodeBody.lastElementChild !== footer) {
        nodeBody.appendChild(footer);
    }

    const nextTheme = isComfyThemeLight() ? "light" : "dark";
    if (footer.dataset.theme !== nextTheme) {
        footer.dataset.theme = nextTheme;
    }

    let badge = footer.querySelector(".ac-controller-status-badge");
    if (!badge) {
        badge = document.createElement("div");
        badge.className = "ac-controller-status-badge";
        badge.setAttribute("role", "button");
        badge.setAttribute("tabindex", "0");

        const stopDrag = (e) => {
            e.stopPropagation();
        };
        badge.addEventListener("pointerdown", stopDrag);
        badge.addEventListener("mousedown", stopDrag);
        badge.addEventListener("click", (e) => {
            e.stopPropagation();
            if (node.mode === 2 || node.mode === 4) return;
            notifyControllerInteracted(node);
            syncControllerStatusBadges();
            const graph = getAppGraph();
            if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
        });
        badge.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                if (node.mode === 2 || node.mode === 4) return;
                notifyControllerInteracted(node);
                syncControllerStatusBadges();
                const graph = getAppGraph();
                if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
            }
        });
        footer.appendChild(badge);
    }

    const nextClass = isMuted
        ? `ac-controller-status-badge ac-status-${state} ac-status-muted`
        : `ac-controller-status-badge ac-status-${state}`;
    if (badge.className !== nextClass) badge.className = nextClass;
    if (badge.textContent !== text) badge.textContent = text;
    if (badge.title !== tooltip) badge.title = tooltip;
    badge.setAttribute("aria-disabled", isMuted ? "true" : "false");
}

function removeVueControllerStatusBadge(node) {
    if (!node || node.id === undefined) return;
    const targets = new Set();
    const host = findControllerBadgeHost(node);
    if (host) targets.add(host);
    const bodyFallback = findNodeBodyElement(node.id);
    if (bodyFallback) targets.add(bodyFallback);

    targets.forEach(container => {
        container.querySelectorAll(".ac-controller-status-footer").forEach(el => el.remove());
        container.querySelectorAll(".ac-controller-status-badge").forEach(el => el.remove());
    });
}

let lastControllerVueMode = null;

export function syncControllerStatusBadges() {
    const graph = getAppGraph();
    if (!graph || !graph._nodes) return;

    const vueMode = isVueNodesMode();
    const vueModeChanged = lastControllerVueMode !== null && lastControllerVueMode !== vueMode;
    lastControllerVueMode = vueMode;

    for (const typeName of CONTROLLER_TYPES) {
        const allNodes = graph._nodes.filter(
            n => n && (n.type === typeName || n.comfyClass === typeName)
        );

        const activeNode = getActiveControllerNode(typeName);

        for (const node of allNodes) {
            installControllerModeWatcher(node);
            if (vueModeChanged) {
                if (typeName === "AutocompletePlusDictionariesController") {
                    syncDictionariesControllerWidgetState(node);
                } else if (typeName === "AutocompletePlusFormattingController") {
                    syncFormattingControllerWidgetState(node);
                }
            }
            if (allNodes.length <= 1) {
                removeControllerStatusBadge(node);
                continue;
            }

            const isMuted = node.mode === 2 || node.mode === 4;
            const isActive = !isMuted && activeNode && activeNode.id === node.id;

            if (isActive) {
                renderControllerStatusBadge(
                    node,
                    "Active",
                    `Active Controller (Node #${node.id}): Driving settings for this workflow`,
                    "active",
                    false,
                    vueMode
                );
            } else {
                const tooltip = isMuted
                    ? (activeNode
                        ? `Muted/Bypassed: Overridden by active Node #${activeNode.id}`
                        : "Muted/Bypassed: Not active")
                    : `Inactive: Overridden by active ${activeNode ? `Node #${activeNode.id}` : "another node"}. Click to activate.`;
                renderControllerStatusBadge(node, "Inactive", tooltip, "inactive", isMuted, vueMode);
            }
        }
    }
}

export function findGraphNodeById(graph, rawId) {
    if (!graph || rawId === null || rawId === undefined || rawId === "") return null;
    const strId = String(rawId);
    const numId = Number(rawId);
    if (typeof graph.getNodeById === "function") {
        const byRaw = graph.getNodeById(rawId);
        if (byRaw) return byRaw;
        if (!Number.isNaN(numId)) {
            const byNum = graph.getNodeById(numId);
            if (byNum) return byNum;
        }
        const byStr = graph.getNodeById(strId);
        if (byStr) return byStr;
    }
    if (Array.isArray(graph._nodes)) {
        return graph._nodes.find(n => n && String(n.id) === strId) || null;
    }
    return null;
}

export function findNodeBodyElement(nodeId) {
    if (nodeId === undefined || nodeId === null || nodeId === "") return null;
    const raw = String(nodeId);
    const escaped = (typeof CSS !== "undefined" && typeof CSS.escape === "function") ? CSS.escape(raw) : raw;
    return (
        document.querySelector(`[data-testid="node-body-${escaped}"]`) ||
        document.querySelector(`[data-widgets-grid-node-id="${escaped}"]`)?.closest('[data-testid^="node-body-"]') ||
        document.querySelector(`.lg-node[data-node-id="${escaped}"]`) ||
        document.querySelector(`[data-node-id="${escaped}"]`) ||
        document.querySelector(`div[node-id="${escaped}"]`)?.closest('[data-testid^="node-body-"]') ||
        document.querySelector(`[node-id="${escaped}"]`)
    );
}

function renderControllerStatusBadge(node, text, tooltip, state, isMuted = false, vueMode = isVueNodesMode(node)) {
    if (!node || node.id === undefined) return;

    if (vueMode) {
        removeLegacyControllerStatusBadge(node);
        renderVueControllerStatusBadge(node, text, tooltip, state, isMuted);
    } else {
        removeVueControllerStatusBadge(node);
        renderLegacyControllerStatusBadge(node, text, tooltip, state, isMuted);
    }
}

function removeControllerStatusBadge(node) {
    if (!node || node.id === undefined) return;
    removeVueControllerStatusBadge(node);
    removeLegacyControllerStatusBadge(node);
}

export function isNodeEffectivelyExcluded(node) {
    if (!node) return false;

    if (node.properties && node.properties.ac_enabled !== undefined) {
        return !node.properties.ac_enabled;
    }

    if (isNodeDefaultExcluded(node)) {
        return true;
    }

    return isNodeIgnored(node);
}

export function isNodeEffectivelyActive(node) {
    return !isNodeEffectivelyExcluded(node);
}

export function getNodeForElement(element) {
    if (!element) return null;

    const graph = getAppGraph();

    const widgetContainer = element.closest("[node-id]");
    if (widgetContainer) {
        const node = findGraphNodeById(graph, widgetContainer.getAttribute("node-id"));
        if (node) return node;
    }

    const nodeContainer = element.closest(".lg-node[data-node-id], [data-node-id], .graph-node, .litegraph.node, .comfy-node");
    if (nodeContainer) {
        const rawId = nodeContainer.getAttribute("data-node-id") || nodeContainer.dataset?.nodeId;
        const node = findGraphNodeById(graph, rawId);
        if (node) return node;
    }

    const nodeBodyContainer = element.closest('[data-testid^="node-body-"]');
    if (nodeBodyContainer) {
        const testId = nodeBodyContainer.getAttribute("data-testid") || "";
        const node = findGraphNodeById(graph, testId.slice("node-body-".length));
        if (node) return node;
    }

    const widgetsGridContainer = element.closest("[data-widgets-grid-node-id]");
    if (widgetsGridContainer) {
        const node = findGraphNodeById(graph, widgetsGridContainer.getAttribute("data-widgets-grid-node-id"));
        if (node) return node;
    }

    if (graph && graph._nodes) {
        for (const node of graph._nodes) {
            if (node.widgets) {
                for (const w of node.widgets) {
                    if (
                        w.element === element ||
                        w.inputEl === element ||
                        w === element ||
                        (w.element && typeof w.element.contains === "function" && w.element.contains(element)) ||
                        (w.inputEl && typeof w.inputEl.contains === "function" && w.inputEl.contains(element))
                    ) {
                        return node;
                    }
                }
            }
        }
    }

    const canvas = window.app?.canvas || app?.canvas;
    if (canvas?.current_node) {
        const curr = canvas.current_node;
        if (curr.widgets) {
            for (const w of curr.widgets) {
                if (w.element === element || w.inputEl === element || w === element) {
                    return curr;
                }
            }
        }
    }

    // Legacy element ID fallback (skip Nodes 2.0 elements where Vue useId uses v-<instance>-<n>)
    if (element.id && !element.closest('[data-part="widget-textarea"], [data-testid^="node-body-"], .lg-node')) {
        const match = String(element.id).match(/^v-(\d+)-/);
        if (match && graph) {
            const node = findGraphNodeById(graph, match[1]);
            if (node) return node;
        }
    }

    return null;
}

function isExcludedTarget(element) {
    if (!element) return false;
    if (isDictionariesControllerTextarea(element)) return true;

    const node = getNodeForElement(element);
    if (node) {
        if (node.properties && node.properties.ac_enabled !== undefined) {
            return !node.properties.ac_enabled;
        }

        if (isNodeOverridden(node)) {
            return false;
        }

        return isNodeEffectivelyExcluded(node);
    }

    if (isOverriddenTarget(element)) return false;

    const isModalOrDialog = !!element.closest(".p-dialog, .comfy-modal, .comfy-settings, .p-dialog-content, [role='dialog'], [data-testid='settings-dialog']");
    if (isModalOrDialog) {
        // In modals/settings dialogs, only allow textareas explicitly opted in (e.g. Keep Underscores)
        if (element.dataset?.acKeepUnderscores !== "true") {
            return true;
        }
    }

    const domNodeType = element.closest("[node-type]")?.getAttribute("node-type");
    if (domNodeType && domNodeType.toLowerCase() === "note") {
        return true;
    }

    return false;
}

function syncWidgetValue(element) {
    if (!element) return;
    const node = getNodeForElement(element);
    if (node && node.widgets) {
        for (const w of node.widgets) {
            if (
                w.element === element ||
                w.inputEl === element ||
                w === element ||
                (w.element && typeof w.element.contains === "function" && w.element.contains(element)) ||
                w.name === "text"
            ) {
                w.value = element.value;
                return;
            }
        }
    }
}

function attachListenersToTextarea(element) {
    if (!element || element.tagName !== "TEXTAREA") return;
    if (attachedElements.has(element)) return;

    attachedElements.add(element);
    attachHotkeysToTextarea(element);

    if (isDictionariesControllerTextarea(element)) {
        const dictNode = getNodeForDictionariesElement(element);
        if (dictNode) syncDictionariesControllerWidgetState(dictNode);
    } else if (isKeepUnderscoresTextarea(element)) {
        const fmtNode = getNodeForFormattingElement(element);
        if (fmtNode) syncFormattingControllerWidgetState(fmtNode);
    }

    element.addEventListener("focus", () => {
        if (isOverriddenTarget(element)) {
            document.body.classList.add("ac-node-override-active");
            element.setAttribute("data-ac-override", "true");
        } else {
            document.body.classList.remove("ac-node-override-active");
            element.removeAttribute("data-ac-override");
        }
    });

    element.addEventListener("blur", () => {
        document.body.classList.remove("ac-node-override-active");
        element.removeAttribute("data-ac-override");
        if (engine) engine.handleBlur();
        if (!isExcludedTarget(element) && !element.readOnly && !element.disabled) {
            formatTextareaOnBlur(element, settingValues);
        }
    });

    // Capture-phase interceptors run before other extensions
    element.addEventListener("keydown", (e) => {
        if (isExcludedTarget(e.target)) return;

        const isOverridden = isOverriddenTarget(e.target);
        if (isOverridden && engine && (engine.isVisible || engine.searchPendingRaf)) {
            const key = e.key;
            if (key === "Tab" || key === "Enter" || key === "ArrowUp" || key === "ArrowDown" || key === "Escape" || key === "PageUp" || key === "PageDown") {
                e.stopImmediatePropagation();
            }
        }
        if (engine) engine.handleKeyDown(e);
    }, true);

    element.addEventListener("input", (e) => {
        if (isExcludedTarget(e.target)) {
            if (engine) engine.hide();
            return;
        }

        const isOverridden = isOverriddenTarget(e.target);
        if (isOverridden) {
            e.stopImmediatePropagation();
            syncWidgetValue(e.target);
        }

        if (engine) engine.handleInput(e);
    }, true);

    element.addEventListener("keyup", (e) => {
        if (isExcludedTarget(e.target)) return;
        if (isOverriddenTarget(e.target)) {
            e.stopImmediatePropagation();
        }
        if (engine) engine.handleKeyUp(e);
    }, true);

    element.addEventListener("click", () => {
        if (isExcludedTarget(element)) {
            if (engine) engine.hide();
            return;
        }
        if (engine && engine.isVisible) {
            engine.updatePosition();
        }
    });
}

function initializeDOMObserver() {
    function scanElement(root) {
        if (!root) return;
        if (root.tagName === "TEXTAREA") {
            attachListenersToTextarea(root);
        }
        if (typeof root.getElementsByTagName === "function") {
            const found = root.getElementsByTagName("textarea");
            for (let i = 0; i < found.length; i++) {
                attachListenersToTextarea(found[i]);
            }
        }
    }

    scanElement(document.body);

    const observer = new MutationObserver((mutations) => {
        let shouldSyncControllerBadges = false;
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    scanElement(node);
                    if (
                        !shouldSyncControllerBadges &&
                        !node.classList?.contains("ac-controller-status-footer") &&
                        !node.classList?.contains("ac-controller-status-badge") &&
                        (
                            node.matches?.('[data-testid^="node-body-"], [data-part="node-body"], [data-part="node-status-badge"], .lg-node[data-node-id]') ||
                            node.querySelector?.('[data-testid^="node-body-"], [data-part="node-body"], [data-part="node-status-badge"]')
                        )
                    ) {
                        shouldSyncControllerBadges = true;
                    }
                }
            }
            if (!shouldSyncControllerBadges && mutation.removedNodes.length > 0) {
                for (const node of mutation.removedNodes) {
                    if (
                        node.nodeType === Node.ELEMENT_NODE &&
                        !node.classList?.contains("ac-controller-status-footer") &&
                        !node.classList?.contains("ac-controller-status-badge") &&
                        (
                            node.matches?.('[data-testid^="node-body-"], [data-part="node-body"], [data-part="node-status-badge"], .lg-node[data-node-id]') ||
                            node.querySelector?.('[data-part="node-status-badge"]')
                        )
                    ) {
                        shouldSyncControllerBadges = true;
                        break;
                    }
                }
            }
        }
        if (shouldSyncControllerBadges) {
            scheduleControllerBadgeSync(false);
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    if (ComfyWidgets && ComfyWidgets.STRING) {
        const originalStringWidget = ComfyWidgets.STRING;
        ComfyWidgets.STRING = function (node, inputName, inputData, appInstance) {
            const result = originalStringWidget.apply(this, arguments);
            if (result && result.widget) {
                const inputEl = result.widget.element ?? result.widget.inputEl;
                if (inputEl && inputEl.tagName === "TEXTAREA") {
                    attachListenersToTextarea(inputEl);
                }
            }
            return result;
        };
    }

    window.addEventListener("resize", () => {
        if (engine && engine.isVisible) engine.updatePosition();
    });
    window.addEventListener("wheel", () => {
        if (engine && engine.isVisible) engine.updatePosition();
    }, { passive: true });
}

export function isNodeTextCapable(node) {
    if (!node) return false;
    if (isNodeDefaultExcluded(node)) return true;

    const type = String(node.type || node.comfyClass || "").toLowerCase();
    if (type.includes("primitive") || type.includes("text") || type.includes("prompt") || type.includes("string") || type.includes("note")) {
        return true;
    }

    if (node.widgets && Array.isArray(node.widgets)) {
        return node.widgets.some(w => {
            if (!w) return false;
            const wType = String(w.type || "").toLowerCase();
            const wName = String(w.name || "").toLowerCase();
            return wType === "text" || wType === "customtext" || wType === "string" || 
                   w.element?.tagName === "TEXTAREA" || w.inputEl?.tagName === "TEXTAREA" ||
                   wName.includes("text") || wName.includes("prompt");
        });
    }

    return false;
}

export function appendNodeContextMenuOptions(node, nodeTypeName, options) {
    if (!node || !nodeTypeName || !Array.isArray(options)) return;
    if (isInternalControllerNodeType(nodeTypeName)) return;

    if (!isNodeTextCapable(node)) return;

    const hasAcOption = options.some(opt => opt && typeof opt.content === "string" && opt.content.startsWith("Autocomplete++"));
    if (hasAcOption) return;

    const isNote = isNodeDefaultExcluded(node);
    const submenuOptions = [];

    if (isNote) {
        const isEnabled = isNodeEffectivelyActive(node);
        submenuOptions.push({
            content: isEnabled ? "Disable for this node" : "Enable for this node",
            callback: () => {
                node.properties = node.properties || {};
                node.properties.ac_enabled = !isEnabled;
                const graph = getAppGraph() || node.graph;
                if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
            }
        });
    } else {
        const ignored = isNodeIgnored(node);
        submenuOptions.push({
            content: ignored ? "Unignore this node type" : "Ignore this node type",
            callback: () => {
                toggleIgnoredNodeType(nodeTypeName);
            }
        });

        const overridden = isNodeOverridden(node);
        submenuOptions.push({
            content: overridden ? "Remove override for this node type" : "Force override this node type",
            callback: () => {
                toggleOverrideNodeType(nodeTypeName);
            }
        });

        submenuOptions.push(null);

        const isCurrentlyActive = isNodeEffectivelyActive(node);
        submenuOptions.push({
            content: isCurrentlyActive ? "Disable for this node" : "Enable for this node",
            callback: () => {
                node.properties = node.properties || {};
                node.properties.ac_enabled = !isCurrentlyActive;
                const graph = getAppGraph() || node.graph;
                if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
            }
        });

        if (node.properties && node.properties.ac_enabled !== undefined) {
            submenuOptions.push({
                content: "Reset to default for this node",
                callback: () => {
                    delete node.properties.ac_enabled;
                    const graph = getAppGraph() || node.graph;
                    if (graph?.setDirtyCanvas) graph.setDirtyCanvas(true, true);
                }
            });
        }
    }

    options.push({
        content: "Autocomplete++",
        has_submenu: true,
        submenu: {
            options: submenuOptions
        }
    });
}

function setupNodeContextMenuHooks() {
    const LGraphCanvas = window.LGraphCanvas || window.LiteGraph?.LGraphCanvas;
    if (LGraphCanvas && LGraphCanvas.prototype && !LGraphCanvas.prototype.__ac_canvas_menu_hooked) {
        LGraphCanvas.prototype.__ac_canvas_menu_hooked = true;
        const origGetNodeMenuOptions = LGraphCanvas.prototype.getNodeMenuOptions;
        LGraphCanvas.prototype.getNodeMenuOptions = function (node) {
            const options = origGetNodeMenuOptions ? origGetNodeMenuOptions.apply(this, arguments) : [];
            if (node && Array.isArray(options)) {
                const nodeTypeName = node.type || node.comfyClass || "";
                appendNodeContextMenuOptions(node, nodeTypeName, options);
            }
            return options;
        };
    }
}

app.registerExtension({
    name: extensionName,
    id: extensionId,

    async beforeRegisterNodeDef(nodeType, nodeData) {
        setupDictionariesControllerNodeHooks(nodeType, nodeData);
        setupFormattingControllerNodeHooks(nodeType, nodeData);

        const typeName = nodeData?.name;
        if (isInternalControllerNodeType(typeName)) {
            const origOnNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function() {
                const r = origOnNodeCreated ? origOnNodeCreated.apply(this, arguments) : undefined;
                this.__acConfiguredFromWorkflow = false;
                installControllerModeWatcher(this);
                if (this.widgets && Array.isArray(this.widgets)) {
                    for (const w of this.widgets) {
                        if (!w || w.name === LEGACY_BADGE_WIDGET_NAME || w.__acControllerCbBound) continue;
                        w.__acControllerCbBound = true;
                        const origCb = w.callback;
                        const self = this;
                        w.callback = function() {
                            const cbR = origCb ? origCb.apply(this, arguments) : undefined;
                            notifyControllerInteracted(self);
                            return cbR;
                        };
                    }
                }
                scheduleControllerBadgeSync(true);
                setTimeout(syncControllerStatusBadges, 120);
                return r;
            };

            const origOnConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function() {
                const r = origOnConfigure ? origOnConfigure.apply(this, arguments) : undefined;
                this.__acConfiguredFromWorkflow = true;
                this.__acLegacyBadgeShown = undefined;
                this.__acBadgeHeightDelta = 0;
                installControllerModeWatcher(this);
                scheduleControllerBadgeSync(true);
                setTimeout(syncControllerStatusBadges, 120);
                return r;
            };

            const origOnRemoved = nodeType.prototype.onRemoved;
            nodeType.prototype.onRemoved = function() {
                const widget = findLegacyControllerBadgeWidget(this);
                if (widget?.__acHovered) {
                    widget.__acHovered = false;
                    clearLegacyBadgeCanvasFeedback();
                }
                const r = origOnRemoved ? origOnRemoved.apply(this, arguments) : undefined;
                scheduleControllerBadgeSync(true);
                return r;
            };

            const origOnModeChange = nodeType.prototype.onModeChange;
            nodeType.prototype.onModeChange = function() {
                const r = origOnModeChange ? origOnModeChange.apply(this, arguments) : undefined;
                scheduleControllerBadgeSync(true);
                return r;
            };

            const origOnCollapse = nodeType.prototype.onCollapse;
            nodeType.prototype.onCollapse = function() {
                const r = origOnCollapse ? origOnCollapse.apply(this, arguments) : undefined;
                scheduleControllerBadgeSync(true);
                return r;
            };

            const origOnMouseDown = nodeType.prototype.onMouseDown;
            nodeType.prototype.onMouseDown = function(e, pos, graphCanvas) {
                if (!this.flags?.collapsed && !isVueNodesMode(this)) {
                    const widget = findLegacyControllerBadgeWidget(this);
                    if (
                        widget &&
                        widget.__acPillRect &&
                        (!e || typeof e.button !== "number" || e.button === 0) &&
                        isPointInRect(pos, widget.__acPillRect)
                    ) {
                        return handleLegacyControllerBadgeClick(this, widget, e);
                    }
                }
                return origOnMouseDown ? origOnMouseDown.apply(this, arguments) : false;
            };

            const origOnMouseMove = nodeType.prototype.onMouseMove;
            nodeType.prototype.onMouseMove = function(e, pos, graphCanvas) {
                updateLegacyBadgeHover(this, pos, graphCanvas);
                return origOnMouseMove ? origOnMouseMove.apply(this, arguments) : undefined;
            };

            const origOnMouseLeave = nodeType.prototype.onMouseLeave;
            nodeType.prototype.onMouseLeave = function(e, graphCanvas) {
                const widget = findLegacyControllerBadgeWidget(this);
                if (widget && widget.__acHovered) {
                    widget.__acHovered = false;
                    if (this.setDirtyCanvas) this.setDirtyCanvas(true, false);
                }
                clearLegacyBadgeCanvasFeedback(getLiteGraphCanvasElement(graphCanvas));
                return origOnMouseLeave ? origOnMouseLeave.apply(this, arguments) : undefined;
            };
        }

        const origGetExtraMenuOptions = nodeType.prototype.getExtraMenuOptions;
        nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
            if (origGetExtraMenuOptions) {
                try {
                    origGetExtraMenuOptions.apply(this, arguments);
                } catch (e) {
                    console.error("[Autocomplete++] Error in origGetExtraMenuOptions:", e);
                }
            }

            try {
                const nodeTypeName = nodeData?.name || this.type || (this.comfyClass ? this.comfyClass : "");
                appendNodeContextMenuOptions(this, nodeTypeName, options);
            } catch (e) {
                console.error("[Autocomplete++] Error in nodeType getExtraMenuOptions:", e);
            }
        };
    },

    async setup(appInstance) {
        activeApp = appInstance || app;
        if (typeof window !== "undefined") window.activeComfyApp = activeApp;
        logDebug(`[Autocomplete++] Initializing ${extensionName}...`);

        let rootPath = import.meta.url.replace(/js\/main\.js(\?.*)?$/, "");
        loadCSS(rootPath + "css/autocomplete-plus.css");
        scheduleControllerBadgeSync(true);

        if (settingValues.loraManagerMode !== "Disabled") {
            refreshCivitaiHost().catch(() => {});
            fetchLMSyntaxFormat().catch(() => {});
        }

        await refreshAvailableFiles();
        registerSettings(app);
        setupPromptExpansionInterceptor();

        engine = new TagCompleteEngine();
        if (typeof window !== "undefined") window.tagCompleteEngine = engine;
        await engine.loadAllData();

        initializeDOMObserver();
        setupDictionariesControllerComponent();
        scheduleControllerBadgeSync(true);
        setInterval(syncControllerStatusBadges, 1000);
        setupNodeContextMenuHooks();

        logDebug(`[Autocomplete++] Setup completed successfully.`);
    }
});

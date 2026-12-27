import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { settingValues, logDebug } from "./settings.js";
import { getActiveControllerNode, getAppGraph } from "./main.js";

export const wildcardContentMap = new Map();

const sequentialIndexMap = new Map();

let lastExecutionSnapshot = {
    masterSeed: null,
    dpMap: new Map(),
    wcMap: new Map(),
    nodeExactMatches: new Map()
};

const PROMPT_CACHE_MAX_ENTRIES = 24;
const RECENT_PNG_BLOBS_MAX = 5;
const MAX_PNG_PARSE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_INSPECT_LENGTH = 16 * 1024 * 1024;
const LOCAL_FILE_PARSE_WAIT_MS = 400;
const ESC_LBRACE_TOKEN = "\uE000";
const ESC_RBRACE_TOKEN = "\uE001";
const ESC_DBLUND_TOKEN = "\uE002";

let importedPngSnapshot = null;
let pendingLocalFile = null;
let pendingLocalPrompt = null;
let pendingLocalWorkflow = null;
let pendingLocalTimestamp = 0;
let pendingLocalParsed = false;
let pendingLocalFileParsePromise = null;
let pendingLocalFileParseId = 0;

// LRU cache keyed by workflow exact signature, holding observed { exactKey, templateKey, masterSeed, prompt }
const observedWorkflowPromptCache = new Map();
const recentPngBlobs = [];
let parsedPngBlobs = new WeakSet();

let restoreObserverReady = false;
const originalResponseMethods = {
    json: null,
    text: null,
    arrayBuffer: null,
    bytes: null,
    blob: null
};
const wrappedResponseMethods = {
    json: null,
    text: null,
    arrayBuffer: null,
    bytes: null,
    blob: null
};
const installedResponseMethods = {
    json: false,
    text: false,
    arrayBuffer: false,
    bytes: false,
    blob: false
};

const RESPONSE_WRAPPER_KEYS = [
    "data", "metadata", "meta", "info", "pnginfo", "png_info",
    "parameters", "result", "item", "image", "file", "workflow_data",
    "comfy", "items", "images", "files", "list", "history", "records", "jobs"
];

function restoreChoicesEnabled() {
    return !!settingValues.restoreChoicesOnPngImport;
}

function fnv1aHash(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= c;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(36) + ":" + (h2 >>> 0).toString(36);
}

function parseJsonObject(val) {
    if (!val) return null;
    if (typeof val === "object") {
        return Array.isArray(val) ? null : val;
    }
    if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed.startsWith("{")) return null;
        try {
            const parsed = JSON.parse(trimmed);
            return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : null;
        } catch (_) {
            if (trimmed.includes("NaN")) {
                try {
                    const sanitized = trimmed.replace(/:\s*NaN\b/g, ": null");
                    const parsed = JSON.parse(sanitized);
                    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : null;
                } catch (_) {}
            }
            return null;
        }
    }
    return null;
}

function isValidExecutionPrompt(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const keys = Object.keys(obj);
    if (keys.length === 0) return false;
    const checkLimit = Math.min(keys.length, 20);
    for (let i = 0; i < checkLimit; i++) {
        const entry = obj[keys[i]];
        if (
            entry &&
            typeof entry === "object" &&
            !Array.isArray(entry) &&
            typeof entry.class_type === "string" &&
            entry.inputs &&
            typeof entry.inputs === "object" &&
            !Array.isArray(entry.inputs)
        ) {
            return true;
        }
    }
    return false;
}

function collectWorkflowNodesForSignature(workflow) {
    const collected = [];
    if (Array.isArray(workflow?.nodes)) {
        for (const node of workflow.nodes) {
            if (node && node.id !== undefined) {
                collected.push({ key: String(node.id), node });
            }
        }
    }
    const subgraphs = workflow?.definitions?.subgraphs;
    if (Array.isArray(subgraphs)) {
        for (const sg of subgraphs) {
            if (!sg || !Array.isArray(sg.nodes)) continue;
            const sgPrefix = sg.id !== undefined ? String(sg.id) : "sg";
            for (const node of sg.nodes) {
                if (node && node.id !== undefined) {
                    collected.push({ key: `${sgPrefix}:${node.id}`, node });
                }
            }
        }
    }
    collected.sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
    return collected;
}

function buildWorkflowSignature(workflow) {
    if (!workflow || typeof workflow !== "object") {
        return { hasTemplates: false };
    }
    const nodes = collectWorkflowNodesForSignature(workflow);
    if (nodes.length === 0) {
        return { hasTemplates: false };
    }

    const exactParts = [];
    const templateParts = [];
    const numberSet = new Set();

    const recordValue = (nodeKey, val) => {
        if (typeof val === "string") {
            const norm = val.replace(/\r\n/g, "\n").trim();
            exactParts.push(`s:${norm}`);
            if (norm.includes("{") || norm.includes("__")) {
                templateParts.push(`${nodeKey}:${norm}`);
            } else if (/^-?\d+$/.test(norm)) {
                numberSet.add(norm);
            }
        } else if (typeof val === "number" && Number.isFinite(val)) {
            const s = String(val);
            exactParts.push(`n:${s}`);
            numberSet.add(s);
        } else if (typeof val === "boolean") {
            exactParts.push(val ? "b:1" : "b:0");
        }
    };

    for (const item of nodes) {
        const node = item.node;
        const typeStr = String(node.type || node.comfyClass || "");
        exactParts.push(`#${item.key}|${typeStr}`);
        const wv = node.widgets_values;
        if (Array.isArray(wv)) {
            for (let i = 0; i < wv.length; i++) {
                recordValue(item.key, wv[i]);
            }
        } else if (wv && typeof wv === "object") {
            const wKeys = Object.keys(wv).sort();
            for (let i = 0; i < wKeys.length; i++) {
                const k = wKeys[i];
                exactParts.push(`k:${k}`);
                recordValue(item.key, wv[k]);
            }
        }
    }

    if (templateParts.length === 0) {
        return { hasTemplates: false };
    }

    return {
        hasTemplates: true,
        nodeCount: nodes.length,
        exactKey: `${nodes.length}|${fnv1aHash(exactParts.join("\x1f"))}`,
        templateKey: fnv1aHash(templateParts.join("\x1f")),
        numberSet
    };
}

function workflowsLikelyMatch(graphData, candidateWorkflow, candidatePrompt = null, precomputedSigA = null) {
    const sigA = precomputedSigA || buildWorkflowSignature(graphData);
    const sigB = buildWorkflowSignature(candidateWorkflow);
    if (!sigA.hasTemplates || !sigB.hasTemplates) return false;
    if (sigA.exactKey === sigB.exactKey) return true;
    if (sigA.templateKey !== sigB.templateKey) return false;
    if (candidatePrompt) {
        const candidateSeed = extractMasterSeed(candidatePrompt);
        if (candidateSeed !== null && candidateSeed !== undefined) {
            return sigA.numberSet.has(String(candidateSeed));
        }
    }
    return false;
}

function cacheWorkflowPrompt(workflow, prompt) {
    const wfObj = parseJsonObject(workflow);
    const promptObj = parseJsonObject(prompt);
    if (!wfObj || !isValidExecutionPrompt(promptObj)) return false;

    const sig = buildWorkflowSignature(wfObj);
    if (!sig.hasTemplates) return false;

    if (observedWorkflowPromptCache.has(sig.exactKey)) {
        observedWorkflowPromptCache.delete(sig.exactKey);
    }
    observedWorkflowPromptCache.set(sig.exactKey, {
        exactKey: sig.exactKey,
        templateKey: sig.templateKey,
        masterSeed: extractMasterSeed(promptObj),
        prompt: promptObj
    });

    while (observedWorkflowPromptCache.size > PROMPT_CACHE_MAX_ENTRIES) {
        const oldestKey = observedWorkflowPromptCache.keys().next().value;
        observedWorkflowPromptCache.delete(oldestKey);
    }
    return true;
}

function findMatchingObservedPrompt(graphData, precomputedSig = null) {
    const sig = precomputedSig || buildWorkflowSignature(graphData);
    if (!sig.hasTemplates || observedWorkflowPromptCache.size === 0) return null;

    const exactHit = observedWorkflowPromptCache.get(sig.exactKey);
    if (exactHit) {
        observedWorkflowPromptCache.delete(sig.exactKey);
        observedWorkflowPromptCache.set(sig.exactKey, exactHit);
        return exactHit.prompt;
    }

    const entries = Array.from(observedWorkflowPromptCache.values());
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.templateKey !== sig.templateKey) continue;
        if (entry.masterSeed !== null && entry.masterSeed !== undefined && sig.numberSet.has(String(entry.masterSeed))) {
            return entry.prompt;
        }
    }
    return null;
}

function extractHistoryEntryPair(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (!Array.isArray(entry.prompt) || entry.prompt.length < 4) return null;
    const queueNum = typeof entry.prompt[0] === "number" ? entry.prompt[0] : 0;
    const promptObj = parseJsonObject(entry.prompt[2]);
    if (!isValidExecutionPrompt(promptObj)) return null;
    const extraData = entry.prompt[3];
    const wfObj = parseJsonObject(extraData?.extra_pnginfo?.workflow || extraData?.workflow);
    if (!wfObj || !Array.isArray(wfObj.nodes)) return null;
    return { queueNum, workflow: wfObj, prompt: promptObj };
}

function indexWorkflowPromptFromData(data, depth = 0, visited = new Set()) {
    if (!data || typeof data !== "object" || depth > 3) return;
    if (visited.has(data)) return;
    visited.add(data);

    if (Array.isArray(data)) {
        if (data.length <= 50) {
            for (let i = 0; i < data.length; i++) {
                indexWorkflowPromptFromData(data[i], depth + 1, visited);
            }
        } else {
            for (let i = 0; i < 25; i++) {
                indexWorkflowPromptFromData(data[i], depth + 1, visited);
            }
            for (let i = data.length - 25; i < data.length; i++) {
                indexWorkflowPromptFromData(data[i], depth + 1, visited);
            }
        }
        return;
    }

    if (data.prompt !== undefined && !Array.isArray(data.prompt)) {
        const wfCandidate = data.workflow !== undefined
            ? data.workflow
            : (data.extra_data?.extra_pnginfo?.workflow ?? data.extra_data?.workflow ?? data.extra_pnginfo?.workflow);
        if (wfCandidate !== undefined) {
            cacheWorkflowPrompt(wfCandidate, data.prompt);
        }
    }

    const directHistory = extractHistoryEntryPair(data);
    if (directHistory) {
        cacheWorkflowPrompt(directHistory.workflow, directHistory.prompt);
        return;
    }

    if (depth <= 1) {
        const keys = Object.keys(data);
        if (keys.length > 0) {
            // Probe head and tail keys to detect ComfyUI /history maps without scanning giant non-history objects
            let looksLikeHistoryMap = false;
            const probeIndices = [0, 1, 2, keys.length - 1, keys.length - 2];
            for (let i = 0; i < probeIndices.length; i++) {
                const idx = probeIndices[i];
                if (idx >= 0 && idx < keys.length && extractHistoryEntryPair(data[keys[idx]])) {
                    looksLikeHistoryMap = true;
                    break;
                }
            }
            if (looksLikeHistoryMap) {
                const historyPairs = [];
                const firstPair = extractHistoryEntryPair(data[keys[0]]);
                const lastPair = extractHistoryEntryPair(data[keys[keys.length - 1]]);
                const newestFirst = !!(firstPair && lastPair && firstPair.queueNum > lastPair.queueNum);
                const scanStart = newestFirst ? 0 : Math.max(0, keys.length - 250);
                const scanEnd = newestFirst ? Math.min(keys.length, 250) : keys.length;
                for (let i = scanStart; i < scanEnd; i++) {
                    const pair = extractHistoryEntryPair(data[keys[i]]);
                    if (pair) historyPairs.push(pair);
                }
                if (historyPairs.length > 0) {
                    historyPairs.sort((a, b) => b.queueNum - a.queueNum);
                    const selected = [];
                    for (let i = 0; i < historyPairs.length && selected.length < PROMPT_CACHE_MAX_ENTRIES; i++) {
                        const sig = buildWorkflowSignature(historyPairs[i].workflow);
                        if (sig.hasTemplates) {
                            selected.push(historyPairs[i]);
                        }
                    }
                    for (let i = selected.length - 1; i >= 0; i--) {
                        cacheWorkflowPrompt(selected[i].workflow, selected[i].prompt);
                    }
                    return;
                }
            }
        }
    }

    for (let i = 0; i < RESPONSE_WRAPPER_KEYS.length; i++) {
        const k = RESPONSE_WRAPPER_KEYS[i];
        const v = data[k];
        if (!v) continue;
        if (typeof v === "object") {
            indexWorkflowPromptFromData(v, depth + 1, visited);
        } else if (typeof v === "string") {
            const trimmed = v.trim();
            if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length <= MAX_TEXT_INSPECT_LENGTH) {
                if (trimmed.includes('"workflow') && trimmed.includes('"prompt')) {
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (parsed && typeof parsed === "object") {
                            indexWorkflowPromptFromData(parsed, depth + 1, visited);
                        }
                    } catch (_) {}
                }
            }
        }
    }
}

function shouldSkipResponseUrl(url) {
    if (!url || typeof url !== "string") return false;
    let pathname = url;
    try {
        if (url.includes("://")) {
            pathname = new URL(url).pathname;
        } else {
            const qIdx = url.indexOf("?");
            pathname = qIdx >= 0 ? url.slice(0, qIdx) : url;
        }
    } catch (_) {}
    const lower = pathname.toLowerCase();
    return (
        lower === "/object_info" ||
        lower.startsWith("/object_info/") ||
        lower === "/api/object_info" ||
        lower.startsWith("/api/object_info/") ||
        lower === "/embeddings" ||
        lower === "/api/embeddings" ||
        lower === "/extensions" ||
        lower === "/api/extensions" ||
        lower === "/system_stats" ||
        lower === "/api/system_stats" ||
        lower === "/queue" ||
        lower === "/api/queue" ||
        lower === "/prompt" ||
        lower === "/api/prompt" ||
        lower.startsWith("/autocomplete-plus-plus/") ||
        lower.startsWith("/autocomplete-plus/")
    );
}

function isNonJsonTextContentType(ct) {
    if (!ct) return false;
    const lower = ct.toLowerCase();
    return (
        lower.includes("text/html") ||
        lower.includes("text/css") ||
        lower.includes("javascript") ||
        lower.includes("text/csv") ||
        lower.includes("xml") ||
        lower.startsWith("image/") ||
        lower.startsWith("video/") ||
        lower.startsWith("audio/") ||
        lower.startsWith("font/")
    );
}

function isPotentialPngResponse(ct, url) {
    const lowerCt = (ct || "").toLowerCase();
    if (lowerCt.includes("image/png")) return true;
    if (lowerCt && !lowerCt.includes("octet-stream")) return false;
    if (!url) return true;
    return !/\.(jpe?g|webp|gif|svg|ico|mp4|webm|mp3|wav|ogg|css|js|mjs|html?|json|txt|csv|woff2?|ttf|otf|wasm)(\?.*)?$/i.test(url);
}

function recordRecentPngBlob(blob) {
    if (!blob || !(blob instanceof Blob)) return;
    const existingIdx = recentPngBlobs.indexOf(blob);
    if (existingIdx !== -1) {
        recentPngBlobs.splice(existingIdx, 1);
    }
    recentPngBlobs.push(blob);
    while (recentPngBlobs.length > RECENT_PNG_BLOBS_MAX) {
        recentPngBlobs.shift();
    }
}

async function flushRecentPngBlobsIntoCache() {
    if (recentPngBlobs.length === 0) return;
    // Drain oldest-to-newest so the most recently fetched PNG wins if two images share an exactKey
    const batch = recentPngBlobs.splice(0, recentPngBlobs.length);
    for (let i = 0; i < batch.length; i++) {
        const blob = batch[i];
        if (!blob || parsedPngBlobs.has(blob)) continue;
        parsedPngBlobs.add(blob);
        const meta = await parsePngMetadata(blob);
        if (meta && meta.workflow && meta.prompt) {
            cacheWorkflowPrompt(meta.workflow, meta.prompt);
        }
    }
}

function clearPendingLocalFileState() {
    pendingLocalFileParseId++;
    pendingLocalFile = null;
    pendingLocalPrompt = null;
    pendingLocalWorkflow = null;
    pendingLocalTimestamp = 0;
    pendingLocalParsed = false;
    pendingLocalFileParsePromise = null;
}

// Observe Response.prototype parsing methods instead of window.fetch so DevTools Network initiator stays attributed to the real caller
function hookResponseObserver() {
    if (typeof Response === "undefined" || !Response.prototype) return;

    if (!installedResponseMethods.json && typeof Response.prototype.json === "function") {
        try {
            const origJson = Response.prototype.json;
            originalResponseMethods.json = origJson;
            const wrappedJson = function () {
                const promise = origJson.apply(this, arguments);
                try {
                    if (restoreChoicesEnabled() && this?.ok !== false && promise && typeof promise.then === "function") {
                        const url = this?.url || "";
                        if (!shouldSkipResponseUrl(url)) {
                            promise.then((data) => {
                                if (!restoreChoicesEnabled()) return;
                                if (data && typeof data === "object") {
                                    indexWorkflowPromptFromData(data);
                                }
                            }).catch(() => {});
                        }
                    }
                } catch (_) {}
                return promise;
            };
            wrappedResponseMethods.json = wrappedJson;
            Response.prototype.json = wrappedJson;
            installedResponseMethods.json = true;
        } catch (_) {}
    }

    if (!installedResponseMethods.text && typeof Response.prototype.text === "function") {
        try {
            const origText = Response.prototype.text;
            originalResponseMethods.text = origText;
            const wrappedText = function () {
                const promise = origText.apply(this, arguments);
                try {
                    if (restoreChoicesEnabled() && this?.ok !== false && promise && typeof promise.then === "function") {
                        const url = this?.url || "";
                        const ct = this?.headers?.get ? (this.headers.get("content-type") || "") : "";
                        if (!shouldSkipResponseUrl(url) && !isNonJsonTextContentType(ct)) {
                            promise.then((text) => {
                                if (!restoreChoicesEnabled() || typeof text !== "string") return;
                                if (text.length < 30 || text.length > MAX_TEXT_INSPECT_LENGTH) return;
                                if (text.includes('"workflow') && text.includes('"prompt')) {
                                    try {
                                        const parsed = JSON.parse(text);
                                        if (parsed && typeof parsed === "object") {
                                            indexWorkflowPromptFromData(parsed);
                                        }
                                    } catch (_) {}
                                }
                            }).catch(() => {});
                        }
                    }
                } catch (_) {}
                return promise;
            };
            wrappedResponseMethods.text = wrappedText;
            Response.prototype.text = wrappedText;
            installedResponseMethods.text = true;
        } catch (_) {}
    }

    if (!installedResponseMethods.arrayBuffer && typeof Response.prototype.arrayBuffer === "function") {
        try {
            const origArrayBuffer = Response.prototype.arrayBuffer;
            originalResponseMethods.arrayBuffer = origArrayBuffer;
            const wrappedArrayBuffer = function () {
                const promise = origArrayBuffer.apply(this, arguments);
                try {
                    if (restoreChoicesEnabled() && this?.ok !== false && promise && typeof promise.then === "function") {
                        const url = this?.url || "";
                        const ct = this?.headers?.get ? (this.headers.get("content-type") || "") : "";
                        if (!shouldSkipResponseUrl(url) && isPotentialPngResponse(ct, url)) {
                            promise.then((buf) => {
                                if (!restoreChoicesEnabled() || !(buf instanceof ArrayBuffer)) return;
                                if (buf.byteLength < 16 || buf.byteLength > MAX_PNG_PARSE_BYTES) return;
                                const meta = parsePngChunksFromBuffer(buf);
                                if (meta && meta.workflow && meta.prompt) {
                                    cacheWorkflowPrompt(meta.workflow, meta.prompt);
                                }
                            }).catch(() => {});
                        }
                    }
                } catch (_) {}
                return promise;
            };
            wrappedResponseMethods.arrayBuffer = wrappedArrayBuffer;
            Response.prototype.arrayBuffer = wrappedArrayBuffer;
            installedResponseMethods.arrayBuffer = true;
        } catch (_) {}
    }

    if (!installedResponseMethods.bytes && typeof Response.prototype.bytes === "function") {
        try {
            const origBytes = Response.prototype.bytes;
            originalResponseMethods.bytes = origBytes;
            const wrappedBytes = function () {
                const promise = origBytes.apply(this, arguments);
                try {
                    if (restoreChoicesEnabled() && this?.ok !== false && promise && typeof promise.then === "function") {
                        const url = this?.url || "";
                        const ct = this?.headers?.get ? (this.headers.get("content-type") || "") : "";
                        if (!shouldSkipResponseUrl(url) && isPotentialPngResponse(ct, url)) {
                            promise.then((bytes) => {
                                if (!restoreChoicesEnabled() || !ArrayBuffer.isView(bytes)) return;
                                if (bytes.byteLength < 16 || bytes.byteLength > MAX_PNG_PARSE_BYTES) return;
                                const meta = parsePngChunksFromBuffer(bytes);
                                if (meta && meta.workflow && meta.prompt) {
                                    cacheWorkflowPrompt(meta.workflow, meta.prompt);
                                }
                            }).catch(() => {});
                        }
                    }
                } catch (_) {}
                return promise;
            };
            wrappedResponseMethods.bytes = wrappedBytes;
            Response.prototype.bytes = wrappedBytes;
            installedResponseMethods.bytes = true;
        } catch (_) {}
    }

    if (!installedResponseMethods.blob && typeof Response.prototype.blob === "function") {
        try {
            const origBlob = Response.prototype.blob;
            originalResponseMethods.blob = origBlob;
            const wrappedBlob = function () {
                const promise = origBlob.apply(this, arguments);
                try {
                    if (restoreChoicesEnabled() && this?.ok !== false && promise && typeof promise.then === "function") {
                        const url = this?.url || "";
                        const ct = this?.headers?.get ? (this.headers.get("content-type") || "") : "";
                        if (!shouldSkipResponseUrl(url) && isPotentialPngResponse(ct, url)) {
                            promise.then((blob) => {
                                if (!restoreChoicesEnabled() || !(blob instanceof Blob)) return;
                                if (blob.size < 16 || blob.size > MAX_PNG_PARSE_BYTES) return;
                                if (blob.type && blob.type !== "image/png" && blob.type !== "application/octet-stream") return;
                                recordRecentPngBlob(blob);
                            }).catch(() => {});
                        }
                    }
                } catch (_) {}
                return promise;
            };
            wrappedResponseMethods.blob = wrappedBlob;
            Response.prototype.blob = wrappedBlob;
            installedResponseMethods.blob = true;
        } catch (_) {}
    }
}

function unhookResponseObserver() {
    if (typeof Response === "undefined" || !Response.prototype) return;
    const methods = ["json", "text", "arrayBuffer", "bytes", "blob"];
    for (let i = 0; i < methods.length; i++) {
        const m = methods[i];
        if (!installedResponseMethods[m]) continue;
        // Restore only if no other extension wrapped this method after us
        if (Response.prototype[m] === wrappedResponseMethods[m] && originalResponseMethods[m]) {
            try {
                Response.prototype[m] = originalResponseMethods[m];
                originalResponseMethods[m] = null;
                wrappedResponseMethods[m] = null;
                installedResponseMethods[m] = false;
            } catch (_) {}
        }
    }
}

export function syncRestoreChoicesInterception() {
    if (!restoreObserverReady) return;
    const enabled = restoreChoicesEnabled();
    if (!enabled) {
        importedPngSnapshot = null;
        clearPendingLocalFileState();
        observedWorkflowPromptCache.clear();
        recentPngBlobs.length = 0;
        parsedPngBlobs = new WeakSet();
        unhookResponseObserver();
        return;
    }

    hookResponseObserver();
}

function createSeededRng(seed) {
    let s = (Math.abs(Number(seed)) || 1) >>> 0;
    return function () {
        let t = (s += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export async function loadAllWildcardData() {
    try {
        const res = await fetch("/autocomplete-plus-plus/wildcards/all-data");
        if (res.ok) {
            const data = await res.json();
            if (data && data.success && data.wildcards) {
                wildcardContentMap.clear();
                for (const [name, lines] of Object.entries(data.wildcards)) {
                    wildcardContentMap.set(name.toLowerCase(), lines);
                    wildcardContentMap.set(name.toLowerCase().replace(/\\/g, "/"), lines);
                }
                logDebug(`[Autocomplete++] Loaded content for ${wildcardContentMap.size} wildcard files.`);
            }
        }
    } catch (e) {
        console.warn("[Autocomplete++] Failed to pre-load all wildcard data:", e);
    }
}

function resolveLinkedNumber(promptGraph, value, visited = new Set()) {
    if (value === undefined || value === null) return null;

    if (typeof value === "number" && !isNaN(value)) {
        return value;
    }

    if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^-?\d+$/.test(trimmed)) {
            return parseInt(trimmed, 10);
        }
    }

    if (Array.isArray(value) && value.length >= 1) {
        const targetNodeId = String(value[0]);
        if (visited.has(targetNodeId)) return null;
        visited.add(targetNodeId);

        const targetNode = promptGraph[targetNodeId];
        if (targetNode && targetNode.inputs) {
            // Skip static fallback values when source seed node is in random mode
            const mode = String(targetNode.inputs.mode || targetNode.inputs.action || "").toLowerCase();
            if (mode === "random" || mode === "randomize") {
                return null;
            }

            const candidateKeys = [
                "seed", "noise_seed", "seed_num", "seed_value", "value", "val", "seed_int", "int", "integer"
            ];
            for (const k of candidateKeys) {
                if (targetNode.inputs[k] !== undefined) {
                    const res = resolveLinkedNumber(promptGraph, targetNode.inputs[k], visited);
                    if (res !== null) return res;
                }
            }
            for (const [_, v] of Object.entries(targetNode.inputs)) {
                const res = resolveLinkedNumber(promptGraph, v, visited);
                if (res !== null) return res;
            }
        }
    }

    return null;
}

const EXPLICIT_SEED_KEYS = ["seed", "noise_seed", "seed_num", "seed_value"];

// Follow noise links (e.g. SamplerCustomAdvanced.noise -> RandomNoise) without picking unrelated numbers
function resolveNoiseSeed(promptGraph, value, visited = new Set()) {
    if (!Array.isArray(value) || value.length < 1) return null;
    const targetNodeId = String(value[0]);
    if (visited.has(targetNodeId)) return null;
    visited.add(targetNodeId);

    const targetNode = promptGraph[targetNodeId];
    if (!targetNode || !targetNode.inputs) return null;

    const mode = String(targetNode.inputs.mode || targetNode.inputs.action || "").toLowerCase();
    if (mode === "random" || mode === "randomize") {
        return null;
    }

    for (const k of EXPLICIT_SEED_KEYS) {
        if (targetNode.inputs[k] !== undefined) {
            const s = resolveLinkedNumber(promptGraph, targetNode.inputs[k], new Set(visited));
            if (s !== null) return s;
        }
    }

    if (Array.isArray(targetNode.inputs.noise)) {
        return resolveNoiseSeed(promptGraph, targetNode.inputs.noise, visited);
    }

    const ctype = String(targetNode.class_type || "").toLowerCase();
    if (ctype.includes("reroute")) {
        for (const v of Object.values(targetNode.inputs)) {
            if (Array.isArray(v)) {
                const s = resolveNoiseSeed(promptGraph, v, visited);
                if (s !== null) return s;
            }
        }
    }

    return null;
}

function extractSeedFromNode(promptGraph, node, includeNoise = true) {
    if (!node || !node.inputs) return null;
    for (const k of EXPLICIT_SEED_KEYS) {
        if (node.inputs[k] !== undefined) {
            const s = resolveLinkedNumber(promptGraph, node.inputs[k]);
            if (s !== null) return s;
        }
    }
    if (includeNoise && Array.isArray(node.inputs.noise)) {
        const s = resolveNoiseSeed(promptGraph, node.inputs.noise);
        if (s !== null) return s;
    }
    return null;
}

function extractMasterSeed(promptGraph) {
    if (!promptGraph || typeof promptGraph !== "object") return Math.floor(Math.random() * 2147483647);

    const nodeIds = Object.keys(promptGraph);

    // Strategy 1: Trace Empty Latent (through Reroute) to Pass 1 Sampler
    let pass1SamplerNode = null;
    const emptyLatentNodeIds = new Set();

    for (const id of nodeIds) {
        const node = promptGraph[id];
        const ctype = String(node?.class_type || "").toLowerCase();
        if (ctype.includes("empty") && ctype.includes("latent")) {
            emptyLatentNodeIds.add(id);
        }
    }

    if (emptyLatentNodeIds.size > 0) {
        let propagated = true;
        while (propagated) {
            propagated = false;
            for (const id of nodeIds) {
                if (emptyLatentNodeIds.has(id)) continue;
                const node = promptGraph[id];
                const ctype = String(node?.class_type || "").toLowerCase();
                if (!ctype.includes("reroute") || !node?.inputs) continue;
                for (const v of Object.values(node.inputs)) {
                    if (Array.isArray(v) && emptyLatentNodeIds.has(String(v[0]))) {
                        emptyLatentNodeIds.add(id);
                        propagated = true;
                        break;
                    }
                }
            }
        }

        for (const id of nodeIds) {
            const node = promptGraph[id];
            if (!node || !node.inputs) continue;
            const ctype = String(node.class_type || "").toLowerCase();
            if (ctype.includes("reroute")) continue;
            const latentInput = node.inputs.latent_image || node.inputs.samples;
            if (Array.isArray(latentInput) && emptyLatentNodeIds.has(String(latentInput[0]))) {
                pass1SamplerNode = node;
                break;
            }
        }
    }

    if (pass1SamplerNode) {
        const s = extractSeedFromNode(promptGraph, pass1SamplerNode, true);
        if (s !== null) return s;
    }

    // Strategy 2: Scan Sampler/Loader/Pipe nodes
    const samplerKeywords = ["ksampler", "sampler", "denoise", "loader", "pipe"];
    for (const id of nodeIds) {
        const node = promptGraph[id];
        if (!node || !node.inputs) continue;
        const ctype = String(node.class_type || "").toLowerCase();

        if (samplerKeywords.some(kw => ctype.includes(kw))) {
            const s = extractSeedFromNode(promptGraph, node, true);
            if (s !== null) return s;
        }
    }

    // Strategy 3: Scan dedicated Seed/Noise nodes
    for (const id of nodeIds) {
        const node = promptGraph[id];
        if (!node || !node.inputs) continue;
        const ctype = String(node.class_type || "").toLowerCase();

        if (ctype.includes("seed") || ctype.includes("noise")) {
            const mode = String(node.inputs.mode || node.inputs.action || "").toLowerCase();
            if (mode === "random" || mode === "randomize") continue;

            const candidateKeys = ctype.includes("seed")
                ? [...EXPLICIT_SEED_KEYS, "value", "val"]
                : EXPLICIT_SEED_KEYS;
            for (const k of candidateKeys) {
                if (node.inputs[k] !== undefined) {
                    const s = resolveLinkedNumber(promptGraph, node.inputs[k]);
                    if (s !== null) return s;
                }
            }
        }
    }

    // Strategy 4: Fallback scan across any node with an explicit seed field
    for (const id of nodeIds) {
        const node = promptGraph[id];
        const s = extractSeedFromNode(promptGraph, node, false);
        if (s !== null) return s;
    }

    return Math.floor(Math.random() * 2147483647);
}

function getCanvasControllerOverrides() {
    const overrides = {
        hasController: false,
        expansionEngine: "Default",
        wildcardMode: "Default",
        dynamicPromptMode: "Default"
    };

    const node = getActiveControllerNode("AutocompletePlusController");
    if (node) {
        overrides.hasController = true;

        if (node.widgets && Array.isArray(node.widgets)) {
            for (const w of node.widgets) {
                if (w.name === "expansion_engine") {
                    overrides.expansionEngine = w.value || "Default (From Settings)";
                } else if (w.name === "wildcard_mode") {
                    overrides.wildcardMode = w.value || "Default (From Settings)";
                } else if (w.name === "dynamic_prompt_mode") {
                    overrides.dynamicPromptMode = w.value || "Default (From Settings)";
                }
            }
        }
    }

    return overrides;
}

function findTopLevelBraces(str) {
    const results = [];
    let depth = 0;
    let start = -1;
    for (let i = 0; i < str.length; i++) {
        const char = str[i];
        if (char === "{") {
            if (depth === 0) start = i;
            depth++;
        } else if (char === "}") {
            if (depth > 0) {
                depth--;
                if (depth === 0 && start !== -1) {
                    results.push({ start, end: i + 1, content: str.slice(start + 1, i) });
                    start = -1;
                }
            }
        }
    }
    return results;
}

function splitTopLevelChoices(content) {
    const choices = [];
    let depth = 0;
    let last = 0;
    for (let i = 0; i < content.length; i++) {
        const char = content[i];
        if (char === "{") {
            depth++;
        } else if (char === "}") {
            if (depth > 0) depth--;
        } else if (char === "|" && depth === 0) {
            choices.push(content.slice(last, i));
            last = i + 1;
        }
    }
    choices.push(content.slice(last));
    return choices;
}

function stripAllBraces(str) {
    if (!str || typeof str !== "string") return "";
    let s = str;
    let prev;
    do {
        prev = s;
        s = s.replace(/\{[^{}]*\}/g, "");
    } while (s !== prev);
    return s;
}

function stripComments(text) {
    if (!text || typeof text !== "string") return text;
    let s = text.replace(/\/\*[\s\S]*?\*\//g, "");
    return s.replace(/\/\/.*$/gm, "");
}

function parseChoices(rawChoicesStr) {
    const choices = [];
    const parts = splitTopLevelChoices(rawChoicesStr);

    for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) {
            choices.push({ text: "", weight: 1.0 });
            continue;
        }

        const weightMatch = trimmed.match(/^(\d+(?:\.\d+)?)::(.*)$/s);
        if (weightMatch) {
            const weight = Math.max(0.001, parseFloat(weightMatch[1]));
            const text = weightMatch[2].trim();
            choices.push({ text, weight });
        } else {
            choices.push({ text: trimmed, weight: 1.0 });
        }
    }

    return choices;
}

function parsePngChunksFromBuffer(bufferOrView) {
    if (!bufferOrView) return null;
    let baseBuffer = null;
    let baseOffset = 0;
    let totalLength = 0;

    if (bufferOrView instanceof ArrayBuffer) {
        baseBuffer = bufferOrView;
        baseOffset = 0;
        totalLength = bufferOrView.byteLength;
    } else if (ArrayBuffer.isView(bufferOrView)) {
        baseBuffer = bufferOrView.buffer;
        baseOffset = bufferOrView.byteOffset;
        totalLength = bufferOrView.byteLength;
    } else {
        return null;
    }

    if (totalLength < 16 || totalLength > MAX_PNG_PARSE_BYTES) {
        return null;
    }
    try {
        const view = new DataView(baseBuffer, baseOffset, totalLength);
        if (view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A) {
            return null;
        }
        let offset = 8;
        const utf8 = new TextDecoder("utf-8");
        const latin1 = new TextDecoder("latin1");
        const result = { prompt: null, workflow: null };

        while (offset <= totalLength - 12) {
            const length = view.getUint32(offset);
            const type = String.fromCharCode(
                view.getUint8(offset + 4), view.getUint8(offset + 5),
                view.getUint8(offset + 6), view.getUint8(offset + 7)
            );
            offset += 8;
            if (offset + length > totalLength) break;

            if (type === "tEXt") {
                const chunkData = new Uint8Array(baseBuffer, baseOffset + offset, length);
                const nullIdx = chunkData.indexOf(0);
                if (nullIdx !== -1) {
                    const keyword = latin1.decode(chunkData.subarray(0, nullIdx));
                    if (keyword === "prompt" || keyword === "workflow") {
                        const text = utf8.decode(chunkData.subarray(nullIdx + 1));
                        const parsed = parseJsonObject(text);
                        if (parsed) {
                            if (keyword === "prompt") result.prompt = parsed;
                            else result.workflow = parsed;
                        }
                    }
                }
            } else if (type === "iTXt") {
                const chunkData = new Uint8Array(baseBuffer, baseOffset + offset, length);
                const nullIdx = chunkData.indexOf(0);
                if (nullIdx !== -1 && nullIdx + 2 < chunkData.length) {
                    const keyword = latin1.decode(chunkData.subarray(0, nullIdx));
                    if (keyword === "prompt" || keyword === "workflow") {
                        const compressionFlag = chunkData[nullIdx + 1];
                        if (compressionFlag === 0) {
                            let textStart = nullIdx + 3;
                            while (textStart < chunkData.length && chunkData[textStart] !== 0) textStart++;
                            textStart++;
                            while (textStart < chunkData.length && chunkData[textStart] !== 0) textStart++;
                            textStart++;
                            if (textStart < chunkData.length) {
                                const text = utf8.decode(chunkData.subarray(textStart));
                                const parsed = parseJsonObject(text);
                                if (parsed) {
                                    if (keyword === "prompt") result.prompt = parsed;
                                    else result.workflow = parsed;
                                }
                            }
                        }
                    }
                }
            } else if (type === "IEND") {
                break;
            }

            if (result.prompt && result.workflow) break;
            offset += length + 4;
        }
        return (result.prompt || result.workflow) ? result : null;
    } catch (_) {
        return null;
    }
}

async function parsePngMetadata(file) {
    if (!file || !(file instanceof Blob)) return null;
    if (file.size < 16 || file.size > MAX_PNG_PARSE_BYTES) return null;
    try {
        const buffer = await file.arrayBuffer();
        return parsePngChunksFromBuffer(buffer);
    } catch (_) {
        return null;
    }
}

function getWildcardLinesByCleanName(cleanWc) {
    let lines = wildcardContentMap.get(cleanWc) || wildcardContentMap.get(cleanWc + ".txt");
    if (!lines || lines.length === 0) {
        for (const [k, v] of wildcardContentMap.entries()) {
            const base = k.split("/").pop().replace(/\.txt$/i, "");
            if (base === cleanWc) {
                lines = v;
                break;
            }
        }
    }
    return Array.isArray(lines) && lines.length > 0 ? lines : null;
}

function matchWildcardLineInText(cleanWc, targetText, exactOnly = false) {
    const lines = getWildcardLinesByCleanName(cleanWc);
    if (!lines || !targetText) return null;

    const normTarget = targetText.replace(/\s+/g, " ").trim();
    if (!normTarget) return null;

    const sortedLines = [...lines].sort((a, b) => b.length - a.length);
    if (exactOnly) {
        for (const line of sortedLines) {
            if (line && line.replace(/\s+/g, " ").trim() === normTarget) {
                return line;
            }
        }
        return null;
    }
    for (const line of sortedLines) {
        if (!line) continue;
        const normLine = line.replace(/\s+/g, " ").trim();
        if (targetText.includes(line) || (normLine && normTarget.includes(normLine))) {
            return line;
        }
    }
    return null;
}

function restoreEscapeSentinels(str) {
    return str
        .replace(/\uE000/g, "{")
        .replace(/\uE001/g, "}")
        .replace(/\uE002/g, "__");
}

function alignTemplateSlots(cleanTemplate, normExec) {
    const prepared = cleanTemplate
        .replace(/\\\{/g, ESC_LBRACE_TOKEN)
        .replace(/\\\}/g, ESC_RBRACE_TOKEN)
        .replace(/\\__/g, ESC_DBLUND_TOKEN);

    const slots = [];
    const dpBraces = findTopLevelBraces(prepared).filter(b => b.content.includes("|") || b.content.includes("$$"));
    for (const b of dpBraces) {
        slots.push({ type: "dp", rawInner: b.content, start: b.start, end: b.end });
    }

    const wcRegex = /__([a-zA-Z0-9_\-\/\s]+)__/g;
    let m;
    while ((m = wcRegex.exec(prepared)) !== null) {
        const rawName = m[1];
        const start = m.index;
        const end = start + m[0].length;
        const insideDp = dpBraces.some(b => start >= b.start && end <= b.end);
        if (insideDp) continue;
        const cleanWc = rawName.replace(/^__/, "").replace(/__$/, "").replace(/\\/g, "/").toLowerCase().trim();
        if (cleanWc) {
            slots.push({ type: "wc", cleanWc, start, end });
        }
    }

    if (slots.length === 0) {
        return { slots: [], windows: [] };
    }

    slots.sort((a, b) => a.start - b.start);

    const k = slots.length;
    const statics = new Array(k + 1);
    const restoreStatic = (s) => restoreEscapeSentinels(s).replace(/\s+/g, " ");

    statics[0] = restoreStatic(prepared.slice(0, slots[0].start)).trimStart();
    for (let i = 1; i < k; i++) {
        statics[i] = restoreStatic(prepared.slice(slots[i - 1].end, slots[i].start));
    }
    statics[k] = restoreStatic(prepared.slice(slots[k - 1].end)).trimEnd();

    const anchorPos = new Array(k + 1).fill(null);

    if (statics[0] === "") {
        anchorPos[0] = { start: 0, end: 0 };
    } else if (normExec.startsWith(statics[0])) {
        anchorPos[0] = { start: 0, end: statics[0].length };
    }

    if (statics[k] === "") {
        anchorPos[k] = { start: normExec.length, end: normExec.length };
    } else if (normExec.endsWith(statics[k])) {
        anchorPos[k] = { start: normExec.length - statics[k].length, end: normExec.length };
    }

    // Only accept interior anchors that are distinctive and occur strictly once in normExec
    for (let i = 1; i < k; i++) {
        const anchor = statics[i];
        const distinctive = anchor.replace(/[\s,.;:|/\\\-_()]+/g, "");
        if (distinctive.length < 3) continue;
        const firstIdx = normExec.indexOf(anchor);
        if (firstIdx !== -1 && normExec.indexOf(anchor, firstIdx + 1) === -1) {
            anchorPos[i] = { start: firstIdx, end: firstIdx + anchor.length };
        }
    }

    // Drop any interior anchor that overlaps boundary anchors or violates monotonic order
    const minInteriorStart = anchorPos[0] ? anchorPos[0].end : 0;
    const maxInteriorEnd = anchorPos[k] ? anchorPos[k].start : normExec.length;
    for (let i = 1; i < k; i++) {
        const a = anchorPos[i];
        if (!a) continue;
        if (a.start < minInteriorStart || a.end > maxInteriorEnd) {
            anchorPos[i] = null;
        }
    }
    for (let i = 1; i < k; i++) {
        if (!anchorPos[i]) continue;
        for (let j = i + 1; j < k; j++) {
            if (!anchorPos[j]) continue;
            if (anchorPos[i].end > anchorPos[j].start) {
                anchorPos[i] = null;
                anchorPos[j] = null;
                break;
            }
        }
    }

    const windows = new Array(k);
    for (let s = 0; s < k; s++) {
        let leftIdx = -1;
        for (let i = s; i >= 0; i--) {
            if (anchorPos[i]) {
                leftIdx = i;
                break;
            }
        }
        let rightIdx = -1;
        for (let i = s + 1; i <= k; i++) {
            if (anchorPos[i]) {
                rightIdx = i;
                break;
            }
        }

        const winStart = leftIdx !== -1 ? anchorPos[leftIdx].end : 0;
        const winEnd = rightIdx !== -1 ? anchorPos[rightIdx].start : normExec.length;
        const isExactSingleSlot = (leftIdx === s && rightIdx === s + 1 && winStart <= winEnd);
        const text = (winStart <= winEnd) ? normExec.slice(winStart, winEnd).trim() : normExec;

        windows[s] = { text, isExactSingleSlot };
    }

    return { slots, windows };
}

function extractChoicesFromTemplate(template, executedText, dpMap, wcMap) {
    if (!template || !executedText || typeof template !== "string" || typeof executedText !== "string") {
        return;
    }

    const cleanTemplate = stripComments(template);
    const normExec = executedText.replace(/\s+/g, " ").trim();

    function matchDynamicBrace(rawInner, targetExec, isExactSlot, allowEmptyFallback) {
        const quantMatch = rawInner.match(/^(\d+(?:-\d+)?)\$\$(?:(.*?)\$\$)?(.*)$/s);
        const separator = (quantMatch && quantMatch[2] !== undefined && quantMatch[2] !== null) ? quantMatch[2] : ", ";
        const choicesStr = quantMatch ? quantMatch[3] : rawInner;
        const choices = splitTopLevelChoices(choicesStr);
        const hasEmptyChoice = choices.some(c => c.trim() === "");

        if (isExactSlot && targetExec === "" && hasEmptyChoice) {
            return { matched: "", items: [], isEmpty: true };
        }

        let minPick = 1;
        let maxPick = 1;
        if (quantMatch) {
            const countSpec = quantMatch[1];
            if (countSpec.includes("-")) {
                const [loStr, hiStr] = countSpec.split("-");
                minPick = Math.max(1, parseInt(loStr, 10) || 1);
                maxPick = Math.max(minPick, parseInt(hiStr, 10) || minPick);
            } else {
                minPick = Math.max(1, parseInt(countSpec, 10) || 1);
                maxPick = minPick;
            }
        }

        if (quantMatch && maxPick > 1) {
            const matchedCandidates = [];
            for (const c of choices) {
                const cand = c.trim();
                if (!cand) continue;

                const wm = cand.match(/^(\d+(?:\.\d+)?)::(.*)$/s);
                const candContent = wm ? wm[2].trim() : cand;
                if (!candContent) continue;

                const plain = restoreEscapeSentinels(stripAllBraces(candContent)).replace(/\s+/g, " ").trim();
                const tags = plain.split(",").map(t => t.replace(/\s+/g, " ").trim()).filter(t => t.length > 2);

                let pos = -1;
                let end = -1;
                let score = 0;

                if (tags.length > 0) {
                    const matchingTags = tags.filter(t => targetExec.includes(t));
                    if (matchingTags.length === tags.length) {
                        pos = targetExec.indexOf(tags[0]);
                        const lastTag = tags[tags.length - 1];
                        const lastPos = targetExec.indexOf(lastTag, Math.max(0, pos));
                        end = lastPos !== -1 ? lastPos + lastTag.length : pos + plain.length;
                        score = plain.length;
                    }
                } else if (plain) {
                    pos = targetExec.indexOf(plain);
                    if (pos !== -1) {
                        end = pos + plain.length;
                        score = plain.length;
                    }
                } else if (candContent.includes("{")) {
                    const innerBraces = findTopLevelBraces(candContent);
                    let innerScore = 0;
                    let earliestPos = -1;
                    let latestEnd = -1;
                    for (const ib of innerBraces) {
                        const subChoices = splitTopLevelChoices(ib.content);
                        for (const sc of subChoices) {
                            const scPlain = restoreEscapeSentinels(stripAllBraces(sc)).replace(/\s+/g, " ").trim();
                            if (scPlain) {
                                const p = targetExec.indexOf(scPlain);
                                if (p !== -1) {
                                    innerScore += scPlain.length;
                                    if (earliestPos === -1 || p < earliestPos) earliestPos = p;
                                    if (p + scPlain.length > latestEnd) latestEnd = p + scPlain.length;
                                }
                            }
                        }
                    }
                    if (innerScore > 0) {
                        pos = earliestPos;
                        end = latestEnd;
                        score = innerScore;
                    }
                }

                if (pos !== -1) {
                    matchedCandidates.push({ content: candContent, pos, end, score });
                }
            }

            if (matchedCandidates.length > 0) {
                matchedCandidates.sort((a, b) => b.score - a.score);
                const deduped = [];
                for (const item of matchedCandidates) {
                    const overlaps = deduped.some(kept => item.pos >= kept.pos && item.end <= kept.end);
                    if (!overlaps) deduped.push(item);
                }
                deduped.sort((a, b) => a.pos - b.pos);

                const normSep = separator.replace(/\s+/g, " ").trim();
                const chains = [];
                let currentChain = [deduped[0]];
                for (let i = 1; i < deduped.length; i++) {
                    const prev = currentChain[currentChain.length - 1];
                    const curr = deduped[i];
                    const gap = targetExec.slice(prev.end, curr.pos).trim();
                    if (gap === normSep && currentChain.length < maxPick) {
                        currentChain.push(curr);
                    } else {
                        chains.push(currentChain);
                        currentChain = [curr];
                    }
                }
                chains.push(currentChain);

                let selected = chains[0];
                for (let i = 1; i < chains.length; i++) {
                    if (chains[i].length > selected.length) {
                        selected = chains[i];
                    }
                }
                if (selected.length < minPick && deduped.length > selected.length) {
                    selected = deduped.slice(0, maxPick);
                }

                const items = selected.map(item => item.content);
                return { matched: items.join(separator), items, isEmpty: false };
            }

            if (allowEmptyFallback && hasEmptyChoice) {
                return { matched: "", items: [], isEmpty: true };
            }
            return null;
        }

        let matchedChoice = null;
        let bestScore = 0;

        if (isExactSlot) {
            for (const c of choices) {
                const cand = c.trim();
                if (!cand) continue;
                const wm = cand.match(/^(\d+(?:\.\d+)?)::(.*)$/s);
                const candContent = wm ? wm[2].trim() : cand;
                if (!candContent.includes("{") && !candContent.includes("__")) {
                    const normCand = restoreEscapeSentinels(candContent).replace(/\s+/g, " ").trim();
                    if (normCand === targetExec) {
                        return { matched: candContent, items: [candContent], isEmpty: false };
                    }
                }
            }
        }

        for (const c of choices) {
            const cand = c.trim();
            if (!cand) continue;

            const wm = cand.match(/^(\d+(?:\.\d+)?)::(.*)$/s);
            const candContent = wm ? wm[2].trim() : cand;

            const wcOnlyMatch = candContent.match(/^__([a-zA-Z0-9_\-\/\s]+)__$/);
            if (wcOnlyMatch) {
                const cleanWc = wcOnlyMatch[1].replace(/\\/g, "/").toLowerCase().trim();
                const matchedLine = matchWildcardLineInText(cleanWc, targetExec, isExactSlot);
                if (matchedLine && matchedLine.length > bestScore) {
                    bestScore = matchedLine.length;
                    matchedChoice = candContent;
                }
                continue;
            }

            const plain = restoreEscapeSentinels(stripAllBraces(candContent)).replace(/\s+/g, " ").trim();
            const tags = plain.split(",").map(t => t.replace(/\s+/g, " ").trim()).filter(t => t.length > 2);

            if (tags.length > 0) {
                const matchingTags = tags.filter(t => targetExec.includes(t));
                if (matchingTags.length === tags.length && plain.length > bestScore) {
                    bestScore = plain.length;
                    matchedChoice = candContent;
                }
            } else if (plain && targetExec.includes(plain) && plain.length > bestScore) {
                bestScore = plain.length;
                matchedChoice = candContent;
            } else if (candContent.includes("{")) {
                // Fallback for candidates whose text is entirely inside nested braces
                const innerBraces = findTopLevelBraces(candContent);
                let innerScore = 0;
                for (const ib of innerBraces) {
                    const subChoices = splitTopLevelChoices(ib.content);
                    for (const sc of subChoices) {
                        const scPlain = restoreEscapeSentinels(stripAllBraces(sc)).replace(/\s+/g, " ").trim();
                        if (scPlain && targetExec.includes(scPlain)) {
                            innerScore += scPlain.length;
                        }
                    }
                }
                if (innerScore > bestScore) {
                    bestScore = innerScore;
                    matchedChoice = candContent;
                }
            }
        }

        if (matchedChoice !== null) {
            return { matched: matchedChoice, items: [matchedChoice], isEmpty: false };
        }
        if (allowEmptyFallback && hasEmptyChoice) {
            return { matched: "", items: [], isEmpty: true };
        }
        return null;
    }

    function applyDynamicMatch(rawInner, targetExec, isExactSlot) {
        let res = matchDynamicBrace(rawInner, targetExec, isExactSlot, targetExec === normExec);
        let usedExec = targetExec;
        if (!res && targetExec !== normExec) {
            res = matchDynamicBrace(rawInner, normExec, false, true);
            usedExec = normExec;
        }
        if (!res) return;

        const key = "dp:" + rawInner;
        if (res.isEmpty) {
            if (!dpMap.has(key) || dpMap.get(key) === "") {
                dpMap.set(key, "");
            }
            return;
        }
        dpMap.set(key, res.matched);
        for (const item of res.items) {
            extractRecursive(item, usedExec);
        }
    }

    function extractRecursive(text, scopeExec = normExec) {
        const topBraces = findTopLevelBraces(text);
        for (const brace of topBraces) {
            const rawInner = brace.content;
            if (!rawInner.includes("|") && !rawInner.includes("$$")) continue;
            applyDynamicMatch(rawInner, scopeExec, false);
        }
    }

    const { slots, windows } = alignTemplateSlots(cleanTemplate, normExec);
    for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const win = windows[i];
        if (slot.type === "dp") {
            applyDynamicMatch(slot.rawInner, win.text, win.isExactSingleSlot);
        } else if (slot.type === "wc") {
            const wcKey = "wc:" + slot.cleanWc;
            if (wcMap.has(wcKey)) continue;
            if (win.isExactSingleSlot) {
                const exactLine = matchWildcardLineInText(slot.cleanWc, win.text, true);
                if (exactLine) {
                    wcMap.set(wcKey, exactLine);
                } else if (win.text.length > 0) {
                    // Preserve complete anchored expansion (covers nested DP inside wildcard and deleted/edited files)
                    wcMap.set(wcKey, win.text);
                }
            } else {
                let matchedLine = matchWildcardLineInText(slot.cleanWc, win.text, false);
                if (!matchedLine && win.text !== normExec) {
                    matchedLine = matchWildcardLineInText(slot.cleanWc, executedText, false);
                }
                if (matchedLine) {
                    wcMap.set(wcKey, matchedLine);
                }
            }
        }
    }

    // Scan remaining unescaped wildcards (e.g. wildcards nested inside dynamic prompt choices)
    const preparedForWc = cleanTemplate.replace(/\\__/g, ESC_DBLUND_TOKEN);
    const wcRegex = /__([a-zA-Z0-9_\-\/\s]+)__/g;
    let m;
    while ((m = wcRegex.exec(preparedForWc)) !== null) {
        const rawWc = m[1];
        const cleanWc = rawWc.replace(/^__/, "").replace(/__$/, "").replace(/\\/g, "/").toLowerCase().trim();
        if (!cleanWc || wcMap.has("wc:" + cleanWc)) continue;

        const matchedLine = matchWildcardLineInText(cleanWc, executedText, false);
        if (matchedLine) {
            wcMap.set("wc:" + cleanWc, matchedLine);
        }
    }
}

function extractChoicesFromWorkflowAndPrompt(graphData, prompt) {
    if (!graphData || !prompt || typeof graphData !== "object" || typeof prompt !== "object") {
        return null;
    }

    const masterSeed = extractMasterSeed(prompt);
    const dpMap = new Map();
    const wcMap = new Map();
    const nodeExactMatches = new Map();

    const nodes = Array.isArray(graphData.nodes) ? graphData.nodes : [];
    for (const node of nodes) {
        if (!node || node.id === undefined) continue;
        const promptNode = prompt[String(node.id)] || prompt[Number(node.id)];
        if (!promptNode || !promptNode.inputs || typeof promptNode.inputs !== "object") continue;

        let widgetValues = Array.isArray(node.widgets_values)
            ? node.widgets_values
            : (node.widgets_values && typeof node.widgets_values === "object"
                ? Object.values(node.widgets_values)
                : (node.widgets_values ? [node.widgets_values] : []));

        if (widgetValues.length === 0 && typeof app !== "undefined" && app.graph?._nodes) {
            const canvasNode = app.graph._nodes.find(n => n && String(n.id) === String(node.id));
            if (canvasNode && Array.isArray(canvasNode.widgets)) {
                widgetValues = canvasNode.widgets.map(w => w?.value).filter(v => typeof v === "string");
            }
        }

        for (const widgetVal of widgetValues) {
            if (typeof widgetVal !== "string" || (!widgetVal.includes("{") && !widgetVal.includes("__"))) continue;

            const cleanTmpl = stripComments(widgetVal);
            const staticSkeleton = stripAllBraces(cleanTmpl).replace(/__[\w\s/\\.-]+?__/g, " ");
            const staticTags = staticSkeleton
                .split(",")
                .map(t => t.replace(/\s+/g, " ").trim())
                .filter(t => t.length > 2);

            for (const inputKey of Object.keys(promptNode.inputs)) {
                const executedVal = promptNode.inputs[inputKey];
                if (typeof executedVal !== "string") continue;

                if (staticTags.length > 0) {
                    const normExec = executedVal.replace(/\s+/g, " ").trim();
                    const matchedStatic = staticTags.filter(t => normExec.includes(t));
                    const ratio = matchedStatic.length / staticTags.length;
                    if (matchedStatic.length === 0 || (staticTags.length >= 3 && ratio < 0.1)) {
                        continue;
                    }
                }

                nodeExactMatches.set(`${node.id}:${inputKey}`, {
                    template: widgetVal,
                    executed: executedVal
                });

                extractChoicesFromTemplate(widgetVal, executedVal, dpMap, wcMap);
            }
        }
    }

    if (dpMap.size > 0 || wcMap.size > 0 || nodeExactMatches.size > 0) {
        return { masterSeed, dpMap, wcMap, nodeExactMatches };
    }

    return null;
}

function pickWeighted(choices, rng) {
    if (!choices || choices.length === 0) return "";
    if (choices.length === 1) return choices[0].text;

    let totalWeight = 0;
    for (const c of choices) {
        totalWeight += c.weight;
    }

    let r = rng() * totalWeight;
    for (const c of choices) {
        r -= c.weight;
        if (r <= 0) {
            return c.text;
        }
    }

    return choices[choices.length - 1].text;
}

function resolveDynamicPrompt(innerContent, optionsOrRng, maybeSessionCache) {
    if (!innerContent) return "";

    const options = typeof optionsOrRng === "object" && optionsOrRng !== null ? optionsOrRng : {
        rng: typeof optionsOrRng === "function" ? optionsOrRng : () => Math.random(),
        sessionCache: maybeSessionCache
    };

    const rng = options.dpRng || options.rng || (() => Math.random());
    const sessionCache = options.sessionCache;

    const cacheKey = "dp:" + innerContent;
    if (sessionCache && sessionCache.has(cacheKey)) {
        return sessionCache.get(cacheKey);
    }

    if (options.keepLastDP && options.lastSnapshot?.dpMap && options.lastSnapshot.dpMap.has(cacheKey)) {
        const remembered = options.lastSnapshot.dpMap.get(cacheKey);
        if (sessionCache) sessionCache.set(cacheKey, remembered);
        if (options.currentSnapshot?.dpMap) options.currentSnapshot.dpMap.set(cacheKey, remembered);
        return remembered;
    }

    let countSpec = "1";
    let separator = ", ";
    let choicesStr = innerContent;

    const quantMatch = innerContent.match(/^(\d+(?:-\d+)?)\$\$(?:(.*?)\$\$)?(.*)$/s);
    if (quantMatch) {
        countSpec = quantMatch[1];
        if (quantMatch[2] !== undefined && quantMatch[2] !== null) {
            separator = quantMatch[2];
        }
        choicesStr = quantMatch[3];
    } else if (!innerContent.includes("|")) {
        return "{" + innerContent + "}";
    }

    const rawChoices = parseChoices(choicesStr);
    if (rawChoices.length === 0) return "";

    const validChoices = rawChoices.filter(c => {
        const text = c.text.trim();
        if (!text) return true;
        const wcMatch = text.match(/^__([a-zA-Z0-9_\-\/\s]+)__$/);
        if (wcMatch) {
            return isWildcardAvailable(wcMatch[1], options);
        }
        return true;
    });
    const choices = validChoices.length > 0 ? validChoices : [{ text: "", weight: 1.0 }];

    let pickCount = 1;
    if (countSpec.includes("-")) {
        const [minStr, maxStr] = countSpec.split("-");
        const min = parseInt(minStr, 10) || 1;
        const max = parseInt(maxStr, 10) || min;
        pickCount = Math.floor(rng() * (max - min + 1)) + min;
    } else {
        pickCount = parseInt(countSpec, 10) || 1;
    }

    pickCount = Math.max(1, pickCount);

    let result = "";
    if (pickCount === 1) {
        result = pickWeighted(choices, rng);
    } else {
        const selected = [];
        const pool = [...choices];

        for (let i = 0; i < pickCount; i++) {
            if (pool.length === 0) break;
            const chosenText = pickWeighted(pool, rng);
            selected.push(chosenText);

            const idx = pool.findIndex(c => c.text === chosenText);
            if (idx !== -1) {
                pool.splice(idx, 1);
            }
        }
        result = selected.join(separator);
    }

    if (sessionCache) {
        sessionCache.set(cacheKey, result);
    }
    if (options.currentSnapshot?.dpMap) {
        options.currentSnapshot.dpMap.set(cacheKey, result);
    }

    return result;
}

function isWildcardAvailable(rawName, options) {
    const clean = rawName.replace(/^__/, "").replace(/__$/, "").replace(/\\/g, "/").toLowerCase().trim();
    if (!clean) return false;
    if (options?.keepLastWC && options?.lastSnapshot?.wcMap && options.lastSnapshot.wcMap.has("wc:" + clean)) {
        return true;
    }
    if (wildcardContentMap.has(clean) || wildcardContentMap.has(clean + ".txt")) {
        return true;
    }
    for (const k of wildcardContentMap.keys()) {
        const base = k.split("/").pop().replace(/\.txt$/i, "");
        if (base === clean) return true;
    }
    return false;
}

function resolveWildcard(rawName, options, visitedSet) {
    const clean = rawName.replace(/^__/, "").replace(/__$/, "").replace(/\\/g, "/").toLowerCase().trim();
    if (!clean) return "";

    const cacheKey = "wc:" + clean;
    if (options.sessionCache && options.sessionCache.has(cacheKey)) {
        return options.sessionCache.get(cacheKey);
    }

    if (options.keepLastWC && options.lastSnapshot?.wcMap && options.lastSnapshot.wcMap.has(cacheKey)) {
        const remembered = options.lastSnapshot.wcMap.get(cacheKey);
        if (options.sessionCache) options.sessionCache.set(cacheKey, remembered);
        if (options.currentSnapshot?.wcMap) options.currentSnapshot.wcMap.set(cacheKey, remembered);
        return remembered;
    }

    // Prevent circular wildcard recursion
    if (visitedSet.has(clean)) {
        return "";
    }

    let lines = wildcardContentMap.get(clean) || wildcardContentMap.get(clean + ".txt");
    if (!lines || lines.length === 0) {
        for (const [k, v] of wildcardContentMap.entries()) {
            const base = k.split("/").pop().replace(/\.txt$/i, "");
            if (base === clean) {
                lines = v;
                break;
            }
        }
    }

    if (!lines || lines.length === 0) {
        console.warn(`[Autocomplete++] Wildcard not found: "__${rawName}__". Stripping from prompt.`);
        return "";
    }

    const validLines = lines.map(l => l.trim()).filter(l => l && !l.startsWith("#"));
    if (validLines.length === 0) return "";

    let chosenLine = "";
    if (options.isSequential) {
        const curIdx = sequentialIndexMap.get(clean) || 0;
        chosenLine = validLines[curIdx % validLines.length];
        sequentialIndexMap.set(clean, curIdx + 1);
    } else {
        const rng = options.wildcardRng || options.rng;
        const idx = Math.floor(rng() * validLines.length);
        chosenLine = validLines[idx];
    }

    const nextVisited = new Set(visitedSet);
    nextVisited.add(clean);

    const resolved = expandPromptString(chosenLine, options, nextVisited, options.depth + 1);

    if (options.sessionCache) {
        options.sessionCache.set(cacheKey, resolved);
    }
    if (options.currentSnapshot?.wcMap) {
        options.currentSnapshot.wcMap.set(cacheKey, resolved);
    }

    return resolved;
}

export function expandPromptString(text, options, visitedSet = new Set(), depth = 0) {
    if (!text || typeof text !== "string") return text;
    if (depth > 20) return text;

    const updatedOptions = { ...options, depth };

    let processed = depth === 0 ? stripComments(text) : text;

    processed = processed
        .replace(/\\\{/g, ESC_LBRACE_TOKEN)
        .replace(/\\\}/g, ESC_RBRACE_TOKEN)
        .replace(/\\__/g, ESC_DBLUND_TOKEN);

    let dpLimit = 30;
    while (dpLimit > 0 && processed.includes("{")) {
        const topBraces = findTopLevelBraces(processed);
        if (topBraces.length === 0) break;
        dpLimit--;
        let changed = false;
        for (let i = topBraces.length - 1; i >= 0; i--) {
            const brace = topBraces[i];
            const rawInner = brace.content;
            if (!rawInner.includes("|") && !rawInner.includes("$$")) continue;
            const resolved = resolveDynamicPrompt(rawInner, updatedOptions);
            processed = processed.slice(0, brace.start) + resolved + processed.slice(brace.end);
            changed = true;
        }
        if (!changed) break;
    }

    let wcLimit = 30;
    while (wcLimit > 0 && /__([a-zA-Z0-9_\-\/\s]+)__/.test(processed)) {
        wcLimit--;
        processed = processed.replace(/__([a-zA-Z0-9_\-\/\s]+)__/g, (_, name) => {
            return resolveWildcard(name.trim(), updatedOptions, visitedSet);
        });
    }

    processed = restoreEscapeSentinels(processed);

    if (depth === 0) {
        processed = stripComments(processed);
    }

    return processed;
}

export function getCanvasGroundTruth() {
    const canvasGroundTruth = new Map();
    const rootGraph =
        (typeof app !== "undefined" && (app.rootGraph || app.graph)) ||
        getAppGraph();
    if (!rootGraph) return canvasGroundTruth;

    const visited = new Set();
    const collectFromGraph = (graph, prefix = "") => {
        if (!graph || visited.has(graph) || !Array.isArray(graph._nodes)) return;
        visited.add(graph);

        for (const node of graph._nodes) {
            if (!node) continue;
            const fullId = prefix ? `${prefix}:${node.id}` : String(node.id);
            if (Array.isArray(node.widgets)) {
                for (const w of node.widgets) {
                    if (w && typeof w.value === "string" && w.name) {
                        canvasGroundTruth.set(fullId + ":" + w.name, w.value);
                    }
                }
            }
            if (node.subgraph) {
                collectFromGraph(node.subgraph, fullId);
            }
        }
    };

    collectFromGraph(rootGraph);
    return canvasGroundTruth;
}

export function processPromptPayload(payload, canvasGroundTruth = null) {
    if (!payload || typeof payload !== "object") {
        return payload;
    }

    const promptGraph = payload.prompt || payload.output;
    if (!promptGraph || typeof promptGraph !== "object") {
        return payload;
    }

    if (!canvasGroundTruth) {
        canvasGroundTruth = getCanvasGroundTruth();
    }

    const controller = getCanvasControllerOverrides();

    let isEnabled = settingValues.enablePromptExpansion !== false;
    if (controller.hasController) {
        if (controller.expansionEngine === "Enabled" || controller.expansionEngine.includes("Enabled")) isEnabled = true;
        else if (controller.expansionEngine === "Disabled" || controller.expansionEngine.includes("Disabled")) isEnabled = false;
    }

    if (!isEnabled) {
        return payload;
    }

    const masterSeed = extractMasterSeed(promptGraph);

    let wcMode = settingValues.wildcardMode || "Random";
    if (controller.hasController && controller.wildcardMode && !controller.wildcardMode.startsWith("Default")) {
        if (controller.wildcardMode.includes("Sequential")) wcMode = "Sequential";
        else if (controller.wildcardMode.includes("Keep Last Choice")) wcMode = "Keep Last Choice";
        else if (controller.wildcardMode.includes("Follow Seed")) wcMode = "Follow Seed";
        else if (controller.wildcardMode.includes("Random")) wcMode = "Random";
    }

    let dpMode = settingValues.dynamicPromptMode || "Random";
    if (controller.hasController && controller.dynamicPromptMode && !controller.dynamicPromptMode.startsWith("Default")) {
        if (controller.dynamicPromptMode.includes("Keep Last Choice")) dpMode = "Keep Last Choice";
        else if (controller.dynamicPromptMode.includes("Follow Seed")) dpMode = "Follow Seed";
        else if (controller.dynamicPromptMode.includes("Random")) dpMode = "Random";
    }

    if (importedPngSnapshot && restoreChoicesEnabled()) {
        try {
            const isSeedSameAsImport = (
                importedPngSnapshot.masterSeed !== null &&
                masterSeed !== null &&
                String(importedPngSnapshot.masterSeed) === String(masterSeed)
            );
            const isKeepLastActive = (dpMode === "Keep Last Choice" || wcMode === "Keep Last Choice");

            if (isSeedSameAsImport && isKeepLastActive) {
                lastExecutionSnapshot = {
                    masterSeed: importedPngSnapshot.masterSeed,
                    dpMap: new Map(importedPngSnapshot.dpMap),
                    wcMap: new Map(importedPngSnapshot.wcMap),
                    nodeExactMatches: importedPngSnapshot.nodeExactMatches ? new Map(importedPngSnapshot.nodeExactMatches) : new Map()
                };
                logDebug("[Autocomplete++] Restored choices from imported PNG workflow into active execution snapshot.");
            }
        } catch (e) {
            console.warn("[Autocomplete++] Error applying imported PNG snapshot:", e);
        } finally {
            importedPngSnapshot = null;
        }
    }

    const isSeedSame = (
        lastExecutionSnapshot.masterSeed !== null &&
        masterSeed !== null &&
        masterSeed !== undefined &&
        String(lastExecutionSnapshot.masterSeed) === String(masterSeed)
    );
    const keepLastDP = (dpMode === "Keep Last Choice" && isSeedSame);
    const keepLastWC = (wcMode === "Keep Last Choice" && isSeedSame);

    const isSequential = wcMode === "Sequential";
    const wildcardFollowSeed = wcMode === "Follow Seed";
    const dpFollowSeed = dpMode === "Follow Seed";

    const wildcardRng = wildcardFollowSeed ? createSeededRng(masterSeed) : () => Math.random();
    const dpRng = dpFollowSeed ? createSeededRng(masterSeed) : () => Math.random();

    // Share sampled choices across multi-pass nodes in the same run
    const sessionCache = new Map();
    const currentExecutionSnapshot = {
        masterSeed,
        dpMap: new Map(),
        wcMap: new Map(),
        nodeExactMatches: lastExecutionSnapshot.nodeExactMatches ? new Map(lastExecutionSnapshot.nodeExactMatches) : new Map()
    };

    const expandOptions = {
        seed: masterSeed,
        isSequential,
        wcMode,
        dpMode,
        keepLastDP,
        keepLastWC,
        lastSnapshot: lastExecutionSnapshot,
        currentSnapshot: currentExecutionSnapshot,
        rng: dpRng,
        dpRng: dpRng,
        wildcardRng: wildcardRng,
        sessionCache
    };

    const wcModeLabel = isSequential ? "Sequential" : (wcMode === "Keep Last Choice" ? (keepLastWC ? "Keep Last (Reused)" : "Keep Last (New Roll)") : (wildcardFollowSeed ? "Follow Seed" : "Random"));
    const dpModeLabel = dpMode === "Keep Last Choice" ? (keepLastDP ? "Keep Last (Reused)" : "Keep Last (New Roll)") : (dpFollowSeed ? "Follow Seed" : "Random");
    logDebug(`[Autocomplete++] Prompt Expander active: Master Seed = ${masterSeed}, Wildcards = ${wcModeLabel}, DynamicPrompts = ${dpModeLabel}`);

    for (const nodeId of Object.keys(promptGraph)) {
        const node = promptGraph[nodeId];
        if (!node || !node.inputs || typeof node.inputs !== "object") continue;

        for (const inputKey of Object.keys(node.inputs)) {
            let val = node.inputs[inputKey];

            // Restore raw canvas template only for literal string inputs (never overwrite linked arrays)
            if (typeof val === "string" && canvasGroundTruth) {
                const truthKey = nodeId + ":" + inputKey;
                if (canvasGroundTruth.has(truthKey)) {
                    val = canvasGroundTruth.get(truthKey);
                }
            }

            if (typeof val === "string") {
                const matchKey = `${nodeId}:${inputKey}`;
                const fastPathInfo = lastExecutionSnapshot.nodeExactMatches?.get(matchKey);
                const hasWildcards = val.includes("__");
                const canFastPath = fastPathInfo &&
                    keepLastDP &&
                    (!hasWildcards || keepLastWC) &&
                    (val.replace(/\r\n/g, "\n").trim() === fastPathInfo.template.replace(/\r\n/g, "\n").trim());

                if (canFastPath) {
                    logDebug(`[Autocomplete++] Node #${nodeId} (${node.class_type || "Node"}) [${inputKey}] Fast-Path Passthrough: original PNG executed prompt restored.`);
                    node.inputs[inputKey] = fastPathInfo.executed;
                    continue;
                }

                if (val.includes("{") || val.includes("__") || val.includes("//") || val.includes("/*")) {
                    const expanded = expandPromptString(val, expandOptions);
                    logDebug(`[Autocomplete++] Node #${nodeId} (${node.class_type || "Node"}) [${inputKey}] expanded: "${val}" -> "${expanded}"`);
                    node.inputs[inputKey] = expanded;
                }
            }
        }
    }

    const hasNewExpansions = (currentExecutionSnapshot.dpMap.size > 0 || currentExecutionSnapshot.wcMap.size > 0);
    if (hasNewExpansions || !isSeedSame) {
        lastExecutionSnapshot = currentExecutionSnapshot;
    }

    return payload;
}

export function setupPromptExpansionInterceptor() {
    loadAllWildcardData();

    if (typeof window !== "undefined") {
        restoreObserverReady = true;
        window.addEventListener("autocomplete-restore-choices-changed", syncRestoreChoicesInterception);
        syncRestoreChoicesInterception();

        const isCandidateLocalPng = (file) => {
            if (!file || !(file instanceof Blob)) return false;
            const lowerType = (file.type || "").toLowerCase();
            const lowerName = (file.name || "").toLowerCase();
            if (lowerType === "image/png" || lowerName.endsWith(".png")) return true;
            if (lowerType && lowerType !== "application/octet-stream") return false;
            if (lowerName && /\.[a-z0-9]+$/i.test(lowerName) && !lowerName.endsWith(".png")) return false;
            return true;
        };

        const handleLocalFile = (file) => {
            if (!restoreChoicesEnabled()) return;
            if (!file) return;
            if (file === pendingLocalFile && (pendingLocalFileParsePromise || pendingLocalParsed)) return;

            if (!isCandidateLocalPng(file)) {
                clearPendingLocalFileState();
                return;
            }

            clearPendingLocalFileState();
            const parseId = pendingLocalFileParseId;
            pendingLocalFile = file;
            pendingLocalTimestamp = Date.now();
            pendingLocalFileParsePromise = parsePngMetadata(file).then((meta) => {
                if (!restoreChoicesEnabled()) return null;
                if (meta && isValidExecutionPrompt(meta.prompt)) {
                    if (meta.workflow) {
                        cacheWorkflowPrompt(meta.workflow, meta.prompt);
                    }
                    if (parseId === pendingLocalFileParseId) {
                        pendingLocalPrompt = meta.prompt;
                        pendingLocalWorkflow = meta.workflow || null;
                    }
                    return meta.prompt;
                }
                return null;
            }).catch(() => null).finally(() => {
                if (parseId === pendingLocalFileParseId) {
                    pendingLocalParsed = true;
                    pendingLocalFileParsePromise = null;
                }
            });
        };

        window.addEventListener("drop", (e) => {
            const file = e.dataTransfer?.files?.[0];
            if (file) {
                handleLocalFile(file);
            }
        }, true);

        window.addEventListener("paste", (e) => {
            let file = e.clipboardData?.files?.[0] || null;
            if (!file && e.clipboardData?.items) {
                for (let i = 0; i < e.clipboardData.items.length; i++) {
                    const item = e.clipboardData.items[i];
                    if (item && item.kind === "file" && (!item.type || item.type === "image/png")) {
                        file = item.getAsFile ? item.getAsFile() : null;
                        if (file) break;
                    }
                }
            }
            if (file) {
                handleLocalFile(file);
            }
        }, true);

        if (typeof app !== "undefined" && app.handleFile) {
            const rawHandleFile = app.handleFile;
            const origHandleFile = (...args) => rawHandleFile.apply(app, args);
            app.handleFile = async function (file) {
                if (file) {
                    handleLocalFile(file);
                }
                return origHandleFile.apply(this, arguments);
            };
        }
    }

    if (typeof app !== "undefined" && app.loadGraphData) {
        const rawLoadGraphData = app.loadGraphData;
        const origLoadGraphData = (...args) => rawLoadGraphData.apply(app, args);
        app.loadGraphData = async function (graphData, clean, restore_view, workflow) {
            try {
                if (!restoreChoicesEnabled()) {
                    importedPngSnapshot = null;
                    clearPendingLocalFileState();
                } else if (graphData && typeof graphData === "object") {
                    const sig = buildWorkflowSignature(graphData);
                    if (!sig.hasTemplates) {
                        // Do not clear in-flight local PNG state here: tab creation may load a blank graph before the dropped PNG workflow
                        importedPngSnapshot = null;
                    } else {
                        if (pendingLocalFileParsePromise) {
                            let waitTimer = null;
                            const waitTimeout = new Promise((resolve) => {
                                waitTimer = setTimeout(() => resolve(null), LOCAL_FILE_PARSE_WAIT_MS);
                            });
                            try {
                                await Promise.race([pendingLocalFileParsePromise, waitTimeout]);
                            } finally {
                                if (waitTimer !== null) clearTimeout(waitTimer);
                            }
                        }

                        let activePrompt = null;
                        let consumedLocalPrompt = false;

                        if (isValidExecutionPrompt(workflow)) {
                            activePrompt = workflow;
                        }

                        if (!activePrompt && pendingLocalPrompt && pendingLocalWorkflow) {
                            if (workflowsLikelyMatch(graphData, pendingLocalWorkflow, pendingLocalPrompt, sig)) {
                                activePrompt = pendingLocalPrompt;
                                consumedLocalPrompt = true;
                            }
                        }

                        if (!activePrompt) {
                            if (recentPngBlobs.length > 0) {
                                await flushRecentPngBlobsIntoCache();
                            }
                            activePrompt = findMatchingObservedPrompt(graphData, sig);
                        }

                        if (!activePrompt && pendingLocalPrompt && !pendingLocalWorkflow) {
                            const isFreshLocal = (Date.now() - pendingLocalTimestamp) <= 10000;
                            if (isFreshLocal) {
                                const localSeed = extractMasterSeed(pendingLocalPrompt);
                                if (sig.numberSet.size === 0 || (localSeed !== null && localSeed !== undefined && sig.numberSet.has(String(localSeed)))) {
                                    activePrompt = pendingLocalPrompt;
                                    consumedLocalPrompt = true;
                                }
                            }
                        }

                        if (consumedLocalPrompt) {
                            clearPendingLocalFileState();
                        }

                        if (activePrompt && isValidExecutionPrompt(activePrompt)) {
                            importedPngSnapshot = extractChoicesFromWorkflowAndPrompt(graphData, activePrompt);
                            if (importedPngSnapshot) {
                                logDebug(`[Autocomplete++] Captured choices from imported workflow (Seed: ${importedPngSnapshot.masterSeed}, DP: ${importedPngSnapshot.dpMap.size}, WC: ${importedPngSnapshot.wcMap.size}).`);
                            }
                        } else {
                            importedPngSnapshot = null;
                        }
                    }
                } else {
                    importedPngSnapshot = null;
                }
            } catch (_) {
                importedPngSnapshot = null;
            }
            return origLoadGraphData.apply(this, arguments);
        };
        logDebug("[Autocomplete++] Workflow load interceptor installed.");
    }

    if (typeof api !== "undefined" && api.fetchApi) {
        const rawFetchApi = api.fetchApi;
        const originalFetchApi = (...args) => rawFetchApi.apply(api, args);

        api.fetchApi = function (route, options) {
            try {
                if (
                    route === "/prompt" ||
                    route === "prompt" ||
                    (typeof route === "string" && route.endsWith("/prompt"))
                ) {
                    if (options && options.method === "POST" && typeof options.body === "string") {
                        const parsed = JSON.parse(options.body);
                        const canvasGroundTruth = getCanvasGroundTruth();
                        const processed = processPromptPayload(parsed, canvasGroundTruth);
                        options.body = JSON.stringify(processed);
                    }
                }
            } catch (err) {
                console.error("[Autocomplete++] Error in fetchApi prompt expansion interceptor:", err);
            }

            return originalFetchApi(route, options);
        };

        logDebug("[Autocomplete++] Network-level fetchApi expansion interceptor installed.");
    }

    logDebug("[Autocomplete++] Wildcard & Dynamic Prompts execution interceptors installed.");
}

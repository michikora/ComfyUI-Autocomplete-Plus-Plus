import { app } from "/scripts/app.js";
import { settingValues } from "./settings.js";
import { getActiveControllerNode, notifyControllerInteracted, getNodeForElement, getAppGraph, findNodeBodyElement, isVueNodesMode } from "./main.js";

function getTextareaLabelText(element) {
    if (!element) return "";
    const fromLabels = element.labels?.[0]?.textContent?.trim();
    if (fromLabels) return fromLabels;
    const widgetWrap = element.closest('[data-part="widget-textarea"]');
    const wrapLabel = widgetWrap?.querySelector("label")?.textContent?.trim();
    if (wrapLabel) return wrapLabel;
    const prev = element.previousElementSibling;
    if (prev) {
        if (prev.tagName === "LABEL") return prev.textContent.trim();
        const nestedLabel = prev.querySelector?.("label")?.textContent?.trim();
        if (nestedLabel) return nestedLabel;
    }
    return "";
}

export function getNodeForFormattingElement(element) {
    if (!element) return null;

    const resolved = getNodeForElement(element);
    if (resolved && (resolved.type === "AutocompletePlusFormattingController" || resolved.comfyClass === "AutocompletePlusFormattingController")) {
        return resolved;
    }

    try {
        const graph = getAppGraph() || app?.graph || app?.rootGraph || window.app?.graph;
        if (graph && graph._nodes) {
            for (const node of graph._nodes) {
                if (node.type === "AutocompletePlusFormattingController" || node.comfyClass === "AutocompletePlusFormattingController") {
                    if (node.widgets && Array.isArray(node.widgets)) {
                        for (const w of node.widgets) {
                            if (
                                w === element ||
                                w.element === element ||
                                w.inputEl === element ||
                                (w.element && typeof w.element.contains === "function" && w.element.contains(element)) ||
                                (w.inputEl && typeof w.inputEl.contains === "function" && w.inputEl.contains(element)) ||
                                (element.parentElement && (w.element === element.parentElement || w.inputEl === element.parentElement))
                            ) {
                                return node;
                            }
                        }
                    }
                }
            }
        }
    } catch (_) {}

    return null;
}

export function isKeepUnderscoresTextarea(element) {
    if (!element || element.tagName !== "TEXTAREA") return false;
    if (element.dataset?.acKeepUnderscores === "true" || element.getAttribute("data-ac-keep-underscores") === "true") {
        return true;
    }
    if (element.name === "keep_underscores_list") return true;
    if (element.id && String(element.id).includes("keep_underscores_list")) return true;

    const labelText = getTextareaLabelText(element);
    if (labelText === "keep_underscores_list" || labelText === "Keep Underscores for Tags") {
        element.dataset.acKeepUnderscores = "true";
        return true;
    }

    const domNodeType = element.closest("[node-type]")?.getAttribute("node-type");
    if (domNodeType === "AutocompletePlusFormattingController") {
        element.dataset.acKeepUnderscores = "true";
        return true;
    }

    if (getNodeForFormattingElement(element)) {
        element.dataset.acKeepUnderscores = "true";
        return true;
    }

    return false;
}

const KEEP_UNDERSCORES_ENABLED_PLACEHOLDER = "e.g. custom_tag, special_style...";
const KEEP_UNDERSCORES_DISABLED_TOOLTIP = "Set keep_underscores_mode to 'Append to Global List' or 'Override Global List' to edit this list.";

export function syncFormattingControllerWidgetState(node) {
    if (!node || !node.widgets) return;
    const modeWidget = node.widgets.find(w => w.name === "keep_underscores_mode");
    const listWidget = node.widgets.find(w => w.name === "keep_underscores_list");
    if (!modeWidget || !listWidget) return;

    const isEnabled = modeWidget.value === "Append to Global List" || modeWidget.value === "Override Global List";
    const isLinked =
        listWidget.type === "converted-widget" ||
        !!node.inputs?.some(inp => inp && inp.name === listWidget.name && inp.link != null);
    if (!isLinked) {
        // Legacy LiteGraph hides DOM widget overlays when widget.disabled is true; keep it false there and lock the textarea directly
        listWidget.disabled = isVueNodesMode(node) ? !isEnabled : false;
    }

    const textareas = new Set();
    const addCandidate = (el) => {
        if (!el) return;
        if (el.tagName === "TEXTAREA") {
            textareas.add(el);
        } else if (typeof el.querySelectorAll === "function") {
            el.querySelectorAll("textarea").forEach(t => textareas.add(t));
        }
    };
    addCandidate(listWidget.inputEl);
    addCandidate(listWidget.element);

    const nodeBody = findNodeBodyElement(node.id);
    if (nodeBody) {
        nodeBody.querySelectorAll("textarea").forEach(t => {
            const label = getTextareaLabelText(t);
            if (!label || label === "keep_underscores_list") {
                textareas.add(t);
            }
        });
    }

    textareas.forEach(textarea => {
        textarea.disabled = !isEnabled;
        textarea.readOnly = !isEnabled;
        textarea.tabIndex = isEnabled ? 0 : -1;
        textarea.dataset.acKeepUnderscores = "true";
        const wrap = textarea.closest('[data-part="widget-textarea"]');
        const legacyWrap = !wrap
            ? (listWidget.element && listWidget.element !== textarea ? listWidget.element : textarea.closest(".dom-widget"))
            : null;

        if (!isEnabled) {
            textarea.classList.add("ac-widget-disabled");
            textarea.setAttribute("title", KEEP_UNDERSCORES_DISABLED_TOOLTIP);
            textarea.placeholder = KEEP_UNDERSCORES_DISABLED_TOOLTIP;
            if (wrap) {
                wrap.classList.add("ac-widget-disabled-wrap");
                wrap.setAttribute("title", KEEP_UNDERSCORES_DISABLED_TOOLTIP);
            }
            if (legacyWrap) {
                legacyWrap.setAttribute("title", KEEP_UNDERSCORES_DISABLED_TOOLTIP);
            }
        } else {
            textarea.classList.remove("ac-widget-disabled");
            textarea.removeAttribute("title");
            textarea.placeholder = KEEP_UNDERSCORES_ENABLED_PLACEHOLDER;
            if (wrap) {
                wrap.classList.remove("ac-widget-disabled-wrap");
                wrap.removeAttribute("title");
            }
            if (legacyWrap) {
                legacyWrap.removeAttribute("title");
            }
        }
    });

    if (node.setDirtyCanvas) {
        node.setDirtyCanvas(true, true);
    }
}

export function setupFormattingControllerNodeHooks(nodeType, nodeData) {
    if (nodeData?.name === "AutocompletePlusFormattingController") {
        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function() {
            const r = origOnNodeCreated ? origOnNodeCreated.apply(this, arguments) : undefined;
            setupFormattingNodeCallbacks(this);
            return r;
        };

        const origOnConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function() {
            const r = origOnConfigure ? origOnConfigure.apply(this, arguments) : undefined;
            setupFormattingNodeCallbacks(this);
            return r;
        };
    }
}

function setupFormattingNodeCallbacks(node) {
    if (!node || !node.widgets) return;

    node.widgets.forEach(widget => {
        if (widget.__acFmtCbBound) return;
        widget.__acFmtCbBound = true;
        const origCb = widget.callback;
        widget.callback = function() {
            const r = origCb ? origCb.apply(this, arguments) : undefined;
            notifyControllerInteracted(node);
            syncFormattingControllerWidgetState(node);
            requestAnimationFrame(() => syncFormattingControllerWidgetState(node));
            return r;
        };
    });
    syncFormattingControllerWidgetState(node);
    setTimeout(() => syncFormattingControllerWidgetState(node), 80);
    setTimeout(() => syncFormattingControllerWidgetState(node), 300);
}

export function getCanvasFormattingOverrides() {
    const overrides = {
        hasController: false,
        animaArtistMode: "Default (From Settings)",
        autoInsertComma: "Default (From Settings)",
        replaceUnderscore: "Default (From Settings)",
        escapeParentheses: "Default (From Settings)",
        autoCloseCurlyBraces: "Default (From Settings)",
        autoFormatOnBlur: "Default (From Settings)",
        formatSpaceAfterComma: "Default (From Settings)",
        formatTrimPromptEndComma: "Default (From Settings)",
        formatTrimLineEndComma: "Default (From Settings)",
        formatReplaceUnderscore: "Default (From Settings)",
        keepUnderscoresMode: "Default (From Settings)",
        keepUnderscoresList: ""
    };

    const node = getActiveControllerNode("AutocompletePlusFormattingController");
    if (node) {
        overrides.hasController = true;

        if (node.widgets && Array.isArray(node.widgets)) {
            for (const w of node.widgets) {
                if (w.name === "anima_artist_mode") overrides.animaArtistMode = w.value || "Default (From Settings)";
                else if (w.name === "auto_insert_comma") overrides.autoInsertComma = w.value || "Default (From Settings)";
                else if (w.name === "replace_underscore") overrides.replaceUnderscore = w.value || "Default (From Settings)";
                else if (w.name === "escape_parentheses") overrides.escapeParentheses = w.value || "Default (From Settings)";
                else if (w.name === "auto_close_curly_braces") overrides.autoCloseCurlyBraces = w.value || "Default (From Settings)";
                else if (w.name === "auto_format_on_blur") overrides.autoFormatOnBlur = w.value || "Default (From Settings)";
                else if (w.name === "format_space_after_comma") overrides.formatSpaceAfterComma = w.value || "Default (From Settings)";
                else if (w.name === "format_trim_prompt_end_comma") overrides.formatTrimPromptEndComma = w.value || "Default (From Settings)";
                else if (w.name === "format_trim_line_end_comma") overrides.formatTrimLineEndComma = w.value || "Default (From Settings)";
                else if (w.name === "format_replace_underscore") overrides.formatReplaceUnderscore = w.value || "Default (From Settings)";
                else if (w.name === "keep_underscores_mode") overrides.keepUnderscoresMode = w.value || "Default (From Settings)";
                else if (w.name === "keep_underscores_list") overrides.keepUnderscoresList = typeof w.value === "string" ? w.value : "";
            }
        }
    }

    return overrides;
}

export function getEffectiveFormattingSettings(baseSettings = settingValues) {
    const overrides = getCanvasFormattingOverrides();
    if (!overrides.hasController) {
        return baseSettings;
    }

    const effective = { ...baseSettings };

    const resolveBool = (overrideVal, baseVal) => {
        if (overrideVal === "Enabled") return true;
        if (overrideVal === "Disabled") return false;
        return baseVal;
    };

    if (overrides.animaArtistMode === "Enabled" || overrides.animaArtistMode === "Disabled") {
        effective.animaArtistMode = overrides.animaArtistMode;
    }
    effective.autoInsertComma = resolveBool(overrides.autoInsertComma, baseSettings.autoInsertComma);
    effective.replaceUnderscore = resolveBool(overrides.replaceUnderscore, baseSettings.replaceUnderscore);
    effective.escapeParentheses = resolveBool(overrides.escapeParentheses, baseSettings.escapeParentheses);
    effective.autoCloseCurlyBraces = resolveBool(overrides.autoCloseCurlyBraces, baseSettings.autoCloseCurlyBraces);
    effective.autoFormatOnBlur = resolveBool(overrides.autoFormatOnBlur, baseSettings.autoFormatOnBlur);
    effective.formatSpaceAfterComma = resolveBool(overrides.formatSpaceAfterComma, baseSettings.formatSpaceAfterComma);
    effective.formatTrimPromptEndComma = resolveBool(overrides.formatTrimPromptEndComma, baseSettings.formatTrimPromptEndComma);
    effective.formatTrimLineEndComma = resolveBool(overrides.formatTrimLineEndComma, baseSettings.formatTrimLineEndComma);
    effective.formatReplaceUnderscore = resolveBool(overrides.formatReplaceUnderscore, baseSettings.formatReplaceUnderscore);

    const globalList = baseSettings.formatKeepUnderscoresList || "";
    const nodeCustomList = overrides.keepUnderscoresList || "";

    if (overrides.keepUnderscoresMode === "Override Global List") {
        effective.formatKeepUnderscoresList = nodeCustomList;
    } else if (overrides.keepUnderscoresMode === "Append to Global List") {
        effective.formatKeepUnderscoresList = [globalList, nodeCustomList].filter(Boolean).join(", ");
    } else {
        effective.formatKeepUnderscoresList = globalList;
    }

    return effective;
}

function isEmoticonOrKaomoji(token) {
    const raw = token.trim();
    if (!raw) return false;
    
    // Strip escape backslashes before emoticon matching
    const clean = raw.replace(/\\/g, "");
    if (!clean) return false;

    if (!/[a-zA-Z0-9]/.test(clean)) {
        return true;
    }

    if (/^[\(\[\{].*[\)\]\}]$/.test(clean) && !/[a-zA-Z]{3,}/.test(clean)) {
        return true;
    }

    if (/^[0369oOTtXxUuQqVvNnPp]_[0369oOTtXxUuQqVvNnPp][;!]?$/.test(clean)) {
        return true;
    }

    if (clean.length <= 8 && !/[a-zA-Z]{3,}/.test(clean)) {
        if (/[\^=@*~;:<>\.\|+#'!?òóôಠಥ]/.test(clean)) {
            return true;
        }
    }

    return false;
}

export function buildUnderscoreExclusionSet(rawList) {
    const exclusionSet = new Set();
    if (rawList && typeof rawList === "string") {
        rawList
            .split(/[,;\n]/)
            .map(s => s.trim().toLowerCase().replace(/\\/g, ""))
            .filter(Boolean)
            .forEach(item => exclusionSet.add(item));
    }
    return exclusionSet;
}

export function formatTagUnderscores(tag, exclusionSet = null) {
    const trimmed = tag.trim();
    if (!trimmed) return tag;

    // Skip internal formatting placeholders
    if (trimmed.includes("DPFMTBLOCK") || trimmed.includes("DP_FMT_BLOCK") || trimmed.includes("\uE000")) {
        return tag;
    }

    if (trimmed.startsWith("__") || trimmed.endsWith("__")) {
        return tag;
    }

    if (trimmed.startsWith("<") || trimmed.toLowerCase().startsWith("embedding:") || trimmed.toLowerCase().startsWith("emb:")) {
        return tag;
    }

    if (trimmed.startsWith("/")) {
        return tag;
    }

    if (isEmoticonOrKaomoji(trimmed)) {
        return tag;
    }

    if (exclusionSet && (exclusionSet.has(trimmed.toLowerCase().replace(/\\/g, "")) || exclusionSet.has(trimmed.toLowerCase()))) {
        return tag;
    }

    if (trimmed.includes(" ")) {
        const tokens = tag.split(/(\s+)/);
        const formatted = tokens.map(tok => {
            if (/^\s+$/.test(tok) || !tok) return tok;
            return formatTagUnderscores(tok, exclusionSet);
        });
        return formatted.join("");
    }

    return tag.replace(/_/g, " ");
}

function extractTopLevelBraceBlocks(line) {
    const blocks = [];
    let depth = 0;
    let start = -1;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        let backslashCount = 0;
        let b = i - 1;
        while (b >= 0 && line[b] === '\\') {
            backslashCount++;
            b--;
        }
        if ((backslashCount % 2) === 1) continue;

        if (c === '{') {
            if (depth === 0) start = i;
            depth++;
        } else if (c === '}') {
            if (depth > 0) {
                depth--;
                if (depth === 0 && start !== -1) {
                    blocks.push({ start, end: i + 1, content: line.slice(start, i + 1) });
                    start = -1;
                }
            }
        }
    }
    return blocks;
}

export function formatPromptText(text, settings) {
    if (!text || typeof text !== "string") return text;
    if (!settings || !settings.autoFormatOnBlur) return text;

    const exclusionSet = buildUnderscoreExclusionSet(settings.formatKeepUnderscoresList);

    const lines = text.split(/\r?\n/);
    const formattedLines = [];

    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];

        if (line.trim().length === 0) {
            formattedLines.push(line);
            continue;
        }

        line = line.replace(/(?:,\s*)+,/g, ",");

        if (settings.formatSpaceAfterComma) {
            line = line.replace(/,(?!\s*$)\s*/g, ", ");
        }

        if (settings.formatReplaceUnderscore) {
            if (line.includes("{") && line.includes("}")) {
                line = line.replace(/\{([^{}]+)\}/g, (fullMatch, inner) => {
                    const options = inner.split(/\|/);
                    const formattedOptions = options.map(opt => {
                        const tags = opt.split(/,/);
                        const formattedTags = tags.map(tag => {
                            const match = tag.match(/^(\s*)(.*?)(\s*)$/);
                            if (!match) return tag;
                            const [, leading, content, trailing] = match;
                            return leading + formatTagUnderscores(content, exclusionSet) + trailing;
                        });
                        return formattedTags.join(",");
                    });
                    return "{" + formattedOptions.join("|") + "}";
                });
            }

            // Protect Dynamic Prompts blocks (including nested ones) from outer comma splitting
            const dpPlaceholders = [];
            const blocks = extractTopLevelBraceBlocks(line);
            let safeLine = line;
            for (let b = blocks.length - 1; b >= 0; b--) {
                const block = blocks[b];
                const placeholder = `\uE000DPFMTBLOCK${dpPlaceholders.length}\uE000`;
                dpPlaceholders.push(block.content);
                safeLine = safeLine.slice(0, block.start) + placeholder + safeLine.slice(block.end);
            }

            const segments = safeLine.split(/,/);
            const formattedSegments = segments.map(seg => {
                const match = seg.match(/^(\s*)(.*?)(\s*)$/);
                if (!match) return seg;
                const [, leading, content, trailing] = match;
                return leading + formatTagUnderscores(content, exclusionSet) + trailing;
            });
            safeLine = formattedSegments.join(",");

            line = safeLine.replace(/\uE000DPFMTBLOCK(\d+)\uE000/g, (_, idx) => dpPlaceholders[parseInt(idx, 10)]);
        }

        if (settings.formatTrimLineEndComma) {
            line = line.replace(/,[\s]*$/, "");
        }

        formattedLines.push(line);
    }

    let result = formattedLines.join("\n");

    if (settings.formatTrimPromptEndComma) {
        result = result.replace(/,[\s\r\n]*$/, "");
    }

    return result;
}

export function formatTextareaOnBlur(textarea, settings = null) {
    if (!textarea || textarea.tagName !== "TEXTAREA" || textarea.readOnly) return;
    const baseEffective = getEffectiveFormattingSettings(settings || settingValues);
    if (!baseEffective || !baseEffective.autoFormatOnBlur) return;

    const effective = { ...baseEffective };

    // Keep Underscores settings textarea is exempt from underscore replacement
    if (isKeepUnderscoresTextarea(textarea)) {
        effective.formatReplaceUnderscore = false;
    }

    const originalText = textarea.value;
    const formattedText = formatPromptText(originalText, effective);

    if (formattedText !== originalText) {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;

        textarea.value = formattedText;

        if (typeof start === "number" && typeof end === "number") {
            const newStart = Math.min(start, formattedText.length);
            const newEnd = Math.min(end, formattedText.length);
            textarea.setSelectionRange(newStart, newEnd);
        }

        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.dispatchEvent(new Event("change", { bubbles: true }));
    }
}

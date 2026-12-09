/**
 * NameTemplateEditor — Native contenteditable editor for category name_template.
 *
 * Replaces Quill 2 (~200 KB) with a lightweight native SolidJS contenteditable
 * implementation using atomic contenteditable="false" attribute badge spans.
 *
 * Features:
 * - Plain text + inline attribute badges (no rich formatting)
 * - Drag & drop badges from external panel into the editor
 * - Internal badge reordering via drag inside the editor
 * - Bidirectional serialization: DOM <-> template string
 *   e.g. "Perno {material} {diametro} × {longitud}"
 * - Plain-text paste sanitization & single-line Enter guard
 * - Live preview of generated name
 */
import { Component, For, Show, createEffect, createMemo, onMount } from 'solid-js';
import './name-template-editor.css';

// ── Types ────────────────────────────────────────────────────────────

interface AttributeInfo {
    key: string;
    label: string;
    type: string;
}

interface NameTemplateEditorProps {
    /** Current template string (e.g. "Perno {material} {diametro}") */
    value: string | null | undefined;
    /** Called with serialized template string on changes */
    onChange: (template: string | null) => void;
    /** Available attributes from CategoryAttributesPicker */
    assignedAttributes: AttributeInfo[];
}

interface TemplatePart {
    type: 'text' | 'badge';
    content: string;
    key?: string;
}

// ── Serialization & DOM helpers ──────────────────────────────────────

function parseTemplate(template: string, attrMap: Map<string, { label: string }>): TemplatePart[] {
    const parts: TemplatePart[] = [];
    const regex = /\{(\w+)\}/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(template)) !== null) {
        if (match.index > lastIndex) {
            parts.push({ type: 'text', content: template.slice(lastIndex, match.index) });
        }
        const key = match[1];
        const info = attrMap.get(key);
        parts.push({
            type: 'badge',
            content: info?.label ?? key,
            key,
        });
        lastIndex = regex.lastIndex;
    }

    if (lastIndex < template.length) {
        parts.push({ type: 'text', content: template.slice(lastIndex) });
    }

    return parts;
}

function createBadgeElement(key: string, label: string): HTMLSpanElement {
    const badge = document.createElement('span');
    badge.className = 'ql-attribute-badge';
    badge.contentEditable = 'false';
    badge.draggable = true;
    badge.setAttribute('data-attr-key', key);
    badge.setAttribute('data-attr-label', label);
    badge.textContent = label;
    return badge;
}

function domToTemplate(root: HTMLElement): string {
    let result = '';
    const walk = (node: Node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            result += (node.nodeValue ?? '').replace(/\u200B/g, '');
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const el = node as HTMLElement;
        const attrKey = el.getAttribute('data-attr-key');
        if (attrKey) {
            result += `{${attrKey}}`;
            return;
        }
        if (el.tagName === 'BR') return;
        for (const child of Array.from(el.childNodes)) {
            walk(child);
        }
    };
    for (const child of Array.from(root.childNodes)) {
        walk(child);
    }
    return result.trim();
}

function renderTemplateToDom(root: HTMLElement, template: string, attrMap: Map<string, AttributeInfo>) {
    root.innerHTML = '';
    if (!template) return;
    const parts = parseTemplate(template, attrMap);
    for (const part of parts) {
        if (part.type === 'text') {
            root.appendChild(document.createTextNode(part.content));
        } else if (part.key) {
            root.appendChild(createBadgeElement(part.key, part.content));
        }
    }
}

function getCaretRangeFromPoint(x: number, y: number): Range | null {
    if (document.caretRangeFromPoint) {
        return document.caretRangeFromPoint(x, y);
    }
    const docWithCaretPos = document as Document & {
        caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node; offset: number } | null;
    };
    const pos = docWithCaretPos.caretPositionFromPoint?.(x, y);
    if (pos) {
        const range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
        return range;
    }
    return null;
}

// ── Component ────────────────────────────────────────────────────────

const NameTemplateEditor: Component<NameTemplateEditorProps> = (props) => {
    let editorRef: HTMLDivElement | undefined;
    let isInternalChange = false;
    let savedRange: Range | null = null;
    let draggedBadgeEl: HTMLElement | null = null;

    const attrMap = createMemo(() => {
        const map = new Map<string, AttributeInfo>();
        for (const attr of props.assignedAttributes) {
            map.set(attr.key, attr);
        }
        return map;
    });

    const emitChange = () => {
        if (!editorRef || isInternalChange) return;
        const template = domToTemplate(editorRef);
        // Clear stray <br> left by browser when editor becomes empty so :empty placeholder renders
        if (!template && editorRef.innerHTML !== '') {
            editorRef.innerHTML = '';
        }
        props.onChange(template || null);
    };

    const saveSelection = () => {
        if (!editorRef) return;
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        if (editorRef.contains(range.commonAncestorContainer)) {
            savedRange = range.cloneRange();
        }
    };

    const placeCaretAfter = (node: Node) => {
        if (!editorRef) return;
        const sel = window.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        savedRange = range.cloneRange();
    };

    const insertNodeAtRange = (node: Node, targetRange: Range | null) => {
        if (!editorRef) return;
        if (targetRange && editorRef.contains(targetRange.commonAncestorContainer)) {
            targetRange.deleteContents();
            targetRange.insertNode(node);
        } else {
            editorRef.appendChild(node);
        }
        placeCaretAfter(node);
    };

    onMount(() => {
        if (!editorRef) return;
        if (props.value) {
            isInternalChange = true;
            renderTemplateToDom(editorRef, props.value, attrMap());
            isInternalChange = false;
        }
    });

    // Sync external value changes into DOM (e.g. form reset / initial load)
    createEffect(() => {
        const value = props.value ?? '';
        const map = attrMap();
        if (!editorRef) return;
        const currentTemplate = domToTemplate(editorRef);
        if (currentTemplate === value) return;

        isInternalChange = true;
        renderTemplateToDom(editorRef, value, map);
        isInternalChange = false;
    });

    // Update badge labels when attributes change
    createEffect(() => {
        const map = attrMap();
        if (!editorRef) return;
        const badges = editorRef.querySelectorAll<HTMLElement>('[data-attr-key]');
        for (const badge of badges) {
            const key = badge.getAttribute('data-attr-key');
            if (!key) continue;
            const info = map.get(key);
            if (info && badge.textContent !== info.label) {
                badge.textContent = info.label;
                badge.setAttribute('data-attr-label', info.label);
            }
        }
    });

    // ── Editor event handlers ────────────────────────────────────────

    const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
            e.preventDefault();
        }
    };

    const handlePaste = (e: ClipboardEvent) => {
        e.preventDefault();
        if (!editorRef) return;
        const plain = (e.clipboardData?.getData('text/plain') ?? '').replace(/[\r\n]+/g, ' ');
        if (!plain) return;

        const sel = window.getSelection();
        const range = sel && sel.rangeCount > 0 && editorRef.contains(sel.getRangeAt(0).commonAncestorContainer)
            ? sel.getRangeAt(0)
            : savedRange;
        const textNode = document.createTextNode(plain);
        insertNodeAtRange(textNode, range);
        emitChange();
    };

    const handleEditorDragStart = (e: DragEvent) => {
        const target = (e.target as HTMLElement | null)?.closest?.('[data-attr-key]') as HTMLElement | null;
        if (!target || !editorRef?.contains(target)) return;
        draggedBadgeEl = target;
        const key = target.getAttribute('data-attr-key') ?? '';
        const label = target.getAttribute('data-attr-label') ?? target.textContent ?? '';
        e.dataTransfer?.setData('text/attr-key', key);
        e.dataTransfer?.setData('text/attr-label', label);
        e.dataTransfer?.setData('text/internal-badge', '1');
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
        }
    };

    const handleEditorDragEnd = () => {
        draggedBadgeEl = null;
        editorRef?.classList.remove('drop-target');
    };

    const handleDragOver = (e: DragEvent) => {
        e.preventDefault();
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = draggedBadgeEl ? 'move' : 'copy';
        }
        editorRef?.classList.add('drop-target');
    };

    const handleDragLeave = () => {
        editorRef?.classList.remove('drop-target');
    };

    const handleDrop = (e: DragEvent) => {
        e.preventDefault();
        if (!editorRef) return;
        editorRef.classList.remove('drop-target');

        const attrKey = e.dataTransfer?.getData('text/attr-key');
        const attrLabel = e.dataTransfer?.getData('text/attr-label');
        const isInternal = e.dataTransfer?.getData('text/internal-badge') === '1';

        const dropRange = getCaretRangeFromPoint(e.clientX, e.clientY);

        if (isInternal && draggedBadgeEl && editorRef.contains(draggedBadgeEl)) {
            const moving = draggedBadgeEl;
            draggedBadgeEl = null;

            if (dropRange && editorRef.contains(dropRange.commonAncestorContainer)) {
                // Avoid dropping badge onto itself
                if (moving === dropRange.startContainer || moving.contains(dropRange.startContainer)) {
                    return;
                }
                dropRange.insertNode(moving);
            } else {
                editorRef.appendChild(moving);
            }
            placeCaretAfter(moving);
            emitChange();
            return;
        }

        draggedBadgeEl = null;
        if (!attrKey || !attrLabel) return;

        const badge = createBadgeElement(attrKey, attrLabel);
        const validRange = dropRange && editorRef.contains(dropRange.commonAncestorContainer) ? dropRange : null;
        insertNodeAtRange(badge, validRange);
        editorRef.focus();
        emitChange();
    };

    // ── Source badge handlers ────────────────────────────────────────

    const handleSourceDragStart = (e: DragEvent & { currentTarget: HTMLElement }, attr: AttributeInfo) => {
        draggedBadgeEl = null;
        e.dataTransfer?.setData('text/attr-key', attr.key);
        e.dataTransfer?.setData('text/attr-label', attr.label);
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'copy';
        }
        e.currentTarget.setAttribute('data-dragging', 'true');
    };

    const handleSourceDragEnd = (e: DragEvent & { currentTarget: HTMLElement }) => {
        e.currentTarget.removeAttribute('data-dragging');
    };

    const insertBadge = (attr: AttributeInfo) => {
        if (!editorRef) return;
        const badge = createBadgeElement(attr.key, attr.label);
        const sel = window.getSelection();
        const activeRange = sel && sel.rangeCount > 0 && editorRef.contains(sel.getRangeAt(0).commonAncestorContainer)
            ? sel.getRangeAt(0)
            : savedRange;

        editorRef.focus();
        insertNodeAtRange(badge, activeRange);
        emitChange();
    };

    const previewParts = createMemo(() => {
        const template = props.value ?? '';
        if (!template) return [];
        return parseTemplate(template, attrMap());
    });

    return (
        <div class="space-y-3">
            {/* ── Native Contenteditable Template Editor ── */}
            <div class="ql-template-editor">
                <div
                    ref={editorRef}
                    role="textbox"
                    aria-label="Plantilla de nombre"
                    contenteditable={true}
                    data-placeholder="Ej: Perno {tipo_hilo} {material} {diametro} × {longitud}"
                    class="template-editor-input"
                    onInput={emitChange}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                    onKeyUp={saveSelection}
                    onMouseUp={saveSelection}
                    onFocus={saveSelection}
                    onBlur={saveSelection}
                    onDragStart={handleEditorDragStart}
                    onDragEnd={handleEditorDragEnd}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                />
            </div>

            {/* ── Available Attribute Badges (drag source) ── */}
            <Show when={props.assignedAttributes.length > 0}>
                <div class="space-y-1.5">
                    <span class="text-[11px] font-semibold text-muted uppercase tracking-wider ml-1">
                        Atributos — arrastra o haz clic para insertar
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                        <For each={props.assignedAttributes}>
                            {(attr) => (
                                <span
                                    class="template-badge-source"
                                    draggable={true}
                                    onDragStart={(e) => handleSourceDragStart(e as any, attr)}
                                    onDragEnd={(e) => handleSourceDragEnd(e as any)}
                                    onClick={() => insertBadge(attr)}
                                    title={`Insertar {${attr.key}}`}
                                >
                                    <span class="opacity-50">{'{'}</span>
                                    {attr.label}
                                    <span class="opacity-50">{'}'}</span>
                                </span>
                            )}
                        </For>
                    </div>
                </div>
            </Show>

            {/* ── Live Preview ── */}
            <Show when={previewParts().length > 0}>
                <div class="p-2.5 bg-surface/40 border border-border/50 rounded-xl">
                    <span class="text-[10px] font-semibold text-muted uppercase tracking-wider block mb-1">Vista previa</span>
                    <div class="text-sm font-medium text-text/80 font-mono">
                        <For each={previewParts()}>
                            {(part) => (
                                <Show
                                    when={part.type === 'badge'}
                                    fallback={<span>{part.content}</span>}
                                >
                                    <span class="template-preview-badge-empty" title={`Atributo: ${part.key}`}>
                                        {part.content}
                                    </span>
                                </Show>
                            )}
                        </For>
                    </div>
                </div>
            </Show>
        </div>
    );
};

export default NameTemplateEditor;

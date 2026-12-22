/**
 * ============================================================================
 * 🧬 就地更新 DOM
 * ============================================================================
 *
 * 以 innerHTML 重寫內容會銷毀所有節點：鍵盤焦點、選取的文字、輸入中的文字與輸入法組字都會遺失。
 * 這裡改為比對新舊結構，只改動真正不同的文字與屬性；沒有變化時完全不碰 DOM。
 */

const ELEMENT = 1;
const TEXT = 3;

/** 辨識「同一個」元素的屬性：id 與互動用的 data-* */
const KEY_ATTRS = ["id", "data-role", "data-action", "data-section", "data-target", "data-type", "data-name", "data-fi-nav", "data-code"] as const;

function keyOf(node: Node): string {
    if (node.nodeType !== ELEMENT) return `#${node.nodeType}`;
    const el = node as Element;
    let key = el.nodeName;
    for (const attr of KEY_ATTRS) {
        const value = el.getAttribute(attr);
        if (value !== null) key += `|${attr}=${value}`;
    }
    return key;
}

function syncAttributes(from: Element, to: Element): void {
    // 輸入框的 style 是使用者拖曳調整的高度，不移除也不覆寫
    const keepStyle = from.nodeName === "TEXTAREA";
    for (const { name, value } of [...to.attributes]) {
        if (keepStyle && name === "style") continue;
        if (from.getAttribute(name) !== value) from.setAttribute(name, value);
    }
    for (const { name } of [...from.attributes]) {
        if (!to.hasAttribute(name) && !(keepStyle && name === "style")) from.removeAttribute(name);
    }
}

function morphNode(from: Node, to: Node): void {
    if (from.nodeType === ELEMENT) {
        syncAttributes(from as Element, to as Element);
        // 輸入框的內容屬於使用者，由呼叫端另外處理
        if (from.nodeName !== "TEXTAREA") morphChildren(from, to);
    } else if (from.nodeType === TEXT && from.nodeValue !== to.nodeValue) {
        from.nodeValue = to.nodeValue;
    }
}

/** 讓 parent 的子節點與 source 相同；能對應的節點就地更新，其餘才新增或移除 */
export function morphChildren(parent: Node, source: Node): void {
    const doc = parent.ownerDocument as Document;
    let cursor = parent.firstChild;
    for (const wanted of [...source.childNodes]) {
        const key = keyOf(wanted);
        // 往後找對應的節點：中間多出來的是已被移除的內容
        let match = cursor;
        while (match && keyOf(match) !== key) match = match.nextSibling;
        if (!match) {
            parent.insertBefore(doc.importNode(wanted, true), cursor);
            continue;
        }
        while (cursor && cursor !== match) {
            const next: ChildNode | null = cursor.nextSibling;
            cursor.remove();
            cursor = next;
        }
        morphNode(match, wanted);
        cursor = match.nextSibling;
    }
    while (cursor) {
        const next: ChildNode | null = cursor.nextSibling;
        cursor.remove();
        cursor = next;
    }
}

/** 解析 HTML 片段（尚未插入文件，可先調整再套用） */
export function parseFragment(doc: Document, html: string): DocumentFragment {
    const template = doc.createElement("template");
    template.innerHTML = html;
    return template.content;
}

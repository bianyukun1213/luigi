/**
 * The minimal DOM surface used by the native admin browser modules.
 *
 * The server project keeps Node's fetch types without the global DOM lib, so
 * browser modules are checked against this structural subset. Real browser
 * elements satisfy it, and the Node tests pass their fake DOM through it.
 */

interface AdminDomNode {
  textContent: string;
}

interface AdminDomEvent {
  readonly type: string;
  readonly target: AdminDomElement | null;
  preventDefault(): void;
}

interface AdminDomElement extends AdminDomNode {
  className: string;
  disabled: boolean;
  checked?: boolean;
  value: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: (event: AdminDomEvent) => void): void;
  appendChild(node: AdminDomNode): AdminDomNode;
  replaceChildren(...nodes: AdminDomNode[]): void;
  closest(selector: string): AdminDomElement | null;
  querySelector(selector: string): AdminDomElement | null;
}

interface AdminDomDocument {
  createElement(tagName: string): AdminDomElement;
  querySelector(selector: string): AdminDomElement | null;
}

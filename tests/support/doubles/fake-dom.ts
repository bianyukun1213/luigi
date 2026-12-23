/**
 * A small DOM stand-in for node tests of the native admin browser modules.
 *
 * It implements only the node and element operations those modules use. Text
 * is kept verbatim, so a test can prove that untrusted strings never become
 * markup, and assigning `innerHTML` throws because the client code is expected
 * to use DOM text APIs.
 */

export type FakeNode = FakeElementNode | FakeTextNode;

export class FakeDomEvent {
  readonly type: string;
  target: FakeElementNode | null = null;
  defaultPrevented = false;
  readonly #preventDefaultHandler: (() => void) | undefined;

  constructor(type: string, preventDefaultHandler?: () => void) {
    this.type = type;
    this.#preventDefaultHandler = preventDefaultHandler;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
    this.#preventDefaultHandler?.();
  }
}

function matchesSelector(element: FakeElementNode, selector: string): boolean {
  const match = /^([a-z0-9-]+)?(?:\[([a-z0-9-]+)(?:="([^"]*)")?\])?$/i.exec(selector.trim());
  if (match === null) return false;
  const tagName = match[1];
  const attribute = match[2];
  const expected = match[3];
  if (tagName !== undefined && element.tagName !== tagName.toLowerCase()) return false;
  if (attribute === undefined) return true;
  const value = element.getAttribute(attribute);
  if (value === null) return false;
  return expected === undefined || value === expected;
}

export class FakeTextNode {
  readonly nodeType = 3 as const;
  textContent: string;
  parentNode: FakeElementNode | null = null;

  constructor(text: string) {
    this.textContent = text;
  }
}

export class FakeElementNode {
  readonly nodeType = 1 as const;
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly childNodes: FakeNode[] = [];
  readonly listeners = new Map<string, Array<(event: FakeDomEvent) => unknown>>();
  parentNode: FakeElementNode | null = null;
  checked = false;

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get children(): FakeElementNode[] {
    return this.childNodes.filter((node): node is FakeElementNode => node instanceof FakeElementNode);
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  set className(value: string) {
    this.setAttribute('class', value);
  }

  get disabled(): boolean {
    return this.getAttribute('disabled') !== null;
  }

  set disabled(value: boolean) {
    if (value) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  get value(): string {
    if (this.tagName === 'option') {
      return this.getAttribute('value') ?? this.textContent;
    }
    if (this.tagName === 'select') {
      const options = this.children.filter((child) => child.tagName === 'option');
      const selected =
        options.find((option) => option.getAttribute('selected') !== null) ?? options[0];
      return selected?.value ?? '';
    }
    return this.getAttribute('value') ?? '';
  }

  set value(value: string) {
    if (this.tagName === 'select') {
      const options = this.children.filter((child) => child.tagName === 'option');
      for (const option of options) {
        if (option.value === value) option.setAttribute('selected', '');
        else option.removeAttribute('selected');
      }
      return;
    }
    this.setAttribute('value', value);
  }

  get textContent(): string {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  set textContent(value: string) {
    this.replaceChildren();
    if (value !== '') this.appendChild(new FakeTextNode(String(value)));
  }

  get innerHTML(): string {
    throw new Error('innerHTML is forbidden in admin client tests');
  }

  set innerHTML(_value: string) {
    throw new Error('innerHTML is forbidden in admin client tests');
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode !== null) {
      const index = node.parentNode.childNodes.indexOf(node);
      if (index !== -1) node.parentNode.childNodes.splice(index, 1);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeNode[]): void {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes.length = 0;
    for (const node of nodes) this.appendChild(node);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }

  addEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    const listeners = this.listeners.get(type);
    if (listeners === undefined) return;
    const index = listeners.indexOf(listener);
    if (index !== -1) listeners.splice(index, 1);
  }

  dispatchEvent(
    event: string | FakeDomEvent | { readonly type: string; preventDefault?: () => void },
  ): boolean {
    const type = typeof event === 'string' ? event : event.type;
    const dispatched =
      event instanceof FakeDomEvent
        ? event
        : new FakeDomEvent(
            type,
            typeof event === 'string' ? undefined : event.preventDefault?.bind(event),
          );
    dispatched.target = this;
    for (const listener of [...(this.listeners.get(dispatched.type) ?? [])]) {
      listener(dispatched);
    }
    return !dispatched.defaultPrevented;
  }

  /** Dispatch a click and await every listener's returned thenable. */
  async click(): Promise<void> {
    const event = new FakeDomEvent('click');
    event.target = this;
    for (const listener of [...(this.listeners.get('click') ?? [])]) {
      await listener(event);
    }
  }

  closest(selector: string): FakeElementNode | null {
    let current: FakeElementNode | null = this;
    while (current !== null) {
      if (matchesSelector(current, selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  querySelector(selector: string): FakeElementNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElementNode[] {
    const found: FakeElementNode[] = [];
    const pending: FakeNode[] = [...this.childNodes].reverse();
    while (pending.length > 0) {
      const node = pending.pop();
      if (node === undefined || node instanceof FakeTextNode) continue;
      if (matchesSelector(node, selector)) found.push(node);
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
        const child = node.childNodes[index];
        if (child !== undefined) pending.push(child);
      }
    }
    return found;
  }
}

export class FakeDocument {
  readonly body = new FakeElementNode('body');
  readonly createdTags: string[] = [];

  createElement(tagName: string): FakeElementNode {
    this.createdTags.push(tagName.toLowerCase());
    return new FakeElementNode(tagName);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(String(text));
  }

  querySelector(selector: string): FakeElementNode | null {
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeElementNode[] {
    return this.body.querySelectorAll(selector);
  }
}

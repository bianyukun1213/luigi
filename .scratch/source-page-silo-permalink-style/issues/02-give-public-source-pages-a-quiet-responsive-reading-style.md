# 02: Give every public source page the quiet responsive reading style

**What to build:** Give every public source page document — live pages with a usable silo permalink, live fallback pages, tombstones, and temporarily unavailable pages — one shared, self-contained reading style. Present the entry on a centered, narrow paper-like card over a warm pale background, with a hairline border, small corner radius, generous spacing, and responsive padding. Use a local system sans-serif stack, a larger comfortably spaced body as the focus, quieter author and time metadata, clearly distinguishable blue links, visible keyboard focus, and readable contrast. Show an existing author avatar as a small circle and omit it cleanly when absent.

Colour comes from CSS custom properties with automatic dark mode: a dark background, slightly raised card, soft light text, muted metadata, and brighter links follow the system preference with no toggle or JavaScript. Add the responsive viewport declaration, allow ordinary long words and links to wrap, and keep the card usable from narrow phones to wide desktops. Inline the stylesheet in each document and introduce no external stylesheet, fonts, icon library, new image, script, animation, or third-party request; the existing avatar remains the only possible image resource.

Presentational wrappers and styling hooks may group existing content. Preserve every existing visible word, its order, link destinations, microformats2 classes, target URL values, title, `noindex`, and the silo-permalink identity and refresh behavior delivered by ticket 01. Add no visible heading, section labels, logo, or luigi branding. The style is part of the exact HTML bytes, so ETags and conditional requests continue to follow the final document without a separate asset or cache entry. The admin interface and unrelated pages stay outside this styling work.

**Blocked by:** 01: Live source pages identify and navigate to their silo permalink

**Status:** ready-for-agent

- [ ] Live pages with a usable silo permalink, live fallback pages, tombstones, and temporarily unavailable pages all carry the same inline stylesheet and responsive viewport declaration.
- [ ] The light appearance is a centered, width-limited reading card with a warm pale page background, slightly lighter paper surface, fine border, small radius, generous whitespace, and mobile padding that prevents ordinary content from forcing horizontal scrolling.
- [ ] Typography uses a local system sans-serif stack with a larger, comfortably spaced interaction body, subdued author and time presentation, distinguishable blue links, readable contrast, and clear focus treatment.
- [ ] An existing author avatar is constrained to a small circle; an absent avatar produces no placeholder while the author presentation remains intact.
- [ ] A dark-mode media query automatically switches the page to a dark background, slightly lighter card, soft light text, muted metadata, and brighter links using shared colour variables; no script, toggle, or stored preference is added.
- [ ] Styling is wholly inline and self-contained: no external stylesheet, CSS import, web font, icon library, script, new image, or new public route; no new network resource is introduced.
- [ ] Only presentational grouping and hooks are added: existing visible wording and order, link text and destinations, h-entry/h-card classes and properties, exact target URLs, body, title, `noindex`, and ticket 01's effective URL, single visible `u-url`, and refresh stay intact.
- [ ] No visible heading, label, logo, branding, or new copy is added; the admin interface and unrelated pages keep their existing presentation.
- [ ] Renderer-level tests cover the inline style and its behavior-level properties for every public page state, including responsive viewport, local typography, automatic dark mode, and absence of script or external presentation assets. HTTP tests continue to show identical bytes across request headers, correct status and content type, and ETags/304 following the final styled bytes.
- [ ] Styling assertions describe observable document properties without pinning exact palette hex values, precise pixel sizes, private helper names, or selector spelling beyond reader-visible behavior; existing protocol, lifecycle, and delivery tests remain green.

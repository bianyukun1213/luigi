# 04: Parse Atom and RSS with fast-xml-parser

**What to build:** Replace the regex Atom/RSS XML branch of the feed parser with `fast-xml-parser`. Preserve the complete `ParsedFeedDocument` contract: namespace-prefixed local names, CDATA/entities, single vs repeated elements, Atom alternate/id fallback, RSS link/guid permalink rules, syndication links, timestamps, feed-level and `Link` header next links, relative URL resolution, merge/dedupe/order and the worker-thread interface. HTML h-feeds and microformats stay with `microformats-parser`. Unparseable XML must produce an empty result instead of crashing the worker.

**Blocked by:** priority-library-adoption/01 — Runtime dependency baseline

**Status:** done

- [x] Atom and RSS fixtures produce the same permalink, syndication URL, timestamp and ordering results as the existing contract.
- [x] Namespace prefixes, CDATA, named/numeric entities, repeated and single entries/links, RSS guid `isPermaLink=false`, feed-level next links and `Link` header pagination are covered by tests.
- [x] Malformed XML yields no usable entries and does not escape as an exception through the parser worker.
- [x] HTML h-feed parsing continues through `microformats-parser` and its tests remain unchanged.
- [x] Obsolete XML-only regex helpers are removed; shared `Link` header parsing and the worker/main-thread API stay intact.

## Comments

Implemented in `b828139` using `fast-xml-parser` with ordered, namespace-neutral,
uncoerced parsing and merged into `feat/priority-library-adoption`. Review fixed
leading-whitespace/BOM handling before the XML declaration in `101effc`.
`npm run typecheck` and `npm test` pass.

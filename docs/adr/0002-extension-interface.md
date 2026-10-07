# ADR-0002: One extension per silo, behind a three-part interface

## Status

Accepted.

## Context

The prior art this project draws on has an implicit extension boundary rather than a declared one: a new silo is assembled from class attributes, method overrides, a private attribute-access branch chain, and mandatory edits to several core files. That structure produced a set of known defects — a silo's URL-decoding quirk split across the core renderer and the silo module, two silos bypassing base-class post-processing and silently losing behaviour, and per-silo conditionals inside generic code.

The design question was what the extension actually hands to the core. Three shapes were considered: an ActivityStreams-like normalized shape, silo-native items with the core owning all normalization, or silo-native items with the extension owning the normalization step.

## Decision

A three-layer split. The **extension** owns authentication, fetching, and a pure normalization step. The **core** owns the normalized type table, the visibility policy, edit detection, target computation, the source page, and the entire delivery pipeline. The extension never constructs a URL.

Concretely, an extension provides:

- **authenticate** — the credential flow and how an authenticated identity is derived
- **fetch items** — the user's own posts, the interactions on them, and single-item lookup for rendering
- **normalize** — a pure, network-free function from a silo-native item to a normalized interaction, plus a classifier returning one of the six recognized interaction types or a null
- **canonicalize** — silo URL to stable native id
- **declare policy** — error-code-to-lifecycle mapping, poll cadence, capability flags, and the credential flow's shape

## Consequences

Normalization being pure and network-free is the load-bearing constraint: it means a silo's judgement calls (which visibility values count as public, whether a reply quoting the user's own article is a reply or a mention) have exactly one testable location, rather than being spread through fetch code.

The extension can no longer express anything the core's pipeline cannot represent. That is the point — it is what prevents a single silo's quirk from leaking into the delivery path.

Extensions live in this repository, registered in a table, but the interface is written so each can become its own package without changing the seam.

## Alternatives considered

**The extension returns a normalized shape itself, and the core works on silo-native items.** Rejected: the first duplicates each silo's policy decisions and puts them out of reach of a shared test suite; the second makes the core the home of every silo's quirks, which is the defect being avoided.

**A declarative static type table instead of a classifier function.** Rejected because the classification genuinely needs context — a reply to someone else's post that quotes the user's own article is a different interaction type from a plain reply, and a static map cannot express that.
